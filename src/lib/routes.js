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
 * - The run token of a step the panel did not ask for. The trigger endpoint
 *   never echoes the token of the step it opened, because the panel did not
 *   ask for a step. The retry endpoint (P2-5) is the one exception: a retry
 *   is a request for a named step, and the token of that step is the answer.
 *
 * ## Boundaries
 *
 * - **No flow-file reads or writes in a handler.** Every workflow view comes
 *   from the injected `flows` or `executor`; the one exception is the user
 *   override directory, which is read and written through the injected
 *   {@link createFlowOverrideStore} (see `deps.flowOverrides`). The system
 *   flow directory is never a write target.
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

import fs from 'node:fs'
import { ERROR_CAUSES } from './engine.js'
import os from 'node:os'
import pathModule from 'node:path'

import {
  applyFlowOverride,
  createFlowOverrideStore,
  defaultUserFlowsDir,
  validateFlowSpec,
  FLOW_NAME_PATTERN,
  OVERRIDE_FIELDS,
} from './flows.js'
import {
  EventValidationError,
  LOOPBACK_SOURCE_ID,
  LOOPBACK_SOURCE_KIND,
  MANUAL_SOURCE_ID,
  checkLoopbackAndToken,
  tryNormalizeEvent,
} from './sources.js'
import { hostDefault, matchesDefault } from './permissions.js'
import { redactSecretKeys } from './http-poll.js'
import { sourceKindRegistry } from './source-kinds.js'
import { auditSecretValues } from './audit.js'
import {
  FS_WATCH_KIND,
  HTTP_POLL_KIND,
  SourcesConfigError,
  createSourcesConfigStore,
  isBuiltinSourceId,
  validateSourceDef,
} from './sources-config.js'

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
  { method: 'GET', path: '/workflows/:name/override', id: 'getWorkflowOverride' },
  { method: 'PUT', path: '/workflows/:name/override', id: 'putWorkflowOverride' },
  { method: 'GET', path: '/flows', id: 'listFlows' },
  { method: 'POST', path: '/flows/:id/retry', id: 'retryFlow' },
  { method: 'GET', path: '/events', id: 'listEvents' },
  { method: 'GET', path: '/deliveries', id: 'listDeliveries' },
  { method: 'POST', path: '/trigger', id: 'trigger' },
])

/**
 * The source-management endpoints of the API prefix (P2-1).
 *
 * These endpoints live in their own table because they need a **sources
 * configuration store**: the panel can create, change and remove sources,
 * so the source list is a file the user owns rather than a constant in the
 * code. `POST /sources/:id/toggle` is the one source endpoint of the P1
 * table — it existed before the store did, and it keeps working without
 * one.
 *
 * Without a store the endpoints below refuse: `POST /sources` answers
 * **405** (the resource offers `GET` only in that build) and the three
 * per-source endpoints answer **501**. Neither pretends to have stored
 * something.
 */
export const SOURCE_ENDPOINTS = Object.freeze([
  { method: 'POST', path: '/sources', id: 'createSource' },
  { method: 'POST', path: '/sources/:id/update', id: 'updateSource' },
  { method: 'POST', path: '/sources/:id/remove', id: 'removeSource' },
  { method: 'POST', path: '/sources/:id/test', id: 'testSource' },
])

/* -------------------------------------------------------------------------- *
 * Small helpers
 * -------------------------------------------------------------------------- */

/**
 * Whether a value is a plain object (not null, not an array).
 *
 * Exported because the conversational configuration tool reuses the very
 * same view and validation helpers: the tool must never grow a second
 * definition of what a response looks like.
 *
 * @param {unknown} value - candidate value
 * @returns {boolean} true for plain objects
 */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read a trimmed non-empty string.
 *
 * @param {unknown} value - candidate value
 * @returns {string | undefined} the trimmed string, or undefined when unusable
 */
