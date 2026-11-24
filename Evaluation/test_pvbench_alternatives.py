#!/usr/bin/env python3
"""Compare agent-chosen Rocq trial batches on unmodified PV-bench tasks."""
from __future__ import annotations

import argparse
import copy
from itertools import combinations
import os
from pathlib import Path
import subprocess

from common import HERE, REPO, docker, load_config
from runner import run
from test_compile_feedback import first_request
from test_pvbench_lookup import DEFAULT_CASES, acquire_image, audit_image, measure
from test_pvbench_tools import check_tool_source

DEFAULT_IMAGE = "dsh-pvbench:rocq-alternatives-ab"
TRIAL_REVISION = "To revise a retained candidate"
TRIAL_POSITION = "Try Coq/Rocq code at a source statement, line end or EOF. "
SINGLE_CANDIDATE = "Supply file, line, column and code for a fresh trial. "
BATCH_CANDIDATES = "Supply file, line, column and either code or ordered alternatives. "


def validate_arm(tool: dict, limit: int, attempt: Path) -> dict:
    """Check the model-visible treatment and normalize only its changed fields."""
    normalized = copy.deepcopy(tool)
    schema = normalized["input_schema"]["properties"]
    if limit == 1:
        if "alternatives" in schema or "stop" in schema:
            raise RuntimeError(f"The single-candidate arm exposed batch arguments at {attempt}")
    else:
        alternatives = schema.pop("alternatives", None)
        stop = schema.pop("stop", None)
        if not alternatives or not stop or not alternatives["description"].startswith(f"Try 2 to {limit} "):
            raise RuntimeError(f"The agent did not receive the assigned batch limit {limit} at {attempt}")
    position, mode, remaining = normalized["description"].partition(SINGLE_CANDIDATE if limit == 1 else BATCH_CANDIDATES)
    batch, revision, rest = remaining.partition(TRIAL_REVISION)
    if not position.startswith(TRIAL_POSITION) or not mode or not revision or (limit == 1 and batch):
        raise RuntimeError(f"The trial description does not match the assigned mode at {attempt}")
    normalized["description"] = position + revision + rest
    return normalized


def validate_requests(left: Path, right: Path, limits: tuple[int, int]) -> None:
    """Ensure paired agents receive the same task, model configuration and other tools."""
    for name in ("prompt.txt", "config/task.json"):
        if (left / name).read_bytes() != (right / name).read_bytes():
            raise RuntimeError(f"The paired {name} inputs differ at {left}")
    requests = [first_request(attempt) for attempt in (left, right)]
    for request, attempt, limit in zip(requests, (left, right), limits):
        tools = request["tools"]
        trials = [tool for tool in tools if tool["name"] == "rocq_try"]
        if len(trials) != 1:
            raise RuntimeError(f"Expected exactly one rocq_try at {attempt}")
        request["tools"] = [validate_arm(tool, limit, attempt) if tool["name"] == "rocq_try" else tool
                            for tool in tools]
    for key in ("model", "thinking", "max_tokens", "output_config", "system", "messages", "tools"):
        if requests[0].get(key) != requests[1].get(key):
            raise RuntimeError(f"The paired API {key} fields differ at {left}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=HERE / "config.pvbench.example.json")
    parser.add_argument("--image", default=DEFAULT_IMAGE)
    parser.add_argument("--cases", nargs="+", default=DEFAULT_CASES)
    parser.add_argument("--limits", nargs="+", type=int, default=[1, 4, 8],
                        help="Batch size limits. 1 exposes the single-candidate API. Default: 1 4 8.")
    parser.add_argument("--repeats", type=int, default=2)
    parser.add_argument("--jobs", type=int, default=12)
    parser.add_argument("--max-seconds", type=int)
    parser.add_argument("--dependencies-from", type=Path, default=REPO)
    parser.add_argument("--build", action="store_true", help="Rebuild the image even if it already exists")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--run", action="store_true", help="Run the paid comparison")
    mode.add_argument("--build-only", action="store_true", help="Build and audit without model calls")
    args = parser.parse_args()
    limits = sorted(set(args.limits))
    if len(limits) != len(args.limits) or len(limits) < 2 or limits[0] < 1:
        parser.error("--limits requires at least two distinct positive integers")
    if args.run and not os.environ.get("DEEPSEEK_API_KEY"):
        parser.error("Export DEEPSEEK_API_KEY before running the comparison")
    config = load_config(args.config, {
        "image": args.image, "cases": args.cases, "repeats": args.repeats,
        "jobs": args.jobs, "max_seconds": args.max_seconds, "variants": ["tools"],
        "enable_proof_search": False, "proof_tool_guidance": False, "rocq_compile_feedback": True,
    })
    if config["dataset"] != "pvbench":
        parser.error("A PV-bench configuration is required")
    image = acquire_image(config, args.build or args.build_only, args.dependencies_from)
    audit_image(image)
    check_tool_source(image)
    if 1 in limits:
        control = docker("run", "--rm", "--pull=never", "--network", "none", "--read-only", "--cap-drop", "ALL",
                         "--entrypoint", "sh", image, "-c",
                         "if test -r /opt/evaluation/single-rocq-trial.mjs; then cat /opt/evaluation/single-rocq-trial.mjs; fi")
        if control.stdout != (HERE / "single-rocq-trial.mjs").read_text():
            raise RuntimeError("The image lacks the current single-candidate control. Rebuild with --build.")
    print(f"Audited image: {image}", flush=True)
    if args.build_only:
        return

    config["image"] = image
    config["alternatives_limits"] = {f"limit-{limit}": limit for limit in limits}
    config["output"] = str(Path(config["output"]) / "alternatives-ab")
    attempts = len(limits) * len(config["cases"]) * config["repeats"]
    print(f"Paid comparison: {attempts} attempts, jobs={config['jobs']}, model={config['model']}", flush=True)
    root = run(config, same_runtime=True, fail_on_attempt_errors=False)
    complete = True
    for left, right in combinations(limits, 2):
        name = f"limit-{right}-vs-{left}"
        measured = measure(root, config["model"] == "deepseek-flash",
                           arms=(f"limit-{left}", f"limit-{right}"),
                           validate=lambda a, b: validate_requests(a, b, (left, right)),
                           comparison=f"{name}.csv", report=f"{name}.json", forbid_baseline_lookup=False)
        complete = measured and complete
    if not complete:
        raise RuntimeError("Some comparisons have missing usage or infrastructure errors. Partial results were retained.")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        raise SystemExit(130) from None
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(f"Rocq alternatives comparison failed: {error}") from None
