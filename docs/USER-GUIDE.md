# 使用说明

先通过手动事件验证一条工作流，再配置自动来源。这样能分别检查事件接入、模型执行和结果回传。示例只需要一个可读的测试目录和一个已配置模型的 DSH 实例。

## 1. 安装

选择一个已有 Web 服务的 DSH profile。其 `package.json` 的 `dsh` 节点可参考以下结构。合并到现有配置时保留其他插件。

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]
    }
  }
}
```

按 [安装步骤](../README.md#安装) 安装 Flowboard 和兼容的 webhook 运行时。检查 profile 是否包含 `webhook-runtime`，再重启这个 profile。左侧出现「流程看板」后，进入「来源」。如果看不到入口，检查宿主日志里的 `did not activate`，确认 Web 服务、身份认证、工具和 webhook 运行时都已启用。

在宿主中选择一个可用模型并验证它能完成一次普通对话。需要凭据时使用宿主支持的配置方式，来源定义只引用环境变量名。

## 2. 手动验证

1. 在空的测试目录里新建 `sample.md`，仅写一行 `demo ready`。
2. 打开「流程看板 → 来源 → 手动触发」，选择该工作目录和 `verify-loop`。标题可填「检查样例文件」，提示词可填「只读 sample.md，确认第一行是否为 demo ready。请用 flowboard_report 提交结果」。
3. 提交一次。在「事件」里找这次触发对应的 `flow.started` 和 `flow.step_started`，记录流程 ID 和步骤。重复的事件可能被去重或合并。
4. 打开「运行中」，用流程 ID 核对当前步骤和轮次。进入对应的 DSH 原生会话，检查工具是否返回了有效回执。短任务可能已离开运行列表，可通过事件记录回查。
5. 核对回执的结论和流程状态。已处理的失败回执也可能让流程结束。验收时应检查回执结论，不能只看 `done`。

## 3. 自动来源

「来源」提供手动触发和本机回环入口，也可以新建 HTTP 轮询或目录监听。先用「测试」检查配置和预览，测试本身不会创建执行会话。示例完整字段见 [来源配置](../README.md#来源配置)。

| 来源 | 首次验证 | 后续检查 |
| --- | --- | --- |
| `http-poll` | 指向自己的测试 JSON 接口，设置元素路径和条件。 | `changed` 首次轮询只保存基线。改变同一条记录的条件值，再观察下一轮。 |
| `fs-watch` | 选择存在的独立测试目录，过滤条件填 `**/*.md`。 | 修改匹配文件，等待防抖窗口结束，按文件路径核对事件。 |
| `loopback-webhook` | 从本机发出带令牌的请求。 | 同一条交付重试时复用标识，新任务使用新标识。 |

适配器能增加来源类型。当前实例支持的类型及字段以「来源」的选项或 `list_source_kinds` 的结果为准。卸载适配器后，先停用对应的来源，再决定是否保留定义。

## 4. 工作流与覆盖

在「工作流」展开定义，检查入口、通过和失败时的跳转、超时、轮次上限及权限。来源的 `workflow` 应填写有效的工作流名称。

| 工作流 | 入口 | 适用场景 |
| --- | --- | --- |
| `verify-loop` | `check` | 检查输入，按失败类型决定是否进入修复步骤 |
| `review-loop` | `review` | 评审与后续修改建议 |
| `delivery-pipeline` | `analyze` | 从分析开始，顺序覆盖实现和验证 |

系统模板默认采用只读权限。步骤名称本身不授予写入权限。要调整已有步骤，可在机主权限下保存覆盖。覆盖只能改已有步骤，支持 `name`、`entry`、`steps` 三个顶层字段。修改后检查生效定义，再触发新事件。

使用已登录的本机 API 时，`GET /flowboard/api/workflows/:name/override` 读取已有覆盖，`PUT` 保存差异。对 `review-loop`，可把 `review` 的上限改为三轮。

```json
{"name":"review-loop","steps":{"review":{"max_runs":3}}}
```

如需添加新步骤，使用独立的自建工作流。参见 [自建流程约束](adr/0009-user-authored-flows.md)。

## 5. 通过对话配置

新建普通会话，先让模型通过 `flowboard_config` 列出来源类型、已配置来源和工作流。按实际结果选择 `test_source` 测试已有来源。进行替换、删除或修改前，先核对目标 ID 与当前定义。需要创建完整工作流时使用 `create_workflow`。参数及确认规则见 [工具参考](../skills/flowboard-config/references/config-tool.md)。

## 6. 故障排查

| 现象 | 检查方法 |
| --- | --- |
| `401` 或 `403` | 检查宿主登录状态。修改配置、重试等操作需要机主权限。 |
| 工具返回 `flowboard/invalid-definition`，面板显示 `400 invalid_request` | 对照返回的 `message` 和 `path`，检查必填字段、类型和未知字段。 |
| 已触发但无会话 | 确认事件未被合并，检查 webhook 规则、工作目录与工作流名称。 |
| `NO_ADAPTER` 或 `MISSING_CREDENTIAL` | 在宿主核对模型来源与凭据，再用普通对话验证。 |
| `report_missing` | 会话已结束但缺少结构化回执。检查原会话及实际副作用，确认可以安全重试后，再对等待人工处理的步骤重试。 |

进一步了解 [技术札记](TECH-NOTES.md)、[重试语义](adr/0006-retry-semantics.md) 和 [验收示例](adr/0012-intake-chain.md)。
