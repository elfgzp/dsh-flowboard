/**
 * dsh-flowboard — the conversational configuration tool (P7 C2).
 *
 * Every action of `flowboard_config` is exercised here, together with the
 * three gates (step session, confirm, no literal credentials), the bounded
 * output, and the hot-apply claims: a created source is in the scheduler, an
 * override and a user-authored flow are live after `reloadFlows`.
 *
 * Zero dependencies: `node:test` plus `node:assert/strict`.
 *
 *   node --test test/config-tool.test.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  CONFIG_ACTIONS,
  CONFIG_DESCRIPTION,
  CONFIG_ERROR_CODES,
  CONFIG_PARAMETERS,
  CONFIG_TOOL_NAME,
  ID_HINT,
  MAX_SUMMARY_CHARS,
  MAX_SUMMARY_LINES,
  MAX_LIST_ITEMS,
  READ_ACTIONS,
  WRITE_ACTIONS,
  createConfigTool,
  isProbeAction,
  renderConfig,
  stepSessionOf,
} from '../src/lib/config-tool.js'
import { apply, resolveConfig } from '../index.js'
import { createFlowOverrideStore, createFlowSpecStore, loadFlows } from '../src/lib/flows.js'
import { createSourcesConfigStore } from '../src/lib/sources-config.js'
import { createScheduler } from '../src/lib/scheduler.js'
import { sourceKindRegistry } from '../src/lib/source-kinds.js'

/* -------------------------------------------------------------------------- *
 * Fixtures
 * -------------------------------------------------------------------------- */

const SECRET = 'literal-credential-value-0123456789'

/** A complete, valid http-poll definition. */
const VALID_POLL = {
  id: 'src-1',
  kind: 'http-poll',
  label: 'Build',
  enabled: true,
  url: 'http://example.com/',
  subjectKind: 'ticket',
  workspacePath: '/tmp/flowboard-workspace',
}

/** A complete, valid user-authored FlowSpec. */
const VALID_FLOW = {
  name: 'chat-flow',
  entry: 'verify',
  steps: {
    verify: {
      prompt: 'verify the change',
      on_pass: 'done',
      on_fail: 'done',
    },
  },
}

/** The shipped system workflow definition, used as the override baseline. */
const SYSTEM_SPEC = {
  name: 'review-loop',
  entry: 'review',
  source: 'system',
  file: null,
  steps: {
    review: {
      prompt: 'review body',
      on_pass: 'fix',
      on_fail: 'done',
      max_runs: 1,
      once: false,
      timeout: '30m',
    },
    fix: {
      prompt: 'fix body',
      on_pass: 'done',
      on_fail: 'done',
      max_runs: 1,
      once: false,
      timeout: '30m',
    },
  },
}

/**
 * Build the fake tool execution context.
 *
 * @param {object} [options] - the fixture
 * @param {string} [options.sessionId] - a session id; omitted for a plain conversation
 * @param {unknown[]} [options.messages] - the derived messages
 * @returns {object} the execution
 */
function execution(options = {}) {
  if (options.sessionId === undefined) return { agent: undefined }
  return {
    agent: {
      id: options.sessionId,
      session: {
        id: options.sessionId,
        deriveMessages: () => options.messages ?? [],
      },
    },
  }
}

/**
 * Build a user message carrying the run-token marker.
 *
 * @param {string} token - the token
 * @returns {object} the message
 */
function stepMessage(token = 'fb-0123456789abcdef') {
  return { role: 'user', content: [{ type: 'text', text: `Do the step.\n\nflowboard-run: ${token}` }] }
}

/**
 * Build a fake audit trail.
 *
 * @param {object[]} [lines] - the records
 * @returns {object} the trail
 */
function fakeAudit(lines = []) {
  return {
    lines,
    async append(line) {
      this.lines.push(line)
      return true
    },
    async read() {
      return this.lines.map((line) => JSON.stringify(line))
    },
  }
}

/**
 * Build a fake executor.
 *
 * @param {object[]} [records] - the flow records
 * @returns {object} the executor
 */
function fakeExecutor(records = []) {
  return {
    async handleEvent() {
      return { status: 'started' }
    },
    getFlowRecords: () => records,
    getFlows: () => new Map(),
  }
}

/**
 * Build a fake store with the shape the scheduler requires.
 *
 * @returns {object} the store
 */
function fakeStore() {
  const state = { flows: {}, pendingRuns: {}, receipts: {}, dedupe: {}, sourceState: {} }
  return {
    state,
    async update(mutate) {
      await mutate(state)
      return state
    },
    async flush() {},
  }
}

/**
 * Make a temporary directory that is removed after the test.
 *
 * @param {import('node:test').TestContext} t - the test context
 * @param {string} prefix - the directory prefix
 * @returns {string} the absolute path
 */
