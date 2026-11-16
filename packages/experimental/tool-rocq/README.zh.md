---
description: "从 DSH 查询配置好的 Coq/Rocq prover，读取简洁的逐句证明状态变化。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-rocq

[English](README.md) | 中文

## 概述

使用 `rocq_inspect` 检查 Coq/Rocq 证明状态，用 `rocq_try` 试验候选代码。两者通过所配置环境中独立构建的 prover，返回紧凑的状态、变化和诊断。候选继承真实源码前缀，支持多语句未完成证明，并在结束时丢弃 prover 状态，不应用源码修改。依赖必须已编译。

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

按照 [Rocq 工具指南](../../../docs/user/guide/rocq.zh.md)构建原生后端和 DSH，再加载示例 overlay。本插件显式启用后提供 `rocq_inspect`，不安装或编译 Coq 依赖。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `binary` | 必填 | filesystem/subprocess 执行环境中的可执行文件 |
| `cwd` | 必填 | 启动目录及配置中相对路径的基准 |
| `opamSwitch` | 省略 | 传给 `opam exec` 的 switch；省略时直接启动程序 |
| `projectRoot` | 省略 | 覆盖原生工程发现所采用的工作目录 |
| `coqArgs` | `[]` | `--` 后传入的显式 Coq 参数 |

[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-rocq)维护全部字段及采集和超时预算。`binaryArgs` 通常保持为空；`opamCommand` 默认为 `opam`。

`rocq_try({file, line, column, code})` 在选中语句执行前运行一段多语句候选；EOF 表示追加。原选中语句及后续源码不参与执行。若更早的前缀失败，则不运行候选。候选失败作为正常报告返回，包含候选内的错误坐标及最后有效的假设/目标；前缀、超时、取消、协议和进程失败仍是工具错误。报告包含每个成功候选步骤、全部目标分组及前缀/候选/总耗时。没有可见目标的开放证明仍需要闭合和最终编译。

每次调用启动全新 prover，并读取当前文件一次。工具不把候选代码写入磁盘，退出时丢弃 Coq 状态。tactic 或插件产生的外部 I/O 不会回滚。确认候选后，另行应用修改并编译完整证明。启用此工具时需同时重新构建适配器和原生可执行文件。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节——点击展开</summary>

[原生源码和构建目录](native/README.zh.md)与适配层放在同一个包内。原生进程负责分句、检查和打印快照。工具验证有大小限制的 JSON 响应，并重建相邻状态供纯函数格式化报告。仅显示一个目标时，可跨 evar id 的变化比较状态，但不宣称目标间存在派生关系。前缀中无变化的证明状态会折叠并注明数量，警告和错误保持可见。工具以报告字符串作为规范返回值，因此 Native 和 PTC 调用方均收到简洁文本。原始 prover JSON 仅在执行期间使用。试验按源码顺序解析并执行前缀一次，在选中语句之前停止，再在同一个 prover 状态中逐句解析并执行候选。选中语句和原后缀不会进入语法阶段执行。报告使用原始文件路径下的虚拟源码缓冲区，不从打印目标重建环境。

每次调用拥有独立管理的进程范围、超时和取消。插件卸载时取消活动调用，等待进程清理；超时或响应不一致时，不会把当前状态标记为可信。[进程管理](src/process.ts)、[原生响应验证](src/protocol.ts)和[报告格式化](src/render.ts)维护具体实现。Host 为检查使用通用读取卡片，为试验使用显示候选代码的执行卡片；两者均链接源码位置。Web 使用已有的通用工具渲染。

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

插件加载期间，两份工具 schema 加入请求组装。报告包含请求的证明文本，而不是原生 JSON 外层字段；`prefix` 仍可能较长，受配置的 DSH 输出策略限制。

#### KV Cache 影响

注册不变时，schema 保持稳定。报告追加到工具历史；可见工具集合变化时，请求中的工具定义前缀也会变化。

### rocq_try

#### 模型看到的内容

工具接受 `file`、`line`、`column` 和 `code`。报告使用 `Initial state`、`Executed`、`State after candidate` 或 `Last valid state before error`，以及 `Elapsed` 标签。候选错误作为试验反馈返回；前缀或基础设施失败设置 `isError: true`。代码不会应用到源码，最终报告明确要求最终编译。

#### Token 影响

新增 schema 和提交的候选会进入模型历史。步骤差异及诊断以文本返回；重放 prover 前缀不增加模型请求。

#### KV Cache 影响

schema 在各次试验之间保持稳定；候选参数和报告追加到历史。加载此插件会改变工具定义前缀。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

后端和部署配置决定可用的证明环境。

- 一个插件实例选择一个后端环境；更换 switch 需要匹配的原生构建和配置。
- 每次调用重放前缀，不提供常驻 prover、前缀缓存或编辑器增量同步。
- 快照包含打印后的目标和局部假设，不暴露完整全局环境，也不推断不同 goal id 间的关系。
- 原生命令行拒绝 `par:`，并要求兼容的预编译库；它与 DSH 分别构建。
- 不提供专用 Web 证明卡片；报告使用已有的通用工具结果。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作背景——点击展开</summary>

无。

</details>
