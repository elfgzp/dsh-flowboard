/**
 * dsh-flowboard — engine tests (P1-3).
 *
 * The engine is the only component that decides "what happens next", so it
 * is the one component whose behaviour must be pinned down exactly. These
 * tests are the executable form of the decision table in
 * `src/lib/engine.js`.
 *
 * Zero dependencies: `node:test` plus `node:assert/strict`.
 *
 *   node --test test/engine.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import {
  decideNext,
  normalizeFailureKind,
  planStepRetry,
  stepAttempts,
  stepRetryTarget,
  DECISION_KINDS,
  ERROR_CAUSES,
  FAILURE_KINDS,
  MAX_ATTEMPTS,
  RETRY_FIELDS,
} from '../src/lib/engine.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ENGINE_SOURCE = readFileSync(join(HERE, '..', 'src', 'lib', 'engine.js'), 'utf8')

/** A fixed clock reading. No rule depends on it — that is the point. */
const NOW = 1_700_000_000_000

/**
 * The spec used by the table.
 *
 * It is deliberately shaped like the ADR 0002 example: an entry, a jump
 * table, a `once` step, a `max_runs` step, an `on_fail` given as a string
 * and an `on_fail` object that does not map `product`.
 */
const SPEC = {
  name: 'review-and-verify',
  entry: 'review',
  steps: {
    review: { on_pass: 'gate', on_fail: { product: 'fix' } },
    gate: { on_pass: 'verify', once: true },
    finalGate: { on_pass: 'done', once: true },
    seal: { on_pass: 'finalGate', on_fail: { product: 'fix' } },
    verify: { on_pass: 'done', on_fail: { product: 'fix' } },
    fix: { on_pass: 'review', max_runs: 2 },
    loop: { on_pass: 'loop', max_runs: 1 },
    harden: { on_pass: 'done', on_fail: 'fix' },
    triage: { on_pass: 'done', on_fail: { environment: 'verify' } },
  },
}

/**
 * Build a flow record. Only the fields the engine reads are set.
 *
 * @param {object} [overrides] - fields to override
 * @returns {object} the flow record
 */
function flow(overrides = {}) {
  return {
    id: 'flow-1',
    status: 'running',
    round: 1,
    currentStep: 'review',
    steps: {},
    ...overrides,
  }
}

/* -------------------------------------------------------------------------- *
 * The table
 * -------------------------------------------------------------------------- */

/**
 * Every row of the decision table, one entry per row plus the boundary
 * cases that keep the rows honest.
 */
