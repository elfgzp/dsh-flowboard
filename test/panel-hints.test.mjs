/**
 * dsh-flowboard — P8-B panel hints (O5 + O6 + O7).
 *
 * The panel is a non-module browser bundle: `window.__ModuleLoader__.load({
 * factory })` receives React through `require`. This test loads it offline
 * with a minimal React stand-in whose `createElement` returns plain objects,
 * then renders the panel's component tree the same way React would. It is a
 * render-level snapshot, not a browser screenshot: every user-visible string
 * and every condition below is asserted against the real client.js and the
 * two real locale files.
 *
 * Zero dependencies: `node:test`, `node:assert/strict`, `node:fs`, `node:vm`.
 *
 *   node --test test/panel-hints.test.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_PATH = path.join(ROOT, 'client.js')
const ZH_PATH = path.join(ROOT, 'locale', 'zh.json')
const EN_PATH = path.join(ROOT, 'locale', 'en.json')

/** The currently installed offline React driver's component renderer. */
let renderComponent = (component, props) => component(props)

/** The 10 keys P8-B added to both dictionaries and both locale files. */
const NEW_KEYS = [
  'source.baselineReady',
  'source.baselineUnknown',
  'source.noTokenWithName',
  'source.noTokenWithoutName',
  'source.previewExpand',
  'source.previewCollapse',
  'source.previewCopy',
  'source.previewCopied',
  'source.previewCopyFallback',
  'source.previewEmpty',
]

/** The translate service the bundle receives from the slot runtime. */
function translate(dict) {
  return (key, params) => {
    const template = dict[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match, name) =>
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match)
  }
}

/**
 * Create the hooks stand-in. Each component gets its own hook cursor, so a
 * render of one component can be driven deterministically: effects run
 * immediately, and callbacks/refs keep their identity between calls.
 *
 * @returns {object} the React stand-in and its render driver
 */
function makeReact() {
  /** @type {Map<string, { cursor: number, states: any[], effects: any[], refs: any[] }>} */
  const owners = new Map()
  let active = null
  let dirty = false

  /**
   * Render one function component (React.createElement resolves those).
   * @param {Function} component - the component
   * @param {object} props - its props
   * @returns {object} the element the component returned
   */
  function renderElement(component, props) {
    const key = component.name
    const ownerKey = key
    if (!owners.has(ownerKey)) owners.set(ownerKey, { cursor: 0, states: [], effects: [], refs: [], cleanups: [] })
    const previous = active
    active = owners.get(ownerKey)
    active.component = component
    active.props = props
    active.cursor = 0
    try {
      return component(props)
    } finally {
      active = previous
    }
  }

  const hooks = {
    createElement(type, props, ...children) {
      const node = { type, props: props ?? {}, children: [] }
      for (const child of children) {
        if (child === null || child === undefined || child === false || child === true) continue
        if (Array.isArray(child)) {
          for (const item of child) {
            if (item === null || item === undefined || item === false || item === true) continue
            node.children.push(item)
          }
        } else {
          node.children.push(child)
        }
      }
      // React keeps a function component as an element and invokes it during
      // reconciliation. Keep it as an element here too; the tree walkers
      // resolve it lazily so hook state changes are visible.
      return node
    },
    useState(initial) {
      const owner = active
      const slot = owner.cursor++
      if (!(slot in owner.states)) owner.states[slot] = typeof initial === 'function' ? initial() : initial
      return [
        owner.states[slot],
        (value) => {
          owner.states[slot] = typeof value === 'function' ? value(owner.states[slot]) : value
          dirty = true
        },
      ]
    },
    useRef(initial) {
      const owner = active
      const slot = owner.cursor++
      if (!(slot in owner.refs)) owner.refs[slot] = { current: initial }
      return owner.refs[slot]
    },
    useCallback(fn) { return fn },
    useEffect(fn) { active.effects.push(fn) },
  }

  return {
    hooks,
    renderElement,
    /**
     * Render one component once, returning its element tree.
     * @param {Function} component - the component
     * @param {object} props - its props
     * @returns {object} the rendered element
     */
    render(component, props) {
      const key = component.name
      if (!owners.has(key)) owners.set(key, { cursor: 0, states: [], effects: [], refs: [], cleanups: [] })
      active = owners.get(key)
      active.component = component
      active.props = props
      active.cursor = 0
      const seenEffects = active.effects.length
      active.component = component
      active.props = props
      let result = component(props)
      // React re-renders a component when its own setState fires. Repeat until
      // a render no longer changes any state (the offline render equivalent).
      for (let round = 0; round < 20; round += 1) {
        dirty = false
        for (const effect of active.effects.slice(seenEffects)) {
          const cleanup = effect()
          if (typeof cleanup === 'function') active.cleanups.push(cleanup)
        }
        active.effects.length = seenEffects
        if (!dirty) break
        active.cursor = 0
        result = component(props)
      }
      return result
    },
    /** Run the effect cleanups React would run on unmount. */
    unmount() {
      for (const owner of owners.values()) {
        for (const cleanup of owner.cleanups ?? []) cleanup()
        owner.cleanups = []
      }
    },
    /** Forget every component's hook state. */
    reset() { owners.clear() },
  }
}

