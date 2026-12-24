/**
 * dsh-flowboard — detection source layer (P1-5).
 *
 * This module owns two things and nothing else:
 *
 *  1. The **DetectionSource** contract and a small registry of the sources
 *     that are plugged into it.
 *  2. The **generic sources** the core repository ships: `manual` (driven by
 *     the panel's "trigger" button, no network involved) and `loopback-webhook`
 *     (a machine-local ingress at `POST /flowboard/ingest`).
 *
 * Deliberate boundaries, because the core repository is public:
 *
 *  - **No intranet source is built in.** The core only knows how to accept an
 *    event; where that event came from is somebody else's adapter.
 *  - **No polling source is built in.** `poll` / `subscribe` are part of the
 *    contract so that adapters can implement them later, but no P1 source
 *    does.
 *  - **A source never creates a Session.** It only produces events; the
 *    executor (P1-6) owns the session transaction.
 *  - **A token never reaches the audit log.** Events are normalized through a
 *    field whitelist, and audit records are built through a redactor.
 *
 * ## DetectionSource
 *
 * ```js
 * {
 *   id: string,                     // stable source identity
 *   kind: string,                   // which rule family receives its events
 *   label: string,                  // human readable name
 *   poll?: async (ctx, { signal }) => DetectionEvent[],   // optional
 *   subscribe?: (cb) => dispose,                          // optional
 *   ingest?: (raw) => DetectionEvent,                     // direct entry
 * }
 * ```
 *
 * `poll` and `subscribe` are both optional. `manual` implements neither;
 * `loopback-webhook` implements `ingest()` only, because its events are
 * pushed in by the route layer (P1-7) rather than pulled out of it.
 *
 * ## DetectionEvent
 *
 * ```js
 * {
 *   kind, source, deliveryId,
 *   subject: { kind, id, attrs? },
 *   title, prompt, workspacePath,
 *   agentPreset?, permissionPreset?, workflow?,
 *   model?: { provider, model, reasoningEffort?, maxTokens? },
 *   dedupeKey?, payload?
 * }
 * ```
 *
 * A normalized event is frozen: the event that was accepted is the event that
 * is audited, and nothing downstream may edit it.
 *
 * @module dsh-flowboard/lib/sources
 */

import { createHash, timingSafeEqual } from 'node:crypto'

/* -------------------------------------------------------------------------- *
 * Constants
 * -------------------------------------------------------------------------- */

/** Id of the manual source. */
export const MANUAL_SOURCE_ID = 'manual'

/** Kind of the manual source — manual events are routed by this kind. */
export const MANUAL_SOURCE_KIND = 'manual'

/** Id of the loopback webhook source. */
export const LOOPBACK_SOURCE_ID = 'loopback-webhook'

/** Default kind of the loopback webhook source. */
export const LOOPBACK_SOURCE_KIND = 'loopback-webhook'

/** Absolute path of the loopback ingest route (the route itself is P1-7). */
export const LOOPBACK_INGEST_PATH = '/flowboard/ingest'

/** Header carrying the per-source token on the ingest route. */
export const TOKEN_HEADER = 'x-flowboard-token'

/** Audit event name: an event was accepted from a source. */
export const AUDIT_EVENT_RECEIVED = 'event.received'

/** Audit event name: an event was merged into an already running flow. */
export const AUDIT_EVENT_DEDUPLICATED = 'event.deduplicated'

/**
 * Flow statuses that no longer hold their subject.
 *
 * A flow in a terminal status must not block a new event for the same
 * subject, otherwise a finished subject could never be detected again.
 */
export const TERMINAL_FLOW_STATUSES = Object.freeze(['done', 'abandoned'])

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
 * Freeze a value and everything reachable from it.
 *
 * Cycles and excessive depth are tolerated: freezing is a safety net here,
 * not a reason to reject an event.
 *
 * @param {unknown} value - value to freeze
 * @param {Set<object>} [seen] - already visited objects
 * @param {number} [depth] - current recursion depth
 * @returns {unknown} the same value, frozen
 */
function deepFreeze(value, seen = new Set(), depth = 0) {
  if (depth > 8) return value
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return value
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen, depth + 1)
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen, depth + 1)
  }
  return Object.freeze(value)
}

/**
 * Whether a value survives a JSON round trip.
 *
 * @param {unknown} value - candidate payload
 * @returns {boolean} true when the value is JSON-serializable
 */
function isJsonSerializable(value) {
  if (value === undefined) return true
  try {
    JSON.stringify(value)
    return true
  } catch {
    return false
  }
}

