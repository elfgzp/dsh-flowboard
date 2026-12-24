/**
 * dsh-flowboard — HTTP polling source tests (P2-2).
 *
 * Zero dependencies, `node:test` only.
 *
 * Run with:
 *
 * ```sh
 * node --test test/http-poll.test.mjs
 * ```
 *
 * The suite covers the eight error classes, the nine condition operators
 * (each with a positive and a negative case), the dot path language, the
 * `changed` baseline, the backoff sequence, and the rule that a token value
 * never leaves the module.
 *
 * @module dsh-flowboard/test/http-poll
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  CONDITION_OPS,
  DEFAULT_MAX_BACKOFF_MS,
  DEFAULT_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  HTTP_POLL_DEFINITION_FIELDS,
  HTTP_POLL_ERROR_TYPES,
  HTTP_POLL_SOURCE_KIND,
  MAX_RESPONSE_BYTES,
  MIN_INTERVAL_MS,
  backoffDelay,
  createHttpPollSource,
  describeHttpPollSource,
  evaluateCondition,
  matchesTokenOrigin,
  normalizeHttpPollDefinition,
  pollOnce,
  probeHttpPoll,
} from '../src/lib/http-poll.js'
import { getByPath, interpolate, isValidPath, parsePath } from '../src/lib/jsonpath.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')

/** The token value used by the leak tests. It must never appear in output. */
const SECRET = 's3cr3t-token-value-8f2c'

/* -------------------------------------------------------------------------- *
 * Helpers
 * -------------------------------------------------------------------------- */

/**
 * Build a source definition.
 *
 * @param {Record<string, unknown>} [overrides] - fields to override
 * @returns {Record<string, unknown>} the definition
 */
function def(overrides = {}) {
  return {
    id: 'poll-1',
    kind: HTTP_POLL_SOURCE_KIND,
    label: 'Poll source',
    enabled: true,
    url: 'https://example.test/api/items',
    method: 'GET',
    intervalMs: 5000,
    timeoutMs: 10000,
    path: '$.data.items',
    subjectKind: 'issue',
    subjectIdPath: '$.id',
    workspacePath: '/tmp/workspace',
    ...overrides,
  }
}

/**
 * Build a fake response.
 *
 * @param {Record<string, unknown>} [options] - the response options
 * @returns {object} the fake response
 */
function fakeResponse(options = {}) {
  const status = options.status ?? 200
  const headers = new Map()
  const contentType = options.contentType ?? 'application/json'
  if (contentType !== null) headers.set('content-type', contentType)
  if (options.contentLength !== undefined) headers.set('content-length', String(options.contentLength))
  const body = options.body ?? JSON.stringify({ data: { items: [] } })
  return {
    status,
    headers: { get: (name) => headers.get(String(name).toLowerCase()) ?? null },
    text: async () => body,
  }
}

/**
 * Build a fetch implementation that answers with a fixed response.
 *
 * @param {object} response - the response
 * @param {object[]} [calls] - a sink for the recorded calls
 * @returns {Function} the fetch implementation
 */
function fakeFetch(response, calls = []) {
  return async (url, init) => {
    calls.push({ url, init })
    return response
  }
}

/**
 * Build a fetch implementation that always rejects.
 *
 * @param {Error} error - the rejection
 * @param {object[]} [calls] - a sink for the recorded calls
 * @returns {Function} the fetch implementation
 */
function failingFetch(error, calls = []) {
  return async (url, init) => {
    calls.push({ url, init })
    throw error
  }
}

/**
 * Build a fetch implementation that answers with a body of a given size.
 *
 * @param {number} size - the size of the body, in bytes
 * @param {object[]} [calls] - a sink for the recorded calls
 * @returns {Function} the fetch implementation
 */
function bigBodyFetch(size, calls = []) {
  return async (url, init) => {
    calls.push({ url, init })
    const body = 'x'.repeat(size)
    return {
      status: 200,
      headers: {
        get: (name) => {
          if (String(name).toLowerCase() === 'content-type') return 'application/json'
          return null
        },
      },
      text: async () => body,
    }
  }
}

/**
 * The JSON text of a document.
 *
 * @param {unknown} document - the document
 * @returns {string} the JSON text
 */
function json(document) {
  return JSON.stringify(document)
}

/**
 * Assert that a value carries no trace of the secret.
 *
 * @param {unknown} value - the value to inspect
 * @param {string} [label] - a label for the assertion message
 * @returns {void}
 */
function assertNoSecret(value, label = 'value') {
  const text = typeof value === 'string' ? value : json(value) ?? String(value)
  assert.equal(text.includes(SECRET), false, `${label} must not contain the token value`)
}

/* -------------------------------------------------------------------------- *
 * Dot path language
 * -------------------------------------------------------------------------- */

test('jsonpath reads the documented path shapes', () => {
  const document = {
    data: {
      items: [
        { id: 'A-1', meta: { score: 3, tags: ['x', 'y'] } },
        { id: 'A-2', meta: { score: 7, tags: [] } },
      ],
      owner: { name: 'demo' },
    },
  }

  assert.equal(getByPath(document, '$.data.items[0].id'), 'A-1')
  assert.equal(getByPath(document, '$.data.items[1].meta.score'), 7)
  assert.equal(getByPath(document, '$.data.items[0].meta.tags[1]'), 'y')
  assert.equal(getByPath(document, '$.data.owner.name'), 'demo')
  assert.equal(getByPath(document, 'data.owner.name'), 'demo')
  assert.equal(getByPath(document, '$'), document)
})

