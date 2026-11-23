---
description: "构建和运行原生 Coq/Rocq sentence 查询程序，读取 JSON 状态和 diff 结果，验证工程依赖。"
---

# ProofStateDiff

[English](README.md) | 中文

## 概述

`proof_state_diff` 接受 `.v` 文件及源码位置，通过[仓库内置的 VsRocq 源码](../README.zh.md)执行到选中的 sentence，返回所属声明和可打印的证明状态。可选输出包括单句的变化，或从文件开头到该句的全部逐句变化。单次调用启动新进程；可选的候选 worker 保留只读前缀。两种模式均不需要 VSCode 或 DSH。

## 目录

- [构建](#build)
- [查询文件](#query-a-file)
- [工程依赖](#project-dependencies)
- [读取输出](#read-the-output)
- [失败与限制](#failures-and-limits)
- [验证](#verification)
- [实现](#implementation)

<a id="build"></a>
## 构建

在仓库根目录执行命令，并使用目标工程的 opam switch 构建。现有 `coqstoq` 提供 Coq 8.18.0；现有 `vsrocq-9` 提供 Rocq 9.1.0。两种构建及通用原生测试均已执行验证。`pvbench-dsh` 中的 Coq 8.20.1 也通过原生查询及候选试验测试。兼容分支还覆盖 8.19、9.0 和 9.2，但本机尚未测试这些版本。

```sh
opam exec --switch=coqstoq -- make -C packages/experimental/tool-rocq/native BUILD_DIR=_build/coqstoq
opam exec --switch=vsrocq-9 -- make -C packages/experimental/tool-rocq/native BUILD_DIR=_build/rocq91
```

可执行文件分别位于 `packages/experimental/tool-rocq/native/_build/coqstoq/default/ProofStateDiff/proof_state_diff.exe` 和 `packages/experimental/tool-rocq/native/_build/rocq91/default/ProofStateDiff/proof_state_diff.exe`。同一工作目录中，不同 switch 的构建应串行执行：配置文件共享，构建产物分开。程序检查当前 `OPAM_SWITCH_PREFIX` 是否与构建时的 switch 一致，不一致时明确拒绝。

构建依赖 Python 3、Make、OCaml、Dune ≥3.5、匹配的 `coq-core` 或 `rocq-runtime`，以及 OCaml 包 `base`、`lsp`、`sel`、`yojson`、`sexplib`、`uutf`、`ppx_import`、`ppx_optcomp`、`ppx_sexp_conv` 和 `ppx_yojson_conv` 和 `findlib`。两个已测试的 switch 均已安装这些依赖；构建过程不安装或升级包。

<a id="query-a-file"></a>
## 查询文件

此测试查询返回 sentence `intros P HP.`、声明 `identity`、目标 `P` 和假设 `P : Prop`、`HP : P`：

```sh
opam exec --switch=coqstoq -- packages/experimental/tool-rocq/native/_build/coqstoq/default/ProofStateDiff/proof_state_diff.exe \
  --file packages/experimental/tool-rocq/native/ProofStateDiff/tests/fixtures/Identity.v \
  --line 3 --column 5 --changes prefix --pretty
```

行、列从一开始；列按 Unicode 标量值计数，不是字节或 UTF-16 code unit。返回的字节偏移从零开始。范围左闭右开。位置在 sentence 内时选中该句；光标恰好位于句末时也选中该句。其他空白和独立注释返回 `NO_SENTENCE`。Bullet 和花括号也属于 sentence。

| `--changes` | 结果 |
|---|---|
| `none`（默认） | 选中句子、所属声明、诊断及执行后的状态 |
| `sentence` | 额外包含该句相对于上一句状态的 delta |
| `prefix` | 额外包含从文件开头到选中句子的全部 delta |

<a id="project-dependencies"></a>
## 工程依赖

程序从源码所在目录向上查找最近的 `_RocqProject` 或 `_CoqProject`，同一目录中优先使用 `_RocqProject`。Coq 自带的工程解析器解析其中的 `-Q`、`-R` 和 `-I` 路径。`--project-file FILE` 指定工程文件；`--no-project` 禁止自动发现。`--project-root DIR` 设置显式 Coq 参数的工作目录；未指定时使用发现的工程目录或源码目录。

下面的真实 CoqStoq 查询通过仓库的 `_CoqProject` 加载 `Dblib.DblibTactics`，返回 `lift_lift_reversed` 中的 `intros.`：

```sh
opam exec --switch=coqstoq -- packages/experimental/tool-rocq/native/_build/coqstoq/default/ProofStateDiff/proof_state_diff.exe \
  --file /data2/zjy/Research/CoqStoq/CoqStoq/test-repos/dblib/src/DeBruijn.v \
  --line 285 --column 4 --changes sentence --pretty
```

CoqStoq 还在 `coqstoq/predefined_projects.py` 中声明编译参数。仓库没有适用的工程文件时，在 `--` 后传入对应参数。以下命令验证显式加载路径：

```sh
opam exec --switch=coqstoq -- packages/experimental/tool-rocq/native/_build/coqstoq/default/ProofStateDiff/proof_state_diff.exe \
  --file /data2/zjy/Research/CoqStoq/CoqStoq/test-repos/dblib/src/DeBruijn.v \
  --line 285 --column 4 --changes sentence \
  --no-project --project-root /data2/zjy/Research/CoqStoq/CoqStoq/test-repos/dblib \
  -- -Q src Dblib
```

Switch 中安装的依赖由 Coq/Rocq 在运行时加载，包括原生插件；不需要在本程序中逐个列出。真实工程测试通过已安装的 MathComp 执行 RegLang 的 ssreflect 证明，加载本地 Dblib 模块并加载 ExtLib。依赖的 `.vo` 和原生插件必须已用选定工具链编译。新增普通的兼容证明库无需重编本程序；更换其 Coq/Rocq 或 OCaml 工具链时则需要重编。

<a id="read-the-output"></a>
## 读取输出

除 `--help` 和 `--version` 外，stdout 输出一份 JSON 结果；解释器输出转到 stderr。`--pretty` 对同一结果添加缩进。`schemaVersion` 为 `1`。`sourceVersion` 是输入字节的 MD5 内容标识，不是安全摘要。

| 字段 | 含义 |
|---|---|
| `sentence` | 从一开始的句子序号、完整文本及源码范围 |
| `declaration` | 所属声明的名称、文本和范围，或 `null` |
| `state` | 选中句子执行后的可信状态；不可用时为 `null` |
| `state.proof` | 证明外为 `null`；否则为四组有序目标列表 |
| `diagnostics` | 选中句子的 Rocq feedback 和检查错误 |
| `completedThrough` | 最后一条成功执行的句子序号 |
| `changes` | 可选的有序句子记录，包含状态、delta 和诊断 |
| `initialState` | 请求区间执行前的状态，在单句或前缀变化模式下返回 |
| `lastSuccessfulState` | 发生 `EXECUTION_FAILED` 时失败前最后有效的状态，所有历史模式均返回 |
| `project`、`toolchain` | 实际工程参数、构建 switch 和编译器版本 |

四组目标列表分别是 `goals`、`unfocusedGoals`、`shelvedGoals` 和 `givenUpGoals`，它们可能重叠。假设提供 `names`、`type` 和可选的定义体 `body`。列表为空的活动证明与 `Qed.` 后的 `state.proof = null` 不同。

Delta 包含 `proofOpened`、`proofClosed`、`added`、`removed`、`updated` 和 `orderAfter`。目标按 id 去重，并显式记录所属列表。更新比较目标文本、名称、假设和所属列表；`orderAfter` 保留各列表顺序。合并显示的假设按单个名称、类型和定义体比较。Goal id 改变时报告移除和新增；delta 不推断派生关系，也不将目标消失解释为已证明。完整 after 状态从 VsRocq 缓存读取，before 就是上一句的 after，不会在每条输出记录中重复保存。

<a id="failures-and-limits"></a>
## 失败与限制

程序在第一次执行失败时停止，返回 `EXECUTION_FAILED`、失败句子和诊断。所有历史模式还会通过 `lastSuccessfulState` 返回最后有效状态，即使失败语句位于查询位置之前；它是失败前的状态，不代表执行后的成功状态。前缀输出止于该错误，其 delta 为 `null`；请求的状态不可用。目标之前或目标处的解析错误单独报告；目标之后的解析错误不使之前的状态失效。不过，后面的语法错误仍可能使包含目标的整个语法结构无法解析。

退出码：`0` 表示成功，`2` 表示无效输入、工程或状态查询，`3` 表示执行前缀失败，`124` 表示超时，`130` 表示取消。其他 Rocq 错误返回 `1`；上游直接退出时保留其退出码，并输出 `ROCQ_TERMINATED`，详情位于 stderr。`--timeout SECONDS` 默认 60，覆盖源码读取、初始化、解析、执行和快照格式化。Unix 定时器可中断 OCaml 执行；不响应中断的原生代码仍需调用方终止进程。`--max-events N` 默认 1000000，分别限制解析和执行操作。

进程解析整个文档，只执行到目标句。证明委派已禁用，以便状态保留在本地；本工具单次运行，不管理 tactic worker，因此明确拒绝 `par:` tactic selector。快照暴露打印后的目标和局部假设，不包括完整全局环境、证明项或 evar 图。此 CLI 不提供常驻服务、增量编辑协议、DSH 注册或跨版本二进制兼容。

<a id="verification"></a>
## 验证

可在任一 switch 中运行纯 diff 用例和 CLI 执行测试：

```sh
opam exec --switch=coqstoq -- make -C packages/experimental/tool-rocq/native test BUILD_DIR=_build/coqstoq
opam exec --switch=vsrocq-9 -- make -C packages/experimental/tool-rocq/native test BUILD_DIR=_build/rocq91
```

在匹配的 switch 中运行额外的真实 CoqStoq 检查：

```sh
opam exec --switch=coqstoq -- python3 packages/experimental/tool-rocq/native/ProofStateDiff/tests/test_cli.py \
  --binary packages/experimental/tool-rocq/native/_build/coqstoq/default/ProofStateDiff/proof_state_diff.exe \
  --coqstoq-root /data2/zjy/Research/CoqStoq/CoqStoq
```

CLI 测试从前缀 delta 重建最终状态、比较工具本地的预期输出，并验证遇错停止、证明关闭、shelving、bullet、Unicode/CRLF 位置、工程选项、环境不匹配和超时。可选的 CoqStoq 检查还验证查询源码的字节保持不变。

<a id="implementation"></a>
## 实现

本工具由 [CLI 入口](proof_state_diff.ml)、[查询逻辑](inspect.ml)、[候选试验](trial.ml)、[快照导出](snapshot.ml)和 [diff](diff.ml) 组成。[共享 runtime](../ocaml/runtime/)负责工程初始化、候选的顺序解释执行和 VsRocq 查询事件驱动。[固定版本的上游元数据](../ocaml/upstream/vsrocq/UPSTREAM.json)记录 MIT 源码、上游与本地校验和、空白规范化以及关闭语言服务器启动日志文件的修改。CLI 反馈和诊断仍然可用。Python 仅用于构建配置和测试；可执行程序本身使用 OCaml。

## 试验候选代码

传入 `--try-stdin` 从 stdin 读取 UTF-8 候选代码，在选中语句执行前试验。列号超过行尾光标位置时在本行末尾插入。行号超出文件时在文件末尾追加。试验只执行源码前缀和候选。前缀语句按源码顺序运行一次；只有前缀成功后才开始解析候选。每次调用在真实文件路径下建立内存文档，重放真实前缀，并丢弃 prover 状态。不会应用源码修改。tactic/插件的外部 I/O 不回滚。共用的超时和事件/输出预算仍然有效。无论 `--changes` 如何设置，试验始终返回每条候选语句的 delta。 指定 `--expect-source-version VERSION` 会在单次试验执行前核对源码字节。版本不匹配时返回 `SOURCE_CHANGED`。

添加 `--trial-progress-bytes N` 可在单次查询或缓存 worker 的最终响应前接收有大小限制的 `trial-progress` JSON 行。试验期间需要持续读取管道。开始事件在执行前发出，完成事件在成功后发出。候选进度可以包含已确认的可打印证明状态。单帧预算可能省略状态或语句文本，保留位置。中断后只使用完整的帧。默认模式直接输出最终响应。

```sh
printf 'intros P HP. exact HP.\n' | opam exec --switch=coqstoq -- packages/experimental/tool-rocq/native/_build/coqstoq/default/ProofStateDiff/proof_state_diff.exe --file packages/experimental/tool-rocq/native/ProofStateDiff/tests/fixtures/Identity.v --line 3 --column 5 --try-stdin
```

试验响应包含 `operation: "try"`、原始 `sourceVersion` 和 `anchor`、虚拟 `candidateStart`、`initialState`、候选 `changes`、`state`、`lastSuccessfulState`，以及以秒计的 `timing`（`prefixSeconds`、`candidateSeconds`、`totalSeconds`）。`anchor` 为语句范围或行尾插入的空范围。在文件末尾追加或前缀失败导致无法定位目标时为 null。EOF 诊断范围限制在虚拟源码之内。错误的 `phase` 区分 `prefix` 与 `candidate`；前缀失败时不会执行候选。候选错误保留最后有效状态，退出码为 3；成功退出码为 0，即使仍有目标。初始化/超时失败使用原有的通用错误响应，不提供受信任状态。活动目标列表为空不代表证明已闭合；需检查全部目标分组并编译最终源码。 如果候选的最后一条语句以 `Qed` 或 `Defined` 成功关闭已命名的证明，成功响应会在 `closedProof` 中附上证明名称。

## 查询声明

传入 `--lookup-stdin`，以候选试验的位置规则读取 JSON 查询。支持用 `names` 查询精确名字，用 `pattern` 传入 Rocq `Search` 参数，用 `symbols` 查指定符号，用 `goal` 查焦点目标，并用 `module` 限定模块。`scope: project` 添加已注册项目映射中的源码词法匹配。提供一个全限定名并选择 `view: proof` 或 `view: definition` 可以展开其源码范围。结果带有 `operation: "lookup"`、`matches` 和完整性标记。源码条目带有摘要及字节和字符范围。prover 负责解析当前声明。源码索引使用 Rocq 的词法位置，并在有编译索引时核对摘要。生成的名字和不支持的源码语法可能没有源码范围。

## 复用试验前缀

`--try-stdin --cache-worker` 选择 Unix worker 协议。它先输出 `{"schemaVersion":1,"operation":"cache-ready","sourceVersionGuard":true}`，再逐个接收以换行分隔的 `{"code":"..."}` 请求。请求可附带 `sourceVersion`，在执行前校验保留的源码版本。响应为 `{"exitCode":0,"result":{...}}`；`exitCode` 保持单次查询语义，试验的 `result` 增加 `cache: "miss" | "hit" | "bypass"`。不支持 `--pretty`；`--max-frame-bytes` 限制输入帧大小（默认 16000000）。调用方必须限制响应读取大小并负责终止整个进程范围。

父进程只执行源码前缀；每个候选在独立 Coq 状态及当前目录的全新子进程中运行。复用前会验证源码内容、项目文件发现/选项/内容、已加载库元数据、搜索目录，以及已加载 OCaml 包的元数据和归档。插件文件遵循 Coq 动态加载器的选择规则：匹配的 `plugin` 属性优先于带 `plugin` 条件的 `archive` 属性；文件名以空白或逗号分隔。文件元数据包含规范路径、设备、inode、大小、修改时间和状态变化时间。`CACHE_STALE` 表示候选尚未执行；应终止该 worker 并重建后重试。包含 `Load`、`Extra Dependency` 或依赖无法解析的前缀不复用。若有未跟踪的外部读取，应关闭适配器缓存。并发修改或构建与证明执行之间没有事务保证。

worker 空闲时不启用查询计时器。`--timeout` 限制前缀准备、验证和各个子进程；调用方负责覆盖准备与候选执行的完整期限。命中时 `prefixSeconds` 记录验证时间，`candidateSeconds` 包含子进程启动与执行；冷启动时间包含前缀准备。EOF 关闭 worker。适配器负责保留和取消策略；参见[包配置](../../README.zh.md#use-this-package)。