/* -------------------------------------------------------------------------- *
 * Errors
 * -------------------------------------------------------------------------- */

/**
 * Raised when a raw payload cannot be turned into a DetectionEvent.
 *
 * The `issues` list names every offending field, so a route can answer with
 * one precise 400 instead of a generic parse error.
 */
export class EventValidationError extends Error {
  /**
   * @param {string[]} issues - one human readable line per problem
   */
  constructor(issues) {
    super(`invalid detection event: ${issues.join('; ')}`)
    this.name = 'EventValidationError'
    this.issues = issues
  }
}

/* -------------------------------------------------------------------------- *
 * Event normalization
 * -------------------------------------------------------------------------- */

/**
 * Normalize a raw payload into a frozen DetectionEvent.
 *
 * The normalized shape is a **whitelist**: unknown top level fields are
 * dropped. That is a security property, not a convenience — a caller that
 * stuffs `token` (or any other credential) into the body simply does not get
 * it stored on the event.
 *
 * `defaults` fills the identity fields a caller may omit:
 *
 * - `manual` supplies `kind`, `source` and a generated `deliveryId`;
 * - `loopback-webhook` supplies `source` and the fallback `kind`, but keeps
 *   `deliveryId` mandatory, because the body *is* a DetectionEvent.
 *
 * @param {unknown} raw - the raw payload
 * @param {{ defaults?: { kind?: string, source?: string, deliveryId?: string } }} [options] - normalization options
 * @returns {Readonly<object>} the frozen DetectionEvent
 * @throws {EventValidationError} when a required field is missing or invalid
 */
export function normalizeEvent(raw, options = {}) {
  if (!isPlainObject(raw)) {
    throw new EventValidationError(['event must be a JSON object'])
  }

  const defaults = options.defaults ?? {}
  const issues = []

  const kind = readString(raw.kind) ?? readString(defaults.kind)
  if (kind === undefined) issues.push('kind must be a non-empty string')

  const source = readString(raw.source) ?? readString(defaults.source)
  if (source === undefined) issues.push('source must be a non-empty string')

  const deliveryId = readString(raw.deliveryId) ?? readString(defaults.deliveryId)
  if (deliveryId === undefined) issues.push('deliveryId must be a non-empty string')

  let subjectKind
  let subjectId
  let subjectAttrs
  if (!isPlainObject(raw.subject)) {
    issues.push('subject must be an object')
  } else {
    subjectKind = readString(raw.subject.kind)
    subjectId = readString(raw.subject.id)
    if (subjectKind === undefined) issues.push('subject.kind must be a non-empty string')
    if (subjectId === undefined) issues.push('subject.id must be a non-empty string')
    if (raw.subject.attrs !== undefined) {
      if (!isPlainObject(raw.subject.attrs)) {
        issues.push('subject.attrs must be an object')
      } else {
        subjectAttrs = raw.subject.attrs
      }
    }
  }

  const title = typeof raw.title === 'string' ? raw.title.trim() : undefined
  if (title === undefined || title === '') issues.push('title must be a non-empty string')

  const prompt = typeof raw.prompt === 'string' ? raw.prompt : undefined
  if (prompt === undefined || prompt.trim() === '') issues.push('prompt must be a non-empty string')

  const workspacePath = typeof raw.workspacePath === 'string' ? raw.workspacePath.trim() : undefined
  if (workspacePath === undefined || workspacePath === '') {
    issues.push('workspacePath must be a non-empty string')
  }

  const optionalStrings = {}
  for (const field of ['agentPreset', 'permissionPreset', 'workflow']) {
    if (raw[field] === undefined) continue
    const value = readString(raw[field])
    if (value === undefined) issues.push(`${field} must be a non-empty string when present`)
    else optionalStrings[field] = value
  }

  // The model selection is optional and closed: a provider route, a model
  // id, and an optional reasoning effort and output cap. A step definition
  // that names a model wins over the event's, so the event's model is only
  // the fallback.
  let model
  if (raw.model !== undefined) {
    if (!isPlainObject(raw.model)) {
      issues.push('model must be an object when present')
    } else {
      const provider = readString(raw.model.provider)
      const modelId = readString(raw.model.model)
      if (provider === undefined) issues.push('model.provider must be a non-empty string when present')
      if (modelId === undefined) issues.push('model.model must be a non-empty string when present')
      if (provider !== undefined && modelId !== undefined) {
        model = { provider, model: modelId }
        const effort = readString(raw.model.reasoningEffort)
        if (effort !== undefined) model.reasoningEffort = effort
        const maxTokens = raw.model.maxTokens
        if (maxTokens !== undefined) {
          if (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens <= 0) {
            issues.push('model.maxTokens must be a positive integer when present')
          } else {
            model.maxTokens = maxTokens
          }
        }
      }
    }
  }

  let dedupeKey
  if (raw.dedupeKey !== undefined) {
    dedupeKey = readString(raw.dedupeKey)
    if (dedupeKey === undefined) issues.push('dedupeKey must be a non-empty string when present')
  }

  let payload
  if (raw.payload !== undefined) {
    if (!isJsonSerializable(raw.payload)) issues.push('payload must be JSON-serializable')
    else payload = raw.payload
  }

  if (issues.length > 0) throw new EventValidationError(issues)

  const subject = { kind: subjectKind, id: subjectId }
  if (subjectAttrs !== undefined) subject.attrs = subjectAttrs

  const event = {
    kind,
    source,
    deliveryId,
    subject,
    title,
    prompt,
    workspacePath,
    ...optionalStrings,
    ...(model === undefined ? {} : { model }),
    dedupeKey: dedupeKey ?? defaultDedupeKey({ kind, source, subject }),
    ...(payload !== undefined ? { payload } : {}),
  }

  return deepFreeze(event)
}