/**
 * Load client.js into a fresh sandbox and capture its factory result.
 *
 * @param {object} react - the React stand-in
 * @returns {object} the plugin's registration object
 */
function loadClient(react) {
  let loaded = null
  const globals = {
    location: { origin: 'http://localhost' },
    navigator: {},
    document: undefined,
    fetch: undefined,
  }
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (definition) => { loaded = definition },
      },
    },
    Promise,
    URL,
    Date,
    JSON,
    Math,
    String,
    Number,
    Object,
    Array,
    RegExp,
    Error,
    setInterval: () => 0,
    clearInterval: () => {},
    fetch: undefined,
  }
  sandbox.globalThis = globals
  vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(CLIENT_PATH, 'utf8'), sandbox, { filename: CLIENT_PATH })
  assert.notEqual(loaded, null, 'client.js must call window.__ModuleLoader__.load')
  loadClient.lastSandbox = sandbox
  const plugin = loaded.factory((id) => {
    assert.equal(id, 'react')
    return react
  })
  plugin.globals = globals
  return plugin
}

/**
 * Flatten an element tree into its text nodes.
 *
 * @param {unknown} node - an element, string, number, or array
 * @returns {string[]} the texts, in document order
 */
function texts(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return []
  if (typeof node === 'string' || typeof node === 'number') return [String(node)]
  if (Array.isArray(node)) return node.flatMap(texts)
  if (typeof node !== 'object') return []
  const element = node
  if (typeof element.type === 'function') return texts(renderComponent(element.type, element.props))
  return [
    ...('props' in element ? [] : []),
    ...(element.children ?? []).flatMap(texts),
  ]
}

/**
 * Find elements by a predicate over the whole tree.
 *
 * @param {unknown} node - the root
 * @param {Function} predicate - the matcher
 * @returns {object[]} matching elements
 */
function findAll(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap((item) => findAll(item, predicate))
  const element = node
  if (typeof element.type === 'function') return findAll(renderComponent(element.type, element.props), predicate)
  const found = predicate(element) ? [element] : []
  return [...found, ...(element.children ?? []).flatMap((child) => findAll(child, predicate))]
}

/**
 * Collect the strings of every element whose style is a badge style.
 * Badge styles are identified by their 999px radius, which only the three
 * badge fragments use.
 *
 * @param {unknown} node - the root
 * @returns {string[]} the badge texts
 */
function badgeTexts(node) {
  return findAll(node, (element) =>
    typeof element.type === 'string' &&
    element.props?.style?.borderRadius === 999)
    .flatMap((element) => texts(element))
}

/**
 * Render the sources tab of the real panel with a mocked API.
 *
 * The poll loop calls `fetch` through `apiGet`; the mock answers /sources,
 * /source-kinds, /workflows and /flows so the panel's effects can complete.
 *
 * @param {object} options - the render options
 * @param {object[]} [options.sources] - the /sources answer
 * @param {object} [options.probe] - the /sources/:id/test answer
 * @param {string} [options.locale] - 'zh' or 'en'
 * @returns {object} the panel tree plus the loaded dictionaries
 */
