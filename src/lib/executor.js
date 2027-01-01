/**
 * dsh-flowboard — the step executor (P1-6).
 *
 * The engine (P1-3) decides *what* happens next; this module owns every
 * side effect of that decision. It is the only place in the plugin that
 * opens a native DSH Session, mints a run token, writes the ledger or
 * appends an audit record.
 *
 * ## The transaction
 *
 * One detection event becomes one Flow, and the Flow runs one Step at a
 * time. Each step execution gets its own **run token** (`fb-<16 hex>`), and
 * the token is the only thing that binds a session to a step:
 *
 * ```text
 * event ──▶ flow ──▶ step ──▶ runToken ──▶ prompt tail ──▶ native session
 *                │                    │
 *                │                    └── pendingRuns[token]
 *                └── decideNext(receipt) ──▶ next step | done | waiting_human
 * ```
 *
 * The prompt of a step ends with the marker line `flowboard-run: <token>`.
 * The receipt tool (P1-4) reads that marker back out of the prompt it runs
 * under, so a session can only ever report on the step it is executing.
 *
 * ## Boundaries
 *
 * - **No `agents.create`.** A step becomes a session through exactly one
 *   call: `ctx.webhookRuntime.dispatch(...)`. The Host runtime owns the
 *   session transaction (workspace, presets, title, prompt).
 * - **No prose is read.** A receipt is a structured object; its `verdict`
 *   and `failureKind` are the only inputs. `summary` is stored for the
 *   panel and never influences a decision. `attachmentPaths` is evidence
 *   metadata only: recorded, never resolved, never opened, never read by
 *   the engine.
 * - **No second opinion.** A missing receipt is a missing receipt: the step
 *   goes to `waiting_human` with `report_missing`. The executor never asks
 *   the model again, and never guesses a verdict.
 * - **No session store.** The native session log is the only truth about a
 *   session. The ledger holds the *projection* the panel needs: the step
 *   ledger (`runs` / `lastVerdict` / `lastFailureKind` / `lastSummary`) and
 *   the receipts themselves.
 * - **The audit trail is not the ledger.** Audit records go to the
 *   append-only JSON Lines trail; the ledger holds only state. An audit
 *   line never lands in `state.json`.
 *
 * ## Audit vocabulary
 *
 * The event names are closed ({@link AUDIT_EVENTS}) and every line carries
 * the same field set: `ts`, `event`, `flowId`, `subject`, `step`, `round`,
 * `sessionId`, `verdict`, `failureKind`, `errorCause`, `detail`,
 * `attachmentPaths`, `retryTarget`, `attempts`.
 *
 * The error causes are closed too ({@link ERROR_CAUSES}) and match the
 * engine's vocabulary, so a cause raised here and a cause raised by the
 * engine mean the same thing.
 *
 * @module dsh-flowboard/src/lib/executor
 */

import fs from 'node:fs'
import { isAbsolute } from 'node:path'

import {
  decideNext,
  normalizeFailureKind,
  planStepEntry,
  planStepRetry,
  stepAttempts,
  stepRetryTarget,
} from './engine.js'
import { validateAttachmentPaths } from './receipt.js'
import { newFlowId, newRunToken } from './store.js'
import { permissionForFlow, stepPermission } from './permissions.js'
import {
  AUDIT_EVENT_DEDUPLICATED,
  AUDIT_EVENT_RECEIVED,
  auditEventDeduplicated,
  auditEventReceived,
  shouldMerge,
  toAuditRecord,
} from './sources.js'

/* -------------------------------------------------------------------------- *
 * Constants
 * -------------------------------------------------------------------------- */

/** The webhook provider kind this plugin dispatches under. */
export const EXECUTOR_KIND = 'dsh-flowboard'

/** The delivery source id used when the event carries no source of its own. */
export const EXECUTOR_SOURCE = 'flowboard'

/**
 * The closed set of audit event names.
 *
 * The order is the order a healthy flow walks through them.
 */
export const AUDIT_EVENTS = Object.freeze([
  AUDIT_EVENT_RECEIVED,
  AUDIT_EVENT_DEDUPLICATED,
  'flow.started',
  'flow.step_started',
  'flow.step_reported',
  'flow.advanced',
  'flow.done',
  'flow.waiting_human',
  'flow.retried',
  'flow.abandoned',
  'event.ignored',
])

/**
 * The closed set of error causes.
 *
 * The same vocabulary the engine uses, so a cause raised by the executor
 * and a cause raised by the engine are read the same way.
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
 * The closed set of retry refusals.
 *
 * A retry is refused with one of these codes, and the route layer maps them
 * onto their HTTP status: `unknown_flow` is a 404, the two refusals of a
 * flow that may not be retried right now are a 409, and `retry_failed`
 * means the retry was accepted but the step could not be started.
 */
export const RETRY_CODES = Object.freeze({
  /** The flow is running, or a retry of it is already in flight. */
  FLOW_BUSY: 'flow_busy',
  /** The flow is finished, abandoned, or its step cannot run again. */
  FLOW_NOT_RETRYABLE: 'flow_not_retryable',
  /** No flow carries this id. */
  UNKNOWN_FLOW: 'unknown_flow',
  /** The retry was accepted but the step could not be started. */
  RETRY_FAILED: 'retry_failed',
})

/** The value written into a Delivery's `closedBy` when a retry closes it. */
export const DELIVERY_CLOSED_BY_RETRY = 'retry'

/** The closed set of flow statuses. */
export const FLOW_STATUSES = Object.freeze(['running', 'waiting_human', 'done', 'abandoned'])

/** The agent preset used when neither the step nor the event names one. */
export const DEFAULT_AGENT_PRESET = 'standard'

/** The permission preset used when neither the step nor the event names one. */
export const DEFAULT_PERMISSION_PRESET = 'read-only'

/** The single-step timeout used when the step definition names none. */
export const DEFAULT_TIMEOUT = '30m'

/**
 * The run token inside a step's session title.
 *
 * The title is a readable `<task> · <step> · <runToken>`, and the token is
 * the last segment. The token charset is the one `newRunToken()` mints.
 * Stable ids live in the session's association fields, never only here.
 */
export const RUN_TOKEN_IN_TITLE = /·\s*([a-z0-9-]{8,64})$/i

/** Namespace of the session association fields this plugin owns. */
export const SESSION_METADATA_KEY = 'flowboard'

/** Largest length of one readable title fragment, in characters. */
const MAX_TITLE_FRAGMENT = 80

/** Title used when neither the event nor the step supplies readable text. */
const FALLBACK_TITLE = 'Flowboard step'

/**
 * The workflow used when an event names none.
 *
 * An event that names no workflow runs the built-in `review-loop`; when
 * that flow is not loaded either, the event is ignored.
 */
export const DEFAULT_WORKFLOW = 'review-loop'

/** Timeout units, in milliseconds. */
const TIMEOUT_UNITS = Object.freeze({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 })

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
 * Read a model selection.
 *
 * The selection is closed: a provider route, a model id, and an optional
 * reasoning effort and output cap. A value that does not carry both a
 * provider and a model id is unusable, and an unusable selection is
 * dropped rather than half-applied.
 *
 * @param {unknown} value - the candidate
 * @returns {{ provider: string, model: string, reasoningEffort?: string, maxTokens?: number } | undefined} the selection, or undefined
 */
function readModel(value) {
  if (!isPlainObject(value)) return undefined
  const provider = readString(value.provider)
  const model = readString(value.model)
  if (provider === undefined || model === undefined) return undefined
  const selection = { provider, model }
  const effort = readString(value.reasoningEffort)
  if (effort !== undefined) selection.reasoningEffort = effort
  if (typeof value.maxTokens === 'number' && Number.isInteger(value.maxTokens) && value.maxTokens > 0) {
    selection.maxTokens = value.maxTokens
  }
  return selection
}

/**
 * Convert a timeout literal into milliseconds.
 *
 * @param {unknown} value - the literal, e.g. `30m`
 * @returns {number | undefined} the duration in milliseconds, or undefined when the literal is unusable
 */
function timeoutToMs(value) {
  const literal = readString(value)
  if (literal === undefined) return undefined
  const matched = /^(\d+)(ms|s|m|h)$/.exec(literal)
  if (matched === null) return undefined
  const amount = Number(matched[1])
  const unit = TIMEOUT_UNITS[matched[2]]
  if (!Number.isFinite(amount) || amount <= 0 || unit === undefined) return undefined
  return amount * unit
}

/**
 * Report a warning without letting a broken logger take the executor down.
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
      const named = logger('flowboard:executor')
      if (isPlainObject(named) && typeof named.warn === 'function') {
        named.warn(message)
        return
      }
    }
  } catch {
    // A logger that throws must not become a crash of the flow.
  }
}

/* -------------------------------------------------------------------------- *
 * The prompt
 * -------------------------------------------------------------------------- */