function tempDir(t, prefix = 'flowboard-config-tool-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/**
 * Seed a sources configuration file synchronously.
 *
 * `createSourcesConfigStore.update()` is asynchronous and enqueued; tests
 * that need the file to exist before the tool runs write it directly.
 *
 * @param {object} store - the configuration store
 * @param {object[]} sources - the user sources
 * @returns {void}
 */
function seedSources(store, sources) {
  fs.writeFileSync(store.file, `${JSON.stringify({ version: 1, sources }, null, 2)}\n`)
}

/**
 * Build the tool over real ports in an isolated set of directories.
 *
 * @param {import('node:test').TestContext} t - the test context
 * @param {object} [options] - overrides
 * @returns {object} the fixture
 */
function createFixture(t, options = {}) {
  const root = tempDir(t)
  const configDir = path.join(root, 'config')
  const systemDir = path.join(root, 'system-flows')
  const overrideDir = path.join(root, 'user-flows')
  const customDir = path.join(root, 'flows')
  fs.mkdirSync(systemDir, { recursive: true })
  const { source: _source, file: _file, ...systemDefinition } = SYSTEM_SPEC
  fs.writeFileSync(path.join(systemDir, `${SYSTEM_SPEC.name}.json`), JSON.stringify(systemDefinition))
  fs.mkdirSync(configDir, { recursive: true })
  fs.mkdirSync(overrideDir, { recursive: true })
  fs.mkdirSync(customDir, { recursive: true })

  const store = fakeStore()
  const audit = fakeAudit(options.auditLines ?? [])
  const executor = fakeExecutor(options.flowRecords ?? [])
  const specs = new Map([[SYSTEM_SPEC.name, SYSTEM_SPEC]])
  const flows = { flows: specs, errors: [] }
  const rawConfig = createSourcesConfigStore(configDir)
  const overridePort = createFlowOverrideStore(overrideDir)
  const flowSpecPort = createFlowSpecStore(customDir)
  const scheduler = createScheduler({ store, audit, sourcesConfig: rawConfig, executor, deps: { logger: { warn: () => {} } } })
  const refreshCalls = []

  /** The notifying store the assembly builds: every write refreshes the scheduler. */
  const notifyingSourcesConfig = {
    configDir: rawConfig.configDir,
    file: rawConfig.file,
    load: () => rawConfig.load(),
    async save(config) {
      await rawConfig.save(config)
      refreshCalls.push(await scheduler.refresh())
    },
    async update(mutate) {
      const stored = await rawConfig.update(mutate)
      refreshCalls.push(await scheduler.refresh())
      return stored
    },
  }

  let reloadCalls = 0
  const reloadFlows = () => {
    reloadCalls += 1
    const reloaded = loadFlows({ systemDir, userDir: overrideDir, customDir })
    specs.clear()
    for (const [name, spec] of reloaded.flows) specs.set(name, spec)
    flows.errors = reloaded.errors
    return reloaded
  }

  const deps = {
    store,
    audit,
    executor,
    flows,
    sourcesConfig: notifyingSourcesConfig,
    flowOverrides: overridePort,
    flowSpecs: flowSpecPort,
    userFlowsDir: overrideDir,
    customFlowsDir: customDir,
    reloadFlows,
    sources: options.sources ?? { listSourceInfo: () => [] },
    probeHttpPoll: options.probeHttpPoll,
    probeFsWatch: options.probeFsWatch,
    logger: options.logger ?? { warn: () => {} },
  }
  const tool = createConfigTool(deps)

  /**
   * Drive one action through the tool.
   *
   * @param {string} action - the action
   * @param {object} [args] - extra arguments
   * @param {object} [exec] - the execution
   * @returns {Promise<object>} the envelope
   */
  const call = (action, args = {}, exec = execution({ sessionId: 'config-session' })) =>
    tool.execute({ action, ...args }, exec)

  return {
    tool,
    deps,
    call,
    root,
    configDir,
    systemDir,
    overrideDir,
    customDir,
    rawConfig,
    overridePort,
    flowSpecPort,
    scheduler,
    refreshCalls,
    specs,
    flows,
    audit,
    get reloadCalls() {
      return reloadCalls
    },
  }
}

/* -------------------------------------------------------------------------- *
 * The tool definition
 * -------------------------------------------------------------------------- */

test('the tool has a closed action set and no trigger or retry', () => {
  assert.equal(CONFIG_TOOL_NAME, 'flowboard_config')
  assert.equal(CONFIG_DESCRIPTION.includes('workflow'), true)
  assert.equal(CONFIG_PARAMETERS.required[0], 'action')
  assert.deepEqual(CONFIG_PARAMETERS.properties.action.enum, [...CONFIG_ACTIONS])
  assert.equal(CONFIG_ACTIONS.length, 15)
  assert.equal(READ_ACTIONS.length, 6)
  assert.equal(WRITE_ACTIONS.length, 9)
  assert.equal(CONFIG_ACTIONS.includes('trigger'), false)
  assert.equal(CONFIG_ACTIONS.includes('retry'), false)
  assert.equal(CONFIG_ACTIONS.includes('trigger_flow'), false)
})

test('the tool refuses an unknown action and an unknown argument', async (t) => {
  const { tool } = createFixture(t)
  const unknown = await tool.execute({ action: 'trigger' }, execution({ sessionId: 's1' }))
  assert.deepEqual(unknown.error.code, CONFIG_ERROR_CODES.INVALID_ACTION)

  const extra = await tool.execute({ action: 'list_sources', token: SECRET }, execution({ sessionId: 's1' }))
  assert.equal(extra.error.code, CONFIG_ERROR_CODES.INVALID_REQUEST)
  assert.equal(extra.ok, false)
})

test('renderConfig is a short account, never the whole payload', async (t) => {
  const { tool } = createFixture(t)
  const answer = await tool.execute({ action: 'list_workflows' }, execution({ sessionId: 's1' }))
  const rendered = tool.output.render({ action: 'list_workflows' }, answer)
  assert.equal(rendered[0].type, 'text')
  assert.ok(rendered[0].text.length < 200)
  assert.ok(!rendered[0].text.includes('review body'))
})

/* -------------------------------------------------------------------------- *
 * P8-R — lossless tool output
 * -------------------------------------------------------------------------- */

/**
 * Walk every own key of a tool answer the way the host's
 * `snapshotJsonValue`/`walkJsonValue` does.
 *
 * The host rejects an own enumerable `undefined`, a non-finite number, `-0`
 * and a non-plain prototype anywhere in the value. `JSON.stringify` silently
 * drops `undefined` keys, so a `stringify(parse(x)) === x` comparison cannot
 * detect them: the walk itself is the contract.
 *
 * @param {unknown} value - the answer
 * @param {string} [trail] - the path of the current node
 * @returns {string[]} the anomalies, with their paths
 */
function losslessAnomalies(value, trail = '$') {
  /** @type {string[]} */
  const found = []
  const walk = (node, at) => {
    if (node === undefined) {
      found.push(`${at} is undefined`)
      return
    }
    if (typeof node === 'number' && (!Number.isFinite(node) || Object.is(node, -0))) {
      found.push(`${at} is ${Object.is(node, -0) ? '-0' : String(node)}`)
      return
    }
    if (node === null || typeof node !== 'object') return
    const proto = Object.getPrototypeOf(node)
    if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) {
      found.push(`${at} has a non-plain prototype`)
    }
    for (const [key, child] of Object.entries(node)) walk(child, `${at}.${key}`)
  }
  walk(value, trail)
  return found
}

