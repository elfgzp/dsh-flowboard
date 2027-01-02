/**
 * dsh-flowboard — HTTP route layer tests (P1-7).
 *
 * The route layer is the plugin's only HTTP surface, so these tests pin down
 * two things: what each endpoint answers, and what it refuses.
 *
 * The harness is a fake one: a fake web server that records the registered
 * routes, a fake connection service that admits or refuses, a fake executor
 * that records the events it was handed, and a fake audit trail that keeps
 * its lines in memory. Nothing here starts a server, opens a socket, or
 * touches the filesystem.
 *
 * Zero dependencies: `node:test` plus `node:assert/strict`.
 *
 *   node --test test/routes.test.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Readable } from 'node:stream'

import {
  API_ENDPOINTS,
  API_PREFIX,
  INGEST_PATH,
  createRoutes,
  scrubSecretValues,
  toFlowView,
  toWorkflowView,
} from '../src/lib/routes.js'
import { auditSecretValues } from '../src/lib/audit.js'
import {
  LOOPBACK_SOURCE_ID,
  MANUAL_SOURCE_ID,
  createDefaultSourceRegistry,
} from '../src/lib/sources.js'

/* -------------------------------------------------------------------------- *
 * Fakes
 * -------------------------------------------------------------------------- */

/**
 * Build a fake inbound request.
 *
 * The body is a real `Readable`: the route layer reads the request as a
 * stream, and a hand-rolled emitter would never end.
 *
 * @param {string} method - the HTTP method
 * @param {string} url - the request url, path and query
 * @param {object} [options] - the request facts
 * @param {string} [options.remoteAddress='127.0.0.1'] - the socket remote address
 * @param {Record<string, string>} [options.headers] - the request headers
 * @param {unknown} [options.body] - the JSON body; omitted when not given
 * @param {string} [options.rawBody] - a raw body, used instead of `body`
 * @returns {object} the fake request
 */
function fakeRequest(method, url, options = {}) {
  const headers = { host: '127.0.0.1', ...(options.headers ?? {}) }
  const text = options.rawBody !== undefined ? options.rawBody : options.body !== undefined ? JSON.stringify(options.body) : ''
  const stream = Readable.from(text === '' ? [] : [Buffer.from(text, 'utf8')])
  return Object.assign(stream, {
    method,
    url,
    headers,
    socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1', destroyed: false },
  })
}

/**
 * Build a fake outbound response that captures the answer.
 *
 * @returns {object} the fake response, with `status`, `headers` and `body`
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
 * Build a fake web server that records the registered routes.
 *
 * @returns {{ routes: object[], register: (route: object) => () => void }} the fake server
 */
function fakeWebServer() {
  const routes = []
  return {
    routes,
    register(route) {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index !== -1) routes.splice(index, 1)
      }
    },
  }
}

/**
 * Build a fake connection service.
 *
 * @param {object} [options] - the behaviour
 * @param {unknown} [options.admit] - the admission answer; `undefined` admits
 * @param {unknown} [options.requestRejection] - the legacy rejection answer
 * @returns {object} the fake connection service
 */
function fakeConnection(options = {}) {
  const calls = []
  const service = { calls }
  if ('admit' in options) {
    service.admit = (request) => {
      calls.push(request)
      return options.admit
    }
  } else if (!('requestRejection' in options)) {
    // The default service admits every request.
    service.admit = (request) => {
      calls.push(request)
      return { peer: { principal: { kind: 'owner' } } }
    }
  }
  if ('requestRejection' in options) {
    service.requestRejection = (request) => {
      calls.push(request)
      return options.requestRejection
    }
  }
  return service
}

/**
 * Build a fake executor that records the events it was handed.
 *
 * @param {object} [options] - the behaviour
 * @param {object} [options.outcome] - the outcome `handleEvent` answers with
 * @param {object} [options.retryOutcome] - the outcome `retryFlow` answers with
 * @returns {object} the fake executor
 */
function fakeExecutor(options = {}) {
  const events = []
  const retries = []
  const flowRecords = options.flowRecords ?? []
  return {
    events,
    retries,
    async handleEvent(event) {
      events.push(event)
      return options.outcome ?? { status: 'started', flowId: 'flow-1', step: 'review', runToken: 'fb-0123456789abcdef' }
    },
    async retryFlow(flowId) {
      retries.push(flowId)
      return (
        options.retryOutcome ?? {
          ok: true,
          flowId,
          step: 'review',
          round: 2,
          runToken: 'fb-0123456789abcdef',
          sessionId: null,
        }
      )
    },
    getFlowRecords() {
      return flowRecords
    },
    getFlows() {
      return new Map()
    },
  }
}

/**
 * Build a fake audit trail that keeps its lines in memory.
 *
 * @param {object[]} [lines] - the records already in the trail
 * @returns {{ lines: object[], append: (line: object) => Promise<boolean>, read: () => Promise<string[]> }} the fake trail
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
 * Build a fake logger that records every warning.
 *
 * @returns {{ warnings: string[], warn: (message: string) => void }} the fake logger
 */
function fakeLogger() {
  const warnings = []
  return {
    warnings,
    warn(message) {
      warnings.push(String(message))
    },
  }
}

/**
 * The flow spec the fixtures use.
 *
 * @type {object}
 */
const SPEC = {
  name: 'review-loop',
  entry: 'review',
  source: 'system',
  steps: {
    review: {
      prompt: 'review body',
      on_pass: 'fix',
      on_fail: { product: 'fix', test: 'done' },
      max_runs: 2,
      once: false,
      timeout: '30m',
      agent_preset: 'standard',
      permission_preset: 'read-only',
    },
    fix: {
      prompt: 'fix body',
      on_pass: 'review',
      on_fail: 'done',
      max_runs: 1,
      once: true,
      timeout: '10m',
    },
  },
}

/**
 * Build the whole route layer over fakes.
 *
 * @param {object} [options] - the overrides
 * @returns {object} the fixture
 */
function createFixture(options = {}) {
  const token = options.ingestToken ?? 'ingest-secret-token'
  const sources = options.sources ?? createDefaultSourceRegistry({ loopbackToken: token })
  const executor = options.executor ?? fakeExecutor(options)
  const audit = options.audit ?? fakeAudit(options.auditLines ?? [])
  const logger = options.logger ?? fakeLogger()
  const connection = options.connection ?? fakeConnection()

  const webServer = options.webServer ?? fakeWebServer()
  const { routes, dispose } = createRoutes({
    webServer,
    connection,
    store: options.store,
    sources,
    executor,
    audit,
    flows: options.flows ?? new Map([[SPEC.name, SPEC]]),
    ingestToken: token,
    logger,
    sourcesConfig: options.sourcesConfig,
    sourcesConfigDir: options.sourcesConfigDir,
    flowOverrides: options.flowOverrides,
    userFlowsDir: options.userFlowsDir,
    reloadFlows: options.reloadFlows,
    probeHttpPoll: options.probeHttpPoll,
    probeFsWatch: options.probeFsWatch,
  })

  const api = routes.find((route) => route.path === API_PREFIX)
  const ingest = routes.find((route) => route.path === INGEST_PATH)

  /**
   * Drive one request through a route.
   *
   * @param {object} route - the route to call
   * @param {object} request - the inbound request
   * @returns {Promise<object>} the outbound response
   */
  async function call(route, request) {
    const response = fakeResponse()
    await route.handler(request, response)
    return response
  }

  return {
    routes,
    dispose,
    api,
    ingest,
    sources,
    executor,
    audit,
    logger,
    connection,
    webServer,
    store: options.store,
    call,
  }
}

/* -------------------------------------------------------------------------- *
 * Registration
 * -------------------------------------------------------------------------- */

test('the route layer registers the api prefix and the ingress', () => {
  const { routes, webServer } = createFixture()

  assert.equal(routes.length, 2)
  assert.equal(webServer.routes.length, 2)

  const api = webServer.routes.find((route) => route.path === API_PREFIX)
  assert.ok(api)
  assert.equal(api.kind, 'prefix')
  assert.equal(api.auth, 'required')

  const ingest = webServer.routes.find((route) => route.path === INGEST_PATH)
  assert.ok(ingest)
  assert.equal(ingest.kind, 'exact')
  assert.equal(ingest.auth, 'anonymous')
})

test('the endpoint table names the ten panel endpoints', () => {
  assert.deepEqual(
    API_ENDPOINTS.map((entry) => `${entry.method} ${entry.path}`),
    [
      'GET /sources',
      'POST /sources/:id/toggle',
      'GET /workflows',
      'GET /workflows/:name/override',
      'PUT /workflows/:name/override',
      'GET /flows',
      'POST /flows/:id/retry',
      'GET /events',
      'GET /deliveries',
      'POST /trigger',
    ],
  )
})

test('dispose withdraws every registered route', () => {
  const { dispose, webServer } = createFixture()
  assert.equal(webServer.routes.length, 2)
  dispose()
  assert.equal(webServer.routes.length, 0)
})

test('createRoutes refuses to build without an executor', () => {
  assert.throws(() => createRoutes({}), /executor/)
})

/* -------------------------------------------------------------------------- *
 * The admission fence
 * -------------------------------------------------------------------------- */

test('the api prefix refuses a request the connection does not admit', async () => {
  const { api, call } = createFixture({ connection: fakeConnection({ admit: { rejection: 401 } }) })

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  assert.equal(response.status, 401)
  assert.equal(response.json().ok, false)
  assert.equal(response.json().error.code, 'unauthorized')
})

test('the api prefix refuses a request from an untrusted origin with 403', async () => {
  const { api, call } = createFixture({ connection: fakeConnection({ admit: { rejection: 403 } }) })

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  assert.equal(response.status, 403)
  assert.equal(response.json().ok, false)
  assert.equal(response.json().error.code, 'forbidden')
})

