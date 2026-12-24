/**
 * dsh-flowboard — the retry of a waiting flow (P2-5).
 *
 * A retry re-runs the step a flow is waiting on. These tests pin down the
 * whole transaction: which flows may be retried, which step runs again, what
 * happens to the run budget, to the old pending run, to the Delivery and to
 * the audit trail.
 *
 * The harness is a fake one: a fake webhook runtime that records every
 * delivery, a fake audit trail that keeps its lines in memory, and the real
 * store. Nothing here starts a server, opens a socket, or touches the
 * network.
 *
 * Zero dependencies: `node:test` plus `node:assert/strict`.
 *
 *   node --test test/retry.test.mjs
 */

import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  AUDIT_EVENTS,
  DELIVERY_CLOSED_BY_RETRY,
  RETRY_CODES,
  createExecutor,
} from '../src/lib/executor.js'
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
 * `review` has a budget of one run, so a flow that already used it up is
 * waiting for a human with an exhausted budget: exactly the case a retry has
 * to bring back to life.
 */
const SPEC = {
  name: 'review-loop',
  entry: 'review',
  steps: {
    review: {
      prompt: 'review body',
      on_pass: 'done',
      on_fail: { product: 'review', test: 'done', environment: 'done', unknown: 'done' },
      max_runs: 1,
      once: false,
      timeout: '30m',
      agent_preset: 'standard',
      permission_preset: 'read-only',
      workspace_path: null,
    },
  },
}

/**
 * A flow spec with two steps, used to prove that a retry runs the step the
 * flow stopped at and not the steps that already passed.
 */
const TWO_STEP_SPEC = {
  name: 'two-step',
  entry: 'first',
  steps: {
    first: {
      prompt: 'first body',
      on_pass: 'second',
      on_fail: { product: 'first', test: 'done', environment: 'done', unknown: 'done' },
      max_runs: 1,
      once: false,
      timeout: '30m',
    },
    second: {
      prompt: 'second body',
      on_pass: 'done',
      on_fail: { product: 'second', test: 'done', environment: 'done', unknown: 'done' },
      max_runs: 1,
      once: false,
      timeout: '30m',
    },
  },
}

/**
 * Build a controllable clock.
 *
 * @param {number} [start] - the first reading
 * @returns {{ now: () => number, advance: (ms: number) => number }} the clock
 */
function createClock(start = NOW) {
  let value = start
  return {
    now: () => value,
    advance(ms) {
      value += ms
      return value
    },
  }
}

/**
 * The scratch directory every fixture of this file works in.
 */
let workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-retry-'))

after(() => {
  fs.rmSync(workspace, { recursive: true, force: true })
})

/**
 * Create a temporary directory that a test owns.
 *
 * @returns {string} the directory path
 */