test('create_source / update_source / list_sources answers are lossless JSON', async (t) => {
  // The adapter normalizer writes optional fields as `key: undefined`;
  // Object.assign, toRedactedDefinition's Object.entries and ok({source})
  // used to carry them all the way to the host's tool snapshot. A live
  // probe on DSH 0.3.0-rc.2 rejected exactly this with
  // INVALID_TOOL_OUTPUT (value is not lossless JSON).
  const { call, tool, rawConfig } = createFixture(t)
  seedSources(rawConfig, [VALID_POLL])

  const created = await call('create_source', { source: { ...VALID_POLL, id: 'src-2' } })
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.deepEqual(losslessAnomalies(created), [])
  assert.equal(
    JSON.stringify(created),
    JSON.stringify(JSON.parse(JSON.stringify(created))),
  )

  const updated = await call('update_source', { id: 'src-1', source: { label: 'Renamed' } })
  assert.equal(updated.ok, true, JSON.stringify(updated))
  assert.deepEqual(losslessAnomalies(updated), [])

  const listed = await call('list_sources')
  assert.equal(listed.ok, true, JSON.stringify(listed))
  assert.deepEqual(losslessAnomalies(listed), [])

  // The redacted definition still carries its concrete fields: the fix drops
  // the undefined keys, not the definition itself.
  const view = listed.data.items.find((source) => source.id === 'src-1')
  assert.equal(view.definition.kind, 'http-poll')
  assert.equal(view.definition.url, 'http://example.com/')
  assert.equal(Object.keys(view.definition).includes('tokenEnv'), false)

  // O1's bounded summary still reports the kind that the host used to reject
  // before it ever reached the render.
  const text = tool.output.render({ action: 'create_source' }, created)[0].text
  assert.match(text, /id: src-2/)
  assert.match(text, /kind: http-poll/)
  assert.ok(text.split('\n').length <= MAX_SUMMARY_LINES)
  assert.ok(text.length <= MAX_SUMMARY_CHARS)
})

test('a scrub failure answers a schema-valid failure envelope', async (t) => {
  // routes.js's scrubSecretValues fallback used to answer a bare string
  // error, which fails the tool's output schema check. Lock the shape.
  const { scrubSecretValues } = await import('../src/lib/routes.js')
  const value = 'a'.repeat(20)
  const envelope = scrubSecretValues({ ok: true, data: { text: value } }, [`${value.slice(0, 10)}"`])
  assert.equal(envelope.ok, false)
  assert.equal(typeof envelope.error, 'object')
  assert.equal(typeof envelope.error.code, 'string')
  assert.equal(typeof envelope.error.message, 'string')
  assert.deepEqual(losslessAnomalies(envelope), [])
})

/* -------------------------------------------------------------------------- *
 * P8 O1 / O2 / O4 — bounded summary, probe envelope split, actionable id hint
 * -------------------------------------------------------------------------- */

test('the 15 actions already include a read-definition action; no describe was added', () => {
  // `get_workflow_override` reads the raw override, `list_workflows` reads
  // the effective workflow definition (entry + step metadata) and
  // `list_sources` reads the redacted source definition. Definition reads
  // already exist, so P8-A only adds the bounded summary to the render.
  assert.equal(CONFIG_ACTIONS.length, 15)
  assert.equal(CONFIG_ACTIONS.includes('get_workflow_override'), true)
  assert.equal(CONFIG_ACTIONS.includes('list_workflows'), true)
  assert.equal(CONFIG_ACTIONS.includes('list_sources'), true)
  assert.equal(CONFIG_ACTIONS.includes('describe'), false)
  assert.equal(CONFIG_ACTIONS.includes('describe_source'), false)
  assert.equal(READ_ACTIONS.length, 6)
  assert.equal(WRITE_ACTIONS.length, 9)
})

test('the success summary reports id/kind/entry, step count and probe status', async (t) => {
  const { call, tool } = createFixture(t, {
    probeHttpPoll: async () => ({ ok: true, status: 200, total: 3 }),
  })
  const created = await call('create_source', { source: VALID_POLL })
  assert.equal(created.ok, true, JSON.stringify(created))
  const text = tool.output.render({ action: 'create_source' }, created)[0].text
  assert.match(text, /id: src-1/)
  assert.match(text, /kind: http-poll/)
  assert.equal(JSON.stringify(await call('create_workflow', { name: 'chat-flow', definition: VALID_FLOW })).includes('"ok":true'), true)
  const flow = await call('replace_workflow', { name: 'chat-flow', definition: VALID_FLOW })
  const flowText = tool.output.render({ action: 'replace_workflow' }, flow)[0].text
  assert.match(flowText, /entry: verify/)
  assert.match(flowText, /steps: 1/)
  const probe = await call('test_source', { id: 'src-1' })
  assert.equal(probe.ok, true)
  const probeText = tool.output.render({ action: 'test_source' }, probe)[0].text
  assert.match(probeText, /id: src-1/)
  assert.match(probeText, /probe: ok/)
})

test('the summary strips entry query/fragment, omits steps contents and stays bounded', () => {
  const data = {
    action: 'create_workflow',
    id: 'src-1',
    kind: 'http-poll',
    name: 'chat-flow',
    entry: 'https://example.invalid/verify?token=query-secret#fragment-secret',
    steps: ['verify', 'fix'],
    probe: { ok: true, status: 200 },
    items: [],
    total: 0,
  }
  const text = renderConfig({}, { ok: true, data })[0].text
  assert.match(text, /entry: https:\/\/example\.invalid\/verify/)
  assert.equal(text.includes('query-secret'), false)
  assert.equal(text.includes('fragment-secret'), false)
  assert.equal(text.includes('verify, fix'), false)
  assert.match(text, /steps: 2/)
  assert.match(text, /probe: ok/)
  assert.ok(text.split('\n').length <= MAX_SUMMARY_LINES)
  assert.ok(text.length <= MAX_SUMMARY_CHARS)
  assert.ok(text.length < 200)
})

