# 检测来源抽象成三种入口；字段表的唯一真源在适配器

## 状态

已接受

## 背景

P1 只带两个通用来源（`manual` 面板按钮、`loopback-webhook` 本机回环 ingress），
事件都是**别人推进来**的。P2 要让用户自己配来源，于是三件事必须先定死：

1. **来源的接口长什么样。** 用户要能配「每分钟问一次这个地址」「盯着这个目录」，
   核心仓不能为每一种外部系统写一个来源——那正是零内网声明要排除的东西。
2. **用户的配置写在哪、谁说了算。** 来源定义是用户手敲的数据，敲错了会怎样、
   谁能拒绝它，必须有唯一答案，否则两层各有一份字段表，迟早漂移。
3. **一个轮询源到底该怎么被驱动。** 这是最容易做错的一处：宿主有 `schedule`
   服务，看上去正好是「定时器」，但它不是。

这三个问题定错，后面所有东西都会歪：接口每加一种入口就多一条分支；
字段表出现第二份副本，改一个字段要改两处；用错驱动方式会让每次轮询都变成一次
真实的模型会话。

## 决策

### 1. DetectionSource 有三个入口：`poll` / `subscribe` / `ingest`

来源契约保持 P1 的形状，只把「事件怎么来」这一件事拆成三个可选入口：

```js
{
  id: string,       // 稳定的来源身份
  kind: string,     // 决定哪条规则接它
  label: string,
  poll?: async (ctx, { signal }) => DetectionEvent[],  // 拉
  subscribe?: (cb) => dispose,                          // 订阅
  ingest?: (raw) => DetectionEvent,                     // 推
}
```

- `poll` 拉一次，返回 0..n 个事件。轮询源用它。
- `subscribe` 注册回调，返回一个退订函数。长期连着的来源用它。
- `ingest` 直接收一段原始载荷，返回一个归一化事件。回环 ingress 和面板手动
  触发用它。

三个入口都是**可选**的，一个来源可以实现其中一个、两个或三个。
注册表提供 `pollAll(ctx)` / `subscribeAll(cb)` / `ingest(id, raw)` 三个聚合口，
调用方不必知道具体注册了谁。

**来源永远不建会话。** 它只产出事件；会话的事务由执行器拥有。
这条边界在 P1 就定下了（见 `src/lib/sources.js` 顶部注释），P2 没有放松它：
轮询源再多，也只是多产事件，不会多开会话。

### 2. 不用 `schedule` 服务：轮询源只在有变化时产出事件，不开会话

宿主 `schedule` 服务的语义是「把一条 prompt 投递到一个会话」。
这对「每天早上问人一句」是对的形状，对「每 30 秒问一次这个地址」是错的形状：
**每敲一次钟就造一个真实会话**，而每个真实会话都是与真实模型的一次对话。
本插件已经拥有流程的会话生命周期（[ADR 0003](0003-native-dsh-sessions.md)），
不能因为一个定时器响了就去开第二条平行的会话。

所以轮询源不用 `schedule`，而是自己按 `intervalMs` 拉一次、拉回来的东西经
`changed` 条件判断**有没有变化**，只有变了才产出事件。驱动方式的对照：

| | `schedule` 服务 | 本插件的轮询 |
| --- | --- | --- |
| 每次刻度 | 造一个真实会话 + 投递一条 prompt | 发一次 HTTP 请求 |
| 没变化时 | 照样开会话、照样消耗模型 | 不产出事件、不开会话 |
| 失败时 | 会话自己失败 | 指数退避后重试，不影响别的来源 |

**退避只降速，不熔断。** 延迟是 `min(intervalMs * 2^(failures - 1), maxBackoffMs)`，
间隔下限 5 秒永远生效（哪怕上限比它小）。退避是**内存态**的：它属于这次运行，
不属于配置，重启即清零。恢复后从普通间隔重新开始。

`changed` 的基线是另一回事，它**持久化在 `state.json` 的 `sourceState`** 里：
否则一个带 `changed` 条件的来源每次重启都会把它见过的所有东西重新报一遍。

### 3. 字段表的唯一真源在适配器，编排层不持平行副本

每个来源 kind 有自己的**封闭字段表**，表里没有的字段是错误（来源被禁用，面板说明原因）。
这张表由**适配器自己导出**，编排层读它，不另抄一份：

| kind | 导出者 | 字段数 |
| --- | --- | --- |
| `http-poll` | `src/lib/http-poll.js` → `HTTP_POLL_DEFINITION_FIELDS` | 25 |
| `fs-watch` | `src/lib/fs-watch.js` → `FS_WATCH_DEFINITION_FIELDS` | 17 |

`http-poll` 的 25 个字段：

