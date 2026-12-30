# 只读订阅流程状态

从 0.1.3 开始，受信任的同一进程插件可通过 `flowboardSources` 读取流程状态。订阅本身不创建来源、任务或会话，也不改变已有来源的执行方式。建议在宿主适配层只向看板传递下列两个函数。

## 接入

使用 Cordis 的 `inject` 声明依赖。在服务可用后先订阅，再读取完整摘要。下面的示例只在内存中更新看板缓存，卸载时自动取消订阅。

```js
export const inject = ['flowboardSources']

export function apply(ctx) {
  const { subscribeState, getStateSummary } = ctx.flowboardSources
  if (typeof subscribeState !== 'function' || typeof getStateSummary !== 'function') return
  ctx.effect(() => {
    let latest
    function refresh() {
      const state = getStateSummary()
      if (!latest || state.revision > latest.revision) latest = state
    }
    const unsubscribe = subscribeState(refresh)
    refresh()
    return unsubscribe
  }, 'read flow state')
}
```

## 数据与时序

- `subscribeState(listener)` 返回取消函数。首次订阅不主动通知。流程摘要变化并成功写入账本后，回调收到只读的 `{ revision }`。单独修改提示词、轮询游标或其他未公开字段不会产生通知。
- `getStateSummary()` 同步返回冻结的 `{ revision, flows }`。首次值来自已经加载的账本。写入失败时仍能读到上次成功保存的摘要。
- 修订号从 0 开始，作用域为当前插件实例。重新连接、重启或发现漏收时，重新读取整份摘要。异步处理可能看到更新的版本，请按修订号避免旧结果覆盖最新记录。
- 每次订阅可单独取消。订阅方抛错或返回失败的 Promise 不会中断账本写入。回调宜快速返回，避免占用共享的事件循环。

| 字段 | 含义 |
| --- | --- |
| `id` | 原生流程编号，格式为 `fb-` 加 16 位小写十六进制字符 |
| `status` | `running`、`waiting_human`、`done` 或 `abandoned` |
| `round` | 当前轮次，从 1 开始，未知时为 `null` |
| `updatedAt` | 最近更新时间，Unix 毫秒，未知时为 `null` |
| `errorCause` | 标准错误码，未记录或不在词表时为 `null` |

只收录编号与账本键一致且状态有效的流程，按编号排序。摘要不包含正文、主题、路径、链接、会话标识或运行令牌。下游仅用已核实的流程编号关联自己的记录。判断任务是否正在执行还需要独立的会话和执行证据。收到 `waiting_human` 只说明流程等待处理，接收方应按自己的权限判断谁来跟进。
