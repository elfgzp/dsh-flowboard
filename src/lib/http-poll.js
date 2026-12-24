/**
 * dsh-flowboard — HTTP polling detection source (P2-2).
 *
 * This module owns the `http-poll` source: it pulls a JSON document from a
 * configured HTTP endpoint, turns the interesting part of that document into
 * DetectionEvents, and tells the scheduler how long to wait before the next
 * attempt.
 *
 * Deliberate boundaries, because the core repository is public:
 *
 * - **Zero dependencies.** Only the standard library and two sibling
 *   modules are used.
 * - **A token is never a value.** `tokenEnv` / `tokenHeader.env` name an
 *   environment variable; the variable is read at request time and the value
 *   never reaches a return value, the state, the audit trail or a log line.
 *   The panel only ever sees the *name* of the variable.
 * - **Redirects are never followed.** `redirect: 'manual'` means a 3xx is
 *   an error, not a new request — otherwise a hostile endpoint could bounce
 *   the token to an origin the operator never configured.
 * - **The token only goes to the configured origin.** The origin of the
 *   request must equal the origin of `def.url`, exactly (scheme, host and
 *   port).
 * - **The response is bounded.** At most 1 MiB is read, and the body must
 *   be JSON.
 * - **A source never creates a Session.** It only produces events; the
 *   executor (P1-6) owns the session transaction.
 * - **One source, one request at a time.** A second poll while the first is
 *   still running joins the running one instead of starting a parallel
 *   request.
 *
 * ## Source definition
 *
 * ```js
 * {
 *   id, kind: 'http-poll', label, enabled,
 *   url, method: 'GET' | 'POST',
 *   tokenEnv?, tokenHeader?: { name, env }?,
 *   headers?, body?,
 *   intervalMs (>= 5000), timeoutMs (default 10000), maxBackoffMs (default 300000),
 *   path? (default '$.data.items'),
 *   condition?: { path, op, value },
 *   subjectKind, subjectIdPath?, titlePath?, promptTemplate?,
 *   workspacePath, agentPreset?, permissionPreset?, workflow?, model?,
 *   dedupeKeyPath?
 * }
 * ```
 *
 * ## Exported API (used by P2-1 and P2-4)
 *
 * | Export | Purpose |
 * | --- | --- |
 * | {@link pollOnce} | one fetch → events, or a classified error |
 * | {@link createHttpPollSource} | the DetectionSource-shaped object with backoff bookkeeping |
 * | {@link probeHttpPoll} | read-only probe for `/sources/:id/test` |
 * | {@link backoffDelay} | the exponential backoff formula |
 * | {@link evaluateCondition} | the closed condition operator set |
 * | {@link normalizeHttpPollDefinition} | defaults + validation of a definition |
 * | {@link describeHttpPollSource} | a safe descriptor for the panel |
 * | {@link matchesTokenOrigin} | the exact-origin token fence |
 *
 * @module dsh-flowboard/lib/http-poll
 */

import { Buffer } from 'node:buffer'

import { getByPath, interpolate } from './jsonpath.js'

/**
 * Secret-looking key fragments that must never reach a preview or a log.
 *
 * @type {readonly string[]}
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
 * The module keeps its own copy so that `http-poll` stays independent of the
 * P1 source layer: one adapter must not be able to break the other.
 *
 * @param {unknown} value - the value to redact
 * @param {WeakSet<object>} [seen] - already visited objects
 * @param {number} [depth] - current recursion depth
 * @returns {unknown} the redacted value
 */
export function redactSecretKeys(value, seen = new WeakSet(), depth = 0) {
  if (depth > 8) return '[redacted]'
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[redacted]'
    seen.add(value)
    return value.map((item) => redactSecretKeys(item, seen, depth + 1))
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) return '[redacted]'
    seen.add(value)
    const result = {}
    for (const [key, item] of Object.entries(value)) {
      result[key] = isSecretKey(key) ? '[redacted]' : redactSecretKeys(item, seen, depth + 1)
    }
    return result
  }
  return value
}

/* -------------------------------------------------------------------------- *
 * Constants
 * -------------------------------------------------------------------------- */

/** Kind of the HTTP polling source. */
export const HTTP_POLL_SOURCE_KIND = 'http-poll'

/** Smallest allowed poll interval, in milliseconds. */
export const MIN_INTERVAL_MS = 5000

/** Default poll interval, in milliseconds. */
export const DEFAULT_INTERVAL_MS = 60000

/** Default request timeout, in milliseconds. */
export const DEFAULT_TIMEOUT_MS = 10000

/** Default cap of the exponential backoff, in milliseconds. */
export const DEFAULT_MAX_BACKOFF_MS = 300000

/** Largest response body that is read, in bytes (1 MiB). */
export const MAX_RESPONSE_BYTES = 1024 * 1024

/** Default path that points at the interesting array of a document. */
export const DEFAULT_PATH = '$.data.items'

/**
 * The closed set of condition operators.
 *
 * @type {readonly string[]}
 */
export const CONDITION_OPS = Object.freeze(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'exists', 'contains', 'changed'])

/**
 * The closed set of error classifications.
 *
 * `timeout`, `http_status`, `not_json`, `too_large` and `network` describe a
 * failed request; `redirect` means a 3xx was refused instead of followed;
 * `unsupported_protocol` means the configured URL is not http(s);
 * `invalid_definition` means the definition itself is unusable.
 *
 * @type {readonly string[]}
 */
export const HTTP_POLL_ERROR_TYPES = Object.freeze([
  'timeout',
  'http_status',
  'not_json',
  'too_large',
  'network',
  'redirect',
  'unsupported_protocol',
  'invalid_definition',
])

/**
 * The closed field table of an `http-poll` source definition.
 *
 * This table is the **single source of truth** for the fields an
 * `http-poll` definition may carry. The configuration layer (P2-1) reads it
 * instead of keeping a parallel list: a field that is not named here is
 * refused by the configuration layer, so the two layers can never drift
 * apart.
 *
 * The table names the *definition* fields. The nested structures have their
 * own closed tables:
 *
 * | structure | fields |
 * | --- | --- |
 * | `condition` | `path`, `op`, `value?` |
 * | `model` | `provider`, `model`, `reasoningEffort?`, `maxTokens?` |
 * | `tokenHeader` | `name`, `env` |
 *
 * @type {readonly string[]}
 */
