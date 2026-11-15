# 从 DSH 查询 Coq/Rocq 证明

[English](rocq.md) | 中文

本指南在源码仓库中启用实验性的 `rocq_inspect` 模型工具。你需要目标工程的 Coq/Rocq 环境和预编译依赖库。原生后端与 DSH 分别构建。

## 构建

在 deepseek-harness 仓库根目录执行。`coqstoq` 示例使用本机已有的 Coq 8.18 switch：

```sh
pnpm install
opam exec --switch=coqstoq -- make -C packages/experimental/tool-rocq/native BUILD_DIR=_build/coqstoq
pnpm run build
```

[原生后端说明](../../../packages/experimental/tool-rocq/native/ProofStateDiff/README.zh.md)覆盖其他 switch 和版本。DSH 构建会编译 TypeScript 适配层，不会重编 OCaml 可执行文件。修改原生源码后需要重编，其中包括本适配层使用的 `initialState` 和 `lastSuccessfulState` 状态快照。

## 启动带工具的 DSH

[示例 overlay](../../../apps/cli/config/examples/rocq/cordis.yml)选择上面构建的原生程序，通过 `opam exec --switch=coqstoq` 运行。路径以启动目录为基准，因此请保持当前目录为仓库根目录。

```sh
DEEPSEEK_BASE_URL=https://api.deepseek.com/anthropic node apps/cli/lib/bin.js web --patch apps/cli/config/examples/rocq/cordis.yml --no-open --port 0
```

命令仅为本进程选择 DeepSeek 官方 Messages 地址，同时覆盖可能指向 Chat Completions 路径的已有 `DEEPSEEK_BASE_URL`。使用其他服务商时应改用自己的配置地址。打开 DSH 输出的地址，按需配置模型并开始对话。可以输入：

```text
Use rocq_inspect on /data2/zjy/Research/CoqStoq/CoqStoq/test-repos/dblib/src/DeBruijn.v at line 285, column 4 with changes sentence. Tell me the proposition and the proof-state changes.
```

选中的语句是 `lift_lift_reversed` 中的 `intros.`。工具返回简洁的初始状态、执行语句及 diff、当前状态，不会把原生 JSON 外层字段发送给模型。Native 工具和 PTC 调用都收到同一份报告字符串。

单次模型调用可使用相同 overlay 和 headless profile：

```sh
DEEPSEEK_BASE_URL=https://api.deepseek.com/anthropic node apps/cli/lib/bin.js headless --patch apps/cli/config/examples/rocq/cordis.yml "Use rocq_inspect exactly once on packages/experimental/tool-rocq/native/ProofStateDiff/tests/fixtures/Identity.v at line 3 column 5 with changes sentence. Report the proposition and the added hypotheses."
```

## 选择历史范围

模型传入文件、行、列；行和按 Unicode 标量计数的列从一开始。`changes` 默认为 `sentence`，包含该句执行前的状态、变化和当前状态。`prefix` 包含从文件开头到该句的变化。成功时，`none` 仅报告选中语句和当前状态。执行失败时，所有模式都会在可用时返回错误前的最后有效状态；请求的执行后状态仍不可用。`prefix` 模式折叠证明状态无变化的步骤并注明数量；单句模式始终显示选中的语句。警告和错误保持可见。

每次查询使用配置的环境，读取当前磁盘上的文件。原生后端负责发现 `_RocqProject`/`_CoqProject` 以及加载已安装的依赖。选择其他环境时，应一起调整 `binary`、`opamSwitch` 和所需的 `projectRoot`/`coqArgs` 配置。边界限制、取消、失败和已知限制参见[适配层参考](../../../packages/experimental/tool-rocq/README.zh.md)。
