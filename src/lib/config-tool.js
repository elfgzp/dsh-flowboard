/**
 * dsh-flowboard — the conversational configuration tool (P7 C2).
 *
 * The user's ask, verbatim: create flows and sources by talking to the AI
 * rather than clicking a form. An **agent tool** is the right seam: an agent
 * cannot carry the host authentication cookie that `/flowboard/api/*`
 * requires (`auth: 'required'` + `connection.admit()`), and hand-writing
 * `sources.json` does not take effect because the scheduler has no file
 * watcher — it only reconciles on an explicit `refresh()`.
 *
 * So this module registers exactly one tool, `flowboard_config`, with an
 * `action` enum. It runs **inside the host process** and calls the same
 * validators, stores and refresh hooks the panel uses:
 *
 * | Concern | Same code as the panel |
 * | --- | --- |
 * | source definition | `validateSourceDef` |
 * | source storage + hot apply | `notifyingSourcesConfig.update()` → `scheduler.refresh()` |
 * | workflow override | `applyFlowOverride` |
 * | complete user flow | `validateFlowSpec` + `createFlowSpecStore` |
 * | effective definitions | `reloadFlows()` (the assembly's own hook) |
 * | views and redaction | the helpers exported by `routes.js` |
 *
 * Three gates shape the tool:
 *
 *  1. **A step session may not configure anything.** A session whose derived
 *     messages carry `flowboard-run: <token>` is running a flow step; a
 *     receipt-owning agent must not also be able to change what runs. Every
 *     write is refused with `flowboard/step-session`.
 *  2. **Destructive actions need a fresh look and an explicit `confirm`.**
 *     `remove_source` and `delete_workflow` require `confirm: true` *and* a
 *     preceding `list_sources` / `list_workflows` in the same session.
 *  3. **No literal credentials.** Definitions are handed straight to
 *     `validateSourceDef`, which refuses credential-shaped literals; this
 *     tool never unwraps, defaults or rewrites a definition around that
 *     check. Responses are built by the panel's redacting views.
 *
 * The answer is always the same envelope as the panel API:
 *
 * ```json
 * { "ok": true,  "data": … }
 * { "ok": false, "error": { "code": "…", "message": "…" } }
 * ```
 *
 * Every list is bounded, no step prompt body is ever returned, and no
 * credential value can reach the answer (`scrubSecretValues` is applied to
 * the whole envelope as a last fence). The answer is also round-tripped
 * through JSON at the tool boundary: the host snapshots a tool result as
 * lossless JSON and rejects an own enumerable `undefined` property, which an
 * adapter normalizer may leave on a redacted source definition.
 *
 * Zero dependencies, zero HTTP endpoints, zero new imports from the host.
 *
 * @module dsh-flowboard/src/lib/config-tool
 */

import { parseRunToken } from './bindings.js'
import {
  OVERRIDE_FIELDS,
  applyFlowOverride,
  createFlowOverrideStore,
  createFlowSpecStore,
  defaultUserFlowsDir,
  validateFlowSpec,
  FLOW_NAME_PATTERN,
} from './flows.js'
import {
  FS_WATCH_KIND,
  HTTP_POLL_KIND,
  SourcesConfigError,
  createSourcesConfigStore,
  isBuiltinSourceId,
  validateSourceDef,
} from './sources-config.js'
import { sourceKindRegistry } from './source-kinds.js'
import {
  configErrorMessage,
  findSource,
  isPlainObject,
  parseAuditLine,
  DEFAULT_EVENT_LIMIT as MAX_ROUTE_EVENT_LIMIT,
  readString,
  referencedSecretValues,
  resolveFlowViews,
  scrubSecretValues,
  systemSpecOf,
  toFlowView,
  toProbeView,
  toSourceView,
  toWorkflowView,
} from './routes.js'

/** The tool name the model calls. */
export const CONFIG_TOOL_NAME = 'flowboard_config'

/** The largest number of rows one list action may answer with. */
export const MAX_LIST_ITEMS = 100

/** The largest number of audit records a `list_events` may answer with. */
export const MAX_EVENT_ITEMS = 50

/** The largest number of character of one audit record field. */
const MAX_AUDIT_FIELD = 500

/** The largest number of lines of the model-facing success summary. */
export const MAX_SUMMARY_LINES = 8

/** The largest number of characters of the model-facing success summary. */
export const MAX_SUMMARY_CHARS = 400

/** The largest number of characters of one projected summary field. */
const MAX_SUMMARY_FIELD = 96

/**
 * The actionable answer to a `create_source` whose definition has no id.
 *
 * The panel derives an id from the kind's `idPrefix` and a slug of the
 * label. Core has no shared, server-side slug helper (the panel's
 * `sourceIdOf` is a local client function), so the tool does **not** guess
 * an id; generating one is deferred to a later phase.
 */
export const ID_HINT = '面板会按 idPrefix + 名称 slug 自动生成，详见面板顶部提示'

/** Read actions: no fence beyond the envelope and the output bounds. */
export const READ_ACTIONS = Object.freeze([
  'list_source_kinds',
  'list_sources',
  'list_workflows',
  'get_workflow_override',
  'list_flows',
  'list_events',
])

/** Write actions: all refused inside a flow-step session. */
export const WRITE_ACTIONS = Object.freeze([
  'create_source',
  'update_source',
  'remove_source',
  'toggle_source',
  'test_source',
  'set_workflow_override',
  'create_workflow',
  'replace_workflow',
  'delete_workflow',
])

/** The closed action set of the tool. Trigger and retry are deliberately absent. */
export const CONFIG_ACTIONS = Object.freeze([...READ_ACTIONS, ...WRITE_ACTIONS])

/** Actions that may only run after a fresh look and an explicit confirm. */
const DESTRUCTIVE_ACTIONS = Object.freeze({
  remove_source: 'list_sources',
  delete_workflow: 'list_workflows',
})

/** Machine-readable error codes the tool answers with. */
export const CONFIG_ERROR_CODES = Object.freeze({
  INVALID_ACTION: 'flowboard/invalid-action',
  INVALID_REQUEST: 'flowboard/invalid-request',
  STEP_SESSION: 'flowboard/step-session',
  CONFIRM_REQUIRED: 'flowboard/confirm-required',
  NOT_FOUND: 'flowboard/not-found',
  INVALID_DEFINITION: 'flowboard/invalid-definition',
  INVALID_OVERRIDE: 'flowboard/invalid-override',
  CONFLICT: 'flowboard/conflict',
  NOT_IMPLEMENTED: 'flowboard/not-implemented',
  INTERNAL: 'flowboard/internal-error',
})