/**
 * Normalize a raw payload without throwing.
 *
 * @param {unknown} raw - the raw payload
 * @param {{ defaults?: { kind?: string, source?: string, deliveryId?: string } }} [options] - normalization options
 * @returns {{ ok: true, event: object } | { ok: false, error: EventValidationError }} the outcome
 */
export function tryNormalizeEvent(raw, options = {}) {
  try {
    return { ok: true, event: normalizeEvent(raw, options) }
  } catch (error) {
    if (error instanceof EventValidationError) return { ok: false, error }
    throw error
  }
}

/* -------------------------------------------------------------------------- *
 * Deduplication and subject mutual exclusion
 * -------------------------------------------------------------------------- */

/**
 * Build the default dedupe key of an event.
 *
 * The default is `${kind}:${source}:${subject.kind}:${subject.id}`: the same
 * event seen twice by the same source collapses onto one key.
 *
 * @param {{ kind?: string, source?: string, subject?: { kind?: string, id?: string } }} event - event-ish object
 * @returns {string} the default dedupe key
 */
function defaultDedupeKey(event) {
  const kind = readString(event?.kind) ?? ''
  const source = readString(event?.source) ?? ''
  const subjectKind = readString(event?.subject?.kind) ?? ''
  const subjectId = readString(event?.subject?.id) ?? ''
  return `${kind}:${source}:${subjectKind}:${subjectId}`
}

/**
 * Resolve the dedupe key of an event.
 *
 * An explicit `dedupeKey` wins; otherwise the default key is derived from
 * kind, source and subject.
 *
 * @param {{ dedupeKey?: string, kind?: string, source?: string, subject?: { kind?: string, id?: string } }} event - the event
 * @returns {string} the dedupe key
 */
export function resolveDedupeKey(event) {
  const explicit = readString(event?.dedupeKey)
  if (explicit !== undefined) return explicit
  return defaultDedupeKey(event)
}

/**
 * Resolve the mutual-exclusion key of an event's subject.
 *
 * The subject lock is keyed by `subject.id`: while a flow is running for a
 * subject, no second flow may be opened for the same subject id, no matter
 * which source or event kind brought the event in. This is the single place
 * where that key is defined, so a future revision only has to change this
 * function.
 *
 * @param {{ subject?: { id?: string } }} event - the event
 * @returns {string} the subject key (empty string when the event carries none)
 */
export function resolveSubjectKey(event) {
  return readString(event?.subject?.id) ?? ''
}

/**
 * Whether a flow still holds its subject.
 *
 * @param {unknown} flow - a flow record
 * @returns {boolean} true when the flow is still active
 */
export function isFlowActive(flow) {
  if (!isPlainObject(flow)) return false
  const status = readString(flow.status) ?? readString(flow.state)
  if (status === undefined) return true
  return !TERMINAL_FLOW_STATUSES.includes(status)
}

/**
 * Collect the flow records out of a state object.
 *
 * Accepts the shapes the store may hand over: an array of flows, a state
 * object with a `flows` array, a state object with a `flows` map, or a state
 * object with an `activeFlows` array.
 *
 * @param {unknown} state - the store state
 * @returns {object[]} the flow records
 */
