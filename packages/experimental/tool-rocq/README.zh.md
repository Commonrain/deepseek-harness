---
description: "从 DSH 查询配置好的 Coq/Rocq prover，读取简洁的逐句证明状态变化。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-rocq

[English](README.md) | 中文

## 概述

使用 `rocq_inspect` 检查 Coq/Rocq 证明状态，用 `rocq_lookup` 搜索声明，用 `rocq_try` 试验候选代码。工具使用配置环境中独立构建的 prover。候选继承真实源码前缀，支持多语句未完成证明，并在结束时丢弃 prover 状态，不应用源码修改。依赖必须已编译。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

按照 [Rocq 工具指南](../../../docs/user/guide/rocq.zh.md)构建原生后端和 DSH，再加载示例 overlay。本插件注册 `rocq_inspect`、`rocq_lookup`、`rocq_try` 和 `rocq_apply`。先编译 Coq 依赖，再使用这些工具。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `binary` | 省略 | 原生后端可执行文件。与 `cwd` 一起设置时注册 Rocq 查询工具 |
| `cwd` | 省略 | 原生后端的启动目录，设置 `binary` 时必填 |
| `opamSwitch` | 省略 | 传给 `opam exec` 的 switch；省略时直接启动程序 |
| `projectRoot` | 省略 | 覆盖原生工程发现所采用的工作目录 |
| `coqArgs` | `[]` | `--` 后传入的显式 Coq 参数 |

[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-rocq)维护全部字段及采集和超时预算。`binaryArgs` 通常保持为空；`opamCommand` 默认为 `opam`。

设置 `compileFeedback: true` 后，工具从前台 Bash 调用的 stdout 和 stderr 中识别 Coq/Rocq 诊断与构建追踪。此选项可独立启用，沿用项目已有的编译器。`OK` 表示已识别的构建命令以退出码 0 结束，且输出没有编译器错误。项目输出中的检查范围说明会保留。即使 Shell 退出码为 0，编译器报告的文件位置和完整错误块仍会保留。日志存储可用时，带类别的编译警告及可识别的编译追踪会保存到会话日志中，工具返回原始输出的引用和读取方法。空白、无法识别、已中断或截断的输出沿用 Bash 的常规反馈。

在共享 POSIX 执行环境中，前台 Bash 构建通过 PATH 找到 `coqc` 或 `rocq compile` 时，可为首个有明确位置的证明错误附上失败前的目标和假设。包装器沿用实际编译器、工作目录、参数和环境，也覆盖脚本内的调用。它从 Rocq 的计时跟踪获取语句的字节范围，在诊断副本的解析器语句边界插入 `Redirect … Show.`。每次 Bash 调用最多重放诊断一次，核对原错误复现后返回编译诊断和捕捉的上下文。重放在原 Bash 调用中执行，沿用 Bash 的超时和取消行为。源码命令、tactic 或插件的外部 I/O 可能随重放再次发生。显式编译器路径、未支持的参数和无法匹配或获得上下文的情况会保留原编译诊断。

启用 `compileFeedback` 时可同时设置 `compileFeedbackLogFailures: true`，记录未能获取证明状态的原因。前台 Bash 调用结束后，如果首个有位置的编译错误缺少证明状态，Harness 会在宿主 stderr 写一条以 `dsh: rocq-compile-feedback` 开头的 JSON 记录，包含 Bash 调用 ID、源码位置和失败原因。`compiler-not-observed` 表示该错误没有捕获记录，例如用了显式编译器路径。其他原因包括 `sentence-boundary-unmatched`（未匹配语句边界）、`replay-error-unmatched`（原错误未复现）和 `replay-process-failed`（重放进程失败）。记录会在可用时包含重放耗时的毫秒数。

