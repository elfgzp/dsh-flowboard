# 技术札记

这份文件记录**在真实宿主上实测出来的**契约：那些只看本仓库代码读不出来、
但照着做就能跑的事实。每条都附了可复制的命令。

## 会话列表的 RPC 契约

宿主没有暴露一个普通的 HTTP 路径给会话列表。客户端（Web UI）通过 typert 的
RPC 通道拿会话列表，那条通道挂在 `/api` 命名空间下。

### 请求

```
POST /api/<namespace>/<method>
Content-Type: application/json
Cookie: <浏览器登录 cookie>
```

信封有三条硬要求，缺一条就被网关拒绝：

1. `payload` 恰好含**一个** plain-object 的 `args` 字段；
2. `args` 里含 `{"_request": {}}`——这个 `_request` 是网关自己加的包装层，
   不是业务参数；
3. 方法是 `POST`，`Content-Type` 是 `application/json`。

完整信封：

```json
{
  "type": "client-request",
  "rpcId": "p1",
  "method": "session/list",
  "payload": { "args": { "_request": {} } }
}
```

- `method` 的值是 `<namespace>/<method>`，**和 URL 路径一致**。
  用 URL 里的 `session/list` 却把 `method` 写成 `list`，网关会报
  `method "list" does not match endpoint "session/list"`。
- `rpcId` 是客户端自选的关联 id；响应里的 `rpcId` 必须和发出去的一致。

### 响应

```json
{
  "type": "server-response",
  "rpcId": "p1",
  "result": { "ok": true, "value": { "items": [ ... ] } }
}
```

`result.value.items[]` 的每一项：

| 字段 | 含义 |
| --- | --- |
| `sessionId` | 会话 id |
| `blank` | 是否为空会话。webhook 创建的会话是 `false` |
| `running` | 当前轮次是否还在跑 |
| `cwd` | 工作区绝对路径 |
| `agentAvailable` | 该会话的 agent 是否可用 |
| `projections.values.title` | 会话标题 |
| `projections.values.modelSelection.lastUsed` | 实际用的模型路由 `{provider, model}` |
| `projections.values.modelSelection.next` | 下一步的模型路由 |
| `projections.values.agentPreset` | agent preset id |
| `projections.values.permissions.currentValue` | 权限档 |
| `projections.values.sessionListMetadata` | 列表元数据（含 `blank`、`lastPromptAt`） |

### 可复制的命令

```sh
DSH=/Applications/DeepSeek\ Harness.app/Contents/Resources/runtime/cli/bin/dsh
HOME=/tmp/dsh-fb-p1
TOK=$(grep -o 'http://127.0.0.1:52121/?token=[A-Za-z0-9_-]*' "$HOME/instance.log" | tail -1 | sed 's/.*token=//')
curl -s -c "$HOME/c.txt" -o /dev/null "http://127.0.0.1:52121/?token=$TOK"
curl -s -b "$HOME/c.txt" -X POST http://127.0.0.1:52121/api/session/list \
  -H 'content-type: application/json' \
  -d '{"type":"client-request","rpcId":"p1","method":"session/list","payload":{"args":{"_request":{}}}}'
```

### 坑

- **`lastPromptAt` 为 null 不代表空会话。** 只有 `user/message` 且
  `source.kind === 'user'` 的事件才记 `lastPromptAt`；webhook 准入的提示词不是用户消息。
  判「非空会话」要看 `blank: false` + 列表里可见可点 + 会话日志里有完整一轮 turn。
- **`/api/session/list` 之外的路径大多 404。** 命名空间和方法的对应关系由网关决定，
  猜路径不如先读客户端代码。
- **认证 cookie 是浏览器登录态，不是启动 token。** 启动 token 只用来换 cookie；
  换到之后所有请求都带 cookie。
- **网关的入参校验比看起来严。** 少 `_request`、多一个 `args`、方法名与 URL 不一致，
  都会得到 `gateway/arguments-invalid` 或 `gateway/bad-request`，而不是空的 `items`。

## 插件需要注入的服务

