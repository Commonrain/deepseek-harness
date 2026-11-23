---
description: "Build and run the native Coq/Rocq sentence inspector, read its JSON state and diff results, and verify project dependencies."
---

# ProofStateDiff

English | [中文](README.zh.md)

## Summary

`proof_state_diff` accepts a `.v` file and source position, executes through the selected sentence using [vendored VsRocq sources](../README.md), and returns its enclosing declaration and printable proof state. Optional output contains one sentence's changes or every sentence's changes from the beginning of the file. One-shot invocations start a fresh process; the optional trial worker retains a read-only prefix. Neither mode needs VSCode or DSH.

## Table of Contents

- [Build](#build)
- [Query a file](#query-a-file)
- [Project dependencies](#project-dependencies)
- [Read the output](#read-the-output)
- [Failures and limits](#failures-and-limits)
- [Verification](#verification)
- [Implementation](#implementation)

<a id="build"></a>
## Build

Run commands from the repository root. Build inside the target project's opam switch. Existing `coqstoq` provides Coq 8.18.0; existing `vsrocq-9` provides Rocq 9.1.0. Both builds and the common native tests have been exercised. Coq 8.20.1 in `pvbench-dsh` also passes the native query and candidate-trial tests. Compatibility branches cover 8.19, 9.0, and 9.2, but these versions have not been tested here.

```sh
opam exec --switch=coqstoq -- make -C packages/experimental/tool-rocq/native BUILD_DIR=_build/coqstoq
opam exec --switch=vsrocq-9 -- make -C packages/experimental/tool-rocq/native BUILD_DIR=_build/rocq91
```

The executables are `packages/experimental/tool-rocq/native/_build/coqstoq/default/ProofStateDiff/proof_state_diff.exe` and `packages/experimental/tool-rocq/native/_build/rocq91/default/ProofStateDiff/proof_state_diff.exe`. Keep builds for different switches sequential in one working tree: configuration files are shared, while build outputs are separate. The executable checks the active `OPAM_SWITCH_PREFIX` against the switch that built it and rejects a mismatch.

Build prerequisites are Python 3, Make, OCaml, Dune ≥3.5, the matching `coq-core` or `rocq-runtime`, and the OCaml packages `base`, `lsp`, `sel`, `yojson`, `sexplib`, `uutf`, `ppx_import`, `ppx_optcomp`, `ppx_sexp_conv`, and `ppx_yojson_conv`, and `findlib`. The two tested switches already contain these dependencies; the build does not install or upgrade packages.

<a id="query-a-file"></a>
## Query a file

This fixture query returns the sentence `intros P HP.`, declaration `identity`, goal `P`, and hypotheses `P : Prop` and `HP : P`:

```sh
opam exec --switch=coqstoq -- packages/experimental/tool-rocq/native/_build/coqstoq/default/ProofStateDiff/proof_state_diff.exe \
  --file packages/experimental/tool-rocq/native/ProofStateDiff/tests/fixtures/Identity.v \
  --line 3 --column 5 --changes prefix --pretty
```

Lines and columns start at one; columns count Unicode scalar values, not bytes or UTF-16 code units. Returned byte offsets start at zero. Ranges are half-open. A position inside a sentence selects that sentence; a cursor exactly at its end also selects it. Other whitespace and standalone comments return `NO_SENTENCE`. Bullets and braces are sentences too.

| `--changes` | Result |
|---|---|
| `none` (default) | Selected sentence, enclosing declaration, diagnostics, and state after execution |
| `sentence` | Also include that sentence's delta against the preceding sentence's state |
| `prefix` | Also include every delta from the beginning of the file through the selected sentence |

<a id="project-dependencies"></a>
## Project dependencies

The program searches upward from the source directory for the nearest `_RocqProject` or `_CoqProject`, preferring `_RocqProject` at the same directory. Coq's project parser resolves its `-Q`, `-R`, and `-I` paths. `--project-file FILE` selects an explicit project file; `--no-project` disables discovery. `--project-root DIR` sets the working directory for explicit Coq arguments; otherwise the discovered project directory or source directory is used.

This real CoqStoq query loads `Dblib.DblibTactics` through the repository's `_CoqProject` and returns the `intros.` sentence belonging to `lift_lift_reversed`:

```sh
opam exec --switch=coqstoq -- packages/experimental/tool-rocq/native/_build/coqstoq/default/ProofStateDiff/proof_state_diff.exe \
  --file /data2/zjy/Research/CoqStoq/CoqStoq/test-repos/dblib/src/DeBruijn.v \
  --line 285 --column 4 --changes sentence --pretty
```

CoqStoq also declares compile arguments in `coqstoq/predefined_projects.py`. For a repository without an applicable project file, pass the corresponding arguments after `--`. The following exercises explicit load paths:

```sh
opam exec --switch=coqstoq -- packages/experimental/tool-rocq/native/_build/coqstoq/default/ProofStateDiff/proof_state_diff.exe \
  --file /data2/zjy/Research/CoqStoq/CoqStoq/test-repos/dblib/src/DeBruijn.v \
  --line 285 --column 4 --changes sentence \
  --no-project --project-root /data2/zjy/Research/CoqStoq/CoqStoq/test-repos/dblib \
  -- -Q src Dblib
```

Installed switch dependencies are loaded at runtime by Coq/Rocq, including native plugins; they are not enumerated into this executable. The real-project tests execute a RegLang ssreflect proof using installed MathComp, load local Dblib modules, and load ExtLib. Required `.vo` files and native plugins must already be compiled for the selected toolchain. Adding an ordinary compatible proof library does not require rebuilding this executable; changing its Coq/Rocq or OCaml toolchain does.

<a id="read-the-output"></a>
## Read the output

In one-shot mode, except for `--help` and `--version`, stdout contains one JSON result; interpreter output goes to stderr. `--pretty` indents the same result. `schemaVersion` is `1`. `sourceVersion` is an MD5 content identifier for the input bytes, not a security digest.

| Field | Meaning |
|---|---|
| `sentence` | One-based sentence index, complete text, and source range |
| `declaration` | Enclosing declaration name, text, and range, or `null` |
| `state` | Trusted state after the selected sentence, or `null` when unavailable |
| `state.proof` | `null` outside a proof; otherwise four ordered goal lists |
| `diagnostics` | The selected sentence's Rocq feedback and checking errors |
| `completedThrough` | Last successfully executed sentence index |
| `changes` | Optional ordered sentence records containing status, delta, and diagnostics |
| `initialState` | State before the requested interval, included with sentence or prefix changes |
| `lastSuccessfulState` | Last valid state before an `EXECUTION_FAILED` error, returned in every history mode |
| `project`, `toolchain` | Effective project arguments, build switch, and compiler versions |

The four goal lists are `goals`, `unfocusedGoals`, `shelvedGoals`, and `givenUpGoals`. They can overlap. Hypotheses expose `names`, `type`, and optional definition `body`. An open proof with empty lists is different from `state.proof = null` after `Qed.`.

A delta contains `proofOpened`, `proofClosed`, `added`, `removed`, `updated`, and `orderAfter`. Goals are deduplicated by id with explicit list memberships. Updates compare goal text, name, hypotheses, and memberships; `orderAfter` preserves every list's order. Compacted hypotheses are compared by individual name, type, and body. A changed goal id produces removal and addition; the delta does not infer ancestry or claim that disappearance means the goal was proved. Full after-states are read from VsRocq's cache, and before-states are the preceding after-states; they are not duplicated in every output record.

<a id="failures-and-limits"></a>
## Failures and limits

The program stops on the first execution failure and returns `EXECUTION_FAILED` with the failed sentence and diagnostics. Every history mode also returns the last valid state in `lastSuccessfulState`, including when the failed sentence precedes the query position. This is the state before the failure, not a successful after-state. Prefix output ends at that failure, whose delta is `null`; the requested state is unavailable. Parse errors before or at the target are reported separately; parse errors after the target do not invalidate earlier states. A later syntax error can still prevent parsing a construct that encloses the target.

Exit codes are `0` for success, `2` for invalid input/project/state queries, `3` for a failed execution prefix, `124` for timeout, and `130` for cancellation. Other Rocq failures return `1`; a direct upstream termination preserves its exit code and emits `ROCQ_TERMINATED`, with details on stderr. `--timeout SECONDS` defaults to 60 and covers source loading, initialization, parsing, execution, and snapshot formatting. The Unix timer interrupts OCaml execution; native code that does not respond to interrupts still needs caller-owned process termination. `--max-events N` defaults to 1000000 per parsing/execution operation.

The process parses the document and executes only through the target. Proof delegation is disabled so sentence states remain local; the `par:` tactic selector is rejected because this one-shot tool does not manage tactic workers. Snapshots expose printed goals and local hypotheses, not the complete global environment, proof terms, or evar graph. There is no persistent server, incremental edit protocol, DSH registration, or cross-version binary compatibility in this CLI.

<a id="verification"></a>
## Verification

Run the pure diff cases and CLI execution tests in either switch:

```sh
opam exec --switch=coqstoq -- make -C packages/experimental/tool-rocq/native test BUILD_DIR=_build/coqstoq
opam exec --switch=vsrocq-9 -- make -C packages/experimental/tool-rocq/native test BUILD_DIR=_build/rocq91
```

Run the additional real CoqStoq checks in its matching switch:

```sh
opam exec --switch=coqstoq -- python3 packages/experimental/tool-rocq/native/ProofStateDiff/tests/test_cli.py \
  --binary packages/experimental/tool-rocq/native/_build/coqstoq/default/ProofStateDiff/proof_state_diff.exe \
  --coqstoq-root /data2/zjy/Research/CoqStoq/CoqStoq
```

The CLI tests reconstruct the final state from prefix deltas, compare owner-local expected output, and exercise error stopping, proof closure, shelving, bullets, Unicode/CRLF positions, project options, environment mismatch, and deadlines. The optional CoqStoq check also verifies that the queried source bytes remain unchanged.

<a id="implementation"></a>
## Implementation

[CLI entry](proof_state_diff.ml), [inspection](inspect.ml), [candidate trials](trial.ml), [snapshot export](snapshot.ml), and [diff](diff.ml) form this tool. [Shared runtime](../ocaml/runtime/) owns project initialization, sequential candidate interpretation, and VsRocq inspection event driving. [Pinned upstream metadata](../ocaml/upstream/vsrocq/UPSTREAM.json) records the MIT sources, upstream and local checksums, whitespace normalization, and the disabled language-server startup log files. CLI feedback and diagnostics remain available. Python is used for build configuration and tests only; the executable itself is OCaml.

## Try candidate code

Pass `--try-stdin` to read UTF-8 candidate code from stdin and execute it before the selected sentence. A column past the line-end cursor inserts at the end of that line. A line beyond the file appends at EOF. The trial executes only the source prefix and candidate. Prefix statements run once in source order; candidate parsing starts only after the prefix succeeds. Each call uses an in-memory document under the real file path, replays the real prefix, and discards its prover state. It never applies source edits. Tactic/plugin external I/O is not rolled back. The shared timeout and event/output budgets still apply. Trials always return per-candidate-sentence deltas, regardless of `--changes`. Adding `--expect-source-version VERSION` checks the source bytes before a one-shot trial executes. A mismatch returns `SOURCE_CHANGED`.

Add `--trial-progress-bytes N` to receive bounded `trial-progress` JSON lines before the terminal reply in one-shot or cache-worker mode. Read and drain the pipe while the trial is running. A start event precedes execution and a completion event follows success. Candidate observations can include a confirmed printable proof state. The frame budget can omit the state or sentence text while preserving the location. Use complete frames only after interruption. The default mode emits the terminal reply without progress events.

```sh
printf 'intros P HP. exact HP.\n' | opam exec --switch=coqstoq -- packages/experimental/tool-rocq/native/_build/coqstoq/default/ProofStateDiff/proof_state_diff.exe --file packages/experimental/tool-rocq/native/ProofStateDiff/tests/fixtures/Identity.v --line 3 --column 5 --try-stdin
```

A trial response has `operation: "try"`, the original `sourceVersion` and `anchor`, virtual `candidateStart`, `initialState`, candidate `changes`, `state`, `lastSuccessfulState`, and `timing` in seconds (`prefixSeconds`, `candidateSeconds`, `totalSeconds`). `anchor` is a sentence range or an empty range for a line-end insertion. An EOF append or a prefix failure that prevents resolving the target has a null anchor. EOF diagnostic ranges are bounded by the virtual source. Error `phase` distinguishes `prefix` from `candidate`; a prefix failure never executes the candidate. Candidate errors retain the last valid state and use exit 3, while success uses exit 0 even when goals remain. Initialization/timeout failures use the existing generic error response without a trusted state. An empty active goal list does not imply proof closure; inspect all goal groups and compile the final source. If the final candidate sentence successfully closes a named proof with `Qed` or `Defined`, the success response carries its name in `closedProof`.

## Look up declarations

Pass `--lookup-stdin` to read a JSON query at the position used by a trial. The query supports exact `names`, a Rocq `Search` argument in `pattern`, named `symbols`, the focused `goal`, and a `module` filter. `scope: project` adds lexical matches from sources in registered project mappings. Supply one fully qualified name and `view: proof` or `view: definition` to expand its source extent. The result has `operation: "lookup"`, `matches`, and a completeness flag. Source entries carry a digest and byte and character ranges. The prover resolves the active declarations. Source indexing uses Rocq lexical boundaries and checks compiler index digests when present. Generated names and unsupported source syntax can lack source ranges.

## Reuse a trial prefix

`--try-stdin --cache-worker` selects the Unix worker protocol. It emits `{"schemaVersion":1,"operation":"cache-ready","sourceVersionGuard":true}`, then accepts newline-delimited `{"code":"..."}` requests, one at a time. A request may include `sourceVersion` to require the retained input version before execution. Each response is `{"exitCode":0,"result":{...}}`; `exitCode` retains one-shot query semantics and `result` adds `cache: "miss" | "hit" | "bypass"` on trial responses. `--pretty` is unavailable; `--max-frame-bytes` limits input frames (default 16000000). The caller must bound response acquisition and own process-range termination.

The parent executes only the source prefix; each candidate runs in a new child with an independent Coq state and current directory. The parent validates source content, project-file discovery/options/content, loaded library metadata, search directories, and loaded OCaml package metadata/archives before reuse. Plugin files follow Coq’s dynamic-loader selection: the matching `plugin` property takes precedence over `archive` with the `plugin` predicate; whitespace and commas separate file names. File metadata includes canonical path, device, inode, size, modification time and change time. `CACHE_STALE` means the candidate has not executed; terminate this worker and rebuild before retrying. Prefixes with `Load`, `Extra Dependency`, or unresolved dependencies bypass reuse. Untracked external reads require disabling the adapter cache. Concurrent edits/builds are not transactional with proof execution.

The worker has no idle query timer. `--timeout` bounds prefix preparation, validation and each child; callers enforce the complete deadline across preparation and candidate execution. Warm `prefixSeconds` measures validation, while `candidateSeconds` includes child startup and execution; cold timing includes prefix preparation. EOF closes the worker. The adapter owns its retention and cancellation policy; see the [package configuration](../../README.md#use-this-package).
