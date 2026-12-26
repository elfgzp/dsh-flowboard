# 使用说明

面向**使用者**的操作手册：从装好插件到按来源把事件路由到不同工作流，附真实面板截图与排障对照。
设计取舍与字段契约分别见 [README](../README.md)、[ADR 0002](adr/0002-deterministic-flow-spec.md)、
[ADR 0007](adr/0007-source-kind-registry.md) 与 [技术札记](TECH-NOTES.md)。

> 一次事件 = 一个 DSH 原生会话 + 确定性工作流 + 结构化回执。
> 面板只负责「检测来源 / 工作流 / 运行中 / 事件」的查看与配置，实际执行全部落在 DSH 原生会话列表里。

---

## 1. 安装

### 1.1 前置条件（最容易踩的一步）

本插件的面板挂在 Web 宿主上，因此 **profile 必须已经挂了 `@deepseek-ai/dsh-web-app`**
（或等价地提供了 `webServer` / `web-runtime` / `connection` / `authentication` /
`agentPresets` / `workspaceRegistry` 的 bundle 组合）。只装 `@deepseek-ai/dsh-base` 的干净
profile 上，本插件和 webhook 运行时都会因为等不到注入服务而**整只不激活**：
`--dump-config` 仍然 exit=0 且 stderr 为空，但启动日志出现 `3 entries did not activate`，
HTTP 恒 `000`，面板不出现。把 web-app 追加进 `dsh.profile.bundles` 后
`--dump-config` 的条目数会明显增加（实测 107 → 235），并出现
`webserver` / `web-runtime` / `connection` / `authentication-token`；重启后
`did not activate=0`，HTTP 先用启动 token 换 cookie，之后 401/200 都算服务活着。

一个干净 profile 的 `package.json` 完整示例（放在 `$DSH_HOME/profiles/<profile>/package.json`）：

```json
{
  "name": "dsh-profile-web",
  "private": true,
  "dependencies": {},
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app"
      ]
    }
  }
}
```

`dsh plugin add` 需要 PATH 里有 `pnpm`。只有 corepack 的环境先做一个 shim：

```sh
mkdir -p ~/.local/bin
printf '#!/bin/sh\nexec corepack pnpm "$@"\n' > ~/.local/bin/pnpm
chmod +x ~/.local/bin/pnpm
export PATH="$HOME/.local/bin:$PATH"
```

pnpm 10+ 默认不跑依赖的安装脚本，被拦下时报 `ERR_PNPM_IGNORED_BUILDS`。在 profile 的
`pnpm-workspace.yaml` 里放行需要构建的包：

```yaml
allowBuilds:
  node-pty: true
  koffi: true
  protobufjs: true
  "@deepseek-ai/dsh-subprocess-local": true
```

### 1.2 两步安装 + 一行 patch

`@deepseek-ai/dsh-webhook` **没有 `dsh.bundle` 字段**，装进 profile 后只是普通依赖，
必须补一行 `insert` 才会成为 profile 层并提供 `webhookRuntime`：

```sh
# ① 安装本插件（自带 cordis.patch.yml，自动插入 flowboard 行）
dsh plugin --profile web add dsh-flowboard

# ② 安装 webhook 运行时
dsh plugin --profile web add @deepseek-ai/dsh-webhook@0.3.0-rc.2
```

然后在 profile 的 `cordis.patch.yml` **手动加**：

```yaml
- insert:
    - id: webhook-runtime
      name: '@deepseek-ai/dsh-webhook'
```

最后重启 DSH。启动后用 `--dump-config` 确认 `flowboard` 与 `webhook-runtime` 两个条目都在，
并检查 stderr 里没有 `did not activate`；更完整的三段验证命令见 [技术札记](TECH-NOTES.md)。

### 1.3 模型就绪

模型适配器由 DSH 自己提供（`dsh-llm-pi-ai` 等）；本插件**不注册任何模型 provider**，
只在事件到达时创建原生会话。在「设置 → 模型」配置好 provider 凭据或选择模型；
默认路由读 `DEEPSEEK_API_KEY`。没有可用凭据时会话能建出来，但回合会以
`MISSING_CREDENTIAL` 结束，按设计转人工（`report_missing`）——这是「会话建起来了」
和「模型能跑」两件事，排查时务必分开看。

---

## 2. 面板导览与截图

左侧栏点「流程看板」进入独立入口，顶部四个 Tab：**来源 / 工作流 / 运行中 / 事件**。
第一张截图就是入口、四 Tab 和「来源」Tab 的默认状态：内置 `manual` 与
`loopback-webhook` 两条来源、每条来源的启停/编辑/测试/删除按钮，以及下方「手动触发」表单。

![左侧栏「流程看板」入口与四个 Tab](<images/01-sidebar-entry-and-four-tabs.png>)

「手动触发」是最快的试跑入口：填「主体类型 / 主体标识 / 标题 / 提示词 / 工作目录」，
在「工作流」下拉里选一条流程（留空即「（默认工作流）」），点「触发」即可。
下拉的选项与「工作流」Tab 同源，都来自 `GET /flowboard/api/workflows`。

「事件」Tab 可以按流程 id 过滤，最多显示 200 条、默认自动滚动。一次正常触发会看到
`event.received` → `flow.started`（带 `workflow "…"`）→ `flow.step_started` 的链路；
若回合漏交回执，还会出现 `flow.waiting_human` 与 `错误原因: report_missing`。

![事件 Tab 的审计时间线](<images/06-events-tab.png>)

「运行中」Tab 顶部是「待处理通知」（等待人工的流程，附重试按钮），下面是流程详情：
主体、工作流、当前步骤、轮次、会话、失败归因。「打开会话」按钮直接跳到左侧会话树里的
那条原生会话；会话尚未绑定时按钮禁用并显示「会话待绑定」。

![运行中 Tab 的流程详情与待处理通知](<images/05-running-flow-list.png>)

事件真正落到的原生会话长这样：标题形如 `[flow] <主体> · <步骤> · <流程 id>`，
对话里能看到「收到外部事件 / 已注入上下文」，以及回合结束的原因。

![事件对应的 DSH 原生会话](<images/04-native-session.png>)

---

## 3. 来源配置

### 3.1 在面板里新建 / 编辑来源

「来源」Tab →「新建来源」→ 选「类型」，表单会按该 kind 的**封闭字段表**渲染。
下面的截图是一个由适配器插件注册的第三方 kind 表单（**修复前**的状态）：字段包含凭据
环境变量名、轮询参数、条件字段、工作目录和 `workflow`；当时 `workflow` 还是自由文本框，
部分标签显示的是未翻译的原始 key。现在这两处都已改成下拉与本地化标签（见第 6 节 S2/S6）。

![新建来源表单：第三方 kind 的字段表、workflow 字段与原始标签](<images/07-source-form-workflow-field.png>)

要点：

- **凭据只写环境变量名**（`apiUserEnv` / `tokenEnv` 这类字段），值在请求时才从环境读，
  不进文件、不进响应、不进日志。写成字面量会被直接拒绝。
- **`workspacePath` 之类的路径要换成你自己的绝对路径**；`fs-watch` 的 `watch`
  必须指向一个存在的目录，否则该来源被禁用。
- 「保存后立即生效，不需要重启 DSH」；「测试」按钮是只读探针，会回报
  `total` / `matched` / `status` / `latencyMs` 与预览，不产生事件。
- **来源 `id` 由面板按名称和类型自动生成**：把名称 slug 化后拼上该 kind 的
  `idPrefix`（注册表 `GET /source-kinds` 提供），例如 `<idPrefix>-<名称>`。
  新建表单顶部会提示「标识由来源类型自动生成（…）」；编辑态的 id 只读，不能改。
  直接调 `POST /flowboard/api/sources` 时则要**显式带上 `id`**，
  否则返回 `invalid_request: id must be a non-empty string`。

另一张同类型表单的截图同样记录了修复前的 `workflow` 自由文本框与原始标签，
可与上面的字段表对照；现在这些控件都带稳定 `id`/`name`，`workflow` 已是下拉：

![修复前的 workflow 字段特写](<images/03-source-form.png>)

编辑已保存来源时，字段值回填，工作流下拉会保留当前选中的名字：

![编辑来源：字段回填与 workflow 值](<images/08-edit-source-raw-labels.png>)

### 3.2 配置落盘与规则

