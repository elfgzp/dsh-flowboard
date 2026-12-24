/**
 * dsh-flowboard — detection source layer tests (P1-5).
 *
 * Zero dependencies, `node:test` only.
 *
 * Run with:
 *
 * ```sh
 * node --test test/sources.test.mjs
 * ```
 *
 * @module dsh-flowboard/test/sources
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  AUDIT_EVENT_DEDUPLICATED,
  AUDIT_EVENT_RECEIVED,
  EventValidationError,
  LOOPBACK_INGEST_PATH,
  LOOPBACK_SOURCE_ID,
  MANUAL_SOURCE_ID,
  TOKEN_HEADER,
  auditEventDeduplicated,
  auditEventReceived,
  checkLoopbackAndToken,
  createDefaultSourceRegistry,
  createLoopbackWebhookSource,
  createManualSource,
  createSourceRegistry,
  isLoopbackAddress,
  normalizeEvent,
  readIngestToken,
  redactSecrets,
  registerSource,
  resolveDedupeKey,
  resolveSubjectKey,
  shouldMerge,
  toAuditRecord,
  tryNormalizeEvent,
} from '../src/lib/sources.js'

/**
 * Build a valid raw event.
 *
 * @param {Record<string, unknown>} [overrides] - fields to override
 * @returns {Record<string, unknown>} the raw event
 */
function rawEvent(overrides = {}) {
  return {
    kind: 'review-requested',
    source: 'loopback-webhook',
    deliveryId: 'delivery-1',
    subject: { kind: 'ticket', id: 'TICKET-42', attrs: { repo: 'demo' } },
    title: 'Review request',
    prompt: 'Please review this change.',
    workspacePath: '/tmp/demo',
    ...overrides,
  }
}

/**
 * Build a fake inbound request.
 *
 * @param {string} remoteAddress - the socket remote address
 * @param {Record<string, string>} [headers] - the request headers
 * @returns {object} the fake request
 */
function fakeRequest(remoteAddress, headers = {}) {
  return { socket: { remoteAddress }, headers }
}

/* -------------------------------------------------------------------------- *
 * Event normalization
 * -------------------------------------------------------------------------- */

test('normalizeEvent keeps the documented DetectionEvent shape', () => {
  const event = normalizeEvent(rawEvent({ agentPreset: 'standard', permissionPreset: 'read-only', workflow: 'review-loop' }))

  assert.equal(event.kind, 'review-requested')
  assert.equal(event.source, 'loopback-webhook')
  assert.equal(event.deliveryId, 'delivery-1')
  assert.deepEqual(event.subject, { kind: 'ticket', id: 'TICKET-42', attrs: { repo: 'demo' } })
  assert.equal(event.title, 'Review request')
  assert.equal(event.prompt, 'Please review this change.')
  assert.equal(event.workspacePath, '/tmp/demo')
  assert.equal(event.agentPreset, 'standard')
  assert.equal(event.permissionPreset, 'read-only')
  assert.equal(event.workflow, 'review-loop')
  assert.equal(event.payload, undefined)
})

test('normalizeEvent drops unknown fields, so a credential in the body never lands on the event', () => {
  const event = normalizeEvent(rawEvent({ token: 'super-secret', secret: 'nope', evil: { nested: true } }))

  assert.equal(event.token, undefined)
  assert.equal(event.secret, undefined)
  assert.equal(event.evil, undefined)
  assert.deepEqual(Object.keys(event).sort(), [
    'dedupeKey',
    'deliveryId',
    'kind',
    'prompt',
    'source',
    'subject',
    'title',
    'workspacePath',
  ])
})

test('normalizeEvent freezes the event so it cannot be edited downstream', () => {
  const event = normalizeEvent(rawEvent())

  assert.equal(Object.isFrozen(event), true)
  assert.equal(Object.isFrozen(event.subject), true)
  assert.throws(() => {
    event.title = 'changed'
  }, TypeError)
})

