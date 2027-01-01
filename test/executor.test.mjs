/**
 * dsh-flowboard — executor tests (P1-6).
 *
 * The executor is the only component with side effects: it opens flows,
 * mints run tokens, dispatches native sessions, writes the ledger and
 * appends the audit trail. These tests pin down that transaction with a
 * fake webhook runtime, a fake audit trail and the real store, so they
 * need no DSH runtime and no network.
 *
 * Zero dependencies: `node:test` plus `node:assert/strict`.
 *
 *   node --test test/executor.test.mjs
 */

import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  AUDIT_EVENTS,
  DEFAULT_AGENT_PRESET,
  DEFAULT_PERMISSION_PRESET,
  ERROR_CAUSES,
  buildSessionTitle,
  buildStepPrompt,
  createExecutor,
  readSessionMetadata,
  translateReceipt,
} from '../src/lib/executor.js'
import { openStore } from '../src/lib/store.js'
import { openAudit } from '../src/lib/audit.js'
import { loadFlows } from '../src/lib/flows.js'
import { createReportTool } from '../src/lib/receipt.js'
import { normalizeEvent } from '../src/lib/sources.js'
import { SYSTEM_FLOWS_DIR } from '../src/lib/paths.js'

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
 *
 * One directory for the whole file, removed when the file is done — the
 * same convention the store and audit tests use.
 */
let workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-executor-'))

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
 * Create a store backed by a temporary file.
 *
 * @param {string} [dir] - the directory to use; a fresh one when omitted
 * @returns {{ store: object, dir: string, stateFile: string }} the store and its home
 */