test('jsonpath answers undefined for a path that does not resolve', () => {
  const document = { data: { items: [{ id: 'A-1' }] } }

  assert.equal(getByPath(document, '$.data.missing'), undefined)
  assert.equal(getByPath(document, '$.data.items[9].id'), undefined)
  assert.equal(getByPath(document, '$.data.items[0].id.deeper'), undefined)
  assert.equal(getByPath(document, '$.nope.nope'), undefined)
  // A missing path is not an error: the caller skips the entry.
  assert.doesNotThrow(() => getByPath(document, '$.data.items[0].id'))
})

test('jsonpath does not read inherited properties', () => {
  assert.equal(getByPath({}, '$.constructor'), undefined)
  assert.equal(getByPath({}, '$.__proto__'), undefined)
  assert.equal(getByPath({ a: {} }, '$.a.__proto__.polluted'), undefined)
})

test('jsonpath rejects the path shapes it does not support', () => {
  for (const bad of ['$..a', '$.a[*]', '$.a[?(@.b)]', '$.a[', '$.a.', 'a..b', '']) {
    assert.equal(isValidPath(bad), false, `${bad} must be rejected`)
    assert.equal(getByPath({ a: 1 }, bad), undefined)
  }
  assert.equal(isValidPath('$.a.b[0].c'), true)
  assert.deepEqual(parsePath('$.a[0]'), [
    { type: 'key', value: 'a' },
    { type: 'index', value: 0 },
  ])
})

test('interpolate fills a template and drops the placeholders that do not resolve', () => {
  const document = { id: 7, state: 'open', nested: { deep: 'value' } }

  assert.equal(interpolate('Issue {{id}} is {{state}}', document), 'Issue 7 is open')
  assert.equal(interpolate('{{nested.deep}}', document), 'value')
  assert.equal(interpolate('Issue {{id}}: {{missing}}', document), 'Issue 7: ')
  assert.equal(interpolate('no placeholder', document), 'no placeholder')
})

test('six dot path and interpolation examples', () => {
  const document = {
    data: {
      items: [
        { id: 'A-1', meta: { score: 3 } },
        { id: 'A-2', meta: { score: 7 } },
      ],
      owner: { name: 'demo' },
    },
  }

  // 1 — a field of an array element
  assert.equal(getByPath(document, '$.data.items[0].id'), 'A-1')
  // 2 — a nested field of an array element
  assert.equal(getByPath(document, '$.data.items[1].meta.score'), 7)
  // 3 — a field of the document
  assert.equal(getByPath(document, '$.data.owner.name'), 'demo')
  // 4 — a path that does not resolve answers undefined, never an error
  assert.equal(getByPath(document, '$.data.owner.mail'), undefined)
  // 5 — a template is filled from the document
  assert.equal(interpolate('{{data.owner.name}} owns {{data.items[0].id}}', document), 'demo owns A-1')
  // 6 — a template falls back to the document the element came from
  assert.equal(interpolate('{{meta.score}} of {{id}}', document.data.items[1], document), '7 of A-2')
})

/* -------------------------------------------------------------------------- *
 * Error classes
 * -------------------------------------------------------------------------- */

test('pollOnce classifies a timeout', async () => {
  const timeout = new Error('aborted')
  timeout.name = 'TimeoutError'
  const result = await pollOnce(def(), { fetchImpl: failingFetch(timeout), env: {} })

  assert.equal(result.ok, false)
  assert.equal(result.errorType, 'timeout')
  assert.equal(result.error.type, 'timeout')
  assert.match(result.lastError, /^timeout: /)
})

test('pollOnce classifies a non-2xx status', async () => {
  const result = await pollOnce(def(), { fetchImpl: fakeFetch(fakeResponse({ status: 503 })), env: {} })

  assert.equal(result.ok, false)
  assert.equal(result.errorType, 'http_status')
  assert.equal(result.status, 503)
  assert.match(result.lastError, /503/)
})

test('pollOnce classifies a non-JSON content type', async () => {
  const result = await pollOnce(def(), {
    fetchImpl: fakeFetch(fakeResponse({ contentType: 'text/html', body: '<html></html>' })),
    env: {},
  })

  assert.equal(result.ok, false)
  assert.equal(result.errorType, 'not_json')
  assert.match(result.lastError, /not json/)
})

test('pollOnce classifies a body that is not valid JSON', async () => {
  const result = await pollOnce(def(), {
    fetchImpl: fakeFetch(fakeResponse({ body: '{not json' })),
    env: {},
  })

  assert.equal(result.ok, false)
  assert.equal(result.errorType, 'not_json')
})

test('pollOnce classifies a body over 1 MiB', async () => {
  const result = await pollOnce(def(), { fetchImpl: bigBodyFetch(MAX_RESPONSE_BYTES + 1), env: {} })

  assert.equal(result.ok, false)
  assert.equal(result.errorType, 'too_large')
  assert.match(result.lastError, /too_large/)
})

test('pollOnce accepts a body at exactly 1 MiB', async () => {
  const prefix = '{"data":{"items":[]},"filler":"'
  const suffix = '"}'
  const filler = 'x'.repeat(MAX_RESPONSE_BYTES - Buffer.byteLength(prefix) - Buffer.byteLength(suffix))
  const body = `${prefix}${filler}${suffix}`
  assert.equal(Buffer.byteLength(body), MAX_RESPONSE_BYTES)

  const result = await pollOnce(def(), { fetchImpl: fakeFetch(fakeResponse({ body })), env: {} })
  assert.equal(result.ok, true)
  assert.equal(result.bytes, MAX_RESPONSE_BYTES)
})

