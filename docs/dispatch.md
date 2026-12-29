# 设备派工和复核

适配器负责验证机主、识别可用设备、投递和保存设备回执。Flowboard 提供定时轮询、去重、只读复核会话和回执查询。为每类任务选择稳定的来源类型、工作流名称和请求编号。同一来源类型的不同实例应使用不同的请求编号。

## 接入现有来源

以下为服务端示例。宿主插件注入 `flowboardSources`，提供已授权的任务队列 `inbox` 和事先安装的工作流 `quality-check`。只有本机验证过的工作目录可以用于复核。

```js
export function register(ctx, inbox) {
  const {sdk, registerKind} = ctx.flowboardSources
  const review = sdk.createDispatchWorkflow({
    kind: 'lab',
    workflow: 'quality-check',
    title: 'Check ',
    prompt: 'Read evidence.json and report the result.',
    label: {zh:'实验室派工', en:'Lab dispatch'}
  })
  return registerKind(review.source({
    probe: () => inbox.preview(),
    async dispatch({sourceId, previousValues}) {
      // The adapter persists a stable request before any delivery attempt.
      const job = await inbox.advanceOne(previousValues)
      if (!job?.verified || !job.allowReview) return {values: previousValues}
      const prior = review.find(await inbox.ledger(), job.id)
      const events = prior ? [] : [review.event({
        sourceId,
        requestId: job.id,
        workspacePath: job.localEvidenceDirectory
      })]
      return {values: previousValues, events}
    }
  }))
}
```

1. `probe` 只返回预览。来源测试不应消费任务。
2. `resolveTarget(title, {a:'build-1', b:'build-2'})` 匹配唯一的注册短名。含汉字的短名须整体写在方括号中，如 `[测试机-2]` 或 `【工位A】`，以免把普通描述当成目标。多选、不匹配或重名返回 `null`。匹配后仍须核实权限、设备能力和占用。
3. `dispatch` 可以只推进设备任务并返回空事件。适配器必须保存已投递状态。调用失败时保留原有游标，重试前核实原任务，防止重复执行。
4. 固定提示词、工作流、只读权限和请求标识会在发出事件前复核。相同事件在同一批次中合并，冲突的事件会拒绝整个批次。轮询成功不能证明已启动会话。
5. 使用 `review.find(state, id)` 找回流程，核对来源、工作流和任务标识。再调用 `sdk.reviewProgress(state, flow, step)` 获取本轮的 `sessionId` 和已应用的 `receipt`。仅在流程结束且回执符合成功条件时标记成功。未取得证据时交由机主处理。

## 复测

在仓库根目录执行 `node --test test/dispatch-source.test.mjs`。示例使用合成数据，不向设备或模型发起真实调用。