function createStore(dir = tempDir()) {
  const stateFile = path.join(dir, 'state.json')
  return { store: openStore(stateFile), dir, stateFile }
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
  const { store: opened, dir, stateFile } = createStore()
  const store = opened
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
 * The audit event names of a fake trail, in order.
 *
 * @param {{ lines: object[] }} audit - the fake trail
 * @returns {string[]} the event names
 */
function auditEvents(audit) {
  return audit.lines.map((line) => line.event)
}

/* -------------------------------------------------------------------------- *
 * The transaction
 * -------------------------------------------------------------------------- */

test('one event opens one flow and dispatches one native session', async () => {
  const { store, audit, runtime, executor } = createFixture()

  const result = await executor.handleEvent(makeEvent())

  assert.equal(result.status, 'started')
  assert.ok(result.flowId)
  assert.equal(result.step, 'review')
  assert.match(result.runToken, /^fb-[0-9a-f]{16}$/)

  // Exactly one dispatch.
  assert.equal(runtime.deliveries.length, 1)
  const delivery = runtime.deliveries[0]
  assert.equal(delivery.kind, 'dsh-flowboard')
  assert.equal(delivery.source, 'manual')
  assert.equal(delivery.deliveryId, result.runToken)
  assert.equal(typeof delivery.receivedAt, 'number')

  // The delivery carries the session request.
  assert.equal(delivery.event.workspacePath, WORKSPACE)
  assert.equal(delivery.event.agentPreset, DEFAULT_AGENT_PRESET)
  assert.equal(delivery.event.permissionPreset, DEFAULT_PERMISSION_PRESET)
  assert.equal(delivery.event.title, `please look at this · review · ${result.runToken}`)

  // The stable ids live in their own association fields, never only in the
  // human-facing title.
  assert.deepEqual(readSessionMetadata(delivery), {
    flowboard: {
      flowId: result.flowId,
      subjectId: 'T-1',
      stepId: 'review',
      runToken: result.runToken,
    },
  })

  // The token stays in the prompt: the receipt tool and the auxiliary
  // binding read it from there, not from the title.
  assert.equal(delivery.deliveryId, result.runToken)

  // The prompt is the step body plus the fixed tail, and the tail ends
  // with the run token.
  assert.ok(delivery.event.prompt.startsWith('review body'))
  assert.match(delivery.event.prompt, /flowboard_report/)
  assert.ok(delivery.event.prompt.includes(`flowboard-run: ${result.runToken}`))

  // The ledger holds the flow and the pending run.
  const flows = store.state.flows
  assert.equal(Object.keys(flows).length, 1)
  const flow = flows[result.flowId]
  assert.equal(flow.status, 'running')
  assert.equal(flow.currentStep, 'review')
  assert.equal(flow.round, 1)
  assert.equal(flow.workflow, 'review-loop')
  assert.deepEqual(flow.subject, { kind: 'ticket', id: 'T-1' })
  assert.equal(typeof flow.createdAt, 'number')
  assert.equal(typeof flow.updatedAt, 'number')

  const tokens = Object.keys(store.state.pendingRuns)
  assert.deepEqual(tokens, [result.runToken])
  const pending = store.state.pendingRuns[result.runToken]
  assert.equal(pending.flowId, result.flowId)
  assert.equal(pending.step, 'review')
  assert.equal(pending.round, 1)
  assert.equal(pending.sessionId, null)
  assert.equal(pending.claimedAt, null)

  // The audit trail records the acceptance and the start of the step.
  assert.deepEqual(auditEvents(audit), ['event.received', 'flow.started', 'flow.step_started'])
})

test('a duplicate event for the same subject merges into the running flow', async () => {
  const { store, audit, runtime, executor } = createFixture()

  const first = await executor.handleEvent(makeEvent())
  const second = await executor.handleEvent(makeEvent({ deliveryId: 'delivery-2' }))

  assert.equal(first.status, 'started')
  assert.equal(second.status, 'merged')
  assert.equal(second.flowId, first.flowId)
  assert.ok(['dedupe-key', 'subject'].includes(second.reason))

  // No second flow, no second session.
  assert.equal(Object.keys(store.state.flows).length, 1)
  assert.equal(runtime.deliveries.length, 1)
  assert.ok(auditEvents(audit).includes('event.deduplicated'))
})

test('an event for an unknown workflow is ignored, not thrown', async () => {
  const { store, audit, runtime, executor } = createFixture()

  const result = await executor.handleEvent(makeEvent({ workflow: 'no-such-flow' }))

  assert.equal(result.status, 'ignored')
  assert.equal(result.reason, 'unknown_workflow')
  assert.equal(Object.keys(store.state.flows).length, 0)
  assert.equal(runtime.deliveries.length, 0)
  assert.ok(auditEvents(audit).includes('event.ignored'))
})

/* -------------------------------------------------------------------------- *
 * The workspace and the presets
 * -------------------------------------------------------------------------- */

test('a relative workspace path stops the step with source_error', async () => {
  const { store, audit, runtime, executor } = createFixture()

  const result = await executor.handleEvent(makeEvent({ workspacePath: 'relative/path' }))

  assert.equal(result.status, 'started')
  assert.equal(result.reason, 'source_error')
  assert.equal(result.runToken, null)

  // No session was opened.
  assert.equal(runtime.deliveries.length, 0)

  const flow = store.state.flows[result.flowId]
  assert.equal(flow.status, 'waiting_human')
  assert.equal(flow.errorCause, 'source_error')

  const waiting = audit.lines.find((line) => line.event === 'flow.waiting_human')
  assert.ok(waiting)
  assert.equal(waiting.errorCause, 'source_error')
})

test("a step's own workspace_path wins over the event's", async () => {
  const scopedSpec = {
    ...SPEC,
    steps: {
      ...SPEC.steps,
      review: { ...SPEC.steps.review, workspace_path: '/tmp/flowboard-scoped' },
    },
  }
  const { runtime, executor } = createFixture({
    flows: new Map([[scopedSpec.name, scopedSpec]]),
  })

  const result = await executor.handleEvent(makeEvent())
  assert.equal(result.status, 'started')
  assert.equal(runtime.deliveries[0].event.workspacePath, '/tmp/flowboard-scoped')
})

test('the event presets are used when the step names none', async () => {
  const bareSpec = {
    name: 'bare-flow',
    entry: 'work',
    steps: {
      work: { prompt: 'work body', on_pass: 'done', max_runs: 1 },
    },
  }
  const { runtime, executor } = createFixture({
    flows: new Map([[bareSpec.name, bareSpec]]),
  })

  await executor.handleEvent(
    makeEvent({
      workflow: 'bare-flow',
      subject: { kind: 'ticket', id: 'T-bare' },
      agentPreset: 'reviewer',
      permissionPreset: 'full-access',
    }),
  )

  assert.equal(runtime.deliveries[0].event.agentPreset, 'reviewer')
  assert.equal(runtime.deliveries[0].event.permissionPreset, 'full-access')
})

test('the presets fall back to the defaults when nothing names one', async () => {
  const bareSpec = {
    name: 'bare-flow',
    entry: 'work',
    steps: {
      work: { prompt: 'work body', on_pass: 'done', max_runs: 1 },
    },
  }
  const { runtime, executor } = createFixture({
    flows: new Map([[bareSpec.name, bareSpec]]),
  })

  await executor.handleEvent(
    makeEvent({ workflow: 'bare-flow', subject: { kind: 'ticket', id: 'T-bare' } }),
  )

  assert.equal(runtime.deliveries[0].event.agentPreset, DEFAULT_AGENT_PRESET)
  assert.equal(runtime.deliveries[0].event.permissionPreset, DEFAULT_PERMISSION_PRESET)
})

/* -------------------------------------------------------------------------- *
 * The receipt
 * -------------------------------------------------------------------------- */

test('a passed receipt advances to the next step and dispatches again', async () => {
  const { store, audit, runtime, executor } = createFixture()

  const started = await executor.handleEvent(makeEvent())
  const outcome = await executor.onReceipt({
    token: started.runToken,
    flowId: started.flowId,
    step: 'review',
    round: 1,
    sessionId: 'session-1',
    receipt: { verdict: 'passed', summary: '改动没问题', failed_cases: [] },
  })

  assert.equal(outcome.ok, true)
  assert.equal(outcome.decision.kind, 'advance')
  assert.equal(outcome.decision.nextStep, 'fix')

  // A second session was opened for the next step.
  assert.equal(runtime.deliveries.length, 2)
  const second = runtime.deliveries[1]
  assert.ok(second.event.title.startsWith('please look at this · fix · '))
  assert.ok(second.event.prompt.startsWith('fix body'))
  assert.ok(second.event.prompt.includes('flowboard-run: '))

  // The ledger records the receipt and the step ledger.
  const receipt = store.state.receipts[started.runToken]
  assert.equal(receipt.verdict, 'passed')
  assert.equal(receipt.summary, '改动没问题')
  assert.equal(receipt.sessionId, 'session-1')
  assert.deepEqual(receipt.failedCases, [])

  const flow = store.state.flows[started.flowId]
  assert.equal(flow.currentStep, 'fix')
  assert.equal(flow.status, 'running')
  assert.equal(flow.steps.review.runs, 1)
  assert.equal(flow.steps.review.lastVerdict, 'passed')
  assert.equal(flow.steps.review.lastFailureKind, null)

  assert.ok(auditEvents(audit).includes('flow.step_reported'))
  assert.ok(auditEvents(audit).includes('flow.advanced'))
})

test('a failed/product receipt follows on_fail and runs the repair step', async () => {
  const { store, runtime, executor } = createFixture()

  const started = await executor.handleEvent(makeEvent())
  const outcome = await executor.onReceipt({
    token: started.runToken,
    flowId: started.flowId,
    step: 'review',
    round: 1,
    sessionId: 'session-1',
    receipt: {
      verdict: 'failed',
      summary: '有个空指针',
      failure_kind: 'product',
      failed_cases: ['case-1'],
    },
  })

  assert.equal(outcome.decision.kind, 'repair')
  assert.equal(outcome.decision.nextStep, 'fix')
  assert.equal(runtime.deliveries.length, 2)
  assert.ok(runtime.deliveries[1].event.prompt.startsWith('fix body'))

  const flow = store.state.flows[started.flowId]
  assert.equal(flow.steps.review.lastVerdict, 'failed')
  assert.equal(flow.steps.review.lastFailureKind, 'product')
  assert.deepEqual(store.state.receipts[started.runToken].failedCases, ['case-1'])
})

test('a failed/unknown receipt waits for a human and dispatches nothing', async () => {
  const { store, audit, runtime, executor } = createFixture()

  const started = await executor.handleEvent(makeEvent())
  const outcome = await executor.onReceipt({
    token: started.runToken,
    flowId: started.flowId,
    step: 'review',
    round: 1,
    sessionId: 'session-1',
    receipt: { verdict: 'failed', summary: '不知道哪儿错了', failure_kind: 'unknown' },
  })

  assert.equal(outcome.decision.kind, 'waiting_human')
  assert.equal(outcome.decision.reason, 'not_repairable')

  // No session was opened for a repair.
  assert.equal(runtime.deliveries.length, 1)

  const flow = store.state.flows[started.flowId]
  assert.equal(flow.status, 'waiting_human')
  assert.equal(flow.failureKind, 'unknown')

  const waiting = audit.lines.find((line) => line.event === 'flow.waiting_human')
  assert.ok(waiting)
  assert.equal(waiting.verdict, 'failed')
  assert.equal(waiting.failureKind, 'unknown')
})

test('a missing receipt is report_missing and waits for a human', async () => {
  const { store, audit, runtime, executor } = createFixture()

  const started = await executor.handleEvent(makeEvent())
  const outcome = await executor.onReceipt({
    token: started.runToken,
    flowId: started.flowId,
    step: 'review',
    round: 1,
    sessionId: 'session-1',
    receipt: null,
  })

  assert.equal(outcome.ok, true)
  assert.equal(outcome.decision.kind, 'waiting_human')
  assert.equal(outcome.decision.errorCause, 'report_missing')

  // No session was opened: a missing receipt never triggers a re-run.
  assert.equal(runtime.deliveries.length, 1)

  const flow = store.state.flows[started.flowId]
  assert.equal(flow.status, 'waiting_human')
  assert.equal(flow.errorCause, 'report_missing')

  const waiting = audit.lines.find((line) => line.event === 'flow.waiting_human')
  assert.ok(waiting)
  assert.equal(waiting.errorCause, 'report_missing')
})

test('the executor accepts a receipt the receipt tool already filed', async () => {
  const { store, runtime, executor } = createFixture()

  const started = await executor.handleEvent(makeEvent())

  // This is what the P1-4 tool does before it calls the hook: it writes
  // the raw receipt into `receipts[token]` and claims the pending run.
  store.state.receipts[started.runToken] = {
    verdict: 'passed',
    summary: '改动没问题',
    failed_cases: [],
  }
  store.state.pendingRuns[started.runToken].sessionId = 'session-1'
  store.state.pendingRuns[started.runToken].receipt = { verdict: 'passed' }

  const outcome = await executor.onReceipt({
    token: started.runToken,
    flowId: started.flowId,
    step: 'review',
    round: 1,
    sessionId: 'session-1',
    receipt: { verdict: 'passed', summary: '改动没问题', failed_cases: [] },
  })

  assert.equal(outcome.ok, true)
  assert.equal(outcome.decision.kind, 'advance')
  assert.equal(runtime.deliveries.length, 2)

  // The ledger keeps one spelling of the receipt fields.
  const filed = store.state.receipts[started.runToken]
  assert.equal(filed.verdict, 'passed')
  assert.equal(filed.applied, true)
  assert.equal(Object.hasOwn(filed, 'failure_kind'), false)
  assert.equal(Object.hasOwn(filed, 'failed_cases'), false)
})

test('a second report for the same token does not advance the flow twice', async () => {
  const { runtime, executor } = createFixture()

  const started = await executor.handleEvent(makeEvent())
  const payload = {
    token: started.runToken,
    flowId: started.flowId,
    step: 'review',
    round: 1,
    sessionId: 'session-1',
    receipt: { verdict: 'passed', summary: 'ok' },
  }

  await executor.onReceipt(payload)
  const second = await executor.onReceipt(payload)

  assert.equal(second.ok, false)
  assert.equal(second.reason, 'already_reported')
  // One session for the first step, one for the next step — no third.
  assert.equal(runtime.deliveries.length, 2)
})

test('a `once` step that already passed is skipped without a session', async () => {
  const onceSpec = {
    name: 'once-flow',
    entry: 'gate',
    steps: {
      gate: { prompt: 'gate body', on_pass: 'seal', once: true, max_runs: 1 },
      seal: { prompt: 'seal body', on_pass: 'gate', max_runs: 3 },
    },
  }
  const { store, runtime, executor } = createFixture({
    flows: new Map([[onceSpec.name, onceSpec]]),
  })

  const started = await executor.handleEvent(
    makeEvent({ workflow: 'once-flow', subject: { kind: 'ticket', id: 'T-once' } }),
  )
  assert.equal(started.step, 'gate')
  assert.equal(runtime.deliveries.length, 1)

  // The gate passes; the flow advances to the seal step.
  const advanced = await executor.onReceipt({
    token: started.runToken,
    flowId: started.flowId,
    step: 'gate',
    round: 1,
    sessionId: 'session-1',
    receipt: { verdict: 'passed', summary: 'ok' },
  })
  assert.equal(advanced.decision.kind, 'advance')
  assert.equal(advanced.decision.nextStep, 'seal')
  assert.equal(runtime.deliveries.length, 2)

  // The seal step loops back to the gate, which already passed this
  // round: the gate is skipped — no session, no run consumed.
  const sealed = await executor.onReceipt({
    token: advanced.next.runToken,
    flowId: started.flowId,
    step: 'seal',
    round: 1,
    sessionId: 'session-2',
    receipt: { verdict: 'passed', summary: 'ok' },
  })
  assert.equal(sealed.decision.kind, 'skip')
  assert.equal(sealed.decision.reason, 'once_skipped')

  // The third session is the seal step again, not the gate.
  assert.equal(runtime.deliveries.length, 3)
  assert.ok(runtime.deliveries[2].event.title.includes('· seal ·'))
  assert.ok(!runtime.deliveries[2].event.title.includes('· gate ·'))

  // The skipped step consumed no run.
  const flow = store.state.flows[started.flowId]
  assert.equal(flow.steps.gate.runs, 1)
  assert.equal(flow.steps.seal.runs, 1)
})

test('a step that ran out of its budget waits for a human', async () => {
  const budgetSpec = {
    name: 'budget-flow',
    entry: 'work',
    steps: {
      work: {
        prompt: 'work body',
        on_pass: 'done',
        on_fail: { product: 'work' },
        max_runs: 1,
      },
    },
  }
  const { store, runtime, executor } = createFixture({
    flows: new Map([[budgetSpec.name, budgetSpec]]),
  })

  const started = await executor.handleEvent(
    makeEvent({ workflow: 'budget-flow', subject: { kind: 'ticket', id: 'T-budget' } }),
  )
  const outcome = await executor.onReceipt({
    token: started.runToken,
    flowId: started.flowId,
    step: 'work',
    round: 1,
    sessionId: 'session-1',
    receipt: { verdict: 'failed', summary: '还是不行', failure_kind: 'product' },
  })

  assert.equal(outcome.decision.kind, 'waiting_human')
  assert.equal(outcome.decision.errorCause, 'max_runs_exhausted')
  // The budget is spent: no repair session was opened.
  assert.equal(runtime.deliveries.length, 1)

  const flow = store.state.flows[started.flowId]
  assert.equal(flow.status, 'waiting_human')
  assert.equal(flow.errorCause, 'max_runs_exhausted')
})

test('a receipt for an unknown flow is refused without touching the ledger', async () => {
  const { store, executor } = createFixture()

  const outcome = await executor.onReceipt({
    token: 'fb-0123456789abcdef',
    flowId: 'fb-0000000000000000',
    step: 'review',
    round: 1,
    sessionId: 'session-1',
    receipt: { verdict: 'passed', summary: 'ok' },
  })

  assert.equal(outcome.ok, false)
  assert.equal(outcome.reason, 'unknown_flow')
  assert.equal(Object.keys(store.state.receipts).length, 0)
})

/* -------------------------------------------------------------------------- *
 * Timeouts
 * -------------------------------------------------------------------------- */

test('a run that overruns its step timeout waits for a human and is not re-run', async () => {
  const clock = createClock()
  const fixture = createFixture({ clock })
  const { store, audit, runtime, executor } = fixture

  const shortSpec = {
    ...SPEC,
    steps: {
      ...SPEC.steps,
      review: { ...SPEC.steps.review, timeout: '1s' },
    },
  }
  const local = createExecutor({
    store: fixture.store,
    audit: fixture.audit,
    flows: new Map([[shortSpec.name, shortSpec]]),
    webhookRuntime: runtime,
    now: clock.now,
  })

  const started = await local.handleEvent(makeEvent())
  assert.equal(started.status, 'started')

  // Nothing times out before the deadline.
  clock.advance(500)
  const early = await local.checkTimeouts()
  assert.deepEqual(early.timedOut, [])
  assert.equal(store.state.flows[started.flowId].status, 'running')

  // The deadline passes.
  clock.advance(1000)
  const late = await local.checkTimeouts()
  assert.equal(late.timedOut.length, 1)
  assert.equal(late.timedOut[0].flowId, started.flowId)
  assert.equal(late.timedOut[0].errorCause, 'timeout')

  const flow = store.state.flows[started.flowId]
  assert.equal(flow.status, 'waiting_human')
  assert.equal(flow.errorCause, 'timeout')

  // No re-run: the timeout delivers to a human, it does not retry.
  assert.equal(runtime.deliveries.length, 1)

  const waiting = audit.lines.find((line) => line.event === 'flow.waiting_human')
  assert.ok(waiting)
  assert.equal(waiting.errorCause, 'timeout')

  // A second sweep finds nothing new.
  const again = await local.checkTimeouts()
  assert.deepEqual(again.timedOut, [])
})

test('a dispatch that throws stops the step with runner and leaves no orphan run', async () => {
  const audit = createFakeAudit()
  const runtime = {
    dispatch() {
      throw new Error('webhook runtime is down')
    },
  }
  const { store, executor } = createFixture({ audit, runtime })

  const result = await executor.handleEvent(makeEvent())

  assert.equal(result.status, 'started')
  assert.equal(result.reason, 'runner')
  assert.equal(result.runToken, null)

  const flow = store.state.flows[result.flowId]
  assert.equal(flow.status, 'waiting_human')
  assert.equal(flow.errorCause, 'runner')

  // The pending run is retired, not left for the timeout sweep.
  const pending = Object.values(store.state.pendingRuns)
  assert.equal(pending.length, 1)
  assert.equal(pending[0].errorCause, 'runner')
  assert.equal(pending[0].failed, true)

  // The sweep finds nothing to time out.
  const swept = await executor.checkTimeouts()
  assert.deepEqual(swept.timedOut, [])
})

/* -------------------------------------------------------------------------- *
 * The audit trail
 * -------------------------------------------------------------------------- */
test('every audit line carries the fixed field set', async () => {
  const { audit, executor } = createFixture()

  const started = await executor.handleEvent(makeEvent())
  await executor.onReceipt({
    token: started.runToken,
    flowId: started.flowId,
    step: 'review',
    round: 1,
    sessionId: 'session-1',
    receipt: { verdict: 'passed', summary: 'ok' },
  })

  assert.ok(audit.lines.length > 0)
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
    if (line.errorCause !== null) {
      assert.ok(ERROR_CAUSES.includes(line.errorCause), `unknown error cause ${line.errorCause}`)
    }
  }
})

