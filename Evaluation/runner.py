"""One fresh workspace, state home, firewall, and model relay per attempt."""
from __future__ import annotations

import csv
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import time
from urllib.parse import urlsplit
import uuid

from common import REPO, docker, limits, mount, write_json
from datasets import DATASETS
from patches import patch
from telemetry import summarize
from logs import export_transcript


def image_file(config: dict, name: str) -> str:
    return docker("run", "--rm", "--network", "none", "--entrypoint", "cat", config["image"],
                  "/opt/evaluation/" + name).stdout


def verify_job(config: dict, inputs: Path, workspace: Path, result: Path, mode: str) -> int:
    name = "dsh-eval-check-" + uuid.uuid4().hex[:16]
    verifier = DATASETS[config["dataset"]].verification_command(mode, config["grade_seconds"])
    argv = ["docker", "run", "--rm", "--name", name, "--network", "none", "--cap-drop", "ALL",
            "--user", f"{os.getuid()}:{os.getgid()}", *limits(config), *mount(inputs, "/inputs", True),
            *mount(workspace, "/work" if mode == "preflight" else "/submission", mode != "preflight"),
            *mount(result, "/result"), "--entrypoint", verifier[0], config["image"], *verifier[1:]]
    with (result / f"{mode}.log").open("w") as log:
        process = subprocess.Popen(argv, stdout=log, stderr=subprocess.STDOUT)
        try:
            return process.wait(timeout=config["setup_seconds"] if mode == "preflight" else config["grade_seconds"])
        finally:
            docker_remove(name)
            if process.poll() is None:
                process.wait(timeout=15)


def docker_remove(name: str) -> None:
    subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=30)


