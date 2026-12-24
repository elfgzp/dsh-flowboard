# 来源类型由适配器注册，core 只持有注册表

## 状态

已接受

## 背景

[ADR 0005](0005-detection-sources.md) 确定「字段表唯一真源 = adapter」，但 P2 的来源类型仍写死在 core 的 `sources-config.js`、`scheduler.js`、`routes.js` 和 `client.js` 里。
要让独立私有插件提供内网来源而不修改 core，必须把「有哪些 kind」这件事也变成运行期可注册的事实。

如果 core 为某个内网来源硬编码分支，公开仓就会带上内网痕迹；如果内网来源直接往 `sources.json` 写一个未知 kind，core 的封闭字段表、调度器白名单和面板选择器都会拒绝它。两条路都走不通。

## 决策

### 1. 公开注册服务与 SDK

core 在 `apply()` 里通过 `ctx.reflect.provide('flowboardSources', service)` 暴露：

```js
ctx.flowboardSources.registerKind(spec)   // 返回 disposer
ctx.flowboardSources.list()               // 注册表快照
ctx.flowboardSources.get(kind) / has(kind)
ctx.flowboardSources.onChange(listener)
```

第三插件通过 `inject: ['flowboardSources']` 声明依赖，并在 `apply()` 中注册自己的 kind。注册项包含该 kind 的**封闭字段表、归一化器、派生字段、指纹、驱动、探针、面板字段描述、显示名与 id 前缀**。

core 通过 `ctx.flowboardSources.sdk` 注入公开 SDK：事件归一化、去重键、条件算子、退避、脱敏、点路径与注册表工具，`flowboardSources.resolveCredential(key)` 则代适配器读取命名凭据。适配器**不 import `dsh-flowboard/sdk`**，也不读 `ctx.credentials` / `ctx.root`（Cordis 会按 fiber 的 `inject` 拒绝），因此在 npm、git 和 `link:` 开发安装下都能工作，无需在插件目录另建 `dsh-flowboard` 链接。`dsh-flowboard/sdk` 仍作为公开导出保留给直接消费方。

### 2. 唯一真源的新表述

> **每个 kind 的字段表只有一份，由该 kind 的适配器持有并注册；core 永不持有副本，也不认识具体内网 kind 的名字。**

core 的所有 per-kind 分支（字段表、派生字段、归一化、调度可用性、指纹、探针、面板表单）全部改为查注册表。P2-1R 的「字段表 ⊇ 适配器归一化键集」断言升级为**遍历注册表**，注册任意新 kind 都会自动受同一不变式保护。

### 3. 零内网痕迹如何保持

- core 仓不含任何内网域名、平台名、端点或工具名；公开导出面只有 `./sdk`、`./client`、`./locale/*`、`./icon`。
- 内网来源以独立私有插件实现，依赖公开 core 的注册服务与 SDK，不修改 core 源码。
- 凭据只由适配器读取，来源定义中只出现环境变量名。

### 4. 热生效与回退

注册或卸载 kind 时触发 `sources.json` 重读与 `scheduler.refresh()`：此前因「unknown source kind」被禁用并带 `error` 的定义会自动复活。移除内网插件后，该 kind 从注册表消失，对应来源被自动禁用但用户定义仍保留在文件中，其余来源不受影响。

## 代价

- core 的注册表改造涉及多个模块的查表化，但语义与 P2 完全一致（加法式重构）。
- `ctx.reflect.provide`、`ctx.flowboardSources.sdk` 与 `resolveCredential` 成为跨插件契约，宿主升级时需要复核。

## 备选方案

- **core 硬编码内网 kind**：破坏公开仓零内网痕迹，不采用。
- **仅往 `sources.json` 写自定义 kind 让 core 动态发现**：字段表、调度器、探针、面板四处都要反射，等于把注册表散落在配置文件里，不采用。
- **让适配器通过 MCP 服务提供事件**：MCP tool 绑在 agent 回合里并污染上下文，调度器不应依赖会话存活，不采用。

## 相关

- [ADR 0005](0005-detection-sources.md)：检测来源抽象与两个通用来源
- [ADR 0006](0006-retry-semantics.md)：重试语义
- [CONTEXT.md](../CONTEXT.md)：术语表
