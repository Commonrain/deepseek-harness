---
kind: upgrade-guide
description: "The Rocq adapter enables prefix caching and requires a native backend supporting the worker protocol."
---

# Rocq prefix cache backend

English | [中文](guide.zh.md)

## Change

`tool-rocq` enables prefix caching for `rocq_try` by default. An older native executable that only supports one-shot queries cannot serve cached trials. Source checkouts and custom overlays that configure `binary` must rebuild the native backend alongside the adapter.

`rocq_try` defaults to a multi-goal overview and returns a retained `result` reference. Existing trial arguments remain valid; to read another view without re-execution, send `result` with selectors and omit `file`, `line`, `column` and `code`. References are temporary and agent-scoped.

## Migration

1. Rebuild the native executable in the project's matching opam switch using the [native build instructions](../../../../packages/experimental/tool-rocq/native/ProofStateDiff/README.md#build), and rebuild DSH with `pnpm run build`.
2. Update the overlay's `binary` path if the build location changes. To keep an older backend temporarily, set `cacheEnabled: false` under the plugin's `config`.
3. Run two `rocq_try` calls at the same unchanged file position. Confirm `Prefix cache: miss.` followed by `Prefix cache: hit.` for a reusable prefix. See the [configuration and limitations](../../../../packages/experimental/tool-rocq/README.md).