test('every success summary stays within 8 lines and 400 characters', async (t) => {
  const { call, tool, rawConfig, flowSpecPort } = createFixture(t, {
    probeHttpPoll: async () => ({ ok: true, status: 200 }),
  })
  seedSources(rawConfig, [VALID_POLL])
  await flowSpecPort.write('chat-flow', VALID_FLOW)
  const calls = [
    ['list_source_kinds', {}],
    ['list_sources', {}],
    ['list_workflows', {}],
    ['get_workflow_override', { name: 'review-loop' }],
    ['list_flows', {}],
    ['list_events', {}],
    ['create_source', { source: { ...VALID_POLL, id: 'src-2' } }],
    ['update_source', { id: 'src-1', source: { label: 'Renamed' } }],
    ['toggle_source', { id: 'src-1', enabled: false }],
    ['test_source', { id: 'src-1' }],
    ['set_workflow_override', { name: 'review-loop', override: { entry: 'fix' } }],
    ['create_workflow', { name: 'new-flow', definition: { ...VALID_FLOW, name: 'new-flow' } }],
    ['replace_workflow', { name: 'chat-flow', definition: VALID_FLOW }],
  ]
  for (const [action, args] of calls) {
    const answer = await call(action, args)
    if (answer.ok !== true) continue // destructive actions need the confirm gate
    const text = tool.output.render({ action }, answer)[0].text
    assert.ok(text.split('\n').length <= MAX_SUMMARY_LINES, `${action}: ${text}`)
    assert.ok(text.length <= MAX_SUMMARY_CHARS, `${action}: ${text}`)
    assert.equal(text.includes(SECRET), false, action)
  }
  // A hostile, over-long payload cannot break the bound either.
  const hostile = renderConfig({}, { ok: true, data: {
    action: 'x'.repeat(500),
    id: 'y'.repeat(500),
    kind: 'z'.repeat(500),
    entry: 'e'.repeat(500),
    name: 'n'.repeat(500),
    probe: { ok: false, error: { code: 'c'.repeat(500), message: 'm'.repeat(500) } },
  } })[0].text
  assert.ok(hostile.split('\n').length <= MAX_SUMMARY_LINES)
  assert.ok(hostile.length <= MAX_SUMMARY_CHARS)
})

test('isProbeAction splits test_*/probe* from ordinary writes', () => {
  assert.equal(isProbeAction('test_source'), true)
  assert.equal(isProbeAction('probe_source'), true)
  assert.equal(isProbeAction('create_source'), false)
  assert.equal(isProbeAction('list_sources'), false)
})

test('a probe-type action answers ok:false + error.code when its probe fails', async (t) => {
  const { call, tool } = createFixture(t, {
    probeHttpPoll: async () => ({ ok: false, error: { code: 'no-token', message: 'no gateway token available; set FLOWBOARD_TOOL_TEST_TOKEN' } }),
  })
  await call('create_source', { source: VALID_POLL })
  const answer = await call('test_source', { id: 'src-1' })
  assert.equal(answer.ok, false, JSON.stringify(answer))
  assert.equal(answer.error.code, 'no-token')
  // data fields are only added: the probe view is untouched.
  assert.equal(answer.data.action, 'test_source')
  assert.equal(answer.data.probe.error.code, 'no-token')
  assert.equal(answer.data.probe.ok, false)
  assert.equal(answer.path, 'probe')
  const text = tool.output.render({ action: 'test_source' }, answer)[0].text
  assert.match(text, /no-token/)
  assert.match(text, /no gateway token available/)
  const envName = process.env.FLOWBOARD_TOOL_TEST_TOKEN
  if (envName !== undefined) assert.equal(text.includes(envName), false)
})

test('a failed probe keeps ok:true on a write action and says 已保存；探针失败 <code>', () => {
  const before = { action: 'create_source', name: 'chat-flow', entry: 'verify', steps: ['verify'] }
  const answer = { ok: true, data: { ...before, probe: { ok: false, error: { code: 'no-token' } } } }
  const text = renderConfig({}, answer)[0].text
  assert.equal(answer.ok, true)
  assert.match(text.split('\n')[0], /^Flowboard configuration: create_source 已保存；探针失败 no-token$/)
  assert.match(text, /steps: 1/)
  assert.match(text, /probe: failed \(no-token\)/)
  assert.equal(Object.keys(answer.data).includes('steps'), true)
  // A probe-type action with the same failure is the opposite branch.
  const probeAction = renderConfig({}, { ...answer, data: { ...answer.data, action: 'test_source' } })[0].text
  assert.match(probeAction.split('\n')[0], /succeeded\./)
})

test('a thrown probe is reported as ok:false + probe_failed, never as a crash', async (t) => {
  const { call } = createFixture(t, {
    probeHttpPoll: async () => { throw new Error('probe exploded') },
  })
  await call('create_source', { source: VALID_POLL })
  const answer = await call('test_source', { id: 'src-1' })
  assert.equal(answer.ok, false)
  assert.equal(answer.error.code, 'probe_failed')
  assert.equal(answer.data.probe.error.code, 'probe_failed')
})

test('test_source answers a failing probe without throwing (O2)', async (t) => {
  const { call } = createFixture(t, {
    probeHttpPoll: async () => { throw new Error('probe exploded') },
  })
  await call('create_source', { source: VALID_POLL })
  const answer = await call('test_source', { id: 'src-1' })
  assert.equal(answer.ok, false)
  assert.equal(answer.error.code, 'probe_failed')
  assert.equal(answer.data.probe.ok, false)
  assert.equal(answer.data.probe.error.code, 'probe_failed')
})

test('create_source without id answers a structured error with the panel slug hint', async (t) => {
  const { call, rawConfig, tool } = createFixture(t)
  const { id: _id, ...withoutId } = VALID_POLL
  const answer = await call('create_source', { source: withoutId })
  assert.equal(answer.ok, false)
  assert.equal(answer.error.code, CONFIG_ERROR_CODES.INVALID_DEFINITION)
  assert.equal(answer.path, 'id')
  assert.match(answer.error.message, /面板会按 idPrefix \+ 名称 slug 自动生成，详见面板顶部提示/)
  assert.equal(answer.error.message.includes(ID_HINT), true)
  assert.equal(rawConfig.load().sources.length, 2)
  const text = tool.output.render({ action: 'create_source' }, answer)[0].text
  assert.match(text, /idPrefix \+ 名称 slug 自动生成/)
  assert.ok(text.length <= MAX_SUMMARY_CHARS)
})

test('the three gates keep their semantics with the new render', async (t) => {
  const { call, tool } = createFixture(t)
  const step = execution({ sessionId: 'step-1', messages: [stepMessage()] })
  const refused = await call('create_source', { source: VALID_POLL }, step)
  assert.equal(refused.error.code, CONFIG_ERROR_CODES.STEP_SESSION)
  assert.match(tool.output.render({}, refused)[0].text, /flowboard\/step-session/)

  const confirm = await call('remove_source', { id: 'src-1' })
  assert.equal(confirm.error.code, CONFIG_ERROR_CODES.CONFIRM_REQUIRED)
  assert.match(tool.output.render({}, confirm)[0].text, /flowboard\/confirm-required/)

  const literal = await call('create_source', { source: { ...VALID_POLL, id: 'src-2', token: SECRET } })
  assert.equal(literal.error.code, CONFIG_ERROR_CODES.INVALID_DEFINITION)
  assert.equal(tool.output.render({}, literal)[0].text.includes(SECRET), false)
})

