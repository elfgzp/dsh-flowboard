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