function extractFlows(state) {
  if (Array.isArray(state)) return state.filter(isPlainObject)
  if (!isPlainObject(state)) return []
  if (Array.isArray(state.flows)) return state.flows.filter(isPlainObject)
  if (isPlainObject(state.flows)) return Object.values(state.flows).filter(isPlainObject)
  if (Array.isArray(state.activeFlows)) return state.activeFlows.filter(isPlainObject)
  return []
}

/**
 * Read the id of a flow record.
 *
 * @param {object} flow - the flow record
 * @returns {string | null} the flow id, or null when the record has none
 */
function readFlowId(flow) {
  return readString(flow.id) ?? readString(flow.flowId) ?? readString(flow.flow_id) ?? null
}

/**
 * Read the subject key of a flow record.
 *
 * @param {object} flow - the flow record
 * @returns {string | null} the subject key, or null when the record has none
 */
function readFlowSubjectKey(flow) {
  if (isPlainObject(flow.subject)) {
    const key = readString(flow.subject.id)
    if (key !== undefined) return key
  }
  const flat = readString(flow.subjectId) ?? readString(flow.subject_id)
  if (flat !== undefined) return flat
  return null
}

/**
 * Read the dedupe key a flow was opened for.
 *
 * @param {object} flow - the flow record
 * @returns {string | null} the dedupe key, or null when the record has none
 */
function readFlowDedupeKey(flow) {
  return readString(flow.dedupeKey) ?? readString(flow.dedupe_key) ?? null
}

/**
 * Decide whether an event must be merged into an already running flow.
 *
 * Two rules apply, in this order:
 *
 *  1. **Dedupe key.** An event whose dedupe key equals the dedupe key of an
 *     active flow is the same event seen again: merge it.
 *  2. **Subject mutual exclusion.** An event whose subject id equals the
 *     subject id of an active flow must not open a second flow: merge it.
 *
 * Dedupe-key matches are checked across all flows before subject matches, so
 * the more specific reason wins even when a different flow holds the subject.
 *
 * The function is pure: it reads the given state and returns a decision, it
 * never mutates the event or the state.
 *
 * @param {object} event - the normalized event
 * @param {unknown} state - the current state (see {@link extractFlows} for accepted shapes)
 * @returns {{ merge: boolean, reason: 'dedupe-key' | 'subject' | 'new', flowId: string | null, dedupeKey: string, subjectKey: string }} the decision
 */
export function shouldMerge(event, state) {
  const dedupeKey = resolveDedupeKey(event)
  const subjectKey = resolveSubjectKey(event)
  const flows = extractFlows(state)

  for (const flow of flows) {
    if (!isFlowActive(flow)) continue
    const flowDedupeKey = readFlowDedupeKey(flow)
    if (flowDedupeKey !== null && flowDedupeKey === dedupeKey) {
      return { merge: true, reason: 'dedupe-key', flowId: readFlowId(flow), dedupeKey, subjectKey }
    }
  }

  for (const flow of flows) {
    if (!isFlowActive(flow)) continue
    const flowSubjectKey = readFlowSubjectKey(flow)
    if (flowSubjectKey !== null && flowSubjectKey === subjectKey && subjectKey !== '') {
      return { merge: true, reason: 'subject', flowId: readFlowId(flow), dedupeKey, subjectKey }
    }
  }

  return { merge: false, reason: 'new', flowId: null, dedupeKey, subjectKey }
}

/* -------------------------------------------------------------------------- *
 * Loopback and token gate
 * -------------------------------------------------------------------------- */

/**
 * Whether a string is a dotted-quad IPv4 address.
 *
 * @param {string} value - candidate address
 * @returns {boolean} true for a syntactically valid IPv4 address
 */
function isIpv4(value) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value)
  if (match === null) return false
  for (let index = 1; index <= 4; index += 1) {
    const octet = Number(match[index])
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return false
  }
  return true
}

/**
 * Whether a socket address is a loopback address.
 *
 * Accepted spellings are the ones Node emits for a loopback socket:
 * `127.0.0.0/8`, `::1`, and the IPv4-mapped form `::ffff:127.x.x.x`.
 *
 * @param {unknown} address - socket remote address
 * @returns {boolean} true when the address is loopback
 */
export function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  let value = address.trim()
  if (value === '') return false

  const zone = value.indexOf('%')
  if (zone !== -1) value = value.slice(0, zone)
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)

  const lower = value.toLowerCase()
  if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') return true
  if (lower.startsWith('::ffff:')) {
    const tail = lower.slice('::ffff:'.length)
    return isIpv4(tail) && tail.startsWith('127.')
  }
  return isIpv4(lower) && lower.startsWith('127.')
}

