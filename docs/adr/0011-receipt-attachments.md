# 回执携带证据路径与步骤级重试字段：core 只加通用能力

## 状态

已接受

## 背景

外部流程希望把一步执行产生的证据（例如端到端验证的截图路径）随结论一起交回来，
也希望「失败后重试」能回到流程定义里**指定的那一步**，而不是只能重跑当前停住的那一步，
并且有一个明确的次数上限。

这两件事听起来像是要给流程插件接一套外部系统的自动化编排：由某个编排者读结论、
决定派谁、再决定回到哪一步。但 [ADR 0001](0001-no-llm-orchestrator.md) 已经把
「下一步由模型算」排除，[ADR 0002](0002-deterministic-flow-spec.md) 定下封闭跳转表，
[ADR 0008](0008-workflow-engine-veto.md) 明确否决把宿主自带的工作流引擎融入插件。
所以这一次的边界是：**core 只加不认识任何具体系统的通用能力**，把「证据在哪」和
「回到哪一步、最多几次」变成可以被审计、被测试的结构化字段，不把任何业务标识、
内网域名、工作区编号、凭据字面或外部系统关键字写进公开仓。

## 决策

### 1. `flowboard_report` 白名单加 `attachmentPaths`

`flowboard_report` 的参数仍是封闭的（`additionalProperties: false`），新增一项：

| 字段 | 形状 | 约束 |
| --- | --- | --- |
| `attachmentPaths` | `string[]`，`maxItems: 16` | 仅 `passed` 回执可携带；单项 1..512 字符；绝对路径或仓库相对路径；禁 `..` 段、禁空段、禁控制字符、禁 URL/查询串、禁凭据形状 |

「凭据形状」是一组**通用形状**而不是某套内部命名：指向 `.ssh`、`.aws`、`.kube` 等凭据目录，
名为 `credentials.json`、`.env`、`.pem`、`.key`、`token.txt`、`access_token.json` 之类，
或文件名里含 `access_token` / `api_key` / `client_secret` 等片段，一律拒绝。
core **不打开、不解析、不落盘这些文件**：路径是回执里的元数据，从工具到 `state.json` 与
`audit.jsonl` 全程只是字符串。校验器 `validateAttachmentPaths` 是唯一真源，
`validateReceipt` 与 executor 的 `translateReceipt` 复用同一个函数，工具面与钩子面不会漂移。

回执工具的成功结果回显 `attachmentPaths`，`pendingRuns[token].receipt`、`receipts[token]`
和 `flow.step_reported` 审计行都带上它。这是「passed 回执携带」的落点。

### 2. 状态机加步骤级 `retryTarget` 与 `attempts`，但 `decideNext` 语义不变

`src/lib/engine.js` 新增一个**规划**辅助面，不是一个决策者：

- `stepRetryTarget(spec, step)`：只读声明在流程定义里的 `retryTarget`；目标必须是
  `spec.steps` 里声明过的步骤（或终态关键字 `done`）。**未声明的步骤直接拒绝，不猜、不就近匹配**。
- `stepAttempts(spec, step)`：只读正整数且不超过 `MAX_ATTEMPTS`（64）的 `attempts`；
  其它形状视为「无上限」，与既有 `max_runs` 的容错一致。
- `planStepRetry(flow, spec, failedStep)`：给出 `{ retryTarget, attempts, used }` 或
   `{ reason: 'unknown_step' | 'max_runs_exhausted', errorCause }`。目标优先取声明的
  `retryTarget`，否则退回 `on_fail.product` 分支；`used` 读的是**整条流程账本**里的
  `flow.steps[target].retryEntries`，不是轮次锚定的 `runs`，所以新轮次不会把次数预算抹掉。

**`decideNext` 一行决策语义都没改。** 它仍是纯函数，仍只从 `verdict` / `failureKind` /
跳转表推出 `advance` / `repair` / `done` / `waiting_human` / `skip`；
`DECISION_KINDS`、`DECISION_REASONS`、`ERROR_CAUSES` 与封闭四值失败归因词表
`['product', 'test', 'environment', 'unknown']` **全部原样保留**。
executor 在 `decideNext` 返回 `repair` 之后做一次**有界的目标替换**：把要进入的步骤换成
规划出的 `retryTarget`，决策种类仍是 `repair`、原因仍是 `product_failure`；未声明的目标或
用尽的 `attempts` 走既有 `max_runs_exhausted` 转人工。换句话说，「回到指定步」是**目标解析**，
不是新的流转规则，也不是模型现场生成的跳转表。

人工重试（`retryFlow`）同样尊重 `retryTarget`：只重跑指定步（`done` 目标拒绝），
且 `attempts` 用尽时以既有 `flow_not_retryable` 拒绝；不改变 [ADR 0006](0006-retry-semantics.md)
的「只有 `waiting_human` 可重试」「重跑停住的那一步」「新轮次保留旧账本」的不变式语义，
只是把「那一步」从固定的 `currentStep` 放宽为**流程定义里显式声明的那一步**。

### 3. `state.json` / `audit.jsonl` 记录字段，输出经 `scrubSecretValues` 脱敏

新字段落在三处：

