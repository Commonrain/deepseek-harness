# 使用本地模型检索证明源码

[English](proof-search.md) | 中文

通过实验性的 `proof_search` 工具，将定理、引理和证明源码检索交给本地 OpenAI 兼容模型。父 Agent 保持当前模型。子级可以搜索和读取源码，并返回包含文件路径、行号范围、摘录和相关性建议的引用。

## 准备端点

启动 Strata，并加载支持流式 Chat Completions 和工具调用的模型。[示例 overlay](../../../apps/cli/config/examples/proof-search-strata.patch.yml)使用 `http://127.0.0.1:8080/v1`、模型 `qwen3.8-flash-next-iq3_s` 和 131,072 token 的上下文窗口。修改 overlay 中的 `baseURL` 可更换端点；通过 `STRATA_MODEL` 或 `STRATA_CONTEXT_WINDOW` 覆盖模型或上下文窗口。

在启动终端中通过 `STRATA_API_KEY` 环境变量或对应的 Harness 凭据引用提供端点密钥。不要将密钥写入补丁或版本控制。如果端点不需要认证，仍需提供非敏感占位值，因为 OpenAI 客户端要求存在凭据。

此 overlay 会替换完整的 `llm-pi-ai` 配置。如果已经使用其他自定义模型提供方，请将 `strata` 条目合并到已有的 `providers` 字典，而不是替换该字典。[模型指南](providers.zh.md)也支持通过 UI 添加这条路由。

## 启用工具

在已构建的源码仓库中，同时附加工具补丁和提供方补丁来启动 Web：

```sh
pnpm dsh web --patch packages/experimental/tool-proof-search/cordis.patch.yml --patch apps/cli/config/examples/proof-search-strata.patch.yml --no-open
```

命令会打印 Web URL。打开页面，选择包含证明源码的项目。提供方补丁会配置 `strata`，不会将其选为父级模型。

## 请求源码引用

让父 Agent 使用 `proof_search`，例如：

> 查找已有的引理，说明对列表进行函数映射后长度保持不变。搜索本地证明源码，读取声明，并报告其假设与准确的源码位置。

父级提供完整的 prompt。子级不继承对话，自行选择搜索和读取操作，然后通过 `structured_output` 提交报告。检索可能需要多次模型请求；共享同一个本地服务器不会把这些请求合并成一次生成。

返回报告区分 `found`、`no-match` 和 `incomplete`。引用是检索建议，不是已验证的证明。使用前应检查声明及其假设。

## 取消与失败

取消父级工具调用会停止正在运行的检索，并等待子级清理。凭据缺失、模型不可用、提供方失败或未提交结构化报告，都会返回可见的工具错误。模型请求失败不会被报告为定理不存在。

插件默认不额外限制检索时间、token、引用数量、字节数或检索调用次数。只读权限和模型、Host、各工具自身的既有策略继续生效。[包参考](../../../packages/experimental/tool-proof-search/README.zh.md)说明可选部署限制与只读范围。
