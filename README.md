# dsh-flowboard

事件驱动的工作流调度面板 for DeepSeek Harness (DSH)：固定工作流 + 可插拔检测来源，运行直接落在 DSH 原生会话中。

> 设计阶段：本仓库正在初始化，架构与实现方案定稿后落地。

## 目标

- 左侧栏独立入口管理「检测来源」与「固定工作流」
- 事件去重、按主体压缩、按标签并发仲裁后，在 DSH 原生会话列表中创建真实会话执行
- 检测来源插件化：核心仓仅含通用来源（本机回环 webhook / 手动触发），其他来源以独立 adapter 接入

## P0 spike：路径 A（webhookRuntime 建原生会话）

本分支验证 P0 的核心命题：**一次事件 = 一个 DSH 原生会话**，且该会话出现在原生会话列表中、不是 blank 会话。

### 组成

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 半边。在 `ctx.webhookRuntime` 注册 `dsh-flowboard` 规则，`run()` 返回 `WebhookSessionRequest`；把 `src/lib/` 下的存储、审计、流程、来源、执行器、回执、路由各层装配起来。 |
| `client.js` | 浏览器半边。注册 `sidebar.panellist`（侧栏入口）与 `main`（主栏面板），两者的 id / key 同为 `flowboard`。 |
| `cordis.patch.yml` | profile 层插入一条 `flowboard` 行，并给出配置项默认值。 |
| `src/lib/` | 分层实现：路径、账本、审计、流程定义、纯状态机、来源注册表、执行器、回执契约、路由层。 |

### 注入的服务

```js
export const inject = [
  'webhookRuntime',
  'webServer',
  'connection',
  'connection.authentication',
  'tools',
]
```

`connection.authentication` 是必选项：宿主的 `connection.admit()` 内部读它，
缺它必然让面板 API 恒返 503。详见
[ADR 0003](docs/adr/0003-native-dsh-sessions.md) 与
[技术札记](docs/TECH-NOTES.md)。

### 关键结论

`ctx.webhookRuntime.dispatch(delivery)` **只校验 delivery 的结构**——`kind` / `source` / `deliveryId` 非空、`receivedAt` 是非负安全整数、事件体是无损 JSON——然后按 `rule.kind === delivery.kind` 匹配规则。它**不查任何 provider 注册表**，因此插件可以自行 dispatch 自己注册的 kind，路径 A 成立。

会话由 Host runtime 用标准事务创建：解析/创建 Workspace → 挂载 agent preset → 应用 permission preset → 设置标题 → 准入 prompt。因此产出的会话是**原生会话**，而不是注入到既有会话里的空白会话。

### 手动触发

```sh
curl -X POST http://127.0.0.1:<port>/flowboard/spike/trigger \
  -H 'content-type: application/json' \
  -d '{"deliveryId":"demo-1","event":{"title":"演示会话","prompt":"说一句你好","workspacePath":"/tmp"}}'
```

路由受两道信任栅栏约束：socket 必须是回环地址；若请求带有已认证 peer，该 peer 必须是 owner principal。

## 故障对照

| 现象 | 根因 | 处理 |
| --- | --- | --- |
| 面板所有 API 返回 **503 `authentication_unavailable`** | 插件没注入 `connection.authentication`，宿主 `connection.admit()` 读不到凭据校验器 | 注入列表补上 `connection.authentication` |
| 审计里有 `flow.step_started`，但**原生会话列表里没有对应会话** | `index.js` 没在 `ctx.webhookRuntime` 注册 `kind: 'dsh-flowboard'` 的规则，dispatch 被静默丢弃 | 注册规则，`run()` 把交付事件映射成 `WebhookSessionRequest` |
| 事件里带了 `model`，但**会话仍用默认模型** | `model` 没进事件契约，执行器也没转发到 `WebhookSessionRequest` | 事件契约加可选 `model`；步骤级 model 优先于事件级 |
| 步骤跑完了却**没有回执**，流程一直挂在 `running` | 漏交回执原先不可达：没有 `turn/end` 判定 | 监听 `turn/end`（只认 `completed`/`error`/`max-tokens`）→ `report_missing` → 转人工 |
| 流程 `waiting_human`，但**面板看不到要人处理什么** | 账本里没有 Delivery 通道 | 账本增 `deliveries`，新增 `GET /flowboard/api/deliveries`，面板「运行中」Tab 显示摘要 |

完整的契约与可复制命令见 [技术札记](docs/TECH-NOTES.md)。

## License

MIT
