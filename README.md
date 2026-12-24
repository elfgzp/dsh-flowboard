# dsh-flowboard

Event-driven workflow board for DeepSeek Harness (DSH) · 事件驱动的工作流调度面板

> 一次事件 = 一个 DSH 原生会话 + 确定性工作流 + 结构化回执。
> 左侧栏独立入口管理「检测来源 / 固定工作流 / 运行中 / 事件」，实际执行全部落在 DSH 原生会话列表中。

```
DetectionSource → 去重 / Subject 压缩 → FlowSpec 确定性状态机
                 → 每步一个 DSH 原生会话 → flowboard_report 回执 → 推进 / 转人工 Delivery
```

## 安装

本插件依赖 `@deepseek-ai/dsh-webhook` 提供 `webhookRuntime`。后者**没有 `dsh.bundle` 字段**，
所以必须按两步装并手动补一行 patch，否则插件会因缺注入而整只不激活：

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

## 架构与文档

- [ADR 0001](docs/adr/0001-no-llm-orchestrator.md) — 为什么不设 LLM 编排智能体
- [ADR 0002](docs/adr/0002-deterministic-flow-spec.md) — 固定工作流的封闭跳转表与失败归因词表
- [ADR 0003](docs/adr/0003-native-dsh-sessions.md) — 原生会话、结构化回执与令牌绑定
- [CONTEXT.md](docs/CONTEXT.md) — 术语表
- [技术札记](docs/TECH-NOTES.md) — 在真实宿主上实测出的契约与可复制命令

步骤提示词尾部会带 `flowboard-run: <token>`，智能体通过 `flowboard_report` 工具提交
`{verdict, failure_kind, summary, failed_cases, ref}`。结论**只认结构化回执**，
不从自然语言散文反推，也不追问补交：漏交回执转人工（`report_missing`）。

## 故障对照

| 现象 | 根因 | 处理 |
| --- | --- | --- |
| 面板所有 API 返回 **503 `authentication_unavailable`** | 插件没注入 `connection.authentication`，宿主 `connection.admit()` 读不到凭据校验器 | 注入列表补上 `connection.authentication` |
| 面板不出现 | bundle 没进 `dsh.profile.bundles`，或忘了安装后重启 | 检查 profile 配置并重启 |
| 审计里有 `flow.step_started`，但**原生会话列表里没有对应会话** | `index.js` 没在 `ctx.webhookRuntime` 注册 `kind: 'dsh-flowboard'` 的规则，dispatch 被静默丢弃 | 注册规则，`run()` 把交付事件映射成 `WebhookSessionRequest` |
| 事件里带了 `model`，但**会话仍用默认模型** | `model` 没进事件契约，执行器也没转发到 `WebhookSessionRequest` | 事件契约加可选 `model`；步骤级 model 优先于事件级 |
| 步骤跑完了却**没有回执**，流程一直挂在 `running` | 漏交回执原先不可达：没有 `turn/end` 判定 | 监听 `turn/end`（只认 `completed`/`error`/`max-tokens`）→ `report_missing` → 转人工 |
| 流程 `waiting_human`，但**面板看不到要人处理什么** | 账本里没有 Delivery 通道 | 账本增 `deliveries`，新增 `GET /flowboard/api/deliveries`，面板「运行中」Tab 显示摘要 |

## 零内网声明

本核心插件**不含任何公司内网系统对接**，不包含内网域名、凭据或私有业务契约。
如需接入特定平台事件，请以独立适配器插件的形式实现本插件的 `DetectionSource` 接口，
不要修改核心包。

## 兼容性

- DSH `^0.3.0-rc.2`（含 0.3.0-rc.2 及后续 0.3.x）
- Node `^22.19.0 || >=24.0.0`
- 零运行时依赖

## License

MIT
