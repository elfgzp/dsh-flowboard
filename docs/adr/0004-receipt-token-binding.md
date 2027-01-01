# 回执用运行令牌自证身份

## 状态

已接受

## 背景

步骤执行方是一个由宿主创建的原生会话。结构化回执工具 `flowboard_report` 被模型调用时，
宿主只把模型填的入参交给工具，不提供「当前属于哪个流程的哪一步」这种可信上下文。

如果让模型在入参里自报 `flow_id` / `step`：

1. 模型会抄错、编造或复用旧值，导致回执记到错误步骤上；
2. 工具参数里出现一个可由模型任意填写的路由字段，等于把状态机的正确性交给了概率输出；
3. 并发多个步骤时无法防止跨会话冒领。

[ADR 0003](0003-native-dsh-sessions.md) 已经确定「结论只认结构化字段」，
但还需要一个不依赖模型自报的绑定机制，把回执与确定的一次步骤执行关联起来。

## 决策

### 1. 一次步骤执行 = 一个 `runToken`

执行器在派发每步之前生成 `fb-<16 hex>` 形式的 `runToken`，写进账本的 `pendingRuns`，
并把 `flowboard-run: <token>` 追加到该步提示词尾部。令牌同时写进原生会话标题尾段：

```
<可读任务> · <节点语义> · <runToken>
```

标题由宿主在创建会话时写入，不依赖模型行为。可读任务与节点语义取自检测事件标题
和步骤名，稳定 ID 不再只靠标题承载：`flowId`、`subjectId`、`stepId`、`runToken`
同时作为独立关联字段随 delivery 派发，并写进账本的 flow 记录与 `pendingRuns`。
当前宿主会忽略 `request.metadata`，所以持久关联以账本为准；旧格式
`[flow] <subject.id> · <step> · <runToken>` 继续兼容。

### 2. 工具从会话内自证，不接受路由参数

`flowboard_report` 的入参固定为 `verdict` / `failure_kind` / `summary` / `failed_cases` / `ref`，
**不接受 `flow_id` / `step`**。工具执行时读取当前会话的 `deriveMessages()`，
用正则解析本步提示词里的 `flowboard-run: <token>`，反查 `pendingRuns` 得到流程与步骤。

- 没有令牌 → `flowboard/unbound-session`，不写任何状态；
- 令牌首次回报 → 锁定 `sessionId` 并落 `receipts[token]`；
- 同一令牌第二次回报，或另一个会话持有同一令牌 → `flowboard/run-claimed`，不推进第二次。

### 3. 绑定与漏交回执的判定

主绑定是**标题尾段的 run token**：监听 `session/event` 的 `session/title`，
从标题尾段解析令牌写回 `pendingRuns[token].sessionId`。这是宿主写下的、
与模型行为无关的事实。
会话内提示词令牌解析保留为辅助早绑定。

回合结束（`turn/end`）时，若该会话已绑定 pendingRun 且该 pendingRun 没有回执，
判定 `report_missing` → `waiting_human` + Delivery。只认 `reason.kind ∈ {completed, error, max-tokens}`；
`blocked` 不判定，交给超时兜底。该开关为 `detectMissingReceipt`（默认开），
误判时可单点关闭退回超时兜底。

## 代价

- 令牌进入提示词与会话标题尾段，会占用少量上下文与标题长度；
- 宿主 `deriveMessages()` 与 `session/title` 事件是当前版本的实现细节，宿主升级时需复核；
- 模型仍可能不调用工具，此时按漏交回执转人工，而不会从正文猜结论。

## 备选方案

- **模型自报 flow_id / step**：正确性依赖概率输出，并发下会冒领，不采用。
- **按 workspace + 时间最近认领**：多步并行时歧义大，不采用。
- **从助手正文解析协议块**：违背 ADR 0003，不采用。

## 相关

- [ADR 0002](0002-deterministic-flow-spec.md)：固定工作流的封闭跳转表
- [ADR 0003](0003-native-dsh-sessions.md)：原生会话与结构化回执
- [CONTEXT.md](../CONTEXT.md)：术语表