/** The model-facing description. */
export const CONFIG_DESCRIPTION =
  'Configure dsh-flowboard by conversation: inspect source kinds, sources, workflows, ' +
  'overrides, running flows and events; create, update, remove, toggle and test detection ' +
  'sources; create and replace user-authored workflows and save their overrides. ' +
  'Always inspect with list_source_kinds and list_workflows before writing. ' +
  'Never put a credential value in a definition: name an environment variable instead. ' +
  'remove_source and delete_workflow require a fresh list and confirm: true.'

/** A permissive object schema: the closed validation lives in the tool. */
export const CONFIG_PARAMETERS = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: [...CONFIG_ACTIONS] },
    id: { type: 'string' },
    name: { type: 'string' },
    source: { type: 'object' },
    definition: { type: 'object' },
    override: { type: 'object' },
    enabled: { type: 'boolean' },
    confirm: { type: 'boolean' },
    limit: { type: 'number' },
    flowId: { type: 'string' },
  },
  required: ['action'],
}

/** The output schema: the closed envelope plus an open `data`. */
export const CONFIG_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    data: { type: 'object' },
    error: { type: 'object' },
  },
  additionalProperties: true,
}

/**
 * Render the tool answer as the text the model sees.
 *
 * The render is a short account, never a dump: the host snapshots the full
 * result as JSON, so the model already has the structured answer. The
 * success text nevertheless carries a **bounded summary** of the answer's
 * configuration facts, so "write once, verify once" closes inside the
 * conversation (P8 O1). Only projected identifiers, counts and statuses
 * are printed: never a credential, an env value, an entry's query or
 * fragment, or the contents of `steps`.
 *
 * @param {unknown} _args - the tool arguments (unused)
 * @param {unknown} value - the tool result
 * @returns {Array<{ type: 'text', text: string }>} the content blocks
 */
export function renderConfig(_args, value) {
  if (!isPlainObject(value)) return [{ type: 'text', text: 'Flowboard configuration unchanged.' }]
  if (value.ok !== true) {
    const code = boundedToken(value.error?.code) ?? 'flowboard/unknown'
    const message = boundedToken(value.error?.message) ?? ''
    return [{
      type: 'text',
      text: `Flowboard configuration rejected (${code}). ${message}`.slice(0, MAX_SUMMARY_CHARS),
    }]
  }
  const data = isPlainObject(value.data) ? /** @type {Record<string, unknown>} */ (value.data) : {}
  const action = boundedToken(data.action) ?? 'action'
  // A write that saved but whose attached probe failed must not read as an
  // unqualified success: say so on the first line, while keeping ok: true.
  const code = probeFailedCode(probeOfData(data))
  const headline = code !== undefined && !isProbeAction(action)
    ? `Flowboard configuration: ${action} 已保存；探针失败 ${code}`
    : `Flowboard configuration: ${action} succeeded.`
  const text = [headline, ...summaryLinesOf(data)]
    .slice(0, MAX_SUMMARY_LINES)
    .join('\n')
    .slice(0, MAX_SUMMARY_CHARS)
  return [{ type: 'text', text }]
}

/**
 * Whether an action is a probe-type action.
 *
 * The split is by name, so a future `test_*` / `probe*` action inherits
 * the same envelope semantics without a hand-maintained list.
 *
 * @param {unknown} action - the action name
 * @returns {boolean} true for a probe-type action
 */
export function isProbeAction(action) {
  return typeof action === 'string' && (/^test_/.test(action) || /^probe/.test(action))
}

/**
 * Project one scalar into a safe, single-line summary token.
 *
 * Query and fragment are stripped (`entry` in particular), control
 * characters cannot open a new line, and the length is bounded.
 *
 * @param {unknown} value - the candidate
 * @returns {string | undefined} the token, or undefined when there is none
 */
function boundedToken(value) {
  const text = readString(value)
  if (text === undefined) return undefined
  const cut = text.search(/[?#]/)
  return (cut === -1 ? text : text.slice(0, cut))
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, MAX_SUMMARY_FIELD)
}

/**
 * The probe view of an answer, when it carries one.
 *
 * @param {object} data - the answer data
 * @returns {object | undefined} the probe view
 */
function probeOfData(data) {
  return isPlainObject(data.probe) ? data.probe : undefined
}

/**
 * The error code of a failed probe view, or undefined when it passed.
 *
 * @param {object | undefined} probe - the probe view
 * @returns {string | undefined} the code
 */
function probeFailedCode(probe) {
  if (probe === undefined) return undefined
  const error = isPlainObject(probe.error) ? probe.error : undefined
  const code = boundedToken(error?.code)
  if (probe.ok !== false && code === undefined) return undefined
  return code ?? 'probe_failed'
}

/**
 * The number of steps an answer reports, without reading their contents.
 *
 * @param {object} data - the answer data
 * @returns {number | undefined} the count
 */
function stepCountOf(data) {
  const source = isPlainObject(data.source) ? data.source : undefined
  const definition = isPlainObject(source?.definition) ? source.definition : undefined
  const steps = data.steps ?? definition?.steps
  if (Array.isArray(steps)) return steps.length
  if (isPlainObject(steps)) return Object.keys(steps).length
  return undefined
}

/**
 * The bounded, projected lines of the success summary.
 *
 * @param {object} data - the answer data
 * @returns {string[]} the lines after the headline
 */
function summaryLinesOf(data) {
  /** @type {string[]} */
  const lines = []
  /**
   * @param {string} label - the field label
   * @param {unknown} value - the field value
   * @returns {void}
   */
  const push = (label, value) => {
    const token = boundedToken(value)
    if (token !== undefined && token !== '') lines.push(`${label}: ${token}`)
  }
  const source = isPlainObject(data.source) ? data.source : undefined
  const probe = probeOfData(data)
  push('id', data.id ?? source?.id ?? probe?.id)
  push('kind', data.kind ?? source?.kind)
  push('name', data.name)
  push('entry', data.entry ?? source?.entry)
  const steps = stepCountOf(data)
  if (steps !== undefined) lines.push(`steps: ${steps}`)
  if (probe !== undefined) {
    const code = probeFailedCode(probe)
    lines.push(code === undefined ? 'probe: ok' : `probe: failed (${code})`)
  }
  if (Array.isArray(data.items)) {
    const total = typeof data.total === 'number' && Number.isFinite(data.total) ? data.total : data.items.length
    lines.push(`items: ${data.items.length} of ${total}${data.truncated === true ? ' (truncated)' : ''}`)
  }
  return lines
}

/**
 * Apply the probe/write envelope split to one answer (P8 O2).
 *
 * A probe-type action whose probe failed answers a failure envelope with the
 * probe's own `error.code`, while keeping the whole `data` (including the
 * unmodified `probe` view) as an added field. A write action's attached
 * probe failure never changes `ok`: only the rendered text says so.
 *
 * @param {object} envelope - the answer produced by read/write
 * @param {string} action - the action name
 * @returns {object} the answer, with probe failures split by action kind
 */
function splitProbeEnvelope(envelope, action) {
  if (!isProbeAction(action) || !isPlainObject(envelope) || envelope.ok !== true) return envelope
  const data = isPlainObject(envelope.data) ? envelope.data : undefined
  if (data === undefined) return envelope
  const probe = probeOfData(data)
  const code = probeFailedCode(probe)
  if (code === undefined) return envelope
  const error = isPlainObject(probe?.error) ? probe.error : undefined
  const reason = readString(error?.message)
  const message = reason === undefined
    ? `the source probe failed (${code})`
    : `the source probe failed (${code}): ${reason}`
  return fail(code, message, { action, path: 'probe', data })
}

/**
 * Build the success envelope.
 *
 * @param {object} data - the answer
 * @returns {{ ok: true, data: object }} the envelope
 */
function ok(data) {
  return { ok: true, data }
}

/**
 * Build the failure envelope.
 *
 * @param {string} code - one of {@link CONFIG_ERROR_CODES}
 * @param {string} message - a short human-readable reason
 * @param {object} [extra] - extra answer fields (never credentials)
 * @returns {{ ok: false, error: { code: string, message: string } }} the envelope
 */
function fail(code, message, extra) {
  const envelope = { ok: false, error: { code, message } }
  return extra === undefined ? envelope : { ...envelope, ...extra }
}

/**
 * Bound a list and report whether it was truncated.
 *
 * @param {unknown[]} rows - the rows
 * @param {number} limit - the requested limit, already bounded
 * @returns {{ items: unknown[], total: number, truncated: boolean }} the bounded list
 */
function bounded(rows, limit) {
  const total = rows.length
  const items = rows.slice(0, limit)
  return { items, total, truncated: total > items.length }
}

/**
 * Read a bounded integer limit.
 *
 * @param {unknown} value - the requested limit
 * @param {number} fallback - the default
 * @param {number} ceiling - the largest accepted value
 * @returns {number} the limit
 */
function boundedLimit(value, fallback, ceiling) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return fallback
  return Math.min(value, ceiling)
}

