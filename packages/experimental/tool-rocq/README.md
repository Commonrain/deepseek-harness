---
description: "Query a configured Coq/Rocq prover from DSH and read compact sentence-level proof state changes."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-rocq

English | [中文](README.zh.md)

## Summary

Inspect Coq/Rocq proof states with `rocq_inspect`, search declarations with `rocq_lookup`, and test candidate code with `rocq_try`. The tools use an independently built prover in the configured environment. Trials inherit the real source prefix, accept multi-sentence incomplete proofs, and discard their prover state without applying source edits. Dependencies must already be compiled.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Follow the [Rocq tool guide](../../../docs/user/guide/rocq.md) to build the native backend and DSH, then load the example overlay. The plugin registers `rocq_inspect`, `rocq_lookup`, `rocq_try`, and `rocq_apply`. Load compiled Coq dependencies before use.

| Field | Default | Meaning |
|---|---|---|
| `binary` | Omitted | Native executable. Set with `cwd` to register the Rocq query tools |
| `cwd` | Omitted | Native backend launch directory. Required with `binary` |
| `opamSwitch` | Omitted | Switch passed to `opam exec`; omission launches the binary directly |
| `projectRoot` | Omitted | Override native project discovery's working directory |
| `coqArgs` | `[]` | Explicit Coq arguments after `--` |

The [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-rocq) owns every accepted field and acquisition/timeout budget. `binaryArgs` normally stays empty; `opamCommand` defaults to `opam`.

Set `compileFeedback: true` to identify Coq/Rocq diagnostics and build traces in the stdout and stderr of foreground Bash calls. This setting works on its own and uses the project’s existing compiler. `OK` reports exit code 0 for a recognized build without a compiler error. The tool preserves project output describing what the command checked. A compiler error keeps its file location and complete error block even when the shell exits with code 0. Tagged compiler warnings and recognized compiler traces move to a session log when a spill backend can save them. The tool reports a reference and instructions for reading the original output. Empty, unrecognized, interrupted, or truncated output follows Bash's usual reporting.

On a shared POSIX execution host, a foreground Bash build can attach the goals and hypotheses before its first located proof error when it finds `coqc` or `rocq compile` on PATH. The wrapper uses the actual compiler, working directory, arguments and environment, including calls from scripts. It gets byte ranges from Rocq’s timing trace and inserts `Redirect … Show.` at a parser-provided boundary in a diagnostic copy. It runs at most one diagnostic replay per Bash call, checks that the original failure recurs, and returns the compiler output with the captured context. The replay runs inside the original Bash execution and follows its timeout and cancellation behavior. External I/O by source commands, tactics or plugins may repeat during replay. Explicit compiler paths, unsupported argv, and unmatched or unavailable contexts retain their original diagnostics.

Set `compileFeedbackLogFailures: true` alongside `compileFeedback` to log missing proof context. For the first located compiler error in a completed foreground Bash result, the Harness writes a `dsh: rocq-compile-feedback` JSON record to host stderr with the Bash call ID, source location and failure reason. `compiler-not-observed` means there is no capture report for the error, as with an explicit compiler path. Other reasons include `sentence-boundary-unmatched`, `replay-error-unmatched` and `replay-process-failed`. Replay outcomes include their elapsed milliseconds when available.

`rocq_try({file, line, column, code})` executes a candidate before the selected statement. A column past the line-end cursor inserts at the end of that line. A line beyond the file appends at EOF. The trial executes only the source prefix and candidate. An earlier prefix failure prevents execution. Candidate rejection is normal feedback with local error coordinates and the last valid state; prefix, timeout, cancellation, protocol and process failures remain tool errors. The default report shows a bounded overview of remaining goals, printing their identical ordered context prefix once and goal-specific hypotheses separately. Long conclusions in the overview are explicitly shortened; `goals: {start, end}` selects a goal interval, and `goal` selects one goal with its indexed context. `goal` with `hypotheses: {start, end}` pages that context without repeating the conclusion (hypothesis selection alone defaults to goal 1). Goal intervals cannot combine with single-goal or hypothesis selection. `steps: {start, end}` instead shows compact changes for an inclusive candidate-sentence interval, omitting the final environment. It cannot be combined with goal/context selection; a new trial always executes the whole candidate. Proof/Qed and bullets count as sentences. `maxTraceSteps` defaults to 5; `maxReportChars` bounds every complete report to 4000 Unicode characters by default (minimum 512), with explicit truncation and retained timing/retrieval instructions. An open proof without remaining goals still needs closure and final compilation.

Use the first character of a statement after indentation as its column. Select `Admitted.` after an existing `Proof.` to try tactics in the open proof. Select `Proof.` if it starts the candidate. A saved scratch `.v` file works when its prefix and dependencies check in the configured project.