| 服务 | 为什么需要 |
| --- | --- |
| `webhookRuntime` | 唯一能建原生会话的入口。缺它插件整只不激活 |
| `webServer` | 承载面板 API 与本机回环 ingress |
| `connection` | 面板的准入栅栏 |
| `connection.authentication` | `connection.admit()` 内部读它。缺它 → `cannot get property "connection.authentication" without inject` → 面板 API 恒 503 |
| `credentials` | 让 core 向第三方来源适配器提供 `resolveCredential()` 回调 |
| `tools` | 承载 `flowboard_report` 工具 |

`dsh-webhook` 包本身不声明 `dsh.bundle`，装进 profile 后只是一个普通依赖，
必须手写一行 insert 才会成为 profile 层：

```yaml
- insert:
    - id: webhook-runtime
      name: '@deepseek-ai/dsh-webhook'
```

## 模型路由在隔离实例里的可用性

宿主默认的模型路由是 `deepseek-official`，它读 `DEEPSEEK_API_KEY`。
没有这个 key 时会话会起，但每一轮都失败，错误是 `MISSING_CREDENTIAL`，
**会话仍然是 `blank: false`**——所以「会话建起来了」和「模型能跑」是两件事，
验收时要分开看。

`deepseek-account` 路由读 `deepseek-account-platform/default` 凭据，
额度用尽时报 `ACCOUNT_QUOTA`。

