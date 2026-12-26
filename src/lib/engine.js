/**
 * dsh-flowboard — deterministic flow engine (P1-3).
 *
 * This module is the **only** place where "what happens next" is decided.
 * It is a pure function: the same inputs always produce the same decision.
 * There is no orchestrator model in the loop (ADR 0001), so the rules live
 * here, in a place that can be read, diffed and tested.
 *
 * ## Boundaries
 *
 * - **No I/O.** The engine never touches the filesystem, the network or the
 *   host runtime. The executor (P1-6) owns every side effect.
 * - **No clock.** The current time is injected as the `now` argument. No rule
 *   in this module depends on it — the single-step timeout is detected by
 *   the executor and signalled through `receipt.errorCause` — but the
 *   parameter is explicit so that no future rule can reach for a global
 *   clock.
 * - **No prose.** A decision is derived from structured fields only: the
 *   receipt's `verdict`, the ledger's `lastVerdict` and the spec's jump
 *   table. `summary` and `lastSummary` are free text and are never read.
 *   A report that says "已完成" is not a conclusion; only a verdict is.
 *   Evidence paths are prose in this sense too: they are recorded, never
 *   consulted by {@link decideNext}.
 *
 * ## The decision table
 *
 * | situation | decision |
 * | --- | --- |
 * | `verdict === 'passed'` | follow `on_pass`; `on_pass === 'done'` ends the flow |
 * | `verdict === 'failed'`, attribution `product` | follow the `product` target of `on_fail` (a string `on_fail` is that single target) |
 * | the repair target has no runs left | `waiting_human`, `errorCause: 'max_runs_exhausted'` |
 * | `attempts` is exhausted | `waiting_human`, `errorCause: 'max_runs_exhausted'` |
 * | `verdict === 'failed'`, attribution `test` / `environment` / `unknown` | `waiting_human` — never an automatic repair |
 * | `on_fail` does not map `product` | `waiting_human` — there is no repair branch |
 * | target step is `once` and already passed this round | `skip` — no run consumed, no session opened, continue along its `on_pass` |
 * | `receipt.errorCause === 'timeout'` | `waiting_human`, `errorCause: 'timeout'` — never an automatic re-run |
 * | `receipt` is missing | `waiting_human`, `errorCause: 'report_missing'` |
 * | `receipt` contradicts itself (`passed` with failed cases, or an illegal verdict) | `waiting_human`, `errorCause: 'report_invalid'` |
 * | attribution missing or outside the vocabulary | treated as `unknown` — never guessed, never snapped to a near match |
 *
 * ## Shape of the returned decision
 *
 * ```js
 * { kind, nextStep, reason, errorCause }
 * ```
 *
 * - `kind` is one of {@link DECISION_KINDS}.
 * - `nextStep` is the step to run next; it is `null` for `done` and
 *   `waiting_human` (there is nothing left to run).
 * - `reason` is a stable code from {@link DECISION_REASONS}, safe to log and
 *   to group by.
 * - `errorCause` is `null` unless a cause from {@link ERROR_CAUSES} applies.
 *   A failure that is simply not repairable (`test` / `environment` /
 *   `unknown`) carries `errorCause: null`: the delivery layer reads the
 *   attribution from the ledger (`lastFailureKind`) instead.
 *
 * @module dsh-flowboard/lib/engine
 */

/* -------------------------------------------------------------------------- *
 * Constants
 * -------------------------------------------------------------------------- */

/** Terminal step keyword: a flow that reaches it is finished. */
export const TERMINAL_STEP = 'done'

/**
 * The closed set of decision kinds.
 *
 * - `advance` — run `nextStep` as the normal forward path.
 * - `repair` — run `nextStep` as the repair branch of a product failure.
 * - `done` — the flow is finished.
 * - `waiting_human` — a human has to take over.
 * - `skip` — the step that was about to run is skipped; continue at
 *   `nextStep` without consuming a run and without opening a session.
 */
export const DECISION_KINDS = Object.freeze(['advance', 'repair', 'done', 'waiting_human', 'skip'])

/**
 * The closed failure-attribution vocabulary (ADR 0002).
 *
 * Only `product` enters an automatic repair. `test`, `environment` and
 * `unknown` are handed to a human.
 */
export const FAILURE_KINDS = Object.freeze(['product', 'test', 'environment', 'unknown'])

/**
 * The closed error-cause vocabulary.
 *
 * `runner`, `canceled` and `source_error` are raised by the executor and are
 * passed through unchanged: all of them mean "a human has to look", and none
 * of them may trigger an automatic re-run.
 */
