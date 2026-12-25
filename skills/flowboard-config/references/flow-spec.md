# FlowSpec 与覆盖速查

一份完整工作流定义是**数据**，不是程序：只有 `entry` + `steps` 这张跳转表，
没有表达式、脚本和求值器。字段集封闭，十条规则全跑。

## 封闭字段集（顶层 3 + 步骤 10）

顶层：`name`、`entry`、`steps`。
步骤：`prompt`、`prompt_file`、`on_pass`、`on_fail`、`max_runs`、`once`、
`timeout`、`agent_preset`、`permission_preset`、`workspace_path`。
未知字段拒绝；`resolvedPromptFile` 是派生值，不可写。

## 十条规则

| # | 规则 |
| --- | --- |
| 1 | `name` 匹配 `^[a-z0-9][a-z0-9-]*$`，与落盘文件名一致 |
| 2 | `steps` 是非空对象，`entry` 必须是其中已有的步骤名 |
| 3 | 所有跳转目标只能是已有步骤名或 `done` |
| 4 | 跳转链必须抵达 `done` 或进入有界环：**回环上至少一步 `max_runs > 1`** |
| 5 | `max_runs` ≥1 正整数、`once` 布尔；缺省 `1` / `false` |
| 6 | `timeout` 匹配 `^\d+(ms\|s\|m\|h)$` 且为正时长；缺省 `30m` |
| 7 | `prompt` / `prompt_file` 恰好一个；后者相对流程目录、禁绝对路径与 `..`、存在可读非空 |
| 8 | `on_fail` 为字符串或非空归因映射；归因封闭四值 `product` / `test` / `environment` / `unknown` |
| 9 | 步骤名匹配 `^[a-z0-9][a-z0-9_-]*$` |
| 10 | 未知字段拒绝（顶层 3、步骤 10），派生字段不可写 |

`create_workflow` / `replace_workflow` 的 `definition`、`set_workflow_override` 的
合成结果都过这十条；任一条不过就整条拒绝，其余流程照常。

## 三条通道

| 通道 | 位置 | 能力 | 工具动作 |
| --- | --- | --- | --- |
| 随包系统流程 | 安装包内 `flows/`，只读 | 完整 FlowSpec | `list_workflows` 查看 |
| 用户覆盖 | `$DSH_HOME/config/flowboard/user-flows/<name>.json` | 只改已有流程的差异字段 | `get_workflow_override` / `set_workflow_override` |
| 用户自建完整流程 | `$DSH_HOME/config/flowboard/flows/<name>.json` | 完整 FlowSpec，十条规则全跑 | `create_workflow` / `replace_workflow` / `delete_workflow` |

加载顺序固定 **system → custom → user-overrides**。覆盖的顶层字段只有
`name` / `entry` / `steps`，`steps` 里只能出现**已存在的步骤**，不能新增步骤或改流程名。
自建流程与系统流程同名时系统定义优先（`flowboard/conflict`），必须换名字；
自建流程不参与覆盖基线，要改就改完整定义。

**过渡期说明**：自建通道落地之前，用户**只能定制三条已有流程**（覆盖差异字段），
点 UI 新建流程很麻烦；现在 custom 通道已落地，**现可 `create_workflow` 新建流程**，
能直接跟 AI 对话把流程建出来。

## 一份最小合法定义

```json
{
  "name": "chat-flow",
  "entry": "check",
  "steps": {
    "check": {
      "prompt": "检查改动并调用 flowboard_report 提交结论",
      "on_pass": "done",
      "on_fail": { "product": "check", "environment": "done" },
      "max_runs": 2
    }
  }
}
```

`create_workflow` 时 `name` 参数与 `definition.name` 必须一致；`replace_workflow` 要求
该名字已存在，`delete_workflow` 要先列后删并 `confirm: true`。
调用 `create_workflow` 后用 `list_workflows` 验证 `origin` / `entry` / `steps` 与加载状态。

## 失败归因与回执

步骤结论只认结构化回执 `flowboard_report`（`verdict` / `failure_kind` / `summary` /
`failed_cases` / `ref`）；`failure_kind` 用四值词表。漏交回执转人工，
不从自然语言反推，也不追问补交。
