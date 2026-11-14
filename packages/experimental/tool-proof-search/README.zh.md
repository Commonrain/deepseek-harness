---
description: "配置本地 OpenAI 兼容模型驱动的只读定理检索，支持可选限制和独立子会话。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-tool-proof-search

[English](README.md) | 中文

## 概述

使用本地模型搜索和读取项目源码，查找已有定理、引理和证明线索。每次检索使用全新的只读子会话，可能发起多次流式模型请求。此层需要显式启用，随附 profile 不包含它。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

先按[本地证明检索指南](../../../docs/user/guide/proof-search.zh.md)配置端点和凭据，再从已构建的源码仓库启动 Web：

```sh
pnpm dsh web --patch packages/experimental/tool-proof-search/cordis.patch.yml --patch apps/cli/config/examples/proof-search-strata.patch.yml --no-open
```

让主 Agent 使用完整的检索任务调用 `proof_search`，例如 `{"prompt":"查找映射函数保持列表长度不变的引理。"}`。父 Agent 仍使用自身配置的模型，子级使用配置的 `strata` 路由。前台调用返回 JSON 报告，包含模型路由、检索结果、搜索词和引用。每条引用包含名称、路径、行号范围、摘录和相关性建议。`no-match` 仅描述已搜索范围，`incomplete` 表示检索未完成，不表示定理不存在。

工具只接受 `prompt`。提供方、模型、preset 和限制由部署配置决定。本地模型选择搜索词并读取源码，再通过 `structured_output` 提交结构化报告。

`hits` 只包含匹配的源码引用。`no-match` 报告必须使用 `hits: []`；近似但不匹配的线索和搜索范围证据写入 `summary` 或 `searched`。只读 preset 在接受 `structured_output` 前检查报告，让子级能在同一次检索中修正无效字段或不一致的引用。调用方再次校验完成的报告，并报告具体原因，不会将无效报告转换为空搜索结果。

### 选择模型路由

[Strata overlay](../../../apps/cli/config/examples/proof-search-strata.patch.yml)通过共享 pi-ai 适配器配置 OpenAI Chat Completions。使用其他已配置模型时，通过后续工具补丁指定其准确的提供方与模型 id：

```yaml
- id: tool-proof-search
  config:
    provider: local
    model: your-model-id
```

此操作替换工具的完整配置，省略的可选限制保持未设置。子级继续使用相同的只读 preset 和结构化报告。Strata overlay 会替换整个 `llm-pi-ai` 配置；如需保留其他自定义提供方，请将其中的 `strata` 路由合并到已有的提供方字典。

### 限制与失败

工具默认不额外限制运行时间、引用数量、prompt 或响应字节数、输出 token 数和检索调用次数。仅在部署需要时设置 `timeoutMs`、`maxResults`、`maxPromptBytes`、`maxResultBytes` 或 `maxTokens`；只读 preset 另有可选的 `maxCalls`。未配置时沿用模型、Host 以及各次读取和搜索工具本身的策略。报告无效和子级失败会返回工具错误，不会伪装为空搜索结果；显式配置的限制也会执行。取消和插件卸载会停止子级并等待释放。

独立 preset 只公开 `read`、`grep`、`glob` 和结构化报告工具。执行 guard 也拒绝修改、Shell、插件管理和递归委派调用。此限制约束模型可调用的工具，不隔离 Host 插件代码，也不缩小文件系统读取根目录；路径访问仍由现有文件系统与沙箱策略负责。会话日志和运行时记录仍然可以写入。

[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-proof-search)列出支持的配置字段。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

[补丁](cordis.patch.yml)添加工具和独立 preset。[工具](src/index.ts)通过 `spawn` 以 caller 投递方式委派，因此完成报告经原工具调用返回，不另发父级通知。[只读策略](src/read-only.ts)作用于确切 preset 代际，不影响同级 Agent。共享的 [pi-ai 适配器](../../llm/llm-pi-ai/README.zh.md)负责流式 OpenAI 传输与凭据。设置 `STRATA_BASE_URL`、`STRATA_MODEL` 和 `STRATA_API_KEY` 后，运行 `pnpm run test:e2e packages/experimental/tool-proof-search/tests/strata.e2e.ts`，可通过 CLI 验证真实模型；常规测试使用独立的 HTTP fixture。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [子代理](../../../docs/subsystems/subagent.zh.md)——activation 所有权与子级组装。
- [Preset](../../preset/agent-preset-registry/README.zh.md)——独立工具组装。
- [模型提供方](../../llm/llm-pi-ai/README.zh.md)——本地 OpenAI 兼容模型路由。

-----

<a id="model-experience"></a>
## 模型体验

### 检索工具与结果

#### 模型看到什么

父级看到 [`proof_search` schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-proof-search)和完整 JSON 报告。全新子级只看到所提供的任务、只读检索工具和[补丁](cordis.patch.yml)中的 preset 指令。子级通过原生工具调用搜索、读取并提交报告。

#### Token 影响

每个父级请求包含一份工具 schema。每次检索打开独立模型上下文，只有最终报告进入父级历史。每次子级模型请求都包含保留的检索历史。

#### KV Cache 影响

启用或移除工具会改变一次父级工具前缀。结果追加到父级历史。全新子会话不复制父级前缀，提供方缓存行为取决于模型。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 端点必须支持流式 OpenAI 工具调用。模型结束时未提交结构化报告，会返回工具错误。
- 真实模型的引用是模型建议；包装层校验报告字段与限制，不认证所引源码或逻辑适用性。
- 此层要求已有 preset 注册表与全新 spawn 后端。Web 提供这些依赖，其他 profile 必须显式组装。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者上下文——点击展开</summary>

无。

</details>