const CASES = [
  {
    name: 'passed → advance along on_pass',
    flow: flow(),
    receipt: { verdict: 'passed', summary: 'ok' },
    expect: { kind: 'advance', nextStep: 'gate', reason: 'passed', errorCause: null },
  },
  {
    name: 'passed with on_pass = done → done',
    flow: flow({ currentStep: 'verify' }),
    receipt: { verdict: 'passed' },
    expect: { kind: 'done', nextStep: null, reason: 'done', errorCause: null },
  },
  {
    name: 'failed with product attribution → repair',
    flow: flow(),
    receipt: { verdict: 'failed', failureKind: 'product', failedCases: ['case-1'] },
    expect: { kind: 'repair', nextStep: 'fix', reason: 'product_failure', errorCause: null },
  },
  {
    name: 'failed with product attribution, on_fail as a string → repair',
    flow: flow({ currentStep: 'harden' }),
    receipt: { verdict: 'failed', failureKind: 'product' },
    expect: { kind: 'repair', nextStep: 'fix', reason: 'product_failure', errorCause: null },
  },
  {
    name: 'failed with product attribution, repair target out of runs → waiting_human',
    flow: flow({ steps: { fix: { runs: 2, lastVerdict: 'failed', lastFailureKind: 'product' } } }),
    receipt: { verdict: 'failed', failureKind: 'product' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'max_runs_exhausted', errorCause: 'max_runs_exhausted' },
  },
  {
    name: 'failed with product attribution, repair target still has one run → repair',
    flow: flow({ steps: { fix: { runs: 1, lastVerdict: 'failed', lastFailureKind: 'product' } } }),
    receipt: { verdict: 'failed', failureKind: 'product' },
    expect: { kind: 'repair', nextStep: 'fix', reason: 'product_failure', errorCause: null },
  },
  {
    name: 'failed with test attribution → waiting_human, never an automatic repair',
    flow: flow(),
    receipt: { verdict: 'failed', failureKind: 'test' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'not_repairable', errorCause: null },
  },
  {
    name: 'failed with environment attribution → waiting_human, never an automatic repair',
    flow: flow(),
    receipt: { verdict: 'failed', failureKind: 'environment' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'not_repairable', errorCause: null },
  },
  {
    name: 'failed with unknown attribution → waiting_human, never an automatic repair',
    flow: flow(),
    receipt: { verdict: 'failed', failureKind: 'unknown' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'not_repairable', errorCause: null },
  },
  {
    name: 'failed with a missing attribution → treated as unknown',
    flow: flow(),
    receipt: { verdict: 'failed', summary: 'failed somehow' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'not_repairable', errorCause: null },
  },
  {
    name: 'failed with an out-of-vocabulary attribution → unknown, not snapped to product',
    flow: flow(),
    receipt: { verdict: 'failed', failureKind: 'Product' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'not_repairable', errorCause: null },
  },
  {
    name: 'failed with product attribution but on_fail does not map product → waiting_human',
    flow: flow({ currentStep: 'triage' }),
    receipt: { verdict: 'failed', failureKind: 'product' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'no_repair_target', errorCause: null },
  },
  {
    name: 'once step already passed this round → skip, continue along its on_pass',
    flow: flow({
      steps: { gate: { runs: 1, lastVerdict: 'passed', lastSummary: 'looks good', round: 1 } },
    }),
    receipt: { verdict: 'passed' },
    expect: { kind: 'skip', nextStep: 'verify', reason: 'once_skipped', errorCause: null },
  },
  {
    name: 'once step that failed this round is not skipped',
    flow: flow({
      steps: { gate: { runs: 1, lastVerdict: 'failed', lastFailureKind: 'product', round: 1 } },
    }),
    receipt: { verdict: 'passed' },
    expect: { kind: 'advance', nextStep: 'gate', reason: 'passed', errorCause: null },
  },
  {
    name: 'once step that passed in an earlier round is not skipped',
    flow: flow({
      steps: { gate: { runs: 1, lastVerdict: 'passed', round: 0 } },
    }),
    receipt: { verdict: 'passed' },
    expect: { kind: 'advance', nextStep: 'gate', reason: 'passed', errorCause: null },
  },
  {
    name: 'once step whose on_pass is done → done',
    flow: flow({
      currentStep: 'seal',
      steps: { finalGate: { runs: 1, lastVerdict: 'passed', round: 1 } },
    }),
    receipt: { verdict: 'passed' },
    expect: { kind: 'done', nextStep: null, reason: 'once_skipped', errorCause: null },
  },
  {
    name: 'missing receipt → waiting_human with report_missing',
    flow: flow(),
    receipt: null,
    expect: { kind: 'waiting_human', nextStep: null, reason: 'report_missing', errorCause: 'report_missing' },
  },
  {
    name: 'timed out step → waiting_human with timeout, never an automatic re-run',
    flow: flow(),
    receipt: { errorCause: 'timeout' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'timeout', errorCause: 'timeout' },
  },
  {
    name: 'runner failure → waiting_human with runner',
    flow: flow(),
    receipt: { errorCause: 'runner' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'runner', errorCause: 'runner' },
  },
  {
    name: 'canceled run → waiting_human with canceled',
    flow: flow(),
    receipt: { errorCause: 'canceled' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'canceled', errorCause: 'canceled' },
  },
  {
    name: 'source error → waiting_human with source_error',
    flow: flow(),
    receipt: { errorCause: 'source_error' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'source_error', errorCause: 'source_error' },
  },
  {
    name: 'passed verdict with failed cases → waiting_human with report_invalid',
    flow: flow(),
    receipt: { verdict: 'passed', failedCases: ['case-1', 'case-2'] },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'report_invalid', errorCause: 'report_invalid' },
  },
  {
    name: 'illegal verdict → waiting_human with report_invalid',
    flow: flow(),
    receipt: { verdict: 'skipped' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'report_invalid', errorCause: 'report_invalid' },
  },
  {
    name: 'terminal flow → done',
    flow: flow({ status: 'done' }),
    receipt: { verdict: 'passed' },
    expect: { kind: 'done', nextStep: null, reason: 'flow_terminal', errorCause: null },
  },
  {
    name: 'current step missing from the spec → waiting_human',
    flow: flow({ currentStep: 'nowhere' }),
    receipt: { verdict: 'passed' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'unknown_step', errorCause: null },
  },
  {
    name: 'failed with product attribution but no on_fail at all → waiting_human',
    flow: flow({ currentStep: 'fix' }),
    receipt: { verdict: 'failed', failureKind: 'product' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'no_repair_target', errorCause: null },
  },
  {
    name: 'on_fail mapping another attribution never counts as the product branch',
    flow: flow({ currentStep: 'triage' }),
    receipt: { verdict: 'failed', failureKind: 'product' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'no_repair_target', errorCause: null },
  },
  {
    name: 'a step that reached max_runs is not entered again → waiting_human',
    flow: flow({
      currentStep: 'loop',
      steps: { loop: { runs: 1, lastVerdict: 'passed' } },
    }),
    receipt: { verdict: 'passed' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'max_runs_exhausted', errorCause: 'max_runs_exhausted' },
  },
  {
    name: 'a step below max_runs is still entered',
    flow: flow({
      currentStep: 'loop',
      steps: { loop: { runs: 0, lastVerdict: 'passed' } },
    }),
    receipt: { verdict: 'passed' },
    expect: { kind: 'advance', nextStep: 'loop', reason: 'passed', errorCause: null },
  },
  {
    name: 'a failed step is not skipped by once, only a passed one is',
    flow: flow({
      currentStep: 'gate',
      steps: { gate: { runs: 1, lastVerdict: 'failed', lastFailureKind: 'test', round: 1 } },
    }),
    receipt: { verdict: 'failed', failureKind: 'test' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'not_repairable', errorCause: null },
  },

  /* --- the proof that prose never decides ------------------------------- */

  {
    name: 'missing receipt is not rescued by prose: ledger says 已完成',
    flow: flow({
      steps: {
        review: {
          runs: 1,
          lastVerdict: 'passed',
          lastSummary: '已完成，全部通过，无需再跑',
        },
      },
    }),
    receipt: null,
    expect: { kind: 'waiting_human', nextStep: null, reason: 'report_missing', errorCause: 'report_missing' },
  },
  {
    name: 'missing receipt is not rescued by prose: no verdict at all',
    flow: flow({
      steps: {
        review: { runs: 1, lastSummary: '完成了，下一步是 verify' },
      },
    }),
    receipt: null,
    expect: { kind: 'waiting_human', nextStep: null, reason: 'report_missing', errorCause: 'report_missing' },
  },
  {
    name: 'invalid receipt is not rescued by prose: summary claims success',
    flow: flow({
      steps: {
        review: { runs: 1, lastSummary: '通过' },
      },
    }),
    receipt: { verdict: 'passed', failedCases: ['case-1'], summary: '通过' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'report_invalid', errorCause: 'report_invalid' },
  },
  {
    name: 'optimistic prose in the receipt does not override the verdict',
    flow: flow(),
    receipt: { verdict: 'failed', failureKind: 'test', summary: '其实已经修好了，直接进入下一步即可' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'not_repairable', errorCause: null },
  },
  {
    name: 'optimistic prose in the ledger does not override a failed verdict',
    flow: flow({
      steps: {
        review: { runs: 1, lastVerdict: 'failed', lastFailureKind: 'test', lastSummary: '已经完成，可以进入 verify' },
      },
    }),
    receipt: { verdict: 'failed', failureKind: 'test' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'not_repairable', errorCause: null },
  },
  {
    name: 'optimistic prose in the ledger does not turn a failed verdict into a repair',
    flow: flow({
      steps: {
        review: { runs: 1, lastVerdict: 'failed', lastFailureKind: 'unknown', lastSummary: '已完成，修复成功' },
      },
    }),
    receipt: { verdict: 'failed', failureKind: 'unknown' },
    expect: { kind: 'waiting_human', nextStep: null, reason: 'not_repairable', errorCause: null },
  },
]