/**
 * Project one audit record into a closed, short view.
 *
 * An audit line is written by the executor and may carry a prompt or a
 * subject title. None of that text is a configuration fact, so the tool
 * answers only scalar fields a person would use to orient themselves — and
 * cuts every string short.
 *
 * @param {object} record - the parsed audit record
 * @returns {object} the bounded view
 */
function toEventView(record) {
  const view = {}
  for (const key of ['event', 'flowId', 'step', 'round', 'source', 'errorCause', 'reason']) {
    const value = record[key]
    if (typeof value === 'string') view[key] = value.slice(0, MAX_AUDIT_FIELD)
    else if (typeof value === 'number' && Number.isFinite(value)) view[key] = value
  }
  if (isPlainObject(record.subject)) {
    const kind = readString(record.subject.kind)
    const id = readString(record.subject.id)
    if (kind !== undefined || id !== undefined) {
      view.subject = {
        kind: kind === undefined ? null : kind.slice(0, MAX_AUDIT_FIELD),
        id: id === undefined ? null : id.slice(0, MAX_AUDIT_FIELD),
      }
    }
  }
  return view
}

/**
 * Read the run token of the session this execution runs under.
 *
 * The same helper the receipt tool uses (`parseRunToken`) is applied to the
 * derived messages, so the fence cannot drift away from the binding contract.
 *
 * @param {unknown} execution - the tool run context
 * @returns {string | null} the token, or null when this is not a step session
 */
export function stepTokenOf(execution) {
  const session = execution?.agent?.session
  if (session === undefined || session === null || typeof session.deriveMessages !== 'function') return null
  try {
    return parseRunToken(session.deriveMessages())
  } catch {
    // A session that cannot be read is not a step session we can prove; the
    // write fence below treats an unreadable session as a refusal too.
    return null
  }
}

/**
 * Whether the session is a flow step session.
 *
 * The marker is the contract: `parseRunToken` reads it from the *user*
 * messages of `deriveMessages()`, exactly as the receipt tool does. A normal
 * conversation also runs under `execution.agent.session`, so the presence of
 * a session is not a reason to refuse — only the token is.
 *
 * @param {unknown} execution - the tool run context
 * @returns {{ step: boolean, token: string | null }} the verdict
 */
export function stepSessionOf(execution) {
  const token = stepTokenOf(execution)
  return { step: token !== null, token }
}

/**
 * The parameter names the tool admits.
 *
 * The host does not enforce `additionalProperties: false` at dispatch time,
 * so the tool checks the closed set itself (the receipt tool does the same).
 */
const ADMITTED_PARAMETERS = new Set([
  'action',
  'id',
  'name',
  'source',
  'definition',
  'override',
  'enabled',
  'confirm',
  'limit',
  'flowId',
])

/**
 * Check the shape of the arguments without rewriting their contents.
 *
 * @param {Record<string, unknown>} input - the tool arguments
 * @returns {{ ok: false, error: { code: string, message: string } } | null} the refusal, or null
 */
function validateInputShape(input) {
  for (const key of Object.keys(input)) {
    if (!ADMITTED_PARAMETERS.has(key)) {
      return fail(CONFIG_ERROR_CODES.INVALID_REQUEST, `"${key}" is not a flowboard_config field`)
    }
  }
  const action = readString(input.action)
  if (action === undefined || !CONFIG_ACTIONS.includes(action)) {
    return fail(CONFIG_ERROR_CODES.INVALID_ACTION, `action must be one of: ${CONFIG_ACTIONS.join(', ')}`)
  }
  return null
}

/**
 * Build the sources configuration store the tool writes through.
 *
 * @param {object} deps - the tool dependencies
 * @returns {object | null} the store, or null when no configuration is available
 */
function sourcesConfigOf(deps) {
  if (isPlainObject(deps.sourcesConfig) && typeof deps.sourcesConfig.update === 'function') {
    return deps.sourcesConfig
  }
  const dir = readString(deps.sourcesConfigDir)
  if (dir !== undefined) return createSourcesConfigStore(dir)
  return null
}

/**
 * Build the user flow override port the tool writes through.
 *
 * @param {object} deps - the tool dependencies
 * @returns {object} the port
 */
