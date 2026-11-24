#!/usr/bin/env python3
"""Compare DSH with and without rocq_lookup on the same PV-bench inputs."""
from __future__ import annotations

import argparse
from collections import Counter
import csv
import json
import os
from pathlib import Path
import re
import statistics
import subprocess

from build import build
from common import HERE, REPO, docker, load_config, write_json
from runner import LOOKUP_ARMS, run
from test_compile_feedback import first_request

DEFAULT_IMAGE = "dsh-pvbench:rocq-lookup-ab"
DEFAULT_CASES = [
    "Algorithms/matrix_chain_multiplication",
    "Algorithms/counting_sort",
    "Data_structures/binary_indexed_tree",
    "Algorithms/bubble_sort",
    "Algorithms/insertion_sort",
    "Algorithms/sliding_window_maximum",
    "Algorithms/modular_mul",
    "Algorithms/merging_stones",
]
TOKEN_FIELDS = ("cache_hit_read_tokens", "cache_miss_read_tokens", "write_tokens", "cache_creation_input_tokens")
COMPILER = re.compile(r"\b(?:coqc|coqtop)\b|\brocq\s+(?:compile|toplevel)\b")
COQ_QUERY = re.compile(r"(?:^|[^\w.])(?:Check|About|Locate|Print|Search)\s")
SOURCE_SEARCH = re.compile(r"\b(?:rg|grep)\s")
LOCATED_COMPILE_ERROR = re.compile(r'^[ \t]*File "[^"\n]+\.v", lines? \d+(?:-\d+)?'
                                   r'(?:, characters \d+-\d+)?:[ \t]*\r?\n[ \t]*Error:', re.MULTILINE)
SHOW_COMMAND = re.compile(r"\bShow(?:[ \t]+\d+)?[ \t]*\.")


def acquire_image(config: dict, rebuild: bool, dependencies_from: Path) -> str:
    """Build the selected image when absent or explicitly requested, then pin its ID."""
    tag = config["image"]
    inspect = ["docker", "image", "inspect", "--format", "{{.Id}}", tag]
    existing = subprocess.run(inspect, text=True, capture_output=True)
    if rebuild or existing.returncode:
        docker("info", "--format", "{{.ServerVersion}}")
        build(config, dependencies_from)
    image = docker(*inspect[1:]).stdout.strip()
    return image


def audit_image(image: str) -> None:
    """Check the isolated image and its native lookup protocol without using the API."""
    docker("run", "--rm", "--pull=never", "--network", "none", "--read-only", "--cap-drop", "ALL",
           "--tmpfs", "/tmp:rw,nosuid,noexec,mode=1777,size=16m", "--entrypoint", "sh", image, "-euc", r"""
        for path in /opt/project/Evaluation /opt/project/.git /opt/project/.env /var/run/docker.sock /inputs; do
            if test -e "$path"; then echo "Unexpected image path: $path" >&2; exit 1; fi
        done
        test -z "$(find /opt/qcp/Rocq -type f \( -name '*_proof_manual.*' -o -path '*/groundtruth/proof_lib.v' \) -print -quit)"
        test -r /opt/evaluation/lookup-control.mjs
        rg -q 'rocq_lookup' /opt/project/packages/experimental/tool-rocq/lib/index.js
        rg -q 'discard_preflight_target_artifacts' /opt/evaluation/pvbench_grade.py
        cd /tmp
        printf '%s\n' 'Definition lookup_probe := 0.' 'Check lookup_probe.' > LookupProbe.v
        printf '%s' '{"names":["lookup_probe"]}' |
            /opt/proof_state_diff.exe --file /tmp/LookupProbe.v --line 2 --column 1 --no-project --lookup-stdin |
            python3 -c 'import json, sys; result = json.load(sys.stdin); sys.exit(not any(row["availability"] == "available" for row in result.get("matches", [])))'
    """)