test('the api prefix answers 503 when no admission service is reachable', async () => {
  const { api, call } = createFixture({ connection: {} })

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  assert.equal(response.status, 503)
  assert.equal(response.json().error.code, 'authentication_unavailable')
})

test('the api prefix honours the legacy requestRejection spelling', async () => {
  const connection = fakeConnection({ requestRejection: 401 })
  const { api, call } = createFixture({ connection })

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  assert.equal(response.status, 401)
  assert.equal(connection.calls.length, 1)
})

/* -------------------------------------------------------------------------- *
 * GET /sources
 * -------------------------------------------------------------------------- */

test('GET /sources lists the registered sources', async () => {
  const { api, call } = createFixture()

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  assert.equal(response.status, 200)
  const body = response.json()
  assert.equal(body.ok, true)
  assert.ok(Array.isArray(body.data))
  assert.deepEqual(
    body.data.map((entry) => entry.id),
    [MANUAL_SOURCE_ID, LOOPBACK_SOURCE_ID],
  )
  assert.equal(body.data[0].enabled, true)
})

test('GET /sources refuses an unadmitted request before touching the registry', async () => {
  const { api, call, sources } = createFixture({ connection: fakeConnection({ admit: { rejection: 401 } }) })

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  assert.equal(response.status, 401)
  assert.equal(sources.listSourceInfo().length, 2)
})

/* -------------------------------------------------------------------------- *
 * POST /sources/:id/toggle
 * -------------------------------------------------------------------------- */

test('POST /sources/:id/toggle switches a source off and on', async () => {
  const { api, call } = createFixture()

  const off = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources/${MANUAL_SOURCE_ID}/toggle`, { body: { enabled: false } }),
  )
  assert.equal(off.status, 200)
  assert.deepEqual(off.json().data, { id: MANUAL_SOURCE_ID, enabled: false })

  const on = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources/${MANUAL_SOURCE_ID}/toggle`, { body: { enabled: true } }),
  )
  assert.deepEqual(on.json().data, { id: MANUAL_SOURCE_ID, enabled: true })
})

test('POST /sources/:id/toggle refuses a body that is not a boolean', async () => {
  const { api, call } = createFixture()

  const response = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources/${MANUAL_SOURCE_ID}/toggle`, { body: { enabled: 'yes' } }),
  )

  assert.equal(response.status, 400)
  assert.equal(response.json().error.code, 'invalid_request')
})

test('POST /sources/:id/toggle answers 404 for an unknown source', async () => {
  const { api, call } = createFixture()

  const response = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources/no-such-source/toggle`, { body: { enabled: false } }),
  )

  assert.equal(response.status, 404)
  assert.equal(response.json().error.code, 'not_found')
})

/* -------------------------------------------------------------------------- *
 * GET /workflows
 * -------------------------------------------------------------------------- */

test('GET /workflows renders the loaded flow specs', async () => {
  const { api, call } = createFixture()

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/workflows`))

  assert.equal(response.status, 200)
  const body = response.json()
  assert.equal(body.ok, true)
  assert.equal(body.data.length, 1)

  const workflow = body.data[0]
  assert.equal(workflow.name, 'review-loop')
  assert.equal(workflow.entry, 'review')
  assert.equal(workflow.origin, 'system')
  assert.equal(workflow.enabled, true)
  assert.equal(workflow.error, undefined)

  assert.equal(workflow.steps.length, 2)
  const review = workflow.steps.find((step) => step.name === 'review')
  assert.equal(review.on_pass, 'fix')
  assert.deepEqual(review.on_failKeys, ['product', 'test'])
  assert.deepEqual(review.on_fail, { product:'fix', test:'done' })
  assert.equal(review.max_runs, 2)
  assert.equal(review.once, false)
  assert.equal(review.timeout, '30m')
  assert.equal(review.agent_preset, 'standard')
  assert.equal(review.permission_preset, 'read-only')

  const fix = workflow.steps.find((step) => step.name === 'fix')
  assert.deepEqual(fix.on_failKeys, [])
  assert.equal(fix.on_fail, 'done')
})

test('GET /workflows never carries the prompt of a step', async () => {
  const { api, call } = createFixture()

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/workflows`))

  assert.equal(response.body.includes('review body'), false)
  assert.equal(response.body.includes('fix body'), false)
})

test('GET /workflows reports a flow that failed to load', async () => {
  const { api, call } = createFixture({
    flows: { flows: new Map(), errors: [{ flow: 'broken', message: 'entry does not exist' }] },
  })

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/workflows`))

  const body = response.json()
  assert.equal(body.data.length, 1)
  assert.equal(body.data[0].name, 'broken')
  assert.equal(body.data[0].enabled, false)
  assert.equal(body.data[0].error, 'entry does not exist')
})

/* -------------------------------------------------------------------------- *
 * GET /flows
 * -------------------------------------------------------------------------- */

test('GET /flows maps the ledger records onto the panel view', async () => {
  const executor = fakeExecutor({
    flowRecords: [
      {
        id: 'flow-7',
        subject: { kind: 'ticket', id: 'T-7' },
        workflow: 'review-loop',
        status: 'running',
        currentStep: 'review',
        round: 2,
        updatedAt: 1_700_000_000_000,
        sessionId: 'session-7',
        steps: { review: { runs: 1 } },
      },
    ],
  })
  const { api, call } = createFixture({ executor })

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/flows`))

  const body = response.json()
  assert.equal(body.ok, true)
  assert.equal(body.data.length, 1)
  assert.deepEqual(body.data[0], {
    id: 'flow-7',
    subject: { kind: 'ticket', id: 'T-7' },
    workflow: 'review-loop',
    status: 'running',
    currentStep: 'review',
    round: 2,
    updatedAt: 1_700_000_000_000,
    sessionId: 'session-7',
    steps: { review: { runs: 1 } },
    attachmentPaths: [],
    retryTarget: null,
    attempts: null,
  })
})

test('GET /flows falls back to the store when the executor hides the records', async () => {
  const executor = fakeExecutor()
  delete executor.getFlowRecords
  const store = {
    state: {
      flows: {
        'flow-3': {
          id: 'flow-3',
          subject: { kind: 'ticket', id: 'T-3' },
          workflow: 'review-loop',
          status: 'done',
          currentStep: 'fix',
          round: 1,
          updatedAt: 1_700_000_000_000,
          steps: {},
        },
      },
    },
  }
  const { api, call } = createFixture({ executor, store })

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/flows`))

  const body = response.json()
  assert.equal(body.data.length, 1)
  assert.equal(body.data[0].id, 'flow-3')
  assert.equal(body.data[0].status, 'done')
})

/**
 * The flow record of a running flow: the ledger never carries `sessionId`.
 *
 * @param {object} [overrides] - the fields to replace
 * @returns {object} the flow record
 */
function runningFlowRecord(overrides = {}) {
  return {
    id: 'flow-7',
    subject: { kind: 'ticket', id: 'T-7' },
    workflow: 'review-loop',
    status: 'running',
    currentStep: 'review',
    round: 2,
    updatedAt: 1_700_000_000_000,
    steps: { review: { runs: 1 } },
    ...overrides,
  }
}

/**
 * Build the fixture of the GET /flows session-binding tests.
 *
 * @param {object} pendingRuns - the ledger's pending runs
 * @param {object} [recordOverrides] - the fields to replace on the flow record
 * @returns {object} the fixture with the flow executor
 */
function flowsWithRuns(pendingRuns, recordOverrides = {}) {
  const executor = fakeExecutor({ flowRecords: [runningFlowRecord(recordOverrides)] })
  return { ...createFixture({ executor, store: { state: { flows: {}, pendingRuns } } }), executor }
}

test('GET /flows carries the session of the current round pending run', async () => {
  const { api, call } = flowsWithRuns({
    'fb-aaaaaaaaaaaaaaaa': {
      flowId: 'flow-7',
      step: 'review',
      round: 1,
      sessionId: 'session-old',
    },
    'fb-bbbbbbbbbbbbbbbb': {
      flowId: 'flow-7',
      step: 'review',
      round: 2,
      sessionId: null,
      startedAt: 1_700_000_000_000,
    },
    'fb-cccccccccccccccc': {
      flowId: 'flow-7',
      step: 'review',
      round: 2,
      sessionId: 'session-2',
      startedAt: 1_700_000_000_001,
    },
    'fb-dddddddddddddddd': {
      flowId: 'flow-8',
      step: 'review',
      round: 2,
      sessionId: 'session-other-flow',
    },
  })

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/flows`))

  const body = response.json()
  assert.equal(body.ok, true)
  assert.equal(body.data.length, 1)
  assert.equal(body.data[0].sessionId, 'session-2')
  assert.deepEqual(body.data[0], {
    ...runningFlowRecord(),
    sessionId: 'session-2',
    attachmentPaths: [],
    retryTarget: null,
    attempts: null,
  })
})

test('GET /flows omits the session when the current round run has none yet', async () => {
  const { api, call } = flowsWithRuns({
    'fb-aaaaaaaaaaaaaaaa': {
      flowId: 'flow-7',
      step: 'review',
      round: 1,
      sessionId: 'session-old',
    },
    'fb-bbbbbbbbbbbbbbbb': {
      flowId: 'flow-7',
      step: 'review',
      round: 2,
      sessionId: null,
      startedAt: 1_700_000_000_000,
    },
  })

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/flows`))

  const body = response.json()
  assert.equal(body.data.length, 1)
  assert.equal(body.data[0].sessionId, undefined)
  assert.equal(Object.hasOwn(body.data[0], 'sessionId'), false)
  assert.equal(response.body.includes('session-old'), false)
})

test('GET /flows ignores the session of a superseded old round', async () => {
  const { api, call } = flowsWithRuns({
    'fb-aaaaaaaaaaaaaaaa': {
      flowId: 'flow-7',
      step: 'review',
      round: 1,
      sessionId: 'session-old',
      superseded: true,
      supersededAtRound: 2,
    },
    'fb-bbbbbbbbbbbbbbbb': {
      flowId: 'flow-7',
      step: 'review',
      round: 2,
      sessionId: null,
      startedAt: 1_700_000_000_001,
    },
  })

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/flows`))

  const body = response.json()
  assert.equal(body.data.length, 1)
  assert.equal(body.data[0].sessionId, undefined)
  assert.equal(Object.hasOwn(body.data[0], 'sessionId'), false)
  assert.equal(response.body.includes('session-old'), false)
})

