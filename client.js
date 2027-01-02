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
 *     follows light and dark themes. Panel rules are locally scoped.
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
    const TABS = ['flows', 'workflows', 'sources', 'events']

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
        'tab.flows': "运行记录",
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
        'flow.status.waiting_human': "待处理",
        'flow.status.done': "已结束",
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
        'ui.wf.path': "通过路径",
        'ui.wf.use': "填写触发参数",
        'ui.wf.end': "结束",
        'ui.wf.back': "返回 {name}",
        'ui.wf.other': "其他步骤",
        'ui.wf.categories': "失败类型",
        'ui.wf.retry': "重试目标",
        'ui.wf.attempts': "尝试次数",
        'ui.sources.title': "事件来源",
        'ui.sources.count': "已启用 {active} / {count}",
        'ui.sources.details': "来源详情",
        'ui.sources.events': "{count} 个事件",
        'ui.sources.attention': "需检查",
        'ui.sources.webhook': "本地 Webhook",
        'ui.sources.fold': "收起",
        'ui.sources.viewRun': "查看本次运行",
        'ui.sources.unavailable': "暂未找到所选工作流，请等待列表更新或重新选择。",
        'flow.status.failed': "未通过",
        'flow.status.passed': "已通过",
        'ui.status': "按运行状态筛选",
        'ui.all': "全部",
        'ui.running': "运行中",
        'ui.waiting_human': "待处理",
        'ui.ended': "已结束",
        'ui.round': "第 {round} 轮",
        'ui.search': "搜索主体、工作流或编号",
        'ui.latest': "最近更新优先",
        'ui.recent': "最近运行",
        'ui.details': "运行详情",
        'ui.noMatches': "没有匹配的运行记录",
        'ui.noRuns': "暂无运行记录",
        'ui.timeline': "事件轨迹",
        'ui.steps': "执行步骤",
        'ui.runs': "{count} 次",
        'ui.retryHelp': "重新执行当前步骤",
        'ui.cause.timeout': "等待超时",
        'ui.cause.report_invalid': "回执无效",
        'ui.cause.report_missing': "缺少回执",
        'ui.cause.source_error': "来源异常",
        'ui.cause.runner': "执行异常",
        'ui.cause.max_runs_exhausted': "已达执行上限",
        'ui.cause.canceled': "已取消",
        'ui.advice.report_missing': "会话没有返回有效回执。先查看最后一轮输出，确认模型可用，再决定是否重新执行。",
        'ui.advice.timeout': "先打开会话确认执行已经停止，避免重试时重复操作。",
        'ui.advice.report_invalid': "请对照事件轨迹核对回执字段和测试结果，再决定是否重试。",
        'ui.advice.other': "请先检查会话和事件轨迹。重试会再次执行当前步骤。",
      },
      en: {
        label: 'Flowboard',
        title: 'Flowboard',
        intro: 'One event becomes one native DSH session.',
        'tab.sources': 'Sources',
        'tab.workflows': 'Workflows',
        'tab.flows': "Runs",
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
        'flow.status.waiting_human': "Needs attention",
        'flow.status.done': "Ended",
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
        'ui.wf.path': "Pass path",
        'ui.wf.use': "Set up trigger",
        'ui.wf.end': "End",
        'ui.wf.back': "Back to {name}",
        'ui.wf.other': "Other steps",
        'ui.wf.categories': "Failure types",
        'ui.wf.retry': "Retry target",
        'ui.wf.attempts': "Attempts",
        'ui.sources.title': "Event sources",
        'ui.sources.count': "{active} of {count} enabled",
        'ui.sources.details': "Source details",
        'ui.sources.events': "Events · {count}",
        'ui.sources.attention': "Needs attention",
        'ui.sources.webhook': "Local webhook",
        'ui.sources.fold': "Collapse",
        'ui.sources.viewRun': "View this run",
        'ui.sources.unavailable': "This workflow is unavailable. Wait for the list to refresh or choose another workflow.",
        'flow.status.failed': "Failed",
        'flow.status.passed': "Passed",
        'ui.status': "Filter by status",
        'ui.all': "All",
        'ui.running': "Running",
        'ui.waiting_human': "Waiting",
        'ui.ended': "Ended",
        'ui.round': "Round {round}",
        'ui.search': "Search runs, workflows or IDs",
        'ui.latest': "Latest first",
        'ui.recent': "Recent runs",
        'ui.details': "Run details",
        'ui.noMatches': "No matching runs",
        'ui.noRuns': "No runs yet",
        'ui.timeline': "Timeline",
        'ui.steps': "Steps",
        'ui.runs': "{count} runs",
        'ui.retryHelp': "Run this step again",
        'ui.cause.timeout': "Timed out",
        'ui.cause.report_invalid': "Invalid report",
        'ui.cause.report_missing': "Missing report",
        'ui.cause.source_error': "Source error",
        'ui.cause.runner': "Runner error",
        'ui.cause.max_runs_exhausted': "Run limit reached",
        'ui.cause.canceled': "Canceled",
        'ui.advice.report_missing': "Check the last response and model availability before retrying this step.",
        'ui.advice.timeout': "Open the session and confirm that execution stopped before retrying.",
        'ui.advice.report_invalid': "Check receipt fields and test results in the timeline before retrying.",
        'ui.advice.other': "Review the session and timeline first. Retrying runs this step again.",
      },
    }

    // Render the stylesheet with the panel. Container queries track the
    // actual column width as the user resizes the host's sidebar.
    const PANEL_CSS = `
.fb-panel {
  --fb-ink:var(--dsw-alias-label-primary,CanvasText);
  --fb-muted:var(--dsw-alias-label-secondary,GrayText);
  --fb-surface:var(--dsw-alias-bg-layer-1,Canvas);
  --fb-line:color-mix(in srgb,var(--fb-ink) 13%,var(--fb-surface));
  --fb-soft:color-mix(in srgb,var(--fb-ink) 4%,var(--fb-surface));
  --fb-accent:color-mix(in oklab,#00a28f 68%,var(--fb-ink));
  --fb-tint:color-mix(in srgb,var(--fb-accent) 10%,var(--fb-surface));
  --fb-success:var(--dsw-alias-state-success-primary,var(--fb-accent));
  --fb-danger:var(--dsw-alias-state-error-primary,#d34950);
  --fb-warning:var(--dsw-alias-state-warn-primary,#bb781f);
  container:fb / inline-size;
  color:var(--fb-ink);background:var(--fb-surface);display:flex;flex-flow:column;
  height:100%;max-height:100%;min-height:0;min-width:0;width:100%;flex:1;overflow:hidden;
  font:inherit;font-size:14px;line-height:1.5;text-align:start;
}
.fb-panel * {box-sizing:border-box}
.fb-panel button,.fb-panel input,.fb-panel select,.fb-panel textarea {font:inherit;color:inherit;max-width:100%;accent-color:var(--fb-accent)}
.fb-panel button {background:none;border:none;padding:0;cursor:pointer;line-height:1.45;transition:background-color .15s,color .15s}
.fb-panel button:hover:not(:disabled) {box-shadow:inset 0 0 0 100px color-mix(in srgb,var(--fb-ink) 5%,transparent)}
.fb-panel button:disabled {opacity:.52;cursor:default}
.fb-panel :focus-visible {outline:2px solid var(--fb-accent);outline-offset:-2px}
.fb-panel svg {flex-shrink:0}
.fb-panel code,.fb-panel time {font:12px/1.6 ui-monospace,Menlo,monospace;overflow-wrap:anywhere}
.fb-panel .fb-frame {width:100%;max-width:1440px;margin:0 auto;min-height:0;display:flex;flex:1;flex-flow:column;padding-inline:clamp(16px,3cqi,42px)}
.fb-panel .fb-top,.fb-panel .fb-between,.fb-panel .fb-headline,.fb-panel .fb-line,.fb-panel .fb-meta,.fb-panel .fb-tabs,.fb-panel .fb-tab,.fb-panel .fb-pill,.fb-panel .fb-commands,.fb-panel .fb-action,.fb-panel .fb-secondary,.fb-panel .fb-context,.fb-panel .fb-tools,.fb-panel .fb-filters,.fb-panel .fb-search {
  display:flex;align-items:center;gap:8px;min-width:0
}
.fb-panel .fb-between,.fb-panel .fb-top,.fb-panel .fb-tools {justify-content:space-between}
.fb-panel .fb-top {padding:24px 0 14px}
.fb-panel .fb-headline {gap:12px}
.fb-panel .fb-logo {display:grid;place-items:center;height:36px;width:36px;background:var(--fb-tint);border-radius:11px;color:var(--fb-accent)}
.fb-panel .fb-headline h2 {font:inherit;font-size:21px;font-weight:650;letter-spacing:-.025em;margin:0;color:var(--fb-ink)}
.fb-panel .fb-action,.fb-panel .fb-secondary {border:1px solid var(--fb-line);padding:8px 13px;border-radius:9px;justify-content:center;font-size:13px;font-weight:550;gap:7px}
.fb-panel .fb-action {background:#087768;color:#fff;border-color:transparent}
.fb-panel .fb-action:hover:not(:disabled) {background:#075e54}
.fb-panel .fb-tabs {gap:26px;border-bottom:1px solid var(--fb-line)}
.fb-panel .fb-tab {padding:12px 3px;color:var(--fb-muted);font-weight:500;position:relative}
.fb-panel .fb-tab[aria-selected=true] {color:var(--fb-accent);font-weight:650}
.fb-panel .fb-tab[aria-selected=true]:after {content:"";position:absolute;inset:auto 0 -1px 0;height:2px;border-radius:2px;background:currentColor}
.fb-panel .fb-body {flex:1;min-width:0;min-height:0;overflow:auto;padding:20px 0;scrollbar-width:thin;overflow-wrap:anywhere}
.fb-panel .fb-runs,.fb-panel .fb-events {height:100%;display:flex;flex-direction:column;gap:16px}
.fb-panel .fb-tools,.fb-panel .fb-commands,.fb-panel .fb-line,.fb-panel .fb-context {flex-wrap:wrap;gap:10px}
.fb-panel .fb-filters {background:var(--fb-soft);border-radius:10px;gap:2px;padding:3px;flex-wrap:wrap}
.fb-panel .fb-filters button {display:flex;align-items:center;gap:7px;padding:6px 11px;color:var(--fb-muted);font-size:13px;border-radius:8px;font-weight:500}
.fb-panel .fb-filters button[aria-pressed=true] {background:var(--fb-surface);color:var(--fb-ink);font-weight:600;box-shadow:0 1px 3px #0001,0 0 0 1px var(--fb-line)}
.fb-panel .fb-filters button span {font-variant-numeric:tabular-nums;font-size:12px}
.fb-panel .fb-filters button[data-scope=waiting_human] span {color:var(--fb-warning)}
.fb-panel .fb-search {border:1px solid var(--fb-line);border-radius:9px;padding:0 12px;width:clamp(230px,28cqi,360px);color:var(--fb-muted);font-size:13px}
.fb-panel .fb-search:focus-within {border-color:var(--fb-accent)}
.fb-panel .fb-search input {flex:1;min-width:0;border:none;background:none;outline:none;color:var(--fb-ink);padding:9px 0}
.fb-panel .fb-layout {flex:1;min-height:0;position:relative;--aside:clamp(330px,37%,465px);--space:20px}
.fb-panel .fb-stack {height:100%;width:calc(100% - var(--aside) - var(--space));overflow:auto;scrollbar-width:thin}
.fb-panel .fb-stack>.fb-caption {padding:0 6px 10px}
.fb-panel .fb-caption {font-size:13px;font-weight:600;color:var(--fb-ink)}
.fb-panel .fb-row+.fb-row {border-top:1px solid var(--fb-line)}
.fb-panel .fb-row[data-active=true]+.fb-row,.fb-panel .fb-row[data-active=true] {border-top-color:transparent}
.fb-panel .fb-run {display:flex;align-items:center;padding:16px 14px;gap:12px;width:100%;text-align:start;border-radius:11px}
.fb-panel .fb-run[aria-pressed=true] {background:var(--fb-tint);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--fb-accent) 24%,transparent)}
.fb-panel .fb-description {flex:1;min-width:0;display:grid;gap:6px}
.fb-panel .fb-description strong {font-weight:600;font-size:14px}
.fb-panel .fb-description strong,.fb-panel .fb-description .fb-meta span {overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fb-panel .fb-meta,.fb-panel small,.fb-panel .fb-end time {font-size:12px;gap:6px;font-weight:400;color:var(--fb-muted)}
.fb-panel .fb-end {display:grid;justify-items:end;gap:4px}
.fb-panel .fb-end time {font:inherit;font-size:11px;font-variant-numeric:tabular-nums}
.fb-panel [data-status] {--tone:var(--fb-muted);color:var(--tone)}
.fb-panel [data-status=passed] {--tone:var(--fb-success)}
.fb-panel [data-status=waiting_human] {--tone:var(--fb-warning)}
.fb-panel [data-status=failed] {--tone:var(--fb-danger)}
.fb-panel [data-status=running] {--tone:color-mix(in oklab,#4889fc 75%,var(--fb-ink))}
.fb-panel .fb-mark,.fb-panel .fb-pill {background:color-mix(in srgb,var(--tone) 10%,var(--fb-surface))}
.fb-panel .fb-mark {display:grid;place-items:center;width:36px;height:36px;border-radius:12px;flex:none}
.fb-panel .fb-pill {display:inline-flex;white-space:nowrap;gap:5px;border-radius:7px;padding:3px 8px;font-size:12px;font-weight:550}
.fb-panel .fb-detail {position:absolute;inset:0 0 auto auto;width:var(--aside);max-height:100%;overflow:auto;border:1px solid var(--fb-line);border-radius:15px;padding:21px;scrollbar-width:thin}
.fb-panel .fb-detail h3 {font-size:18px;font-weight:620;line-height:1.42;margin:20px 0 6px;color:var(--fb-ink)}
.fb-panel .fb-detail .fb-meta,.fb-panel .fb-context .fb-meta {flex-wrap:wrap}
.fb-panel .fb-commands {margin:18px 0;gap:8px}
.fb-panel .fb-help {font-size:13px;background:color-mix(in srgb,var(--fb-warning) 8%,var(--fb-surface));padding:14px;border-radius:10px;margin:12px 0 18px}
.fb-panel .fb-help strong {color:var(--fb-warning)}
.fb-panel .fb-help p {margin:6px 0 12px;line-height:1.7}
.fb-panel .fb-help small {display:block;margin-top:8px}
.fb-panel .fb-steps,.fb-panel .fb-facts {border-top:1px solid var(--fb-line);padding:16px 0;font-size:13px}
.fb-panel .fb-step {margin-top:12px;display:flex;gap:9px;align-items:center}
.fb-panel .fb-step span:first-child {display:grid}
.fb-panel .fb-step span:nth-child(2) {flex:1}
.fb-panel .fb-facts {display:grid;grid-template-columns:auto minmax(0,1fr);gap:10px 16px;margin:0;padding-bottom:0;font-size:12px}
.fb-panel .fb-note {margin:0;font-size:13px;padding:9px 12px;border-radius:8px;background:var(--fb-soft)}
.fb-panel .fb-link {font-weight:500;color:var(--fb-accent);font-size:13px;overflow-wrap:anywhere}
.fb-panel .fb-empty {display:grid;justify-items:center;gap:10px;color:var(--fb-muted);padding:54px 12px}
.fb-panel .fb-context {background:var(--fb-soft);padding:16px;border-radius:12px}
.fb-panel .fb-context>div {flex:1;min-width:min(200px,100%)}
.fb-panel .fb-track {list-style:none;padding:0 14px;margin:0;overflow:auto;scrollbar-width:thin}
.fb-panel .fb-track li {display:grid;grid-template-columns:72px 26px minmax(0,1fr);gap:12px;align-items:start}
.fb-panel .fb-track li>div {padding-bottom:24px}
.fb-panel .fb-track time {color:var(--fb-muted);padding-top:4px}
.fb-panel .fb-line {min-height:26px}
.fb-panel .fb-track .fb-meta {margin-top:4px;flex-wrap:wrap}
.fb-panel .fb-pin {display:grid;place-items:center;border-radius:50%;height:26px;background:var(--fb-soft);position:relative}
.fb-panel .fb-track li:not(:last-child) .fb-pin:after {content:"";width:1px;background:var(--fb-line);position:absolute;top:100%;height:28px}
@container fb (max-width:780px) {
  .fb-panel .fb-runs {height:auto}
  .fb-panel .fb-row[data-fold=true] .fb-detail {display:none}
  .fb-panel .fb-row {overflow-anchor:none}
  .fb-panel .fb-stack,.fb-panel .fb-detail {height:auto;width:auto;max-height:none;overflow:visible;position:static}
  .fb-panel .fb-detail {margin:6px 0 16px;padding:16px}
  .fb-panel .fb-tools .fb-search {width:100%}
  .fb-panel .fb-tools .fb-filters {width:100%;justify-content:space-between}
  .fb-panel .fb-tabs {gap:12px}
  .fb-panel .fb-tab {font-size:13px;justify-content:center}
  .fb-panel .fb-top {padding:16px 0 10px}
  .fb-panel .fb-body {padding-block:14px}
}
@container fb (max-width:520px) {
  .fb-panel .fb-frame {padding-inline:12px}
  .fb-panel .fb-filters button {padding:6px 5px;font-size:12px;gap:4px}
  .fb-panel .fb-tabs {justify-content:space-between;gap:3px}
  .fb-panel .fb-tab {gap:4px;padding:10px 2px}
  .fb-panel .fb-tab svg,.fb-panel .fb-mark {display:none}
  .fb-panel .fb-run {padding:12px 10px;gap:8px}
  .fb-panel .fb-meta {gap:4px}
  .fb-panel .fb-end time {font-size:10px}
  .fb-panel .fb-track {padding:0}
  .fb-panel .fb-track li {grid-template-columns:60px 22px minmax(0,1fr);gap:7px}
  .fb-panel .fb-pin {height:22px}
  .fb-panel .fb-headline h2 {font-size:18px}
  .fb-panel .fb-top .fb-action {padding:8px 11px}
  .fb-panel .fb-headline {gap:8px}
}
@media (prefers-reduced-motion:reduce) { .fb-panel button {transition:none} }
.fb-panel .fb-wf {
  min-width: 0;
  overflow-wrap: anywhere;
  line-height: 1.5;
}
.fb-panel .fb-wf-head,
.fb-panel .fb-wf-actions,
.fb-panel .fb-wf-path,
.fb-panel .fb-wf-hop {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  color: var(--fb-muted);
  font-size: 12px;
}
.fb-panel .fb-wf-head strong {
  color: var(--fb-ink);
  font-size: 16px;
  letter-spacing: -.015em;
}
.fb-panel .fb-wf-head > :last-child { margin-inline-start: auto; }
.fb-panel .fb-wf-state {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  font-weight: 600;
}
.fb-panel .fb-wf-state::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
.fb-panel .fb-wf-map {
  display: grid;
  gap: 8px;
  background: var(--fb-soft);
  border-radius: 10px;
  padding: 12px;
}
.fb-panel .fb-wf-label { min-width: 6em; }
.fb-panel .fb-wf-hop { flex-wrap: nowrap; max-width: 100%; }
.fb-panel .fb-wf-hop svg { flex-shrink: 0; }
.fb-panel .fb-wf-node {
  display: inline-flex;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
  align-items: center;
  gap: 7px;
  border: 1px solid var(--fb-line);
  padding: 4px 10px;
  background: var(--fb-surface);
  color: var(--fb-ink);
  border-radius: 7px;
  font-size: 13px;
  font-weight: 600;
}
.fb-panel .fb-wf-entry {
  background: var(--fb-tint);
  color: var(--fb-accent);
  border-color: currentColor;
}
.fb-panel .fb-wf-entry > span { flex-shrink: 0; font-size: 11px; font-weight: 500; }
.fb-panel .fb-wf-actions { justify-content: space-between; }
.fb-panel .fb-wf-detail {
  border-top: 1px solid var(--fb-line);
  padding-block: 10px 4px;
  color: var(--fb-ink);
  font-size: 13px;
}
.fb-panel .fb-wf-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(160px, 100%), 1fr));
  gap: 10px 16px;
  margin: 8px 0 0;
}
.fb-panel .fb-wf-fields dt { color: var(--fb-muted); font-size: 12px; }
.fb-panel .fb-wf-fields dd { margin: 2px 0 0; }
.fb-panel .fb-wf-branch {
  display: inline-block;
  background: var(--fb-soft);
  border-radius: 4px;
  padding: 1px 6px;
  margin: 0 4px 3px 0;
  font-size: 12px;
}
@container fb (max-width: 640px) {
  .fb-panel .fb-wf-head > :last-child { margin-inline-start: 0; }
  .fb-panel .fb-wf-head strong { width: 100%; }
  .fb-panel .fb-wf-map { padding: 10px; gap: 10px; }
  .fb-panel .fb-wf-label { min-width: 0; }
  .fb-panel .fb-wf-path, .fb-panel .fb-wf-hop { gap: 5px; }
  .fb-panel .fb-wf-actions > button { min-height: 40px; white-space: normal; }
  .fb-panel .fb-wf-fields { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.fb-panel .fb-sources { color:var(--fb-ink); overflow-wrap:anywhere }
.fb-panel .fb-sources [hidden] { display:none !important }
.fb-panel .fb-src-bar, .fb-panel .fb-src-actions, .fb-panel .fb-src-meta {
  display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0
}
.fb-panel .fb-src-bar { justify-content:space-between; gap:10px 16px }
.fb-panel .fb-src-bar > * { min-width:0 }
.fb-panel .fb-src-description { display:grid; gap:5px; flex:1 1 260px; min-width:0 }
.fb-panel .fb-src-meta { color:var(--fb-muted); font-size:12px; line-height:1.5; gap:3px 16px; font-variant-numeric:tabular-nums }
.fb-panel .fb-src-list { border:1px solid var(--fb-line); border-radius:12px; background:var(--fb-surface); min-width:0 }
.fb-panel .fb-src-row { display:grid; grid-template-columns:minmax(0,1fr); gap:8px; padding:15px 17px; font-size:13px; line-height:1.5 }
.fb-panel .fb-src-row + .fb-src-row { border-top:1px solid var(--fb-line) }
.fb-panel .fb-src-state { display:inline-flex; gap:5px; align-items:center; color:var(--fb-muted); font-size:12px }
.fb-panel .fb-src-state::before { content:''; width:6px; height:6px; border-radius:50%; background:currentColor }
.fb-panel .fb-src-state[data-tone=on] { color:var(--fb-success) }
.fb-panel .fb-src-error { margin:0; color:var(--fb-danger); font-size:12px }
.fb-panel .fb-src-details > summary { width:fit-content; cursor:pointer; color:var(--fb-accent); font-size:12px; padding:2px 0 }
.fb-panel .fb-src-details > .fb-src-bar { background:var(--fb-soft); padding:10px 12px; border-radius:8px; margin-top:6px }
.fb-panel .fb-src-pair { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px }
.fb-panel .fb-src-form textarea { resize:vertical; min-height:66px }
.fb-panel .fb-src-permission, .fb-panel .fb-src-result { border-radius:8px; padding:10px 12px; line-height:1.55; background:var(--fb-tint) }
.fb-panel .fb-src-permission { display:grid; gap:5px; font-size:12px }
.fb-panel .fb-src-permission label { display:flex; align-items:flex-start; gap:8px; cursor:pointer }
.fb-panel .fb-src-permission input { accent-color:var(--fb-accent); flex:none; margin:3px 0 0 }
.fb-panel .fb-src-result > p { flex:1 1 180px; margin:0 }
@container fb (max-width: 640px) {
  .fb-panel .fb-src-pair { grid-template-columns:minmax(0,1fr) }
  .fb-panel .fb-src-row { padding:13px }
  .fb-panel .fb-src-description { flex-basis:100% }
  .fb-panel .fb-src-actions { gap:6px }
  .fb-panel .fb-src-actions > button { min-height:32px }
  .fb-panel .fb-src-details > summary { padding:5px 0 }
}
`

    const S = {
      subtle: { margin: 0, fontSize: 12, color: 'var(--fb-muted)' },
      card: {
        border: '1px solid var(--fb-line)',
        borderRadius: 13,
        minWidth: 0,
        background: 'var(--fb-surface)',
        padding: 'clamp(12px,2cqi,22px)',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      field: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 },
      label: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
      input: {
        border: '1px solid var(--fb-line)',
        borderRadius: 6,
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        padding: '8px 10px',
        fontSize: 13,
        fontFamily: 'inherit',
        minWidth: 0,
      },
      button: {
        appearance: 'none',
        border: '1px solid var(--fb-line)',
        borderRadius: 6,
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        padding: '6px 11px',
        fontSize: 12,
        fontFamily: 'inherit',
        cursor: 'pointer',
      },
      buttonPrimary: {
        appearance: 'none',
        border: '1px solid transparent',
        borderRadius: 6,
        background: '#087768',
        color: 'white',
        padding: '7px 12px',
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
        border: '1px solid var(--fb-line)',
        color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'nowrap',
      },
      list: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 },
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
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 205px), 1fr))',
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
      if (method === 'GET' && typeof globalThis.AbortSignal?.timeout === 'function') {
        init.signal = globalThis.AbortSignal.timeout(45000)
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

    function TabBar(props) {
      return h('div',{className:'fb-tabs',role:'tablist'},
        TABS.map(id=>h('button',{
          type:'button',key:id,role:'tab','data-tab':id,className:'fb-tab',
          'aria-selected':props.tab===id,onClick:()=>props.onSelect(id)
        },icon(id),props.t('tab.'+id))))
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
      const [opened, setOpened] = React.useState(Boolean(props.trigger))
      const [run, setRun] = React.useState('')
      const [confirmId, setConfirmId] = React.useState(null)
      const handledTrigger = React.useRef(null)
      const triggerBox = React.useRef(null)
      const editorBox = React.useRef(null)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [failed, setFailed] = React.useState(false)
      const [hostPermission, setHostPermission] = React.useState(null)
      const [inherit, setInherit] = React.useState(false)
      React.useEffect(() => {
        if (busy) return
        let mounted = true
        apiGet('/permission-default').then(value => {
          if (mounted) setHostPermission(value?.name && value.sandbox && value.approval ? value : null)
        }).catch(() => { if (mounted) setHostPermission(null) })
        return () => { mounted = false }
      }, [busy])
      const [form, setForm] = React.useState({
        subjectKind: '',
        subjectId: '',
        title: '',
        prompt: '',
        workflow: readString(props.trigger?.workflow),
        workspacePath: '',
      })

      // Opening a different workflow never carries a previous permission choice.
      React.useEffect(() => {
        if (!props.trigger || handledTrigger.current === props.trigger.seq) return
        handledTrigger.current = props.trigger.seq
        setOpened(true)
        setInherit(false)
        change('workflow', readString(props.trigger.workflow))
      }, [props.trigger?.seq])
      React.useEffect(() => {
        if (opened) triggerBox.current?.scrollIntoView?.({ block: 'nearest' })
      }, [opened, props.trigger?.seq])
      React.useEffect(() => {
        if (props.editor) editorBox.current?.scrollIntoView?.({ block: 'nearest' })
      }, [props.editor?.id])
      const workflows = Array.isArray(props.workflows) ? props.workflows : []
      const unavailable = form.workflow !== '' && !workflows.includes(form.workflow)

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
        if (busy || unavailable) return
        setBusy(true)
        setRun('')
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
          if (status === 'started' || status === 'merged') setRun(readString(outcome.flowId))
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
          'div',
          { key: name, style: S.field },
          h('label', { htmlFor: identity.id, style: S.label }, t(labelKey)),
          options === undefined
            ? h(name === 'prompt' ? 'textarea' : 'input', {
                ...identity,
                ...(name === 'prompt' ? { rows: 3 } : { type: 'text' }),
                disabled: busy,
                value: form[name],
                placeholder: placeholderKey === undefined ? '' : t(placeholderKey),
                style: S.input,
                onChange,
              })
            : h(
                'select',
                { ...identity, value: form[name], style: S.input, onChange, disabled: busy },
                h('option', { value: '' }, t('trigger.workflowDefault')),
                unavailable ? h('option', { value: form.workflow, disabled: true }, form.workflow) : null,
                options.map((name2) => h('option', { key: name2, value: name2 }, name2)),
              ),
        )
      }

      function action(label, onClick, disabled = false, style = S.button, title = '') {
        return h('button', {
          type: 'button', onClick, disabled, title: title || undefined,
          style: disabled ? { ...style, ...S.buttonDisabled } : style,
        }, t(label))
      }

      const manual = h('div', { ref: triggerBox, hidden: !opened },
        h('form', {
          id: 'flowboard-trigger-form', className: 'fb-src-form',
          style: { ...S.card, gap: 12 }, onSubmit: submit,
        },
          h('div', { className: 'fb-src-bar' },
            h('strong', null, t('trigger.heading')),
            action('ui.sources.fold', () => { setOpened(false); setInherit(false) }),
          ),
          h('p', { style: S.subtle }, t('trigger.intro')),
          h('div', { className: 'fb-src-pair' },
            field('workflow', 'trigger.workflow', undefined, workflows),
            field('title', 'trigger.title', 'trigger.placeholder.title'),
            field('subjectKind', 'trigger.subjectKind', 'trigger.placeholder.kind'),
            field('subjectId', 'trigger.subjectId', 'trigger.placeholder.subject'),
          ),
          unavailable ? h('p', { role: 'alert', style: S.error }, t('ui.sources.unavailable')) : null,
          field('prompt', 'trigger.prompt', 'trigger.placeholder.prompt'),
          field('workspacePath', 'trigger.workspacePath', 'trigger.placeholder.path'),
          h('div', { className: 'fb-src-permission' },
            hostPermission ? h('label', null,
              h('input', {
                type: 'checkbox', name: 'hostPermission', checked: inherit, disabled: busy,
                onChange: event => setInherit(event.target.checked),
              }),
              h('span', null, t('trigger.permission', hostPermission)),
            ) : null,
            h('p', { style: S.subtle }, t(hostPermission ? 'trigger.scope' : 'trigger.unavailable')),
          ),
          h('div', { style: S.row },
            h('button', {
              type: 'submit', disabled: busy || unavailable,
              style: busy || unavailable ? { ...S.buttonPrimary, ...S.buttonDisabled } : S.buttonPrimary,
            }, busy ? t('trigger.submitting') : t('trigger.submit')),
          ),
        ),
      )

      function sourceRow(source) {
        const id = text(source.id, '')
        const kind = readString(source.kind)
        const enabled = source.enabled === true
        const builtin = isBuiltinSourceId(id)
        const count = typeof source.eventCount === 'number' ? source.eventCount : 0
        const last = typeof source.lastEventAt === 'number' ? formatTime(source.lastEventAt) : ''
        const lastError = readString(source.lastError)
        const definitionError = readString(source.error)
        const testResult = props.testResults[id]
        const testing = props.testing === id
        const confirming = !builtin && confirmId === id && props.removing[id] === true
        const typeLabel = kind === 'manual' ? t('trigger.heading')
          : kind === 'loopback-webhook' ? t('ui.sources.webhook') : sourceKindLabel(kind, t)
        const label = readString(source.label)
        const name = builtin && (!label || label === id) ? typeLabel : label || id
        const attention = lastError !== '' || definitionError !== ''
        const danger = { ...S.button, color: 'var(--fb-danger)' }
        return h('article', { key: id, className: 'fb-src-row', 'aria-label': name },
          h('div', { className: 'fb-src-bar' },
            h('div', { className: 'fb-src-description' },
              h('div', { style: S.row },
                h('strong', null, name),
                h('span', { className: 'fb-src-state', 'data-tone': enabled ? 'on' : 'off' },
                  t(enabled ? 'source.enabled' : 'source.disabled')),
                attention ? h('span', { className: 'fb-src-error' }, t('ui.sources.attention')) : null,
              ),
              h('div', { className: 'fb-src-meta' },
                name === typeLabel ? null : h('span', null, typeLabel),
                h('span', null, t('ui.sources.events', { count })),
                h('span', null, t('source.lastEvent'), ' ', last || t('source.never')),
              ),
            ),
            h('div', { className: 'fb-src-actions' },
              action(testing ? 'source.testing' : 'source.test', () => props.onTest(id), testing),
              action('source.edit', () => props.onEdit(id)),
              action(enabled ? 'source.disable' : 'source.enable', () => props.onToggle(id, !enabled)),
            ),
          ),
          definitionError && h('p', { className: 'fb-src-error' }, t('source.error'), ' · ', definitionError),
          lastError && h('p', { className: 'fb-src-error' }, t('source.lastError'), ' · ', lastError),
          count === 0 && !last && !attention
            ? h('p', { style: S.subtle, 'data-flowboard-baseline': props.pollCount >= 1 ? 'ready' : 'unknown' },
                props.pollCount >= 1 ? t('source.baselineReady') : t('source.baselineUnknown'))
            : null,
          testResult === undefined ? null : h('div', { style: S.formGrid }, testResult),
          h('details', {
            className: 'fb-src-details',
            onToggle: event => {
              if (!event.currentTarget.open) setConfirmId(current => current === id ? null : current)
            },
          },
            h('summary', null, t('ui.sources.details')),
            h('div', { className: 'fb-src-bar' },
              h('div', { className: 'fb-src-meta' },
                h('span', null, t('source.id'), ' ', h('code', null, id)),
                h('span', null, t('source.kind'), ' ', h('code', null, kind || t('unknown'))),
                builtin ? h('span', null, t('source.builtinNote')) : null,
              ),
              h('div', { className: 'fb-src-actions' },
                confirming ? action('source.removeCancel', () => setConfirmId(null)) : null,
                confirming
                  ? action('source.removeConfirm', () => { setConfirmId(null); props.onRemove(id) }, false, danger)
                  : action('source.remove', () => { setConfirmId(id); props.onRemoveAsk(id) },
                      builtin, builtin ? S.button : danger, builtin ? t('source.removeBuiltin') : ''),
              ),
            ),
          ),
        )
      }

      return h('div', { style: S.list, className: 'fb-sources' },
        manual,
        notice === '' ? null : h('div', { className: 'fb-src-bar fb-src-result', role: failed ? 'alert' : 'status' },
          h('p', { style: failed ? S.error : S.notice }, notice),
          run && props.onViewRun ? action('ui.sources.viewRun', () => props.onViewRun(run)) : null,
        ),
        props.state.status === 'error' ? h('p', { style: S.error }, props.state.error) : null,
        h('div', { className: 'fb-src-bar' },
          h('div', { style: S.row },
            h('strong', null, t('ui.sources.title')),
            h('span', { style: S.subtle }, t('ui.sources.count', {
              active: sources.filter(source => source.enabled === true).length, count: sources.length,
            })),
          ),
          props.editor === null ? action('source.new', () => props.onNew(), false, S.buttonPrimary) : null,
        ),
        props.editor === null ? null : h('div', { ref: editorBox }, h(SourceForm, {
          kind: props.editor.kind, id: props.editor.id, state: props.editor.state,
          busy: props.editor.busy, workflows: props.workflows,
          onChange: props.onEditorChange, onKind: props.onEditorKind,
          onSubmit: props.onEditorSubmit, onCancel: props.onEditorCancel, t,
        })),
        sources.length === 0
          ? h('p', { style: S.notice }, props.state.status === 'loading' ? t('loading') : t('empty'))
          : h('div', { className: 'fb-src-list' }, sources.map(sourceRow)),
      )
    }

    function WorkflowStep(props) {
      const { t, step } = props
      const target = (value) => value === 'done' ? t('ui.wf.end') : text(value, '—')
      const branches = step.on_fail
      const mapped = branches && typeof branches === 'object' && !Array.isArray(branches)
      const keys = mapped ? Object.keys(branches) : asList(step.on_failKeys).filter(readString)
      const field = (key, value) => h('div', { key },
        h('dt', null, t(key)), h('dd', null, value))
      const permission = step.permission_preset === 'owner-choice'
        ? t('workflow.choice') : text(step.permission_preset, '—')
      return h('section', { className: 'fb-wf-detail' },
        h('strong', null, text(step.name, '—')),
        h('dl', { className: 'fb-wf-fields' },
          field('workflow.onPass', target(step.on_pass)),
          typeof branches === 'string'
            ? field('workflow.onFail', target(branches))
            : field(mapped ? 'workflow.onFail' : 'ui.wf.categories',
              keys.length ? keys.map((key) => h('span', { key, className: 'fb-wf-branch' },
                key, mapped ? ' → ' + target(branches[key]) : null)) : '—'),
          field('workflow.maxRuns', (typeof step.max_runs === 'number' ? String(step.max_runs) : '—') +
            (step.once === true ? ' · ' + t('workflow.once') : '')),
          field('workflow.timeout', text(step.timeout, '—')),
          field('workflow.agentPreset', text(step.agent_preset, '—')),
          field('workflow.permissionPreset', permission),
          step.retryTarget ? field('ui.wf.retry', readString(step.retryTarget)) : null,
          typeof step.attempts === 'number' ? field('ui.wf.attempts', step.attempts) : null))
    }

    // Walk only edges the host actually exposes. File order is not execution order.
    function workflowPath(entry, steps) {
      const graph = new Map(steps.map((step) => [step.name, step]))
      const seen = new Set()
      let cursor = entry
      while (cursor !== 'done' && graph.has(cursor) && !seen.has(cursor)) {
        seen.add(cursor)
        cursor = graph.get(cursor).on_pass
      }
      const hasTarget = (name) => name === 'done' || graph.has(name)
      const valid = graph.size === steps.length && seen.size > 0 && steps.every((step) =>
        typeof step.name === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(step.name) &&
        hasTarget(step.on_pass) && (typeof step.on_fail === 'string'
          ? hasTarget(step.on_fail) : Object.values(step.on_fail || {}).every(hasTarget)))
      return { path: Array.from(seen), other: steps.filter((step) => !seen.has(step.name)), cursor, valid }
    }

    function WorkflowsTab(props) {
      const { t, state } = props
      const workflows = asList(state.data)
      const [open, setOpen] = React.useState('')
      if (state.status === 'error') return h('p', { style: S.error }, state.error)
      if (workflows.length === 0) {
        return h('p', { style: S.notice }, state.status === 'loading' ? t('loading') : t('empty'))
      }
      return h('div', { style: S.list }, workflows.map((workflow, index) => {
        const name = readString(workflow.name)
        const steps = asList(workflow.steps).filter((step) => step && typeof step === 'object')
        const error = readString(workflow.error)
        const { path, other, cursor, valid } = workflowPath(workflow.entry, steps)
        const key = name + ':' + index
        const expanded = open === key
        const origin = workflow.origin === 'user' ? t('workflow.originUser') : t('workflow.originSystem')
        const broken = Boolean(error) || !valid || steps.length !== asList(workflow.steps).length ||
          name !== workflow.name || !/^[a-z0-9][a-z0-9-]*$/.test(name)
        const enabled = !broken && workflow.enabled === true
        const canUse = enabled && state.status !== 'loading' && typeof props.onTrigger === 'function'
        const status = broken ? 'workflow.error' : enabled ? 'workflow.enabled' : 'workflow.disabled'
        const arrow = h('svg', { width: 20, height: 12, viewBox: '0 0 20 12', 'aria-hidden': true },
          h('path', { d: 'M1 6h17m-4-4 4 4-4 4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5 }))
        return h('article', { key, style: S.card, className: 'fb-wf' },
          h('div', { className: 'fb-wf-head' },
            h('strong', null, name || '—'),
            h('span', { className: 'fb-wf-state', style: {
              color: broken ? 'var(--fb-danger)' : enabled ? 'var(--fb-success)' : 'var(--fb-muted)',
            } }, t(status)),
            h('span', null, origin + ' · ' + t('workflow.stepCount', { count: steps.length }))),
          error ? h('div', { style: S.error }, error) : null,
          path.length ? h('div', { className: 'fb-wf-map' },
            h('div', { className: 'fb-wf-path' },
              h('span', { className: 'fb-wf-label' }, t('ui.wf.path')),
              path.map((step, position) => h('span', { key: step, className: 'fb-wf-hop' },
                position ? arrow : null,
                h('span', { className: position ? 'fb-wf-node' : 'fb-wf-node fb-wf-entry' },
                  position ? null : h('span', null, t('workflow.entry')), step))),
              h('span', { className: 'fb-wf-hop' }, arrow,
                h('span', null, cursor === 'done' ? t('ui.wf.end')
                  : path.includes(cursor) ? t('ui.wf.back', { name: cursor }) : '—'))),
            other.length ? h('div', { className: 'fb-wf-path' },
              h('span', { className: 'fb-wf-label' }, t('ui.wf.other')),
              other.map((step, i) => h('span', { className: 'fb-wf-node', key: i }, text(step.name, '—')))) : null) : null,
          h('div', { className: 'fb-wf-actions' },
            h('button', {
              type: 'button', style: S.button, 'aria-expanded': expanded, disabled: !steps.length,
              onClick: () => setOpen(expanded ? '' : key),
            }, expanded ? t('workflow.hideSteps') : t('workflow.showSteps')),
            h('button', {
              type: 'button', className: 'fb-wf-use', disabled: !canUse,
              style: canUse ? S.buttonPrimary : { ...S.button, ...S.buttonDisabled },
              onClick: canUse ? () => props.onTrigger(name) : undefined,
            }, t('ui.wf.use'))),
          expanded ? steps.map((step, i) => h(WorkflowStep, { key: i, step, t })) : null)
      }))
    }

    // A lifecycle state does not imply a successful step. Read only the
    // current step's verdict, never a previous attempt from another step.
    function outcomeOf(flow) {
      if (flow.status !== 'done') return readString(flow.status)
      const verdict = flow.steps?.[flow.currentStep]?.lastVerdict
      return verdict === 'failed' || verdict === 'passed' ? verdict : 'done'
    }

    function causeOf(flow,actions) {
      if(flow.status!=='waiting_human') return ''
      const delivery=actions.deliveries[flow.id]
      return readString(flow.errorCause)||readString(delivery?.errorCause)||readString(actions.causes[flow.id])
    }

    const glyphs = {
      flows: 'M5 5l14 7-14 7z',
      sources: 'M4 5h4m4 0h8M4 12h8m4 0h4M4 19h4m4 0h8M8 3v4m8 3v4m-8 3v4',
      events: 'M4 5h2m4 0h10M4 12h2m4 0h10M4 19h2m4 0h10',
      workflows: 'M3 3h7v6H3zM14 15h7v6h-7zM10 6h5q3 0 3 3v6M6 9v6q0 3 3 3h5',
      running: 'M12 3a9 9 0 1 1-9 9M3 7l1-1m3-2 1-.5M10 8l6 4-6 4z',
      waiting_human: 'M9 9v6m6-6v6M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
      passed: 'M8 12l3 3 5-6M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
      done: 'M5 4v16M5 5l5-1 6 2 4-1v10l-4 1-6-2-5 1',
      failed: 'M12 7v6m0 3v.2M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
      abandoned: 'M8 8l8 8m0-8-8 8M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
      open: 'M13 4h7v7M20 4L10 14M9 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-4',
      search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
      add: 'M5 12h14M12 5v14',
      clock: 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
      next: 'M9 5l7 7-7 7',
    }
    function icon(name, size = 16) {
      return h('svg', {
        'aria-hidden':true, width:size, height:size, viewBox:'0 0 24 24',
        fill:'none', stroke:'currentColor', strokeWidth:1.75, strokeLinecap:'round', strokeLinejoin:'round',
      },h('path',{d:Object.hasOwn(glyphs,name)?glyphs[name]:glyphs.clock}))
    }

    function statePill(status,t) {
      const known = ['running','waiting_human','passed','failed','done','abandoned'].includes(status)
      return h('span',{className:'fb-pill','data-status':known?status:'other'},
        icon(status,14),t('flow.status.'+(known?status:'other')))
    }

    function runTitle(flow) {
      const title=readString(flow.title)
      if(title)return title
      const workflow=readString(flow.workflow),step=readString(flow.currentStep)
      return [workflow,step].filter(Boolean).join(' · ')||readString(flow.id)
      // Reverted from public source: only the installed bundle uses this fallback.
    }

    function sessionAction(flow,props) {
      const sid=readString(flow.sessionId)
      return h('button',{
        id:'flowboard-flow-open-'+flow.id, name:'flowboard.flow.open.'+flow.id, type:'button',
        className:'fb-action',disabled:!sid, onClick:()=>{ if(sid) props.onOpen(sid) },
      },icon(sid?'open':'clock',15),props.t(sid?'flow.open':'flow.sessionPending'))
    }

    function RunDetails({flow,actions}) {
      const {t,deliveries}=actions
      const {id,workflow,currentStep,round}=flow
      const busy=actions.retrying!==''
      const waiting=flow.status==='waiting_human'
      const cause=causeOf(flow,actions)
      const reason=['timeout','report_invalid','report_missing','runner','canceled','source_error','max_runs_exhausted'].includes(cause)
        ? t('ui.cause.'+cause) : cause||t('flow.noCause')
      const delivery=deliveries[id]
      const ledger=flow.steps&&typeof flow.steps==='object'?flow.steps:{}
      const steps=Object.keys(ledger)
      if(currentStep&&!steps.includes(currentStep)) steps.push(currentStep)
      return h('section',{className:'fb-detail','aria-label':t('ui.details')},
        h('div',{className:'fb-between'},h('span',{className:'fb-caption'},t('ui.details')),statePill(outcomeOf(flow),t)),
        h('h3',null,runTitle(flow)),
        h('div',{className:'fb-meta'},icon('workflows',15),text(workflow,'—'),h('span',null,'·'),t('ui.round',{round:round??'—'})),
        h('div',{className:'fb-commands'},sessionAction(flow,actions),
          h('button',{id:'flowboard-flow-events-'+id,name:'flowboard.flow.events.'+id,type:'button',
            className:'fb-secondary',onClick:()=>actions.onFilterEvents(id)},icon('events'),t('ui.timeline'))),
        waiting?h('section',{className:'fb-help'},
          h('strong',null,reason),
          h('p',null,t('ui.advice.'+(['report_missing','timeout','report_invalid'].includes(cause)?cause:'other'))),
          h('div',{style:S.row},
            h('button',{type:'button',id:'flowboard-flow-retry-'+id,name:'flowboard.flow.retry.'+id,
              disabled:busy,style:S.button,title:t('ui.retryHelp'),onClick:()=>{if(!busy) actions.onRetry(id)}},
              t(actions.retrying===id?'flow.retrying':'flow.retry')),
            cause==='report_missing'?h('button',{id:'flowboard-model-settings',type:'button',
              className:'fb-link',onClick:actions.onModelSettings},t('flow.modelSettings')):null),
          actions.modelSettingsTried&&cause==='report_missing'?h('small',null,t('flow.modelSettingsHint')):null,
          delivery?h('small',null,deliverySummary(delivery,t),
            delivery.createdAt?' · '+t('flow.pending.waiting',{duration:formatDuration(Math.max(0,Date.now()-delivery.createdAt))}):null):null
        ):null,
        steps.length?h('div',{className:'fb-steps'},h('strong',null,t('ui.steps')),
          steps.map(name=>{
            const step=ledger[name]
            const status=name===currentStep?outcomeOf(flow):readString(step?.lastVerdict)
            return h('div',{className:'fb-step',key:name},
              h('span',{'data-status':status},icon(status,17)),h('span',null,name),
              step?.runs?h('small',null,t('ui.runs',{count:step.runs})):null,
              h('small',{'data-status':status},['running','waiting_human','passed','failed','done','abandoned'].includes(status)
                ?t('flow.status.'+status):status||'—'))
          })):null,
        h('dl',{className:'fb-facts'},
          h(Field,{label:t('flow.updated'),value:formatTime(flow.updatedAt)||'—'}),
          h(Field,{label:t('flow.subject'),value:[flow.subject?.kind,flow.subject?.id].filter(Boolean).join(' · ')||'—'}),
          h(Field,{label:t('events.flow'),value:h('code',null,id)}),
          h(Field,{label:t('flow.session'),value:flow.sessionId?h('code',null,flow.sessionId):t('flow.sessionPending')}),
          waiting?h(Field,{label:t('flow.cause'),value:cause||t('flow.noCause')}):null,
          waiting?h(Field,{label:t('flow.delivery'),value:deliverySummary(delivery,t)}):null))
    }

    function FlowsTab(props) {
      const {t,view,onChange}=props
      const {query,scope,selected}=view
      const focusRow=React.useRef(null)
      React.useEffect(()=>{
        if(selected&&focusRow.current) focusRow.current.scrollIntoView?.({block:'nearest'})
      },[selected])
      const flows=[...asList(props.state.data)].sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0))
      const matches=(flow,key)=>key==='all'||flow.status===key||
        (key==='ended'&&['done','abandoned'].includes(flow.status))
      const term=query.trim().toLowerCase()
      const list=flows.filter(f=>matches(f,scope)&&(!term||[f.id,f.subject?.kind,f.subject?.id,f.title,f.workflow,f.currentStep,f.sessionId]
        .some(value=>readString(value).toLowerCase().includes(term))))
      const current=list.find(f=>f.id===selected)||list[0]
      if(props.state.status==='error') return h('p',{style:S.error,role:'alert'},props.state.error)
      return h('div',{className:'fb-runs'},
        h('div',{className:'fb-tools'},
          h('div',{className:'fb-filters',role:'group','aria-label':t('ui.status')},
            ['all','running','waiting_human','ended'].map(key=>h('button',{key,type:'button','data-scope':key,
              'aria-pressed':key===scope,onClick:()=>onChange({scope:key,selected:''})},
              t('ui.'+key),h('span',null,props.state.status==='loading'?'…':flows.filter(f=>matches(f,key)).length)))),
          h('label',{className:'fb-search'},icon('search'),
            h('input',{...controlIdentity('runs','query'),type:'search',value:query,placeholder:t('ui.search'),
              'aria-label':t('ui.search'),onChange:e=>onChange({query:e.target.value,selected:''})}))),
        props.notice?h('p',{className:'fb-note',role:'status'},props.notice):null,
        !current?h('div',{className:'fb-empty'},icon('search',26),
          h('strong',null,t(props.state.status==='loading'?'loading':flows.length?'ui.noMatches':'ui.noRuns')),
          flows.length?h('button',{className:'fb-link',type:'button',onClick:()=>onChange({scope:'all',query:'',selected:''})},t('events.clear')):null):
        h('div',{className:'fb-layout'},
          h('div',{className:'fb-stack'},
            h('div',{className:'fb-between fb-caption'},t('ui.recent'),h('span',{className:'fb-meta'},icon('clock',13),t('ui.latest'))),
            list.map(flow=>{
              const status=outcomeOf(flow)
              const active=flow.id===current.id
              const cause=causeOf(flow,props)
              const subject=runTitle(flow)
              const secondary=readString(flow.workflow)||'—'
              return h('div',{key:flow.id,className:'fb-row','data-active':active,'data-fold':active&&view.fold===true},
                h('button',{type:'button',className:'fb-run','data-run':flow.id,'aria-pressed':active,ref:active?focusRow:null,
                  onClick:event=>{
                    const row=event.currentTarget
                    const narrow=row?.closest?.('.fb-panel')?.clientWidth<=780
                    onChange({selected:flow.id,fold:narrow&&active&&!view.fold})
                    if(narrow) requestAnimationFrame(()=>row.scrollIntoView({block:'start'}))
                  }},
                  h('span',{className:'fb-mark','data-status':status},icon(status,19)),
                  h('span',{className:'fb-description'},
                    h('strong',{title:subject},subject),
                    h('span',{className:'fb-meta'},h('span',{title:secondary},secondary),
                      flow.currentStep?icon('next',11):null,flow.currentStep?h('span',null,flow.currentStep):null,
                      flow.status==='waiting_human'&&cause?h('span',{'data-status':'waiting_human'},t('ui.cause.'+cause)==='ui.cause.'+cause?cause:t('ui.cause.'+cause)):null)),
                  h('span',{className:'fb-end'},statePill(status,t),
                    h('time',{title:formatTime(flow.updatedAt)},formatTime(flow.updatedAt).replace(/^\d{4}[\/.-]/,'')||'—'))),
                active?h(RunDetails,{flow,actions:props}):null)
            }))))
    }


    function EventsTab(props) {
      const {t,filter}=props
      const activeId=filter.trim()
      const records=asList(props.state.data).filter(item=>!activeId||item.flowId===activeId)
      const active=props.flows.find(f=>f.id===activeId)
      const subject=active?.subject||records.find(r=>r.subject)?.subject
      return h('div',{className:'fb-events'},
        h('div',{className:'fb-tools'},
          h('label',{className:'fb-search'},icon('search'),
            h('input',{...controlIdentity('events','filter'),type:'search',value:filter,
              'aria-label':t('events.filter'),placeholder:t('events.filter'),onChange:e=>props.onFilter(e.target.value)})),
          filter?h('button',{type:'button',className:'fb-link',onClick:()=>props.onFilter('')},t('events.clear')):null,
          h('label',{className:'fb-meta',style:{marginInlineStart:'auto'}},
            h('input',{...controlIdentity('events','autoScroll'),type:'checkbox',checked:props.autoScroll,
              onChange:e=>props.onAutoScroll(e.target.checked)}),t('events.autoScroll')),
          h('small',null,t('events.limit',{count:EVENT_LIMIT}))),
        activeId?h('div',{className:'fb-context'},
          h('div',null,h('strong',null,subject?.id||activeId),h('div',{className:'fb-meta'},subject?.kind,active?.workflow,
            subject?.id?h('code',null,activeId):null)),
          active?h('button',{type:'button',className:'fb-secondary',onClick:()=>props.onViewRun(active.id)},t('ui.details')):null,
          active?sessionAction(active,props):null):null,
        props.notice?h('p',{role:'status',className:'fb-note'},props.notice):null,
        props.state.status==='error'?h('p',{style:S.error,role:'alert'},props.state.error):
        !records.length?h('p',{className:'fb-empty'},t(props.state.status==='loading'?'loading':'events.empty')):
          h('ol',{ref:props.scrollRef,className:'fb-track',onScroll:event=>props.onScroll(event.target)},
            records.map((r,index)=>{
              const name=readString(r.event)
              const key='events.event.'+name
              const status=r.verdict||({'flow.waiting_human':'waiting_human','source.error':'failed',
                'flow.done':'done','flow.started':'running','flow.retried':'running','flow.abandoned':'abandoned'})[name]||''
              const detail=readString(r.detail)
              const extra=[['source',r.source],['failureKind',r.failureKind],['errorCause',r.errorCause]].filter(pair=>pair[1])
              return h('li',{key:[r.ts,r.flowId,index].join('-')},
                h('time',{title:formatTime(r.ts)},formatClock(r.ts)),
                h('span',{className:'fb-pin','data-status':status},icon(status,16)),
                h('div',null,
                  h('div',{className:'fb-line'},
                    h('strong',null,t(key)===key?name:t(key)),
                    r.step?h('code',null,r.step):null,
                    ['passed','failed'].includes(r.verdict)?statePill(r.verdict,t):readString(r.verdict),
                    !activeId&&r.flowId?h('button',{type:'button',className:'fb-link',
                      onClick:()=>props.onFilter(r.flowId)},r.flowId):null),
                  !activeId&&r.subject?h('div',{className:'fb-meta'},[r.subject.kind,r.subject.id].filter(Boolean).join(' · ')):null,
                  extra.length?h('div',{className:'fb-meta'},extra.map(([k,v])=>h('span',{key:k},t('events.'+k)+' · '+v))):null,
                  name==='flow.retried'&&typeof r.round==='number'?h('small',null,t(key+'.detail',{round:r.round})):null,
                  name==='source.error'?h('small',null,t(key+'.detail')):null,
                  detail?h('div',{className:'fb-meta'},detail):null))
            })))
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

      const [tab, setTab] = React.useState('flows')
      const [trigger,setTrigger]=React.useState(null)
      const [view,setView]=React.useState({scope:'all',query:'',selected:''})
      const flowSeq=React.useRef(0)
      const eventSeq=React.useRef(0)
      function selectTab(name) {
        if(name!=='sources') setTrigger(null)
        setFlowNotice('')
        setTab(name)
      }
      function showTrigger(workflow) {
        setTrigger(last=>({seq:(last?.seq??0)+1,workflow}))
        selectTab('sources')
      }
      function showRun(id) {
        setView({scope:'all',query:id,selected:id})
        selectTab('flows')
      }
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
       * Older hosts omit the cause of a waiting flow from the
       * flow view; it is recorded in the audit trail. When a flow waits, the
       * tail is read as well, so the panel can say why it waits.
       *
       * @returns {Promise<void>} resolves once the answer was applied
       */
      const loadFlows = React.useCallback(async () => {
        const seq=++flowSeq.current
        try {
          const data = await apiGet('/flows')
          if (!aliveRef.current||seq!==flowSeq.current) return
          const list = asList(data)
          setFlows({ status: 'ready', data: list, error: '' })
          const waiting = list.filter((flow) => text(flow.status, '') === 'waiting_human' && text(flow.id, '') !== '')
          if (waiting.length === 0) {
            setCauses({})
            setDeliveries({})
            return
          }
          // Older hosts need the audit fallback. Never use a cause belonging
          // to another round or a previous step.
          const causes=Object.create(null)
          if(waiting.some(flow=>!flow.errorCause)){
            try{
              const records=asList(await apiGet('/events',{limit:EVENT_LIMIT}))
              for(const record of records){
                const target=waiting.find(f=>f.id===record.flowId)
                if(!target||record.round!==target.round||record.step!==target.currentStep) continue
                if(record.event==='flow.waiting_human') causes[target.id]=readString(record.errorCause)
              }
            }catch{ /* Optional on older hosts. */ }
          }
          if(!aliveRef.current||seq!==flowSeq.current) return
          setCauses(causes)
          const next=Object.create(null)
          try {
            const history=asList(await apiGet('/deliveries'))
            for(const item of history) {
              const f=waiting.find(flow=>flow.id===item.flowId)
              if(!f||item.closedAt||item.round!==f.round||item.step!==f.currentStep) continue
              if(!next[f.id]||item.updatedAt>=next[f.id].updatedAt) next[f.id]=item
            }
          }catch{ /* Do not retain stale summaries. */ }
          if(aliveRef.current&&seq===flowSeq.current) setDeliveries(next)
        } catch (error) {
          if(seq===flowSeq.current) failed(setFlows, error)
        }
      }, [])

      /**
       * Load the audit tail.
       *
       * @param {string} flowId - the flow id filter, empty for every flow
       * @returns {Promise<void>} resolves once the answer was applied
       */
      const loadEvents = React.useCallback(async (flowId) => {
        const seq=++eventSeq.current
        try {
          const data = await apiGet('/events', { limit: EVENT_LIMIT, flowId })
          if (!aliveRef.current||seq!==eventSeq.current) return
          setEvents({ status: 'ready', data: asList(data), error: '' })
        } catch (error) {
          if(seq===eventSeq.current) failed(setEvents, error)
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
        // A healthy remote read can take longer than one interval. Skip
        // ticks while it is pending, or sequence checks discard every reply.
        let pending = false
        let stopped = false
        const tick = async () => {
          if (pending || stopped) return
          pending = true
          try {
            if (tab === 'sources') await loadSources()
            else if (tab === 'workflows') await loadWorkflows()
            else if (tab === 'flows') await loadFlows()
            else await loadEvents(eventFilter)
          } finally {
            pending = false
          }
        }
        void tick()
        const timer = setInterval(tick, POLL_INTERVAL_MS)
        return () => {
          stopped = true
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
        setEvents({status:'loading',data:[],error:''})
        setEventFilter(flowId)
        autoScrollRef.current=true
        setAutoScroll(true)
        selectTab('events')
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
          trigger, onViewRun:showRun,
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
        content = h(WorkflowsTab, { state: workflows, t, onTrigger:showTrigger })
      } else if (tab === 'flows') {
        content = h(FlowsTab, {
          state: flows, view, onChange:patch=>setView(prev=>({...prev,fold:false,...patch})),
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
          state: events, flows:asList(flows.data), onViewRun:showRun, onOpen:openSession, notice:flowNotice,
          filter: eventFilter,
          onFilter: value=>{setEvents({status:'loading',data:[],error:''});setEventFilter(value)},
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

      return h('div',{className:'fb-panel','data-flowboard-ui':'0.1.7'},
        h('style',null,PANEL_CSS),
        h('div',{className:'fb-frame'},
          h('div',{className:'fb-top'},
            h('div',{className:'fb-headline'},h('div',{className:'fb-logo'},h(FlowboardIcon,{size:22})),h('h2',null,t('title'))),
            h('button',{className:'fb-action',type:'button',onClick:()=>showTrigger('')},icon('add',17),t('trigger.heading'))),
          h(TabBar,{tab,onSelect:selectTab,t}),
          h('div',{key:tab,className:'fb-body',role:'tabpanel','aria-label':t('tab.'+tab)},content)))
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