/**
 * Read the remote address of an inbound request.
 *
 * @param {unknown} request - the inbound request
 * @returns {string | undefined} the remote address
 */
function readRemoteAddress(request) {
  if (!isPlainObject(request)) return undefined
  const socket = isPlainObject(request.socket) ? request.socket : undefined
  if (socket !== undefined && socket.remoteAddress !== undefined) return socket.remoteAddress
  const connection = isPlainObject(request.connection) ? request.connection : undefined
  if (connection !== undefined && connection.remoteAddress !== undefined) return connection.remoteAddress
  return request.remoteAddress
}

/**
 * Read a header value as a plain string.
 *
 * Node lowercases the header names of an inbound request, but a caller that
 * builds a request object by hand may not, so the lookup is case-insensitive.
 *
 * @param {unknown} request - the inbound request
 * @param {string} name - header name, in any case
 * @returns {string | undefined} the header value
 */
function readHeader(request, name) {
  if (!isPlainObject(request) || !isPlainObject(request.headers)) return undefined
  const direct = request.headers[name]
  const value = direct ?? request.headers[name.toLowerCase()]
  if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : undefined
  return typeof value === 'string' ? value : undefined
}

/**
 * Read the per-source token from an inbound request.
 *
 * The dedicated header wins; an `Authorization: Bearer <token>` header is
 * accepted as a fallback so generic HTTP clients can authenticate.
 *
 * @param {unknown} request - the inbound request
 * @returns {string | null} the presented token, or null when absent
 */
export function readIngestToken(request) {
  const dedicated = readString(readHeader(request, TOKEN_HEADER))
  if (dedicated !== undefined) return dedicated
  const authorization = readString(readHeader(request, 'authorization'))
  if (authorization === undefined) return null
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization)
  if (bearer === null) return null
  return readString(bearer[1]) ?? null
}

/**
 * Compare two secrets in constant time.
 *
 * Both sides are hashed first, so the comparison always runs on two
 * 32-byte buffers: `timingSafeEqual` never throws on a length mismatch, and
 * the comparison time does not depend on the secret's length.
 *
 * @param {string} left - first secret
 * @param {string} right - second secret
 * @returns {boolean} true when both secrets are equal
 */
function secretsEqual(left, right) {
  const leftDigest = createHash('sha256').update(left, 'utf8').digest()
  const rightDigest = createHash('sha256').update(right, 'utf8').digest()
  return timingSafeEqual(leftDigest, rightDigest)
}

/**
 * Check the two trust fences of the loopback ingest route.
 *
 * Fence 1 — the socket must be loopback: a request that reached this machine
 * from somewhere else is refused with **403**.
 *
 * Fence 2 — the request must carry the source's own token: a loopback caller
 * without the right token is refused with **401**. The comparison is constant
 * time.
 *
 * The route layer (P1-7) therefore answers:
 *
 * | `checkLoopbackAndToken` result | Answer |
 * | --- | --- |
 * | `403` | forbidden — the caller is not on this machine |
 * | `401` | unauthorized — the caller is local but does not hold the token |
 * | `null` | proceed; the route then normalizes the body, hands it to the
 *   source and answers **202** once the event was accepted |
 *
 * @param {unknown} request - the inbound request
 * @param {unknown} expectedToken - the token configured for that source
 * @returns {403 | 401 | null} null when the request may proceed, otherwise the HTTP status to answer with
 */
export function checkLoopbackAndToken(req, expectedToken) {
  if (!isLoopbackAddress(readRemoteAddress(req))) return 403
  if (typeof expectedToken !== 'string' || expectedToken === '') return 401
  const presented = readIngestToken(req)
  if (presented === null || presented === '') return 401
  if (!secretsEqual(presented, expectedToken)) return 401
  return null
}

/* -------------------------------------------------------------------------- *
 * Audit helpers
 * -------------------------------------------------------------------------- */

/**
 * Secret-looking key fragments that must never reach an audit record.
 */
const SECRET_KEY_FRAGMENTS = ['token', 'secret', 'password', 'passwd', 'credential', 'apikey', 'authorization']

/**
 * Whether a key name looks like it holds a credential.
 *
 * @param {string} key - the key name
 * @returns {boolean} true when the key must be redacted
 */
function isSecretKey(key) {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '')
  return SECRET_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment))
}

/**
 * Recursively replace credential-looking values with a placeholder.
 *
 * @param {unknown} value - the value to redact
 * @param {WeakSet<object>} [seen] - already visited objects
 * @param {number} [depth] - current recursion depth
 * @returns {unknown} the redacted value
 */