export const HTTP_POLL_DEFINITION_FIELDS = Object.freeze([
  'id',
  'kind',
  'label',
  'enabled',
  'url',
  'method',
  'headers',
  'body',
  'tokenEnv',
  'tokenHeader',
  'intervalMs',
  'timeoutMs',
  'maxBackoffMs',
  'path',
  'condition',
  'subjectKind',
  'subjectIdPath',
  'titlePath',
  'dedupeKeyPath',
  'promptTemplate',
  'workspacePath',
  'agentPreset',
  'permissionPreset',
  'workflow',
  'model',
])

/**
 * The closed field table of a `condition`.
 *
 * @type {readonly string[]}
 */
export const CONDITION_FIELDS = Object.freeze(['path', 'op', 'value'])

/**
 * The closed field table of a `model` selection.
 *
 * @type {readonly string[]}
 */
export const MODEL_FIELDS = Object.freeze(['provider', 'model', 'reasoningEffort', 'maxTokens'])

/**
 * The closed field table of a `tokenHeader`.
 *
 * @type {readonly string[]}
 */
export const TOKEN_HEADER_FIELDS = Object.freeze(['name', 'env'])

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
 * Read a positive integer.
 *
 * @param {unknown} value - candidate value
 * @param {number} fallback - the value used when the candidate is unusable
 * @returns {number} the integer
 */
function readPositiveInt(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const rounded = Math.floor(value)
  return rounded > 0 ? rounded : fallback
}

/**
 * Deep equality over JSON-shaped values.
 *
 * @param {unknown} left - first value
 * @param {unknown} right - second value
 * @returns {boolean} true when both values are structurally equal
 */
function deepEqual(left, right) {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false
    return left.every((item, index) => deepEqual(item, right[index]))
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && deepEqual(left[key], right[key]))
  }
  return false
}

/**
 * Compare two values of comparable types.
 *
 * Numbers compare numerically, strings lexicographically and booleans by
 * their numeric value. Anything else is incomparable.
 *
 * @param {unknown} left - first value
 * @param {unknown} right - second value
 * @returns {-1 | 0 | 1 | null} the comparison, or null when the values are incomparable
 */
function compareValues(left, right) {
  if (typeof left === 'number' && typeof right === 'number') {
    if (left === right) return 0
    return left < right ? -1 : 1
  }
  if (typeof left === 'string' && typeof right === 'string') {
    if (left === right) return 0
    return left < right ? -1 : 1
  }
  if (typeof left === 'boolean' && typeof right === 'boolean') {
    if (left === right) return 0
    return left ? 1 : -1
  }
  return null
}

/**
 * Whether a value contains another value.
 *
 * A string contains a substring, an array contains an element and an object
 * contains a key.
 *
 * @param {unknown} actual - the value read from the document
 * @param {unknown} expected - the value the condition names
 * @returns {boolean} true when the containment holds
 */
function containsValue(actual, expected) {
  if (typeof actual === 'string') return typeof expected === 'string' && actual.includes(expected)
  if (Array.isArray(actual)) return actual.some((item) => deepEqual(item, expected))
  if (isPlainObject(actual)) return typeof expected === 'string' && Object.prototype.hasOwnProperty.call(actual, expected)
  return false
}

/**
 * Normalize a value for a baseline comparison.
 *
 * A value that does not exist is recorded as `null`, so that a field which
 * is absent now and absent later is *not* reported as changed, while a
 * field that appears is.
 *
 * @param {unknown} value - the value to normalize
 * @returns {unknown} the normalized value
 */
function normalizeBaseline(value) {
  return value === undefined ? null : value
}

/**
 * Replace every occurrence of a secret inside a text.
 *
 * @param {string} text - the text to scrub
 * @param {string[]} secrets - the secret values
 * @returns {string} the scrubbed text
 */
function scrubText(text, secrets) {
  let output = text
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret === '') continue
    output = output.split(secret).join('[redacted]')
  }
  return output
}

/**
 * Replace every occurrence of a secret inside a value.
 *
 * @param {unknown} value - the value to scrub
 * @param {string[]} secrets - the secret values
 * @returns {unknown} the scrubbed value
 */
function scrubValue(value, secrets) {
  if (secrets.length === 0) return value
  if (typeof value === 'string') return scrubText(value, secrets)
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, secrets))
  if (isPlainObject(value)) {
    const output = {}
    for (const [key, item] of Object.entries(value)) output[key] = scrubValue(item, secrets)
    return output
  }
  return value
}

/**
 * Strip the parts of a URL that must not be repeated in a message.
 *
 * The query string, the fragment and the userinfo of a URL can all carry a
 * credential; only the origin and the path survive.
 *
 * @param {unknown} value - the URL
 * @returns {string} a safe description of the URL
 */
function sanitizeUrl(value) {
  try {
    const url = new URL(String(value))
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return '(unparsable url)'
  }
}

/**
 * Read a header value out of a response-like object.
 *
 * @param {unknown} response - the response
 * @param {string} name - the header name, lower case
 * @returns {string | undefined} the header value
 */
function readResponseHeader(response, name) {
  const headers = response?.headers
  if (headers === undefined || headers === null) return undefined
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return typeof value === 'string' ? value : undefined
  }
  if (isPlainObject(headers)) {
    const key = Object.keys(headers).find((entry) => entry.toLowerCase() === name)
    const value = key === undefined ? undefined : headers[key]
    return typeof value === 'string' ? value : undefined
  }
  return undefined
}

/**
 * Whether a content type names a JSON document.
 *
 * @param {unknown} contentType - the content type header
 * @returns {boolean} true for a JSON content type
 */
function isJsonContentType(contentType) {
  if (typeof contentType !== 'string') return false
  const value = contentType.split(';')[0].trim().toLowerCase()
  if (value === 'application/json' || value === 'text/json') return true
  return value.startsWith('application/') && value.endsWith('+json')
}

/* -------------------------------------------------------------------------- *
 * Errors
 * -------------------------------------------------------------------------- */