`rocq_try({file, line, column, code})` 在所选语句之前执行候选。列号超过行尾光标位置时在本行末尾插入。行号超出文件时在文件末尾追加。试验只执行源码前缀和候选。前缀失败阻止候选执行。候选被拒绝是普通反馈，包含候选内错误坐标和最后有效状态；前缀、超时、取消、协议和进程失败仍是工具错误。默认报告提供有长度上限的多目标总览：只打印一次完全相同的有序上下文前缀，再列出各目标独有的假设；长结论会明确标记截短。`goals: {start, end}` 选择目标区间，`goal` 选择单个目标及其编号上下文；`goal` 配合 `hypotheses: {start, end}` 分页读取假设，不重复结论（只传假设区间时默认目标 1）。目标区间不能与单目标或假设选择混用。`steps: {start, end}` 单独显示候选语句区间的紧凑变化，省略最终环境，不能与目标/上下文选择混用；新试验始终执行完整候选。Proof/Qed 和 bullet 均计入语句编号。`maxTraceSteps` 默认 5；`maxReportChars` 限制完整报告的 Unicode 字符数，默认 4000、最小 512，截断会明确标记并保留耗时和细读方式。没有剩余目标的开放证明仍需关闭并完整编译。

列号用语句缩进后的第一个字符。选中已有 `Proof.` 后的 `Admitted.`，可以在打开的证明中试 tactic。如果候选以 `Proof.` 开头，就选中 `Proof.`。已保存的临时 `.v` 文件也可用于试验，前提是它的前缀和依赖能在配置的项目环境中检查。

`rocq_try({file, line, column, alternatives: ["exact H1.", "exact H2."]})` 在同一源码版本和位置按顺序验证独立候选。整批共享一次 `timeoutMs` 时限，接受 2 至 `maxAlternatives` 个候选（默认上限 4）。默认 `stop: "no-goals"` 选择仍处于开放状态、且没有活动、未聚焦、搁置或放弃目标的证明。可在后续步骤添加 `Qed.`，也可用 `stop: "accepted"` 选择所有语句都成功执行的首个候选。报告包含尝试数、拒绝数，以及首个匹配候选的详情和结果引用。没有匹配时返回最后一次试验的详情和引用。前缀失败、源码变更、超时、取消或后端失败会终止整批并返回工具错误。

`rocq_try({result, goals: {start: 2, end: 4}})` 读取已保留试验，不执行代码，也不读取当前源码。该模式省略 `file`、`line`、`column` 和 `code`；所有视图选择器都支持 `result`。报告标明快照源码版本和原试验耗时，并提示当前源码可能已改变。快照限定于调用 agent 和插件生命周期，`resultMaxEntries` 默认最多保留 4 份，按 LRU 淘汰；`resultIdleMs` 默认闲置 300000 ms 过期，访问时检查。每份快照受 `maxStdoutBytes` 限制；过期内容在下次读取/插入时释放，卸载清空所有内容。未知、过期或被淘汰的引用直接报错，绝不隐式重跑候选。禁用前缀缓存后仍可读取快照。

`rocq_try({base, append: "exact HP."})` 向保留的候选追加完整语句。用 `replace: {old_string, new_string}` 替换唯一一处字面文本，空替换文本表示删除。两种方式都会以原源码版本和当前项目依赖执行完整的新候选。`base` 使用试验返回的 `Result` 引用，`result` 配合视图选择器直接读取以前的报告。引用过期或被淘汰时，重新发起试验。

`rocq_apply({candidate})` 在当前工程重新检查已接受的候选，成功后写入源码。文件系统要求读取记录时，先读取受影响的源码。默认替换原来选中的语句，或在试验所用的行尾或文件末尾插入。替换多句时，传入 `end: {line, column}`，指向末句之后的排他位置，行和 Unicode 列都从 1 开始。原源码变化后需重新试验。带版本保护的写入仅更新该文件。编译保存后的工程，验证后续源码和完整证明。`maxStdoutBytes` 也限制保留的候选文本和应用时读取的源码字节数。

