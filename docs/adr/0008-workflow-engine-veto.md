# 否决把 DSH 自带 `workflowEngine` 融入插件

## 状态

已接受（**否决** P6 整体，不进入实现）

## 背景

用户原话：「我活的是 dsh 自带的 workflowEngine 能不能融入到我们的插件」，
语境为「我说的是 dsh 自带的 workflowEngine 能不能融入到我们的插件」。
问题不是「能不能做一套自己的编排」，而是**宿主自带的 `workflowEngine` 能不能成为本插件的一部分**。

顾问给出的结论是：它**只能作为单步内扇出后端**考虑——即宿主引擎不改流程推进的归属，
最多在某一个已确定的步骤里用它扇出多个子 agent；状态机仍是唯一的推进者。
顾问同时给了三级回退路径：先用一张 spike 卡（卡 1）在真实宿主上验证可证伪前提，
**任一前提不成立（尤其取不到 live Agent 或子 agent 权限不可控）就不做卡 2–5**，
只保留 [spike-workflow-engine.md](../spike-workflow-engine.md) 与一份「为什么否决」的 ADR，
与 [ADR 0001](0001-no-llm-orchestrator.md) 同列存档。本 ADR 即那份存档。

卡 1 的四条可证伪前提（逐条见 spike 文档同名小节）：

| # | 前提 |
| --- | --- |
| ① | 无 initiator boundary 的插件上下文能 `start({parent})`，且 `ctx.agents.get(sessionId)` 能取到 webhook 创建的 live Agent |
| ② | 子 agent 权限档是否可继承 / 可控为 `read-only` |
| ③ | `run.cancel()` → `run.result` settle 的时延上界 |
| ④ | 子 agent 调 `flowboard_report` 确实返回 `flowboard/unbound-session` |

spike 在隔离实例上（`0.3.0-rc.2`、独立 DSH_HOME、只绑回环）用一次性 Cordis 探针插件
实测，命令、输出原文与成立与否全部记录在
[spike-workflow-engine.md](../spike-workflow-engine.md)；结论只能由实测给出，不由读源码推断。

## 决策

**否决把 DSH 自带 `workflowEngine` 融入本插件；P6 整体否决，不做卡 2–5。**
保留 spike 文档与本 ADR，不改产品代码、不引入注入项、不加桥接插件、不发布市场。

逐条实测结论（原文出处均为 [spike-workflow-engine.md](../spike-workflow-engine.md) 对应小节，
下表括号内的章节名即原文标题）：

| # | 结论 | 实测要点 | 出处 |
| --- | --- | --- | --- |
| ① | **部分成立（有重要缺口）** | `start({script,meta,parent})` 与 `agents.get(sessionId)` 都成立：`start: {"ok":true,...,"engine":"PtcWorkflowEngine"}`、`min.result: {"value":{"ok":true},"stopReason":"completed","agentsStarted":0}`，`currentInitiator()` 为 `null`。但 `ctx.get('workflowEngine')` 在根插件上下文 `undefined`（`diag.got.workflowEngine: null`），直接读抛 `cannot get property "workflowEngine" without inject`：宿主把 `workflow-ptc` 放在 `delegation` group 的 `isolate: { workflowEngine: true }` realm 里，根上下文的 isolate map 看不到这个 symbol。探针靠 `ctx.reflect.store` 里的 `PtcWorkflowEngine` 实例才拿到引擎，**产品代码不得依赖 reflect.store 内部实现**。可用路径只剩「把消费者插件挂进同一 isolate realm」或「宿主提供 profile-scoped 桥接服务」。 | 「前提 ① …」小节的「实测输出」「关键限定」「成立与否」；以及「总结论」表 |
| ② | **不成立** | `WorkflowStartRequest` 无权限字段。项目权限预设只在父为 `auto` / `danger-full-access` 时继承；子会话只继承**父会话显式的 sandbox-mode override**（`source: 'delegation'`）与钉死的 `approval: never`。父为 `read-only` 的那次，子会话日志仍是 `{"mode":"danger-full-access","source":"delegation"}`、`{"policy":"never","source":"delegation"}`，`session/list` 投影里多个子会话 `perm {'currentValue': 'danger-full-access'}`；`permissions.currentValue` 在不同 preset 配置下分别观测到 `read-only` 与 `danger-full-access`，**不一致且由父的显式 override 决定**。不是稳定的 `read-only`。顾问原话「子 agent 权限不可控则 P6 整体否决」正命中这一条。 | 「前提 ② …」小节的「实测输出」「成立与否」；「总结论」表 |
| ③ | **成立（仅本机实测软上界）** | 5 次连续运行 `cancelToSettleMs` = `101 / 60 / 53 / 48 / 55`，另一批 `46 / 45 / 58 / 47 / 57`；空跑 `0 ms`；HTTP 端到端 wall `0–126 ms`。综合 **0–101 ms**。但宿主明确「PTC 引擎没有整体 elapsed deadline；disposal waits for process and child cleanup under their provider contracts, without an independent workflow cleanup deadline」——**没有硬上界**，模型可用且回合很长时清理时间由 provider 决定。设计只能靠 `await run.result`，不能靠 sleep。 | 「前提 ③ …」小节的「上界」「成立与否」 |
| ④ | **成立** | 12 个子会话全部同形：`flowboard_report` 可见，调用必得 `{"ok":false,"code":"flowboard/unbound-session","reason":"no flowboard run token is present in this step prompt."}`。驱动会话提示词尾部有 `flowboard-run: <token>`，子会话日志零命中；`pendingRuns[token]` 的 `sessionId` 仍是 webhook 创建的 driver 会话，未被改写。 | 「前提 ④ …」小节的「实测输出」「成立与否」 |