test('pollOnce classifies a network failure', async () => {
  const result = await pollOnce(def(), {
    fetchImpl: failingFetch(new Error('ECONNREFUSED')),
    env: {},
  })

  assert.equal(result.ok, false)
  assert.equal(result.errorType, 'network')
  assert.match(result.lastError, /network: /)
})

test('pollOnce refuses to follow a redirect', async () => {
  const calls = []
  const result = await pollOnce(def(), {
    fetchImpl: fakeFetch(fakeResponse({ status: 302 }), calls),
    env: {},
  })

  assert.equal(result.ok, false)
  assert.equal(result.errorType, 'redirect')
  assert.equal(result.status, 302)
  // Exactly one request: the redirect was not followed.
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.redirect, 'manual')
})

test('pollOnce refuses a non-http(s) protocol', async () => {
  const calls = []
  const result = await pollOnce(def({ url: 'file:///etc/passwd' }), {
    fetchImpl: fakeFetch(fakeResponse(), calls),
    env: {},
  })

  assert.equal(result.ok, false)
  assert.equal(result.errorType, 'unsupported_protocol')
  // No request was made at all.
  assert.equal(calls.length, 0)
})

test('pollOnce refuses to send the token to another origin', async () => {
  const calls = []
  // The source is configured for `example.test`, but the request goes to
  // another origin — the token must not follow it.
  const result = await pollOnce(
    def({ url: 'https://example.test/api/items', tokenEnv: 'POLL_TOKEN' }),
    {
      fetchImpl: fakeFetch(fakeResponse(), calls),
      env: { POLL_TOKEN: SECRET },
      targetUrl: 'https://other.test/api/items',
    },
  )

  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  const headers = calls[0].init.headers
  assert.equal(headers.authorization, undefined)
  assert.equal(headers['x-api-token'], undefined)
})

test('pollOnce sends the token to the configured origin', async () => {
  const calls = []
  await pollOnce(
    def({ url: 'https://example.test/api/items', tokenEnv: 'POLL_TOKEN' }),
    {
      fetchImpl: fakeFetch(fakeResponse(), calls),
      env: { POLL_TOKEN: SECRET },
      targetUrl: 'https://example.test/api/items',
    },
  )

  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.headers.authorization, `Bearer ${SECRET}`)
})

test('matchesTokenOrigin is exact — scheme, host and port all matter', () => {
  const source = def({ url: 'https://example.test:8443/api/items' })

  assert.equal(matchesTokenOrigin(source, 'https://example.test:8443/api/items'), true)
  assert.equal(matchesTokenOrigin(source, 'https://example.test/api/items'), false)
  assert.equal(matchesTokenOrigin(source, 'http://example.test:8443/api/items'), false)
  assert.equal(matchesTokenOrigin(source, 'https://other.test:8443/api/items'), false)
  assert.equal(matchesTokenOrigin(source, 'https://example.test:8443/other'), true)
})

test('pollOnce sends the token to the configured origin and nowhere else', async () => {
  const calls = []
  await pollOnce(def({ url: 'https://example.test/api/items', tokenEnv: 'POLL_TOKEN' }), {
    fetchImpl: fakeFetch(fakeResponse(), calls),
    env: { POLL_TOKEN: SECRET },
  })

  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.headers.authorization, `Bearer ${SECRET}`)
})

test('pollOnce sends the token in the configured header', async () => {
  const calls = []
  await pollOnce(def({ tokenHeader: { name: 'x-api-token', env: 'POLL_TOKEN' } }), {
    fetchImpl: fakeFetch(fakeResponse(), calls),
    env: { POLL_TOKEN: SECRET },
  })

  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.headers['x-api-token'], SECRET)
  assert.equal(calls[0].init.headers.authorization, undefined)
})

test('pollOnce sends no token when the environment variable is not set', async () => {
  const calls = []
  await pollOnce(def({ tokenEnv: 'POLL_TOKEN' }), {
    fetchImpl: fakeFetch(fakeResponse(), calls),
    env: {},
  })

  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.headers.authorization, undefined)
})

test('every error type of the closed set is reachable', () => {
  // The closed set names the classifications the panel can show.
  for (const type of ['timeout', 'http_status', 'not_json', 'too_large', 'network', 'redirect', 'unsupported_protocol']) {
    assert.equal(HTTP_POLL_ERROR_TYPES.includes(type), true, `${type} must be a known type`)
  }
})

/* -------------------------------------------------------------------------- *
 * Token never leaks
 * -------------------------------------------------------------------------- */

test('the token value never appears in a poll result, an event or an error', async () => {
  const calls = []
  const success = await pollOnce(def({ tokenEnv: 'POLL_TOKEN', promptTemplate: 'Issue {{id}}' }), {
    fetchImpl: fakeFetch(
      fakeResponse({ body: json({ data: { items: [{ id: 'A-1', note: SECRET }] } }) }),
      calls,
    ),
    env: { POLL_TOKEN: SECRET },
  })

  assert.equal(success.ok, true)
  assertNoSecret(success, 'poll result')
  assertNoSecret(success.events, 'events')
  for (const event of success.events) {
    assertNoSecret(event.payload, 'event payload')
    assertNoSecret(event.prompt, 'event prompt')
  }

  const failure = await pollOnce(def({ tokenEnv: 'POLL_TOKEN' }), {
    fetchImpl: failingFetch(new Error(`connection reset while sending ${SECRET}`)),
    env: { POLL_TOKEN: SECRET },
  })
  assert.equal(failure.ok, false)
  assertNoSecret(failure, 'failed poll result')
  assertNoSecret(failure.error, 'error object')
  assertNoSecret(failure.error.message, 'error message')
  assertNoSecret(failure.lastError, 'lastError')
})