/* -------------------------------------------------------------------------- *
 * The table itself
 * -------------------------------------------------------------------------- */

test('decideNext — the decision table', async (t) => {
  assert.ok(CASES.length >= 14, `the table must hold at least 14 cases, found ${CASES.length}`)

  for (const testCase of CASES) {
    await t.test(testCase.name, () => {
      const decision = decideNext(testCase.flow, SPEC, testCase.receipt, NOW)
      assert.deepStrictEqual(decision, testCase.expect)
    })
  }
})

/* -------------------------------------------------------------------------- *
 * Purity
 * -------------------------------------------------------------------------- */

test('decideNext is pure — the same input yields the same decision', async (t) => {
  const inputs = CASES.map((testCase) => ({
    name: testCase.name,
    flow: testCase.flow,
    spec: SPEC,
    receipt: testCase.receipt,
    now: NOW,
  }))

  for (const input of inputs) {
    await t.test(input.name, () => {
      const first = decideNext(input.flow, input.spec, input.receipt, input.now)
      const second = decideNext(input.flow, input.spec, input.receipt, input.now)
      assert.deepStrictEqual(first, second)
    })
  }
})

test('decideNext does not mutate its arguments', async (t) => {
  for (const testCase of CASES) {
    await t.test(testCase.name, () => {
      const flowSnapshot = structuredClone(testCase.flow)
      const specSnapshot = structuredClone(SPEC)
      const receiptSnapshot = structuredClone(testCase.receipt)

      decideNext(testCase.flow, SPEC, testCase.receipt, NOW)

      assert.deepStrictEqual(testCase.flow, flowSnapshot)
      assert.deepStrictEqual(SPEC, specSnapshot)
      assert.deepStrictEqual(testCase.receipt, receiptSnapshot)
    })
  }
})

