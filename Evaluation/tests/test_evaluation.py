"""Keyless regression checks for grading, billing, request restrictions, and independent runs."""
from __future__ import annotations

import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import HERE, endpoint, load_config, messages_endpoint
from datasets import TOOLS_PROMPT, CoqStoq
from grade import coq_tokens, submitted_proof
from patches import patch
from relay import RelayServer, validate
from telemetry import Capture, normalize, summarize
from runner import classify_result, report


@contextlib.contextmanager
def running(server):
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


class EvaluationTests(unittest.TestCase):
    def test_messages_usage_is_cumulative_and_local_usage_is_excluded(self):
        capture = Capture()
        stream = (b'data: {"type":"message_start","message":{"usage":{"input_tokens":7,"cache_read_input_tokens":13}}}\n\n'
                  b'data: {"type":"message_delta","usage":{"output_tokens":3}}\n\n'
                  b'data: {"type":"message_delta","usage":{"output_tokens":5}}\n\n'
                  b'data: {"type":"message_stop"}\n\n')
        for i in range(0, len(stream), 11):
            capture.feed(stream[i:i + 11])
        self.assertTrue(capture.terminal)
        usage = normalize(capture.usage)
        self.assertEqual(usage["write_tokens"], 5)
        self.assertIsNone(usage["cache_creation_input_tokens"])
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "calls.jsonl"
            rows = [{"event": "start", "id": "paid", "route": "api", "inference": True},
                    {"event": "finish", "id": "paid", "route": "api", "usage": usage, "complete": True, "status": 200},
                    {"event": "start", "id": "free", "route": "local", "inference": True},
                    {"event": "finish", "id": "free", "route": "local", "usage": {"write_tokens": 999999}}]
            path.write_text("".join(json.dumps(row) + "\n" for row in rows))
            result = summarize(path)
            self.assertTrue(result["usage_complete"])
            self.assertEqual(result["totals"]["write_tokens"], 5)
            with path.open("a") as handle:
                handle.write(json.dumps({"event": "start", "id": "cutoff", "route": "api", "inference": True}) + "\n")
            result = summarize(path)
            self.assertFalse(result["usage_complete"])
            self.assertIsNone(result["totals"]["write_tokens"])
            self.assertEqual(result["reported_totals"]["write_tokens"], 5)
            with path.open("a") as handle:
                handle.write('{"event":"finish",')
            self.assertEqual(summarize(path)["malformed_records"], 1)

    def test_chat_usage_keeps_output_and_cache_creation_distinct(self):
        usage = normalize({"prompt_tokens": 20, "prompt_cache_hit_tokens": 12, "completion_tokens": 9})
        self.assertEqual(usage["cache_miss_read_tokens"], 8)
        self.assertEqual(usage["write_tokens"], 9)
        self.assertIsNone(usage["cache_creation_input_tokens"])
        with self.assertRaises(ValueError):
            normalize({"input_tokens": -1})

    def test_grade_rejects_statement_changes_and_proof_bypasses(self):
        metadata = {"proof_prefix": "Lemma subject : True.\n", "proof_suffix": "\nEnd Example.\n"}
        valid = metadata["proof_prefix"] + "Proof. exact I. Qed.\n" + metadata["proof_suffix"]
        self.assertIn("exact I", submitted_proof(valid, metadata))
        for header in ("Proof using plusA os cs.", "Proof using.", "Proof with auto."):
            with self.subTest(header=header):
                self.assertIn("exact I", submitted_proof(valid.replace("Proof.", header, 1), metadata))
        for command in ("Require Import Psatz.", "From Coq Require Import Psatz.", "Require Import Coq.micromega.Psatz."):
            with self.subTest(command=command):
                self.assertIn(command, submitted_proof(valid.replace("Proof.", "Proof. " + command, 1), metadata))
        with self.assertRaisesRegex(ValueError, "modified"):
            submitted_proof(valid.replace("True", "False"), metadata)
        for proof in ("Proof. Admitted.", "Proof. admit. Qed.", "Proof. Abort. Axiom x : True. Proof. exact x. Qed.",
                      "Proof. Unset Guard Checking. exact I. Qed.", "Proof. exact_no_check I. Qed.", "Proof. Load \"untrusted.v\". exact I. Qed.",
                      "Proof. Admit Obligations. exact I. Qed.", "Proof. exact I. Save renamed. Lemma x : True. Proof. exact I. Qed.",
                      "Proof. exact I. Qed. Lemma other : True. Proof. exact I. Qed."):
            with self.subTest(proof=proof), self.assertRaises(ValueError):
                submitted_proof(metadata["proof_prefix"] + proof + metadata["proof_suffix"], metadata)
        self.assertEqual(coq_tokens('exact I. (* admit (* nested *) Admitted. *)'), 'exact I.  ')

    def test_only_tool_explanation_changes_the_main_prompt(self):
        metadata = {"target": "theories/Example.v", "check_command": ["coqc", "theories/Example.v"]}
        dataset = CoqStoq()
        self.assertEqual(dataset.prompt(metadata, "tools"), dataset.prompt(metadata, "native") + TOOLS_PROMPT)
        self.assertNotIn("proof_search", dataset.prompt(metadata, "tools"))

    def test_config_rejects_invalid_runs_and_urls(self):
        self.assertEqual(messages_endpoint("https://api.deepseek.com/chat/completions"), "https://api.deepseek.com/anthropic")
        self.assertEqual(messages_endpoint("https://api.deepseek.com/anthropic/v1/messages"), "https://api.deepseek.com/anthropic/v1")
        for url in ("file:///etc/passwd", "https://user:key@example.com", "https://example.com?target=other"):
            with self.assertRaises(ValueError):
                endpoint(url)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            for value in ({"repeats": 0}, {"ids": [-1]}, {"ids": [1, 1]}, {"variants": ["other"]}, {"typo": 1}, {"npm_version": "latest"}, {"max_output_tokens": 0}, {"request_max_retries": -1}, {"request_max_retries": True}, {"search_max_output_tokens": 0}, {"search_max_calls": 0}, {"search_max_results": 0}):
                path.write_text(json.dumps(value))
                with self.subTest(value=value), self.assertRaises(ValueError):
                    load_config(path)
        with self.assertRaises(ValueError):
            messages_endpoint("https://custom.example/chat/completions")

    def test_relay_rejects_remote_fetch_and_hosted_tools(self):
        for extra in ({"web_search_options": {"enabled": True}}, {"tools": [{"type": "web_search"}]},
                      {"messages": [{"content": [{"type": "image_url", "url": "https://example.com"}]}]}):
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                validate({"model": "fixed", **extra}, "fixed")
        with self.assertRaises(ValueError):
            validate({"model": "other"}, "fixed")

    def test_native_patch_has_no_experimental_tools(self):
        config = load_config(HERE / "config.example.json", {"enable_proof_search": True})
        rows = patch(config, "native", [{"insert": [{"id": "tool-proof-search"}]}], [])
        self.assertFalse(any("insert" in row for row in rows))

    def test_enhanced_patch_hides_local_proof_search_by_default(self):
        config = load_config(HERE / "config.example.json")
        template = [{"insert": [{"id": "tool-proof-search"}, {"id": "preset-proof-search"}]}]
        rows = patch(config, "tools", template, [])
        entries = {entry["id"] for row in rows for entry in row.get("insert", [])}
        self.assertIn("tool-rocq", entries)
        self.assertTrue(entries.isdisjoint({"tool-proof-search", "preset-proof-search"}))
        self.assertFalse(any(row.get("id") == "llm-pi-ai" for row in rows))

    def test_compiler_feedback_can_be_enabled_without_local_search(self):
        config = load_config(HERE / "config.example.json", {"rocq_compile_feedback": True})
        rows = patch(config, "tools", [], [])
        entries = {entry["id"]: entry for row in rows for entry in row.get("insert", [])}
        self.assertTrue(entries["tool-rocq"]["config"]["compileFeedback"])
        self.assertNotIn("tool-proof-search", entries)

    def test_parent_and_search_inherit_defaults_unless_limits_are_configured(self):
        config = load_config(HERE / "config.example.json", {"enable_proof_search": True})
        template = [{"insert": [
            {"id": "tool-proof-search", "config": {"provider": "strata", "model": "old"}},
            {"id": "preset-proof-search", "config": {"plugins": [
                {"id": "persona", "config": {"prefix": "Retrieve declarations."}},
                {"id": "read-only"},
            ]}},
        ]}]
        original = json.dumps(template)
        for variant in ("native", "tools"):
            rows = patch(config, variant, template, ["-R", "theories", "fourcolor"])
            parent = next(row for row in rows if row.get("id") == "llm-deepseek")
            self.assertNotIn("maxTokens", parent["config"])
            self.assertIn("STREAM_CLOSED", parent["config"]["retryPolicy"]["retryableCodes"])
            self.assertEqual(parent["config"]["retryPolicy"]["maxRetries"], 5)
        rows = patch(config, "tools", template, ["-R", "theories", "fourcolor"])
        entries = [entry for row in rows for entry in row.get("insert", [])]
        rocq = next(entry for entry in entries if entry["id"] == "tool-rocq")
        self.assertEqual(rocq["config"]["coqArgs"], ["-R", "theories", "fourcolor"])
        search = next(entry for entry in entries if entry["id"] == "tool-proof-search")
        self.assertNotIn("maxTokens", search["config"])
        self.assertNotIn("timeoutMs", search["config"])
        self.assertNotIn("maxResults", search["config"])
        preset = next(entry for entry in entries if entry["id"] == "preset-proof-search")
        guard = next(entry for entry in preset["config"]["plugins"] if entry["id"] == "read-only")
        self.assertNotIn("maxCalls", guard["config"])
        local = next(row for row in rows if row.get("id") == "llm-pi-ai")
        self.assertNotIn("maxTokens", local["config"]["providers"]["strata"]["models"][0])
        config.update(search_max_output_tokens=32768, search_max_calls=50, search_max_results=10, search_timeout_seconds=600)
        rows = patch(config, "tools", template, [])
        entries = [entry for row in rows for entry in row.get("insert", [])]
        search = next(entry for entry in entries if entry["id"] == "tool-proof-search")
        self.assertEqual(search["config"]["maxTokens"], 32768)
        self.assertEqual(search["config"]["timeoutMs"], 600000)
        self.assertEqual(search["config"]["maxResults"], 10)
        preset = next(entry for entry in entries if entry["id"] == "preset-proof-search")
        guard = next(entry for entry in preset["config"]["plugins"] if entry["id"] == "read-only")
        self.assertEqual(guard["config"]["maxCalls"], 50)
        self.assertEqual(json.dumps(template), original)
        config["max_output_tokens"] = 16384
        parent = next(row for row in patch(config, "native", template, []) if row.get("id") == "llm-deepseek")
        self.assertEqual(parent["config"]["maxTokens"], 16384)

    def test_http_200_incomplete_usage_is_unknown_and_agent_exit_is_error(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "calls.jsonl"
            rows = [{"event": "start", "id": "cut", "route": "api", "inference": True},
                    {"event": "finish", "id": "cut", "route": "api", "status": 200, "complete": False,
                     "usage": {"cache_hit_read_tokens": 13, "cache_miss_read_tokens": 7, "write_tokens": 0}}]
            path.write_text("".join(json.dumps(row) + "\n" for row in rows))
            usage = summarize(path)
            self.assertFalse(usage["usage_complete"])
            self.assertIsNone(usage["totals"]["write_tokens"])
            self.assertEqual(usage["reported_totals"]["cache_hit_read_tokens"], 13)
            self.assertEqual(usage["failed_requests"], 1)
            result = {"status": "fail", "agent_exit_code": 1, "agent_timeout": False, "usage": usage}
            classify_result(result)
            self.assertEqual(result["status"], "error")
            for status, code, timeout, expected in (("pass", 1, False, "pass"), ("fail", 124, True, "fail"),
                                                     ("fail", 0, False, "fail")):
                result.update(status=status, agent_exit_code=code, agent_timeout=timeout)
                classify_result(result)
                self.assertEqual(result["status"], expected)

    def test_repetitions_report_rate_time_and_unknown_usage(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            usage = {"usage_complete": True, "totals": {"cache_hit_read_tokens": 2,
                     "cache_miss_read_tokens": 3, "write_tokens": 4, "cache_creation_input_tokens": None},
                     "reported_totals": {"cache_hit_read_tokens": 2, "cache_miss_read_tokens": 3,
                                         "write_tokens": 4, "cache_creation_input_tokens": 0}}
            first = {"id": 1, "variant": "native", "repeat": 1, "status": "pass", "agent_seconds": 10,
                     "agent_timeout": False, "usage": usage, "attempt": "one"}
            second = {**first, "repeat": 2, "status": "fail", "agent_seconds": 30, "attempt": "two"}
            report(root, [first, second])
            summary = json.loads((root / "summary.json").read_text())[0]
            self.assertEqual(summary["success_rate"], 0.5)
            self.assertEqual(summary["mean_agent_seconds"], 20)
            self.assertEqual(summary["reported_api_totals"]["write_tokens"], 8)
            self.assertEqual(len((root / "attempts.csv").read_text().splitlines()), 3)


class RelayIntegrationTests(unittest.TestCase):

    def test_truncated_chunked_response_is_recorded_without_fabricating_completion(self):
        class Truncated(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                body = b'data: {"type":"message_start","message":{"usage":{"input_tokens":7,"cache_read_input_tokens":13,"output_tokens":0}}}\n\n'
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                self.wfile.write(f"{len(body):x}\r\n".encode() + body + b"\r\n")
                self.wfile.flush()
                self.close_connection = True  # Deliberately omit the terminal HTTP chunk and message_stop.

        with tempfile.TemporaryDirectory() as directory, running(ThreadingHTTPServer(("127.0.0.1", 0), Truncated)) as upstream:
            logs = Path(directory)
            settings = {"token": "test-token", "variant": "native", "model": "fixed", "local_model": "local",
                        "api_url": f"http://127.0.0.1:{upstream.server_port}", "api_key": "secret"}
            with running(RelayServer(("127.0.0.1", 0), settings, logs)) as relay:
                request = urllib.request.Request(f"http://127.0.0.1:{relay.server_port}/api/v1/messages",
                    data=b'{"model":"fixed","stream":true,"max_tokens":256000}', headers={"Authorization": "Bearer test-token"})
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                with opener.open(request, timeout=10) as response:
                    body = response.read()
            rows = [json.loads(line) for line in (logs / "calls.jsonl").read_text().splitlines()]
            self.assertEqual(rows[-1]["error"], "IncompleteRead")
            self.assertFalse(rows[-1]["complete"])
            self.assertIn(b"message_start", body)
            self.assertNotIn(b"message_stop", body)
            usage = summarize(logs / "calls.jsonl")
            self.assertEqual(usage["failed_requests"], 1)
            self.assertIsNone(usage["totals"]["write_tokens"])
            self.assertEqual(usage["reported_totals"]["cache_miss_read_tokens"], 7)


    def test_local_server_owns_default_output_budget_and_original_request_is_retained(self):
        class Upstream(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                self.server.received = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                body = b'{"usage":{"prompt_tokens":1,"completion_tokens":1}}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        with tempfile.TemporaryDirectory() as directory, running(ThreadingHTTPServer(("127.0.0.1", 0), Upstream)) as upstream:
            logs = Path(directory)
            settings = {"token": "test", "variant": "tools", "model": "fixed", "local_model": "local",
                        "local_url": f"http://127.0.0.1:{upstream.server_port}/v1", "local_key": "secret",
                        "local_server_output_budget": True}
            with running(RelayServer(("127.0.0.1", 0), settings, logs)) as relay:
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                payload = {"model": "local", "max_tokens": 113917, "max_completion_tokens": 113917}
                request = urllib.request.Request(f"http://127.0.0.1:{relay.server_port}/local/v1/chat/completions",
                    data=json.dumps(payload).encode(), headers={"Authorization": "Bearer test"})
                with opener.open(request, timeout=10) as response:
                    response.read()
                self.assertNotIn("max_tokens", upstream.received)
                self.assertNotIn("max_completion_tokens", upstream.received)
                settings["local_server_output_budget"] = False
                with opener.open(request, timeout=10) as response:
                    response.read()
                self.assertEqual(upstream.received["max_tokens"], 113917)
            originals = list(logs.glob("*.client-input.json"))
            self.assertEqual(len(originals), 1)
            self.assertEqual(json.loads(originals[0].read_text()), payload)
            forwarded = originals[0].with_name(originals[0].name.replace(".client-input.json", ".request.json"))
            self.assertNotIn("max_tokens", json.loads(forwarded.read_text()))

    def test_actual_forwarding_retains_thinking_tools_and_billed_usage(self):
        class Upstream(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                self.server.received = (self.path, self.headers["Authorization"],
                    json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = (b'data: {"type":"message_start","message":{"usage":{"input_tokens":7,"cache_read_input_tokens":13}}}\n\n'
                        b'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"test reasoning"}}\n\n'
                        b'data: {"type":"content_block_start","content_block":{"type":"tool_use","name":"bash"}}\n\n'
                        b'data: {"type":"message_delta","usage":{"output_tokens":5}}\n\n'
                        b'data: {"type":"message_stop"}\n\n')
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        with tempfile.TemporaryDirectory() as directory, running(ThreadingHTTPServer(("127.0.0.1", 0), Upstream)) as upstream:
            logs = Path(directory)
            settings = {"token": "test-token", "variant": "tools", "model": "fixed", "local_model": "local",
                        "api_url": f"http://127.0.0.1:{upstream.server_port}/anthropic", "local_url": "http://127.0.0.1:1/v1",
                        "api_key": "secret-never-log", "local_key": "local-secret", "local_server_output_budget": True}
            with running(RelayServer(("127.0.0.1", 0), settings, logs)) as relay:
                base = f"http://127.0.0.1:{relay.server_port}"
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                request = urllib.request.Request(base + "/api/v1/messages", data=b'{"model":"fixed","stream":true,"max_tokens":256000}',
                    headers={"Authorization": "Bearer test-token", "Content-Type": "application/json"})
                body = opener.open(request).read()
                self.assertIn(b"test reasoning", body)
                settings["api_url"] += "/v1"
                opener.open(request).read()
                self.assertEqual(upstream.received[0], "/anthropic/v1/messages")
                for target, token, expected in (("/api/v1/messages?url=http://other", "test-token", 403),
                                                 ("/api/v1/messages", "wrong", 401)):
                    with self.assertRaises(urllib.error.HTTPError) as caught:
                        opener.open(urllib.request.Request(base + target, headers={"Authorization": "Bearer " + token}))
                    self.assertEqual(caught.exception.code, expected)
            self.assertEqual(upstream.received[0], "/anthropic/v1/messages")
            self.assertEqual(upstream.received[1], "Bearer secret-never-log")
            self.assertEqual(upstream.received[2]["max_tokens"], 256000)
            self.assertTrue(summarize(logs / "calls.jsonl")["usage_complete"])
            raw = b"".join(path.read_bytes() for path in logs.iterdir())
            self.assertIn(b"test reasoning", raw)
            self.assertIn(b"tool_use", raw)
            self.assertNotIn(b"secret-never-log", raw)


if __name__ == "__main__":
    unittest.main()