function flowOverridesOf(deps) {
  if (isPlainObject(deps.flowOverrides) && typeof deps.flowOverrides.read === 'function') {
    return deps.flowOverrides
  }
  const dir = readString(deps.userFlowsDir)
  return createFlowOverrideStore(dir ?? defaultUserFlowsDir())
}

/**
 * Build the user-authored complete-flow port the tool writes through.
 *
 * @param {object} deps - the tool dependencies
 * @returns {object | null} the port, or null when no custom directory is available
 */
function flowSpecsOf(deps) {
  if (isPlainObject(deps.flowSpecs) && typeof deps.flowSpecs.read === 'function') {
    return deps.flowSpecs
  }
  const dir = readString(deps.customFlowsDir)
  if (dir === undefined) return null
  return createFlowSpecStore(dir)
}

/**
 * Read the source-stats bookkeeping of one source.
 *
 * @param {object} deps - the tool dependencies
 * @param {string} id - the source id
 * @returns {object | undefined} the bookkeeping
 */
function sourceStatsOf(deps, id) {
  const sources = deps.sources
  if (!isPlainObject(sources) || typeof sources.listSourceInfo !== 'function') return undefined
  const listed = sources.listSourceInfo()
  if (!Array.isArray(listed)) return undefined
  return listed.find((entry) => readString(entry?.id) === id)
}

/**
 * Resolve which probe a source kind uses.
 *
 * The registry is the single source of truth: core knows only its two
 * built-in adapters by name, and any third-party kind resolves through
 * `sourceKindRegistry.probeOf`.
 *
 * @param {object} deps - the tool dependencies
 * @param {string | undefined} kind - the source kind
 * @returns {Function | undefined} the probe
 */
function probeOf(deps, kind) {
  if (kind === HTTP_POLL_KIND) return deps.probeHttpPoll
  if (kind === FS_WATCH_KIND) return deps.probeFsWatch
  if (kind === undefined) return undefined
  return sourceKindRegistry.probeOf(kind)
}

/**
 * The source views of one loaded configuration, redacted and scrubbed.
 *
 * @param {object} deps - the tool dependencies
 * @param {object} config - the loaded configuration
 * @returns {object[]} the views
 */
function sourceViewsOf(deps, config) {
  const list = Array.isArray(config?.sources) ? config.sources : []
  return list.map((source) => {
    const view = toSourceView(source, sourceStatsOf(deps, readString(source?.id) ?? ''))
    return scrubSecretValues(view, referencedSecretValues(source))
  })
}

/**
 * The workflow views of the effective definitions.
 *
 * @param {object} deps - the tool dependencies
 * @returns {object[]} the views
 */
function workflowViewsOf(deps) {
  const { specs, errors } = resolveFlowViews(deps)
  /** @type {Map<string, string>} */
  const failures = new Map()
  for (const error of errors) {
    const name = readString(error?.flow)
    if (name === undefined || failures.has(name)) continue
    failures.set(name, readString(error?.message) ?? 'flow could not be loaded')
  }
  const views = []
  for (const [name, spec] of specs) views.push(toWorkflowView(spec, failures.get(name)))
  for (const [name, message] of failures) {
    if (specs.has(name)) continue
    views.push({ name, entry: null, steps: [], origin: 'system', enabled: false, error: message })
  }
  return views
}

/**
 * The flow records of the ledger, rendered through the panel's view.
 *
 * @param {object} deps - the tool dependencies
 * @returns {object[]} the views
 */
function flowRecordViewsOf(deps) {
  let records = []
  if (typeof deps.executor?.getFlowRecords === 'function') {
    const listed = deps.executor.getFlowRecords()
    records = Array.isArray(listed) ? listed : []
  } else {
    const flows = deps.store?.state?.flows
    records = isPlainObject(flows) ? Object.values(flows) : []
  }
  return records.filter(isPlainObject).map((record) => {
    const view = toFlowView(record, deps.store?.state?.pendingRuns)
    // The ledger's per-step bookkeeping is a closed, scalar map; the view
    // keeps it as-is so no prompt body stored beside it can travel out.
    view.steps = scalarStepMap(view.steps)
    return view
  })
}

/**
 * Project a per-step bookkeeping map onto scalar values only.
 *
 * @param {unknown} steps - the `steps` field of a flow view
 * @returns {Record<string, unknown>} the projected map
 */
function scalarStepMap(steps) {
  if (!isPlainObject(steps)) return {}
  const projected = /** @type {Record<string, unknown>} */ ({})
  for (const [name, entry] of Object.entries(steps)) {
    if (!isPlainObject(entry)) continue
    const step = /** @type {Record<string, unknown>} */ ({})
    for (const [key, value] of Object.entries(entry)) {
      if (typeof value === 'string') {
        // A step's bookkeeping holds counters and flags, never prose: a
        // string here is not a configuration fact and is dropped.
        if (/^[A-Za-z0-9_.:-]{0,64}$/.test(value)) step[key] = value
      } else if (typeof value === 'number' && Number.isFinite(value)) step[key] = value
      else if (typeof value === 'boolean' || value === null) step[key] = value
    }
    projected[name] = step
  }
  return projected
}

/**
 * Validate one flow override write with the same two layers as the panel.
 *
 * @param {object} deps - the tool dependencies
 * @param {string} name - the workflow name
 * @param {object} override - the override object
 * @returns {{ ok: false, error: { code: string, message: string }, path?: string } | { ok: true, spec: object, file: string, empty: boolean }} the outcome
 */
