#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

if [[ ${1:-} == --help ]]; then
  cat <<'USAGE'
Usage: ./Evaluation/verify_rocq_proof_progress.sh

Run Coq and a local, scripted model through the built DSH headless profile.
Requires built DSH artifacts, Python 3, opam, make and Node 24.9 or newer.
Options via environment:
  DSH_VERIFY_SWITCH  Installed Coq opam switch (default: pvbench-dsh)
  DSH_VERIFY_NODE    Node executable (default: node)
  DSH_VERIFY_PROVER  Path to a built proof_state_diff.exe
USAGE
  exit 0
fi
if (( $# )); then
  printf '%s\n' 'Use --help to see configuration options.' >&2
  exit 2
fi

export DSH_VERIFY_SWITCH="${DSH_VERIFY_SWITCH:-pvbench-dsh}"
exec opam exec --switch="$DSH_VERIFY_SWITCH" -- python3 - <<'PYTHON'
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory

REPO = Path.cwd()
NODE = os.environ.get("DSH_VERIFY_NODE", "node")
NATIVE = Path(os.environ.get(
    "DSH_VERIFY_PROVER",
    REPO / "packages/experimental/tool-rocq/native/_build"
    / os.environ["DSH_VERIFY_SWITCH"] / "default/ProofStateDiff/proof_state_diff.exe",
)).resolve()
SOURCE = "Lemma probe_checked : True.\nProof.\n  exact I.\nQed.\n"
VERSION = hashlib.md5(SOURCE.encode()).hexdigest()
ADAPTER = r"""
import { appendFileSync } from 'node:fs'
import { LlmAdapter, CONTEXT_WINDOW_EXCEEDED_CODE } from __LIB__

export const name = 'proof-progress-verification'
export const inject = ['llm']

export function apply(ctx, config) {
  class Probe extends LlmAdapter {
    mainCalls = 0
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 256000 } }
    }
    async *stream(options) {
      const messages = options.messages.map(message => message.content
        .filter(block => block.type === 'text').map(block => block.text).join('\n'))
      const text = messages.join('\n')
      const summary = messages.at(-1)?.includes('acting as a compaction engine')
      const phase = summary ? 'summary' : `main-${++this.mainCalls}`
      const record = text.match(/^Saved proof progress: Rocq accepted the close of probe_checked .*$/m)?.[0]
      appendFileSync(config.output, JSON.stringify({phase, record: Boolean(record),
        version: text.includes(config.version), checkpoint: text.includes('CHECKPOINT PROBE')}) + '\n')
      if (summary) {
        if (!record?.includes(config.version)) throw new Error('Expected progress in summary input')
        yield* answer(config.keep ? `CHECKPOINT PROBE\n${record}` : 'CHECKPOINT PROBE\nCompiled a small proof.')
      } else if (this.mainCalls === 1) {
        yield* tool('compile', config.command)
      } else if (config.compact && this.mainCalls === 2) {
        yield* tool('follow-up-step', 'printf "%s\\n" "Continue the probe"')
      } else if (config.compact && this.mainCalls === 3) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE, message: 'Controlled context overflow' } } }
      } else {
        yield* answer('PROBE DONE')
      }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['probe-only'], new Probe()))
}

function* answer(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function* tool(id, command) {
  const args = JSON.stringify({command, description: 'Run the controlled local proof probe'})
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name: 'bash', argumentsDelta: args }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'bash', arguments: args } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}
""".replace("__LIB__", json.dumps(str(REPO / "packages/llm/llm/lib/index.js")))


def run(root, label, command, *, compact=False, keep=False):
    d = root / label
    d.mkdir()
    proof = d / "Proof.v"
    proof.write_text(SOURCE)
    (d / "verify.sh").write_text("#!/bin/sh\nset -eu\ncoqc -q -time Proof.v\n")
    (d / "Makefile").write_text("all:\n\tcoqc -q -time Proof.v\n")
    (d / "verify.py").write_text("import subprocess\nsubprocess.run(['coqc', '-q', '-time', 'Proof.v'], check=True)\n")
    adapter = d / "probe.mjs"
    adapter.write_text(ADAPTER)
    output = d / "requests.jsonl"
    overlay = d / "profile.json"
    overlay.write_text(json.dumps([
        *[{"id": x, "disabled": True} for x in (
            "llm-deepseek", "llm-deepseek-account", "session-title-llm",
            "plugin-package-inventory-deepseek", "tool-web", "tool-result-pruner")],
        {"id": "agent-default-model", "config": {"provider": "probe-only", "model": "probe"}},
        {"id": "compaction-basic", "config": {"auto": compact, "headroomTokens": 2048, "maxTokens": 1024}},
        {"id": "spill-local", "config": {"root": str(d / "spill"), "cleanupPeriodDays": 0}},
        {"insert": [
            {"id": "probe-only", "name": str(adapter), "config": {
                "command": command, "compact": compact, "keep": keep, "version": VERSION, "output": str(output)}},
            {"id": "tool-rocq", "name": str(REPO / "packages/experimental/tool-rocq/lib/index.js"),
             "config": {"binary": str(NATIVE), "cacheEnabled": False, "cwd": str(d), "projectRoot": str(d),
                        "proofProgress": True, "compileFeedback": False}},
        ]},
    ]))
    env = {k: v for k, v in os.environ.items() if "API_KEY" not in k and "TOKEN" not in k}
    env.update({
        "DSH_HOME": str(d / ".dsh"), "DSH_AGENTS_HOME": str(d / ".agents"),
        "DSH_TELEMETRY_DISABLED": "1",
    })
    result = subprocess.run([NODE, str(REPO / "apps/cli/lib/bin.js"), "--profile", "headless", "--patch", str(overlay),
                             "--permission-mode", "danger-full-access", "--approval-policy", "never", "--json"],
                            input="Compile the small local proof for an offline test.", cwd=d, env=env,
                            text=True, capture_output=True, timeout=45)
    if result.returncode or "PROBE DONE" not in result.stdout:
        raise RuntimeError(f"DSH exited {result.returncode}\n{result.stderr[-2500:]}\n{result.stdout[-2300:]}")
    if not (d / "Proof.vo").is_file() or proof.read_text() != SOURCE:
        raise RuntimeError("Compilation did not produce a .vo for the unchanged source")
    observed = [json.loads(line) for line in output.read_text().splitlines()]
    rows = [json.loads(line) for line in result.stdout.splitlines()]
    build = next((row for row in rows if row["type"] == "tool_result" and row["callId"] == "compile"), None)
    if build is None or build["status"] != "completed":
        raise RuntimeError(f"Expected a completed compile tool result, got {build}")
    output_text = build["result"]
    timing = re.compile(r"^Chars \d+ - \d+ \[Qed\.\]", re.MULTILINE)
    timing_source = "inline"
    if not timing.search(output_text):
        log = re.search(r"^Compiler output summarized\. Original log: (.+)\. Use read ", output_text, re.MULTILINE)
        if log is None:
            raise RuntimeError(f"No proof-close timing or compiler log in the tool result: {output_text[:350]}")
        if not timing.search(Path(log[1]).read_text()):
            raise RuntimeError("The saved compiler log has no proof-close timing")
        timing_source = "saved log"
    if compact:
        phases = [row["phase"] for row in observed]
        if phases != ["main-1", "main-2", "main-3", "summary", "main-4"]:
            raise RuntimeError(f"Expected one checkpoint and one recovered request, got {phases}")
        summary, resumed = observed[3:]
        if not (summary["record"] and summary["version"]):
            raise RuntimeError("The full proof record did not reach the summarizer")
        if not resumed["checkpoint"] or (resumed["record"], resumed["version"]) != (keep, keep):
            raise RuntimeError(f"Unexpected checkpoint or proof record in the resumed request: {resumed}")
        print(f"{label}: timing in {timing_source}, summary input has the proof record, "
              f"resumed request has proof record={resumed['record']}")
    else:
        marker = "Saved proof progress:"
        if len(observed) != 2:
            raise RuntimeError(f"Expected two requests, got {observed}")
        report = marker in output_text
        visible = observed[1]["record"] and observed[1]["version"]
        if report != visible:
            raise RuntimeError(f"Tool result and next request disagree: {observed}")
        print(f"{label}: .vo written, timing in {timing_source}, proof record in next request={visible}")
        if label == "direct" and not visible:
            raise RuntimeError("The direct compiler positive control did not record progress")


required = [
    REPO / "apps/cli/lib/bin.js",
    REPO / "packages/llm/llm/lib/index.js",
    REPO / "packages/experimental/tool-rocq/lib/index.js",
]
missing = [str(path) for path in required if not path.is_file()]
if missing:
    sys.exit("Build DSH artifacts with pnpm run build:artifacts. Missing: " + ", ".join(missing))
if not NATIVE.is_file():
    sys.exit(f"Missing native prover at {NATIVE}. Set DSH_VERIFY_PROVER to a built proof_state_diff.exe.")

failed = False
with TemporaryDirectory(prefix="dsh-proof-progress-fixtures-") as temp:
    root = Path(temp)
    direct = "coqc -q -time Proof.v"
    scenarios = [
        ("direct", direct, {}),
        ("shell", "bash ./verify.sh", {}),
        ("make", "make", {}),
        ("python", "python3 verify.py", {}),
        ("checkpoint-keep", direct, {"compact": True, "keep": True}),
        ("checkpoint-omit", direct, {"compact": True, "keep": False}),
    ]
    for label, command, options in scenarios:
        try:
            run(root, label, command, **options)
        except (AssertionError, OSError, RuntimeError, ValueError, StopIteration, subprocess.TimeoutExpired) as error:
            failed = True
            print(f"{label}: FAILED {error}", file=sys.stderr)
sys.exit(int(failed))
PYTHON
