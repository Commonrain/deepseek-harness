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
Additional tools:
- rocq_inspect (proof state diff): after the FIRST Coq compilation error, you MUST call rocq_inspect at the failing source position BEFORE editing the proof or running another compilation. Use its proposition, hypotheses, goals, and error context to guide the correction. For later errors, inspect again when the proof context or goal is needed; do not repeatedly guess from compiler text alone. Example: {"file":"theories/Example.v","line":42,"column":1,"changes":"sentence"}; replace the example path and position with the actual compiler error location. Lines and Unicode-character columns are one-based. Use changes=sentence for before/after differences, changes=prefix for every statement's environment changes, or changes=none for just the current state. If the failing sentence cannot be inspected, query the preceding valid sentence. If inspection itself fails, retain the diagnostic and continue with compiler feedback.
- rocq_try: try a multi-sentence candidate before the statement at file/line/column without editing it. Example: {"file":"theories/Example.v","line":42,"column":1,"code":"intros. reflexivity."}. The selected statement and suffix are excluded. Default feedback contains the final goal, numbered local hypotheses, deduplicated goal counts, errors and elapsed time. Start with this final environment. For a specific transition only, repeat the same code with steps={"start":2,"end":3}; indices count parsed candidate sentences including Proof/Qed and bullets. Trace queries return only the interval, not the final environment; the complete candidate still executes. Do not request all steps. Use goal=2 to select another final goal or hypotheses={"start":1,"end":8} to page its context without repeating the conclusion. Do not combine steps with goal/hypotheses. All responses are bounded. Earlier prefix failure prevents execution; candidate failures retain the last valid state. Each call starts independently. Apply chosen edits separately and compile the complete proof.
- proof_search: ask the local language model to retrieve existing lemmas in this repository by semantic relevance. Include the goal, hypotheses, and useful symbols in a self-contained query. Its subagent is read-only: it can only read, grep, and glob sources, and cannot edit files or execute shell commands. Treat references as search suggestions and check applicability with Coq.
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
