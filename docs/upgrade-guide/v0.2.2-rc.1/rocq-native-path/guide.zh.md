---
kind: upgrade-guide
description: "Rocq 原生构建目录和示例可执行文件路径从 ProofPlugin 移到 tool-rocq 包内。"
---

# Rocq 原生构建路径

[English](guide.md) | 中文

## 变更

源码检出在 `packages/experimental/tool-rocq/native/` 下构建 Rocq 后端，替代 `ProofPlugin/`。使用旧路径的构建脚本和 overlay 必须更新路径。包名、`rocq_inspect` 参数和报告保持不变。

## 迁移

1. 在构建脚本和工具的 `binary` 配置中，将 `ProofPlugin/` 替换为 `packages/experimental/tool-rocq/native/`。[示例 overlay](../../../../apps/cli/config/examples/rocq/cordis.yml)使用新路径。
2. 按照[原生构建说明](../../../../packages/experimental/tool-rocq/native/ProofStateDiff/README.zh.md#build)，在匹配的 opam switch 中重新构建。
3. 运行[查询文件](../../../../packages/experimental/tool-rocq/native/ProofStateDiff/README.zh.md#query-a-file)中的 fixture（测试前置数据）查询。确认 JSON 结果成功，且包含声明 `identity`、目标 `P`、假设 `P : Prop` 和 `HP : P`。
