# 重试只重跑当前停住的那一步，且只对等待人工的流程开放

## 状态

已接受

## 背景

流程会停下来等人。停下来的原因有好几种（`report_missing`、`timeout`、
`max_runs_exhausted`、`unknown` / `test` / `environment` 这三类失败归因……），
但它们在**可重试性**上是同一件事：**人已经介入过，接下来由人决定要不要再跑一次**。

这件事如果不先定死，很容易做成「随便什么状态都能点重试」的按钮。那会带来三个问题：

1. **重跑错了步骤。** 已经通过的步骤再跑一遍是浪费，也可能有副作用；
2. **重跑了不该重跑的流程。** 一个已经完成的流程被重跑，等于把终态改回中间态；
3. **状态说不清。** 「这个流程现在算第几轮」「旧的执行还算不算数」没有答案，
   账本与审计就对不上。

另外，重试会**开一条新的原生会话**（[ADR 0003](0003-native-dsh-sessions.md)），
所以它不是一个纯状态操作——它有代价、有主体，因此必须有授权栅栏。

## 决策

### 1. 只有 `waiting_human` 可重试

拒绝码是封闭的四个，路由层把它们映射成 HTTP 状态：

| 情况 | 拒绝码 | HTTP |
| --- | --- | --- |
| 流程还在跑（`running`） | `flow_busy` | 409 |
| 该流程已有一次重试在途 | `flow_busy` | 409 |
| 流程已完成（`done`） | `flow_not_retryable` | 409 |
| 流程已被放弃（`abandoned`） | `flow_not_retryable` | 409 |
| 工作流没加载 / 没有当前步骤 | `flow_not_retryable` | 409 |
| 没有带这个 id 的流程 | `unknown_flow` | 404 |
| 重试被接受但步骤没能启动 | `retry_failed` | 409 |

**并发在途的重试也是 `flow_busy`。** 守卫在读流程状态**之前**取：两个同时到达的
重试不可能都看见「流程在等人」，第二个看到的是「已经在途」，被拒。
因此两次同时点击只开一条会话。

### 2. 重跑当前停住的那一步，不重跑已通过的步骤

重跑的目标是 `flow.currentStep`——流程**停住的那一步**，不是整个流程。
已经通过的步骤不重跑：它们的结论已经在账本里，重跑既浪费也可能改写已有结论。

`currentStep` 缺失的流程不可重试（`flow_not_retryable`）：没有明确的落点，
就不猜。

### 3. `flow.round += 1`：重置预算，但旧账本保留

重试**开一个新轮次**：`flow.round = 上一轮 + 1`。

轮次是**步骤运行预算的锚点**（[ADR 0002](0002-deterministic-flow-spec.md) 的
`max_runs` 按当前轮次计）。所以新轮次 = 这一步又拿到完整预算，而旧轮次的账本
**原样保留**：旧轮次写了什么、什么时候写的，仍然读得到。
这也是「重置预算」和「抹掉历史」能同时成立的原因——两件事靠轮次分开，不靠删除。

### 4. 旧 pendingRun 标 `superseded`，旧会话不关闭

重试前的顺序是**先标记、后派发**：

```
① 关掉这次提问的 Delivery，并标记旧 pendingRun 为 superseded
② 写审计 flow.retried
③ 在新轮次里重新派发这一步
```

`pendingRuns[token].superseded = true`，另带 `supersededAt` 与 `supersededAtRound`。

标记之后，两处扫描**都跳过**被取代的运行：

- `checkTimeouts`：不把新轮次翻回等待；
- `detectMissingReceipt`：旧会话的回合结束时，不把新轮次判成漏交回执。

这两处跳过是重试能成立的前提，否则旧会话迟到的回执会污染新的一轮。

**旧会话不关闭。** 它是「上一次到底发生了什么」的审计证据，关掉它等于删证据。
它在原生会话列表里仍然可读、仍然可点开。

### 5. Delivery：关闭但保留，同一 merge key 再问时重新打开

Delivery 的 merge key 是 `${subjectKind}:${subjectId}:${errorCause}`——
同一件事、同一原因，**只问一次**（`count` 记次数）。

重试**回答了这个问题**，所以这条 Delivery 被关闭：

- `closedAt` = 关闭时刻；
- `closedBy` = `'retry'`；
- `closedAtRound` = 重试开启的轮次。