/* -------------------------------------------------------------------------- *
 * POST /flows/:id/retry
 * -------------------------------------------------------------------------- */

test('POST /flows/:id/retry answers 200 with the new round', async () => {
  const { api, call } = createFixture()

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/flows/flow-9/retry`))

  assert.equal(response.status, 200)
  const body = response.json()
  assert.equal(body.ok, true)
  assert.equal(body.data.flowId, 'flow-9')
  assert.equal(body.data.step, 'review')
  assert.equal(body.data.round, 2)
  assert.equal(body.data.runToken, 'fb-0123456789abcdef')
})

test('POST /flows/:id/retry reaches the executor and opens no new flow', async () => {
  const executor = fakeExecutor()
  const { api, call } = createFixture({ executor })

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/flows/flow-9/retry`))

  assert.equal(response.status, 200)
  assert.deepEqual(executor.retries, ['flow-9'])
  assert.equal(executor.events.length, 0)
})

test('POST /flows/:id/retry answers 404 for an unknown flow', async () => {
  const executor = fakeExecutor({
    retryOutcome: { ok: false, code: 'unknown_flow', detail: 'no flow carries the id "flow-9"' },
  })
  const { api, call } = createFixture({ executor })

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/flows/flow-9/retry`))

  assert.equal(response.status, 404)
  const body = response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'unknown_flow')
})

test('POST /flows/:id/retry answers 409 with flow_busy', async () => {
  const executor = fakeExecutor({
    retryOutcome: { ok: false, code: 'flow_busy', detail: 'flow "flow-9" is still running' },
  })
  const { api, call } = createFixture({ executor })

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/flows/flow-9/retry`))

  assert.equal(response.status, 409)
  const body = response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'flow_busy')
})

test('POST /flows/:id/retry answers 409 with flow_not_retryable', async () => {
  const executor = fakeExecutor({
    retryOutcome: { ok: false, code: 'flow_not_retryable', detail: 'flow "flow-9" is done' },
  })
  const { api, call } = createFixture({ executor })

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/flows/flow-9/retry`))

  assert.equal(response.status, 409)
  const body = response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'flow_not_retryable')
})

test('POST /flows/:id/retry refuses a request the connection does not admit', async () => {
  const executor = fakeExecutor()
  const { api, call } = createFixture({
    executor,
    connection: fakeConnection({ admit: { rejection: 401 } }),
  })

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/flows/flow-9/retry`))

  assert.equal(response.status, 401)
  assert.equal(response.json().error.code, 'unauthorized')
  assert.equal(executor.retries.length, 0)
})

test('POST /flows/:id/retry refuses an untrusted origin with 403', async () => {
  const executor = fakeExecutor()
  const { api, call } = createFixture({
    executor,
    connection: fakeConnection({ admit: { rejection: 403 } }),
  })

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/flows/flow-9/retry`))

  assert.equal(response.status, 403)
  assert.equal(response.json().error.code, 'forbidden')
  assert.equal(executor.retries.length, 0)
})

test('POST /flows/:id/retry refuses a caller that is not the owner', async () => {
  const executor = fakeExecutor()
  const { api, call } = createFixture({
    executor,
    connection: fakeConnection({ admit: { peer: { principal: { kind: 'share-viewer' } } } }),
  })

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/flows/flow-9/retry`))

  assert.equal(response.status, 403)
  assert.equal(response.json().error.code, 'forbidden')
  // The executor was never asked: an agent may not retry a flow.
  assert.equal(executor.retries.length, 0)
})

test('POST /flows/:id/retry refuses an admitted request with no owner', async () => {
  const executor = fakeExecutor()
  const { api, call } = createFixture({
    executor,
    connection: fakeConnection({ admit: { peer: {} } }),
  })

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/flows/flow-9/retry`))

  assert.equal(response.status, 403)
  assert.equal(executor.retries.length, 0)
})

test('POST /flows/:id/retry answers 501 when the executor carries no retryFlow', async () => {
  const executor = fakeExecutor()
  delete executor.retryFlow
  const { api, call } = createFixture({ executor })

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/flows/flow-9/retry`))

  assert.equal(response.status, 501)
  assert.equal(response.json().error.code, 'not_implemented')
})

test('POST /flows/:id/retry answers 500 when the executor throws', async () => {
  const executor = fakeExecutor()
  executor.retryFlow = async () => {
    throw new Error('the ledger is broken')
  }
  const { api, call } = createFixture({ executor })

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/flows/flow-9/retry`))

  assert.equal(response.status, 500)
  assert.equal(response.json().error.code, 'internal_error')
})

test('the retry endpoint accepts POST only', async () => {
  const { api, call } = createFixture()

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/flows/flow-9/retry`))

  assert.equal(response.status, 405)
  assert.equal(response.headers.allow, 'POST')
})

/* -------------------------------------------------------------------------- *
 * GET /events
 * -------------------------------------------------------------------------- */

test('GET /events returns the tail of the audit trail', async () => {
  const audit = fakeAudit([
    { event: 'flow.started', flowId: 'flow-1', ts: 1 },
    { event: 'flow.step_started', flowId: 'flow-1', ts: 2 },
    { event: 'flow.done', flowId: 'flow-2', ts: 3 },
  ])
  const { api, call } = createFixture({ audit })

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/events?limit=2`))

  const body = response.json()
  assert.equal(body.ok, true)
  assert.equal(body.data.length, 2)
  assert.deepEqual(
    body.data.map((record) => record.event),
    ['flow.step_started', 'flow.done'],
  )
})

test('GET /events filters by flowId', async () => {
  const audit = fakeAudit([
    { event: 'flow.started', flowId: 'flow-1', ts: 1 },
    { event: 'flow.done', flowId: 'flow-2', ts: 2 },
    { event: 'flow.advanced', flowId: 'flow-1', ts: 3 },
  ])
  const { api, call } = createFixture({ audit })

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/events?flowId=flow-1`))

  const body = response.json()
  assert.equal(body.data.length, 2)
  assert.deepEqual(
    body.data.map((record) => record.flowId),
    ['flow-1', 'flow-1'],
  )
})

test('GET /events falls back to the default limit for a nonsense limit', async () => {
  const audit = fakeAudit([{ event: 'flow.started', flowId: 'flow-1', ts: 1 }])
  const { api, call } = createFixture({ audit })

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/events?limit=abc`))

  assert.equal(response.status, 200)
  assert.equal(response.json().data.length, 1)
})

/* -------------------------------------------------------------------------- *
 * P9-K1: bounded views and output scrubbing
 * -------------------------------------------------------------------------- */

test('toWorkflowView exposes the step-level retry fields', () => {
  const view = toWorkflowView({
    name: 'retry-loop',
    entry: 'build',
    steps: {
      build: { on_pass: 'verify' },
      verify: { on_pass: 'done', retryTarget: 'build', attempts: 2 },
    },
  })
  assert.equal(view.steps[1].retryTarget, 'build')
  assert.equal(view.steps[1].attempts, 2)
  assert.equal(view.steps[0].retryTarget, null)
  assert.equal(view.steps[0].attempts, null)
})

test('toFlowView exposes attachmentPaths, retryTarget and attempts', () => {
  const view = toFlowView({
    id: 'flow-9',
    status: 'running',
    currentStep: 'verify',
    round: 2,
    attachmentPaths: ['/tmp/evidence/run.png'],
    retryTarget: 'build',
    attempts: 2,
  })
  assert.deepEqual(view.attachmentPaths, ['/tmp/evidence/run.png'])
  assert.equal(view.retryTarget, 'build')
  assert.equal(view.attempts, 2)

  const bare = toFlowView({ id: 'flow-8' })
  assert.deepEqual(bare.attachmentPaths, [])
  assert.equal(bare.retryTarget, null)
  assert.equal(bare.attempts, null)
})

test('toFlowView passes a readable title through to the panel', () => {
  const title='项目发布门禁执行回执接入纯模块 / 需求澄清'
  const view=toFlowView({id:'flow-title',title,subject:{kind:'company-owned',id:'dev-title-hash'},status:'running'})
  assert.equal(view.title,title)
  assert.equal(view.subject.id,'dev-title-hash')
  for(const bad of [undefined,null,'',42])assert.equal(Object.hasOwn(toFlowView({id:'flow-bare',title:bad}),'title'),false)
})

test('GET /events carries the P9 fields and scrubs credential-shaped values', async () => {
  const name = 'FLOWBOARD_TEST_SECRET_KEY'
  const value = 'flowboard-probe-secret-value-123456'
  const previous = process.env[name]
  process.env[name] = value
  try {
    assert.ok(auditSecretValues().includes(value))
    const audit = fakeAudit([
      {
        event: 'flow.step_reported',
        flowId: 'flow-1',
        step: 'verify',
        attachmentPaths: ['/tmp/evidence/run.png'],
        retryTarget: 'build',
        attempts: 2,
        detail: `mentioned ${value}`,
      },
    ])
    const { api, call } = createFixture({ audit })
    const response = await call(api, fakeRequest('GET', `${API_PREFIX}/events`))
    assert.equal(response.status, 200)
    const record = response.json().data[0]
    assert.deepEqual(record.attachmentPaths, ['/tmp/evidence/run.png'])
    assert.equal(record.retryTarget, 'build')
    assert.equal(record.attempts, 2)
    assert.ok(!JSON.stringify(record).includes(value))
    assert.ok(JSON.stringify(record).includes('[redacted]'))
  } finally {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  }
})

test('scrubSecretValues keeps the event envelope shape when a value is scrubbed', () => {
  const value = 'flowboard-probe-secret-value-123456'
  const scrubbed = scrubSecretValues({ ok: true, data: { detail: `saw ${value}` } }, [value])
  assert.equal(scrubbed.ok, true)
  assert.equal(scrubbed.data.detail, 'saw [redacted]')
})

/* -------------------------------------------------------------------------- *
 * POST /trigger
 * -------------------------------------------------------------------------- */

test('POST /trigger goes through the manual source and reaches the executor', async () => {
  const { api, call, executor } = createFixture()

  const response = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/trigger`, {
      body: {
        subjectKind: 'ticket',
        subjectId: 'T-42',
        title: 'please review',
        prompt: 'look at this change',
        workflow: 'review-loop',
        workspacePath: '/tmp/flowboard-workspace',
      },
    }),
  )

  assert.equal(response.status, 200)
  const body = response.json()
  assert.equal(body.ok, true)

  // The manual source normalized the event.
  assert.equal(executor.events.length, 1)
  const event = executor.events[0]
  assert.equal(event.source, MANUAL_SOURCE_ID)
  assert.equal(event.kind, MANUAL_SOURCE_ID)
  assert.deepEqual(event.subject, { kind: 'ticket', id: 'T-42' })
  assert.equal(event.title, 'please review')
  assert.equal(event.prompt, 'look at this change')
  assert.equal(event.workflow, 'review-loop')
  assert.equal(event.workspacePath, '/tmp/flowboard-workspace')
  assert.equal(typeof event.deliveryId, 'string')

  // The answer carries the outcome but never the run token.
  assert.equal(body.data.outcome.status, 'started')
  assert.equal(body.data.outcome.runToken, undefined)
  assert.equal(response.body.includes('fb-0123456789abcdef'), false)
})

