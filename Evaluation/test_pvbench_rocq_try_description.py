#!/usr/bin/env python3
"""Compare the previous and current rocq_try descriptions on the same DSH build."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess

from common import HERE, REPO, docker, load_config
from runner import run
from test_compile_feedback import first_request
from test_pvbench_lookup import acquire_image, audit_image, measure
from test_pvbench_tools import check_tool_source

ARMS = ("description-old", "description-new")
FIELDS = ("file", "line", "column")
CASES = ["Algorithms/counting_sort", "Algorithms/insertion_sort"]
CONTROL = "rocq-try-description.mjs"


def wording(tool: dict, schema_key: str) -> dict:
    return {"description": tool["description"],
            "parameters": {field: tool[schema_key]["properties"][field]["description"] for field in FIELDS}}


def descriptions() -> dict:
    baseline = json.loads((HERE / "rocq-try-description-baseline.json").read_text())
    snapshot = REPO / "snapshots/session/rocq-inspect/tool-schemas.expected.json"
    trial = next(tool for tool in json.loads(snapshot.read_text())["initial"] if tool["name"] == "rocq_try")
    current = wording(trial, "parameters")
    if baseline == current:
        raise RuntimeError("The old and new rocq_try descriptions are identical")
    return dict(zip(ARMS, (baseline, current)))


def validate_requests(old: Path, new: Path, variants: dict) -> None:
    for file in ("prompt.txt", "config/task.json"):
        if (old / file).read_bytes() != (new / file).read_bytes():
            raise RuntimeError(f"Paired {file} inputs differ at {old}")
    requests = [first_request(attempt) for attempt in (old, new)]
    for arm, request in zip(ARMS, requests):
        trials = [tool for tool in request["tools"] if tool["name"] == "rocq_try"]
        if len(trials) != 1 or wording(trials[0], "input_schema") != variants[arm]:
            raise RuntimeError(f"The API request at {old} did not expose the assigned {arm} wording")
        trial = trials[0]
        trial.pop("description")
        for field in FIELDS:
            trial["input_schema"]["properties"][field].pop("description")
    for key in ("model", "thinking", "max_tokens", "output_config", "system", "messages", "tools"):
        if requests[0].get(key) != requests[1].get(key):
            raise RuntimeError(f"Paired API {key} differ apart from rocq_try wording at {old}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=HERE / "config.pvbench.example.json")
    parser.add_argument("--image", default="dsh-pvbench:rocq-try-description-ab")
    parser.add_argument("--cases", nargs="+", default=CASES)
    parser.add_argument("--repeats", type=int, default=2)
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--max-seconds", type=int)
    parser.add_argument("--dependencies-from", type=Path, default=REPO)
    parser.add_argument("--build", action="store_true", help="Refresh the selected image")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--run", action="store_true", help="Run both arms against the paid model")
    mode.add_argument("--build-only", action="store_true", help="Build and audit without model calls")
    args = parser.parse_args()
    if args.run and not os.environ.get("DEEPSEEK_API_KEY"):
        parser.error("Export DEEPSEEK_API_KEY before starting the paid A/B")
    config = load_config(args.config, {
        "image": args.image, "cases": args.cases, "repeats": args.repeats, "jobs": args.jobs,
        "max_seconds": args.max_seconds, "variants": ["tools"], "enable_proof_search": False,
        "proof_tool_guidance": False, "rocq_compile_feedback": True,
    })
    if config["dataset"] != "pvbench":
        parser.error("A PV-bench configuration is required")
    variants = descriptions()
    image = acquire_image(config, args.build or args.build_only, args.dependencies_from)
    audit_image(image)
    check_tool_source(image)
    result = docker("run", "--rm", "--pull=never", "--network", "none", "--read-only", "--cap-drop", "ALL",
                    "--entrypoint", "sh", image, "-c", 'if test -f "$1"; then cat "$1"; fi',
                    "check-description-control", "/opt/evaluation/" + CONTROL)
    if result.stdout != (HERE / CONTROL).read_text():
        raise RuntimeError("The image lacks the current Rocq description control. Rebuild with --build.")
    if args.build_only:
        return

    config.update(image=image, rocq_try_descriptions=variants,
                  output=str(Path(config["output"]) / "rocq-try-description-ab"))
    attempts = len(ARMS) * len(config["cases"]) * config["repeats"]
    print(f"Paid A/B: {attempts} attempts, jobs={config['jobs']}, model={config['model']}", flush=True)
    root = run(config, same_runtime=True, fail_on_attempt_errors=False)
    if not measure(root, config["model"] == "deepseek-flash", arms=ARMS,
                   validate=lambda old, new: validate_requests(old, new, variants),
                   report="rocq-try-description-comparison.json", forbid_baseline_lookup=False):
        raise RuntimeError("Some attempts have incomplete usage or infrastructure errors. Partial results were retained.")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        raise SystemExit(130) from None
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(f"Rocq try description A/B failed: {error}") from None