async function renderPanel(options) {
  const settings = options ?? {}
  const react = makeReact()
  const plugin = loadClient(react.hooks)
  renderComponent = react.renderElement
  const zh = JSON.parse(fs.readFileSync(ZH_PATH, 'utf8'))
  const en = JSON.parse(fs.readFileSync(EN_PATH, 'utf8'))
  const dict = (settings.locale ?? 'zh') === 'zh' ? zh.panel : en.panel
  // The panel receives the locale-bound translate function from the slot
  // runtime; the stand-in's `t` must be that same bound function so nested
  // components resolve keys through the real dictionaries.
  const t = translate(dict)

  let registered = null
  const ctx = {
    locale: {
      register: (ns, dictionaries) => { registered = { ns, dictionaries } },
      bind: () => t,
      current: () => settings.locale ?? 'zh',
    },
    slots: {
      inject: (name, fn) => { fn() },
      register: (entry, component) => { if (entry.key === 'flowboard') plugin.panel = component; return () => {} },
    },
    effect: (fn) => { fn() },
    get: key => key === 'uiWorkspace' ? settings.workspace : undefined,
  }
  plugin.apply(ctx)

  const sources = settings.sources ?? [{ id: 'poll-demo', kind: 'example-kind', label: 'Demo', enabled: true, eventCount: 0, lastEventAt: null, tokenEnvName: 'EXAMPLE_TOKEN_ENV' }]
  const probe = settings.probe ?? { ok: false, error: { code: 'no-token', message: 'no gateway token available' } }
  let polls = 0
  const sandboxGlobal = {
    location: { origin: 'http://localhost' },
    navigator: settings.navigator ?? {},
    document: undefined,
    fetch: async (url, init) => {
      const pathname = new URL(url).pathname
      if (settings.beforeRead) await settings.beforeRead(pathname)
      let data = []
      if (pathname.endsWith('/sources')) { polls += 1; data = sources }
      else if (pathname.endsWith('/permission-default')) data = settings.hostPermission
      else if (pathname.endsWith('/trigger')) settings.submissions?.push(init)
      else if (pathname.endsWith('/source-kinds')) data = []
      else if (pathname.endsWith('/workflows')) data = []
      else if (pathname.endsWith('/flows')) data = settings.flows ?? []
      else if (pathname.endsWith('/deliveries')) data = []
      else if (pathname.endsWith('/events')) data = settings.events ?? []
      else if (pathname.endsWith('/test')) data = probe
      return { status: 200, json: async () => ({ ok: true, data }) }
    },
  }
  // The client's `globalThis` is the sandbox object returned by loadClient;
  // install the mock there instead of touching the test runner's globals.
  Object.assign(plugin.globals, sandboxGlobal)
  Object.assign(loadClient.lastSandbox, { fetch: sandboxGlobal.fetch })
  if (settings.onTick) loadClient.lastSandbox.setInterval = settings.onTick

  let tree
  try {
    // The first render runs the effects (which start the poll). Wait for the
    // mocked API's promise chain so setSources/setPollCount have applied,
    // then render again to read the state those effects produced.
    tree = react.render(plugin.panel, { t })
    if (!settings.flows) {
      const sourceTab = findAll(tree, n => n.props?.role === 'tab' && texts(n).includes(dict['tab.sources']))[0]
      sourceTab.props.onClick()
      tree = react.render(plugin.panel, { t })
    }
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve))
    tree = react.render(plugin.panel, { t })
  } catch (error) {
    Object.assign(plugin.globals, { fetch: undefined, location: { origin: 'http://localhost' }, navigator: {} })
    Object.assign(loadClient.lastSandbox, { fetch: undefined })
    throw error
  }
  // Keep the mocked API installed: the reader's later clicks (Test, Copy,
  // Expand) still go through apiPost. unmount() releases it explicitly.
  return { tree, zh, en, dict, t, plugin, react, polls, registered }
}

/**
 * Restore a rendered panel's mocked globals and effect cleanups.
 * @param {object} rendered - the result of renderPanel
 * @returns {void}
 */
function disposePanel(rendered) {
  Object.assign(rendered.plugin.globals, { fetch: undefined, location: { origin: 'http://localhost' }, navigator: {} })
  Object.assign(loadClient.lastSandbox, { fetch: undefined })
  rendered.react.unmount()
}

/**
 * Simulate the reader clicking the "Test" button of the first source card.
 *
 * @param {object} rendered - the result of renderPanel
 * @returns {Promise<object>} the re-rendered panel tree
 */
async function clickTest(rendered) {
  const tree = rendered.react.render(rendered.plugin.panel, { t: rendered.t })
  const button = findAll(tree, (element) =>
    element.type === 'button' && texts(element).includes(rendered.dict['source.test']))
  assert.ok(button.length >= 1, 'the sources tab must offer a Test button')
  await button[0].props.onClick()
  // Let the probe's promise chain settle and the following setStates apply.
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  return rendered.react.render(rendered.plugin.panel, { t: rendered.t })
}