test('POST /trigger refuses a body that misses the required fields', async () => {
  const { api, call, executor } = createFixture()

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/trigger`, { body: { subjectId: 'T-1' } }))

  assert.equal(response.status, 400)
  assert.equal(response.json().error.code, 'invalid_request')
  assert.equal(executor.events.length, 0)
})

test('POST /trigger refuses a body that is not JSON', async () => {
  const { api, call } = createFixture()

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/trigger`, { rawBody: 'not json' }))

  assert.equal(response.status, 400)
  assert.equal(response.json().error.code, 'invalid_request')
})

/* -------------------------------------------------------------------------- *
 * POST /flowboard/ingest
 * -------------------------------------------------------------------------- */

test('POST /flowboard/ingest accepts a fenced request with 202', async () => {
  const { ingest, call, executor } = createFixture()

  const response = await call(
    ingest,
    fakeRequest('POST', INGEST_PATH, {
      headers: { 'x-flowboard-token': 'ingest-secret-token' },
      body: {
        deliveryId: 'delivery-1',
        subject: { kind: 'ticket', id: 'T-1' },
        title: 'a review request',
        prompt: 'please review',
        workspacePath: '/tmp/flowboard-workspace',
      },
    }),
  )

  assert.equal(response.status, 202)
  const body = response.json()
  assert.equal(body.ok, true)
  assert.equal(body.data.accepted, true)
  assert.equal(executor.events.length, 1)
  assert.equal(executor.events[0].source, LOOPBACK_SOURCE_ID)
})

test('POST /flowboard/ingest refuses a request that does not come from this machine', async () => {
  const { ingest, call, executor } = createFixture()

  const response = await call(
    ingest,
    fakeRequest('POST', INGEST_PATH, {
      remoteAddress: '10.1.2.3',
      headers: { 'x-flowboard-token': 'ingest-secret-token' },
      body: { deliveryId: 'delivery-1', subject: { kind: 'ticket', id: 'T-1' }, title: 't', prompt: 'p', workspacePath: '/tmp' },
    }),
  )

  assert.equal(response.status, 403)
  assert.equal(response.json().error.code, 'forbidden')
  assert.equal(executor.events.length, 0)
})

test('POST /flowboard/ingest refuses a wrong token with 401', async () => {
  const { ingest, call, executor } = createFixture()

  const response = await call(
    ingest,
    fakeRequest('POST', INGEST_PATH, {
      headers: { 'x-flowboard-token': 'wrong-token' },
      body: { deliveryId: 'delivery-1', subject: { kind: 'ticket', id: 'T-1' }, title: 't', prompt: 'p', workspacePath: '/tmp' },
    }),
  )

  assert.equal(response.status, 401)
  assert.equal(response.json().error.code, 'unauthorized')
  assert.equal(executor.events.length, 0)
})

test('POST /flowboard/ingest refuses a request without a token', async () => {
  const { ingest, call } = createFixture()

  const response = await call(
    ingest,
    fakeRequest('POST', INGEST_PATH, {
      body: { deliveryId: 'delivery-1', subject: { kind: 'ticket', id: 'T-1' }, title: 't', prompt: 'p', workspacePath: '/tmp' },
    }),
  )

  assert.equal(response.status, 401)
})

test('POST /flowboard/ingest refuses an illegal body with 400', async () => {
  const { ingest, call, executor } = createFixture()

  const response = await call(
    ingest,
    fakeRequest('POST', INGEST_PATH, {
      headers: { 'x-flowboard-token': 'ingest-secret-token' },
      body: { deliveryId: 'delivery-1' },
    }),
  )

  assert.equal(response.status, 400)
  assert.equal(response.json().error.code, 'invalid_request')
  assert.equal(executor.events.length, 0)
})

test('POST /flowboard/ingest is not fenced by the panel admission', async () => {
  // The ingress is anonymous: the panel connection must not decide it.
  const { ingest, call } = createFixture({ connection: fakeConnection({ admit: { rejection: 401 } }) })

  const response = await call(
    ingest,
    fakeRequest('POST', INGEST_PATH, {
      headers: { 'x-flowboard-token': 'ingest-secret-token' },
      body: { deliveryId: 'delivery-1', subject: { kind: 'ticket', id: 'T-1' }, title: 't', prompt: 'p', workspacePath: '/tmp' },
    }),
  )

  assert.equal(response.status, 202)
})

/* -------------------------------------------------------------------------- *
 * Secrets
 * -------------------------------------------------------------------------- */

test('no response ever carries the ingest token', async () => {
  const token = 'ingest-secret-token'
  const { api, ingest, call } = createFixture({ ingestToken: token })

  const responses = [
    await call(api, fakeRequest('GET', `${API_PREFIX}/sources`)),
    await call(api, fakeRequest('GET', `${API_PREFIX}/workflows`)),
    await call(api, fakeRequest('GET', `${API_PREFIX}/flows`)),
    await call(api, fakeRequest('GET', `${API_PREFIX}/events`)),
    await call(api, fakeRequest('POST', `${API_PREFIX}/trigger`, { body: { subjectKind: 't', subjectId: 'T-1', title: 'x', prompt: 'y', workspacePath: '/tmp' } })),
    await call(api, fakeRequest('POST', `${API_PREFIX}/sources/${MANUAL_SOURCE_ID}/toggle`, { body: { enabled: false } })),
    await call(api, fakeRequest('POST', `${API_PREFIX}/flows/flow-1/retry`)),
    await call(ingest, fakeRequest('POST', INGEST_PATH, { headers: { 'x-flowboard-token': token }, body: { deliveryId: 'd-1', subject: { kind: 't', id: 'T-1' }, title: 'x', prompt: 'y', workspacePath: '/tmp' } })),
    await call(ingest, fakeRequest('POST', INGEST_PATH, { headers: { 'x-flowboard-token': 'wrong' }, body: { deliveryId: 'd-1', subject: { kind: 't', id: 'T-1' }, title: 'x', prompt: 'y', workspacePath: '/tmp' } })),
  ]

  for (const response of responses) {
    assert.equal(response.body.includes(token), false)
  }
})

test('the audit trail and the logger never carry the ingest token', async () => {
  const token = 'ingest-secret-token'
  const audit = fakeAudit()
  const logger = fakeLogger()
  const { ingest, call } = createFixture({ ingestToken: token, audit, logger })

  await call(
    ingest,
    fakeRequest('POST', INGEST_PATH, {
      headers: { 'x-flowboard-token': token },
      body: { deliveryId: 'd-1', subject: { kind: 't', id: 'T-1' }, title: 'x', prompt: 'y', workspacePath: '/tmp' },
    }),
  )
  await call(
    ingest,
    fakeRequest('POST', INGEST_PATH, {
      headers: { 'x-flowboard-token': 'wrong-token' },
      body: { deliveryId: 'd-1', subject: { kind: 't', id: 'T-1' }, title: 'x', prompt: 'y', workspacePath: '/tmp' },
    }),
  )

  assert.equal(JSON.stringify(audit.lines).includes(token), false)
  assert.equal(logger.warnings.join('\n').includes(token), false)
})

/* -------------------------------------------------------------------------- *
 * Method and shape
 * -------------------------------------------------------------------------- */

test('an unknown endpoint under the prefix answers 404', async () => {
  const { api, call } = createFixture()

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/nope`))

  assert.equal(response.status, 404)
  assert.equal(response.json().error.code, 'not_found')
})

test('the wrong method answers 405 with an Allow header', async () => {
  const { api, call } = createFixture()

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources`, { body: {} }))

  assert.equal(response.status, 405)
  assert.equal(response.headers.allow, 'GET')
})

test('the ingress refuses a method other than POST', async () => {
  const { ingest, call } = createFixture()

  const response = await call(ingest, fakeRequest('GET', INGEST_PATH))

  assert.equal(response.status, 405)
  assert.equal(response.headers.allow, 'POST')
})