```
id kind label enabled url method headers body tokenEnv tokenHeader
intervalMs timeoutMs maxBackoffMs path condition subjectKind subjectIdPath
titlePath dedupeKeyPath promptTemplate workspacePath agentPreset
permissionPreset workflow model
```

`fs-watch` 的 17 个字段：

```
id kind label enabled watch filter debounceMs maxWaitMs maxPending
allowBroadWatch subjectKind titleTemplate promptTemplate workspacePath
agentPreset permissionPreset workflow
```

注意 `fs-watch` **没有** `intervalMs` / `tokenEnv` / `tokenHeader`：它盯着本地目录，
没有东西可轮询，也没有东西要认证。

编排层（`src/lib/sources-config.js`）只负责五件事，其余一律不碰：

1. **身份**：`id` / `kind` 合法，内置来源的 id 与 kind 不可改，来源的 kind 不可改；
2. **通用字段**：`label` / `enabled`；
3. **凭据扫描**：`token` / `secret` / `password` / `apiKey` / `authorization` 这类
   字段里出现**字面量**就拒绝——凭据只能写成环境变量的**名字**
   （`tokenEnv`，或 `tokenHeader.env`）；
4. **封闭性**：表外的字段是错误；
5. **落盘**：原子写 `$DSH_HOME/config/flowboard/sources.json`。

**默认值归适配器。** `intervalMs` 默认 60000、下限 5000，`timeoutMs` 默认 10000，
`maxBackoffMs` 默认 300000，`path` 默认 `$.data.items`，`method` 默认 `GET`，
`debounceMs` 默认 2000，`maxWaitMs` 默认 30000，`maxPending` 默认 1000——
这些都在适配器的 normalizer 里，编排层不重复定义，也不重复解释。

### 4. 两层校验串联，适配器报错只禁用那一个来源

校验分两层，前一层是编排层的通用规则，后一层是适配器对自己 kind 的语义：

```
validateSourceDef(raw)
  ① 字面量凭据扫描 → 先扫，报错文案点名「这是凭据问题」而不是「未知字段」
  ② 身份校验
  ③ kind 决定字段表
  ④ 封闭字段表校验
  ⑤ 与已存定义合并（update 模式）
  ⑥ 通用字段（label / enabled）
  ⑦ kind 专属字段（编排层只查格式，不替适配器做语义判断）
  ⑧ normalizeWithAdapter(kind, merged) → 适配器自己的 normalizer
       normalizeHttpPollDefinition / normalizeFsWatchDefinition
```

第 ⑧ 步产出的**归一化定义**才是落盘的那一份（默认值在这一步填好）。

**串联的边界很重要：适配器报错只禁用这一个来源，不炸全局。**
一份坏定义在 `loadSourcesConfig` 里被保留（一个开关不该把用户敲的东西扔掉），
但 `enabled` 置为 `false`，`error` 字段说明为什么；文件里其他来源照常工作。
嵌套结构（`condition` / `model` / `tokenHeader`）也是封闭的：带未知键的定义
是这份构建看不懂的定义，不能静默丢掉那些键。

### 5. 点路径子集：`$.a.b[0].c`

`http-poll` 要从远端文档里取值，用的是 `src/lib/jsonpath.js` 里一个**自己写的
极简路径语言**，不是 JSONPath：

- 只认 `$.a.b[0].c` 这种形状：`.` 接标识符，`[n]` 接下标；
- **没有通配、没有递归下降、没有过滤表达式**；
- **零依赖**（核心仓的硬约束，见 `package.json` 的 `dependencies`）；
- 路径解析不出来**不是错误**：返回 `undefined`，调用方跳过这一条。
  一个远端文档缺一个字段，不该让整个世界停下来；
- 只读**自有属性**：`$.constructor` / `$.__proto__` 到不了原型链上，
  路径永远走不进运行时内部。

模板占位符用同一套路径（`{{path}}`），路径不存在时占位符变成空文本，
不会把 `{{...}}` 漏进提示词里。

### 6. 安全边界：凭据只经环境变量引用，且只发到精确 origin

`http-poll` 的请求有几条硬栅栏：

| 栅栏 | 行为 |
| --- | --- |
| 凭据来源 | 只经环境变量引用（`tokenEnv` / `tokenHeader.env`）；请求时才读，值不进返回值、不进状态、不进审计、不进日志 |
| 字面量凭据 | 编排层扫描到就拒绝，`sources.json` 里不可能有凭据的值 |
| 发送目标 | 只发到 `def.url` 的**精确 origin**（scheme + host + port 全等）；换协议、换主机、换端口都不发 |
| 重定向 | `redirect: 'manual'`：3xx 是错误，不是新请求。否则一个恶意端点可以把凭据弹到操作者没配过的 origin 上 |
| 响应体 | 最多读 1 MiB，超了报 `too_large`；响应必须是 JSON |
| 协议 | 只允许 http(s) |

