/**
 * dsh-flowboard — HTTP route layer (P1-7).
 *
 * This module is the **only** place in the plugin that speaks HTTP. It owns
 * two route registrations and nothing else:
 *
 *  1. `prefix /flowboard/api`, `auth: 'required'` — the panel's read/write
 *     surface. One registration carries the whole API because the host's
 *     prefix matcher is literal: a `:id` segment cannot be expressed as a
 *     registered path, so `/sources/:id/toggle` is dispatched *inside* the
 *     prefix handler instead of as a route of its own.
 *  2. `exact /flowboard/ingest`, `auth: 'anonymous'` — the machine-local
 *     ingress. It is fenced twice: the socket must be loopback **and** the
 *     request must carry the source's own token.
 *
 * ## The trust model
 *
 * Two independent fences guard the two surfaces:
 *
 * | Surface | Host fence | Route fence |
 * | --- | --- | --- |
 * | `/flowboard/api/*` | `auth: 'required'` (the host admits a live Peer) | `connection` admission re-checked inside the handler |
 * | `/flowboard/ingest` | `auth: 'anonymous'` | `checkLoopbackAndToken` — loopback **and** token |
 *
 * The handler-level admission re-check is deliberate: the host answers a
 * refused request with a bare text body, while the panel speaks the JSON
 * envelope. Both fences must agree before a handler runs.
 *
 * ## The envelope
 *
 * Every response is one of:
 *
 * ```json
 * { "ok": true,  "data": … }
 * { "ok": false, "error": { "code": "…", "message": "…" } }
 * ```
 *
 * ## What a response never carries
 *
 * - The ingest token. It is compared, never echoed: it never enters a
 *   response body, a log line, or an audit record.
 * - The run token of a dispatched step. It binds a native session to a step
 *   inside the host; the panel has no use for it.
 *
 * ## Boundaries
 *
 * - **No file reads.** Every byte comes from the injected `store`, `audit`,
 *   `flows`, `sources` or `executor`.
 * - **No SSE.** Every response is a complete, finite body.
 * - **No session creation.** The executor owns that transaction; the route
 *   layer hands it a normalized event and reports what came back.
 *
 * ## Assembly (P1-9)
 *
 * ```js
 * const { routes, dispose } = createRoutes({
 *   ctx, webServer, connection, store, audit, flows, sources, executor,
 *   ingestToken, logger,
 * })
 * // `routes` are the descriptors registered on `webServer`.
 * // `dispose()` withdraws them again.
 * ```
 *
 * @module dsh-flowboard/src/lib/routes
 */

import {
  EventValidationError,
  LOOPBACK_SOURCE_ID,
  LOOPBACK_SOURCE_KIND,
  MANUAL_SOURCE_ID,
  checkLoopbackAndToken,
  tryNormalizeEvent,
} from './sources.js'

/* -------------------------------------------------------------------------- *
 * Constants
 * -------------------------------------------------------------------------- */

/** The prefix every panel endpoint lives under. */
export const API_PREFIX = '/flowboard/api'

/** The absolute path of the machine-local ingress. */
export const INGEST_PATH = '/flowboard/ingest'

/** The host auth policy of the panel endpoints. */
export const API_AUTH = 'required'

/** The host auth policy of the ingress: the route fences it itself. */
export const INGEST_AUTH = 'anonymous'

/** How many audit records the events endpoint returns by default. */
export const DEFAULT_EVENT_LIMIT = 200

/** The largest number of audit records one request may ask for. */
export const MAX_EVENT_LIMIT = 1000

/** The largest accepted request body, in bytes. */
export const MAX_BODY_BYTES = 64 * 1024

/**
 * The endpoint table of the API prefix.
 *
 * Each entry names the method, the path *below* the prefix, and what the
 * endpoint answers. The table is the single source of truth for the
 * dispatcher and for the tests.
 */
export const API_ENDPOINTS = Object.freeze([
  { method: 'GET', path: '/sources', id: 'listSources' },
  { method: 'POST', path: '/sources/:id/toggle', id: 'toggleSource' },
  { method: 'GET', path: '/workflows', id: 'listWorkflows' },
  { method: 'GET', path: '/flows', id: 'listFlows' },
  { method: 'POST', path: '/flows/:id/retry', id: 'retryFlow' },
  { method: 'GET', path: '/events', id: 'listEvents' },
  { method: 'GET', path: '/deliveries', id: 'listDeliveries' },
  { method: 'POST', path: '/trigger', id: 'trigger' },
])