/* -------------------------------------------------------------------------- *
 * The source management endpoints (P2-1)
 * -------------------------------------------------------------------------- */

/**
 * Build a fixture over a temporary sources configuration directory.
 *
 * @param {import('node:test').TestContext} t - the test context
 * @param {object} [options] - the overrides
 * @returns {object} the fixture, with a `dir` holding the configuration
 */
function createConfigFixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-flowboard-routes-'))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const fixture = createFixture({ ...options, sourcesConfigDir: dir })
  return { ...fixture, dir }
}

/**
 * Write a sources configuration file by hand.
 *
 * @param {string} dir - the configuration directory
 * @param {unknown} content - the file content
 * @returns {void}
 */
function writeConfig(dir, content) {
  fs.writeFileSync(path.join(dir, 'sources.json'), content)
}

/**
 * A complete, valid `http-poll` definition.
 *
 * The adapter requires a `subjectKind` and a `workspacePath`; a definition
 * without them is refused by the adapter's normalizer.
 *
 * @type {object}
 */
const VALID_POLL = {
  id: 'src-1',
  kind: 'http-poll',
  label: 'Build',
  enabled: true,
  url: 'http://example.com/',
  subjectKind: 'ticket',
  workspacePath: '/tmp/flowboard-workspace',
}

test('GET /sources reads the configuration when there is one', async (t) => {
  const { api, call, dir } = createConfigFixture(t)

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  assert.equal(response.status, 200)
  const body = response.json()
  assert.equal(body.ok, true)
  assert.deepEqual(
    body.data.map((entry) => entry.id),
    [MANUAL_SOURCE_ID, LOOPBACK_SOURCE_ID],
  )
  assert.equal(body.data[0].kind, 'manual')
  assert.equal(body.data[0].enabled, true)
  assert.equal(dir !== '', true)
})

test('GET /sources shows a source the user added to the file', async (t) => {
  const { api, call, dir } = createConfigFixture(t)
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [
        {
          id: 'src-1',
          kind: 'http-poll',
          label: 'Build server',
          enabled: true,
          url: 'http://example.com/hooks',
          intervalMs: 30000,
          subjectKind: 'ticket',
          workspacePath: '/tmp/flowboard-workspace',
        },
      ],
    }),
  )

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  const body = response.json()
  const source = body.data.find((entry) => entry.id === 'src-1')
  assert.ok(source !== undefined)
  assert.equal(source.kind, 'http-poll')
  assert.equal(source.label, 'Build server')
  assert.equal(source.error, undefined)
})

test('GET /sources carries the reason a source is broken', async (t) => {
  const { api, call, dir } = createConfigFixture(t)
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [{ id: 'src-1', kind: 'http-poll', label: 'Broken', enabled: true, url: 'http://example.com/', retries: 3 }],
    }),
  )

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  const source = response.json().data.find((entry) => entry.id === 'src-1')
  assert.ok(source !== undefined)
  assert.equal(source.enabled, false)
  assert.match(source.error, /retries/)
})

test('GET /sources keeps the panel usable when the file is corrupt', async (t) => {
  const { api, call, dir } = createConfigFixture(t)
  writeConfig(dir, '{ this is not json')

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  assert.equal(response.status, 200)
  const body = response.json()
  assert.equal(body.ok, true)
  assert.deepEqual(
    body.data.map((entry) => entry.id),
    [MANUAL_SOURCE_ID, LOOPBACK_SOURCE_ID],
  )
})

test('POST /sources creates a source and writes it to the file', async (t) => {
  const { api, call, dir } = createConfigFixture(t)

  const response = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources`, {
      body: {
        id: 'src-1',
        kind: 'http-poll',
        label: 'Build server',
        url: 'http://example.com/hooks',
        intervalMs: 30000,
        subjectKind: 'ticket',
        workspacePath: '/tmp/flowboard-workspace',
      },
    }),
  )

  assert.equal(response.status, 201)
  assert.equal(response.json().data.id, 'src-1')

  const raw = fs.readFileSync(path.join(dir, 'sources.json'), 'utf8')
  assert.ok(raw.includes('src-1'))
  assert.equal(JSON.parse(raw).version, 1)
})

test('POST /sources refuses a definition with an unknown field', async (t) => {
  const { api, call, dir } = createConfigFixture(t)

  const response = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources`, {
      body: { id: 'src-1', kind: 'http-poll', url: 'http://example.com/', retries: 3 },
    }),
  )

  assert.equal(response.status, 400)
  assert.equal(response.json().error.code, 'invalid_request')
  assert.match(response.json().error.message, /retries/)
  // Nothing was written.
  assert.equal(fs.existsSync(path.join(dir, 'sources.json')), false)
})

test('POST /sources refuses a definition that holds a literal secret', async (t) => {
  const { api, call, dir } = createConfigFixture(t)

  const response = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources`, {
      body: { id: 'src-1', kind: 'http-poll', url: 'http://example.com/', token: 'super-secret-value' },
    }),
  )

  assert.equal(response.status, 400)
  assert.match(response.json().error.message, /literal secret/)
  // The refusal never echoes the value it refused.
  assert.equal(response.body.includes('super-secret-value'), false)
  assert.equal(fs.existsSync(path.join(dir, 'sources.json')), false)
})

test('POST /sources refuses a body that is not JSON', async (t) => {
  const { api, call } = createConfigFixture(t)

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources`, { rawBody: 'not json' }))

  assert.equal(response.status, 400)
  assert.equal(response.json().error.code, 'invalid_request')
})

test('POST /sources refuses an unadmitted request', async (t) => {
  const { api, call } = createConfigFixture(t, { connection: fakeConnection({ admit: { rejection: 401 } }) })

  const response = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources`, {
      body: { id: 'src-1', kind: 'http-poll', url: 'http://example.com/' },
    }),
  )

  assert.equal(response.status, 401)
  assert.equal(response.json().error.code, 'unauthorized')
})

test('POST /sources answers 503 when no admission service is reachable', async (t) => {
  const { api, call } = createConfigFixture(t, { connection: {} })

  const response = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources`, {
      body: { id: 'src-1', kind: 'http-poll', url: 'http://example.com/' },
    }),
  )

  assert.equal(response.status, 503)
  assert.equal(response.json().error.code, 'authentication_unavailable')
})

test('POST /sources/:id/update changes a user source', async (t) => {
  const { api, call, dir } = createConfigFixture(t)
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [VALID_POLL],
    }),
  )

  const response = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources/src-1/update`, { body: { label: 'Renamed' } }),
  )

  assert.equal(response.status, 200)
  assert.equal(response.json().data.label, 'Renamed')

  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'sources.json'), 'utf8'))
  const source = stored.sources.find((entry) => entry.id === 'src-1')
  assert.equal(source.label, 'Renamed')
  // The untouched fields survive the update.
  assert.equal(source.url, 'http://example.com/')
})

test('POST /sources/:id/update changes the label of a built-in source', async (t) => {
  const { api, call, dir } = createConfigFixture(t)

  const response = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources/${MANUAL_SOURCE_ID}/update`, { body: { label: 'Trigger' } }),
  )

  assert.equal(response.status, 200)
  assert.equal(response.json().data.label, 'Trigger')

  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'sources.json'), 'utf8'))
  const source = stored.sources.find((entry) => entry.id === MANUAL_SOURCE_ID)
  assert.equal(source.label, 'Trigger')
  assert.equal(source.kind, 'manual')
})

test('POST /sources/:id/update refuses to change the id of a built-in source', async (t) => {
  const { api, call } = createConfigFixture(t)

  const response = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources/${MANUAL_SOURCE_ID}/update`, { body: { id: 'manual-2' } }),
  )

  assert.equal(response.status, 400)
  assert.match(response.json().error.message, /id/)
})

test('POST /sources/:id/update refuses to change the kind of a source', async (t) => {
  const { api, call, dir } = createConfigFixture(t)
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [VALID_POLL],
    }),
  )

  const response = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources/src-1/update`, { body: { kind: 'fs-watch' } }),
  )

  assert.equal(response.status, 400)
  assert.match(response.json().error.message, /kind/)
})

test('POST /sources/:id/update answers 404 for an unknown source', async (t) => {
  const { api, call } = createConfigFixture(t)

  const response = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources/no-such-source/update`, { body: { label: 'x' } }),
  )

  assert.equal(response.status, 404)
  assert.equal(response.json().error.code, 'not_found')
})

test('POST /sources/:id/toggle writes the new state to the file', async (t) => {
  const { api, call, dir } = createConfigFixture(t)

  const response = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources/${MANUAL_SOURCE_ID}/toggle`, { body: { enabled: false } }),
  )

  assert.equal(response.status, 200)
  assert.deepEqual(response.json().data, { id: MANUAL_SOURCE_ID, enabled: false })

  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'sources.json'), 'utf8'))
  const source = stored.sources.find((entry) => entry.id === MANUAL_SOURCE_ID)
  assert.equal(source.enabled, false)
})

test('POST /sources/:id/remove removes a user source', async (t) => {
  const { api, call, dir } = createConfigFixture(t)
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [VALID_POLL],
    }),
  )

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/remove`))

  assert.equal(response.status, 200)
  assert.deepEqual(response.json().data, { id: 'src-1', removed: true })

  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'sources.json'), 'utf8'))
  assert.equal(stored.sources.some((entry) => entry.id === 'src-1'), false)
  // The built-in sources survive the removal.
  assert.equal(stored.sources.some((entry) => entry.id === MANUAL_SOURCE_ID), true)
})

test('POST /sources/:id/remove refuses to remove a built-in source with 409', async (t) => {
  const { api, call } = createConfigFixture(t)

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/${MANUAL_SOURCE_ID}/remove`))

  assert.equal(response.status, 409)
  assert.equal(response.json().error.code, 'conflict')
})