export const ERROR_CAUSES = Object.freeze([
  'timeout',
  'report_missing',
  'report_invalid',
  'runner',
  'canceled',
  'source_error',
  'max_runs_exhausted',
])

/**
 * The closed set of decision reasons.
 *
 * A reason explains *why* the decision came out the way it did. It is a
 * code, not a sentence: safe to persist, safe to group by.
 */
export const DECISION_REASONS = Object.freeze([
  'passed',
  'product_failure',
  'once_skipped',
  'done',
  'flow_terminal',
  'report_missing',
  'report_invalid',
  'timeout',
  'runner',
  'canceled',
  'source_error',
  'max_runs_exhausted',
  'not_repairable',
  'no_repair_target',
  'unknown_step',
  'skip_loop',
])

/**
 * The closed step-level retry fields (ADR 0011).
 *
 * `retryTarget` names the step a failed step should be sent back to, and
 * `attempts` caps how many times that step may be entered across the whole
 * flow record. Both are read by the *executor* while resolving an automatic
 * repair; {@link decideNext} stays pure and keeps its existing jump-table
 * semantics. Neither field widens {@link FAILURE_KINDS},
 * {@link DECISION_REASONS} or {@link ERROR_CAUSES}.
 */
export const RETRY_FIELDS = Object.freeze(['retryTarget', 'attempts'])

/** Largest accepted value of a step's `attempts` budget. */
export const MAX_ATTEMPTS = 64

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
 * Build a frozen decision object.
 *
 * @param {'advance' | 'repair' | 'done' | 'waiting_human' | 'skip'} kind - the decision kind
 * @param {string | null} nextStep - the step to run next, or null
 * @param {string} reason - a code from {@link DECISION_REASONS}
 * @param {string | null} errorCause - a code from {@link ERROR_CAUSES}, or null
 * @returns {{ kind: string, nextStep: string | null, reason: string, errorCause: string | null }} the decision
 */
function decide(kind, nextStep, reason, errorCause) {
  return Object.freeze({ kind, nextStep, reason, errorCause })
}

/**
 * Build a `waiting_human` decision.
 *
 * @param {string} reason - a code from {@link DECISION_REASONS}
 * @param {string | null} [errorCause] - a code from {@link ERROR_CAUSES}, or null
 * @returns {{ kind: string, nextStep: null, reason: string, errorCause: string | null }} the decision
 */
function wait(reason, errorCause = null) {
  return decide('waiting_human', null, reason, errorCause)
}

/* -------------------------------------------------------------------------- *
 * Ledger access
 * -------------------------------------------------------------------------- */

/**
 * Read the ledger entry of one step.
 *
 * The ledger is the flow's own record of what ran: `{ runs, lastVerdict,
 * lastFailureKind, lastSummary }`. Only the structured fields are ever read;
 * `lastSummary` is prose and is never consulted.
 *
 * @param {object} flow - the flow record
 * @param {string} stepName - the step to look up
 * @returns {object | undefined} the ledger entry, or undefined when absent
 */
function ledgerEntry(flow, stepName) {
  const ledger = flow?.steps
  if (!isPlainObject(ledger)) return undefined
  const entry = ledger[stepName]
  return isPlainObject(entry) ? entry : undefined
}

/**
 * The round the flow is currently in.
 *
 * @param {object} flow - the flow record
 * @returns {number | undefined} the round, or undefined when unknown
 */
function currentRound(flow) {
  return typeof flow?.round === 'number' ? flow.round : undefined
}

/**
 * Whether a ledger entry belongs to the current round.
 *
 * The ledger entry may carry the round it was written in. When it does and
 * that round differs from the flow's current one, the entry describes an
 * earlier round and must not be used to judge the current one. When the
 * entry carries no round marker the executor is assumed to keep the ledger
 * scoped to the current round already.
 *
 * @param {object | undefined} entry - the ledger entry
 * @param {number | undefined} round - the current round
 * @returns {boolean} true when the entry describes the current round
 */
function sameRound(entry, round) {
  if (entry === undefined) return true
  if (entry.round === undefined || round === undefined) return true
  return entry.round === round
}

/**
 * The number of runs a step has consumed in the current round.
 *
 * @param {object} flow - the flow record
 * @param {string} stepName - the step to look up
 * @returns {number} the run count (0 when unknown or from an earlier round)
 */