test('normalizeEvent rejects an event with missing required fields', () => {
  const result = tryNormalizeEvent({ kind: 'x' })

  assert.equal(result.ok, false)
  assert.ok(result.error instanceof EventValidationError)
  assert.ok(result.error.issues.some((issue) => issue.includes('deliveryId')))
  assert.ok(result.error.issues.some((issue) => issue.includes('subject')))
  assert.ok(result.error.issues.some((issue) => issue.includes('prompt')))
})

test('normalizeEvent fills identity fields from the source defaults', () => {
  const event = normalizeEvent(
    { subject: { kind: 'ticket', id: 'T-1' }, title: 't', prompt: 'p', workspacePath: '/tmp' },
    { defaults: { kind: 'manual', source: 'manual', deliveryId: 'manual-1' } },
  )

  assert.equal(event.kind, 'manual')
  assert.equal(event.source, 'manual')
  assert.equal(event.deliveryId, 'manual-1')
})

/* -------------------------------------------------------------------------- *
 * Dedupe key
 * -------------------------------------------------------------------------- */

test('the default dedupe key is kind:source:subject.kind:subject.id', () => {
  const event = normalizeEvent(rawEvent())

  assert.equal(event.dedupeKey, 'review-requested:loopback-webhook:ticket:TICKET-42')
  assert.equal(resolveDedupeKey(event), 'review-requested:loopback-webhook:ticket:TICKET-42')
})

test('an explicit dedupe key wins over the default one', () => {
  const event = normalizeEvent(rawEvent({ dedupeKey: 'custom-key' }))

  assert.equal(event.dedupeKey, 'custom-key')
  assert.equal(resolveDedupeKey(event), 'custom-key')
})

test('resolveDedupeKey derives a key for a bare event object', () => {
  assert.equal(
    resolveDedupeKey({ kind: 'k', source: 's', subject: { kind: 'sk', id: 'sid' } }),
    'k:s:sk:sid',
  )
})

test('the subject key is the subject id', () => {
  assert.equal(resolveSubjectKey(normalizeEvent(rawEvent())), 'TICKET-42')
})

/* -------------------------------------------------------------------------- *
 * Merge decision: dedupe key, subject mutual exclusion, parallelism
 * -------------------------------------------------------------------------- */

test('a repeated event with the same dedupe key merges into the running flow', () => {
  const event = normalizeEvent(rawEvent())
  const state = {
    flows: [
      { id: 'flow-1', status: 'running', dedupeKey: event.dedupeKey, subject: { kind: 'ticket', id: 'TICKET-42' } },
    ],
  }

  const decision = shouldMerge(event, state)

  assert.equal(decision.merge, true)
  assert.equal(decision.reason, 'dedupe-key')
  assert.equal(decision.flowId, 'flow-1')
})

test('an event for a subject that already has a running flow merges, even with another kind', () => {
  const event = normalizeEvent(rawEvent({ kind: 'comment-added', deliveryId: 'delivery-2' }))
  const state = {
    flows: [{ id: 'flow-1', status: 'running', dedupeKey: 'other:key', subject: { kind: 'ticket', id: 'TICKET-42' } }],
  }

  const decision = shouldMerge(event, state)

  assert.equal(decision.merge, true)
  assert.equal(decision.reason, 'subject')
  assert.equal(decision.flowId, 'flow-1')
})

test('an event for a different subject does not merge', () => {
  const event = normalizeEvent(rawEvent({ subject: { kind: 'ticket', id: 'TICKET-99' } }))
  const state = {
    flows: [{ id: 'flow-1', status: 'running', dedupeKey: 'other:key', subject: { kind: 'ticket', id: 'TICKET-42' } }],
  }

  const decision = shouldMerge(event, state)

  assert.equal(decision.merge, false)
  assert.equal(decision.reason, 'new')
  assert.equal(decision.flowId, null)
})

test('a finished flow does not block a new event for the same subject', () => {
  const event = normalizeEvent(rawEvent())
  const state = {
    flows: [{ id: 'flow-1', status: 'done', dedupeKey: event.dedupeKey, subject: { kind: 'ticket', id: 'TICKET-42' } }],
  }

  assert.equal(shouldMerge(event, state).merge, false)
})

