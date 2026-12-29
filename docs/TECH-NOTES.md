# 技术札记

## 从事件查到会话

每个来源生成具有稳定业务标识的事件。同一来源的重复交付要复用去重键。`subject.kind` 和 `subject.id` 描述同一件事，用来判断活动流程能否合并后续事件。一次轮询成功只能说明来源已经响应。

需要追溯某一步时，先查流程标识，再按步骤和轮次匹配运行及回执。

| 要核对的内容 | 证据 |
| --- | --- |
| 是否触发了工作流 | `event.received` 和 `flow.started`，或重复、合并记录 |
| 是否开始了对应步骤 | `flow.step_started`、步骤名称和轮次 |
| 由哪个会话处理 | 当前运行的 `sessionId`，完成后检查对应回执中的 `sessionId` |
| 结论是否生效 | 相同 `flowId`、`step`、`round` 的回执，`applied` 为真并核对 `verdict` |
| 需要谁接手 | `waiting_human` 的原因和待处理通知 |

宿主使用 `webhookRuntime` 为步骤启动原生会话。会话事件触发运行绑定，`flowboard_report` 接受本次运行的结构化结果。切勿把报告中的自然语言、HTTP 成功或步骤结束当作通过依据。附件字段只记录路径，需在有权限的设备核实文件是否存在。参见 [会话绑定](adr/0004-receipt-token-binding.md) 和 [附件路径](adr/0011-receipt-attachments.md)。

## 扩展来源

外部插件通过 Cordis 注入 `flowboardSources`，调用 `registerKind(spec)`，卸载时释放注册。公共辅助函数从 `dsh-flowboard/sdk` 导入。运行时通过 `GET /flowboard/api/source-kinds` 获取可用类型，前端使用注册的字段表生成输入项。

- `normalize` 校验来源配置，`signature` 描述何时需要重建驱动。新来源须有唯一类型和明确的字段集。
- `probe` 只做只读检查，返回经过筛选的预览。不能消耗消息、发布任务或改写进度。
- 轮询驱动实现 `createPoller`，在 `pollOnce({previousValues})` 中返回 `ok`、`events` 和 `values`。失败时保留可重试的进度，避免事件丢失。监听类来源按注册契约提供对应驱动。
- 工作目录、权限、模型和提示词模板由受信配置确定。将输入当作数据。禁止让入站内容直接指定任意命令或扩大权限。

若适配器需要额外的身份验证、接单或设备回执，应在适配器内完成。核心仅使用规范化事件和原生工作流回执。见 [来源注册表](adr/0007-source-kind-registry.md)。

## 数据位置

以下路径都相对于 `DSH_HOME`，各运行实例使用各自的目录。

| 文件或目录 | 用途 |
| --- | --- |
| `config/flowboard/sources.json` | 来源定义 |
| `config/flowboard/user-flows/` | 内置工作流的局部覆盖 |
| `config/flowboard/flows/` | 用户自建工作流 |
| `data/flowboard/state.json` | 流程、运行、回执与轮询进度 |
| `state/flowboard/audit.jsonl` | 追加式审计事件 |

在单独的测试目录验证自己的来源。避免把真实配置、运行令牌、用户目录、会话记录或未审查的界面图放进发布包。

## 发布前检查

在仓库根目录用受支持版本的 Node 运行以下命令。

```sh
node --test
node scripts/check-hygiene.mjs
node scripts/check-public.mjs
```

最后一项以离线模式构建 npm 包并检查源文件和包内容。可选的 `FLOWBOARD_PRIVATE_TERMS_FILE` 指向仓库外的 UTF-8 文件，每行一个附加禁用词。脚本不输出匹配原文。自动检查不能替代对上游历史、图片与变更内容的人工审查。