来源定义写在 `$DSH_HOME/config/flowboard/sources.json`，面板 CRUD 与该文件等价。
完整字段示例、点路径 `$.a.b[0].c`、`changed` 首次只建基线、只发到精确 origin、
定义坏了只坏那一个来源等约束见 [README 的来源配置章节](../README.md#来源配置)。
第三方 kind 由独立适配器插件通过 `flowboardSources` 注册服务注入（见
[ADR 0007](adr/0007-source-kind-registry.md)）；core 公开仓不含任何特定平台的来源实现，
也不认识具体平台 kind 的名字。

---

## 4. 工作流 Tab 与 workflow 选择

「工作流」Tab 列出当前生效的全部工作流，每条可「展开步骤」看到入口、来源（系统/用户）、
是否启用、步骤数、加载错误，以及每一步的通过后 / 失败后 / 最大轮次 / 超时 /
智能体预设 / 权限预设。截图里 `delivery-pipeline` 已展开，`review-loop` 显示为「来源：用户」，
说明它叠加了用户覆盖。

![工作流 Tab：展开步骤摘要](<images/02-workflows-expanded.png>)

内置三条系统流程：`delivery-pipeline`（analyze → implement → verify）、
`review-loop`（review ⇄ fix）、`verify-loop`（check → …）。

**workflow 下拉**出现在两处，选项都来自 `GET /flowboard/api/workflows`，
因此新增/覆盖的流程会自动出现在两处，不需要改面板：

1. 「来源」Tab 的「手动触发」表单；
2. 「新建来源 / 编辑来源」表单里 `workflow` 字段（包括第三方 kind 注册来的字段表）。

留空 = 「（默认工作流）」；选中的名字会随事件进入 `flow.started` 审计，
并在流程详情里显示为「工作流」。已保存的名字如果后来不再加载，编辑时仍会作为一个
选项保留，避免静默丢值。

### 4.1 按来源路由工作流（示例）

不同来源可以指向不同流程：在每条来源的表单里把 `workflow` 选成不同值即可。
用 `sources.json` 表达的等价写法（`id` 必填，其余字段按该 kind 的字段表填写）：

```json
{
  "version": 1,
  "sources": [
    {
      "id": "story-intake",
      "kind": "<注册的 kind 名>",
      "label": "Story intake",
      "enabled": true,
      "workspacePath": "/absolute/path/to/workspace",
      "workflow": "verify-loop"
    },
    {
      "id": "mr-delivery",
      "kind": "<注册的 kind 名>",
      "label": "MR delivery",
      "enabled": true,
      "workspacePath": "/absolute/path/to/workspace",
      "workflow": "delivery-pipeline"
    }
  ]
}
```

也就是：**需求类来源 → `verify-loop`**（进来先 check），
**合并请求类来源 → `delivery-pipeline`**（analyze → implement → verify）。
实测手动触发时选 `verify-loop` 得到 `step=check`，选 `delivery-pipeline` 得到
`step=analyze`，证明非默认 workflow 确实生效；事件 Tab 的 `flow.started` 会带上
`workflow "<名字>"`。两个具体平台 kind 的名称由各自适配器注册，core 文档不硬编码平台名。

### 4.2 PUT/GET /workflows/:name/override 热重载

用户覆盖允许只改差异字段，不碰系统流程文件；保存后**立即热重载**，无需重启。
覆盖文件落在 `$DSH_HOME/config/flowboard/user-flows/<name>.json`，
允许的顶层字段只有 `name` / `entry` / `steps`，且 `steps` 里只能出现**已存在的步骤**
（不允许新增步骤或改流程名），叠加后的生效定义会重新走一遍全部校验规则。

```sh
BASE=http://127.0.0.1:<port>/flowboard/api
# 带上浏览器登录 cookie；PUT 只有本机 owner 可以执行（否则 403 forbidden）

# 读当前覆盖：从未定制过返回 override: null、exists: false
curl -s -b c.txt "$BASE/workflows/review-loop/override"

# 写差异字段：把 review 步骤的最大轮次从 2 改成 3
curl -s -b c.txt -X PUT "$BASE/workflows/review-loop/override" \
  -H 'content-type: application/json' \
  -d '{"steps":{"review":{"max_runs":3}}}'

# 立刻生效：/workflows 里 review-loop 从「来源：系统」变成「来源：用户」，
# 展开步骤可看到 max_runs: 3；系统流程文件字节未变
curl -s -b c.txt "$BASE/workflows"

# 再改成 4 同样立即生效
curl -s -b c.txt -X PUT "$BASE/workflows/review-loop/override" \
  -H 'content-type: application/json' \
  -d '{"steps":{"review":{"max_runs":4}}}'

# 清空覆盖（恢复出厂定义）
curl -s -b c.txt -X PUT "$BASE/workflows/review-loop/override" \
  -H 'content-type: application/json' -d '{}'
```

请求体既可以是覆盖对象本身，也可以是 `{"override": {...}}`。
非法字段、派生字段 `resolvedPromptFile`、改 `name`、引用不存在的步骤等一律返回
`400 invalid_override` 并给出具体原因；未知流程名返回 `404 not_found`。
`GET /workflows` 的每条视图带 `name` / `entry` / `origin` / `enabled` / `steps` / `error`，
面板的「工作流」Tab 与两处下拉都读它。

---

## 5. 故障对照补充

在 [README 的故障对照表](../README.md#故障对照) 之外，补充实测中新增的几条：

| 现象 | 根因 | 处理 |
| --- | --- | --- |
| 干净 profile 上装完，`--dump-config` exit=0 且 stderr 空，但启动报 `3 entries did not activate` 且端口 `000` | profile 只有 `@deepseek-ai/dsh-base`，缺 `@deepseek-ai/dsh-web-app`；`flowboard` 等 `webhookRuntime/webServer/connection/connection.authentication`，`webhook-runtime` 等 `agentPresets/workspaceRegistry` | 在 `dsh.profile.bundles` 追加 `@deepseek-ai/dsh-web-app`（或等价 bundle 组合），重启后用 `--dump-config` 与 stderr 复核 |
| 面板显示 `归因: report_missing`、`已问过一次 · the step ended without a receipt`，打开原生会话看到 `MISSING_CREDENTIAL: no API key for provider route "deepseek-official"` | 模型适配器由 DSH 自己提供，实例上没有配置 provider/API Key；会话能建出来但回合跑不动，因此没有结构化回执 | 在「设置 → 模型」配置 provider 凭据或选择模型（默认路由读 `DEEPSEEK_API_KEY`），再回「运行中」点「重试」；面板在 `report_missing` 旁给「模型未就绪」说明与「去设置模型」入口，账本里的 `errorCause` 语义不变 |
| `POST /sources` 返回 `invalid_request: id must be a non-empty string` | 直接调 API 时没有带 `id`；服务端不替 API 调用生成 id | 面板新建来源会自动按 `idPrefix + 名称 slug` 生成 id 并在表单顶部提示；走 API 时显式写 `"id": "<idPrefix>-<名称>"`，需匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` |
| 「运行中」Tab 的「会话」显示「会话待绑定」且按钮禁用，但左侧会话树里明明有 `[flow] …` 会话 | 旧版 `GET /flows` 的流程视图没带 `sessionId`，面板拿不到当前轮次的会话 id | 已修复：视图从账本 `pendingRuns` 里取**当前轮次、未被 superseded** 的 `sessionId`，按钮即可跳转；确实还没有会话时保留禁用态与该文案 |
| 来源表单里 `workflow` 是自由文本框，填错名字要到事件到达才在审计里变成 `unknown_workflow` | 第三方 kind 的 `clientFields` 把该字段声明成 `text`，面板原样映射 | 已修复：面板对**所有** kind 把名为 `workflow` 的字段识别成下拉，选项来自 `GET /workflows`，留空为默认工作流，旧值仍保留可编辑 |
| 打开第三方 kind 表单，DevTools console 报 `A form field element should have an id or name attribute (count: 39)` | 旧版控件用 label 包住但没有 `id`/`name`，影响可访问性、自动填充与测试定位 | 已修复：控件按表单 scope + `field.name` 生成稳定 `id`/`name`，`condition.path` 这类带点名字做转义；标签优先取适配器的 `label` 或本地化 `labelKey` |
| 同一处定义校验失败，对话工具回报 `flowboard/invalid-definition`，面板却显示 `400 invalid_request`，按错误码检索时分叉 | 两者共用同一批 store / validator，message 由同一个 adapter 产生且一致；错误码前缀属于各自调用面（工具信封 vs HTTP 状态信封），本轮**未做 API 层统一** | 按 [8.3 的映射行](#83-两条失败路径截图-13--14) 对照：对话侧 `flowboard/invalid-definition` ↔ 面板侧 `400 invalid_request`，**message 一致**（如 `invalid-definition: projectPath must look like "group/project"`）；以 message 与 `path` 定位字段，统一错误码延后 P9 |

---

## 6. 可用性清单处置结论（S1..S6）

以下六条来自真机四 Tab 面板的可用性观察清单，逐条给出**已写入文档 / 建议代码优化**
的处置结论。代码修复由 P5-6 / P5-7 完成，本文件只做使用侧说明。

| 编号 | 现象 | 处置结论 |
| --- | --- | --- |
| **S1** | 干净 profile 按两步装完 `3 entries did not activate`、端口 000 | **已写入文档**：第 1.1 节明确 `@deepseek-ai/dsh-web-app` 前置条件、干净 profile 的 `package.json` 完整示例、`--dump-config` 行数对比与症状；第 5 节故障对照补一行。**建议代码侧优化**（未做）：插件启动时做「安装前置检查」，缺注入服务时直接给出可执行的服务名提示，而不是只靠启动日志的 `did not activate`。 |
| **S2** | 第三方 kind 的 `workflow` 是自由文本框，且出现 `source.label` 等未翻译原始 key | **已由 P5-6/P5-7 代码修复**：`sourceFieldsOf` 对注册 kind 的 `clientFields` 统一把 `field.name === 'workflow'` 映射成 `type: 'workflow'`，与内置字段表复用同一个 `Field` 下拉渲染分支（选项来自 `GET /workflows`，旧值保留）；同时新增 `fieldLabelOf`，按当前语言取适配器的 `label` 字符串或 `{zh,en}` 对象，再回退到 `labelKey` / 字段名。本文件第 3.1、4 节与第 5 节故障对照写明用法。 |
| **S3** | `POST /sources` 不生成 id，面板表单也没有 id 输入框 | **已由 P5-6/P5-7 代码修复**：采用清单里的方案 ②，面板在保存新建来源时用 `sourceIdOf(label, kind)` 按 `idPrefix`（来自 `GET /source-kinds`）+ 名称 slug 自动生成 id，并在表单顶部显示 `source.idPrefixHint`；编辑态 id 只读。第 3.1 节补了 id 字段与 API 需显式带 id 的说明，第 5 节补 `invalid_request` 对照。服务端按 `idPrefix` 生成 id（方案 ①）作为**可选后续代码优化**保留。 |
| **S4** | 「运行中」Tab「会话」恒为「会话待绑定」，但原生会话已生成 | **已由 P5-6/P5-7 代码修复**：`src/lib/routes.js` 的 `toFlowView` 接收账本 `pendingRuns`，新增 `currentRoundSessionId` 只取当前轮次、未被 `superseded`、且 `flowId` 匹配的 `sessionId`；`GET /flows` 视图因此带 `sessionId`，面板用它调用 `uiWorkspace.openSession`，无会话时保留禁用态。新增三条 `test/routes.test.mjs` 回归。第 2、5 节写明。 |
| **S5** | 无模型凭据实例必然 `report_missing`，失败原因藏在会话里 | **已写入文档**：第 1.3 节说明模型适配器由 DSH 提供、最小配置步骤与 `MISSING_CREDENTIAL`；第 5 节补故障对照。**已由 P5-6/P5-7 代码修复**：面板在 `errorCause=report_missing` 时追加「模型未就绪」说明卡（locale `flow.modelNotReady`）、「去设置模型」按钮（`flow.modelSettings`）与点击后的补充提示（`flow.modelSettingsHint`），**不改变账本里的 errorCause 语义**。 |
| **S6** | 第三方 kind 表单有 39 个无 `id`/`name` 的控件 | **已修（P5-6/P5-7 代码修复）**：新增 `controlIdentity(scope, field)`，按表单 scope + 字段名为控件生成稳定 `id`/`name`，对 `condition.path` 这类带点名字做 slug 转义；来源表单、手动触发表单与事件 Tab 的控件统一使用，中文/英文 locale 也补了 `form.id` / `source.idPrefixHint`。因此第 7 节**不列为已知限制**，第 5 节把它作为「已修复」对照项记录。 |

---

## 7. 已知限制

- **模型不是本插件的事**：本插件不注册模型 provider；没有可用凭据时会话以
  `MISSING_CREDENTIAL` 结束并转人工（见 1.3 与第 5 节）。这不是流程定义错误。
- **覆盖只改差异、不新增步骤**：`PUT /workflows/:name/override` 的 `steps` 只能出现已有步骤，
  顶层字段只有 `name` / `entry` / `steps`；系统流程文件永不回写，生效定义在内存里合成。
- **覆盖写入是 owner 专属**：`PUT .../override` 与 `POST /flows/:id/retry` 一样，
  非 owner 的调用返回 `403 forbidden`；读操作不受限。
- **API 直连要自带 `id`**：面板会自动生成来源 id，直接 `POST /sources` 则必须显式给 `id`。
- **凭据只写变量名**：来源定义、探针响应、`sources` API 响应、账本与审计都不含凭据值，
  只出现环境变量名。
- **零内网痕迹**：core 公开仓不含任何特定平台来源实现；平台事件以独立适配器插件注入
  `flowboardSources` 并注册 kind，使用 `dsh-flowboard/sdk` 的公开契约，不修改核心包
  （见 [ADR 0007](adr/0007-source-kind-registry.md)）。
- **兼容性**：DSH `^0.3.0-rc.2`、Node `^22.19.0 || >=24.0.0`、零运行时依赖。

---

## 8. 用对话配置

### 8.0 前置检查（模型路由与凭据）

「用对话配置」不是绕过模型的独立通道：`flowboard_config` 是宿主注册给**会话内 agent** 的工具，
必须由模型发起一次工具调用才能执行。因此**先有可用的模型路由与凭据，才有对话配置**：

1. 在「设置 → 模型」确认至少一条 `models/catalog` 里可路由的 provider，并已配置凭据
   （`apiKeyEnv` 只写环境变量名，例如 `EXAMPLE_TOKEN_ENV` 或 `<YOUR_TOKEN_ENV>`；
   默认路由读 `DEEPSEEK_API_KEY`）；必要时设置 `agent-default-model`。
2. 新开会话发一句「用 flowboard_config 列来源类型」：若 `request/header` 已有
   `header.tools[]` 里的 `flowboard_config`，但 `assistant/attempt` 直接以
   `MISSING_CREDENTIAL` 结束，说明**工具注册没问题、模型回合没跑起来**——
   此时 `flowboard_config` 一次都调不起来，任何配置动作都无从开始。
3. 先按第 1 步补齐凭据再重试；不要把这个失败误判成插件未激活或工具未注册
   （后者见 1.1 / 1.2 与第 5 节）。

干净实例（只挂 `@deepseek-ai/dsh-web-app` 与三只插件、不设模型凭据）上，
首回合即 `MISSING_CREDENTIAL` 是**宿主产生的失败**，不是本插件的校验错误；
本轮不改代码，只把这条依赖写成前置条件。会话能建出来、工具能注册，
和模型能跑完整回合是三件事，排查时逐层分开看（另见 1.3 与
[技术札记 · 模型路由在隔离实例里的可用性](TECH-NOTES.md#模型路由在隔离实例里的可用性)）。

> 本节的检查项来自隔离实例上的既有观察与宿主契约；原始失败本轮**未重新复现**，
> 见第 9 节 O3 的「未验证项」。

第 3、4 节写的是点面板表单；本节写**在普通对话里配置**：不点 UI、不手写
`sources.json`、不新增 HTTP 调用。唯一入口是宿主内注册的 `flowboard_config` 工具，
两个技能 `flowboard-config`（core）与独立适配器自带的来源说明技能
告诉模型什么时候用、字段表是什么。

> 顾问定稿的边界：agent 不能自己 `curl /flowboard/api/*`——面板 API 要浏览器签名
> cookie。因此「对话配置」验的是 **`flowboard_config` 工具在宿主内可用**（工具注册、
> 15 个动作、写完即热生效），面板只作为**对照视图**取截图；两者走的是同一批
> store / validator / scheduler，不是两套实现。

### 8.1 先确认工具在

`flowboard_config` 的封闭动作集共 15 个，参数只有 `action`（必填）+ 可选
`id` / `name` / `source` / `definition` / `override` / `enabled` / `confirm` /
`limit` / `flowId`，未知参数直接被拒：

| 读（6） | 写（9） |
| --- | --- |
| `list_source_kinds` / `list_sources` / `list_workflows` / `get_workflow_override` / `list_flows` / `list_events` | `create_source` / `update_source` / `remove_source` / `toggle_source` / `test_source` / `set_workflow_override` / `create_workflow` / `replace_workflow` / `delete_workflow` |

铁律与面板一致：**先查后写**（`list_source_kinds` + `list_workflows`）、**一次一个动作**、
**凭据只写变量名**（`tokenEnv` / `apiUserEnv` / `selfNickEnv` 只放环境变量名，
不放值）、**破坏性动作先 `list_*` 再 `confirm: true`**、**步骤会话（带 `flowboard-run:`
标记）不改配置**。完整动作/返回/错误码速查见
[skills/flowboard-config/references/config-tool.md](../skills/flowboard-config/references/config-tool.md)
与 [flow-spec.md](../skills/flowboard-config/references/flow-spec.md)。

### 8.2 四段真机闭环（隔离实例，截图 09–12）

以下四段都在隔离实例上跑通：`DSH_HOME` 指向临时目录、端口按当次环境探测、只绑
`127.0.0.1`，按 README 装 core 插件、`@deepseek-ai/dsh-webhook@0.3.0-rc.2`
与一套私有适配器插件，profile 挂
`@deepseek-ai/dsh-web-app`、手写 `webhook-runtime` insert。启动后
`did not activate=0`、`GET /source-kinds` 返回 6 个 kind（4 个内置 +
私有适配器提供的两个 kind：一个「第三方需求源」、一个「合并请求源」），
`GET /workflows` 含三条系统流程与对话新建的 `chat-intake`；
`skills/list` 里 core 配置技能与适配器来源技能都是
`modelInvocable: true`，`/flowboard-config` 斜杠调用能把 `<skill_content>` 注入会话。

**① 对话建新流程 → 工作流 Tab 出现且步骤摘要正确（截图 09）**

对话里一次 `create_workflow`：`name: "chat-intake"`，定义
`{name, entry: "triage", steps: {triage: {prompt, on_pass: "done", on_fail: "done", max_runs: 1}}}`。
工具回报 `create_workflow succeeded.`；落盘
`$DSH_HOME/config/flowboard/flows/chat-intake.json`，`GET /workflows` 立刻多出
`chat-intake`（`origin: user`、`entry: triage`、1 步）。面板「工作流」Tab 显示
「来源: 用户 / 已启用 / 1 个步骤 / 加载错误 -」，展开步骤是
「通过后: done、失败后: -、最大轮次: 1、超时: 30m」；「来源」Tab 的手动触发下拉
也自动多出 `chat-intake` 选项。**不需要重启 DSH**。

![对话新建 chat-intake 后，工作流 Tab 的步骤摘要与手动触发下拉](<images/09-chat-config-new-workflow.png>)

**② 对话建「第三方需求源」→ 探针通过 → 启用 → 来源 Tab 无 error（截图 10）**

一次 `create_source`，参数形状为
`{"id":"<idPrefix>-<数字工作区标识>","kind":"<第三方需求源 kind>","enabled":true,
"workspaceId":"<数字工作区标识>","workspacePath":"/绝对路径","workflow":"verify-loop"}`，
其余字段走运行时默认值；凭据只用变量名（自定义 token 环境变量名 /
`apiUserEnv` / `selfNickEnv` 对应的变量名）。随后 `test_source` 只读探针通过：
`status: 200`、`total: 20`、`matched: 20`、`latencyMs: 292`，预览是 9 项投影字段
（不含 description / custom_field_*）。面板「来源」Tab 出现该来源
「已启用 / <第三方需求源 kind> / 最近错误 -」，点「测试」显示「测试通过 · 状态码: 200 · 耗时: 292ms」。

![对话新建第三方需求源后，来源 Tab 的启用状态与探针通过](<images/10-chat-config-third-party-story-source.png>)

**③ 对话建「合并请求源」→ 同上（截图 11）**

一次 `create_source`，参数形状为
`{"id":"<idPrefix>-<slug>","kind":"<合并请求源 kind>","enabled":true,
"projectPath":"group/project","workspacePath":"/绝对路径"}`；`tokenEnv`
只写一个自定义 token 环境变量名。探针 `status: 200`、`total: 20`、`latencyMs: 708`，
预览是 8 项投影字段（不含 MR diff / 评论 / 提交明细）。面板里两条来源都是
「已启用 / 最近错误 -」，各自「测试通过」，互不干扰。

![对话新建合并请求源后，来源 Tab 两条来源都无 error](<images/11-chat-config-merge-request-source.png>)

**④ 真实事件/基线后事件 Tab 出现 event.received → flow.started → flow.step_started（截图 12）**

在「来源」Tab「手动触发」选 `chat-intake`、填主体 `story · P7-REAL-1`、标题
「P7 真机事件闭环验收」与工作目录，点「触发」。审计 `audit.jsonl` 依次落下：
`event.received`（`event accepted`）→ `flow.started`（`workflow "chat-intake"`）
→ `flow.step_started`（`entry`，`step=triage`），`GET /flows` 出现
`fb-da8f6008a6c6e690`（`status: running`、`currentStep: triage`、带 `sessionId`）。
「事件」Tab 按时间显示「事件已接收 / 已启动 / 步骤开始」三条，左侧会话树出现
`workspace` 工作区。首次轮询用 `changed` 的来源只建基线、不产事件，所以「刚配好
没事件」是预期行为，别重复建来源。

![事件 Tab 的 event.received → flow.started → flow.step_started 链路](<images/12-real-event-chain.png>)

### 8.3 两条失败路径（截图 13 / 14）

| 路径 | 对话工具回报 | 面板 error 文案 | 处置 |
| --- | --- | --- | --- |
| **未设 token（no-token）** | `test_source` 信封仍是 `ok: true`，`data.probe.error.code = no-token`、`message = no gateway token available` | 「测试失败 · 错误: no gateway token available」（截图 13） | 只说变量名：设置 `tokenEnv` 指向的那个环境变量（即该来源 `tokenEnvName` 给出的名字），设好后重跑 `test_source`；不猜值、不改定义 |
| **非法 projectPath（invalid-definition）** | `create_source` 回报 `flowboard/invalid-definition`：`invalid-definition: projectPath must look like "group/project"` | 「保存来源失败: invalid-definition: projectPath must look like "group/project"」（截图 14） | 按 `path` 与 `message` 改字段（`group/project` 形状，如 `team/repo`），再写一次；不要自动重试同类写法 |

![未设 token：测试失败与 no gateway token available](<images/13-no-token.png>)

![非法 projectPath：保存来源失败与 group/project 提示](<images/14-invalid-definition.png>)

两处文案主体一致（对话侧带 `flowboard/` 前缀与错误码，面板侧把同一 message
本地化成「测试失败 / 保存来源失败」）。

**错误码映射（O8）**：同一次定义校验失败在两面的表示如下，用于按码检索时对齐；
本轮只在文档加映射行，**没有在 API 层统一错误码**（统一延后 P9）。

| 调用面 | 错误码 | message | 关系 |
| --- | --- | --- | --- |
| `flowboard_config` 工具（对话侧） | `flowboard/invalid-definition` | `invalid-definition: projectPath must look like "group/project"` | **与面板侧 message 一致**，`path` 指向出错字段；这是 [技能错误码表](../skills/flowboard-config/references/config-tool.md) 里的 `flowboard/*` 码 |
| 面板 `POST /flowboard/api/sources`（HTTP 侧） | `400 invalid_request` | 同上（面板本地化为「保存来源失败: …」） | 同一 adapter message；**码不同属两面各自的错误信封，本轮未统一**，API 层统一延后 P9 |

按 core 配置技能约定的格式回报（也见
[技术札记 · 错误码映射](TECH-NOTES.md#错误码映射对话侧与面板侧)）：

```
动作 = <action>
错误码 = <error.code>
原因 = <error.message>
位置 = <path>            （有则写）
已验证 = <最近一次读动作看到的状态>
```

### 8.4 凭据不落盘的实测

凭据值只经启动环境注入隔离目录的 `.env.start`（mode 600）；用完删除。对
`config/flowboard/sources.json`、`data/flowboard/state.json`、
`state/flowboard/audit.jsonl` 三个文件做的 grep 证明：

- 只出现**变量名**：自定义 token 环境变量名 / `apiUserEnv` / `selfNickEnv` /
  故意留空的 `<YOUR_TOKEN_ENV>`（用于触发 no-token 失败路径）等，共 5 个名字；
- 逐个取 `.env.start` 的 7 个值做字面量子串比对，`TOTAL_OCCURRENCES = 0`；
  `Bearer <值>` 等 secret 形状的模式匹配也是 0；
- 探针响应、`/sources` API 视图、账本与审计同样只带变量名
  （`tokenEnvName` / `tokenEnvConfigured`），不带值。

截图与文档里也不出现任何凭据值；启动 token 只用来换浏览器登录 cookie。
收工守卫：隔离实例与 `/tmp` 测试目录删除，10081（用户实例）与本机 60159
的 PID / 启动时间保持不变。

---

## 9. 使用中发现的可优化点

以下来自 P7 真机对话配置与面板对照，逐条给**复现步骤**与**建议改法**；
本节只记录观察与建议，不改代码。最后一列是 P8 本轮的处置结论
（**已修 / 延后+理由 / 未验证项**），由顾问拍板，不改 API 层错误码。

> 状态口径：「本轮修」指P8-A / P8-B 代码卡的实现与自测，交付证据以各自任务卡为准；
> 本卡只负责文档，不代它们声明已验证。「未验证项」一律单列，不写成已发生结论。

| 编号 | 现象与影响 | 复现步骤 | 建议改法 | 本轮处置（已修 / 延后+理由 / 未验证项） |
| --- | --- | --- | --- | --- |
| **O1** | `flowboard_config` 的模型侧渲染只有一句 `Flowboard configuration: <action> succeeded.`，`data` 信封（新建来源的归一化字段、探针的 `ok/status/total/error`）不出现在工具结果文本里。对话里模型明确回报「无法从这次调用显示已存定义」，用户只能切到面板才能自验 | 1. 普通对话调用 `create_source` 或 `test_source`；2. 看 tool result 文本只有 succeeded 一行；3. 对照截图 10/11 的面板探针卡 | 工具 `render` 把 `data` 的关键字段（`id` / `kind` / `enabled` / `entry` / `steps` / `probe.ok` / `probe.error.code`）渲染成短摘要，或提供 `action=describe` 的读动作；让「写一次、验一步」在对话内闭环 | **已修（本轮，P8-A）**：工具成功渲染文本补有界摘要（`id` / `kind` / `entry` / steps 数 / probe 状态，≤8 行 ≤400 字符）；若 15 动作里已有读定义动作则不新增 `describe`。**未验证项**：本卡不改 `src/**` 与 `skills/**`，摘要的实际文本与动作数由 P8-A 自测给出，本节不代其声明。 |
| **O2** | 探针失败时 `test_source` 外层信封仍是 `ok: true`（工具文本 `test_source succeeded.`），只有 `data.probe.error.code = no-token` 说明失败；对话侧容易把「工具调用成功」误读成「探针通过」 | 1. 用对话建 `tokenEnv` 指向未设置变量的合并请求源；2. 对话调 `test_source`，读信封；3. 面板点「测试」看「测试失败 · 错误: no gateway token available」（截图 13） | 把 `probe.error.code/message` 写进工具渲染文本（如 `test_source: probe failed (no-token): no gateway token available`），或让失败探针返回 `ok: false` 失败信封；不改变 `data.probe` 的封闭契约 | **已修（本轮，P8-A）**：探针型动作探针失败 → `ok: false` + `error.code`；写动作附带探针失败时保持 `ok: true`，但文本首行明写「已保存；探针失败 <code>」，`data` 只增不改。**未验证项**：信封实际取值由 P8-A 单测给出；本卡只记录文案约定。 |
| **O3** | 干净隔离实例上「对话配置」要先有可用模型路由，否则回合以 `MISSING_CREDENTIAL` 结束、`flowboard_config` 一次都调不起来；安装文档没有把「配置工具需要模型凭据」写成前置条件 | 1. 干净 profile 只挂 `@deepseek-ai/dsh-web-app` 与三只插件，不设 `DEEPSEEK_API_KEY` / 自定义 provider；2. 新建会话发一句「用 flowboard_config 列来源类型」；3. 看 `request/header` 是 `deepseek-official` 但 `assistant/attempt` 直接 `MISSING_CREDENTIAL` | 第 1.3 节之外，在「用对话配置」开头补一句「对话配置同样依赖模型路由；`MISSING_CREDENTIAL` 时先到设置 → 模型配置 provider/API Key」；或安装前置检查里一并提示 | **已修（文档，本卡）**：第 8 章开头新增「8.0 前置检查（模型路由与凭据）」，写明对话配置依赖模型路由与凭据、干净实例无路由时首回合即 `MISSING_CREDENTIAL` 且 `flowboard_config` 一次都调不起来、失败由宿主产生（不改代码），凭据示例只用 `EXAMPLE_TOKEN_ENV` / `<YOUR_TOKEN_ENV>`。**延后（代码）**：不做插件启动前置检查代码，理由＝该失败由宿主在回合层产生，插件侧启动时无法替代宿主判定。**未验证项**：干净实例原始失败本轮未复现，前置检查项由既有观察与宿主契约推导；第 5 节与 [技术札记](TECH-NOTES.md#模型路由在隔离实例里的可用性) 已有对应契约记录。 |
| **O4** | 对话 `create_source` 必须显式给 `id`，面板「新建来源」却会按 `idPrefix + 名称 slug` 自动生成并在表单顶部提示。从面板切到对话时最容易漏这个字段 | 1. 对话调 `create_source` 只给 `kind` / `projectPath` / `workspacePath`；2. 读 `flowboard/invalid-definition`：`id must be a non-empty string`；3. 对照面板截图 14 顶部「标识由来源类型自动生成（<idPrefix>-source）」 | 工具按 `list_source_kinds` 的 `idPrefix` 生成 id 并在返回里给出；或在错误信息里附一句「参考 idPrefix 显式写 id」。服务端生成 id 作为可选后续优化（与第 6 节 S3 一致） | **已修（错误提示，本轮 P8-A）**：`id` 缺失返回结构化错误并提示「面板会按 `idPrefix` + 名称 slug 自动生成，详见面板顶部提示」。**延后 P9（工具侧自动 id）**：理由＝仅当 core 已有共享 slug 函数才做，否则会与面板的 `sourceIdOf` 漂移；P8 不引入第二套生成逻辑（与第 6 节 S3 的「服务端生成 id 作为可选后续优化」一致）。**延后 P9（服务端生成 id）**：同 S3，非本轮范围。**未验证项**：错误提示实际文本由 P8-A 自测给出。 |
| **O5** | `changed` 首次轮询只建基线、不产事件，面板显示「事件数 0 / 最近事件 从未」，用户常误判「配了没生效」而重复建来源 | 1. 对话 `create_source` 一条合并请求源；2. 立刻看「来源」Tab 的「事件数 0」与「事件」Tab；3. 等到上游条目值真的变化才出现 `event.received` | 探针成功后在对话回报里附一句「首次轮询仅建基线，暂无事件是预期行为」；面板在 `eventCount: 0` 的来源卡上给「基线已建立」提示（不改账本语义） | **已修（本轮，P8-B）**：面板在事件数 0 + 最近事件「从未」+ 已完成 ≥1 次轮询时显示「基线已建立：首次轮询只记录当前状态，不产生事件；发生变更后才会出现事件」；无轮询计数时用中性文案「尚无事件（首次轮询仅建立基线）」，不出现失败/异常字样、不提示重建来源、不自动重试。**未验证项**：面板文案与显示条件由 P8-B 离线渲染级断言给出；本卡不写 `client.js` / locale。 |
| **O6** | `no-token` 面板只说 `no gateway token available`，没告诉用户该设哪个环境变量；`/sources` API 其实已有 `tokenEnvName` / `tokenEnvConfigured` | 1. 建 `tokenEnv: <YOUR_TOKEN_ENV>`（故意留空）的来源；2. 点「测试」看截图 13 的红色错误卡；3. `curl -b c.txt .../sources` 看该来源的 `tokenEnvName` | 测试失败卡里显示「请设置环境变量 `<tokenEnvName>`」（只显示名字不显示值），与配置技能的「no-token 只说变量名」保持一致 | **已修（本轮，P8-B）**：测试失败卡显示「未取得网关令牌：请设置环境变量 `<tokenEnvName>`」，名字取 `/sources` 的 `tokenEnvName`，只显示名字不显示值、不读环境变量值、不硬编码具体变量名；名字缺失时退化为「请在来源配置中填写令牌环境变量名」。文档里的示例统一写 `EXAMPLE_TOKEN_ENV` 或 `<YOUR_TOKEN_ENV>`。**未验证项**：面板实际文案由 P8-B 断言给出。 |
| **O7** | 探针「预览」把整条投影 JSON 以转义字符串塞进一个 badge，窄屏下很长、不可折叠也不可复制（截图 10/11） | 1. 「来源」Tab 对任一适配器来源点「测试」；2. 看「预览」下两串 `{\n "id": ...}` 文本横向铺满卡片 | 预览改折叠列表 / 可复制代码块，超长截断 + 「展开」；对 8/9 项投影字段逐行显示键值 | **已修（本轮，P8-B）**：预览改逐行键值（最多 12 行）+「展开全部（N 项）」+「复制 JSON」，badge 内不再放转义 JSON 字符串，窄屏 key 换行、value 在 `<pre>` 内横向滚动；纯 DOM/CSS 零依赖。**未验证项**：<480px 窄屏快照与 locale key 集由 P8-B 自测给出。 |
| **O8** | 同一校验失败在对话侧是 `flowboard/invalid-definition`、面板侧是 `400 invalid_request`，主体 message 一致但码不同，用户按错误码检索时会分叉 | 1. 对话 `create_source` 给 `projectPath: "not-a-project"`；2. 面板「新建来源」同样填 `not-a-project` 保存；3. 对照截图 14 与工具失败信封 | 在本文档第 5 节故障对照或 skill 的错误码表里加一行「面板 `invalid_request` ↔ 工具 `flowboard/invalid-definition`，同一 adapter message」；长期由 API 层统一错误码 | **已修（文档映射，本卡）**：第 5 节故障对照新增一行、8.3 新增「错误码映射（O8）」表，明确对话侧 `flowboard/invalid-definition` ↔ 面板侧 `400 invalid_request`、**message 一致**（同一 adapter message）；README 故障对照也补同一行。**延后 P9（API 层统一错误码）**：理由＝两面错误信封分属工具调用链与 HTTP 状态层，统一会改动 API 契约与现有调用方，本轮只做文档映射、不承诺已统一。**未验证项**：本卡不写 `src/**` 与 `skills/**`，技能错误码表本身未改；两侧码与 message 的一致性沿用 P7 真机观察（截图 13/14 与工具失败信封），本轮未重新复现。 |

### 9.1 P8 验收记录（隔离实例，2026-12-25）

> 本节是 P8-D 卡在**隔离实例**上跑出来的实机记录，只追加证据与结论，不改代码。
> 实例：`devcloud`、`DSH_HOME=/tmp/dsh-fb-p8`、端口 `10093`、只绑 `127.0.0.1`；
> core 为 `@deepseek-ai/dsh@0.3.0-rc.2` 的 CLI，插件为
> `github:elfgzp/dsh-flowboard(main@b7eb1e1)`（锁文件里的完整 commit
> `b7eb1e13db3720d60b1cab845d3532b1244b5ce1`）、
> `@deepseek-ai/dsh-webhook@0.3.0-rc.2`、
> `dsh-flowboard-intranet-source(master@0ed997b)`；
> profile 挂 `@deepseek-ai/dsh-web-app`，手写 `webhook-runtime` insert、corepack pnpm shim、
> `allowBuilds`。凭据只经隔离实例启动环境注入，值不进文档、不进截图、不打印。

#### ① 启动成功

```
$ cat /tmp/dsh-fb-p8/srv.out
dsh web: http://127.0.0.1:10093/?token=<隔离实例自己的 boot token，不落文档>
$ wc -c /tmp/dsh-fb-p8/srv.err ; grep -c "did not activate" /tmp/dsh-fb-p8/srv.err
0
0                        # did_not_activate=0
$ curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:10093/
401                      # 未换 cookie
$ curl -s -b c.txt -o /dev/null -w "%{http_code}\n" http://127.0.0.1:10093/
200                      # 用隔离实例自己的 boot token 换 cookie 之后
$ dump-config
exit=0；dump.err 为空；# == dsh-flowboard / # == dsh-flowboard-intranet-source / webhook-runtime insert 均在组合树里
```

`did_not_activate=0`、HTTP 401 → 换 cookie 后 200、面板 API
`/flowboard/api/source-kinds` 返回 6 个 kind（含内网插件注册的两个适配器来源），
说明三只插件与手写 insert 都进了组合层。

#### ② `flowboard_config` 工具调用返回文本（O1 有界摘要 / O2 失败信封）

隔离实例上用**宿主自己的模型路由**（本地 mock OpenAI-compatible SSE 端点）让会话内
agent 真调 `flowboard_config`；以下逐字摘自 `session/events` 的 `tool/call` 与
`tool/result` 记录（不是单测构造的文本）。工具结果文本即模型看到的 `render` 输出。

| 动作 | `tool/result` 文本（逐字） | 命中 |
| --- | --- | --- |
| `list_source_kinds` | `Flowboard configuration: list_source_kinds succeeded.`<br>`items: 6 of 6` | 工具调用成功 + 有界摘要 `items` |
| `test_source`（`poll-p8-preview-fixture`） | `Flowboard configuration: test_source succeeded.`<br>`id: poll-p8-preview-fixture`<br>`probe: ok` | O1 `id` / `probe` 状态 |
| `set_workflow_override`（`review-loop`） | `Flowboard configuration: set_workflow_override succeeded.`<br>`name: review-loop`<br>`entry: review`<br>`steps: 2` | O1 `entry` / steps 数量 |
| `set_workflow_override`（非法字段） | `Flowboard configuration rejected (flowboard/invalid-override). override field "max_runs" is not allowed (allowed: name, entry, steps)` | 失败信封渲染 |
| `test_source`（本卡新建的内网 MR 探针来源，id 以 `p8-no-token-probe` 结尾，`tokenEnv: EXAMPLE_TOKEN_ENV`） | `Flowboard configuration rejected (no-token). the source probe failed (no-token): no gateway token available` | **O2**：探针失败信封的错误码 `no-token` 进入模型可见文本 |

**本轮实机记录（② 表注）**：上表是 P8-D 当时的逐字记录，其中 `create_source` /
`update_source` 并未出现——这两个动作当时被宿主工具运行时判
`INVALID_TOOL_OUTPUT`（`value is not lossless JSON`），工具结果文本变成
`Error: tool "flowboard_config" returned invalid output: value is not lossless JSON`，
所以 `data` 里的 `kind` 实机摘要行当时没拿到。根因已定位并修复（P8-R）：适配器
normalizer 把可选字段写成自有 `key: undefined`，经 `Object.assign`、脱敏
`definition` 视图、`ok({action,source})` 一路带进工具返回值；宿主
`snapshotToolValue` 的 `walkJsonValue` 拒绝自有可枚举 `undefined` 属性。
`JSON.stringify(JSON.parse(x)) === x` 看不见这种键（stringify 会丢键），故一度误判为
lossless；只需 `Object.entries` 逐键扫描即可复现（修复前 3 个动作各 12 个
`undefined` 键）。修复在工具边界对 `execute()` 返回值整体做**无条件 JSON 往返**，
并把脱敏兜底改成统一信封形状；修复后本地复算无 `undefined`/非有限数/`-0`/非 plain
原型，`render` 摘要行含 `id: src-2` 与 `kind: http-poll`，且 `node --test test/`
846/846 全绿、`node scripts/check-hygiene.mjs` OK。**如实说明**：修复后的代码尚未
再上隔离实例跑一次真机工具调用，故 `kind` 的实机摘要行仍是离线证据，见「做不到」第 4 条。

**O2 `ok:false` 与错误码的离线证据**：本卡同时在本地跑
`node --test --test-name-pattern="a probe-type action answers ok:false"
test/config-tool.test.mjs`，通过 1/1；该用例断言
`answer.ok === false`、`answer.error.code === 'no-token'`、`answer.path === 'probe'`、
`answer.data.probe.error.code === 'no-token'`，并断言渲染文本含 `no-token`。
另外直接用隔离实例里安装的 `src/lib/config-tool.js` 复算
`renderConfig` 得到同一个 `Flowboard configuration rejected (no-token). …` 文本。
即：实机拿到失败信封的**渲染文本与错误码**，离线拿到 `ok:false` 的**信封断言**。

#### ③ 三态面板截图

全部由 `chrome-devtools` 的 `new_page` / `navigate_page` / `take_snapshot` /
`take_screenshot` 在隔离实例的裸 URL `http://127.0.0.1:10093/` 上做 DOM 级截图；
先用隔离实例自己的 boot token 换 cookie，之后 URL 不含 `token=`（已核对
`location.href` 与 DOM 文本均无 `token=`）。**均为实机渲染，非离线渲染快照**。
每张图注统一为：实例端口 `10093`、core `0.3.0-rc.2`、插件 commit `b7eb1e1`
（内网插件 `0ed997b`）、是否离线渲染＝**否（实机）**。

| 截图 | 图注与断言 |
| --- | --- |
| [15-p8-o5-baseline-established.png](images/15-p8-o5-baseline-established.png) | 端口 10093 / `b7eb1e1` / 非离线渲染。事件数 `0` + 最近事件「从未」的来源卡显示「基线已建立：首次轮询只记录当前状态，不产生事件；发生变更后才会出现事件」；文案中性、不提示重建来源。**O5 通过**。 |
| [16-p8-o6-no-token-env-name.png](images/16-p8-o6-no-token-env-name.png) | 端口 10093 / `b7eb1e1` / 非离线渲染。新建内网 MR 适配器来源并填 `tokenEnv: EXAMPLE_TOKEN_ENV`（不设置该变量）后点「测试」，红卡显示「测试失败」与「未取得网关令牌：请设置环境变量 `EXAMPLE_TOKEN_ENV`」，只出现变量名、无值。**O6 通过**。 |
| [17-p8-o7-preview-collapsed-copyable.png](images/17-p8-o7-preview-collapsed-copyable.png) | 端口 10093 / `b7eb1e1` / 非离线渲染。`http-poll` 探针 `200` 成功；「预览」是逐行键值、默认只显示 12 行，另有「复制 JSON」与「展开全部（22 项）」，badge 里不再有转义 JSON 字符串。**O7 折叠态通过**。 |
| [18-p8-o7-preview-expanded-copied.png](images/18-p8-o7-preview-expanded-copied.png) | 端口 10093 / `b7eb1e1` / 非离线渲染。点「展开全部」后 22 行全显、按钮变「收起」；点「复制 JSON」后出现「已复制 JSON」。**O7 展开/复制交互通过**。 |

#### ④ 守卫：用户实例进程启动时间未变

```
$ ps -p <用户实例 PID> -o lstart=
Fri Dec 25 14:00:10 2026          # 与本卡开工前一致：启动时间未变，用户实例端口全程未重启/未重装/未刷新
$ curl -s -o /dev/null -w "%{http_code}\n" http://<用户实例地址>:<用户实例端口>/
401                                # 某固定端口仍监听，用户实例仍活着
```

本机 `60159` 也全程未触碰；未取用户实例 token（未调用
`dsh_web_url(includeToken=true)`）、未在用户桌面 profile 上跑 CLI、
未用含令牌的 URL 截图、未 push、未发版。

#### ⑤ 如实列出的「做不到」项

1. **无法在用户 `60159` 验证真实渲染**：`60159` 是用户 GUI，不可刷新/重启/重装；
   面板三态只在隔离 `10093` 上验证，不能据此断言用户桌面端已生效。
2. **无法验证桌面 profile CLI `dump-config`**：桌面 profile 由 Electron 独占，
   在其上跑 CLI `--dump-config` 会被拒；本卡的 `--dump-config` 只在隔离 profile 上跑。
3. **O3 原始 `MISSING_CREDENTIAL` 未复现**：为了拿到真实工具调用，隔离实例补了
   本地 mock 模型路由，原始「干净 profile 无路由 → 首回合 `MISSING_CREDENTIAL`」
   路径本轮没有复现；补路由前 `models/catalog` 的 `routableProviders: []` 只能作为旁证。
4. **修复后 `data` 透传仍无实机结论（P8-R 后仍做不到）**：P8-D 实机
   `create_source` / `update_source` 被宿主判 `INVALID_TOOL_OUTPUT`
   （`value is not lossless JSON`），成功动作（列表 / 覆盖 / 探针）的摘要行已实机看到，
   但不能据此推断当时失败动作的信封。P8-R 已修复根因（工具边界无条件 JSON 往返 +
   脱敏兜底改为统一信封形状），本地复算 3 个动作 own-key 扫描 0 异常、`render` 摘要行
   含 `kind`，并有新增契约测试锁定；**但修复后的代码未重新部署到隔离实例做真机工具
   调用**，所以「宿主工具运行时是否把修复后的 `data` 完整透传到 `render`」仍无实机结论，
   只有离线断言与复算证据。
5. **多机真实面板无法验证**：只有一台 devcloud 隔离实例 + 本机浏览器，
   没有第二台机器上的真实面板对照，跨机一致性未验证。
6. **`60159` 旧版 `node_modules` 与最新 core 一致性无法验证**：不触碰用户实例，
   无法比对用户实例的安装产物与 `main@b7eb1e1`。

#### ⑥ 收工清理与守卫

截图与本报告保留到 lead 取用；隔离实例进程（srv / fixture / mock-llm）、
`/tmp/dsh-fb-p8` 测试目录、本机到 `10093` 的 SSH 隧道、隔离面板浏览器标签
与临时脚本均已清理。清理后复查：用户实例进程的 `ps -o lstart=` 启动时间仍是
`Fri Dec 25 14:00:10 2026`（未变）、用户实例端口 / 隔离实例端口中
用户实例的那个固定端口仍监听并返回 `401`、本机 `127.0.0.1:60159` 返回 `401`
（守卫实例正常），隔离实例端口已不通。

---

## 10. 本轮（P8）文档变更索引

- 第 5 节：新增 `flowboard/invalid-definition` ↔ `400 invalid_request` 故障对照行。
- 第 8.0 节：新增「前置检查（模型路由与凭据）」，把对话配置对模型凭据的依赖写成前置条件。
- 第 8.3 节：新增错误码映射表（message 一致、API 层统一延后 P9）。
- 第 9 节：O1..O8 逐条标注「已修 / 延后+理由 / 未验证项」。
- [README 故障对照](../README.md#故障对照) 与
  [技术札记](TECH-NOTES.md#错误码映射对话侧与面板侧)：同步补映射与前置契约说明。

---

## 11. P9 隔离实例端到端演练记录（2026-12-26）

> 本章是 P9-K5 卡在**隔离实例**上跑出来的实机记录，只追加证据与结论，不改代码。
> 实例：`devcloud`、`DSH_HOME=/tmp/dsh-fb-p9`、端口 `10094`、只绑 `127.0.0.1`；
> core 为 `@deepseek-ai/dsh@0.3.0-rc.2` 的 CLI，插件为
> `github:elfgzp/dsh-flowboard(main@30e41d6)`（锁文件完整 commit
> `30e41d6f5df20d304df076d0fea69eace7a2e812`）、
> `@deepseek-ai/dsh-webhook@0.3.0-rc.2`、
> `dsh-flowboard-intranet-source(master@08c5049)`；
> profile 挂 `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app`，
> 手写 `webhook-runtime` insert、corepack pnpm shim、`allowBuilds`。
> 凭据只经隔离实例启动环境注入，值不进文档、不进截图、不打印。
> **说明**：`0c52a0e`（K4 技术札记）与远端 `main` 的 `30e41d6` 之间的差异
> 只有 `docs/TECH-NOTES.md` 一份文档，无代码差异；`0c52a0e` 未推送到远端
> `main`，因此隔离实例按 README 装到的是远端 `main@30e41d6`。

### 11.1 启动与注册

```
$ wc -c /tmp/dsh-fb-p9/srv.err ; grep -c "did not activate" /tmp/dsh-fb-p9/srv.err
154
0                        # did_not_activate=0
$ curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:10094/
401                      # 未换 cookie
$ curl -s -b c.txt -o /dev/null -w "%{http_code}\n" http://127.0.0.1:10094/
200                      # 用隔离实例自己的 boot token 换 cookie 之后
$ /flowboard/api/source-kinds
count=6  manual(builtin), loopback-webhook(builtin), http-poll(poll), fs-watch(watch), 两个第三方适配器来源(poll)
$ /flowboard/api/workflows
delivery-pipeline [system] 3 steps | review-loop [system] 2 steps | verify-loop [system] 2 steps | 七步流程 [user] 7 steps
```

七步流程的注册选用**用户自建完整流程通道**：把内网仓
内网仓的七步 FlowSpec 定义 的 `prompt_file` 就地展开成内联 `prompt`，
写到隔离实例的 `$DSH_HOME/config/flowboard/flows/`；
core 的 `loadFlows({ customDir })` 与系统流程走同一套十条规则校验，
`/workflows` 里显示 `origin: user`、`7 个步骤`、入口 `s0-intake`。
选用这条路径而不是 `flowboard_config create_workflow`，原因见
「做不到」第 2 条：该动作是会话内工具，隔离实例的 HTTP 面没有对应端点；
两条路径落的是**同一个** `$DSH_HOME/config/flowboard/flows/` 目录。

模型路由用同一台机器上的本地 fixture OpenAI-compatible SSE 端点
（`127.0.0.1:10095`，不联网、不带真实凭据），经 `llm-pi-ai` 的
`providers` 配置挂进隔离 profile；fixture 在识别到步骤提示词尾部的
`flowboard-run: <token>` 时发起一次 `flowboard_report` 工具调用。
这样每一步都是**宿主自己的原生会话 + 真实结构化回执**，不是单测构造的文本。

### 11.2 造一条「测试单」跑通 S0→S6

用面板 API `POST /flowboard/api/trigger` 造一条 fixture 测试单
（`subjectId: P9-TEST-002`、`workflow` 指向七步流程），不写任何真实需求系统的单：

```
{"ok":true,"data":{"event":{"kind":"manual","source":"manual","deliveryId":"manual-…-1",
  "subject":{"kind":"story","id":"P9-TEST-002"},"title":"P9 演练测试单 P9-TEST-002",
  "workflow":"<七步流程名>",…},
  "outcome":{"status":"started","flowId":"fb-2cb67291d77da8a4","step":"s0-intake"}}}
```

`audit.jsonl` 中该 flow 的事件序列（逐条，共 24 条，step-session 与
`flowboard_report` 回执链交替出现）：

```
event.received → flow.started(s0-intake) → flow.step_started(s0-intake)
→ flow.step_reported(s0-intake, passed) → flow.advanced(s1-branch)
→ flow.step_started(s1-branch) → flow.step_reported(s1-branch, passed)
→ flow.advanced(s2-implement) → flow.step_started(s2-implement)
→ flow.step_reported(s2-implement, passed) → flow.advanced(s3-unit)
→ flow.step_started(s3-unit) → flow.step_reported(s3-unit, passed)
→ flow.advanced(s4-cr) → flow.step_started(s4-cr) → flow.step_reported(s4-cr, passed)
→ flow.advanced(s5-e2e) → flow.step_started(s5-e2e) → flow.step_reported(s5-e2e, passed)
→ flow.advanced(s6-delivery) → flow.step_started(s6-delivery)
→ flow.step_reported(s6-delivery, passed) → flow.done(s6-delivery, passed)
```

`state.json` 里该 flow 的记录：

```
id: fb-2cb67291d77da8a4
subject: { kind: story, id: P9-TEST-002 }
workflow: <七步流程名>
status: done
currentStep: s6-delivery
steps: s0-intake/s1-branch/s2-implement/s3-unit/s4-cr/s5-e2e/s6-delivery 各 runs:1、lastVerdict: passed
receipts: 7 条（每步一条，run token 绑定）
```

侧栏「会话」里出现 7 个 `[flow] P9-TEST-002 · <step> · <runToken>` 原生会话；
`/flowboard/api/deliveries` 只剩反例的 1 条人工待办（见 11.4）。

### 11.3 DOM 级截图（chrome-devtools，2400x1794 PNG）

全部由 `chrome-devtools` 的 `navigate_page` / `take_snapshot` /
`take_screenshot` 在隔离实例的裸 URL `http://127.0.0.1:10094/` 上做 DOM 级截图；
先用隔离实例自己的 boot token 换 cookie，之后 URL 不含 `token=`
（已核对 `location.href` 与 DOM 文本均无 `token=`）。
**均为实机渲染，非离线渲染快照**。每张图注统一为：实例端口 `10094`、
core `0.3.0-rc.2`、core 插件 commit `30e41d6`（内网插件 `08c5049`）、
是否离线渲染＝**否（实机）**。

| 截图 | 图注与断言 |
| --- | --- |
| [19-p9-k5-workflow-7step.png](images/19-p9-k5-workflow-7step.png) | 端口 10094 / `30e41d6` / `08c5049` / 非离线渲染。工作流 Tab 展开 七步流程，显示「来源: 用户」「7 个步骤」「入口 s0-intake」及七步摘要（通过后 / 失败后四归因 / 最大轮次 / 超时 / 预设）；左侧栏同时可见 7 个 step-session。 |
| [20-p9-k5-running-flow-and-delivery.png](images/20-p9-k5-running-flow-and-delivery.png) | 端口 10094 / `30e41d6` / `08c5049` / 非离线渲染。「运行中」Tab：`fb-2cb67291d77da8a4` 标「已完成」，逐步列出 `s0-intake × 1 · passed` … `s6-delivery × 1 · passed`；「待处理通知」有反例的 `report_missing` 人工待办。 |
| [21-p9-k5-event-chain-s0-s6.png](images/21-p9-k5-event-chain-s0-s6.png) | 端口 10094 / `30e41d6` / `08c5049` / 非离线渲染。「事件」Tab 按 flow id 过滤，完整显示「已启动 → 步骤开始 → 步骤回执 → 已推进」×7 → 「已完成」事件链。 |
| [22-p9-k5-fail-closed-waiting-human.png](images/22-p9-k5-fail-closed-waiting-human.png) | 端口 10094 / `30e41d6` / `08c5049` / 非离线渲染。「运行中」Tab 两条「等待人工」卡片（P9-TEST-001 与 P9-TEST-003），均标「失败归因：report_missing」「已问过一次」，与中间「已完成」的 P9-TEST-002 形成对照。 |

### 11.4 反例：fail-closed 转 waiting_human

| 反例 | 触发 | 证据 | 结果 |
| --- | --- | --- | --- |
| A. 无可读凭据 / 模型路由 | P9-TEST-001 在补上 fixture 模型凭据之前触发 | 会话日志 `turn/end` 为 `MISSING_CREDENTIAL`；`audit.jsonl` 为 `flow.waiting_human [report_missing] the step ended without a receipt` | `state.json` 里 `status: waiting_human`、`currentStep: s0-intake`、`steps: {}`；`/deliveries` 出现 1 条人工待办 |
| B. 非法回执 | 让 fixture 对 `flowboard_report` 发 `{verdict:"maybe", summary:…, flow_id:"fb-bogus"}`（含非法字段与非法 verdict），触发 P9-TEST-003 | 会话日志 `tool/result` 逐字：`Receipt rejected (flowboard/invalid-receipt). "flow_id" is not a receipt field; a receipt is bound to the step it runs under.`；`audit.jsonl` 为 `flow.waiting_human [report_missing]` | 未推进到 S1；`state.json` 里 `status: waiting_human`；`/deliveries` 人工待办 `已问过一次` |
| C. 无上游读权限（来源级） | 新建第三方需求适配器来源，`tokenEnv` 指向一个未设置的环境变量名（只写变量名），点「测试」 | `POST /flowboard/api/sources/<source-id>/test` 返回 `ok:false, error.code: "no-token"`；`/sources` 只回 `tokenEnvName` 与 `tokenEnvConfigured`，不回值 | 该来源不产出事件、不写真实需求系统；凭据形状字段无字面量 |

结论：漏交回执 / 非法回执 / 无读权限都由 `report_missing` 或 `no-token`
**fail-closed 转人工**，不猜结论、不补写、不派发半成品。

### 11.5 凭据零痕迹与收工守卫

逐个取启动环境里的 6 个 fixture 凭据值做字面量比对：

```
docs_hits(*)=0                       # 文档与 4 张 PNG（grep -rIl --binary-files=text）
isolated_sources_state_audit_hits(*)=0   # sources.json / state.json / audit.jsonl
location.href 与 DOM 文本均无 token=
```

收工守卫：用户实例 `10081` 的 PID `4160922` 与 `ps -o lstart=`
`Sat Dec 26 12:15:42 2026` 在开工前、演练中、收工后三次读取一致；
用户 GUI（本机 `52639` / `55324` 等）与 `devcloud 10081` 全程未触碰/未重启；
未取用户实例 token（未调用 `dsh_web_url(includeToken=true)`）、
未在用户桌面 profile 上跑 CLI、未 push、未发版。
隔离实例进程（srv / mock-llm）、`/tmp/dsh-fb-p9` 测试目录、
本机到 `10094` 的 SSH 隧道、隔离面板浏览器标签与临时脚本在截图与
账本证据留档后清理；清理后复查 `10081` 仍在监听、隔离端口已不通。

### 11.6 如实列出的「做不到」项

1. **S6 没有人工点「通过」**：顾问 P9 出口要求「Delivery 人工点通过」，本卡
   只在面板看到 P9-TEST-002 的「已完成」与反例的「等待人工」人工待办卡，
   **未做人工点击通过**（不碰真实需求系统的单、不合并 MR、不改代码）。
   `flow.done` 是 `s6-delivery` 步骤 `passed` 回执后由确定性跳转表 `on_pass: done`
   自动落的，不是人工门的结果。
2. **没有走 `flowboard_config create_workflow` 对话动作**：该动作是会话内工具，
   隔离实例的 HTTP 面没有对应端点；本卡改用 core 的同一条用户自建流程通道
   （`$DSH_HOME/config/flowboard/flows/` 落一份完整 FlowSpec）完成注册，
   并在 11.1 说明了等价性。对话工具实机调用不是本卡验收项。
3. **七步提示词被展开成内联 `prompt`**：内网仓 FlowSpec 原用 `prompt_file`，
   而 `create_workflow` / 自定义流程通道只落一份 JSON；为了让定义自包含，
   把 7 个 `prompts/sN-*.md` 的内容就地展开到步骤的 `prompt` 字段。
   跳转表、`max_runs`、`once`、`timeout`、预设与原文件逐字段一致，
   但**不是** `prompt_file` 形态的原样部署。
4. **模型是本地 fixture，不是真实内网模型路由**：为了让宿主真的发起
   `flowboard_report`，用了 `127.0.0.1:10095` 的 OpenAI-compatible SSE fixture；
   回执是宿主工具运行时的真实调用，但**步骤内没有真的执行拆 agent /
   写代码 / 单测 / CR / E2E 的业务内容**。用户要的「完全自动化」链路在
   流程编排与回执契约层面被验证了，业务执行链没有在真机上跑。
5. **未验证真实需求系统轮询产事件**：第三方需求适配器来源只做了 `no-token`
   只读探针（反例 C）；没有用真实需求系统读权限跑 `conditionField: status`
   的 `changed` 基线→变化→`event.received`。测试单由面板 `manual` 触发，
   不写真实需求系统。
6. **core 装的是 `main@30e41d6` 而非 `0c52a0e`**：`0c52a0e` 只在本地、
   未推送到远端 `main`，`pnpm add github:…#0c52a0e` 无法解析到远端 commit；
   两者差异只有一份技术札记文档，无代码差异（见本章开头说明）。
7. **无法在用户 GUI 上验证渲染**：用户 GUI 不可刷新/重启/重装；
   4 张截图与七步摘要只在隔离 `10094` 上验证，不能据此断言用户桌面端已生效。