设置 `proofProgress: true`，报告已保存源码中通过验证的证明闭合。候选重检最后成功执行 `Qed` 或 `Defined` 且源码写入成功时，`rocq_apply` 会在结果中记录证明名称、路径和已保存的源码版本。记录只适用于检查环境中的已保存候选。编译项目可验证候选之外的源码。

通过 Bash 直接在前台运行 `coqc -time File.v` 或 `rocq compile -time File.v` 也会报告证明进展。工具核对单个显式源码文件的完整编译成功、源码版本一致、新写入的 `.vo`，以及显式使用 `Proof` 并由 `Qed` 或 `Defined` 关证的命名证明位置。可使用工程已有的 `-Q`、`-R` 或 `-I` 加载路径。Make、Dune、复合 Shell 命令和部分编译模式暂缺受支持的逐文件观测。可用日志转存时，工具会保留原始日志，并在模型反馈中省略计时行。

试验默认复用未变化的前缀，最多保留 2 个进程，空闲 300000 ms 后回收。可配置 `cacheEnabled`、`cacheMaxEntries` 和 `cacheIdleMs`；设为 `cacheEnabled: false` 使用单次执行。每个候选在只读前缀父进程派生的临时子进程中运行。源码或项目变化、已加载库重建会在执行候选之前使缓存失效。失效前缀在同一次查询的期限内最多重建一次。缓存条目忙碌时，使用独立单次执行，不排队等待。工具不把候选代码写入磁盘，退出时丢弃 Coq 状态。tactic 或插件产生的外部 I/O 不会回滚。使用 `rocq_apply` 保存选中的候选，再编译完整证明。启用此工具时需同时重新构建适配器和原生可执行文件。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节——点击展开</summary>

[原生源码和构建目录](native/README.zh.md)与适配层放在同一个包内。原生进程负责分句、检查和打印快照。工具验证有大小限制的 JSON 响应，并重建相邻状态供纯函数格式化报告。仅显示一个目标时，可跨 evar id 的变化比较状态，但不宣称目标间存在派生关系。前缀中无变化的证明状态会折叠并注明数量，警告和错误保持可见。工具以报告字符串作为规范返回值，因此 Native 和 PTC 调用方均收到简洁文本。原始 prover JSON（包括保留的快照）仅留在执行端。试验按源码顺序解析并执行前缀一次，在选中语句之前停止，再在同一个 prover 状态中逐句解析并执行候选。选中语句和原后缀不会进入语法阶段执行。报告使用原始文件路径下的虚拟源码缓冲区，不从打印目标重建环境。

插件拥有缓存的进程范围；每次查询拥有独立的超时和取消。空闲回收和插件卸载都会终止并等待保留的进程及其试验子进程。插件卸载时取消活动调用，等待进程清理；超时或响应不一致时，不会把当前状态标记为可信。[进程管理](src/process.ts)、[原生响应验证](src/protocol.ts)和[报告格式化](src/render.ts)维护具体实现。Host 为检查使用通用读取卡片，为试验使用显示候选代码的执行卡片；两者均链接源码位置。Web 使用已有的通用工具渲染。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [构建和使用模型工具](../../../docs/user/guide/rocq.zh.md)。
- [原生后端及兼容性](native/ProofStateDiff/README.zh.md)。
- [工具开发与结果投影](../../../docs/cookbook/adding-a-tool.zh.md)。

-----

<a id="model-experience"></a>
## 模型体验

### rocq_inspect

#### 模型看到的内容

`rocq_inspect` 接受 `file`、从一开始的 `line` 和按 Unicode 标量计数的 `column`，以及可选的 `changes: none | sentence | prefix`，默认为 `sentence`。报告以英文标签和消息显示命题、初始状态、执行语句及其可观察变化和当前状态。源码文本和证明器诊断保持原文。前缀中的无变化步骤会计数并折叠。失败报告指出失败语句；所有历史模式都会在可用时显示执行错误前的最后有效状态，并将它与选中语句执行后不可用的状态明确区分。失败查询设置 `isError: true`；Session 日志通过带 `ROCQ_` 前缀的错误码保留失败类别。后端 JSON、goal id、字节偏移和工具链元数据不进入报告。

