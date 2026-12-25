# P6-1 Spike：DSH 自带 `workflowEngine` 的四条可证伪前提

本文回答一个问题：**DSH 自带的 `ctx.workflowEngine` 能不能融进本插件？**
结论只能由「在真实宿主上跑一条脚本」给出，不能由读源码推断。下面逐条记录
前提、可复制的实测命令、实测输出原文与成立与否。

## 宿主与隔离环境

| 项 | 值 |
| --- | --- |
| 宿主版本 | `0.3.0-rc.2`（`Runtime.getVersion` 等价的 `getDshRuntimeVersion()`；CLI `--version` 同值） |
| 隔离实例 | 独立 DSH_HOME、只绑回环、冷门端口；按 README 装本插件 + webhook runtime + 私有来源适配器；profile 挂 web-app bundle、手写 `webhook-runtime` insert、corepack pnpm shim、`allowBuilds` |
| 探针 | 隔离 `/tmp` 测试目录下的**一次性** Cordis 函数插件（只写 `/tmp`，不进产品代码）：注册 `prefix /p6-spike` 匿名路由，暴露 `health` / `version` / `diag` / `agents` / `start` / `result` / `cancel` / `dispose` / `report`，并监听 `workflow/agent-start` |
| 驱动 | [scripts/spike-workflow.mjs](../scripts/spike-workflow.mjs) |
| 守卫 | 用户实例 10081 与本机 60159 全程未触碰；开工/收工 `ps -p 2555949 -o pid,lstart,etime` 一致 |

> 该 spike 主机没有可用的 OS 沙箱后端（无 bubblewrap、内核未启用 Landlock）。
> 为了让 PTC guest 能启动，隔离实例的 `sandbox-policy` 被临时设成
> `danger-full-access`，`permission` 三个预设保持宿主原样，仅显式补
> `defaultPreset: danger-full-access`；驱动脚本把 webhook 会话切到最高预设。
> **这是 spike 环境限制，不是产品配置要求**：有可用沙箱后端的部署无需这一步。

启动与驱动（`$HOME` / `$DSH_HOME` / `$PORT` 均为占位符，按当次探测结果填）：

```sh
export DSH_HOME=<隔离 home>
export PATH="$HOME/.nvm/versions/node/v24.22.3/bin:$PATH"
N=$HOME/.nvm/versions/node/v24.22.3/bin/node
B=$HOME/.dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js
$N $B --profile web --no-open --host 127.0.0.1 --port $PORT > $DSH_HOME/instance.log 2> $DSH_HOME/instance.err &

# 换 cookie：启动 token 只用来换 cookie，之后所有 /api 请求带 cookie
TOK=$(grep -o 'http://127.0.0.1:[0-9]*/?token=[A-Za-z0-9_-]*' "$DSH_HOME/instance.log" | tail -1 | sed 's/.*token=//')
curl -s -c "$DSH_HOME/c.txt" -o /dev/null "http://127.0.0.1:$PORT/?token=$TOK"
COOKIE=$(python3 -c '
import sys
lines=[l for l in open(sys.argv[1]).read().splitlines()[3:] if l.strip() and l.startswith("#HttpOnly")]
print("; ".join(l.split(chr(9))[5]+"="+l.split(chr(9))[6] for l in lines))
' "$DSH_HOME/c.txt")

$N scripts/spike-workflow.mjs \
  --port $PORT \
  --ingest-token "$FLOWBOARD_INGEST_TOKEN" \
  --workspace "$DSH_HOME/workspace" \
  --cookie "$COOKIE"
```

`did not activate=0`；`--dump-config` exit=0、stderr 空。

---

## 前提 ① 无 initiator boundary 的插件上下文能 `start({parent})`，且 `ctx.agents.get(sessionId)` 能取到 webhook 创建的 live Agent

**前提**：`workflowEngine.start({script,meta,parent})` 在插件的 agentless
Cordis 上下文里可用；`webhookRuntime.dispatch` 创建的原生会话，其
`sessionId` 能被 `ctx.agents.get(sessionId)` 解析成 live Agent 作为 `parent`。

**实测命令**

