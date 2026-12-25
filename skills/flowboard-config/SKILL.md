---
name: flowboard-config
description: 用对话配置 flowboard：接入来源、新建工作流、定制流程，并查看运行中流程和事件，全部经 flowboard_config 工具完成，替代点 UI 表单。Use when 用户要配置流程、接入来源、新建工作流、改来源、改工作流、查流程状态，或提到 flowboard / flowboard_config。
provider: flowboard
---

# flowboard-config

把「跟 AI 对话配置流程」落到唯一入口：`flowboard_config` 工具。15 个动作覆盖查、写、验证；
写完即热生效。不点 UI 表单、不手写配置文件、不新增 HTTP 调用，也不把凭据值带进对话。

详见 [config-tool.md](references/config-tool.md)（动作/返回/错误码速查）与
[flow-spec.md](references/flow-spec.md)（封闭字段集与十条规则的展开说明）。

## 铁律

1. **先查后写。** 动手前先 `list_source_kinds` 和 `list_workflows`，再按需要
   `list_sources`、`get_workflow_override`。来源的 kind 与字段表、已生效的工作流名一律
   **以运行时返回为准**；不凭记忆拼字段名，也不硬编码某个 kind 的字段表。
2. **一次一个动作。** 每次调用只读一个 `action`，读完信封再决定下一步。
3. **凭据只写变量名。** `tokenEnv` 与 `tokenHeader.env` 只写环境变量的名字，不写值；
   `tokenHeader` 形状为 `{name, env}`。凭据形状字段里出现字面量会被直接拒绝，
   `url` 里也不许带凭据。回答里不回显任何凭据值。
4. **破坏性动作先确认。** `remove_source` / `delete_workflow` 先向人说明要删什么、取得同意，
   同一会话里先做 `list_sources` / `list_workflows`，再带 `confirm: true` 执行；
   这份确认消费一次，第二次删除要重新列。
5. **步骤会话不改配置。** 带 `flowboard-run:` 标记的流程步骤会话里一切写动作被拒
   （`flowboard/step-session`）；改配置要在普通对话里做。
6. **过渡期明说。** 自建流程通道落地之前，**只能定制三条已有流程**：用
   `set_workflow_override` 改差异字段，不能新增步骤、不能改名。现在 custom 通道已落地，
   **现可 `create_workflow` 新建流程**；与随包系统流程同名仍会被 `flowboard/conflict` 拒绝，
   需要换名字，改系统流程仍走覆盖通道。

## 工具契约（速查）

- 参数：`action`（必填，封闭枚举）+ 可选 `id` / `name` / `source` / `definition` /
  `override` / `enabled` / `confirm` / `limit` / `flowId`。**未知参数会被拒绝**。
- 成功 `{ "ok": true, "data": … }`；失败 `{ "ok": false, "error": { "code": "…", "message": "…" } }`。
  校验类失败还可能带顶层 `path`，指明出错字段。错误码形如 `flowboard/invalid-definition`。
- 列表答案带 `action` / `items` / `total` / `truncated`，最多 100 条；`list_events` 最多 50 条。

| 读（6） | 写（9） |
| --- | --- |
| `list_source_kinds` | `create_source` |
| `list_sources` | `update_source` |
| `list_workflows` | `remove_source` |
| `get_workflow_override` | `toggle_source` |
| `list_flows` | `test_source` |
| `list_events` | `set_workflow_override` |
| — | `create_workflow` |
| — | `replace_workflow` |
| — | `delete_workflow` |

没有 `trigger` / `retry`：开会话、重跑步骤属于运行态，不在配置面。

## 必填项清单

| 要做的事 | 必填参数 | 必填定义字段 |
| --- | --- | --- |
| `create_source` | `action`, `source`（对象） | `id`、`kind`；其余按 `list_source_kinds` 返回的 `items[].fields` 填空（**以运行时返回为准**） |
| `update_source` | `action`, `id`, `source` | 整份定义重新给，`id` / `kind` 不可改 |
| `remove_source` | `action`, `id`, `confirm: true` | — |
| `toggle_source` | `action`, `id`, `enabled`（布尔） | — |
| `test_source` | `action`, `id` | — |
| `set_workflow_override` | `action`, `name`, `override`（对象） | 顶层仅 `name` / `entry` / `steps`；只写差异字段 |
| `create_workflow` / `replace_workflow` | `action`, `name`, `definition`（对象） | `name`、`entry`、`steps`；`definition.name` 须与 `name` 一致 |
| `delete_workflow` | `action`, `name`, `confirm: true` | — |
| `get_workflow_override` | `action`, `name` | — |
| `list_events`（按流程筛） | `action`，可选 `flowId` | — |

完整工作流定义里，**每个步骤**还必填 `on_pass`，以及 `prompt` / `prompt_file` 恰好一个。

## 封闭字段集全表（FlowSpec）

顶层 **3** 个（`FLOW_FIELDS`）：