def inspect_calls(path: Path) -> dict:
    counts = Counter()
    step = 0
    lookups = set()
    shell_queries = set()
    bash_calls = set()
    if path.is_file():
        with path.open() as stream:
            for line in stream:
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    counts["malformed"] += 1
                    continue
                if event["type"] == "status" and event.get("phase") == "step_start":
                    step += 1
                if event["type"] == "tool_result" and event.get("callId") in bash_calls:
                    result = event.get("result") or ""
                    counts["automatic_contexts"] += "Proof context before the failing sentence (" in result
                    counts["bash_located_error_results"] += bool(LOCATED_COMPILE_ERROR.search(result))
                if event["type"] == "tool_result" and re.match(r"^Alternative \d+ matched \(", event.get("result") or ""):
                    counts["batch_matches"] += 1
                if event["type"] != "tool_call":
                    continue
                tool = event["tool"]
                counts[tool] += 1
                if tool == "rocq_lookup":
                    lookups.add(step)
                if tool == "rocq_try":
                    arguments = event.get("input") or {}
                    file = arguments.get("file")
                    counts["rocq_try_tmp_file_calls"] += isinstance(file, str) and file.startswith("/tmp/")
                    candidates = arguments.get("alternatives")
                    if isinstance(candidates, list):
                        counts["batch_calls"] += 1
                        counts["batch_candidates"] += len(candidates)
                        counts["batch_over_four"] += len(candidates) > 4
                if tool == "bash":
                    bash_calls.add(event["callId"])
                    command = (event.get("input") or {}).get("command", "")
                    counts["bash_show_calls"] += bool(SHOW_COMMAND.search(command))
                    if SOURCE_SEARCH.search(command):
                        counts["bash_source_search"] += 1
                    if COMPILER.search(command):
                        counts["bash_compiler"] += 1
                        if COQ_QUERY.search(command):
                            counts["bash_coq_query"] += 1
                            shell_queries.add(step)
    return {
        "lookup_calls": counts["rocq_lookup"], "try_calls": counts["rocq_try"],
        "inspect_calls": counts["rocq_inspect"], "apply_calls": counts["rocq_apply"],
        "rocq_try_tmp_file_calls": counts["rocq_try_tmp_file_calls"],
        **{key: counts[key] for key in ("batch_calls", "batch_candidates", "batch_over_four", "batch_matches")},
        "automatic_contexts": counts["automatic_contexts"],
        "bash_located_error_results": counts["bash_located_error_results"],
        "bash_show_calls": counts["bash_show_calls"],
        "source_search_calls": counts["grep"] + counts["glob"] + counts["bash_source_search"],
        "read_calls": counts["read"], "bash_compiler_calls": counts["bash_compiler"],
        "bash_coq_query_calls": counts["bash_coq_query"],
        "lookup_steps_followed_by_shell_query": sum(step + 1 in shell_queries for step in lookups),
        "malformed_trace_records": counts["malformed"],
    }


def validate_requests(off: Path, on: Path) -> None:
    if (off / "prompt.txt").read_bytes() != (on / "prompt.txt").read_bytes():
        raise RuntimeError(f"The prompt differs between arms in {off.parent.parent.name}")
    if (off / "config/task.json").read_bytes() != (on / "config/task.json").read_bytes():
        raise RuntimeError(f"The verification input differs between arms in {off.parent.parent.name}")
    baseline, treatment = first_request(off), first_request(on)
    tool = "rocq_lookup"
    if any(entry["name"] == tool for entry in baseline["tools"]) or sum(entry["name"] == tool for entry in treatment["tools"]) != 1:
        raise RuntimeError(f"The lookup declaration did not match the assigned arm in {off.parent.parent.name}")
    if baseline["tools"] != [entry for entry in treatment["tools"] if entry["name"] != tool]:
        raise RuntimeError(f"Other API tool declarations changed in {off.parent.parent.name}")
    for key in ("model", "thinking", "max_tokens", "output_config", "system", "messages"):
        if baseline.get(key) != treatment.get(key):
            raise RuntimeError(f"API {key} differs between arms in {off.parent.parent.name}")


