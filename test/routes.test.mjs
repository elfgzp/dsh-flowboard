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
import test from 'node:test'
import { Readable } from 'node:stream'

import {
  API_ENDPOINTS,
  API_PREFIX,
  INGEST_PATH,
  createRoutes,
} from '../src/lib/routes.js'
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
 * @returns {object} the fake executor
 */
function fakeExecutor(options = {}) {
  const events = []
  const flowRecords = options.flowRecords ?? []
  return {
    events,
    async handleEvent(event) {
      events.push(event)
      return options.outcome ?? { status: 'started', flowId: 'flow-1', step: 'review', runToken: 'fb-0123456789abcdef' }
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

test('the endpoint table names the eight panel endpoints', () => {
  assert.deepEqual(
    API_ENDPOINTS.map((entry) => `${entry.method} ${entry.path}`),
    [
      'GET /sources',
      'POST /sources/:id/toggle',
      'GET /workflows',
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
  assert.equal(review.max_runs, 2)
  assert.equal(review.once, false)
  assert.equal(review.timeout, '30m')
  assert.equal(review.agent_preset, 'standard')
  assert.equal(review.permission_preset, 'read-only')

  const fix = workflow.steps.find((step) => step.name === 'fix')
  assert.deepEqual(fix.on_failKeys, [])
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

/* -------------------------------------------------------------------------- *
 * POST /flows/:id/retry
 * -------------------------------------------------------------------------- */

test('POST /flows/:id/retry answers 501 with a clear reason', async () => {
  const { api, call } = createFixture()

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/flows/flow-9/retry`))

  assert.equal(response.status, 501)
  const body = response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'not_implemented')
  assert.match(body.error.message, /P2/)
  assert.match(body.error.message, /flow-9/)
})

test('POST /flows/:id/retry never touches the ledger', async () => {
  const executor = fakeExecutor()
  const { api, call } = createFixture({ executor })

  const response = await call(api, fakeRequest('POST', `${API_PREFIX}/flows/flow-9/retry`))

  assert.equal(response.status, 501)
  assert.equal(executor.events.length, 0)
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