test('the audit trail never lands in the ledger file', async () => {
  const dir = tempDir()
  const stateFile = path.join(dir, 'state.json')
  const auditFile = path.join(dir, 'audit.jsonl')
  const store = openStore(stateFile)
  const audit = openAudit(auditFile)
  const runtime = createFakeRuntime()
  const executor = createExecutor({
    store,
    audit,
    flows: new Map([[SPEC.name, SPEC]]),
    webhookRuntime: runtime,
    now: () => NOW,
  })

  const started = await executor.handleEvent(makeEvent())
  await executor.onReceipt({
    token: started.runToken,
    flowId: started.flowId,
    step: 'review',
    round: 1,
    sessionId: 'session-1',
    receipt: { verdict: 'passed', summary: 'ok' },
  })
  await store.flush()

  const stateText = fs.readFileSync(stateFile, 'utf8')
  const auditText = fs.readFileSync(auditFile, 'utf8')

  // The audit trail holds the history.
  assert.ok(auditText.includes('event.received'))
  assert.ok(auditText.includes('flow.started'))
  assert.ok(auditText.includes('flow.step_started'))
  assert.ok(auditText.includes('flow.step_reported'))
  assert.ok(auditText.includes('flow.advanced'))

  // The ledger holds the state, and no audit line.
  assert.ok(!stateText.includes('flow.started'))
  assert.ok(!stateText.includes('event.received'))
  assert.ok(!stateText.includes('flow.step_started'))
  assert.ok(!stateText.includes('flow.advanced'))

  // The ledger is readable and holds the projection the panel needs.
  const parsed = JSON.parse(stateText)
  assert.equal(typeof parsed.version, 'number')
  assert.equal(Object.keys(parsed.flows).length, 1)
  assert.equal(Object.keys(parsed.pendingRuns).length, 2)
  assert.equal(Object.keys(parsed.receipts).length, 1)
  assert.ok(parsed.dedupe)

  fs.rmSync(dir, { recursive: true, force: true })
})

