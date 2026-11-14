"""Authenticated, fixed-upstream model relay; logs request/response bodies without credentials."""
from __future__ import annotations

import hmac
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import signal
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit
import uuid

from telemetry import Capture, normalize


def validate(payload: dict, model: str) -> None:
    if not isinstance(payload, dict) or payload.get("model") != model:
        raise ValueError("Only the configured model is permitted")
    if any(payload.get(k) for k in ("mcp_servers", "web_search_options", "search_parameters")):
        raise ValueError("Hosted network tools are disabled")
    for tool in payload.get("tools", []):
        if tool.get("type", "custom") not in ("function", "custom"):
            raise ValueError("Only local function tools are permitted")

    def visit(value):
        if isinstance(value, dict):
            kind = value.get("type", "")
            if isinstance(kind, str) and (kind.startswith(("web_search", "web_fetch", "mcp_"))
                                         or kind in ("image", "image_url", "document", "file", "url")):
                raise ValueError("Remote media and hosted tools are disabled")
            for child in value.values():
                visit(child)
        elif isinstance(value, list):
            for child in value:
                visit(child)
    visit(payload.get("messages", []))
    visit(payload.get("system", []))


class RelayServer(ThreadingHTTPServer):
    daemon_threads = False
    allow_reuse_address = True

    def __init__(self, address, settings: dict, logs: Path):
        self.settings = settings
        self.logs = logs
        self.lock = threading.Lock()
        super().__init__(address, Relay)

    def record(self, value):
        with self.lock:
            with (self.logs / "calls.jsonl").open("a") as handle:
                handle.write(json.dumps(value) + "\n")


class Relay(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass  # HTTP headers contain credentials; bodies are retained in per-request files.

    def reply(self, status, value):
        body = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self.reply(200, {"ready": True})
        else:
            self.forward(False)

    def do_POST(self):
        self.forward(True)

    def forward(self, inference):
        settings = self.server.settings
        token = self.headers.get("x-api-key") or self.headers.get("Authorization", "").removeprefix("Bearer ")
        if not hmac.compare_digest(token, settings["token"]):
            self.reply(401, {"error": "Invalid relay token"})
            return
        route, separator, tail = self.path.lstrip("/").partition("/")
        allowed = {"v1/messages", "messages", "v1/chat/completions", "chat/completions"} if inference else {"models", "v1/models"}
        if (not separator or route not in settings.get("enabled_routes", ["api", "local"]) or tail not in allowed
                or (route == "local" and settings.get("variant") != "tools")):
            self.reply(403, {"error": "Endpoint is not allowed"})
            return
        upstream = settings["api_url" if route == "api" else "local_url"]
        model = settings["model" if route == "api" else "local_model"]
        payload = None
        if inference:
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 32 * 1024 * 1024 or self.headers.get("Transfer-Encoding"):
                    raise ValueError("Invalid request length")
                payload = json.loads(self.rfile.read(length))
                validate(payload, model)
            except (ValueError, TypeError, AttributeError) as error:
                self.reply(403, {"error": str(error)})
                return
        if inference:
            if route == "local":
                if tail not in ("chat/completions", "v1/chat/completions"):
                    self.reply(403, {"error": "Local route permits chat completions only"})
                    return
                path = "/chat/completions"
            elif tail.endswith("messages"):
                path = "/v1/messages"
            else:
                self.reply(403, {"error": "API route permits Messages requests only"})
                return
            root = upstream.rstrip("/")
            url = root + ("/messages" if route == "api" and urlsplit(root).path.endswith("/v1") else path)
        else:
            parsed = urlsplit(upstream)
            url = f"{parsed.scheme}://{parsed.netloc}/models" if route == "api" else upstream + "/models"
        identity = uuid.uuid4().hex
        prefix = self.server.logs / f"{route}-{identity}"
        if route == "local" and payload is not None and settings.get("local_server_output_budget", False):
            # The server tokenizes the full prompt exactly; SDK estimates can reserve too much output.
            if "max_tokens" in payload or "max_completion_tokens" in payload:
                prefix.with_suffix(".client-input.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
                payload = {key: value for key, value in payload.items()
                           if key not in ("max_tokens", "max_completion_tokens")}
        if payload is not None:
            prefix.with_suffix(".request.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
        self.server.record({"event": "start", "id": identity, "route": route,
                            "inference": inference, "timestamp": time.time()})
        capture = Capture()
        status, error, disconnected, sent_headers = 0, None, False, False
        try:
            key = settings["api_key" if route == "api" else "local_key"]
            headers = {"Content-Type": "application/json", "Accept-Encoding": "identity",
                       "Authorization": "Bearer " + key}
            if route == "api":
                headers["x-api-key"] = key
            for field in ("anthropic-version", "anthropic-beta"):
                if field in self.headers:
                    headers[field] = self.headers[field]
            request = urllib.request.Request(url, data=json.dumps(payload).encode() if inference else None, headers=headers)
            # Redirects could turn the fixed upstream into arbitrary egress.
            class NoRedirect(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, *_args, **_kwargs):
                    return None
            handlers = [NoRedirect()]
            if route == "local" or urlsplit(url).hostname in ("127.0.0.1", "localhost", "::1"):
                handlers.append(urllib.request.ProxyHandler({}))
            opener = urllib.request.build_opener(*handlers)
            try:
                response = opener.open(request, timeout=settings.get("upstream_timeout", 300))
            except urllib.error.HTTPError as failure:
                response = failure
            with response, prefix.with_suffix(".response").open("wb") as raw:
                status = response.status
                content_type = response.headers.get("Content-Type", "application/json")
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Connection", "close")
                self.end_headers()
                sent_headers = True
                self.close_connection = True
                body = bytearray()
                while chunk := response.read1(65536):
                    raw.write(chunk)
                    raw.flush()
                    if "text/event-stream" in content_type:
                        capture.feed(chunk)
                    else:
                        body.extend(chunk)
                    if not disconnected:
                        try:
                            self.wfile.write(chunk)
                            self.wfile.flush()
                        except (BrokenPipeError, ConnectionResetError):
                            disconnected = True  # Drain upstream after an agent timeout to retain billed usage.
                if body and inference and status == 200:
                    capture.event(json.loads(body))
                    capture.terminal = True
                if inference and status == 200 and not capture.terminal:
                    error = "IncompleteStream"
        except (OSError, ValueError, urllib.error.URLError, http.client.HTTPException) as failure:
            error = type(failure).__name__
            self.close_connection = True
            if not sent_headers:
                self.reply(502, {"error": "Model upstream failed; inspect relay logs"})
        finally:
            self.server.record({"event": "finish", "id": identity, "route": route,
                                "inference": inference, "status": status, "error": error,
                                "complete": status == 200 and capture.terminal and error is None,
                                "usage": normalize(capture.usage) if capture.usage else {},
                                "timestamp": time.time()})


if __name__ == "__main__":
    settings = json.loads(Path("/relay-config/settings.json").read_text())
    settings.update(api_key=os.environ["DEEPSEEK_API_KEY"], local_key=os.environ.get("STRATA_API_KEY", "local"))
    server = RelayServer(("0.0.0.0", int(os.environ.get("EVAL_RELAY_PORT", "8080"))), settings, Path("/logs"))
    if os.environ.get("EVAL_READY_FILE"):
        Path(os.environ["EVAL_READY_FILE"]).write_text(json.dumps({"port": server.server_port}) + "\n")
    signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=server.shutdown).start())
    try:
        server.serve_forever()
    finally:
        server.server_close()