function effectiveRuns(flow, stepName) {
  const entry = ledgerEntry(flow, stepName)
  if (entry === undefined) return 0
  if (!sameRound(entry, currentRound(flow))) return 0
  const runs = entry.runs
  return Number.isInteger(runs) && runs >= 0 ? runs : 0
}

/* -------------------------------------------------------------------------- *
 * Spec access
 * -------------------------------------------------------------------------- */

/**
 * Read the definition of one step.
 *
 * @param {object} spec - the effective FlowSpec
 * @param {string} stepName - the step to look up
 * @returns {object | undefined} the step definition, or undefined when absent
 */
function stepSpec(spec, stepName) {
  const steps = spec?.steps
  if (!isPlainObject(steps)) return undefined
  const definition = steps[stepName]
  return isPlainObject(definition) ? definition : undefined
}

/* -------------------------------------------------------------------------- *
 * Public predicates
 * -------------------------------------------------------------------------- */

/**
 * Normalize a failure attribution.
 *
 * The vocabulary is closed (ADR 0002). A missing, misspelled or otherwise
 * out-of-vocabulary value becomes `unknown` — never a guess, never a snap to
 * a near match. The comparison is exact, whitespace included: `'Product'`,
 * `' product'` and `'production'` are all `unknown`. That strictness is
 * deliberate, because `product` is the one attribution that enters an
 * automatic repair: accepting a value that is not literally in the
 * vocabulary would silently send a failure down the repair branch, when the
 * safe direction is to hand it to a human.
 *
 * @param {unknown} value - the raw attribution
 * @returns {'product' | 'test' | 'environment' | 'unknown'} the normalized attribution
 */
export function normalizeFailureKind(value) {
  return typeof value === 'string' && FAILURE_KINDS.includes(value) ? value : 'unknown'
}

/**
 * Whether a step has no runs left in the current round.
 *
 * `max_runs` caps how many times a step may run inside the current round
 * anchor. A step that already reached the cap must not be entered again.
 *
 * @param {object} flow - the flow record
 * @param {object} spec - the effective FlowSpec
 * @param {string} stepName - the step to look up
 * @returns {boolean} true when the step may not be entered again
 */
export function isStepExhausted(flow, spec, stepName) {
  const definition = stepSpec(spec, stepName)
  if (definition === undefined) return false
  const maxRuns = definition.max_runs
  if (!Number.isInteger(maxRuns) || maxRuns <= 0) return false
  return effectiveRuns(flow, stepName) >= maxRuns
}

/**
 * Whether a `once` step has already passed in the current round.
 *
 * Such a step is skipped: it must not consume another run and must not open
 * another session.
 *
 * @param {object} flow - the flow record
 * @param {object} spec - the effective FlowSpec
 * @param {string} stepName - the step to look up
 * @returns {boolean} true when the step is to be skipped
 */
export function isStepOnceSatisfied(flow, spec, stepName) {
  const definition = stepSpec(spec, stepName)
  if (definition === undefined || definition.once !== true) return false
  const entry = ledgerEntry(flow, stepName)
  if (entry === undefined) return false
  if (entry.lastVerdict !== 'passed') return false
  return sameRound(entry, currentRound(flow))
}

/* -------------------------------------------------------------------------- *
 * Step-level retry budget
 * -------------------------------------------------------------------------- */

/**
 * Read a step's `attempts` cap.
 *
 * The cap is a positive integer within {@link MAX_ATTEMPTS}. Any other shape
 * is treated as "no cap", the same way an unusable `max_runs` is.
 *
 * @param {object} spec - the effective FlowSpec
 * @param {string} stepName - the step to look up
 * @returns {number | undefined} the cap, or undefined when there is none
 */
export function stepAttempts(spec, stepName) {
  const raw = stepSpec(spec, stepName)?.attempts
  if (!Number.isInteger(raw) || raw <= 0 || raw > MAX_ATTEMPTS) return undefined
  return raw
}

/**
 * Read a step's `retryTarget`.
 *
 * The target must name a step declared in the spec (or the terminal keyword).
 * An undeclared target is refused rather than guessed: a typo in a flow
 * definition must not silently send work to a step that does not exist.
 *
 * @param {object} spec - the effective FlowSpec
 * @param {string} stepName - the step to look up
 * @returns {string | undefined} the target, or undefined when absent or undeclared
 */
export function stepRetryTarget(spec, stepName) {
  const target = readString(stepSpec(spec, stepName)?.retryTarget)
  if (target === undefined) return undefined
  if (target === TERMINAL_STEP) return target
  return stepSpec(spec, target) === undefined ? undefined : target
}

