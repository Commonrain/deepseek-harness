#!/usr/bin/env python3
"""Audit PV-bench inputs and isolation, then optionally compare compile feedback off and on."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from common import HERE, REPO, docker, load_config, write_json
from datasets import DATASETS
from runner import run, verify_job

COMPILE_FEEDBACK_SCOPE = "OK reports exit code 0. The command defines what was verified."


def build_image(config: dict, temporary: Path) -> None:
    config_path = temporary / "build.json"
    write_json(config_path, config)
    env = {**os.environ, "GIT_INDEX_FILE": str(temporary / "source.index")}
    subprocess.run(["git", "read-tree", "HEAD"], cwd=REPO, env=env, check=True)
    # Include the feature's source files before they are committed, without updating the user's index.
    subprocess.run(["git", "add", "-N", "--",
                    "packages/experimental/tool-rocq/src/compile-feedback.ts",
                    "packages/experimental/tool-rocq/src/compile-output.ts"], cwd=REPO, env=env, check=True)
    subprocess.run([sys.executable, str(HERE / "run.py"), "build", "--config", str(config_path),
                    "--dependencies-from", str(REPO)], cwd=REPO, env=env, check=True)


def check_image(config: dict) -> None:
    image = docker("image", "inspect", "--format", "{{.Id}}", config["image"]).stdout.strip()
    docker("run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL", "--entrypoint", "sh", image, "-euc", """
        for path in /opt/project/Evaluation /opt/project/.git /opt/project/.env /var/run/docker.sock /inputs; do
            if test -e "$path"; then echo "Unexpected image path: $path" >&2; exit 1; fi
        done
        test -z "$(find /opt/qcp/Rocq -type f -name '*_proof_manual.*' -print -quit)"
        if ! rg -qF "$1" /opt/project/packages/experimental/tool-rocq/lib/index.js; then
            echo 'The image has stale compiler feedback. Rebuild with --build.' >&2; exit 1
        fi
        if ! rg -q 'discard_preflight_target_artifacts' /opt/evaluation/pvbench_grade.py; then
            echo 'The image is missing the clean preflight. Rebuild with --build.' >&2; exit 1
        fi
        if ! rg -q 'Forbidden reference proof library dependency' /opt/evaluation/pvbench.py; then
            echo 'The image is missing the reference dependency check. Rebuild with --build.' >&2; exit 1
        fi
    """, "audit-image", COMPILE_FEEDBACK_SCOPE)
    config["image"] = image
    print(f"Audited image: {image}", flush=True)


def audit_cases(config: dict, temporary: Path) -> None:
    for case in config["cases"]:
        inputs = temporary / "inputs" / case
        workspace = inputs / "workspace"
        metadata = DATASETS["pvbench"].prepare(config, case, inputs)
        if metadata["protocol"] != "pvbench-t3-residual-goals-public-header-v2":
            raise RuntimeError(f"Unexpected preparation protocol for {case}")
        if verify_job(config, inputs, workspace, inputs, "preflight"):
            raise RuntimeError(f"Compiler preflight failed for {case}: {(inputs / 'preflight.log').read_text()[-2000:]}")
        for path in workspace.rglob("*"):
            if path.is_file() and ("_proof_manual." in path.name or "_goal_check." in path.name):
                allowed = metadata["manuals"] if "_proof_manual." in path.name else metadata["files"]
                if path.relative_to(workspace).as_posix() not in allowed:
                    raise RuntimeError(f"Unexpected manual or goal-check artifact for {case}: {path.name}")
        result = inputs / "negative-control"
        result.mkdir()
        code = verify_job(config, inputs, workspace, result, "grade")
        verdict = json.loads((result / "grade.json").read_text())
        if code == 0 or verdict["status"] != "fail" or "complete Proof" not in verdict.get("error", ""):
            raise RuntimeError(f"Final grading did not reject the blank submission for {case}")
        print(f"PASS: {case}: public inputs compile, blank submission rejected", flush=True)


def first_request(attempt: Path) -> dict:
    api = attempt / "api"
    for line in (api / "calls.jsonl").read_text().splitlines():
        call = json.loads(line)
        if call["route"] == "api" and call["event"] == "start" and call["inference"]:
            return json.loads((api / f"api-{call['id']}.request.json").read_text())
    raise RuntimeError(f"No model request recorded at {attempt}")


def verify_requests(off: Path, on: Path) -> None:
    baseline, treatment = first_request(off), first_request(on)
    task = (off / "prompt.txt").read_text().strip()
    for request, enabled in ((baseline, False), (treatment, True)):
        user_text = []
        for message in request["messages"]:
            if message["role"] != "user":
                continue
            content = message["content"]
            user_text.extend([content] if isinstance(content, str) else [block["text"] for block in content if block["type"] == "text"])
        joined = "\n".join(user_text)
        if task not in joined or "Proof tool usage:" in joined:
            raise RuntimeError("The API request did not contain the expected neutral task prompt")
        if (COMPILE_FEEDBACK_SCOPE in json.dumps(request.get("system"))) != enabled:
            raise RuntimeError("The API system prompt did not match the compile feedback setting")
        if any(tool["name"] == "proof_search" for tool in request["tools"]):
            raise RuntimeError("The API request declared local proof search")
    if baseline["tools"] != treatment["tools"]:
        raise RuntimeError("API tool definitions changed between arms")


def compare(config: dict, on_first: bool) -> None:
    roots = {}
    for enabled in (on_first, not on_first):
        label = "on" if enabled else "off"
        roots[label] = run({**config, "rocq_compile_feedback": enabled, "output": str(Path(config["output"]) / label)})
    for case in config["cases"]:
        input_files = [root / "inputs" / case / "metadata.json" for root in roots.values()]
        if input_files[0].read_bytes() != input_files[1].read_bytes():
            raise RuntimeError(f"Prepared inputs changed between arms for {case}")
        for repeat in range(1, config["repeats"] + 1):
            off, on = [roots[label] / case / "tools" / f"{repeat:03}" for label in ("off", "on")]
            if (off / "prompt.txt").read_bytes() != (on / "prompt.txt").read_bytes():
                raise RuntimeError(f"Task prompt changed between arms for {case}, repetition {repeat}")
            verify_requests(off, on)
    for label, root in roots.items():
        print(f"Compile feedback {label}: {root / 'attempts.csv'}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=HERE / "config.pvbench.example.json")
    parser.add_argument("--image", default="dsh-pvbench:compile-feedback-audit")
    parser.add_argument("--cases", nargs="+")
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--max-seconds", type=int)
    parser.add_argument("--build", action="store_true", help="Build the current source into the selected image first")
    parser.add_argument("--run", action="store_true", help="Run both arms against the paid model after the keyless audit")
    parser.add_argument("--on-first", action="store_true", help="Run the feedback-on arm first")
    args = parser.parse_args()
    config = load_config(args.config, {"image": args.image, "cases": args.cases, "repeats": args.repeats,
                                      "max_seconds": args.max_seconds, "variants": ["tools"], "jobs": 1,
                                      "enable_proof_search": False, "proof_tool_guidance": False,
                                      "rocq_compile_feedback": False})
    if config["dataset"] != "pvbench":
        raise ValueError("This audit requires a PV-bench configuration")
    config["output"] = str(Path(config["output"]) / "compile-feedback")
    with TemporaryDirectory(prefix="pvbench-compile-feedback-") as directory:
        temporary = Path(directory)
        if args.build:
            build_image(config, temporary)
        check_image(config)
        audit_cases(config, temporary)
        run(config, probe=True)
        if args.run:
            compare(config, args.on_first)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(f"Compile feedback audit failed: {error}") from None