/* -------------------------------------------------------------------------- *
 * Interop with the receipt tool and the shipped flow
 * -------------------------------------------------------------------------- */

test('the receipt tool drives the executor over the shipped flow', async () => {
  const dir = tempDir()
  const store = openStore(path.join(dir, 'state.json'))
  const audit = openAudit(path.join(dir, 'audit.jsonl'))
  const deliveries = []
  const runtime = {
    dispatch(delivery) {
      deliveries.push(delivery)
      return { ok: true }
    },
  }

  // The real loader, over the real shipped flow definitions.
  const loaded = loadFlows({ systemDir: SYSTEM_FLOWS_DIR, userDir: null })
  assert.deepEqual(loaded.errors, [])
  assert.ok(loaded.flows.has('review-loop'))

  const executor = createExecutor({
    store,
    audit,
    flows: loaded.flows,
    webhookRuntime: runtime,
    now: () => NOW,
  })

  // The real tool, wired to the real executor.
  const tool = createReportTool({
    getPendingRuns: () => store.state.pendingRuns,
    getReceipts: () => store.state.receipts,
    onReceipt: (payload) => {
      void executor.onReceipt(payload)
    },
  })

  const event = normalizeEvent({
    kind: 'manual',
    source: 'manual',
    deliveryId: 'delivery-1',
    subject: { kind: 'ticket', id: 'T-9' },
    title: 'review this',
    prompt: 'go',
    workspacePath: WORKSPACE,
  })
  const started = await executor.handleEvent(event)
  assert.equal(started.status, 'started')
  assert.equal(started.step, 'review')
  assert.equal(deliveries.length, 1)

  // The prompt carries the real prompt file body and the run token.
  const prompt = deliveries[0].event.prompt
  assert.ok(prompt.includes('代码评审'))
  assert.ok(prompt.includes(`flowboard-run: ${started.runToken}`))

  // The tool runs in the session and reads the token out of the prompt.
  const session = {
    id: 'session-1',
    deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
  }
  const reported = await tool.execute(
    { verdict: 'passed', summary: '看起来没问题', failed_cases: [] },
    { agent: { id: 'session-1', session } },
  )
  assert.equal(reported.ok, true)
  assert.equal(reported.verdict, 'passed')

  // The executor advanced: a second session for the fix step.
  await executor.flushReceipts()
  assert.equal(deliveries.length, 2)
  assert.ok(deliveries[1].event.title.includes('· fix ·'))
  assert.ok(deliveries[1].event.prompt.includes('修复评审发现的问题'))

  // The ledger holds the projection the panel needs.
  const flow = store.state.flows[started.flowId]
  assert.equal(flow.currentStep, 'fix')
  assert.equal(flow.steps.review.runs, 1)
  assert.equal(flow.steps.review.lastVerdict, 'passed')
  assert.equal(store.state.receipts[started.runToken].verdict, 'passed')

  // The trail holds the history, the ledger holds no audit line.
  const trail = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8')
  for (const event of ['event.received', 'flow.started', 'flow.step_started', 'flow.step_reported', 'flow.advanced']) {
    assert.ok(trail.includes(event), `the trail is missing ${event}`)
  }
  await store.flush()
  const stateText = fs.readFileSync(path.join(dir, 'state.json'), 'utf8')
  assert.ok(!stateText.includes('flow.started'))
  assert.ok(!stateText.includes('event.received'))

  // The tool refuses a second report for the same token itself.
  const again = await tool.execute(
    { verdict: 'passed', summary: 'again' },
    { agent: { id: 'session-1', session } },
  )
  assert.equal(again.ok, false)
  assert.equal(again.code, 'flowboard/run-claimed')

  fs.rmSync(dir, { recursive: true, force: true })
})