`rocq_try({file, line, column, alternatives: ["exact H1.", "exact H2."]})` tests independent candidates in order at the same source version and position. The batch shares one `timeoutMs` deadline and accepts 2 to `maxAlternatives` candidates (default 4). The default `stop: "no-goals"` selects an open proof with no active, unfocused, shelved, or given-up goals. Leave `Qed.` for a later step or choose `stop: "accepted"` to select the first candidate whose sentences all execute successfully. The report gives the number tried and rejected, plus details and a result reference for the first match or the last trial if nothing matches. A prefix failure, source change, timeout, cancellation, or backend failure ends the batch with a tool error.

`rocq_try({result, goals: {start: 2, end: 4}})` reads a retained trial without executing code or accessing current source. Omit `file`, `line`, `column` and `code` in this mode; all view selectors also work with `result`. Reports identify the frozen source version and original trial timing, and warn that current source may differ. Snapshots are scoped to the calling agent and plugin lifetime, with an LRU capacity of `resultMaxEntries` (default 4) and `resultIdleMs` idle expiry (default 300000 ms, checked on access). Each snapshot is bounded by `maxStdoutBytes`; expired entries are released on the next read/insertion, and all entries are cleared on unload. Unknown, expired or evicted references fail without silently re-executing the candidate. Snapshot reads work even when prefix caching is disabled.

`rocq_try({base, append: "exact HP."})` appends complete sentences to a retained candidate. Use `replace: {old_string, new_string}` instead to replace exactly one literal occurrence, including deletion with an empty replacement. Both forms execute the full revised candidate against the original source version and the current project dependencies. `base` uses the reference returned as `Result`; `result` with view selectors reads the earlier report without execution. Expired or evicted references require a fresh trial.

`rocq_apply({candidate})` rechecks an accepted candidate in the current project before writing. Read the affected source before applying when the filesystem requires an observation. Apply replaces the original selected sentence or inserts at the tested line end or EOF. For a larger replacement, pass `end: {line, column}` at the exclusive one-based Unicode position after the last replaced sentence. Changes to the original source require a fresh trial. The guarded write updates only that file. Compile the saved project to validate the suffix and complete proof. `maxStdoutBytes` also bounds retained candidate text and source bytes read for application.

Set `proofProgress: true` to report verified proof closes in saved source. When the rechecked candidate ends with a successful `Qed` or `Defined` and the source write succeeds, `rocq_apply` records the proof name, path and saved source version in its result. The mark applies to the saved candidate in the checked environment. Compile the project for validation beyond the candidate.

A direct foreground `coqc -time File.v` or `rocq compile -time File.v` through Bash can also report proof progress. The tool verifies a successful full compile of one literal source file, an unchanged source version, a fresh `.vo`, and timing locations for named proofs with an explicit `Proof` ending in `Qed` or `Defined`. Use the project’s normal load-path arguments with `-Q`, `-R`, or `-I`. Make, Dune, compound shell commands, and partial compilation modes lack a supported per-file observation. When spill storage is available, the tool retains the original log there and omits timing lines from model feedback.

Trials reuse unchanged prefixes by default, with at most 2 retained processes and a 300000 ms idle lifetime. Configure `cacheEnabled`, `cacheMaxEntries`, and `cacheIdleMs`; set `cacheEnabled: false` for one-shot execution. Every candidate runs in a disposable fork of its read-only prefix parent. Source or project changes and rebuilt loaded libraries invalidate reuse before candidate execution. A stale prefix is rebuilt once within the same query deadline. Busy cache entries use independent one-shot execution instead of queuing. The tool does not write candidate code to disk; it discards Coq state on exit. External I/O performed by tactics or plugins is not rolled back. Use `rocq_apply` to save the chosen candidate, then compile the complete proof. Rebuild both the adapter and native executable when enabling this tool.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The [native sources and build workspace](native/README.md) live beside the adapter. The native process owns sentence parsing, checking, and printed snapshots. The tool validates its bounded JSON response and reconstructs adjacent states for a pure report formatter. A single displayed goal can be compared across changing evar identifiers without claiming goal ancestry. Unchanged prefix steps are folded with a visible count, and warnings/errors remain visible. The tool returns the report string as its canonical value, so Native and PTC consumers both receive compact text. Raw prover JSON remains execution-local, including retained snapshots. Trials parse and execute the prefix once in source order, stop before the selected statement, and then parse and execute candidate sentences in the same prover state. The selected statement and original suffix never enter syntax-stage execution. Reports use a virtual source buffer under the original file path; they do not reconstruct an environment from printed goals.

