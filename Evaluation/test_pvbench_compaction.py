#!/usr/bin/env python3
"""Compare early automatic compaction with compaction off using the paid model."""
from __future__ import annotations

import argparse
from collections import Counter
import csv
import json
import os
from pathlib import Path
from shutil import which
import subprocess
from tempfile import mkdtemp

from common import HERE, REPO, command, docker, load_config, write_json
from runner import run
from test_compile_feedback import first_request

DEFAULT_CASES = ("Data_structures/binary_indexed_tree", "Algorithms/matrix_chain_multiplication")
TOKEN_FIELDS = ("cache_hit_read_tokens", "cache_miss_read_tokens", "write_tokens", "cache_creation_input_tokens")
PROOF_PROGRESS_MARKER = "Saved proof progress: Rocq accepted the close of "


def compact_events(attempt: Path) -> Counter:
    counts = Counter()
    for path in (attempt / "state/sessions").rglob("session*.jsonl*"):
        if path.name.endswith(".jsonl.zstd"):
            log = command(["zstd", "-dcq", path]).stdout
        elif path.name.endswith(".jsonl"):
            log = path.read_text()
        else:
            continue
        progress_calls = {}
        progress = {}
        summarized = set()
        for line in log.splitlines():
            event = json.loads(line)
            kind = event["type"]
            data = event.get("data", {})
            if kind in ("compaction/prune", "compaction/start", "compaction/summary"):
                counts[kind] += 1
            if kind == "compaction/end" and data.get("error") is not None:
                counts["compaction/errors"] += 1
            if kind == "tool/call" and data["name"] in ("rocq_apply", "bash"):
                progress_calls[data["callId"]] = data["name"]
            if kind == "tool/result":
                message = data["message"]
                if message.get("toolCallId") in progress_calls and not message.get("isError") and any(
                    block["type"] == "text" and any(line.startswith(PROOF_PROGRESS_MARKER) for line in block["text"].splitlines())
                    for block in message["content"]
                ):
                    progress[event["seq"]] = progress_calls[message["toolCallId"]]
            if kind == "compaction/summary":
                included = progress.keys() & set(data["shadowedSeqs"])
                summarized.update(included)
                counts["summaries_with_progress"] += bool(included)
        counts["saved_proofs"] += len(progress)
        counts["saved_proofs_in_summaries"] += len(summarized)
        counts["compiler_saved_proofs"] += sum(tool == "bash" for tool in progress.values())
        counts["compiler_saved_proofs_in_summaries"] += sum(progress[seq] == "bash" for seq in summarized)
    return counts


def read_arm(root: Path, arm: str, flash: bool, *, variant: str | None = None) -> dict:
    attempts = {}
    with (root / "attempts.csv").open() as handle:
        for row in csv.DictReader(handle):
            if variant is not None and row["variant"] != variant:
                continue
            path = Path(row["attempt"])
            result = json.loads((path / "result.json").read_text())
            usage = result["usage"]
            tokens = usage["reported_totals"]
            events = compact_events(path)
            cost = None
            if flash and not tokens["cache_creation_input_tokens"]:
                cost = (0.02 * tokens["cache_hit_read_tokens"] + tokens["cache_miss_read_tokens"]
                        + 4 * tokens["write_tokens"]) / 1_000_000
            attempts[(result["id"], result["repeat"])] = {
                "arm": arm, "case": result["id"], "repeat": result["repeat"], "status": result["status"],
                "agent_seconds": result["agent_seconds"], "usage_complete": usage["usage_complete"],
                "requests": usage["requests_started"], **{key: tokens[key] for key in TOKEN_FIELDS},
                "reported_tokens": sum(tokens[key] for key in TOKEN_FIELDS), "reported_flash_idle_cny": cost,
                "compaction_starts": events["compaction/start"], "compaction_summaries": events["compaction/summary"],
                "compaction_prunes": events["compaction/prune"], "compaction_errors": events["compaction/errors"],
                **{key: events[key] for key in (
                    "saved_proofs", "saved_proofs_in_summaries", "summaries_with_progress",
                    "compiler_saved_proofs", "compiler_saved_proofs_in_summaries",
                )},
                "attempt": str(path),
            }
    return attempts