test('the receipt hook never rejects, even when the executor fails', async () => {
  const { executor } = createFixture()

  // A receipt for a flow that does not exist is refused, not thrown.
  const outcome = await executor.onReceipt({
    token: 'fb-0123456789abcdef',
    flowId: 'fb-0000000000000000',
    step: 'review',
    round: 1,
    sessionId: 'session-1',
    receipt: { verdict: 'passed', summary: 'ok' },
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.reason, 'unknown_flow')

  // And the hook settles rather than leaving a dangling promise.
  await executor.flushReceipts()
})

/* -------------------------------------------------------------------------- *
 * Pure helpers
 * -------------------------------------------------------------------------- */

test('the prompt tail ends with the run token', () => {
  const prompt = buildStepPrompt('body text', 'fb-0123456789abcdef')
  assert.ok(prompt.startsWith('body text'))
  assert.ok(prompt.includes('flowboard_report'))
  assert.ok(prompt.endsWith('flowboard-run: fb-0123456789abcdef'))
})

test('the title reads like a task and keeps the run token for the binding', () => {
  assert.equal(
    buildSessionTitle('please look at this', 'review', 'fb-0123456789abcdef'),
    'please look at this · review · fb-0123456789abcdef',
  )

  // No title or step name: a readable fallback still names the work.
  assert.equal(
    buildSessionTitle('', '', 'fb-0123456789abcdef'),
    'Flowboard step · fb-0123456789abcdef',
  )

  // The readable part is bounded and stripped of control characters, so a
  // detection source cannot turn the title into a payload.
  const long = buildSessionTitle('x'.repeat(300), 'a\nb', 'fb-0123456789abcdef')
  assert.ok(long.startsWith('x'.repeat(80)))
  assert.ok(long.endsWith(' · fb-0123456789abcdef'))
  assert.equal(long.includes('\n'), false)
  assert.ok(long.length <= 80 + 3 + 80 + 3 + 19)
})

test('a complete delivery yields one association object and an incomplete one yields none', () => {
  const metadata = readSessionMetadata({
    kind: 'dsh-flowboard',
    event: {
      flowId: 'dev-11111111111111111111111111111111',
      subjectId: 'T-1',
      stepId: 'review',
      runToken: 'fb-0123456789abcdef',
      workspacePath: '/tmp/flowboard-workspace',
      title: 'a readable task · review · fb-0123456789abcdef',
      prompt: 'step body\n\nflowboard-run: fb-0123456789abcdef',
      agentPreset: 'standard',
      permissionPreset: 'read-only',
    },
  })
  assert.deepEqual(metadata, {
    flowboard: {
      flowId: 'dev-11111111111111111111111111111111',
      subjectId: 'T-1',
      stepId: 'review',
      runToken: 'fb-0123456789abcdef',
    },
  })

  // An incomplete delivery carries no association object at all.
  assert.equal(readSessionMetadata({ event: { flowId: 'dev-1' } }), undefined)
  assert.equal(readSessionMetadata(null), undefined)
})

test('a receipt is translated into the engine spelling', () => {
  const translated = translateReceipt({
    verdict: 'failed',
    summary: '坏了',
    failure_kind: 'product',
    failed_cases: ['a', 'b'],
  })
  assert.equal(translated.verdict, 'failed')
  assert.equal(translated.failureKind, 'product')
  assert.deepEqual(translated.failedCases, ['a', 'b'])

  // An unknown attribution is never guessed: it becomes `unknown`.
  const unknown = translateReceipt({ verdict: 'failed', summary: 'x', failure_kind: 'Product' })
  assert.equal(unknown.failureKind, 'unknown')

  // A passed receipt carries no attribution.
  const passed = translateReceipt({ verdict: 'passed', summary: 'x' })
  assert.equal(passed.failureKind, null)

  // No receipt at all is null, not an empty object.
  assert.equal(translateReceipt(null), null)
})

/* -------------------------------------------------------------------------- *
 * P9-K1: attachment paths and step-level retry fields
 * -------------------------------------------------------------------------- */

test('translateReceipt keeps bounded attachment paths on a passed receipt', () => {
  const paths = ['/tmp/evidence/run.png', 'docs/images/result.png']
  const translated = translateReceipt({ verdict: 'passed', summary: 'ok', attachmentPaths: paths })
  assert.deepEqual(translated.attachmentPaths, paths)
})

test('translateReceipt drops illegal attachment paths', () => {
  for (const candidate of ['not-an-array', ['docs/../run.png'], ['/tmp/.env'], [42]]) {
    const translated = translateReceipt({ verdict: 'passed', summary: 'ok', attachmentPaths: candidate })
    assert.deepEqual(translated.attachmentPaths, [])
  }
  assert.deepEqual(
    translateReceipt({ verdict: 'failed', summary: 'x', attachmentPaths: ['evidence/run.png'] }).attachmentPaths,
    [],
  )
})

test('a passed receipt files attachmentPaths into state.json and audit.jsonl', async () => {
  const { store, audit, executor, stateFile } = createFixture()
  const started = await executor.handleEvent(makeEvent())
  const paths = ['/tmp/evidence/run.png', 'docs/images/result.png']

  await executor.onReceipt({
    token: started.runToken,
    flowId: started.flowId,
    step: 'review',
    round: 1,
    sessionId: 'session-1',
    receipt: { verdict: 'passed', summary: 'e2e evidence', attachmentPaths: paths },
  })
  await executor.flushReceipts()

  assert.deepEqual(store.state.receipts[started.runToken].attachmentPaths, paths)
  assert.deepEqual(store.state.flows[started.flowId].attachmentPaths, paths)
  // `/flows` view and the durable ledger both carry the fields.
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).receipts[started.runToken].attachmentPaths, paths)

  const reported = audit.lines.find((line) => line.event === 'flow.step_reported')
  assert.deepEqual(reported.attachmentPaths, paths)
  // The spec's on_fail product branch is the declared fallback target.
  assert.equal(reported.retryTarget, 'fix')
  assert.equal(reported.attempts, null)
  const advanced = audit.lines.find((line) => line.event === 'flow.advanced')
  assert.deepEqual(advanced.attachmentPaths, paths)
  // Every audit line carries the three fixed P9 fields.
  for (const line of audit.lines) {
    assert.ok(Array.isArray(line.attachmentPaths))
    assert.ok(Object.hasOwn(line, 'retryTarget'))
    assert.ok(Object.hasOwn(line, 'attempts'))
  }
})