| 字段 | 必填 | 含义 |
| --- | --- | --- |
| `name` | 是 | 流程名，`^[a-z0-9][a-z0-9-]*$`，与文件名一致 |
| `entry` | 是 | 入口步骤名，必须是 `steps` 里已有的键 |
| `steps` | 是 | 非空对象：步骤名 → 步骤定义 |

步骤 **10** 个（`STEP_FIELDS`）：

| 字段 | 必填 | 含义 / 缺省 |
| --- | --- | --- |
| `prompt` | 二选一 | 内联提示词正文 |
| `prompt_file` | 二选一 | 相对流程目录的提示词文件 |
| `on_pass` | 是 | 通过后跳转：步骤名或 `done` |
| `on_fail` | 否 | 失败后跳转：步骤名/`done` 字符串，或归因映射对象 |
| `max_runs` | 否 | ≥1 正整数，缺省 `1` |
| `once` | 否 | 布尔，缺省 `false` |
| `timeout` | 否 | `^\d+(ms\|s\|m\|h)$` 的正时长，缺省 `30m` |
| `agent_preset` | 否 | 该步的智能体预设 |
| `permission_preset` | 否 | 该步的权限档位 |
| `workspace_path` | 否 | 该步工作目录（绝对路径）或 `null` |

**未知字段拒绝**：顶层与步骤都是封闭集，表外字段是错误而不是被忽略；派生字段
（如 `resolvedPromptFile`）不可写。覆盖通道顶层同这 3 个字段，但只能改已有步骤的
差异字段，不能新增步骤或改流程名。

## 十条规则要点

1. `name` 匹配 `^[a-z0-9][a-z0-9-]*$`，且与落盘文件名一致。
2. `steps` 是非空对象；`entry` 必须是其中的步骤名。
3. `on_pass` / `on_fail` 的所有目标只能是已有步骤名或终态 `done`。
4. `entry` 沿跳转链必须抵达 `done` 或进入**有界环**：**回环上至少一步 `max_runs > 1`**；
   环上所有步骤都是 1（缺省值）即无界环，拒绝加载。
5. `max_runs` 为 ≥1 正整数、`once` 为布尔，缺省分别 `1` / `false`。
6. `timeout` 匹配 `^\d+(ms|s|m|h)$` 且为正时长，缺省 `30m`。
7. `prompt` / `prompt_file` **恰好一个**；后者相对流程目录，禁绝对路径与 `..` 穿越，
   文件须存在、可读、非空，符号链接也不得逃出目录。
8. `on_fail` 为字符串或按归因映射的对象（不能为空）；**归因封闭四值**
   `product` / `test` / `environment` / `unknown`，词表外拒绝。
9. 步骤名匹配 `^[a-z0-9][a-z0-9_-]*$`。
10. **未知字段拒绝**：顶层仅上述 3 个、步骤仅上述 10 个，派生字段不可写。

`create_workflow` / `replace_workflow` 与 `set_workflow_override` 的定义都走这十条规则；
叠加覆盖后还会整条重新校验，不通过就拒绝，其余流程照常工作。

## 工作流（怎么做）

1. **摸底**：`list_source_kinds` + `list_workflows`（+ `list_sources` /
   `get_workflow_override`），据此确定可用 kind、字段表、已有流程名与覆盖现状。
2. **问清必填**：按上表向用户逐项确认。用户给不出具体字段时，用 `list_source_kinds`
   返回的 `fields` 与 `clientFields` 提供候选项；凭据只接受变量名。
3. **写一次、验一步**：每个动作后立刻读 `ok`；成功再用对应的读动作验证生效状态
   （`list_sources` / `list_workflows` / `get_workflow_override`），并核对
   `data` 里的 `id` / `name` / `enabled` / `entry` / `steps` / `removed` 等字段。
   来源可用 `test_source` 做只读探针，探针不产出事件。
4. **首次轮询只建基线**：`condition` 用 `changed` 时，第一次轮询只建立基线、不产出事件；
   基线持久化，重启不会把旧条目重报一遍。别把「刚配好没事件」当失败，也别重复建来源。
5. **失败回报格式**：失败就停下，别自动重试同类写法；按下列格式原样回报，再给出修正方案：

   ```
   动作 = <action>
   错误码 = <error.code>
   原因 = <error.message>
   位置 = <path>            （有则写）
   已验证 = <最近一次读动作看到的状态>
   ```

   `flowboard/confirm-required`：先列后删并带 `confirm: true`；
   `flowboard/invalid-definition` / `flowboard/invalid-override`：按 `path` 和 `message` 改字段；
   `flowboard/conflict`：换 `id` / `name`；`flowboard/not-implemented`：说明该能力当前构建没有，
   不要伪造动作；`flowboard/step-session`：换普通对话。
6. **收尾**：把「新建/改了什么、验证结果、下一步」用一句话总结，凭据值不出现在任何输出里。