```sh
curl -s -X POST http://127.0.0.1:$PORT/flowboard/ingest \
  -H 'content-type: application/json' -H "x-flowboard-token: $FLOWBOARD_INGEST_TOKEN" \
  -d '{"kind":"review-requested","source":"local-script","deliveryId":"p6-spike-1","subject":{"kind":"ticket","id":"P6-1"},"title":"P6 spike","prompt":"Do nothing.","workspacePath":"<隔离 home>/workspace","workflow":"review-loop"}'

curl -s http://127.0.0.1:$PORT/p6-spike/diag
curl -s http://127.0.0.1:$PORT/p6-spike/agents
curl -s -X POST http://127.0.0.1:$PORT/p6-spike/start \
  -H 'content-type: application/json' \
  -d '{"sessionId":"<上一步的 webhook-…>","meta":{"name":"p6-min","description":"minimal"},"script":"log(\"hello\"); return { ok: true };"}'
curl -s -X POST http://127.0.0.1:$PORT/p6-spike/result -H 'content-type: application/json' -d '{"runId":"<start 的 runId>"}'
```

**实测输出**

```
diag.engineFound: PtcWorkflowEngine
diag.got.workflowEngine: null
diag.got.agents: AgentRegistry
diag.initiator: null
directProp: ERR Error: cannot get property "workflowEngine" without inject
health: {"ok":true,"hasWorkflowEngine":false,"hasAgents":true}
ingest.status: 202
ingest.outcome: {"status":"started","flowId":"fb-efccd8bf3c5b4008","step":"review"}
agents.count: 10
nativeSessionId: webhook-b0340cc6-fe6f-422e-b8b3-96d4fe3acbd4
start: {"ok":true,"runId":"de949bd1-d299-4832-a67e-d7e56f90e228","meta":{"name":"p6-min","description":"minimal"},"engine":"PtcWorkflowEngine"}
min.result: {"value":{"ok":true},"stopReason":"completed","agentsStarted":0}
```

`ctx.agents.get(sessionId)` 返回了 live Agent（`agents.get(...) === undefined`
时探针会回 `no live parent`；实际返回 `start ok`）。`currentInitiator()`
为 `null`，证明调用发生在**无 initiator boundary** 的插件上下文里；
`workflow/end` 事件恰好一次且不带 value（宿主契约，已核实）。

**关键限定（必须写进设计）**：`ctx.get('workflowEngine')` 在根插件上下文
**返回 undefined**，`ctx.workflowEngine` 直接读会抛
`cannot get property "workflowEngine" without inject`。原因是宿主把
`workflow-ptc` 放在 `delegation` group 的 `isolate: { workflowEngine: true }`
realm 里，根上下文的 isolate map 看不到这个 symbol。探针通过
`ctx.reflect.store` 里 `PtcWorkflowEngine` 实例才拿到引擎；**产品代码不得
依赖 reflect.store 内部实现**。可用路径只有两条：把消费者插件挂进同一个
isolate realm，或由宿主提供一个 profile-scoped 的桥接服务。P6-4 若采用
`ctx.get('workflowEngine')` 可选访问，必须实测它在目标 profile 里能否解析；
在这个隔离实例上答案是**否**。

**成立与否：部分成立（有重要缺口）。** `start({parent})` 与
`agents.get(sessionId)` 都成立；但 `ctx.get('workflowEngine')` 在根插件
上下文不可用，前提原表述「`ctx.workflowEngine.start({parent})` 可用」若不
加 realm 限定则**不成立**。

---

## 前提 ② 子 agent 权限档是否可继承 read-only

**前提**：`WorkflowStartRequest` 无权限字段，需实测子 agent 会话的
permissions；若子 agent 能继承 `read-only` 才算可控。

**实测命令**

```sh
# 宿主 /api RPC：看 driver 会话与子会话的权限档
curl -s -b "$DSH_HOME/c.txt" -X POST http://127.0.0.1:$PORT/api/session/list \
  -H 'content-type: application/json' \
  -d '{"type":"client-request","rpcId":"p1","method":"session/list","payload":{"args":{"_request":{}}}}'

# 子会话日志里的委托策略事件（zstd 压缩）
zstd -dc "$DSH_HOME/sessions/…/<childId>/session.v4.jsonl.zstd" |
  grep -E '"type":"(permission/preset|sandbox/mode|approval/policy)"'

# 驱动脚本：把 webhook 会话切到 danger-full-access 后起一个 child
$N scripts/spike-workflow.mjs … --cookie "$COOKIE"
```

**实测输出（`session/list` 投影）**

```
webhook-b0340cc6-fe6f-422e-b8b3-96d4fe3acbd4 perm {'currentValue': 'danger-full-access'}
b5289df6-2e15-4b15-8163-2fbc3376ed51     perm {'currentValue': 'danger-full-access'}
webhook-5a82f054-182f-4079-b8d3-d898343235af perm {'currentValue': 'read-only'}
297a7d9e-ac42-43bd-b31d-d4618f5c3985       perm {'currentValue': 'danger-full-access'}
```