/* -------------------------------------------------------------------------- *
 * Small helpers
 * -------------------------------------------------------------------------- */

/**
 * Whether a value is a plain object (not null, not an array).
 *
 * @param {unknown} value - candidate value
 * @returns {boolean} true for plain objects
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read a trimmed non-empty string.
 *
 * @param {unknown} value - candidate value
 * @returns {string | undefined} the trimmed string, or undefined when unusable
 */
function readString(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Report a warning without letting a broken logger take the route layer down.
 *
 * @param {unknown} logger - the logger, either an object with `warn` or a callable service
 * @param {string} message - the warning
 * @returns {void}
 */
function logWarn(logger, message) {
  try {
    if (isPlainObject(logger) && typeof logger.warn === 'function') {
      logger.warn(message)
      return
    }
    if (typeof logger === 'function') {
      const named = logger('flowboard:routes')
      if (isPlainObject(named) && typeof named.warn === 'function') named.warn(message)
    }
  } catch {
    // A logger that throws must not become a crash of the request.
  }
}

/**
 * Write the JSON envelope of one response.
 *
 * @param {object} response - the outbound response
 * @param {number} status - the HTTP status
 * @param {{ ok: true, data: unknown } | { ok: false, error: { code: string, message: string } }} payload - the envelope
 * @returns {void}
 */
function respond(response, status, payload) {
  if (response.destroyed) return
  // A response whose head was already written cannot be rewritten: dropping
  // the answer is better than throwing inside a request handler.
  if (response.headersSent === true) return
  let body
  try {
    body = JSON.stringify(payload ?? {})
  } catch {
    body = JSON.stringify({ ok: false, error: { code: 'internal_error', message: 'response could not be serialized' } })
  }
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(body)
}

/**
 * Answer a successful request.
 *
 * @param {object} response - the outbound response
 * @param {unknown} data - the payload
 * @param {number} [status=200] - the HTTP status
 * @returns {void}
 */
function respondOk(response, data, status = 200) {
  respond(response, status, { ok: true, data })
}

/**
 * Answer a failed request.
 *
 * @param {object} response - the outbound response
 * @param {number} status - the HTTP status
 * @param {string} code - the machine readable error code
 * @param {string} message - the human readable reason
 * @returns {void}
 */
function respondError(response, status, code, message) {
  respond(response, status, { ok: false, error: { code, message } })
}

/* -------------------------------------------------------------------------- *
 * Admission
 * -------------------------------------------------------------------------- */

/**
 * The refusal of one request.
 *
 * @typedef {{ status: 401 | 403 | 503, code: string, message: string }} Denial
 */

/**
 * Build the refusal of one status.
 *
 * @param {401 | 403 | 503} status - the HTTP status to answer with
 * @returns {Denial} the refusal
 */
function denialOf(status) {
  if (status === 401) {
    return { status: 401, code: 'unauthorized', message: 'authentication is required for this endpoint' }
  }
  if (status === 403) {
    return { status: 403, code: 'forbidden', message: 'request origin is not trusted' }
  }
  return { status: 503, code: 'authentication_unavailable', message: 'authentication is unavailable' }
}

/**
 * Normalize the many shapes an admission answer may take.
 *
 * The host's connection service answers with `{ peer }` or
 * `{ rejection: 401 | 403 | 503 }`; older spellings answer with a bare
 * status number, and `undefined` means "admitted". All of them normalize to
 * `null` (admitted) or a {@link Denial}.
 *
 * @param {unknown} result - the admission answer
 * @returns {Denial | null} the refusal, or null when the request may proceed
 */
function normalizeAdmission(result) {
  if (result === undefined || result === null) return null
  if (typeof result === 'number') {
    if (result === 401 || result === 403 || result === 503) return denialOf(result)
    return denialOf(503)
  }
  if (isPlainObject(result)) {
    const rejection = result.rejection ?? result.status
    if (typeof rejection === 'number') {
      if (rejection === 401 || rejection === 403 || rejection === 503) return denialOf(rejection)
      return denialOf(503)
    }
    if (result.peer !== undefined) return null
  }
  return null
}

/**
 * Ask the connection service whether one request may proceed.
 *
 * Both spellings of the host API are accepted: the current `admit()` and the
 * older `requestRejection()`. When neither is available the request is
 * refused with **503** — a panel endpoint must never answer "admitted"
 * because no admission service could be reached.
 *
 * @param {unknown} connection - the connection service
 * @param {object} request - the inbound request
 * @returns {Denial | null} the refusal, or null when the request may proceed
 */
function admitRequest(connection, request) {
  if (!isPlainObject(connection)) return denialOf(503)
  const headers = request?.headers ?? {}

  if (typeof connection.requestRejection === 'function') {
    try {
      return normalizeAdmission(connection.requestRejection({ headers }))
    } catch {
      return denialOf(503)
    }
  }

  if (typeof connection.admit === 'function') {
    try {
      return normalizeAdmission(
        connection.admit({ headers, method: request?.method, url: request?.url }),
      )
    } catch {
      return denialOf(503)
    }
  }

  return denialOf(503)
}

/* -------------------------------------------------------------------------- *
 * Request bodies
 * -------------------------------------------------------------------------- */

/**
 * Read a bounded request body.
 *
 * @param {object} request - the inbound request
 * @returns {Promise<{ status: 'body' | 'too-large' | 'invalid', text?: string }>} the read result
 */
function readBody(request) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let settled = false

    /**
     * Settle the read once.
     *
     * @param {{ status: 'body' | 'too-large' | 'invalid', text?: string }} result - the outcome
     * @returns {void}
     */
    const finish = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }

    if (typeof request?.on !== 'function') {
      finish({ status: 'body', text: '' })
      return
    }

    request.on('data', (chunk) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      size += bytes.length
      if (size > MAX_BODY_BYTES) {
        finish({ status: 'too-large' })
        if (typeof request.destroy === 'function') request.destroy()
        return
      }
      chunks.push(bytes)
    })
    request.once('end', () => {
      finish({ status: 'body', text: Buffer.concat(chunks).toString('utf8') })
    })
    request.once('error', () => finish({ status: 'invalid' }))
  })
}