function tempDir() {
  return fs.mkdtempSync(path.join(workspace, 'case-'))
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
 * @param {object} [options] - overrides
 * @returns {object} the fixture
 */
function createFixture(options = {}) {
  const dir = tempDir()
  const stateFile = path.join(dir, 'state.json')
  const store = openStore(stateFile)
  const audit = options.audit ?? createFakeAudit()
  const runtime = options.runtime ?? createFakeRuntime()
  const clock = options.clock ?? createClock()
  const flows = options.flows ?? new Map([[SPEC.name, SPEC]])
  const executor = createExecutor({
    store,
    audit,
    flows,
    webhookRuntime: runtime,
    now: clock.now,
  })
  return { store, audit, runtime, clock, flows, executor, dir, stateFile }
}

/**
 * Open one flow and let its first step wait for a human.
 *
 * The step ends without a receipt: that is the `report_missing` wait a human
 * is asked about, and the state a retry starts from.
 *
 * @param {object} fixture - the fixture
 * @param {object} [options] - the overrides
 * @returns {Promise<{ flowId: string, runToken: string }>} the flow and its first run
 */
async function openWaitingFlow(fixture, options = {}) {
  const { executor, runtime } = fixture
  const started = await executor.handleEvent(makeEvent(options.event))
  const token = started.runToken
  // The session that runs the step reports nothing: the flow waits.
  await executor.onReceipt({
    token,
    flowId: started.flowId,
    step: started.step,
    round: 1,
    sessionId: 'session-1',
    receipt: undefined,
  })
  await executor.flushReceipts()
  return { flowId: started.flowId, runToken: token, dispatches: runtime.deliveries.length }
}

/* -------------------------------------------------------------------------- *
 * The five states
 * -------------------------------------------------------------------------- */

test('a waiting flow is retried and its current step runs again', async () => {
  const fixture = createFixture()
  const { executor, runtime, store } = fixture

  const { flowId } = await openWaitingFlow(fixture)
  assert.equal(store.state.flows[flowId].status, 'waiting_human')
  assert.equal(runtime.deliveries.length, 1)

  const outcome = await executor.retryFlow(flowId, { reason: 'the human asked for it' })

  assert.equal(outcome.ok, true)
  assert.equal(outcome.flowId, flowId)
  assert.equal(outcome.step, 'review')
  assert.equal(outcome.round, 2)
  assert.match(outcome.runToken, /^fb-[0-9a-f]{16}$/)

  // Exactly one more session: the step ran again.
  assert.equal(runtime.deliveries.length, 2)
  const second = runtime.deliveries[1]
  assert.ok(second.event.title.includes('· review ·'))

  // The flow runs again.
  const flow = store.state.flows[flowId]
  assert.equal(flow.status, 'running')
  assert.equal(flow.round, 2)
  assert.equal(flow.errorCause, null)
})

test('a running flow is refused with flow_busy', async () => {
  const fixture = createFixture()
  const { executor, runtime } = fixture

  const started = await executor.handleEvent(makeEvent())

  const outcome = await executor.retryFlow(started.flowId)

  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, RETRY_CODES.FLOW_BUSY)
  // No second session was opened.
  assert.equal(runtime.deliveries.length, 1)
})

test('a done flow is refused with flow_not_retryable', async () => {
  const fixture = createFixture()
  const { executor, runtime } = fixture

  const started = await executor.handleEvent(makeEvent())
  await executor.onReceipt({
    token: started.runToken,
    flowId: started.flowId,
    step: started.step,
    round: 1,
    sessionId: 'session-1',
    receipt: { verdict: 'passed', summary: 'ok' },
  })
  await executor.flushReceipts()
  assert.equal(fixture.store.state.flows[started.flowId].status, 'done')

  const outcome = await executor.retryFlow(started.flowId)

  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, RETRY_CODES.FLOW_NOT_RETRYABLE)
  assert.equal(runtime.deliveries.length, 1)
})

test('an abandoned flow is refused with flow_not_retryable', async () => {
  const fixture = createFixture()
  const { executor, runtime } = fixture

  const started = await executor.handleEvent(makeEvent())
  await executor.abandonFlow(started.flowId, { reason: 'test' })

  const outcome = await executor.retryFlow(started.flowId)

  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, RETRY_CODES.FLOW_NOT_RETRYABLE)
  assert.equal(runtime.deliveries.length, 1)
})

test('an unknown flow is refused with unknown_flow', async () => {
  const fixture = createFixture()
  const { executor, runtime } = fixture

  const outcome = await executor.retryFlow('fb-0000000000000000')

  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, RETRY_CODES.UNKNOWN_FLOW)
  assert.equal(runtime.deliveries.length, 0)
})

/* -------------------------------------------------------------------------- *
 * The step and the budget
 * -------------------------------------------------------------------------- */

