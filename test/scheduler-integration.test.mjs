/**
 * dsh-flowboard — the host assembly, end to end (P2-4).
 *
 * Zero dependencies, `node:test` only.
 *
 * Run with:
 *
 * ```sh
 * node --test test/scheduler-integration.test.mjs
 * ```
 *
 * The unit tests of the scheduler drive it through its own API. This
 * file drives it through the **assembly**: the real `apply()` from
 * `index.js`, the real store, the real audit trail, the real executor,
 * the real route layer and the real source-configuration store.
 *
 * The host is a fake, and so is the clock and the `fetch` — but every
 * layer between them is the real one. The claim under test is the one
 * that matters to an operator: a polled event reaches the executor
 * through the same pipeline a webhook event takes, and the audit trail
 * says so.
 *
 * @module dsh-flowboard/test/scheduler-integration
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mock } from 'node:test'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as realSleep } from 'node:timers/promises'
import test from 'node:test'

import { apply } from '../index.js'
import { createHttpPollSource } from '../src/lib/http-poll.js'
import { sourceKindRegistry } from '../src/lib/source-kinds.js'
import { registerBuiltinSourceKinds } from '../src/lib/builtin-kinds.js'

/* -------------------------------------------------------------------------- *
 * Fixtures
 * -------------------------------------------------------------------------- */

/**
 * Enable the mocked timers for one test.
 *
 * @param {import('node:test').TestContext} t - the test context
 * @returns {void}
 */
function useMockTimers(t) {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  t.after(() => mock.timers.reset())
}

/**
 * Let the real work settle.
 *
 * The mocked clock freezes the timers, but the plugin's own work — the
 * ledger write, the audit append, the dispatch — is real I/O. A real
 * sleep lets the event loop reach the I/O phase, which a turn of the
 * microtask queue alone does not.
 *
 * @param {number} [ms] - how long to wait
 * @returns {Promise<void>} resolves when the wait is over
 */
async function settle(ms = 50) {
  await realSleep(ms)
}

/**
 * A fake host context.
 *
 * It offers the three services the plugin injects and the `ctx.effect`
 * that owns a scope, exactly like the cordis fiber does.
 *
 * @param {object} options - the options
 * @param {object[]} options.deliveries - the deliveries the runtime records
 * @returns {object} the context
 */
function createHost(options = {}) {
  const deliveries = options.deliveries ?? []
  const effects = []
  const listeners = new Map()

  const ctx = {
    webhookRuntime: {
      deliveries,
      register(rule) {
        ctx.webhookRuntime.rule = rule
        return () => {}
      },
      dispatch(delivery) {
        deliveries.push(delivery)
        return { ok: true }
      },
    },
    webServer: {
      register(route) {
        ctx.webServer.routes.push(route)
        return () => {}
      },
      routes: [],
    },
    connection: {
      admit: () => ({ peer: { id: 'peer-1', principal: { kind: 'owner' } } }),
    },
    connection: {
      admit: () => ({ peer: { id: 'peer-1', principal: { kind: 'owner' } } }),
    },
    tools: {
      register(tool) {
        ctx.tools.tools.push(tool)
        return () => {}
      },
      tools: [],
    },
    logger: { warn: () => {} },
    effect(execute, label) {
      const dispose = execute()
      const wrapped = () => {
        if (typeof dispose === 'function') dispose()
      }
      effects.push({ label, wrapped })
      return wrapped
    },
    on(event, listener) {
      const existing = listeners.get(event)
      if (existing === undefined) listeners.set(event, [listener])
      else existing.push(listener)
      return () => {}
    },
  }

  return { ctx, deliveries, effects }
}

/**
 * A fake `fetch` that answers with a fixed document.
 *
 * @param {object} document - the body
 * @returns {{ impl: Function, calls: string[] }} the fake
 */
function createFetch(document) {
  const calls = []
  const impl = async (url) => {
    calls.push(url)
    const text = JSON.stringify(document)
    return {
      status: 200,
      headers: {
        get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json' : undefined),
      },
      async text() {
        return text
      },
    }
  }
  return { impl, calls }
}