/**
 * Drain a request body that this endpoint does not read.
 *
 * A request that carries a body but whose endpoint never reads it leaves the
 * socket half-read: on a keep-alive connection the next request on that
 * socket would start in the middle of the unread body. Draining is cheap and
 * keeps the connection usable.
 *
 * @param {object} request - the inbound request
 * @returns {void}
 */
function drainRequest(request) {
  if (typeof request?.resume !== 'function') return
  try {
    request.resume()
  } catch {
    // A request that cannot be drained is the connection's problem, not ours.
  }
}

/**
 * Read one JSON object body.
 *
 * @param {object} request - the inbound request
 * @returns {Promise<{ ok: true, value: object } | { ok: false, status: number, code: string, message: string }>} the outcome
 */
async function readJsonBody(request) {
  const body = await readBody(request)
  if (body.status === 'too-large') {
    return {
      ok: false,
      status: 413,
      code: 'payload_too_large',
      message: `request body is larger than ${MAX_BODY_BYTES} bytes`,
    }
  }
  if (body.status !== 'body') {
    return { ok: false, status: 400, code: 'invalid_request', message: 'request body could not be read' }
  }
  const text = (body.text ?? '').trim()
  if (text === '') {
    return { ok: false, status: 400, code: 'invalid_request', message: 'request body must be a JSON object' }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, status: 400, code: 'invalid_request', message: 'request body is not valid JSON' }
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, status: 400, code: 'invalid_request', message: 'request body must be a JSON object' }
  }
  return { ok: true, value: parsed }
}

/* -------------------------------------------------------------------------- *
 * Views
 * -------------------------------------------------------------------------- */

/**
 * Render one loaded flow spec as the panel's workflow view.
 *
 * The prompt of a step never leaves the host: the view carries the step's
 * name, its transitions and its budget, not its text.
 *
 * @param {object} spec - the flow spec
 * @param {string | undefined} error - the load error of this flow, when it failed
 * @returns {object} the workflow view
 */