test('an illegal attachment path cannot reach the ledger through the hook', async () => {
  const { store, audit, executor } = createFixture()
  const started = await executor.handleEvent(makeEvent())
  await executor.onReceipt({
    token: started.runToken,
    flowId: started.flowId,
    step: 'review',
    receipt: { verdict: 'passed', summary: 'ok', attachmentPaths: ['docs/../run.png'] },
  })
  await executor.flushReceipts()
  assert.deepEqual(store.state.receipts[started.runToken].attachmentPaths, [])
  assert.deepEqual(audit.lines.find((line) => line.event === 'flow.step_reported').attachmentPaths, [])
})

test('a retryTarget sends a product failure back to the named step, bounded by attempts', async () => {
  const spec = {
    name: 'retry-loop',
    entry: 'build',
    steps: {
      build: { prompt: 'build', on_pass: 'verify', max_runs: 3 },
      verify: {
        prompt: 'verify',
        on_pass: 'done',
        on_fail: { product: 'patch' },
        retryTarget: 'build',
        attempts: 2,
        max_runs: 3,
      },
      patch: { prompt: 'patch', on_pass: 'verify' },
    },
  }
  const { store, runtime, executor } = createFixture({ flows: new Map([[spec.name, spec]]) })
  const started = await executor.handleEvent(makeEvent({ workflow: spec.name }))
  assert.equal(started.step, 'build')

  // build passes, verify fails with product: the declared target wins.
  const report = async (step, verdict, failureKind = undefined) => {
    const token = Object.values(store.state.pendingRuns)
      .filter((run) => run.step === step && run.receipt === undefined && run.superseded !== true)
      .map((run) => Object.keys(store.state.pendingRuns).find((key) => store.state.pendingRuns[key] === run))[0]
    await executor.onReceipt({
      token,
      flowId: started.flowId,
      step,
      round: store.state.flows[started.flowId].round,
      sessionId: 'session-1',
      receipt: { verdict, summary: 'ok', ...(failureKind === undefined ? {} : { failure_kind: failureKind }) },
    })
    await executor.flushReceipts()
    return { token }
  }

  await report('build', 'passed')
  assert.equal(store.state.flows[started.flowId].currentStep, 'verify')
  const first = await report('verify', 'failed', 'product')
  assert.ok(typeof first.token === 'string')
  assert.equal(store.state.flows[started.flowId].currentStep, 'build')
  assert.equal(runtime.deliveries.length, 3)
  assert.equal(store.state.flows[started.flowId].retryTarget, null)
  assert.equal(store.state.flows[started.flowId].attempts, null)
})