export function redactSecrets(value, seen = new WeakSet(), depth = 0) {
  if (depth > 8) return '[redacted]'
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[redacted]'
    seen.add(value)
    return value.map((item) => redactSecrets(item, seen, depth + 1))
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) return '[redacted]'
    seen.add(value)
    const result = {}
    for (const [key, item] of Object.entries(value)) {
      result[key] = isSecretKey(key) ? '[redacted]' : redactSecrets(item, seen, depth + 1)
    }
    return result
  }
  return value
}

/**
 * Build the audit payload of an event.
 *
 * The payload never contains a credential: unknown event fields are already
 * gone (the event is normalized through a whitelist), and everything that
 * survives is passed through the redactor.
 *
 * @param {object} event - the normalized event
 * @param {Record<string, unknown>} [extra] - additional audit fields
 * @returns {Record<string, unknown>} the audit payload
 */
export function toAuditRecord(event, extra = {}) {
  const record = {
    kind: event?.kind,
    source: event?.source,
    deliveryId: event?.deliveryId,
    subject: event?.subject === undefined ? undefined : { kind: event.subject.kind, id: event.subject.id },
    dedupeKey: resolveDedupeKey(event),
    title: event?.title,
  }
  if (event?.payload !== undefined) record.payload = event.payload
  return redactSecrets({ ...record, ...extra })
}

/**
 * Build the `event.received` audit record of an accepted event.
 *
 * @param {object} event - the normalized event
 * @param {Record<string, unknown>} [extra] - additional audit fields
 * @returns {Record<string, unknown>} the audit record
 */
export function auditEventReceived(event, extra = {}) {
  return { event: AUDIT_EVENT_RECEIVED, ...toAuditRecord(event, extra) }
}

/**
 * Build the `event.deduplicated` audit record of a merged event.
 *
 * @param {object} event - the normalized event
 * @param {{ flowId?: string | null, reason?: string }} [merge] - the merge decision
 * @param {Record<string, unknown>} [extra] - additional audit fields
 * @returns {Record<string, unknown>} the audit record
 */
export function auditEventDeduplicated(event, merge = {}, extra = {}) {
  return {
    event: AUDIT_EVENT_DEDUPLICATED,
    mergeReason: merge.reason ?? 'unknown',
    flowId: merge.flowId ?? null,
    ...toAuditRecord(event, extra),
  }
}

/* -------------------------------------------------------------------------- *
 * Generic sources
 * -------------------------------------------------------------------------- */

/**
 * Create the manual source.
 *
 * The panel's "trigger" button is the only caller. It reaches no network:
 * the source takes the panel's form values, fills in the identity fields and
 * hands back a normalized event.
 *
 * @param {{ id?: string, kind?: string, label?: string, now?: () => number }} [options] - source options
 * @returns {object} the manual source
 */
export function createManualSource(options = {}) {
  const id = options.id ?? MANUAL_SOURCE_ID
  const kind = options.kind ?? MANUAL_SOURCE_KIND
  const label = options.label ?? 'Manual trigger'
  const now = options.now ?? (() => Date.now())
  let sequence = 0

  return {
    id,
    kind,
    label,

    /**
     * Turn the panel's form values into a normalized event.
     *
     * The `kind` and `source` fields are forced to this source's own: a
     * form value cannot make the event look like it came from somewhere else.
     * Which flow spec runs is the `workflow` field's business.
     *
     * @param {unknown} raw - the raw form payload
     * @returns {object} the frozen DetectionEvent
     */
    ingest(raw) {
      sequence += 1
      const defaults = { kind, source: id, deliveryId: `${id}-${now()}-${sequence}` }
      const payload = isPlainObject(raw) ? { ...raw, kind, source: id } : raw
      return normalizeEvent(payload, { defaults })
    },
  }
}

/**
 * Create the loopback webhook source.
 *
 * The source is a machine-local ingress: the route layer (P1-7) fences the
 * request with {@link checkLoopbackAndToken} and then hands the body to
 * `ingest()`.
 *
 * The token is held in the closure and is never exposed as a property, so it
 * cannot leak into a log line, an audit record, or a serialized source
 * descriptor. Use `verify()` to check a request.
 *
 * @param {{ id?: string, kind?: string, label?: string, token?: string }} [options] - source options
 * @returns {object} the loopback webhook source
 */
