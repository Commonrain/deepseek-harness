#!/usr/bin/env python3
"""Compare the stock DSH profile with Rocq tools on the same DSH build and PV-bench inputs."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess

from common import HERE, REPO, docker, load_config
from runner import run
from test_compile_feedback import COMPILE_FEEDBACK_SCOPE, first_request
from test_pvbench_lookup import DEFAULT_CASES, acquire_image, audit_image, measure

ARMS = ("native", "tools")
ROCQ_TOOLS = {"rocq_inspect", "rocq_try", "rocq_apply", "rocq_lookup"}
PLUGIN = "packages/experimental/tool-rocq"
ROCQ_TOOLS_CASES = [
    *DEFAULT_CASES,
    "Engineering/string/strlen",
    "Codeforces/examples_shard00/P008_1537B_bad_boy",
    "Algorithms/Floyd_adjacency_matrix_ptr",
    "Algorithms/kruskal_union_find",
]


def validate_requests(native: Path, tools: Path) -> None:
    for file in ("prompt.txt", "config/task.json"):
        if (native / file).read_bytes() != (tools / file).read_bytes():
            raise RuntimeError(f"The {file} input differs between arms for {native}")
    baseline, enabled = first_request(native), first_request(tools)
    for key in ("model", "thinking", "max_tokens", "output_config", "messages"):
        if baseline.get(key) != enabled.get(key):
            raise RuntimeError(f"API {key} differs between arms for {native}")
    stock = baseline["tools"]
    enhanced = enabled["tools"]
    if set(tool["name"] for tool in enhanced) - set(tool["name"] for tool in stock) != ROCQ_TOOLS:
        raise RuntimeError(f"The enhanced arm did not add exactly the Rocq tools for {native}")
    if stock != [tool for tool in enhanced if tool["name"] not in ROCQ_TOOLS]:
        raise RuntimeError(f"Stock tool definitions differ between arms for {native}")
    for request, feedback in ((baseline, False), (enabled, True)):
        if (COMPILE_FEEDBACK_SCOPE in json.dumps(request.get("system"))) != feedback:
            raise RuntimeError(f"Compiler feedback did not match the assigned arm for {native}")
        if any(tool["name"] == "proof_search" for tool in request["tools"]):
            raise RuntimeError(f"An arm declared local proof search for {native}")


def check_tool_source(image: str) -> None:
    """Reject a build with stale Rocq or shell capture sources before either arm."""
    source = REPO / PLUGIN / "src"
    files = sorted([*source.glob("*.ts"), *source.glob("*.mjs"),
                    REPO / "packages/shell/shell-env/src/index.ts",
                    REPO / "packages/shell/tool-bash/src/index.ts"])
    locations = ["/opt/project/" + str(path.relative_to(REPO)) for path in files]
    staged = docker("run", "--rm", "--pull=never", "--network", "none", "--read-only", "--cap-drop", "ALL",
                    "--entrypoint", "sh", image, "-ec", """
        for source; do
            if [ ! -f "$source" ]; then
                printf 'The evaluation image is missing %s. Rebuild with --build.\\n' "$source" >&2
                exit 1
            fi
        done
        exec cat -- "$@"
    """, "check-tool-source", *locations).stdout
    if staged != "".join(file.read_text() for file in files):
        raise RuntimeError("The image contains different Rocq or shell capture sources. Rebuild with --build.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=HERE / "config.pvbench.example.json")
    parser.add_argument("--image", default="dsh-pvbench:rocq-tools-ab")
    parser.add_argument("--cases", nargs="+", default=ROCQ_TOOLS_CASES)
    parser.add_argument("--repeats", type=int, default=2)
    parser.add_argument("--jobs", type=int, default=8)
    parser.add_argument("--max-seconds", type=int)
    parser.add_argument("--dependencies-from", type=Path, default=REPO)
    parser.add_argument("--build", action="store_true", help="Rebuild the image before the comparison")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--run", action="store_true", help="Run both arms against the paid model")
    mode.add_argument("--probe-only", action="store_true", help="Build or reuse and audit the image without model calls")
    args = parser.parse_args()
    if args.run and not os.environ.get("DEEPSEEK_API_KEY"):
        parser.error("Export DEEPSEEK_API_KEY before running the comparison")
    config = load_config(args.config, {
        "image": args.image, "cases": args.cases, "repeats": args.repeats,
        "jobs": args.jobs, "max_seconds": args.max_seconds, "variants": list(ARMS),
        "enable_proof_search": False, "proof_tool_guidance": False, "rocq_compile_feedback": True,
    })
    if config["dataset"] != "pvbench":
        parser.error("A PV-bench configuration is required")
    config["image"] = acquire_image(config, args.build, args.dependencies_from)
    audit_image(config["image"])
    check_tool_source(config["image"])
    config["output"] = str(Path(config["output"]) / "rocq-tools-ab")
    if args.probe_only:
        run(config, probe=True, same_runtime=True)
        return
    print(f"Paid A/B: {len(ARMS) * len(config['cases']) * config['repeats']} attempts, "
          f"jobs={config['jobs']}, model={config['model']}", flush=True)
    root = run(config, same_runtime=True, fail_on_attempt_errors=False)
    if not measure(root, config["model"] == "deepseek-flash", arms=ARMS, validate=validate_requests,
                   report="rocq-tools-comparison.json"):
        raise RuntimeError("Some attempts have incomplete usage or infrastructure errors. Partial results were retained.")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        raise SystemExit(130) from None
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(f"Rocq tools A/B failed: {error}") from None