export function readString(value) {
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
 * Read the Peer one admission answer admitted.
 *
 * The host answers `{ peer }` for an admitted request, and the Peer carries
 * the principal of the caller. The legacy `requestRejection()` spelling
 * answers a bare status and carries no Peer: the caller identity is then
 * unknown, and an endpoint that fences on it must refuse.
 *
 * @param {unknown} result - the admission answer
 * @returns {object | undefined} the Peer, or undefined when the answer carries none
 */
function readAdmissionPeer(result) {
  if (!isPlainObject(result)) return undefined
  const peer = result.peer
  if (!isPlainObject(peer)) return undefined
  return peer
}

/**
 * Whether one Peer speaks for the owner of this Host.
 *
 * The owner is the local user. Every other principal — a share viewer, a
 * remote caller — is somebody else, and an endpoint that only the owner may
 * call must refuse them.
 *
 * @param {unknown} peer - the Peer of the admitted request
 * @returns {boolean} true when the Peer speaks for the owner
 */
function isOwnerPeer(peer) {
  if (!isPlainObject(peer)) return false
  const principal = peer.principal
  if (!isPlainObject(principal)) return false
  return readString(principal.kind) === 'owner'
}

/**
 * Refuse a write to the sources configuration from anybody but the owner.
 *
 * The panel reads through an admitted Peer; writing what the scheduler runs
 * is the owner's call, exactly like saving a workflow override or retrying a
 * flow. A share viewer, a remote caller, or an admitted request that carries
 * no Peer at all is refused with **403** before its body is read.
 *
 * @param {object} response - the outbound response
 * @param {object} request - the inbound request
 * @param {object | undefined} peer - the Peer of the admitted request
 * @param {string} what - the action named in the refusal message
 * @returns {boolean} true when the request was refused
 */
function refuseSourceWriteForNonOwner(response, request, peer, what) {
  if (isOwnerPeer(peer)) return false
  drainRequest(request)
  respondError(response, 403, 'forbidden', `only the owner of this host may ${what}`)
  return true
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
 * @returns {{ denial: Denial | null, peer: object | undefined }} the refusal and the Peer of the admitted request
 */
function admitRequest(connection, request) {
  if (!isPlainObject(connection)) return { denial: denialOf(503), peer: undefined }
  const headers = request?.headers ?? {}

  if (typeof connection.requestRejection === 'function') {
    try {
      const result = connection.requestRejection({ headers })
      return { denial: normalizeAdmission(result), peer: readAdmissionPeer(result) }
    } catch {
      return { denial: denialOf(503), peer: undefined }
    }
  }

  if (typeof connection.admit === 'function') {
    try {
      const result = connection.admit({ headers, method: request?.method, url: request?.url })
      return { denial: normalizeAdmission(result), peer: readAdmissionPeer(result) }
    } catch {
      return { denial: denialOf(503), peer: undefined }
    }
  }

  return { denial: denialOf(503), peer: undefined }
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
export function toWorkflowView(spec, error) {
  const steps = []
  for (const [name, step] of Object.entries(isPlainObject(spec?.steps) ? spec.steps : {})) {
    const definition = isPlainObject(step) ? step : {}
    const onFail = definition.on_fail
    steps.push({
      name,
      on_pass: readString(definition.on_pass) ?? null,
      on_fail: typeof onFail === 'string' ? onFail : isPlainObject(onFail)
        ? Object.fromEntries(Object.entries(onFail).filter(([,dest])=>typeof dest === 'string')) : null,
      on_failKeys: isPlainObject(onFail) ? Object.keys(onFail) : [],
      max_runs: typeof definition.max_runs === 'number' ? definition.max_runs : null,
      once: typeof definition.once === 'boolean' ? definition.once : null,
      timeout: readString(definition.timeout) ?? null,
      retryTarget: readString(definition.retryTarget) ?? null,
      attempts: typeof definition.attempts === 'number' && Number.isInteger(definition.attempts)
        ? definition.attempts
        : null,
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
 * A flow record does not carry the live session: the host binds a run token
 * to its native session *after* the step was dispatched, and writes the id
 * only into `pendingRuns[token].sessionId`. The panel therefore gets the id
 * from the run of this flow's current round that has not been superseded.
 * A record's own `sessionId` is only used when no pending-run ledger was
 * handed in, so a session from an earlier round never leaks into the view.
 *
 * @param {object} record - the flow record from the ledger
 * @param {unknown} [pendingRuns] - the ledger's pending runs, keyed by run token
 * @returns {object} the flow view
 */
export function toFlowView(record, pendingRuns) {
  const subject = isPlainObject(record?.subject)
    ? { kind: readString(record.subject.kind) ?? null, id: readString(record.subject.id) ?? null }
    : null
  const view = {
    id: readString(record?.id) ?? null,
    subject,
    ...(() => {
      const title = readString(record?.title)
      return title === undefined ? {} : { title }
    })(),
    workflow: readString(record?.workflow) ?? null,
    status: readString(record?.status) ?? null,
    currentStep: readString(record?.currentStep) ?? null,
    round: typeof record?.round === 'number' ? record.round : null,
    updatedAt: typeof record?.updatedAt === 'number' ? record.updatedAt : null,
    steps: isPlainObject(record?.steps) ? record.steps : {},
    attachmentPaths: Array.isArray(record?.attachmentPaths) ? record.attachmentPaths : [],
    retryTarget: readString(record?.retryTarget) ?? null,
    attempts: typeof record?.attempts === 'number' && Number.isInteger(record.attempts)
      ? record.attempts
      : null,
  }
  if (view.status === 'waiting_human' && ERROR_CAUSES.includes(record.errorCause)) {
    view.errorCause = record.errorCause
  }
  const sessionId = isPlainObject(pendingRuns)
    ? currentRoundSessionId(record, pendingRuns)
    : readString(record?.sessionId)
  if (sessionId !== undefined) view.sessionId = sessionId
  return view
}

/**
 * Find the native session of the flow's current round.
 *
 * A run belongs to the current round when its `flowId` matches, its `round`
 * matches the record's round, and it was not superseded by a retry. Runs
 * without a round are read as round 1, the round a flow is opened in. A run
 * with a session is preferred over one that has not been bound yet, so a
 * half-bound ledger still answers with the session the panel can open.
 *
 * @param {object} record - the flow record from the ledger
 * @param {unknown} pendingRuns - the ledger's pending runs, keyed by run token
 * @returns {string | undefined} the session id, or undefined when there is none
 */
function currentRoundSessionId(record, pendingRuns) {
  if (!isPlainObject(pendingRuns)) return undefined
  const flowId = readString(record?.id)
  if (flowId === undefined) return undefined
  const round = typeof record?.round === 'number' ? record.round : 1
  for (const entry of Object.values(pendingRuns)) {
    if (!isPlainObject(entry)) continue
    if (entry.superseded === true) continue
    if (readString(entry.flowId) !== flowId) continue
    const entryRound = typeof entry.round === 'number' ? entry.round : 1
    if (entryRound !== round) continue
    const sessionId = readString(entry.sessionId)
    if (sessionId !== undefined) return sessionId
  }
  return undefined
}

/**
 * Parse one audit line.
 *
 * @param {unknown} line - the raw line
 * @returns {object | null} the record, or null when the line is not a record
 */
export function parseAuditLine(line) {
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
export function parseLimit(raw) {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_EVENT_LIMIT
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) return DEFAULT_EVENT_LIMIT
  return Math.min(value, MAX_EVENT_LIMIT)
}

/* -------------------------------------------------------------------------- *
 * Shared source helpers
 *
 * The tool and the panel API both go through this layer. Keeping the
 * helpers here (rather than inside `createRoutes`) means a conversationally
 * created source is validated, stored, redacted and probed by exactly the
 * same code as a source created by clicking the panel.
 * -------------------------------------------------------------------------- */

/**
 * Find one source in the loaded configuration.
 *
 * @param {object} config - the loaded configuration
 * @param {string} id - the source id
 * @returns {object | undefined} the source
 */
export function findSource(config, id) {
  const list = Array.isArray(config?.sources) ? config.sources : []
  return list.find((entry) => readString(entry?.id) === id)
}

/**
 * The message of a failed configuration write.
 *
 * The message never carries a value: the definition that failed may hold
 * the very literal the validator refused.
 *
 * @param {unknown} error - the failure
 * @returns {string} the message
 */
export function configErrorMessage(error) {
  if (error instanceof SourcesConfigError) return error.message
  if (error instanceof Error) return error.message
  return 'the sources configuration could not be written'
}

/**
 * The values of the environment variables one source references.
 *
 * A definition only ever names a credential; it never holds one. But a
 * probe that echoes a response body could put the credential back into the
 * answer under a key that does not look like a secret, so the values the
 * source points at are collected here and scrubbed out of the answer.
 *
 * @param {object} source - the source definition
 * @returns {string[]} the referenced values
 */
export function referencedSecretValues(source) {
  const names = []
  const tokenEnv = readString(source?.tokenEnv)
  if (tokenEnv !== undefined) names.push(tokenEnv)
  const headerEnv = readString(source?.tokenHeader?.env)
  if (headerEnv !== undefined) names.push(headerEnv)

  const values = []
  for (const name of names) {
    let value
    try {
      value = process.env?.[name]
    } catch {
      value = undefined
    }
    // A short value would scrub ordinary text, so it is left alone.
    if (typeof value === 'string' && value.length >= 8) values.push(value)
  }
  return values
}

/**
 * Remove the given secrets from a payload.
 *
 * @param {unknown} payload - the payload
 * @param {string[]} values - the secrets to remove
 * @returns {unknown} the payload, without the secrets
 */
export function scrubSecretValues(payload, values) {
  if (values.length === 0) return payload
  let text
  try {
    text = JSON.stringify(payload)
  } catch {
    return payload
  }
  let scrubbed = text
  for (const value of values) {
    if (value === '') continue
    scrubbed = scrubbed.split(value).join('[redacted]')
  }
  try {
    return JSON.parse(scrubbed)
  } catch {
    // The scrubbed text is not JSON any more: the payload is dropped
    // rather than answered with something half-scrubbed. Keep the failure in
    // the shared envelope shape so a tool output schema check cannot reject it.
    return { ok: false, error: { code: 'internal_error', message: 'the probe answer could not be scrubbed' } }
  }
}

/**
 * The definition of one source, redacted for a caller.
 *
 * The panel pre-fills its edit form with this definition, so the caller
 * sees what is configured — but never a credential and never the secret
 * part of a URL.
 *
 * @param {object} source - the source of the configuration
 * @returns {object} the redacted definition
 */
export function toRedactedDefinition(source) {
  const definition = {}
  for (const [key, value] of Object.entries(isPlainObject(source) ? source : {})) {
    if (key === 'error') continue
    if (key === 'tokenEnv' || key === 'tokenHeader') {
      definition[key] = value
      continue
    }
    definition[key] = redactSecretKeys(value)
  }

  const url = readString(definition.url)
  if (url !== undefined) definition.url = stripUrlCredentials(url)

  const header = definition.tokenHeader
  if (isPlainObject(header)) {
    const safe = {}
    if (readString(header.name) !== undefined) safe.name = readString(header.name)
    if (readString(header.env) !== undefined) safe.env = readString(header.env)
    definition.tokenHeader = safe
  }

  const watch = readString(definition.watch)
  if (watch !== undefined) definition.watchRelative = watchRelativeOf(watch, readString(definition.workspacePath))

  return definition
}

/**
 * The relative form of a watched directory.
 *
 * @param {string} watch - the absolute watched directory
 * @param {string | undefined} workspacePath - the workspace directory
 * @returns {string} the relative path
 */
export function watchRelativeOf(watch, workspacePath) {
  const bases = []
  if (workspacePath !== undefined) bases.push(workspacePath)
  bases.push(os.homedir())
  for (const base of bases) {
    const relative = pathModule.relative(pathModule.resolve(base), pathModule.resolve(watch))
    if (relative === '') continue
    if (relative.startsWith('..') || pathModule.isAbsolute(relative)) continue
    return relative.split(pathModule.sep).join('/')
  }
  return pathModule.basename(pathModule.resolve(watch))
}

/**
 * Remove the credentials from a URL.
 *
 * @param {string} value - the URL
 * @returns {string} the URL without its credentials
 */
export function stripUrlCredentials(value) {
  try {
    const url = new URL(value)
    url.username = ''
    url.password = ''
    return url.toString()
  } catch {
    return value
  }
}

/**
 * Render one source of the configuration as a caller-safe view.
 *
 * The view never carries a credential: the definitions only ever hold the
 * *name* of an environment variable, and anything else that looks like a
 * secret is redacted on the way out.
 *
 * @param {object} source - the source of the configuration
 * @param {object} [stats] - the registry bookkeeping of that source
 * @returns {object} the view
 */
export function toSourceView(source, stats) {
  const view = {
    id: readString(source?.id) ?? '',
    kind: readString(source?.kind) ?? '',
    label: readString(source?.label) ?? readString(source?.id) ?? '',
    enabled: source?.enabled !== false,
    lastEventAt: typeof stats?.lastEventAt === 'number' ? stats.lastEventAt : null,
    lastError: readString(stats?.lastError) ?? null,
    eventCount: typeof stats?.eventCount === 'number' ? stats.eventCount : 0,
  }
  if (readString(source?.error) !== undefined) view.error = readString(source.error)

  const tokenEnvName = readString(source?.tokenHeader?.env) ?? readString(source?.tokenEnv)
  if (tokenEnvName !== undefined) view.tokenEnvName = tokenEnvName
  view.tokenEnvConfigured = tokenEnvName !== undefined

  // The built-in sources carry only their label and their flag; there is
  // nothing else for the caller to pre-fill.
  if (isBuiltinSourceId(view.id)) {
    view.definition = { label: view.label, enabled: view.enabled }
  } else {
    view.definition = toRedactedDefinition(source)
  }

  return view
}

/**
 * Build the answer of the source test.
 *
 * The envelope is **closed and shared** by both kinds of source. Every key
 * except `id`, `ok` and `latencyMs` is optional and is dropped when the
 * probe did not report it — or reported it in the wrong shape.
 *
 * @param {string} id - the source id
 * @param {object} outcome - what the probe returned
 * @param {boolean} ok - whether the probe worked
 * @param {number} latencyMs - how long the probe took
 * @returns {object} the answer
 */
export function toProbeView(id, outcome, ok, latencyMs) {
  const view = { id, ok, latencyMs }
  const source = isPlainObject(outcome) ? outcome : {}

  if (typeof source.status === 'number') view.status = source.status
  if (typeof source.bytes === 'number') view.bytes = source.bytes
  if (typeof source.matched === 'number') view.matched = source.matched
  if (typeof source.total === 'number') view.total = source.total
  if (typeof source.alive === 'boolean') view.alive = source.alive

  const watch = readString(source.watch)
  if (watch !== undefined) view.watch = watch
  const watchRelative = readString(source.watchRelative)
  if (watchRelative !== undefined) view.watchRelative = watchRelative

  if (Array.isArray(source.recentChanges)) {
    view.recentChanges = source.recentChanges
      .filter((item) => typeof item === 'string')
      .slice(0, 10)
  }

  // The preview is a glimpse, not a copy: at most two entries, each cut
  // short.
  if (Array.isArray(source.preview)) {
    view.preview = source.preview.slice(0, 2).map((item) => previewTextOf(item))
  } else if (typeof source.preview === 'string') {
    view.preview = [source.preview.slice(0, 500)]
  }

  const error = probeErrorOf(source.error)
  if (error !== undefined) {
    view.error = error
    // The panel reads the error as a plain string, so the reason is also
    // answered as text. The object stays the contract; the string is the
    // mirror that keeps the reason visible.
    view.errorMessage = error.message
  }

  return view
}

/**
 * Turn one preview entry into text.
 *
 * @param {unknown} item - the entry
 * @returns {string} the text, cut short
 */
function previewTextOf(item) {
  if (typeof item === 'string') return item.slice(0, 500)
  try {
    return JSON.stringify(redactSecretKeys(item), null, 2).slice(0, 500)
  } catch {
    return String(item).slice(0, 500)
  }
}

/**
 * Read the error of a probe answer.
 *
 * @param {unknown} value - the error the probe reported
 * @returns {{ code: string, message: string } | undefined} the error
 */
function probeErrorOf(value) {
  if (isPlainObject(value)) {
    const message = readString(value.message)
    if (message === undefined) return undefined
    return { code: readString(value.code) ?? 'probe_failed', message }
  }
  if (typeof value === 'string') {
    const message = value.trim()
    if (message === '') return undefined
    return { code: 'probe_failed', message }
  }
  return undefined
}

/**
 * Find the system definition behind one workflow name.
 *
 * `flows` may hold the *effective* specs (system + override merged), so the
 * baseline for a write is reconstructed from the system file whenever it is
 * available: an override must be checked against the un-overridden
 * definition. A spec without a usable system file falls back to the
 * injected spec itself.
 *
 * @param {string} name - the workflow name
 * @param {object} spec - the injected effective spec
 * @returns {{ ok: true, spec: object } | { ok: false, message: string }} the baseline
 */
export function systemSpecOf(name, spec) {
  const file = readString(spec?.file)
  if (file !== undefined) {
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (error) {
      return { ok: false, message: `system workflow file could not be read: ${error instanceof Error ? error.message : String(error)}` }
    }
    let raw
    try {
      raw = JSON.parse(text)
    } catch (error) {
      return { ok: false, message: `system workflow file is not valid JSON: ${error instanceof Error ? error.message : String(error)}` }
    }
    const validated = validateFlowSpec(raw, { source: 'system', file })
    if (!validated.ok || validated.spec === null) {
      return { ok: false, message: `system workflow "${name}" is not usable: ${validated.errors.map((entry) => entry.message).join('; ')}` }
    }
    return { ok: true, spec: validated.spec }
  }
  return { ok: true, spec }
}

/**
 * Resolve the loaded flow specs and their errors from the route deps.
 *
 * Three sources, in order of authority: the specs handed in directly, the
 * `{ flows, errors }` shape `loadFlows()` returns, and the executor's own
 * view of the loaded specs. Shared with the tool so both surfaces answer
 * exactly the same workflow list.
 *
 * @param {object} deps - the route/tool dependencies
 * @returns {{ specs: Map<string, object>, errors: object[] }} the specs and the errors
 */
export function resolveFlowViews(deps) {
  if (deps.flows instanceof Map) return { specs: deps.flows, errors: [] }
  if (isPlainObject(deps.flows)) {
    const specs = deps.flows.flows instanceof Map ? deps.flows.flows : new Map()
    const errors = Array.isArray(deps.flows.errors) ? deps.flows.errors : []
    return { specs, errors }
  }
  if (typeof deps.executor?.getFlows === 'function') {
    const specs = deps.executor.getFlows()
    return { specs: specs instanceof Map ? specs : new Map(), errors: [] }
  }
  return { specs: new Map(), errors: [] }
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
 * @param {{ load: () => object, save: (config: object) => Promise<void>, update: (mutate: (config: object) => unknown) => Promise<object>, file?: string }} [deps.sourcesConfig] - the sources configuration store (P2-1); without it the source-management endpoints refuse
 * @param {string} [deps.sourcesConfigDir] - the directory the sources configuration lives in; used when no store is handed in
 * @param {(source: object) => Promise<object>} [deps.probeHttpPoll] - the read-only probe of an `http-poll` source (P2-2)
 * @param {(source: object) => Promise<object>} [deps.probeFsWatch] - the read-only probe of an `fs-watch` source (P2-3)
 * @param {object} [deps.flowOverrides] - the user override directory port; see `createFlowOverrideStore`
 * @param {string} [deps.userFlowsDir] - the user override directory, used when no port is handed in
 * @param {() => object} [deps.reloadFlows] - optional callback after a successful override write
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
  const probeHttpPoll = typeof deps.probeHttpPoll === 'function' ? deps.probeHttpPoll : undefined
  const probeFsWatch = typeof deps.probeFsWatch === 'function' ? deps.probeFsWatch : undefined

  /**
   * The sources configuration store.
   *
   * Three ways to get one, in order of authority: the store handed in
   * directly, the store built from the directory the caller named, and no
   * store at all. The last case is the P1 build: the route layer keeps
   * answering the endpoints it always answered, and the new ones refuse.
   *
   * @returns {{ load: () => object, save: (config: object) => Promise<void>, update: (mutate: (config: object) => unknown) => Promise<object>, file?: string } | null} the store, or null
   */
  function resolveSourcesConfig() {
    if (isPlainObject(deps.sourcesConfig) && typeof deps.sourcesConfig.load === 'function') {
      return deps.sourcesConfig
    }
    if (typeof deps.sourcesConfigDir === 'string' && deps.sourcesConfigDir.trim() !== '') {
      return createSourcesConfigStore(deps.sourcesConfigDir)
    }
    return null
  }

  /**
   * The user override directory port.
   *
   * A port handed in directly wins; otherwise a configured directory is used;
   * otherwise the default `$DSH_HOME/config/flowboard/user-flows`. The port
   * only ever writes inside that directory, never into the system flow
   * directory that `flows` was loaded from.
   *
   * @returns {object} the port
   */
  function resolveFlowOverrides() {
    if (isPlainObject(deps.flowOverrides) && typeof deps.flowOverrides.read === 'function') {
      return deps.flowOverrides
    }
    const configured = readString(deps.userFlowsDir)
    return createFlowOverrideStore(configured ?? defaultUserFlowsDir())
  }

  if (!isPlainObject(executor) || typeof executor.handleEvent !== 'function') {
    throw new TypeError('createRoutes requires an executor with a handleEvent() method')
  }

  /** The loaded flow specs and their errors, shared with the config tool. */
  const resolveFlows = () => resolveFlowViews(deps)

  /* ---------------------------------------------------------------------- *
   * The panel endpoints
   * ---------------------------------------------------------------------- */

  /**
   * Read the bookkeeping the registry keeps about one source.
   *
   * @param {string} id - the source id
   * @returns {object | undefined} the bookkeeping
   */
  function sourceStatsOf(id) {
    if (typeof sources?.listSourceInfo !== 'function') return undefined
    const listed = sources.listSourceInfo()
    if (!Array.isArray(listed)) return undefined
    return listed.find((entry) => readString(entry?.id) === id)
  }

  /**
   * Answer the sources list.
   *
   * With a configuration store the answer comes from the file: the built-in
   * sources plus the user sources, each with the `error` field when its
   * definition is not usable. Without one the answer comes from the
   * registry, which is the P1 behaviour.
   *
   * @param {object} response - the outbound response
   * @returns {void}
   */
  function listSources(response) {
    const configStore = resolveSourcesConfig()
    if (configStore === null) {
      const listed = typeof sources?.listSourceInfo === 'function' ? sources.listSourceInfo() : []
      respondOk(response, Array.isArray(listed) ? listed : [])
      return
    }

    let config
    try {
      config = configStore.load()
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      respondError(response, 500, 'internal_error', `the sources configuration could not be read: ${detail}`)
      return
    }

    const list = Array.isArray(config?.sources) ? config.sources : []
    const views = list.map((source) => {
      const view = toSourceView(source, sourceStatsOf(readString(source?.id) ?? ''))
      // The last fence: the values of the environment variables the source
      // points at are scrubbed out of the whole view, so a definition that
      // quotes a credential somewhere the redactor does not recognize still
      // cannot leak it.
      return scrubSecretValues(view, referencedSecretValues(source))
    })
    respondOk(response, views)
  }

  /**
   * Answer the source toggle.
   *
   * With a configuration store the new state is written to the file, so it
   * survives a restart; the registry is told as well, so the running build
   * agrees with the file. Without one the registry alone decides, which is
   * the P1 behaviour.
   *
   * @param {object} response - the outbound response
   * @param {string} id - the source id
   * @param {object} body - the request body
   * @returns {Promise<void>} resolves once the response is written
   */
  async function toggleSource(response, id, body) {
    const enabled = body.enabled
    if (typeof enabled !== 'boolean') {
      respondError(response, 400, 'invalid_request', 'enabled must be a boolean')
      return
    }

    const configStore = resolveSourcesConfig()
    if (configStore === null) {
      const known = typeof sources?.has === 'function' ? sources.has(id) : sourceIsKnown(id)
      if (!known) {
        respondError(response, 404, 'not_found', `unknown source: ${id}`)
        return
      }
      const applied = sources.setEnabled(id, enabled)
      respondOk(response, { id, enabled: applied === true })
      return
    }

    let stored
    try {
      stored = await configStore.update((config) => {
        const source = findSource(config, id)
        if (source === undefined) return config
        source.enabled = enabled
        return config
      })
    } catch (error) {
      respondError(response, 500, 'internal_error', configErrorMessage(error))
      return
    }

    const source = findSource(stored, id)
    if (source === undefined) {
      respondError(response, 404, 'not_found', `unknown source: ${id}`)
      return
    }

    // The registry is told as well, so the running build agrees with the
    // file. A registry that does not know the source is not an error: the
    // file is the truth.
    if (typeof sources?.setEnabled === 'function') {
      try {
        sources.setEnabled(id, source.enabled === true)
      } catch {
        // A registry that throws must not undo a write that already landed.
      }
    }
    respondOk(response, { id, enabled: source.enabled === true })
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
   * Answer the source creation.
   *
   * The body is a source definition; it is validated before anything is
   * written, and a definition that holds a literal credential is refused.
   *
   * @param {object} response - the outbound response
   * @param {object} body - the request body
   * @returns {Promise<void>} resolves once the response is written
   */
  async function createSource(response, body) {
    const configStore = resolveSourcesConfig()
    if (configStore === null) {
      respondError(
        response,
        501,
        'not_implemented',
        'this build cannot store source definitions: the sources configuration is not available',
      )
      return
    }

    const definition = isPlainObject(body.source) ? body.source : body
    const validated = validateSourceDef(definition, { mode: 'create' })
    if (!validated.ok) {
      respondError(response, 400, 'invalid_request', validated.errors.join('; '))
      return
    }

    let stored
    try {
      stored = await configStore.update((config) => {
        const list = Array.isArray(config?.sources) ? config.sources : []
        if (list.some((entry) => readString(entry?.id) === validated.source.id)) return config
        return { ...config, sources: [...list, validated.source] }
      })
    } catch (error) {
      respondError(response, 500, 'internal_error', configErrorMessage(error))
      return
    }

    const source = findSource(stored, validated.source.id)
    if (source === undefined) {
      respondError(response, 500, 'internal_error', 'the source could not be stored')
      return
    }
    respondOk(response, toSourceView(source, sourceStatsOf(validated.source.id)), 201)
  }

  /**
   * Answer the source update.
   *
   * A built-in source keeps its id and its kind: only its label and its
   * enabled flag may change. A user source keeps its id and its kind too —
   * a kind change would silently swap the source's whole meaning.
   *
   * @param {object} response - the outbound response
   * @param {string} id - the source id
   * @param {object} body - the request body
   * @returns {Promise<void>} resolves once the response is written
   */
  async function updateSource(response, id, body) {
    const configStore = resolveSourcesConfig()
    if (configStore === null) {
      respondError(
        response,
        501,
        'not_implemented',
        'this build cannot store source definitions: the sources configuration is not available',
      )
      return
    }

    let config
    try {
      config = configStore.load()
    } catch (error) {
      respondError(response, 500, 'internal_error', configErrorMessage(error))
      return
    }

    const previous = findSource(config, id)
    if (previous === undefined) {
      respondError(response, 404, 'not_found', `unknown source: ${id}`)
      return
    }

    const definition = isPlainObject(body.source) ? body.source : body
    const validated = validateSourceDef(definition, { mode: 'update', previous })
    if (!validated.ok) {
      respondError(response, 400, 'invalid_request', validated.errors.join('; '))
      return
    }

    let stored
    try {
      stored = await configStore.update((current) => {
        const list = Array.isArray(current?.sources) ? current.sources : []
        const index = list.findIndex((entry) => readString(entry?.id) === id)
        if (index === -1) return current
        const next = [...list]
        next[index] = validated.source
        return { ...current, sources: next }
      })
    } catch (error) {
      respondError(response, 500, 'internal_error', configErrorMessage(error))
      return
    }

    const source = findSource(stored, id)
    if (source === undefined) {
      respondError(response, 404, 'not_found', `unknown source: ${id}`)
      return
    }
    respondOk(response, toSourceView(source, sourceStatsOf(id)))
  }

  /**
   * Answer the source removal.
   *
   * The built-in sources cannot be removed: they are part of the plugin, not
   * part of the user's configuration.
   *
   * @param {object} response - the outbound response
   * @param {string} id - the source id
   * @returns {Promise<void>} resolves once the response is written
   */
  async function removeSource(response, id) {
    const configStore = resolveSourcesConfig()
    if (configStore === null) {
      respondError(
        response,
        501,
        'not_implemented',
        'this build cannot store source definitions: the sources configuration is not available',
      )
      return
    }

    if (isBuiltinSourceId(id)) {
      respondError(response, 409, 'conflict', `the built-in source "${id}" cannot be removed`)
      return
    }

    let config
    try {
      config = configStore.load()
    } catch (error) {
      respondError(response, 500, 'internal_error', configErrorMessage(error))
      return
    }

    if (findSource(config, id) === undefined) {
      respondError(response, 404, 'not_found', `unknown source: ${id}`)
      return
    }

    let stored
    try {
      stored = await configStore.update((current) => {
        const list = Array.isArray(current?.sources) ? current.sources : []
        return { ...current, sources: list.filter((entry) => readString(entry?.id) !== id) }
      })
    } catch (error) {
      respondError(response, 500, 'internal_error', configErrorMessage(error))
      return
    }

    respondOk(response, { id, removed: findSource(stored, id) === undefined })
  }

  /**
   * Answer the source test.
   *
   * The probe is **read-only**: it never opens a flow and never creates a
   * session. It asks the source's own probe — `probeHttpPoll` for an
   * `http-poll` source, `probeFsWatch` for an `fs-watch` source — and
   * answers with what came back. The answer is redacted, so a probe that
   * echoes a response header never puts a credential in the panel.
   *
   * @param {object} response - the outbound response
   * @param {string} id - the source id
   * @returns {Promise<void>} resolves once the response is written
   */
  async function testSource(response, id) {
    const configStore = resolveSourcesConfig()
    if (configStore === null) {
      respondError(
        response,
        501,
        'not_implemented',
        'this build cannot test source definitions: the sources configuration is not available',
      )
      return
    }

    let config
    try {
      config = configStore.load()
    } catch (error) {
      respondError(response, 500, 'internal_error', configErrorMessage(error))
      return
    }

    const source = findSource(config, id)
    if (source === undefined) {
      respondError(response, 404, 'not_found', `unknown source: ${id}`)
      return
    }

    const kind = readString(source.kind)
    const probe =
      kind === HTTP_POLL_KIND
        ? probeHttpPoll
        : kind === FS_WATCH_KIND
          ? probeFsWatch
          : kind === undefined
            ? undefined
            : sourceKindRegistry.probeOf(kind)
    if (probe === undefined) {
      respondError(
        response,
        501,
        'not_implemented',
        `testing a source of kind "${kind ?? 'unknown'}" is not implemented in this build`,
      )
      return
    }

    let outcome
    let latencyMs
    try {
      // The route layer measures the latency: a probe that answers its own
      // latency would be a number nobody can trust.
      const started = Date.now()
      outcome = await probe({ ...source }, { ctx, hostCtx: ctx })
      latencyMs = Math.max(0, Date.now() - started)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const view = toProbeView(id, { error: { code: 'probe_failed', message: detail } }, false, 0)
      respondOk(response, scrubSecretValues(view, referencedSecretValues(source)))
      return
    }

    const view = toProbeView(id, isPlainObject(outcome) ? outcome : {}, outcome?.ok !== false, latencyMs)
    respondOk(response, scrubSecretValues(view, referencedSecretValues(source)))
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
   * Answer one workflow's user override.
   *
   * A workflow that was never customized answers `null` rather than 404: the
   * panel needs to be able to pre-fill an empty form. A workflow that does not
   * exist at all answers 404.
   *
   * @param {object} response - the outbound response
   * @param {string} name - the workflow name
   * @returns {Promise<void>} resolves once the response is written
   */
  async function getWorkflowOverride(response, name) {
    const { specs } = resolveFlows()
    if (!specs.has(name)) {
      respondError(response, 404, 'not_found', `unknown workflow "${name}"`)
      return
    }

    const port = resolveFlowOverrides()
    const read = await port.read(name)
    if (!read.ok) {
      respondError(response, 500, 'internal_error', read.message)
      return
    }
    respondOk(response, {
      name,
      override: read.raw,
      file: read.file,
      exists: read.raw !== null,
    })
  }

  /**
   * Answer one workflow's override write.
   *
   * The body is the override object itself (or `{ override: … }`). It is
   * checked in two layers, exactly as a file-based override is:
   *
   * 1. `applyFlowOverride` checks the closed field set, that every step in
   *    `steps` already exists, that `entry` names an existing step, and that
   *    every written difference field has a legal value.
   * 2. the merged effective definition is re-validated against all ten rules.
   *
   * Only after both layers pass is anything written, and the only write
   * target is `<userFlowsDir>/<name>.json`. An empty override (`{}`) drops
   * the file, restoring the shipped definition. A derived field
   * (`resolvedPromptFile`) or an unexpected top-level field is refused
   * before the write, so the panel cannot smuggle a full spec into the
   * override directory.
   *
   * @param {object} response - the outbound response
   * @param {string} name - the workflow name
   * @param {object} body - the request body
   * @returns {Promise<void>} resolves once the response is written
   */
  async function putWorkflowOverride(response, name, body) {
    const { specs } = resolveFlows()
    const effective = specs.get(name)
    if (effective === undefined) {
      respondError(response, 404, 'not_found', `unknown workflow "${name}"`)
      return
    }

    const override = isPlainObject(body.override) ? body.override : body
    const illegalTop = Object.keys(override).find((key) => !OVERRIDE_FIELDS.includes(key))
    if (illegalTop !== undefined) {
      respondError(
        response,
        400,
        'invalid_override',
        `override field "${illegalTop}" is not allowed (allowed: ${OVERRIDE_FIELDS.join(', ')})`,
      )
      return
    }
    if (Object.hasOwn(override, 'name') && override.name !== name) {
      respondError(response, 400, 'invalid_override', `override name "${String(override.name)}" must match the workflow "${name}"`)
      return
    }
    if (isPlainObject(override.steps)) {
      for (const patch of Object.values(override.steps)) {
        if (isPlainObject(patch) && Object.hasOwn(patch, 'resolvedPromptFile')) {
          respondError(response, 400, 'invalid_override', 'resolvedPromptFile is a derived field and cannot be written')
          return
        }
      }
    }

    const baseline = systemSpecOf(name, effective)
    if (!baseline.ok) {
      respondError(response, 500, 'internal_error', baseline.message)
      return
    }

    const port = resolveFlowOverrides()
    const file = port.fileOf(name)
    if (file === null) {
      respondError(response, 400, 'invalid_request', `illegal workflow name: ${name}`)
      return
    }

    const applied = applyFlowOverride(baseline.spec, override, { source: 'user', file })
    if (!applied.ok) {
      respondError(
        response,
        400,
        'invalid_override',
        applied.errors.map((entry) => (entry.path === null ? entry.message : `${entry.path}: ${entry.message}`)).join('; '),
      )
      return
    }

    // An empty override restores the shipped definition: dropping the file
    // is the only way to say "no customization" that loadFlows understands.
    const empty = Object.keys(override).length === 0
    try {
      if (empty) await port.remove(name)
      else await port.write(name, override)
    } catch (error) {
      respondError(response, 500, 'internal_error', `the workflow override could not be saved: ${error instanceof Error ? error.message : String(error)}`)
      return
    }

    if (typeof deps.reloadFlows === 'function') {
      try {
        await deps.reloadFlows()
      } catch (error) {
        logWarn(logger, `[flowboard] the flows could not be reloaded after an override write: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    respondOk(response, {
      name,
      override: empty ? null : override,
      file,
      exists: !empty,
      entry: applied.spec.entry,
      steps: Object.keys(applied.spec.steps),
    })
  }

  /**
   * Answer the flow list.
   *
   * The executor is the primary source of the ledger's flow records; the
   * store is the fallback, so the endpoint still answers when the executor
   * does not expose them.
   *
   * The session id comes from the ledger's `pendingRuns`, not from the flow
   * record: the host writes it there when it binds the run token of the
   * current round to a native session.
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
    const pendingRuns = store?.state?.pendingRuns
    const views = records.filter(isPlainObject).map((record) => toFlowView(record, pendingRuns))
    respondOk(response, views)
  }

  /**
   * Answer the flow retry request.
   *
   * The retry re-runs the step the flow is waiting on. The executor owns the
   * decision — which flows may be retried, and what a retry means — so this
   * handler only maps its answer onto the HTTP envelope:
   *
   * | outcome | status | code |
   * | --- | --- | --- |
   * | the step runs again | 200 | — |
   * | no flow carries the id | 404 | `unknown_flow` |
   * | the flow is running, or a retry is in flight | 409 | `flow_busy` |
   * | the flow is finished, abandoned, or not retryable | 409 | `flow_not_retryable` |
   * | the retry was accepted but the step could not start | 409 | `retry_failed` |
   *
   * @param {object} response - the outbound response
   * @param {string} id - the flow id
   * @returns {Promise<void>} resolves once the response is written
   */
  async function retryFlow(response, id) {
    if (typeof executor.retryFlow !== 'function') {
      respondError(
        response,
        501,
        'not_implemented',
        `retrying flow "${id}" is not implemented in this build: the executor carries no retryFlow()`,
      )
      return
    }

    let outcome
    try {
      outcome = await executor.retryFlow(id)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      respondError(response, 500, 'internal_error', `the retry could not be handled: ${detail}`)
      return
    }

    if (!isPlainObject(outcome) || outcome.ok !== true) {
      const code = readString(outcome?.code) ?? 'internal_error'
      const detail = readString(outcome?.detail) ?? `flow "${id}" could not be retried`
      const status = code === 'unknown_flow' ? 404 : 409
      respondError(response, status, code, detail)
      return
    }

    // The answer carries the flow, the step, the round and the run token:
    // the panel shows which step is running now, and the token is what binds
    // that step to its native session.
    respondOk(response, {
      flowId: readString(outcome.flowId) ?? id,
      step: readString(outcome.step) ?? null,
      round: typeof outcome.round === 'number' ? outcome.round : null,
      runToken: readString(outcome.runToken) ?? null,
      sessionId: readString(outcome.sessionId) ?? null,
    })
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
      records.push(scrubSecretValues(record, auditSecretValues()))
    }
    respondOk(response, scrubSecretValues(records.slice(-limit), auditSecretValues()))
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
  async function trigger(response, body, peer, request) {
    let hostPermission
    if (Object.hasOwn(body, 'hostPermission')) {
      if (!isOwnerPeer(peer) || request.headers?.['x-flowboard-owner-permission'] !== '1') {
        respondError(response, 403, 'forbidden', 'only the owner can select the host default')
        return
      }
      hostPermission = hostDefault(deps.ctx)
      if (!matchesDefault(hostPermission, body.hostPermission) || Object.hasOwn(body, 'permissionPreset')) {
        respondError(response, 409, 'permission_changed', 'confirm the current host default again')
        return
      }
    }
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
    if (!isOwnerPeer(peer) || body.permissionPreset === 'read-only') payload.permissionPreset = 'read-only'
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

    const outcome = await executor.handleEvent(ingested.event, { hostPermission })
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
    const { denial, peer } = admitRequest(connection, request)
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

    if (head === 'permission-default' && segments.length === 1) {
      drainRequest(request)
      if (method !== 'GET') return methodNotAllowed(response, 'GET')
      if (!isOwnerPeer(peer)) return respondError(response, 403, 'forbidden', 'owner access required')
      const current = hostDefault(deps.ctx)
      if (!current) return respondError(response, 409, 'permission_unavailable', 'no resolved host default')
      return respondOk(response, current)
    }

    if (head === 'source-kinds' && segments.length === 1) {
      drainRequest(request)
      if (method !== 'GET') {
        methodNotAllowed(response, 'GET')
        return
      }
      respondOk(response, sourceKindRegistry.snapshot())
      return
    }

    if (head === 'sources' && segments.length === 1) {
      if (method === 'GET') {
        drainRequest(request)
        listSources(response)
        return
      }
      if (method === 'POST') {
        // Without a configuration store the resource offers `GET` only, so
        // the creation endpoint is not there at all.
        if (resolveSourcesConfig() === null) {
          drainRequest(request)
          methodNotAllowed(response, 'GET')
          return
        }
        if (refuseSourceWriteForNonOwner(response, request, peer, 'create a detection source')) return
        const body = await readJsonBody(request)
        if (!body.ok) {
          respondError(response, body.status, body.code, body.message)
          return
        }
        await createSource(response, body.value)
        return
      }
      drainRequest(request)
      methodNotAllowed(response, resolveSourcesConfig() === null ? 'GET' : 'GET, POST')
      return
    }

    if (head === 'sources' && segments.length === 3 && segments[2] === 'toggle') {
      if (method !== 'POST') {
        drainRequest(request)
        methodNotAllowed(response, 'POST')
        return
      }
      if (refuseSourceWriteForNonOwner(response, request, peer, 'toggle a detection source')) return
      const body = await readJsonBody(request)
      if (!body.ok) {
        respondError(response, body.status, body.code, body.message)
        return
      }
      await toggleSource(response, decodeURIComponent(segments[1]), body.value)
      return
    }

    if (head === 'sources' && segments.length === 3 && segments[2] === 'update') {
      if (method !== 'POST') {
        drainRequest(request)
        methodNotAllowed(response, 'POST')
        return
      }
      if (refuseSourceWriteForNonOwner(response, request, peer, 'change a detection source')) return
      const body = await readJsonBody(request)
      if (!body.ok) {
        respondError(response, body.status, body.code, body.message)
        return
      }
      await updateSource(response, decodeURIComponent(segments[1]), body.value)
      return
    }

    if (head === 'sources' && segments.length === 3 && segments[2] === 'remove') {
      if (method !== 'POST') {
        drainRequest(request)
        methodNotAllowed(response, 'POST')
        return
      }
      if (refuseSourceWriteForNonOwner(response, request, peer, 'remove a detection source')) return
      drainRequest(request)
      await removeSource(response, decodeURIComponent(segments[1]))
      return
    }

    if (head === 'sources' && segments.length === 3 && segments[2] === 'test') {
      if (method !== 'POST') {
        drainRequest(request)
        methodNotAllowed(response, 'POST')
        return
      }
      // A probe is read-only with respect to the ledger, but it uses the
      // source's credential to reach the outside world. It is fenced with
      // the writes for that reason.
      if (refuseSourceWriteForNonOwner(response, request, peer, 'test a detection source')) return
      drainRequest(request)
      await testSource(response, decodeURIComponent(segments[1]))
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

    if (head === 'workflows' && segments.length === 3 && segments[2] === 'override') {
      if (method !== 'GET' && method !== 'PUT') {
        drainRequest(request)
        methodNotAllowed(response, 'GET, PUT')
        return
      }
      const name = decodeURIComponent(segments[1])
      if (method === 'GET') {
        drainRequest(request)
        await getWorkflowOverride(response, name)
        return
      }
      // Saving a customization is the owner's call, like a retry: an agent
      // or a share viewer may read the panel but may not change what runs.
      if (!isOwnerPeer(peer)) {
        drainRequest(request)
        respondError(response, 403, 'forbidden', 'only the owner of this host may change a workflow override')
        return
      }
      const body = await readJsonBody(request)
      if (!body.ok) {
        respondError(response, body.status, body.code, body.message)
        return
      }
      await putWorkflowOverride(response, name, body.value)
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
      // A retry is the owner's call: it re-runs a step and opens a native
      // session. An agent or another principal may read the panel, but it
      // may not start work on the owner's behalf.
      if (!isOwnerPeer(peer)) {
        drainRequest(request)
        respondError(
          response,
          403,
          'forbidden',
          'only the owner of this host may retry a flow',
        )
        return
      }
      drainRequest(request)
      await retryFlow(response, decodeURIComponent(segments[1]))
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
      await trigger(response, body.value, peer, request)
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

    // The ingress token authenticates a notification, never a permission grant.
    const event = Object.freeze({ ...normalized.event, permissionPreset: 'read-only' })
    const outcome = await executor.handleEvent(event)
    const { runToken: _runToken, ...rest } = isPlainObject(outcome) ? outcome : {}
    respondOk(response, { accepted: true, event: { ...event }, outcome: rest }, 202)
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
