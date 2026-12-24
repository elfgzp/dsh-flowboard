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
        'trigger.heading': '手动触发',
        'trigger.intro': '手动触发会为下面这件事开一条流程，运行落在 DSH 原生会话里。',
        'trigger.subjectKind': '主体类型',
        'trigger.subjectId': '主体标识',
        'trigger.title': '标题',
        'trigger.prompt': '提示词',
        'trigger.workflow': '工作流',
        'trigger.workflowDefault': '（默认工作流）',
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
        'trigger.heading': 'Manual trigger',
        'trigger.intro': 'A manual trigger opens a flow for the thing below; it runs in a native DSH session.',
        'trigger.subjectKind': 'Subject kind',
        'trigger.subjectId': 'Subject id',
        'trigger.title': 'Title',
        'trigger.prompt': 'Prompt',
        'trigger.workflow': 'Workflow',
        'trigger.workflowDefault': '(default workflow)',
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
     * The sources tab: the registered detection sources, their switches, and
     * the manual trigger form.
     *
     * @param {object} props - the tab
     * @param {object} props.state - the load state
     * @param {Function} props.onToggle - the source switch
     * @param {object[]} props.workflows - the known workflow names
     * @param {Function} props.t - the translate function
     * @returns {object} the tab element
     */
    function SourcesTab(props) {
      const t = props.t
      const sources = asList(props.state.data)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [failed, setFailed] = React.useState(false)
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
          const payload = await apiPost('/trigger', {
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
        return h(
          'label',
          { key: name, style: S.field },
          h('span', { style: S.label }, t(labelKey)),
          options === undefined
            ? h('input', {
                type: 'text',
                value: form[name],
                placeholder: placeholderKey === undefined ? '' : t(placeholderKey),
                style: S.input,
                onChange,
              })
            : h(
                'select',
                { value: form[name], style: S.input, onChange },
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
        sources.length === 0
          ? h('p', { style: S.notice }, props.state.status === 'loading' ? t('loading') : t('empty'))
          : sources.map((source) => {
              const id = text(source.id, '')
              const enabled = source.enabled === true
              return h(
                'div',
                { key: id, style: S.card },
                h(
                  'div',
                  { style: S.row },
                  h('strong', { style: { fontSize: 13 } }, text(source.label, id)),
                  h('span', { style: S.badge }, enabled ? t('source.enabled') : t('source.disabled')),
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
                      readString(source.lastError) === ''
                        ? '-'
                        : h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, source.lastError),
                  }),
                ),
              )
            }),
        h(
          'form',
          { style: { ...S.card, gap: 10 }, onSubmit: (event) => { void submit(event) } },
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
     * The workflows tab: the loaded flow specs, read only.
     *
     * @param {object} props - the tab
     * @param {object} props.state - the load state
     * @param {Function} props.t - the translate function
     * @returns {object} the tab element
     */
    function WorkflowsTab(props) {
      const t = props.t
      const workflows = asList(props.state.data)
      if (props.state.status === 'error') return h('p', { style: S.error }, props.state.error)
      if (workflows.length === 0) {
        return h('p', { style: S.notice }, props.state.status === 'loading' ? t('loading') : t('empty'))
      }
      return h(
        'div',
        { style: S.list },
        workflows.map((workflow) => {
          const name = text(workflow.name, '')
          const steps = Array.isArray(workflow.steps) ? workflow.steps : []
          const error = readString(workflow.error)
          return h(
            'div',
            { key: name, style: S.card },
            h(
              'div',
              { style: S.row },
              h('strong', { style: { fontSize: 13 } }, name),
              h('span', { style: S.badge }, workflow.origin === 'user' ? t('workflow.originUser') : t('workflow.originSystem')),
              workflow.enabled === false ? h('span', { style: S.badge }, t('workflow.disabled')) : null,
            ),
            h(
              'dl',
              { style: S.grid },
              h(Field, { key: 'entry', label: t('workflow.entry'), value: text(workflow.entry, '-') }),
              h(Field, {
                key: 'steps',
                label: t('workflow.steps'),
                value: steps.length === 0 ? '-' : String(steps.length),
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
            steps.length === 0
              ? null
              : h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                  steps.map((step) =>
                    h(
                      'div',
                      {
                        key: text(step.name, ''),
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
                        h('span', null, `${t('workflow.onPass')}: ${text(step.on_pass, '-')}`),
                        Array.isArray(step.on_failKeys) && step.on_failKeys.length > 0
                          ? h('span', null, `${t('workflow.onFail')}: ${step.on_failKeys.join(', ')}`)
                          : null,
                        typeof step.max_runs === 'number' ? h('span', null, `${t('workflow.maxRuns')}: ${step.max_runs}`) : null,
                        step.timeout ? h('span', null, `${t('workflow.timeout')}: ${step.timeout}`) : null,
                        step.once === true ? h('span', null, t('workflow.once')) : null,
                      ),
                    ),
                  ),
                ),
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
     * @param {object} props - the tab
     * @param {object} props.state - the load state
     * @param {Record<string, string>} props.causes - failure causes by flow id
     * @param {Function} props.onOpen - the session opener
     * @param {Function} props.onFilterEvents - the event filter picker
     * @param {string} props.notice - the last action notice
     * @param {Function} props.t - the translate function
     * @returns {object} the tab element
     */
    function FlowsTab(props) {
      const t = props.t
      const flows = asList(props.state.data)
      if (props.state.status === 'error') return h('p', { style: S.error }, props.state.error)
      if (flows.length === 0) {
        return h('p', { style: S.notice }, props.state.status === 'loading' ? t('loading') : t('empty'))
      }
      return h(
        'div',
        { style: S.list },
        props.notice === '' ? null : h('p', { style: S.notice }, props.notice),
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
              h(
                'button',
                {
                  type: 'button',
                  style: sessionId === '' ? { ...S.button, ...S.buttonDisabled } : S.button,
                  disabled: sessionId === '',
                  title: sessionId === '' ? t('flow.sessionPending') : t('flow.open'),
                  onClick: () => props.onOpen(sessionId),
                },
                sessionId === '' ? t('flow.sessionPending') : t('flow.open'),
              ),
              h(
                'button',
                {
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
      return h(
        'div',
        { style: S.list },
        h(
          'div',
          { style: S.row },
          h(
            'label',
            { style: { ...S.field, flex: '1 1 220px' } },
            h('span', { style: S.label }, t('events.filter')),
            h('input', {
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
                return h(
                  'div',
                  { key, style: S.event },
                  h(
                    'div',
                    { style: S.eventHead },
                    h('span', { style: { ...S.mono, fontSize: 11 } }, formatClock(record.ts)),
                    h('strong', { style: { fontSize: 12 } }, text(record.event, '-')),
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

      const scrollRef = React.useRef(null)
      const autoScrollRef = React.useRef(true)
      const aliveRef = React.useRef(true)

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
          const data = await apiGet('/sources')
          if (!aliveRef.current) return
          setSources({ status: 'ready', data: asList(data), error: '' })
        } catch (error) {
          failed(setSources, error)
        }
      }, [])

      /**
       * Load the workflow list.
       *
       * The trigger form's workflow picker is fed from the same answer, so
       * the picker never offers a workflow the Host does not know.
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

      // The trigger form's workflow picker needs the workflow names even
      // when the sources tab is the open one.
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

      let content
      if (tab === 'sources') {
        content = h(SourcesTab, {
          state: sources,
          workflows: workflowNames,
          onToggle: (id, enabled) => { void toggleSource(id, enabled) },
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
          notice: flowNotice,
          onOpen: openSession,
          onFilterEvents: filterEvents,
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