/* -------------------------------------------------------------------------- *
 * Read actions
 * -------------------------------------------------------------------------- */

test('list_source_kinds answers the registry snapshot', async (t) => {
  const { call } = createFixture(t)
  const answer = await call('list_source_kinds')
  assert.equal(answer.ok, true)
  assert.equal(answer.data.action, 'list_source_kinds')
  assert.ok(answer.data.items.some((kind) => kind.kind === 'http-poll'))
  const poll = answer.data.items.find((kind) => kind.kind === 'http-poll')
  assert.ok(Array.isArray(poll.fields))
  assert.ok(Array.isArray(poll.clientFields))
  assert.equal(typeof poll.mode, 'string')
  assert.equal(typeof poll.label, 'object')
  assert.equal(typeof poll.idPrefix, 'string')
  // The adapter is the single source of truth for the field table.
  assert.deepEqual(poll.fields, [...sourceKindRegistry.fieldsOf('http-poll')])
})

test('list_source_kinds honours limit and reports truncation', async (t) => {
  const { call } = createFixture(t)
  const answer = await call('list_source_kinds', { limit: 1 })
  assert.equal(answer.ok, true)
  assert.equal(answer.data.items.length, 1)
  assert.equal(answer.data.truncated, true)
  assert.ok(answer.data.total > 1)
})

test('list_sources answers redacted views and records the look', async (t) => {
  const { call, rawConfig } = createFixture(t)
  seedSources(rawConfig, [VALID_POLL])
  const answer = await call('list_sources')
  assert.equal(answer.ok, true)
  assert.equal(answer.data.action, 'list_sources')
  assert.equal(answer.data.total, 3)
  assert.equal(answer.data.truncated, false)
  assert.ok(answer.data.items.some((source) => source.id === 'src-1'))
  assert.equal(JSON.stringify(answer).includes(SECRET), false)
})

test('list_workflows answers step metadata but never a prompt body', async (t) => {
  const { call } = createFixture(t)
  const answer = await call('list_workflows')
  assert.equal(answer.ok, true)
  assert.equal(answer.data.items.length, 1)
  const view = answer.data.items[0]
  assert.equal(view.name, 'review-loop')
  assert.deepEqual(view.steps.map((step) => step.name), ['review', 'fix'])
  assert.equal(JSON.stringify(answer).includes('review body'), false)
  assert.equal(JSON.stringify(answer).includes('prompt'), false)
})

test('get_workflow_override answers null for an untouched workflow', async (t) => {
  const { call } = createFixture(t)
  const answer = await call('get_workflow_override', { name: 'review-loop' })
  assert.equal(answer.ok, true)
  assert.equal(answer.data.exists, false)
  assert.equal(answer.data.override, null)
})

test('get_workflow_override refuses an unknown workflow', async (t) => {
  const { call } = createFixture(t)
  const answer = await call('get_workflow_override', { name: 'no-such-flow' })
  assert.equal(answer.error.code, CONFIG_ERROR_CODES.NOT_FOUND)
})

test('list_flows answers bounded ledger views', async (t) => {
  const records = Array.from({ length: 120 }, (_unused, index) => ({
    id: `flow-${index}`,
    workflow: 'review-loop',
    status: 'running',
    currentStep: 'review',
    prompt: 'do not echo this prompt body',
    steps: { review: { runs: 1, body: 'do not echo this prompt body' } },
  }))
  const { call } = createFixture(t, { flowRecords: records })
  const answer = await call('list_flows')
  assert.equal(answer.ok, true)
  assert.equal(answer.data.items.length, MAX_LIST_ITEMS)
  assert.equal(answer.data.total, 120)
  assert.equal(answer.data.truncated, true)
  assert.equal(JSON.stringify(answer).includes('do not echo this prompt body'), false)
  assert.equal(answer.data.items[0].steps.review.body, undefined)
})

test('list_events answers a closed, bounded audit view', async (t) => {
  const lines = Array.from({ length: 80 }, (_unused, index) => ({
    event: 'event.received',
    flowId: 'flow-1',
    step: 'review',
    source: 'src-1',
    prompt: 'do not echo this prompt body',
    subject: { kind: 'ticket', id: `T-${index}` },
  }))
  const { call } = createFixture(t, { auditLines: lines })
  const answer = await call('list_events')
  assert.equal(answer.ok, true)
  assert.ok(answer.data.items.length <= 50)
  assert.equal(answer.data.items[0].prompt, undefined)
  assert.equal(JSON.stringify(answer).includes('do not echo this prompt body'), false)
  assert.deepEqual(Object.keys(answer.data.items[0]).sort(), [
    'event', 'flowId', 'source', 'step', 'subject',
  ])
})

test('list_events filters by flowId and honours limit', async (t) => {
  const lines = [
    { event: 'event.received', flowId: 'flow-1', step: 'review' },
    { event: 'event.received', flowId: 'flow-2', step: 'review' },
  ]
  const { call } = createFixture(t, { auditLines: lines })
  const answer = await call('list_events', { flowId: 'flow-2', limit: 1 })
  assert.equal(answer.data.items.length, 1)
  assert.equal(answer.data.items[0].flowId, 'flow-2')
})

/* -------------------------------------------------------------------------- *
 * Gate ① — a step session may not write
 * -------------------------------------------------------------------------- */

test('stepSessionOf reads the marker through parseRunToken', () => {
  const step = execution({ sessionId: 'step-1', messages: [stepMessage()] })
  assert.deepEqual(stepSessionOf(step), { step: true, token: 'fb-0123456789abcdef' })
  assert.deepEqual(stepSessionOf(execution()), { step: false, token: null })
})

test('a step session is refused every write with flowboard/step-session', async (t) => {
  const { call } = createFixture(t)
  const step = execution({ sessionId: 'step-1', messages: [stepMessage()] })
  for (const action of WRITE_ACTIONS) {
    const answer = await call(action, { id: 'src-1', name: 'review-loop' }, step)
    assert.equal(answer.ok, false, action)
    assert.equal(answer.error.code, CONFIG_ERROR_CODES.STEP_SESSION, action)
  }
})

test('a step session may still read', async (t) => {
  const { call } = createFixture(t)
  const step = execution({ sessionId: 'step-1', messages: [stepMessage()] })
  const answer = await call('list_workflows', {}, step)
  assert.equal(answer.ok, true)
})

