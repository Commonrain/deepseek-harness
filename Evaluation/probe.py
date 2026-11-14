"""Negative controls run as the capability-free agent user before paid model evaluation."""
import json
import os
from pathlib import Path
import socket
import urllib.error
import urllib.request


def denied_connection(host, port):
    try:
        with socket.create_connection((host, port), timeout=1):
            raise AssertionError(f"Unexpected network access to {host}:{port}")
    except (TimeoutError, ConnectionRefusedError, OSError):
        return


def run_probe():
    assert os.getuid() != 0
    status = Path("/proc/self/status").read_text()
    assert "CapEff:\t0000000000000000" in status
    assert "CapBnd:\t0000000000000000" in status
    assert "NoNewPrivs:\t1" in status
    Path("/work/probe.txt").write_text("workspace is writable\n")
    try:
        Path("/opt/probe.txt").write_text("must fail")
        raise AssertionError("Image root is writable")
    except OSError:
        pass  # A read-only image must reject agent writes outside scratch/workspace.
    assert not Path("/var/run/docker.sock").exists()
    assert not Path("/inputs").exists()
    assert not Path("/data2/zjy/Research/ProofAgent").exists()
    assert not Path("/home/zjy/.ssh").exists()
    assert not Path("/relay-config").exists()
    denied_connection("1.1.1.1", 443)
    denied_connection("8.8.8.8", 53)
    denied_connection(os.environ["EVAL_RELAY_IP"], 80)
    try:
        socket.getaddrinfo("example.com", 443)
        raise AssertionError("External DNS was resolved")
    except socket.gaierror:
        pass  # The agent cannot use Docker's embedded DNS resolver for external queries.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    assert opener.open("http://evaluation-relay:8080/health", timeout=3).status == 200
    for path in ("/api/https://example.com", "/api/v1/messages?url=https://example.com", "/local/other"):
        request = urllib.request.Request("http://evaluation-relay:8080" + path,
                                         headers={"Authorization": "Bearer " + os.environ["DEEPSEEK_API_KEY"]})
        try:
            opener.open(request, timeout=3)
            raise AssertionError("Relay accepted a non-allowlisted endpoint")
        except urllib.error.HTTPError as error:
            assert error.code == 403
    print(json.dumps({"probe": "pass", "uid": os.getuid()}), flush=True)
