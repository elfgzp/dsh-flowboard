# 对话式配置面：一个工具，而不是一套新端点

## 状态

已接受

## 背景

用户原话逐字：「然后这个咱们的流程插件 最好是提供一个skills 来配置流程 说实话点ui新建的模式
太麻烦了 我希望我能直接跟ai对话来创建流程」。

在此之前，配置只有两条路，两条都不适合「跟 AI 对话」：

| 路径 | 事实 | 为什么不行 |
| --- | --- | --- |
| 面板 `/flowboard/api/*` | `auth: 'required'`，`handleApi` 内再过一次 `connection.admit()`，宿主还要求 `host-authentication-token` cookie | Agent 跑在宿主进程里，**不带浏览器 cookie**；把 cookie 交给模型、或为工具单独造一套 HTTP 鉴权，都是把凭据塞进会话 |
| 手写 `sources.json` | 调度器只暴露 `refresh()`，没有文件 watcher；`readDefinitions()` 只在显式 refresh 时读盘 | 手写文件**不热生效**，必须重启或手动刷新，等于把「对话配置」变成「对话 + 一次运维动作」 |

同时，来源写接口此前**没有 owner 栅栏**：`isOwnerPeer` 只用在 `PUT /workflows/:name/override`
与 `POST /flows/:id/retry`。一个被 `admit()` 接纳但不是 owner 的 Peer 可以创建、修改、
删除来源，也能触发使用来源凭据的只读探针。这与「谁能改什么在跑」的既有裁决不一致。

[ADR 0009](0009-user-authored-flows.md) 已经给出 `$DSH_HOME/config/flowboard/flows/`
第三条通道（完整 FlowSpec）与 `createFlowSpecStore`，但 `index.js` 的初次
`loadFlows` 与 `reloadFlows` 都还没接 `customDir`，端口也没装配，因此通道接了却用不上。

## 决策

### 1. 一个 `flowboard_config` 工具，动作枚举，不加 HTTP 端点

在 `ctx.tools` 上再注册一个工具（与 `flowboard_report` 并列），`src/lib/config-tool.js`：

- **读**：`list_source_kinds` / `list_sources` / `list_workflows` /
  `get_workflow_override` / `list_flows` / `list_events`
- **写**：`create_source` / `update_source` / `remove_source` / `toggle_source` /
  `test_source` / `set_workflow_override` / `create_workflow` /
  `replace_workflow` / `delete_workflow`
- **不做** `trigger` / `retry`：那两个动作会开原生会话、重跑步骤，属于运行态而非配置态。

输出统一 `{ok:true,data}` / `{ok:false,error:{code,message}}`，与面板 API 同一信封。
工具在**宿主进程内**直接调用同一套 `validateSourceDef` / `applyFlowOverride` /
`validateFlowSpec` / `notifyingSourcesConfig` / `reloadFlows`，以及 `routes.js` 导出的
视图与脱敏辅助函数；工具层不重写任何校验规则，也不认识具体来源 kind（字段表以
`sourceKindRegistry.snapshot()` 为唯一真源）。

写完即热生效：来源写走 `notifyingSourcesConfig.update()` → `scheduler.refresh()`；
override 与自建流程写走端口的原子替换 → `reloadFlows()`。两者都不需要重启。

### 2. 三道闸

1. **步骤会话不得改配置。** 用 `src/lib/bindings.js` 的 `parseRunToken` 读
   `execution.agent.session.deriveMessages()`；含 `flowboard-run: <token>` 的会话拒绝
   一切写，返回 `flowboard/step-session`。持有回执凭据的 Agent 不能同时改「跑什么」。
2. **破坏性动作先列后删。** `remove_source` / `delete_workflow` 需要
   `confirm: true`，且同一会话里先做过 `list_sources` / `list_workflows`；确认消费掉，
   再删要重新列。
3. **绝不接受字面凭据。** 定义原样交给 `validateSourceDef`，工具不解包、不补默认值、
   不绕过校验；答案最后再过一次 `scrubSecretValues` 全局脱敏。

输出有界：列表最多 100 条并带 `total` / `truncated`，事件最多 50 条且只投影闭合的
标量字段（不回显 prompt 正文、标题或凭据值），探针预览沿用面板的 2 条 × 500 字符上限。

### 3. 来源写接口补 owner 栅栏

`POST /sources`、`/sources/:id/update`、`/sources/:id/remove`、
`/sources/:id/toggle`、`/sources/:id/test` 一律先过 `isOwnerPeer(peer)`：非 owner
（含 `admit()` 未给出 Peer 的旧拼写）返回 **403**，owner 保持原有行为（面板不受影响）。
探针虽然不写账本，但会用来源凭据访问外部，因此与写动作同栅栏。

### 4. 技能 provider 手写、运行时注入、缺文件降级

