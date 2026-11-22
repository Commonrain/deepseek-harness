"""Configuration and process helpers shared by the offline evaluation commands."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import re
from urllib.parse import urlsplit, urlunsplit

HERE = Path(__file__).resolve().parent
REPO = HERE.parent


def write_json(path: Path, value) -> None:
    """Atomically publish a JSON result in an existing parent directory."""
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
    temporary.replace(path)


def command(argv, **kwargs) -> subprocess.CompletedProcess:
    """Run an argv without a shell and retain diagnostics on failure."""
    result = subprocess.run(list(map(str, argv)), text=True, capture_output=True, **kwargs)
    if result.returncode:
        raise RuntimeError(f"Command failed ({result.returncode}): {argv[0]}\n{result.stderr[-6000:]}")
    return result


def docker(*args, **kwargs) -> subprocess.CompletedProcess:
    return command(["docker", *args], **kwargs)


def mount(source: Path, target: str, readonly=False) -> list[str]:
    source = source.resolve()
    if "," in str(source):
        raise ValueError("Docker bind paths cannot contain commas")
    return ["--mount", f"type=bind,source={source},target={target}" + (",readonly" if readonly else "")]


def endpoint(value: str) -> str:
    """Accept only fixed HTTP(S) upstream roots without embedded credentials."""
    parsed = urlsplit(value)
    if (parsed.scheme not in ("http", "https") or not parsed.hostname
            or parsed.username is not None or parsed.password is not None
            or parsed.query or parsed.fragment or ".." in parsed.path.split("/")):
        raise ValueError("Model base URL must be HTTP(S), with no credentials, query, or fragment")
    return value.rstrip("/")


def messages_endpoint(value: str) -> str:
    """Map official Chat Completions URLs to the same provider's Messages root."""
    value = endpoint(value)
    parsed = urlsplit(value)
    if parsed.hostname == "api.deepseek.com" and parsed.path in ("", "/v1", "/chat/completions", "/v1/chat/completions"):
        return urlunsplit((parsed.scheme, parsed.netloc, "/anthropic", "", ""))
    if parsed.path.endswith("/chat/completions"):
        raise ValueError("deepseek_base_url must use a Messages-compatible root, not a Chat Completions endpoint")
    if parsed.path.endswith("/messages"):
        return value[:-len("/messages")]
    return value


def load_config(path: Path, overrides=None) -> dict:
    config = json.loads((HERE / "config.example.json").read_text())
    supplied = json.loads(path.read_text())
    if not isinstance(supplied, dict) or set(supplied) - set(config):
        raise ValueError("Configuration must be an object containing only documented keys")
    config.update(supplied)
    config.update({k: v for k, v in (overrides or {}).items() if v is not None})
    for field in ("enable_proof_search", "proof_tool_guidance", "rocq_compile_feedback"):
        if type(config[field]) is not bool:
            raise ValueError(f"{field} must be a boolean")
    if config["compaction_trial"] not in (None, "off", "early"):
        raise ValueError("compaction_trial must be null, off, or early")
    for field in ("repeats", "jobs", "max_seconds", "setup_seconds", "grade_seconds", "cpus", "pids_limit",
                  "local_context_window"):
        if type(config[field]) is not int or config[field] < 1:
            raise ValueError(f"{field} must be a positive integer")
    for field in ("search_timeout_seconds", "search_max_output_tokens", "search_max_calls", "search_max_results"):
        value = config[field]
        if value is not None and (type(value) is not int or value < 1):
            raise ValueError(f"{field} must be null (no evaluation limit) or a positive integer")
    if type(config["request_max_retries"]) is not int or config["request_max_retries"] < 0:
        raise ValueError("request_max_retries must be a nonnegative integer")
    output_limit = config["max_output_tokens"]
    if output_limit is not None and (type(output_limit) is not int or output_limit < 1):
        raise ValueError("max_output_tokens must be null (provider default) or a positive integer")
    if (not isinstance(config["ids"], list) or not config["ids"]
            or any(type(i) is not int or i < 0 for i in config["ids"])):
        raise ValueError("ids must be a nonempty list of nonnegative integers")
    if len(config["ids"]) != len(set(config["ids"])):
        raise ValueError("ids must not contain duplicates; use repeats")
    if (not isinstance(config["variants"], list) or not config["variants"]
            or len(set(config["variants"])) != len(config["variants"])
            or set(config["variants"]) - {"native", "tools"}):
        raise ValueError("variants must contain native and/or tools, without duplicates")
    if config["split"] not in ("test", "validation", "cutoff"):
        raise ValueError("split must be test, validation, or cutoff")
    if config["dataset"] not in ("coqstoq", "pvbench"):
        raise ValueError("dataset must be coqstoq or pvbench")
    if config["dataset"] == "pvbench":
        cases = config["cases"]
        if (not isinstance(cases, list) or not cases
                or any(not isinstance(case, str) or not case for case in cases)):
            raise ValueError("cases must be a nonempty list of PV-bench problem names")
        from pvbench import resolve_cases
        config["cases"] = resolve_cases(Path(config["pvbench_path"]).resolve(), cases)
    if not isinstance(config["npm_version"], str) or not re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?", config["npm_version"]):
        raise ValueError("npm_version must be an exact release version, not a tag or range")
    for key, env in (("model", "DEEPSEEK_MODEL"), ("deepseek_base_url", "DEEPSEEK_BASE_URL"),
                     ("local_base_url", "STRATA_BASE_URL"), ("local_model", "STRATA_MODEL")):
        if os.environ.get(env):
            config[key] = os.environ[env]
    config["deepseek_base_url"] = messages_endpoint(config["deepseek_base_url"])
    config["local_base_url"] = endpoint(config["local_base_url"])
    return config


def limits(config: dict) -> list[str]:
    return ["--read-only", "--security-opt", "no-new-privileges:true",
            "--pids-limit", str(config["pids_limit"]), "--memory", config["memory"],
            "--cpus", str(config["cpus"]),
            "--tmpfs", "/tmp:exec,nosuid,mode=1777,size=2g",
            "--tmpfs", "/run:rw,nosuid,noexec,mode=755,size=16m"]
