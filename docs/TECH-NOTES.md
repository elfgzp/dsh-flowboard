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