The plugin owns cached process ranges; each query owns its deadline and cancellation. Idle eviction and plugin unload terminate and await retained processes and their trial children. Plugin unload cancels active calls and waits for process cleanup; a timeout or inconsistent response never publishes a current state as trusted. [Process management](src/process.ts), [native validation](src/protocol.ts), and [report formatting](src/render.ts) own the details. Host presentation uses a generic read card for inspection and an execute card showing candidate code for trials; both link to the source location. Web uses its existing generic tool rendering.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Build and use the model tool](../../../docs/user/guide/rocq.md).
- [Native backend and compatibility](native/ProofStateDiff/README.md).
- [Tool authoring and result projection](../../../docs/cookbook/adding-a-tool.md).

-----

<a id="model-experience"></a>
## Model Experience

### rocq_inspect

#### What the model sees

`rocq_inspect` accepts `file`, one-based `line` and Unicode-scalar `column`, and optional `changes: none | sentence | prefix`. The default is `sentence`. Reports use English labels and messages for the proposition, initial state, executed sentences and observed changes, and current state. Source text and prover diagnostics are preserved. Unchanged prefix steps are counted and folded. Failure reports identify the failed sentence and, in every history mode, show the last valid state before an execution error when available. That state is labeled separately from the unavailable state after the requested sentence. Failed queries set `isError: true`; Session logs retain the failure identity with a `ROCQ_` error code. Backend JSON, goal ids, byte offsets, and toolchain metadata do not enter the report.

#### Token effect

The plugin adds its tool schemas to model requests. The report contains requested proof text rather than the native JSON envelope; `prefix` can still be large and remains subject to the configured DSH output policies.

#### KV Cache effect

The schema stays stable while the registration remains unchanged. Reports append to tool history; changing the visible tool set changes the request's tool-definition prefix.

### rocq_lookup

#### What the model sees

Provide `file`, `line`, and `column` to query the environment before a sentence. Use `names` for exact names, or combine `pattern`, `symbols`, `module`, or `goal` for discovery. Each available result starts with `Use:` and the exact reference Rocq resolves at that position. The result includes the signature, implicit arguments, and the declaration's full name when it differs from the usable reference. `scope: project` adds source declarations from the project root and its explicit registered Coq mappings. Matching compiler indexes identify import candidates. Source-only results identify a declaration whose availability is unverified. Use one fully qualified name with `view: proof` or `view: definition` to expand its source body. Missing or mismatched source does not change the signature retrieved from the prover.

#### Token effect

Queries and bounded declaration reports enter model history. Proof and definition bodies require an explicit source view. `lookupMaxResults`, `lookupMaxFiles`, and `lookupMaxFileBytes` bound collection. The report uses `maxReportChars`. The tool makes no model calls.

#### KV Cache effect

The schema remains stable during the plugin activation. Query reports append to the transcript.

### rocq_try

#### What the model sees

The tool accepts a source position with `code` or ordered `alternatives`, or a retained view with `result`. All forms support goal/context or sentence-interval selectors. Reports contain `State after candidate` or `Last valid state before error`, a deduplicated goal count, an indexed local context or selected changes, and `Elapsed`. Cached trials also show `Prefix cache: miss`, `hit`, or `bypass`. Goal membership is counted once across focus groups. Trace deltas print changed goals without the old formula and reference a previously printed identical target; unchanged steps do not repeat their environment. Exact local-context prefixes repeated in Coq errors are replaced by a reference when the default final environment shows them. Candidate errors remain trial feedback; prefix and infrastructure failures set `isError: true`. A timeout is a tool error. It reports the last observed phase, sentence in progress, and completed sentence when received. Only a complete state observation can supply `Last confirmed proof state`. Source-prefix locations use source coordinates, and candidate locations are relative to the submitted text. Timeout reports do not create a result or candidate reference.

#### Token effect

The schema and submitted candidate enter model history. Every response is bounded; final-state queries avoid intermediate history, and trace queries avoid repeating the final context. New trials can reuse unchanged prefixes but execute their candidates in full; `result` views reuse frozen feedback without prover execution. The tool makes no model calls.

#### KV Cache effect

The schema remains stable across trials; candidate arguments and reports append to history. Loading this plugin changes the tool-definition prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

The backend and deployment determine the available proof environment.

- One plugin instance selects one backend environment; changing switches requires its matching native build and configuration.
- Prefix reuse requires Unix process forking. It is limited to the same file and position and invalidates on any source edit; there is no incremental editor synchronization. Prefixes containing `Load` or `Extra Dependency`, or unresolved dependency fingerprints, bypass reuse. Tactics/plugins that read untracked external inputs require `cacheEnabled: false`.
- Snapshots contain printed goals and local hypotheses. They do not expose the entire global environment or infer relationships between replaced goal ids.
- The native CLI rejects `par:` and requires compatible precompiled libraries. It is built separately from DSH.
- No specialized Web proof card is provided; reports use the existing generic tool result.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
