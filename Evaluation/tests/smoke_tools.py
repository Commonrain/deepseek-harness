#!/usr/bin/env python3
"""Opt-in real-model check of both added tools through the isolated CoqStoq agent flow."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import HERE, load_config
from datasets import CoqStoq, DATASETS
from runner import run


class ToolSmoke(CoqStoq):
    def prompt(self, metadata: dict, variant: str) -> str:
        return super().prompt(metadata, variant) + (
            "\nThis is a tool-integration smoke check. Before editing the proof, you must call both tools:\n"
            f"1. Call rocq_inspect with file={metadata['target']}, line={metadata['proof_prefix'].count(chr(10)) + 1}, "
            "column=1, changes=prefix, to obtain the current proof context.\n"
            "2. Call proof_search with a self-contained semantic query about this theorem; "
            "ask the read-only local model to search only .v files in the current project for relevant lemmas.\n"
            "Read both results, then complete and compile the proof.\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=HERE / "config.example.json")
    parser.add_argument("--id", type=int, default=1)
    parser.add_argument("--max-seconds", type=int, default=240)
    args = parser.parse_args()
    config = load_config(args.config, {"ids": [args.id], "repeats": 1, "variants": ["tools"],
                                      "max_seconds": args.max_seconds, "enable_proof_search": True})
    config["output"] = str(Path(config["output"]) / "tools-smoke")
    previous = DATASETS["coqstoq"]
    DATASETS["coqstoq"] = ToolSmoke()
    try:
        root = run(config)
    finally:
        DATASETS["coqstoq"] = previous
    attempt = root / str(args.id) / "tools/001"
    events = [json.loads(line) for line in (attempt / "events.jsonl").read_text().splitlines() if line.startswith("{")]
    calls = {event["callId"]: event["tool"] for event in events if event.get("type") == "tool_call"}
    completed = {calls.get(event["callId"]) for event in events
                 if event.get("type") == "tool_result" and event.get("status") == "completed"}
    required = {"rocq_inspect", "proof_search"}
    if not required <= completed:
        raise RuntimeError(f"Missing successful tool calls: {required - completed}; inspect {attempt / 'transcript.log'}")
    result = json.loads((attempt / "result.json").read_text())
    if result["status"] != "pass":
        raise RuntimeError(f"Tool calls completed but the proof failed: {attempt}")
    print(f"Both tools completed and the proof passed: {root}")


if __name__ == "__main__":
    main()