def run_attempt(config: dict, inputs: Path, metadata: dict, attempt: Path, variant: str,
                templates: list, probe=False) -> dict:
    attempt.mkdir(parents=True)
    for directory in ("workspace", "state", "api", "config", "relay-config"):
        (attempt / directory).mkdir()
    shutil.copytree(inputs / "workspace", attempt / "workspace", dirs_exist_ok=True)
    # Profiles are initialized at image build time, when npm/network access is permitted.
    exporter = "dsh-eval-home-" + uuid.uuid4().hex[:16]
    try:
        docker("create", "--name", exporter, config["image"])
        docker("cp", f"{exporter}:/opt/{variant}-home/.", str(attempt / "state"))
    finally:
        docker_remove(exporter)
    token = secrets.token_hex(32)
    settings = {"token": token, "variant": variant, "api_url": config["deepseek_base_url"],
                "local_url": config["local_base_url"], "model": config["model"],
                "local_model": config["local_model"],
                "local_server_output_budget": config["search_max_output_tokens"] is None, "upstream_timeout": config["max_seconds"] + 30}
    write_json(attempt / "relay-config/settings.json", settings)
    write_json(attempt / "config/task.json", metadata)
    write_json(attempt / "config/patch.json", patch(config, variant, templates, metadata["compile_args"]))
    prompt = "" if probe else DATASETS[config["dataset"]].prompt(metadata, variant)
    (attempt / "prompt.txt").write_text(prompt)
    write_json(attempt / "config/runtime.json", {"variant": variant, "prompt": prompt,
               "max_seconds": config["max_seconds"], "probe": probe})
    identity = uuid.uuid4().hex[:16]
    network, relay, agent = ("dsh-eval-net-" + identity, "dsh-eval-relay-" + identity, "dsh-eval-agent-" + identity)
    local_bridge = "dsh-eval-local-" + identity
    result = {"variant": variant, "id": metadata["id"], "split": metadata.get("split", config["split"]), "dataset": config["dataset"], "attempt": str(attempt),
              "status": "error", "agent_seconds": None, "agent_timeout": False}
    env = os.environ.copy()
    for name in ("HTTP_PROXY", "HTTPS_PROXY"):
        if not env.get(name) and env.get(name.lower()):
            env[name] = env[name.lower()]
    if probe:
        env["DEEPSEEK_API_KEY"] = "isolation-probe-no-api-call"
    created_network = False
    try:
        docker("network", "create", "--internal", network)
        created_network = True
        # Host networking is confined to a credential-protected, local-model-only relay.
        # This reaches a model bound to 127.0.0.1 without exposing host routing to the agent.
        if variant == "tools" and urlsplit(config["local_base_url"]).hostname in ("127.0.0.1", "localhost", "::1"):
            bridge_config = attempt / "local-config"
            bridge_config.mkdir()
            write_json(bridge_config / "settings.json", {**settings, "enabled_routes": ["local"]})
            docker("run", "-d", "--name", local_bridge, "--network", "host", "--cap-drop", "ALL",
                   "--user", f"{os.getuid()}:{os.getgid()}", *limits(config),
                   "--env", "DEEPSEEK_API_KEY=unused", "--env", "STRATA_API_KEY", "--env", "EVAL_RELAY_PORT=0",
                   "--env", "EVAL_READY_FILE=/logs/local-ready.json", "--env", "NO_PROXY=*",
                   *mount(attempt / "api", "/logs"), *mount(bridge_config, "/relay-config", True),
                   "--entrypoint", "python3", config["image"], "/opt/evaluation/relay.py", env=env)
            deadline = time.monotonic() + 30
            ready = attempt / "api/local-ready.json"
            while not ready.exists():
                if time.monotonic() >= deadline:
                    raise RuntimeError("Host local-model relay did not become ready")
                time.sleep(0.1)
            port = json.loads(ready.read_text())["port"]
            settings["local_url"] = f"http://host.docker.internal:{port}/local/v1"
            write_json(attempt / "relay-config/settings.json", settings)
            env["STRATA_API_KEY"] = token
        docker("run", "-d", "--name", relay, "--network", "bridge", "--add-host", "host.docker.internal:host-gateway",
               "--cap-drop", "ALL", "--user", f"{os.getuid()}:{os.getgid()}", *limits(config),
               "--env", "DEEPSEEK_API_KEY", "--env", "STRATA_API_KEY", "--env", "HTTP_PROXY", "--env", "HTTPS_PROXY",
               "--env", "NO_PROXY=host.docker.internal,localhost,127.0.0.1",
               *mount(attempt / "api", "/logs"), *mount(attempt / "relay-config", "/relay-config", True),
               "--entrypoint", "python3", config["image"], "/opt/evaluation/relay.py", env=env)
        docker("network", "connect", network, relay)
        info = json.loads(docker("inspect", relay).stdout)[0]
        ip = info["NetworkSettings"]["Networks"][network]["IPAddress"]
        deadline = time.monotonic() + 30
        while True:
            try:
                docker("exec", relay, "python3", "-c",
                       "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health',timeout=1).read()")
                break
            except RuntimeError:
                if time.monotonic() >= deadline:
                    raise RuntimeError("Relay did not become ready; see relay.log") from None
                time.sleep(0.2)
        argv = ["docker", "run", "--rm", "--name", agent, "--network", network, "--cap-drop", "ALL",
                "--cap-add", "NET_ADMIN", "--cap-add", "SETUID", "--cap-add", "SETGID", "--cap-add", "SETPCAP",
                *limits(config), "--sysctl", "net.ipv6.conf.all.disable_ipv6=1", "--dns", "127.0.0.1",
                "--add-host", f"evaluation-relay:{ip}", "--env", f"EVAL_RELAY_IP={ip}",
                "--env", f"EVAL_UID={os.getuid()}", "--env", f"EVAL_GID={os.getgid()}",
                "--env", f"DEEPSEEK_API_KEY={token}", "--env", f"STRATA_API_KEY={token}",
                "--env", "DSH_TELEMETRY_DISABLED=1", *mount(attempt / "workspace", "/work"),
                *mount(attempt / "state", "/state"), *mount(attempt / "config", "/config", True), config["image"]]
        with (attempt / "events.jsonl").open("w") as stdout, (attempt / "agent.stderr.log").open("w") as stderr:
            process = subprocess.Popen(argv, stdout=stdout, stderr=stderr)
            try:
                code = process.wait(timeout=config["setup_seconds"] + config["max_seconds"] + 20)
            finally:
                docker_remove(agent)
                if process.poll() is None:
                    process.wait(timeout=15)
        if probe:
            result["status"] = "probe_pass" if code == 0 else "error"
        else:
            timing_file = attempt / "state/timing.json"
            if timing_file.exists():
                result.update(json.loads(timing_file.read_text()))
            if result.get("running", True):
                raise RuntimeError("Agent did not finish normally; see agent.stderr.log")
            result["container_exit_code"] = code
            verify_job(config, inputs, attempt / "workspace", attempt, "grade")
            result.update(json.loads((attempt / "grade.json").read_text()))
    except (RuntimeError, OSError, subprocess.TimeoutExpired) as error:
        result.update(status="error", error=str(error))
    finally:
        docker_remove(agent)
        # Drain in-flight streamed responses, including their final billed usage.
        subprocess.run(["docker", "stop", "--time", "15", relay], capture_output=True, timeout=30)
        logs = subprocess.run(["docker", "logs", relay], capture_output=True, text=True, timeout=30)
        (attempt / "relay.log").write_text(logs.stdout + logs.stderr)
        docker_remove(relay)
        subprocess.run(["docker", "stop", "--time", "15", local_bridge], capture_output=True, timeout=30)
        bridge_logs = subprocess.run(["docker", "logs", local_bridge], capture_output=True, text=True, timeout=30)
        (attempt / "local-relay.log").write_text(bridge_logs.stdout + bridge_logs.stderr)
        docker_remove(local_bridge)
        if created_network:
            subprocess.run(["docker", "network", "rm", network], capture_output=True, timeout=30)
        result["usage"] = summarize(attempt / "api/calls.jsonl")
        export_transcript(attempt)
        if not probe:
            classify_result(result)
        write_json(attempt / "usage.json", result["usage"])
        write_json(attempt / "result.json", result)
    return result