| 位置 | 字段 |
| --- | --- |
| `state.json` → `receipts[token]` / `flows[id]` | `attachmentPaths`、`retryTarget`、`attempts` |
| `state.json` → `flows[id].steps[step]` | `retryTarget`、`attempts`、`retryEntries` |
| `audit.jsonl` 每一行的固定字段集 | `attachmentPaths`（默认 `[]`）、`retryTarget`（默认 `null`）、`attempts`（默认 `null`） |

固定字段总是存在，即使为 `null`/`[]`：一条审计行不能因为某个字段「这次没有」就不能被分组。
`flow.step_started` / `flow.step_reported` / `flow.advanced` / `flow.retried` 等行都带这三个字段；
`flow.retried` 另外带 `stoppedAt`、目标的 `retryTarget` 与剩余预算 `attempts`。

脱敏是**既有函数的复用**，不是新写的红黑名单：`src/lib/audit.js` 的 `append` 在序列化前、
`read()` 在读出后、`src/lib/routes.js` 的 `/events` 在回包前，都用
`scrubSecretValues(payload, values)` 过一遍；`auditSecretValues()` 只收集**环境变量里
名字像凭据且长度 ≥ 8** 的值，不写任何具体变量名、不写任何字面凭据。
因此即使回执的摘要或证据路径里意外引用了某个值，它也不会进入审计文件或面板响应。
`API_ENDPOINTS` / `SOURCE_ENDPOINTS` 一行未增，信封仍是 `{ok:true,data}` /
`{ok:false,error:{code,message}}`；**不改 API 错误码统一**，不加顶层 `inject`，不改宿主。

## 不变式：不改动 ADR 0001 / 0002 / 0008，不引入编排者

逐条对齐：

- [ADR 0001](0001-no-llm-orchestrator.md)：**不设 LLM 编排智能体**。本 ADR 没有新增
  「读结论再决定下一步」的角色；模型只是多交了几个结构化字段，下一步仍由状态机算。
  结论只认 `flowboard_report` 的结构化字段，正文自然语言仍不是结论；`attachmentPaths`
  属于「元数据」，**从不参与** `decideNext` 的输入。没有看门狗、没有编排者专属凭据、
  没有假计数补丁。
- [ADR 0002](0002-deterministic-flow-spec.md)：**封闭跳转表、封闭失败归因词表**。
  `decision kinds` / `reasons` / `error causes` / 四值归因词表全部不改；
  `retryTarget` 必须是**已声明步骤**，未声明即拒绝；`attempts` 是正整数上限，
  不引入表达式、正则条件或脚本 DSL。流程定义仍是人能读、能 diff、能评审的数据。
- [ADR 0008](0008-workflow-engine-veto.md)：**否决把宿主 workflowEngine 融入插件**。
  本 ADR 不注入 `workflowEngine`、不改 `inject`、不改宿主、不做单步内扇出后端，
  也不新增一层「workflow run ↔ 子 agent」的在跑状态。新增状态只有账本里可投影的标量字段。

**本 ADR 不改变上述三份 ADR 的任何不变式**；理解冲突时以 ADR 0001 为准。
它只是把「证据路径」「回到指定步」「次数上限」做成 core 的通用能力，
自动化边界仍停在结构化回执与确定性状态机这一层，**不引入编排者**。

## 代价与边界

- 路径是元数据：core 不校验文件存在、不复制、不上传、不展示图片，只保证形状有界且安全。
  消费方要自己决定怎么取证据。
- `attempts` 是**整条流程**的进入计数（`retryEntries`），与轮次锚定的 `max_runs` 并存；
  两个预算同时存在时，任何先用尽的一个都会转人工。这是有意的：宁可停下，也不猜。
- 凭据形状检测是形状匹配，不是完备的密钥扫描；最后一道 `scrubSecretValues` 兜住意外回显，
  但不等于「回执可以随便写自由文本」。
- `retryTarget` 让人工重试不再严格等于 `currentStep`；流程定义因此必须显式写出目标，
  面板 `toWorkflowView` 会投影 `retryTarget` / `attempts`，排障时可直接看到。
- 零依赖：只用 `node:` 内置模块；公开仓零内网痕迹（`node scripts/check-hygiene.mjs` 通过）。

## 可证伪条件

- 若任一 `attachmentPaths` 能带着 `..` 段、凭据形状或无界数组进入 `state.json` /
  `audit.jsonl`，则「有界且安全」不成立。
- 若 `decideNext` 的决策种类、原因、错误归因词表随本改动变化，或 `retryTarget` 指向未声明
  步骤仍被派发，则「确定性语义不变」不成立。
- 若 `attempts` 用尽后仍能进入目标步，或换一个轮次就把计数清零，则「次数上限」不成立。
- 若环境变量里的凭据值出现在 `/events` 响应或审计文件里，则「输出经脱敏」不成立。
- 若新增 HTTP 端点、改了错误码、出现顶层 `inject` 或引入工作流引擎，则边界不成立。

## 相关

- [ADR 0001](0001-no-llm-orchestrator.md)：为什么不设 LLM 编排智能体（最高位约束）
- [ADR 0002](0002-deterministic-flow-spec.md)：封闭跳转表与封闭失败归因词表
- [ADR 0006](0006-retry-semantics.md)：人工重试与轮次预算锚点
- [ADR 0008](0008-workflow-engine-veto.md)：否决宿主 workflowEngine 融入插件
- [ADR 0010](0010-conversational-config-surface.md)：输出有界与 `scrubSecretValues` 的先例
- [CONTEXT.md](../CONTEXT.md)：术语表
