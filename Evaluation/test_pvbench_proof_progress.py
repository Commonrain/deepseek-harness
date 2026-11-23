#!/usr/bin/env python3
"""Compare proof-progress-aware and ordinary compaction on the same agent tasks."""
from __future__ import annotations

import argparse
import csv
import json
import os
from pathlib import Path
from shutil import which
from statistics import geometric_mean
import subprocess

from common import HERE, REPO, docker, load_config, write_json
from runner import PROOF_PROGRESS_ARMS, run
from test_compile_feedback import first_request
from test_pvbench_compaction import TOKEN_FIELDS, read_arm
from test_pvbench_lookup import acquire_image, audit_image
from test_pvbench_tools import check_tool_source

PROMPT_MARKER = "In a context checkpoint, retain Saved proof progress entries"
METRICS = ("agent_seconds", "requests", "reported_tokens", "reported_flash_idle_cny")
DEFAULT_CASES = (
    "Data_structures/binary_indexed_tree",
    "Algorithms/matrix_chain_multiplication",
    "Algorithms/counting_sort",
    "Algorithms/bubble_sort",
    "Algorithms/insertion_sort",
    "Algorithms/sliding_window_maximum",
)


def audit_proof_progress(image: str) -> None:
    """Verify that the image's native backend can report a checked proof close."""
    result = docker("run", "--rm", "--pull=never", "--network", "none", "--read-only", "--cap-drop", "ALL",
                    "--tmpfs", "/tmp:rw,nosuid,noexec,mode=1777,size=16m", "--entrypoint", "sh", image, "-euc", r"""
        cd /tmp
        printf '%s\n' 'Lemma probe : True.' 'Proof.' '  exact I.' 'Qed.' > Proof.v
        printf '%s\n' 'exact I.' 'Qed.' | /opt/proof_state_diff.exe \
          --file Proof.v --line 3 --column 3 --no-project --try-stdin
    """)
    if json.loads(result.stdout).get("closedProof") != "probe":
        raise RuntimeError("The image's native backend lacks proof-close reporting. Rebuild with --build.")


def verify_pair(off: dict, on: dict) -> None:
    """Verify equal task inputs and options except for the proof-progress treatment."""
    paths = [Path(row["attempt"]) for row in (off, on)]
    for name in ("prompt.txt", "config/task.json"):
        if (paths[0] / name).read_bytes() != (paths[1] / name).read_bytes():
            raise RuntimeError(f"The {name} input differs between arms at {paths[0]}")
    patches = [json.loads((path / "config/patch.json").read_text()) for path in paths]
    for patch, expected in zip(patches, (False, True)):
        rocq = next(entry["config"] for row in patch for entry in row.get("insert", []) if entry["id"] == "tool-rocq")
        if rocq.pop("proofProgress") is not expected:
            raise RuntimeError("The rendered proofProgress option does not match the assigned arm")
    if patches[0] != patches[1]:
        raise RuntimeError("The rendered patches differ outside proofProgress")
    requests = [first_request(path) for path in paths]
    for key in ("model", "tools", "thinking", "max_tokens", "output_config", "messages"):
        if requests[0].get(key) != requests[1].get(key):
            raise RuntimeError(f"The initial API {key} differs between arms at {paths[0]}")
    for request, expected in zip(requests, (False, True)):
        if (PROMPT_MARKER in json.dumps(request.get("system"))) is not expected:
            raise RuntimeError("The proof-progress prompt does not match the assigned arm")
    if off["saved_proofs"]:
        raise RuntimeError("A disabled arm recorded proof progress")


