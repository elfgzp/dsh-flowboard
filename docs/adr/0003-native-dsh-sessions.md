# 结论只认结构化字段；会话一律用 DSH 原生会话

## 状态

已接受

## 背景

本仓库是 DSH 插件，检测事件的执行落在 DSH 里。两个问题必须先定死：

1. 一条会话「这一步干得好不好」，系统凭什么判定？
2. 这些会话的记录存在哪一份里？

这两件事定错，后面所有东西都会歪：判定写在正文里，就会出现解析散文；
会话自己再存一份，就会出现两份真相。

## 决策

### 1. 结论只认结构化字段

步骤结论（通过 / 失败、失败归因、摘要、用例计数）只从结构化字段读取。
载体是 core 在宿主工具注册表上注册的 `flowboard_report` tool：
智能体在会话里调用这个工具提交一次结构化回执，
系统只读工具调用里的字段来判定这一步的终态。自然语言正文、工具输出里的散落文字、
会话标题都不参与判定。

理由：

- 自然语言报告里结论与叙述经常不一致（同一份报告既说「失败」又说「不判失败」），
  基于关键字或正则的解析必然误判；
- 也不能靠作者身份区分智能体与人工，报告会和人工评论混在同一条时间线上。

信任上限因此固定为「执行端如实提交自己的计数」。系统能做的只有一致性校验：
结论为通过但失败计数大于零、缺字段、字段非法——一律判为未知失败并转人工，不判通过。

**明确不采用 muxboard 的 `MUXBOARD_REPORT` 协议块，也不采用它的同会话追问。**
前者要求执行端在正文末尾精确粘贴一行易碎文本；后者（首轮格式不合规就在同一会话里追问一次、
要求补交）在事实上把判定权交给了被判定的一方，而且只解决格式问题、没解决漏交问题。
本仓库改为让智能体调用一个工具提交结构化字段：格式由工具的参数约束，
判定不依赖对话文本；漏交时该步骤没有结论，按未知失败转人工。

### 2. 会话一律 DSH 原生会话，不新建自定义会话存储

- 每次检测事件 → 一次 DSH 原生会话。由宿主 runtime 用标准事务创建：
  解析或创建工作区 → 挂载 agent preset → 应用 permission preset → 设置标题 → 准入提示词。
  产物是原生会话，出现在原生会话列表里、能被打开继续对话，
  而不是往既有会话里注入的空白会话。
- **不新建自定义会话存储。** 不建自己的会话表、不自己写会话日志、不维护
  「外部步骤编号 ↔ 会话 ID」的自建映射表。DSH 的会话日志是唯一真相；
  看板与流程账本只是它的投影，不做副本、不做第二份备份真相。

代价：看板无法在会话日志之外留存任何东西，所以所有需要在界面里长期显示的结论，
都必须先落进 [ADR 0002](0002-deterministic-flow-spec.md) 的步骤账本或结构化回执里，
不能靠回头去读会话正文。

### 3. 本轮实测结论

这两条是本轮在宿主实现上读出、并在隔离实例上验证过的结论，直接支撑上面的决策。

**① `webhookRuntime.dispatch` 不校验 provider verified，插件可以自行 dispatch 自己注册的 kind。**

- 读法：dispatch 只校验交付的**结构**——`kind` / `source` / `deliveryId` 非空、
  `receivedAt` 是非负安全整数、事件体是无损 JSON——然后按 `rule.kind === delivery.kind`
  匹配已注册的规则。它不查任何 provider 注册表，也不要求该 kind 有外部提供方背书。
- 含义：核心仓自带检测来源时，不需要为它单独引入并信任一个外部提供方适配器；
  插件自己注册规则、自己 dispatch 是被支持的用法。
- 责任：这条同时意味着可信度由插件自己承担——谁有权调用 dispatch、
  交付内容从哪来、要不要额外的鉴权栅栏，都由插件自己实现并说明。

**② webhook 来源会话的 `lastPromptAt = null` 属正常现象，不能拿它当空会话判据。**

- 读法：会话列表元数据投影只对 `user/message` 且其 `source.kind === 'user'` 的事件
  记录 `lastPromptAt`。由 webhook 准入的那条提示词不是用户消息，所以 `lastPromptAt`
  保持为 null——这是设计如此，不是数据缺失。
- 判据修正：**非空会话（`blank: false`）的判据是三条同时成立**：
  ① `blank: false`；② 会话在原生会话列表里可见、可点开；③ 会话日志里有完整的一轮 turn。
  不能用 `lastPromptAt` 是否非空来判，也不能用「列表里有条目」单判。

### 4. 插件对宿主服务的三处硬依赖

插件要在宿主里跑起来，除了 `webhookRuntime` / `webServer` / `connection` / `tools`
之外，还必须显式注入 `connection.authentication` 与 `credentials`。

- 读法：宿主的 `connection.admit()` 内部读 `ctx['connection.authentication']`。
  Cordis 的服务解析是**按插件作用域**的：没有声明注入这个子服务的插件，
  读它会抛 `cannot get property "connection.authentication" without inject`。