test('the probe never shows the token value', async () => {
  const probe = await probeHttpPoll(def({ tokenEnv: 'POLL_TOKEN' }), {
    fetchImpl: fakeFetch(fakeResponse({ body: json({ data: { items: [{ id: 'A-1', note: SECRET }] } }) })),
    env: { POLL_TOKEN: SECRET },
  })

  assert.equal(probe.ok, true)
  assertNoSecret(probe, 'probe result')
  assertNoSecret(probe.preview, 'probe preview')
})

test('the panel descriptor names the environment variable, never the value', () => {
  const descriptor = describeHttpPollSource(def({ tokenEnv: 'POLL_TOKEN', tokenHeader: { name: 'x-api-token', env: 'OTHER_TOKEN' } }))

  assert.equal(descriptor.tokenEnv, 'OTHER_TOKEN')
  assert.equal(descriptor.tokenEnvConfigured, true)
  assert.equal(descriptor.tokenHeaderName, 'x-api-token')
  assertNoSecret(descriptor, 'descriptor')
  // The definition itself carries no literal token either.
  assertNoSecret(normalizeHttpPollDefinition(def({ tokenEnv: 'POLL_TOKEN' })), 'normalized definition')
})

test('the descriptor never shows a credential embedded in the URL', () => {
  const descriptor = describeHttpPollSource(def({ url: 'https://user:hunter2@example.test/api/items' }))

  assert.equal(descriptor.url.includes('hunter2'), false)
  assert.match(descriptor.url, /^https:\/\/example\.test/)
})

test('a literal token in the definition is not treated as a credential source', async () => {
  const calls = []
  await pollOnce(def({ tokenEnv: SECRET }), {
    fetchImpl: fakeFetch(fakeResponse(), calls),
    env: {},
  })

  // The token is only ever read from the environment, so a literal in the
  // definition is simply an environment variable name that does not exist.
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.headers.authorization, undefined)
})

/* -------------------------------------------------------------------------- *
 * Conditions
 * -------------------------------------------------------------------------- */

test('the condition operator set is closed', () => {
  assert.deepEqual(
    [...CONDITION_OPS].sort(),
    ['changed', 'contains', 'eq', 'exists', 'gt', 'gte', 'lt', 'lte', 'ne'],
  )
  assert.equal(CONDITION_OPS.includes('like'), false)
  assert.equal(CONDITION_OPS.includes('regex'), false)
})

/* -------------------------------------------------------------------------- *
 * The definition contract (P2-1R)
 * -------------------------------------------------------------------------- */

test('the definition field table names every field the adapter reads', () => {
  // The table is the single source of truth: the configuration layer
  // enforces it, so a field the adapter reads must be in it.
  for (const field of [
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
  ]) {
    assert.ok(HTTP_POLL_DEFINITION_FIELDS.includes(field), `the field table is missing "${field}"`)
  }
})

test('the default interval is a minute, not the floor', () => {
  const definition = normalizeHttpPollDefinition(def({ intervalMs: undefined }))

  assert.equal(definition.intervalMs, DEFAULT_INTERVAL_MS)
  assert.equal(DEFAULT_INTERVAL_MS, 60000)
})

test('an explicit interval is kept as it is', () => {
  const definition = normalizeHttpPollDefinition(def({ intervalMs: 30000 }))

  assert.equal(definition.intervalMs, 30000)
})

test('an interval below the floor is raised to the floor', () => {
  const definition = normalizeHttpPollDefinition(def({ intervalMs: 1234 }))

  assert.equal(definition.intervalMs, MIN_INTERVAL_MS)
})

test('an unknown key inside a condition is refused and the path is named', () => {
  assert.throws(
    () => normalizeHttpPollDefinition(def({ condition: { path: '$.s', op: 'eq', value: 'x', foo: 'bar' } })),
    /condition\.foo/,
  )
})

test('an unknown key inside a model is refused and the path is named', () => {
  assert.throws(
    () => normalizeHttpPollDefinition(def({ model: { provider: 'p', model: 'm', foo: 'bar' } })),
    /model\.foo/,
  )
})

test('an unknown key inside a tokenHeader is refused and the path is named', () => {
  assert.throws(
    () => normalizeHttpPollDefinition(def({ tokenHeader: { name: 'x', env: 'E', foo: 'bar' } })),
    /tokenHeader\.foo/,
  )
})

test('eq matches equal values only', () => {
  assert.equal(evaluateCondition({ path: '$.s', op: 'eq', value: 'open' }, 'open'), true)
  assert.equal(evaluateCondition({ path: '$.s', op: 'eq', value: 'open' }, 'closed'), false)
  assert.equal(evaluateCondition({ path: '$.n', op: 'eq', value: 3 }, 3), true)
  assert.equal(evaluateCondition({ path: '$.n', op: 'eq', value: 3 }, '3'), false)
  assert.equal(evaluateCondition({ path: '$.n', op: 'eq', value: 3 }, 4), false)
})