test('an abandoned flow does not block a new event for the same subject', () => {
  const event = normalizeEvent(rawEvent())
  const state = {
    flows: [{ id: 'flow-1', status: 'abandoned', dedupeKey: event.dedupeKey, subject: { kind: 'ticket', id: 'TICKET-42' } }],
  }

  assert.equal(shouldMerge(event, state).merge, false)
})

test('a flow waiting for a human still holds its subject', () => {
  const event = normalizeEvent(rawEvent())
  const state = {
    flows: [{ id: 'flow-1', status: 'waiting_human', dedupeKey: event.dedupeKey, subject: { kind: 'ticket', id: 'TICKET-42' } }],
  }

  const decision = shouldMerge(event, state)

  assert.equal(decision.merge, true)
  assert.equal(decision.flowId, 'flow-1')
})

test('different subjects run in parallel: both decide "new" against the same state', () => {
  const state = { flows: [] }
  const first = normalizeEvent(rawEvent({ deliveryId: 'd1', subject: { kind: 'ticket', id: 'A' } }))
  const second = normalizeEvent(rawEvent({ deliveryId: 'd2', subject: { kind: 'ticket', id: 'B' } }))

  assert.equal(shouldMerge(first, state).merge, false)
  assert.equal(shouldMerge(second, state).merge, false)
})

test('shouldMerge accepts the flow list shapes a store may hand over', () => {
  const event = normalizeEvent(rawEvent())

  for (const state of [
    [{ id: 'flow-1', status: 'running', dedupeKey: event.dedupeKey }],
    { flows: [{ id: 'flow-1', status: 'running', dedupeKey: event.dedupeKey }] },
    { flows: { 'flow-1': { id: 'flow-1', status: 'running', dedupeKey: event.dedupeKey } } },
    { activeFlows: [{ id: 'flow-1', status: 'running', dedupeKey: event.dedupeKey }] },
  ]) {
    const decision = shouldMerge(event, state)
    assert.equal(decision.merge, true)
    assert.equal(decision.flowId, 'flow-1')
  }
})

test('shouldMerge does not mutate the event or the state', () => {
  const event = normalizeEvent(rawEvent())
  const state = { flows: [{ id: 'flow-1', status: 'running', dedupeKey: event.dedupeKey }] }
  const snapshot = JSON.stringify(state)

  shouldMerge(event, state)

  assert.equal(JSON.stringify(state), snapshot)
  assert.equal(event.title, 'Review request')
})

/* -------------------------------------------------------------------------- *
 * Loopback and token gate
 * -------------------------------------------------------------------------- */

test('isLoopbackAddress accepts every loopback spelling Node emits', () => {
  for (const address of ['127.0.0.1', '127.0.0.2', '127.1.2.3', '::1', '::ffff:127.0.0.1', '::ffff:127.1.2.3']) {
    assert.equal(isLoopbackAddress(address), true, address)
  }
})

test('isLoopbackAddress refuses every non-loopback address', () => {
  for (const address of ['10.0.0.1', '192.168.1.10', '172.16.0.1', '8.8.8.8', '::ffff:10.0.0.1', '2001:db8::1', '', undefined, null, 42]) {
    assert.equal(isLoopbackAddress(address), false, String(address))
  }
})

test('checkLoopbackAndToken refuses a non-loopback caller with 403 before it looks at the token', () => {
  const request = fakeRequest('10.0.0.5', { [TOKEN_HEADER]: 'right-token' })

  assert.equal(checkLoopbackAndToken(request, 'right-token'), 403)
})

test('checkLoopbackAndToken refuses a loopback caller with a wrong token with 401', () => {
  const request = fakeRequest('127.0.0.1', { [TOKEN_HEADER]: 'wrong-token' })

  assert.equal(checkLoopbackAndToken(request, 'right-token'), 401)
})

test('checkLoopbackAndToken refuses a loopback caller with no token with 401', () => {
  assert.equal(checkLoopbackAndToken(fakeRequest('127.0.0.1'), 'right-token'), 401)
})