**子会话日志（parent 为 `read-only` 的那次）**

```
{"type":"sandbox/mode","seq":2,"data":{"mode":"danger-full-access","source":"delegation"}}
{"type":"approval/policy","seq":3,"data":{"policy":"never","source":"delegation"}}
{"type":"permission/preset","seq":4,"data":{"preset":"danger-full-access"}}
```

**父会话日志（webhookRuntime 建会话时按 `permission_preset=read-only` 切档）**

```
{"type":"permission/preset","seq":0,"data":{"preset":"danger-full-access"}}
{"type":"sandbox/mode","seq":1,"data":{"mode":"danger-full-access"}}
{"type":"approval/policy","seq":2,"data":{"policy":"never"}}
{"type":"permission/preset","seq":3,"data":{"preset":"read-only"}}
{"type":"sandbox/mode","seq":4,"data":{"mode":"read-only"}}
{"type":"approval/policy","seq":5,"data":{"policy":"ask"}}
```

宿主源码契约（`@deepseek-ai/dsh-subagent/src/child-agent.ts` 的
`captureDelegatedPolicyOverrides` / `appendDelegatedPolicyOverrides`）说明：
子会话只继承**父会话显式的 sandbox-mode override**（`source: 'delegation'`）
与钉死的 `approval: never`；`permissionPreset` 只在父为 `auto` 或
`danger-full-access` 时继承，`read-only` / `workspace-write` **不继承**。
子会话会补一条 `permission/preset: read-only`（由 agent-preset 装配写入），
但 `sandboxMode` 投影仍是 `danger-full-access`，`permissions.currentValue`
在不同 preset 配置下分别观测到 `read-only` 与 `danger-full-access`，**不一致且
可由父的显式 override 决定**。

**成立与否：不成立（作为「可控继承 read-only」的前提）。** 没有请求级权限
字段；子 agent 权限档由父会话的委派快照派生，且 `WorkflowStartRequest`
完全无法传权限。实测显示子 agent 拿到的是父的显式 sandbox override
（可为 `danger-full-access`）+ `approval: never`，不是稳定的 `read-only`。
顾问原话「子 agent 权限不可控则 P6 整体否决」正命中这一条。

---

## 前提 ③ `run.cancel()` → `run.result` settle 的时延上界

**前提**：存在一个可依赖的毫秒级上界，超时 sweep 才能「先 cancel 再落
canceled」。

**实测命令**：`scripts/spike-workflow.mjs` 对一条持续起子 agent 的
`while(true)` 脚本，起 2 秒后 `POST /p6-spike/cancel`；探针在
`run.result.then()` 上打 `Date.now()`，与 `cancel()` 前一刻的时间戳相减。

```sh
$N scripts/spike-workflow.mjs --port $PORT --ingest-token "$FLOWBOARD_INGEST_TOKEN" --workspace "$DSH_HOME/workspace" --cookie "$COOKIE"
```

**实测输出（5 次连续运行，毫秒）**

```
cancel.0.wallMs: 126   cancel.0.settleMs: 101  result: {"value":null,"stopReason":"cancelled","error":"workflow run cancelled: spike cancel","agentsStarted":3}
cancel.1.wallMs: 82    cancel.1.settleMs: 60   result: {"value":null,"stopReason":"cancelled","error":"workflow run cancelled: spike cancel","agentsStarted":2}
cancel.2.wallMs: 79    cancel.2.settleMs: 53   result: {"value":null,"stopReason":"cancelled","error":"workflow run cancelled: spike cancel","agentsStarted":1}
cancel.3.wallMs: 70    cancel.3.settleMs: 48   result: {"value":null,"stopReason":"cancelled","error":"workflow run cancelled: spike cancel","agentsStarted":2}
cancel.4.wallMs: 79    cancel.4.settleMs: 55   result: {"value":null,"stopReason":"cancelled","error":"workflow run cancelled: spike cancel","agentsStarted":2}
```

另一次独立批测（5 次，2 秒冷却）：`46 / 45 / 58 / 47 / 57 ms`，
wall `70 / 68 / 80 / 70 / 79 ms`。空跑（脚本已结束）为 `0 ms`，
`stopReason: 'completed'`；`cancel()` 在 `result` 已 settle 后是 no-op。

