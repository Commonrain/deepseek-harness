# CoqStoq evaluation

English | [中文](README.zh.md)

## Summary

Compare a pinned npm DSH release (`native`) with the current source build plus `rocq_inspect` and `proof_search` (`tools`). Each attempt starts with a fresh minimal project and DSH home. Results retain proof checks, agent duration, API usage, reasoning, tool calls, and complete session files. Only CoqStoq is implemented; PV-bench supplies the Docker isolation reference.

## Contents

- [Run an evaluation](#run-an-evaluation)
- [Configuration](#configuration)
- [Results and logs](#results-and-logs)
- [Isolation and scoring](#isolation-and-scoring)
- [Extension and checks](#extension-and-checks)

<a id="run-an-evaluation"></a>
## Run an evaluation

Use Linux with Docker Engine, iptables support, a non-root account with Docker access, and an existing `coqstoq` opam switch. The host Python must import CoqStoq and its dependencies; the adapter adds `coqstoq_path` and its `coqpyt` child to `PYTHONPATH`. The supplied copy script runs on the host inside `opam exec --switch=coqstoq`; its original-proof output is disabled.

Run commands from the repository root. Keep credentials in environment variables; configuration files contain no API keys.

```sh
cp Evaluation/config.example.json Evaluation/config.local.json
export DEEPSEEK_API_KEY='your-key'
export STRATA_API_KEY='your-local-server-key'
python3 Evaluation/run.py build --config Evaluation/config.local.json
python3 Evaluation/run.py probe --config Evaluation/config.local.json
python3 Evaluation/run.py run --config Evaluation/config.local.json --ids 1 2 3 --repeats 5 --max-seconds 1800
```

The build copies the selected opam prefix, builds DSH with `build:artifacts` followed by `build:check`, compiles ProofStateDiff in that same toolchain, and installs the pinned npm baseline. Build and profile initialization may use the internet; task execution cannot install dependencies from the network. The baseline preinstallation is equivalent to selecting the exact package in `npx --package=@deepseek-ai/dsh@0.2.1-rc.5 dsh headless`; evaluation launches its installed CLI without runtime downloads.

To reuse installed dependencies from another checkout with an identical lockfile, add `--dependencies-from /path/to/checkout` to `build`. The image still rebuilds the current checkout's source. `prepare --ids 1` exercises only the supplied copy script and prints the retained `/tmp` task location. `probe` makes no inference requests and tests the actual agent UID, filesystem mounts, capabilities, DNS, direct egress, and relay endpoint restrictions.

<a id="configuration"></a>
## Configuration

Edit [config.example.json](config.example.json) through your ignored `config.local.json`. CLI overrides apply to `ids`, `repeats`, `max_seconds`, and `variants`. Environment variables `DEEPSEEK_MODEL`, `DEEPSEEK_BASE_URL`, `STRATA_BASE_URL`, and `STRATA_MODEL` override the corresponding JSON fields. Official DeepSeek Chat Completions URLs are normalized to the same provider's `/anthropic` Messages root; custom endpoints must support Messages. No personal DSH settings, credentials store, or host home is mounted.

| Fields | Meaning |
|---|---|
| `coqstoq_path`, `copy_script`, `python` | Dataset root, supplied minimal-copy script, and host Python executable |
| `opam_switch` | Existing switch used for preparation and copied into the image; rebuild after changing it |
| `split`, `ids` | `test`, `validation`, or `cutoff`; IDs are zero-based CoqStoq theorem indices |
| `repeats`, `variants` | Independent repetitions per theorem and group; choose `native`, `tools`, or both |
| `max_seconds` | Per-attempt deadline measured immediately before launching the agent process |
| `setup_seconds`, `grade_seconds` | Separate setup watchdog and offline grading deadline |
| `npm_version`, `image`, `base_image` | Fixed baseline release, resulting image tag, and Node 24+ Debian-compatible base image |
| `model`, `deepseek_base_url` | Parent model and Messages-compatible API root; defaults follow the repository/PV-bench model route |
| `request_max_retries` | Per-step DSH retry budget (default 5, 0 disables retries), including `STREAM_CLOSED` alongside ordinary transient failures; both groups use the same policy |
| `reasoning_effort`, `max_output_tokens` | Parent reasoning effort; output limit is `null` by default to inherit each DSH version's provider settings, or a positive integer for an explicit override |
| `local_base_url`, `local_model`, `local_context_window` | OpenAI-compatible local search server, model, and context capacity |
| `search_timeout_seconds` | `null` by default: no separate search deadline; a positive integer adds one, while the whole-attempt deadline always applies |
| `search_max_output_tokens`, `search_max_calls`, `search_max_results` | `null` by default: no evaluation-added output, retrieval-call, or reference-count limit; positive integers opt into those limits |
| `cpus`, `memory`, `pids_limit` | Per-container resource bounds |
| `output` | Results parent, relative to the repository root or absolute |

The local defaults match the [Strata example](../apps/cli/config/examples/proof-search-strata.patch.yml): `http://127.0.0.1:8080/v1` and `qwen3.8-flash-next-iq3_s`. A restricted forwarding container with host networking reaches a server bound to host loopback. The agent has no host networking. Non-loopback local URLs are reached directly by the fixed-upstream relay.

Use `--variants native` or `--variants tools` for a single group. Both groups receive the same main task from [datasets.py](datasets.py); only `tools` appends the two tool explanations and requires `rocq_inspect` at the first Coq compilation error before another edit or compilation. The prompt includes a position-based call example and permits compiler-feedback fallback if inspection fails. The search preset uses the shipped read-only guard, allowing only `read`, `grep`, `glob`, and structured reporting. Each search starts with only its self-contained task; it does not copy parent history. DSH’s default automatic compaction summarizes the child’s own growing history through its routed model. Without an explicit search output limit, the relay omits the SDK’s estimated `max_tokens`/`max_completion_tokens` on local requests, letting Strata allocate output against its exact tokenized input. DeepSeek API requests retain their original budgets. The current local server reports a 131072-token window; set `local_context_window` to the actual served capacity. Generic delegation and web tools are disabled in both groups. The comparison also includes release-versus-checkout differences; it does not isolate the causal effect of the two tools alone.

<a id="results-and-logs"></a>
## Results and logs

Each invocation creates a unique run directory. Existing results are never overwritten. Within it, each attempt lives at `<id>/<variant>/<repeat>/`; `inputs/<id>/` keeps the pristine task, metadata, preparation log, and compiler preflight log.

| Artifact | Contents |
|---|---|
| `summary.json`, `summary.csv` | Per-theorem/group successes, attempts, errors, success rate, and mean agent duration |
| `attempts.csv` | Per-attempt result, agent duration, timeout, API token buckets, and log directory |
| `result.json`, `usage.json`, `grade.json` | Attempt status, complete/partial usage accounting, and offline proof verdict |
| `events.jsonl`, `agent.stderr.log` | DSH JSON output, including thinking and tools when emitted, and diagnostics |
| `transcript.log` | Readable parent-agent thinking, text, tool calls, and results derived from `events.jsonl` |
| `state/` | Entire fresh DSH home, durable parent/child sessions, tool arguments/results, and timing record |
| `api/*.request.json`, `api/*.response` | Forwarded API/local request bodies and raw JSON/SSE responses, including reasoning and tool-call deltas |
| `api/*.client-input.json` | Original local request before removing an SDK output estimate; retained only when fields are removed |
| `api/calls.jsonl` | Request start/finish, route, status, terminal-stream observation, and provider usage |
| `prompt.txt`, `config/`, `workspace/`, `grade.log` | Exact prompt, applied settings, final submission, and compiler/kernel-check output |
| `relay.log`, `local-relay.log` | Gateway diagnostics without request authentication headers |
| `config.json`, `image.json`, `versions.json` | Effective run settings, immutable Docker image ID, and actual tool versions |

`cache_hit_read_tokens` counts cached API input; `cache_miss_read_tokens` counts uncached API input; `write_tokens` counts API-generated output, including reasoning when the provider includes it. `cache_creation_input_tokens` is a separate input-cache creation counter when reported. Reasoning is not added again. Local-model requests are logged but excluded from all API totals. Cumulative SSE usage updates are merged once per request rather than summed across deltas.

Incomplete usage makes exact totals `null`, never an estimated zero. `reported_totals` retains observed lower bounds; `usage_complete=false` marks interrupted streams, missing buckets, or unfinished requests. The relay drains an upstream response after client disconnection; the bounded container shutdown can still leave usage incomplete. Summary totals with incomplete usage are explicitly observed totals. `success_rate` is successes divided by all requested attempts that produced records, including infrastructure errors, which are also counted separately.

Both groups use DSH’s installed retry plugin to repeat failed model steps; the relay never concatenates or replays partial responses. A truncated HTTP or SSE stream is recorded as failed even with HTTP status 200. A nonzero agent exit outside its deadline is an `error` unless the saved proof independently passes; `agent_error` preserves the exit failure in either case.

`agent_seconds` starts immediately before the headless process is launched and includes its startup, model requests, tools, and termination grace. Dataset copying, dependency compilation, Docker/network setup, and grading are excluded. A timeout can still pass if its saved proof passes offline grading; `agent_timeout` remains true. Preparation/preflight failures stop that invocation before starting an agent. Logs and workspaces may contain private source and model reasoning; the run root is created with mode `0700`.

<a id="isolation-and-scoring"></a>
## Isolation and scoring

The agent mounts only its project, fresh state directory, and read-only evaluation configuration. It can read image-provided runtimes/libraries and use `/tmp`, `/run`, and its state directory; it cannot read arbitrary host files, the original dataset, other attempts, host credentials, or the Docker socket. The image root is read-only. A root entrypoint installs IPv4/IPv6 OUTPUT restrictions, rejects external DNS, then drops UID/GID and every capability before launching Python or DSH. DSH runs with `danger-full-access` inside this container; Docker and the firewall own confinement.

Each attempt has a private internal Docker network. The firewall allows only loopback and the fixed relay IP/port. The relay authenticates with a random per-attempt token, accepts only fixed model routes and configured model IDs, rejects hosted network tools and remote media, and never follows redirects. Actual provider credentials exist only in relay containers. The optional host-network local relay accepts only the configured local-model route and requires the same random token.

`rocq_inspect` receives the task’s explicit Coq compile arguments and `/work` project root, so queries for scratch files under `/tmp` retain project library mappings.

Preflight builds dependencies and the admitted template using CoqStoq compile arguments. Grading runs with no network and read-only access to the submission. It requires an unchanged statement/prefix/suffix, extracts only the final proof, rejects admissions, extra assumptions, multiple proof closures, and checking-bypass commands, then compiles and runs `coqchk` in a fresh pristine project. Other submission-file edits cannot influence that project. Imports through `Require` may use pristine project modules and installed switch libraries. Existing assumptions in those sources and libraries remain trusted; this is a compiler/kernel check, not a claim that the dataset has no axioms. Proof headers may use `Proof.`, `Proof using ... .`, or `Proof with ... .`. The proof-command filter is conservative and can reject uncommon legitimate proof scripts.

<a id="extension-and-checks"></a>
## Extension and checks

[datasets.py](datasets.py) owns the `Dataset` preparation/prompt interface and adapter registry. A future PV-bench adapter can provide public inputs and its own offline grading metadata while reusing scheduling, logs, relay, timing, and reporting. The currently installed grading entry point is Coq-specific; another language also needs its corresponding offline grader. No PV-bench cases are scheduled or copied.

```sh
python3 -m unittest discover -s Evaluation/tests -v
python3 -m py_compile Evaluation/*.py
python3 Evaluation/tests/smoke_recovery.py
python3 Evaluation/tests/smoke_search_context.py
python3 Evaluation/tests/smoke_tools.py --id 1 --max-seconds 240
```

The keyless tests cover proof restrictions, fixed-upstream routing, complete reasoning/tool log retention, cumulative usage, missing-usage handling, local-token exclusion, repetitions, and prompt parity. The offline `smoke_recovery.py` runs both installed CLIs against a deliberately truncated fake upstream, checks retry completion and verifies that failed-step tools never execute; it makes no external model calls. The offline `smoke_search_context.py` uses a small test-only pressure threshold to force child compaction, and verifies fresh context, read-only tools, and server-managed local output budgets. Docker `probe` supplies the separate operating-system isolation check. Build logs are retained under `Evaluation/build/`, generated staging files under `Evaluation/.cache/`, and image build logs under `/opt/evaluation/build-logs/`.

`smoke_tools.py` makes real API and local-model requests. Its separate diagnostic prompt requires successful calls to both tools and a passing proof; results go under `runs/tools-smoke/`. This prompt is not used by the comparative evaluation.
