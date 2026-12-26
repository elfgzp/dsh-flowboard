/**
 * The receipt contract and the `flowboard_report` tool.
 *
 * A *Receipt* is the structured result of one step execution. The model
 * submits it through this tool; the core reads its fields to decide what
 * happens next. Natural language is not a receipt: nothing here reads the
 * model's prose, and nothing here asks the model a second time.
 *
 * The tool binds itself to the running step through a *run token*. The core
 * mints the token, records it in `pendingRuns[token]`, and appends the marker
 * line `flowboard-run: <token>` to the tail of the step prompt. The tool
 * reads that marker back out of the prompt it is running under — it does not
 * accept a flow id or a step name as an argument, so a caller can only ever
 * report on the step it is actually executing.
 *
 * @module dsh-flowboard/src/lib/receipt
 */

import { parseRunToken } from './bindings.js'

/** The tool name the model calls. */
export const REPORT_TOOL_NAME = 'flowboard_report'

/** The token prefix the core mints run tokens with. */
export const RUN_TOKEN_PREFIX = 'fb-'

/* -------------------------------------------------------------------------- *
 * Attachment bounds
 *
 * A receipt may carry evidence paths, but the core never opens them: the
 * paths are opaque strings on their way into `state.json` / `audit.jsonl`.
 * They are therefore bounded like any other free-text field, and refused
 * when they look like a traversal attempt or a credential container.
 * -------------------------------------------------------------------------- */

/** Largest number of attachment paths one receipt may carry. */
export const MAX_ATTACHMENT_PATHS = 16

/** Largest length of one attachment path, in characters. */
export const MAX_ATTACHMENT_PATH_LENGTH = 512

/**
 * Path fragments that look like a credential container rather than evidence.
 *
 * These are *shapes*, not names of any particular system: a path that points
 * into a credentials directory, names a token/key/secret file, or carries a
 * query string is not an evidence artifact.
 */