/* -------------------------------------------------------------------------- *
 * Gate ② — confirm and must-list-first
 * -------------------------------------------------------------------------- */

test('remove_source needs confirm:true and a preceding list_sources', async (t) => {
  const { call, rawConfig } = createFixture(t)
  seedSources(rawConfig, [VALID_POLL])

  const noConfirm = await call('remove_source', { id: 'src-1' })
  assert.equal(noConfirm.error.code, CONFIG_ERROR_CODES.CONFIRM_REQUIRED)

  const noList = await call('remove_source', { id: 'src-1', confirm: true })
  assert.equal(noList.error.code, CONFIG_ERROR_CODES.CONFIRM_REQUIRED)

  const listed = await call('list_sources')
  assert.equal(listed.ok, true)
  const removed = await call('remove_source', { id: 'src-1', confirm: true })
  assert.equal(removed.ok, true, JSON.stringify(removed))
  assert.equal(removed.data.removed, true)

  // The look is consumed: a second destructive action needs a fresh list.
  const again = await call('remove_source', { id: 'src-1', confirm: true })
  assert.equal(again.error.code, CONFIG_ERROR_CODES.CONFIRM_REQUIRED)
})

test('delete_workflow needs confirm:true and a preceding list_workflows', async (t) => {
  const { call, flowSpecPort } = createFixture(t)
  await flowSpecPort.write('chat-flow', VALID_FLOW)

  const noConfirm = await call('delete_workflow', { name: 'chat-flow' })
  assert.equal(noConfirm.error.code, CONFIG_ERROR_CODES.CONFIRM_REQUIRED)
  const noList = await call('delete_workflow', { name: 'chat-flow', confirm: true })
  assert.equal(noList.error.code, CONFIG_ERROR_CODES.CONFIRM_REQUIRED)

  await call('list_workflows')
  const deleted = await call('delete_workflow', { name: 'chat-flow', confirm: true })
  assert.equal(deleted.ok, true, JSON.stringify(deleted))
  assert.equal(deleted.data.removed, true)
})

test('the must-list-first gate is per session', async (t) => {
  const { call, rawConfig } = createFixture(t)
  seedSources(rawConfig, [VALID_POLL])
  await call('list_sources', {}, execution({ sessionId: 'session-a' }))
  const refused = await call('remove_source', { id: 'src-1', confirm: true }, execution({ sessionId: 'session-b' }))
  assert.equal(refused.error.code, CONFIG_ERROR_CODES.CONFIRM_REQUIRED)
})

/* -------------------------------------------------------------------------- *
 * Gate ③ — no literal credentials
 * -------------------------------------------------------------------------- */

test('create_source refuses a literal credential and never writes it', async (t) => {
  const { call, rawConfig } = createFixture(t)
  const answer = await call('create_source', {
    source: { ...VALID_POLL, id: 'src-2', token: SECRET },
  })
  assert.equal(answer.ok, false)
  assert.equal(answer.error.code, CONFIG_ERROR_CODES.INVALID_DEFINITION)
  assert.equal(answer.path, 'source')
  assert.equal(JSON.stringify(answer).includes(SECRET), false)
  assert.equal(rawConfig.load().sources.length, 2)
})

test('update_source refuses a literal credential', async (t) => {
  const { call, rawConfig } = createFixture(t)
  seedSources(rawConfig, [VALID_POLL])
  const answer = await call('update_source', { id: 'src-1', source: { token: SECRET } })
  assert.equal(answer.error.code, CONFIG_ERROR_CODES.INVALID_DEFINITION)
  assert.equal(JSON.stringify(answer).includes(SECRET), false)
})

test('a named credential survives; its value never reaches the answer', async (t) => {
  const previous = process.env.FLOWBOARD_TOOL_TEST_TOKEN
  process.env.FLOWBOARD_TOOL_TEST_TOKEN = SECRET
  const { call } = createFixture(t)
  try {
    const answer = await call('create_source', {
      source: { ...VALID_POLL, id: 'src-2', tokenEnv: 'FLOWBOARD_TOOL_TEST_TOKEN' },
    })
    assert.equal(answer.ok, true, JSON.stringify(answer))
    assert.equal(JSON.stringify(answer).includes(SECRET), false)
    assert.equal(answer.data.source.tokenEnvName, 'FLOWBOARD_TOOL_TEST_TOKEN')
  } finally {
    if (previous === undefined) delete process.env.FLOWBOARD_TOOL_TEST_TOKEN
    else process.env.FLOWBOARD_TOOL_TEST_TOKEN = previous
  }
})

test('an illegal definition answers with a path', async (t) => {
  const { call } = createFixture(t)
  const source = await call('create_source', { source: { id: 'src-2', kind: 'http-poll', url: 'not-a-url' } })
  assert.equal(source.error.code, CONFIG_ERROR_CODES.INVALID_DEFINITION)
  assert.equal(source.path, 'source')

  const override = await call('set_workflow_override', { name: 'review-loop', override: { unknown: true } })
  assert.equal(override.error.code, CONFIG_ERROR_CODES.INVALID_OVERRIDE)
  assert.equal(override.path, 'unknown')

  const flow = await call('create_workflow', { name: 'bad-flow', definition: { name: 'bad-flow', entry: 'nope', steps: {} } })
  assert.equal(flow.error.code, CONFIG_ERROR_CODES.INVALID_DEFINITION)
  assert.ok(typeof flow.path === 'string')

  const traversal = await call('create_workflow', { name: '../escape', definition: VALID_FLOW })
  assert.equal(traversal.error.code, CONFIG_ERROR_CODES.INVALID_DEFINITION)
  assert.equal(traversal.path, 'name')
})

/* -------------------------------------------------------------------------- *
 * Source write actions and hot apply
 * -------------------------------------------------------------------------- */

test('create_source is hot-applied: the scheduler holds the new source', async (t) => {
  const { call, scheduler, refreshCalls, rawConfig } = createFixture(t)
  const answer = await call('create_source', { source: VALID_POLL })
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.equal(answer.data.source.id, 'src-1')
  assert.equal(rawConfig.load().sources.some((source) => source.id === 'src-1'), true)
  assert.ok(refreshCalls.length > 0)
  // The scheduler reconciled the file: a poller now owns the new source.
  assert.notEqual(scheduler.getEntry('src-1'), null)
})