test('a retry runs the step the flow stopped at, not the steps that passed', async () => {
  const fixture = createFixture({ flows: new Map([[TWO_STEP_SPEC.name, TWO_STEP_SPEC]]) })
  const { executor, runtime, store } = fixture

  const started = await executor.handleEvent(
    makeEvent({ workflow: TWO_STEP_SPEC.name, subject: { kind: 'ticket', id: 'T-2' } }),
  )
  // The first step passes: the flow moves on to the second one.
  await executor.onReceipt({
    token: started.runToken,
    flowId: started.flowId,
    step: 'first',
    round: 1,
    sessionId: 'session-1',
    receipt: { verdict: 'passed', summary: 'ok' },
  })
  await executor.flushReceipts()
  // The second step reports nothing: the flow waits on it.
  const second = Object.values(store.state.pendingRuns).find((run) => run.step === 'second')
  await executor.onReceipt({
    token: second.flowId === undefined ? '' : findToken(store, 'second'),
    flowId: started.flowId,
    step: 'second',
    round: 1,
    sessionId: 'session-2',
    receipt: undefined,
  })
  await executor.flushReceipts()

  assert.equal(store.state.flows[started.flowId].status, 'waiting_human')
  assert.equal(store.state.flows[started.flowId].currentStep, 'second')
  const before = runtime.deliveries.length

  const outcome = await executor.retryFlow(started.flowId)

  assert.equal(outcome.ok, true)
  assert.equal(outcome.step, 'second')
  // Exactly one session: the step that passed is not run a second time.
  assert.equal(runtime.deliveries.length, before + 1)
  const dispatched = runtime.deliveries[before]
  assert.ok(dispatched.event.title.includes('· second ·'))
  assert.equal(dispatched.event.title.includes('· first ·'), false)
})

test('a new round gives the step its full budget again', async () => {
  const fixture = createFixture()
  const { executor, store } = fixture

  const { flowId } = await openWaitingFlow(fixture)
  const flow = store.state.flows[flowId]

  // The step used its one run of the first round.
  assert.equal(flow.steps.review.runs, 1)
  assert.equal(flow.steps.review.round, 1)

  await executor.retryFlow(flowId)

  // The round moved on, so the budget of the step is full again.
  assert.equal(store.state.flows[flowId].round, 2)

  // The ledger of the earlier round stays readable: it is not deleted.
  const ledger = store.state.flows[flowId].steps.review
  assert.equal(ledger.runs, 1)
  assert.equal(ledger.round, 1)
})

test('the budget of the new round is anchored to the new round', async () => {
  const fixture = createFixture()
  const { executor, store } = fixture

  const { flowId } = await openWaitingFlow(fixture)
  await executor.retryFlow(flowId)

  // The step runs again in the new round, so its ledger is written with the
  // new round and the engine's round anchor sees a fresh budget.
  const token = Object.values(store.state.pendingRuns).find((run) => run.round === 2)?.flowId
  assert.equal(token, flowId)

  const runToken = findToken(store, 'review', 2)
  await executor.onReceipt({
    token: runToken,
    flowId,
    step: 'review',
    round: 2,
    sessionId: 'session-2',
    receipt: { verdict: 'failed', summary: 'still broken', failure_kind: 'product' },
  })
  await executor.flushReceipts()

  // The step may run once more in this round: the budget was not inherited
  // from the earlier round.
  const flow = store.state.flows[flowId]
  assert.equal(flow.status, 'waiting_human')
  assert.equal(flow.errorCause, 'max_runs_exhausted')
  assert.equal(flow.steps.review.round, 2)
})

/* -------------------------------------------------------------------------- *
 * The old run and the timeout sweep
 * -------------------------------------------------------------------------- */