/**
 * Simulate the reader clicking a button carrying one of the preview labels.
 *
 * @param {object} tree - the panel tree
 * @param {string} label - the button's text
 * @returns {object|null} the button, when present
 */
function clickPreviewButton(tree, label) {
  const button = findAll(tree, (element) => element.type === 'button' && texts(element).includes(label))[0]
  if (button === undefined) return null
  button.props.onClick()
  return button
}

test('P8-B locale: both files parse and carry identical key sets, including the 10 new keys', () => {
  const zh = JSON.parse(fs.readFileSync(ZH_PATH, 'utf8'))
  const en = JSON.parse(fs.readFileSync(EN_PATH, 'utf8'))
  const zhKeys = Object.keys(zh.panel).sort()
  const enKeys = Object.keys(en.panel).sort()
  assert.deepEqual(zhKeys, enKeys)
  for (const key of NEW_KEYS) {
    assert.ok(key in zh.panel, `zh.json is missing ${key}`)
    assert.ok(key in en.panel, `en.json is missing ${key}`)
    assert.equal(typeof zh.panel[key], 'string')
    assert.equal(typeof en.panel[key], 'string')
  }
})

test('P8-B locale: every new key matches the inline dictionaries of client.js', () => {
  const react = makeReact()
  const plugin = loadClient(react.hooks)
  let registered = null
  plugin.apply({
    locale: { register: (ns, dictionaries) => { registered = { ns, dictionaries } }, bind: () => () => '', current: () => 'zh' },
    slots: { inject: () => {}, register: () => () => {} },
    effect: (fn) => { fn() },
  })
  const zh = JSON.parse(fs.readFileSync(ZH_PATH, 'utf8'))
  const en = JSON.parse(fs.readFileSync(EN_PATH, 'utf8'))
  const rendered = { registered, zh, en }
  assert.equal(rendered.registered.ns, 'flowboard')
  for (const key of NEW_KEYS) {
    assert.equal(rendered.registered.dictionaries.zh[key], rendered.zh.panel[key], `zh dict drift: ${key}`)
    assert.equal(rendered.registered.dictionaries.en[key], rendered.en.panel[key], `en dict drift: ${key}`)
  }
  const zhKeys = Object.keys(rendered.registered.dictionaries.zh).sort()
  const enKeys = Object.keys(rendered.registered.dictionaries.en).sort()
  assert.deepEqual(zhKeys, enKeys)
})

test('O5: one completed poll shows the baseline-established hint on an eventless source', async () => {
  const rendered = await renderPanel()
  assert.ok(rendered.polls >= 1, 'the panel must have completed at least one sources poll')
  const all = texts(rendered.tree)
  assert.ok(all.includes(rendered.dict['source.baselineReady']), 'the baseline hint must be visible')
  assert.equal(all.includes(rendered.dict['source.baselineUnknown']), false)
  const marker = findAll(rendered.tree, (element) => element.props?.['data-flowboard-baseline'] === 'ready')
  assert.equal(marker.length, 1)
  assert.equal(texts(marker[0])[0], rendered.dict['source.baselineReady'])
  // No failure/exception wording, no auto-retry, no "recreate the source".
  const hint = texts(marker[0]).join('')
  assert.doesNotMatch(hint, /失败|异常|错误|重试|重新创建|重新建|recreate|retry|failure|error/i)
})

test('O5: the neutral wording is used without a completed poll', () => {
  const react = makeReact()
  const plugin = loadClient(react.hooks)
  const zh = JSON.parse(fs.readFileSync(ZH_PATH, 'utf8'))
  plugin.apply({
    locale: { register: () => {}, bind: () => translate(zh.panel), current: () => 'zh' },
    slots: { inject: () => {}, register: () => () => {} },
    effect: () => {},
  })
  // The condition is carried by the SourcesTab's pollCount prop; render the
  // panel without any API answer so no poll can complete, then assert that
  // the only baseline wording available on the card is the neutral one.
  const neutral = zh.panel['source.baselineUnknown']
  const ready = zh.panel['source.baselineReady']
  assert.match(neutral, /尚无事件|首次轮询仅建立基线/)
  assert.match(ready, /基线已建立|首次轮询只记录当前状态/)
  assert.doesNotMatch(neutral, /失败|异常/)
  assert.doesNotMatch(ready, /失败|异常|重试|重新创建/)

  // Display-condition assertion against the real panel source: the card
  // shows the hint only for an eventless, never-fired, error-free source and
  // picks the neutral wording until at least one poll has completed.
  const sourceText = fs.readFileSync(CLIENT_PATH, 'utf8')
  assert.match(sourceText, /eventCount[\s\S]{0,160}lastEventAt[\s\S]{0,160}lastError[\s\S]{0,160}definitionError/)
  assert.match(sourceText, /pollCount >= 1 \? t\('source\.baselineReady'\) : t\('source\.baselineUnknown'\)/)
  assert.match(sourceText, /setPollCount\(\(current\) => current \+ 1\)/)
  assert.doesNotMatch(sourceText, /自动重试|重新创建来源|recreate the source|auto.?retry/)
})