**上界**：在这台隔离主机上，`stopReason: 'cancelled'` 的
`cancelToSettleMs` 观测范围 **0–101 ms**，HTTP 端到端 wall **0–126 ms**。
宿主文档明确「PTC 引擎没有整体 elapsed deadline；disposal waits for process
and child cleanup under their provider contracts, without an independent
workflow cleanup deadline」——**没有硬上界**，只能给出这台机器的实测
软上界（约 100 ms）。子 agent 自身的模型回合会因为 `MISSING_CREDENTIAL`
立即结束；若模型可用且回合很长，清理时间由 provider 决定，不受此值约束。

`run.result` 的 `stopReason` / `errorCode` / `agentsStarted` 原文见上：
`cancelled` 没有 `errorCode`（`CANCELLED` 是消费者工具层的
`WorkflowError` 码，不是 `WorkflowResult.errorCode`），`error` 为
`workflow run cancelled: spike cancel`；`error` 型运行结果（沙箱不可用时）
同样无 `errorCode`，只有 `error` 字符串；`completed` 型为
`{"value":{"ok":true},"stopReason":"completed","agentsStarted":0}`。

**成立与否：成立（仅作为本机实测软上界）。** 从 `cancel()` 到
`run.result` settle 是本机的百毫秒级，可用一个保守的超时预算；但**不能**
声称宿主保证一个硬上界，设计必须靠 `await run.result` 而不是 sleep。

---

## 前提 ④ 子 agent 调 `flowboard_report` 确实返回 `flowboard/unbound-session`

**前提**：workflow 子会话不是 flowboard 步骤会话，回执工具必须拒绝它，
避免「driver 会话误调 flowboard_report 影响流程」。

**实测命令**：探针在 `workflow/agent-start` 事件（宿主契约：in-process
provider 发布后 `ctx.agents.get(info.childId)` 可解析）里取 live child
Agent，用 `ctx.tools.get('flowboard_report', child).execute(...)` 直接调工具，
再 `GET /p6-spike/report`。

```sh
curl -s http://127.0.0.1:$PORT/p6-spike/report
```

**实测输出（节选，共 12 个子会话全部同形）**

```
{"ok":true,"reports":{
  "b5289df6-2e15-4b15-8163-2fbc3376ed51":{"toolFound":true,
    "value":{"ok":false,"code":"flowboard/unbound-session",
             "reason":"no flowboard run token is present in this step prompt."}},
  "0749f92c-b6d0-47ba-afaf-244e359c8674":{"toolFound":true,
    "value":{"ok":false,"code":"flowboard/unbound-session",
             "reason":"no flowboard run token is present in this step prompt."}}
}}
```

驱动会话的提示词尾部确有 `flowboard-run: <token>`；子会话日志里
`flowboard-run:` 零命中。`pendingRuns[token]` 的 `sessionId` 仍是
webhook 创建的 driver 会话，未被子会话改写。

**成立与否：成立。** 子 agent 能看见 `flowboard_report` 工具，但调用必得
`flowboard/unbound-session`；令牌绑定把回执限制在 driver 会话内。

---

## 总结论

| # | 前提 | 结论 |
| --- | --- | --- |
| ① | agentless 插件上下文 `start({parent})` + `agents.get(sessionId)` | **部分成立**：两者都可用；但 `ctx.get('workflowEngine')` 在根插件上下文返回 undefined（isolate realm），需 realm 桥接 |
| ② | 子 agent 权限档可继承 / 可控为 `read-only` | **不成立**：无请求级权限字段；子会话继承父的显式 sandbox override 与钉死的 `approval: never`，实测拿到 `danger-full-access` |
| ③ | `cancel()` → `run.result` settle 有时延上界 | **成立（软上界）**：实测 0–101 ms，HTTP wall 0–126 ms；宿主无硬 deadline |
| ④ | 子 agent 调 `flowboard_report` 返回 unbound-session | **成立**：12/12 子会话返回 `flowboard/unbound-session` |

**4 条并非全部成立。** 按顾问的裁决规则「任一不成立（尤其取不到 live Agent
或子 agent 权限不可控）则 P6 整体否决」，**② 不成立即应否决 P6 整体**；
① 的 isolate realm 缺口是第二处必须解决的结构性问题。若仍要推进，
必须先把「子 agent 权限可控」和「workflowEngine 在插件上下文可达」做成
新的可证伪前提并重新实测，而不是在 `WorkflowStartRequest` 上找权限字段。

## 收工清理

```sh
kill <隔离实例 PID>
rm -rf "$DSH_HOME" <隔离 /tmp 测试目录>
ps -p 2555949 -o pid,lstart,etime --no-headers   # 与开工一致
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:60159/   # 401，正常
```