test('checkLoopbackAndToken refuses a loopback caller when no token is configured', () => {
  assert.equal(checkLoopbackAndToken(fakeRequest('127.0.0.1', { [TOKEN_HEADER]: 'anything' }), ''), 401)
})

test('checkLoopbackAndToken lets a loopback caller with the right token through', () => {
  const request = fakeRequest('127.0.0.1', { [TOKEN_HEADER]: 'right-token' })

  assert.equal(checkLoopbackAndToken(request, 'right-token'), null)
})

test('checkLoopbackAndToken accepts the token as an Authorization bearer header', () => {
  const request = fakeRequest('127.0.0.1', { authorization: 'Bearer right-token' })

  assert.equal(checkLoopbackAndToken(request, 'right-token'), null)
  assert.equal(readIngestToken(request), 'right-token')
})

test('checkLoopbackAndToken compares tokens in constant time over equal-length digests', () => {
  // Two different-length secrets must still be compared safely (no throw, no leak
  // of the length through an exception).
  assert.equal(checkLoopbackAndToken(fakeRequest('127.0.0.1', { [TOKEN_HEADER]: 'a' }), 'a-much-longer-secret'), 401)
  assert.equal(checkLoopbackAndToken(fakeRequest('127.0.0.1', { [TOKEN_HEADER]: 'a-much-longer-secret' }), 'a'), 401)
})

/* -------------------------------------------------------------------------- *
 * Generic sources
 * -------------------------------------------------------------------------- */

test('the manual source produces a normalized event without touching the network', () => {
  const source = createManualSource({ now: () => 1_700_000_000_000 })
  const event = source.ingest({
    subject: { kind: 'ticket', id: 'T-1' },
    title: 'Manual run',
    prompt: 'do the thing',
    workspacePath: '/tmp',
  })

  assert.equal(source.id, MANUAL_SOURCE_ID)
  assert.equal(source.kind, 'manual')
  assert.equal(event.kind, 'manual')
  assert.equal(event.source, MANUAL_SOURCE_ID)
  assert.equal(event.deliveryId.startsWith('manual-'), true)
  assert.equal(event.dedupeKey, 'manual:manual:ticket:T-1')
  assert.equal(typeof source.poll, 'undefined')
  assert.equal(typeof source.subscribe, 'undefined')
})

test('the manual source gives every trigger its own delivery id', () => {
  const source = createManualSource({ now: () => 1_700_000_000_000 })
  const payload = { subject: { kind: 'ticket', id: 'T-1' }, title: 't', prompt: 'p', workspacePath: '/tmp' }

  assert.notEqual(source.ingest(payload).deliveryId, source.ingest(payload).deliveryId)
})

test('the loopback webhook source forces its own source id and keeps a declared kind', () => {
  const source = createLoopbackWebhookSource({ token: 'tok' })
  const event = source.ingest(rawEvent({ source: 'someone-else' }))

  assert.equal(source.id, LOOPBACK_SOURCE_ID)
  assert.equal(event.source, LOOPBACK_SOURCE_ID)
  assert.equal(event.kind, 'review-requested')
  assert.equal(source.hasToken(), true)
  assert.equal(LOOPBACK_INGEST_PATH, '/flowboard/ingest')
})

test('the loopback webhook source verifies requests with its own token', () => {
  const source = createLoopbackWebhookSource({ token: 'tok' })

  assert.equal(source.verify(fakeRequest('127.0.0.1', { [TOKEN_HEADER]: 'tok' })), null)
  assert.equal(source.verify(fakeRequest('127.0.0.1', { [TOKEN_HEADER]: 'nope' })), 401)
  assert.equal(source.verify(fakeRequest('10.0.0.1', { [TOKEN_HEADER]: 'tok' })), 403)
})

test('the loopback webhook source keeps its token out of its own descriptor', () => {
  const source = createLoopbackWebhookSource({ token: 'super-secret' })
  const serialized = JSON.stringify(source)

  assert.equal(serialized.includes('super-secret'), false)
})