const CREDENTIAL_PATH_PATTERNS = Object.freeze([
  /(^|[\\/])\.(ssh|aws|config[\\/]gcloud|kube|gnupg)([\\/]|$)/i,
  /(^|[\\/])(credentials|secrets?|tokens?|private[_-]?keys?|keystore|keychain|keyring)([\\/]|$)/i,
  /(^|[\\/])(id_rsa|id_ed25519|id_ecdsa|\.?(env|npmrc|pypirc|netrc|htpasswd))([\w.-]*)([\\/]|$)/i,
  /(^|[\\/])[^\\/]*\.(pem|p12|pfx|key|keystore|jks)([\\/]|$)/i,
  /(^|[\\/])(credentials\.json|service[_-]?account[^\\/]*\.json)([\\/]|$)/i,
  /(^|[\\/])[^\\/]*(access[_-]?token|api[_-]?key|secret[_-]?key|client[_-]?secret|private[_-]?key)[^\\/]*$/i,
  /(^|[\\/])[^\\/]*(token|secret|credential)[^\\/]*\.(json|yaml|yml|toml|ini|conf|txt|log|env)([\\/]|$)/i,
  /[?#]/,
])

/**
 * Validate the attachment path list of a receipt.
 *
 * The list is bounded in count and in per-entry length. Each entry must be
 * either an absolute POSIX/Windows path or a repository-relative path; a
 * `..` segment, an empty segment, a NUL/control character, a URL-like
 * scheme or query, and a credential-looking shape are refused. A passed
 * verdict is required before the paths are accepted — evidence belongs to a
 * concluded step, not to a failed one.
 *
 * @param {unknown} value - the candidate value
 * @param {string} verdict - the receipt's verdict
 * @returns {{ ok: true, paths?: string[] } | { ok: false, reason: string }} the outcome
 */
export function validateAttachmentPaths(value, verdict = 'passed') {
  if (value === undefined) return { ok: true }
  if (!Array.isArray(value)) {
    return { ok: false, reason: 'attachmentPaths must be an array of path strings.' }
  }
  if (value.length > MAX_ATTACHMENT_PATHS) {
    return {
      ok: false,
      reason: `attachmentPaths may carry at most ${MAX_ATTACHMENT_PATHS} entries.`,
    }
  }
  if (verdict !== 'passed') {
    return { ok: false, reason: 'attachmentPaths belongs to a passed receipt only.' }
  }

  /** @type {string[]} */
  const paths = []
  for (const entry of value) {
    if (typeof entry !== 'string') {
      return { ok: false, reason: 'attachmentPaths must contain only path strings.' }
    }
    const candidate = entry.trim()
    if (candidate === '' || candidate.length > MAX_ATTACHMENT_PATH_LENGTH) {
      return {
        ok: false,
        reason: `each attachment path must be 1..${MAX_ATTACHMENT_PATH_LENGTH} characters.`,
      }
    }
    if (/[\u0000-\u001f\u007f]/.test(candidate)) {
      return { ok: false, reason: 'an attachment path contains a control character.' }
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) || /[?#]/.test(candidate)) {
      return { ok: false, reason: 'an attachment path must not be a URL or carry a query.' }
    }
    if (/\/\/|\\\\/.test(candidate.slice(candidate.startsWith('/') || candidate.startsWith('\\') ? 1 : 0))) {
      return { ok: false, reason: 'an attachment path carries an empty segment.' }
    }
    const rawParts = candidate.split(/[\\/]+/)
    const segments = rawParts.filter((segment) => segment !== '')
    const emptyParts = rawParts.length - segments.length
    const leading = segments.length > 0 && (candidate.startsWith('/') || candidate.startsWith('\\') || /^[a-zA-Z]:/.test(candidate)) ? 1 : 0
    const trailing = candidate.endsWith('/') || candidate.endsWith('\\') ? 1 : 0
    if (emptyParts > leading + trailing) {
      return { ok: false, reason: 'an attachment path carries an empty segment.' }
    }
    if (segments.includes('..')) {
      return { ok: false, reason: 'an attachment path must not contain a ".." segment.' }
    }
    for (const pattern of CREDENTIAL_PATH_PATTERNS) {
      if (pattern.test(candidate)) {
        return { ok: false, reason: 'an attachment path looks like a credential container.' }
      }
    }
    paths.push(candidate)
  }
  return { ok: true, paths }
}

/**
 * Error codes this tool returns.
 *
 * Every one of them is a *contract* outcome, not a crash: the tool answers
 * with `{ ok: false, code }` and the model may correct its call.
 */
export const RECEIPT_CODES = {
  /** No run token in the prompt: this session is not running a flowboard step. */
  UNBOUND_SESSION: 'flowboard/unbound-session',
  /** The token is already claimed: this run already produced its receipt. */
  RUN_CLAIMED: 'flowboard/run-claimed',
  /** The receipt does not satisfy the contract. */
  INVALID_RECEIPT: 'flowboard/invalid-receipt',
}

/** The verdicts a receipt may carry. */
export const VERDICTS = ['passed', 'failed']

/** The failure attributions a receipt may carry. */
export const FAILURE_KINDS = ['product', 'test', 'environment', 'unknown']

/**
 * The tool's parameter schema.
 *
 * `additionalProperties: false` keeps `flow_id` and `step` out: the tool
 * reports on the step it runs under, never on a step the caller names.
 */
export const REPORT_PARAMETERS = {
  type: 'object',
  properties: {
    verdict: {
      type: 'string',
      enum: ['passed', 'failed'],
    },
    failure_kind: {
      type: 'string',
      enum: ['product', 'test', 'environment', 'unknown'],
    },
    summary: {
      type: 'string',
    },
    failed_cases: {
      type: 'array',
      items: { type: 'string' },
    },
    ref: {
      type: 'string',
    },
    attachmentPaths: {
      type: 'array',
      items: { type: 'string' },
      maxItems: 16,
    },
  },
  required: ['verdict', 'summary'],
  additionalProperties: false,
}

/**
 * The tool's output schema.
 *
 * The result is open (`additionalProperties: true`) because the failure codes
 * carry their own fields and one shape does not fit both outcomes.
 */
export const REPORT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
}

/**
 * The model-facing description of the tool.
 */
export const REPORT_DESCRIPTION =
  'Report the structured receipt for the step you are currently executing. ' +
  'Call it exactly once, when the step is done. verdict is "passed" or "failed"; ' +
  'failure_kind ("product", "test", "environment", or "unknown") is required only for ' +
  'a failed verdict; summary is a short factual account; failed_cases lists the ' +
  'identifiers of the cases that failed. A passed verdict may carry ' +
  'attachmentPaths, a bounded list of evidence paths (absolute or repository-relative, ' +
  'no ".." segments, no credential-like paths). The receipt is bound to this step ' +
  'automatically — do not pass a flow or step id.'

