# Proof generation evaluation

English | [中文](README.zh.md)

The enhanced prompt compares logical alternatives before costly proof construction and uses retained `rocq_try` result references for additional goal/context views without re-executing candidates. See the [Rocq adapter](../packages/experimental/tool-rocq/README.md) for selectors and snapshot retention.

## Summary

Compare a pinned npm DSH release (`native`) with the current source build plus `rocq_inspect`, `rocq_try`, and `rocq_apply` (`tools`). Each attempt starts with a fresh minimal project and DSH home. Results retain proof checks, agent duration, API usage, reasoning, tool calls, and complete session files. Adapters support CoqStoq and PV-bench T3/Rocq with the same isolation, timing, logs, and API accounting.

## Contents

- [Run an evaluation](#run-an-evaluation)
- [PV-bench T3](#pv-bench-t3)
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

To reuse installed dependencies from another checkout with an identical lockfile, add `--dependencies-from /path/to/checkout` to `build`. The image still rebuilds the current checkout's source. Docker can reuse the Debian dependency layer across source commits when the base image and build cache are available. `prepare --ids 1` exercises only the supplied copy script and prints the retained `/tmp` task location. `probe` makes no inference requests and tests the actual agent UID, filesystem mounts, capabilities, DNS, direct egress, and relay endpoint restrictions.

<a id="pv-bench-t3"></a>
## PV-bench T3

Use [config.pvbench.example.json](config.pvbench.example.json) for the checkout at `/data2/zjy/Research/PV-bench`. PV-bench needs Coq 8.20.1; its image and opam switch are separate from CoqStoq. The isolated `pvbench-dsh` switch includes the native inspection libraries without changing the existing `pvbench` switch. To provision another host:

```sh
opam switch create pvbench-dsh ocaml-base-compiler.4.14.2 --no-switch --yes
opam install --switch=pvbench-dsh coq.8.20.1 base lsp.1.25.0 ppx_import ppx_sexp_conv ppx_yojson_conv ppx_optcomp uutf yojson sel sexplib --yes
python3 Evaluation/run.py build --config Evaluation/config.pvbench.example.json --dependencies-from "$PWD"
python3 Evaluation/run.py prepare --config Evaluation/config.pvbench.example.json
python3 Evaluation/run.py probe --config Evaluation/config.pvbench.example.json
./Evaluation/run_pvbench.sh --cases P001_1102A_integer_sequence_dividing --repeats 3 --max-seconds 3600
```

Only the last command calls models. `--cases` accepts multiple full benchmark-relative paths or unique directory names. Both groups run by default; use `--variants native` or `--variants tools` for one. Set `PVBENCH_CONFIG` to an edited JSON configuration; defaults are 8 CPUs, 16 GiB RAM, a 3600-second agent deadline, and three repetitions per group. Each task/variant/repetition receives a fresh workspace and state directory. Results go under `Evaluation/runs/pvbench/`; token counters include DeepSeek API requests only.

Use `--jobs` to run attempts in parallel within one command and one results directory:

```sh
./Evaluation/run_pvbench.sh \
  --cases Algorithms/longest_increasing_subsequence Algorithms/modular_mul Algorithms/bubble_sort \
  --variants native tools --repeats 1 --max-seconds 3600 --jobs 6
```

This starts up to six independent attempts, covering both groups for three cases. CoqStoq uses the same option, for example `python3 Evaluation/run.py run --ids 5918 4638 --repeats 3 --jobs 4`. Each selected case is prepared and preflighted once before any agent starts. A job retains its slot through Docker setup, execution, grading and cleanup; queueing and setup stay outside `agent_seconds`. CPU, memory and PID limits remain per container and apply independently to concurrent jobs. The run pins its inspected image ID, and only the coordinator updates combined reports as attempts finish; report rows keep the requested order. One attempt's infrastructure failure is recorded while other attempts continue; the command exits nonzero after the queue finishes. Ctrl+C stops admission, cancels queued work, waits for active container cleanup and preserves recorded results; interrupted started attempts have status `cancelled`, while unstarted attempts have no result record. An interrupted duration or API total remains unknown when no complete record is available.

The adapter derives residual statements from `VC_Correct` after subtracting fixed `proof_auto` declarations. It generates blank proof slots and uses the public goal module to select header imports and scopes. It reads the manual answer's filename for the target path. The supplied files include the public goals and their split goals, the problem, C solution, annotated C, and the transitive dependencies of the fixed public Coq sources. Tasks requiring a reference manual or a `groundtruth/proof_lib.v` dependency fail preparation. Fixed QCP libraries and automatic results are trusted benchmark inputs.

Run `bash check.sh --partial` inside the task for intermediate feedback while slots remain admitted. This command compiles the task sources with any unfinished slots and reports `PARTIAL_BUILD_OK` without running `coqchk`. `rocq_try` separately runs a candidate at a source position without saving a file. `bash check.sh` and final offline grading require all slots to be completed, fixed sources and statements preserved, fresh compilation including `goal_check`, and `coqchk`. Grading ignores candidate compiler artifacts. Preflight builds local dependencies before timing and excludes compiler artifacts for the placeholder answer and `goal_check` from the agent workspace.

The [hard-case launcher](run_pvbench_hard.sh) selects six historically successful, expensive tasks: merging stones, counting sort, Kruskal, Dijkstra with an index queue, Floyd with matrix pointers, and Interesting Story. Run `./Evaluation/run_pvbench_hard.sh` for both groups once, with at most six concurrent attempts and a 3600-second agent limit. Append options to override defaults, for example `--repeats 3 --jobs 4`; `PVBENCH_CONFIG` selects the configuration as for the general launcher. Historical runs used a different preparation protocol; their timings guide selection, not direct performance comparisons.

### Audit and compare compiler feedback

Run the [compiler feedback test](test_compile_feedback.py) from the repository root. `--build` creates a dedicated image, then the keyless audit checks the image, prepared inputs, rejection of the blank submission, and the container's isolation. Reuse that image for an optional paid comparison with `--run`. Both arms use the `tools` profile, the same task prompt, and the same image, with local search and proof-strategy guidance disabled. The script verifies the first API request from each arm and prints their `attempts.csv` paths.

```sh
python3 Evaluation/test_compile_feedback.py --build --cases P042_1551C_interesting_story
python3 Evaluation/test_compile_feedback.py --run --cases P042_1551C_interesting_story --repeats 3
```

### Compare the full Rocq tool set

Use [the Rocq tools comparison](run_rocq_tools_ab.sh) to measure 12 tasks with and without the Rocq tools and compiler feedback on the same DSH build. With `DEEPSEEK_API_KEY` exported, run `./Evaluation/run_rocq_tools_ab.sh --run --build` after source changes. By default each task runs twice per arm, with up to eight concurrent attempts. Use `--repeats 1` for a smaller first pass or `--probe-only` for the keyless image and isolation checks.

The run writes `comparison.csv` and `rocq-tools-comparison.json` under `Evaluation/runs/pvbench/rocq-tools-ab/`. Compare pass counts and total model usage and agent time across all attempts, then compare cost and time for the pairs that passed in both arms. Error coverage counts Bash results with located compiler errors that include automatic proof context. The separate `bash_show_calls` count matches `Show.` and `Show N.` in Bash command text. Each tools attempt logs the reasons for missing proof context in `agent.stderr.log` with a `dsh: rocq-compile-feedback` prefix.

### Compare Rocq trial descriptions

Run [the description comparison](run_rocq_try_description_ab.sh) with `./Evaluation/run_rocq_try_description_ab.sh --run --build`. It runs counting sort and insertion sort twice per arm. The arms use the same image, task inputs and tools. The first API requests must differ only in the `rocq_try` tool description and the descriptions of `file`, `line` and `column`. Use `--jobs` to change the total concurrency or `--build-only` to skip paid model calls.

Results under `Evaluation/runs/pvbench/rocq-try-description-ab/` include `comparison.csv` and `rocq-try-description-comparison.json`. `rocq_try_tmp_file_calls` counts trials whose `file` argument starts with `/tmp/`.

### Compare the lemma lookup tool

Run the [lookup comparison](test_pvbench_lookup.py) from the repository root with `DEEPSEEK_API_KEY` exported. It selects eight tasks, repeats each arm three times, and interleaves 48 attempts with at most 12 running concurrently. Both arms use the same pinned `tools` image and task inputs. The script checks that the first model request differs only in whether `rocq_lookup` is declared.

```sh
./Evaluation/test_pvbench_lookup.py
./Evaluation/test_pvbench_lookup.py --jobs 16
```

The first run builds the dedicated image if needed. Use `--build` to refresh it after source changes, or `--build-only` to build and audit without model calls. Results under `Evaluation/runs/pvbench/lookup-ab/` include `comparison.csv` with per-attempt API usage, agent time, grading, and query call counts, plus `lookup-comparison.json` with pass counts and paired geometric means for pairs that passed in both arms and have complete usage. Flash costs use the off-peak rates of ¥0.02 per million cache-hit input tokens, ¥1 per million cache-miss input tokens, and ¥4 per million output tokens. Shell query counts are inferred from command text.

<a id="configuration"></a>
## Configuration

Edit [config.example.json](config.example.json) through your ignored `config.local.json`. CLI overrides apply to `ids`, `cases`, `repeats`, `jobs`, `max_seconds`, and `variants`. Environment variables `DEEPSEEK_MODEL`, `DEEPSEEK_BASE_URL`, `STRATA_BASE_URL`, and `STRATA_MODEL` override the corresponding JSON fields. Official DeepSeek Chat Completions URLs are normalized to the same provider's `/anthropic` Messages root; custom endpoints must support Messages. No personal DSH settings, credentials store, or host home is mounted.

| Fields | Meaning |
|---|---|
| `dataset`, `pvbench_path`, `cases` | `coqstoq` or `pvbench`; PV-bench checkout and selected T3 cases |
| `coqstoq_path`, `copy_script`, `python` | Dataset root, supplied minimal-copy script, and host Python executable |
| `opam_switch` | Existing switch used for preparation and copied into the image; rebuild after changing it |
| `split`, `ids` | `test`, `validation`, or `cutoff`; IDs are zero-based CoqStoq theorem indices |
| `repeats`, `variants` | Independent repetitions per theorem and group; choose `native`, `tools`, or both |
| `jobs` | Maximum concurrent attempts across cases, groups and repetitions; positive integer, default 1 |
| `max_seconds` | Per-attempt deadline measured immediately before launching the agent process |
| `setup_seconds`, `grade_seconds` | Separate setup watchdog and offline grading deadline |
| `npm_version`, `image`, `base_image` | Fixed baseline release, resulting image tag, and Node 24+ Debian-compatible base image |
| `model`, `deepseek_base_url` | Parent model and Messages-compatible API root; defaults follow the repository/PV-bench model route |
| `request_max_retries` | Per-step DSH retry budget (default 5, 0 disables retries), including `STREAM_CLOSED` alongside ordinary transient failures; both groups use the same policy |
| `reasoning_effort`, `max_output_tokens` | Parent reasoning effort; output limit is `null` by default to inherit each DSH version's provider settings, or a positive integer for an explicit override |
| `enable_proof_search` | Default `false`. Set `true` to expose the local `proof_search` tool in the enhanced group |
| `proof_tool_guidance` | Default `true`. Set `false` to give both profiles the common task prompt without the proof-tool guidance appendix |
| `rocq_compile_feedback` | Default `false`. Set `true` to enable [compact Bash compilation feedback](../packages/experimental/tool-rocq/README.md#use-this-package) in the enhanced group |
| `local_base_url`, `local_model`, `local_context_window` | OpenAI-compatible local search server, model, and context capacity |
| `search_timeout_seconds` | `null` by default: no separate search deadline; a positive integer adds one, while the whole-attempt deadline always applies |
| `search_max_output_tokens`, `search_max_calls`, `search_max_results` | `null` by default: no evaluation-added output, retrieval-call, or reference-count limit; positive integers opt into those limits |
| `cpus`, `memory`, `pids_limit` | Per-container resource bounds |
| `output` | Results parent, relative to the repository root or absolute |

When local proof search is enabled, its defaults match the [Strata example](../apps/cli/config/examples/proof-search-strata.patch.yml): `http://127.0.0.1:8080/v1` and `qwen3.8-flash-next-iq3_s`. A restricted forwarding container with host networking reaches a server bound to host loopback. The agent has no host networking. Non-loopback local URLs are reached directly by the fixed-upstream relay.

Use `--variants native` or `--variants tools` for a single group. Both groups receive the same main task from their dataset adapter; only `tools` appends proof tool guidance shared across datasets. The guidance asks agents to query specific uncertainties, test coherent proof fragments, check declarations, and reuse current feedback. Inspection is requested when compiler feedback lacks needed context; matching context from a trial can be reused. Iterations can use `rocq_try` candidate references and `rocq_apply` to save selected candidates. The prompt includes position-based examples and permits compiler-feedback fallback if inspection fails. When enabled, the search preset uses the shipped read-only guard, allowing only `read`, `grep`, `glob`, and structured reporting. Each search starts with only its self-contained task; it does not copy parent history. DSH’s default automatic compaction summarizes the child’s own growing history through its routed model. Without an explicit search output limit, the relay omits the SDK’s estimated `max_tokens`/`max_completion_tokens` on local requests, letting Strata allocate output against its exact tokenized input. DeepSeek API requests retain their original budgets. The current local server reports a 131072-token window; set `local_context_window` to the actual served capacity. Generic delegation and web tools are disabled in both groups. The comparison also includes release-versus-checkout differences; it does not isolate the causal effect of the added tools alone.

<a id="results-and-logs"></a>
## Results and logs

Each invocation creates a unique run directory. Existing results are never overwritten. Within it, each attempt lives at `<id>/<variant>/<repeat>/` (PV-bench uses the relative case path as its ID); `inputs/<id>/` keeps the pristine task, metadata, preparation log, and compiler preflight log.

| Artifact | Contents |
|---|---|
| `summary.json`, `summary.csv` | Per-theorem/group successes, attempts, errors, cancellations, success rate, and mean agent duration |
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

Incomplete usage makes exact totals `null`, never an estimated zero. `reported_totals` retains observed lower bounds; `usage_complete=false` marks interrupted streams, missing buckets, or unfinished requests. The relay drains an upstream response after client disconnection; the bounded container shutdown can still leave usage incomplete. Summary totals with incomplete usage are explicitly observed totals. `success_rate` is successes divided by all requested attempts that produced records, including infrastructure errors and cancellations, which are also counted separately.

Both groups use DSH’s installed retry plugin to repeat failed model steps; the relay never concatenates or replays partial responses. A truncated HTTP or SSE stream is recorded as failed even with HTTP status 200. A nonzero agent exit outside its deadline is an `error` unless the saved proof independently passes; `agent_error` preserves the exit failure in either case.

`agent_seconds` starts immediately before the headless process is launched and includes its startup, model requests, tools, and termination grace. Dataset copying, dependency compilation, Docker/network setup, and grading are excluded. A timeout can still pass if its saved proof passes offline grading; `agent_timeout` remains true. Preparation/preflight failures stop that invocation before starting an agent. Logs and workspaces may contain private source and model reasoning; the run root is created with mode `0700`.

<a id="isolation-and-scoring"></a>
## Isolation and scoring

The agent mounts only its project, fresh state directory, and read-only evaluation configuration. It can read image-provided runtimes/libraries and use `/tmp`, `/run`, and its state directory; it cannot read arbitrary host files, the original dataset, other attempts, host credentials, or the Docker socket. The image root is read-only. A root entrypoint installs IPv4/IPv6 OUTPUT restrictions, rejects external DNS, then drops UID/GID and every capability before launching Python or DSH. DSH runs with `danger-full-access` inside this container; Docker and the firewall own confinement.

Each attempt has a private internal Docker network. The firewall allows only loopback and the fixed relay IP/port. The relay authenticates with a random per-attempt token, accepts only fixed model routes and configured model IDs, rejects hosted network tools and remote media, and never follows redirects. Actual provider credentials exist only in relay containers. The optional host-network local relay accepts only the configured local-model route and requires the same random token.

`rocq_inspect` receives the task’s explicit Coq compile arguments and `/work` project root, so queries for scratch files under `/tmp` retain project library mappings.

For CoqStoq, preflight builds dependencies and the admitted template using dataset compile arguments. Grading runs with no network and read-only access to the submission. It requires an unchanged statement/prefix/suffix, extracts only the final proof, rejects admissions, extra assumptions, multiple proof closures, and checking-bypass commands, then compiles and runs `coqchk` in a fresh pristine project. Other submission-file edits cannot influence that project. Imports through `Require` may use pristine project modules and installed switch libraries. Existing assumptions in those sources and libraries remain trusted; this is a compiler/kernel check, not a claim that the dataset has no axioms. Proof headers may use `Proof.`, `Proof using ... .`, or `Proof with ... .`. The proof-command filter is conservative and can reject uncommon legitimate proof scripts.

<a id="extension-and-checks"></a>
## Extension and checks

[datasets.py](datasets.py) owns the `Dataset` preparation/prompt interface and adapter registry; [pvbench.py](pvbench.py) owns PV-bench task preparation and [pvbench_grade.py](pvbench_grade.py) owns its offline grading. Another dataset can reuse orchestration, relay, timing, logs, and reports by implementing this interface and providing its offline grader. Lean T3 and PV-bench T1/T2 are not implemented.

```sh
python3 -m unittest discover -s Evaluation/tests -v
python3 -m py_compile Evaluation/*.py
python3 Evaluation/tests/smoke_recovery.py
python3 Evaluation/tests/smoke_search_context.py
python3 Evaluation/tests/smoke_tools.py --id 1 --max-seconds 240
```

The keyless tests cover proof restrictions, fixed-upstream routing, complete reasoning/tool log retention, cumulative usage, missing-usage handling, local-token exclusion, repetitions, and prompt parity. The offline `smoke_recovery.py` runs both installed CLIs against a deliberately truncated fake upstream, checks retry completion, confirms the default model requests omit local proof search, and verifies that failed-step tools never execute; it makes no external model calls. The offline `smoke_search_context.py` verifies fresh context, read-only tools, and server-managed local output budgets. Docker `probe` supplies the separate operating-system isolation check. Build logs are retained under `Evaluation/build/`, generated staging files under `Evaluation/.cache/`, and image build logs under `/opt/evaluation/build-logs/`.

`smoke_tools.py` makes real API and local-model requests. It explicitly enables local proof search. Its diagnostic prompt requires successful calls to both tools and a passing proof; results go under `runs/tools-smoke/`. This prompt is not used by the comparative evaluation.

`python3 Evaluation/tests/smoke_try.py` makes real DeepSeek API requests inside the same Docker jail. It checks rejected and accepted candidate calls, a prefix-cache miss followed by a hit, unchanged source, and an independently graded final proof. It uses a synthetic task and does not affect comparative benchmark scores. Logs go under `Evaluation/runs/rocq-try-smoke/`.