/* -------------------------------------------------------------------------- *
 * Registry
 * -------------------------------------------------------------------------- */

test('the registry registers sources and rejects a duplicate id', () => {
  const registry = createSourceRegistry()
  const source = createManualSource()

  assert.equal(registerSource(registry, source), source)
  assert.equal(registry.has(MANUAL_SOURCE_ID), true)
  assert.equal(registry.listSources().length, 1)
  assert.throws(() => registry.registerSource(createManualSource()), TypeError)
  assert.throws(() => registry.registerSource({ kind: 'x' }), TypeError)
})

test('the registry exposes exactly the /sources metadata fields', () => {
  const registry = createDefaultSourceRegistry({ loopbackToken: 'tok', now: () => 1_700_000_000_000 })
  const list = registry.list()

  assert.equal(list.length, 2)
  for (const entry of list) {
    assert.deepEqual(Object.keys(entry).sort(), [
      'enabled',
      'eventCount',
      'id',
      'kind',
      'label',
      'lastError',
      'lastEventAt',
    ])
    assert.equal(typeof entry.id, 'string')
    assert.equal(typeof entry.kind, 'string')
    assert.equal(typeof entry.label, 'string')
    assert.equal(typeof entry.enabled, 'boolean')
    assert.equal(entry.lastEventAt, null)
    assert.equal(entry.lastError, null)
    assert.equal(entry.eventCount, 0)
  }
  assert.deepEqual(list.map((entry) => entry.id), [MANUAL_SOURCE_ID, LOOPBACK_SOURCE_ID])
})

test('the registry counts events and stamps the last event time', () => {
  let clock = 1_700_000_000_000
  const registry = createDefaultSourceRegistry({ loopbackToken: 'tok', now: () => clock })
  const payload = {
    kind: 'review-requested',
    deliveryId: 'd1',
    subject: { kind: 'ticket', id: 'T-1' },
    title: 't',
    prompt: 'p',
    workspacePath: '/tmp',
  }

  const first = registry.ingest(LOOPBACK_SOURCE_ID, payload)
  assert.equal(first.ok, true)
  clock += 5_000
  const second = registry.ingest(LOOPBACK_SOURCE_ID, payload)

  assert.equal(second.ok, true)
  const entry = registry.list().find((item) => item.id === LOOPBACK_SOURCE_ID)
  assert.equal(entry.eventCount, 2)
  assert.equal(entry.lastEventAt, 1_700_000_005_000)
  assert.equal(entry.lastError, null)
})

test('the registry records the last error of a rejected event', () => {
  const registry = createDefaultSourceRegistry({ loopbackToken: 'tok' })

  const result = registry.ingest(LOOPBACK_SOURCE_ID, { kind: 'x' })

  assert.equal(result.ok, false)
  const entry = registry.list().find((item) => item.id === LOOPBACK_SOURCE_ID)
  assert.equal(entry.eventCount, 0)
  assert.equal(typeof entry.lastError, 'string')
  assert.equal(entry.lastError.length > 0, true)
})

test('the registry can enable and disable a source', () => {
  const registry = createDefaultSourceRegistry()

  assert.equal(registry.setEnabled(MANUAL_SOURCE_ID, false), false)
  assert.equal(registry.list().find((item) => item.id === MANUAL_SOURCE_ID).enabled, false)
  assert.equal(registry.setEnabled('nope', false), false)
})

test('the registry rejects ingestion by an unknown source', () => {
  const registry = createSourceRegistry()

  const result = registry.ingest('nope', {})

  assert.equal(result.ok, false)
  assert.match(result.error.message, /unknown source/)
})

test('no P1 source polls or subscribes, so the registry finds nothing to poll', async () => {
  const registry = createDefaultSourceRegistry()

  assert.deepEqual(await registry.pollAll({}, {}), [])
  assert.deepEqual(registry.subscribeAll(() => {}), [])
})

/* -------------------------------------------------------------------------- *
 * Audit records
 * -------------------------------------------------------------------------- */