/**
 * The fixed tail appended to every step prompt.
 *
 * It states the receipt contract in the model's own terms: the tool name,
 * the fields, the closed failure vocabulary, and the rule that prose is not
 * a conclusion. The tail is identical for every step — only the run token
 * below it changes.
 */
export const RECEIPT_CONTRACT_TAIL = [
  '---',
  '',
  '## 结论提交（回执契约）',
  '',
  '本轮结束后调用一次 `flowboard_report` 工具，提交结构化回执：',
  '',
  '- `verdict`：`passed`（本步通过）或 `failed`（本步失败）。',
  '- `failure_kind`：仅 `verdict` 为 `failed` 时填写，取值只能是 `product`（代码本身有缺陷）、',
  '  `test`（用例本身不稳）、`environment`（环境故障）、`unknown`（无法归因）；拿不准就填 `unknown`，不要猜。',
  '- `summary`：三到五句中文摘要，写清做了什么、验证到什么程度。',
  '- `failed_cases`：失败用例的标识列表。',
  '',
  '结论只认工具调用里的结构化字段，正文里的自然语言不算结论。',
  '回执与本步骤自动绑定，不要传流程名或步骤名；漏交时本步没有结论，会转人工。',
].join('\n')

/**
 * Assemble the prompt of one step execution.
 *
 * The step body comes first, the receipt contract second, the run token
 * last: the token line is what the receipt tool reads back out of the
 * prompt, so it must be present and unambiguous.
 *
 * @param {string} body - the step body (prompt file content or inline prompt)
 * @param {string} token - the run token of this execution
 * @returns {string} the full prompt
 */
export function buildStepPrompt(body, token) {
  const text = typeof body === 'string' ? body.trim() : ''
  const parts = []
  if (text !== '') parts.push(text)
  parts.push(RECEIPT_CONTRACT_TAIL)
  parts.push(`flowboard-run: ${token}`)
  return parts.join('\n\n')
}

/**
 * Make one readable title fragment safe to display.
 *
 * Whitespace collapses, control characters are dropped, and the fragment is
 * bounded. The `·` separator is removed so a title can only ever have the
 * token as its last segment.
 *
 * @param {unknown} value - candidate fragment
 * @returns {string} the cleaned fragment, or '' when there is none
 */
function titleFragment(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f·]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE_FRAGMENT)
    .trim()
}

/**
 * Build the native session title of one step execution.
 *
 * The title reads like the work a person submitted (`<task> · <step>`),
 * followed by the run token as its last segment. The token tail keeps the
 * primary session binding working — including for sessions already opened
 * under the earlier `[flow] <subject> · <step> · <token>` shape — while the
 * stable ids are carried independently in the delivery's association fields.
 *
 * @param {unknown} subject - the readable event title, or a subject id as fallback
 * @param {unknown} step - the step name
 * @param {string} token - the run token
 * @returns {string} the title
 */
export function buildSessionTitle(subject, step, token) {
  const parts = [titleFragment(subject), titleFragment(step)].filter((part) => part !== '')
  if (parts.length === 0) parts.push(FALLBACK_TITLE)
  return `${parts.join(' · ')} · ${token}`
}

/**
 * Read the association fields of one delivery, for the webhook rule.
 *
 * The fields are an all-or-nothing object: a delivery that names only some
 * of the four stable ids carries no association at all, so no consumer can
 * mistake a partial association for a complete one.
 *
 * @param {unknown} delivery - the verified delivery
 * @returns {{ flowboard: { flowId: string, subjectId: string, stepId: string, runToken: string } } | undefined} the metadata, or undefined
 */
export function readSessionMetadata(delivery) {
  if (!isPlainObject(delivery) || !isPlainObject(delivery.event)) return undefined
  const event = delivery.event
  const flowId = readString(event.flowId)
  const subjectId = readString(event.subjectId)
  const stepId = readString(event.stepId)
  const runToken = readString(event.runToken)
  if (flowId === undefined || subjectId === undefined || stepId === undefined || runToken === undefined) {
    return undefined
  }
  return { [SESSION_METADATA_KEY]: { flowId, subjectId, stepId, runToken } }
}

/* -------------------------------------------------------------------------- *
 * Receipt translation
 * -------------------------------------------------------------------------- */

/**
 * Translate a receipt from the tool's wire format into the engine's format.
 *
 * The tool speaks `failure_kind` / `failed_cases`; the engine speaks
 * `failureKind` / `failedCases`. The translation happens here, once, so
 * neither side has to know about the other's spelling. `attachmentPaths`
 * keeps its wire spelling and is validated with the very same bounded
 * validator the tool uses, so a receipt arriving through the hook cannot
 * widen the contract.
 *
 * A receipt that carries no verdict is *not* repaired here: it is handed to
 * the engine as it is, and the engine refuses it as `report_invalid`.
 *
 * @param {unknown} raw - the receipt the tool recorded
 * @returns {{ verdict: string | undefined, summary: string, failedCases: string[], failureKind: string | null, attachmentPaths: string[] } | null} the translated receipt, or null when there is no receipt
 */
export function translateReceipt(raw) {
  if (!isPlainObject(raw)) return null
  const verdict = readString(raw.verdict)
  const summary = typeof raw.summary === 'string' ? raw.summary : ''
  const source = Array.isArray(raw.failed_cases)
    ? raw.failed_cases
    : Array.isArray(raw.failedCases)
      ? raw.failedCases
      : []
  const failedCases = source.filter((entry) => typeof entry === 'string')
  const attribution = raw.failure_kind ?? raw.failureKind ?? raw.kind
  const failureKind = verdict === 'failed' ? normalizeFailureKind(attribution) : null
  const attachment = validateAttachmentPaths(raw.attachmentPaths, verdict ?? '')
  const attachmentPaths = attachment.ok && attachment.paths !== undefined ? attachment.paths : []
  return { verdict, summary, failedCases, failureKind, attachmentPaths }
}

/* -------------------------------------------------------------------------- *
 * The executor
 * -------------------------------------------------------------------------- */

/**
 * Create the step executor.
 *
 * The returned object is the surface P1-7 (the route layer) and P1-9 (the
 * assembly) use:
 *
 * ```js
 * const executor = createExecutor({ ctx, store, audit, flows, sources, webhookRuntime, now, logger })
 *
 * // P1-7: a detection event arrives
 * await executor.handleEvent(event)      // → { status: 'started' | 'merged' | 'ignored', ... }
 *
 * // P1-9: the receipt tool fires
 * await executor.onReceipt({ token, flowId, step, round, sessionId, receipt })
 *
 * // P1-9: the timeout sweep
 * await executor.checkTimeouts()
 * ```
 *
 * @param {object} deps - the live dependencies
 * @param {object} [deps.ctx] - the plugin context for webhook, permission presets and logging
 * @param {object[]} [deps.hostPermissionSources] - owner-configured scheduler rules
 * @param {{ update: (mutate: (state: object) => unknown) => Promise<void>, state: object }} deps.store - the open store
 * @param {{ append: (line: object) => Promise<boolean> }} deps.audit - the open audit trail
 * @param {Map<string, object> | Record<string, object>} deps.flows - the loaded flow specs, keyed by flow name
 * @param {{ listSourceInfo?: () => unknown[] }} [deps.sources] - the source registry (used to honour a disabled source)
 * @param {{ dispatch: (delivery: object) => unknown }} [deps.webhookRuntime] - the host webhook runtime; falls back to `ctx.webhookRuntime`
 * @param {() => number} [deps.now] - the injected clock, in epoch milliseconds
 * @param {unknown} [deps.logger] - the logger used for warnings
 * @returns {{
 *   handleEvent: (event: object) => Promise<{ status: string, flowId?: string | null, step?: string | null, runToken?: string | null, reason?: string, detail?: string }>,
 *   onReceipt: (payload: object) => Promise<{ ok: boolean, reason?: string, decision?: object }>,
 *   flushReceipts: () => Promise<void>,
 *   checkTimeouts: () => Promise<{ timedOut: object[] }>,
 *   abandonFlow: (flowId: string, options?: { reason?: string }) => Promise<{ ok: boolean, reason?: string }>,
 *   retryFlow: (flowId: string, options?: { reason?: string }) => Promise<{ ok: boolean, code?: string, flowId?: string, step?: string, round?: number, runToken?: string, sessionId?: string | null, detail?: string }>,
 *   getFlows: () => Map<string, object>,
 *   getFlowRecords: () => object[],
 * }} the executor
 */