/**
 * The error of a failed poll.
 *
 * The message is prefixed with the classification, so a caller that only
 * keeps `error.message` (the P1 source registry does) still sees *why* the
 * poll failed. The message never contains a token value.
 */
export class HttpPollError extends Error {
  /**
   * @param {string} type - one of {@link HTTP_POLL_ERROR_TYPES}
   * @param {string} message - human readable description
   * @param {Record<string, unknown>} [details] - structured details (never a credential)
   */
  constructor(type, message, details = {}) {
    super(`${type}: ${message}`)
    this.name = 'HttpPollError'
    /** @type {string} the error classification */
    this.type = type
    /** @type {Record<string, unknown>} the structured details */
    this.details = details
  }
}

/**
 * Scrub a secret out of an error before it leaves the module.
 *
 * @param {unknown} error - the error
 * @param {string[]} secrets - the secret values
 * @returns {Error} the same error, with a scrubbed message
 */
function scrubError(error, secrets) {
  if (!(error instanceof Error)) return error
  if (secrets.length === 0) return error
  error.message = scrubText(error.message, secrets)
  if (isPlainObject(error.details)) {
    for (const [key, value] of Object.entries(error.details)) {
      if (typeof value === 'string') error.details[key] = scrubText(value, secrets)
    }
  }
  return error
}

/* -------------------------------------------------------------------------- *
 * Definition
 * -------------------------------------------------------------------------- */

/**
 * Normalize and validate a source definition.
 *
 * The defaults are the ones the panel shows; the floors are the ones the
 * safety rules require. An unusable definition raises
 * {@link HttpPollError} with type `invalid_definition`.
 *
 * @param {unknown} raw - the raw definition
 * @returns {object} the normalized definition
 * @throws {HttpPollError} when the definition cannot be used
 */
export function normalizeHttpPollDefinition(raw) {
  if (!isPlainObject(raw)) {
    throw new HttpPollError('invalid_definition', 'source definition must be an object')
  }

  const id = readString(raw.id) ?? ''
  if (id === '') {
    throw new HttpPollError('invalid_definition', 'source definition needs an id')
  }
  const label = readString(raw.label) ?? id
  const url = readString(raw.url) ?? ''
  if (url === '') {
    throw new HttpPollError('invalid_definition', 'source definition needs a url')
  }

  const method = (readString(raw.method) ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'POST') {
    throw new HttpPollError('invalid_definition', `unsupported http method: ${method}`)
  }

  const subjectKind = readString(raw.subjectKind) ?? ''
  if (subjectKind === '') {
    throw new HttpPollError('invalid_definition', 'source definition needs a subjectKind')
  }

  const workspacePath = readString(raw.workspacePath) ?? ''
  if (workspacePath === '') {
    throw new HttpPollError('invalid_definition', 'source definition needs a workspacePath')
  }

  const condition = normalizeCondition(raw.condition)

  const tokenHeader = normalizeTokenHeader(raw.tokenHeader)

  const definition = {
    id,
    kind: HTTP_POLL_SOURCE_KIND,
    label,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    url,
    method,
    intervalMs: Math.max(MIN_INTERVAL_MS, readPositiveInt(raw.intervalMs, DEFAULT_INTERVAL_MS)),
    timeoutMs: readPositiveInt(raw.timeoutMs, DEFAULT_TIMEOUT_MS),
    maxBackoffMs: Math.max(MIN_INTERVAL_MS, readPositiveInt(raw.maxBackoffMs, DEFAULT_MAX_BACKOFF_MS)),
    path: readString(raw.path) ?? DEFAULT_PATH,
    subjectKind,
    subjectIdPath: readString(raw.subjectIdPath),
    titlePath: readString(raw.titlePath),
    dedupeKeyPath: readString(raw.dedupeKeyPath),
    promptTemplate: typeof raw.promptTemplate === 'string' ? raw.promptTemplate : undefined,
    workspacePath,
    agentPreset: readString(raw.agentPreset),
    permissionPreset: readString(raw.permissionPreset),
    workflow: readString(raw.workflow),
    model: normalizeModel(raw.model),
    tokenEnv: readString(raw.tokenEnv),
    tokenHeader,
    headers: isPlainObject(raw.headers) ? { ...raw.headers } : undefined,
    body: normalizeBody(raw.body),
  }

  if (condition !== undefined) definition.condition = condition

  return definition
}

/**
 * Refuse the unknown keys of a nested structure.
 *
 * The nested structures of a definition are closed too: a `condition` that
 * carries a key this build does not know is a definition this build does not
 * understand, and it must not be silently dropped. The message names the
 * full path of the offending key, so the operator knows where to look.
 *
 * @param {unknown} value - the nested structure
 * @param {readonly string[]} fields - the allowed fields
 * @param {string} path - the path of the structure, for the message
 * @returns {void}
 * @throws {HttpPollError} when the structure carries an unknown key
 */
function assertClosedKeys(value, fields, path) {
  if (!isPlainObject(value)) return
  for (const key of Object.keys(value)) {
    if (fields.includes(key)) continue
    throw new HttpPollError('invalid_definition', `unknown field "${path}.${key}"`)
  }
}

/**
 * Normalize the condition of a definition.
 *
 * The condition is closed: it carries a `path`, an `op` and an optional
 * `value`, and nothing else.
 *
 * @param {unknown} raw - the raw condition
 * @returns {{ path: string, op: string, value?: unknown } | undefined} the condition
 * @throws {HttpPollError} when the operator is outside the closed set
 */
function normalizeCondition(raw) {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainObject(raw)) {
    throw new HttpPollError('invalid_definition', 'condition must be an object')
  }
  assertClosedKeys(raw, CONDITION_FIELDS, 'condition')
  const path = readString(raw.path) ?? ''
  if (path === '') {
    throw new HttpPollError('invalid_definition', 'condition needs a path')
  }
  const op = readString(raw.op) ?? 'eq'
  if (!CONDITION_OPS.includes(op)) {
    throw new HttpPollError('invalid_definition', `unsupported condition operator: ${op}`)
  }
  const condition = { path, op }
  if (raw.value !== undefined) condition.value = raw.value
  return condition
}

