/**
 * dsh-flowboard — integration tests (P1-9).
 *
 * These tests cover the seams that only exist once the layers are wired
 * together: the title-based session binding, the missing-receipt
 * detection, the Delivery ledger, and the model passthrough. Each one is
 * a real transaction over the real store and the real audit trail, so a
 * regression in one layer shows up here rather than only on a live host.
 *
 * Zero dependencies: `node:test` plus `node:assert/strict`.
 *
 *   node --test test/integration.test.mjs
 */

import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildSessionTitle, createExecutor, readSessionMetadata } from '../src/lib/executor.js'
import { openStore } from '../src/lib/store.js'
import { normalizeEvent } from '../src/lib/sources.js'

/* -------------------------------------------------------------------------- *
 * Fixtures
 * -------------------------------------------------------------------------- */

/** A fixed clock reading. */
const NOW = 1_700_000_000_000

/** An absolute workspace path the fake runtime accepts. */
const WORKSPACE = '/tmp/flowboard-workspace'

/**
 * The flow spec used by the tests.
 *
 * It is shaped like the shipped `review-loop`: an entry, a repair branch,
 * and a step budget.
 */
const SPEC = {
  name: 'review-loop',
  entry: 'review',
  steps: {
    review: {
      prompt: 'review body',
      on_pass: 'fix',
      on_fail: { product: 'fix', test: 'done', environment: 'done', unknown: 'done' },
      max_runs: 2,
      once: false,
      timeout: '30m',
      agent_preset: 'standard',
      permission_preset: 'read-only',
      workspace_path: null,
    },
    fix: {
      prompt: 'fix body',
      on_pass: 'review',
      on_fail: { product: 'fix', test: 'done', environment: 'done', unknown: 'done' },
      max_runs: 2,
      once: false,
      timeout: '30m',
      agent_preset: 'standard',
      permission_preset: 'read-only',
      workspace_path: null,
    },
  },
}

/** The scratch directory every fixture of this file works in. */
let workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-integration-'))

after(() => {
  fs.rmSync(workspace, { recursive: true, force: true })
})

/**
 * Create a store backed by a temporary file.
 *
 * @returns {{ store: object, stateFile: string }} the store and its file
 */
function createStore() {
  const dir = fs.mkdtempSync(path.join(workspace, 'case-'))
  const stateFile = path.join(dir, 'state.json')
  return { store: openStore(stateFile), stateFile }
}

/**
 * Create a fake audit trail that keeps every line in memory.
 *
 * @returns {{ lines: object[], append: (line: object) => Promise<boolean> }} the fake trail
 */
function createFakeAudit() {
  const lines = []
  return {
    lines,
    append: async (line) => {
      lines.push(line)
      return true
    },
  }
}

/**
 * Create a fake webhook runtime that records every delivery.
 *
 * @returns {{ deliveries: object[], dispatch: (delivery: object) => object }} the fake runtime
 */
function createFakeRuntime() {
  const deliveries = []
  return {
    deliveries,
    dispatch(delivery) {
      deliveries.push(delivery)
      return { ok: true }
    },
  }
}

/**
 * Build a normalized detection event.
 *
 * @param {object} [overrides] - fields to override
 * @returns {object} the frozen event
 */
function makeEvent(overrides = {}) {
  return normalizeEvent({
    kind: 'manual',
    source: 'manual',
    deliveryId: 'delivery-1',
    subject: { kind: 'ticket', id: 'T-1' },
    title: 'please look at this',
    prompt: 'fix the bug',
    workspacePath: WORKSPACE,
    workflow: 'review-loop',
    ...overrides,
  })
}

/**
 * Build an executor over a temporary store and fake collaborators.
 *
 * @returns {object} the fixture
 */