**但它留在账本里**，不删：面板仍能看到「问过什么、问了几次」。

如果这一步重跑之后**又**转人工，同一个 merge key 会命中同一条 Delivery，
它被**重新打开**：`count++`、`readAt = null`（人还没回答）、
`closedAt = null`、`closedBy = null`、`closedAtRound = null`。
重复等待是提醒，不是第二个问题。

### 6. 审计 `flow.retried`

审计事件名是封闭词表里的一个（`flow.retried`），字段集与其它审计行一致。
审计行在**派发之前**写：这样即使派发失败，「重试发生过」这件事也已经记下了。

审计行额外带四个字段：`previousErrorCause`（上次为什么停）、
`previousDeliveryId`（回答的是哪条提问）、`previousRound`（上一轮）、
`reason`（人给的理由，可空）。

### 7. 响应带 `flowId` / `step` / `round` / `runToken` / `sessionId`

成功时返回 200，带上这些字段：

```json
{ "ok": true, "data": { "flowId": "…", "step": "review", "round": 2,
                        "runToken": "fb-…", "sessionId": null } }
```

- `step` / `round`：面板显示「现在在跑哪一步、第几轮」；
- `runToken`：绑定这次执行与它那条原生会话的令牌（[ADR 0004](0004-receipt-token-binding.md)），
  它是**面板明确要的那一次步骤执行的令牌**，所以回显在这里是允许的；
- `sessionId`：派发刚发生时通常还是 `null`——会话是宿主随后建的，
  它的 id 由标题尾段的 run token 反查绑定；稳定关联字段另存于账本。

### 8. 为什么 `abandoned` 不可重试

放弃是**终态语义**：人（或运维）判定这件事不做了。把它重跑，等于把一个
明确的「不做了」偷偷改回「再试一次」，而且会绕开放弃时本该做的清理与记录。

要再跑，正确的做法是**重新触发那件事**：让来源再报一次事件，开一条新流程。
这正是放弃要的效果——**放弃会释放 Subject**（`abandoned` 与 `done` 一样是终态，
不再持有 subject），所以同一个 subject 的新事件可以开新流程，不会被挡住。

### 9. 重试是用户专属动作

重试会开一条原生会话，也就是**在 owner 的机器上花 owner 的额度干活**。
所以它走 owner 认证：

- 面板 API 有 `principal.kind === 'owner'` 的准入结果，重试端点据此放行；
- 不是 owner 的调用者（分享只读的访客、远程调用者）得到 **403**，
  即使他们能读面板的全部数据。

读面板和启动工作是两件事，权限必须分开。

## 代价

- 只有 `waiting_human` 能重试，某些用户会想「让它自己再跑一次」——
  这被有意排除：自动重跑是 [ADR 0002](0002-deterministic-flow-spec.md) 里
  `max_runs` 的职责，不是重试的职责；
- 重试开新轮次，轮次数会增长；旧轮次的账本保留会让状态文件随重试次数增长；
- 被取代的运行留在 `pendingRuns` 里（标了 `superseded`），
  它们永远不会被扫到，但也永远不会被回收；
- `sessionId` 在响应里通常是 `null`，面板要靠 `runToken` 后续绑定会话。

## 备选方案

- **允许任何状态重试**：已完成 / 已放弃的流程会被拉回中间态，终态失去意义。不采用。
- **重试从头重跑整个流程**：已通过的步骤被重跑，浪费且可能改写已有结论。不采用。
- **重试时清空旧轮次账本**：证据没了，「之前发生过什么」无法回答。不采用。
- **关掉旧会话**：删证据；旧会话可能还在跑，关掉会打断人。不采用。
- **让 agent 也能触发重试**：等于让一个自动的调用方在 owner 的机器上开工作。不采用。

## 相关

- [ADR 0002](0002-deterministic-flow-spec.md)：固定工作流的封闭跳转表与失败归因词表
- [ADR 0003](0003-native-dsh-sessions.md)：原生会话与结构化回执
- [ADR 0004](0004-receipt-token-binding.md)：回执用运行令牌自证身份
- [ADR 0005](0005-detection-sources.md)：检测来源的抽象与两个通用来源
- [CONTEXT.md](../CONTEXT.md)：术语表
