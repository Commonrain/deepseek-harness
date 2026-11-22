# Inspect and try Coq/Rocq proofs from DSH

English | [中文](rocq.zh.md)

This guide enables the experimental `rocq_inspect`, `rocq_lookup`, `rocq_try` and `rocq_apply` model tools in a source checkout. You need the target project's Coq/Rocq environment and precompiled libraries. The native backend is separate from the DSH build.

## Find declarations

Use `rocq_lookup` at the source position where you need a lemma. Pass `names` to look up several known names in one call. To discover a lemma, pass a Rocq `Search` argument such as `pattern: "(_ = _)"`, or pass `goal: true` inside an open proof. Use `module` to narrow the results. `scope: project` searches mapped source files by name or explicit `symbols` in addition to the current Rocq environment.

Results show a usable reference and its complete type when the declaration is available now. For an exact source excerpt, pass one fully qualified name and select `view: proof` or `view: definition`. See the [lookup report and limits](../../../packages/experimental/tool-rocq/README.md#rocq_lookup).

## Build

Run from the deepseek-harness repository root. The `coqstoq` example uses this machine's existing Coq 8.18 switch:

```sh
pnpm install
opam exec --switch=coqstoq -- make -C packages/experimental/tool-rocq/native BUILD_DIR=_build/coqstoq
pnpm run build
```

The [native backend instructions](../../../packages/experimental/tool-rocq/native/ProofStateDiff/README.md) cover other switches and versions. DSH's build compiles the TypeScript adapter; it does not rebuild the OCaml executable. Rebuild the native executable after changing its source, including the `initialState` and `lastSuccessfulState` snapshots used by this adapter.

## Start DSH with the tool

The [example overlay](../../../apps/cli/config/examples/rocq/cordis.yml) selects the native binary built above and runs it through `opam exec --switch=coqstoq`. Its paths use the launch directory, so keep the repository root as your current directory.

The overlay also enables compact feedback for Bash Coq/Rocq builds and can attach the proof context to a compiler error. Set `compileFeedback: false` in your copy to keep regular Bash output. See the [Rocq package reference](../../../packages/experimental/tool-rocq/README.md#use-this-package).

```sh
DEEPSEEK_BASE_URL=https://api.deepseek.com/anthropic node apps/cli/lib/bin.js web --patch apps/cli/config/examples/rocq/cordis.yml --no-open --port 0
```

The command selects the official DeepSeek Messages endpoint for this process; it also overrides a preexisting `DEEPSEEK_BASE_URL` pointing to a Chat Completions path. For another provider, use your configured endpoint instead. Open the address printed by DSH, configure a model if needed, and start a conversation. Ask it:

```text
Use rocq_inspect on /data2/zjy/Research/CoqStoq/CoqStoq/test-repos/dblib/src/DeBruijn.v at line 285, column 4 with changes sentence. Tell me the proposition and the proof-state changes.
```

The selected sentence is `intros.` in `lift_lift_reversed`. The tool returns a compact initial state, executed sentence and diff, and current state. It does not send the native JSON envelope to the model. Native tools and PTC calls receive the same report string.

For a one-shot model call, use the same overlay with the headless profile:

```sh
DEEPSEEK_BASE_URL=https://api.deepseek.com/anthropic node apps/cli/lib/bin.js headless --patch apps/cli/config/examples/rocq/cordis.yml "Use rocq_inspect exactly once on packages/experimental/tool-rocq/native/ProofStateDiff/tests/fixtures/Identity.v at line 3 column 5 with changes sentence. Report the proposition and the added hypotheses."
```

## Choose the amount of history

The model passes file, line, and column; lines and Unicode-scalar columns start at one. `changes` defaults to `sentence`, which includes the state before that sentence, its changes, and the current state. `prefix` includes changes from the beginning of the file through that sentence. On success, `none` reports only the selected sentence and current state. On execution failure, all modes include the last valid state before the error when available; the requested after-state remains unavailable. In `prefix` mode, unchanged proof-state steps are folded with a count; single-sentence mode always displays the selected sentence. Warnings and errors remain visible.

Each query uses the configured environment and reads the file currently on disk. `_RocqProject`/`_CoqProject` discovery and installed dependencies are handled by the native backend. Adjust `binary`, `opamSwitch`, and any `projectRoot`/`coqArgs` configuration together when selecting another environment. See the [adapter reference](../../../packages/experimental/tool-rocq/README.md) for bounds, cancellation, failures, and limitations.

## Try candidate proof code

The same overlay registers `rocq_try`; rebuild its native executable as well as DSH. Pass `file`, one-based `line`/Unicode-scalar `column` inside the statement to replace, and `code` containing one or more complete sentences. The trial runs before that statement or at an insertion point. A column past the line-end cursor inserts at the end of that line. A line beyond the file appends at EOF. For example:

```json
{"file":"packages/experimental/tool-rocq/native/ProofStateDiff/tests/fixtures/Identity.v","line":3,"column":5,"code":"intros P HP. exact HP."}
```

The initial goal is `forall P : Prop, P -> P`; the trial introduces `P` and `HP`, then leaves an open proof without remaining goals. It does not run the original `exact HP.` or `Qed.`. Candidate errors return the failed sentence, candidate-local coordinates, and the last valid state; failures earlier in the prefix stop the trial. Successive candidates run in isolated child processes, inherit the real prefix environment, and never apply candidate source edits. A trial is not a final proof check: apply the selected code separately and compile the complete theorem. Prover state is discarded; external I/O by tactics/plugins is not rolled back. Shared configuration controls cancellation, process/output limits, and the complete call deadline. Unchanged prefixes are cached by default; reports identify misses, hits and bypasses. Configure retention or disable reuse using the [adapter cache options](../../../packages/experimental/tool-rocq/README.md#use-this-package). The default report gives a bounded multi-goal overview, sharing identical context prefixes once. Use `goals: {"start": 2, "end": 4}` for a goal interval or `goal: 2` for one goal. Each trial returns `Result: <reference>`. To view that trial again without running its candidate, call `rocq_try({"result":"<reference>","goal":2})`; omit file/position/code. Add `hypotheses: {"start": 1, "end": 8}` to page context without repeating the conclusion, or use `steps: {"start": 2, "end": 3}` separately for parsed-sentence changes, including Proof/Qed and bullets. A new trial always executes the complete candidate. Trace requests cannot include goal/context selectors; goal intervals cannot combine with single-goal/hypothesis selection. Frozen reads identify the source version and original timing, may differ from current source, and never silently rerun expired or evicted references. Snapshots belong to the calling agent and plugin lifetime; the [adapter options](../../../packages/experimental/tool-rocq/README.md#use-this-package) configure retention. `maxTraceSteps` defaults to 5; `maxReportChars` bounds every report to 4000 Unicode characters by default (minimum 512), with explicit truncation.

Use `rocq_try({base: "<reference>", append: "exact HP."})` to extend a retained candidate, or pass `replace: {old_string, new_string}` to change one unique occurrence. Read the affected source before saving. Use `rocq_apply({candidate: "<accepted reference>"})` to replace the selected statement or insert at the tested line end or EOF. Supply an exclusive `end: {line, column}` when replacing multiple statements. Compile the saved project to check the completed proof.