test('the received audit record names the event and carries no credential', () => {
  const event = normalizeEvent(rawEvent({ payload: { apiKey: 'leak-me', note: 'fine' } }))
  const record = auditEventReceived(event)

  assert.equal(record.event, AUDIT_EVENT_RECEIVED)
  assert.equal(record.deliveryId, 'delivery-1')
  assert.equal(record.dedupeKey, 'review-requested:loopback-webhook:ticket:TICKET-42')
  assert.equal(record.payload.apiKey, '[redacted]')
  assert.equal(record.payload.note, 'fine')
  assert.equal(JSON.stringify(record).includes('leak-me'), false)
})

test('the deduplicated audit record names the flow it merged into', () => {
  const event = normalizeEvent(rawEvent())
  const record = auditEventDeduplicated(event, { flowId: 'flow-7', reason: 'subject' })

  assert.equal(record.event, AUDIT_EVENT_DEDUPLICATED)
  assert.equal(record.flowId, 'flow-7')
  assert.equal(record.mergeReason, 'subject')
})

test('the redactor hides every credential-looking key', () => {
  const redacted = redactSecrets({
    token: 'a',
    apiKey: 'b',
    password: 'c',
    Authorization: 'd',
    nested: { secret: 'e', keep: 'f' },
    list: [{ credential: 'g' }],
  })

  assert.equal(redacted.token, '[redacted]')
  assert.equal(redacted.apiKey, '[redacted]')
  assert.equal(redacted.password, '[redacted]')
  assert.equal(redacted.Authorization, '[redacted]')
  assert.equal(redacted.nested.secret, '[redacted]')
  assert.equal(redacted.nested.keep, 'f')
  assert.equal(redacted.list[0].credential, '[redacted]')
})

test('the audit record never carries the ingest token', () => {
  const source = createLoopbackWebhookSource({ token: 'super-secret-token' })
  const event = source.ingest(rawEvent())
  const record = toAuditRecord(event)

  assert.equal(JSON.stringify(record).includes('super-secret-token'), false)
})

/* -------------------------------------------------------------------------- *
 * The usage pattern P1-6 (executor) and P1-7 (route layer) build on
 * -------------------------------------------------------------------------- */

test('the executor pattern: accept, decide, audit, and never mutate the event', () => {
  const registry = createDefaultSourceRegistry({ loopbackToken: 'tok', now: () => 1_700_000_000_000 })
  const state = { flows: [] }
  const audit = []

  // P1-7: the route fences the request, then hands the body to the source.
  const request = fakeRequest('127.0.0.1', { [TOKEN_HEADER]: 'tok' })
  assert.equal(checkLoopbackAndToken(request, 'tok'), null)

  const accepted = registry.ingest(LOOPBACK_SOURCE_ID, rawEvent())
  assert.equal(accepted.ok, true)
  const event = accepted.event
  audit.push(auditEventReceived(event))

  // P1-6: the executor decides whether the event opens a flow or merges.
  const decision = shouldMerge(event, state)
  assert.equal(decision.merge, false)
  assert.equal(decision.reason, 'new')

  // The flow is now running for that subject; a second event for the same
  // subject must merge instead of opening a second flow.
  state.flows.push({ id: 'flow-1', status: 'running', dedupeKey: event.dedupeKey, subject: event.subject })

  const second = registry.ingest(LOOPBACK_SOURCE_ID, rawEvent({ deliveryId: 'delivery-2' }))
  const secondDecision = shouldMerge(second.event, state)
  assert.equal(secondDecision.merge, true)
  assert.equal(secondDecision.reason, 'dedupe-key')
  assert.equal(secondDecision.flowId, 'flow-1')
  audit.push(auditEventDeduplicated(second.event, secondDecision))

  assert.deepEqual(audit.map((record) => record.event), [AUDIT_EVENT_RECEIVED, AUDIT_EVENT_DEDUPLICATED])
  assert.equal(audit[1].flowId, 'flow-1')

  // The accepted event was never edited by the merge decision.
  assert.equal(event.title, 'Review request')
  assert.equal(event.deliveryId, 'delivery-1')
  assert.equal(Object.isFrozen(event), true)
})