function createFixture() {
  const { store, stateFile } = createStore()
  const audit = createFakeAudit()
  const runtime = createFakeRuntime()
  const executor = createExecutor({
    store,
    audit,
    flows: new Map([[SPEC.name, SPEC]]),
    webhookRuntime: runtime,
    now: () => NOW,
  })
  return { store, audit, runtime, executor, stateFile }
}

/* -------------------------------------------------------------------------- *
 * The title-based session binding
 * -------------------------------------------------------------------------- */

test('the session title binds the run token to its session', async () => {
  const { store, executor } = createFixture()

  const started = await executor.handleEvent(makeEvent())
  const token = started.runToken
  assert.ok(token)

  // Before the binding, the pending run has no session.
  assert.equal(store.state.pendingRuns[token].sessionId, null)

  // The title carries the token, so the session that owns it is known.
  const title = buildSessionTitle('T-1', 'review', token)
  const bound = await executor.bindFromTitle(title, 'session-abc')

  assert.deepEqual(bound, { token, sessionId: 'session-abc' })
  assert.equal(store.state.pendingRuns[token].sessionId, 'session-abc')
})

test('a title that carries no token binds nothing', async () => {
  const { executor } = createFixture()
  await executor.handleEvent(makeEvent())

  assert.equal(await executor.bindFromTitle('an ordinary session title', 'session-abc'), null)
  assert.equal(await executor.bindFromTitle('[flow] T-1 · review · fb-notatoken', 'session-abc'), null)
})

test('a human-readable title still binds its run token', async () => {
  const { store, runtime, executor } = createFixture()

  const started = await executor.handleEvent(makeEvent())
  const token = started.runToken
  const delivery = runtime.deliveries[0]

  // The title names the task the person actually submitted, not the ids.
  assert.equal(delivery.event.title, `please look at this · review · ${token}`)
  assert.equal(delivery.event.title.includes(started.flowId), false)

  // The ids are independently associated, so no routing fact depends on
  // parsing the title.
  assert.deepEqual(readSessionMetadata(delivery), {
    flowboard: {
      flowId: started.flowId,
      subjectId: 'T-1',
      stepId: 'review',
      runToken: token,
    },
  })

  // The primary title binding still resolves the run from its token tail.
  const bound = await executor.bindFromTitle(delivery.event.title, 'session-abc')
  assert.deepEqual(bound, { token, sessionId: 'session-abc' })
  assert.equal(store.state.pendingRuns[token].sessionId, 'session-abc')
})

test('a session created before the readable title keeps its binding', async () => {
  const { store, executor } = createFixture()

  const started = await executor.handleEvent(makeEvent())
  const token = started.runToken

  // A session already running under the old title shape must still bind.
  const legacy = `[flow] T-1 · review · ${token}`
  const bound = await executor.bindFromTitle(legacy, 'session-legacy')

  assert.deepEqual(bound, { token, sessionId: 'session-legacy' })
  assert.equal(store.state.pendingRuns[token].sessionId, 'session-legacy')
})

test('the ledger keeps the ids of a run whose title was renamed', async () => {
  const { store, runtime, executor } = createFixture()

  const started = await executor.handleEvent(makeEvent())
  const token = started.runToken
  const pending = store.state.pendingRuns[token]

  // A person renames the session: the title no longer carries any id.
  assert.equal(await executor.bindFromTitle('a friendlier name', 'session-abc'), null)

  // The association is independent of the title.
  assert.equal(pending.flowId, started.flowId)
  assert.equal(pending.step, 'review')
  assert.equal(pending.subjectId, 'T-1')
  assert.deepEqual(readSessionMetadata(runtime.deliveries[0]).flowboard, {
    flowId: started.flowId,
    subjectId: 'T-1',
    stepId: 'review',
    runToken: token,
  })
})