def classify_result(result: dict) -> None:
    """Keep proof verdicts while distinguishing agent exits from unsuccessful proofs."""
    result["agent_error"] = not result["agent_timeout"] and result.get("agent_exit_code") not in (None, 0)
    if result["status"] != "pass" and (result["agent_error"] or (
            result["usage"]["requests_started"] == 0 and not result["agent_timeout"])):
        result.update(status="error", error="Agent/API failure; inspect agent.stderr.log and api/calls.jsonl")


def report(root: Path, results: list[dict]) -> None:
    keys = ("cache_hit_read_tokens", "cache_miss_read_tokens", "write_tokens", "cache_creation_input_tokens")
    with (root / "attempts.csv").open("w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=["id", "variant", "repeat", "status", "agent_seconds", "agent_timeout",
                                                       "usage_complete", *keys, "attempt"])
        writer.writeheader()
        for result in results:
            writer.writerow({**{k: result.get(k) for k in writer.fieldnames if k in result},
                             "usage_complete": result["usage"]["usage_complete"], **result["usage"]["totals"]})
    summary = []
    groups = sorted({(r["id"], r["variant"]) for r in results})
    for theorem_id, variant in groups:
        group = [r for r in results if (r["id"], r["variant"]) == (theorem_id, variant)]
        successes = sum(r["status"] == "pass" for r in group)
        elapsed = [r["agent_seconds"] for r in group if r["agent_seconds"] is not None]
        summary.append({"id": theorem_id, "variant": variant, "attempts": len(group), "successes": successes,
                        "errors": sum(r["status"] == "error" for r in group), "success_rate": successes / len(group),
                        "mean_agent_seconds": sum(elapsed) / len(elapsed) if elapsed else None,
                        "api_usage_complete": all(r["usage"]["usage_complete"] for r in group),
                        "reported_api_totals": {k: sum(r["usage"]["reported_totals"][k] for r in group) for k in keys}})
    write_json(root / "summary.json", summary)
    with (root / "summary.csv").open("w", newline="") as handle:
        fields = ["id", "variant", "attempts", "successes", "errors", "success_rate", "mean_agent_seconds", "api_usage_complete"]
        writer = csv.DictWriter(handle, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(summary)


def run(config: dict, probe=False) -> Path:
    if os.getuid() == 0:
        raise ValueError("Run the orchestrator as a non-root user with Docker access")
    if not probe and not os.environ.get("DEEPSEEK_API_KEY"):
        raise ValueError("Export DEEPSEEK_API_KEY before starting evaluation")
    root = (REPO / config["output"] / (time.strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:8])).resolve()
    root.mkdir(parents=True)
    root.chmod(0o700)
    write_json(root / "config.json", config)
    write_json(root / "image.json", json.loads(docker("image", "inspect", config["image"]).stdout)[0]["Id"])
    (root / "versions.json").write_text(image_file(config, "versions.json"))
    templates = json.loads(image_file(config, "tools-template.json"))
    results = []
    for theorem_id in ([0] if probe else (config["cases"] if config["dataset"] == "pvbench" else config["ids"])):
        inputs = root / f"inputs/{theorem_id}"
        if probe:
            inputs.mkdir(parents=True)
            (inputs / "workspace").mkdir()
            metadata = {"id": 0, "compile_args": [], "target": "Probe.v", "check_command": ["coqc", "Probe.v"]}
        else:
            print(f"Preparing {config['dataset']}:{theorem_id} (agent timer has not started)", flush=True)
            metadata = DATASETS[config["dataset"]].prepare(config, theorem_id, inputs)
            if verify_job(config, inputs, inputs / "workspace", inputs, "preflight"):
                raise RuntimeError(f"Compiler preflight failed: {inputs / 'preflight.log'}")
        for repeat in range(1, (1 if probe else config["repeats"]) + 1):
            for variant in config["variants"]:
                attempt = root / f"{theorem_id}/{variant}/{repeat:03d}"
                print(f"Starting id={theorem_id} variant={variant} repeat={repeat}: {attempt}", flush=True)
                result = run_attempt(config, inputs, metadata, attempt, variant, templates, probe=probe)
                result["repeat"] = repeat
                write_json(attempt / "result.json", result)
                results.append(result)
                report(root, results)
                print(f"{result['status']} agent_seconds={result['agent_seconds']} usage_complete={result['usage']['usage_complete']}", flush=True)
    print(f"Results: {root}", flush=True)
    if any(result["status"] == "error" for result in results):
        raise RuntimeError(f"Evaluation infrastructure/agent errors occurred; inspect per-attempt logs in {root}")
    return root