def paired_ratios(pairs: list[tuple[dict, dict]]) -> dict:
    ratios = {}
    for field in ("agent_seconds", "flash_idle_cny", "requests", "reported_tokens"):
        values = [on[field] / off[field] for off, on in pairs if off[field] and on[field]]
        ratios[field] = statistics.geometric_mean(values) if values else None
    return ratios


def measure(root: Path, flash: bool, *, arms=LOOKUP_ARMS, validate=validate_requests, report="lookup-comparison.json",
            comparison="comparison.csv", forbid_baseline_lookup=True) -> bool:
    rows = []
    pairs = {}
    with (root / "attempts.csv").open() as handle:
        for attempt in csv.DictReader(handle):
            if attempt["variant"] not in arms:
                continue
            path = Path(attempt["attempt"])
            result = json.loads((path / "result.json").read_text())
            usage = result["usage"]
            tokens = {key: usage["reported_totals"][key] for key in TOKEN_FIELDS}
            cost = None
            if flash and not tokens["cache_creation_input_tokens"]:
                hit, miss, output, _ = tokens.values()
                cost = (0.02 * hit + miss + 4 * output) / 1_000_000
            row = {
                "arm": result["variant"], "case": result["id"], "repeat": result["repeat"],
                "status": result["status"], "agent_seconds": result["agent_seconds"],
                "usage_complete": usage["usage_complete"], "requests": usage["requests_started"],
                **tokens, "reported_tokens": sum(tokens.values()), "flash_idle_cny": cost,
                **inspect_calls(path / "events.jsonl"), "attempt": str(path),
            }
            rows.append(row)
            pairs.setdefault((row["case"], row["repeat"]), {})[row["arm"]] = row
    if not rows:
        raise RuntimeError("No attempts were recorded")
    with (root / comparison).open("w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)
    print(f"Comparison: {root / comparison}", flush=True)

    comparable = []
    unchecked = 0
    for group in pairs.values():
        if set(group) != set(arms) or any(not row["requests"] for row in group.values()):
            unchecked += 1
            continue
        off, on = (group[arm] for arm in arms)
        validate(Path(off["attempt"]), Path(on["attempt"]))
        if forbid_baseline_lookup and off["lookup_calls"]:
            raise RuntimeError("A baseline attempt called rocq_lookup")
        if all(row["status"] == "pass" and row["usage_complete"] for row in (off, on)):
            comparable.append((off, on))

    totals = {}
    for arm in arms:
        group = [row for row in rows if row["arm"] == arm]
        costs = [row["flash_idle_cny"] for row in group]
        totals[arm] = {
            "attempts": len(group), "passed": sum(row["status"] == "pass" for row in group),
            "incomplete_usage": sum(not row["usage_complete"] for row in group),
            "lookup_users": sum(row["lookup_calls"] > 0 for row in group),
            "malformed_trace_records": sum(row["malformed_trace_records"] for row in group),
            "agent_seconds": sum(row["agent_seconds"] or 0 for row in group),
            "reported_flash_idle_cny": sum(costs) if all(value is not None for value in costs) else None,
            **{key: sum(row[key] for row in group) for key in ("requests", "reported_tokens", "lookup_calls",
              "try_calls", "rocq_try_tmp_file_calls", "inspect_calls", "apply_calls", "automatic_contexts",
              "batch_calls", "batch_candidates", "batch_over_four", "batch_matches",
              "bash_compiler_calls", "bash_coq_query_calls", "bash_located_error_results", "bash_show_calls",
              "source_search_calls", "read_calls")},
        }
        stats = totals[arm]
        print(f"{arm}: {stats['passed']}/{stats['attempts']} passed, {stats['requests']} requests, "
              f"{stats['agent_seconds'] / 60:.2f} agent min, "
              f"{stats['reported_flash_idle_cny']} reported CNY, {stats['lookup_users']} lookup users")
        print(f"  {stats['automatic_contexts']}/{stats['bash_located_error_results']} located-error results with "
              f"automatic proof context, {stats['bash_show_calls']} Bash commands containing Show.")
    ratios = paired_ratios(comparable)
    by_case = {}
    for case in dict.fromkeys(row["case"] for row in rows):
        case_pairs = [(off, on) for off, on in comparable if off["case"] == case]
        by_case[case] = {
            "passed": {arm: sum(row["case"] == case and row["arm"] == arm and row["status"] == "pass" for row in rows)
                       for arm in arms},
            "both_pass_pairs_with_complete_usage": len(case_pairs),
            "paired_geometric_means_on_over_off": paired_ratios(case_pairs),
        }
    baseline, enhanced = (totals[arm] for arm in arms)
    aggregate = {key: enhanced[key] / baseline[key] if baseline[key] and enhanced[key] is not None else None
                 for key in ("agent_seconds", "reported_flash_idle_cny", "requests", "reported_tokens")}
    write_json(root / report, {"totals": totals, "unchecked_pairs": unchecked, "aggregate_ratios_on_over_off": aggregate,
               "both_pass_pairs_with_complete_usage": len(comparable), "paired_geometric_means_on_over_off": ratios,
               "by_case": by_case})
    print(f"Both-pass pairs with complete usage: {len(comparable)}. Unchecked A/B pairs: {unchecked}.")
    for field, value in ratios.items():
        if value is not None:
            print(f"  {field}: {value:.3f}x ({arms[1]} / {arms[0]})")
    print("All-attempt totals:")
    for field, value in aggregate.items():
        if value is not None:
            print(f"  {field}: {value:.3f}x ({arms[1]} / {arms[0]})")
    return not unchecked and all(row["status"] not in ("error", "cancelled") and row["usage_complete"] for row in rows)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=HERE / "config.pvbench.example.json")
    parser.add_argument("--image", default=DEFAULT_IMAGE)
    parser.add_argument("--cases", nargs="+", default=DEFAULT_CASES)
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--jobs", type=int, default=12, help="Total concurrent attempts across both arms")
    parser.add_argument("--max-seconds", type=int)
    parser.add_argument("--dependencies-from", type=Path, default=REPO)
    parser.add_argument("--build", action="store_true", help="Rebuild the image even if it already exists")
    parser.add_argument("--build-only", action="store_true", help="Build and audit the image without model calls")
    args = parser.parse_args()
    if not args.build_only and not os.environ.get("DEEPSEEK_API_KEY"):
        parser.error("Export DEEPSEEK_API_KEY before starting the paid A/B")
    config = load_config(args.config, {
        "image": args.image, "cases": args.cases, "repeats": args.repeats, "jobs": args.jobs,
        "max_seconds": args.max_seconds, "variants": ["tools"], "enable_proof_search": False,
        "proof_tool_guidance": False, "rocq_compile_feedback": True,
    })
    if config["dataset"] != "pvbench":
        parser.error("A PV-bench configuration is required")
    config["image"] = acquire_image(config, args.build or args.build_only, args.dependencies_from)
    audit_image(config["image"])
    print(f"Audited image: {config['image']}", flush=True)
    if args.build_only:
        return
    config["output"] = str(Path(config["output"]) / "lookup-ab")
    print(f"Paid A/B: {2 * len(config['cases']) * config['repeats']} attempts, "
          f"jobs={config['jobs']}, model={config['model']}", flush=True)
    root = run(config, lookup_ab=True, fail_on_attempt_errors=False)
    if not measure(root, config["model"] == "deepseek-flash"):
        raise RuntimeError("Some comparisons have missing usage or infrastructure errors. Partial results were retained.")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        raise SystemExit(130) from None
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(f"Lookup A/B failed: {error}") from None