/**
 * Resolve the automatic repair target of a failed step.
 *
 * This is a *planning* helper, not a change to {@link decideNext}. The engine
 * keeps deciding from `on_fail` and its closed vocabularies; the executor
 * uses this helper to ask whether the flow's own step-level retry fields
 * override that target, and whether the declared attempt budget is spent.
 *
 * Resolution order: the failed step's `retryTarget` wins over its `on_fail`
 * product branch. A `retryTarget` that is not a declared step is refused with
 * `unknown_step` rather than guessed around. The number of times the resolved
 * target has been entered is read from `flow.steps[target].retryEntries` (a
 * whole-flow counter, not the round-anchored `runs` ledger), so a retry that
 * opens a new round cannot erase the budget.
 *
 * @param {object} flow - the flow record
 * @param {object} spec - the effective FlowSpec
 * @param {string} failedStep - the step that just failed
 * @returns {{ ok: true, retryTarget: string | null, attempts: number | null, used: number } |
 *   { ok: false, reason: string, errorCause: string | null }} the plan
 */
export function planStepRetry(flow, spec, failedStep) {
  const definition = stepSpec(spec, failedStep)
  if (definition === undefined) {
    return { ok: false, reason: 'unknown_step', errorCause: null }
  }
  const declared = readString(definition.retryTarget)
  if (declared !== undefined && stepRetryTarget(spec, failedStep) === undefined) {
    return { ok: false, reason: 'unknown_step', errorCause: null }
  }
  const onFail = definition.on_fail
  const ordinary =
    typeof onFail === 'string' ? readString(onFail) : isPlainObject(onFail) ? readString(onFail.product) : undefined
  const retryTarget = stepRetryTarget(spec, failedStep) ?? ordinary ?? null

  const attempts = stepAttempts(spec, failedStep) ?? stepAttempts(spec, retryTarget ?? '') ?? null
  let used = 0
  if (retryTarget !== null) {
    const entry = ledgerEntry(flow, retryTarget)
    const counted = entry?.retryEntries
    used = Number.isInteger(counted) && counted >= 0 ? counted : 0
  }
  if (attempts !== null && used >= attempts) {
    return { ok: false, reason: 'max_runs_exhausted', errorCause: 'max_runs_exhausted' }
  }
  return { ok: true, retryTarget, attempts, used }
}

/* -------------------------------------------------------------------------- *
 * Entry planning
 * -------------------------------------------------------------------------- */

/**
 * Resolve the step that will actually be entered.
 *
 * Walking a jump target may run into a `once` step that already passed this
 * round. That step is skipped — no run consumed, no session opened — and the
 * walk continues along its `on_pass`. The walk is bounded by the number of
 * steps in the spec so that a malformed definition cannot loop forever.
 *
 * @param {object} flow - the flow record
 * @param {object} spec - the effective FlowSpec
 * @param {string} stepName - the step that was about to be entered
 * @returns {{ ok: true, nextStep: string, skipped: boolean } | { ok: false, reason: string, errorCause: string | null }} the plan
 */
export function planStepEntry(flow, spec, stepName) {
  const steps = spec?.steps
  if (!isPlainObject(steps)) return { ok: false, reason: 'unknown_step', errorCause: null }

  let current = readString(stepName)
  if (current === undefined) return { ok: false, reason: 'unknown_step', errorCause: null }

  let skipped = false
  const limit = Object.keys(steps).length + 1

  for (let index = 0; index < limit; index += 1) {
    if (current === TERMINAL_STEP) return { ok: true, nextStep: TERMINAL_STEP, skipped }

    const definition = steps[current]
    if (!isPlainObject(definition)) return { ok: false, reason: 'unknown_step', errorCause: null }

    if (isStepOnceSatisfied(flow, spec, current)) {
      skipped = true
      const next = readString(definition.on_pass)
      if (next === undefined) return { ok: false, reason: 'unknown_step', errorCause: null }
      current = next
      continue
    }

    if (isStepExhausted(flow, spec, current)) {
      return { ok: false, reason: 'max_runs_exhausted', errorCause: 'max_runs_exhausted' }
    }

    return { ok: true, nextStep: current, skipped }
  }

  return { ok: false, reason: 'skip_loop', errorCause: null }
}

/* -------------------------------------------------------------------------- *
 * Decision helpers
 * -------------------------------------------------------------------------- */