def report(root: Path, flash: bool, expected_pairs: int) -> bool:
    off, on = (read_arm(root, arm, flash, variant=arm) for arm in PROOF_PROGRESS_ARMS)
    paired_keys = sorted(off.keys() & on.keys())
    rows = [*off.values(), *on.values()]
    if not rows:
        raise RuntimeError("No attempts were recorded")
    with (root / "comparison.csv").open("w", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)

    checked = []
    for key in paired_keys:
        baseline, treatment = off[key], on[key]
        if baseline["requests"] and treatment["requests"]:
            verify_pair(baseline, treatment)
            checked.append((baseline, treatment))
    both_pass = [(a, b) for a, b in checked if a["status"] == b["status"] == "pass"
                 and a["usage_complete"] and b["usage_complete"]]

    totals = {}
    for arm, attempts in zip(PROOF_PROGRESS_ARMS, (off, on)):
        group = list(attempts.values())
        billed = [row["reported_flash_idle_cny"] for row in group]
        stats = {
            "attempts": len(group), "passed": sum(row["status"] == "pass" for row in group),
            "incomplete_usage": sum(not row["usage_complete"] for row in group),
            "reported_flash_idle_cny": sum(billed) if group and all(value is not None for value in billed) else None,
            **{key: sum(row[key] or 0 for row in group) for key in (
                "agent_seconds", "requests", "reported_tokens", *TOKEN_FIELDS, "compaction_summaries",
                "compaction_prunes", "compaction_errors", "saved_proofs", "saved_proofs_in_summaries",
                "summaries_with_progress", "compiler_saved_proofs", "compiler_saved_proofs_in_summaries",
            )},
        }
        totals[arm] = stats
        print(f"{arm} pass={stats['passed']}/{stats['attempts']}, {stats['agent_seconds'] / 60:.2f} agent min, "
              f"{stats['requests']} requests, {stats['reported_tokens']:,} tokens, "
              f"CNY {stats['reported_flash_idle_cny']}, {stats['compaction_summaries']} summaries, "
              f"{stats['saved_proofs']} saved proof records, {stats['saved_proofs_in_summaries']} included in summaries "
              f"({stats['compiler_saved_proofs_in_summaries']} from compiler runs)")

    ratios = {}
    for key in METRICS:
        values = [b[key] / a[key] for a, b in both_pass if a[key] and b[key]]
        ratios[key] = geometric_mean(values) if values else None
    exposed = sum(row["saved_proofs_in_summaries"] > 0 for row in on.values())
    write_json(root / "proof-progress-comparison.json", {
        "totals": totals, "expected_pairs": expected_pairs, "validated_pairs": len(checked),
        "both_pass_pairs_with_complete_usage": len(both_pass), "paired_geometric_means_on_over_off": ratios,
        "treatment_attempts_with_progress_in_summaries": exposed,
    })
    print(f"Comparison: {root / 'proof-progress-comparison.json'}")
    if not exposed:
        print("No verified proof record entered a summary. This run does not measure progress-aware summarization.")
    return (len(checked) == expected_pairs and
            all(row["status"] not in ("error", "cancelled") and row["usage_complete"] and not row["compaction_errors"]
                for row in rows))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=HERE / "config.pvbench.example.json")
    parser.add_argument("--image", default="dsh-pvbench:rocq-proof-progress-ab")
    parser.add_argument("--cases", nargs="+", default=list(DEFAULT_CASES), help="PV-bench cases, default: six cases")
    parser.add_argument("--repeats", type=int, default=2)
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--max-seconds", type=int)
    parser.add_argument("--dependencies-from", type=Path, default=REPO)
    parser.add_argument("--build", action="store_true", help="Rebuild the image even if it exists")
    parser.add_argument("--normal-pressure", action="store_true", help="Use the configured profile thresholds instead of early pressure")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--run", action="store_true", help="Run the paid comparison")
    mode.add_argument("--build-only", action="store_true", help="Build and audit without model calls")
    args = parser.parse_args()
    if args.run and (which("zstd") is None or not os.environ.get("DEEPSEEK_API_KEY")):
        parser.error("Running the comparison requires zstd and DEEPSEEK_API_KEY")
    config = load_config(args.config, {
        "image": args.image, "cases": args.cases, "repeats": args.repeats, "jobs": args.jobs,
        "max_seconds": args.max_seconds, "variants": ["tools"], "enable_proof_search": False,
        "proof_tool_guidance": False, "rocq_compile_feedback": True,
    })
    if config["dataset"] != "pvbench":
        parser.error("A PV-bench configuration is required")
    config["compaction_trial"] = None if args.normal_pressure else "early"
    config["image"] = acquire_image(config, args.build or args.build_only, args.dependencies_from)
    audit_image(config["image"])
    check_tool_source(config["image"])
    audit_proof_progress(config["image"])
    print(f"Audited image: {config['image']}", flush=True)
    if args.build_only:
        return
    config["output"] = str(Path(config["output"]) / "proof-progress-ab")
    expected = len(config["cases"]) * config["repeats"]
    print(f"Paid comparison: {expected * 2} attempts, jobs={config['jobs']}, model={config['model']}", flush=True)
    root = run(config, same_runtime=True, proof_progress_ab=True, fail_on_attempt_errors=False)
    if not report(root, config["model"] == "deepseek-flash", expected):
        raise RuntimeError("The comparison has incomplete usage, invalid pairs, or infrastructure failures. Results were retained.")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        raise SystemExit(130) from None
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(f"Proof progress A/B failed: {error}") from None