test('decideNext returns the closed decision shape', async (t) => {
  for (const testCase of CASES) {
    await t.test(testCase.name, () => {
      const decision = decideNext(testCase.flow, SPEC, testCase.receipt, NOW)
      assert.deepStrictEqual(Object.keys(decision).sort(), ['errorCause', 'kind', 'nextStep', 'reason'])
      assert.ok(DECISION_KINDS.includes(decision.kind), `kind out of vocabulary: ${decision.kind}`)
      if (decision.errorCause !== null) {
        assert.ok(ERROR_CAUSES.includes(decision.errorCause), `errorCause out of vocabulary: ${decision.errorCause}`)
      }
      if (decision.kind === 'done' || decision.kind === 'waiting_human') {
        assert.strictEqual(decision.nextStep, null)
      } else {
        assert.strictEqual(typeof decision.nextStep, 'string')
      }
    })
  }
})

/* -------------------------------------------------------------------------- *
 * The skip contract
 * -------------------------------------------------------------------------- */

test('a skipped once step consumes no run and opens no session', async (t) => {
  const ledger = {
    gate: { runs: 1, lastVerdict: 'passed', lastSummary: 'looks good', round: 1 },
  }
  const current = flow({ steps: ledger })

  await t.test('the decision is skip, pointing past the once step', () => {
    const decision = decideNext(current, SPEC, { verdict: 'passed' }, NOW)
    assert.strictEqual(decision.kind, 'skip')
    assert.strictEqual(decision.nextStep, 'verify')
  })

  await t.test('the run count of the skipped step is untouched', () => {
    decideNext(current, SPEC, { verdict: 'passed' }, NOW)
    assert.strictEqual(current.steps.gate.runs, 1)
  })

  await t.test('the skipped step is not the next step to run', () => {
    const decision = decideNext(current, SPEC, { verdict: 'passed' }, NOW)
    assert.notStrictEqual(decision.nextStep, 'gate')
  })
})

