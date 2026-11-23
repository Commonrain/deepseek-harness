#!/usr/bin/env python3
"""Replay the same real Coq build through stock DSH and its Rocq feedback plugin."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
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


def run_profile(opam: list[str], node: str, directory: Path, enhanced: bool, prover: Path | None) -> str:
    directory.mkdir()
    scratch = directory / "scratch"
    scratch.mkdir()
    (scratch / "Proof.v").write_text(FIXTURE)
    (directory / "verify.sh").write_text("#!/bin/sh\nset -ex\ncd scratch\ncoqc --version\nexec coqc Proof.v\n")
    replay = directory / "replay.json"
    write_json(replay, replay_parts("printf '%s\\n' 'Checking project'\nsh ./verify.sh 2>&1 | tail -40"))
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
        config: dict[str, str | bool] = {"compileFeedback": True}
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
    if (scratch / "Proof.v").read_text() != FIXTURE or list(scratch.glob("*.vo")):
        raise RuntimeError("Diagnostic replay changed the source or published a compiled proof.")
    return results[0]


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
    with TemporaryDirectory(prefix="rocq-compile-feedback-") as scratch:
        temporary = Path(scratch)
        baseline = run_profile(opam, args.node, temporary / "native", False, None)
        enhanced = run_profile(opam, args.node, temporary / "tools", True, args.prover)
    for title, output in (("Native DSH", baseline), ("DSH with Rocq feedback", enhanced)):
        print(f"\n{title} ({len(output)} characters)\n{output}")
        if "Error:" not in output or "line 5" not in output or "Checking project" not in output:
            raise RuntimeError(f"{title} did not preserve the compiler error and project output")
    if ("Warning:" not in baseline or "Warning:" in enhanced or CONTEXT in baseline
            or CONTEXT not in enhanced or MASKED_FAILURE not in enhanced
            or "n : nat" not in enhanced.split(CONTEXT, 1)[1]
            or "n = n" not in enhanced.split(CONTEXT, 1)[1]):
        raise RuntimeError("The tool feedback did not hide the warning and attach the expected proof state")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, ValueError, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(f"Compile feedback demo failed: {error}") from None