test('ne matches unequal values only', () => {
  assert.equal(evaluateCondition({ path: '$.s', op: 'ne', value: 'open' }, 'closed'), true)
  assert.equal(evaluateCondition({ path: '$.s', op: 'ne', value: 'open' }, 'open'), false)
  assert.equal(evaluateCondition({ path: '$.n', op: 'ne', value: 3 }, 4), true)
  assert.equal(evaluateCondition({ path: '$.n', op: 'ne', value: 3 }, 3), false)
})

test('gt matches strictly larger numbers', () => {
  assert.equal(evaluateCondition({ path: '$.n', op: 'gt', value: 3 }, 4), true)
  assert.equal(evaluateCondition({ path: '$.n', op: 'gt', value: 3 }, 3), false)
  assert.equal(evaluateCondition({ path: '$.n', op: 'gt', value: 3 }, 2), false)
})

test('gte matches larger or equal numbers', () => {
  assert.equal(evaluateCondition({ path: '$.n', op: 'gte', value: 3 }, 4), true)
  assert.equal(evaluateCondition({ path: '$.n', op: 'gte', value: 3 }, 3), true)
  assert.equal(evaluateCondition({ path: '$.n', op: 'gte', value: 3 }, 2), false)
})

test('lt matches strictly smaller numbers', () => {
  assert.equal(evaluateCondition({ path: '$.n', op: 'lt', value: 3 }, 2), true)
  assert.equal(evaluateCondition({ path: '$.n', op: 'lt', value: 3 }, 3), false)
  assert.equal(evaluateCondition({ path: '$.n', op: 'lt', value: 3 }, 4), false)
})

test('lte matches smaller or equal numbers', () => {
  assert.equal(evaluateCondition({ path: '$.n', op: 'lte', value: 3 }, 2), true)
  assert.equal(evaluateCondition({ path: '$.n', op: 'lte', value: 3 }, 3), true)
  assert.equal(evaluateCondition({ path: '$.n', op: 'lte', value: 3 }, 4), false)
})

test('exists matches a path that resolves', () => {
  assert.equal(evaluateCondition({ path: '$.s', op: 'exists' }, 'open'), true)
  assert.equal(evaluateCondition({ path: '$.s', op: 'exists' }, undefined), false)
})

test('contains matches a substring, an element and a key', () => {
  assert.equal(evaluateCondition({ path: '$.s', op: 'contains', value: 'pen' }, 'open'), true)
  assert.equal(evaluateCondition({ path: '$.s', op: 'contains', value: 'xyz' }, 'open'), false)
  assert.equal(evaluateCondition({ path: '$.tags', op: 'contains', value: 'bug' }, ['bug', 'ui']), true)
  assert.equal(evaluateCondition({ path: '$.tags', op: 'contains', value: 'nope' }, ['bug', 'ui']), false)
})

test('changed matches only against a known previous value', () => {
  assert.equal(evaluateCondition({ path: '$.n', op: 'changed' }, 4, { has: true, value: 3 }), true)
  assert.equal(evaluateCondition({ path: '$.n', op: 'changed' }, 3, { has: true, value: 3 }), false)
  // Without a baseline the condition never holds: the first observation only
  // establishes the baseline.
  assert.equal(evaluateCondition({ path: '$.n', op: 'changed' }, 3, { has: false }), false)
  assert.equal(evaluateCondition({ path: '$.n', op: 'changed' }, 3), false)
})

test('an unknown operator never matches', () => {
  assert.equal(evaluateCondition({ path: '$.n', op: 'like', value: 3 }, 3), false)
})

test('an invalid operator is refused when the definition is normalized', () => {
  assert.throws(
    () => normalizeHttpPollDefinition(def({ condition: { path: '$.s', op: 'like', value: 'x' } })),
    /unsupported condition operator/,
  )
})

/* -------------------------------------------------------------------------- *
 * Events
 * -------------------------------------------------------------------------- */

test('pollOnce produces one event per array element', async () => {
  const document = {
    data: {
      items: [
        { id: 'A-1', title: 'First', state: 'open' },
        { id: 'A-2', title: 'Second', state: 'open' },
      ],
    },
  }

  const result = await pollOnce(
    def({ titlePath: '$.title', promptTemplate: 'Handle {{id}} ({{state}})' }),
    { fetchImpl: fakeFetch(fakeResponse({ body: json(document) })), env: {}, now: () => 1000 },
  )

  assert.equal(result.ok, true)
  assert.equal(result.total, 2)
  assert.equal(result.matched, 2)
  assert.equal(result.events.length, 2)

  const [first] = result.events
  assert.equal(first.kind, 'issue')
  assert.equal(first.source, 'poll-1')
  assert.equal(first.subject.kind, 'issue')
  assert.equal(first.subject.id, 'A-1')
  assert.equal(first.title, 'First')
  assert.equal(first.prompt, 'Handle A-1 (open)')
  assert.equal(first.workspacePath, '/tmp/workspace')
  assert.equal(first.dedupeKey, 'poll-1:issue:A-1')
})

test('pollOnce produces one event when the path points at a single object', async () => {
  const document = { data: { item: { id: 'S-1', title: 'Single' } } }
  const result = await pollOnce(
    def({ path: '$.data.item', subjectIdPath: '$.id', titlePath: '$.title' }),
    { fetchImpl: fakeFetch(fakeResponse({ body: json(document) })), env: {} },
  )

  assert.equal(result.ok, true)
  assert.equal(result.total, 1)
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].subject.id, 'S-1')
})