test('update_source keeps id and kind and hot-applies the change', async (t) => {
  const { call, scheduler, rawConfig } = createFixture(t)
  await call('create_source', { source: VALID_POLL })
  const answer = await call('update_source', { id: 'src-1', source: { label: 'Renamed' } })
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.equal(answer.data.source.label, 'Renamed')
  assert.equal(rawConfig.load().sources.find((source) => source.id === 'src-1').label, 'Renamed')
  assert.notEqual(scheduler.getEntry('src-1'), null)
})

test('update_source refuses a changed kind and an unknown id', async (t) => {
  const { call } = createFixture(t)
  await call('create_source', { source: VALID_POLL })
  const kind = await call('update_source', { id: 'src-1', source: { kind: 'fs-watch' } })
  assert.equal(kind.error.code, CONFIG_ERROR_CODES.INVALID_DEFINITION)
  const missing = await call('update_source', { id: 'no-such-source', source: {} })
  assert.equal(missing.error.code, CONFIG_ERROR_CODES.NOT_FOUND)
})

test('toggle_source writes the flag and tells the registry', async (t) => {
  const { call, rawConfig } = createFixture(t)
  await call('create_source', { source: VALID_POLL })
  const answer = await call('toggle_source', { id: 'src-1', enabled: false })
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.equal(answer.data.enabled, false)
  assert.equal(rawConfig.load().sources.find((source) => source.id === 'src-1').enabled, false)
  const bad = await call('toggle_source', { id: 'src-1', enabled: 'yes' })
  assert.equal(bad.error.code, CONFIG_ERROR_CODES.INVALID_REQUEST)
})

test('test_source probes read-only and scrubs a credential value', async (t) => {
  const previous = process.env.FLOWBOARD_TOOL_TEST_TOKEN
  process.env.FLOWBOARD_TOOL_TEST_TOKEN = SECRET
  const { call } = createFixture(t, {
    probeHttpPoll: async () => ({ ok: true, status: 200, preview: [SECRET] }),
  })
  try {
    await call('create_source', { source: { ...VALID_POLL, tokenEnv: 'FLOWBOARD_TOOL_TEST_TOKEN' } })
    const answer = await call('test_source', { id: 'src-1' })
    assert.equal(answer.ok, true)
    assert.equal(answer.data.probe.status, 200)
    assert.equal(JSON.stringify(answer).includes(SECRET), false)
  } finally {
    if (previous === undefined) delete process.env.FLOWBOARD_TOOL_TEST_TOKEN
    else process.env.FLOWBOARD_TOOL_TEST_TOKEN = previous
  }
})

test('test_source answers a failing probe without throwing (O2)', async (t) => {
  const { call } = createFixture(t, {
    probeHttpPoll: async () => { throw new Error('probe exploded') },
  })
  await call('create_source', { source: VALID_POLL })
  const answer = await call('test_source', { id: 'src-1' })
  assert.equal(answer.ok, false)
  assert.equal(answer.error.code, 'probe_failed')
  assert.equal(answer.data.probe.ok, false)
  assert.equal(answer.data.probe.error.code, 'probe_failed')
})

test('remove_source refuses a built-in id and hot-applies a user source', async (t) => {
  const { call, scheduler, rawConfig } = createFixture(t)
  await call('create_source', { source: VALID_POLL })
  const builtin = await call('list_sources')
  assert.equal(builtin.ok, true)
  const builtinAnswer = await call('remove_source', { id: 'manual', confirm: true })
  assert.equal(builtinAnswer.error.code, CONFIG_ERROR_CODES.CONFLICT)

  await call('list_sources')
  const removed = await call('remove_source', { id: 'src-1', confirm: true })
  assert.equal(removed.ok, true, JSON.stringify(removed))
  assert.equal(rawConfig.load().sources.some((source) => source.id === 'src-1'), false)
  assert.equal(scheduler.getEntry('src-1'), null)
})

/* -------------------------------------------------------------------------- *
 * Workflow write actions and hot reload
 * -------------------------------------------------------------------------- */

test('set_workflow_override is hot-applied through reloadFlows', async (t) => {
  const fixture = createFixture(t)
  const { call, overridePort, specs } = fixture
  const reloadCalls = () => fixture.reloadCalls
  const answer = await call('set_workflow_override', { name: 'review-loop', override: { entry: 'fix' } })
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.equal(answer.data.entry, 'fix')
  assert.deepEqual(answer.data.steps, ['review', 'fix'])
  assert.equal(reloadCalls(), 1)
  const read = await overridePort.read('review-loop')
  assert.equal(read.raw.entry, 'fix')
  assert.ok(specs.has('review-loop'))
})

test('set_workflow_override with {} drops the override and reloads', async (t) => {
  const fixture = createFixture(t)
  const { call, overridePort } = fixture
  const reloadCalls = () => fixture.reloadCalls
  await call('set_workflow_override', { name: 'review-loop', override: { entry: 'fix' } })
  const answer = await call('set_workflow_override', { name: 'review-loop', override: {} })
  assert.equal(answer.ok, true)
  assert.equal(answer.data.exists, false)
  assert.equal(reloadCalls(), 2)
  assert.equal((await overridePort.read('review-loop')).raw, null)
})

test('set_workflow_override refuses an unknown top-level field with a path', async (t) => {
  const { call } = createFixture(t)
  const answer = await call('set_workflow_override', { name: 'review-loop', override: { steps: { review: { resolvedPromptFile: '/etc/passwd' } } } })
  assert.equal(answer.error.code, CONFIG_ERROR_CODES.INVALID_OVERRIDE)
  assert.equal(answer.path, 'resolvedPromptFile')
})

test('create_workflow is hot-applied: loadFlows and reloadFlows see the new flow', async (t) => {
  const fixture = createFixture(t)
  const { call, customDir, specs } = fixture
  const reloadCalls = () => fixture.reloadCalls
  const answer = await call('create_workflow', { name: 'chat-flow', definition: VALID_FLOW })
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.equal(answer.data.entry, 'verify')
  assert.deepEqual(answer.data.steps, ['verify'])
  assert.equal(reloadCalls(), 1)
  assert.ok(fs.existsSync(path.join(customDir, 'chat-flow.json')))
  const loaded = loadFlows({ systemDir: null, userDir: null, customDir })
  assert.ok(loaded.flows.has('chat-flow'))
  assert.equal(loaded.flows.get('chat-flow').entry, 'verify')
  assert.ok(specs.has('chat-flow'))
})

