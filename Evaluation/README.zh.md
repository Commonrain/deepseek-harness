# 证明生成评测

[English](README.md) | 中文

增强组 Prompt 在高成本证明构造前比较逻辑分支，并使用 `rocq_try` 结果引用读取其他目标/上下文，避免重跑候选。选择器和快照保留规则见 [Rocq 适配器](../packages/experimental/tool-rocq/README.zh.md)。

## 概述

比较固定 npm 版本的 DSH（`native`）和启用 `rocq_inspect`、`rocq_try` 和 `rocq_apply` 的当前源码构建（`tools`）。每次尝试使用全新的最小工程副本和 DSH 主目录。结果保留证明检查、agent 耗时、API 用量、思考、工具调用及完整会话文件。适配器支持 CoqStoq 和 PV-bench T3/Rocq，共用隔离、计时、日志和 API 统计。

## 目录

- [运行评测](#run-an-evaluation)
- [PV-bench T3](#pv-bench-t3)
- [配置](#configuration)
- [结果与日志](#results-and-logs)
- [隔离与评分](#isolation-and-scoring)
- [扩展与检查](#extension-and-checks)

<a id="run-an-evaluation"></a>
## 运行评测

使用 Linux、Docker Engine、支持 iptables 的内核、拥有 Docker 访问权限的非 root 账号，以及现有的 `coqstoq` opam switch。宿主 Python 必须能够导入 CoqStoq 及其依赖；适配器会将 `coqstoq_path` 及其 `coqpyt` 子目录加入 `PYTHONPATH`。指定的拷贝脚本在宿主的 `opam exec --switch=coqstoq` 中执行，并禁止输出标准证明原文。

从仓库根目录执行命令。密钥放在环境变量中；配置文件不包含 API 密钥。

```sh
cp Evaluation/config.example.json Evaluation/config.local.json
export DEEPSEEK_API_KEY='your-key'
export STRATA_API_KEY='your-local-server-key'
python3 Evaluation/run.py build --config Evaluation/config.local.json
python3 Evaluation/run.py probe --config Evaluation/config.local.json
python3 Evaluation/run.py run --config Evaluation/config.local.json --ids 1 2 3 --repeats 5 --max-seconds 1800
```

构建过程复制所选 opam prefix，依次运行 `build:artifacts` 和 `build:check` 构建 DSH，在同一工具链中编译 ProofStateDiff，并安装固定 npm 版本的对照组。构建和 profile 初始化阶段可以联网；题目执行阶段无法从网络安装依赖。对照组预安装相当于通过 `npx --package=@deepseek-ai/dsh@0.2.1-rc.5 dsh headless` 指定精确包版本；评测直接启动已安装的 CLI，无须运行时下载。

若其他 checkout 已安装相同 lockfile 的依赖，可为 `build` 添加 `--dependencies-from /path/to/checkout`。镜像仍然重新构建当前 checkout 的源码。Docker 在基础镜像和构建缓存可用时，可跨源码提交复用 Debian 依赖层。`prepare --ids 1` 仅验证指定拷贝脚本，输出保留在 `/tmp` 下的题目位置。`probe` 不调用推理接口，验证实际 agent 的 UID、文件系统挂载、capabilities、DNS、直接外连及转发服务的接口限制。

<a id="pv-bench-t3"></a>
## PV-bench T3

使用 [config.pvbench.example.json](config.pvbench.example.json) 对接 `/data2/zjy/Research/PV-bench`。PV-bench 需要 Coq 8.20.1，因此使用与 CoqStoq 分开的镜像和 opam switch。独立的 `pvbench-dsh` switch 包含原生检查工具所需的库，不修改已有的 `pvbench` switch。其他机器可按以下方式准备：

```sh
opam switch create pvbench-dsh ocaml-base-compiler.4.14.2 --no-switch --yes
opam install --switch=pvbench-dsh coq.8.20.1 base lsp.1.25.0 ppx_import ppx_sexp_conv ppx_yojson_conv ppx_optcomp uutf yojson sel sexplib --yes
python3 Evaluation/run.py build --config Evaluation/config.pvbench.example.json --dependencies-from "$PWD"
python3 Evaluation/run.py prepare --config Evaluation/config.pvbench.example.json
python3 Evaluation/run.py probe --config Evaluation/config.pvbench.example.json
./Evaluation/run_pvbench.sh --cases P001_1102A_integer_sequence_dividing --repeats 3 --max-seconds 3600
```

只有最后一条命令会调用模型。`--cases` 接受多个相对 benchmarks 的完整路径或唯一目录名。默认运行两组；可用 `--variants native` 或 `--variants tools` 选择一组。设置 `PVBENCH_CONFIG` 可指定修改后的 JSON 配置；默认每容器 8 CPU、16 GiB 内存、agent 时限 3600 秒，每组重复三次。每题每组每次重复使用独立的工作区和状态目录。结果位于 `Evaluation/runs/pvbench/`；token 统计仅包含 DeepSeek API 请求。

使用 `--jobs` 可在同一条命令、同一个结果目录中并行运行：

```sh
./Evaluation/run_pvbench.sh \
  --cases Algorithms/longest_increasing_subsequence Algorithms/modular_mul Algorithms/bubble_sort \
  --variants native tools --repeats 1 --max-seconds 3600 --jobs 6
```

这会同时运行最多六路独立尝试，覆盖三题的两个组。CoqStoq 使用相同选项，例如 `python3 Evaluation/run.py run --ids 5918 4638 --repeats 3 --jobs 4`。每个选中题目只准备和预检一次，全部通过后再启动 agent。一个任务从 Docker 配置、执行、评分到清理结束都占用并行名额；排队和配环境不计入 `agent_seconds`。CPU、内存和 PID 限制仍按每个容器独立计算，并行任务会分别占用资源。一次运行固定使用已检查的镜像 ID，仅由协调线程在任务完成后更新总报告，报告行保持请求顺序。单次尝试的基础设施错误会被记录，其余尝试继续，队列结束后命令以非零状态退出。Ctrl+C 会停止派发新任务、取消排队任务，等待活动容器清理并保留已记录结果；已经启动的中断尝试标记为 `cancelled`，未启动的尝试不生成结果记录。中断时若没有完整记录，耗时或 API 总用量保持未知。

适配器从 `VC_Correct` 提取必须完成的目标，再减去固定 `proof_auto` 已提供的声明。它生成空证明槽，从公开的目标模块选取文件头部的导入和 scope，并借用人工参考答案的文件名确定目标路径。提供给模型的文件包括公开的目标及拆分目标、题面、C 程序、带注释 C，以及固定公开 Coq 源码的传递依赖。依赖参考答案模块或 `groundtruth/proof_lib.v` 的题目会在准备阶段被拒绝。固定 QCP 库和自动证明结果属于可信评测输入。

证明槽尚未填完时，运行 `bash check.sh --partial` 获取中间反馈。该命令允许空槽暂时保留 `Admitted`，编译题目源码并报告 `PARTIAL_BUILD_OK`，同时跳过 `coqchk`。`rocq_try` 可以单独在源码位置试跑候选，但不会保存文件。`bash check.sh` 和最终离线评分要求完成所有槽、保留固定源码及陈述、全新编译包括 `goal_check` 在内的模块并运行 `coqchk`。评分忽略候选遗留的编译产物。预检在计时前构建本地依赖，向 agent 交付工程时移除空答案和 `goal_check` 的编译产物。

[较难题启动脚本](run_pvbench_hard.sh)选择历史上通过但开销较高的六题：石子合并、计数排序、Kruskal、索引队列 Dijkstra、指针矩阵 Floyd 和 Interesting Story。运行 `./Evaluation/run_pvbench_hard.sh`，两组各跑一次，最多同时六路，每路 agent 限时 3600 秒。可追加参数覆盖默认值，例如 `--repeats 3 --jobs 4`；与通用启动脚本一样，`PVBENCH_CONFIG` 用于选择配置。历史运行采用不同的准备协议，其耗时仅用于选题，不作直接性能对照。

### 审核并比较编译反馈

在仓库根目录运行[编译反馈测试](test_compile_feedback.py)。`--build` 创建专用镜像，随后无密钥检查会核对镜像、准备后的题目、空白提交被拒绝以及容器隔离。可复用该镜像并加 `--run` 进行付费对照。两组使用同一个 `tools` profile、题目提示和镜像，并关闭本地检索及证明策略指导。脚本核对两组的首个 API 请求并打印各自的 `attempts.csv` 路径。

```sh
python3 Evaluation/test_compile_feedback.py --build --cases P042_1551C_interesting_story
python3 Evaluation/test_compile_feedback.py --run --cases P042_1551C_interesting_story --repeats 3
```

### 比较整套 Rocq 工具

用 [Rocq 工具对照脚本](run_rocq_tools_ab.sh) 在同一个 DSH 构建上比较 12 道题，其中一组启用 Rocq 工具和编译反馈。导出 `DEEPSEEK_API_KEY` 后，源码更新时运行 `./Evaluation/run_rocq_tools_ab.sh --run --build`。默认每题每组跑两次，最多同时八路。用 `--repeats 1` 缩小首轮规模，或用 `--probe-only` 无密钥检查镜像和隔离。

结果写入 `Evaluation/runs/pvbench/rocq-tools-ab/` 下的 `comparison.csv` 和 `rocq-tools-comparison.json`。先比较所有尝试的通过数、模型总用量和 agent 总耗时，再比较双方均通过的配对的费用和耗时。错误覆盖率统计有明确编译错误位置的 Bash 结果中，有多少附上了自动证明状态。`bash_show_calls` 另外统计 Bash 命令文本中的 `Show.` 和 `Show N.`。每次工具组运行会把缺少证明状态的原因写入 `agent.stderr.log`，以 `dsh: rocq-compile-feedback` 开头。

### 比较 Rocq 试验描述

用 `./Evaluation/run_rocq_try_description_ab.sh --run --build` 运行[工具描述对照](run_rocq_try_description_ab.sh)。默认比较计数排序和插入排序，每题每组跑两次。两组使用同一镜像、题目输入和工具。首个 API 请求仅允许 `rocq_try` 的工具描述及 `file`、`line`、`column` 的参数说明不同。用 `--jobs` 调整总并发，或用 `--build-only` 跳过付费模型调用。

结果写入 `Evaluation/runs/pvbench/rocq-try-description-ab/` 下的 `comparison.csv` 和 `rocq-try-description-comparison.json`。`rocq_try_tmp_file_calls` 统计 `file` 参数以 `/tmp/` 开头的试验。

### 比较引理查询工具

导出 `DEEPSEEK_API_KEY` 后，从仓库根目录运行[引理查询对照测试](test_pvbench_lookup.py)。脚本选择八题，每题每组重复三次，交错调度共 48 次尝试，最多同时运行 12 路。两组使用同一个固定版本的 `tools` 镜像和题目输入。脚本核对首个模型请求是否仅在 `rocq_lookup` 的声明上不同。

```sh
./Evaluation/test_pvbench_lookup.py
./Evaluation/test_pvbench_lookup.py --jobs 16
```

首次运行时按需构建专用镜像。源码更新后可以加 `--build` 刷新镜像，或用 `--build-only` 构建并审查镜像而不调用模型。结果在 `Evaluation/runs/pvbench/lookup-ab/` 下。`comparison.csv` 记录每次尝试的 API 用量、agent 耗时、评分和查询调用数。`lookup-comparison.json` 记录通过数，以及两组均通过且用量完整的配对几何平均。Flash 费用按空闲时段费率计算，缓存命中输入 ¥0.02/百万 token、未命中输入 ¥1/百万 token、输出 ¥4/百万 token。Shell 查询次数根据命令文本估算。

<a id="configuration"></a>
## 配置

通过被忽略的 `config.local.json` 修改 [config.example.json](config.example.json) 中的设置。CLI 可覆盖 `ids`、`cases`、`repeats`、`jobs`、`max_seconds` 和 `variants`。环境变量 `DEEPSEEK_MODEL`、`DEEPSEEK_BASE_URL`、`STRATA_BASE_URL` 和 `STRATA_MODEL` 覆盖对应 JSON 字段。官方 DeepSeek Chat Completions 地址会规范化为同一服务的 `/anthropic` Messages 根地址；自定义服务必须支持 Messages。不挂载个人 DSH 设置、凭据存储或宿主主目录。

| 字段 | 含义 |
|---|---|
| `dataset`, `pvbench_path`, `cases` | `coqstoq` 或 `pvbench`；PV-bench 仓库和所选 T3 题目 |
| `coqstoq_path`, `copy_script`, `python` | 数据集根目录、指定的最小拷贝脚本及宿主 Python 可执行文件 |
| `opam_switch` | 准备阶段使用并复制进镜像的现有 switch；修改后需要重新构建 |
| `split`, `ids` | `test`、`validation` 或 `cutoff`；ID 是从零开始的 CoqStoq 定理索引 |
| `repeats`, `variants` | 每题每组的独立重复次数；选择 `native`、`tools` 或两者 |
| `jobs` | 跨题目、组别和重复次数的最大并行尝试数；正整数，默认 1 |
| `max_seconds` | 每次尝试的时限，从启动 agent 进程前一刻开始计算 |
| `setup_seconds`, `grade_seconds` | 独立的准备阶段 watchdog 和离线评分时限 |
| `npm_version`, `image`, `base_image` | 固定对照版本、生成的镜像标签，以及兼容 Debian 的 Node 24+ 基础镜像 |
| `model`, `deepseek_base_url` | 主模型和兼容 Messages 的 API 根地址；默认沿用仓库/PV-bench 的模型路由 |
| `request_max_retries` | DSH 每步的重试次数上限（默认 5，0 禁用重试），在普通暂时性故障之外覆盖 `STREAM_CLOSED`；两组使用相同策略 |
| `reasoning_effort`, `max_output_tokens` | 主模型思考强度；输出上限默认为 `null`，继承各 DSH 版本的 provider 设置，也可设为正整数显式覆盖 |
| `enable_proof_search` | 默认 `false`。设为 `true` 时，增强组向模型声明本地 `proof_search` 工具 |
| `proof_tool_guidance` | 默认 `true`。设为 `false` 时，两个 profile 都只接收共同题目提示，省略额外的证明工具指导 |
| `rocq_compile_feedback` | 默认 `false`。设为 `true` 时，在增强组启用 [Bash 编译精简反馈](../packages/experimental/tool-rocq/README.zh.md#use-this-package) |
| `local_base_url`, `local_model`, `local_context_window` | 兼容 OpenAI 的本地搜索服务、模型和上下文容量 |
| `search_timeout_seconds` | 默认 `null`：不增加独立检索时限；正整数可添加时限，整题时限始终生效 |
| `search_max_output_tokens`, `search_max_calls`, `search_max_results` | 默认 `null`：评测不额外限制输出、检索调用次数或引用数量；可用正整数显式启用这些限制 |
| `cpus`, `memory`, `pids_limit` | 每个容器的资源限制 |
| `output` | 结果父目录，可相对仓库根目录，也可使用绝对路径 |

启用本地证明检索时，默认配置与 [Strata 示例](../apps/cli/config/examples/proof-search-strata.patch.yml) 一致：`http://127.0.0.1:8080/v1` 和 `qwen3.8-flash-next-iq3_s`。受限的转发容器使用宿主网络访问只监听宿主回环地址的服务。agent 不使用宿主网络。非回环的本地模型地址由固定上游转发服务直接访问。

使用 `--variants native` 或 `--variants tools` 单独运行一组。两组共用对应数据集适配器中的主要任务提示；只有 `tools` 追加跨数据集共用的证明工具指导，要求围绕具体不确定点查询、试验有明确目的的证明片段、核对声明并复用当前证明反馈。当编译器反馈缺少所需上下文时进行检查；已有匹配的候选试验上下文可直接复用。迭代时可通过 `rocq_try` 引用旧候选，并用 `rocq_apply` 保存选中的候选。提示包含按位置调用的示例；若检查本身失败，允许退回编译器反馈。启用后，搜索 preset 使用工具自带的只读 guard，仅允许 `read`、`grep`、`glob` 和结构化报告。每次检索仅接收自包含的任务，不复制主代理历史。DSH 默认自动压缩会通过子代理使用的模型汇总其逐渐增长的历史。未显式限制搜索输出时，转发服务会从本地请求中省略 SDK 估算的 `max_tokens`/`max_completion_tokens`，让 Strata 根据精确分词后的输入分配输出空间。DeepSeek API 请求保留原始预算。当前本地服务报告 131072 token 窗口；`local_context_window` 应与实际服务容量一致。两组都禁用通用委派工具和 Web 工具。比较也包含发布版本与当前 checkout 的其他差异，无法单独确定新增工具的因果影响。

<a id="results-and-logs"></a>
## 结果与日志

每次命令创建唯一运行目录，不覆盖已有结果。每次尝试位于 `<id>/<variant>/<repeat>/`（PV-bench 用相对题目路径作为 ID）；`inputs/<id>/` 保留原始题目、元数据、准备日志和编译预检日志。

| 文件 | 内容 |
|---|---|
| `summary.json`, `summary.csv` | 每题每组的成功次数、尝试次数、错误次数、取消次数、成功率和平均 agent 耗时 |
| `attempts.csv` | 每次尝试的结果、agent 耗时、超时标记、API token 分类和日志位置 |
| `result.json`, `usage.json`, `grade.json` | 尝试状态、完整或部分用量统计，以及离线证明判定 |
| `events.jsonl`, `agent.stderr.log` | DSH JSON 输出，包括其发出的思考、工具事件，以及诊断信息 |
| `transcript.log` | 从 `events.jsonl` 生成的可读主 agent 思考、文本、工具调用和结果 |
| `state/` | 完整的全新 DSH 主目录、持久化主/子会话、工具参数与结果、计时记录 |
| `api/*.request.json`, `api/*.response` | 实际转发的 API/本地请求体和原始 JSON/SSE 响应，包含思考和工具调用增量 |
| `api/*.client-input.json` | 删除 SDK 输出估算前的本地原始请求；仅在删除字段时保留 |
| `api/calls.jsonl` | 请求开始/结束、路由、状态、终止事件观测和服务端用量 |
| `prompt.txt`, `config/`, `workspace/`, `grade.log` | 实际提示、应用的设置、最终提交和编译器/内核检查输出 |
| `relay.log`, `local-relay.log` | 不包含请求认证头的转发诊断 |
| `config.json`, `image.json`, `versions.json` | 生效配置、不可变 Docker 镜像 ID 和实际工具版本 |

`cache_hit_read_tokens` 表示 API 缓存命中输入；`cache_miss_read_tokens` 表示 API 未命中输入；`write_tokens` 表示 API 生成输出，包含服务端归入输出的思考 token。`cache_creation_input_tokens` 是服务端提供时单独记录的输入缓存创建计数。思考不会重复相加。本地模型请求保留日志，但排除在所有 API 总量之外。累计 SSE 用量更新按请求合并，不将每个增量重复相加。

用量不完整时精确总量为 `null`，不会估算为零。`reported_totals` 保留已观测下界；`usage_complete=false` 表示流中断、字段缺失或请求未结束。客户端断开后，转发服务继续读取上游响应；有时限的容器停止仍可能导致用量不完整。不完整的汇总用量明确表示已观测总量。`success_rate` 为成功次数除以产生记录的全部请求尝试次数，包含基础设施错误和取消尝试，两者也分别计数。

两组使用 DSH 已安装的重试插件重跑失败的模型步骤；转发服务不会拼接或重放部分响应。HTTP 或 SSE 流被截断时，即使 HTTP 状态为 200，也会记录为请求失败。非超时的 agent 非零退出记为 `error`，除非已保存的证明独立通过；无论哪种情况，`agent_error` 都保留退出异常。

`agent_seconds` 从启动 headless 进程前一刻开始，包含其启动、模型请求、工具调用和终止宽限时间。不包含数据复制、依赖编译、Docker/网络准备和评分。若超时前保存的证明通过离线评分，仍可判为成功，且保留 `agent_timeout=true`。准备或预检失败会在启动 agent 前停止本次命令。日志和工作目录可能包含私有源码与模型思考；运行根目录以 `0700` 权限创建。

<a id="isolation-and-scoring"></a>
## 隔离与评分

agent 仅挂载自己的工程、全新状态目录和只读评测配置。它可以读取镜像内的运行时/库，使用 `/tmp`、`/run` 和状态目录；无法读取任意宿主文件、原始数据集、其他尝试、宿主凭据或 Docker socket。镜像根目录只读。root 入口安装 IPv4/IPv6 OUTPUT 限制并拒绝外部 DNS，然后在启动 Python 或 DSH 前切换 UID/GID、移除全部 capabilities。DSH 在容器内使用 `danger-full-access`；由 Docker 和防火墙负责隔离。

每次尝试使用独立的内部 Docker 网络。防火墙仅允许回环地址和固定转发服务 IP/端口。转发服务通过每次随机生成的 token 认证，仅接受固定模型接口和已配置模型 ID，拒绝托管联网工具及远程媒体，并且不跟随重定向。真实服务密钥只存在于转发容器中。可选的宿主网络本地转发服务仅接受已配置的本地模型路由，并要求相同随机 token。

`rocq_inspect` 显式接收题目的 Coq 编译参数及 `/work` 工程根目录，因此查询 `/tmp` 下的临时文件时仍保留工程库映射。

对于 CoqStoq，预检使用数据集的编译参数构建依赖和 admitted 模板。评分阶段禁用网络，只读挂载提交。评分要求陈述/前缀/后缀未变，仅提取最终证明，拒绝 admission、新假设、多次证明闭合和绕过检查的命令，然后在全新原始工程中编译并运行 `coqchk`。提交中其他文件的修改无法影响该工程。允许通过 `Require` 导入原始工程模块与 switch 已安装的库。这些源码和库中的已有假设仍被信任；这是编译器/内核检查，不代表数据集没有公理。证明头支持 `Proof.`、`Proof using ... .` 和 `Proof with ... .`。证明命令过滤较保守，可能拒绝少见的合法证明脚本。

<a id="extension-and-checks"></a>
## 扩展与检查

[datasets.py](datasets.py) 管理 `Dataset` 准备/提示接口和适配器注册表；[pvbench.py](pvbench.py) 管理 PV-bench 题目准备，[pvbench_grade.py](pvbench_grade.py) 管理其离线评分。其他数据集实现此接口并提供离线评分器，即可复用调度、转发、计时、日志和报告。暂未实现 Lean T3 或 PV-bench T1/T2。

```sh
python3 -m unittest discover -s Evaluation/tests -v
python3 -m py_compile Evaluation/*.py
python3 Evaluation/tests/smoke_recovery.py
python3 Evaluation/tests/smoke_search_context.py
python3 Evaluation/tests/smoke_tools.py --id 1 --max-seconds 240
```

无密钥测试覆盖证明限制、固定上游路由、完整思考/工具日志保留、累计用量、缺失用量处理、本地 token 排除、重复统计及提示一致性。离线 `smoke_recovery.py` 让两个已安装 CLI 连接故意截断响应的模拟上游，检查重试成功、默认模型请求不含本地证明检索工具，以及失败步骤的工具未执行；它不调用外部模型。离线 `smoke_search_context.py` 验证独立上下文、只读工具和由服务器分配本地输出预算。Docker `probe` 单独验证操作系统隔离。构建日志保留在 `Evaluation/build/`，生成的暂存文件位于 `Evaluation/.cache/`，镜像构建日志位于 `/opt/evaluation/build-logs/`。

`smoke_tools.py` 会调用真实 API 和本地模型。它显式启用本地证明检索。独立诊断提示要求两个工具均调用成功且证明通过；结果位于 `runs/tools-smoke/`。正式比较评测不使用此诊断提示。

`python3 Evaluation/tests/smoke_try.py` 在同样的 Docker 隔离中调用真实 DeepSeek API。它检查失败和成功候选调用、前缀缓存先未命中后命中、源码不变，以及独立评分的最终证明。它使用合成任务，不影响正式 benchmark 成绩。日志位于 `Evaluation/runs/rocq-try-smoke/`。