function toWorkflowView(spec, error) {
  const steps = []
  for (const [name, step] of Object.entries(isPlainObject(spec?.steps) ? spec.steps : {})) {
    const definition = isPlainObject(step) ? step : {}
    const onFail = definition.on_fail
    steps.push({
      name,
      on_pass: readString(definition.on_pass) ?? null,
      on_failKeys: isPlainObject(onFail) ? Object.keys(onFail) : [],
      max_runs: typeof definition.max_runs === 'number' ? definition.max_runs : null,
      once: typeof definition.once === 'boolean' ? definition.once : null,
      timeout: readString(definition.timeout) ?? null,
      agent_preset: readString(definition.agent_preset) ?? null,
      permission_preset: readString(definition.permission_preset) ?? null,
    })
  }
  const view = {
    name: readString(spec?.name) ?? null,
    entry: readString(spec?.entry) ?? null,
    steps,
    origin: spec?.source === 'user' ? 'user' : 'system',
    enabled: error === undefined,
  }
  if (error !== undefined) view.error = error
  return view
}

/**
 * Render one flow record as the panel's flow view.
 *
 * @param {object} record - the flow record from the ledger
 * @returns {object} the flow view
 */
function toFlowView(record) {
  const subject = isPlainObject(record?.subject)
    ? { kind: readString(record.subject.kind) ?? null, id: readString(record.subject.id) ?? null }
    : null
  const view = {
    id: readString(record?.id) ?? null,
    subject,
    workflow: readString(record?.workflow) ?? null,
    status: readString(record?.status) ?? null,
    currentStep: readString(record?.currentStep) ?? null,
    round: typeof record?.round === 'number' ? record.round : null,
    updatedAt: typeof record?.updatedAt === 'number' ? record.updatedAt : null,
    steps: isPlainObject(record?.steps) ? record.steps : {},
  }
  const sessionId = readString(record?.sessionId)
  if (sessionId !== undefined) view.sessionId = sessionId
  return view
}

/**
 * Parse one audit line.
 *
 * @param {unknown} line - the raw line
 * @returns {object | null} the record, or null when the line is not a record
 */
