"""Dataset adapters own preparation, prompts, and grading metadata; runners own isolation."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import signal
from typing import Protocol

from common import HERE, write_json

BASE_PROMPT = """Complete the missing Coq proof in {target} in the current project.
Replace only the final theorem's `Proof. Admitted.` placeholder with a complete proof ending in Qed. or Defined.
Preserve the theorem statement, preceding source, and trailing Section/Module closures exactly.
Do not use admits, new axioms, proof-checking bypasses, or modify dependency sources or build settings.
The current directory is a minimal project copy and the CoqStoq opam switch is already active.
Dependencies have been compiled. Run {check_command} for compiler feedback.
Finish by compiling the completed theorem. A natural-language claim alone is not a solution.
"""
TOOLS_PROMPT = """
Proof tool usage:
- Use each call to resolve a concrete uncertainty about a goal, a lemma application, or a proposed proof transformation. Combine related lookups when possible. Check unfamiliar names and signatures in source declarations rather than guessing them.
- Before costly automation or constructing witnesses and invariants, inspect the proposition’s logical alternatives and available hypotheses or lemmas. Check which alternative a preprocessing tactic selects. Reconsider a route that creates unnecessary obligations; fewer goals alone do not establish an easier route.
- Try a coherent proof fragment when its steps are understood. Use smaller exploratory fragments when the next state is uncertain; do not mechanically test every tactic separately. Use explicit hypothesis names where practical rather than assuming generated names remain stable.
- Reuse available goals, hypotheses, and diagnostics while the relevant source and environment remain unchanged. If they already establish the correction, apply it directly. Do not repeat equivalent state queries or an unchanged unsuccessful candidate without new evidence. Each further experiment should address the reported failure or test a specific alternative.
- Apply chosen edits and run the project's required verification. Intermediate progress or successful trial execution does not establish a complete proof. Once the saved changes pass the required verification, repeat equivalent checks only after further changes or to resolve an outstanding concern.