/**
 * Install a locally injected `fetch` for one test.
 *
 * The assembly takes its `fetch` from `globalThis` at source-creation time.
 * Overwriting that global is a race with every other test the runner puts
 * in this process, and Node's test runner does not serialize test files.
 * Instead this re-registers the built-in kinds for the duration of one test,
 * giving `http-poll` a `createPoller` that hands the fake `fetch` straight to
 * the adapter — the same injection seam the scheduler exposes. Every other
 * kind keeps its spec, and the registry is restored in `t.after`.
 *
 * @param {import('node:test').TestContext} t - the test context
 * @param {Function} fetchImpl - the fake `fetch`
 * @returns {void}
 */
function useLocalFetch(t, fetchImpl) {
  const specs = sourceKindRegistry.list()
  const httpPoll = specs.find((spec) => spec.kind === 'http-poll')
  assert.ok(httpPoll, 'the built-in http-poll kind is registered')
  sourceKindRegistry.dispose()
  for (const spec of specs) {
    sourceKindRegistry.register(
      spec === httpPoll
        ? { ...spec, createPoller: (def, deps) => createHttpPollSource(def, { ...deps, fetchImpl }) }
        : spec,
    )
  }
  t.after(() => {
    sourceKindRegistry.dispose()
    registerBuiltinSourceKinds()
  })
}

/**
 * Wait for the assembly's own pipeline to reach a predicate.
 *
 * The mocked clock does not freeze I/O: the ledger write, the audit append
 * and the dispatch are real asynchronous work whose duration depends on the
 * host's load. A fixed real sleep is only a guess at that duration, and a
 * busy runner process can outlast it — the assertions then race the work.
 * Polling a condition owned by the assembly removes the guess without
 * weakening any assertion: the same assertions still run, on the same state,
 * and an unreached condition fails with the original assertion message.
 *
 * @param {() => boolean} done - whether the pipeline reached the goal
 * @param {number} [timeoutMs] - the real-time budget
 * @returns {Promise<void>} resolves once the goal is reached or the budget is spent
 */
async function settleUntil(done, timeoutMs = 5000) {
  const start = performance.now()
  while (!done()) {
    if (performance.now() - start >= timeoutMs) return
    await realSleep(5)
  }
}

/**
 * Write a sources configuration into an isolated home.
 *
 * @param {string} home - the Harness home
 * @param {object[]} sources - the sources
 * @returns {void}
 */
function writeSourcesConfig(home, sources) {
  const dir = path.join(home, 'config', 'flowboard')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'sources.json'),
    `${JSON.stringify({ version: 1, sources }, null, 2)}\n`,
    'utf8',
  )
}

/**
 * Read every audit record of the isolated home.
 *
 * @param {string} home - the Harness home
 * @returns {object[]} the records
 */
function readAudit(home) {
  const file = path.join(home, 'state', 'flowboard', 'audit.jsonl')
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}

/**
 * A fake inbound request.
 *
 * @param {string} method - the HTTP method
 * @param {string} url - the request URL
 * @param {object} [options] - the options
 * @param {object} [options.body] - the JSON body
 * @param {object} [options.headers] - extra headers
 * @returns {object} the request
 */
function fakeRequest(method, url, options = {}) {
  const headers = { host: '127.0.0.1', ...(options.headers ?? {}) }
  const text = options.body === undefined ? '' : JSON.stringify(options.body)
  const stream = Readable.from(text === '' ? [] : [Buffer.from(text, 'utf8')])
  return Object.assign(stream, {
    method,
    url,
    headers,
    socket: { remoteAddress: '127.0.0.1', destroyed: false },
  })
}

/**
 * A fake outbound response that captures the answer.
 *
 * @returns {object} the fake response
 */
function fakeResponse() {
  return {
    status: 0,
    headers: {},
    body: '',
    headersSent: false,
    destroyed: false,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value
    },
    writeHead(status, headers) {
      this.status = status
      this.headersSent = true
      for (const [name, value] of Object.entries(headers ?? {})) {
        this.headers[name.toLowerCase()] = value
      }
    },
    end(body) {
      if (body !== undefined) this.body = body
      this.headersSent = true
    },
    json() {
      return JSON.parse(this.body)
    },
  }
}

/**
 * A polling source definition the configuration store accepts.
 *
 * @param {object} [overrides] - fields to override
 * @returns {object} the definition
 */
function pollSource(overrides = {}) {
  return {
    id: 'poll-1',
    kind: 'http-poll',
    label: 'Build server',
    enabled: true,
    url: 'https://example.test/api/items',
    method: 'GET',
    intervalMs: 5000,
    timeoutMs: 10000,
    path: '$.data.items',
    subjectKind: 'issue',
    subjectIdPath: '$.id',
    workspacePath: '/tmp/flowboard-workspace',
    workflow: 'review-loop',
    ...overrides,
  }
}