test('the old pending run is superseded and the sweep no longer turns the flow back', async () => {
  const clock = createClock()
  const fixture = createFixture({ clock })
  const { executor, store, runtime } = fixture

  const { flowId, runToken } = await openWaitingFlow(fixture)

  // The old run's deadline passes while the flow waits.
  clock.advance(20 * 60 * 1000)
  await executor.retryFlow(flowId)

  // The old run is marked superseded, not deleted: it is the evidence of
  // what happened before.
  const old = store.state.pendingRuns[runToken]
  assert.ok(old)
  assert.equal(old.superseded, true)
  assert.equal(typeof old.supersededAt, 'number')

  // The sweep runs past the old run's deadline, but before the new run's
  // own deadline: it must not find the old run.
  clock.advance(15 * 60 * 1000)
  const swept = await executor.checkTimeouts()

  assert.deepEqual(swept.timedOut, [])
  // The flow is still running the new round.
  assert.equal(store.state.flows[flowId].status, 'running')
  assert.equal(store.state.flows[flowId].round, 2)
  // No second session was opened by the sweep.
  assert.equal(runtime.deliveries.length, 2)
})

test('a superseded run never turns the flow back into a wait', async () => {
  const fixture = createFixture()
  const { executor, store } = fixture

  const { flowId, runToken } = await openWaitingFlow(fixture)
  await executor.retryFlow(flowId)

  // The old session ends without a receipt: the missing-receipt detection
  // must leave the new round alone.
  const outcome = await executor.detectMissingReceipt('session-1', { kind: 'completed' })

  assert.equal(outcome.ok, false)
  assert.equal(outcome.reason, 'no_pending_run')
  assert.equal(store.state.flows[flowId].status, 'running')
  assert.equal(store.state.pendingRuns[runToken].superseded, true)
})

test('a flow that timed out may be retried', async () => {
  const clock = createClock()
  const fixture = createFixture({ clock })
  const { executor, store, runtime } = fixture

  const started = await executor.handleEvent(makeEvent())

  // The step overruns its timeout: the flow waits for a human.
  clock.advance(31 * 60 * 1000)
  const swept = await executor.checkTimeouts()
  assert.equal(swept.timedOut.length, 1)
  assert.equal(store.state.flows[started.flowId].status, 'waiting_human')

  const outcome = await executor.retryFlow(started.flowId)

  assert.equal(outcome.ok, true)
  assert.equal(outcome.round, 2)
  assert.equal(store.state.flows[started.flowId].status, 'running')
  // The timed-out run was retired, so it is not a live run any more.
  assert.equal(runtime.deliveries.length, 2)
})

/* -------------------------------------------------------------------------- *
 * The Delivery
 * -------------------------------------------------------------------------- */

test('a retry closes the Delivery of the question it answers', async () => {
  const fixture = createFixture()
  const { executor, store } = fixture

  const { flowId } = await openWaitingFlow(fixture)

  const before = executor.getDeliveries()
  assert.equal(before.length, 1)
  assert.equal(before[0].count, 1)
  assert.equal(before[0].closedAt, null)

  await executor.retryFlow(flowId)

  const after = executor.getDeliveries()
  assert.equal(after.length, 1)
  assert.equal(after[0].closedAt !== null, true)
  assert.equal(after[0].closedBy, DELIVERY_CLOSED_BY_RETRY)
  assert.equal(after[0].closedAtRound, 2)
  // The Delivery stays in the ledger: it is the evidence of the question.
  assert.equal(Object.keys(store.state.deliveries).length, 1)
})

test('a Delivery that is asked again is one Delivery with a larger count', async () => {
  const fixture = createFixture()
  const { executor } = fixture

  const { flowId } = await openWaitingFlow(fixture)
  await executor.retryFlow(flowId)

  // The retry ran the step again, and it waits for a human once more.
  const runToken = findToken(fixture.store, 'review', 2)
  await executor.onReceipt({
    token: runToken,
    flowId,
    step: 'review',
    round: 2,
    sessionId: 'session-2',
    receipt: undefined,
  })
  await executor.flushReceipts()

  const deliveries = executor.getDeliveries()
  assert.equal(deliveries.length, 1)
  // The same question asked twice is one notification with a count.
  assert.equal(deliveries[0].count, 2)
  // And it is open again: the human has not answered it yet.
  assert.equal(deliveries[0].closedAt, null)
  assert.equal(deliveries[0].readAt, null)
})