test('POST /sources/:id/remove answers 404 for an unknown source', async (t) => {
  const { api, call } = createConfigFixture(t)

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/no-such-source/remove`))

  assert.equal(response.status, 404)
  assert.equal(response.json().error.code, 'not_found')
})

test('POST /sources/:id/test answers 501 when the probe is not in place', async (t) => {
  const { api, call, dir } = createConfigFixture(t)
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [VALID_POLL],
    }),
  )

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/test`))

  assert.equal(response.status, 501)
  assert.equal(response.json().error.code, 'not_implemented')
  assert.match(response.json().error.message, /http-poll/)
})

test('POST /sources/:id/test calls the injected probe and never opens a flow', async (t) => {
  const seen = []
  const { api, call, executor, dir } = createConfigFixture(t, {
    probeHttpPoll: async (source) => {
      seen.push(source)
      return { status: 200, preview: 'ok' }
    },
  })
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [VALID_POLL],
    }),
  )

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/test`))

  assert.equal(response.status, 200)
  assert.equal(response.json().data.ok, true)
  assert.equal(response.json().data.status, 200)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].id, 'src-1')
  // The probe is read-only: it opened no flow and no session.
  assert.equal(executor.events.length, 0)
})

test('POST /sources/:id/test redacts what the probe returned', async (t) => {
  const { api, call, dir } = createConfigFixture(t, {
    probeHttpPoll: async () => ({
      status: 200,
      preview: [{ ok: true }],
      headers: { authorization: 'Bearer super-secret-value' },
    }),
  })
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [VALID_POLL],
    }),
  )

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/test`))

  assert.equal(response.body.includes('super-secret-value'), false)
  // The answer shape is closed: the probe's own fields do not pass through.
  assert.equal(response.json().data.headers, undefined)
  // The preview entries are text, cut short to 500 characters.
  assert.deepEqual(response.json().data.preview, ['{\n  "ok": true\n}'])
})

test('POST /sources/:id/test reports a failing probe without throwing', async (t) => {
  const { api, call, dir } = createConfigFixture(t, {
    probeHttpPoll: async () => {
      throw new Error('the endpoint refused the connection')
    },
  })
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [VALID_POLL],
    }),
  )

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/test`))

  assert.equal(response.status, 200)
  assert.equal(response.json().data.ok, false)
  assert.match(response.json().data.error.message, /refused the connection/)
})

test('POST /sources/:id/test answers 404 for an unknown source', async (t) => {
  const { api, call } = createConfigFixture(t)

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/no-such-source/test`))

  assert.equal(response.status, 404)
  assert.equal(response.json().error.code, 'not_found')
})

/* -------------------------------------------------------------------------- *
 * The source view carries the redacted definition (R4)
 * -------------------------------------------------------------------------- */

test('GET /sources carries the definition the panel pre-fills its form with', async (t) => {
  const { api, call, dir } = createConfigFixture(t)
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [
        {
          ...VALID_POLL,
          url: 'https://example.com/hooks',
          intervalMs: 30000,
          tokenEnv: 'BUILD_TOKEN',
          tokenHeader: { name: 'x-api-token', env: 'BUILD_TOKEN' },
        },
      ],
    }),
  )

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  const source = response.json().data.find((entry) => entry.id === 'src-1')
  assert.ok(source !== undefined)
  assert.equal(source.definition.url, 'https://example.com/hooks')
  assert.equal(source.definition.subjectKind, 'ticket')
  assert.equal(source.definition.workspacePath, '/tmp/flowboard-workspace')
  assert.equal(source.definition.intervalMs, 30000)
  // The credential is a *name*, never a value.
  assert.equal(source.definition.tokenEnv, 'BUILD_TOKEN')
  assert.equal(source.definition.tokenHeader.env, 'BUILD_TOKEN')
})

test('GET /sources names the environment variable of the credential', async (t) => {
  const { api, call, dir } = createConfigFixture(t)
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [{ ...VALID_POLL, tokenEnv: 'BUILD_TOKEN' }],
    }),
  )

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  const source = response.json().data.find((entry) => entry.id === 'src-1')
  assert.equal(source.tokenEnvName, 'BUILD_TOKEN')
  assert.equal(source.tokenEnvConfigured, true)
})

test('GET /sources says that no environment variable is configured', async (t) => {
  const { api, call, dir } = createConfigFixture(t)
  writeConfig(dir, JSON.stringify({ version: 1, sources: [VALID_POLL] }))

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  const source = response.json().data.find((entry) => entry.id === 'src-1')
  assert.equal(source.tokenEnvName, undefined)
  assert.equal(source.tokenEnvConfigured, false)
})

test('GET /sources strips the credentials out of the url', async (t) => {
  const { api, call, dir } = createConfigFixture(t)
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [{ ...VALID_POLL, url: 'https://user:password@example.com/hooks' }],
    }),
  )

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  const source = response.json().data.find((entry) => entry.id === 'src-1')
  assert.equal(response.body.includes('password'), false)
  assert.equal(source.definition.url.includes('user'), false)
  assert.ok(source.definition.url.includes('example.com'))
})

test('GET /sources redacts a credential inside the headers', async (t) => {
  const { api, call, dir } = createConfigFixture(t)
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [{ ...VALID_POLL, headers: { 'x-tenant': 'acme', authorization: 'Bearer super-secret-value' } }],
    }),
  )

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  const source = response.json().data.find((entry) => entry.id === 'src-1')
  assert.equal(response.body.includes('super-secret-value'), false)
  assert.equal(source.definition.headers.authorization, '[redacted]')
  assert.equal(source.definition.headers['x-tenant'], 'acme')
})

test('GET /sources keeps the watch path and adds its relative form', async (t) => {
  const { api, call, dir } = createConfigFixture(t)
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [
        {
          id: 'src-2',
          kind: 'fs-watch',
          label: 'Watch',
          enabled: true,
          watch: '/tmp/flowboard-watch',
          workspacePath: '/tmp/flowboard-workspace',
        },
      ],
    }),
  )

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  const source = response.json().data.find((entry) => entry.id === 'src-2')
  assert.equal(source.definition.watch, '/tmp/flowboard-watch')
  assert.equal(typeof source.definition.watchRelative, 'string')
  assert.equal(source.definition.watchRelative.startsWith('/'), false)
})

test('the built-in sources carry only their label and their flag', async (t) => {
  const { api, call } = createConfigFixture(t)

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  const manual = response.json().data.find((entry) => entry.id === MANUAL_SOURCE_ID)
  assert.deepEqual(Object.keys(manual.definition).sort(), ['enabled', 'label'])
})

test('GET /sources scrubs the value of the referenced environment variable', async (t) => {
  const secret = 'super-secret-value-8f2c'
  process.env.FLOWBOARD_TEST_TOKEN = secret
  t.after(() => {
    delete process.env.FLOWBOARD_TEST_TOKEN
  })

  const { api, call, dir } = createConfigFixture(t)
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [
        {
          ...VALID_POLL,
          tokenEnv: 'FLOWBOARD_TEST_TOKEN',
          // The value is quoted somewhere the key-based redactor does not
          // recognize: the value-level fence has to catch it.
          label: `Build ${secret}`,
        },
      ],
    }),
  )

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))

  assert.equal(response.body.includes(secret), false)
})

/* -------------------------------------------------------------------------- *
 * The probe answer is one envelope (R5)
 * -------------------------------------------------------------------------- */

test('the probe answer always carries the latency the route measured', async (t) => {
  const { api, call, dir } = createConfigFixture(t, {
    probeHttpPoll: async () => ({ ok: true, status: 200, bytes: 12, matched: 2, total: 5 }),
  })
  writeConfig(dir, JSON.stringify({ version: 1, sources: [VALID_POLL] }))

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/test`))

  const data = response.json().data
  assert.equal(typeof data.latencyMs, 'number')
  assert.ok(Number.isInteger(data.latencyMs))
  assert.equal(data.status, 200)
  assert.equal(data.bytes, 12)
  assert.equal(data.matched, 2)
  assert.equal(data.total, 5)
})

test('the probe answer drops a key of the wrong type instead of coercing it', async (t) => {
  const { api, call, dir } = createConfigFixture(t, {
    probeHttpPoll: async () => ({ ok: true, status: '200', bytes: 'many', matched: 1, total: 1 }),
  })
  writeConfig(dir, JSON.stringify({ version: 1, sources: [VALID_POLL] }))

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/test`))

  const data = response.json().data
  assert.equal(data.status, undefined)
  assert.equal(data.bytes, undefined)
  assert.equal(data.matched, 1)
})

test('the probe answer keeps at most two preview entries, each cut short', async (t) => {
  const { api, call, dir } = createConfigFixture(t, {
    probeHttpPoll: async () => ({
      ok: true,
      preview: [{ a: 1 }, { b: 2 }, { c: 3 }],
    }),
  })
  writeConfig(dir, JSON.stringify({ version: 1, sources: [VALID_POLL] }))

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/test`))

  const preview = response.json().data.preview
  assert.equal(preview.length, 2)
  for (const entry of preview) {
    assert.equal(typeof entry, 'string')
    assert.ok(entry.length <= 500)
  }
})

test('the probe answer adapts the old string preview and error', async (t) => {
  const { api, call, dir } = createConfigFixture(t, {
    probeHttpPoll: async () => ({ ok: false, preview: 'a glimpse', error: 'the endpoint refused the connection' }),
  })
  writeConfig(dir, JSON.stringify({ version: 1, sources: [VALID_POLL] }))

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/test`))

  const data = response.json().data
  assert.deepEqual(data.preview, ['a glimpse'])
  assert.equal(data.error.code, 'probe_failed')
  assert.match(data.error.message, /refused the connection/)
})

