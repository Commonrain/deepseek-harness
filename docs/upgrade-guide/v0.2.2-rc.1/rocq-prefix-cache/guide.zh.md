---
kind: upgrade-guide
description: "Rocq 适配器默认启用前缀缓存，需要支持 worker 协议的原生后端。"
---

# Rocq 前缀缓存后端

[English](guide.md) | 中文

## 变更

`tool-rocq` 默认对 `rocq_try` 启用前缀缓存。仅支持单次查询的旧原生可执行文件无法处理缓存试验。源码用户及通过自定义覆盖配置 `binary` 的用户，需要与适配器一起重新构建原生后端。

`rocq_try` 默认返回多目标总览和保留结果的 `result` 引用。原试验参数仍可用；细读时传 `result` 和选择器，省略 `file`、`line`、`column`、`code`，即可避免重跑候选。引用是临时的，仅供原调用 agent 使用。

## 迁移

1. 按照[原生构建说明](../../../../packages/experimental/tool-rocq/native/ProofStateDiff/README.zh.md#build)，在项目对应的 opam switch 中重新构建原生可执行文件，并运行 `pnpm run build` 重新构建 DSH。
2. 若构建位置改变，更新覆盖文件中的 `binary` 路径。临时保留旧后端时，在插件的 `config` 下设置 `cacheEnabled: false`。
3. 对未变化的同一文件位置连续调用两次 `rocq_try`。对于可复用的前缀，确认先返回 `Prefix cache: miss.`，再返回 `Prefix cache: hit.`。参见[配置和限制](../../../../packages/experimental/tool-rocq/README.zh.md)。