/**
 * Render one receipt result as the text the model sees.
 *
 * @param {unknown} _args - the tool arguments (unused)
 * @param {unknown} value - the tool result
 * @returns {Array<{ type: 'text', text: string }>} the rendered content blocks
 */
export function renderReceipt(_args, value) {
  if (value === null || typeof value !== 'object') {
    return [{ type: 'text', text: 'Receipt recorded.' }]
  }
  const result = /** @type {Record<string, unknown>} */ (value)
  if (result.ok !== true) {
    const code = typeof result.code === 'string' ? result.code : 'flowboard/unknown'
    const reason = typeof result.reason === 'string' ? result.reason : ''
    return [{ type: 'text', text: `Receipt rejected (${code}).${reason === '' ? '' : ` ${reason}`}` }]
  }
  const flowId = typeof result.flowId === 'string' ? result.flowId : ''
  const step = typeof result.step === 'string' ? result.step : ''
  const round = typeof result.round === 'number' ? result.round : 0
  const verdict = typeof result.verdict === 'string' ? result.verdict : ''
  return [{ type: 'text', text: `Receipt recorded for ${flowId} / ${step} / round ${round} (${verdict}).` }]
}

/**
 * Read a plain string field.
 *
 * @param {unknown} value - the candidate value
 * @returns {string | undefined} the trimmed string, or `undefined`
 */
function readString(value) {
  if (typeof value !== 'string') return undefined
  return value
}

/**
 * Read the failed-case list.
 *
 * @param {unknown} value - the candidate value
 * @returns {string[]} the case identifiers
 */
function readFailedCases(value) {
  if (!Array.isArray(value)) return []
  const cases = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    cases.push(entry)
  }
  return cases
}

/**
 * The parameter names the contract admits.
 *
 * `additionalProperties: false` states the contract to the model, but the
 * host does not enforce it at dispatch time — a live probe on DSH 0.3.0-rc.2
 * showed `flow_id` and `step` reaching `execute` unfiltered. The tool
 * therefore rejects them itself rather than trusting the schema.
 */
const ADMITTED_PARAMETERS = new Set([
  'verdict',
  'failure_kind',
  'summary',
  'failed_cases',
  'ref',
  'attachmentPaths',
])

/**
 * Validate one receipt against the contract.
 *
 * Three rules bite here. A receipt that names a flow or a step is refused:
 * the receipt is bound to the step the tool runs under, and a caller must not
 * be able to redirect it. A receipt that says "passed" cannot also list
 * failed cases — that is a contradictory receipt, not a failed one. A receipt
 * that says "failed" without naming a failure kind is *not* rejected: it is
 * recorded as `unknown`, because an unattributed failure is still a failure
 * and must not be turned into a refusal.
 *
 * @param {Record<string, unknown>} input - the tool arguments
 * @returns {{ ok: true, receipt: Record<string, unknown> } | { ok: false, reason: string }} the validation outcome
 */
export function validateReceipt(input) {
  for (const key of Object.keys(input)) {
    if (!ADMITTED_PARAMETERS.has(key)) {
      return {
        ok: false,
        reason: `"${key}" is not a receipt field; a receipt is bound to the step it runs under.`,
      }
    }
  }

  const verdict = readString(input.verdict)
  if (verdict !== 'passed' && verdict !== 'failed') {
    return { ok: false, reason: 'verdict must be "passed" or "failed".' }
  }

  const summary = readString(input.summary)
  if (summary === undefined || summary.trim() === '') {
    return { ok: false, reason: 'summary must be a non-empty string.' }
  }

  const failedCases = readFailedCases(input.failed_cases)

  if (verdict === 'passed' && failedCases.length > 0) {
    return {
      ok: false,
      reason: 'a passed receipt cannot list failed cases; report verdict "failed" instead.',
    }
  }

  const attachment = validateAttachmentPaths(input.attachmentPaths, verdict)
  if (!attachment.ok) return { ok: false, reason: attachment.reason }

  let failureKind
  if (verdict === 'failed') {
    const given = readString(input.failure_kind)
    failureKind =
      given === 'product' ||
      given === 'test' ||
      given === 'environment' ||
      given === 'unknown'
        ? given
        : 'unknown'
  }

  const receipt = {
    verdict,
    summary,
    failed_cases: failedCases,
  }
  if (failureKind !== undefined) receipt.failure_kind = failureKind
  const ref = readString(input.ref)
  if (ref !== undefined) receipt.ref = ref
  if (attachment.paths !== undefined && attachment.paths.length > 0) {
    receipt.attachmentPaths = attachment.paths
  }
  return { ok: true, receipt }
}