对话配置还多一层：宿主把 `flowboard_config` 注册成会话内 agent 的工具，
模型得先跑完一个回合才能发起工具调用。干净实例上没有可用路由时，
`request/header` 里工具已注册、但 `assistant/attempt` 直接以
`MISSING_CREDENTIAL` 结束，工具一次都调不起来；这个失败由**宿主回合层产生**，
不是插件校验错误，也不是 `flowboard/*` 错误码。前置检查步骤写在
[使用说明 · 8.0 前置检查](USER-GUIDE.md#80-前置检查模型路由与凭据)；
凭据示例统一用 `EXAMPLE_TOKEN_ENV` 或 `<YOUR_TOKEN_ENV>`，只写变量名不写值。
本轮未重新复现该原始失败，以上为既有观察与宿主契约的记录。

## 错误码映射：对话侧与面板侧

同一个定义校验失败在两面用不同的码，**message 一致**（同一个 adapter 产生）：

| 调用面 | 错误码 | message |
| --- | --- | --- |
| `flowboard_config` 工具（对话侧） | `flowboard/invalid-definition` | `invalid-definition: projectPath must look like "group/project"` |
| 面板 `POST /flowboard/api/sources`（HTTP 侧） | `400 invalid_request` | 同上（面板本地化为「保存来源失败: …」） |

前者是 [config-tool 错误码表](../skills/flowboard-config/references/config-tool.md)
里的 `flowboard/*` 码、带 `path` 指向出错字段；后者是 HTTP 状态信封。
两面共用同一批 store / validator，本轮**只在文档加映射行**，
没有在 API 层统一错误码（统一延后 P9，会改动 API 契约与现有调用方）。
对照表与截图见 [使用说明 · 8.3](USER-GUIDE.md#83-两条失败路径截图-13--14)。

## 隔离实例的凭据落点

隔离 home 的凭据在 `$DSH_HOME/.credentials.yaml`。`records` 段的键必须是
`<scope>/<id>` 形状；形如 `EXAMPLE_TOKEN_ENV`（示例变量名，也可用
`<YOUR_TOKEN_ENV>`）的裸名字属于 `refs:` 段，放错段会让整个凭据提供方拒绝加载：

```
TypeError: credential key "EXAMPLE_TOKEN_ENV" must be "<scope>/<id>"
```

## 隔离实例的搭建与验收（devcloud）

这一节记录**在一台与开发机隔离的 Linux 机器上**搭一个独立的 DSH 实例、
把插件装进去、跑通真实行为的完整命令。

> **命令里没有真实主机名、真实内网 IP、真实用户目录，也没有固定端口。**
> 下面的 `$HOME` / `$DSH_HOME` / `$PORT` / `$NODEBIN` 都是占位符，
> 每次按当次环境实际探测结果填。所有路径都写在 Harness home 之下，
> 测完整个目录删掉即可。

### 1. 变量与目录

```sh
# 一次装插件，三步缺一不可：a) pnpm add；b) 登记进 bundles；c) 补 patch 行。
# 主机名、用户目录、端口都按当次环境探测，不写死。

NODEBIN="$HOME/.nvm/versions/node/v24.22.3/bin"   # 见下面的「坑 ①」
DSH="$NODEBIN/dsh"
export DSH_HOME="$HOME/dsh-home-flowboard"        # 隔离 home，不碰开发机
PORT=<一个冷门端口>                               # 先探测占用，不要用别人在用的端口

mkdir -p "$DSH_HOME/profiles/isolated"
```

隔离 profile 的 `package.json` 至少要有：

```json
{
  "name": "dsh-profile-isolated",
  "private": true,
  "dependencies": {},
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base"] } }
}
```

### 2. 装插件（a / b / c 三步）

```sh
cd "$DSH_HOME/profiles/isolated"

# a) 装包
"$NODEBIN/pnpm" add "link:$HOME/<工作目录>/dsh-flowboard"

# b) 登记进 bundles —— 只 pnpm add 不会生效，必须显式登记
node -e '
const fs = require("fs")
const p = JSON.parse(fs.readFileSync("package.json", "utf8"))
for (const n of ["dsh-flowboard", "@deepseek-ai/dsh-webhook"]) {
  if (!p.dsh.profile.bundles.includes(n)) p.dsh.profile.bundles.push(n)
}
fs.writeFileSync("package.json", JSON.stringify(p, null, 2))
'

# c) dsh-webhook 没有 dsh.bundle，必须手写一行 insert，否则它不会成为 profile 层
cat >> cordis.patch.yml <<'YAML'
- insert:
    - id: webhook-runtime
      name: '@deepseek-ai/dsh-webhook'
YAML
```

### 3. 三段验证

```sh
# ① 静态：组合里有它，且 patch 没报错
"$NODEBIN/node" "$DSH" --profile isolated --dump-config > "$DSH_HOME/dump.yaml" 2> "$DSH_HOME/dump.err"
echo "exit=$?"                                     # 必须 0
grep -n -A3 "dsh-flowboard" "$DSH_HOME/dump.yaml"  # 必须能看到条目
grep -v '^$' "$DSH_HOME/dump.err"                  # 必须为空

# ② 起服务：进程真起来，端口真能连
"$NODEBIN/node" "$DSH" --profile isolated --port "$PORT" \
  > "$DSH_HOME/srv.out" 2> "$DSH_HOME/srv.err" &
SRV=$!
sleep 25
curl -s -o /dev/null -w "code=%{http_code}\n" --max-time 5 "http://127.0.0.1:$PORT/"
tail -20 "$DSH_HOME/srv.out" "$DSH_HOME/srv.err"
grep -n "did not activate" "$DSH_HOME/srv.err"     # 必须没有这一行
```

`--profile` 之后**不要**再写 `web`（会报 `too many arguments`）；profile 名已经
决定加载哪个 app。HTTP 状态码 401 / 200 都算服务活着，`000` 算不通。
**服务起来了不等于插件好了**：`did not activate` 只出现在 stderr，不看就会漏。

### 4. 真实行为

```sh
# 换 cookie：启动 token 只用来换 cookie，之后所有请求都带 cookie
TOK=$(grep -o 'http://127.0.0.1:[0-9]*/?token=[A-Za-z0-9_-]*' "$DSH_HOME/instance.log" | tail -1 | sed 's/.*token=//')
curl -s -c "$DSH_HOME/c.txt" -o /dev/null "http://127.0.0.1:$PORT/?token=$TOK"

# 面板 API
curl -s -b "$DSH_HOME/c.txt" "http://127.0.0.1:$PORT/flowboard/api/sources"
curl -s -b "$DSH_HOME/c.txt" "http://127.0.0.1:$PORT/flowboard/api/flows"
curl -s -b "$DSH_HOME/c.txt" "http://127.0.0.1:$PORT/flowboard/api/deliveries"

# 账本与审计（隔离 home 里的真实落点）
cat "$DSH_HOME/data/flowboard/state.json"
tail -20 "$DSH_HOME/state/flowboard/audit.jsonl"
```

### 5. 收工清理

```sh
kill "$SRV" 2>/dev/null
rm -rf "$DSH_HOME"
```

### 坑

- **① `node` 必须是 v24.22.3，`pnpm` 不在它的 PATH 里。**
  该版本目录里没有 `pnpm` 可执行文件，直接 `pnpm add` 会 `command not found`。
  用 corepack 提供的 pnpm：`corepack pnpm add ...`；若 corepack 也没有，
  就从另一个带 pnpm 的 node 版本目录取同一个 pnpm。
- **② `ERR_PNPM_IGNORED_BUILDS`：依赖的构建脚本被 pnpm 拦下了。**
  pnpm 10+ 默认不跑依赖的安装脚本，被拦下时安装会报错。要放行就在
  `pnpm-workspace.yaml` 里写 `allowBuilds`，把要跑脚本的包名列出来并置 `true`。
- **③ `dsh-webhook` 没有 `dsh.bundle` 字段，`pnpm add` 之后它只是一个普通依赖，
  不会自动成为 profile 层。** 必须手写上面第 2 步 c) 的 `insert:` 行，
  否则插件因为缺 `webhookRuntime` 而**整只不激活**——而且症状是
  「面板 API 恒 503」，报错文案离根因很远。
- **④ 只做 a) 不做 b) 最容易被误判成「装了没反应」**：
  `--dump-config` 里根本没有这个插件，说明它没进 profile 层。
