/**
 * dsh-flowboard — Client half.
 *
 * The browser side of the flowboard panel. Two hard constraints make this file
 * look the way it does:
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
 * The panel is deliberately thin: it shows the spike's own state and the
 * trigger route it can call. The interesting behaviour (one event becoming one
 * native DSH Session) lives on the Host side, in `index.js`.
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
     * The Host route that dispatches one flowboard event.
     * @type {string}
     */
    const TRIGGER_PATH = '/flowboard/spike/trigger'

    /**
     * The dictionaries. The panel label is read through the locale service so
     * it follows the reader's language.
     */
    const DICTS = {
      zh: {
        label: '流程看板',
        title: '流程看板',
        intro: '一次事件 = 一个 DSH 原生会话。',
        trigger: '触发一次事件',
        triggering: '触发中…',
        accepted: '已受理（202）。会话在原生会话列表中出现。',
        failed: '触发失败',
        state: '面板状态',
        mounted: '已挂载',
        panelKey: '面板键',
        hint: '点击左侧「流程看板」图标可切换到本面板。',
      },
      en: {
        label: 'Flowboard',
        title: 'Flowboard',
        intro: 'One event becomes one native DSH session.',
        trigger: 'Trigger one event',
        triggering: 'Triggering…',
        accepted: 'Accepted (202). The session appears in the native session list.',
        failed: 'Trigger failed',
        state: 'Panel state',
        mounted: 'Mounted',
        panelKey: 'Panel key',
        hint: 'Click the "Flowboard" glyph in the sidebar to open this panel.',
      },
    }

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

    /**
     * The main-column panel.
     *
     * It reads the locale dictionary through the `t` translate function the
     * slot runtime supplies, so the copy follows the reader's language.
     *
     * @param {object} props - the slot props
     * @returns {object} the panel element
     */
    function FlowboardPanel(props) {
      const t = props.t
      const text = (key) => (typeof t === 'function' ? t(key) : DICTS.zh[key] ?? key)

      // Local view state: the outcome of the last trigger attempt.
      const [busy, setBusy] = React.useState(false)
      const [message, setMessage] = React.useState('')
      const [failed, setFailed] = React.useState(false)

      /**
       * Ask the Host to dispatch one flowboard event.
       * @returns {Promise<void>} resolves once the response was handled
       */
      async function trigger() {
        setBusy(true)
        setFailed(false)
        setMessage('')
        try {
          const response = await fetch(TRIGGER_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              deliveryId: `spike-${Date.now()}`,
              event: {
                title: 'Flowboard spike session',
                prompt: 'Reply with a single short line confirming that this native DSH session was created by the flowboard webhook rule.',
                workspacePath: '/tmp',
              },
            }),
          })
          if (response.ok) {
            setMessage(text('accepted'))
            setFailed(false)
          } else {
            setMessage(`${text('failed')} (${response.status})`)
            setFailed(true)
          }
        } catch (error) {
          setMessage(`${text('failed')}: ${String(error)}`)
          setFailed(true)
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { style: { padding: 16, display: 'flex', flexDirection: 'column', gap: 12 } },
        h('h2', { style: { margin: 0, fontSize: 16, fontWeight: 600 } }, text('title')),
        h('p', { style: { margin: 0, fontSize: 13, opacity: 0.75 } }, text('intro')),
        h(
          'button',
          {
            type: 'button',
            disabled: busy,
            onClick: () => { void trigger() },
            style: {
              alignSelf: 'flex-start',
              padding: '6px 12px',
              fontSize: 13,
              borderRadius: 6,
              cursor: busy ? 'progress' : 'pointer',
            },
          },
          busy ? text('triggering') : text('trigger'),
        ),
        message !== '' &&
          h(
            'p',
            {
              style: {
                margin: 0,
                fontSize: 12,
                color: failed ? 'var(--dsw-alias-state-error-primary, #c00)' : undefined,
              },
            },
            message,
          ),
        h(
          'dl',
          { style: { margin: 0, fontSize: 12, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 12px' } },
          h('dt', { style: { opacity: 0.6 } }, text('state')),
          h('dd', { style: { margin: 0 } }, text('mounted')),
          h('dt', { style: { opacity: 0.6 } }, text('panelKey')),
          h('dd', { style: { margin: 0, fontFamily: 'ui-monospace, Menlo, monospace' } }, PANEL_KEY),
        ),
        h('p', { style: { margin: 0, fontSize: 12, opacity: 0.6 } }, text('hint')),
      )
    }

    return {
      /**
       * Client services this plugin needs.
       *
       * `slots` is the renderer-owned slot registry; `locale` is the
       * dictionary service.
       */
      inject: ['slots', 'locale'],

      /**
       * Register the sidebar entry and the main panel.
       *
       * @param {object} ctx - the client root context
       * @returns {void}
       */
      apply(ctx) {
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