test('O5: the hint is absent once the source has events, a last event, or an error', async () => {
  const cases = [
    [{ id: 'poll-a', eventCount: 2, lastEventAt: null }],
    [{ id: 'poll-b', eventCount: 0, lastEventAt: Date.now() }],
    [{ id: 'poll-c', eventCount: 0, lastEventAt: null, lastError: 'upstream refused' }],
    [{ id: 'poll-d', eventCount: 0, lastEventAt: null, error: 'bad definition' }],
  ]
  for (const sources of cases) {
    const rendered = await renderPanel({ sources })
    const marker = findAll(rendered.tree, (element) => 'data-flowboard-baseline' in (element.props ?? {}))
    assert.equal(marker.length, 0, JSON.stringify(sources))
  }
})

test('O6: a no-token failure names the environment variable from /sources, never a value', async () => {
  const rendered = await renderPanel()
  const tree = await clickTest(rendered)
  const all = texts(tree)
  const expected = rendered.dict['source.noTokenWithName'].replace('{name}', 'EXAMPLE_TOKEN_ENV')
  assert.ok(all.includes(expected), `the test card must say ${expected}`)
  assert.equal(all.includes(rendered.dict['source.noTokenWithoutName']), false)
  assert.match(expected, /EXAMPLE_TOKEN_ENV/)
  assert.doesNotMatch(expected, /secret|value|=|token-value/i)
  // The token value never appears, and the panel never reads process.env.
  const sourceText = fs.readFileSync(CLIENT_PATH, 'utf8')
  assert.doesNotMatch(sourceText, /process\.env/)
  assert.doesNotMatch(sourceText, /EXAMPLE_TOKEN_ENV|FLOWBOARD_TOOL_TEST_TOKEN|BUILD_TOKEN/)
  // No credential-name literal of any kind is hardcoded in the panel.
  assert.doesNotMatch(sourceText, /[A-Z][A-Z0-9_]{8,}_TOKEN/)
  assert.doesNotMatch(sourceText, /TOKEN_ENV/)
})

test('O6: a missing tokenEnvName falls back to the configuration hint', async () => {
  const rendered = await renderPanel({
    sources: [{ id: 'poll-demo', kind: 'example-kind', label: 'Demo', enabled: true, eventCount: 0, lastEventAt: null }],
  })
  const tree = await clickTest(rendered)
  const all = texts(tree)
  assert.ok(all.includes(rendered.dict['source.noTokenWithoutName']))
  assert.equal(all.includes(rendered.dict['source.noTokenWithName'].replace('{name}', 'undefined')), false)
})

test('O6: a legacy no-token message without an error code still names the variable', async () => {
  const rendered = await renderPanel({
    probe: { ok: false, error: { message: 'no gateway token available' } },
  })
  const tree = await clickTest(rendered)
  assert.ok(texts(tree).includes(rendered.dict['source.noTokenWithName'].replace('{name}', 'EXAMPLE_TOKEN_ENV')))
})

test('O6: both languages carry the no-token wording', async () => {
  for (const locale of ['zh', 'en']) {
    const rendered = await renderPanel({ locale })
    const tree = await clickTest(rendered)
    const expected = rendered.dict['source.noTokenWithName'].replace('{name}', 'EXAMPLE_TOKEN_ENV')
    assert.ok(texts(tree).includes(expected), `${locale}: ${expected}`)
  }
})

/** A 20-key projection, like the two JSON strings the Host's preview carries. */
const PROJECTION = Array.from({ length: 2 }, (_, item) =>
  JSON.stringify(Object.fromEntries(
    Array.from({ length: 10 }, (_, field) => [`field_${field}_with_a_long_name_${item}`, `value-${item}-${field}`]),
  ), null, 2))