function validateOverrideWrite(deps, name, override) {
  const { specs } = resolveFlowViews(deps)
  const effective = specs.get(name)
  if (effective === undefined) {
    return { ok: false, error: { code: CONFIG_ERROR_CODES.NOT_FOUND, message: `unknown workflow "${name}"` } }
  }
  const illegalTop = Object.keys(override).find((key) => !OVERRIDE_FIELDS.includes(key))
  if (illegalTop !== undefined) {
    return {
      ok: false,
      path: illegalTop,
      error: { code: CONFIG_ERROR_CODES.INVALID_OVERRIDE, message: `override field "${illegalTop}" is not allowed (allowed: ${OVERRIDE_FIELDS.join(', ')})` },
    }
  }
  if (Object.hasOwn(override, 'name') && override.name !== name) {
    return { ok: false, error: { code: CONFIG_ERROR_CODES.INVALID_OVERRIDE, message: `override name "${String(override.name)}" must match the workflow "${name}"` } }
  }
  if (isPlainObject(override.steps)) {
    for (const patch of Object.values(override.steps)) {
      if (isPlainObject(patch) && Object.hasOwn(patch, 'resolvedPromptFile')) {
        return {
          ok: false,
          path: 'resolvedPromptFile',
          error: { code: CONFIG_ERROR_CODES.INVALID_OVERRIDE, message: 'resolvedPromptFile is a derived field and cannot be written' },
        }
      }
    }
  }
  const baseline = systemSpecOf(name, effective)
  if (!baseline.ok) {
    return { ok: false, error: { code: CONFIG_ERROR_CODES.INTERNAL, message: baseline.message } }
  }
  const port = flowOverridesOf(deps)
  const file = port.fileOf(name)
  if (file === null) {
    return { ok: false, error: { code: CONFIG_ERROR_CODES.INVALID_REQUEST, message: `illegal workflow name: ${name}` } }
  }
  const applied = applyFlowOverride(baseline.spec, override, { source: 'user', file })
  if (!applied.ok) {
    const paths = applied.errors.map((entry) => entry.path).filter((entry) => typeof entry === 'string')
    return {
      ok: false,
      ...(paths.length > 0 ? { path: paths.join(',') } : {}),
      error: {
        code: CONFIG_ERROR_CODES.INVALID_OVERRIDE,
        message: applied.errors.map((entry) => (entry.path === null ? entry.message : `${entry.path}: ${entry.message}`)).join('; '),
      },
    }
  }
  return { ok: true, spec: applied.spec, file, empty: Object.keys(override).length === 0, port }
}

/**
 * Validate one complete user-authored flow definition.
 *
 * `validateFlowSpec` runs all ten rules with `source: 'user'` and the file
 * the port will write, so a path-traversal name, a derived field, an unknown
 * field or a `prompt_file` escape is refused **before** anything is written.
 *
 * @param {object} deps - the tool dependencies
 * @param {string} name - the workflow name
 * @param {object} definition - the complete definition
 * @param {string} file - the file the port will write
 * @returns {{ ok: false, error: { code: string, message: string }, path?: string } | { ok: true, spec: object }} the outcome
 */
function validateFlowWrite(deps, name, definition, file) {
  if (!FLOW_NAME_PATTERN.test(name)) {
    return { ok: false, path: 'name', error: { code: CONFIG_ERROR_CODES.INVALID_DEFINITION, message: `workflow name must match ${FLOW_NAME_PATTERN.source}` } }
  }
  const validated = validateFlowSpec(definition, { source: 'user', file })
  if (!validated.ok || validated.spec === null) {
    const paths = validated.errors.map((entry) => entry.path).filter((entry) => typeof entry === 'string')
    return {
      ok: false,
      ...(paths.length > 0 ? { path: paths.join(',') } : {}),
      error: {
        code: CONFIG_ERROR_CODES.INVALID_DEFINITION,
        message: validated.errors.map((entry) => (entry.path === null ? entry.message : `${entry.path}: ${entry.message}`)).join('; '),
      },
    }
  }
  // A user-authored flow must not shadow a shipped system flow: loadFlows
  // would skip it with duplicate-flow, so refuse it here with a clear reason.
  const { specs } = resolveFlowViews(deps)
  const existing = specs.get(name)
  if (existing !== undefined && existing.source !== 'user') {
    return { ok: false, path: 'name', error: { code: CONFIG_ERROR_CODES.CONFLICT, message: `workflow "${name}" is a shipped system workflow; choose another name` } }
  }
  return { ok: true, spec: validated.spec }
}

/**
 * Reload the effective definitions after a flow file was written.
 *
 * @param {object} deps - the tool dependencies
 * @returns {Promise<void>} resolves once the hook returned
 */