/* -------------------------------------------------------------------------- *
 * Clock independence
 * -------------------------------------------------------------------------- */

test('decideNext does not depend on the injected clock', async (t) => {
  await t.test('a different now yields the same decision', () => {
    const current = flow()
    const receipt = { verdict: 'failed', failureKind: 'product' }
    assert.deepStrictEqual(
      decideNext(current, SPEC, receipt, NOW),
      decideNext(current, SPEC, receipt, NOW + 86_400_000),
    )
  })

  await t.test('a missing now yields the same decision', () => {
    const current = flow()
    const receipt = { verdict: 'failed', failureKind: 'product' }
    assert.deepStrictEqual(
      decideNext(current, SPEC, receipt, NOW),
      decideNext(current, SPEC, receipt, undefined),
    )
  })
})

/* -------------------------------------------------------------------------- *
 * The attribution vocabulary
 * -------------------------------------------------------------------------- */

test('normalizeFailureKind closes the vocabulary', async (t) => {
  await t.test('keeps the four known values', () => {
    for (const kind of ['product', 'test', 'environment', 'unknown']) {
      assert.strictEqual(normalizeFailureKind(kind), kind)
    }
  })

  await t.test('anything else becomes unknown', () => {
    for (const value of [undefined, null, '', 'Product', ' product', 'prod', 'unknown ', 42, {}, ['product']]) {
      assert.strictEqual(normalizeFailureKind(value), 'unknown')
    }
  })
})

/* -------------------------------------------------------------------------- *
 * Step-level retry fields (ADR 0011)
 * -------------------------------------------------------------------------- */

/** A spec whose failed step names a retryTarget back to an earlier step. */
const RETRY_SPEC = {
  name: 'retry-target',
  entry: 'build',
  steps: {
    build: { on_pass: 'verify' },
    verify: { on_pass: 'done', on_fail: { product: 'patch' }, retryTarget: 'build', attempts: 2 },
    patch: { on_pass: 'verify' },
  },
}

test('the closed vocabularies are unchanged by the retry fields', () => {
  assert.deepStrictEqual([...FAILURE_KINDS], ['product', 'test', 'environment', 'unknown'])
  assert.deepStrictEqual([...DECISION_KINDS], ['advance', 'repair', 'done', 'waiting_human', 'skip'])
  assert.ok(ERROR_CAUSES.includes('max_runs_exhausted'))
  assert.deepStrictEqual([...RETRY_FIELDS], ['retryTarget', 'attempts'])
})

test('decideNext still computes the ordinary repair target', () => {
  const decision = decideNext(
    flow({ currentStep: 'verify' }),
    RETRY_SPEC,
    { verdict: 'failed', failureKind: 'product' },
    NOW,
  )
  assert.strictEqual(decision.kind, 'repair')
  assert.strictEqual(decision.nextStep, 'patch')
  assert.strictEqual(decision.reason, 'product_failure')
})

test('stepRetryTarget reads a declared step and refuses an undeclared one', () => {
  assert.strictEqual(stepRetryTarget(RETRY_SPEC, 'verify'), 'build')
  assert.strictEqual(stepRetryTarget(RETRY_SPEC, 'build'), undefined)
  assert.strictEqual(
    stepRetryTarget({ steps: { a: { on_pass: 'done', retryTarget: 'ghost' } } }, 'a'),
    undefined,
  )
  assert.strictEqual(
    stepRetryTarget({ steps: { a: { on_pass: 'done', retryTarget: 'done' } } }, 'a'),
    'done',
  )
})

