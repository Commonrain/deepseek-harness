"""Produce a readable parent-agent transcript while retaining original JSON and session logs."""
import json
from pathlib import Path


def export_transcript(attempt: Path) -> None:
    source = attempt / "events.jsonl"
    if not source.exists():
        return
    with (attempt / "transcript.log").open("w") as output:
        for line in source.read_text().splitlines():
            try:
                event = json.loads(line)
            except ValueError:
                output.write(line + "\n")
                continue  # Preserve non-JSON startup diagnostics in the readable transcript.
            if not isinstance(event, dict):
                output.write(line + "\n")
                continue
            kind = event.get("type", "event")
            output.write(f"\n[{kind}]\n")
            if kind in ("thinking", "text", "final"):
                output.write(event.get("text", "") + "\n")
            elif kind == "tool_call":
                output.write(str(event.get("tool", "")) + " " + str(event.get("callId", "")) + "\n")
                output.write(json.dumps(event.get("input"), ensure_ascii=False, indent=2) + "\n")
            elif kind == "tool_result":
                output.write(str(event.get("callId", "")) + " " + str(event.get("status", "")) + "\n")
                output.write(str(event.get("result", "")) + "\n")
            else:
                output.write(json.dumps(event, ensure_ascii=False) + "\n")