/**
 * Normalize the model selection of a definition.
 *
 * The selection is closed: it names a provider route, a model id and the two
 * optional knobs, and nothing else.
 *
 * @param {unknown} raw - the raw model selection
 * @returns {{ provider: string, model: string, reasoningEffort?: string, maxTokens?: number } | undefined} the selection
 * @throws {HttpPollError} when the selection carries an unknown key
 */
function normalizeModel(raw) {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainObject(raw)) {
    throw new HttpPollError('invalid_definition', 'model must be an object')
  }
  assertClosedKeys(raw, MODEL_FIELDS, 'model')
  const provider = readString(raw.provider) ?? ''
  if (provider === '') {
    throw new HttpPollError('invalid_definition', 'model needs a provider')
  }
  const model = readString(raw.model) ?? ''
  if (model === '') {
    throw new HttpPollError('invalid_definition', 'model needs a model id')
  }
  const selection = { provider, model }
  const effort = readString(raw.reasoningEffort)
  if (effort !== undefined) selection.reasoningEffort = effort
  if (raw.maxTokens !== undefined) {
    const maxTokens = raw.maxTokens
    if (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens <= 0) {
      throw new HttpPollError('invalid_definition', 'model.maxTokens must be a positive integer')
    }
    selection.maxTokens = maxTokens
  }
  return selection
}

/**
 * Normalize the header the credential is sent in.
 *
 * The header is closed: it names the header and the environment variable the
 * credential comes from, and nothing else.
 *
 * @param {unknown} raw - the raw token header
 * @returns {{ name?: string, env?: string } | undefined} the header
 * @throws {HttpPollError} when the header carries an unknown key
 */
function normalizeTokenHeader(raw) {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainObject(raw)) {
    throw new HttpPollError('invalid_definition', 'tokenHeader must be an object')
  }
  assertClosedKeys(raw, TOKEN_HEADER_FIELDS, 'tokenHeader')
  const header = {}
  const name = readString(raw.name)
  if (name !== undefined) header.name = name
  const env = readString(raw.env)
  if (env !== undefined) header.env = env
  return header
}

/**
 * Normalize the request body.
 *
 * A string body is sent verbatim; anything else is sent as JSON.
 *
 * @param {unknown} raw - the raw body
 * @returns {string | undefined} the body
 */
function normalizeBody(raw) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') return raw
  try {
    return JSON.stringify(raw)
  } catch {
    return undefined
  }
}

/**
 * Build the descriptor the panel renders.
 *
 * The descriptor names the environment variable that holds the token; it
 * never carries the token itself.
 *
 * @param {unknown} def - the source definition
 * @returns {object} the descriptor
 */
export function describeHttpPollSource(def) {
  const definition = normalizeHttpPollDefinition(def)
  const tokenEnvName = definition.tokenHeader?.env ?? definition.tokenEnv
  return {
    id: definition.id,
    kind: HTTP_POLL_SOURCE_KIND,
    label: definition.label,
    enabled: definition.enabled,
    // The URL is shown to the operator, but any credential embedded in it
    // (the `user:password@` part) never reaches the panel.
    url: sanitizeUrl(definition.url),
    method: definition.method,
    intervalMs: definition.intervalMs,
    timeoutMs: definition.timeoutMs,
    maxBackoffMs: definition.maxBackoffMs,
    path: definition.path,
    condition: definition.condition === undefined ? undefined : { ...definition.condition },
    subjectKind: definition.subjectKind,
    subjectIdPath: definition.subjectIdPath,
    titlePath: definition.titlePath,
    dedupeKeyPath: definition.dedupeKeyPath,
    promptTemplate: definition.promptTemplate,
    workspacePath: definition.workspacePath,
    agentPreset: definition.agentPreset,
    permissionPreset: definition.permissionPreset,
    workflow: definition.workflow,
    model: definition.model,
    /** The *name* of the environment variable that holds the token — never the value. */
    tokenEnv: tokenEnvName,
    tokenHeaderName: definition.tokenHeader?.name,
    tokenEnvConfigured: tokenEnvName !== undefined,
  }
}

/* -------------------------------------------------------------------------- *
 * Token handling
 * -------------------------------------------------------------------------- */

/**
 * The origin of a URL, but only for http(s).
 *
 * @param {unknown} value - the URL
 * @returns {string | null} the origin, or null when the URL is not http(s)
 */
function originOf(value) {
  try {
    const url = new URL(String(value))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.origin
  } catch {
    return null
  }
}

/**
 * Whether a request may carry the token of this source.
 *
 * The rule is exact: the origin of the request (scheme, host and port) must
 * equal the origin of the configured URL. A different scheme, a different
 * host or a different port is a different origin and gets no token.
 *
 * @param {unknown} def - the source definition
 * @param {unknown} targetUrl - the URL that is about to be requested
 * @returns {boolean} true when the token may be sent
 */
export function matchesTokenOrigin(def, targetUrl) {
  const configured = originOf(isPlainObject(def) ? def.url : undefined)
  const target = originOf(targetUrl)
  if (configured === null || target === null) return false
  return configured === target
}

/**
 * Read a token out of an environment.
 *
 * @param {unknown} env - the environment
 * @param {string | undefined} name - the variable name
 * @returns {string | undefined} the token, or undefined when it is not set
 */