export function createExecutor(deps = {}) {
  const ctx = deps.ctx
  const store = deps.store
  const audit = deps.audit
  const logger = deps.logger ?? ctx?.logger
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const runtime = deps.webhookRuntime ?? ctx?.webhookRuntime
  const sources = deps.sources

  if (!isPlainObject(store) || typeof store.update !== 'function') {
    throw new TypeError('createExecutor requires a store with an update() method')
  }
  if (!isPlainObject(audit) || typeof audit.append !== 'function') {
    throw new TypeError('createExecutor requires an audit trail with an append() method')
  }

  /** @type {Map<string, object>} */
  const specs = deps.flows instanceof Map ? deps.flows : new Map(Object.entries(deps.flows ?? {}))

  /**
   * The receipts that are being applied right now.
   *
   * The receipt tool (P1-4) calls the `onReceipt` hook without awaiting
   * it, so a caller has no other way to learn when a receipt has been
   * applied. The chain here is what {@link flushReceipts} waits on.
   *
   * @type {Promise<unknown>}
   */
  let receiptChain = Promise.resolve()

  /**
   * The flows whose retry is in flight right now.
   *
   * One retry at a time per flow: the second click must find the flow
   * running again, and two retries that arrive at the same moment must not
   * both open a session.
   *
   * @type {Set<string>}
   */
  const retryingFlows = new Set()

  /**
   * Track one in-flight receipt application.
   *
   * @param {Promise<unknown>} work - the work to track
   * @returns {void}
   */
  function trackReceipt(work) {
    receiptChain = receiptChain.then(
      () => work,
      () => work,
    )
  }

  /* ---------------------------------------------------------------------- *
   * Audit
   * ---------------------------------------------------------------------- */

  /**
   * Append one audit record with the fixed field set.
   *
   * The fixed fields are always present, even when they carry `null`: a
   * record that sometimes omits a field cannot be grouped by it. The body
   * may contribute extra fields (`kind`, `source`, `deliveryId`,
   * `dedupeKey`, `title`, `mergeReason`); the fixed fields win over the
   * body except for `event`, which the body owns. The three P9 fields
   * (`attachmentPaths`, `retryTarget`, `attempts`) are fixed too, so
   * every audit line can be grouped by them.
   *
   * @param {object} base - the record body (an `auditEventReceived` result, for example)
   * @param {object} [fields] - the fixed fields
   * @returns {Promise<boolean>} true when the record was written
   */
  async function auditRecord(base, fields = {}) {
    const source = isPlainObject(base) ? base : {}
    const record = { ...source }
    record.ts = now()
    record.event = readString(source.event) ?? null
    record.flowId = fields.flowId ?? source.flowId ?? null
    record.subject = fields.subject ?? source.subject ?? null
    record.step = fields.step ?? null
    record.round = fields.round ?? null
    record.sessionId = fields.sessionId ?? null
    record.verdict = fields.verdict ?? null
    record.failureKind = fields.failureKind ?? null
    record.errorCause = fields.errorCause ?? null
    record.detail = fields.detail ?? null
    record.attachmentPaths = Array.isArray(fields.attachmentPaths) ? fields.attachmentPaths : []
    record.retryTarget = fields.retryTarget ?? null
    record.attempts = fields.attempts ?? null
    return audit.append(record)
  }

  /* ---------------------------------------------------------------------- *
   * Lookups
   * ---------------------------------------------------------------------- */

  /**
   * Resolve the flow spec an event asks for.
   *
   * @param {object} event - the normalized event
   * @returns {{ name: string, spec: object | undefined }} the workflow name and its spec
   */
  function resolveWorkflow(event) {
    const named = readString(event?.workflow)
    const name = named ?? DEFAULT_WORKFLOW
    return { name, spec: specs.get(name) }
  }

  /**
   * Whether a source is switched off.
   *
   * A disabled source must not open flows. When the registry does not
   * expose its bookkeeping, the source is treated as enabled.
   *
   * @param {unknown} sourceId - the source id of the event
   * @returns {boolean} true when the source is known and disabled
   */
  function isSourceDisabled(sourceId) {
    if (!isPlainObject(sources) || typeof sources.listSourceInfo !== 'function') return false
    const id = readString(sourceId)
    if (id === undefined) return false
    try {
      const listed = sources.listSourceInfo()
      if (!Array.isArray(listed)) return false
      for (const entry of listed) {
        if (readString(entry?.id) !== id) continue
        return entry?.enabled === false
      }
    } catch {
      return false
    }
    return false
  }

  /**
   * Read the live flow record.
   *
   * @param {string} flowId - the flow id
   * @returns {object | undefined} the flow record
   */
  function flowRecord(flowId) {
    const flows = store.state?.flows
    if (!isPlainObject(flows)) return undefined
    const record = flows[flowId]
    return isPlainObject(record) ? record : undefined
  }

  /* ---------------------------------------------------------------------- *
   * Waiting / finishing
   * ---------------------------------------------------------------------- */

  /**
   * Record a Delivery: a request for a human to look at a flow.
   *
   * A Delivery is the plugin's only outbound channel to a person. It is
   * written every time a flow moves to `waiting_human`, and two waits for
   * the same subject with the same cause are one Delivery with a larger
   * count: the second wait is a reminder, not a second question.
   *
   * @param {object} options - what the Delivery says
   * @param {string} options.flowId - the flow id
   * @param {object | undefined} options.record - the flow record
   * @param {string | null} [options.step] - the step that waited
   * @param {number | null} [options.round] - the round
   * @param {string | null} [options.errorCause] - why the flow waited
   * @param {string | null} [options.detail] - the human-readable reason
   * @param {number} options.ts - the timestamp
   * @returns {Promise<void>} resolves once the ledger holds the Delivery
   */
  async function writeDelivery(options) {
    const { flowId, record, step = null, round = null, errorCause = null, detail = null, ts } = options
    const subjectId = readString(record?.subject?.id) ?? ''
    const subjectKind = readString(record?.subject?.kind) ?? ''
    await store.update((state) => {
      if (!isPlainObject(state.deliveries)) state.deliveries = {}
      const deliveries = state.deliveries
      // The merge key is the subject and the cause: the same question asked
      // twice is one Delivery.
      const key = `${subjectKind}:${subjectId}:${errorCause ?? 'unknown'}`
      const existing = isPlainObject(deliveries[key]) ? deliveries[key] : undefined
      if (existing !== undefined) {
        existing.count = (Number.isInteger(existing.count) ? existing.count : 1) + 1
        existing.flowId = flowId
        existing.step = step
        existing.round = round
        existing.reason = detail
        existing.updatedAt = ts
        // A repeat wait makes the Delivery unread again: the human has not
        // answered it yet.
        existing.readAt = null
        existing.closedAt = null
        // A Delivery that a retry closed is opened again: the same question
        // is asked a second time, so it is not a closed one any more.
        existing.closedBy = null
        existing.closedAtRound = null
        deliveries[key] = existing
        return
      }
      deliveries[key] = {
        id: key,
        flowId,
        subject: { kind: subjectKind, id: subjectId },
        step,
        round,
        errorCause,
        reason: detail,
        count: 1,
        createdAt: ts,
        updatedAt: ts,
        readAt: null,
        closedAt: null,
      }
    })
  }

  /**
   * Move a flow to `waiting_human` and record why.
   *
   * The flow stops here: no step is dispatched, nothing is retried. A
   * timeout is a Delivery to a human, not an automatic re-run.
   *
   * @param {object} options - what to record
   * @returns {Promise<void>} resolves once the ledger and the trail agree
   */
  async function markWaiting(options) {
    const ts = now()
    const {
      flowId,
      step = null,
      round = null,
      sessionId = null,
      errorCause = null,
      failureKind = null,
      verdict = null,
      detail = null,
    } = options
    await store.update((state) => {
      const record = isPlainObject(state.flows) ? state.flows[flowId] : undefined
      if (!isPlainObject(record)) return
      record.status = 'waiting_human'
      record.errorCause = errorCause
      record.failureKind = failureKind
      record.updatedAt = ts
      record.waitingSince = ts
    })
    const record = flowRecord(flowId)
    await writeDelivery({ flowId, record, step, round, errorCause, detail, ts })
    await auditRecord(
      { event: 'flow.waiting_human' },
      {
        flowId,
        subject: record?.subject ?? null,
        step,
        round,
        sessionId,
        verdict,
        failureKind,
        errorCause,
        detail,
      },
    )
  }

  /**
   * Retire a pending run that never reached a session, and wait for a human.
   *
   * A pending run whose dispatch failed describes a step that never
   * started. Leaving it in `pendingRuns` would let the timeout sweep
   * pick it up later and report it as a timeout, which is a different
   * story. It is marked as failed instead.
   *
   * @param {string} token - the run token
   * @param {string} flowId - the flow id
   * @param {string} step - the step name
   * @param {number | null} round - the round
   * @param {string | null} sessionId - the session, when known
   * @param {string} errorCause - the cause, from the closed vocabulary
   * @param {string} detail - what happened
   * @returns {Promise<void>} resolves once the ledger and the trail agree
   */
  async function failPendingRun(token, flowId, step, round, sessionId, errorCause, detail) {
    await store.update((state) => {
      const run = isPlainObject(state.pendingRuns) ? state.pendingRuns[token] : undefined
      if (isPlainObject(run)) {
        run.errorCause = errorCause
        run.failed = true
      }
    })
    await markWaiting({ flowId, step, round, sessionId, errorCause, detail })
  }

  /**
   * Move a flow to `done`.
   *
   * @param {object} options - what to record
   * @returns {Promise<void>} resolves once the ledger and the trail agree
   */
  async function markDone(options) {
    const ts = now()
    const {
      flowId,
      step = null,
      round = null,
      sessionId = null,
      verdict = null,
      failureKind = null,
      detail = null,
    } = options
    await store.update((state) => {
      const record = isPlainObject(state.flows) ? state.flows[flowId] : undefined
      if (!isPlainObject(record)) return
      record.status = 'done'
      record.updatedAt = ts
      record.finishedAt = ts
    })
    const record = flowRecord(flowId)
    await auditRecord(
      { event: 'flow.done' },
      {
        flowId,
        subject: record?.subject ?? null,
        step,
        round,
        sessionId,
        verdict,
        failureKind,
        errorCause: null,
        detail,
      },
    )
  }

  /* ---------------------------------------------------------------------- *
   * Running a step
   * ---------------------------------------------------------------------- */

  /**
   * Read the body of a step.
   *
   * The body is the prompt file content when the step names one, and the
   * inline prompt otherwise.
   *
   * @param {object | undefined} definition - the step definition
   * @returns {string} the body
   * @throws {Error} when the prompt file cannot be read
   */
  function readStepBody(definition) {
    if (!isPlainObject(definition)) return ''
    const file = readString(definition.resolvedPromptFile)
    if (file !== undefined) return fs.readFileSync(file, 'utf8')
    return typeof definition.prompt === 'string' ? definition.prompt : ''
  }

  /**
   * Resolve the workspace of a step.
   *
   * The step's own `workspace_path` wins; the event's path is the fallback.
   * A `null` workspace path means "use the default workspace", so it falls
   * through to the event's path.
   *
   * @param {object | undefined} definition - the step definition
   * @param {object} flow - the flow record
   * @returns {string | undefined} the absolute workspace path, or undefined when there is no usable one
   */
  function resolveWorkspacePath(definition, flow) {
    const raw = definition?.workspace_path ?? flow?.workspacePath
    const value = readString(raw)
    if (value === undefined) return undefined
    return isAbsolute(value) ? value : undefined
  }

  /**
   * Run one step: mint a token, persist the pending run, dispatch the
   * session, and audit the start.
   *
   * The pending run is written **before** the dispatch, so a session that
   * reports immediately already finds its token in `pendingRuns`.
   *
   * @param {object} options - what to run
   * @returns {Promise<{ started: boolean, runToken?: string, step?: string, title?: string, prompt?: string, errorCause?: string, detail?: string }>} the outcome
   */
  async function startStep(options) {
    const { flow, spec, stepName, reason = null, sessionId = null } = options
    const flowId = flow.id
    const definition = spec.steps?.[stepName]
    const ts = now()

    const workspacePath = resolveWorkspacePath(definition, flow)
    if (workspacePath === undefined) {
      const detail = `step "${stepName}" has no absolute workspace path`
      await markWaiting({
        flowId,
        step: stepName,
        round: flow.round ?? null,
        sessionId,
        errorCause: 'source_error',
        detail,
      })
      return { started: false, errorCause: 'source_error', detail }
    }

    let body
    try {
      body = readStepBody(definition)
    } catch (error) {
      const detail = `step "${stepName}" prompt cannot be read: ${
        error instanceof Error ? error.message : String(error)
      }`
      await markWaiting({
        flowId,
        step: stepName,
        round: flow.round ?? null,
        sessionId,
        errorCause: 'source_error',
        detail,
      })
      return { started: false, errorCause: 'source_error', detail }
    }

    const token = newRunToken()
    const prompt = buildStepPrompt(body, token)
    // The event's readable title names the task; when it is missing, the
    // subject id is still better than an empty fragment.
    const title = buildSessionTitle(flow.title ?? flow.subject?.id ?? flowId, stepName, token)
    const metadata = {
      [SESSION_METADATA_KEY]: {
        flowId,
        subjectId: readString(flow.subject?.id) ?? '',
        stepId: stepName,
        runToken: token,
      },
    }
    const agentPreset =
      readString(definition?.agent_preset) ??
      readString(flow.agentPreset) ??
      DEFAULT_AGENT_PRESET
    const preset = readString(definition?.permission_preset)
    const timeoutMs = timeoutToMs(definition?.timeout) ?? timeoutToMs(DEFAULT_TIMEOUT)

    // The model selection is closed and optional. A step definition that
    // names a model wins over the event's, so an operator can pin one step
    // to a route without touching the event that opened the flow.
    const stepModel = readModel(definition?.model)
    const eventModel = readModel(flow.model)
    const model = stepModel ?? eventModel

    await store.update((state) => {
      if (!isPlainObject(state.pendingRuns)) state.pendingRuns = {}
      state.pendingRuns[token] = {
        flowId,
        step: stepName,
        round: flow.round ?? 1,
        sessionId,
        subjectId: metadata[SESSION_METADATA_KEY].subjectId,
        claimedAt: null,
        startedAt: ts,
        timeoutMs,
      }
      const record = isPlainObject(state.flows) ? state.flows[flowId] : undefined
      if (isPlainObject(record)) {
        record.currentStep = stepName
        record.status = 'running'
        record.updatedAt = ts
        record.errorCause = null
        record.retryTarget = stepRetryTarget(spec, stepName) ?? null
        record.attempts = stepAttempts(spec, stepName) ?? null
      }
    })

    if (!isPlainObject(runtime) || typeof runtime.dispatch !== 'function') {
      const detail = 'no webhook runtime is available to open a session'
      await failPendingRun(token, flowId, stepName, flow.round ?? null, sessionId, 'runner', detail)
      return { started: false, errorCause: 'runner', detail }
    }

    const permissionPreset = stepPermission(ctx, deps.hostPermissionSources, flow, preset, workspacePath, DEFAULT_PERMISSION_PRESET)
    const delivery = {
      kind: EXECUTOR_KIND,
      source: readString(flow.source) ?? EXECUTOR_SOURCE,
      deliveryId: token,
      event: {
        workspacePath,
        title,
        prompt,
        flowId,
        subjectId: metadata[SESSION_METADATA_KEY].subjectId,
        stepId: stepName,
        runToken: token,
        agentPreset,
        permissionPreset,
        ...(model === undefined ? {} : { model }),
      },
      metadata,
      receivedAt: ts,
    }

    try {
      const dispatched = runtime.dispatch(delivery)
      if (dispatched !== null && typeof dispatched === 'object' && typeof dispatched.then === 'function') {
        // A runtime that answers with a promise must not fail the flow
        // silently: the rejection is recorded as a runner error.
        Promise.resolve(dispatched).catch((error) => {
          void failPendingRun(
            token,
            flowId,
            stepName,
            flow.round ?? null,
            sessionId,
            'runner',
            `dispatch rejected: ${error instanceof Error ? error.message : String(error)}`,
          )
        })
      }
    } catch (error) {
      const detail = `dispatch failed: ${error instanceof Error ? error.message : String(error)}`
      await failPendingRun(token, flowId, stepName, flow.round ?? null, sessionId, 'runner', detail)
      return { started: false, errorCause: 'runner', detail }
    }

    const record = flowRecord(flowId)
    await auditRecord(
      { event: 'flow.step_started' },
      {
        flowId,
        subject: record?.subject ?? null,
        step: stepName,
        round: flow.round ?? null,
        sessionId,
        detail: reason,
        retryTarget: stepRetryTarget(spec, stepName) ?? null,
        attempts: stepAttempts(spec, stepName) ?? null,
      },
    )

    return { started: true, runToken: token, step: stepName, title, prompt }
  }

  /* ---------------------------------------------------------------------- *
   * handleEvent
   * ---------------------------------------------------------------------- */

  /**
   * Accept one detection event.
   *
   * The event either merges into a flow that is already running for the
   * same subject, or opens a new flow and runs its entry step. An event
   * that names no known workflow is ignored and audited — it is never a
   * throw: a bad event must not take the route layer down.
   *
   * @param {object} event - the normalized detection event
   * @param {object} [admission] - owner or scheduler context, separate from inbound JSON
   * @returns {Promise<{ status: 'started' | 'merged' | 'ignored', flowId?: string | null, step?: string | null, runToken?: string | null, reason?: string, detail?: string }>} the outcome
   */
  async function handleEvent(event, admission = {}) {
    if (!isPlainObject(event)) {
      await auditRecord({ event: 'event.ignored', ...toAuditRecord({}) }, {
        detail: 'event is not an object',
      })
      logWarn(logger, '[flowboard] ignored an event that is not an object')
      return { status: 'ignored', reason: 'invalid_event', detail: 'event is not an object' }
    }

    // ① Does this event merge into a flow that is already running?
    const merge = shouldMerge(event, store.state)
    if (merge.merge) {
      await auditRecord(
        auditEventDeduplicated(event, { flowId: merge.flowId, reason: merge.reason }),
        {
          flowId: merge.flowId,
          subject: event.subject ?? null,
          detail: `merged into flow ${merge.flowId} (${merge.reason})`,
        },
      )
      return { status: 'merged', flowId: merge.flowId, reason: merge.reason }
    }

    // ② A disabled source opens no flow.
    if (isSourceDisabled(event.source)) {
      const detail = `source "${event.source}" is disabled`
      await auditRecord({ event: 'event.ignored', ...toAuditRecord(event) }, { detail })
      logWarn(logger, `[flowboard] ignored an event from a disabled source: ${event.source}`)
      return { status: 'ignored', reason: 'source_disabled', detail }
    }

    // ③ The workflow must exist.
    const { name: workflowName, spec } = resolveWorkflow(event)
    if (!isPlainObject(spec)) {
      const detail = `unknown workflow "${workflowName}"`
      await auditRecord({ event: 'event.ignored', ...toAuditRecord(event) }, { detail })
      logWarn(logger, `[flowboard] ignored an event for an unknown workflow: ${workflowName}`)
      return { status: 'ignored', reason: 'unknown_workflow', detail }
    }

    // ④ The event is accepted.
    await auditRecord(auditEventReceived(event), { detail: 'event accepted' })

    // ⑤ The flow is opened. Never accept a grant from event fields.
    const hostPermission = permissionForFlow(ctx, deps.hostPermissionSources, event, admission)
    const flowId = newFlowId()
    const ts = now()
    const subject = isPlainObject(event.subject) ? { ...event.subject } : { kind: '', id: '' }
    /** @type {object} */
    const flow = {
      id: flowId,
      subject,
      title: readString(event.title) ?? null,
      dedupeKey: merge.dedupeKey,
      source: readString(event.source) ?? null,
      workflow: spec.name,
      status: 'running',
      currentStep: spec.entry,
      round: 1,
      steps: {},
      workspacePath: readString(event.workspacePath) ?? null,
      agentPreset: readString(event.agentPreset) ?? null,
      permissionPreset: readString(event.permissionPreset) ?? null,
      ...(hostPermission ? { hostPermission } : {}),
      model: readModel(event.model) ?? null,
      errorCause: null,
      failureKind: null,
      attachmentPaths: [],
      retryTarget: null,
      attempts: null,
      createdAt: ts,
      updatedAt: ts,
    }

    await store.update((state) => {
      if (!isPlainObject(state.flows)) state.flows = {}
      if (!isPlainObject(state.dedupe)) state.dedupe = {}
      state.flows[flowId] = flow
      state.dedupe[merge.dedupeKey] = { flowId, subject: subject.id, createdAt: ts }
    })

    await auditRecord(
      { event: 'flow.started' },
      {
        flowId,
        subject,
        step: spec.entry,
        round: flow.round,
        detail: `workflow "${spec.name}"`,
      },
    )

    // ⑥ The entry step runs.
    const plan = planStepEntry(flow, spec, spec.entry)
    if (!plan.ok) {
      const detail = `entry step cannot run: ${plan.reason}`
      await markWaiting({
        flowId,
        step: spec.entry,
        round: flow.round,
        errorCause: plan.errorCause ?? 'source_error',
        detail,
      })
      return {
        status: 'started',
        flowId,
        step: null,
        runToken: null,
        reason: plan.reason,
        detail,
      }
    }

    const outcome = await startStep({ flow, spec, stepName: plan.nextStep, reason: 'entry' })
    if (!outcome.started) {
      return {
        status: 'started',
        flowId,
        step: plan.nextStep,
        runToken: null,
        reason: outcome.errorCause,
        detail: outcome.detail,
      }
    }
    return { status: 'started', flowId, step: outcome.step, runToken: outcome.runToken }
  }

  /* ---------------------------------------------------------------------- *
   * onReceipt
   * ---------------------------------------------------------------------- */

  /**
   * Accept the receipt of one step execution and move the flow on.
   *
   * The receipt is filed under its run token, the step ledger is updated,
   * and the engine decides what happens next. The decision is applied: the
   * next step is dispatched, the flow is finished, or the flow waits for a
   * human.
   *
   * The receipt tool (P1-4) calls this hook without awaiting it, so this
   * function never rejects: an internal failure is logged and answered as
   * `{ ok: false, reason: 'executor_error' }` rather than becoming an
   * unhandled rejection inside the host runtime.
   *
   * @param {object} payload - the receipt binding
   * @param {string} payload.token - the run token
   * @param {string} payload.flowId - the flow id
   * @param {string} payload.step - the step name
   * @param {number} [payload.round] - the round
   * @param {string} [payload.sessionId] - the session that reported
   * @param {object} [payload.receipt] - the structured receipt
   * @returns {Promise<{ ok: boolean, reason?: string, decision?: object, next?: object }>} the outcome
   */
  async function onReceipt(payload) {
    const work = applyReceipt(payload).catch((error) => {
      const detail = error instanceof Error ? error.message : String(error)
      logWarn(logger, `[flowboard] receipt handling failed: ${detail}`)
      return { ok: false, reason: 'executor_error', detail }
    })
    trackReceipt(work)
    return work
  }

  /**
   * File the receipt and apply the engine's decision.
   *
   * @param {object} payload - the receipt binding
   * @returns {Promise<{ ok: boolean, reason?: string, decision?: object, next?: object }>} the outcome
   */
  async function applyReceipt(payload) {
    if (!isPlainObject(payload)) return { ok: false, reason: 'invalid_payload' }
    const token = readString(payload.token)
    if (token === undefined) return { ok: false, reason: 'missing_token' }

    const flowId = readString(payload.flowId)
    const step = readString(payload.step)
    const round = typeof payload.round === 'number' ? payload.round : undefined
    const sessionId = readString(payload.sessionId) ?? null

    const flow = flowRecord(flowId ?? '')
    if (flow === undefined) {
      logWarn(logger, `[flowboard] receipt for an unknown flow: ${flowId}`)
      return { ok: false, reason: 'unknown_flow' }
    }
    if (step === undefined) return { ok: false, reason: 'missing_step' }

    const spec = specs.get(flow.workflow)
    if (!isPlainObject(spec)) {
      await markWaiting({
        flowId,
        step,
        round: round ?? flow.round ?? null,
        sessionId,
        errorCause: 'source_error',
        detail: `workflow "${flow.workflow}" is not loaded`,
      })
      return { ok: false, reason: 'unknown_workflow' }
    }

    // A receipt is applied once. The receipt tool (P1-4) writes the raw
    // receipt into `receipts[token]` before it calls this hook, so the
    // applied marker — not the presence of the entry — is what makes the
    // second report a no-op.
    const filed = isPlainObject(store.state?.receipts) ? store.state.receipts[token] : undefined
    if (isPlainObject(filed) && filed.applied === true) {
      return { ok: false, reason: 'already_reported' }
    }

    const translated = translateReceipt(payload.receipt)
    const ts = now()
    const verdict = translated?.verdict ?? null
    const failureKind = translated?.failureKind ?? null
    const summary = translated?.summary ?? ''
    const attachmentPaths = translated?.attachmentPaths ?? []

    // Step-level retry fields belong to the flow's own definition, not to
    // the receipt. The engine's decision is untouched; this plan only says
    // whether a declared retryTarget may be entered and how much of its
    // attempts budget is left.
    const retry = planStepRetry(flowRecord(flowId) ?? {}, spec, step)

    await store.update((state) => {
      if (!isPlainObject(state.receipts)) state.receipts = {}
      const existing = isPlainObject(state.receipts[token]) ? state.receipts[token] : {}
      const entry = {
        ...existing,
        flowId,
        step,
        round: round ?? flow.round ?? null,
        sessionId,
        verdict,
        failureKind,
        summary,
        failedCases: translated?.failedCases ?? [],
        attachmentPaths,
        retryTarget: retry.ok ? retry.retryTarget : null,
        attempts: retry.ok ? retry.attempts : null,
        applied: true,
        ts,
      }
      // The ledger speaks one spelling; the tool's wire spelling is dropped.
      delete entry.failure_kind
      delete entry.failed_cases
      state.receipts[token] = entry

      const record = isPlainObject(state.flows) ? state.flows[flowId] : undefined
      if (isPlainObject(record)) {
        record.updatedAt = ts
        record.currentStep = step
        record.attachmentPaths = attachmentPaths
        record.retryTarget = retry.ok ? retry.retryTarget : null
        record.attempts = retry.ok ? retry.attempts : null
        if (!isPlainObject(record.steps)) record.steps = {}
        const ledger = isPlainObject(record.steps[step]) ? record.steps[step] : { runs: 0 }
        ledger.runs = (Number.isInteger(ledger.runs) ? ledger.runs : 0) + 1
        ledger.lastVerdict = verdict
        ledger.lastFailureKind = failureKind
        ledger.lastSummary = summary
        ledger.round = round ?? record.round ?? null
        ledger.retryTarget = retry.ok ? retry.retryTarget : null
        ledger.attempts = retry.ok ? retry.attempts : null
        ledger.retryEntries =
          (Number.isInteger(ledger.retryEntries) ? ledger.retryEntries : 0) +
          (retry.ok && retry.retryTarget !== null && step === retry.retryTarget ? 1 : 0)
        record.steps[step] = ledger
      }

      const pending = isPlainObject(state.pendingRuns) ? state.pendingRuns[token] : undefined
      if (isPlainObject(pending)) {
        pending.sessionId = sessionId
        pending.claimedAt = ts
        // Mirroring the receipt onto the pending run keeps the receipt
        // tool's cross-session fence intact and keeps the timeout sweep
        // from looking at a run that already reported.
        pending.receipt = translated === null ? { errorCause: 'report_missing' } : translated
      }
    })

    await auditRecord(
      { event: 'flow.step_reported' },
      {
        flowId,
        subject: flow.subject ?? null,
        step,
        round: round ?? flow.round ?? null,
        sessionId,
        verdict,
        failureKind,
        errorCause: translated === null ? 'report_missing' : null,
        detail: translated === null ? 'no receipt was submitted' : 'receipt filed',
        attachmentPaths,
        retryTarget: retry.ok ? retry.retryTarget : null,
        attempts: retry.ok ? retry.attempts : null,
      },
    )

    const current = flowRecord(flowId)
    let decision = decideNext(
      { ...current, currentStep: step },
      spec,
      translated === null
        ? null
        : {
            verdict: translated.verdict,
            summary: translated.summary,
            failedCases: translated.failedCases,
            failureKind: translated.failureKind,
          },
      now(),
    )

    // A product failure may be sent back to a declared retryTarget instead
    // of re-running the ordinary on_fail branch. This is a *bounded target
    // substitution*, not a new decision kind, reason or error cause: the
    // engine's deterministic decision table stays exactly as it was, and
    // the target is planned from the flow spec before the decision is
    // applied. An undeclared target or a spent attempts budget stops the
    // flow for a human through the existing max_runs_exhausted cause.
    if (decision.kind === 'repair') {
      if (!retry.ok) {
        decision = {
          kind: 'waiting_human',
          nextStep: null,
          reason: retry.reason,
          errorCause: retry.errorCause,
        }
      } else if (retry.retryTarget !== null && retry.retryTarget !== decision.nextStep) {
        const plan = planStepEntry(flowRecord(flowId) ?? current, spec, retry.retryTarget)
        if (!plan.ok) {
          decision = {
            kind: 'waiting_human',
            nextStep: null,
            reason: plan.reason,
            errorCause: plan.errorCause,
          }
        } else if (plan.nextStep === 'done') {
          decision = { kind: 'done', nextStep: null, reason: 'done', errorCause: null }
        } else {
          decision = {
            kind: 'repair',
            nextStep: plan.nextStep,
            reason: 'product_failure',
            errorCause: null,
          }
        }
      }
    }

    if (decision.kind === 'repair' && decision.nextStep !== null && retry.ok && retry.attempts !== null) {
      // The retry budget is a whole-flow counter: entering the target
      // consumes one attempt regardless of the round the retry opens in.
      await store.update((state) => {
        const record = isPlainObject(state.flows) ? state.flows[flowId] : undefined
        if (!isPlainObject(record)) return
        if (!isPlainObject(record.steps)) record.steps = {}
        const ledger = isPlainObject(record.steps[decision.nextStep])
          ? record.steps[decision.nextStep]
          : { runs: 0 }
        ledger.retryEntries = (Number.isInteger(ledger.retryEntries) ? ledger.retryEntries : 0) + 1
        record.steps[decision.nextStep] = ledger
      })
    }

    if (decision.kind === 'advance' || decision.kind === 'repair' || decision.kind === 'skip') {
      const nextStep = decision.nextStep
      if (typeof nextStep !== 'string' || nextStep === '') {
        await markWaiting({
          flowId,
          step,
          round: round ?? flow.round ?? null,
          sessionId,
          errorCause: 'source_error',
          verdict,
          failureKind,
          detail: `decision "${decision.kind}" carries no next step`,
        })
        return { ok: true, decision }
      }

      await auditRecord(
        { event: 'flow.advanced' },
        {
          flowId,
          subject: flow.subject ?? null,
          step: nextStep,
          round: current?.round ?? round ?? null,
          sessionId,
          verdict,
          failureKind,
          attachmentPaths,
          retryTarget: retry.ok ? retry.retryTarget : null,
          attempts: retry.ok ? retry.attempts : null,
          detail: decision.reason,
        },
      )

      const next = await startStep({
        flow: flowRecord(flowId) ?? flow,
        spec,
        stepName: nextStep,
        reason: decision.reason,
      })
      return { ok: true, decision, next }
    }

    if (decision.kind === 'done') {
      await markDone({
        flowId,
        step,
        round: round ?? flow.round ?? null,
        sessionId,
        verdict,
        failureKind,
        detail: decision.reason,
        attachmentPaths,
      })
      return { ok: true, decision }
    }

    await markWaiting({
      flowId,
      step,
      round: round ?? flow.round ?? null,
      sessionId,
      errorCause: decision.errorCause,
      failureKind,
      verdict,
      detail: decision.reason,
      attachmentPaths,
      retryTarget: retry.ok ? retry.retryTarget : null,
      attempts: retry.ok ? retry.attempts : null,
    })
    return { ok: true, decision }
  }

  /* ---------------------------------------------------------------------- *
   * checkTimeouts
   * ---------------------------------------------------------------------- */

  /**
   * Wait until every receipt that was handed to {@link onReceipt} has been
   * applied.
   *
   * The receipt tool calls the hook without awaiting it, so this is the
   * only way a caller can learn that a receipt has been filed and the
   * flow has moved on. A test, a route handler or a shutdown path calls
   * this before it reads the ledger.
   *
   * @returns {Promise<void>} resolves once no receipt is in flight
   */
  async function flushReceipts() {
    await receiptChain
  }

  // The ledger serializes writes, so any preflight read may be stale by the
  // time the write runs. Only the winner can issue an audit or a delivery.
  async function claimWait({token, flowId, step, round, sessionId, cause, ts, startedAt, timeoutMs}) {
    let changed = false
    await store.update(state => {
      const run = state.pendingRuns?.[token]
      const record = state.flows?.[flowId]
      if (!isPlainObject(run) || !isPlainObject(record) || record.status !== 'running' ||
          run.flowId !== flowId || (readString(run.sessionId) ?? null) !== sessionId ||
          (readString(run.step) ?? null) !== step || (run.round ?? record.round ?? null) !== round ||
          (record.currentStep != null && record.currentStep !== step) ||
          (record.round != null && record.round !== round) || run.failed === true ||
          run.superseded === true || run.timedOut === true || run.receipt !== undefined ||
          state.receipts?.[token] !== undefined) return
      if (cause === 'timeout') {
        if (run.startedAt !== startedAt || run.timeoutMs !== timeoutMs || ts - startedAt < timeoutMs) return
        run.timedOut = true
        run.errorCause = cause
      } else {
        run.receipt = { errorCause: cause }
      }
      record.status = 'waiting_human'
      record.errorCause = cause
      record.updatedAt = ts
      record.waitingSince = ts
      changed = true
    })
    return changed
  }

  /**
   * Move every run that overran its step timeout to `waiting_human`.
   *
   * A timeout is never an automatic re-run: the flow waits for a human,
   * with `errorCause: 'timeout'`.
   *
   * @returns {Promise<{ timedOut: object[] }>} the runs that timed out
   */
  async function checkTimeouts() {
    const ts = now()
    const pending = isPlainObject(store.state?.pendingRuns) ? store.state.pendingRuns : {}
    /** @type {object[]} */
    const timedOut = []

    for (const [token, entry] of Object.entries(pending)) {
      if (!isPlainObject(entry)) continue
      if (entry.receipt !== undefined || entry.timedOut === true) continue
      if (entry.failed === true) continue
      // A superseded run belongs to an earlier round: the flow that runs it
      // now has already moved on, and the sweep must not turn the new round
      // back into a wait.
      if (entry.superseded === true) continue
      const startedAt = typeof entry.startedAt === 'number' ? entry.startedAt : undefined
      const timeoutMs = typeof entry.timeoutMs === 'number' ? entry.timeoutMs : undefined
      if (startedAt === undefined || timeoutMs === undefined) continue
      if (ts - startedAt < timeoutMs) continue

      const flowId = readString(entry.flowId)
      const step = readString(entry.step) ?? null
      const flow = flowId === undefined ? undefined : flowRecord(flowId)
      if (flow === undefined) continue
      if (flow.status !== 'running') continue

      if (!await claimWait({
        token, flowId, step, round: entry.round ?? flow.round ?? null,
        sessionId: readString(entry.sessionId) ?? null, cause: 'timeout', ts, startedAt, timeoutMs,
      })) continue

      await auditRecord(
        { event: 'flow.waiting_human' },
        {
          flowId,
          subject: flow.subject ?? null,
          step,
          round: typeof entry.round === 'number' ? entry.round : (flow.round ?? null),
          sessionId: readString(entry.sessionId) ?? null,
          errorCause: 'timeout',
          detail: `step exceeded its timeout of ${timeoutMs}ms`,
        },
      )

      timedOut.push({ flowId, step, token, errorCause: 'timeout' })
    }

    return { timedOut }
  }

  /* ---------------------------------------------------------------------- *
   * abandonFlow
   * ---------------------------------------------------------------------- */

  /**
   * Abandon a flow on purpose.
   *
   * An abandoned flow releases its subject: a new event for the same
   * subject may open a new flow.
   *
   * @param {string} flowId - the flow id
   * @param {{ reason?: string }} [options] - why the flow is abandoned
   * @returns {Promise<{ ok: boolean, reason?: string }>} the outcome
   */
  async function abandonFlow(flowId, options = {}) {
    const id = readString(flowId)
    if (id === undefined) return { ok: false, reason: 'missing_flow_id' }
    const flow = flowRecord(id)
    if (flow === undefined) return { ok: false, reason: 'unknown_flow' }
    const ts = now()
    await store.update((state) => {
      const record = isPlainObject(state.flows) ? state.flows[id] : undefined
      if (!isPlainObject(record)) return
      record.status = 'abandoned'
      record.updatedAt = ts
      record.finishedAt = ts
    })
    await auditRecord(
      { event: 'flow.abandoned' },
      {
        flowId: id,
        subject: flow.subject ?? null,
        step: flow.currentStep ?? null,
        round: flow.round ?? null,
        detail: options.reason ?? null,
      },
    )
    return { ok: true }
  }

  /* ---------------------------------------------------------------------- *
   * retryFlow
   * ---------------------------------------------------------------------- */

  /**
   * Close the Delivery of one subject and cause.
   *
   * A retry answers the question the Delivery asked: the Delivery is closed,
   * but it stays in the ledger so the panel can still show what was asked
   * and how often. The merge key is the subject and the cause, so only the
   * Delivery that asked *this* question is closed.
   *
   * @param {object} options - what to close
   * @param {string} options.flowId - the flow id
   * @param {object} options.record - the flow record
   * @param {string | null} [options.errorCause] - the cause the Delivery asked about
   * @param {number} options.round - the round the retry opens
   * @param {number} options.ts - the timestamp
   * @returns {Promise<string | null>} the id of the Delivery that was closed, or null when there was none
   */
  async function closeDelivery(options) {
    const { flowId, record, errorCause = null, round, ts } = options
    const subjectId = readString(record?.subject?.id) ?? ''
    const subjectKind = readString(record?.subject?.kind) ?? ''
    const key = `${subjectKind}:${subjectId}:${errorCause ?? 'unknown'}`
    /** @type {string | null} */
    let closedId = null
    await store.update((state) => {
      const deliveries = isPlainObject(state.deliveries) ? state.deliveries : {}
      const delivery = isPlainObject(deliveries[key]) ? deliveries[key] : undefined
      if (delivery === undefined) return
      delivery.closedAt = ts
      delivery.closedBy = DELIVERY_CLOSED_BY_RETRY
      delivery.closedAtRound = round
      delivery.flowId = flowId
      delivery.updatedAt = ts
      closedId = readString(delivery.id) ?? key
    })
    return closedId
  }

  /**
   * Whether one flow still has a live pending run.
   *
   * A live run is one that has neither reported, nor failed, nor been
   * superseded, nor timed out: it is a step that may still come back with a
   * receipt. A flow with a live run is busy and may not be retried.
   *
   * @param {string} flowId - the flow id
   * @returns {boolean} true when the flow still has a live pending run
   */
  function hasLivePendingRun(flowId) {
    const pending = isPlainObject(store.state?.pendingRuns) ? store.state.pendingRuns : {}
    for (const entry of Object.values(pending)) {
      if (!isPlainObject(entry)) continue
      if (readString(entry.flowId) !== flowId) continue
      if (entry.receipt !== undefined) continue
      if (entry.failed === true) continue
      if (entry.timedOut === true) continue
      if (entry.superseded === true) continue
      return true
    }
    return false
  }

  /**
   * Retry the step a flow is waiting on.
   *
   * Only a flow that waits for a human may be retried, and only the step it
   * stopped at is run again — the steps that already passed are not run a
   * second time. The retry opens a **new round**: the round is the anchor of
   * the step budget, so a new round gives the step a full budget again while
   * the ledger of the earlier round stays readable.
   *
   * Three fences guard the retry:
   *
   *  1. The flow must be `waiting_human`. A running flow is busy, and a
   *     finished or abandoned flow is not retryable.
   *  2. The flow must have no live pending run. A step that may still report
   *     is still busy.
   *  3. One retry at a time per flow. A second click finds the flow running
   *     again and is refused with `flow_busy`.
   *
   * The old pending run is marked `superseded` before the new one is
   * dispatched: the timeout sweep skips a superseded run, so it can never
   * turn the new round back into a wait. The old session is **not** closed —
   * it is the evidence of what happened before.
   *
   * @param {string} flowId - the flow id
   * @param {{ reason?: string }} [options] - why the flow is retried
   * @returns {Promise<{
   *   ok: boolean,
   *   code?: string,
   *   flowId?: string,
   *   step?: string,
   *   round?: number,
   *   runToken?: string,
   *   sessionId?: string | null,
   *   detail?: string,
   * }>} the outcome
   */
  async function retryFlow(flowId, options = {}) {
    const id = readString(flowId)
    if (id === undefined) {
      return { ok: false, code: RETRY_CODES.UNKNOWN_FLOW, detail: 'the flow id is missing' }
    }

    // One retry at a time per flow. The guard is taken before the flow is
    // read, so two retries that arrive at the same moment cannot both see
    // the flow waiting: the second one is refused while the first is still
    // in flight.
    if (retryingFlows.has(id)) {
      return {
        ok: false,
        code: RETRY_CODES.FLOW_BUSY,
        flowId: id,
        detail: `a retry of flow "${id}" is already in flight`,
      }
    }

    const flow = flowRecord(id)
    if (flow === undefined) {
      return { ok: false, code: RETRY_CODES.UNKNOWN_FLOW, detail: `no flow carries the id "${id}"` }
    }

    const status = readString(flow.status)
    if (status !== 'waiting_human') {
      if (status === 'running') {
        return {
          ok: false,
          code: RETRY_CODES.FLOW_BUSY,
          flowId: id,
          detail: `flow "${id}" is still running`,
        }
      }
      return {
        ok: false,
        code: RETRY_CODES.FLOW_NOT_RETRYABLE,
        flowId: id,
        detail: `flow "${id}" is ${status ?? 'in an unknown state'} and cannot be retried`,
      }
    }

    if (hasLivePendingRun(id)) {
      return {
        ok: false,
        code: RETRY_CODES.FLOW_BUSY,
        flowId: id,
        detail: `flow "${id}" still has a live run`,
      }
    }

    const spec = specs.get(flow.workflow)
    if (!isPlainObject(spec)) {
      return {
        ok: false,
        code: RETRY_CODES.FLOW_NOT_RETRYABLE,
        flowId: id,
        detail: `workflow "${flow.workflow}" is not loaded`,
      }
    }

    // The retry runs the step the flow stopped at — and only that step. A
    // step that declares `retryTarget` may instead ask the human-facing
    // retry to go back to that named step; an undeclared target or a spent
    // attempts budget is not guessed around.
    const stoppedAt = readString(flow.currentStep)
    if (stoppedAt === undefined) {
      return {
        ok: false,
        code: RETRY_CODES.FLOW_NOT_RETRYABLE,
        flowId: id,
        detail: `flow "${id}" carries no current step`,
      }
    }
    const retryPlan = planStepRetry(flow, spec, stoppedAt)
    if (!retryPlan.ok) {
      return {
        ok: false,
        code: RETRY_CODES.FLOW_NOT_RETRYABLE,
        flowId: id,
        detail: `flow "${id}" cannot be retried: ${retryPlan.reason}`,
      }
    }
    const step = retryPlan.retryTarget ?? stoppedAt
    if (step === 'done') {
      return {
        ok: false,
        code: RETRY_CODES.FLOW_NOT_RETRYABLE,
        flowId: id,
        detail: `flow "${id}" names a terminal retry target`,
      }
    }

    const previousErrorCause = readString(flow.errorCause) ?? null
    const previousRound = typeof flow.round === 'number' ? flow.round : 1
    const nextRound = previousRound + 1
    const ts = now()

    retryingFlows.add(id)
    try {
      return await runRetry({
        id,
        flow,
        spec,
        step,
        previousErrorCause,
        previousRound,
        nextRound,
        ts,
        reason: options.reason ?? null,
        stoppedAt,
        retryTarget: retryPlan.retryTarget,
        attempts: retryPlan.attempts,
      })
    } finally {
      retryingFlows.delete(id)
    }
  }

  /**
   * Run one accepted retry.
   *
   * The caller has already taken the in-flight guard and checked every
   * fence; this function owns the transaction itself.
   *
   * @param {object} options - the accepted retry
   * @returns {Promise<object>} the outcome
   */
  async function runRetry(options) {
    const {
      id, flow, spec, step, previousErrorCause, previousRound, nextRound, ts, reason,
      stoppedAt, retryTarget, attempts,
    } = options

    // ① The old run is superseded, and the Delivery of this question is
    //    closed. Both happen before the new run is dispatched, so a sweep
    //    that runs in between never sees a live old run.
    const previousDeliveryId = await closeDelivery({
      flowId: id,
      record: flow,
      errorCause: previousErrorCause,
      round: nextRound,
      ts,
    })

    await store.update((state) => {
      const pending = isPlainObject(state.pendingRuns) ? state.pendingRuns : {}
      for (const entry of Object.values(pending)) {
        if (!isPlainObject(entry)) continue
        if (readString(entry.flowId) !== id) continue
        entry.superseded = true
        entry.supersededAt = ts
        entry.supersededAtRound = nextRound
      }
      const record = isPlainObject(state.flows) ? state.flows[id] : undefined
      if (isPlainObject(record)) {
        // The new round gives the step a full budget again: the budget is
        // anchored to the round, and the ledger of the earlier round stays.
        record.round = nextRound
        record.status = 'running'
        record.errorCause = null
        record.updatedAt = ts
        record.waitingSince = null
        if (retryTarget !== null && attempts !== null) {
          if (!isPlainObject(record.steps)) record.steps = {}
          const ledger = isPlainObject(record.steps[step]) ? record.steps[step] : { runs: 0 }
          ledger.retryEntries = (Number.isInteger(ledger.retryEntries) ? ledger.retryEntries : 0) + 1
          record.steps[step] = ledger
        }
      }
    })

    // ② The audit line goes out before the step runs, so the trail records
    //    the retry even when the dispatch fails.
    await auditRecord(
      {
        event: 'flow.retried',
        previousErrorCause,
        previousDeliveryId,
        previousRound,
        reason,
        stoppedAt,
        retryTarget,
        attempts,
      },
      {
        flowId: id,
        subject: flow.subject ?? null,
        step,
        round: nextRound,
        errorCause: previousErrorCause,
        detail: reason,
        retryTarget,
        attempts,
      },
    )

    // ③ The step runs again, in the new round.
    const outcome = await startStep({
      flow: flowRecord(id) ?? flow,
      spec,
      stepName: step,
      reason: 'retry',
    })
    if (!outcome.started) {
      return {
        ok: false,
        code: RETRY_CODES.RETRY_FAILED,
        flowId: id,
        step,
        round: nextRound,
        detail: outcome.detail,
      }
    }

    return {
      ok: true,
      flowId: id,
      step: outcome.step,
      round: nextRound,
      runToken: outcome.runToken,
      sessionId: null,
    }
  }

  /* ---------------------------------------------------------------------- *
   * Session binding and the missing-receipt detection
   * ---------------------------------------------------------------------- */

  /**
   * Bind a run token to the session that carries it in its title.
   *
   * The title ends in `· <runToken>`, and the token is unique per run. The
   * title is therefore a fact about exactly one run, and a session whose
   * title carries a token *is* the session that runs that step. This binding
   * does not depend on the prompt being admitted, on the model answering,
   * or on the early listener having run.
   *
   * The stable ids the panel and the ledger need live in `pendingRuns` and
   * in the delivery metadata, so a readable title never has to carry them.
   *
   * @param {unknown} title - the session title
   * @param {unknown} sessionId - the session that carries the title
   * @returns {Promise<{ token: string, sessionId: string } | null>} the binding, or null when the title carries no token
   */
  async function bindFromTitle(title, sessionId) {
    const text = readString(title)
    const owner = readString(sessionId)
    if (text === undefined || owner === undefined) return null
    const matched = RUN_TOKEN_IN_TITLE.exec(text)
    if (matched === null) return null
    const token = matched[1]
    const pending = isPlainObject(store.state?.pendingRuns) ? store.state.pendingRuns[token] : undefined
    if (!isPlainObject(pending)) return null
    // A run already claimed by another session is left alone: the receipt
    // tool's own fence decides that case.
    if (typeof pending.sessionId === 'string' && pending.sessionId !== owner) return null
    if (pending.sessionId === owner) return { token, sessionId: owner }
    await store.update((state) => {
      const run = isPlainObject(state.pendingRuns) ? state.pendingRuns[token] : undefined
      if (!isPlainObject(run)) return
      if (typeof run.sessionId === 'string' && run.sessionId !== owner) return
      run.sessionId = owner
    })
    return { token, sessionId: owner }
  }

  /**
   * Notice that a step's turn ended without a receipt.
   *
   * A step that ran and said nothing conclusive is a `report_missing`: the
   * flow waits for a human instead of moving on. The detection is
   * deliberately narrow: only a turn that ended `completed`, `error`, or
   * `max-tokens` is a conclusion of "no receipt". A `blocked` turn is not
   * — the timeout sweep is the backstop for a step that never finished.
   *
   * @param {unknown} sessionId - the session whose turn ended
   * @param {unknown} reason - the turn's end reason
   * @returns {Promise<{ ok: boolean, reason?: string, flowId?: string }>} the outcome
   */
  async function detectMissingReceipt(sessionId, reason) {
    const owner = readString(sessionId)
    if (owner === undefined) return { ok: false, reason: 'missing_session_id' }
    const kind = isPlainObject(reason) ? readString(reason.kind) : undefined
    if (kind !== 'completed' && kind !== 'error' && kind !== 'max-tokens') {
      return { ok: false, reason: 'not_a_conclusion' }
    }
    const pending = isPlainObject(store.state?.pendingRuns) ? store.state.pendingRuns : {}
    for (const [token, entry] of Object.entries(pending)) {
      if (!isPlainObject(entry)) continue
      if (readString(entry.sessionId) !== owner) continue
      if (entry.receipt !== undefined) continue
      if (entry.failed === true) continue
      // A superseded run belongs to an earlier round: its session may still
      // end, but the flow has moved on and must not be turned back into a
      // wait by it.
      if (entry.superseded === true) continue
      const flowId = readString(entry.flowId)
      if (flowId === undefined) continue
      const flow = flowRecord(flowId)
      if (flow === undefined || flow.status !== 'running') continue
      const step = readString(entry.step) ?? null
      const round = typeof entry.round === 'number' ? entry.round : (flow.round ?? null)
      if (!await claimWait({
        token, flowId, step, round, sessionId: owner, cause: 'report_missing', ts: now(),
      })) continue

      await auditRecord(
        { event: 'flow.waiting_human' },
        {
          flowId,
          subject: flow.subject ?? null,
          step,
          round,
          sessionId: owner,
          errorCause: 'report_missing',
          detail: 'the step ended without a receipt',
        },
      )
      await writeDelivery({
        flowId,
        record: flowRecord(flowId) ?? flow,
        step,
        round,
        errorCause: 'report_missing',
        detail: 'the step ended without a receipt',
        ts: now(),
      })
      return { ok: true, flowId }
    }
    return { ok: false, reason: 'no_pending_run' }
  }

  /* ---------------------------------------------------------------------- *
   * Read-only views
   * ---------------------------------------------------------------------- */

  /**
   * The loaded flow specs, keyed by flow name.
   *
   * @returns {Map<string, object>} the specs
   */
  function getFlows() {
    return specs
  }

  /**
   * The flow records the ledger holds.
   *
   * @returns {object[]} the flow records
   */
  function getFlowRecords() {
    const flows = store.state?.flows
    if (!isPlainObject(flows)) return []
    return Object.values(flows).filter(isPlainObject)
  }

  /**
   * The Deliveries the ledger holds.
   *
   * @returns {object[]} the Deliveries, newest first
   */
  function getDeliveries() {
    const deliveries = store.state?.deliveries
    if (!isPlainObject(deliveries)) return []
    return Object.values(deliveries)
      .filter(isPlainObject)
      .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
  }

  return {
    handleEvent,
    onReceipt,
    flushReceipts,
    checkTimeouts,
    abandonFlow,
    retryFlow,
    bindFromTitle,
    detectMissingReceipt,
    getDeliveries,
    getFlows,
    getFlowRecords,
  }
}