async function reloadFlowsOf(deps) {
  if (typeof deps.reloadFlows !== 'function') return
  try {
    await deps.reloadFlows()
  } catch (error) {
    // A reload that fails does not undo a write that already landed. The
    // caller sees the warning through the host's own logger.
    warnOf(deps, `the flows could not be reloaded after a configuration write: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Report a warning without letting a broken logger fail the call.
 *
 * @param {object} deps - the tool dependencies
 * @param {string} message - the warning
 * @returns {void}
 */
function warnOf(deps, message) {
  const logger = deps.logger ?? deps.ctx?.logger
  try {
    if (typeof logger?.warn === 'function') logger.warn(`[flowboard] ${message}`)
    else if (typeof logger === 'function') logger('flowboard')?.warn?.(message)
  } catch {
    // A logger that throws must not change a successful configuration.
  }
}

/**
 * Create the `flowboard_config` tool definition.
 *
 * @param {object} deps - the live dependencies (the same ones `createRoutes` receives)
 * @param {object} [deps.sourcesConfig] - the notifying sources configuration store
 * @param {object} [deps.flowOverrides] - the user override port
 * @param {object} [deps.flowSpecs] - the user-authored complete-flow port
 * @param {() => object} [deps.reloadFlows] - the assembly's effective-definitions reload hook
 * @param {object} [deps.store] - the durable ledger
 * @param {object} [deps.audit] - the audit trail
 * @param {object} [deps.flows] - the effective specs, or `{ flows, errors }`
 * @param {object} [deps.executor] - the step executor
 * @returns {object} the tool definition
 */
export function createConfigTool(deps = {}) {
  /** @type {Map<string, Set<string>>} */
  const looked = new Map()

  /**
   * Remember that this session just looked at a list.
   *
   * @param {unknown} execution - the tool run context
   * @param {string} action - the list action
   * @returns {void}
   */
  function rememberLook(execution, action) {
    const key = sessionKeyOf(execution)
    let set = looked.get(key)
    if (set === undefined) {
      set = new Set()
      looked.set(key, set)
    }
    set.add(action)
    // The confirmation must describe the current state, not a state from a
    // long-gone session. Only the last few sessions are retained.
    if (looked.size > 32) looked.delete(looked.keys().next().value)
  }

  /**
   * Whether this session has already asked for the required list.
   *
   * @param {unknown} execution - the tool run context
   * @param {string} action - the required list action
   * @returns {boolean} true when the list was seen
   */
  function hasLooked(execution, action) {
    return looked.get(sessionKeyOf(execution))?.has(action) === true
  }

  /**
   * Forget the destructive confirmation after it was consumed.
   *
   * @param {unknown} execution - the tool run context
   * @param {string} action - the required list action
   * @returns {void}
   */
  function consumeLook(execution, action) {
    looked.get(sessionKeyOf(execution))?.delete(action)
  }

  /**
   * The identity of the session for the "must list first" gate.
   *
   * @param {unknown} execution - the tool run context
   * @returns {string} the identity
   */
  function sessionKeyOf(execution) {
    const id = execution?.agent?.session?.id ?? execution?.agent?.id
    return typeof id === 'string' && id !== '' ? id : '__unbound__'
  }

  /**
   * Answer one read action.
   *
   * @param {string} action - the action
   * @param {Record<string, unknown>} input - the arguments
   * @param {unknown} execution - the tool run context
   * @returns {Promise<object>} the envelope
   */
  async function read(action, input, execution) {
    const listLimit = boundedLimit(input.limit, MAX_LIST_ITEMS, MAX_LIST_ITEMS)
    const eventLimit = boundedLimit(input.limit, Math.min(MAX_ROUTE_EVENT_LIMIT, MAX_EVENT_ITEMS), MAX_EVENT_ITEMS)

    if (action === 'list_source_kinds') {
      const kinds = sourceKindRegistry.snapshot()
      return ok({ action, ...bounded(kinds, listLimit) })
    }

    if (action === 'list_sources') {
      const store = sourcesConfigOf(deps)
      if (store === null) {
        const listed = typeof deps.sources?.listSourceInfo === 'function' ? deps.sources.listSourceInfo() : []
        return ok({ action, ...bounded(Array.isArray(listed) ? listed : [], listLimit) })
      }
      let config
      try {
        config = store.load()
      } catch (error) {
        return fail(CONFIG_ERROR_CODES.INTERNAL, `the sources configuration could not be read: ${configErrorMessage(error)}`)
      }
      rememberLook(execution, 'list_sources')
      return ok({ action, ...bounded(sourceViewsOf(deps, config), listLimit) })
    }

    if (action === 'list_workflows') {
      rememberLook(execution, 'list_workflows')
      return ok({ action, ...bounded(workflowViewsOf(deps), listLimit) })
    }

    if (action === 'get_workflow_override') {
      const name = readString(input.name)
      if (name === undefined) return fail(CONFIG_ERROR_CODES.INVALID_REQUEST, 'name is required')
      const { specs } = resolveFlowViews(deps)
      if (!specs.has(name)) return fail(CONFIG_ERROR_CODES.NOT_FOUND, `unknown workflow "${name}"`)
      const port = flowOverridesOf(deps)
      const result = await port.read(name)
      if (!result.ok) return fail(CONFIG_ERROR_CODES.INTERNAL, result.message)
      return ok({ action, name, override: result.raw, file: result.file, exists: result.raw !== null })
    }

    if (action === 'list_flows') {
      return ok({ action, ...bounded(flowRecordViewsOf(deps), listLimit) })
    }

    // list_events
    const flowId = readString(input.flowId)
    let lines = []
    if (typeof deps.audit?.read === 'function') {
      try {
        const readLines = await deps.audit.read()
        lines = Array.isArray(readLines) ? readLines : []
      } catch {
        return fail(CONFIG_ERROR_CODES.INTERNAL, 'the audit trail could not be read')
      }
    }
    const records = []
    for (const line of lines) {
      const record = parseAuditLine(line)
      if (record === null) continue
      if (flowId !== undefined && readString(record.flowId) !== flowId) continue
      records.push(toEventView(record))
    }
    return ok({ action, ...bounded(records.slice(-eventLimit), eventLimit) })
  }

  /**
   * Answer one write action.
   *
   * @param {string} action - the action
   * @param {Record<string, unknown>} input - the arguments
   * @param {unknown} execution - the tool run context
   * @returns {Promise<object>} the envelope
   */
  async function write(action, input, execution) {
    // ① A flow-step session may not configure anything.
    const step = stepSessionOf(execution)
    if (step.step) {
      return fail(
        CONFIG_ERROR_CODES.STEP_SESSION,
        'a flowboard step session cannot change the configuration; use a regular conversation',
      )
    }

    // ② Destructive actions need a fresh look and an explicit confirm.
    const requiredLook = DESTRUCTIVE_ACTIONS[action]
    if (requiredLook !== undefined) {
      if (input.confirm !== true) {
        return fail(CONFIG_ERROR_CODES.CONFIRM_REQUIRED, `${action} requires confirm: true after ${requiredLook}`)
      }
      if (!hasLooked(execution, requiredLook)) {
        return fail(CONFIG_ERROR_CODES.CONFIRM_REQUIRED, `${action} requires a preceding ${requiredLook} in this conversation`)
      }
    }

    const store = sourcesConfigOf(deps)

    if (action === 'create_source') {
      if (store === null) return fail(CONFIG_ERROR_CODES.NOT_IMPLEMENTED, 'the sources configuration is not available')
      const definition = isPlainObject(input.source) ? input.source : input.definition
      if (!isPlainObject(definition)) return fail(CONFIG_ERROR_CODES.INVALID_REQUEST, 'source is required and must be an object')
      // ④ An id-less definition gets an actionable, structured answer: the
      //    panel derives the id from the kind's idPrefix + a label slug.
      //    Core has no shared slug helper, so the tool does not invent one.
      if (readString(definition.id) === undefined) {
        return fail(CONFIG_ERROR_CODES.INVALID_DEFINITION, `id must be a non-empty string; ${ID_HINT}`, { path: 'id' })
      }
      // ③ The validator is the only gate: no literal credential is ever
      //    unwrapped or rewritten around it.
      const validated = validateSourceDef(definition, { mode: 'create' })
      if (!validated.ok) {
        return fail(CONFIG_ERROR_CODES.INVALID_DEFINITION, validated.errors.join('; '), { path: 'source' })
      }
      let stored
      try {
        stored = await store.update((config) => {
          const list = Array.isArray(config?.sources) ? config.sources : []
          if (list.some((entry) => readString(entry?.id) === validated.source.id)) return config
          return { ...config, sources: [...list, validated.source] }
        })
      } catch (error) {
        return fail(CONFIG_ERROR_CODES.INTERNAL, configErrorMessage(error))
      }
      const source = findSource(stored, validated.source.id)
      if (source === undefined) return fail(CONFIG_ERROR_CODES.CONFLICT, `the source id "${validated.source.id}" already exists`)
      return ok({
        action,
        source: scrubSecretValues(toSourceView(source, sourceStatsOf(deps, validated.source.id)), referencedSecretValues(source)),
      })
    }

    if (action === 'update_source') {
      if (store === null) return fail(CONFIG_ERROR_CODES.NOT_IMPLEMENTED, 'the sources configuration is not available')
      const id = readString(input.id)
      if (id === undefined) return fail(CONFIG_ERROR_CODES.INVALID_REQUEST, 'id is required')
      let config
      try {
        config = store.load()
      } catch (error) {
        return fail(CONFIG_ERROR_CODES.INTERNAL, configErrorMessage(error))
      }
      const previous = findSource(config, id)
      if (previous === undefined) return fail(CONFIG_ERROR_CODES.NOT_FOUND, `unknown source: ${id}`)
      const definition = isPlainObject(input.source) ? input.source : input.definition
      if (!isPlainObject(definition)) return fail(CONFIG_ERROR_CODES.INVALID_REQUEST, 'source is required and must be an object')
      const validated = validateSourceDef(definition, { mode: 'update', previous })
      if (!validated.ok) return fail(CONFIG_ERROR_CODES.INVALID_DEFINITION, validated.errors.join('; '), { path: 'source' })
      let stored
      try {
        stored = await store.update((current) => {
          const list = Array.isArray(current?.sources) ? current.sources : []
          const index = list.findIndex((entry) => readString(entry?.id) === id)
          if (index === -1) return current
          const next = [...list]
          next[index] = validated.source
          return { ...current, sources: next }
        })
      } catch (error) {
        return fail(CONFIG_ERROR_CODES.INTERNAL, configErrorMessage(error))
      }
      const source = findSource(stored, id)
      if (source === undefined) return fail(CONFIG_ERROR_CODES.NOT_FOUND, `unknown source: ${id}`)
      return ok({ action, source: scrubSecretValues(toSourceView(source, sourceStatsOf(deps, id)), referencedSecretValues(source)) })
    }

    if (action === 'remove_source') {
      if (store === null) return fail(CONFIG_ERROR_CODES.NOT_IMPLEMENTED, 'the sources configuration is not available')
      const id = readString(input.id)
      if (id === undefined) return fail(CONFIG_ERROR_CODES.INVALID_REQUEST, 'id is required')
      if (isBuiltinSourceId(id)) return fail(CONFIG_ERROR_CODES.CONFLICT, `the built-in source "${id}" cannot be removed`)
      let config
      try {
        config = store.load()
      } catch (error) {
        return fail(CONFIG_ERROR_CODES.INTERNAL, configErrorMessage(error))
      }
      if (findSource(config, id) === undefined) return fail(CONFIG_ERROR_CODES.NOT_FOUND, `unknown source: ${id}`)
      let stored
      try {
        stored = await store.update((current) => {
          const list = Array.isArray(current?.sources) ? current.sources : []
          return { ...current, sources: list.filter((entry) => readString(entry?.id) !== id) }
        })
      } catch (error) {
        return fail(CONFIG_ERROR_CODES.INTERNAL, configErrorMessage(error))
      }
      consumeLook(execution, 'list_sources')
      return ok({ action, id, removed: findSource(stored, id) === undefined })
    }

    if (action === 'toggle_source') {
      const id = readString(input.id)
      if (id === undefined) return fail(CONFIG_ERROR_CODES.INVALID_REQUEST, 'id is required')
      if (typeof input.enabled !== 'boolean') return fail(CONFIG_ERROR_CODES.INVALID_REQUEST, 'enabled must be a boolean')
      if (store === null) {
        const known = typeof deps.sources?.has === 'function' ? deps.sources.has(id) : false
        if (!known) return fail(CONFIG_ERROR_CODES.NOT_FOUND, `unknown source: ${id}`)
        const applied = deps.sources.setEnabled(id, input.enabled)
        return ok({ action, id, enabled: applied === true })
      }
      let stored
      try {
        stored = await store.update((config) => {
          const source = findSource(config, id)
          if (source === undefined) return config
          source.enabled = input.enabled
          return config
        })
      } catch (error) {
        return fail(CONFIG_ERROR_CODES.INTERNAL, configErrorMessage(error))
      }
      const source = findSource(stored, id)
      if (source === undefined) return fail(CONFIG_ERROR_CODES.NOT_FOUND, `unknown source: ${id}`)
      if (typeof deps.sources?.setEnabled === 'function') {
        try {
          deps.sources.setEnabled(id, source.enabled === true)
        } catch {
          // A registry that throws must not undo a write that already landed.
        }
      }
      return ok({ action, id, enabled: source.enabled === true })
    }

    if (action === 'test_source') {
      if (store === null) return fail(CONFIG_ERROR_CODES.NOT_IMPLEMENTED, 'the sources configuration is not available')
      const id = readString(input.id)
      if (id === undefined) return fail(CONFIG_ERROR_CODES.INVALID_REQUEST, 'id is required')
      let config
      try {
        config = store.load()
      } catch (error) {
        return fail(CONFIG_ERROR_CODES.INTERNAL, configErrorMessage(error))
      }
      const source = findSource(config, id)
      if (source === undefined) return fail(CONFIG_ERROR_CODES.NOT_FOUND, `unknown source: ${id}`)
      const kind = readString(source.kind)
      const probe = probeOf(deps, kind)
      if (typeof probe !== 'function') {
        return fail(CONFIG_ERROR_CODES.NOT_IMPLEMENTED, `testing a source of kind "${kind ?? 'unknown'}" is not implemented in this build`)
      }
      let outcome
      let latencyMs
      try {
        const started = Date.now()
        outcome = await probe({ ...source }, { ctx: deps.ctx, hostCtx: deps.ctx })
        latencyMs = Math.max(0, Date.now() - started)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        const view = toProbeView(id, { error: { code: 'probe_failed', message: detail } }, false, 0)
        return ok({ action, probe: scrubSecretValues(view, referencedSecretValues(source)) })
      }
      const view = toProbeView(id, isPlainObject(outcome) ? outcome : {}, outcome?.ok !== false, latencyMs)
      return ok({ action, probe: scrubSecretValues(view, referencedSecretValues(source)) })
    }

    if (action === 'set_workflow_override') {
      const name = readString(input.name)
      if (name === undefined) return fail(CONFIG_ERROR_CODES.INVALID_REQUEST, 'name is required')
      const override = isPlainObject(input.override) ? input.override : input.definition
      if (!isPlainObject(override)) return fail(CONFIG_ERROR_CODES.INVALID_REQUEST, 'override is required and must be an object')
      const checked = validateOverrideWrite(deps, name, override)
      if (!checked.ok) return { ...fail(checked.error.code, checked.error.message), ...(checked.path === undefined ? {} : { path: checked.path }) }
      try {
        if (checked.empty) await checked.port.remove(name)
        else await checked.port.write(name, override)
      } catch (error) {
        return fail(CONFIG_ERROR_CODES.INTERNAL, `the workflow override could not be saved: ${error instanceof Error ? error.message : String(error)}`)
      }
      await reloadFlowsOf(deps)
      return ok({
        action,
        name,
        override: checked.empty ? null : override,
        file: checked.file,
        exists: !checked.empty,
        entry: checked.spec.entry,
        steps: Object.keys(checked.spec.steps),
      })
    }

    if (action === 'create_workflow' || action === 'replace_workflow' || action === 'delete_workflow') {
      const name = readString(input.name)
      if (name === undefined) return fail(CONFIG_ERROR_CODES.INVALID_REQUEST, 'name is required')
      const port = flowSpecsOf(deps)
      if (port === null) return fail(CONFIG_ERROR_CODES.NOT_IMPLEMENTED, 'the user-authored flow directory is not available')
      const file = port.fileOf(name)
      if (file === null) return fail(CONFIG_ERROR_CODES.INVALID_DEFINITION, `illegal workflow name: ${name}`, { path: 'name' })

      if (action === 'delete_workflow') {
        const existing = await port.read(name)
        if (!existing.ok) return fail(CONFIG_ERROR_CODES.INTERNAL, existing.message)
        if (existing.raw === null) return fail(CONFIG_ERROR_CODES.NOT_FOUND, `unknown user-authored workflow "${name}"`)
        try {
          await port.remove(name)
        } catch (error) {
          return fail(CONFIG_ERROR_CODES.INTERNAL, `the workflow could not be removed: ${error instanceof Error ? error.message : String(error)}`)
        }
        consumeLook(execution, 'list_workflows')
        await reloadFlowsOf(deps)
        return ok({ action, name, removed: true })
      }

      const definition = isPlainObject(input.definition) ? input.definition : input.source
      if (!isPlainObject(definition)) return fail(CONFIG_ERROR_CODES.INVALID_REQUEST, 'definition is required and must be an object')
      if (definition.name !== undefined && definition.name !== name) {
        return fail(CONFIG_ERROR_CODES.INVALID_DEFINITION, 'definition.name must match name', { path: 'name' })
      }
      const checked = validateFlowWrite(deps, name, definition, file)
      if (!checked.ok) return { ...fail(checked.error.code, checked.error.message), ...(checked.path === undefined ? {} : { path: checked.path }) }
      const existing = await port.read(name)
      if (!existing.ok) return fail(CONFIG_ERROR_CODES.INTERNAL, existing.message)
      if (action === 'create_workflow' && existing.raw !== null) {
        return fail(CONFIG_ERROR_CODES.CONFLICT, `workflow "${name}" already exists; use replace_workflow`, { path: 'name' })
      }
      if (action === 'replace_workflow' && existing.raw === null) {
        return fail(CONFIG_ERROR_CODES.NOT_FOUND, `unknown user-authored workflow "${name}"`)
      }
      try {
        await port.write(name, definition)
      } catch (error) {
        return fail(CONFIG_ERROR_CODES.INTERNAL, `the workflow could not be saved: ${error instanceof Error ? error.message : String(error)}`)
      }
      await reloadFlowsOf(deps)
      return ok({ action, name, file, entry: checked.spec.entry, steps: Object.keys(checked.spec.steps) })
    }

    return fail(CONFIG_ERROR_CODES.INVALID_ACTION, `action must be one of: ${CONFIG_ACTIONS.join(', ')}`)
  }

  return {
    name: CONFIG_TOOL_NAME,
    description: CONFIG_DESCRIPTION,
    parameters: CONFIG_PARAMETERS,
    output: { schema: CONFIG_OUTPUT_SCHEMA, render: renderConfig },
    /**
     * Run one configuration action.
     *
     * @param {unknown} rawArgs - the model-supplied arguments
     * @param {unknown} execution - the tool run context
     * @returns {Promise<object>} the envelope
     */
    async execute(rawArgs, execution) {
      const input = isPlainObject(rawArgs) ? /** @type {Record<string, unknown>} */ (rawArgs) : {}
      const shape = validateInputShape(input)
      if (shape !== null) return shape
      const action = /** @type {string} */ (input.action)
      try {
        const envelope = READ_ACTIONS.includes(action)
          ? await read(action, input, execution)
          : await write(action, input, execution)
        const split = splitProbeEnvelope(envelope, action)
        // The last fence: no value of a referenced credential can reach the
        // answer, whatever a probe or a validator error happened to quote.
        const values = secretValuesOf(deps, input)
        // The host's `snapshotToolValue` accepts only lossless JSON: an own
        // enumerable `undefined` (or a non-finite number) anywhere in the
        // answer makes the whole tool call fail with INVALID_TOOL_OUTPUT.
        // `scrubSecretValues` only round-trips when it has secrets to remove,
        // so make the round trip unconditional here instead of relying on it.
        return losslessEnvelope(scrubSecretValues(split, values))
      } catch (error) {
        const message = error instanceof SourcesConfigError
          ? error.message
          : error instanceof Error
            ? error.message
            : 'the configuration action could not be handled'
        return fail(CONFIG_ERROR_CODES.INTERNAL, message)
      }
    },
  }
}

/**
 * Make an answer lossless JSON before the host snapshots it.
 *
 * `JSON.stringify` drops an own enumerable `undefined` property and turns a
 * non-finite number or `-0` into a plain JSON value; parsing the text back
 * therefore yields exactly the value the host's `walkJsonValue` accepts. A
 * payload that cannot be serialized at all falls back to a schema-valid
 * failure envelope rather than crashing the tool call.
 *
 * @param {unknown} value - the answer after redaction
 * @returns {object} the lossless answer
 */
function losslessEnvelope(value) {
  try {
    return /** @type {object} */ (JSON.parse(JSON.stringify(value)))
  } catch {
    return fail(CONFIG_ERROR_CODES.INTERNAL, 'the configuration answer could not be serialized')
  }
}

/**
 * Collect the credential values a caller's input could have referenced.
 *
 * The definitions the panel already holds are scrubbed by
 * `referencedSecretValues`; this function adds the values of variables named
 * in the *arguments*, so even a malformed definition cannot echo a literal
 * back through an error message.
 *
 * @param {object} deps - the tool dependencies
 * @param {Record<string, unknown>} input - the arguments
 * @returns {string[]} the values
 */
function secretValuesOf(deps, input) {
  const values = []
  const store = sourcesConfigOf(deps)
  if (store !== null) {
    try {
      const config = store.load()
      for (const source of Array.isArray(config?.sources) ? config.sources : []) {
        values.push(...referencedSecretValues(source))
      }
    } catch {
      // A file that cannot be read cannot name a value either.
    }
  }
  const candidate = isPlainObject(input.source) ? input.source : isPlainObject(input.definition) ? input.definition : undefined
  if (candidate !== undefined) values.push(...referencedSecretValues(candidate))
  return values
}