**面板看到的永远是脱敏视图。** `toSourceView` 给出的定义经过三层处理：

- `url` 去掉 userinfo（`user:password@` 那一段）；
- `headers` / `body` / `condition.value` **逐键**脱敏，看起来像凭据的键被换成占位符；
- `tokenEnv` / `tokenHeader.env` **只留变量名**——面板必须能告诉用户该设哪个变量，
  但不该看到它的值；
- 最后一道 `scrubSecretValues`：把来源引用的那些环境变量的**值**从整个响应里
  二次脱敏，哪怕端点把凭据回显到了某个看起来不像秘密的键下。

`fs-watch` 侧的对称约束：出错的路径在审计里被换成相对形式（家目录变 `~`），
不让绝对路径进审计记录。

### 7. `changed` 与 `dedupeKey` 双重去重

去重发生在两层，各管一件事：

- **`changed`（来源层）**：条件算子集是封闭的
  `eq ne gt gte lt lte exists contains changed`。
  `changed` 比的是**上一次轮询**的值，基线按 subject id 存。
  **第一次只建立基线，不产出事件**——刚配上来源时把存量条目全报一遍不是「检测到变化」。
- **`dedupeKey`（管线层）**：事件的 `dedupeKey` 默认是
  `${kind}:${source}:${subject.kind}:${subject.id}`，来源也可以显式给
  （`http-poll` 用 `${sourceId}:${subjectKind}:${subjectId}`）。
  执行器用它判断「这是同一个事件又被看见了一次」，合并进已有流程而不是开新流程；
  同一 subject 的互斥也在这里。

两层都要有：只做管线层去重，来源每次轮询仍会产出一份事件（浪费，且把基线搅乱）；
只做来源层去重，跨来源的同一件事仍会开两条流程。

`fs-watch` 的一次 flush 只产出**一个**事件，无论窗口里改了多少文件；
它的 subject id 是 `${watchRelative}#${首个变更的相对路径}`，稳定且不含绝对路径。

### 8. fs-watch 复用 `dsh-event-gate` 的做法，但内联实现

`fs-watch` 的 glob 匹配算法**内联自 `dsh-event-gate`**（`lib/globmini.js`，0.4.0，MIT），
出处与许可证全文写在 `src/lib/glob.js` 顶部。防抖 / `maxWait` / `maxPending`
的上限做法同样沿用上游的思路。

内联而不是加依赖，是为了守住**核心仓零运行时依赖**这条硬约束：上游那两个
小纯函数，抄进来比给一个要公开发布的插件多加一个包便宜。

在这份实现之上补了两样上游没有的：**字符类**（`[0-9]` / `[a-z]` / `[!abc]` / `[^abc]`）
与**取反规则**（以 `!` 开头的模式是排除而不是选中）。

`fs-watch` 还有两条自己的栅栏：**不读文件内容**（只观察「某个路径变了」，
读文件是事件启动的那个智能体的活）、**不监视整个磁盘**（`/` 与家目录根被拒绝，
除非显式写 `allowBroadWatch: true`）。

## 代价

- 三个入口是三个分支，适配器作者要挑一个（或几个）实现，接口本身比单入口宽；
- 字段表由适配器导出，意味着**加一个 kind 就要同时改适配器与编排层**——
  这正是想要的耦合：编排层不认识这个 kind，就不会误收它的字段；
- 点路径子集比 JSONPath 弱：写不了 `$.items[?(@.state=='open')]` 这类查询，
  得靠 `condition` 的封闭算子集或上游接口自己筛；
- 退避是内存态的：反复重启的实例永远从最短间隔开始，这一点是刻意的
  （重启是运维动作，不是故障），但它意味着退避挡不住「崩溃循环」；
- `changed` 的基线落在 `state.json` 里，账本会随来源数量增长。

## 备选方案

- **用 `schedule` 服务驱动轮询**：每刻度造一个真实会话，且无变化也造。不采用。
- **编排层自己维护一份字段表**：两层各一份，改一处漏一处，字段边界会漂。不采用。
- **引入完整 JSONPath 库**：为一个公开仓增加运行时依赖与一类新故障。不采用。
- **允许在定义里写字面 token**：凭据会落进文件、响应和日志。不采用。
- **跟随重定向**：可把凭据送到未配置的 origin。不采用。
- **来源自己建会话**：绕开执行器的会话事务，令牌绑定与回执绑定失效。不采用。

## 相关

- [ADR 0002](0002-deterministic-flow-spec.md)：固定工作流的封闭跳转表
- [ADR 0003](0003-native-dsh-sessions.md)：原生会话与结构化回执
- [ADR 0004](0004-receipt-token-binding.md)：回执用运行令牌自证身份
- [ADR 0006](0006-retry-semantics.md)：重试的语义
- [CONTEXT.md](../CONTEXT.md)：术语表
