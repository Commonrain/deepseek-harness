---
description: "原生 Coq/Rocq 证明工具、共享 OCaml 执行支持及其构建目录组织。"
---

# ProofPlugin

[English](README.md) | 中文

## 概述

本目录存放原生证明工具。[ProofStateDiff](ProofStateDiff/README.zh.md) 是一个单次调用的命令，通过文件、行、列定位 sentence，返回证明状态和所属声明，并可选地导出相邻状态之间的变化。

VsRocq 源码和所有工具专用的构建、测试脚本均在本目录中。编译和执行使用这些文件，无需独立的 VsRocq 仓库或服务；目标 opam switch 提供 Coq/Rocq 和构建说明列出的 OCaml 库。

## 目录组织

| 目录 | 职责 |
|---|---|
| `ProofStateDiff/` | CLI（命令行界面）、快照导出、结构化 diff 和原生执行测试 |
| `ocaml/runtime/` | 共享的源码位置、工程加载、结构化错误和 VsRocq 事件驱动 |
| `ocaml/upstream/vsrocq/` | 固定版本、MIT 许可的 VsRocq 源码、许可证和校验和清单 |
| `ocaml/configure.py` | 当前 Coq/Rocq OCaml runtime 的构建配置 |
| `_build/` | 已忽略、按目标 switch 分开的构建产物 |

所有原生工具共用此处的 Dune workspace。新增工具放在同级目录，依赖 `proof_runtime`；各自的 CLI、输出和测试放在工具自己的目录中。原生可执行文件返回 JSON；[DSH 适配层](../packages/experimental/tool-rocq/README.zh.md)向模型提供简洁的证明报告。

## 延伸阅读

参阅[构建和执行说明](ProofStateDiff/README.zh.md)及[上游源码清单](ocaml/upstream/vsrocq/UPSTREAM.json)。清单校验和覆盖复制的源文件；生成的 Dune 文件和 LSP 版本头属于构建配置。
