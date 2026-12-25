# config-tool 速查

`flowboard_config` 是唯一配置入口：一个 `action` 枚举，15 个动作，宿主进程内调用
与面板同一套校验器、端口和刷新钩子。写完即热生效，无需重启；工具不新增 HTTP 调用。

## 返回形状

```
{ "ok": true,  "data": … }
{ "ok": false, "error": { "code": "…", "message": "…" } }
```

校验类失败还可能在顶层带 `path`（出错字段）。错误码一律 `flowboard/<名字>`：

| code | 含义 / 处理 |
| --- | --- |
| `flowboard/invalid-action` | `action` 不在 15 个枚举里 |
| `flowboard/invalid-request` | 参数缺失/形状不对/出现未知参数 |
| `flowboard/step-session` | 步骤会话不得改配置，换普通对话 |
| `flowboard/confirm-required` | 先做对应列表动作并带 `confirm: true` |
| `flowboard/not-found` | `id` / `name` 不存在，先读列表 |
| `flowboard/invalid-definition` | 来源定义或完整工作流定义不合法，看 `path` 与 `message` |
| `flowboard/invalid-override` | 覆盖字段不合法，看 `path` |
| `flowboard/conflict` | 重名、内置来源不可删、与随包流程同名 |
| `flowboard/not-implemented` | 该能力在当前构建不可用（如缺自建流程目录、kind 无探针） |
| `flowboard/internal-error` | 读写/重载内部错误，回报原始 `message` |

列表类成功 `data` 带 `action` / `items` / `total` / `truncated`；`limit` 最多 100，
事件最多 50。写动作各回各的 `data`：`create_source` / `update_source` 回 `source`，
`remove_source` 回 `{id, removed}`，`toggle_source` 回 `{id, enabled}`，
`test_source` 回 `probe`，`set_workflow_override` 回
`{name, override, file, exists, entry, steps}`，`create_workflow` / `replace_workflow`
回 `{name, file, entry, steps}`，`delete_workflow` 回 `{name, removed}`。

答案已脱敏：不回显凭据值、prompt 正文；`list_events` 只投影闭合标量字段。

## 动作参数与验证

| action | 参数 | 写后验证 |
| --- | --- | --- |
| `list_source_kinds` | `limit` | `items[].kind` / `mode` / `label` / `fields` / `clientFields` / `idPrefix` |
| `list_sources` | `limit` | 破坏性动作的「先列」凭据 |
| `list_workflows` | `limit` | 破坏性动作的「先列」凭据 |
| `get_workflow_override` | `name` | `override` / `exists` / `file` |
| `list_flows` | `limit` | 运行中流程记录 |
| `list_events` | `flowId`, `limit` | 最近事件 |
| `create_source` | `source` | `list_sources` |
| `update_source` | `id`, `source` | `list_sources` |
| `remove_source` | `id`, `confirm: true` | `list_sources` |
| `toggle_source` | `id`, `enabled` | `list_sources` |
| `test_source` | `id` | `data.probe`（`ok` / `status` / `error` 等） |
| `set_workflow_override` | `name`, `override` | `list_workflows` + `get_workflow_override` |
| `create_workflow` | `name`, `definition` | `list_workflows` |
| `replace_workflow` | `name`, `definition` | `list_workflows` |
| `delete_workflow` | `name`, `confirm: true` | `list_workflows` |

`source` / `definition` / `override` 必须是对象；`enabled` 必须是布尔；`confirm` 必须是 `true`。
封闭参数集之外的键会被 `flowboard/invalid-request` 拒绝。

## 来源 kind 速查表（以运行时返回为准）

**下列 kind 名、`fields` 与 `clientFields` 只是当前构建的一次快照，
一律以 `list_source_kinds` 的运行时返回为准。** 第三方适配器可注册新 kind，
core 不硬编码字段表。字段表封闭：表外字段会让该来源被禁用并说明原因。

| kind | mode | 关键字段（速查，非真源） |
| --- | --- | --- |
| `manual` | `builtin` | `id`, `kind`, `label`, `enabled` |
| `loopback-webhook` | `builtin` | 同上 |
| `http-poll` | `poll` | `url`, `method`, `headers`, `body`, `tokenEnv`, `tokenHeader`, `intervalMs`, `timeoutMs`, `maxBackoffMs`, `path`, `condition`, `subjectKind`, `subjectIdPath`, `titlePath`, `dedupeKeyPath`, `promptTemplate`, `workspacePath`, `agentPreset`, `permissionPreset`, `workflow`, `model` |
| `fs-watch` | `watch` | `watch`, `filter`, `debounceMs`, `maxWaitMs`, `maxPending`, `allowBroadWatch`, `subjectKind`, `titleTemplate`, `promptTemplate`, `workspacePath`, `agentPreset`, `permissionPreset`, `workflow` |

接入「什么系统」的正确顺序：读 `list_source_kinds` → 挑一个 `mode` 合适的 kind →
把它这次返回的 `fields` / `clientFields` 当作本次填空的唯一字段表 → 向用户收齐必填项 →
`create_source` → `test_source` → `list_sources`。**不要**从记忆里拼字段名，
也**不要**假设某个系统的 kind 一定存在；缺 kind 时说明该 kind 未注册，需由独立适配器插件提供。

两条内置来源的 `id` / `kind` 不可改、不可删，只有 `label` / `enabled` 可动。

## 凭据与首次轮询

- `tokenEnv` 与 `tokenHeader.env` 只写**环境变量的名字**（`^[A-Z_][A-Z0-9_]*$`），
  不写值；`tokenHeader` 形状为 `{name, env}`。凭据形状字段里出现字面量会被直接拒绝，
  `url` 里也不许带凭据。值只在请求时从环境读取，不进文件、响应与日志。
- `condition` 用 `changed` 时**首次轮询只建基线**，不产出事件；基线落在持久化账本里，
  重启不会把旧条目重报一遍。刚配好没有事件是预期行为。
- 点路径只有 `$.a.b[0].c` 一种形状，没有通配/递归下降/过滤表达式。
- 定义坏了只坏那一个来源，其余来源照常工作。

## 三道闸

1. 步骤会话（带 `flowboard-run:`）不得写配置，读仍可。
2. `remove_source` / `delete_workflow` 需要同一会话里先 `list_sources` / `list_workflows`
   且 `confirm: true`；确认消费一次，再删要重新列。
3. 定义原样交给校验器，工具不解包、不补默认值；答案最后再全局脱敏。

`test_source` 归在写动作集（会用来源凭据访问外部），但它只读、不产出事件。
