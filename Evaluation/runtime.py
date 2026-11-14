"""Start the supported headless profile after setup, retaining an exact monotonic task interval."""
from __future__ import annotations

import json
import os
from pathlib import Path
import signal
import subprocess
import time


def main():
    spec = json.loads(Path("/config/runtime.json").read_text())
    if spec.get("probe"):
        from probe import run_probe
        run_probe()
        return
    os.chdir("/work")
    argv = ["node", "/opt/native/node_modules/@deepseek-ai/dsh/lib/bin.js" if spec["variant"] == "native"
            else "/opt/project/apps/cli/lib/bin.js", "--profile", "headless", "--patch", "/config/patch.json",
            "--json"]
    if spec["variant"] == "tools":
        argv.extend(["--permission-mode", "danger-full-access", "--approval-policy", "never"])
    env = os.environ.copy()
    env.update(HOME="/state", DSH_HOME="/state", DSH_TELEMETRY_DISABLED="1", DSH_PERMISSION_MODE="danger-full-access")
    # stdin avoids exposing a large prompt through process argv and uses the public headless entry point.
    started = time.monotonic()
    Path("/state/timing.json").write_text(json.dumps({"started_at": time.time(), "running": True}))
    process = subprocess.Popen(argv, stdin=subprocess.PIPE, env=env, start_new_session=True)
    timed_out = False
    try:
        process.communicate(spec["prompt"].encode(), timeout=spec["max_seconds"])
    except subprocess.TimeoutExpired:
        timed_out = True
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate()
    seconds = time.monotonic() - started
    Path("/state/timing.json").write_text(json.dumps({"agent_seconds": seconds,
        "agent_exit_code": process.returncode, "agent_timeout": timed_out, "running": False}) + "\n")
    raise SystemExit(124 if timed_out else process.returncode)


if __name__ == "__main__":
    main()
