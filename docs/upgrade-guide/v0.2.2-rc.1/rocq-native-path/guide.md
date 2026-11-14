---
kind: upgrade-guide
description: "The Rocq native build directory and example binary path move from ProofPlugin to the tool-rocq package."
---

# Rocq native build paths

English | [中文](guide.zh.md)

## Change

Source checkouts build the Rocq backend under `packages/experimental/tool-rocq/native/` instead of `ProofPlugin/`. Build scripts and overlays that use the old path must update it. The package name, `rocq_inspect` arguments, and reports stay the same.

## Migration

1. Replace `ProofPlugin/` with `packages/experimental/tool-rocq/native/` in your build scripts and the tool's `binary` configuration. The [example overlay](../../../../apps/cli/config/examples/rocq/cordis.yml) uses the new path.
2. Rebuild in the matching opam switch, following the [native build instructions](../../../../packages/experimental/tool-rocq/native/ProofStateDiff/README.md#build).
3. Run the fixture query in [Query a file](../../../../packages/experimental/tool-rocq/native/ProofStateDiff/README.md#query-a-file). Confirm a successful JSON result with declaration `identity`, goal `P`, and hypotheses `P : Prop` and `HP : P`.
