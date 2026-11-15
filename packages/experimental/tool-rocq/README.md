---
description: "Query a configured Coq/Rocq prover from DSH and read compact sentence-level proof state changes."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-rocq

English | [中文](README.zh.md)

## Summary

Ask the model to inspect a Coq/Rocq sentence by file, line, and column. Read its enclosing proposition, initial state, sentence changes, and current state as compact text. Queries run an independently built ProofStateDiff executable in the configured environment and can include the complete file prefix; dependencies must already be compiled for that environment.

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

Follow the [Rocq tool guide](../../../docs/user/guide/rocq.md) to build the native backend and DSH, then load the example overlay. This plugin is opt-in and contributes `rocq_inspect`; it does not install or compile Coq dependencies.

| Field | Default | Meaning |
|---|---|---|
| `binary` | Required | Executable in the filesystem/subprocess execution world |
| `cwd` | Required | Launch directory and base for configured relative paths |
| `opamSwitch` | Omitted | Switch passed to `opam exec`; omission launches the binary directly |
| `projectRoot` | Omitted | Override native project discovery's working directory |
| `coqArgs` | `[]` | Explicit Coq arguments after `--` |

The [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-rocq) owns every accepted field and acquisition/timeout budget. `binaryArgs` normally stays empty; `opamCommand` defaults to `opam`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The [native sources and build workspace](native/README.md) live beside the adapter. The native process owns sentence parsing, checking, and printed snapshots. The tool validates its bounded JSON response and reconstructs adjacent states for a pure report formatter. A single displayed goal can be compared across changing evar identifiers without claiming goal ancestry. Unchanged prefix steps are folded with a visible count, and warnings/errors remain visible. The tool returns the report string as its canonical value, so Native and PTC consumers both receive compact text. Raw prover JSON stays execution-local.

Each call owns a managed process range, deadline, and cancellation. Plugin unload cancels active calls and waits for process cleanup; a timeout or inconsistent response never publishes a current state as trusted. [Process management](src/process.ts), [native validation](src/protocol.ts), and [report formatting](src/render.ts) own the details. Host presentation uses the generic read card with the input file location; Web uses its existing generic tool rendering.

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

One tool schema joins request assembly while the plugin is loaded. The report contains requested proof text rather than the native JSON envelope; `prefix` can still be large and remains subject to the configured DSH output policies.

#### KV Cache effect

The schema stays stable while the registration remains unchanged. Reports append to tool history; changing the visible tool set changes the request's tool-definition prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

The backend and deployment determine the available proof environment.

- One plugin instance selects one backend environment; changing switches requires its matching native build and configuration.
- The process is one-shot; there is no persistent prover or incremental editor synchronization.
- Snapshots contain printed goals and local hypotheses. They do not expose the entire global environment or infer relationships between replaced goal ids.
- The native CLI rejects `par:` and requires compatible precompiled libraries. It is built separately from DSH.
- No specialized Web proof card is provided; reports use the existing generic tool result.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