**4 条并非全部成立**（spike「总结论」表原文）。按顾问裁决规则，② 不成立即应否决 P6 整体；
① 的 isolate realm 缺口是第二处必须解决的结构性问题。③④ 成立只说明「令牌绑定有效、
取消有百毫秒级软上界」，不构成推进理由。若仍要推进，必须先把「子 agent 权限可控」和
「`workflowEngine` 在插件上下文可达」做成**新的可证伪前提并重新实测**，
而不是在 `WorkflowStartRequest` 上找权限字段（spike「总结论」原文结论）。

## 否决理由

命中 [ADR 0001](0001-no-llm-orchestrator.md) 与
[ADR 0002](0002-deterministic-flow-spec.md) 确立的不变式：

1. **确定性。** ADR 0001 定下「LLM 只判断这一步干得好不好，下一步由状态机算」，
   ADR 0002 定下「不引入表达式语言，也不引入脚本 DSL」「流程是可审计的数据，不是可执行的代码」。
   `workflowEngine.start` 的入参是一段任意 JS `script`，`run.result.value` 由脚本 `return` 产出
   （实测 `{"value":{"ok":true},...}`）：这等于把新的可执行面、新的求值器和一类新故障接回
   流程推进链路，且同一份脚本的重跑结果不受封闭字段集约束。这与「跳转表算下一步、封闭字段
   可 diff 可评审」直接冲突。即便限定为顾问说的「单步内扇出后端」，扇出的数量、收敛与
   `value` 的解释仍落在脚本里，而非 ADR 0002 的 `on_pass` / `on_fail` / `max_runs` / `once`。

2. **权限可控。** ADR 0002 把 `permission_preset` 设为**步骤级封闭字段**（缺省 `read-only`），
   ADR 0001 排除「给编排者开额外凭据」「看门狗」这类旁路机制。实测 ② 表明
   `WorkflowStartRequest` 完全无法传权限：子 agent 权限档由父会话的委派快照派生，
   可拿到 `danger-full-access` + `approval: never`，且 `permissions.currentValue` 在项目内
   观测不一致。一个步骤声明 `read-only`、其扇出的子 agent 却可能跑在 `danger-full-access`
   且审批被钉死为 `never`，步骤级权限字段就成了不成立的宣称。这不是配置微调能补的，
   而是宿主委派契约缺少请求级权限控制面。