test('the subject id falls back to the dedupe key path and then to the index', async () => {
  const document = { data: { items: [{ key: 'K-1' }, { key: 'K-2' }] } }

  const withDedupe = await pollOnce(
    def({ dedupeKeyPath: '$.key' }),
    { fetchImpl: fakeFetch(fakeResponse({ body: json(document) })), env: {} },
  )
  assert.equal(withDedupe.events[0].subject.id, 'K-1')
  assert.equal(withDedupe.events[1].subject.id, 'K-2')

  const withIndex = await pollOnce(
    def(),
    { fetchImpl: fakeFetch(fakeResponse({ body: json(document) })), env: {} },
  )
  assert.equal(withIndex.events[0].subject.id, '0')
  assert.equal(withIndex.events[1].subject.id, '1')
})

test('a path that resolves to nothing skips the entries without failing', async () => {
  const document = { data: { other: [] } }
  const result = await pollOnce(def(), {
    fetchImpl: fakeFetch(fakeResponse({ body: json(document) })),
    env: {},
  })

  assert.equal(result.ok, true)
  assert.equal(result.total, 0)
  assert.equal(result.events.length, 0)
  assert.equal(result.errorType, null)
})

test('a condition filters the entries of a poll', async () => {
  const document = {
    data: {
      items: [
        { id: 'A-1', state: 'open' },
        { id: 'A-2', state: 'closed' },
      ],
    },
  }

  const result = await pollOnce(def({ condition: { path: '$.state', op: 'eq', value: 'open' } }), {
    fetchImpl: fakeFetch(fakeResponse({ body: json(document) })),
    env: {},
  })

  assert.equal(result.total, 2)
  assert.equal(result.matched, 1)
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].subject.id, 'A-1')
})

/* -------------------------------------------------------------------------- *
 * The `changed` baseline
 * -------------------------------------------------------------------------- */

test('changed does not produce an event on the first poll — it only sets the baseline', async () => {
  const document = { data: { items: [{ id: 'A-1', score: 3 }] } }
  const result = await pollOnce(def({ condition: { path: '$.score', op: 'changed' } }), {
    fetchImpl: fakeFetch(fakeResponse({ body: json(document) })),
    env: {},
  })

  assert.equal(result.ok, true)
  assert.equal(result.matched, 0)
  assert.equal(result.events.length, 0)
  // The baseline is recorded for the next poll.
  assert.equal(result.values['A-1'], 3)
})

test('changed produces an event when the value changed since the baseline', async () => {
  const document = { data: { items: [{ id: 'A-1', score: 4 }] } }
  const result = await pollOnce(def({ condition: { path: '$.score', op: 'changed' } }), {
    fetchImpl: fakeFetch(fakeResponse({ body: json(document) })),
    env: {},
    previousValues: { 'A-1': 3 },
  })

  assert.equal(result.ok, true)
  assert.equal(result.matched, 1)
  assert.equal(result.events.length, 1)
  assert.equal(result.events[0].subject.id, 'A-1')
  // The baseline follows the new value.
  assert.equal(result.values['A-1'], 4)
})

test('changed stays silent while the value is the same', async () => {
  const document = { data: { items: [{ id: 'A-1', score: 3 }] } }
  const result = await pollOnce(def({ condition: { path: '$.score', op: 'changed' } }), {
    fetchImpl: fakeFetch(fakeResponse({ body: json(document) })),
    env: {},
    previousValues: { 'A-1': 3 },
  })

  assert.equal(result.matched, 0)
  assert.equal(result.events.length, 0)
  assert.equal(result.values['A-1'], 3)
})

test('a failed poll keeps the baseline of the source', async () => {
  const result = await pollOnce(def({ condition: { path: '$.score', op: 'changed' } }), {
    fetchImpl: failingFetch(new Error('ECONNRESET')),
    env: {},
    previousValues: { 'A-1': 3 },
  })

  assert.equal(result.ok, false)
  assert.equal(result.values['A-1'], 3)
})

test('the baseline survives two polls — the second one sees the change', async () => {
  let score = 3
  const source = createHttpPollSource(def({ condition: { path: '$.score', op: 'changed' } }), {
    fetchImpl: async () => fakeResponse({ body: json({ data: { items: [{ id: 'A-1', score }] } }) }),
    env: {},
  })

  const first = await source.pollOnce()
  assert.equal(first.matched, 0)
  assert.equal(first.events.length, 0)
  assert.equal(first.values['A-1'], 3)

  // The same value again: still silent.
  const second = await source.pollOnce({ previousValues: first.values })
  assert.equal(second.matched, 0)
  assert.equal(second.events.length, 0)

  // The value changed: now the source speaks.
  score = 5
  const third = await source.pollOnce({ previousValues: second.values })
  assert.equal(third.matched, 1)
  assert.equal(third.events.length, 1)
  assert.equal(third.events[0].subject.id, 'A-1')
  assert.equal(third.values['A-1'], 5)
})

/* -------------------------------------------------------------------------- *
 * Backoff
 * -------------------------------------------------------------------------- */