function parseAuditLine(line) {
  if (typeof line !== 'string') return null
  const text = line.trim()
  if (text === '') return null
  try {
    const parsed = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Read the `limit` query parameter.
 *
 * @param {string | null} raw - the raw parameter
 * @returns {number} the accepted limit
 */
function parseLimit(raw) {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_EVENT_LIMIT
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) return DEFAULT_EVENT_LIMIT
  return Math.min(value, MAX_EVENT_LIMIT)
}

/* -------------------------------------------------------------------------- *
 * The route layer
 * -------------------------------------------------------------------------- */

/**
 * Create the route layer.
 *
 * @param {object} deps - the live dependencies
 * @param {object} [deps.ctx] - the plugin context (used for the logger)
 * @param {{ register: (route: object) => (() => void) }} [deps.webServer] - the host web server; when present the routes are registered on it
 * @param {object} [deps.connection] - the connection service used for the panel admission fence
 * @param {object} [deps.store] - the open store (the ledger)
 * @param {{ append: (line: object) => Promise<boolean>, read: () => Promise<string[]> }} [deps.audit] - the open audit trail
 * @param {Map<string, object> | { flows: Map<string, object>, errors: object[] }} [deps.flows] - the loaded flow specs
 * @param {{ listSourceInfo: () => object[], setEnabled: (id: string, enabled: boolean) => boolean, has?: (id: string) => boolean, ingest?: (id: string, raw: unknown) => { ok: boolean, event?: object, error?: Error } }} [deps.sources] - the source registry
 * @param {{ handleEvent: (event: object) => Promise<object>, getFlowRecords: () => object[], getFlows?: () => Map<string, object> }} deps.executor - the step executor
 * @param {string} [deps.ingestToken] - the token of the loopback ingress source
 * @param {unknown} [deps.logger] - the logger used for warnings
 * @returns {{ routes: object[], dispose: () => void }} the registered routes and their disposer
 */
export function createRoutes(deps = {}) {
  const ctx = deps.ctx
  const webServer = deps.webServer
  const connection = deps.connection
  const store = deps.store
  const audit = deps.audit
  const sources = deps.sources
  const executor = deps.executor
  const ingestToken = typeof deps.ingestToken === 'string' ? deps.ingestToken : ''
  const logger = deps.logger ?? ctx?.logger

  if (!isPlainObject(executor) || typeof executor.handleEvent !== 'function') {
    throw new TypeError('createRoutes requires an executor with a handleEvent() method')
  }

  /**
   * The loaded flow specs and their load errors.
   *
   * Three sources, in order of authority: the specs handed in directly, the
   * `{ flows, errors }` shape `loadFlows()` returns, and the executor's own
   * view of the loaded specs.
   *
   * @returns {{ specs: Map<string, object>, errors: object[] }} the specs and the errors
   */
  function resolveFlows() {
    if (deps.flows instanceof Map) return { specs: deps.flows, errors: [] }
    if (isPlainObject(deps.flows)) {
      const specs = deps.flows.flows instanceof Map ? deps.flows.flows : new Map()
      const errors = Array.isArray(deps.flows.errors) ? deps.flows.errors : []
      return { specs, errors }
    }
    if (typeof executor.getFlows === 'function') {
      const specs = executor.getFlows()
      return { specs: specs instanceof Map ? specs : new Map(), errors: [] }
    }
    return { specs: new Map(), errors: [] }
  }

  /* ---------------------------------------------------------------------- *
   * The panel endpoints
   * ---------------------------------------------------------------------- */

  /**
   * Answer the sources list.
   *
   * @param {object} response - the outbound response
   * @returns {void}
   */
  function listSources(response) {
    const listed = typeof sources?.listSourceInfo === 'function' ? sources.listSourceInfo() : []
    respondOk(response, Array.isArray(listed) ? listed : [])
  }

  /**
   * Answer the source toggle.
   *
   * @param {object} response - the outbound response
   * @param {string} id - the source id
   * @param {object} body - the request body
   * @returns {void}
   */
  function toggleSource(response, id, body) {
    const enabled = body.enabled
    if (typeof enabled !== 'boolean') {
      respondError(response, 400, 'invalid_request', 'enabled must be a boolean')
      return
    }
    const known = typeof sources?.has === 'function' ? sources.has(id) : sourceIsKnown(id)
    if (!known) {
      respondError(response, 404, 'not_found', `unknown source: ${id}`)
      return
    }
    const applied = sources.setEnabled(id, enabled)
    respondOk(response, { id, enabled: applied === true })
  }

  /**
   * Whether the registry knows a source.
   *
   * @param {string} id - the source id
   * @returns {boolean} true when the source is registered
   */
  function sourceIsKnown(id) {
    if (typeof sources?.listSourceInfo !== 'function') return false
    const listed = sources.listSourceInfo()
    if (!Array.isArray(listed)) return false
    return listed.some((entry) => readString(entry?.id) === id)
  }

  /**
   * Answer the workflow list.
   *
   * @param {object} response - the outbound response
   * @returns {void}
   */
  function listWorkflows(response) {
    const { specs, errors } = resolveFlows()
    /** @type {Map<string, string>} */
    const failures = new Map()
    for (const error of errors) {
      const name = readString(error?.flow)
      if (name === undefined) continue
      if (failures.has(name)) continue
      failures.set(name, readString(error?.message) ?? 'flow could not be loaded')
    }

    const views = []
    for (const [name, spec] of specs) {
      views.push(toWorkflowView(spec, failures.get(name)))
    }
    // A flow that failed to load is not in the specs; it is still worth
    // showing, because the panel must be able to say *why* it is missing.
    for (const [name, message] of failures) {
      if (specs.has(name)) continue
      views.push({
        name,
        entry: null,
        steps: [],
        origin: 'system',
        enabled: false,
        error: message,
      })
    }
    respondOk(response, views)
  }

  /**
   * Answer the flow list.
   *
   * The executor is the primary source of the ledger's flow records; the
   * store is the fallback, so the endpoint still answers when the executor
   * does not expose them.
   *
   * @param {object} response - the outbound response
   * @returns {void}
   */
  function listFlows(response) {
    let records = []
    if (typeof executor.getFlowRecords === 'function') {
      const listed = executor.getFlowRecords()
      records = Array.isArray(listed) ? listed : []
    } else {
      const flows = store?.state?.flows
      records = isPlainObject(flows) ? Object.values(flows) : []
    }
    const views = records.filter(isPlainObject).map(toFlowView)
    respondOk(response, views)
  }

  /**
   * Answer the flow retry request.
   *
   * Retrying a step is P2 work. The endpoint exists so the panel can be told
   * the truth instead of silently doing nothing: it refuses with **501** and
   * says why.
   *
   * @param {object} response - the outbound response
   * @param {string} id - the flow id
   * @returns {void}
   */
  function retryFlow(response, id) {
    respondError(
      response,
      501,
      'not_implemented',
      `retrying flow "${id}" is not implemented in this build: re-running a step is P2 work, and this endpoint refuses instead of pretending to succeed`,
    )
  }

  /**
   * Answer the audit tail.
   *
   * @param {object} response - the outbound response
   * @param {URL} url - the request URL
   * @returns {Promise<void>} resolves once the response is written
   */
  async function listEvents(response, url) {
    const limit = parseLimit(url.searchParams.get('limit'))
    const flowId = url.searchParams.get('flowId')

    /** @type {string[]} */
    let lines = []
    if (typeof audit?.read === 'function') {
      try {
        const read = await audit.read()
        lines = Array.isArray(read) ? read : []
      } catch {
        respondError(response, 500, 'internal_error', 'the audit trail could not be read')
        return
      }
    }

    const records = []
    for (const line of lines) {
      const record = parseAuditLine(line)
      if (record === null) continue
      if (flowId !== null && flowId !== '' && readString(record.flowId) !== flowId) continue
      records.push(record)
    }
    respondOk(response, records.slice(-limit))
  }

  /**
   * Answer the Delivery list.
   *
   * A Delivery is the plugin's only channel to a person: it says which
   * flow is waiting, why, and how often the question has been asked.
   *
   * @param {object} response - the outbound response
   * @returns {void}
   */
  function listDeliveries(response) {
    const listed =
      typeof executor.getDeliveries === 'function' ? executor.getDeliveries() : []
    const deliveries = Array.isArray(listed) ? listed : []
    respondOk(
      response,
      deliveries.map((delivery) => ({
        id: readString(delivery?.id) ?? null,
        flowId: readString(delivery?.flowId) ?? null,
        subject: isPlainObject(delivery?.subject)
          ? {
              kind: readString(delivery.subject.kind) ?? null,
              id: readString(delivery.subject.id) ?? null,
            }
          : null,
        step: readString(delivery?.step) ?? null,
        round: typeof delivery?.round === 'number' ? delivery.round : null,
        errorCause: readString(delivery?.errorCause) ?? null,
        reason: readString(delivery?.reason) ?? null,
        count: typeof delivery?.count === 'number' ? delivery.count : 1,
        createdAt: typeof delivery?.createdAt === 'number' ? delivery.createdAt : null,
        updatedAt: typeof delivery?.updatedAt === 'number' ? delivery.updatedAt : null,
        readAt: typeof delivery?.readAt === 'number' ? delivery.readAt : null,
        closedAt: typeof delivery?.closedAt === 'number' ? delivery.closedAt : null,
      })),
    )
  }

  /**
   * Answer the manual trigger.
   *
   * The panel's trigger button is the only caller of the `manual` source. The
   * route maps the form values onto the source's own field names, hands the
   * raw payload to the source, and lets the executor open the flow.
   *
   * @param {object} response - the outbound response
   * @param {object} body - the request body
   * @returns {Promise<void>} resolves once the response is written
   */
  async function trigger(response, body) {
    const subjectKind = readString(body.subjectKind)
    const subjectId = readString(body.subjectId)
    const title = readString(body.title)
    const prompt = readString(body.prompt)
    const workspacePath = readString(body.workspacePath)
    const workflow = readString(body.workflow)
    const model = body.model

    /** @type {Record<string, unknown>} */
    const payload = {
      subject: { kind: subjectKind ?? '', id: subjectId ?? '' },
      title: title ?? '',
      prompt: prompt ?? '',
      workspacePath: workspacePath ?? '',
    }
    if (workflow !== undefined) payload.workflow = workflow
    if (model !== undefined) payload.model = model

    if (typeof sources?.ingest !== 'function') {
      respondError(response, 500, 'internal_error', 'the source registry cannot ingest manual events')
      return
    }

    const ingested = sources.ingest(MANUAL_SOURCE_ID, payload)
    if (!isPlainObject(ingested) || ingested.ok !== true || !isPlainObject(ingested.event)) {
      const error = isPlainObject(ingested) ? ingested.error : undefined
      if (error instanceof EventValidationError) {
        respondError(response, 400, 'invalid_request', error.issues.join('; '))
        return
      }
      const detail = error instanceof Error ? error.message : 'the manual source rejected the request'
      respondError(response, 400, 'invalid_request', detail)
      return
    }

    const outcome = await executor.handleEvent(ingested.event)
    // The run token binds a native session to a step inside the host. It is
    // not part of the panel's answer.
    const { runToken: _runToken, ...rest } = isPlainObject(outcome) ? outcome : {}
    respondOk(response, { event: { ...ingested.event }, outcome: rest })
  }

  /* ---------------------------------------------------------------------- *
   * The API prefix handler
   * ---------------------------------------------------------------------- */

  /**
   * Handle one request below the API prefix.
   *
   * @param {object} request - the inbound request
   * @param {object} response - the outbound response
   * @returns {Promise<void>} resolves once the response is written
   */
  async function handleApi(request, response) {
    const denial = admitRequest(connection, request)
    if (denial !== null) {
      respondError(response, denial.status, denial.code, denial.message)
      return
    }

    let url
    try {
      url = new URL(request.url ?? '/', 'http://flowboard.local')
    } catch {
      respondError(response, 400, 'invalid_request', 'request url could not be parsed')
      return
    }

    const pathname = url.pathname
    if (pathname !== API_PREFIX && !pathname.startsWith(`${API_PREFIX}/`)) {
      respondError(response, 404, 'not_found', `no such endpoint: ${pathname}`)
      return
    }
    const rest = pathname.slice(API_PREFIX.length)
    const segments = rest.split('/').filter((segment) => segment !== '')

    const method = typeof request.method === 'string' ? request.method.toUpperCase() : 'GET'

    if (segments.length === 0) {
      respondError(response, 404, 'not_found', 'no such endpoint: /flowboard/api')
      return
    }

    const head = segments[0]

    if (head === 'sources' && segments.length === 1) {
      if (method !== 'GET') {
        drainRequest(request)
        methodNotAllowed(response, 'GET')
        return
      }
      drainRequest(request)
      listSources(response)
      return
    }

    if (head === 'sources' && segments.length === 3 && segments[2] === 'toggle') {
      if (method !== 'POST') {
        drainRequest(request)
        methodNotAllowed(response, 'POST')
        return
      }
      const body = await readJsonBody(request)
      if (!body.ok) {
        respondError(response, body.status, body.code, body.message)
        return
      }
      toggleSource(response, decodeURIComponent(segments[1]), body.value)
      return
    }

    if (head === 'workflows' && segments.length === 1) {
      if (method !== 'GET') {
        drainRequest(request)
        methodNotAllowed(response, 'GET')
        return
      }
      drainRequest(request)
      listWorkflows(response)
      return
    }

    if (head === 'flows' && segments.length === 1) {
      if (method !== 'GET') {
        drainRequest(request)
        methodNotAllowed(response, 'GET')
        return
      }
      drainRequest(request)
      listFlows(response)
      return
    }

    if (head === 'flows' && segments.length === 3 && segments[2] === 'retry') {
      if (method !== 'POST') {
        drainRequest(request)
        methodNotAllowed(response, 'POST')
        return
      }
      retryFlow(response, decodeURIComponent(segments[1]))
      return
    }

    if (head === 'events' && segments.length === 1) {
      if (method !== 'GET') {
        drainRequest(request)
        methodNotAllowed(response, 'GET')
        return
      }
      drainRequest(request)
      await listEvents(response, url)
      return
    }

    if (head === 'deliveries' && segments.length === 1) {
      if (method !== 'GET') {
        drainRequest(request)
        methodNotAllowed(response, 'GET')
        return
      }
      drainRequest(request)
      listDeliveries(response)
      return
    }

    if (head === 'trigger' && segments.length === 1) {
      if (method !== 'POST') {
        drainRequest(request)
        methodNotAllowed(response, 'POST')
        return
      }
      const body = await readJsonBody(request)
      if (!body.ok) {
        respondError(response, body.status, body.code, body.message)
        return
      }
      await trigger(response, body.value)
      return
    }

    respondError(response, 404, 'not_found', `no such endpoint: ${pathname}`)
  }

  /**
   * Answer a request that used the wrong method.
   *
   * @param {object} response - the outbound response
   * @param {string} allow - the methods this endpoint accepts
   * @returns {void}
   */
  function methodNotAllowed(response, allow) {
    if (typeof response.setHeader === 'function') response.setHeader('allow', allow)
    respondError(response, 405, 'method_not_allowed', `this endpoint accepts ${allow}`)
  }

  /* ---------------------------------------------------------------------- *
   * The ingest handler
   * ---------------------------------------------------------------------- */

  /**
   * Handle one ingress request.
   *
   * The two fences come first: the socket must be loopback and the request
   * must carry the source's token. Only then is the body normalized and
   * handed to the executor.
   *
   * @param {object} request - the inbound request
   * @param {object} response - the outbound response
   * @returns {Promise<void>} resolves once the response is written
   */
  async function handleIngest(request, response) {
    if (typeof request.method === 'string' && request.method.toUpperCase() !== 'POST') {
      drainRequest(request)
      methodNotAllowed(response, 'POST')
      return
    }

    const fence = checkLoopbackAndToken(request, ingestToken)
    if (fence === 403) {
      respondError(response, 403, 'forbidden', 'this ingress only accepts requests from this machine')
      return
    }
    if (fence === 401) {
      respondError(response, 401, 'unauthorized', 'the ingress token is missing or wrong')
      return
    }

    const body = await readJsonBody(request)
    if (!body.ok) {
      respondError(response, body.status, body.code, body.message)
      return
    }

    const normalized = tryNormalizeEvent(body.value, {
      defaults: { kind: LOOPBACK_SOURCE_KIND, source: LOOPBACK_SOURCE_ID },
    })
    if (!normalized.ok) {
      respondError(response, 400, 'invalid_request', normalized.error.issues.join('; '))
      return
    }

    const outcome = await executor.handleEvent(normalized.event)
    const { runToken: _runToken, ...rest } = isPlainObject(outcome) ? outcome : {}
    respondOk(response, { accepted: true, event: { ...normalized.event }, outcome: rest }, 202)
  }

  /* ---------------------------------------------------------------------- *
   * Registration
   * ---------------------------------------------------------------------- */

  const apiRoute = {
    kind: 'prefix',
    path: API_PREFIX,
    auth: API_AUTH,
    handler: async (request, response) => {
      try {
        await handleApi(request, response)
      } catch (error) {
        logWarn(logger, `[flowboard] the api route failed: ${error instanceof Error ? error.message : String(error)}`)
        if (!response.headersSent) {
          respondError(response, 500, 'internal_error', 'the request could not be handled')
        }
      }
    },
  }

  const ingestRoute = {
    kind: 'exact',
    path: INGEST_PATH,
    auth: INGEST_AUTH,
    handler: async (request, response) => {
      try {
        await handleIngest(request, response)
      } catch (error) {
        logWarn(logger, `[flowboard] the ingest route failed: ${error instanceof Error ? error.message : String(error)}`)
        if (!response.headersSent) {
          respondError(response, 500, 'internal_error', 'the request could not be handled')
        }
      }
    },
  }

  const routes = [apiRoute, ingestRoute]
  /** @type {(() => void)[]} */
  const disposers = []

  if (isPlainObject(webServer) && typeof webServer.register === 'function') {
    for (const route of routes) {
      const dispose = webServer.register(route)
      if (typeof dispose === 'function') disposers.push(dispose)
    }
  }

  return {
    /**
     * The registered routes: the API prefix and the ingress.
     *
     * @type {object[]}
     */
    routes,
    /**
     * Withdraw every route this layer registered.
     *
     * @returns {void}
     */
    dispose() {
      while (disposers.length > 0) {
        const dispose = disposers.pop()
        try {
          dispose?.()
        } catch {
          // A disposer that throws must not block the others.
        }
      }
    },
  }
}
