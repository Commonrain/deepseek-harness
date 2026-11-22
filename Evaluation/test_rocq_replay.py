#!/usr/bin/env python3
"""Time fixed historical Rocq candidates without starting DSH or calling a model."""
from __future__ import annotations

import argparse
from hashlib import md5
import json
import os
from pathlib import Path
import re
import statistics
import subprocess
import sys
from tempfile import TemporaryDirectory
import time

DEFAULT_RUN = Path(__file__).resolve().parent / "runs/pvbench/20261121-225730-f940c205"
DEFAULT_CASE = "Algorithms/matrix_chain_multiplication"
MODES = ("coqc", "cold", "cache")


def candidates(events: Path, target: str, line: int, column: int, version: str) -> list[dict]:
    pending = {}
    selected = []
    for record in events.read_text().splitlines():
        event = json.loads(record)
        if event["type"] == "tool_call" and event["tool"] == "rocq_try":
            args = event["input"]
            if (args.get("file") in (target, f"/work/{target}") and args.get("line") == line
                    and args.get("column") == column and args.get("code")):
                pending[event["callId"]] = args["code"]
        if event["type"] == "tool_result" and event["callId"] in pending:
            code = pending.pop(event["callId"])
            result = event.get("result", "")
            if isinstance(result, str) and f'Source version: "{version}"' in result:
                if "Candidate accepted;" in result:
                    selected.append({"code": code, "status": "ok"})
                elif "Candidate rejected;" in result:
                    selected.append({"code": code, "status": "error"})
    if len(selected) < 2:
        raise ValueError("Need at least two trials at the requested position on the unchanged prepared input")
    return selected


def verify_trial(result: dict, expected: str, exit_code: int) -> None:
    if (result.get("status") != expected or exit_code != (0 if expected == "ok" else 3)
            or expected == "error" and result.get("error", {}).get("phase") != "candidate"):
        raise RuntimeError(f"Replay diverged from the historical candidate verdict: {result.get('error')}")