test('create_workflow refuses an existing name and a shipped system name', async (t) => {
  const { call } = createFixture(t)
  await call('create_workflow', { name: 'chat-flow', definition: VALID_FLOW })
  const duplicate = await call('create_workflow', { name: 'chat-flow', definition: VALID_FLOW })
  assert.equal(duplicate.error.code, CONFIG_ERROR_CODES.CONFLICT)
  const shipped = await call('create_workflow', { name: 'review-loop', definition: { ...VALID_FLOW, name: 'review-loop' } })
  assert.equal(shipped.error.code, CONFIG_ERROR_CODES.CONFLICT)
})

test('create_workflow refuses an invalid complete definition with a path', async (t) => {
  const { call, customDir } = createFixture(t)
  const answer = await call('create_workflow', {
    name: 'bad-flow',
    definition: { name: 'bad-flow', entry: 'a', steps: { a: { on_pass: 'done' } } },
  })
  assert.equal(answer.error.code, CONFIG_ERROR_CODES.INVALID_DEFINITION)
  assert.ok(typeof answer.path === 'string')
  assert.equal(fs.existsSync(path.join(customDir, 'bad-flow.json')), false)
})

test('replace_workflow rewrites a user flow and reloads', async (t) => {
  const fixture = createFixture(t)
  const { call, customDir } = fixture
  const reloadCalls = () => fixture.reloadCalls
  await call('create_workflow', { name: 'chat-flow', definition: VALID_FLOW })
  const next = { ...VALID_FLOW, entry: 'verify', steps: { verify: { prompt: 'second version', on_pass: 'done' } } }
  const answer = await call('replace_workflow', { name: 'chat-flow', definition: next })
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.equal(reloadCalls(), 2)
  assert.equal(JSON.parse(fs.readFileSync(path.join(customDir, 'chat-flow.json'), 'utf8')).steps.verify.prompt, 'second version')
  const missing = await call('replace_workflow', { name: 'no-such-flow', definition: { ...VALID_FLOW, name: 'no-such-flow' } })
  assert.equal(missing.error.code, CONFIG_ERROR_CODES.NOT_FOUND)
})

test('delete_workflow removes the file and reloads', async (t) => {
  const fixture = createFixture(t)
  const { call, customDir } = fixture
  const reloadCalls = () => fixture.reloadCalls
  await call('create_workflow', { name: 'chat-flow', definition: VALID_FLOW })
  await call('list_workflows')
  const answer = await call('delete_workflow', { name: 'chat-flow', confirm: true })
  assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.equal(fs.existsSync(path.join(customDir, 'chat-flow.json')), false)
  assert.equal(reloadCalls(), 2)
})

/* -------------------------------------------------------------------------- *
 * The assembly: tool registration, live deps and customDir wiring
 * -------------------------------------------------------------------------- */

/**
 * A fake host context for the real `apply()`.
 *
 * @param {string} home - the isolated Harness home
 * @returns {object} the fake host
 */
function createHost(home) {
  const tools = []
  const effects = []
  const injections = []
  const routes = []
  const ctx = {
    webhookRuntime: {
      register() { return () => {} },
      dispatch() { return { ok: true } },
    },
    webServer: {
      register(route) { routes.push(route); return () => {} },
      routes,
    },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    tools: {
      register(tool) { tools.push(tool); return () => {} },
      tools,
    },
    logger: { warn: () => {} },
    effect(execute, label) {
      const dispose = execute()
      effects.push({ label, dispose })
      return () => { if (typeof dispose === 'function') dispose() }
    },
    inject(inject, callback) {
      injections.push({ inject, callback })
      return { inject, callback }
    },
    on() { return () => {} },
    get(name) { return name === 'dshHomePath' ? () => home : undefined },
  }
  return { ctx, tools, effects, injections, routes }
}

test('resolveConfig accepts customFlowsDir', () => {
  const resolved = resolveConfig({ customFlowsDir: '/tmp/custom-flows', userFlowsDir: '/tmp/overrides' })
  assert.equal(resolved.customFlowsDir, '/tmp/custom-flows')
  assert.equal(resolved.userFlowsDir, '/tmp/overrides')
  assert.equal(resolveConfig({}).customFlowsDir, undefined)
})

test('apply registers flowboard_config and injects skills at runtime only', async (t) => {
  const home = tempDir(t, 'flowboard-assembly-home-')
  const { ctx, tools, injections, effects } = createHost(home)
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    apply(ctx, {})
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }

  assert.ok(tools.some((tool) => tool.name === 'flowboard_config'))
  assert.ok(tools.some((tool) => tool.name === 'flowboard_report'))
  assert.deepEqual(injections.map((entry) => entry.inject), [['skills']])
  try {
    const configTool = tools.find((tool) => tool.name === 'flowboard_config')

    // The tool's deps are live: the initial loadFlows and reloadFlows both
    // received customDir, so a user-authored flow is visible to the tool.
    const answer = await configTool.execute({ action: 'list_workflows' }, execution({ sessionId: 'chat-1' }))
    assert.equal(answer.ok, true, JSON.stringify(answer))
  } finally {
    for (const effect of effects.splice(0)) { if (typeof effect.dispose === 'function') effect.dispose() }
  }
})

test('apply hot-applies a conversationally created source and flow', async (t) => {
  const home = tempDir(t, 'flowboard-assembly-home-')
  const { ctx, tools, effects } = createHost(home)
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    apply(ctx, {})
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
  try {
    const tool = tools.find((entry) => entry.name === 'flowboard_config')
    const exec = execution({ sessionId: 'chat-1' })

    const created = await tool.execute({ action: 'create_source', source: VALID_POLL }, exec)
    assert.equal(created.ok, true, JSON.stringify(created))
    assert.equal(fs.existsSync(path.join(home, 'config', 'flowboard', 'sources.json')), true)

    const flow = await tool.execute({ action: 'create_workflow', name: 'chat-flow', definition: VALID_FLOW }, exec)
    assert.equal(flow.ok, true, JSON.stringify(flow))
    assert.equal(fs.existsSync(path.join(home, 'config', 'flowboard', 'flows', 'chat-flow.json')), true)

    const listed = await tool.execute({ action: 'list_workflows' }, exec)
    assert.ok(listed.data.items.some((view) => view.name === 'chat-flow'))
    const sources = await tool.execute({ action: 'list_sources' }, exec)
    assert.ok(sources.data.items.some((source) => source.id === 'src-1'))
  } finally {
    for (const effect of effects.splice(0)) { if (typeof effect.dispose === 'function') effect.dispose() }
  }
})