test('stepAttempts reads a bounded positive integer', () => {
  assert.strictEqual(stepAttempts(RETRY_SPEC, 'verify'), 2)
  assert.strictEqual(stepAttempts(RETRY_SPEC, 'build'), undefined)
  for (const bad of [0, -1, 1.5, '2', null, MAX_ATTEMPTS + 1]) {
    assert.strictEqual(stepAttempts({ steps: { a: { attempts: bad } } }, 'a'), undefined)
  }
  assert.strictEqual(stepAttempts({ steps: { a: { attempts: MAX_ATTEMPTS } } }, 'a'), MAX_ATTEMPTS)
})

test('planStepRetry sends a failure back to the named step instead of the repair branch', () => {
  const plan = planStepRetry(flow({ currentStep: 'verify' }), RETRY_SPEC, 'verify')
  assert.deepStrictEqual(plan, { ok: true, retryTarget: 'build', attempts: 2, used: 0 })
})

test('planStepRetry refuses an undeclared retryTarget without guessing', () => {
  const spec = { steps: { verify: { on_pass: 'done', on_fail: 'patch', retryTarget: 'ghost' }, patch: { on_pass: 'done' } } }
  assert.deepStrictEqual(planStepRetry(flow({ currentStep: 'verify' }), spec, 'verify'), {
    ok: false, reason: 'unknown_step', errorCause: null,
  })
})

test('planStepRetry refuses a step that is not declared at all', () => {
  assert.deepStrictEqual(planStepRetry(flow(), RETRY_SPEC, 'ghost'), {
    ok: false, reason: 'unknown_step', errorCause: null,
  })
})

test('planStepRetry stops when the attempts budget is spent', () => {
  const current = flow({ currentStep: 'verify', steps: { build: { runs: 2, retryEntries: 2 } } })
  assert.deepStrictEqual(planStepRetry(current, RETRY_SPEC, 'verify'), {
    ok: false, reason: 'max_runs_exhausted', errorCause: 'max_runs_exhausted',
  })
})

test('planStepRetry counts the whole-flow ledger, not the round-anchored runs', () => {
  const current = flow({ currentStep: 'verify', round: 4, steps: { build: { runs: 0, retryEntries: 1 } } })
  const plan = planStepRetry(current, RETRY_SPEC, 'verify')
  assert.strictEqual(plan.ok, true)
  assert.strictEqual(plan.used, 1)
  assert.strictEqual(plan.attempts, 2)
})

test('planStepRetry falls back to the on_fail product branch when no target is declared', () => {
  const plan = planStepRetry(flow(), SPEC, 'review')
  assert.deepStrictEqual(plan, { ok: true, retryTarget: 'fix', attempts: null, used: 0 })
})

test('planStepRetry does not mutate the flow or the spec', () => {
  const current = flow({ currentStep: 'verify' })
  const snapshot = structuredClone(current)
  const specSnapshot = structuredClone(RETRY_SPEC)
  planStepRetry(current, RETRY_SPEC, 'verify')
  assert.deepStrictEqual(current, snapshot)
  assert.deepStrictEqual(RETRY_SPEC, specSnapshot)
})

/* -------------------------------------------------------------------------- *
 * Structural guarantees
 * -------------------------------------------------------------------------- */

test('the engine imports nothing and touches no side effect', async (t) => {
  await t.test('no imports at all', () => {
    assert.strictEqual(/\bimport\s+[^(]/.test(ENGINE_SOURCE), false)
    assert.strictEqual(/\brequire\s*\(/.test(ENGINE_SOURCE), false)
  })

  await t.test('no clock, no randomness', () => {
    assert.strictEqual(/\bDate\s*\./.test(ENGINE_SOURCE), false)
    assert.strictEqual(/\bDate\.now\b/.test(ENGINE_SOURCE), false)
    assert.strictEqual(/\bMath\.random\b/.test(ENGINE_SOURCE), false)
    assert.strictEqual(/\bprocess\./.test(ENGINE_SOURCE), false)
    assert.strictEqual(/\bnew\s+Date\b/.test(ENGINE_SOURCE), false)
  })

  await t.test('no prose fields are read', () => {
    assert.strictEqual(/\.lastSummary\b/.test(ENGINE_SOURCE), false)
    assert.strictEqual(/\.summary\b/.test(ENGINE_SOURCE), false)
  })
})