3. **可恢复。** ADR 0001 把「服务重启时，在跑的子任务与账本脱节」列为编排者路线的四条代价之一；
   [ADR 0003](0003-native-dsh-sessions.md) 进一步定下「不新建自定义会话存储」「DSH 的会话日志是唯一真相；
   看板与流程账本只是它的投影」；[ADR 0006](0006-retry-semantics.md) 的重试以步骤运行预算为锚点。
   引入 `workflowEngine` 会新增一层「workflow run ↔ 子 agent」的在跑状态，其 `run.result` 只有
   `stopReason` / `error` / `agentsStarted`（实测 `cancelled` 与 `error` 型都**没有** `errorCode`），
   且宿主明确没有独立的工作流清理 deadline（③ 只是本机软上界）。重启后这层状态没有落进
   ADR 0002 的步骤账本或 ADR 0003 的结构化回执，就会复现 0001 第 3 条代价描述的
   「账本里没有对应记录、去重键还在、重派被静默丢弃」。④ 的令牌绑定确实把回执限制在
   driver 会话内，但它只保护回执入口，不为 workflow run 提供可恢复账本。

**本 ADR 不修改 [ADR 0001](0001-no-llm-orchestrator.md) 与
[ADR 0002](0002-deterministic-flow-spec.md) 的任何不变式**；两者继续原样生效。
若本 ADR 与既有 ADR 的理解出现冲突，**以 [ADR 0001](0001-no-llm-orchestrator.md) 为准**：
「下一步由状态机算」「不为模型判断失误做自愈工程」是最高位约束。

## 代价

- **放弃的能力：步骤内扇出多个子 agent。** 一个步骤仍是「一个 DSH 原生会话 + 一次结构化回执」，
  不能在一个步骤内并行起多个子 agent 再收敛；需要并行的场景只能拆成多条流程或多个事件，
  或接受转人工。
- 放弃 P6 卡 2–5 的全部后续设计与实测机会；`reflect.store`、`isolate` realm 桥接等宿主内部
  实现细节不进入产品代码，也因此不背负宿主升级时需复核的跨插件契约。
- spike 已投入的隔离实例、探针与驱动脚本成本沉没；保留 spike 文档作为「否决有据」的证据，
  后续重复讨论时不必重跑。

## 可证伪条件

本否决是**基于当前宿主版本与当前脚本形态的可证伪结论**，不是永久禁令。同时满足下列
（A）或（B）之一，即可重新开卡评估，且必须重新实测而不是靠读源码推断：

- **（A）宿主演进补齐两个结构缺口**：② 变成成立——`WorkflowStartRequest` 或等价机制能
  请求级指定并稳定生效子 agent 权限档（不再由父的显式 sandbox override 派生、不钉死
  `approval: never`）；且 ① 的 isolate realm 可达——插件上下文能通过公开契约
  （同一 realm 注入或宿主提供的 profile-scoped 桥接服务）拿到 `workflowEngine`，
  无需 `reflect.store`。附带复核 ③：若宿主给出**硬** deadline 而不只是本机 0–101 ms 软上界，
  「先 cancel 再落 canceled」的超时 sweep 才有可依赖的边界；没有硬上界时设计仍须靠
  `await run.result`。④ 的令牌绑定与 [ADR 0004](0004-receipt-token-binding.md) 需在新形态下重测。
- **（B）脚本形态本身改变**：workflow 的 `script` 不再是任意 JS（变成封闭字段集可表达、
  可 diff 的数据），且 `run.result.value` 不再由模型/脚本自由产出而成为结构化字段——
  即不再与 ADR 0002 的「不引入脚本 DSL」冲突。

即便（A）或（B）成立，重新评估仍受 [ADR 0001](0001-no-llm-orchestrator.md) 约束：
`workflowEngine` 只能作为**单步内扇出后端**，不得成为下一步的判定者；
冲突以 0001 为准。

## 相关

- [ADR 0001](0001-no-llm-orchestrator.md)：为什么不设 LLM 编排智能体（本否决的最高位约束）
- [ADR 0002](0002-deterministic-flow-spec.md)：固定工作流的封闭跳转表与失败归因词表
- [ADR 0004](0004-receipt-token-binding.md)：回执用运行令牌自证身份（对应前提 ④）
- [ADR 0007](0007-source-kind-registry.md)：来源类型注册表与公开 SDK（公开契约 vs 宿主内部实现的边界先例）
- [spike-workflow-engine.md](../spike-workflow-engine.md)：四条可证伪前提的实测命令、输出原文与总结论
- [ADR 0003](0003-native-dsh-sessions.md)：原生会话、结构化回执与「会话日志是唯一真相」
- [ADR 0006](0006-retry-semantics.md)：重试语义与步骤运行预算锚点
- [CONTEXT.md](../CONTEXT.md)：术语表