/**
 * Build the failure answer of the tool.
 *
 * @param {string} code - one of {@link RECEIPT_CODES}
 * @param {string} reason - a short human-readable explanation
 * @returns {{ ok: false, code: string, reason: string }} the failure result
 */
function reject(code, reason) {
  return { ok: false, code, reason }
}

/**
 * Build the tool definition.
 *
 * @param {object} deps - the live dependencies of the tool
 * @param {() => Record<string, unknown>} deps.getPendingRuns - reads the live `pendingRuns` map
 * @param {() => Record<string, unknown>} [deps.getReceipts] - reads the live `receipts` map
 * @param {(receipt: Record<string, unknown>) => void} [deps.onReceipt] - called with the recorded receipt and its binding
 * @returns {import('@deepseek-ai/dsh-tools').ToolDefinition} the tool definition
 */
export function createReportTool(deps) {
  const { getPendingRuns, getReceipts, onReceipt } = deps

  return {
    name: REPORT_TOOL_NAME,
    description: REPORT_DESCRIPTION,
    parameters: REPORT_PARAMETERS,
    output: {
      schema: REPORT_OUTPUT_SCHEMA,
      render: renderReceipt,
    },
    /**
     * Record the receipt for the step this execution runs under.
     *
     * @param {unknown} rawArgs - the model-supplied arguments
     * @param {import('@deepseek-ai/dsh-tools').ToolRunContext} execution - the tool execution context
     * @returns {Promise<Record<string, unknown>>} the receipt outcome
     */
    async execute(rawArgs, execution) {
      const input =
        rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? /** @type {Record<string, unknown>} */ (rawArgs)
          : {}

      const validation = validateReceipt(input)
      if (!validation.ok) {
        return reject(RECEIPT_CODES.INVALID_RECEIPT, validation.reason)
      }

      const agent = execution.agent
      const session = agent === undefined ? undefined : agent.session
      if (session === undefined) {
        return reject(RECEIPT_CODES.UNBOUND_SESSION, 'this tool needs a session-bound execution.')
      }

      const messages = session.deriveMessages()
      const token = parseRunToken(messages)
      if (token === null) {
        return reject(
          RECEIPT_CODES.UNBOUND_SESSION,
          'no flowboard run token is present in this step prompt.',
        )
      }

      const pendingRuns = getPendingRuns()
      const pending =
        pendingRuns === null || typeof pendingRuns !== 'object'
          ? undefined
          : pendingRuns[token]
      if (pending === null || typeof pending !== 'object') {
        return reject(
          RECEIPT_CODES.UNBOUND_SESSION,
          `run token "${token}" is not a known pending run.`,
        )
      }

      const sessionId = session.id
      const receipts = typeof getReceipts === 'function' ? getReceipts() : undefined
      const claimedBy = readString(pending.sessionId)
      if (claimedBy !== undefined && claimedBy !== sessionId) {
        return reject(
          RECEIPT_CODES.RUN_CLAIMED,
          `run token "${token}" was already claimed by another session.`,
        )
      }
      const alreadyRecorded =
        pending.receipt !== undefined ||
        (receipts !== null &&
          typeof receipts === 'object' &&
          receipts[token] !== undefined)
      if (alreadyRecorded) {
        return reject(
          RECEIPT_CODES.RUN_CLAIMED,
          `run token "${token}" already recorded its receipt.`,
        )
      }

      pending.sessionId = sessionId
      pending.receipt = validation.receipt
      if (receipts !== null && typeof receipts === 'object') {
        receipts[token] = validation.receipt
      }

      const flowId = readString(pending.flowId)
      const step = readString(pending.step)
      const round = typeof pending.round === 'number' ? pending.round : 0

      if (typeof onReceipt === 'function') {
        onReceipt({
          token,
          flowId,
          step,
          round,
          sessionId,
          receipt: validation.receipt,
        })
      }

      // The host snapshots a tool result as lossless JSON, and an `undefined`
      // property makes the whole snapshot fail. Only the fields that exist are
      // therefore returned.
      const result = {
        ok: true,
        flowId,
        step,
        round,
        verdict: validation.receipt.verdict,
      }
      if (validation.receipt.failure_kind !== undefined) {
        result.failure_kind = validation.receipt.failure_kind
      }
      if (validation.receipt.attachmentPaths !== undefined) {
        result.attachmentPaths = validation.receipt.attachmentPaths
      }
      return result
    },
  }
}