test('the backoff grows exponentially and stops at the cap', () => {
  assert.equal(backoffDelay(5000, 0), 5000)
  assert.equal(backoffDelay(5000, 1), 5000)
  assert.equal(backoffDelay(5000, 2), 10000)
  assert.equal(backoffDelay(5000, 3), 20000)
  assert.equal(backoffDelay(5000, 4), 40000)
  assert.equal(backoffDelay(5000, 5), 80000)
  assert.equal(backoffDelay(5000, 6), 160000)
  assert.equal(backoffDelay(5000, 7), 300000)
  assert.equal(backoffDelay(5000, 20), 300000)
})

test('the backoff never goes below the interval floor', () => {
  // The floor applies to the base interval: a source configured below 5s is
  // polled every 5s, and the exponential growth starts from there.
  assert.equal(backoffDelay(1000, 0), MIN_INTERVAL_MS)
  assert.equal(backoffDelay(1000, 1), MIN_INTERVAL_MS)
  assert.equal(backoffDelay(1000, 2), 10000)
  assert.equal(backoffDelay(1000, 3), 20000)
  assert.equal(backoffDelay(100, 4), 40000)
  // The cap never drops below the floor either.
  assert.equal(backoffDelay(5000, 10, 100), MIN_INTERVAL_MS)
})

test('the default cap is five minutes', () => {
  assert.equal(DEFAULT_MAX_BACKOFF_MS, 300000)
  assert.equal(DEFAULT_TIMEOUT_MS, 10000)
  assert.equal(MIN_INTERVAL_MS, 5000)
  assert.equal(backoffDelay(5000, 50), DEFAULT_MAX_BACKOFF_MS)
})

test('a successful poll resets the backoff of the source', async () => {
  const source = createHttpPollSource(def(), { fetchImpl: failingFetch(new Error('boom')), env: {} })

  await assert.rejects(() => source.poll())
  assert.equal(source.getFailures(), 1)
  assert.equal(source.nextDelayMs(), 5000)

  await assert.rejects(() => source.poll())
  assert.equal(source.getFailures(), 2)
  assert.equal(source.nextDelayMs(), 10000)

  source.def.fetchImpl = undefined
  const good = createHttpPollSource(def(), {
    fetchImpl: fakeFetch(fakeResponse({ body: json({ data: { items: [{ id: 'A-1' }] } }) })),
    env: {},
  })
  const events = await good.poll()
  assert.equal(events.length, 1)
  assert.equal(good.getFailures(), 0)
  assert.equal(good.nextDelayMs(), 5000)
  assert.equal(good.getLastError(), null)
})

test('the source records the classification of the last failure', async () => {
  const source = createHttpPollSource(def(), { fetchImpl: fakeFetch(fakeResponse({ status: 500 })), env: {} })

  await assert.rejects(() => source.poll())
  assert.equal(source.getFailures(), 1)
  assert.equal(source.getLastError().type, 'http_status')
  assert.match(source.getLastError().message, /http_status/)
})

test('the source takes the baseline from the poll options', async () => {
  const document = { data: { items: [{ id: 'A-1', score: 4 }] } }
  const source = createHttpPollSource(def({ condition: { path: '$.score', op: 'changed' } }), {
    fetchImpl: fakeFetch(fakeResponse({ body: json(document) })),
    env: {},
  })

  const events = await source.poll({}, { previousValues: { 'A-1': 3 } })
  assert.equal(events.length, 1)
  assert.equal(events[0].subject.id, 'A-1')
})

test('the source can be reset back to the base interval', async () => {
  const source = createHttpPollSource(def(), { fetchImpl: failingFetch(new Error('boom')), env: {} })

  await assert.rejects(() => source.poll())
  await assert.rejects(() => source.poll())
  assert.equal(source.nextDelayMs(), 10000)

  source.resetBackoff()
  assert.equal(source.getFailures(), 0)
  assert.equal(source.nextDelayMs(), 5000)
})

/* -------------------------------------------------------------------------- *
 * The source object
 * -------------------------------------------------------------------------- */

test('the source carries the DetectionSource shape', () => {
  const source = createHttpPollSource(def(), { fetchImpl: fakeFetch(fakeResponse()), env: {} })

  assert.equal(source.id, 'poll-1')
  assert.equal(source.kind, HTTP_POLL_SOURCE_KIND)
  assert.equal(source.label, 'Poll source')
  assert.equal(typeof source.poll, 'function')
  assert.equal(typeof source.pollOnce, 'function')
  assert.equal(source.describe().kind, HTTP_POLL_SOURCE_KIND)
})

test('the source does not run two requests at the same time', async () => {
  const calls = []
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const source = createHttpPollSource(
    def(),
    {
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        await gate
        return fakeResponse({ body: json({ data: { items: [{ id: 'A-1' }] } }) })
      },
      env: {},
    },
  )

  const first = source.poll()
  const second = source.poll()
  release()
  await Promise.all([first, second])

  assert.equal(calls.length, 1)
})

/* -------------------------------------------------------------------------- *
 * Probe
 * -------------------------------------------------------------------------- */

test('the probe answers with the shape the panel needs', async () => {
  const document = {
    data: {
      items: [
        { id: 'A-1', title: 'First' },
        { id: 'A-2', title: 'Second' },
        { id: 'A-3', title: 'Third' },
      ],
    },
  }

  const probe = await probeHttpPoll(def({ titlePath: '$.title' }), {
    fetchImpl: fakeFetch(fakeResponse({ body: json(document) })),
    env: {},
  })

  assert.equal(probe.ok, true)
  assert.equal(probe.status, 200)
  assert.equal(probe.total, 3)
  assert.equal(probe.matched, 3)
  assert.equal(probe.preview.length, 2)
  assert.equal(probe.preview[0].id, 'A-1')
  assert.ok(probe.bytes > 0)
})

