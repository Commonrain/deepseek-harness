# 从 DSH 检查与试验 Coq/Rocq 证明

[English](rocq.md) | 中文

本指南在源码仓库中启用实验性的 `rocq_inspect`、`rocq_lookup`、`rocq_try` 和 `rocq_apply` 模型工具。你需要目标工程的 Coq/Rocq 环境和预编译依赖库。原生后端与 DSH 分别构建。

## 查找声明

在需要引理的源码位置调用 `rocq_lookup`。传入 `names` 可在一次调用中精确查询多个已知名字。发现引理时，传入 Rocq 的 `Search` 参数，例如 `pattern: "(_ = _)"`，或在开放证明内指定 `goal: true`。用 `module` 缩小范围。`scope: project` 还按名字或显式的 `symbols` 查找已映射的工程源码。

可用的声明会给出当前位置能引用的名字和完整类型。传入一个全限定名并选择 `view: proof` 或 `view: definition` 可读取对应的源码片段。参见[查询报告和限制](../../../packages/experimental/tool-rocq/README.zh.md#rocq_lookup)。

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

此 overlay 也启用 Bash 中 Coq/Rocq 编译的精简反馈，可为编译错误附上证明上下文。在自己的配置中将 `compileFeedback` 设为 `false` 可保留 Bash 的常规输出。详见 [Rocq 包参考](../../../packages/experimental/tool-rocq/README.zh.md#use-this-package)。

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

## 试验候选证明代码

同一个 overlay 会注册 `rocq_try`；需要同时重新构建原生可执行文件和 DSH。传入 `file`、待替换语句内从一开始的 `line`/Unicode 标量 `column`，以及包含一条或多条完整语句的 `code`。试验从该语句执行前或插入位置开始。列号超过行尾光标位置时在本行末尾插入。行号超出文件时在文件末尾追加。例如：

```json
{"file":"packages/experimental/tool-rocq/native/ProofStateDiff/tests/fixtures/Identity.v","line":3,"column":5,"code":"intros P HP. exact HP."}
```

初始目标为 `forall P : Prop, P -> P`；试验引入 `P` 和 `HP`，然后留下没有剩余目标的开放证明。它不会执行原来的 `exact HP.` 或 `Qed.`。候选错误返回失败语句、候选内坐标和最后有效状态；更早的前缀失败会阻止试验。连续候选在隔离的子进程中运行，继承真实前缀环境，且不会应用候选源码修改。试验不是最终证明检查：需另行应用选中代码并编译完整定理。prover 状态会被丢弃；tactic/插件的外部 I/O 不回滚。共用配置控制取消、进程/输出限制和整次调用时限。默认缓存未变化的前缀；报告注明未命中、命中或跳过。使用[适配器缓存选项](../../../packages/experimental/tool-rocq/README.zh.md#use-this-package)调整保留策略或关闭复用。默认报告提供有长度上限的多目标总览，完全相同的上下文前缀只显示一次。用 `goals: {"start": 2, "end": 4}` 选择目标区间，或 `goal: 2` 选择单个目标。每次试验返回 `Result: <reference>`；调用 `rocq_try({"result":"<reference>","goal":2})` 可读取该试验而不重跑候选，此时省略文件、位置和代码。加入 `hypotheses: {"start": 1, "end": 8}` 可分页读取上下文而不重复结论，或单独用 `steps: {"start": 2, "end": 3}` 读取语句变化（Proof/Qed 和 bullet 也计数）。新试验始终执行完整候选。步骤选择不能与目标/上下文选择混用；目标区间不能与单目标或假设选择混用。快照读取标明源码版本和原耗时，可能与当前源码不同；引用过期或被淘汰时直接报错，绝不隐式重跑。快照仅在调用 agent 和插件生命周期内有效；保留策略见[适配器选项](../../../packages/experimental/tool-rocq/README.zh.md#use-this-package)。`maxTraceSteps` 默认 5；`maxReportChars` 限制每份报告的 Unicode 字符数，默认 4000、最小 512，截断明确标记。

用 `rocq_try({base: "<reference>", append: "exact HP."})` 扩展保留的候选，或传入 `replace: {old_string, new_string}` 替换唯一一处匹配。保存前读取受影响的源码。用 `rocq_apply({candidate: "<accepted reference>"})` 替换所选语句，或在试验所用的行尾或文件末尾插入。替换多条语句时传入排他的 `end: {line, column}`。保存后编译整个项目，检查完整证明。