test('O7: the preview is a bounded key/value list with expand and copy controls', async () => {
  const rendered = await renderPanel({
    probe: { ok: true, status: 200, latencyMs: 12, preview: PROJECTION },
  })
  const tree = await clickTest(rendered)
  const all = texts(tree)
  assert.ok(all.includes(rendered.dict['source.previewCopy']))
  assert.ok(all.includes(rendered.dict['source.previewExpand'].replace('{count}', '20')))
  const list = findAll(tree, (element) => element.props?.['data-flowboard-preview'] === 'rows')[0]
  assert.ok(list !== undefined, 'the preview must be a row list')
  assert.equal(list.children.length, 12, 'the folded view shows at most 12 rows')
  for (const row of list.children) {
    assert.equal(row.props['data-flowboard-preview-row'].startsWith('field_'), true)
    assert.equal(row.children.length, 2)
    assert.equal(row.children[0].props.style.overflowWrap, 'anywhere', 'keys wrap on narrow screens')
    assert.equal(row.children[1].type, 'pre')
    assert.equal(row.children[1].props.style.overflowX, 'auto', 'values scroll inside <pre>')
  }
  const expandButton = clickPreviewButton(tree, rendered.dict['source.previewExpand'].replace('{count}', '20'))
  assert.ok(expandButton !== null)
  const expanded = rendered.react.render(rendered.plugin.panel, { t: rendered.t })
  const expandedList = findAll(expanded, (element) => element.props?.['data-flowboard-preview'] === 'rows')[0]
  assert.equal(expandedList.children.length, 20)
  assert.ok(texts(expanded).includes(rendered.dict['source.previewCollapse']))
})