/**
 * Run the whole plugin in an isolated Harness home.
 *
 * @param {object} options - the options
 * @param {object[]} [options.sources] - the source definitions
 * @param {object} [options.fetchImpl] - the fake `fetch`
 * @returns {{ home: string, deliveries: object[], effects: object[], cleanup: () => void }} the fixture
 */
function createAssembly(options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-assembly-'))
  const { ctx, deliveries, effects } = createHost()

  // The plugin resolves the Harness home through the runtime service, so
  // the fake context hands it the isolated one.
  ctx.get = (name) => (name === 'dshHomePath' ? () => home : undefined)

  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    apply(ctx, {})
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }

  return {
    home,
    deliveries,
    effects,
    cleanup() {
      for (const effect of effects.splice(0)) effect.wrapped()
      fs.rmSync(home, { recursive: true, force: true })
    },
  }
}

/* -------------------------------------------------------------------------- *
 * The tests
 * -------------------------------------------------------------------------- */

test('a polled event opens a flow through the assembly', async (t) => {
  useMockTimers(t)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-assembly-'))
  writeSourcesConfig(home, [pollSource()])

  const { ctx, deliveries, effects } = createHost()
  ctx.get = (name) => (name === 'dshHomePath' ? () => home : undefined)

  const fetch = createFetch({ data: { items: [{ id: 'T-1', title: 'a build failed' }] } })
  useLocalFetch(t, fetch.impl)
  try {
    apply(ctx, {})

    // The scheduler's effect is registered.
    assert.ok(
      effects.some((effect) => /scheduler/.test(effect.label)),
      'the scheduler owns an effect',
    )

    // The first tick waits a full interval.
    await settle()
    assert.equal(fetch.calls.length, 0, 'the start does not call the endpoint')

    mock.timers.tick(5000)
    await settleUntil(() => fetch.calls.length === 1 && deliveries.length === 1)

    assert.equal(fetch.calls.length, 1, 'the source is polled once the interval is over')

    // The event reached the executor: a delivery was dispatched.
    assert.equal(deliveries.length, 1, 'the event opened a native session')
    assert.equal(deliveries[0].source, 'poll-1', 'the delivery names the source')
    assert.equal(deliveries[0].kind, 'dsh-flowboard', 'the delivery carries the plugin kind')
    // The title reads like the task, and the token tail keeps the primary
    // title-tail binding working.
    assert.match(deliveries[0].event.title, /^Build server · review · fb-[0-9a-f]{16}$/)
    // The stable ids are independent association fields.
    assert.equal(deliveries[0].event.subjectId, 'T-1')
    assert.equal(deliveries[0].event.stepId, 'review')
    assert.ok(deliveries[0].metadata.flowboard.flowId)
    assert.equal(deliveries[0].metadata.flowboard.runToken, deliveries[0].deliveryId)
    assert.equal(deliveries[0].metadata.flowboard.flowId, deliveries[0].event.flowId)

    // The audit trail says the event was received — by the executor, not
    // by the scheduler.
    const records = readAudit(home)
    const received = records.filter((record) => record.event === 'event.received')
    assert.equal(received.length, 1, 'the trail holds one received record')
    assert.equal(received[0].source, 'poll-1')
    assert.equal(received[0].subject.id, 'T-1')

    // The scheduler never wrote that record itself: it wrote none.
    const schedulerRecords = records.filter((record) => record.event === 'source.error')
    assert.equal(schedulerRecords.length, 0, 'a healthy source writes no error')
  } finally {
    for (const effect of effects.splice(0)) effect.wrapped()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('the assembly keeps the injected services', async () => {
  const module = await import('../index.js')
  assert.deepEqual(module.inject, [
    'webhookRuntime',
    'permissionPresets',
    'webServer',
    'connection',
    'connection.authentication',
    'credentials',
    'tools',
  ])
})

test('a source the panel disables stops being polled', async (t) => {
  useMockTimers(t)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-assembly-'))
  writeSourcesConfig(home, [pollSource()])

  const { ctx, effects } = createHost()
  ctx.get = (name) => (name === 'dshHomePath' ? () => home : undefined)

  const fetch = createFetch({ data: { items: [{ id: 'T-1' }] } })
  useLocalFetch(t, fetch.impl)
  try {
    apply(ctx, {})

    // The scheduler reads the definitions file asynchronously; the clock
    // only starts moving once it has.
    await settle()

    mock.timers.tick(5000)
    await settle()
    assert.equal(fetch.calls.length, 1, 'the source is polled')

    // The panel disables the source. The request goes through the real
    // route layer, so the write *and* the refresh that follows it are
    // the ones an operator triggers.
    const api = ctx.webServer.routes.find((route) => route.path === '/flowboard/api')
    assert.ok(api, 'the panel API is registered')
    await api.handler(
      fakeRequest('POST', '/flowboard/api/sources/poll-1/toggle', {
        body: { enabled: false },
      }),
      fakeResponse(),
    )
    await settle()

    mock.timers.tick(60000)
    await settle()

    assert.equal(fetch.calls.length, 1, 'the disabled source is never polled again')
  } finally {
    for (const effect of effects.splice(0)) effect.wrapped()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('the assembly creates the ledger and the trail under the isolated home', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-assembly-'))
  const { ctx, effects } = createHost()
  ctx.get = (name) => (name === 'dshHomePath' ? () => home : undefined)
  try {
    apply(ctx, {})

    assert.ok(
      fs.existsSync(path.join(home, 'data', 'flowboard', 'state.json')),
      'the ledger is under the data category',
    )
    assert.ok(
      fs.existsSync(path.join(home, 'state', 'flowboard', 'audit.jsonl')),
      'the trail is under the state category',
    )
    assert.equal(
      fs.existsSync(path.join(home, 'config', 'flowboard', 'user-flows')),
      false,
      'nothing is written under the user flow overrides',
    )
  } finally {
    for (const effect of effects.splice(0)) effect.wrapped()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('a saved workflow override changes the entry step of the next event without a restart', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-assembly-'))
  const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-overrides-'))
  const { ctx, deliveries, effects } = createHost()
  ctx.get = (name) => (name === 'dshHomePath' ? () => home : undefined)

  try {
    // The config option chooses where the override endpoints read and write.
    apply(ctx, { userFlowsDir: customDir })
    const api = ctx.webServer.routes.find((route) => route.path === '/flowboard/api')
    assert.ok(api, 'the panel API is registered')

    const call = async (method, url, body) => {
      const response = fakeResponse()
      await api.handler(fakeRequest(method, url, body === undefined ? {} : { body }), response)
      return response
    }

    const before = await call('GET', '/flowboard/api/workflows/review-loop/override')
    assert.equal(before.status, 200)
    assert.equal(before.json().data.file, path.join(customDir, 'review-loop.json'))

    const saved = await call('PUT', '/flowboard/api/workflows/review-loop/override', { entry: 'fix' })
    assert.equal(saved.status, 200, saved.body)
    assert.deepEqual(saved.json().data.steps, ['review', 'fix'])
    assert.equal(fs.existsSync(path.join(customDir, 'review-loop.json')), true)

    // The running assembly must agree with the file, with no reload.
    const listed = await call('GET', '/flowboard/api/workflows')
    assert.equal(listed.status, 200)
    assert.equal(listed.json().data.find((view) => view.name === 'review-loop').entry, 'fix')

    // The next event takes the new entry step, named in the readable title
    // and in the association fields.
    const triggered = await call('POST', '/flowboard/api/trigger', {
      subjectKind: 'issue',
      subjectId: 'T-2',
      title: 'a build failed',
      prompt: 'review body',
      workspacePath: '/tmp/flowboard-workspace',
    })
    assert.equal(triggered.status, 200, triggered.body)
    assert.equal(triggered.json().data.outcome.step, 'fix')
    assert.equal(deliveries.length, 1)
    assert.match(deliveries[0].event.title, /^a build failed · fix · fb-[0-9a-f]{16}$/)
    assert.equal(deliveries[0].event.subjectId, 'T-2')
    assert.equal(deliveries[0].event.stepId, 'fix')
  } finally {
    for (const effect of effects.splice(0)) effect.wrapped()
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(customDir, { recursive: true, force: true })
  }
})

const hostChoice = { name: 'project', sandbox: 'workspace-write', approval: 'ask' }
function permissionHost(t, config = {}, sources = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-permission-'))
  const { ctx, effects, deliveries } = createHost()
  if (sources.length) writeSourcesConfig(home, sources)
  ctx.get = name => name === 'dshHomePath' ? () => home : undefined
  ctx.permissionPresets = {
    defaultPreset: hostChoice.name,
    resolve(name) {
      if (name !== hostChoice.name) throw new Error('not installed')
      return { sandbox: hostChoice.sandbox, approval: hostChoice.approval }
    },
  }
  const requests = []
  ctx.webhookRuntime.dispatch = delivery => {
    deliveries.push(delivery)
    requests.push(ctx.webhookRuntime.rule.run(structuredClone(delivery), new AbortController().signal))
  }
  apply(ctx, { ingestToken: 'fixture', ...config })
  t.after(() => {
    for (const effect of effects.reverse()) effect.wrapped()
    fs.rmSync(home, { recursive: true, force: true })
  })
  const call = async (route, body, headers = {}) => {
    const response = fakeResponse()
    const url = route === 'ingest' ? '/flowboard/ingest' : '/flowboard/api/' + route
    const api = ctx.webServer.routes.find(r => url.startsWith(r.path))
    await api.handler(fakeRequest(body ? 'POST' : 'GET', url, {body, headers}), response)
    return {status:response.status,...response.json()}
  }
  return {ctx,call,deliveries,requests,home}
}

test('only an owner can opt a new verify-loop/check into the current host preset', async t => {
  const {ctx,call,requests,deliveries} = permissionHost(t)
  const headers = {'x-flowboard-owner-permission':'1'}
  const body = {subjectKind:'issue',subjectId:'first',prompt:'inspect',title:'review',
    workflow:'verify-loop',workspacePath:'/tmp/flowboard-workspace'}
  assert.deepEqual((await call('permission-default')).data,hostChoice)
  assert.equal((await call('trigger',body)).status,200)
  assert.equal(requests[0].permissionPreset,'read-only')
  const choice = {...body,hostPermission:hostChoice}
  assert.equal((await call('trigger',choice,headers)).data.outcome.status,'merged')
  assert.equal(requests.length,1)
  choice.subjectId = 'second'
  assert.equal((await call('trigger',choice)).status,403)
  assert.equal((await call('trigger',choice,headers)).status,200)
  assert.equal(requests[1].permissionPreset,'project')
  assert.equal(ctx.webhookRuntime.rule.run(structuredClone(deliveries[1]),new AbortController().signal),null)
  ctx.permissionPresets.resolve = () => ({sandbox:'danger-full-access',approval:'never'})
  assert.equal((await call('trigger',choice,headers)).status,409)
  ctx.permissionPresets.defaultPreset = 'auto'
  assert.equal((await call('permission-default')).status,409)
  ctx.connection.admit = () => ({peer:{principal:{kind:'agent'}}})
  assert.equal((await call('permission-default')).status,403)
  assert.equal((await call('trigger',choice,headers)).status,403)
  assert.equal(requests.length,2)
})

test('only a nominated scheduler can inherit; callback input, another polling URL and explicit read-only cannot', async t => {
  useMockTimers(t)
  let count = 0
  useLocalFetch(t,url => createFetch({data:{items:[{id:String(++count),title:'inspect'}]}}).impl(url))
  const rule = {id:'poll-1',kind:'http-poll',workflow:'verify-loop',
    workspacePath:'/tmp/flowboard-workspace',target:pollSource().url}
  const scheduled = [pollSource({workflow:'verify-loop'}),
    pollSource({id:'poll-2',workflow:'verify-loop',permissionPreset:'read-only',subjectKind:'second'}),
    pollSource({id:'poll-3',workflow:'verify-loop',url:'https://example.test/other',subjectKind:'third'})]
  const {call,requests,deliveries} = permissionHost(t,{
    hostPermissionSources:scheduled.map(s=>({...rule,id:s.id})),
  },scheduled)
  await settle()
  mock.timers.tick(5000)
  await settleUntil(()=>requests.length===3)
  assert.deepEqual(Object.fromEntries(deliveries.map((d,i)=>[d.source,requests[i].permissionPreset])),
    {'poll-1':'project','poll-2':'read-only','poll-3':'read-only'})
  const inbound = {kind:'http-poll',source:'poll-1',workflow:rule.workflow,workspacePath:rule.workspacePath,
    deliveryId:'external',title:'check',prompt:'review',subject:{kind:'test',id:'external'},
    hostPermission:hostChoice,permissionPreset:'project'}
  assert.equal((await call('ingest',inbound,{'x-flowboard-token':'fixture'})).status,202)
  assert.equal(requests.at(-1).permissionPreset,'read-only')
})