/**
 * Resolve the repair target of a failed step.
 *
 * `on_fail` is either a string — one target for the product attribution — or
 * an object that maps attribution names to targets. Only the `product` entry
 * is ever read: `test`, `environment` and `unknown` never enter an automatic
 * repair (ADR 0002).
 *
 * @param {object} definition - the step definition
 * @returns {string | undefined} the repair target, or undefined when there is none
 */
function resolveFailureTarget(definition) {
  const onFail = definition.on_fail
  if (typeof onFail === 'string') return readString(onFail)
  if (isPlainObject(onFail)) return readString(onFail.product)
  return undefined
}

/**
 * Turn a jump target into a decision.
 *
 * @param {object} flow - the flow record
 * @param {object} spec - the effective FlowSpec
 * @param {string} target - the jump target
 * @param {'advance' | 'repair'} kind - the kind to use when nothing is skipped
 * @param {string} reason - the reason to use when nothing is skipped
 * @returns {{ kind: string, nextStep: string | null, reason: string, errorCause: string | null }} the decision
 */
function targetDecision(flow, spec, target, kind, reason) {
  const plan = planStepEntry(flow, spec, target)
  if (!plan.ok) return wait(plan.reason, plan.errorCause)
  if (plan.nextStep === TERMINAL_STEP) {
    return decide('done', null, plan.skipped ? 'once_skipped' : 'done', null)
  }
  if (plan.skipped) return decide('skip', plan.nextStep, 'once_skipped', null)
  return decide(kind, plan.nextStep, reason, null)
}

/* -------------------------------------------------------------------------- *
 * The engine
 * -------------------------------------------------------------------------- */

/**
 * Decide what happens next in a flow.
 *
 * The function is pure: it reads the given flow, spec and receipt, and
 * returns a decision. It never mutates its arguments, never reads a clock
 * and never performs I/O. The same input always yields the same decision.
 *
 * @param {object} flow - the flow record: `{ steps, round, currentStep, status }`
 * @param {object} spec - the effective FlowSpec: `{ name, entry, steps }`
 * @param {object | null} receipt - the receipt of the step that just ran, or null
 * @param {number} [now] - the injected clock reading. No rule depends on it;
 *   it is explicit so that no rule can reach for a global clock.
 * @returns {{ kind: 'advance' | 'repair' | 'done' | 'waiting_human' | 'skip', nextStep: string | null, reason: string, errorCause: string | null }} the decision
 */
export function decideNext(flow, spec, receipt, now) {
  if (!isPlainObject(flow) || !isPlainObject(spec) || !isPlainObject(spec.steps)) {
    return wait('unknown_step')
  }

  const status = readString(flow.status)
  if (status === 'done' || status === 'abandoned') {
    return decide('done', null, 'flow_terminal', null)
  }

  const currentStep = readString(flow.currentStep)
  const definition = currentStep === undefined ? undefined : stepSpec(spec, currentStep)
  if (currentStep === undefined || definition === undefined) {
    return wait('unknown_step')
  }

  /* --- the receipt itself ------------------------------------------------ */

  if (receipt === null || receipt === undefined) {
    return wait('report_missing', 'report_missing')
  }
  if (!isPlainObject(receipt)) {
    return wait('report_invalid', 'report_invalid')
  }

  const cause = receipt.errorCause
  if (cause !== undefined && cause !== null) {
    if (typeof cause === 'string' && ERROR_CAUSES.includes(cause)) {
      return wait(cause, cause)
    }
    return wait('report_invalid', 'report_invalid')
  }

  const verdict = receipt.verdict
  if (verdict !== 'passed' && verdict !== 'failed') {
    return wait('report_invalid', 'report_invalid')
  }

  const failedCases = receipt.failedCases
  if (failedCases !== undefined && failedCases !== null && !Array.isArray(failedCases)) {
    return wait('report_invalid', 'report_invalid')
  }
  if (verdict === 'passed' && Array.isArray(failedCases) && failedCases.length > 0) {
    return wait('report_invalid', 'report_invalid')
  }

  /* --- the jump ---------------------------------------------------------- */

  if (verdict === 'passed') {
    const target = readString(definition.on_pass)
    if (target === undefined) return wait('unknown_step')
    return targetDecision(flow, spec, target, 'advance', 'passed')
  }

  const attribution = normalizeFailureKind(receipt.failureKind ?? receipt.kind)
  if (attribution !== 'product') {
    return wait('not_repairable')
  }

  const target = resolveFailureTarget(definition)
  if (target === undefined) {
    return wait('no_repair_target')
  }
  return targetDecision(flow, spec, target, 'repair', 'product_failure')
}