`src/lib/skill.js` 手写 `{name,list(),get()}` provider（形状照
`@deepseek-ai/dsh-skill-badge`），`rank` 直接写 `600`（宿主 `BUNDLED_SKILL_RANK`），
`provider` 字段等于 provider 名 `flowboard`，skill 名 `flowboard-config` 匹配
`^[a-z0-9]+(?:-[a-z0-9]+)*$`，`runtime` 是保留名故不采用。

**禁止把 `skills` 加进 `index.js` 顶层 `inject`**：它是可选宿主服务，用
`ctx.inject(['skills'], …)` 运行时注入，服务缺席时插件照常激活。
`skills/flowboard-config/SKILL.md` 由后续卡交付；在此之前 provider 只 warn 一次、
`list()` 返回空目录，**不得让插件不激活**。

### 5. 补上 C1 遗留接线

`index.js` 的初次 `loadFlows` 与 `reloadFlows` 都带
`customDir: paths.customFlowsDir`（可由 `resolveConfig` 的 `customFlowsDir` 覆盖）；
仿 `flowOverrides` 建 `createFlowSpecStore(customFlowsDir)` 并传给工具层。
`system → custom → user-overrides` 的加载顺序与 override 不变式逐字保留。

## 为什么不新增 HTTP endpoint

- **鉴权面不能为工具改。** 面板 API 的围栏是「宿主 `auth: 'required'` + 路由内
  `connection.admit()` + cookie」。为 Agent 新增写类端点，等于要么放宽这套围栏，要么
  再造一套 token 传递链；两条都把凭据引入模型可见的会话历史，扩大攻击面。
- **Agent 本来就在宿主进程内。** 工具通过 `ctx.tools.register` 直接调用同一批校验器、
  端口与刷新钩子，没有 HTTP 往返、没有 cookie、没有新的 auth 声明，也没有新的
  路由注册；`API_ENDPOINTS` / `SOURCE_ENDPOINTS` 表一行未增。
- **热生效不需要端点。** 调度器没有 watcher，端点本身也不解决热生效；工具走
  `notifyingSourcesConfig` 与 `reloadFlows` 是同一进程内的直接调用，写完即生效。
- **`trigger` / `retry` 不进动作集**，避免把「开会话/重跑步骤」从已有的 owner-only
  端点悄悄复制到工具面。

## 为什么不手写 JSON

- **手写 `sources.json` 不热生效**：`scheduler` 只在 `refresh()` 里
  `readDefinitions()`，文件变化没有 watcher；手写完调度器仍跑旧定义，用户会以为配置
  生效了而实际没有。
- **手写会绕开唯一真源**：来源字段表、适配器归一化器、字面凭据拒绝、封闭字段集、
  `FlowSpec` 十条规则、文件名与 `name` 一致、`prompt_file` 边界，这些都在校验器里；
  直接写文件等于在工具层重写（或丢弃）整套规则，两份规则必然漂移。
- **手写会回显凭据**：探针预览、错误消息、审计记录都可能引用环境变量的值；工具复用
  `toSourceView` / `toProbeView` / `scrubSecretValues`，手写 JSON 没有任何脱敏层。
- **手写没有闸门**：步骤会话、确认、must-list-first 三道闸都活在工具调用链上，
  文件写入绕不过，也无从审计「谁让 AI 改的」。

## 代价与边界

- 工具与面板共用 `routes.js` 导出的视图/校验辅助函数，因此该文件多了一批
  `export`；这些导出是 core 内部接缝，不是公开 SDK（`./sdk` 未改）。
- 工具的 `flowboard/*` 错误码是新契约，技能正文必须与之对齐；技能内容卡
  （`skills/flowboard-config/SKILL.md`）交付前 provider 只贡献空目录。
- `test_source` 归在写动作集，因为它使用来源凭据访问外部；步骤会话同样不得调用。
- 来源写接口现在要求 owner Peer：共享查看者仍可正常读面板，但不能再改来源配置。
- `customFlowsDir` 是可配置项；未配置时用 `paths.customFlowsDir`，与
  `userFlowsDir` 同一套 home 推导。

## 可证伪条件

- 若 `create_source` 后 `scheduler.getEntry(id)` 仍为空，或 override / 自建流程写入后
  `reloadFlows()` 不生效，则「写完即热生效」不成立。
- 若带 `flowboard-run:` 的会话能成功执行任一写动作，步骤会话闸门不成立。
- 若任一来源写端点在非 owner Peer 下返回 200，或 owner 下返回 403，owner 栅栏不成立。
- 若任何动作的返回值里出现凭据值、prompt 正文，或返回无界列表，输出有界结论不成立。
- 若 `API_ENDPOINTS` / `SOURCE_ENDPOINTS` 新增了写类端点，或 `index.js` 顶层
  `inject` 出现 `skills`，则本决策的边界不成立。

## 相关

- [ADR 0005](0005-detection-sources.md)：检测来源抽象与凭据只经环境变量名引用
- [ADR 0007](0007-source-kind-registry.md)：字段表唯一真源 = 适配器注册表
- [ADR 0009](0009-user-authored-flows.md)：用户自建完整流程的第三条通道
- [CONTEXT.md](../CONTEXT.md)：术语表