#### Token 影响

插件的工具 schema 进入模型请求。报告包含请求的证明文本，而不是原生 JSON 外层字段；`prefix` 仍可能较长，受配置的 DSH 输出策略限制。

#### KV Cache 影响

注册不变时，schema 保持稳定。报告追加到工具历史；可见工具集合变化时，请求中的工具定义前缀也会变化。

### rocq_lookup

#### 模型看到的内容

给出 `file`、`line`、`column`，查询语句之前的环境。用 `names` 精确找名字，或组合 `pattern`、`symbols`、`module`、`goal` 搜索。每条可用结果以 `Use:` 开头，给出 Rocq 在该位置能解析的准确引用。结果包含签名和隐式参数，声明全名与可用引用不同时也会列出。`scope: project` 同时查项目根目录及显式注册的 Coq 映射中的源码。匹配的编译索引可以帮助识别待导入声明。仅在源码中找到的结果注明可用性未验证。指定一个全限定名并传入 `view: proof` 或 `view: definition` 可以展开源码正文。源码缺失或不匹配时，prover 返回的签名仍可使用。

#### Token 影响

查询参数和有长度上限的声明报告进入模型历史。证明和定义正文需要显式选择源码视图。`lookupMaxResults`、`lookupMaxFiles`、`lookupMaxFileBytes` 限制收集范围。报告沿用 `maxReportChars`。工具本身无需调用模型。

#### KV Cache 影响

插件启用期间工具 schema 保持稳定。查询报告追加到会话历史。

### rocq_try

#### 模型看到的内容

工具接受源码位置和 `code` 或有序 `alternatives`，也可用 `result` 读取已有快照。各模式均支持目标、假设或语句区间选择。报告包含 `State after candidate` 或 `Last valid state before error`、去重后的目标数量、带编号的局部上下文或所选变化，以及 `Elapsed`。缓存试验还显示 `Prefix cache: miss`、`hit` 或 `bypass`。跨聚焦分组的同一目标只计数一次。区间差异不重复打印变化前的目标，已打印过的相同结论使用引用；未变化的步骤不重复环境。默认最终环境已显示的完整局部上下文前缀若在 Coq 错误中重复出现，会替换为引用。候选失败仍是试验反馈；前缀和基础设施失败设置 `isError: true`。 超时属于工具错误。它根据收到的记录报告最近观察到的阶段、正在执行的语句和最后完成的语句。只有收到完整状态，才会显示 `Last confirmed proof state`。源码前缀使用源码坐标，候选语句使用相对提交文本的坐标。超时报告不会生成结果或候选引用。

#### Token 影响

schema 和提交的候选会进入模型历史。每份响应都有长度限制；最终状态查询不包含中间历史，区间查询不重复最终上下文。新试验可复用未变化的前缀，但完整执行候选；`result` 视图复用冻结反馈，不执行 prover。工具内部不调用模型。

#### KV Cache 影响

schema 在各次试验之间保持稳定；候选参数和报告追加到历史。加载此插件会改变工具定义前缀。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

后端和部署配置决定可用的证明环境。

- 一个插件实例选择一个后端环境；更换 switch 需要匹配的原生构建和配置。
- 前缀复用需要 Unix 进程派生，仅限同一文件、同一位置，任何源码修改都会使其失效；不提供编辑器增量同步。包含 `Load`、`Extra Dependency` 或依赖指纹无法解析的前缀不复用。若 tactic/插件读取未跟踪的外部输入，应设置 `cacheEnabled: false`。
- 快照包含打印后的目标和局部假设，不暴露完整全局环境，也不推断不同 goal id 间的关系。
- 原生命令行拒绝 `par:`，并要求兼容的预编译库；它与 DSH 分别构建。
- 不提供专用 Web 证明卡片；报告使用已有的通用工具结果。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作背景——点击展开</summary>

无。

</details>
