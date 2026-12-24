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
| `index.js` | Host 半边。在 `ctx.webhookRuntime` 注册 `dsh-flowboard` 规则，`run()` 返回 `WebhookSessionRequest`；另注册一条仅回环的触发路由，把 HTTP 请求转成一次 `ctx.webhookRuntime.dispatch(...)`。 |
| `client.js` | 浏览器半边。注册 `sidebar.panellist`（侧栏入口）与 `main`（主栏面板），两者的 id / key 同为 `flowboard`。 |
| `cordis.patch.yml` | profile 层插入一条 `flowboard` 行。 |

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

## License

MIT