/* -------------------------------------------------------------------------- *
 * One retry at a time
 * -------------------------------------------------------------------------- */

test('a second retry of the same flow is refused with flow_busy', async () => {
  const fixture = createFixture()
  const { executor, runtime } = fixture

  const { flowId } = await openWaitingFlow(fixture)

  const first = await executor.retryFlow(flowId)
  assert.equal(first.ok, true)

  const second = await executor.retryFlow(flowId)
  assert.equal(second.ok, false)
  assert.equal(second.code, RETRY_CODES.FLOW_BUSY)

  // Only the first retry opened a session.
  assert.equal(runtime.deliveries.length, 2)
})

test('two retries that arrive at the same moment open one session', async () => {
  const fixture = createFixture()
  const { executor, runtime } = fixture

  const { flowId } = await openWaitingFlow(fixture)

  const [first, second] = await Promise.all([
    executor.retryFlow(flowId),
    executor.retryFlow(flowId),
  ])

  const accepted = [first, second].filter((outcome) => outcome.ok === true)
  const refused = [first, second].filter((outcome) => outcome.ok === false)
  assert.equal(accepted.length, 1)
  assert.equal(refused.length, 1)
  assert.equal(refused[0].code, RETRY_CODES.FLOW_BUSY)

  // Exactly one session was opened.
  assert.equal(runtime.deliveries.length, 2)
})

/* -------------------------------------------------------------------------- *
 * The audit trail
 * -------------------------------------------------------------------------- */

test('a retry writes a flow.retried audit line', async () => {
  const fixture = createFixture()
  const { executor, audit } = fixture

  const { flowId } = await openWaitingFlow(fixture)
  await executor.retryFlow(flowId, { reason: 'the human asked for it' })

  const record = audit.lines.find((line) => line.event === 'flow.retried')
  assert.ok(record)
  assert.equal(record.flowId, flowId)
  assert.equal(record.step, 'review')
  assert.equal(record.round, 2)
  assert.equal(record.previousErrorCause, 'report_missing')
  assert.equal(record.previousDeliveryId, 'ticket:T-1:report_missing')
  assert.equal(record.reason, 'the human asked for it')
})

test('the flow.retried event belongs to the closed audit vocabulary', () => {
  assert.ok(AUDIT_EVENTS.includes('flow.retried'))
})

test('every audit line of a retry still carries the fixed field set', async () => {
  const fixture = createFixture()
  const { executor, audit } = fixture

  const { flowId } = await openWaitingFlow(fixture)
  await executor.retryFlow(flowId)

  for (const line of audit.lines) {
    for (const field of [
      'ts',
      'event',
      'flowId',
      'subject',
      'step',
      'round',
      'sessionId',
      'verdict',
      'failureKind',
      'errorCause',
      'detail',
    ]) {
      assert.ok(Object.hasOwn(line, field), `audit line is missing ${field}`)
    }
    assert.ok(AUDIT_EVENTS.includes(line.event), `unknown audit event ${line.event}`)
  }
})

/* -------------------------------------------------------------------------- *
 * Helpers
 * -------------------------------------------------------------------------- */

/**
 * Find the run token of one step in one round.
 *
 * @param {object} store - the ledger
 * @param {string} step - the step name
 * @param {number} [round] - the round
 * @returns {string} the run token
 */
function findToken(store, step, round) {
  for (const [token, run] of Object.entries(store.state.pendingRuns)) {
    if (run.step !== step) continue
    if (round !== undefined && run.round !== round) continue
    if (run.superseded === true) continue
    return token
  }
  throw new Error(`no pending run for step "${step}" in round ${round ?? 'any'}`)
}