test('the probe answer carries the fs-watch facts', async (t) => {
  const { api, call, dir } = createConfigFixture(t, {
    probeFsWatch: async () => ({
      ok: true,
      alive: true,
      watch: '/tmp/flowboard-watch',
      watchRelative: 'watch',
      recentChanges: ['a.md', 'b.md'],
    }),
  })
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [
        {
          id: 'src-2',
          kind: 'fs-watch',
          label: 'Watch',
          enabled: true,
          watch: '/tmp/flowboard-watch',
          workspacePath: '/tmp/flowboard-workspace',
        },
      ],
    }),
  )

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-2/test`))

  const data = response.json().data
  assert.equal(data.alive, true)
  assert.equal(data.watch, '/tmp/flowboard-watch')
  assert.equal(data.watchRelative, 'watch')
  assert.deepEqual(data.recentChanges, ['a.md', 'b.md'])
})

test('the probe never echoes the request headers of the source', async (t) => {
  const { api, call, dir } = createConfigFixture(t, {
    probeHttpPoll: async (source) => ({ ok: true, headers: source.headers, preview: [source.headers] }),
  })
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [{ ...VALID_POLL, headers: { authorization: 'Bearer super-secret-value' } }],
    }),
  )

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/test`))

  assert.equal(response.body.includes('super-secret-value'), false)
})

test('the probe opens no flow and no session', async (t) => {
  const { api, call, executor, store, dir } = createConfigFixture(t, {
    probeHttpPoll: async () => ({ ok: true, status: 200 }),
    store: { state: { pendingRuns: {}, flows: {} } },
  })
  writeConfig(dir, JSON.stringify({ version: 1, sources: [VALID_POLL] }))

  const before = JSON.stringify(store.state.pendingRuns)
  await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/test`))

  assert.equal(executor.events.length, 0)
  assert.equal(JSON.stringify(store.state.pendingRuns), before)
})

test('the source endpoints refuse without a configuration store', async () => {
  const { api, call } = createFixture()

  const created = await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources`, {
      body: { id: 'src-1', kind: 'http-poll', url: 'http://example.com/' },
    }),
  )
  assert.equal(created.status, 405)

  const updated = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/update`, { body: {} }))
  assert.equal(updated.status, 501)

  const removed = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/remove`))
  assert.equal(removed.status, 501)

  const tested = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/test`))
  assert.equal(tested.status, 501)
})

test('no source endpoint ever answers with a literal secret', async (t) => {
  const secret = 'super-secret-value'
  const { api, call, dir } = createConfigFixture(t, {
    probeHttpPoll: async () => ({ status: 200, body: secret, token: secret }),
  })
  writeConfig(
    dir,
    JSON.stringify({
      version: 1,
      sources: [VALID_POLL],
    }),
  )

  const responses = [
    await call(api, fakeRequest('GET', `${API_PREFIX}/sources`)),
    await call(
      api,
      fakeRequest('POST', `${API_PREFIX}/sources`, {
        body: { id: 'src-2', kind: 'http-poll', url: 'http://example.com/', token: secret },
      }),
    ),
    await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/update`, { body: { token: secret } })),
    await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/test`)),
    await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/remove`)),
  ]

  for (const response of responses) {
    assert.equal(response.body.includes(secret), false)
  }
})

/* -------------------------------------------------------------------------- *
 * Source write endpoints: the owner fence (P7 C2)
 * -------------------------------------------------------------------------- */

test('a non-owner is refused every source write endpoint, while the panel reads still work', async (t) => {
  const { api, call, dir } = createConfigFixture(t, {
    connection: fakeConnection({ admit: { peer: { principal: { kind: 'share-viewer' } } } }),
  })
  writeConfig(dir, JSON.stringify({ version: 1, sources: [VALID_POLL] }))

  const requests = [
    fakeRequest('POST', `${API_PREFIX}/sources`, { body: VALID_POLL }),
    fakeRequest('POST', `${API_PREFIX}/sources/src-1/update`, { body: { label: 'Renamed' } }),
    fakeRequest('POST', `${API_PREFIX}/sources/src-1/remove`),
    fakeRequest('POST', `${API_PREFIX}/sources/src-1/toggle`, { body: { enabled: false } }),
    fakeRequest('POST', `${API_PREFIX}/sources/src-1/test`),
  ]
  for (const request of requests) {
    const response = await call(api, request)
    assert.equal(response.status, 403, request.url)
    assert.equal(response.json().error.code, 'forbidden')
  }

  // The panel is unaffected: reads answer normally for the admitted peer.
  const listed = await call(api, fakeRequest('GET', `${API_PREFIX}/sources`))
  assert.equal(listed.status, 200)
  assert.equal(listed.json().data.length, 3)

  // Nothing was written.
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'sources.json'), 'utf8')).sources, [VALID_POLL])
})

test('the owner may create, change, toggle, test and remove a source', async (t) => {
  const { api, call, dir } = createConfigFixture(t, {
    connection: fakeConnection({ admit: { peer: { principal: { kind: 'owner' } } } }),
    probeHttpPoll: async () => ({ ok: true, status: 200 }),
  })

  const created = await call(api, fakeRequest('POST', `${API_PREFIX}/sources`, { body: VALID_POLL }))
  assert.equal(created.status, 201, created.body)

  const changed = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/update`, { body: { label: 'Renamed' } }))
  assert.equal(changed.status, 200, changed.body)

  const toggled = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/toggle`, { body: { enabled: false } }))
  assert.equal(toggled.status, 200, toggled.body)

  const tested = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/test`))
  assert.equal(tested.status, 200, tested.body)

  const removed = await call(api, fakeRequest('POST', `${API_PREFIX}/sources/src-1/remove`))
  assert.equal(removed.status, 200, removed.body)
})

test('an admitted request with no owner Peer is refused a source write', async (t) => {
  const { api, call, dir } = createConfigFixture(t, {
    connection: fakeConnection({ admit: undefined }),
  })
  writeConfig(dir, JSON.stringify({ version: 1, sources: [VALID_POLL] }))

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/sources`, { body: VALID_POLL }))
  assert.equal(response.status, 403)
  assert.equal(response.json().error.code, 'forbidden')
})

test('the logger never carries a literal secret', async (t) => {
  const secret = 'super-secret-value'
  const logger = fakeLogger()
  const { api, call } = createConfigFixture(t, { logger })

  await call(
    api,
    fakeRequest('POST', `${API_PREFIX}/sources`, {
      body: { id: 'src-1', kind: 'http-poll', url: 'http://example.com/', token: secret },
    }),
  )

  assert.equal(logger.warnings.join('\n').includes(secret), false)
})

/* -------------------------------------------------------------------------- *
 * GET/PUT /workflows/:name/override (P5-3)
 * -------------------------------------------------------------------------- */

/**
 * Build a fixture over a real, temporary directory layout: a system flow
 * directory holding the shipped definition and a separate user override
 * directory. The system file's bytes are captured so a test can prove the
 * endpoint never wrote to it.
 *
 * @param {import('node:test').TestContext} t - the test context
 * @param {object} [options] - the overrides
 * @returns {object} the fixture with `systemDir`, `userDir`, `systemFile`, `systemBytes`
 */
function createOverrideFixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-flowboard-override-'))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const systemDir = path.join(dir, 'system')
  const userDir = path.join(dir, 'user')
  fs.mkdirSync(systemDir, { recursive: true })
  fs.mkdirSync(userDir, { recursive: true })

  // The same spec the routes fixture uses, written as a real system flow
  // file so `systemSpecOf()` can reconstruct the un-overridden baseline.
  const systemRaw = {
    name: SPEC.name,
    entry: SPEC.entry,
    steps: {
      review: {
        prompt: 'review body',
        on_pass: 'fix',
        on_fail: { product: 'fix', test: 'done' },
        max_runs: 2,
        once: false,
        timeout: '30m',
        agent_preset: 'standard',
        permission_preset: 'read-only',
      },
      fix: {
        prompt: 'fix body',
        on_pass: 'review',
        on_fail: 'done',
        max_runs: 1,
        once: true,
        timeout: '10m',
      },
    },
  }
  const systemFile = path.join(systemDir, `${SPEC.name}.json`)
  fs.writeFileSync(systemFile, `${JSON.stringify(systemRaw, null, 2)}\n`)
  const systemBytes = fs.readFileSync(systemFile)
  const effective = { ...SPEC, file: systemFile, source: 'system', baseDir: systemDir }
  const fixture = createFixture({
    ...options,
    flows: options.flows ?? new Map([[SPEC.name, effective]]),
    userFlowsDir: options.userFlowsDir ?? userDir,
  })
  return {
    ...fixture,
    dir,
    systemDir,
    userDir,
    systemFile,
    systemBytes,
    overrideFile: path.join(userDir, `${SPEC.name}.json`),
  }
}