test('a run already claimed by another session is not rebound', async () => {
  const { store, executor } = createFixture()

  const started = await executor.handleEvent(makeEvent())
  const token = started.runToken
  const title = buildSessionTitle('T-1', 'review', token)

  await executor.bindFromTitle(title, 'session-one')
  const second = await executor.bindFromTitle(title, 'session-two')

  assert.equal(second, null)
  assert.equal(store.state.pendingRuns[token].sessionId, 'session-one')
})

/* -------------------------------------------------------------------------- *
 * The missing-receipt detection
 * -------------------------------------------------------------------------- */

test('a turn that ended without a receipt waits for a human', async () => {
  const { store, audit, executor } = createFixture()

  const started = await executor.handleEvent(makeEvent())
  const token = started.runToken
  await executor.bindFromTitle(buildSessionTitle('T-1', 'review', token), 'session-abc')

  const outcome = await executor.detectMissingReceipt('session-abc', { kind: 'completed' })

  assert.equal(outcome.ok, true)
  assert.equal(outcome.flowId, started.flowId)

  // The flow waits; it does not advance and it does not re-run.
  assert.equal(store.state.flows[started.flowId].status, 'waiting_human')
  assert.equal(store.state.flows[started.flowId].errorCause, 'report_missing')

  // The trail says why.
  const waiting = audit.lines.filter((line) => line.event === 'flow.waiting_human')
  assert.equal(waiting.length, 1)
  assert.equal(waiting[0].errorCause, 'report_missing')
})

test('a blocked turn is not a conclusion and a filed receipt is not a miss', async () => {
  const { store, executor } = createFixture()

  const started = await executor.handleEvent(makeEvent())
  const token = started.runToken
  await executor.bindFromTitle(buildSessionTitle('T-1', 'review', token), 'session-abc')

  // A blocked turn is not a conclusion: the timeout sweep is the backstop.
  const blocked = await executor.detectMissingReceipt('session-abc', { kind: 'blocked' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'not_a_conclusion')
  assert.equal(store.state.flows[started.flowId].status, 'running')

  // A filed receipt is never a miss.
  await store.update((state) => {
    state.pendingRuns[token].receipt = { verdict: 'passed', summary: 'ok' }
  })
  const filed = await executor.detectMissingReceipt('session-abc', { kind: 'completed' })
  assert.equal(filed.ok, false)
  assert.equal(filed.reason, 'no_pending_run')
  assert.equal(store.state.flows[started.flowId].status, 'running')
})

/* -------------------------------------------------------------------------- *
 * The Delivery ledger
 * -------------------------------------------------------------------------- */

test('two waits for one subject and cause are one Delivery with a count', async () => {
  const { store, executor } = createFixture()

  // The first wait: the step ended without a receipt.
  const first = await executor.handleEvent(makeEvent({ deliveryId: 'delivery-1' }))
  await executor.bindFromTitle(buildSessionTitle('T-1', 'review', first.runToken), 'session-abc')
  await executor.detectMissingReceipt('session-abc', { kind: 'completed' })

  const deliveries = executor.getDeliveries()
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].count, 1)
  assert.equal(deliveries[0].errorCause, 'report_missing')
  assert.equal(deliveries[0].subject.id, 'T-1')
  assert.equal(deliveries[0].readAt, null)

  // The second wait for the same subject and the same cause is a reminder,
  // not a second question. The first flow is abandoned first: a live flow
  // for a subject swallows a repeated event instead of opening a second
  // one, and the question would then be about the same step.
  await executor.abandonFlow(first.flowId, { reason: 'test' })
  const second = await executor.handleEvent(makeEvent({ deliveryId: 'delivery-2' }))
  assert.equal(second.status, 'started')
  assert.notEqual(second.flowId, first.flowId)
  await executor.bindFromTitle(buildSessionTitle('T-1', 'review', second.runToken), 'session-def')
  await executor.detectMissingReceipt('session-def', { kind: 'completed' })

  const merged = executor.getDeliveries()
  assert.equal(merged.length, 1)
  assert.equal(merged[0].count, 2)
  assert.equal(merged[0].flowId, second.flowId)
})