def verify_pair(off: dict, early: dict) -> None:
    if any(row["status"] in ("error", "cancelled") and not row["requests"] for row in (off, early)):
        return
    paths = [Path(row["attempt"]) for row in (off, early)]
    for file in ("prompt.txt", "config/task.json"):
        if (paths[0] / file).read_bytes() != (paths[1] / file).read_bytes():
            raise RuntimeError(f"{file} differs between arms for {off['case']}")
    patches = [json.loads((path / "config/patch.json").read_text()) for path in paths]
    for patch, expected in zip(patches, (False, True)):
        compaction = next(row["config"] for row in patch if row.get("id") == "compaction-basic")
        if compaction.pop("auto") is not expected:
            raise RuntimeError("The rendered compaction configuration does not match the assigned arm")
    if patches[0] != patches[1]:
        raise RuntimeError("The rendered patches differ outside compaction auto mode")
    if not off["requests"] or not early["requests"]:
        return
    requests = [first_request(path) for path in paths]
    for key in ("model", "tools", "thinking", "max_tokens", "output_config"):
        if requests[0].get(key) != requests[1].get(key):
            raise RuntimeError(f"Initial API {key} differs between arms for {off['case']}")


def report(output: Path, roots: dict, flash: bool) -> bool:
    off, early = (read_arm(roots[arm], arm, flash) for arm in ("off", "early"))
    if not off or off.keys() != early.keys():
        raise RuntimeError("The arms did not record the same case/repeat pairs")
    rows = [row for key in sorted(off) for row in (off[key], early[key])]
    with (output / "comparison.csv").open("w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)

    for key in sorted(off):
        verify_pair(off[key], early[key])
    if any(row["compaction_starts"] or row["compaction_prunes"] for row in off.values()):
        raise RuntimeError("The compaction-off arm recorded automatic compaction activity")

    for arm, results in (("off", off), ("early", early)):
        group = list(results.values())
        passed = sum(row["status"] == "pass" for row in group)
        partial = sum(not row["usage_complete"] for row in group)
        tokens = sum(row["reported_tokens"] for row in group)
        elapsed = sum(row["agent_seconds"] or 0 for row in group)
        summaries = sum(row["compaction_summaries"] for row in group)
        prunes = sum(row["compaction_prunes"] for row in group)
        amounts = [row["reported_flash_idle_cny"] for row in group]
        cost = f"CNY {sum(amounts):.4f}, " if all(value is not None for value in amounts) else ""
        print(f"{arm:>5}  pass={passed}/{len(group)}, {cost}{tokens:,} reported tokens, "
              f"{elapsed / 60:.2f} agent minutes, {summaries} summaries, {prunes} prunes, {partial} incomplete usage records")
    if not any(row["compaction_summaries"] or row["compaction_prunes"] for row in early.values()):
        print("Early compaction did not modify history. This run cannot measure its effect.")
        return False
    return all(row["status"] not in ("error", "cancelled") and row["usage_complete"]
               and not row["compaction_errors"] for row in rows)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=HERE / "config.pvbench.example.json")
    parser.add_argument("--image", default="dsh-pvbench:compile-feedback-audit")
    parser.add_argument("--cases", nargs="+", default=list(DEFAULT_CASES))
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--jobs", type=int, default=2, help="Concurrent attempts within one arm")
    parser.add_argument("--max-seconds", type=int)
    parser.add_argument("--early-first", action="store_true", help="Reverse the order of the two arms")
    args = parser.parse_args()
    if which("zstd") is None:
        parser.error("zstd is required to count compaction events in recorded sessions")
    if not os.environ.get("DEEPSEEK_API_KEY"):
        parser.error("Export DEEPSEEK_API_KEY before starting the paid A/B")
    config = load_config(args.config, {
        "image": args.image, "cases": args.cases, "repeats": args.repeats, "jobs": args.jobs,
        "max_seconds": args.max_seconds, "variants": ["tools"], "enable_proof_search": False,
        "proof_tool_guidance": False, "rocq_compile_feedback": True,
    })
    if config["dataset"] != "pvbench":
        parser.error("A PV-bench evaluation configuration is required")
    image = docker("image", "inspect", "--format", "{{.Id}}", config["image"]).stdout.strip()
    parent = REPO / config["output"] / "compaction"
    parent.mkdir(parents=True, exist_ok=True)
    output = Path(mkdtemp(prefix="ab-", dir=parent)).resolve()
    print(f"Paid A/B: {2 * len(config['cases']) * config['repeats']} attempts with {config['model']}. Results: {output}", flush=True)
    roots = {}
    for arm in (("early", "off") if args.early_first else ("off", "early")):
        roots[arm] = run({**config, "image": image, "output": str(output / arm), "compaction_trial": arm},
                         fail_on_attempt_errors=False)
    write_json(output / "runs.json", {arm: str(path) for arm, path in roots.items()})
    print(f"Comparison: {output / 'comparison.csv'}", flush=True)
    if not report(output, roots, config["model"] == "deepseek-flash"):
        raise RuntimeError("The A/B run has missing measurements, compaction failures or no compaction activity")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        raise SystemExit(130) from None
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(f"Compaction A/B failed: {error}") from None