test('GET /workflows/:name/override answers null for an untouched workflow', async (t) => {
  const { api, call, overrideFile } = createOverrideFixture(t)

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/workflows/${SPEC.name}/override`))

  assert.equal(response.status, 200)
  assert.deepEqual(response.json().data, {
    name: SPEC.name,
    override: null,
    file: overrideFile,
    exists: false,
  })
})

test('GET /workflows/:name/override answers 404 for an unknown workflow', async (t) => {
  const { api, call } = createOverrideFixture(t)

  const response = await call(api, fakeRequest('GET', `${API_PREFIX}/workflows/no-such-flow/override`))

  assert.equal(response.status, 404)
  assert.equal(response.json().error.code, 'not_found')
})

test('PUT then GET /workflows/:name/override saves and reads one difference', async (t) => {
  const { api, call, overrideFile, systemBytes, systemFile, userDir } = createOverrideFixture(t)
  const override = { name: SPEC.name, steps: { fix: { max_runs: 4, timeout: '45m' } } }

  const saved = await call(
    api,
    fakeRequest('PUT', `${API_PREFIX}/workflows/${SPEC.name}/override`, { body: override }),
  )
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.json().data, {
    name: SPEC.name,
    override,
    file: overrideFile,
    exists: true,
    entry: SPEC.entry,
    steps: ['review', 'fix'],
  })

  assert.deepEqual(JSON.parse(fs.readFileSync(overrideFile, 'utf8')), override)

  const read = await call(api, fakeRequest('GET', `${API_PREFIX}/workflows/${SPEC.name}/override`))
  assert.equal(read.status, 200)
  assert.deepEqual(read.json().data, {
    name: SPEC.name,
    override,
    file: overrideFile,
    exists: true,
  })

  // The shipped definition is untouched, byte for byte. No stray file
  // appeared in the system directory, and no temporary file was left behind.
  assert.deepEqual(fs.readFileSync(systemFile), systemBytes)
  assert.deepEqual(fs.readdirSync(path.dirname(systemFile)), [`${SPEC.name}.json`])
  assert.deepEqual(fs.readdirSync(userDir), [`${SPEC.name}.json`])
})

test('PUT /workflows/:name/override refuses an unknown top-level field', async (t) => {
  const { api, call, overrideFile, systemBytes, systemFile } = createOverrideFixture(t)

  const response = await call(
    api,
    fakeRequest('PUT', `${API_PREFIX}/workflows/${SPEC.name}/override`, {
      body: { steps: { fix: { max_runs: 3 } }, evil: true },
    }),
  )

  assert.equal(response.status, 400)
  assert.equal(response.json().error.code, 'invalid_override')
  assert.match(response.json().error.message, /evil/)
  assert.equal(fs.existsSync(overrideFile), false)
  assert.deepEqual(fs.readFileSync(systemFile), systemBytes)
})

test('PUT /workflows/:name/override refuses a derived resolvedPromptFile field', async (t) => {
  const { api, call, overrideFile } = createOverrideFixture(t)

  const response = await call(
    api,
    fakeRequest('PUT', `${API_PREFIX}/workflows/${SPEC.name}/override`, {
      body: { steps: { fix: { resolvedPromptFile: '/etc/passwd' } } },
    }),
  )

  assert.equal(response.status, 400)
  assert.equal(response.json().error.code, 'invalid_override')
  assert.match(response.json().error.message, /resolvedPromptFile/)
  assert.equal(fs.existsSync(overrideFile), false)
})

test('PUT /workflows/:name/override refuses an unknown step and unknown step field', async (t) => {
  const { api, call, overrideFile, systemFile, systemBytes } = createOverrideFixture(t)
  const bodies = [
    { steps: { ghost: { max_runs: 3 } } },
    { steps: { fix: { evil_field: 3 } } },
    { entry: 'ghost' },
    { steps: { fix: { timeout: 'tomorrow' } } },
    { name: 'another-flow', steps: { fix: { max_runs: 3 } } },
    { steps: { fix: { on_pass: 'ghost' } } },
  ]

  for (const body of bodies) {
    const response = await call(
      api,
      fakeRequest('PUT', `${API_PREFIX}/workflows/${SPEC.name}/override`, { body }),
    )
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.json().error.code, 'invalid_override', JSON.stringify(body))
    assert.ok(response.json().error.message.length > 0)
  }

  assert.equal(fs.existsSync(overrideFile), false)
  assert.deepEqual(fs.readFileSync(systemFile), systemBytes)
})

test('PUT /workflows/:name/override refuses a chain-breaking override', async (t) => {
  const { api, call, overrideFile } = createOverrideFixture(t)

  // Dropping the retry budget of `review` leaves an unbounded cycle.
  const response = await call(
    api,
    fakeRequest('PUT', `${API_PREFIX}/workflows/${SPEC.name}/override`, {
      body: { steps: { review: { max_runs: 1 } } },
    }),
  )

  assert.equal(response.status, 400)
  assert.equal(response.json().error.code, 'invalid_override')
  assert.equal(fs.existsSync(overrideFile), false)
})

test('PUT /workflows/:name/override with {} removes the override file', async (t) => {
  const { api, call, overrideFile, systemFile, systemBytes, userDir } = createOverrideFixture(t)
  await call(
    api,
    fakeRequest('PUT', `${API_PREFIX}/workflows/${SPEC.name}/override`, {
      body: { steps: { fix: { max_runs: 3 } } },
    }),
  )
  assert.equal(fs.existsSync(overrideFile), true)

  const removed = await call(
    api,
    fakeRequest('PUT', `${API_PREFIX}/workflows/${SPEC.name}/override`, { body: {} }),
  )

  assert.equal(removed.status, 200)
  assert.equal(removed.json().data.exists, false)
  assert.deepEqual(fs.readdirSync(userDir), [])
  assert.deepEqual(fs.readFileSync(systemFile), systemBytes)
})

test('PUT /workflows/:name/override is refused without owner admission', async (t) => {
  const { api, call, overrideFile } = createOverrideFixture(t, {
    connection: fakeConnection({ admit: { peer: { principal: { kind: 'viewer' } } } }),
  })

  const response = await call(
    api,
    fakeRequest('PUT', `${API_PREFIX}/workflows/${SPEC.name}/override`, {
      body: { steps: { fix: { max_runs: 3 } } },
    }),
  )

  assert.equal(response.status, 403)
  assert.equal(response.json().error.code, 'forbidden')
  assert.equal(fs.existsSync(overrideFile), false)
})

test('the override endpoints refuse a request the connection does not admit', async (t) => {
  const { api, call, overrideFile } = createOverrideFixture(t, {
    connection: fakeConnection({ admit: { rejection: 401 } }),
  })

  const read = await call(api, fakeRequest('GET', `${API_PREFIX}/workflows/${SPEC.name}/override`))
  assert.equal(read.status, 401)
  const write = await call(
    api,
    fakeRequest('PUT', `${API_PREFIX}/workflows/${SPEC.name}/override`, { body: {} }),
  )
  assert.equal(write.status, 401)
  assert.equal(fs.existsSync(overrideFile), false)
})

test('the override endpoints refuse other methods with 405', async (t) => {
  const { api, call } = createOverrideFixture(t)

  for (const method of ['POST', 'DELETE', 'PATCH']) {
    const response = await call(api, fakeRequest(method, `${API_PREFIX}/workflows/${SPEC.name}/override`))
    assert.equal(response.status, 405, method)
    assert.equal(response.headers.allow, 'GET, PUT')
  }
})

test('PUT /workflows/:name/override refuses a path-traversal name', async (t) => {
  const { api, call, systemDir, systemFile, systemBytes } = createOverrideFixture(t)

  const response = await call(api, fakeRequest('PUT', `${API_PREFIX}/workflows/..%2Fevil/override`, { body: {} }))

  assert.equal(response.status, 404)
  assert.deepEqual(fs.readFileSync(systemFile), systemBytes)
  assert.deepEqual(fs.readdirSync(systemDir), [`${SPEC.name}.json`])
})

test('PUT /workflows/:name/override calls the optional reload hook after a write', async (t) => {
  let reloads = 0
  const { api, call } = createOverrideFixture(t, { reloadFlows: () => { reloads += 1 } })

  const saved = await call(
    api,
    fakeRequest('PUT', `${API_PREFIX}/workflows/${SPEC.name}/override`, {
      body: { steps: { fix: { max_runs: 3 } } },
    }),
  )
  assert.equal(saved.status, 200)
  assert.equal(reloads, 1)

  const refused = await call(
    api,
    fakeRequest('PUT', `${API_PREFIX}/workflows/${SPEC.name}/override`, { body: { evil: true } }),
  )
  assert.equal(refused.status, 400)
  assert.equal(reloads, 1, 'an invalid override must not trigger a reload')
})

test('loadFlows applies an override saved by the endpoint', async (t) => {
  const { api, call, systemDir, userDir } = createOverrideFixture(t)

  const saved = await call(
    api,
    fakeRequest('PUT', `${API_PREFIX}/workflows/${SPEC.name}/override`, {
      body: { steps: { fix: { max_runs: 5 } } },
    }),
  )
  assert.equal(saved.status, 200)

  const { loadFlows } = await import('../src/lib/flows.js')
  const loaded = loadFlows({ systemDir, userDir })
  assert.deepEqual(loaded.errors, [])
  assert.equal(loaded.flows.get(SPEC.name).steps.fix.max_runs, 5)
  assert.equal(loaded.flows.get(SPEC.name).steps.review.max_runs, 2)
})

test('loopback is never a source of elevated permissions even when it names a registered source', async () => {
  const { ingest, call, executor } = createFixture()
  const response = await call(ingest,fakeRequest('POST', INGEST_PATH, {
    headers: { 'x-flowboard-token':'ingest-secret-token' },
    body: {
      source:'manual',kind:'manual',deliveryId:'external',subject:{kind:'run',id:'external'},
      title:'inspect',prompt:'look',workspacePath:'/tmp/demo',permissionPreset:'workspace-write',
      hostPermission:{name:'workspace-write'},
    },
  }))
  assert.equal(response.status,202)
  assert.equal(executor.events[0].permissionPreset,'read-only')
  assert.equal(executor.events[0].hostPermission,undefined)
})

test('a manual trigger without an owner is capped even if a custom step asks for more', async () => {
  const connection = fakeConnection({admit:{peer:{principal:{kind:'agent'}}}})
  const {api,call,executor} = createFixture({connection})
  const body = {subjectKind:'issue',subjectId:'one',prompt:'check',title:'review',workspacePath:'/tmp/demo'}
  assert.equal((await call(api,fakeRequest('POST',API_PREFIX+'/trigger',{body}))).status,200)
  assert.equal(executor.events[0].permissionPreset,'read-only')
})

test('a waiting run can name a known current cause without exposing arbitrary error text',()=>{
  const show=(status,errorCause)=>toFlowView({id:'f',status,errorCause}).errorCause
  assert.equal(show('waiting_human','timeout'),'timeout')
  assert.equal(show('waiting_human','unexpected detail'),undefined)
  assert.equal(show('running','timeout'),undefined)
})