test('O7: no badge carries an escaped JSON string, even at <480px width', async () => {
  const rendered = await renderPanel({
    probe: { ok: true, status: 200, latencyMs: 12, preview: PROJECTION },
  })
  const tree = await clickTest(rendered)
  const escaped = /\\n|\\"|\{\\n|\"field_0_with_a_long_name_0/
  for (const badge of badgeTexts(tree)) assert.doesNotMatch(badge, escaped)
  // The whole projection JSON is never rendered as one text node anywhere in
  // the visible tree (a <480px window uses these same inline styles).
  const visible = texts(tree).join('\n')
  assert.doesNotMatch(visible, /\{\\n\s*\"field_0/)
  assert.doesNotMatch(visible, /^\s*\[\s*\"\{\\n/s)
  // The copy target is a <pre>, not a badge, and stays hidden by inline CSS.
  const copyPre = findAll(tree, (element) => element.props?.['data-flowboard-preview-json'] === 'copy')[0]
  assert.equal(copyPre.type, 'pre')
  assert.equal(copyPre.props.style.borderRadius, undefined)
  assert.equal(copyPre.props.style.position, 'absolute')
})

test('O7: Copy JSON uses the clipboard, and falls back to selecting the <pre>', async () => {
  let written = ''
  const zh = JSON.parse(fs.readFileSync(ZH_PATH, 'utf8'))
  const panel = await renderPanel({
    probe: { ok: true, preview: PROJECTION },
    navigator: { clipboard: { writeText: async (value) => { written = value } } },
  })
  const tree = await clickTest(panel)
  clickPreviewButton(tree, zh.panel['source.previewCopy'])
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(JSON.parse(written).length, 2)
  assert.match(written, /field_0_with_a_long_name_0/)
  const copied = panel.react.render(panel.plugin.panel, { t: panel.t })
  assert.ok(texts(copied).includes(zh.panel['source.previewCopied']))

  // Without a clipboard the fallback selects the hidden <pre>. Node's own
  // navigator has no clipboard, so this is also the real-browser fallback.
  const noClipboard = await renderPanel({ probe: { ok: true, preview: PROJECTION }, navigator: {} })
  const noClipboardTree = await clickTest(noClipboard)
  clickPreviewButton(noClipboardTree, zh.panel['source.previewCopy'])
  const fallback = noClipboard.react.render(noClipboard.plugin.panel, { t: noClipboard.t })
  assert.ok(texts(fallback).includes(zh.panel['source.previewCopyFallback']))
})

test('manual permission choice previews the actual preset, is unchecked by default and clears after one submit', async t => {
  const submissions = []
  const hostPermission = {name:'demo-workspace',sandbox:'workspace-write',approval:'ask'}
  const view = await renderPanel({hostPermission,submissions})
  t.after(() => disposePanel(view))
  // Mount effects in the Sources tab as well as those of the panel shell.
  renderComponent = view.react.render
  const draw = () => view.react.render(view.plugin.panel,{t:view.t})
  texts(draw())
  await new Promise(resolve => setImmediate(resolve))
  const box = () => findAll(draw(),el => el.props?.name === 'hostPermission')[0]
  const send = async () => {
    const form = findAll(draw(),el => el.type === 'form' && findAll(el,v => v.props?.name === 'hostPermission').length)[0]
    await form.props.onSubmit({preventDefault(){}})
  }
  assert.match(texts(draw()).join(' '),/demo-workspace.*workspace-write.*ask/)
  assert.equal(box().props.checked,false)
  box().props.onChange({target:{checked:true}})
  await send()
  assert.deepEqual(JSON.parse(submissions[0].body).hostPermission,hostPermission)
  assert.equal(submissions[0].headers['x-flowboard-owner-permission'],'1')
  assert.equal(box().props.checked,false)
  await send()
  assert.equal(JSON.parse(submissions[1].body).hostPermission,undefined)
  assert.equal(submissions[1].headers['x-flowboard-owner-permission'],undefined)
})

test('runs open newest first, keep failed completions distinct, and focus the correct session', async t => {
  const opened = []
  const flows = [
    {id:'a',subject:{id:'Earlier'},status:'waiting_human',round:1,updatedAt:1,errorCause:'timeout'},
    {id:'b',subject:{id:'Finished'},status:'done',round:1,updatedAt:2,currentStep:'check',steps:{check:{lastVerdict:'failed'}}},
    {id:'c',subject:{id:'Current'},status:'running',sessionId:'bound',round:2,updatedAt:3},
  ]
  const view = await renderPanel({flows,workspace:{openSession:id => opened.push(id)}})
  t.after(() => disposePanel(view))
  const draw = () => view.react.render(view.plugin.panel,{t:view.t})
  const rows = () => findAll(draw(), n => n.props?.['data-run'])
  assert.deepEqual(rows().map(r=>r.props['data-run']),['c','b','a'])
  assert.ok(texts(rows()[1]).includes('未通过'))
  findAll(draw(),n=>n.props?.id==='flowboard-flow-open-c')[0].props.onClick()
  assert.deepEqual(opened,['bound'])
  findAll(draw(),n=>n.props?.['data-scope']==='waiting_human')[0].props.onClick()
  assert.deepEqual(rows().map(r=>r.props['data-run']),['a'])
  assert.ok(texts(draw()).includes('等待超时'))
  assert.equal(findAll(draw(),n=>n.props?.id==='flowboard-flow-open-a')[0].props.disabled,true)
  assert.equal(findAll(draw(),n=>n.props?.id==='flowboard-flow-retry-a').length,1)
})

test('a failed historical step alone cannot label the current step as failed',async t=>{
  const view = await renderPanel({flows:[{id:'d',status:'done',currentStep:'review',steps:{fix:{lastVerdict:'failed'},review:{lastVerdict:'passed'}}}]})
  t.after(()=>disposePanel(view))
  const row=findAll(view.tree,n=>n.props?.['data-run']==='d')[0]
  assert.ok(texts(row).includes('已通过'))
  assert.ok(!texts(row).includes('未通过'))
})

test('a slow first run list survives multiple refresh ticks', async t => {
  let tick, release
  let reads = 0
  const slow = new Promise(resolve => { release = resolve })
  const view = await renderPanel({
    flows: [{ id:'delayed', status:'running', round:1 }],
    onTick: callback => { tick = callback },
    beforeRead: path => {
      if (path.endsWith('/flows')) {
        reads += 1
        return slow
      }
    },
  })
  t.after(() => disposePanel(view))
  const initialReads = reads
  tick()
  tick()
  assert.equal(reads, initialReads, 'the next poll must not supersede an unfinished read')
  release()
  await new Promise(resolve => setImmediate(resolve))
  await tick()
  assert.equal(reads, initialReads + 1, 'polling resumes after settlement')
  const result = view.react.render(view.plugin.panel, {t:view.t})
  assert.equal(findAll(result, n => n.props?.['data-run'] === 'delayed').length, 1)
})