def measure_in_container() -> None:
    request = json.loads(Path("/replay/request.json").read_text())
    source = Path("/work") / request["target"]
    source_bytes = source.read_bytes()
    native = ["/opt/proof_state_diff.exe", "--file", str(source), "--line", str(request["line"]),
              "--column", str(request["column"]), "--try-stdin", "--timeout", "60"]

    startup_started = time.perf_counter()
    worker = subprocess.Popen([*native, "--cache-worker"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        if json.loads(worker.stdout.readline()).get("operation") != "cache-ready":
            raise RuntimeError("The Rocq prefix worker did not become ready")
        startup_seconds = time.perf_counter() - startup_started
        with TemporaryDirectory(prefix="rocq-replay-") as directory:
            scratch = Path(directory) / "Candidate.v"
            rows = []
            for loop in range(request["loops"]):
                for index, candidate in enumerate(request["candidates"], start=1):
                    code, expected = candidate["code"], candidate["status"]
                    started = time.perf_counter()
                    cold_run = subprocess.run(native, input=code, text=True, capture_output=True, timeout=75)
                    cold_seconds = time.perf_counter() - started
                    cold = json.loads(cold_run.stdout)
                    verify_trial(cold, expected, cold_run.returncode)
                    anchor = cold["anchor"]["start"]["byte"]
                    script = source_bytes[:anchor] + b"\n" + code.encode() + b"\n"
                    if expected == "ok" and cold["state"]["proof"] is not None:
                        script += b"Abort.\n"

                    started = time.perf_counter()
                    scratch.write_bytes(script)
                    compiled = subprocess.run(["coqc", "-q", *request["compile_args"], str(scratch)],
                                              text=True, capture_output=True, timeout=75)
                    coqc_seconds = time.perf_counter() - started
                    if expected == "error":
                        locations = re.findall(rf'File "{re.escape(str(scratch))}", line (\d+)', compiled.stderr)
                        correct_failure = (compiled.returncode == 1 and locations
                                           and int(locations[-1]) >= cold["candidateStart"]["line"])
                        if not correct_failure:
                            raise RuntimeError(f"coqc did not reject candidate {index} at its source: {compiled.stderr[-2000:]}")
                    elif compiled.returncode:
                        raise RuntimeError(f"coqc did not accept candidate {index}: {compiled.stderr[-2000:]}")

                    started = time.perf_counter()
                    worker.stdin.write(json.dumps({"code": code, "sourceVersion": request["source_version"]}) + "\n")
                    worker.stdin.flush()
                    frame = json.loads(worker.stdout.readline())
                    cache_seconds = time.perf_counter() - started
                    cached = frame["result"]
                    verify_trial(cached, expected, frame["exitCode"])
                    expected_cache = "miss" if not rows else "hit"
                    if cached.get("cache") != expected_cache:
                        raise RuntimeError(f"Expected cache {expected_cache}; got {cached.get('cache')}")
                    rows.append({"loop": loop + 1, "candidate": index, "status": expected,
                                 "coqc": coqc_seconds, "cold": cold_seconds, "cache": cache_seconds,
                                 "cache_status": cached["cache"]})
        print(json.dumps({"worker_start_seconds": startup_seconds, "samples": rows}))
    finally:
        worker.stdin.close()
        try:
            worker.wait(timeout=5)
        except subprocess.TimeoutExpired:
            worker.kill()
            worker.wait()
        worker.stdout.close()


def main() -> None:
    from common import docker, mount, write_json

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-dir", type=Path, default=DEFAULT_RUN)
    parser.add_argument("--case", default=DEFAULT_CASE, help="Case path in the recorded batch")
    parser.add_argument("--repeat", type=int, default=3)
    parser.add_argument("--line", type=int, default=29)
    parser.add_argument("--column", type=int, default=1)
    parser.add_argument("--loops", type=int, default=3)
    parser.add_argument("--report", type=Path, help="Optional JSON output path")
    args = parser.parse_args()
    if min(args.repeat, args.line, args.column, args.loops) < 1:
        parser.error("Repeat, line, column and loops must be positive")
    run = args.run_dir.resolve()
    inputs = run / "inputs" / args.case
    workspace = inputs / "workspace"
    metadata = json.loads((inputs / "metadata.json").read_text())
    target = metadata["target"]
    version = "md5:" + md5((workspace / target).read_bytes()).hexdigest()
    events = run / args.case / "tools" / f"{args.repeat:03d}" / "events.jsonl"
    saved = candidates(events, target, args.line, args.column, version)
    image = json.loads((run / "image.json").read_text())
    print(f"Replaying {len(saved)} candidates at {target}:{args.line}:{args.column} ({args.loops} loops)", flush=True)
    with TemporaryDirectory(prefix="rocq-replay-input-") as directory:
        container_input = Path(directory)
        write_json(container_input / "request.json", {
            "target": target, "source_version": version, "compile_args": metadata["compile_args"],
            "line": args.line, "column": args.column, "candidates": saved, "loops": args.loops,
        })
        response = docker(
            "run", "--rm", "--pull=never", "--network", "none", "--read-only", "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges:true", "--pids-limit", "512", "--memory", "16g", "--cpus", "8",
            "--tmpfs", "/tmp:rw,nosuid,mode=1777,size=512m", "--user", f"{os.getuid()}:{os.getgid()}",
            "--workdir", "/work", *mount(workspace, "/work", True), *mount(container_input, "/replay", True),
            *mount(Path(__file__), "/replay.py", True), "--entrypoint", "timeout", image,
            "--kill-after=10s", str(45 + len(saved) * args.loops * 210), "python3", "/replay.py", "--inside",
        )
    data = json.loads(response.stdout)
    samples = data["samples"]
    for mode in MODES:
        times = [sample[mode] for sample in samples]
        total = sum(times) + (data["worker_start_seconds"] if mode == "cache" else 0)
        print(f"{mode:>6}  total={total:.3f}s  median/candidate={statistics.median(times):.3f}s")
    print("All three modes agreed on the candidate verdicts. Cache total includes worker startup.")
    if args.report:
        write_json(args.report, {**data, "image": image, "case": args.case, "attempt": str(events.parent),
                                 "line": args.line, "column": args.column, "source_version": version})


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--inside"]:
            measure_in_container()
        else:
            main()
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(f"Rocq replay failed: {error}") from None