export function createLoopbackWebhookSource(options = {}) {
  const id = options.id ?? LOOPBACK_SOURCE_ID
  const kind = options.kind ?? LOOPBACK_SOURCE_KIND
  const label = options.label ?? 'Loopback webhook'
  const token = typeof options.token === 'string' ? options.token : ''

  return {
    id,
    kind,
    label,

    /**
     * Whether this source is configured with a token.
     *
     * @returns {boolean} true when a token was supplied
     */
    hasToken() {
      return token !== ''
    },

    /**
     * Check an inbound request against this source's fences.
     *
     * @param {unknown} request - the inbound request
     * @returns {403 | 401 | null} null when the request may proceed
     */
    verify(request) {
      return checkLoopbackAndToken(request, token)
    },

    /**
     * Turn an accepted request body into a normalized event.
     *
     * The `source` field is always this source's id: a caller cannot
     * impersonate another source. The `kind` field may be declared by the
     * caller, which is what makes the generic ingress generic — otherwise it
     * would fall back to this source's own kind.
     *
     * @param {unknown} raw - the request body
     * @returns {object} the frozen DetectionEvent
     */
    ingest(raw) {
      const payload = isPlainObject(raw) ? { ...raw, source: id } : raw
      return normalizeEvent(payload, { defaults: { kind, source: id } })
    },
  }
}

/* -------------------------------------------------------------------------- *
 * Registry
 * -------------------------------------------------------------------------- */

/**
 * Create the detection source registry.
 *
 * The registry owns the list of plugged-in sources and the per-source
 * bookkeeping the `/sources` endpoint renders. It owns **no** flow state:
 * deciding whether an event merges into a running flow is the executor's job
 * (P1-6) and is done with the pure {@link shouldMerge} function.
 *
 * @param {{ now?: () => number, sources?: object[] }} [options] - registry options
 * @returns {object} the registry
 */