- 宿主的官方凭据插件 `dsh-host-authentication-token` 自己的注入列表就是
  `['connection', 'connection.authentication', 'credentials']`——这不是本插件的
  特殊要求，是宿主自身的形状。
- 含义：面板 API 的准入栅栏如果走 `connection.admit()`，缺这个注入就是必然 503，
  且失败发生在路由层、报错文案与根因相距很远。

因此早期版本的注入列表是六项：
`['webhookRuntime', 'webServer', 'connection', 'connection.authentication', 'credentials', 'tools']`。
`credentials` 同时让 core 能向第三方来源适配器提供 `resolveCredential()` 回调，
使适配器无需自己声明凭据注入即可读取命名凭据。

### 5. 会话绑定以标题尾段的 run token 为准

一个 run token 属于且仅属于一次步骤执行。步骤会话的标题是
`<可读任务> · <节点语义> · <runToken>`：前两段取自检测事件的可读标题与步骤名
（清洗、限长，缺失时回退），最后一段仍是 `runToken`。所以**带着某个 token 的
标题就是那次执行的会话**。这条绑定不依赖提示词是否被准入、不依赖模型是否作答、
不依赖任何监听器的触发顺序，是当前宿主的主绑定。

- **主绑定 = 标题**：监听 `session/event` 的 `session/title`，从标题尾段解析 token，
  写入 `pendingRuns[token].sessionId`。
- **辅助绑定 = 提示词**：监听 `session/event` 的 `user/message`，从提示词尾部的
  `flowboard-run: <token>` 标记解析 token。best-effort，失败不影响正确性——
  工具自己在首次成功调用时也会绑定 token。

辅助绑定只是加速：主绑定已经在同一时刻给出同样的事实。

`flowId`、`subjectId`、`stepId`、`runToken` 同时作为**独立关联字段**随 delivery 派发
（`event` 同级字段与 `metadata.flowboard`），并写进账本的 flow 记录与
`pendingRuns`。当前宿主创建会话时只消费固定字段，会忽略 `request.metadata`，
因此持久关联以账本为准，不从标题或 metadata 反推路由。旧标题
`[flow] <subject> · <step> · <runToken>` 继续兼容：尾段 token 的解析规则不变，
已用旧格式打开的会话仍可绑定。

### 6. 漏交回执的判定口径

「这一步跑完了，但没提交回执」必须被判定为**转人工**，而不是从正文里猜一个结论。
判定口径是窄的：

- 只在 `turn/end` 事件上判定，且只认 `reason.kind ∈ {completed, error, max-tokens}`。
- `blocked` **不判定**：被挡住的轮次没有结论，交给超时兜底。
- 该会话已绑定的 pendingRun 若已有回执，**跳过**：回执优先。
- 判定成立 → `status = waiting_human`、`errorCause = report_missing`、写一条 Delivery。
- 正文里写了「评审通过」也**不构成回执**：正文不参与判定，这是本 ADR 第 1 条。

这个判定可以整体关掉（配置项 `detectMissingReceipt`，默认开）。关掉之后回退到
超时兜底：人会更晚收到询问，但流程不会被漏掉。这是全插件唯一的单点降级开关。

## 代价

- 结论依赖工具被调用。智能体漏调工具，步骤就没有结论，只能转人工。
  这是刻意的：宁可转人工，也不要从散文里猜一个结论。
- 不自建会话存储，换来的是界面里想长期显示的东西必须另有落点（步骤账本 / 回执）。
- 依赖宿主 `webhookRuntime` 的上述行为。该行为是宿主实现细节而非公开契约，
  宿主升级时需要复核本决策。

## 备选方案

- **解析会话正文里的结论行**：结论与叙述不一致时必然误判，且智能体改个措辞就失效。
- **自建会话存储**：两份真相迟早不一致；原生会话已经提供了可读、可续、可审计的载体。
- **同会话追问补交**：判定权旁落，且只覆盖格式不合规，不覆盖漏交。

## 相关

- [ADR 0001](0001-no-llm-orchestrator.md)：为什么不设 LLM 编排智能体
- [ADR 0002](0002-deterministic-flow-spec.md)：固定工作流的封闭跳转表与失败归因词表
- [CONTEXT.md](../CONTEXT.md)：术语表


### 0.1.5 补充核验

新版增加 `permissionPresets` 注入。核对过 0.4.0-rc.2 的宿主实现。由 `ctx.permissionPresets.defaultPreset` 获取未来会话默认值，用 `resolve(name)` 取得沙箱和审批方式。Webhook 的 `src/session.ts` 要求具体预设名，原生运行时创建新会话后才设置权限。插件不调用旧会话的权限写入接口。

`GET /flowboard/api/permission-default` 仅向已认证机主返回 `{name,sandbox,approval}`。机主触发时在请求头附 `x-flowboard-owner-permission: 1`，并把这三个字段原样放入 `hostPermission`。服务端核对身份及当前默认预设，过期返回 409。调度器另传登记来源定义，回环入站只读。相同提交、步骤回执和重试均沿用首次记录的范围，运行时复核当前设置。Webhook 规则只接受执行器刚投递的相同请求，匹配后即时删除，一次性凭据最长保留 30 秒。