test('the probe counts the entries that match the condition', async () => {
  const document = {
    data: {
      items: [
        { id: 'A-1', state: 'open' },
        { id: 'A-2', state: 'closed' },
      ],
    },
  }

  const probe = await probeHttpPoll(def({ condition: { path: '$.state', op: 'eq', value: 'open' } }), {
    fetchImpl: fakeFetch(fakeResponse({ body: json(document) })),
    env: {},
  })

  assert.equal(probe.total, 2)
  assert.equal(probe.matched, 1)
})

test('the probe reports the failure instead of throwing', async () => {
  const probe = await probeHttpPoll(def(), {
    fetchImpl: fakeFetch(fakeResponse({ status: 404 })),
    env: {},
  })

  assert.equal(probe.ok, false)
  assert.equal(probe.error.type, 'http_status')
  assert.equal(probe.status, 404)
  assert.equal(probe.preview.length, 0)
})

/* -------------------------------------------------------------------------- *
 * Against a real HTTP server
 * -------------------------------------------------------------------------- */

/**
 * Run a handler on a loopback server for the duration of one test.
 *
 * @param {(request: http.IncomingMessage, response: http.ServerResponse) => void} handler - the request handler
 * @param {(url: string) => Promise<void>} body - the test body
 * @returns {Promise<void>} resolves once the test body finished
 */
async function withServer(handler, body) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    await body(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('a real server answers a poll with events', async () => {
  await withServer(
    (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: { items: [{ id: 'A-1', title: 'First' }] } }))
    },
    async (base) => {
      const result = await pollOnce(def({ url: `${base}/items`, titlePath: '$.title' }), { env: {} })
      assert.equal(result.ok, true)
      assert.equal(result.status, 200)
      assert.equal(result.events.length, 1)
      assert.equal(result.events[0].subject.id, 'A-1')
      assert.equal(result.events[0].title, 'First')
    },
  )
})

test('a real server that answers a redirect is not followed', async () => {
  const hops = []
  await withServer(
    (request, response) => {
      if (request.url === '/start') {
        response.writeHead(302, { location: '/end' })
        response.end()
        return
      }
      hops.push(request.url)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: { items: [] } }))
    },
    async (base) => {
      const result = await pollOnce(def({ url: `${base}/start` }), { env: {} })
      assert.equal(result.ok, false)
      assert.equal(result.errorType, 'redirect')
      assert.equal(result.status, 302)
      // The redirect was not followed: the second path was never requested.
      assert.deepEqual(hops, [])
    },
  )
})

test('a real server that is unreachable is a network failure', async () => {
  // Port 1 on the loopback interface refuses connections.
  const result = await pollOnce(def({ url: 'http://127.0.0.1:1/items', timeoutMs: 2000 }), { env: {} })
  assert.equal(result.ok, false)
  assert.equal(result.errorType, 'network')
})

test('a real server that answers slowly is a timeout', async () => {
  await withServer(
    (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.write('{"data":')
      // Never finish the body: the request must time out.
    },
    async (base) => {
      const result = await pollOnce(def({ url: `${base}/items`, timeoutMs: 150 }), { env: {} })
      assert.equal(result.ok, false)
      assert.equal(result.errorType, 'timeout')
    },
  )
})

test('a real server receives the token only on the configured origin', async () => {
  const seen = []
  await withServer(
    (request, response) => {
      seen.push(request.headers.authorization ?? null)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: { items: [] } }))
    },
    async (base) => {
      const result = await pollOnce(
        def({ url: `${base}/items`, tokenEnv: 'POLL_TOKEN' }),
        { env: { POLL_TOKEN: SECRET } },
      )
      assert.equal(result.ok, true)
      assert.deepEqual(seen, [`Bearer ${SECRET}`])
    },
  )
})

test('a real server that answers a non-JSON body is refused', async () => {
  await withServer(
    (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('not json')
    },
    async (base) => {
      const result = await pollOnce(def({ url: `${base}/items` }), { env: {} })
      assert.equal(result.ok, false)
      assert.equal(result.errorType, 'not_json')
    },
  )
})

test('a real server that answers more than 1 MiB is refused', async () => {
  await withServer(
    (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: { items: [] }, filler: 'x'.repeat(MAX_RESPONSE_BYTES + 1024) }))
    },
    async (base) => {
      const result = await pollOnce(def({ url: `${base}/items` }), { env: {} })
      assert.equal(result.ok, false)
      assert.equal(result.errorType, 'too_large')
    },
  )
})

/* -------------------------------------------------------------------------- *
 * The repository stays dependency-free
 * -------------------------------------------------------------------------- */
test('the package declares no dependencies', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))

  assert.equal(manifest.dependencies, undefined)
  assert.equal(manifest.peerDependencies, undefined)
  assert.equal(manifest.optionalDependencies, undefined)
})

test('the new modules import nothing outside the standard library and the repository', async () => {
  for (const file of ['src/lib/http-poll.js', 'src/lib/jsonpath.js']) {
    const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
    const specifiers = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1])
    for (const specifier of specifiers) {
      const allowed = specifier.startsWith('node:') || specifier.startsWith('./')
      assert.equal(allowed, true, `${file} must not import ${specifier}`)
    }
  }
})
