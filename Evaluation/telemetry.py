"""Capture cumulative SSE usage once per request and summarize only DeepSeek API calls."""
from __future__ import annotations

import json
from pathlib import Path


class Capture:
    def __init__(self):
        self.buffer = b""
        self.usage = {}
        self.terminal = False

    def feed(self, chunk: bytes) -> None:
        self.buffer += chunk
        while b"\n" in self.buffer:
            line, self.buffer = self.buffer.split(b"\n", 1)
            if not line.startswith(b"data:"):
                continue
            data = line[5:].strip()
            if data == b"[DONE]":
                self.terminal = True
                continue
            try:
                self.event(json.loads(data))
            except (ValueError, TypeError):
                continue  # Malformed SSE remains in the raw response log; usage stays incomplete.

    def event(self, value: dict) -> None:
        if not isinstance(value, dict):
            return
        if value.get("type") == "message_stop":
            self.terminal = True
        usage = value.get("usage") or (value.get("message") or {}).get("usage")
        if isinstance(usage, dict):
            self.usage.update(usage)


def normalize(raw: dict) -> dict:
    """Write means generated output; cache creation is a separate input bucket, when reported."""
    if "prompt_tokens" in raw:
        hit = raw.get("prompt_cache_hit_tokens")
        miss = raw.get("prompt_cache_miss_tokens")
        if miss is None and hit is not None:
            miss = raw["prompt_tokens"] - hit
        output = raw.get("completion_tokens")
    else:
        hit = raw.get("cache_read_input_tokens")
        miss = raw.get("input_tokens")
        output = raw.get("output_tokens")
    values = {"cache_hit_read_tokens": hit, "cache_miss_read_tokens": miss,
              "write_tokens": output, "cache_creation_input_tokens": raw.get("cache_creation_input_tokens")}
    for value in values.values():
        if value is not None and (type(value) is not int or value < 0):
            raise ValueError("Invalid provider token count")
    return values


def summarize(path: Path) -> dict:
    rows, malformed = [], 0
    for line in path.read_text().splitlines() if path.exists() else []:
        if not line.strip():
            continue
        try:
            row = json.loads(line)
            if not isinstance(row, dict) or not {"event", "id", "route"} <= row.keys():
                raise ValueError("Incomplete relay record")
            rows.append(row)
        except ValueError:
            malformed += 1  # A truncated log cannot establish complete billing.
    starts = {r["id"] for r in rows if r["event"] == "start" and r["route"] == "api" and r["inference"]}
    finishes = {r["id"]: r for r in rows if r["event"] == "finish" and r["id"] in starts}
    keys = ("cache_hit_read_tokens", "cache_miss_read_tokens", "write_tokens", "cache_creation_input_tokens")
    totals = {key: sum(r.get("usage", {}).get(key) or 0 for r in finishes.values()) for key in keys}
    known = {key: sum(r.get("usage", {}).get(key) is not None for r in finishes.values()) for key in keys}
    complete = bool(starts) and malformed == 0 and len(starts) == len(finishes) and all(
        r.get("complete") and all(r.get("usage", {}).get(k) is not None for k in keys[:3])
        for r in finishes.values())
    return {"requests_started": len(starts), "requests_finished": len(finishes), "usage_complete": complete,
            "malformed_records": malformed,
            "reported_totals": totals, "requests_with_reported_bucket": known,
            "totals": {k: totals[k] if complete and known[k] == len(starts) else None for k in keys},
            "incomplete_requests": len(starts) - sum(bool(r.get("complete")) for r in finishes.values()),
            "failed_requests": sum(r.get("status", 0) >= 400 or bool(r.get("error")) or not r.get("complete")
                                   for r in finishes.values())}