test('host permissions stay inside the selected workspace and honor explicit step and source restrictions', async () => {
  for (const variant of ['same','pinned','source','moved','changed','absent']) {
    const spec = structuredClone(SPEC)
    spec.steps.review.permission_preset = 'owner-choice'
    spec.steps.fix.permission_preset = variant === 'pinned' ? 'read-only' : 'owner-choice'
    if (variant === 'moved') spec.steps.fix.workspace_path = '/tmp/other'
    if (variant === 'source') spec.steps.fix.permission_preset = 'workspace-write'
    const hostPermission = {name:'demo',sandbox:'workspace-write',approval:'ask'}
    const ctx = {permissionPresets:{defaultPreset:'demo',resolve:() => ({...hostPermission})}}
    const flows = new Map([[spec.name,spec]])
    const {store,audit,runtime} = createFixture({flows})
    const open = () => createExecutor({store,audit,flows,ctx,webhookRuntime:runtime})
    const event = makeEvent(variant === 'source' ? {permissionPreset:'read-only'} : {})
    const started = await open().handleEvent(event,{hostPermission})
    assert.equal(runtime.deliveries[0].event.permissionPreset,variant === 'source' ? 'read-only' : 'demo')
    if (variant === 'changed') ctx.permissionPresets.resolve = () => ({sandbox:'danger-full-access',approval:'never'})
    if (variant === 'absent') delete ctx.permissionPresets
    await open().onReceipt({
      token:started.runToken,flowId:started.flowId,step:'review',round:1,sessionId:'session-demo',
      receipt:{verdict:'passed',summary:'done',failed_cases:[]},
    })
    assert.equal(runtime.deliveries[1].event.permissionPreset,variant === 'same' ? 'demo' : 'read-only',variant)
  }
})

