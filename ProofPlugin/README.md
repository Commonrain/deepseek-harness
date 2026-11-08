---
description: "Native Coq/Rocq proof tools, shared OCaml execution support, and their build layout."
---

# ProofPlugin

English | [中文](README.zh.md)

## Summary

This directory owns native proof tools. [ProofStateDiff](ProofStateDiff/README.md) is a one-shot command that locates a sentence by file, line, and column, returns its proof state and enclosing declaration, and optionally exports adjacent-state changes.

VsRocq sources and all tool-specific build/test scripts live here. Compilation and execution use these files without a separate VsRocq checkout or server; the target opam switch supplies Coq/Rocq and the OCaml libraries listed in the build instructions.

## Layout

| Directory | Responsibility |
|---|---|
| `ProofStateDiff/` | CLI, snapshot export, structural diff, and native execution tests |
| `ocaml/runtime/` | Shared source positions, project loading, structured failures, and VsRocq event driving |
| `ocaml/upstream/vsrocq/` | Pinned MIT-licensed VsRocq sources, license, and checksum manifest |
| `ocaml/configure.py` | Build settings for the active Coq/Rocq OCaml runtime |
| `_build/` | Ignored, separate build outputs for each target switch |

All native tools share the Dune workspace here. Add another tool in a sibling directory and depend on `proof_runtime`; keep its own CLI, output, and tests beside it. The native executable returns JSON; the [DSH adapter](../packages/experimental/tool-rocq/README.md) exposes compact proof reports to the model.

## Further reading

See [build and execution instructions](ProofStateDiff/README.md) and the [upstream source manifest](ocaml/upstream/vsrocq/UPSTREAM.json). The manifest hashes cover the copied source files; generated Dune files and the LSP version header are build configuration.