Available tools:
- rocq_inspect (proof state diff): inspect when compiler feedback lacks the proof context needed for the next decision. Reuse matching context already returned by rocq_try instead of inspecting it again. Example: {"file":"theories/Example.v","line":42,"column":1,"changes":"sentence"}. Lines and Unicode-character columns are one-based. Use changes=none for the current state, sentence for before/after differences, and prefix only when earlier transitions are needed. If the failing sentence cannot be inspected, query the preceding valid sentence. If inspection fails, retain its diagnostic and continue with compiler feedback.
- rocq_try: execute a multi-sentence candidate before the statement at file/line/column without editing the source. Example: {"file":"theories/Example.v","line":42,"column":1,"code":"intros. reflexivity."}. The selected statement and suffix are excluded. Unchanged prefixes may be cached; each candidate runs in an isolated prover child. Source, project or loaded-dependency changes rebuild the prefix. Default feedback contains a multi-goal overview, shared context once, goal counts, errors and elapsed time. A result reference identifies the frozen trial. To inspect another view, supply only result and selectors, omitting file/line/column/code; this reads the snapshot without executing the candidate again. Use goals={"start":2,"end":4} for several goals. Snapshots identify the source version, may differ from current source, and expire or are evicted. For a specific transition, use steps={"start":2,"end":3}; indices count parsed candidate sentences including Proof/Qed and bullets. This selects reported changes, not execution: the complete candidate still runs, and the trace omits the final environment. Use goal=2 for another final goal or hypotheses={"start":1,"end":8} to page context without repeating the conclusion. Do not combine steps with goals/goal/hypotheses, or goals with goal/hypotheses. All reports are bounded. Earlier prefix failure prevents candidate execution; candidate failure preserves the last valid state. Proofs may remain incomplete. Apply chosen edits separately and compile the complete proof.
- proof_search: use the local model for semantic lemma retrieval when the relevant lemma is unknown. When its identity is known, read its declaration directly. Provide a self-contained query with the goal, relevant hypotheses and useful symbols. The subagent is read-only: it may read, grep and glob sources, but cannot modify files or execute shell commands. Check returned declarations and applicability with Coq.
"""


class Dataset(Protocol):
    """A prepared inputs directory contains only public task data and a pristine workspace."""

    def prepare(self, config: dict, theorem_id: int | str, destination: Path) -> dict: ...

    def prompt(self, metadata: dict, variant: str) -> str: ...

    def verification_command(self, mode: str, seconds: int) -> list[str]: ...


class CoqStoq:
    def verification_command(self, mode: str, seconds: int) -> list[str]:
        """Run preflight or grading inside the network-free verifier container."""
        return ["python3", "/opt/evaluation/grade.py", mode, "--seconds", str(seconds)]

    def prepare(self, config: dict, theorem_id: int, destination: Path) -> dict:
        destination.mkdir(parents=True)
        script = Path(config["copy_script"]).resolve()
        if not script.is_file():
            raise ValueError(f"Missing CoqStoq copy script: {script}")
        argv = ["opam", "exec", f"--switch={config['opam_switch']}", "--", config["python"],
                str(HERE / "datasets.py"), "--worker", json.dumps(config), str(theorem_id), str(destination)]
        with (destination / "prepare.log").open("w") as log:
            process = subprocess.Popen(argv, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            try:
                code = process.wait(timeout=config["setup_seconds"])
                if code:
                    raise RuntimeError(f"CoqStoq preparation failed; inspect {destination / 'prepare.log'}")
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGTERM)
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        os.killpg(process.pid, signal.SIGKILL)
                        process.wait()
        metadata = json.loads((destination / "metadata.json").read_text())
        # A link escaping the copied project would expose missing or host-only input.
        workspace = destination / "workspace"
        for path in workspace.rglob("*"):
            if path.is_symlink():
                raise ValueError(f"Copied project contains a symlink: {path}")
        return metadata

    def prompt(self, metadata: dict, variant: str) -> str:
        import shlex
        value = BASE_PROMPT.format(target=metadata["target"], check_command=shlex.join(metadata["check_command"]))
        return value + (TOOLS_PROMPT if variant == "tools" else "")


def prepare_worker(config: dict, theorem_id: int, destination: Path) -> None:
    """Use the caller's Python and opam environment for both metadata and the supplied copier."""
    root = Path(config["coqstoq_path"]).resolve()
    sys.path[:0] = [str(root), str(root / "coqpyt")]
    from coqstoq import Split, get_theorem, num_theorems
    split = {"test": Split.TEST, "validation": Split.VAL, "cutoff": Split.CUTOFF}[config["split"]]
    if theorem_id >= num_theorems(split, root):
        raise ValueError(f"CoqStoq id {theorem_id} is outside split {config['split']}")
    theorem = get_theorem(split, theorem_id, root)
    env = os.environ.copy()
    env["PYTHONPATH"] = os.pathsep.join([str(root), str(root / "coqpyt"), env.get("PYTHONPATH", "")])
    copied = destination / "copy"
    subprocess.run([sys.executable, config["copy_script"], str(theorem_id), "--split", config["split"],
                    "--coqstoq-path", str(root), "--no-emit-reference-proof", "-o", str(copied)],
                   check=True, env=env)
    projects = list(copied.iterdir())
    if len(projects) != 1 or not projects[0].is_dir():
        raise ValueError("Copy script must produce exactly one project directory")
    projects[0].rename(destination / "workspace")
    copied.rmdir()
    target = str(theorem.path)
    if Path(target).is_absolute() or ".." in Path(target).parts or not target.endswith(".v"):
        raise ValueError("CoqStoq target must be a project-relative .v path")
    workspace = destination / "workspace"
    original = (workspace / target).read_text()
    marker = "\nProof. Admitted.\n"
    start = original.rfind(marker)
    if start < 0:
        raise ValueError("Copy script did not produce the expected final proof placeholder")
    # Normalize the copied build description so both coqc and rocq_inspect see the same load paths.
    compile_args = list(theorem.project.compile_args)
    for flag, directory, logical in zip(compile_args[::3], compile_args[1::3], compile_args[2::3]):
        if flag not in ("-R", "-Q") or Path(directory).is_absolute() or ".." in Path(directory).parts:
            raise ValueError("Dataset compile_args must contain project-relative -R/-Q triples")
    if len(compile_args) % 3:
        raise ValueError("Dataset compile_args must contain -R/-Q triples")
    import shlex
    sources = sorted(str(p.relative_to(workspace)) for p in workspace.rglob("*.v"))
    (workspace / "_CoqProject").write_text(shlex.join(compile_args) + "\n" + "\n".join(shlex.quote(p) for p in sources) + "\n")
    metadata = {"dataset": "coqstoq", "id": theorem_id, "split": config["split"], "target": target,
                "compile_args": compile_args, "proof_prefix": original[:start + 1],
                "proof_suffix": original[start + len(marker):],
                "check_command": ["coqc", *compile_args, target]}
    write_json(destination / "metadata.json", metadata)


from pvbench import PVBench

DATASETS: dict[str, Dataset] = {"coqstoq": CoqStoq(), "pvbench": PVBench()}

if __name__ == "__main__":
    if len(sys.argv) != 5 or sys.argv[1] != "--worker":
        raise SystemExit("Internal worker; use python3 Evaluation/run.py prepare")
    prepare_worker(json.loads(sys.argv[2]), int(sys.argv[3]), Path(sys.argv[4]))
