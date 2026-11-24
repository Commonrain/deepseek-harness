#!/usr/bin/env python3
"""Replay the same real Coq build through stock DSH and its Rocq feedback plugin."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
from tempfile import TemporaryDirectory

from common import REPO, write_json

PLUGIN = REPO / "packages/experimental/tool-rocq"
FIXTURE = (
    "Arguments Nat.add n m.\n"
    "Goal forall n : nat, n = n.\n"
    "  intro n. exact\n"
    "    (* This period. is inside the failing sentence. *)\n"
    "    0.\n"
    "Qed.\n"
)
CONTEXT = "Proof context before the failing sentence (captured Rocq compile):"
MASKED_FAILURE = "Compiler error reported despite shell exit code 0."
FAILURE_LOG = "dsh: rocq-compile-feedback "
PROJECT_CHECK = "printf '%s\\n' 'Checking project'\nsh ./verify.sh 2>&1 | tail -40"


def replay_parts(command: str) -> list[dict]:
    args = json.dumps({"command": command, "description": "Compile the sample project"})
    return [
        {"kind": "chunks", "chunks": [
            {"type": "block-start", "index": 0, "blockType": "tool-call"},
            {"type": "tool-call-delta", "index": 0, "id": "compile-example", "name": "bash", "argumentsDelta": args},
            {"type": "block-end", "index": 0, "block": {
                "type": "tool-call", "id": "compile-example", "name": "bash", "arguments": args}},
            {"type": "finish", "reason": {"kind": "tool-calls"}},
        ]},
        {"kind": "chunks", "chunks": [
            {"type": "block-start", "index": 0, "blockType": "text"},
            {"type": "text-delta", "index": 0, "text": "DONE"},
            {"type": "block-end", "index": 0, "block": {"type": "text", "text": "DONE"}},
            {"type": "finish", "reason": {"kind": "stop"}},
        ]},
    ]


def run_profile(opam: list[str], node: str, directory: Path, enhanced: bool, prover: Path | None, *,
                command: str = PROJECT_CHECK, source: str = FIXTURE) -> tuple[str, list[dict]]:
    directory.mkdir()
    scratch = directory / "scratch"
    scratch.mkdir()
    (scratch / "Proof.v").write_text(source)
    (directory / "verify.sh").write_text("#!/bin/sh\nset -ex\ncd scratch\ncoqc --version\nexec coqc Proof.v\n")
    replay = directory / "replay.json"
    write_json(replay, replay_parts(command))
    patches = [
        {"id": "llm-deepseek", "disabled": True},
        {"id": "session-title-llm", "disabled": True},
        {"id": "plugin-package-inventory-deepseek", "disabled": True},
        {"id": "agent-default-model", "config": {"provider": "deepseek-official", "model": "deepseek-v4-flash"}},
        {"insert": [{"id": "llm-replay", "name": str(REPO / "packages/test-support/llm-replay/lib/index.js"),
                     "config": {"file": str(replay), "overrideFile": str(replay),
                                "providers": [{"id": "deepseek-official", "name": "Offline replay",
                                               "models": ["deepseek-v4-flash"]}]}}]},
    ]
    if enhanced:
        config: dict[str, str | bool] = {"compileFeedback": True, "compileFeedbackLogFailures": True}
        if prover:
            config.update(binary=str(prover.resolve()), cwd=str(directory), projectRoot=str(directory))
        patches.append({"insert": [{"id": "tool-rocq", "name": str(PLUGIN / "lib/index.js"),
                                    "config": config}]})
    patch = directory / "profile.json"
    write_json(patch, patches)
    env = {**os.environ, "DSH_HOME": str(directory / ".dsh"), "DSH_AGENTS_HOME": str(directory / ".agents"),
           "DSH_TELEMETRY_DISABLED": "1"}
    env.pop("DEEPSEEK_API_KEY", None)
    run = subprocess.run(
        [*opam, node, str(REPO / "apps/cli/lib/bin.js"), "--profile", "headless", "--patch", str(patch),
         "--permission-mode", "danger-full-access", "--approval-policy", "never", "--json"],
        input="Run the supplied project check.", cwd=directory, env=env, text=True, capture_output=True, timeout=45,
    )
    if run.returncode:
        raise RuntimeError(f"Headless DSH exited {run.returncode}:\n{run.stderr}\n{run.stdout[-4000:]}")
    events = [json.loads(line) for line in run.stdout.splitlines() if line]
    results = [event["result"] for event in events if event.get("type") == "tool_result"]
    if len(results) != 1:
        raise RuntimeError(f"Expected one Bash result, got {len(results)}")
    if (scratch / "Proof.v").read_text() != source or list(scratch.glob("*.vo")):
        raise RuntimeError("Diagnostic replay changed the source or published a compiled proof.")
    failures = [json.loads(line.removeprefix(FAILURE_LOG)) for line in run.stderr.splitlines() if line.startswith(FAILURE_LOG)]
    return results[0], failures


def run_slow_replay(opam: list[str], node: str, directory: Path, prover: Path | None, coqc: str) -> tuple[str, list[dict]]:
    toolchain = directory / "slow-toolchain"
    toolchain.mkdir()
    compiler = toolchain / "coqc"
    marker = toolchain / "replays"
    compiler.write_text(
        "#!/bin/sh\nset -e\n"
        "for arg do\n"
        '  if [ "$arg" = -noglob ]; then\n'
        "    sleep 4\n"
        f"    printf 'replayed\\n' >> {shlex.quote(str(marker))}\n"
        "    break\n"
        "  fi\n"
        "done\n"
        f'exec {shlex.quote(coqc)} "$@"\n'
    )
    compiler.chmod(0o700)
    command = f'export PATH="${{PATH%%:*}}":{shlex.quote(str(toolchain))}:"${{PATH#*:}}"\n{PROJECT_CHECK}'
    output, diagnostics = run_profile(opam, node, directory / "slow", True, prover, command=command)
    if not marker.is_file() or marker.read_text() != "replayed\n":
        raise RuntimeError("Expected exactly one completed slow compiler replay")
    return output, diagnostics


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--switch", default="pvbench-dsh")
    parser.add_argument("--node", default="node")
    parser.add_argument("--prover", type=Path, help="Use a previously built ProofStateDiff executable")
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9_+-][A-Za-z0-9_.+-]*", args.switch):
        parser.error("--switch must name an installed OPAM switch")
    if not (REPO / "apps/cli/lib/bin.js").is_file() or not (PLUGIN / "lib/index.js").is_file():
        parser.error("Build DSH artifacts first with pnpm run build:artifacts")
    opam = ["opam", "exec", f"--switch={args.switch}", "--"]
    coqc = subprocess.check_output([*opam, "sh", "-c", "command -v coqc"], text=True).strip()
    with TemporaryDirectory(prefix="rocq-compile-feedback-") as scratch:
        temporary = Path(scratch)
        baseline, native_failures = run_profile(opam, args.node, temporary / "native", False, None)
        enhanced, enhanced_failures = run_profile(opam, args.node, temporary / "tools", True, args.prover)
        absolute = run_profile(opam, args.node, temporary / "absolute", True, args.prover,
                               command=f"cd scratch && {shlex.quote(coqc)} Proof.v")
        slow, slow_failures = run_slow_replay(opam, args.node, temporary, args.prover, coqc)
        unmatched = run_profile(opam, args.node, temporary / "unmatched", True, args.prover,
                                source="Check unbound_fixture_name.\n")
    for title, output in (("Native DSH", baseline), ("DSH with Rocq feedback", enhanced)):
        print(f"\n{title} ({len(output)} characters)\n{output}")
        if "Error:" not in output or "line 5" not in output or "Checking project" not in output:
            raise RuntimeError(f"{title} did not preserve the compiler error and project output")
    if ("Warning:" not in baseline or "Warning:" in enhanced or CONTEXT in baseline
            or CONTEXT not in enhanced or MASKED_FAILURE not in enhanced
            or "n : nat" not in enhanced.split(CONTEXT, 1)[1]
            or "n = n" not in enhanced.split(CONTEXT, 1)[1]):
        raise RuntimeError("The tool feedback did not hide the warning and attach the expected proof state")
    if native_failures or enhanced_failures:
        raise RuntimeError(f"Unexpected diagnostic log on a control run: {native_failures + enhanced_failures}")
    if CONTEXT not in slow or "Error:" not in slow or slow_failures:
        raise RuntimeError(f"Slow replay did not attach proof context: {slow}\n{slow_failures}")
    print("slow replay: proof context returned after the 4-second delay")
    for replay, reason, line in ((absolute, "compiler-not-observed", 5), (unmatched, "replay-error-unmatched", 1)):
        output, diagnostics = replay
        if "Error:" not in output or CONTEXT in output or FAILURE_LOG in output:
            raise RuntimeError(f"{reason} did not preserve the original compiler error: {output}")
        if len(diagnostics) != 1 or any(diagnostics[0].get(key) != value for key, value in (
                ("reason", reason), ("line", line), ("callId", "compile-example"))):
            raise RuntimeError(f"Expected {reason} for line {line}, got {diagnostics}")
        print(f"{reason}: original error preserved, failure logged on host stderr")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, ValueError, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(f"Compile feedback demo failed: {error}") from None