- **⑤ 端口与 host 要自己探测**：上面的 `127.0.0.1:$PORT` 只绑回环，
  换机器时不要写别人的内网地址。

## 对话配置在隔离实例里的可用性（P7 实测）

这一节记录**只看代码读不出来、但在真实宿主上照着做就能跑**的 `flowboard_config`
契约；配合 [使用说明 · 用对话配置](USER-GUIDE.md#8-用对话配置) 的截图 09–14。

### 工具与技能的宿主侧证据

`skills/list` 是带 `sessionId` 的 typert Remote，信封形状与 `session/list` 不同：

```sh
curl -s -b "$DSH_HOME/c.txt" -X POST "http://127.0.0.1:$PORT/api/skills/list" \
  -H 'content-type: application/json' \
  -d '{"type":"client-request","rpcId":"sk1","method":"skills/list",
       "payload":{"args":{"request":{"sessionId":"<sessionId>"}}}}'
```

`args` 里**没有** `_request`；写 `_request` 会得到
`gateway/arguments-invalid: ... missing "request"; unexpected "_request"`。
返回值 `result.value.skills[]` 带 `name` / `description` / `modelInvocable` / `path`：
`flowboard-config` 与 `flowboard-intranet-source` 都是 `modelInvocable: true`，
且 `path` 为 `null`——它们由手写 provider（`createSkillProvider`）从包内
`skills/<name>/SKILL.md` 读进来，不是文件系统 provider。

工具注册看 `session/events` 的 `request/header`：`header.tools[]` 里同时出现
`flowboard_config` 与 `flowboard_report`，前者的 `parameters.properties.action.enum`
恰好 15 个封闭动作；`parameters.properties` 只有 `action` / `id` / `name` /
`source` / `definition` / `override` / `enabled` / `confirm` / `limit` / `flowId`。
`/flowboard-config` 斜杠调用（`commands/execute` 或 `session/prompt`）会把
`<skill_content name="flowboard-config">` 注入 `user/message`，证明技能可载入。

`session/create` 的 `request.agentPreset` 决定会话的工具组合；`standard`
预设下 `flowboard_config` 可见。`session/selectModel` 要求模型已在
`models/catalog` 的 `routableProviders` 里：经 `settings/update` 写
`llm-pi-ai` 的 provider（`apiKeyEnv` 只放变量名）并写
`agent-default-model` 后，新会话的 `request/header.config` 才会用该路由；
否则每轮以 `MISSING_CREDENTIAL` 结束，工具一次都调不起来。

### 可复制的验证命令

```sh
DSH_HOME=/tmp/dsh-fb-p7
PORT=10092
BASE="http://127.0.0.1:$PORT"

# 面板 API（带浏览器登录 cookie；agent 不能自己 curl 这些路径）
curl -s -b "$DSH_HOME/c.txt" "$BASE/flowboard/api/source-kinds"   # 6 个 kind
curl -s -b "$DSH_HOME/c.txt" "$BASE/flowboard/api/workflows"      # 含对话新建流程
curl -s -b "$DSH_HOME/c.txt" -X POST "$BASE/flowboard/api/sources/<id>/test" \
  -H 'content-type: application/json' -d '{}'                     # 只读探针
tail -20 "$DSH_HOME/state/flowboard/audit.jsonl"                  # 事件链路

# 凭据不落盘：逐个取启动环境值做字面量比对，结果应为 0
python3 - <<'PY'
vals=[l.split('=',1)[1].strip() for l in open('/tmp/dsh-fb-p7/.env.start') if '=' in l]
files=['/tmp/dsh-fb-p7/config/flowboard/sources.json',
       '/tmp/dsh-fb-p7/data/flowboard/state.json',
       '/tmp/dsh-fb-p7/state/flowboard/audit.jsonl']
data=''.join(open(f).read() for f in files)
print('TOTAL_OCCURRENCES=', sum(data.count(v) for v in vals))
PY
```

### 坑

- **⑥ `did not activate` 只出现在 stderr**：`--dump-config` exit=0 且 stderr 空
  不代表插件好了。挂 `@deepseek-ai/dsh-web-app`、手写 `webhook-runtime` insert、
  装齐三只插件后实测 `did not activate=0`、HTTP 401（换 cookie 后 200）。
- **⑦ `flowboard_config` 的模型侧渲染只给一句 `succeeded.`**：信封里的 `data`
  （归一化定义、探针 `ok/status/total/error`）不进工具结果文本。要核对状态得
  用 `list_sources` / `list_workflows` / `list_events` 或看面板；探针失败时外层
  仍是 `ok: true`，得读 `data.probe.error.code`。已列入使用说明的优化点 O1/O2。
- **⑧ 凭据链与 `.env.start`**：`resolveGatewayToken` 的顺序是
  `ctx.flowboardSources.resolveCredential(name)` → 进程环境变量 →
  私有适配器在用户目录下约定的凭据文件（mode 600）。隔离实例用启动环境注入、
  `.env.start` mode 600；值不进 `sources.json` / `state.json` / `audit.jsonl`，
  也不进截图与文档。
- **⑨ 首次轮询只建基线**：`condition` 用 `changed` 时第一次不产事件，
  「事件数 0 / 最近事件 从未」不是配置失败，别重复建来源。

## E2E 证据与回执附件

这一节是**通用约定**：不绑定任何具体流程、需求系统或端口，只说明一步执行
把端到端验证结果交回 `flowboard_report` 时该长什么样。完整契约在
[ADR 0011](adr/0011-receipt-attachments.md)（`attachmentPaths` 字段）和
第二条讨论证据进回执的 ADR（见 `docs/adr/` 目录）。

**三条口径**：

1. **不碰现有 GUI 服务**：校验脚本只用 `node:` 内置模块读取本地运行输出与
   stat 截图文件，不启动服务、不连面板、不替换已运行的宿主端口。
2. **不跳真机断言**：`PASS` / `FAIL` / `SKIP` / `NOT_RUN` 按实际执行结果标注，
   `SKIP` / `NOT_RUN` 不写成 `PASS`；脚本只数运行文本里的结果 token，
   不代替执行端跑用例，也不靠改日志级别或绕门禁造证据。
3. **截图进回执**：`passed` 回执用 `attachmentPaths` 有界携带非空截图路径；
   路径是元数据，core 不打开、不解析、不上传、不落盘这些文件。

**合法片段**：`verdict` / `summary` 必填，`failed_cases` 是失败用例标识数组，
`failure_kind` 仅 `failed` 时填（`product` / `test` / `environment` / `unknown`），
`attachmentPaths` 仅 `passed` 时可带。回执由 run token 绑定到当前步，不传
flow id 或 step id。`validateReceipt` 是唯一真源；`validateAttachmentPaths`
的口径是最多 16 项、单项 1..512 字符、禁 `..` 段与空段、禁控制字符、
禁 URL / 查询串、禁凭据形状。

**失败处置**：`PASS=0`、存在 `FAIL`、无截图、截图为空文件、路径含 `..`
或凭据形状，都不得产出 `passed` 回执；交回 `failed` 并归因，由人工门
接手（`report_invalid` / `waiting_human`），不猜、不补写、不派发半成品。
证据路径与结论都不得携带凭据值。

## P9 隔离实例端到端演练命令（devcloud，2026-12-26）

这一节补 [使用说明 · P9 演练记录](USER-GUIDE.md#11-p9-隔离实例端到端演练记录2026-12-26)
的**可复制命令**。命令里没有真实凭据值、没有用户实例 token；`$H` / `$PORT`
按当次环境探测填，凭据只经启动环境文件注入，不打印、不落文档。

### 1. 开工前只读守卫基线

```sh
ssh -o BatchMode=yes devcloud 'ss -ltnp | grep ":10081\b"; ps -p $(ss -ltnp | grep ":10081\b" | grep -oE "pid=[0-9]+" | cut -d= -f2 | head -1) -o pid=,lstart=,cmd='
# 本轮基线：PID 4160922 / Sat Dec 26 12:15:42 2026，收工后必须一致
```

### 2. 装配隔离 profile（a / b / c / d 四步）

```sh
H=/tmp/dsh-fb-p9; PORT=10094; NB=$HOME/.nvm/versions/node/v24.22.3/bin
CLI=$HOME/.dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js
mkdir -p $H/profiles/isolated $H/config/flowboard/flows $H/workspace
export PATH=$HOME/.local/bin:$PATH     # corepack pnpm shim

cd $H/profiles/isolated
# package.json 的 dsh.profile.bundles 至少含：
#   @deepseek-ai/dsh-base（提供 credentials / llm / sessions；缺它会有 40 条 did not activate）
#   @deepseek-ai/dsh-web-app、dsh-flowboard、@deepseek-ai/dsh-webhook、dsh-flowboard-intranet-source
# pnpm-workspace.yaml 写 allowBuilds: { node-pty, koffi, protobufjs, "@deepseek-ai/dsh-subprocess-local": true }
# a) 装三个包
pnpm add "github:elfgzp/dsh-flowboard" "@deepseek-ai/dsh-webhook@0.3.0-rc.2" \
  "<内网适配器包的 git+ssh 地址>"
# b) 把三只包登记进 dsh.profile.bundles（corepack pnpm 的 shim 要能 exec corepack）
# c) 手写 webhook-runtime insert（dsh-webhook 没有 dsh.bundle 字段）
cat > cordis.patch.yml <<'YAML'
- insert:
    - id: webhook-runtime
      name: '@deepseek-ai/dsh-webhook'
YAML
# d) 用户自建完整流程通道：把内网仓七步 FlowSpec 定义的
#    prompt_file 展开成内联 prompt 后写到 $H/config/flowboard/flows/
#    （与 flowboard_config create_workflow 落的是同一个目录）
```

### 3. 起服务与三段验证

```sh
# 凭据只经 $H/env.sh（mode 600）source 进启动环境；值不进命令、不进日志
set -a; . $H/env.sh; set +a
nohup "$NB/node" "$CLI" --profile isolated --no-open --host 127.0.0.1 --port $PORT \
  > $H/srv.out 2> $H/srv.err < /dev/null & echo $! > $H/srv.pid
sleep 30
grep -c "did not activate" $H/srv.err          # 必须 0
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:$PORT/   # 401 = 活着
TOK=$(grep -o 'http://127.0.0.1:[0-9]*/?token=[A-Za-z0-9_-]*' $H/srv.out | tail -1 | sed 's/.*token=//')
curl -s -c $H/c.txt -o /dev/null "http://127.0.0.1:$PORT/?token=$TOK"
curl -s -b $H/c.txt -o /dev/null -w "%{http_code}\n" http://127.0.0.1:$PORT/   # 200
curl -s -b $H/c.txt http://127.0.0.1:$PORT/flowboard/api/source-kinds | node -e '…'  # count=6
curl -s -b $H/c.txt http://127.0.0.1:$PORT/flowboard/api/workflows | node -e '…'     # 含七步流程 [user] 7 steps
```

模型路由（本地 fixture，不联网）：`cordis.patch.yml` 用 `- id: llm-pi-ai` + `config.providers`
挂一个 `api: openai-completions` 的 `p9-fixture` 路由，`apiKeyEnv` 只写环境变量**名字**，
值从启动环境来。fixture 在识别到步骤提示词尾部的 `flowboard-run: <token>` 时发起一次
`flowboard_report`，于是每一步都是宿主原生会话 + 真实结构化回执。

### 4. 造测试单与读账本

```sh
P=$PORT
curl -s -b $H/c.txt -X POST http://127.0.0.1:$P/flowboard/api/trigger \
  -H 'content-type: application/json' \
  -d '{"subjectKind":"story","subjectId":"P9-TEST-002","title":"P9 演练测试单 P9-TEST-002",
       "prompt":"检查这条 fixture 测试单，调用 flowboard_report 提交结论",
       "workspacePath":"/tmp/dsh-fb-p9/workspace","workflow":"<七步流程名>",
       "model":{"provider":"p9-fixture","model":"p9-fixture"}}'
# audit.jsonl 事件序列（step-session 与 flowboard_report 回执链）
node -e 'const fs=require("fs");const L=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse);
 for(const x of L.filter(x=>x.flowId==="fb-2cb67291d77da8a4"))console.log(x.event,x.step??"",x.verdict??"")' \
  $H/state/flowboard/audit.jsonl
cat $H/data/flowboard/state.json
curl -s -b $H/c.txt http://127.0.0.1:$P/flowboard/api/deliveries
```

### 5. 反例与凭据零痕迹

```sh
# A/B：缺模型凭据或让 fixture 提交含 flow_id 的非法回执 → report_missing → waiting_human
# C：新建第三方需求适配器来源，tokenEnv 指向未设置的变量名，再点只读「测试」
curl -s -b $H/c.txt -X POST http://127.0.0.1:$P/flowboard/api/sources/<source-id>/test
# 期望 ok:false / error.code: no-token / message 不回显凭据值

# 凭据值逐个做字面量比对，结果应为 0
for V in <逐个取启动环境的值，不打印>; do
  grep -rIl --binary-files=text "$V" $H/config $H/data $H/state | wc -l
  grep -rIl --binary-files=text "$V" <repo>/docs/ | wc -l   # 文档与 PNG
done
```

### 6. 收工清理与守卫

```sh
kill $(cat $H/srv.pid) $(cat $H/mock-llm.pid) 2>/dev/null
ssh -o BatchMode=yes devcloud 'rm -rf /tmp/dsh-fb-p9 /tmp/p9-setup.sh /tmp/p9-start.sh /tmp/p9-intranet-inspect'
# 本机：关掉 -L 10094:127.0.0.1:10094 的 SSH 隧道与 chrome-devtools 标签
ps -p 4160922 -o pid=,lstart=     # 必须仍是 Sat Dec 26 12:15:42 2026
```

**坑**：`--dump-config` 必须带 `DSH_HOME=$H`，否则 CLI 去 `~/.dsh/profiles/isolated`
找 profile 并报 `profile "isolated" does not exist`；`--profile` 之后不要再写 `web`。
`cordis.patch.yml` 的 id-targeted 覆盖写法是顶层 `- id: <entry-id>` + `config:`，
不是 `- patch:` 包一层（后者会报 `patch: id is required for non-insert patches`）。