function readTokenFromEnv(env, name) {
  if (name === undefined) return undefined
  const source = isPlainObject(env) ? env : {}
  const value = source[name]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Resolve the authentication header of a request.
 *
 * The token is only ever read from the environment. It is returned to the
 * caller of this **internal** function only, so that it can be put into the
 * request headers; it never reaches a public return value.
 *
 * @param {object} definition - the normalized definition
 * @param {unknown} env - the environment
 * @param {URL} targetUrl - the URL that is about to be requested
 * @returns {{ headerName: string, headerValue: string, token: string } | null} the header, or null when there is none
 */
function resolveAuthHeader(definition, env, targetUrl) {
  const envName = definition.tokenHeader?.env ?? definition.tokenEnv
  if (envName === undefined) return null
  if (!matchesTokenOrigin(definition, targetUrl.href)) return null
  const token = readTokenFromEnv(env, envName)
  if (token === undefined) return null
  const headerName = definition.tokenHeader?.name
  if (headerName !== undefined) return { headerName, headerValue: token, token }
  return { headerName: 'authorization', headerValue: `Bearer ${token}`, token }
}

/**
 * Build the request headers.
 *
 * @param {object} definition - the normalized definition
 * @param {unknown} env - the environment
 * @param {URL} targetUrl - the URL that is about to be requested
 * @returns {{ headers: Record<string, string>, secrets: string[] }} the headers and the secrets that must not leak
 */
function buildRequestHeaders(definition, env, targetUrl) {
  /** @type {Record<string, string>} */
  const headers = {}
  for (const [name, value] of Object.entries(definition.headers ?? {})) {
    if (typeof name !== 'string' || name.trim() === '') continue
    headers[name] = typeof value === 'string' ? value : String(value)
  }

  const auth = resolveAuthHeader(definition, env, targetUrl)
  if (auth !== null) {
    const already = Object.keys(headers).some((name) => name.toLowerCase() === auth.headerName.toLowerCase())
    if (!already) headers[auth.headerName] = auth.headerValue
  }

  return { headers, secrets: auth === null ? [] : [auth.token] }
}

/* -------------------------------------------------------------------------- *
 * Request
 * -------------------------------------------------------------------------- */

/**
 * Resolve the URL a request goes to.
 *
 * The target is the URL of the definition. A caller may override it, but
 * the token fence still holds: a request to an origin other than the
 * configured one carries no token.
 *
 * @param {object} definition - the normalized definition
 * @param {string} [target] - an optional target override
 * @returns {URL} the target URL
 * @throws {HttpPollError} when the URL is missing, unparsable or not http(s)
 */
function resolveTargetUrl(definition, target) {
  const raw = target === undefined ? definition.url : String(target)
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new HttpPollError('invalid_definition', `url is not a valid url: ${sanitizeUrl(raw)}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpPollError('unsupported_protocol', `only http(s) is supported, got: ${url.protocol}`)
  }
  return url
}

/**
 * Read the body of a response, refusing to read more than the limit.
 *
 * @param {unknown} response - the response
 * @param {number} limit - the largest body that is read, in bytes
 * @returns {Promise<{ bytes: number, buffer: Buffer }>} the body
 * @throws {HttpPollError} with type `too_large` when the body is too large
 */
async function readBodyWithLimit(response, limit) {
  const declared = readResponseHeader(response, 'content-length')
  if (declared !== undefined) {
    const size = Number(declared)
    if (Number.isFinite(size) && size > limit) {
      throw new HttpPollError('too_large', `response body exceeds ${limit} bytes`, { bytes: size })
    }
  }

  const stream = response?.body
  if (stream !== undefined && stream !== null && typeof stream.getReader === 'function') {
    const reader = stream.getReader()
    /** @type {Buffer[]} */
    const chunks = []
    let total = 0
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk === undefined || chunk.done) break
        const value = chunk.value
        const length = value?.byteLength ?? value?.length ?? 0
        total += length
        if (total > limit) {
          throw new HttpPollError('too_large', `response body exceeds ${limit} bytes`, { bytes: total })
        }
        chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value))
      }
    } finally {
      try {
        await reader.cancel?.()
      } catch {
        // The reader is already gone; the original error is the interesting one.
      }
    }
    return { bytes: total, buffer: Buffer.concat(chunks) }
  }

  const text = typeof response?.text === 'function' ? await response.text() : ''
  const buffer = Buffer.from(typeof text === 'string' ? text : String(text ?? ''), 'utf8')
  if (buffer.byteLength > limit) {
    throw new HttpPollError('too_large', `response body exceeds ${limit} bytes`, { bytes: buffer.byteLength })
  }
  return { bytes: buffer.byteLength, buffer }
}

/**
 * Perform one request and read the JSON document it answers with.
 *
 * The request never follows a redirect, never sends the token to another
 * origin and never reads more than 1 MiB.
 *
 * @param {object} definition - the normalized definition
 * @param {{ fetchImpl?: Function, env?: unknown, signal?: AbortSignal, targetUrl?: string }} deps - the request dependencies
 * @returns {Promise<{ status: number, bytes: number, document: unknown, secrets: string[] }>} the parsed document
 * @throws {HttpPollError} when the request fails
 */
async function fetchDocument(definition, deps) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const env = deps.env ?? process.env
  const targetUrl = resolveTargetUrl(definition, deps.targetUrl)
  const { headers, secrets } = buildRequestHeaders(definition, env, targetUrl)

  const timeoutSignal = AbortSignal.timeout(definition.timeoutMs)
  const signal = deps.signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, deps.signal])

  /** @type {Record<string, unknown>} */
  const init = {
    method: definition.method,
    headers,
    signal,
    redirect: 'manual',
  }
  if (definition.body !== undefined && definition.method !== 'GET') init.body = definition.body

  try {
    let response
    try {
      response = await fetchImpl(targetUrl.href, init)
    } catch (error) {
      const name = error?.name
      if (timeoutSignal.aborted || name === 'TimeoutError' || error?.cause?.code === 'ABORT_ERR') {
        throw new HttpPollError('timeout', `request timed out after ${definition.timeoutMs}ms`)
      }
      if (name === 'AbortError') {
        throw new HttpPollError('network', 'request was aborted')
      }
      throw new HttpPollError('network', `request to ${sanitizeUrl(targetUrl)} failed: ${error?.message ?? String(error)}`)
    }

    const status = Number(response?.status ?? 0)
    if (status >= 300 && status < 400) {
      throw new HttpPollError('redirect', `refusing to follow redirect (status ${status})`, { status })
    }
    if (status < 200 || status >= 300) {
      throw new HttpPollError('http_status', `unexpected http status ${status}`, { status })
    }

    const contentType = readResponseHeader(response, 'content-type')
    if (!isJsonContentType(contentType)) {
      throw new HttpPollError('not_json', `response content-type is not json: ${contentType ?? '(none)'}`, { status })
    }

    let bytes
    let buffer
    try {
      ;({ bytes, buffer } = await readBodyWithLimit(response, MAX_RESPONSE_BYTES))
    } catch (error) {
      // The timeout may fire while the body is still being read: that is a
      // timeout, not a network failure.
      if (error instanceof HttpPollError) throw error
      if (timeoutSignal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new HttpPollError('timeout', `request timed out after ${definition.timeoutMs}ms`)
      }
      throw new HttpPollError('network', `reading the response failed: ${error?.message ?? String(error)}`)
    }

    let document
    try {
      document = JSON.parse(buffer.toString('utf8'))
    } catch {
      throw new HttpPollError('not_json', 'response body is not valid json', { status })
    }

    // The document is scrubbed once, here: every value that leaves this
    // module afterwards — the events, the payloads, the `changed` baseline
    // and the probe preview — is already free of the token. Scrubbing at the
    // source keeps the baseline comparable with the next poll.
    return { status, bytes, document: scrubValue(document, secrets), secrets }
  } catch (error) {
    throw scrubError(error, secrets)
  }
}

/* -------------------------------------------------------------------------- *
 * Conditions
 * -------------------------------------------------------------------------- */

/**
 * Evaluate a condition against a value read from a document.
 *
 * The operator set is closed: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `exists`,
 * `contains` and `changed`.
 *
 * `changed` compares the current value with the persisted previous value.
 * When there is **no** previous value yet, the comparison answers false: the
 * first observation only establishes the baseline, it never produces an
 * event.
 *
 * @param {unknown} condition - the condition `{ path, op, value }`
 * @param {unknown} currentValue - the value the path resolved to
 * @param {{ has?: boolean, value?: unknown }} [previous] - the persisted previous value
 * @returns {boolean} true when the condition holds
 */
export function evaluateCondition(condition, currentValue, previous = { has: false }) {
  if (!isPlainObject(condition)) return true
  const op = readString(condition.op) ?? 'eq'
  const expected = condition.value

  switch (op) {
    case 'eq':
      return deepEqual(currentValue, expected)
    case 'ne':
      return !deepEqual(currentValue, expected)
    case 'gt': {
      const order = compareValues(currentValue, expected)
      return order !== null && order > 0
    }
    case 'gte': {
      const order = compareValues(currentValue, expected)
      return order !== null && order >= 0
    }
    case 'lt': {
      const order = compareValues(currentValue, expected)
      return order !== null && order < 0
    }
    case 'lte': {
      const order = compareValues(currentValue, expected)
      return order !== null && order <= 0
    }
    case 'exists':
      return currentValue !== undefined
    case 'contains':
      return containsValue(currentValue, expected)
    case 'changed': {
      if (previous?.has !== true) return false
      return !deepEqual(normalizeBaseline(currentValue), normalizeBaseline(previous.value))
    }
    default:
      return false
  }
}

/* -------------------------------------------------------------------------- *
 * Events
 * -------------------------------------------------------------------------- */

/**
 * Collect the interesting entries of a document.
 *
 * @param {unknown} document - the parsed document
 * @param {string} path - the path of the entries
 * @returns {{ items: unknown[], isArray: boolean }} the entries
 */
function collectItems(document, path) {
  const value = getByPath(document, path)
  if (Array.isArray(value)) return { items: value, isArray: true }
  if (isPlainObject(value)) return { items: [value], isArray: false }
  return { items: [], isArray: false }
}

/**
 * Resolve the id of a subject.
 *
 * The order is fixed: `subjectIdPath`, then `dedupeKeyPath`, then the index
 * of the entry inside the array. A document that holds a single object has
 * no index, so its own `id` field is used, and `0` when it has none.
 *
 * @param {object} definition - the normalized definition
 * @param {unknown} element - the entry
 * @param {number} index - the index of the entry
 * @param {boolean} isArray - whether the entries came from an array
 * @returns {string} the subject id
 */
function resolveSubjectId(definition, element, index, isArray) {
  if (definition.subjectIdPath !== undefined) {
    const value = getByPath(element, definition.subjectIdPath)
    if (value !== undefined && value !== null && value !== '') return String(value)
  }
  if (definition.dedupeKeyPath !== undefined) {
    const value = getByPath(element, definition.dedupeKeyPath)
    if (value !== undefined && value !== null && value !== '') return String(value)
  }
  if (!isArray && isPlainObject(element)) {
    const id = element.id
    if (typeof id === 'string' && id.trim() !== '') return id.trim()
    if (typeof id === 'number') return String(id)
  }
  return String(index)
}

/**
 * Resolve the title of an event.
 *
 * @param {object} definition - the normalized definition
 * @param {unknown} element - the entry
 * @returns {string} the title
 */
function resolveTitle(definition, element) {
  if (definition.titlePath !== undefined) {
    const value = getByPath(element, definition.titlePath)
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number') return String(value)
  }
  return definition.label
}

/**
 * Build the prompt of an event.
 *
 * @param {object} definition - the normalized definition
 * @param {unknown} element - the entry
 * @param {unknown} document - the whole document
 * @param {string} subjectId - the resolved subject id
 * @returns {string} the prompt
 */
function resolvePrompt(definition, element, document, subjectId) {
  if (definition.promptTemplate !== undefined && definition.promptTemplate !== '') {
    return interpolate(definition.promptTemplate, element, document)
  }
  return `Source "${definition.label}" reported a new ${definition.subjectKind} (${subjectId}).`
}

/**
 * Build the DetectionEvent of one entry.
 *
 * The event carries the shape the P1 pipeline expects: the source, the
 * subject, the title, the prompt, the workspace and the optional presets.
 * The dedupe key follows the http-poll convention
 * `${sourceId}:${subjectKind}:${subject.id}`.
 *
 * @param {object} definition - the normalized definition
 * @param {unknown} element - the entry
 * @param {number} index - the index of the entry
 * @param {string} subjectId - the resolved subject id
 * @param {unknown} document - the whole document
 * @param {number} timestamp - the timestamp of the poll
 * @param {string[]} [secrets] - the token values that must not leak
 * @returns {object} the event
 */
function buildEvent(definition, element, index, subjectId, document, timestamp, secrets = []) {
  /** @type {Record<string, unknown>} */
  const event = {
    kind: definition.subjectKind,
    source: definition.id,
    deliveryId: `${definition.id}-${timestamp}-${index}`,
    subject: { kind: definition.subjectKind, id: subjectId },
    title: resolveTitle(definition, element),
    prompt: resolvePrompt(definition, element, document, subjectId),
    workspacePath: definition.workspacePath,
    dedupeKey: `${definition.id}:${definition.subjectKind}:${subjectId}`,
  }
  if (definition.agentPreset !== undefined) event.agentPreset = definition.agentPreset
  if (definition.permissionPreset !== undefined) event.permissionPreset = definition.permissionPreset
  if (definition.workflow !== undefined) event.workflow = definition.workflow
  if (definition.model !== undefined) event.model = definition.model
  if (element !== undefined) {
    event.payload = scrubValue(redactSecretKeys(element), secrets)
  }
  return event
}

/* -------------------------------------------------------------------------- *
 * Backoff
 * -------------------------------------------------------------------------- */

/**
 * The delay before the next attempt of a source that failed.
 *
 * The delay grows exponentially: `min(intervalMs * 2^(failures - 1),
 * maxBackoffMs)`. The interval floor of 5 seconds always wins — a source is
 * never polled faster than that, not even when the cap is smaller.
 *
 * @param {number} intervalMs - the configured interval
 * @param {number} failures - the number of consecutive failures
 * @param {number} [maxBackoffMs] - the cap of the backoff
 * @returns {number} the delay in milliseconds
 */
export function backoffDelay(intervalMs, failures, maxBackoffMs = DEFAULT_MAX_BACKOFF_MS) {
  const base = Math.max(MIN_INTERVAL_MS, readPositiveInt(intervalMs, MIN_INTERVAL_MS))
  const cap = Math.max(MIN_INTERVAL_MS, readPositiveInt(maxBackoffMs, DEFAULT_MAX_BACKOFF_MS))
  const count = Number.isFinite(failures) ? Math.floor(failures) : 0
  if (count <= 0) return Math.min(base, cap)
  const candidate = base * 2 ** (count - 1)
  return Math.min(candidate, cap)
}

/* -------------------------------------------------------------------------- *
 * Polling
 * -------------------------------------------------------------------------- */

/**
 * Run one poll of a source definition.
 *
 * The function never throws for a runtime failure: the outcome is described
 * by the returned object, so the caller can record `lastError` and count the
 * failure without a try/catch.
 *
 * ```js
 * const result = await pollOnce(def, { previousValues: state.sourceState[def.id]?.values })
 * if (!result.ok) recordFailure(result.errorType)
 * else persist(result.values)
 * ```
 *
 * @param {unknown} def - the source definition
 * @param {{
 *   fetchImpl?: Function,
 *   env?: unknown,
 *   now?: () => number,
 *   previousValues?: Record<string, unknown>,
 *   signal?: AbortSignal,
 *   targetUrl?: string,
 * }} [ctx] - the poll context
 * @returns {Promise<{
 *   ok: boolean,
 *   events: object[],
 *   values: Record<string, unknown>,
 *   error: HttpPollError | null,
 *   errorType: string | null,
 *   lastError: string | null,
 *   status: number | null,
 *   bytes: number,
 *   total: number,
 *   matched: number,
 * }>} the outcome of the poll
 */
export async function pollOnce(def, ctx = {}) {
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch
  const env = ctx.env ?? process.env
  const now = ctx.now ?? (() => Date.now())
  const previousValues = isPlainObject(ctx.previousValues) ? { ...ctx.previousValues } : {}

  /** @type {object} */
  let definition
  try {
    definition = normalizeHttpPollDefinition(def)
  } catch (error) {
    const failure = error instanceof HttpPollError ? error : new HttpPollError('invalid_definition', String(error?.message ?? error))
    return emptyPollResult({ error: failure, errorType: failure.type, lastError: failure.message, values: previousValues })
  }

  let response
  try {
    response = await fetchDocument(definition, { fetchImpl, env, signal: ctx.signal, targetUrl: ctx.targetUrl })
  } catch (error) {
    const failure = error instanceof HttpPollError ? error : new HttpPollError('network', String(error?.message ?? error))
    const status = failure.details?.status
    return emptyPollResult({
      error: failure,
      errorType: failure.type,
      lastError: failure.message,
      status: typeof status === 'number' ? status : null,
      values: previousValues,
    })
  }

  const { items, isArray } = collectItems(response.document, definition.path)
  const values = { ...previousValues }
  /** @type {object[]} */
  const events = []
  let matched = 0

  for (let index = 0; index < items.length; index += 1) {
    const element = items[index]
    const subjectId = resolveSubjectId(definition, element, index, isArray)

    if (definition.condition !== undefined) {
      const current = getByPath(element, definition.condition.path)
      const has = Object.prototype.hasOwnProperty.call(previousValues, subjectId)
      const previous = has ? previousValues[subjectId] : undefined
      const holds = evaluateCondition(definition.condition, current, { has, value: previous })
      if (definition.condition.op === 'changed') {
        // The baseline is always refreshed: a `changed` condition compares
        // against the value of the previous poll, not against the value of
        // the previous entry.
        values[subjectId] = current === undefined ? null : current
      }
      if (!holds) continue
    }

    matched += 1
    events.push(buildEvent(definition, element, index, subjectId, response.document, now(), response.secrets))
  }

  return {
    ok: true,
    events: scrubValue(events, response.secrets),
    values: scrubValue(values, response.secrets),
    error: null,
    errorType: null,
    lastError: null,
    status: response.status,
    bytes: response.bytes,
    total: items.length,
    matched,
  }
}

/**
 * Build the empty result of a failed poll.
 *
 * The baseline values are kept as they were: a failed poll must not erase
 * the `changed` baseline of a source.
 *
 * @param {{ error: HttpPollError, errorType: string, lastError: string, status?: number | null, values?: Record<string, unknown> }} failure - the failure
 * @returns {object} the result
 */
function emptyPollResult(failure) {
  return {
    ok: false,
    events: [],
    values: failure.values ?? {},
    error: failure.error,
    errorType: failure.errorType,
    lastError: failure.lastError,
    status: failure.status ?? null,
    bytes: 0,
    total: 0,
    matched: 0,
  }
}

/* -------------------------------------------------------------------------- *
 * Probe
 * -------------------------------------------------------------------------- */

/**
 * Probe a source definition without producing events.
 *
 * The probe performs exactly one request, creates no session, and answers
 * with what the panel needs to show: whether the endpoint answered, how
 * large the body was, how many entries matched the condition, how many
 * entries there were in total, and a redacted preview of the first two
 * entries.
 *
 * A `changed` condition never matches in a probe: a probe has no baseline,
 * and a missing baseline never produces an event.
 *
 * @param {unknown} def - the source definition
 * @param {{ fetchImpl?: Function, env?: unknown, now?: () => number }} [deps] - the probe dependencies
 * @returns {Promise<{
 *   ok: boolean,
 *   status: number | null,
 *   bytes: number,
 *   matched: number,
 *   total: number,
 *   preview: unknown[],
 *   error?: { type: string, message: string },
 * }>} the probe result
 */
export async function probeHttpPoll(def, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const env = deps.env ?? process.env

  /** @type {object} */
  let definition
  try {
    definition = normalizeHttpPollDefinition(def)
  } catch (error) {
    const failure = error instanceof HttpPollError ? error : new HttpPollError('invalid_definition', String(error?.message ?? error))
    return { ok: false, status: null, bytes: 0, matched: 0, total: 0, preview: [], error: { type: failure.type, message: failure.message } }
  }

  let response
  try {
    response = await fetchDocument(definition, { fetchImpl, env })
  } catch (error) {
    const failure = error instanceof HttpPollError ? error : new HttpPollError('network', String(error?.message ?? error))
    const status = failure.details?.status
    return {
      ok: false,
      status: typeof status === 'number' ? status : null,
      bytes: 0,
      matched: 0,
      total: 0,
      preview: [],
      error: { type: failure.type, message: failure.message },
    }
  }

  const { items, isArray } = collectItems(response.document, definition.path)
  const secrets = response.secrets

  let matched = 0
  for (let index = 0; index < items.length; index += 1) {
    const element = items[index]
    if (definition.condition === undefined) {
      matched += 1
      continue
    }
    const current = getByPath(element, definition.condition.path)
    const holds = evaluateCondition(definition.condition, current, { has: false })
    if (holds) matched += 1
    void resolveSubjectId(definition, element, index, isArray)
  }

  const preview = items.slice(0, 2).map((item) => scrubValue(redactSecretKeys(item), secrets))

  return {
    ok: true,
    status: response.status,
    bytes: response.bytes,
    matched,
    total: items.length,
    preview,
  }
}

/* -------------------------------------------------------------------------- *
 * Source
 * -------------------------------------------------------------------------- */

/**
 * Create the `http-poll` detection source.
 *
 * The source owns the bookkeeping the scheduler needs: the number of
 * consecutive failures, the last error and the delay of the next attempt. It
 * never creates a session and it never runs two requests at once — a second
 * poll joins the running one.
 *
 * @param {unknown} def - the source definition
 * @param {{ fetchImpl?: Function, env?: unknown, now?: () => number }} [deps] - the source dependencies
 * @returns {object} the source
 */
export function createHttpPollSource(def, deps = {}) {
  const definition = normalizeHttpPollDefinition(def)
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const env = deps.env ?? process.env
  const now = deps.now ?? (() => Date.now())

  let failures = 0
  /** @type {{ type: string, message: string } | null} */
  let lastError = null
  /** @type {Promise<object[]> | null} */
  let inflight = null

  const source = {
    /** The stable source identity. */
    id: definition.id,
    /** The source kind — `http-poll`. */
    kind: HTTP_POLL_SOURCE_KIND,
    /** The human readable name. */
    label: definition.label,
    /** Whether the source is enabled. */
    enabled: definition.enabled,
    /** The normalized definition. */
    def: definition,
    /** The poll interval, in milliseconds. */
    intervalMs: definition.intervalMs,

    /**
     * Run one poll and answer with the outcome.
     *
     * @param {object} [ctx] - the poll context
     * @returns {Promise<object>} the outcome
     */
    async pollOnce(ctx = {}) {
      return pollOnce(definition, { fetchImpl, env, now, ...ctx })
    },

    /**
     * Run one poll and answer with the events.
     *
     * A failure is thrown, so the P1 source registry can record it — and
     * the error message carries its classification.
     *
     * The `previousValues` of the `changed` baseline may be handed over
     * either in the poll context or in the poll options; the options win.
     *
     * @param {object} [ctx] - the poll context
     * @param {{ signal?: AbortSignal, previousValues?: Record<string, unknown> }} [options] - the poll options
     * @returns {Promise<object[]>} the events
     */
    async poll(ctx = {}, options = {}) {
      if (inflight !== null) return inflight
      const running = (async () => {
        const result = await pollOnce(definition, {
          fetchImpl,
          env,
          now,
          signal: options.signal,
          previousValues: options.previousValues ?? ctx?.previousValues,
        })
        if (result.ok) {
          failures = 0
          lastError = null
          return result.events
        }
        failures += 1
        lastError = { type: result.errorType ?? 'network', message: result.lastError ?? '' }
        throw result.error ?? new HttpPollError(result.errorType ?? 'network', result.lastError ?? 'poll failed')
      })()
      inflight = running
      try {
        return await running
      } finally {
        inflight = null
      }
    },

    /**
     * The delay before the next attempt.
     *
     * @returns {number} the delay in milliseconds
     */
    nextDelayMs() {
      return backoffDelay(definition.intervalMs, failures, definition.maxBackoffMs)
    },

    /**
     * The number of consecutive failures.
     *
     * @returns {number} the failure count
     */
    getFailures() {
      return failures
    },

    /**
     * Forget the consecutive failures — the backoff starts over.
     *
     * @returns {void}
     */
    resetBackoff() {
      failures = 0
    },

    /**
     * The last failure of this source.
     *
     * @returns {{ type: string, message: string } | null} the last error
     */
    getLastError() {
      return lastError
    },

    /**
     * The descriptor the panel renders.
     *
     * @returns {object} the descriptor
     */
    describe() {
      return describeHttpPollSource(definition)
    },
  }

  return source
}