test('a directory watch requires its exact registered target and rechecks authorization on continuation', async () => {
  const spec = structuredClone(SPEC)
  for (const step of Object.values(spec.steps)) step.permission_preset = 'owner-choice'
  const flows = new Map([[spec.name,spec]])
  const {store,audit,runtime} = createFixture({flows})
  const source = {id:'docs-watch',kind:'fs-watch',watch:WORKSPACE+'/inbox',workflow:spec.name,workspacePath:WORKSPACE}
  const rule = {id:source.id,kind:source.kind,target:source.watch,workflow:spec.name,workspacePath:WORKSPACE}
  const ctx = {permissionPresets:{defaultPreset:'demo',resolve:()=>({sandbox:'workspace-write',approval:'ask'})}}
  const hostPermissionSources = [rule]
  const executor = createExecutor({store,audit,flows,ctx,hostPermissionSources,webhookRuntime:runtime})
  const event = makeEvent({source:source.id,kind:'docs'})
  const started = await executor.handleEvent(event,{scheduled:source})
  assert.equal(runtime.deliveries[0].event.permissionPreset,'demo')
  hostPermissionSources.length = 0
  await executor.onReceipt({token:started.runToken,flowId:started.flowId,step:'review',round:1,
    sessionId:'session-demo',receipt:{verdict:'passed',summary:'done',failed_cases:[]}})
  assert.equal(runtime.deliveries[1].event.permissionPreset,'read-only')
  hostPermissionSources.push({...rule,target:WORKSPACE+'/other'})
  await executor.handleEvent(makeEvent({source:source.id,kind:'docs',deliveryId:'other',subject:{kind:'docs',id:'other'}}),
    {scheduled:source})
  assert.equal(runtime.deliveries[2].event.permissionPreset,'read-only')
})
