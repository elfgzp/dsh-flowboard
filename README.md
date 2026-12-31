# dsh-flowboard

Event-driven workflow board for DeepSeek Harness (DSH) · 事件驱动的工作流调度面板

> 每个事件按规则触发流程。每一步由 DSH 原生会话执行，结构化回执决定下一步。
> 0.1.6 首屏展示最近运行，可筛选待处理项，直接打开会话、事件轨迹或工作流步骤。
> 左侧栏独立入口管理「运行记录 / 工作流 / 来源 / 事件」，实际执行全部落在 DSH 原生会话列表中。

```
DetectionSource → 去重 / Subject 压缩 → FlowSpec 确定性状态机
                 → 每步一个 DSH 原生会话 → flowboard_report 回执 → 推进 / 转人工 Delivery
```

## 安装

本插件依赖 `@deepseek-ai/dsh-webhook` 提供 `webhookRuntime`。后者**没有 `dsh.bundle` 字段**，
所以必须按两步装并手动补一行 patch，否则插件会因缺注入而整只不激活：

> **前置条件**：profile 还必须已挂 `@deepseek-ai/dsh-web-app`（或等价提供 `webServer` /
> `connection` / `authentication` / `agentPresets` / `workspaceRegistry` 的 bundle 组合）；
> 干净 profile 只写 `@deepseek-ai/dsh-base` 会 `did not activate` 且端口 `000`。
> 基础 profile 配置示例见 [使用说明 · 安装](docs/USER-GUIDE.md#1-安装)。

```sh
# ① 安装本插件（自带 cordis.patch.yml，自动插入 flowboard 行）
dsh plugin --profile web add dsh-flowboard

# ② 安装 webhook 运行时（无 dsh.bundle，不会自动成为 profile 层）
dsh plugin --profile web add @deepseek-ai/dsh-webhook@0.3.0-rc.2
```

然后在 profile 的 `cordis.patch.yml` **手动加**：

```yaml
- insert:
    - id: webhook-runtime
      name: '@deepseek-ai/dsh-webhook'
```

最后重启 DSH。

`dsh plugin add` 需要 PATH 里有 `pnpm`。只有 corepack 的环境可以先做一个 shim：

```sh
mkdir -p ~/.local/bin
printf '#!/bin/sh\nexec corepack pnpm "$@"\n' > ~/.local/bin/pnpm
chmod +x ~/.local/bin/pnpm
export PATH="$HOME/.local/bin:$PATH"
```

模型适配器由 DSH 自己提供（`dsh-llm-pi-ai` 等）；本插件只负责在事件到达时创建原生会话，
不注册任何模型 provider。若某台机器上没有可用的模型 adapter，会话能建出来但回合会以
`NO_ADAPTER` 结束，按设计转人工（`report_missing`），其余来源照常工作。

## 快速使用

面板左侧栏点击「流程看板」→「来源」Tab 的「手动触发」表单；或本机回环 POST：

```sh
curl -X POST http://127.0.0.1:<port>/flowboard/ingest \
  -H 'content-type: application/json' \
  -H 'x-flowboard-token: <your-ingest-token>' \
  -d '{
    "kind": "review-requested",
    "source": "local-script",
    "deliveryId": "demo-1",
    "subject": { "kind": "ticket", "id": "DEMO-1" },
    "title": "评审 DEMO-1",
    "prompt": "检查实现与测试覆盖，调用 flowboard_report 提交结论",
    "workspacePath": "/path/to/workspace",
    "workflow": "review-loop"
  }'
```

`ingestToken` 在插件配置的 `ingestToken` 字段或 `FLOWBOARD_INGEST_TOKEN` 环境变量中设置；
未配置时运行时随机生成（不落盘、不进日志）。本机回环 socket + token 双栅栏。

## 新流程的权限

内置步骤默认只读。机主可以在「来源 → 手动触发」中核对并选择本次使用 DSH 默认权限。要让指定调度来源继承，在宿主插件配置中逐个登记 [允许继承的来源](docs/USER-GUIDE.md#选择新流程的权限)。明确只读的来源和步骤保持只读。升级不会调整已有会话。

## 来源配置

内置两个通用来源（`manual` 面板手动触发、`loopback-webhook` 本机回环 ingress）之外，
可以自己加两类通用来源：`http-poll`（定时拉一个 JSON 接口）和 `fs-watch`（盯一个本地目录）。

来源定义写在 `$DSH_HOME/config/flowboard/sources.json`，也可以直接在面板
「来源」Tab 里新建 / 编辑 / 删除 / 只读测试。下面是两份完整的定义示例
（字段就是各适配器导出的封闭字段表全集）：

```json
{
  "version": 1,
  "sources": [
    {
      "id": "src-http-demo",
      "kind": "http-poll",
      "label": "HTTP polling demo",
      "enabled": true,
      "url": "https://example.com/api/events",
      "method": "POST",
      "headers": { "accept": "application/json" },
      "body": { "page": 1 },
      "tokenEnv": "EXAMPLE_HTTP_TOKEN",
      "tokenHeader": { "name": "authorization", "env": "EXAMPLE_HTTP_TOKEN" },
      "intervalMs": 60000,
      "timeoutMs": 10000,
      "maxBackoffMs": 300000,
      "path": "$.data.items",
      "condition": { "path": "$.state", "op": "changed" },
      "subjectKind": "ticket",
      "subjectIdPath": "$.id",
      "titlePath": "$.title",
      "dedupeKeyPath": "$.id",
      "promptTemplate": "Ticket {{id}} is {{state}}. Check it and report.",
      "workspacePath": "/path/to/workspace",
      "agentPreset": "standard",
      "permissionPreset": "read-only",
      "workflow": "review-loop",
      "model": { "provider": "deepseek-official", "model": "deepseek-chat" }
    },
    {
      "id": "src-fs-demo",
      "kind": "fs-watch",
      "label": "Watched directory demo",
      "enabled": true,
      "watch": "/path/to/watched/dir",
      "filter": ["**/*.md", "!**/node_modules/**"],
      "debounceMs": 2000,
      "maxWaitMs": 30000,
      "maxPending": 1000,
      "allowBroadWatch": false,
      "subjectKind": "file",
      "titleTemplate": "Changed: {{path}}",
      "promptTemplate": "Files changed under {{watch}}: {{paths}}. Read them and report.",
      "workspacePath": "/path/to/workspace",
      "agentPreset": "standard",
      "permissionPreset": "read-only",
      "workflow": "review-loop"
    }
  ]
}
```

几条必须知道的约束：

- **路径要换成你自己的绝对路径。** 上面 `workspacePath` / `watch` 里的
  `/path/to/...` 是占位符，不是能直接用的值：`watch` 必须指向一个**存在的**目录，
  否则这个来源会被禁用。
- **凭据只写变量名。** `tokenEnv` / `tokenHeader.env` 写的是**环境变量的名字**，
  不是值。凭据形状的字段里出现字面量会被直接拒绝（`token` / `secret` / `password` /
  `apiKey` / `authorization`）。值在请求时才从环境读，不进文件、不进响应、不进日志。
- **字段表是封闭的。** 上面两个 kind 的字段集分别由适配器导出
  （`HTTP_POLL_DEFINITION_FIELDS` 25 个、`FS_WATCH_DEFINITION_FIELDS` 17 个），
  表外的字段是错误，来源会被禁用并在面板上说明原因。
- **点路径只有一种形状。** `$.a.b[0].c`：没有通配、没有递归下降、没有过滤表达式，
  零第三方依赖。`path` 默认 `$.data.items`。
- **`changed` 第一次只建基线**，不产出事件；基线存在 `state.json` 里，重启不会
  把旧条目重报一遍。
- **只发到精确 origin。** 请求不会跟随重定向，凭据只发给 `url` 的那个 origin。
- **定义坏了只坏那一个来源。** 其余来源照常工作，面板会显示错在哪。

详见 [ADR 0005](docs/adr/0005-detection-sources.md)。

## 架构与文档

- [只读订阅流程状态](docs/state-summary.md) — 订阅写入成功后的修订通知、读取摘要并在重连后对账
- [ADR 0001](docs/adr/0001-no-llm-orchestrator.md) — 为什么不设 LLM 编排智能体
- [ADR 0002](docs/adr/0002-deterministic-flow-spec.md) — 固定工作流的封闭跳转表与失败归因词表
- [ADR 0003](docs/adr/0003-native-dsh-sessions.md) — 原生会话、结构化回执与令牌绑定
- [ADR 0004](docs/adr/0004-receipt-token-binding.md) — 回执用运行令牌自证身份
- [ADR 0005](docs/adr/0005-detection-sources.md) — 检测来源的抽象与两个通用来源
- [ADR 0006](docs/adr/0006-retry-semantics.md) — 重试的语义
- [ADR 0007](docs/adr/0007-source-kind-registry.md) — 来源类型注册表与公开 SDK
- [ADR 0008](docs/adr/0008-workflow-engine-veto.md) — 为什么否决把 DSH 自带 `workflowEngine` 融入插件（含 [验证方法](docs/spike-workflow-engine.md)）
- [ADR 0009](docs/adr/0009-user-authored-flows.md) — 用户自建完整流程的第三条通道与封闭字段集校验
- [ADR 0010](docs/adr/0010-conversational-config-surface.md) — 对话式配置面：一个工具，而不是一套新端点
- [ADR 0011](docs/adr/0011-receipt-attachments.md) — 回执的附件路径与约束
- [ADR 0012](docs/adr/0012-intake-chain.md) — 通用验收流程示例
- [flowboard-config 技能](skills/flowboard-config/SKILL.md) — 用对话接入来源、定制与新建工作流
- [CONTEXT.md](docs/CONTEXT.md) — 术语表
- [使用说明](docs/USER-GUIDE.md) — 安装前置、面板操作、工作流选择与覆盖热重载、故障对照
- [技术札记](docs/TECH-NOTES.md) — 来源扩展、回执关联和发布前检查

步骤提示词尾部会带 `flowboard-run: <token>`，智能体通过 `flowboard_report` 工具提交
`{verdict, failure_kind, summary, failed_cases, ref}`。结论**只认结构化回执**，
不从自然语言散文反推，也不追问补交：漏交回执转人工（`report_missing`）。

## 故障对照

| 现象 | 根因 | 处理 |
| --- | --- | --- |
| 启动时报 `startup failed: required plugins did not activate` 或 `Cannot find package` | profile 的 `pnpm-workspace.yaml` 缺 `allowBuilds`，或 `dsh plugin add` 时 PATH 里没有 `pnpm` | 用上面的 pnpm shim；在 `pnpm-workspace.yaml` 加 `allowBuilds: { node-pty: true, koffi: true, protobufjs: true, "@deepseek-ai/dsh-subprocess-local": true }` |
| 面板所有 API 返回 **503 `authentication_unavailable`** | 插件没注入 `connection.authentication`，宿主 `connection.admit()` 读不到凭据校验器 | 注入列表补上 `connection.authentication` |
| 面板不出现 | bundle 没进 `dsh.profile.bundles`，或忘了安装后重启 | 检查 profile 配置并重启 |
| 审计里有 `flow.step_started`，但**原生会话列表里没有对应会话** | `index.js` 没在 `ctx.webhookRuntime` 注册 `kind: 'dsh-flowboard'` 的规则，dispatch 被静默丢弃 | 注册规则，`run()` 把交付事件映射成 `WebhookSessionRequest` |
| 事件里带了 `model`，但**会话仍用默认模型** | `model` 没进事件契约，执行器也没转发到 `WebhookSessionRequest` | 事件契约加可选 `model`；步骤级 model 优先于事件级 |
| 步骤跑完了却**没有回执**，流程一直挂在 `running` | 漏交回执原先不可达：没有 `turn/end` 判定 | 监听 `turn/end`（只认 `completed`/`error`/`max-tokens`）→ `report_missing` → 转人工 |
| 流程 `waiting_human`，但**面板看不到要人处理什么** | 账本里没有 Delivery 通道 | 账本增 `deliveries`，新增 `GET /flowboard/api/deliveries`，面板「运行记录」页 显示摘要 |
| 新建来源报**「必须只引用环境变量」**，来源被禁用 | 凭据形状的字段（`token` / `secret` / `password` / `apiKey` / `authorization`）里写了字面量 | 改成 `tokenEnv: "NAME"` 或 `tokenHeader: { "name": "…", "env": "NAME" }`，只写变量名 |
| `http-poll` 源**一直 401**，面板显示 `http_status` | 凭据的环境变量没设、设了空值，或它不在请求头里 | 检查变量是否已导出；需要自定义头就写 `tokenHeader: { "name": "x-…-token", "env": "NAME" }`；注意请求只发到 `url` 的精确 origin |
| `fs-watch` 源**不触发**，面板显示 `degraded` 或一直没事件 | 目录不存在或被拒绝（`/` 与家目录根需 `allowBroadWatch: true`）、filter 没匹配上、或改动都落在同一个防抖窗口里被合并了 | 面板「测试」按钮只读探针会报出原因；确认 `watch` 指向存在的绝对路径、`filter` 用的是 `**/*.md` 这类 glob；`debounceMs` / `maxWaitMs` 决定一次改动多久后才算一个事件 |
| 同一处定义校验失败，对话工具回报 `flowboard/invalid-definition`，面板却显示 `400 invalid_request` | 两侧共用同一批 store / validator，message 由同一个 adapter 产生且一致；错误码前缀分属工具信封与 HTTP 状态信封，本轮**未做 API 层统一** | 按映射对照：对话侧 `flowboard/invalid-definition` ↔ 面板 `400 invalid_request`，**message 一致**，以 message 与 `path` 定位字段；详见 [使用说明 · 错误码映射](docs/USER-GUIDE.md#6-故障排查) 与 [config-tool 错误码表](skills/flowboard-config/references/config-tool.md)。 |

## 扩展来源

[设备派工和复核](docs/dispatch.md) 说明目标匹配、定时轮询、只读事件和本轮回执查询。

核心提供通用的事件和回执接口。组织专用的配置和接入逻辑由适配器单独维护。
如需接入特定平台事件，请以独立适配器插件的形式注入 `flowboardSources` 并注册自己的 kind，
使用 `dsh-flowboard/sdk` 的公开契约；不要修改核心包。

## 兼容性

- DSH `^0.3.0-rc.2`（含 0.3.0-rc.2 及后续 0.3.x）
- Node `^22.19.0 || >=24.0.0`
- 零运行时依赖

## License

MIT