/* -------------------------------------------------------------------------- *
 * The model passthrough
 * -------------------------------------------------------------------------- */

test('the event model reaches the dispatched session request', async () => {
  const { runtime, executor } = createFixture()

  await executor.handleEvent(
    makeEvent({ model: { provider: 'minimax-cn', model: 'MiniMax-M3.1-Flash' } }),
  )

  assert.equal(runtime.deliveries.length, 1)
  const model = runtime.deliveries[0].event.model
  assert.deepEqual(model, { provider: 'minimax-cn', model: 'MiniMax-M3.1-Flash' })
})

test('an event without a model dispatches no model', async () => {
  const { runtime, executor } = createFixture()

  await executor.handleEvent(makeEvent())

  assert.equal(runtime.deliveries.length, 1)
  assert.equal(runtime.deliveries[0].event.model, undefined)
})

async function activeStep() {
  const fixture = createFixture()
  const { executor } = fixture
  const { runToken: token, flowId } = await executor.handleEvent(makeEvent())
  const owner = 'fixture-worker'
  await executor.bindFromTitle(buildSessionTitle('T-1', 'review', token), owner)
  return { ...fixture, owner, token, flowId }
}

test('concurrent terminal callbacks publish a single missing-report transition', async () => {
  const { executor, owner, audit, runtime } = await activeStep()
  const results = await Promise.all(['completed', 'error', 'max-tokens'].map(kind =>
    executor.detectMissingReceipt(owner, { kind })))
  assert.equal(results.filter(r => r.ok).length, 1)
  assert.equal(audit.lines.filter(r => r.event === 'flow.waiting_human').length, 1)
  assert.equal(runtime.deliveries.length, 1)
})

test('a receipt already ahead in the write queue wins against completion and timeout', async () => {
  for (const sweep of [false, true]) {
    const { store, executor, token, flowId, owner, audit } = await activeStep()
    await store.update(s => { s.pendingRuns[token].startedAt = NOW - 3600000 })
    const filed = store.update(s => { s.pendingRuns[token].receipt = { verdict:'passed' } })
    const result = sweep ? await executor.checkTimeouts() :
      await executor.detectMissingReceipt(owner, {kind:'completed'})
    await filed
    assert.equal(store.state.pendingRuns[token].receipt.verdict, 'passed')
    assert.equal(store.state.flows[flowId].status, 'running')
    assert.equal(audit.lines.filter(r => r.event === 'flow.waiting_human').length, 0)
    assert.equal(sweep ? result.timedOut.length : Number(result.ok), 0)
  }
})

test('late terminal events cannot affect a replaced session, round, step, or stopped flow', async () => {
  for (const change of [
    (r) => { r.sessionId = 'new-session' },
    (r) => { r.superseded = true },
    (r, f) => { f.round++ },
    (r, f) => { f.currentStep = 'fix' },
    (r, f) => { f.status = 'abandoned' },
  ]) {
    const { store, executor, token, flowId, owner } = await activeStep()
    const updated = store.update(s => change(s.pendingRuns[token], s.flows[flowId]))
    const result = await executor.detectMissingReceipt(owner, {kind:'completed'})
    await updated
    assert.equal(result.ok, false)
    assert.equal(store.state.pendingRuns[token].receipt, undefined)
  }
})

test('timeout and completion compete for one wait transition', async () => {
  const { store, executor, token, owner, audit } = await activeStep()
  await store.update(s => { s.pendingRuns[token].startedAt = NOW - 3600000 })
  const [timedOut, missing] = await Promise.all([
    executor.checkTimeouts(), executor.detectMissingReceipt(owner,{kind:'completed'}),
  ])
  assert.equal(timedOut.timedOut.length + Number(missing.ok), 1)
  assert.equal(audit.lines.filter(r=>r.event==='flow.waiting_human').length, 1)
})