export function createSourceRegistry(options = {}) {
  const now = options.now ?? (() => Date.now())
  /** @type {Map<string, object>} */
  const sources = new Map()
  /** @type {Map<string, { enabled: boolean, lastEventAt: number | null, lastError: string | null, eventCount: number }>} */
  const stats = new Map()

  /**
   * Read the bookkeeping of one source.
   *
   * @param {string} id - the source id
   * @returns {{ enabled: boolean, lastEventAt: number | null, lastError: string | null, eventCount: number }} the bookkeeping
   */
  function statsOf(id) {
    let entry = stats.get(id)
    if (entry === undefined) {
      entry = { enabled: true, lastEventAt: null, lastError: null, eventCount: 0 }
      stats.set(id, entry)
    }
    return entry
  }

  const registry = {
    /**
     * Register a source.
     *
     * @param {object} source - the source to register
     * @returns {object} the registered source
     * @throws {TypeError} when the source is malformed or the id is taken
     */
    registerSource(source) {
      if (!isPlainObject(source)) throw new TypeError('source must be an object')
      const id = readString(source.id)
      if (id === undefined) throw new TypeError('source.id must be a non-empty string')
      if (readString(source.kind) === undefined) throw new TypeError('source.kind must be a non-empty string')
      if (sources.has(id)) throw new TypeError(`source already registered: ${id}`)
      sources.set(id, source)
      const entry = statsOf(id)
      entry.enabled = typeof source.enabled === 'boolean' ? source.enabled : true
      return source
    },

    /**
     * Remove a source from the registry.
     *
     * @param {string} id - the source id
     * @returns {boolean} true when a source was removed
     */
    unregisterSource(id) {
      const removed = sources.delete(id)
      stats.delete(id)
      return removed
    },

    /**
     * Whether a source is registered.
     *
     * @param {string} id - the source id
     * @returns {boolean} true when the source is registered
     */
    has(id) {
      return sources.has(id)
    },

    /**
     * Get a registered source.
     *
     * @param {string} id - the source id
     * @returns {object | undefined} the source
     */
    get(id) {
      return sources.get(id)
    },

    /**
     * List the registered sources in registration order.
     *
     * @returns {object[]} the sources
     */
    listSources() {
      return [...sources.values()]
    },

    /**
     * List the source metadata the `/sources` endpoint renders.
     *
     * The field set is exactly `{ id, kind, label, enabled, lastEventAt,
     * lastError, eventCount }`.
     *
     * @returns {{ id: string, kind: string, label: string, enabled: boolean, lastEventAt: number | null, lastError: string | null, eventCount: number }[]} the metadata
     */
    listSourceInfo() {
      return [...sources.values()].map((source) => {
        const entry = statsOf(source.id)
        return {
          id: source.id,
          kind: source.kind,
          label: typeof source.label === 'string' ? source.label : source.id,
          enabled: entry.enabled,
          lastEventAt: entry.lastEventAt,
          lastError: entry.lastError,
          eventCount: entry.eventCount,
        }
      })
    },

    /**
     * Alias of {@link listSourceInfo}, for the `/sources` endpoint.
     *
     * @returns {object[]} the source metadata
     */
    list() {
      return registry.listSourceInfo()
    },

    /**
     * Enable or disable a source.
     *
     * @param {string} id - the source id
     * @param {boolean} enabled - the new state
     * @returns {boolean} the new state, or false when the source is unknown
     */
    setEnabled(id, enabled) {
      if (!sources.has(id)) return false
      statsOf(id).enabled = Boolean(enabled)
      return statsOf(id).enabled
    },

    /**
     * Ingest a raw payload through one source.
     *
     * The source's own `ingest()` does the normalization, so a source may
     * impose its own rules; the registry only keeps the bookkeeping.
     *
     * @param {string} id - the source id
     * @param {unknown} raw - the raw payload
     * @returns {{ ok: true, event: object } | { ok: false, error: Error }} the outcome
     */
    ingest(id, raw) {
      const source = sources.get(id)
      if (source === undefined) {
        return { ok: false, error: new Error(`unknown source: ${id}`) }
      }
      if (typeof source.ingest !== 'function') {
        return { ok: false, error: new Error(`source does not accept direct ingestion: ${id}`) }
      }
      try {
        const event = source.ingest(raw)
        const entry = statsOf(id)
        entry.eventCount += 1
        entry.lastEventAt = now()
        entry.lastError = null
        return { ok: true, event }
      } catch (error) {
        const entry = statsOf(id)
        entry.lastError = error instanceof Error ? error.message : String(error)
        return { ok: false, error: error instanceof Error ? error : new Error(String(error)) }
      }
    },

    /**
     * Poll every source that implements `poll`.
     *
     * No P1 source implements it — polling sources are P2 work — but the
     * contract keeps the optional method open for adapters.
     *
     * @param {unknown} ctx - the plugin context handed to the source
     * @param {{ signal?: AbortSignal }} [options] - poll options
     * @returns {Promise<{ sourceId: string, events: object[] } | { sourceId: string, error: Error }[]>} one entry per polling source
     */
    async pollAll(ctx, options = {}) {
      const results = []
      for (const source of sources.values()) {
        if (typeof source.poll !== 'function') continue
        try {
          const raw = await source.poll(ctx, { signal: options.signal })
          const events = Array.isArray(raw) ? raw : []
          const entry = statsOf(source.id)
          entry.eventCount += events.length
          entry.lastEventAt = now()
          entry.lastError = null
          results.push({ sourceId: source.id, events })
        } catch (error) {
          const entry = statsOf(source.id)
          entry.lastError = error instanceof Error ? error.message : String(error)
          results.push({ sourceId: source.id, error: error instanceof Error ? error : new Error(String(error)) })
        }
      }
      return results
    },

    /**
     * Subscribe every source that implements `subscribe`.
     *
     * @param {(event: object) => void} callback - the event callback
     * @returns {{ sourceId: string, dispose: () => void }[]} one disposer per subscribing source
     */
    subscribeAll(callback) {
      const subscriptions = []
      for (const source of sources.values()) {
        if (typeof source.subscribe !== 'function') continue
        const dispose = source.subscribe(callback)
        subscriptions.push({ sourceId: source.id, dispose: typeof dispose === 'function' ? dispose : () => {} })
      }
      return subscriptions
    },
  }

  for (const source of options.sources ?? []) registry.registerSource(source)
  return registry
}

/**
 * Register a source into a registry.
 *
 * A convenience wrapper around `registry.registerSource(source)`, so callers
 * that keep the registry in a variable can use either spelling.
 *
 * @param {object} registry - the registry
 * @param {object} source - the source to register
 * @returns {object} the registered source
 */
export function registerSource(registry, source) {
  if (!isPlainObject(registry) || typeof registry.registerSource !== 'function') {
    throw new TypeError('registerSource(registry, source): registry must be a source registry')
  }
  return registry.registerSource(source)
}

/**
 * Create a registry pre-loaded with the two generic sources.
 *
 * @param {{ loopbackToken?: string, now?: () => number }} [options] - registry options
 * @returns {object} the registry
 */
export function createDefaultSourceRegistry(options = {}) {
  const registry = createSourceRegistry({ now: options.now })
  registry.registerSource(createManualSource({ now: options.now }))
  registry.registerSource(createLoopbackWebhookSource({ token: options.loopbackToken }))
  return registry
}
