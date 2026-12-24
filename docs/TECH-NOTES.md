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

## 隔离实例的凭据落点

隔离 home 的凭据在 `$DSH_HOME/.credentials.yaml`。`records` 段的键必须是
`<scope>/<id>` 形状；形如 `MINIMAX_CN_API_KEY` 的裸名字属于 `refs:` 段，
放错段会让整个凭据提供方拒绝加载：

```
TypeError: credential key "MINIMAX_CN_API_KEY" must be "<scope>/<id>"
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

