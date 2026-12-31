/**
 * dsh-flowboard — Client half (the P1 panel).
 *
 * The panel shows four tabs over one same-origin API prefix:
 *
 *   | Tab       | Endpoint                                  |
 *   | --------- | ----------------------------------------- |
 *   | Sources   | `GET  /flowboard/api/sources`             |
 *   | Workflows | `GET  /flowboard/api/workflows`           |
 *   | Running   | `GET  /flowboard/api/flows`               |
 *   | Events    | `GET  /flowboard/api/events`              |
 *
 * plus two write endpoints the panel owns: `POST /flowboard/api/sources/:id/toggle`
 * and `POST /flowboard/api/trigger`. Every answer comes from those endpoints
 * and nowhere else: the browser half never calls an upstream provider, never
 * reads a local file, and never writes to the DOM outside React.
 *
 * Constraints that shape this file:
 *
 *  1. This file is **not** an ES module. It has no import/export syntax; it
 *     hands a factory to `window.__ModuleLoader__.load()`, and the host
 *     injects React through `factory(require)`.
 *
 *  2. There is **no build step**. JSX is therefore unavailable — every
 *     element is `React.createElement` (aliased to `h` below).
 *
 *  3. The `sidebar.panellist` entry's `id` must be **exactly** the `main`
 *     slot's `key`. When they differ, clicking the sidebar glyph does
 *     nothing at all and reports no error. `PANEL_KEY` below is the single
 *     source of truth for both, so they cannot drift apart.
 *
 *  4. Styling uses host theme tokens only (`--dsw-alias-*`), so the panel
 *     follows the light and dark themes without a stylesheet of its own.
 *
 *  5. No iframe, no SSE, no WebSocket. The panel polls every three seconds,
 *     and only while it is mounted — that is, while the panel is the open
 *     main-column entry.
 *
 * @module dsh-flowboard/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-flowboard',

  factory(require) {
    const React = require('react')
    const h = React.createElement

    /**
     * Sidebar id and main-panel key. One value, two registrations.
     * @type {string}
     */
    const PANEL_KEY = 'flowboard'

    /**
     * Locale namespace owned by this plugin.
     * @type {string}
     */
    const NS = 'flowboard'

    /**
     * The prefix of the Host routes that answer the panel.
     * @type {string}
     */
    const API_PREFIX = '/flowboard/api'

    /**
     * How often the open tab refreshes itself, in milliseconds.
     * @type {number}
     */
    const POLL_INTERVAL_MS = 3000

    /**
     * How many audit records the events tab asks for at once.
     * @type {number}
     */
      const EVENT_LIMIT = 200

      /**
       * How many preview rows the collapsed view shows at once, and how many
       * rows of one row's value the folded view keeps.
       * @type {number}
       */
      const PREVIEW_ROW_LIMIT = 12

    /**
     * The prefix of every control's `id` and `name`.
     *
     * A form control without an id or a name is announced without a label by
     * assistive technology and is ignored by browser autofill. The panel
     * builds both from one prefix plus the field name, so they are stable
     * across polls and unique within the open form.
     * @type {string}
     */
    const CONTROL_PREFIX = 'flowboard'

    /**
     * The tab ids, in the order the tab bar shows them.
     * @type {string[]}
     */
    const TABS = ['sources', 'workflows', 'flows', 'events']

    /**
     * The host context of this plugin.
     *
     * The panel component needs one host capability — the workspace
     * navigation face that opens a native session — and the slot props do
     * not carry it. A module-level reference is the smallest way to hand it
     * over: it lives in the browser only, it is never serialized, and it is
     * replaced (not mutated) when the plugin reloads.
     *
     * @type {object|null}
     */
    let hostCtx = null

    /**
     * The dictionaries.
     *
     * Every user-visible string of the panel lives here, in both languages,
     * and is read through the locale service so it follows the reader's
     * language. The two dictionaries carry the same key set: a missing key
     * would render as the raw key.
     */
    const DICTS = {
      zh: {
        label: '流程看板',
        title: '流程看板',
        intro: '一次事件 = 一个 DSH 原生会话。',
        'tab.sources': '来源',
        'tab.workflows': '工作流',
        'tab.flows': '运行中',
        'tab.events': '事件',
        loading: '加载中…',
        empty: '暂无数据',
        unknown: '未知',
        'source.enable': '启用',
        'source.disable': '停用',
        'source.enabled': '已启用',
        'source.disabled': '已停用',
        'source.kind': '类型',
        'source.id': '标识',
        'source.events': '事件数',
        'source.lastEvent': '最近事件',
        'source.lastError': '最近错误',
        'source.never': '从未',
        'source.toggleFailed': '切换来源失败',
        'source.error': '配置错误',
        'source.new': '新建来源',
        'source.edit': '编辑',
        'source.remove': '删除',
        'source.removeConfirm': '确认删除',
        'source.removeCancel': '取消删除',
        'source.test': '测试',
        'source.testing': '测试中…',
        'source.save': '保存',
        'source.saving': '保存中…',
        'source.cancel': '取消',
        'source.formNew': '新建来源',
        'source.formEdit': '编辑来源 {id}',
        'source.kindPick': '先选择来源类型',
        'source.kind.http-poll': 'HTTP 轮询',
        'source.kind.fs-watch': '目录监视',
        'source.created': '来源已创建：{id}',
        'source.updated': '来源已更新：{id}',
        'source.removed': '来源已删除：{id}',
        'source.saveFailed': '保存来源失败',
        'source.removeFailed': '删除来源失败',
        'source.testFailed': '测试失败',
        'source.testOk': '测试通过',
        'source.testStatus': '状态码',
        'source.testLatency': '耗时',
        'source.testPreview': '预览',
        'source.testError': '错误',
        'source.tokenEnvHint': '只填写环境变量名（例如 MY_TOKEN）；面板不显示也不保存 token 值。',
        'source.baselineReady': '基线已建立：首次轮询只记录当前状态，不产生事件；发生变更后才会出现事件',
        'source.baselineUnknown': '尚无事件（首次轮询仅建立基线）',
        'source.noTokenWithName': '未取得网关令牌：请设置环境变量 {name}',
        'source.noTokenWithoutName': '请在来源配置中填写令牌环境变量名',
        'source.previewExpand': '展开全部（{count} 项）',
        'source.previewCollapse': '收起',
        'source.previewCopy': '复制 JSON',
        'source.previewCopied': '已复制 JSON',
        'source.previewCopyFallback': '已选中 JSON，请手动复制',
        'source.previewEmpty': '预览为空',
        'source.builtinNote': '内置来源只能改名和开关。',
        'source.removeBuiltin': '内置来源不可删除',
        'source.applyHint': '保存后立即生效，不需要重启 DSH。',
        'source.idPrefixHint': '标识由来源类型自动生成（{id}）。',
        'form.id': '标识',
        'form.label': '名称',
        'form.enabled': '启用',
        'form.url': '地址',
        'form.method': '方法',
        'form.tokenEnv': '凭据环境变量',
        'form.intervalMs': '轮询间隔（毫秒）',
        'form.path': '数据路径',
        'form.conditionPath': '条件路径',
        'form.conditionOp': '条件运算符',
        'form.conditionValue': '条件值',
        'form.subjectKind': '主体类型',
        'form.subjectIdPath': '主体标识路径',
        'form.titlePath': '标题路径',
        'form.promptTemplate': '提示词模板',
        'form.workspacePath': '工作目录',
        'form.workflow': '工作流',
        'form.agentPreset': '智能体预设',
        'form.permissionPreset': '权限预设',
        'form.watch': '监视目录',
        'form.filter': '路径过滤',
        'form.debounceMs': '防抖（毫秒）',
        'form.maxWaitMs': '最长等待（毫秒）',
        'form.maxPending': '最大积压数',
        'form.allowBroadWatch': '允许监视宽泛目录',
        'form.titleTemplate': '标题模板',
        'trigger.heading': '手动触发',
        'trigger.intro': '手动触发会为下面这件事开一条流程，运行落在 DSH 原生会话里。',
        'trigger.subjectKind': '主体类型',
        'trigger.subjectId': '主体标识',
        'trigger.title': '标题',
        'trigger.prompt': '提示词',
        'trigger.workflow': '工作流',
        'trigger.workflowDefault': '（默认工作流）',
        'trigger.permission': '本次新流程使用 DSH 默认权限 {name}（沙箱 {sandbox}，审批 {approval}）',
        'trigger.scope': '内置模板默认只读。勾选后只影响本次新流程中可选的步骤。明确指定权限的步骤及已有会话保持原设置。',
        'trigger.unavailable': '未能核对机主默认权限。内置模板保持只读。',
        'workflow.choice': '默认只读，允许机主选择 DSH 默认权限',
        'trigger.workspacePath': '工作目录',
        'trigger.submit': '触发',
        'trigger.submitting': '触发中…',
        'trigger.accepted': '已受理：流程 {flowId} 进入步骤 {step}。',
        'trigger.merged': '已并入正在运行的流程 {flowId}（{reason}）。',
        'trigger.ignored': '未受理：{reason}{detail}',
        'trigger.failed': '触发失败',
        'trigger.placeholder.kind': '如 issue',
        'trigger.placeholder.subject': '如 #123',
        'trigger.placeholder.title': '这次事件的一句话标题',
        'trigger.placeholder.prompt': '交给智能体的提示词',
        'trigger.placeholder.path': '工作目录的绝对路径',
        'workflow.entry': '入口',
        'workflow.origin': '来源',
        'workflow.originSystem': '系统',
        'workflow.originUser': '用户',
        'workflow.steps': '步骤',
        'workflow.error': '加载错误',
        'workflow.disabled': '未启用',
        'workflow.onPass': '通过后',
        'workflow.onFail': '失败后',
        'workflow.maxRuns': '最大轮次',
        'workflow.timeout': '超时',
        'workflow.once': '仅一次',
        'workflow.enabled': '已启用',
        'workflow.agentPreset': '智能体预设',
        'workflow.permissionPreset': '权限预设',
        'workflow.stepCount': '{count} 个步骤',
        'workflow.showSteps': '展开步骤',
        'workflow.hideSteps': '收起步骤',
        'workflow.intro': '每条流程都可展开查看步骤摘要；来源与手动触发可从这里选择工作流。',
        'form.workflowDefault': '（默认工作流）',
        'form.workflowHint': '工作流来自 GET /workflows；留空使用默认工作流。',
        'flow.subject': '主体',
        'flow.workflow': '工作流',
        'flow.step': '当前步骤',
        'flow.round': '轮次',
        'flow.updated': '更新时间',
        'flow.session': '会话',
        'flow.open': '打开会话',
        'flow.sessionPending': '会话待绑定',
        'flow.cause': '失败归因',
        'flow.noCause': '未记录归因',
        'flow.delivery': '人工待办',
        'flow.noDelivery': '无待办记录',
        'flow.deliveryOnce': '已问过一次',
        'flow.deliveryMany': '已问 {count} 次',
        'flow.openFailed': '打开会话失败',
        'flow.openUnavailable': '本机没有可用的会话导航能力',
        'flow.opened': '已打开会话',
        'flow.eventsOnly': '只看该流程的事件',
        'flow.status.running': '运行中',
        'flow.status.waiting_human': '等待人工',
        'flow.status.done': '已完成',
        'flow.status.abandoned': '已放弃',
        'flow.status.other': '未知状态',
        'flow.retry': '重试',
        'flow.retrying': '重试中…',
        'flow.retryOk': '已重试：流程 {flowId} 重新执行步骤 {step}（第 {round} 轮）。',
        'flow.retryFailed': '重试被拒绝',
        'flow.retryDisabled.running': '该流程仍在运行：运行中的流程是忙碌的（flow_busy）。',
        'flow.retryDisabled.done': '该流程已经完成：已完成的流程不能重试（flow_not_retryable）。',
        'flow.retryDisabled.abandoned': '该流程已被放弃：已放弃的流程不能重试（flow_not_retryable）。',
        'flow.retryDisabled.other': '该流程当前不能重试（flow_not_retryable）。',
        'flow.retryCode.flow_busy': '流程忙碌：它仍在运行，或已有一个重试在途。',
        'flow.retryCode.flow_not_retryable': '流程不能重试：它已结束、已放弃，或其步骤不能再运行。',
        'flow.retryCode.retry_failed': '重试已被接受，但步骤没能启动。',
        'flow.retryCode.unknown_flow': '没有流程带这个 id。',
        'flow.retryCode.forbidden': '只有本机 owner 可以重试流程。',
        'flow.causeBadge': '失败归因：{cause}',
        'flow.modelNotReady': '模型未就绪：没有可用的模型 provider 时，会话不会产出结构化回执，因此常出现 report_missing。请先在下方设置模型，再重试。',
        'flow.modelSettings': '去设置模型',
        'flow.modelSettingsHint': '在「设置 → 模型」配置 provider 凭据或选择模型后，回到运行中点「重试」。',
        'flow.pending.heading': '待处理通知',
        'flow.pending.intro': '下面这些流程正在等待人工。重试会重新执行当前步骤。',
        'flow.pending.empty': '没有等待人工的流程。',
        'flow.pending.count': '已问 {count} 次',
        'flow.pending.countOnce': '已问过一次',
        'flow.pending.waiting': '已等待 {duration}',
        'flow.pending.subject': '主体',
        'flow.pending.step': '步骤',
        'flow.pending.cause': '归因',
        'flow.pending.since': '开始于',
        'events.filter': '按流程过滤',
        'events.filterPlaceholder': '流程 id',
        'events.clear': '清除过滤',
        'events.autoScroll': '自动滚动',
        'events.paused': '已暂停自动滚动',
        'events.time': '时间',
        'events.event': '事件',
        'events.flow': '流程',
        'events.subject': '主体',
        'events.step': '步骤',
        'events.verdict': '结论',
        'events.failureKind': '失败归因',
        'events.errorCause': '错误原因',
        'events.detail': '详情',
        'events.empty': '没有事件',
        'events.limit': '最多显示 {count} 条',
        'events.event.flow.retried': '已重试',
        'events.event.source.error': '来源错误',
        'events.event.flow.waiting_human': '等待人工',
        'events.event.flow.advanced': '已推进',
        'events.event.flow.done': '已完成',
        'events.event.flow.abandoned': '已放弃',
        'events.event.flow.started': '已启动',
        'events.event.flow.step_started': '步骤开始',
        'events.event.flow.step_reported': '步骤回执',
        'events.event.event.received': '事件已接收',
        'events.event.event.deduplicated': '事件已去重',
        'events.event.event.ignored': '事件被忽略',
        'events.event.flow.retried.detail': '该步骤在第 {round} 轮重新执行。',
        'events.event.source.error.detail': '该来源失败并进入降级状态。',
        'events.source': '来源',
      },
      en: {
        label: 'Flowboard',
        title: 'Flowboard',
        intro: 'One event becomes one native DSH session.',
        'tab.sources': 'Sources',
        'tab.workflows': 'Workflows',
        'tab.flows': 'Running',
        'tab.events': 'Events',
        loading: 'Loading…',
        empty: 'Nothing here yet',
        unknown: 'Unknown',
        'source.enable': 'Enable',
        'source.disable': 'Disable',
        'source.enabled': 'Enabled',
        'source.disabled': 'Disabled',
        'source.kind': 'Kind',
        'source.id': 'Id',
        'source.events': 'Events',
        'source.lastEvent': 'Last event',
        'source.lastError': 'Last error',
        'source.never': 'Never',
        'source.toggleFailed': 'The source could not be toggled',
        'source.error': 'Configuration error',
        'source.new': 'New source',
        'source.edit': 'Edit',
        'source.remove': 'Remove',
        'source.removeConfirm': 'Confirm removal',
        'source.removeCancel': 'Keep it',
        'source.test': 'Test',
        'source.testing': 'Testing…',
        'source.save': 'Save',
        'source.saving': 'Saving…',
        'source.cancel': 'Cancel',
        'source.formNew': 'New source',
        'source.formEdit': 'Edit source {id}',
        'source.kindPick': 'Pick a source kind first',
        'source.kind.http-poll': 'HTTP polling',
        'source.kind.fs-watch': 'Directory watching',
        'source.created': 'The source was created: {id}',
        'source.updated': 'The source was updated: {id}',
        'source.removed': 'The source was removed: {id}',
        'source.saveFailed': 'The source could not be saved',
        'source.removeFailed': 'The source could not be removed',
        'source.testFailed': 'The test failed',
        'source.testOk': 'The test succeeded',
        'source.testStatus': 'Status',
        'source.testLatency': 'Latency',
        'source.testPreview': 'Preview',
        'source.testError': 'Error',
        'source.tokenEnvHint': 'Name an environment variable only (e.g. MY_TOKEN); the panel never shows or stores a token value.',
        'source.baselineReady': 'Baseline established: the first poll only records the current state and emits no events; events appear after something changes',
        'source.baselineUnknown': 'No events yet (the first poll only establishes a baseline)',
        'source.noTokenWithName': 'No gateway token available: set the environment variable {name}',
        'source.noTokenWithoutName': 'Name a token environment variable in the source configuration',
        'source.previewExpand': 'Show all ({count} items)',
        'source.previewCollapse': 'Collapse',
        'source.previewCopy': 'Copy JSON',
        'source.previewCopied': 'JSON copied',
        'source.previewCopyFallback': 'JSON selected; copy it manually',
        'source.previewEmpty': 'The preview is empty',
        'source.builtinNote': 'A built-in source can only be renamed and switched.',
        'source.removeBuiltin': 'A built-in source cannot be removed',
        'source.applyHint': 'A saved source takes effect right away; no DSH restart is needed.',
        'source.idPrefixHint': 'The id is generated from the source kind ({id}).',
        'form.id': 'Id',
        'form.label': 'Label',
        'form.enabled': 'Enabled',
        'form.url': 'URL',
        'form.method': 'Method',
        'form.tokenEnv': 'Credential environment variable',
        'form.intervalMs': 'Poll interval (ms)',
        'form.path': 'Data path',
        'form.conditionPath': 'Condition path',
        'form.conditionOp': 'Condition operator',
        'form.conditionValue': 'Condition value',
        'form.subjectKind': 'Subject kind',
        'form.subjectIdPath': 'Subject id path',
        'form.titlePath': 'Title path',
        'form.promptTemplate': 'Prompt template',
        'form.workspacePath': 'Workspace path',
        'form.workflow': 'Workflow',
        'form.agentPreset': 'Agent preset',
        'form.permissionPreset': 'Permission preset',
        'form.watch': 'Watched directory',
        'form.filter': 'Path filter',
        'form.debounceMs': 'Debounce (ms)',
        'form.maxWaitMs': 'Max wait (ms)',
        'form.maxPending': 'Max pending',
        'form.allowBroadWatch': 'Allow a broad watched directory',
        'form.titleTemplate': 'Title template',
        'trigger.heading': 'Manual trigger',
        'trigger.intro': 'A manual trigger opens a flow for the thing below; it runs in a native DSH session.',
        'trigger.subjectKind': 'Subject kind',
        'trigger.subjectId': 'Subject id',
        'trigger.title': 'Title',
        'trigger.prompt': 'Prompt',
        'trigger.workflow': 'Workflow',
        'trigger.workflowDefault': '(default workflow)',
        'trigger.permission': 'Use the DSH default for this new flow · {name} (sandbox {sandbox}, approval {approval})',
        'trigger.scope': 'Built-in templates default to read-only. This choice applies only to eligible steps in this new flow. Explicit step permissions and existing sessions stay unchanged.',
        'trigger.unavailable': 'Owner default unavailable. Built-in templates remain read-only.',
        'workflow.choice': 'Read-only by default, with an owner option to use the DSH default',
        'trigger.workspacePath': 'Workspace path',
        'trigger.submit': 'Trigger',
        'trigger.submitting': 'Triggering…',
        'trigger.accepted': 'Accepted: flow {flowId} started step {step}.',
        'trigger.merged': 'Merged into the running flow {flowId} ({reason}).',
        'trigger.ignored': 'Not accepted: {reason}{detail}',
        'trigger.failed': 'The trigger failed',
        'trigger.placeholder.kind': 'e.g. issue',
        'trigger.placeholder.subject': 'e.g. #123',
        'trigger.placeholder.title': 'A one-line title for this event',
        'trigger.placeholder.prompt': 'The prompt handed to the agent',
        'trigger.placeholder.path': 'Absolute path of the working directory',
        'workflow.entry': 'Entry',
        'workflow.origin': 'Origin',
        'workflow.originSystem': 'System',
        'workflow.originUser': 'User',
        'workflow.steps': 'Steps',
        'workflow.error': 'Load error',
        'workflow.disabled': 'Disabled',
        'workflow.onPass': 'On pass',
        'workflow.onFail': 'On fail',
        'workflow.maxRuns': 'Max runs',
        'workflow.timeout': 'Timeout',
        'workflow.once': 'Once',
        'workflow.enabled': 'Enabled',
        'workflow.agentPreset': 'Agent preset',
        'workflow.permissionPreset': 'Permission preset',
        'workflow.stepCount': '{count} steps',
        'workflow.showSteps': 'Show steps',
        'workflow.hideSteps': 'Hide steps',
        'workflow.intro': 'Expand a workflow to see its step summary; sources and manual triggers pick a workflow from the same list.',
        'form.workflowDefault': '(default workflow)',
        'form.workflowHint': 'Workflows come from GET /workflows; leaving this empty uses the default workflow.',
        'flow.subject': 'Subject',
        'flow.workflow': 'Workflow',
        'flow.step': 'Current step',
        'flow.round': 'Round',
        'flow.updated': 'Updated',
        'flow.session': 'Session',
        'flow.open': 'Open session',
        'flow.sessionPending': 'Session pending binding',
        'flow.cause': 'Failure cause',
        'flow.noCause': 'No cause recorded',
        'flow.delivery': 'Delivery',
        'flow.noDelivery': 'No delivery recorded',
        'flow.deliveryOnce': 'Asked once',
        'flow.deliveryMany': 'Asked {count} times',
        'flow.openFailed': 'The session could not be opened',
        'flow.openUnavailable': 'This machine has no session navigation face',
        'flow.opened': 'The session was opened',
        'flow.eventsOnly': "Show this flow's events",
        'flow.status.running': 'Running',
        'flow.status.waiting_human': 'Waiting for a human',
        'flow.status.done': 'Done',
        'flow.status.abandoned': 'Abandoned',
        'flow.status.other': 'Unknown status',
        'flow.retry': 'Retry',
        'flow.retrying': 'Retrying…',
        'flow.retryOk': 'Retried: flow {flowId} runs step {step} again (round {round}).',
        'flow.retryFailed': 'The retry was refused',
        'flow.retryDisabled.running': 'This flow is still running: a running flow is busy (flow_busy).',
        'flow.retryDisabled.done': 'This flow is already done: a finished flow cannot be retried (flow_not_retryable).',
        'flow.retryDisabled.abandoned': 'This flow was abandoned: an abandoned flow cannot be retried (flow_not_retryable).',
        'flow.retryDisabled.other': 'This flow cannot be retried right now (flow_not_retryable).',
        'flow.retryCode.flow_busy': 'The flow is busy: it is still running, or a retry is already in flight.',
        'flow.retryCode.flow_not_retryable': 'The flow cannot be retried: it is finished, abandoned, or its step cannot run again.',
        'flow.retryCode.retry_failed': 'The retry was accepted but the step could not start.',
        'flow.retryCode.unknown_flow': 'No flow carries this id.',
        'flow.retryCode.forbidden': 'Only the owner of this host may retry a flow.',
        'flow.causeBadge': 'Failure cause: {cause}',
        'flow.modelNotReady': 'Model not ready: without an available model provider a session cannot produce a structured receipt, so report_missing is common. Set up a model below, then retry.',
        'flow.modelSettings': 'Set up a model',
        'flow.modelSettingsHint': 'Configure a provider credential or pick a model under Settings → Models, then come back to Running and click Retry.',
        'flow.pending.heading': 'Pending notifications',
        'flow.pending.intro': 'These flows are waiting for a human. Retrying runs the current step again.',
        'flow.pending.empty': 'Nothing is waiting for a human.',
        'flow.pending.count': 'Asked {count} times',
        'flow.pending.countOnce': 'Asked once',
        'flow.pending.waiting': 'Waiting {duration}',
        'flow.pending.subject': 'Subject',
        'flow.pending.step': 'Step',
        'flow.pending.cause': 'Cause',
        'flow.pending.since': 'Since',
        'events.filter': 'Filter by flow',
        'events.filterPlaceholder': 'flow id',
        'events.clear': 'Clear filter',
        'events.autoScroll': 'Auto-scroll',
        'events.paused': 'Auto-scroll paused',
        'events.time': 'Time',
        'events.event': 'Event',
        'events.flow': 'Flow',
        'events.subject': 'Subject',
        'events.step': 'Step',
        'events.verdict': 'Verdict',
        'events.failureKind': 'Failure kind',
        'events.errorCause': 'Error cause',
        'events.detail': 'Detail',
        'events.empty': 'No events',
        'events.limit': 'At most {count} records',
        'events.event.flow.retried': 'Retried',
        'events.event.source.error': 'Source error',
        'events.event.flow.waiting_human': 'Waiting for a human',
        'events.event.flow.advanced': 'Advanced',
        'events.event.flow.done': 'Done',
        'events.event.flow.abandoned': 'Abandoned',
        'events.event.flow.started': 'Started',
        'events.event.flow.step_started': 'Step started',
        'events.event.flow.step_reported': 'Step reported',
        'events.event.event.received': 'Event received',
        'events.event.event.deduplicated': 'Event deduplicated',
        'events.event.event.ignored': 'Event ignored',
        'events.event.flow.retried.detail': 'The step runs again in round {round}.',
        'events.event.source.error.detail': 'The source failed and was degraded.',
        'events.source': 'Source',
      },
    }

    /* ------------------------------------------------------------------ *
     * Style fragments
     *
     * Only host theme tokens are used, so the panel follows the light and
     * dark themes. No stylesheet is registered: the panel is inline styles
     * on a handful of elements.
     * ------------------------------------------------------------------ */

    const S = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        padding: 16,
        minWidth: 0,
        minHeight: 0,
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
      },
      heading: { margin: 0, fontSize: 16, fontWeight: 600 },
      subtle: { margin: 0, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      tabs: { display: 'flex', gap: 4, flexWrap: 'wrap' },
      tab: {
        appearance: 'none',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-secondary)',
        borderRadius: 6,
        padding: '4px 10px',
        fontSize: 12,
        cursor: 'pointer',
      },
      tabActive: {
        border: '1px solid var(--dsw-alias-brand-primary)',
        background: 'var(--dsw-alias-interactive-bg-active)',
        color: 'var(--dsw-alias-label-primary)',
        fontWeight: 600,
      },
      body: {
        flex: '1 1 auto',
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      },
      card: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 8,
        background: 'var(--dsw-alias-bg-layer-1)',
        padding: 10,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      field: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 },
      label: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
      input: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 6,
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        padding: '4px 8px',
        fontSize: 12,
        fontFamily: 'inherit',
        minWidth: 0,
      },
      button: {
        appearance: 'none',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 6,
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        padding: '3px 10px',
        fontSize: 12,
        fontFamily: 'inherit',
        cursor: 'pointer',
      },
      buttonPrimary: {
        appearance: 'none',
        border: '1px solid var(--dsw-alias-button-primary-fill)',
        borderRadius: 6,
        background: 'var(--dsw-alias-button-primary-fill)',
        color: 'var(--dsw-alias-label-primary-foreground)',
        padding: '4px 12px',
        fontSize: 12,
        fontFamily: 'inherit',
        cursor: 'pointer',
      },
      buttonDisabled: { opacity: 0.45, cursor: 'default' },
      error: { margin: 0, fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' },
      notice: { margin: 0, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
      grid: {
        display: 'grid',
        gridTemplateColumns: 'auto 1fr',
        gap: '2px 10px',
        fontSize: 12,
        minWidth: 0,
      },
      badge: {
        fontSize: 11,
        borderRadius: 999,
        padding: '1px 8px',
        border: '1px solid var(--dsw-alias-border-l2)',
        color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'nowrap',
      },
      list: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 },
      eventList: {
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        maxHeight: 460,
        overflowY: 'auto',
        minWidth: 0,
      },
      event: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 6,
        padding: '6px 8px',
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        minWidth: 0,
      },
      eventHead: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' },
      badgeError: {
        fontSize: 11,
        borderRadius: 999,
        padding: '1px 8px',
        border: '1px solid var(--dsw-alias-state-error-primary)',
        color: 'var(--dsw-alias-state-error-primary)',
        whiteSpace: 'nowrap',
      },
      badgeWarn: {
        fontSize: 11,
        borderRadius: 999,
        padding: '1px 8px',
        border: '1px solid var(--dsw-alias-state-warn-primary)',
        color: 'var(--dsw-alias-state-warn-primary)',
        whiteSpace: 'nowrap',
      },
      formGrid: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
        gap: 10,
      },
      formFull: { gridColumn: '1 / -1' },
      inlineCheck: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 },
      pre: {
        margin: 0,
        fontSize: 11,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        maxHeight: 160,
        overflowY: 'auto',
      },
      // The preview's key/value list. Both columns can shrink; long keys wrap
      // onto several lines and long values scroll inside their own <pre>, so
      // a narrow panel never receives one long escaped JSON string.
      previewList: {
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        minWidth: 0,
        maxHeight: 320,
        overflowY: 'auto',
      },
      previewRow: {
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr)',
        gap: '1px 6px',
        minWidth: 0,
      },
      previewKey: {
        fontSize: 11,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        color: 'var(--dsw-alias-label-secondary)',
        overflowWrap: 'anywhere',
        whiteSpace: 'normal',
        minWidth: 0,
      },
      previewValue: {
        margin: 0,
        fontSize: 11,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        whiteSpace: 'pre',
        overflowX: 'auto',
        maxWidth: '100%',
        minWidth: 0,
      },
      previewActions: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
      // No stylesheet is registered: these inline styles apply at every
      // width, so a window narrower than 480px never falls back to one long
      // escaped JSON badge. Only host theme tokens are used, as everywhere
      // else in the panel.
    }

    /* ------------------------------------------------------------------ *
     * Small helpers
     * ------------------------------------------------------------------ */

    /**
     * Read a trimmed non-empty string.
     *
     * @param {unknown} value - the candidate value
     * @returns {string} the trimmed string, or the empty string
     */
    function readString(value) {
      if (typeof value !== 'string') return ''
      return value.trim()
    }

    /**
     * Build the `id` and `name` of one form control.
     *
     * A field name may carry a path (`condition.path`); both attributes are
     * slugged so the DOM id stays a plain, stable token while `name` keeps
     * the field's own spelling for autofill and a11y tooling.
     *
     * @param {string} scope - the form the control belongs to
     * @param {string} field - the field name
     * @returns {{ id: string, name: string }} the attributes
     */
    function controlIdentity(scope, field) {
      const slug = String(field).replace(/[^A-Za-z0-9._-]+/g, '-')
      return {
        id: `${CONTROL_PREFIX}-${scope}-${slug}`,
        name: `${CONTROL_PREFIX}.${scope}.${field}`,
      }
    }

    /**
     * Render one value as text, or a placeholder when it is missing.
     *
     * @param {unknown} value - the candidate value
     * @param {string} fallback - the text shown when the value is missing
     * @returns {string} the text
     */
    function text(value, fallback) {
      const trimmed = readString(value)
      return trimmed === '' ? fallback : trimmed
    }

    /**
     * Format one epoch timestamp as a local time.
     *
     * @param {unknown} value - epoch milliseconds
     * @returns {string} the formatted time, or the empty string
     */
    function formatTime(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return ''
      try {
        return new Date(value).toLocaleString()
      } catch {
        return new Date(value).toISOString()
      }
    }

    /**
     * Turn one preview item into a list of key/value rows.
     *
     * The Host's preview is an array of short strings; most of them are a
     * pretty-printed JSON projection of one upstream item. Parsing those
     * strings here is a display-only operation: the panel never changes the
     * envelope and never re-serializes the whole array into one badge. A
     * string that is not JSON becomes one row whose key is its position.
     *
     * @param {unknown} preview - the Host's preview answer
     * @returns {{ key: string, value: string, previewIndex: number }[]} the rows
     */
    function previewRows(preview) {
      const items = Array.isArray(preview) ? preview : [preview]
      /** @type {{ key: string, value: string, previewIndex: number }[]} */
      const rows = []
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index]
        let parsed
        if (typeof item === 'string') {
          try {
            parsed = JSON.parse(item)
          } catch {
            parsed = undefined
          }
        }
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [key, value] of Object.entries(parsed)) {
            rows.push({ key, value: renderPreviewValue(value), previewIndex: index })
          }
        } else {
          rows.push({
            key: `[${index + 1}]`,
            value: renderPreviewValue(parsed === undefined ? item : parsed),
            previewIndex: index,
          })
        }
      }
      return rows
    }

    /**
     * Render one preview value as scrollable text.
     *
     * Scalars stay readable; nested values are pretty-printed with the same
     * bounded depth as the projection, so no row can hold an unbounded dump.
     *
     * @param {unknown} value - one value of a preview row
     * @returns {string} the text of the row's <pre>
     */
    function renderPreviewValue(value) {
      if (typeof value === 'string') return value
      if (value === null || value === undefined || typeof value !== 'object') return String(value)
      try {
        return JSON.stringify(value, null, 2)
      } catch {
        return String(value)
      }
    }

    /**
     * Build the text handed to the clipboard and to the fallback selection.
     *
     * It is the Host's preview array serialized once, on demand: no escaped
     * JSON string is ever placed inside a badge or other visible element.
     *
     * @param {unknown} preview - the Host's preview answer
     * @returns {string} pretty-printed JSON text
     */
    function previewJsonText(preview) {
      try {
        return JSON.stringify(Array.isArray(preview) ? preview : [preview], null, 2)
      } catch {
        return String(preview)
      }
    }

    /**
     * Read the error code of one probe answer, if it carries one.
     *
     * @param {object} answer - the probe answer
     * @returns {string} the code, or the empty string
     */
    function probeErrorCode(answer) {
      if (answer.error !== null && typeof answer.error === 'object' && typeof answer.error.code === 'string') {
        return answer.error.code.trim()
      }
      return ''
    }

    /**
     * Format one epoch timestamp as a local clock time.
     *
     * @param {unknown} value - epoch milliseconds
     * @returns {string} the formatted time, or the empty string
     */
    function formatClock(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return ''
      try {
        return new Date(value).toLocaleTimeString()
      } catch {
        return new Date(value).toISOString()
      }
    }

    /**
     * Build the URL of one API endpoint.
     *
     * The panel is served by the same host that answers the API, so a
     * same-origin URL is enough; an explicit origin keeps the request
     * well-formed when the page itself was loaded from an opaque origin.
     *
     * @param {string} path - the path below the API prefix
     * @param {Record<string, string | number | undefined>} [query] - query parameters
     * @returns {string} the absolute or relative URL
     */
    function apiUrl(path, query) {
      const target = `${API_PREFIX}${path}`
      const origin = globalThis.location && globalThis.location.origin
      if (origin === undefined || origin === '' || origin === 'null') return target
      let url
      try {
        url = new URL(target, origin)
      } catch {
        return target
      }
      for (const [key, value] of Object.entries(query ?? {})) {
        if (value === undefined || value === null || value === '') continue
        url.searchParams.set(key, String(value))
      }
      return url.toString()
    }

    /**
     * Call one API endpoint and unwrap its envelope.
     *
     * The Host answers every endpoint with `{ ok: true, data }` or
     * `{ ok: false, error: { code, message } }`. A non-JSON answer means the
     * route is not there (the plugin was updated but the host was not
     * restarted), which is worth saying out loud.
     *
     * @param {string} method - the HTTP method
     * @param {string} path - the path below the API prefix
     * @param {{ body?: unknown, query?: Record<string, string | number | undefined> }} [options] - request options
     * @returns {Promise<any>} the unwrapped payload
     * @throws {Error} when the endpoint refused or answered something else
     */
    async function call(method, path, options) {
      const settings = options ?? {}
      /** @type {Record<string, string>} */
      const headers = { accept: 'application/json' }
      /** @type {RequestInit} */
      const init = { method, headers }
      if (settings.body !== undefined) {
        headers['content-type'] = 'application/json'
        if (path === '/trigger' && settings.body?.hostPermission) headers['x-flowboard-owner-permission'] = '1'
        init.body = JSON.stringify(settings.body)
      }
      const response = await fetch(apiUrl(path, settings.query), init)
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (payload !== null && typeof payload === 'object' && payload.ok === true) return payload.data
      if (payload !== null && typeof payload === 'object' && payload.ok === false) {
        const failure = payload.error ?? {}
        const error = new Error(text(failure.message, 'the request failed'))
        error.code = text(failure.code, 'error')
        error.status = response.status
        throw error
      }
      const error = new Error(`the endpoint answered ${response.status}`)
      error.code = 'bad_response'
      error.status = response.status
      throw error
    }

    /**
     * Call one GET endpoint.
     *
     * @param {string} path - the path below the API prefix
     * @param {Record<string, string | number | undefined>} [query] - query parameters
     * @returns {Promise<any>} the unwrapped payload
     */
    function apiGet(path, query) {
      return call('GET', path, { query })
    }

    /**
     * Call one POST endpoint.
     *
     * @param {string} path - the path below the API prefix
     * @param {unknown} body - the request body
     * @returns {Promise<any>} the unwrapped payload
     */
    function apiPost(path, body) {
      return call('POST', path, { body })
    }

    /**
     * Read a list out of a payload that may be a list or a wrapper.
     *
     * @param {unknown} payload - the endpoint payload
     * @returns {object[]} the list
     */
    function asList(payload) {
      if (Array.isArray(payload)) return payload
      if (payload !== null && typeof payload === 'object' && Array.isArray(payload.items)) return payload.items
      return []
    }

    /**
     * Render the Delivery summary of one waiting flow.
     *
     * A Delivery says how often the same question has been asked. One
     * question is the normal case; more than one is a reminder, and the
     * panel says so.
     *
     * @param {unknown} delivery - the Delivery record
     * @param {Function} t - the translate function
     * @returns {object} the summary element
     */
    function deliverySummary(delivery, t) {
      if (delivery === null || delivery === undefined || typeof delivery !== 'object') {
        return h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('flow.noDelivery'))
      }
      const count = typeof delivery.count === 'number' ? delivery.count : 1
      const reason = readString(delivery.reason)
      const parts = [count === 1 ? t('flow.deliveryOnce') : t('flow.deliveryMany', { count })]
      if (reason !== undefined && reason !== '') parts.push(reason)
      return h(
        'span',
        { style: { color: 'var(--dsw-alias-state-warn-primary)' } },
        parts.join(' · '),
      )
    }

    /* ------------------------------------------------------------------ *
     * The source configuration form
     *
     * The form is **fielded**, not a JSON text box: every field of the
     * kind is its own control, so a reader sees what a source does
     * instead of a blob of braces.
     *
     * The field table below is the panel's mirror of the Host's closed
     * field table (`src/lib/sources-config.js`). A field the Host does
     * not know is an error there, so the panel never offers one.
     *
     * The credential rule holds here too: the only credential-shaped
     * control is the **name** of an environment variable. The panel
     * never holds a token value, so there is nothing to leak.
     * ------------------------------------------------------------------ */

    /**
     * The kind of an HTTP polling source.
     * @type {string}
     */
    const HTTP_POLL_KIND = 'http-poll'

    /**
     * The kind of a directory-watching source.
     * @type {string}
     */
    const FS_WATCH_KIND = 'fs-watch'

    /**
     * The kinds a user may configure, in the order the picker shows them.
     * @type {string[]}
     */
    const USER_SOURCE_KINDS = Object.freeze([HTTP_POLL_KIND, FS_WATCH_KIND])

    /** Kinds registered by third-party bundles through `GET /source-kinds`. */
    let registeredKinds = []

    /** The locale currently bound by the host, used to label registered kinds. */
    let activeLocale = 'zh'

    /** @returns {string} the active locale key */
    function ctxLocale() {
      return activeLocale
    }

    /**
     * The closed condition operator set of the HTTP polling source.
     * @type {string[]}
     */
    const CONDITION_OPS = Object.freeze([
      'eq',
      'ne',
      'gt',
      'gte',
      'lt',
      'lte',
      'exists',
      'contains',
      'changed',
    ])

    /**
     * The HTTP methods the polling source may use.
     * @type {string[]}
     */
    const HTTP_METHODS = Object.freeze(['GET', 'POST'])

    /**
     * The fields every user source carries.
     *
     * The `id` and the `kind` are fixed: a source keeps its identity and
     * its kind for its whole life, so the form shows them read-only.
     */
    const COMMON_SOURCE_FIELDS = Object.freeze([
      { name: 'label', type: 'text', labelKey: 'form.label' },
      { name: 'enabled', type: 'boolean', labelKey: 'form.enabled' },
    ])

    /**
     * The fields of an HTTP polling source.
     *
     * The credential control is `tokenEnv`: it names an environment
     * variable, and the value behind it never reaches the panel.
     */
    const HTTP_POLL_SOURCE_FIELDS = Object.freeze([
      ...COMMON_SOURCE_FIELDS,
      { name: 'url', type: 'text', labelKey: 'form.url' },
      { name: 'method', type: 'select', labelKey: 'form.method', options: HTTP_METHODS },
      { name: 'tokenEnv', type: 'env', labelKey: 'form.tokenEnv' },
      { name: 'intervalMs', type: 'number', labelKey: 'form.intervalMs' },
      { name: 'path', type: 'text', labelKey: 'form.path' },
      { name: 'condition.path', type: 'text', labelKey: 'form.conditionPath' },
      { name: 'condition.op', type: 'select', labelKey: 'form.conditionOp', options: CONDITION_OPS },
      { name: 'condition.value', type: 'text', labelKey: 'form.conditionValue' },
      { name: 'subjectKind', type: 'text', labelKey: 'form.subjectKind' },
      { name: 'subjectIdPath', type: 'text', labelKey: 'form.subjectIdPath' },
      { name: 'titlePath', type: 'text', labelKey: 'form.titlePath' },
      { name: 'promptTemplate', type: 'text', labelKey: 'form.promptTemplate' },
      { name: 'workspacePath', type: 'text', labelKey: 'form.workspacePath' },
      { name: 'workflow', type: 'workflow', labelKey: 'form.workflow' },
      { name: 'agentPreset', type: 'text', labelKey: 'form.agentPreset' },
      { name: 'permissionPreset', type: 'text', labelKey: 'form.permissionPreset' },
    ])

    /**
     * The fields of a directory-watching source.
     */
    const FS_WATCH_SOURCE_FIELDS = Object.freeze([
      ...COMMON_SOURCE_FIELDS,
      { name: 'watch', type: 'text', labelKey: 'form.watch' },
      { name: 'filter', type: 'text', labelKey: 'form.filter' },
      { name: 'debounceMs', type: 'number', labelKey: 'form.debounceMs' },
      { name: 'maxWaitMs', type: 'number', labelKey: 'form.maxWaitMs' },
      { name: 'maxPending', type: 'number', labelKey: 'form.maxPending' },
      { name: 'allowBroadWatch', type: 'boolean', labelKey: 'form.allowBroadWatch' },
      { name: 'subjectKind', type: 'text', labelKey: 'form.subjectKind' },
      { name: 'titleTemplate', type: 'text', labelKey: 'form.titleTemplate' },
      { name: 'promptTemplate', type: 'text', labelKey: 'form.promptTemplate' },
      { name: 'workspacePath', type: 'text', labelKey: 'form.workspacePath' },
      { name: 'workflow', type: 'workflow', labelKey: 'form.workflow' },
      { name: 'agentPreset', type: 'text', labelKey: 'form.agentPreset' },
      { name: 'permissionPreset', type: 'text', labelKey: 'form.permissionPreset' },
    ])

    /**
     * Read the localized label of one registered kind.
     *
     * The registry answers `label: { zh, en }`. The panel does not hold a
     * table of platform-specific kinds: a kind without a label is shown
     * under its own id, never under a raw translation key.
     *
     * @param {object} entry - one entry of `GET /source-kinds`
     * @returns {string} the readable label
     */
    function kindLabelOf(entry) {
      if (entry === null || entry === undefined) return ''
      const label = entry.label
      if (label !== null && typeof label === 'object') {
        const localized = label[ctxLocale()] ?? label.en
        if (typeof localized === 'string' && localized !== '') return localized
      }
      return typeof entry.kind === 'string' ? entry.kind : ''
    }

    /**
     * Read the label a field descriptor carries.
     *
     * A registered kind may declare `label` as a literal string or as a
     * `{ zh, en }` map. A descriptor with neither falls back to the field
     * name — which is always readable — and never to `kind.<kind>.<field>`,
     * a key no dictionary owns.
     *
     * @param {object} field - the field descriptor
     * @returns {string} the label text
     */
    function fieldLabelOf(field) {
      const label = field.label
      if (typeof label === 'string' && label !== '') return label
      if (label !== null && typeof label === 'object') {
        const localized = label[ctxLocale()] ?? label.en
        if (typeof localized === 'string' && localized !== '') return localized
      }
      return typeof field.name === 'string' ? field.name : ''
    }

    /**
     * The field table of one source kind.
     *
     * @param {string} kind - the source kind
     * @returns {object[]} the fields, or an empty list for an unknown kind
     */
    function sourceFieldsOf(kind) {
      if (kind === HTTP_POLL_KIND) return HTTP_POLL_SOURCE_FIELDS
      if (kind === FS_WATCH_KIND) return FS_WATCH_SOURCE_FIELDS
      const registered = registeredKinds.find((entry) => entry.kind === kind)
      if (registered !== undefined) {
        return [
          ...COMMON_SOURCE_FIELDS,
          ...(Array.isArray(registered.clientFields) ? registered.clientFields : []).map((field) => ({
            ...field,
            // `workflow` is a picker over GET /workflows for every kind,
            // including kinds registered by an installed bundle.
            type: field.name === 'workflow' ? 'workflow' : field.type,
            label: fieldLabelOf(field),
          })),
        ]
      }
      return []
    }

    /**
     * Whether a kind is one a user may configure.
     *
     * Built-ins and every kind registered by an installed bundle are
     * configurable; the panel holds no list of platform-specific kinds.
     *
     * @param {string} kind - the candidate kind
     * @returns {boolean} true for a configurable kind
     */
    function isUserSourceKind(kind) {
      return USER_SOURCE_KINDS.includes(kind) || registeredKinds.some((entry) => entry.kind === kind)
    }

    /**
     * Readable title of one source kind.
     *
     * Built-ins have their wording in the dictionary; registered kinds carry
     * their own label. A translation key is never shown as a kind title.
     *
     * @param {string} kind - the source kind
     * @param {Function} t - the translate function
     * @returns {string} the title
     */
    function sourceKindLabel(kind, t) {
      if (USER_SOURCE_KINDS.includes(kind)) return t(`source.kind.${kind}`)
      const entry = registeredKinds.find((candidate) => candidate.kind === kind)
      return entry === undefined ? (kind === '' ? t('unknown') : kind) : kindLabelOf(entry)
    }

    /**
     * Whether a source id belongs to a source that ships with the plugin.
     *
     * A built-in source keeps its id and its kind: only its label and its
     * enabled flag may change, and it can never be removed.
     *
     * @param {string} id - the source id
     * @returns {boolean} true for a built-in source
     */
    function isBuiltinSourceId(id) {
      return id === 'manual' || id === 'loopback-webhook'
    }

    /**
     * Read a nested value out of a form state.
     *
     * The form state is flat: a field name may carry a path
     * (`condition.path`), and this reads it.
     *
     * @param {Record<string, string>} state - the form state
     * @param {string} name - the field name
     * @returns {string} the value
     */
    function readFormValue(state, name) {
      const value = state[name]
      return typeof value === 'string' ? value : ''
    }

    /**
     * Build the form state of one source.
     *
     * The state is flat and holds **strings** only: the numbers are
     * parsed when the form is submitted, and an empty field is an absent
     * field rather than an empty string.
     *
     * @param {object} source - the source, when one is being edited
     * @param {string} kind - the kind of the source
     * @returns {Record<string, string>} the form state
     */
    function sourceFormState(source, kind) {
      /** @type {Record<string, string>} */
      const state = {}
      for (const field of sourceFieldsOf(kind)) {
        const raw = source !== null && source !== undefined ? source[field.name] : undefined
        if (field.type === 'boolean') {
          // A new source starts enabled: a reader who fills the form means
          // to use the source. A stored source keeps the state it has.
          if (source === null || source === undefined) {
            state[field.name] = field.name === 'enabled' ? 'true' : 'false'
            continue
          }
          state[field.name] = raw === true ? 'true' : 'false'
          continue
        }
        if (raw === undefined || raw === null) {
          state[field.name] = ''
          continue
        }
        state[field.name] = typeof raw === 'string' ? raw : String(raw)
      }
      return state
    }

    /**
     * Turn a form state into a source definition.
     *
     * The definition only carries the fields the kind's table names, so
     * the Host's closed field table never sees an unknown field. An empty
     * text field is **absent**, not empty: the Host's validator refuses
     * an empty string, and an absent field means "use the default".
     *
     * The `tokenEnv` field carries the *name* of an environment variable
     * and nothing else. There is no control anywhere in this panel that
     * could hold a token value.
     *
     * @param {Record<string, string>} state - the form state
     * @param {string} kind - the source kind
     * @param {string} id - the source id
     * @returns {object} the source definition
     */
    function sourceDefinitionOf(state, kind, id) {
      /** @type {Record<string, unknown>} */
      const definition = { id, kind }
      /** @type {Record<string, unknown>} */
      const condition = {}

      for (const field of sourceFieldsOf(kind)) {
        if (field.name === 'condition.path' || field.name === 'condition.op' || field.name === 'condition.value') {
          const value = readFormValue(state, field.name)
          if (value !== '') condition[field.name.slice('condition.'.length)] = value
          continue
        }
        if (field.type === 'boolean') {
          definition[field.name] = state[field.name] === 'true'
          continue
        }
        if (field.type === 'number') {
          const value = readFormValue(state, field.name)
          if (value === '') continue
          const parsed = Number(value)
          if (Number.isFinite(parsed)) definition[field.name] = Math.trunc(parsed)
          continue
        }
        const value = readFormValue(state, field.name)
        if (value === '') continue
        definition[field.name] = value
      }

      if (Object.keys(condition).length > 0) definition.condition = condition
      return definition
    }

    /**
     * Read the definition fields out of one source view.
     *
     * A source view carries the identity of a source; a view that also
     * carries its definition carries the fields the kind's table names,
     * either flat on the view or under a `config` / `definition` key. The
     * panel reads both shapes, so it works with a view that answers the
     * definition and with one that does not.
     *
     * @param {object} source - the source view
     * @param {string} kind - the kind of the source
     * @returns {object} the definition fields
     */
    function definitionOfSource(source, kind) {
      /** @type {Record<string, unknown>} */
      const definition = {}
      if (source === null || source === undefined || typeof source !== 'object') return definition
      const nested =
        source.config !== null && typeof source.config === 'object'
          ? source.config
          : source.definition !== null && typeof source.definition === 'object'
            ? source.definition
            : source
      for (const field of sourceFieldsOf(kind)) {
        if (field.name.startsWith('condition.')) continue
        const value = nested[field.name]
        if (value === undefined || value === null) continue
        definition[field.name] = value
      }
      const condition = nested.condition
      if (condition !== null && typeof condition === 'object') {
        for (const part of ['path', 'op', 'value']) {
          if (condition[part] === undefined || condition[part] === null) continue
          definition[`condition.${part}`] = String(condition[part])
        }
      }
      return definition
    }

    /**
     * Derive the id of a new source from its label.
     *
     * The id must match the Host's id pattern
     * (`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`), so the label is slugged:
     * the letters and digits that survive become the id, and the kind
     * keeps two ids apart.
     *
     * @param {string} label - the label of the source
     * @param {string} kind - the kind of the source
     * @returns {string} the derived id
     */
    function sourceIdOf(label, kind) {
      const slug = readString(label)
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^[^a-z0-9]+/, '')
        .replace(/-+$/, '')
        .slice(0, 40)
      const base = slug === '' ? 'source' : slug
      const registered = registeredKinds.find((entry) => entry.kind === kind)
      const prefix =
        registered && typeof registered.idPrefix === 'string' && registered.idPrefix !== ''
          ? registered.idPrefix
          : kind === FS_WATCH_KIND
            ? 'watch'
            : 'poll'
      return `${prefix}-${base}`
    }

    /**
     * Render the answer of one probe.
     *
     * The answer's shape is the Host's whitelist: a status, a latency, a
     * preview and an error. Every part is optional, so the panel shows
     * what came back and stays quiet about what did not. The name of the
     * token environment variable comes from /sources, never from the probe,
     * never from a value: only the name is rendered.
     *
     * @param {unknown} payload - the probe answer
     * @param {string} tokenEnvName - the name from the /sources view, or ''
     * @param {Function} t - the translate function
     * @returns {object} the renderable answer
     */
    function probeView(payload, tokenEnvName, t) {
      const answer = payload !== null && typeof payload === 'object' ? payload : {}
      const status = typeof answer.status === 'number' ? answer.status : null
      const latency = typeof answer.latencyMs === 'number' ? answer.latencyMs : null
      const error =
        answer.error && typeof answer.error === 'object' && typeof answer.error.message === 'string'
          ? answer.error.message
          : readString(answer.errorMessage) || readString(answer.error)
      const ok = answer.ok !== false && error === ''
      const code = probeErrorCode(answer)
      const preview = answer.preview
      const tokenName = readString(tokenEnvName)

      /** @type {object[]} */
      const parts = []
      parts.push(
        h(
          'span',
          {
            key: 'outcome',
            style: ok ? S.badgeWarn : S.badgeError,
          },
          ok ? t('source.testOk') : t('source.testFailed'),
        ),
      )
      if (status !== null) {
        parts.push(
          h(
            'span',
            { key: 'status', style: S.badge },
            `${t('source.testStatus')}: ${status}`,
          ),
        )
      }
      if (latency !== null) {
        parts.push(
          h(
            'span',
            { key: 'latency', style: S.badge },
            `${t('source.testLatency')}: ${latency}ms`,
          ),
        )
      }
      // The envelope carries the error code; old Hosts answered the same
      // failure in the message alone. Either way only the variable *name*
      // is rendered, and it comes from /sources, never from a value.
      if (code === 'no-token' || /^no[-_ ]token$/i.test(code) || /no gateway token available/i.test(error)) {
        parts.push(
          h(
            'span',
            { key: 'error', style: { ...S.badgeError, whiteSpace: 'normal' } },
            tokenName === ''
              ? t('source.noTokenWithoutName')
              : t('source.noTokenWithName', { name: tokenName }),
          ),
        )
      } else if (error !== '') {
        parts.push(
          h(
            'span',
            { key: 'error', style: { ...S.badgeError, whiteSpace: 'normal' } },
            `${t('source.testError')}: ${error}`,
          ),
        )
      }
      if (preview !== undefined && preview !== null) parts.push(h(PreviewView, { key: 'preview', preview, t }))
      return h(
        'div',
        { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', width: '100%' } },
        parts,
      )
    }

    /**
     * Show the preview of one probe as a bounded list of key/value rows.
     *
     * At most PREVIEW_ROW_LIMIT rows are visible until the reader expands
     * them. "Copy JSON" uses the clipboard when it exists; without one it
     * selects the whole <pre> so the reader can copy it manually. Neither
     * path puts an escaped JSON string in a badge.
     *
     * @param {object} props - the view
     * @param {unknown} props.preview - the Host's preview answer
     * @param {Function} props.t - the translate function
     * @returns {object} the renderable preview
     */
    function PreviewView(props) {
      const t = props.t
      const rows = previewRows(props.preview)
      const [expanded, setExpanded] = React.useState(false)
      const [copyNotice, setCopyNotice] = React.useState('')
      const [copyTarget, setCopyTarget] = React.useState('')
      const preRef = React.useRef(null)
      const shown = expanded ? rows : rows.slice(0, PREVIEW_ROW_LIMIT)
      // React renders a function component when it is reached through
      // createElement; this view is mounted under a keyed div so its own
      // hook state survives re-renders of the enclosing probe card.

      /**
       * Copy the preview as JSON, or select it when no clipboard is present.
       * @returns {void}
       */
      function copyJson() {
        const text = previewJsonText(props.preview)
        const clipboard = globalThis.navigator?.clipboard
        if (clipboard !== undefined && clipboard !== null && typeof clipboard.writeText === 'function') {
          Promise.resolve(clipboard.writeText(text))
            .then(() => { setCopyNotice(t('source.previewCopied')) })
            .catch(() => { selectPre() })
          return
        }
        selectPre(text)
      }

      /**
       * Select all of the hidden <pre> holding the JSON text.
       * @param {string} text - the JSON text to put in the <pre>
       * @returns {void}
       */
      function selectPre(text) {
        setCopyTarget(text)
        const node = preRef.current
        const doc = globalThis.document
        if (node === null || doc === undefined || doc === null) {
          setCopyNotice(t('source.previewCopyFallback'))
          return
        }
        try {
          const selection = typeof doc.getSelection === 'function' ? doc.getSelection() : null
          if (selection !== null && typeof selection.removeAllRanges === 'function') {
            const range = typeof doc.createRange === 'function' ? doc.createRange() : null
            if (range !== null) {
              range.selectNodeContents(node)
              selection.removeAllRanges()
              selection.addRange(range)
            }
          }
        } catch {
          // A selection the browser refuses is still reported as guidance.
        }
        setCopyNotice(t('source.previewCopyFallback'))
      }

      return h(
        'div',
        { key: 'preview', style: { ...S.formFull, display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 } },
        h('span', { style: S.label }, t('source.testPreview')),
        h(
          'div',
          { style: S.previewActions },
          h(
            'button',
            { type: 'button', style: S.button, onClick: copyJson },
            t('source.previewCopy'),
          ),
          rows.length > PREVIEW_ROW_LIMIT
            ? h(
                'button',
                {
                  type: 'button',
                  style: S.button,
                  'aria-expanded': expanded,
                  onClick: () => { setExpanded(!expanded) },
                },
                expanded ? t('source.previewCollapse') : t('source.previewExpand', { count: rows.length }),
              )
            : null,
          copyNotice === '' ? null : h('span', { style: S.label }, copyNotice),
        ),
        rows.length === 0
          ? h('span', { style: S.label }, t('source.previewEmpty'))
          : h(
              'div',
              { style: S.previewList, 'data-flowboard-preview': 'rows' },
              shown.map((row, index) =>
                h(
                  'div',
                  {
                    key: `${row.previewIndex}:${index}:${row.key}`,
                    style: S.previewRow,
                    'data-flowboard-preview-row': row.key,
                  },
                  h('span', { style: S.previewKey }, row.key),
                  h('pre', { style: S.previewValue }, row.value),
                ),
              ),
            ),
        // The clipboard/fallback target. Its content is written only when
        // the reader asks to copy, so a narrow window never sees one long
        // escaped JSON string; it is never inside a badge.
        h(
          'pre',
          { ref: preRef, style: { ...S.previewValue, position: 'absolute', width: 1, height: 1, overflow: 'hidden', opacity: 0, pointerEvents: 'none' }, 'data-flowboard-preview-json': 'copy' },
          copyTarget,
        ),
      )
    }

    /**
     * Format one duration as a short, readable span.
     *
     * @param {number} ms - the duration in milliseconds
     * @returns {string} the formatted span
     */
    function formatDuration(ms) {
      if (!Number.isFinite(ms) || ms < 0) return '-'
      const seconds = Math.floor(ms / 1000)
      if (seconds < 60) return `${seconds}s`
      const minutes = Math.floor(seconds / 60)
      if (minutes < 60) return `${minutes}m`
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return `${hours}h`
      return `${Math.floor(hours / 24)}d`
    }

    /* ------------------------------------------------------------------ *
     * The sidebar glyph
     * ------------------------------------------------------------------ */

    /**
     * Render the sidebar glyph.
     *
     * The sidebar owns the button, the label, and the selected state; this
     * component only draws the mark. A plain inline SVG keeps the client free
     * of extra package dependencies.
     *
     * @param {object} props - the sidebar's icon share
     * @param {number} props.size - requested edge in pixels
     * @returns {object} the icon element
     */
    function FlowboardIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 16
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        h('rect', { x: 3, y: 3, width: 6, height: 6, rx: 1.2 }),
        h('rect', { x: 15, y: 15, width: 6, height: 6, rx: 1.2 }),
        h('path', { d: 'M9 6h6a3 3 0 0 1 3 3v6' }),
        h('path', { d: 'M15 18H9a3 3 0 0 1-3-3V9' }),
      )
    }

    /* ------------------------------------------------------------------ *
     * Small presentational pieces
     * ------------------------------------------------------------------ */

    /**
     * One label/value pair of a detail grid.
     *
     * @param {object} props - the pair
     * @param {string} props.label - the label
     * @param {object} props.value - the value element
     * @returns {object} the pair element
     */
    function Field(props) {
      return h(
        'div',
        { style: { display: 'contents' } },
        h('dt', { style: { color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' } }, props.label),
        h('dd', { style: { margin: 0, minWidth: 0, overflowWrap: 'anywhere' } }, props.value),
      )
    }

    /**
     * The status badge of one flow.
     *
     * @param {object} props - the badge
     * @param {string} props.status - the flow status
     * @param {Function} props.t - the translate function
     * @returns {object} the badge element
     */
    function StatusBadge(props) {
      const status = readString(props.status)
      const key = `flow.status.${status}`
      const style = { ...S.badge }
      if (status === 'running') style.borderColor = 'var(--dsw-alias-brand-primary)'
      if (status === 'waiting_human') style.borderColor = 'var(--dsw-alias-state-warn-primary)'
      if (status === 'done') style.borderColor = 'var(--dsw-alias-state-success-primary)'
      if (status === 'abandoned') style.borderColor = 'var(--dsw-alias-state-error-primary)'
      const known = status === 'running' || status === 'waiting_human' || status === 'done' || status === 'abandoned'
      return h('span', { style }, known ? props.t(key) : props.t('flow.status.other'))
    }

    /**
     * The tab bar.
     *
     * @param {object} props - the bar
     * @param {string} props.tab - the open tab
     * @param {Function} props.onSelect - the tab picker
     * @param {Function} props.t - the translate function
     * @returns {object} the bar element
     */
    function TabBar(props) {
      return h(
        'div',
        { style: S.tabs, role: 'tablist' },
        TABS.map((id) =>
          h(
            'button',
            {
              key: id,
              type: 'button',
              role: 'tab',
              'aria-selected': props.tab === id,
              style: props.tab === id ? { ...S.tab, ...S.tabActive } : S.tab,
              onClick: () => props.onSelect(id),
            },
            props.t(`tab.${id}`),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ *
     * The sources tab
     * ------------------------------------------------------------------ */

    /**
     * The configuration form of one source.
     *
     * The form is rendered from the kind's field table, so an
     * `http-poll` source offers a URL and an `fs-watch` source offers a
     * directory. The credential control names an environment variable;
     * no control anywhere in this form can hold a token value.
     *
     * @param {object} props - the form
     * @param {string} props.kind - the source kind
     * @param {string} props.id - the source id, empty for a new source
     * @param {Record<string, string>} props.state - the form state
     * @param {Function} props.onChange - the field setter
     * @param {Function} props.onKind - the kind picker
     * @param {Function} props.onSubmit - the submit handler
     * @param {Function} props.onCancel - the cancel handler
     * @param {boolean} props.busy - whether a write is in flight
     * @param {object[]} props.workflows - the workflow names offered by the picker
     * @param {Function} props.t - the translate function
     * @returns {object} the form element
     */
    function SourceForm(props) {
      const t = props.t
      const fields = sourceFieldsOf(props.kind)
      const editing = props.id !== ''
      const workflowNames = Array.isArray(props.workflows)
        ? props.workflows.filter((name) => typeof name === 'string' && name !== '')
        : []

      /**
       * Render one field of the table.
       *
       * @param {object} field - the field descriptor
       * @returns {object} the control element
       */
      function control(field) {
        const name = field.name
        const value = readFormValue(props.state, name)
        const onChange = (event) => props.onChange(name, event.target.value)
        const identity = controlIdentity('source', name)
        const labelText = field.label ?? t(field.labelKey ?? '')

        if (field.type === 'boolean') {
          return h(
            'label',
            { key: name, style: { ...S.field, ...S.inlineCheck } },
            h('input', {
              ...identity,
              type: 'checkbox',
              checked: value === 'true',
              onChange: (event) => props.onChange(name, event.target.checked ? 'true' : 'false'),
            }),
            h('label', { htmlFor: identity.id, style: S.label }, labelText),
          )
        }

        const label = h('label', { htmlFor: identity.id, style: S.label }, labelText)
        if (field.type === 'select') {
          return h(
            'label',
            { key: name, style: S.field },
            label,
            h(
              'select',
              { ...identity, value, style: S.input, onChange },
              (field.options ?? []).map((option) =>
                h('option', { key: option, value: option }, option),
              ),
            ),
          )
        }
        if (field.type === 'workflow') {
          // The picker is fed from GET /workflows. An empty choice means
          // "use the default workflow"; a stored name that no longer loads
          // stays visible so editing never silently drops it.
          const options = [
            h('option', { key: '', value: '' }, t('form.workflowDefault')),
            ...workflowNames.map((name2) =>
              h('option', { key: name2, value: name2 }, name2),
            ),
          ]
          if (value !== '' && !workflowNames.includes(value)) {
            options.push(h('option', { key: value, value }, value))
          }
          return h(
            'label',
            { key: name, style: S.field },
            label,
            h('select', { ...identity, value, style: S.input, onChange }, options),
            h('span', { style: S.subtle }, t('form.workflowHint')),
          )
        }
        if (field.type === 'number') {
          return h(
            'label',
            { key: name, style: S.field },
            label,
            h('input', {
              ...identity,
              type: 'number',
              value,
              style: S.input,
              onChange,
            }),
          )
        }
        return h(
          'label',
          { key: name, style: S.field },
          label,
          h('input', {
            ...identity,
            type: 'text',
            value,
            style: S.input,
            placeholder: field.type === 'env' ? 'MY_TOKEN' : '',
            onChange,
          }),
          field.type === 'env' ? h('span', { style: S.subtle }, t('source.tokenEnvHint')) : null,
        )
      }

      return h(
        'form',
        {
          style: { ...S.card, gap: 10 },
          onSubmit: (event) => {
            event.preventDefault()
            props.onSubmit()
          },
        },
        h(
          'strong',
          { style: { fontSize: 13 } },
          editing ? t('source.formEdit', { id: props.id }) : t('source.formNew'),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'baseline' } },
          h('span', { style: S.label }, t('source.kind')),
          editing
            ? h('span', { style: S.badge }, sourceKindLabel(props.kind, t))
            : h(
                'select',
                {
                  ...controlIdentity('source', 'kind'),
                  value: props.kind,
                  style: S.input,
                  onChange: (event) => props.onKind(event.target.value),
                },
                h('option', { value: '' }, t('source.kindPick')),
                [
                  ...USER_SOURCE_KINDS.map((kind) => ({
                    kind,
                    title: t(`source.kind.${kind}`),
                  })),
                  ...registeredKinds
                    .filter((entry) => !USER_SOURCE_KINDS.includes(entry.kind))
                    .map((entry) => ({
                      kind: entry.kind,
                      title: kindLabelOf(entry),
                    })),
                ].map((entry) =>
                  h('option', { key: entry.kind, value: entry.kind }, entry.title),
                ),
              ),
          editing ? h('span', { style: { ...S.mono, fontSize: 11 } }, props.id) : null,
        ),
        props.id === '' && props.kind !== ''
          ? h('p', { style: S.subtle }, t('source.idPrefixHint', { id: sourceIdOf('', props.kind) }))
          : null,
        props.kind === '' ? h('p', { style: S.subtle }, t('source.kindPick')) : null,
        h('div', { style: S.formGrid }, fields.map(control)),
        h('p', { style: S.subtle }, t('source.applyHint')),
        h(
          'div',
          { style: S.row },
          h(
            'button',
            {
              id: 'flowboard-source-save',
              name: 'flowboard.source.save',
              type: 'submit',
              style: props.busy ? { ...S.buttonPrimary, ...S.buttonDisabled } : S.buttonPrimary,
              disabled: props.busy,
            },
            props.busy ? t('source.saving') : t('source.save'),
          ),
          h(
            'button',
            {
              id: 'flowboard-source-cancel',
              name: 'flowboard.source.cancel',
              type: 'button',
              style: S.button,
              onClick: props.onCancel,
            },
            t('source.cancel'),
          ),
        ),
      )
    }

    /**
     * The sources tab: the registered detection sources, their switches, the
     * per-kind configuration form, and the manual trigger form.
     *
     * @param {object} props - the tab
     * @param {object} props.state - the load state
     * @param {Function} props.onToggle - the source switch
     * @param {object[]} props.workflows - the known workflow names, shared by the
     *   trigger picker and the source editor's workflow picker
      * @param {Record<string, object>} props.testResults - the probe answers by source id
      * @param {string} props.testing - the source id whose probe runs, empty when none does
      * @param {Record<string, boolean>} props.removing - the sources whose removal is confirmed
      * @param {number} props.pollCount - polls the mounted panel has completed
     * @param {object | null} props.editor - the open editor, or null when none is open
     * @param {Function} props.onNew - the new-source opener
     * @param {Function} props.onEditorChange - the editor field setter
     * @param {Function} props.onEditorKind - the editor kind picker
     * @param {Function} props.onEditorSubmit - the editor submit handler
     * @param {Function} props.onEditorCancel - the editor cancel handler
     * @param {Function} props.onEdit - the editor opener
     * @param {Function} props.onTest - the probe runner
     * @param {Function} props.onRemoveAsk - the removal asker
     * @param {Function} props.onRemove - the removal runner
     * @param {Function} props.t - the translate function
     * @returns {object} the tab element
     */
    function SourcesTab(props) {
      const t = props.t
      const sources = asList(props.state.data)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [failed, setFailed] = React.useState(false)
      const [hostPermission, setHostPermission] = React.useState(null)
      const [inherit, setInherit] = React.useState(false)
      React.useEffect(() => {
        if (busy) return
        let mounted = true
        apiGet('/permission-default').then(value => {
          if (mounted && value?.name && value.sandbox && value.approval) setHostPermission(value)
        }).catch(() => { if (mounted) setHostPermission(null) })
        return () => { mounted = false }
      }, [busy])
      const [form, setForm] = React.useState({
        subjectKind: '',
        subjectId: '',
        title: '',
        prompt: '',
        workflow: '',
        workspacePath: '',
      })

      /**
       * Change one field of the trigger form.
       *
       * @param {string} name - the field name
       * @param {string} value - the new value
       * @returns {void}
       */
      function change(name, value) {
        setForm((current) => ({ ...current, [name]: value }))
      }

      /**
       * Send the trigger form to the Host.
       *
       * @param {Event} event - the submit event
       * @returns {Promise<void>} resolves once the Host answered
       */
      async function submit(event) {
        event.preventDefault()
        setBusy(true)
        setNotice('')
        setFailed(false)
        try {
          setInherit(false)
          const payload = await apiPost('/trigger', {
            ...(inherit && hostPermission ? { hostPermission } : {}),
            subjectKind: form.subjectKind,
            subjectId: form.subjectId,
            title: form.title,
            prompt: form.prompt,
            workflow: form.workflow,
            workspacePath: form.workspacePath,
          })
          const outcome = payload !== null && typeof payload === 'object' ? payload.outcome ?? {} : {}
          const status = readString(outcome.status)
          const flowId = text(outcome.flowId, '-')
          const step = text(outcome.step, '-')
          const reason = text(outcome.reason, '-')
          const detail = text(outcome.detail, '')
          if (status === 'started') {
            setNotice(t('trigger.accepted', { flowId, step }))
          } else if (status === 'merged') {
            setNotice(t('trigger.merged', { flowId, reason }))
          } else {
            setNotice(t('trigger.ignored', { reason, detail: detail === '' ? '' : ` — ${detail}` }))
            setFailed(true)
          }
        } catch (error) {
          setNotice(`${t('trigger.failed')}: ${error instanceof Error ? error.message : String(error)}`)
          setFailed(true)
        } finally {
          setBusy(false)
        }
      }

      const field = (name, labelKey, placeholderKey, options) => {
        const onChange = (event) => change(name, event.target.value)
        const identity = controlIdentity('trigger', name)
        return h(
          'label',
          { key: name, style: S.field },
          h('label', { htmlFor: identity.id, style: S.label }, t(labelKey)),
          options === undefined
            ? h('input', {
                ...identity,
                type: 'text',
                value: form[name],
                placeholder: placeholderKey === undefined ? '' : t(placeholderKey),
                style: S.input,
                onChange,
              })
            : h(
                'select',
                { ...identity, value: form[name], style: S.input, onChange },
                h('option', { value: '' }, t('trigger.workflowDefault')),
                options.map((name2) => h('option', { key: name2, value: name2 }, name2)),
              ),
        )
      }

      return h(
        'div',
        { style: S.list },
        props.state.status === 'error'
          ? h('p', { style: S.error }, props.state.error)
          : null,
        // The editor of one source. It sits above the list, so the reader
        // sees what is being edited right next to the other sources.
        props.editor === null
          ? h(
              'div',
              { style: S.row },
              h(
                'button',
                {
                  type: 'button',
                  style: S.buttonPrimary,
                  onClick: () => {
                    props.onNew()
                  },
                },
                t('source.new'),
              ),
            )
          : h(SourceForm, {
              kind: props.editor.kind,
              id: props.editor.id,
              state: props.editor.state,
              busy: props.editor.busy,
              workflows: props.workflows,
              onChange: props.onEditorChange,
              onKind: props.onEditorKind,
              onSubmit: props.onEditorSubmit,
              onCancel: props.onEditorCancel,
              t,
            }),
        sources.length === 0
          ? h('p', { style: S.notice }, props.state.status === 'loading' ? t('loading') : t('empty'))
          : sources.map((source) => {
              const id = text(source.id, '')
              const enabled = source.enabled === true
              const kind = text(source.kind, '')
              const builtin = isBuiltinSourceId(id)
              const definitionError = readString(source.error)
              const lastError = readString(source.lastError)
              const testResult = props.testResults[id]
              const removable = props.removing[id] === true
              return h(
                'div',
                { key: id, style: S.card },
                h(
                  'div',
                  { style: S.row },
                  h('strong', { style: { fontSize: 13 } }, text(source.label, id)),
                  h('span', { style: S.badge }, enabled ? t('source.enabled') : t('source.disabled')),
                  h('span', { style: S.badge }, kind === '' ? t('unknown') : kind),
                  h(
                    'button',
                    {
                      type: 'button',
                      style: S.button,
                      onClick: () => {
                        void props.onToggle(id, !enabled)
                      },
                    },
                    enabled ? t('source.disable') : t('source.enable'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      style: S.button,
                      onClick: () => {
                        props.onEdit(id)
                      },
                    },
                    t('source.edit'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      style: props.testing === id ? { ...S.button, ...S.buttonDisabled } : S.button,
                      disabled: props.testing === id,
                      onClick: () => {
                        props.onTest(id)
                      },
                    },
                    props.testing === id ? t('source.testing') : t('source.test'),
                  ),
                  removable
                    ? h(
                        'button',
                        {
                          type: 'button',
                          style: { ...S.button, color: 'var(--dsw-alias-state-error-primary)' },
                          onClick: () => {
                            props.onRemove(id)
                          },
                        },
                        t('source.removeConfirm'),
                      )
                    : h(
                        'button',
                        {
                          type: 'button',
                          style: builtin ? { ...S.button, ...S.buttonDisabled } : S.button,
                          disabled: builtin,
                          title: builtin ? t('source.removeBuiltin') : '',
                          onClick: () => {
                            props.onRemoveAsk(id)
                          },
                        },
                        t('source.remove'),
                      ),
                ),
                h(
                  'dl',
                  { style: S.grid },
                  h(Field, { key: 'kind', label: t('source.kind'), value: text(source.kind, t('unknown')) }),
                  h(Field, { key: 'id', label: t('source.id'), value: h('span', { style: S.mono }, id) }),
                  h(Field, {
                    key: 'count',
                    label: t('source.events'),
                    value: typeof source.eventCount === 'number' ? String(source.eventCount) : '0',
                  }),
                  h(Field, {
                    key: 'last',
                    label: t('source.lastEvent'),
                    value:
                      typeof source.lastEventAt === 'number'
                        ? formatTime(source.lastEventAt)
                        : t('source.never'),
                  }),
                  h(Field, {
                    key: 'error',
                    label: t('source.lastError'),
                    value:
                      lastError === ''
                        ? '-'
                        : h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, lastError),
                  }),
                ),
                // The failure reason of a broken definition is shown right
                // where the reader sees the source: a definition the Host
                // could not understand is disabled, and the panel says why.
                definitionError === ''
                  ? null
                  : h(
                      'p',
                      { style: { ...S.error, margin: 0 } },
                      `${t('source.error')}: ${definitionError}`,
                    ),
                 testResult === undefined ? null : h('div', { style: S.formGrid }, testResult),
                 // A changed source's first poll only records the current
                 // state: zero events and "never" are the expected baseline.
                 // Without a completed poll the wording stays neutral.
                 (typeof source.eventCount === 'number' ? source.eventCount : 0) === 0 &&
                 typeof source.lastEventAt !== 'number' &&
                 lastError === '' &&
                 definitionError === ''
                   ? h(
                       'p',
                       { style: S.notice, 'data-flowboard-baseline': props.pollCount >= 1 ? 'ready' : 'unknown' },
                       props.pollCount >= 1 ? t('source.baselineReady') : t('source.baselineUnknown'),
                     )
                   : null,
               )
            }),
        h(
          'form',
          { id: 'flowboard-trigger-form', style: { ...S.card, gap: 10 }, onSubmit: (event) => { void submit(event) } },
          h('strong', { style: { fontSize: 13 } }, t('trigger.heading')),
          h('p', { style: S.subtle }, t('trigger.intro')),
          h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 } },
            field('subjectKind', 'trigger.subjectKind', 'trigger.placeholder.kind'),
            field('subjectId', 'trigger.subjectId', 'trigger.placeholder.subject'),
            field('title', 'trigger.title', 'trigger.placeholder.title'),
            field('workflow', 'trigger.workflow', undefined, props.workflows),
          ),
          field('prompt', 'trigger.prompt', 'trigger.placeholder.prompt'),
          field('workspacePath', 'trigger.workspacePath', 'trigger.placeholder.path'),
          hostPermission ? h('label', { style: { ...S.row, flexWrap: 'nowrap', alignItems: 'flex-start', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox', name: 'hostPermission', checked: inherit, disabled: busy,
              onChange: event => setInherit(event.target.checked),
            }),
            h('span', { style: { minWidth: 0, overflowWrap: 'anywhere' } }, t('trigger.permission', hostPermission)),
          ) : null,
          h('p', { style: S.subtle }, t(hostPermission ? 'trigger.scope' : 'trigger.unavailable')),
          h(
            'div',
            { style: S.row },
            h(
              'button',
              { type: 'submit', style: busy ? { ...S.buttonPrimary, ...S.buttonDisabled } : S.buttonPrimary, disabled: busy },
              busy ? t('trigger.submitting') : t('trigger.submit'),
            ),
          ),
          notice === '' ? null : h('p', { style: failed ? S.error : S.notice }, notice),
        ),
      )
    }

    /* ------------------------------------------------------------------ *
     * The workflows tab
     * ------------------------------------------------------------------ */

    /**
     * One step of a workflow, as the Host's step view carries it.
     *
     * The prompt never leaves the Host, so the summary shows only the
     * transitions, the budget and the two presets.
     *
     * @param {object} props - the step
     * @param {object} props.step - the step view
     * @param {Function} props.t - the translate function
     * @returns {object} the step element
     */
    function WorkflowStep(props) {
      const t = props.t
      const step = props.step !== null && typeof props.step === 'object' ? props.step : {}
      const failKeys = Array.isArray(step.on_failKeys)
        ? step.on_failKeys.filter((key) => typeof key === 'string')
        : []
      /** @type {object[]} */
      const parts = [
        h('span', { key: 'on_pass' }, `${t('workflow.onPass')}: ${text(step.on_pass, '-')}`),
        h('span', { key: 'on_fail' }, `${t('workflow.onFail')}: ${failKeys.length === 0 ? '-' : failKeys.join(', ')}`),
        h('span', { key: 'max_runs' }, `${t('workflow.maxRuns')}: ${typeof step.max_runs === 'number' ? step.max_runs : '-'}`),
        h('span', { key: 'timeout' }, `${t('workflow.timeout')}: ${text(step.timeout, '-')}`),
        h('span', { key: 'agent_preset' }, `${t('workflow.agentPreset')}: ${text(step.agent_preset, '-')}`),
        h('span', { key: 'permission_preset' }, `${t('workflow.permissionPreset')}: ${step.permission_preset === 'owner-choice' ? t('workflow.choice') : text(step.permission_preset, '-')}`),
      ]
      if (step.once === true) parts.push(h('span', { key: 'once' }, t('workflow.once')))
      return h(
        'div',
        {
          style: {
            border: '1px solid var(--dsw-alias-border-l1)',
            borderRadius: 6,
            padding: '6px 8px',
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          },
        },
        h('strong', { style: { fontSize: 12 } }, text(step.name, '-')),
        h(
          'div',
          { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', display: 'flex', gap: 10, flexWrap: 'wrap' } },
          parts,
        ),
      )
    }

    /**
     * The workflows tab: the loaded flow specs, each expandable to its
     * step summary. It stays read only — the Host owns the flow specs.
     *
     * @param {object} props - the tab
     * @param {object} props.state - the load state
     * @param {Function} props.t - the translate function
     * @returns {object} the tab element
     */
    function WorkflowsTab(props) {
      const t = props.t
      const workflows = asList(props.state.data)
      // The open workflow, by name. One at a time keeps the list short.
      const [open, setOpen] = React.useState('')
      if (props.state.status === 'error') return h('p', { style: S.error }, props.state.error)
      if (workflows.length === 0) {
        return h('p', { style: S.notice }, props.state.status === 'loading' ? t('loading') : t('empty'))
      }
      return h(
        'div',
        { style: S.list },
        h('p', { style: S.notice }, t('workflow.intro')),
        workflows.map((workflow) => {
          const name = text(workflow.name, '')
          const steps = Array.isArray(workflow.steps) ? workflow.steps : []
          const error = readString(workflow.error)
          const origin = workflow.origin === 'user' ? t('workflow.originUser') : t('workflow.originSystem')
          const enabled = workflow.enabled !== false
          const expanded = open === name && name !== ''
          return h(
            'div',
            { key: name, style: S.card },
            h(
              'div',
              { style: S.row },
              h('strong', { style: { fontSize: 13 } }, name),
              h('span', { style: S.badge }, `${t('workflow.origin')}: ${origin}`),
              h('span', {
                style: enabled ? S.badge : { ...S.badge, color: 'var(--dsw-alias-state-error-primary)' },
              }, enabled ? t('workflow.enabled') : t('workflow.disabled')),
              h(
                'button',
                {
                  type: 'button',
                  style: S.button,
                  'aria-expanded': expanded,
                  disabled: steps.length === 0,
                  onClick: () => setOpen((current) => (current === name ? '' : name)),
                },
                expanded ? t('workflow.hideSteps') : t('workflow.showSteps'),
              ),
            ),
            h(
              'dl',
              { style: S.grid },
              h(Field, { key: 'entry', label: t('workflow.entry'), value: text(workflow.entry, '-') }),
              h(Field, {
                key: 'origin',
                label: t('workflow.origin'),
                value: origin,
              }),
              h(Field, {
                key: 'enabled',
                label: t('workflow.enabled'),
                value: enabled ? t('source.enabled') : t('source.disabled'),
              }),
              h(Field, {
                key: 'steps',
                label: t('workflow.steps'),
                value: t('workflow.stepCount', { count: steps.length }),
              }),
              h(Field, {
                key: 'error',
                label: t('workflow.error'),
                value:
                  error === ''
                    ? '-'
                    : h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, error),
              }),
            ),
            expanded
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                  steps.map((step, index) =>
                    h(WorkflowStep, { key: `${text(step?.name, '')}-${index}`, step, t }),
                  ),
                )
              : null,
          )
        }),
      )
    }

    /* ------------------------------------------------------------------ *
     * The running tab
     * ------------------------------------------------------------------ */

    /**
     * The running tab: the flows in the ledger.
     *
     * The tab opens with the **pending notifications**: the flows that
     * wait for a human, with the reason they wait and a retry button.
     * A Delivery is the plugin's only channel to a person, so it is
     * worth the top of the tab.
     *
     * @param {object} props - the tab
     * @param {object} props.state - the load state
     * @param {Record<string, string>} props.causes - failure causes by flow id
     * @param {Record<string, object>} props.deliveries - the Delivery records by flow id
     * @param {string} props.retrying - the flow id whose retry runs, empty when none does
     * @param {boolean} props.modelSettingsTried - whether the model-settings hint was clicked without a shell
     * @param {Function} props.onRetry - the retry runner
     * @param {Function} props.onOpen - the session opener
     * @param {Function} props.onFilterEvents - the event filter picker
     * @param {Function} props.onModelSettings - the model-settings opener
     * @param {string} props.notice - the last action notice
     * @param {Function} props.t - the translate function
     * @returns {object} the tab element
     */
    function FlowsTab(props) {
      const t = props.t
      const flows = asList(props.state.data)
      const waiting = flows.filter((flow) => text(flow.status, '') === 'waiting_human')

      /**
       * Render the retry button of one flow.
       *
       * Only a flow that waits for a human may be retried. Every other
       * state gets a **disabled** button that says why, so the reader
       * learns the rule instead of clicking into a refusal.
       *
       * @param {object} flow - the flow
       * @param {string} id - the flow id
       * @returns {object} the button element
       */
      function retryButton(flow, id) {
        const status = text(flow.status, '')
        const retryable = status === 'waiting_human'
        const busy = props.retrying === id
        const reason = retryable
          ? t('flow.retry')
          : status === 'running'
            ? t('flow.retryDisabled.running')
            : status === 'done'
              ? t('flow.retryDisabled.done')
              : status === 'abandoned'
                ? t('flow.retryDisabled.abandoned')
                : t('flow.retryDisabled.other')
        return h(
          'button',
          {
            id: `flowboard-flow-retry-${id}`,
            name: `flowboard.flow.retry.${id}`,
            type: 'button',
            style: retryable && !busy ? S.button : { ...S.button, ...S.buttonDisabled },
            disabled: !retryable || busy,
            title: reason,
            onClick: () => {
              if (!retryable) return
              props.onRetry(id)
            },
          },
          busy ? t('flow.retrying') : t('flow.retry'),
        )
      }

      /**
       * Render the model-not-ready supplement of one report_missing cause.
       *
       * `report_missing` stays exactly what the ledger recorded: this is
       * only an explanation beside the cause, so the errorCause semantics
       * do not change. A missing model provider is the common reason a
       * native session ends without a structured receipt.
       *
       * @param {string} cause - the failure cause
       * @returns {object | null} the hint element, or null for other causes
       */
      function modelHint(cause) {
        if (cause !== 'report_missing') return null
        return h(
          'div',
          {
            key: 'model-hint',
            id: 'flowboard-model-hint',
            style: { ...S.card, gap: 6, background: 'var(--dsw-alias-bg-layer-2)' },
          },
          h('p', { style: S.notice }, t('flow.modelNotReady')),
          h(
            'button',
            {
              id: 'flowboard-model-settings',
              name: 'flowboard.modelSettings',
              type: 'button',
              style: S.buttonPrimary,
              onClick: () => props.onModelSettings(),
            },
            t('flow.modelSettings'),
          ),
          props.modelSettingsTried
            ? h('p', { style: S.subtle }, t('flow.modelSettingsHint'))
            : null,
        )
      }

      /**
       * Render the pending notifications section.
       *
       * @returns {object} the section element
       */
      function pendingSection() {
        return h(
          'div',
          { style: { ...S.card, gap: 8 } },
          h('strong', { style: { fontSize: 13 } }, t('flow.pending.heading')),
          h('p', { style: S.subtle }, t('flow.pending.intro')),
          waiting.some((flow) => readString(props.causes[text(flow.id, '')]) === 'report_missing')
            ? modelHint('report_missing')
            : null,
          waiting.length === 0
            ? h('p', { style: S.notice }, t('flow.pending.empty'))
            : waiting.map((flow) => {
                const id = text(flow.id, '')
                const delivery = props.deliveries[id]
                const cause = readString(props.causes[id])
                const subject = flow.subject !== null && typeof flow.subject === 'object' ? flow.subject : null
                const count = delivery !== undefined && typeof delivery?.count === 'number' ? delivery.count : 1
                const waitingSince =
                  delivery !== undefined && typeof delivery?.createdAt === 'number' ? delivery.createdAt : null
                const elapsed = waitingSince === null ? null : Date.now() - waitingSince
                return h(
                  'div',
                  {
                    key: id,
                    style: {
                      border: '1px solid var(--dsw-alias-border-l1)',
                      borderRadius: 6,
                      padding: '6px 8px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    },
                  },
                  h(
                    'div',
                    { style: S.row },
                    h('strong', { style: { ...S.mono, fontSize: 12 } }, id),
                    cause === ''
                      ? null
                      : h('span', { style: S.badgeWarn }, t('flow.causeBadge', { cause })),
                    h(
                      'span',
                      { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                      count === 1 ? t('flow.pending.countOnce') : t('flow.pending.count', { count }),
                    ),
                    elapsed === null
                      ? null
                      : h(
                          'span',
                          { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                          t('flow.pending.waiting', { duration: formatDuration(elapsed) }),
                        ),
                    retryButton(flow, id),
                  ),
                  h(
                    'div',
                    { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', display: 'flex', gap: 10, flexWrap: 'wrap' } },
                    subject === null
                      ? null
                      : h(
                          'span',
                          null,
                          `${t('flow.pending.subject')}: ${text(subject.kind, '?')} · ${text(subject.id, '-')}`,
                        ),
                    h('span', null, `${t('flow.pending.step')}: ${text(flow.currentStep, '-')}`),
                    cause === '' ? null : h('span', null, `${t('flow.pending.cause')}: ${cause}`),
                    waitingSince === null
                      ? null
                      : h('span', null, `${t('flow.pending.since')}: ${formatTime(waitingSince)}`),
                  ),
                )
              }),
        )
      }

      if (props.state.status === 'error') return h('p', { style: S.error }, props.state.error)
      if (flows.length === 0) {
        return h(
          'div',
          { style: S.list },
          pendingSection(),
          props.notice === '' ? null : h('p', { style: S.notice }, props.notice),
          h('p', { style: S.notice }, props.state.status === 'loading' ? t('loading') : t('empty')),
        )
      }
      return h(
        'div',
        { style: S.list },
        props.notice === '' ? null : h('p', { style: S.notice }, props.notice),
        pendingSection(),
        flows.map((flow) => {
          const id = text(flow.id, '')
          const sessionId = readString(flow.sessionId)
          const subject = flow.subject !== null && typeof flow.subject === 'object' ? flow.subject : null
          const steps = flow.steps !== null && typeof flow.steps === 'object' ? flow.steps : {}
          const cause = readString(props.causes[id])
          return h(
            'div',
            { key: id, style: S.card },
            h(
              'div',
              { style: S.row },
              h('strong', { style: { ...S.mono, fontSize: 12 } }, id),
              h(StatusBadge, { status: flow.status, t }),
              cause === ''
                ? null
                : h('span', { style: S.badgeWarn }, t('flow.causeBadge', { cause })),
              h(
                'button',
                {
                  id: `flowboard-flow-open-${id}`,
                  name: `flowboard.flow.open.${id}`,
                  type: 'button',
                  style: sessionId === '' ? { ...S.button, ...S.buttonDisabled } : S.button,
                  disabled: sessionId === '',
                  title: sessionId === '' ? t('flow.sessionPending') : t('flow.open'),
                  onClick: () => {
                    if (sessionId !== '') props.onOpen(sessionId)
                  },
                },
                sessionId === '' ? t('flow.sessionPending') : t('flow.open'),
              ),
              retryButton(flow, id),
              h(
                'button',
                {
                  id: `flowboard-flow-events-${id}`,
                  name: `flowboard.flow.events.${id}`,
                  type: 'button',
                  style: S.button,
                  onClick: () => props.onFilterEvents(id),
                },
                t('flow.eventsOnly'),
              ),
            ),
            h(
              'dl',
              { style: S.grid },
              h(Field, {
                key: 'subject',
                label: t('flow.subject'),
                value:
                  subject === null
                    ? '-'
                    : `${text(subject.kind, t('unknown'))} · ${text(subject.id, '-')}`,
              }),
              h(Field, { key: 'workflow', label: t('flow.workflow'), value: text(flow.workflow, '-') }),
              h(Field, { key: 'step', label: t('flow.step'), value: text(flow.currentStep, '-') }),
              h(Field, {
                key: 'round',
                label: t('flow.round'),
                value: typeof flow.round === 'number' ? String(flow.round) : '-',
              }),
              h(Field, {
                key: 'updated',
                label: t('flow.updated'),
                value: formatTime(flow.updatedAt) === '' ? '-' : formatTime(flow.updatedAt),
              }),
              h(Field, {
                key: 'session',
                label: t('flow.session'),
                value:
                  sessionId === ''
                    ? t('flow.sessionPending')
                    : h('span', { style: S.mono }, sessionId),
              }),
              flow.status === 'waiting_human'
                ? h(Field, {
                    key: 'cause',
                    label: t('flow.cause'),
                    value:
                      cause === ''
                        ? t('flow.noCause')
                        : h('span', { style: { color: 'var(--dsw-alias-state-warn-primary)' } }, cause),
                  })
                : null,
              flow.status === 'waiting_human'
                ? h(Field, {
                    key: 'delivery',
                    label: t('flow.delivery'),
                    value: deliverySummary(props.deliveries[id], t),
                  })
                : null,
            ),
            Object.keys(steps).length === 0
              ? null
              : h(
                  'div',
                  { style: { display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                  Object.keys(steps).map((stepName) => {
                    const ledger = steps[stepName] !== null && typeof steps[stepName] === 'object' ? steps[stepName] : {}
                    const runs = typeof ledger.runs === 'number' ? ledger.runs : 0
                    const verdict = text(ledger.lastVerdict, '')
                    return h(
                      'span',
                      { key: stepName, style: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 999, padding: '1px 8px' } },
                      `${stepName} × ${runs}${verdict === '' ? '' : ` · ${verdict}`}`,
                    )
                  }),
                ),
            modelHint(cause),
          )
        }),
      )
    }

    /* ------------------------------------------------------------------ *
     * The events tab
     * ------------------------------------------------------------------ */

    /**
     * The events tab: the audit tail, filtered by flow.
     *
     * @param {object} props - the tab
     * @param {object} props.state - the load state
     * @param {string} props.filter - the flow id filter
     * @param {Function} props.onFilter - the filter setter
     * @param {boolean} props.autoScroll - whether the list follows the tail
     * @param {Function} props.onAutoScroll - the auto-scroll switch
     * @param {object} props.scrollRef - the scroll container ref
     * @returns {object} the tab element
     */
    function EventsTab(props) {
      const t = props.t
      const events = asList(props.state.data)
      const filterIdentity = controlIdentity('events', 'filter')
      return h(
        'div',
        { style: S.list },
        h(
          'div',
          { style: S.row },
          h(
            'label',
            { style: { ...S.field, flex: '1 1 220px' } },
            h('label', { htmlFor: filterIdentity.id, style: S.label }, t('events.filter')),
            h('input', {
              ...filterIdentity,
              type: 'text',
              value: props.filter,
              placeholder: t('events.filterPlaceholder'),
              style: S.input,
              onChange: (event) => props.onFilter(event.target.value),
            }),
          ),
          props.filter === ''
            ? null
            : h(
                'button',
                { type: 'button', style: S.button, onClick: () => props.onFilter('') },
                t('events.clear'),
              ),
          h(
            'label',
            { style: { ...S.row, fontSize: 12 } },
            h('input', {
              ...controlIdentity('events', 'autoScroll'),
              type: 'checkbox',
              checked: props.autoScroll,
              onChange: (event) => props.onAutoScroll(event.target.checked),
            }),
            t('events.autoScroll'),
          ),
          h('span', { style: S.notice }, t('events.limit', { count: EVENT_LIMIT })),
        ),
        props.state.status === 'error' ? h('p', { style: S.error }, props.state.error) : null,
        events.length === 0
          ? h('p', { style: S.notice }, props.state.status === 'loading' ? t('loading') : t('events.empty'))
          : h(
              'div',
              {
                ref: props.scrollRef,
                style: S.eventList,
                onScroll: (event) => props.onScroll(event.target),
              },
              events.map((record, index) => {
                const subject = record.subject !== null && typeof record.subject === 'object' ? record.subject : null
                const key = `${readString(record.ts)}-${readString(record.flowId)}-${index}`
                const name = text(record.event, '-')
                // The event name gets its own wording, so a retry and a
                // source error read differently from the raw audit name.
                const label = t(`events.event.${name}`)
                const known = label !== `events.event.${name}`
                const source = readString(record.source)
                return h(
                  'div',
                  { key, style: S.event },
                  h(
                    'div',
                    { style: S.eventHead },
                    h('span', { style: { ...S.mono, fontSize: 11 } }, formatClock(record.ts)),
                    h(
                      'strong',
                      {
                        style: {
                          fontSize: 12,
                          color:
                            name === 'source.error'
                              ? 'var(--dsw-alias-state-error-primary)'
                              : name === 'flow.retried'
                                ? 'var(--dsw-alias-brand-primary)'
                                : undefined,
                        },
                      },
                      known ? label : name,
                    ),
                    readString(record.flowId) === ''
                      ? null
                      : h('span', { style: { ...S.mono, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, record.flowId),
                  ),
                  h(
                    'div',
                    { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', display: 'flex', gap: 10, flexWrap: 'wrap' } },
                    subject === null ? null : h('span', null, `${t('events.subject')}: ${text(subject.kind, '?')} · ${text(subject.id, '-')}`),
                    readString(record.step) === '' ? null : h('span', null, `${t('events.step')}: ${record.step}`),
                    readString(record.verdict) === '' ? null : h('span', null, `${t('events.verdict')}: ${record.verdict}`),
                    readString(record.failureKind) === '' ? null : h('span', null, `${t('events.failureKind')}: ${record.failureKind}`),
                    readString(record.errorCause) === ''
                      ? null
                      : h(
                          'span',
                          { style: { color: 'var(--dsw-alias-state-warn-primary)' } },
                          `${t('events.errorCause')}: ${record.errorCause}`,
                        ),
                    source === ''
                      ? null
                      : h('span', null, `${t('events.source')}: ${source}`),
                    name === 'flow.retried' && typeof record.round === 'number'
                      ? h('span', null, t('events.event.flow.retried.detail', { round: record.round }))
                      : null,
                    name === 'source.error'
                      ? h('span', null, t('events.event.source.error.detail'))
                      : null,
                  ),
                  readString(record.detail) === '' ? null : h('p', { style: { margin: 0, fontSize: 11, overflowWrap: 'anywhere' } }, record.detail),
                )
              }),
            ),
      )
    }

    /* ------------------------------------------------------------------ *
     * The panel
     * ------------------------------------------------------------------ */

    /**
     * The main-column panel.
     *
     * It owns the open tab and the poll loop. The loop lives in an effect,
     * so it runs exactly while the panel is mounted — that is, while the
     * panel is the open main-column entry.
     *
     * @param {object} props - the slot props
     * @returns {object} the panel element
     */
    function FlowboardPanel(props) {
      const t = typeof props.t === 'function' ? props.t : (key, params) => fallbackTranslate(key, params)
      const [modelSettingsTried, setModelSettingsTried] = React.useState(false)

      const [tab, setTab] = React.useState('sources')
      const [sources, setSources] = React.useState({ status: 'loading', data: [], error: '' })
      const [workflows, setWorkflows] = React.useState({ status: 'loading', data: [], error: '' })
      const [flows, setFlows] = React.useState({ status: 'loading', data: [], error: '' })
      const [events, setEvents] = React.useState({ status: 'loading', data: [], error: '' })
      const [causes, setCauses] = React.useState({})
      const [deliveries, setDeliveries] = React.useState({})
      const [workflowNames, setWorkflowNames] = React.useState([])
      const [eventFilter, setEventFilter] = React.useState('')
      const [autoScroll, setAutoScroll] = React.useState(true)
      const [flowNotice, setFlowNotice] = React.useState('')
      const [sourceNotice, setSourceNotice] = React.useState('')
      // The open source editor. It is null when no source is being edited.
      const [editor, setEditor] = React.useState(null)
      // The probe answers, by source id. A probe is read-only: it creates
      // no session and changes nothing.
      const [testResults, setTestResults] = React.useState({})
      // The source id whose probe runs right now, empty when none does.
      const [testing, setTesting] = React.useState('')
      // The sources whose removal has been confirmed by a second click.
      const [removing, setRemoving] = React.useState({})
      // The flow id whose retry runs right now, empty when none does.
      const [retrying, setRetrying] = React.useState('')
      // The retry refusal codes, by flow id.
      const [failedFlows, setFailedFlows] = React.useState({})

      const scrollRef = React.useRef(null)
      const autoScrollRef = React.useRef(true)
      const aliveRef = React.useRef(true)
      // How many polls the mounted panel has completed. It lives in the
      // browser only: a zero event count is a baseline, not a failure, once
      // at least one poll has answered.
      const [pollCount, setPollCount] = React.useState(0)

      /**
       * Record that a load failed.
       *
       * @param {Function} setter - the state setter of the tab
       * @param {unknown} error - the failure
       * @returns {void}
       */
      function failed(setter, error) {
        if (!aliveRef.current) return
        setter((current) => ({
          ...current,
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        }))
      }

      /**
       * Load the source list.
       *
       * @returns {Promise<void>} resolves once the answer was applied
       */
      const loadSources = React.useCallback(async () => {
        try {
          const [data, kinds] = await Promise.all([
            apiGet('/sources'),
            apiGet('/source-kinds').catch(() => []),
          ])
          if (!aliveRef.current) return
          registeredKinds = asList(kinds)
          setSources({ status: 'ready', data: asList(data), error: '' })
          setPollCount((current) => current + 1)
        } catch (error) {
          failed(setSources, error)
        }
      }, [])

      /**
       * Load the workflow list.
       *
       * The trigger form and the source editor's workflow picker are fed
       * from the same answer, so neither offers a workflow the Host does
       * not know.
       *
       * @returns {Promise<void>} resolves once the answer was applied
       */
      const loadWorkflows = React.useCallback(async () => {
        try {
          const data = await apiGet('/workflows')
          if (!aliveRef.current) return
          const list = asList(data)
          setWorkflows({ status: 'ready', data: list, error: '' })
          setWorkflowNames(
            list
              .map((workflow) => text(workflow.name, ''))
              .filter((name) => name !== ''),
          )
        } catch (error) {
          failed(setWorkflows, error)
        }
      }, [])

      /**
       * Load the flow list.
       *
       * The failure cause of a flow waiting for a human is not part of the
       * flow view; it is recorded in the audit trail. When a flow waits, the
       * tail is read as well, so the panel can say why it waits.
       *
       * @returns {Promise<void>} resolves once the answer was applied
       */
      const loadFlows = React.useCallback(async () => {
        try {
          const data = await apiGet('/flows')
          if (!aliveRef.current) return
          const list = asList(data)
          setFlows({ status: 'ready', data: list, error: '' })
          const waiting = list.filter((flow) => text(flow.status, '') === 'waiting_human' && text(flow.id, '') !== '')
          if (waiting.length === 0) {
            setCauses({})
            setDeliveries({})
            return
          }
          try {
            const records = asList(await apiGet('/events', { limit: EVENT_LIMIT }))
            const collected = {}
            for (const record of records) {
              const flowId = text(record.flowId, '')
              const cause = text(record.errorCause, '')
              if (flowId === '' || cause === '') continue
              collected[flowId] = cause
            }
            if (aliveRef.current) setCauses(collected)
          } catch {
            // The flow list is the primary answer; a missing cause is not
            // worth failing the tab over.
          }
          // The Delivery summary tells the human how often the same
          // question has been asked. It is a supplement, not the answer.
          try {
            const list2 = asList(await apiGet('/deliveries'))
            const collected2 = {}
            for (const delivery of list2) {
              const flowId = text(delivery.flowId, '')
              if (flowId === '') continue
              collected2[flowId] = delivery
            }
            if (aliveRef.current) setDeliveries(collected2)
          } catch {
            // A missing Delivery summary is not worth failing the tab over.
          }
        } catch (error) {
          failed(setFlows, error)
        }
      }, [])

      /**
       * Load the audit tail.
       *
       * @param {string} flowId - the flow id filter, empty for every flow
       * @returns {Promise<void>} resolves once the answer was applied
       */
      const loadEvents = React.useCallback(async (flowId) => {
        try {
          const data = await apiGet('/events', { limit: EVENT_LIMIT, flowId })
          if (!aliveRef.current) return
          setEvents({ status: 'ready', data: asList(data), error: '' })
        } catch (error) {
          failed(setEvents, error)
        }
      }, [])

      // The unmount guard. It is separate from the poll loop's own cleanup,
      // so switching tabs does not drop the answer of the tab left behind.
      React.useEffect(() => {
        aliveRef.current = true
        return () => {
          aliveRef.current = false
        }
      }, [])

      // The poll loop. One tab pulls at a time; the tab bar decides which.
      React.useEffect(() => {
        const tick = () => {
          if (tab === 'sources') void loadSources()
          else if (tab === 'workflows') void loadWorkflows()
          else if (tab === 'flows') void loadFlows()
          else void loadEvents(eventFilter)
        }
        tick()
        const timer = setInterval(tick, POLL_INTERVAL_MS)
        return () => {
          clearInterval(timer)
        }
      }, [tab, eventFilter, loadSources, loadWorkflows, loadFlows, loadEvents])

      // Both workflow pickers need the workflow names even when the
      // sources tab is the open one.
      React.useEffect(() => {
        void loadWorkflows()
      }, [loadWorkflows])

      // The event list follows its tail unless the reader scrolled up.
      React.useEffect(() => {
        const node = scrollRef.current
        if (node === null) return
        if (autoScrollRef.current) node.scrollTop = node.scrollHeight
      }, [events])

      /**
       * Switch one source on or off.
       *
       * @param {string} id - the source id
       * @param {boolean} enabled - the wanted state
       * @returns {Promise<void>} resolves once the Host answered
       */
      async function toggleSource(id, enabled) {
        setSourceNotice('')
        try {
          await apiPost(`/sources/${encodeURIComponent(id)}/toggle`, { enabled })
          await loadSources()
        } catch (error) {
          setSourceNotice(
            `${t('source.toggleFailed')}: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }

      /**
       * Open the editor of one source.
       *
       * The form is seeded from the source view. A view that carries the
       * definition pre-fills it; a view that carries only the identity
       * opens an empty form, and an empty field means "keep the stored
       * value" — the Host merges an update into the stored definition.
       *
       * @param {string} id - the source id
       * @returns {void}
       */
      function editSource(id) {
        const source = asList(sources.data).find((entry) => text(entry.id, '') === id)
        const kind = source === undefined ? '' : text(source.kind, '')
        if (!isUserSourceKind(kind)) {
          setSourceNotice(t('source.builtinNote'))
          return
        }
        setSourceNotice('')
        setEditor({
          id,
          kind,
          state: sourceFormState(definitionOfSource(source, kind), kind),
          busy: false,
        })
      }

      /**
       * Open the editor of a new source.
       *
       * The kind is picked first: the form of one kind offers the fields
       * of that kind, so there is nothing to fill in before the kind is
       * known.
       *
       * @returns {void}
       */
      function newSource() {
        setSourceNotice('')
        setEditor({ id: '', kind: '', state: {}, busy: false })
      }

      /**
       * Change one field of the open editor.
       *
       * @param {string} name - the field name
       * @param {string} value - the new value
       * @returns {void}
       */
      function changeEditorField(name, value) {
        setEditor((current) => {
          if (current === null) return current
          return { ...current, state: { ...current.state, [name]: value } }
        })
      }

      /**
       * Change the kind of the source the open editor holds.
       *
       * The kind decides the fields, so the state is rebuilt: the fields
       * of the old kind are not fields of the new one.
       *
       * @param {string} kind - the new kind
       * @returns {void}
       */
      function changeEditorKind(kind) {
        setEditor((current) => {
          if (current === null) return current
          if (current.id !== '') return current
          return { ...current, kind, state: sourceFormState(null, kind) }
        })
      }

      /**
       * Save the source the open editor holds.
       *
       * A new source needs an id and a kind; the id is derived from the
       * label when the reader did not type one, so the common case is two
       * fields and a save.
       *
       * @returns {Promise<void>} resolves once the Host answered
       */
      async function submitEditor() {
        if (editor === null) return
        setEditor((current) => (current === null ? current : { ...current, busy: true }))
        setSourceNotice('')
        try {
          if (editor.id === '') {
            const kind = editor.kind === '' ? USER_SOURCE_KINDS[0] : editor.kind
            const label = readFormValue(editor.state, 'label')
            const id = sourceIdOf(label, kind)
            const definition = sourceDefinitionOf(editor.state, kind, id)
            await apiPost('/sources', { source: definition })
            setEditor(null)
            setSourceNotice(t('source.created', { id }))
          } else {
            const definition = sourceDefinitionOf(editor.state, editor.kind, editor.id)
            await apiPost(`/sources/${encodeURIComponent(editor.id)}/update`, { source: definition })
            setEditor(null)
            setSourceNotice(t('source.updated', { id: editor.id }))
          }
          await loadSources()
        } catch (error) {
          setSourceNotice(
            `${t('source.saveFailed')}: ${error instanceof Error ? error.message : String(error)}`,
          )
          setEditor((current) => (current === null ? current : { ...current, busy: false }))
        }
      }

      /**
       * Close the open editor.
       *
       * @returns {void}
       */
      function cancelEditor() {
        setEditor(null)
      }

      /**
       * Probe one source without creating a session.
       *
       * The probe is read-only: it asks the source's own probe and shows
       * what came back. It never opens a flow.
       *
       * @param {string} id - the source id
       * @returns {Promise<void>} resolves once the Host answered
       */
      async function testSource(id) {
        setTesting(id)
        setSourceNotice('')
        try {
        const payload = await apiPost(`/sources/${encodeURIComponent(id)}/test`)
          const source = asList(sources.data).find((entry) => text(entry.id, '') === id)
          setTestResults((current) => ({
            ...current,
            [id]: probeView(payload, readString(source?.tokenEnvName), t),
          }))
        } catch (error) {
          setSourceNotice(
            `${t('source.testFailed')}: ${error instanceof Error ? error.message : String(error)}`,
          )
        } finally {
          setTesting((current) => (current === id ? '' : current))
        }
      }

      /**
       * Ask whether one source should really be removed.
       *
       * The removal needs a second click, so a stray click never deletes a
       * source. A built-in source cannot be removed at all.
       *
       * @param {string} id - the source id
       * @returns {void}
       */
      function askRemove(id) {
        if (isBuiltinSourceId(id)) {
          setSourceNotice(t('source.removeBuiltin'))
          return
        }
        setRemoving((current) => ({ ...current, [id]: true }))
      }

      /**
       * Remove one source.
       *
       * @param {string} id - the source id
       * @returns {Promise<void>} resolves once the Host answered
       */
      async function removeSource(id) {
        setSourceNotice('')
        try {
          await apiPost(`/sources/${encodeURIComponent(id)}/remove`)
          setRemoving((current) => {
            const next = { ...current }
            delete next[id]
            return next
          })
          setTestResults((current) => {
            const next = { ...current }
            delete next[id]
            return next
          })
          setSourceNotice(t('source.removed', { id }))
          await loadSources()
        } catch (error) {
          setSourceNotice(
            `${t('source.removeFailed')}: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }

      /**
       * Retry the step one flow is waiting on.
       *
       * The retry re-runs the current step in a new round. Only a flow
       * that waits for a human may be retried; the Host refuses the
       * others, and the refusal says why.
       *
       * @param {string} id - the flow id
       * @returns {Promise<void>} resolves once the Host answered
       */
      async function retryFlow(id) {
        setRetrying(id)
        setFlowNotice('')
        try {
          const payload = await apiPost(`/flows/${encodeURIComponent(id)}/retry`)
          const answer = payload !== null && typeof payload === 'object' ? payload : {}
          setFlowNotice(
            t('flow.retryOk', {
              flowId: text(answer.flowId, id),
              step: text(answer.step, '-'),
              round: typeof answer.round === 'number' ? String(answer.round) : '-',
            }),
          )
          await loadFlows()
        } catch (error) {
          const code = error !== null && typeof error === 'object' ? readString(error.code) : ''
          const reason = code === '' ? '' : t(`flow.retryCode.${code}`)
          const detail = error instanceof Error ? error.message : String(error)
          setFlowNotice(
            `${t('flow.retryFailed')}: ${reason === '' ? detail : `${reason} (${code}) — ${detail}`}`,
          )
          setFailedFlows((current) => ({ ...current, [id]: code }))
        } finally {
          setRetrying((current) => (current === id ? '' : current))
        }
      }

      /**
       * Open the native session of one flow.
       *
       * @param {string} sessionId - the session id
       * @returns {void}
       */
      function openSession(sessionId) {
        const workspace = hostCtx !== null && typeof hostCtx.get === 'function' ? hostCtx.get('uiWorkspace') : undefined
        if (workspace === undefined || workspace === null || typeof workspace.openSession !== 'function') {
          setFlowNotice(t('flow.openUnavailable'))
          return
        }
        try {
          workspace.openSession(sessionId)
          setFlowNotice(t('flow.opened'))
        } catch (error) {
          setFlowNotice(
            `${t('flow.openFailed')}: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }

      /**
       * Show the events of one flow and switch to the events tab.
       *
       * @param {string} flowId - the flow id
       * @returns {void}
       */
      function filterEvents(flowId) {
        setEventFilter(flowId)
        setTab('events')
      }

      /**
       * Note that the reader scrolled the event list.
       *
       * @param {object} node - the scroll container
       * @returns {void}
       */
      function onScroll(node) {
        if (node === null || node === undefined) return
        const atBottom = node.scrollTop + node.clientHeight >= node.scrollHeight - 24
        autoScrollRef.current = atBottom
        setAutoScroll(atBottom)
      }

      /**
       * Open the host's model settings from the model-not-ready hint.
       *
       * @returns {void}
       */
      function goToModelSettings() {
        const opened = openModelSettings()
        setModelSettingsTried(!opened)
      }

      let content
      if (tab === 'sources') {
        content = h(SourcesTab, {
          state: sources,
          workflows: workflowNames,
          editor,
          testResults,
          testing,
          removing,
          pollCount,
          onToggle: (id, enabled) => { void toggleSource(id, enabled) },
          onNew: newSource,
          onEdit: editSource,
          onEditorChange: changeEditorField,
          onEditorKind: changeEditorKind,
          onEditorSubmit: () => { void submitEditor() },
          onEditorCancel: cancelEditor,
          onTest: (id) => { void testSource(id) },
          onRemoveAsk: askRemove,
          onRemove: (id) => { void removeSource(id) },
          t,
        })
        content = h(
          'div',
          { style: S.list },
          sourceNotice === '' ? null : h('p', { style: S.error }, sourceNotice),
          content,
        )
      } else if (tab === 'workflows') {
        content = h(WorkflowsTab, { state: workflows, t })
      } else if (tab === 'flows') {
        content = h(FlowsTab, {
          state: flows,
          causes,
          deliveries,
          retrying,
          failedFlows,
          modelSettingsTried,
          notice: flowNotice,
          onRetry: (id) => { void retryFlow(id) },
          onOpen: openSession,
          onFilterEvents: filterEvents,
          onModelSettings: goToModelSettings,
          t,
        })
      } else {
        content = h(EventsTab, {
          state: events,
          filter: eventFilter,
          onFilter: setEventFilter,
          autoScroll,
          onAutoScroll: (value) => {
            autoScrollRef.current = value
            setAutoScroll(value)
          },
          onScroll,
          scrollRef,
          t,
        })
      }

      return h(
        'div',
        { style: S.root },
        h(
          'header',
          { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
          h('h2', { style: S.heading }, t('title')),
          h('p', { style: S.subtle }, t('intro')),
        ),
        h(TabBar, { tab, onSelect: setTab, t }),
           h('div', { style: S.body }, content),
      )
    }

    /**
     * Translate one key without the locale service.
     *
     * The panel always receives a translate function from the slot runtime;
     * this is the fallback for the case where it does not, so the panel
     * still renders readable text instead of raw keys.
     *
     * @param {string} key - the dictionary key
     * @param {Record<string, unknown>} [params] - the template parameters
     * @returns {string} the translated text
     */
    function fallbackTranslate(key, params) {
      const template = DICTS.zh[key] ?? key
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (match, name) =>
        name in params ? String(params[name]) : match)
    }

    /**
     * Open the host's model settings from a panel hint.
     *
     * The settings shell owns a `settings.open` shortcut command and a
     * Models section registered under the id `models`. The panel does not
     * import the shell: it asks the host's shortcut service for the command's
     * effective binding, then opens the modal through the shell's trigger and
     * selects the Models row. Both steps are best-effort — when the shell is
     * absent the hint still reads as plain guidance.
     *
     * @returns {boolean} whether the settings trigger was found
     */
    function openModelSettings() {
      try {
        const doc = globalThis.document
        if (doc === undefined || doc === null || typeof doc.querySelector !== 'function') return false
        const shortcuts = hostCtx !== null && typeof hostCtx.get === 'function' ? hostCtx.get('shortcuts') : undefined
        const catalog = shortcuts !== null && shortcuts !== undefined && typeof shortcuts.catalog?.getSnapshot === 'function'
          ? shortcuts.catalog.getSnapshot()
          : []
        const command = Array.isArray(catalog) ? catalog.find((row) => row?.id === 'settings.open') : undefined
        // The trigger sits in the sidebar's settings row; its aria-keyshortcuts
        // attribute is derived from the same command's binding catalog.
        const trigger = doc.querySelector('button[aria-haspopup="dialog"][aria-keyshortcuts]')
        if (trigger === null || typeof trigger.click !== 'function') return false
        trigger.click()
        const modal = doc.querySelector('[data-shortcut-modal="settings"]')
        if (modal !== null && typeof modal.querySelectorAll === 'function') {
          const rows = modal.querySelectorAll('nav button')
          const commandLabel = typeof command?.label === 'string' ? command.label : ''
          const models = Array.from(rows).find((row) => {
            const label = typeof row.textContent === 'string' ? row.textContent : ''
            return label !== '' && commandLabel !== '' && label.includes(commandLabel)
          })
          if (models !== undefined && typeof models.click === 'function') {
            models.click()
          } else if (command === undefined && rows.length > 1 && typeof rows[1].click === 'function') {
            // The models section is the second row of the shipped shell;
            // its label is localized, so fall back to row position only
            // when the catalog did not name the command.
            rows[1].click()
          }
        }
        return true
      } catch {
        return false
      }
    }

    /* ------------------------------------------------------------------ *
     * Registration
     * ------------------------------------------------------------------ */

    return {
      /**
       * Client services this plugin needs.
       *
       * `slots` is the renderer-owned slot registry, `layout` the panel
       * navigation face, `uiWorkspace` the session navigation face (the
       * panel opens a native session through it), and `locale` the
       * dictionary service.
       */
      inject: ['slots', 'layout', 'uiWorkspace', 'locale'],

      /**
       * Register the sidebar entry and the main panel.
       *
       * @param {object} ctx - the client root context
       * @returns {void}
       */
      apply(ctx) {
        hostCtx = ctx

        ctx.effect(
          () => ctx.locale.register(NS, { zh: DICTS.zh, en: DICTS.en }),
          'flowboard: dictionaries',
        )
        const t = ctx.locale.bind(NS)
        activeLocale = typeof ctx.locale?.current === 'function' ? ctx.locale.current() : 'zh'

        // ① The sidebar entry. Its `id` MUST equal the main slot's `key`.
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_KEY,
              order: 40,
              label: () => t('label'),
              locale: NS,
            },
            FlowboardIcon,
          ),
        )

        // ② The main column panel. Its `key` MUST equal the sidebar `id`.
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: PANEL_KEY,
              locale: NS,
            },
            FlowboardPanel,
          ),
        )
      },
    }
  },
})
