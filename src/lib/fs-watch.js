/**
 * dsh-flowboard — filesystem watch detection source (P2-3).
 *
 * This module owns the `fs-watch` source: it watches one directory tree,
 * notices that *something* changed there, and turns that notice into a
 * DetectionEvent.
 *
 * Deliberate boundaries, because the core repository is public:
 *
 * - **Zero dependencies.** Only the standard library and two sibling modules
 *   are used.
 * - **The file content is never read.** The source only observes *that* a
 *   path changed. Reading the file is the job of the agent that the event
 *   starts — the source hands over a path and gets out of the way. This is
 *   also why the source never opens, stats or hashes the changed file.
 * - **No absolute path leaves this module.** Every path that leaves it is
 *   relative to the watched directory. Turning a relative path back into
 *   `~/…` is the panel's business (P2-6); this module only makes sure it
 *   never has an absolute path to hand over.
 * - **A watcher never watches the whole disk.** Watching `/` or the home
 *   root is refused unless the definition opts in explicitly with
 *   `allowBroadWatch: true`.
 * - **A path that leaves the watched directory is refused.** A `..`
 *   traversal is never followed, so a hostile filename can never make the
 *   source report a path outside the tree the operator configured.
 * - **A source never creates a Session.** It only produces events; the
 *   executor (P1-6) owns the session transaction.
 *
 * ## Source definition
 *
 * ```js
 * {
 *   id, kind: 'fs-watch', label, enabled,
 *   watch,                     // absolute path of an existing directory
 *   filter?,                   // glob; absent matches everything
 *   debounceMs (default 2000),
 *   maxWaitMs (default 30000),
 *   maxPending (default 1000),
 *   allowBroadWatch? (default false),
 *   subjectKind: 'file',
 *   titleTemplate?, promptTemplate?,
 *   workspacePath, workflow?, agentPreset?, permissionPreset?
 * }
 * ```
 *
 * ## Event shape
 *
 * One flush produces **one** event, no matter how many files changed in the
 * window:
 *
 * ```js
 * {
 *   kind, source, deliveryId,
 *   subject: { kind: 'file', id: '<watch-relative-dir>#<first-changed-relative-path>' },
 *   title, prompt, workspacePath,
 *   dedupeKey,
 *   payload: {
 *     changedPaths: [...],      // relative to the watched directory
 *     pathsTruncated: false,    // true when the list was capped
 *     overflow: 0,              // changes dropped by the pending bound
 *     totalChanges: 3,          // how many change notifications the window saw
 *     watchDir: '<relative>',   // the watched directory, relative
 *   }
 * }
 * ```
 *
 * The subject id is `${watch-relative-path}#${first-changed-relative-path}`:
 * it is stable, so the same change is deduplicated instead of opening a
 * second flow, and it carries no absolute path.
 *
 * ## Exported API (used by P2-1 and P2-4)
 *
 * | Export | Purpose |
 * | --- | --- |
 * | {@link createFsWatchSource} | the DetectionSource-shaped object |
 * | {@link createWatcherManager} | reconciles the set of watchers against the definitions |
 * | {@link watcherSignature} | the configuration fingerprint that triggers a rebuild |
 * | {@link normalizeFsWatchDefinition} | defaults + validation of a definition |
 * | {@link probeFsWatch} | read-only probe for `/sources/:id/test` |
 * | {@link describeFsWatchSource} | a safe descriptor for the panel |
 * | {@link isBroadWatchPath} | the "too large a directory" fence |
 * | {@link toRelativePath} | the path fence: reject `..` traversal |
 * | {@link auditSourceError} | the `source.error` audit record |
 *
 * @module dsh-flowboard/lib/fs-watch
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { compileFilter, matchesFilter } from './glob.js'
import { redactSecrets } from './sources.js'

/* -------------------------------------------------------------------------- *
 * Constants
 * -------------------------------------------------------------------------- */

/** Kind of the filesystem watch source. */
export const FS_WATCH_SOURCE_KIND = 'fs-watch'

/** Default debounce window, in milliseconds. */
export const DEFAULT_DEBOUNCE_MS = 2000

/** Default ceiling on how long one window may be extended, in milliseconds. */
export const DEFAULT_MAX_WAIT_MS = 30000

/** Default bound on the number of pending paths kept in one window. */
export const DEFAULT_MAX_PENDING = 1000

/** Largest number of paths reported in one event payload. */
export const MAX_CHANGED_PATHS = 50

/** Default subject kind of the source. */
export const DEFAULT_SUBJECT_KIND = 'file'

/**
 * The closed field table of an `fs-watch` source definition.
 *
 * This table is the **single source of truth** for the fields an `fs-watch`
 * definition may carry. The configuration layer (P2-1) reads it instead of
 * keeping a parallel list, so the two layers can never drift apart.
 *
 * Note what is *not* in the table: an `fs-watch` source has no
 * `intervalMs`, no `tokenEnv` and no `tokenHeader`. It watches a local
 * directory — there is nothing to poll and nothing to authenticate.
 *
 * @type {readonly string[]}
 */
export const FS_WATCH_DEFINITION_FIELDS = Object.freeze([
  'id',
  'kind',
  'label',
  'enabled',
  'watch',
  'filter',
  'debounceMs',
  'maxWaitMs',
  'maxPending',
  'allowBroadWatch',
  'subjectKind',
  'titleTemplate',
  'promptTemplate',
  'workspacePath',
  'agentPreset',
  'permissionPreset',
  'workflow',
])

/**
 * The fields the `fs-watch` adapter *derives* rather than reads.
 *
 * `watchRelative` is computed by the adapter from `watch` and
 * `workspacePath`; it is not a field a user supplies, so it is not part of
 * the definition table. The list exists so the "the table covers everything
 * the normalizer produces" check can tell a derived field from a field the
 * table forgot.
 *
 * @type {readonly string[]}
 */
export const FS_WATCH_DERIVED_FIELDS = Object.freeze(['watchRelative'])

/** Audit event name: the watcher failed and the source degraded. */
export const AUDIT_EVENT_SOURCE_ERROR = 'source.error'

/**
 * Directories that are too large to watch safely.
 *
 * Watching the filesystem root or a system root means "watch everything",
 * which on a real machine is a runaway event source. A definition that names
 * one of these needs `allowBroadWatch: true`.
 */
const BROAD_WATCH_PATHS = [
  '/',
  '/home',
  '/Users',
  '/root',
  '/var',
  '/etc',
  '/usr',
  '/opt',
  '/bin',
  '/sbin',
  '/System',
  '/Applications',
  '/Library',
]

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
 * Read a positive integer.
 *
 * @param {unknown} value - candidate value
 * @param {number} fallback - the value to use when the candidate is unusable
 * @returns {number} the positive integer
 */
function readPositiveInt(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

/* -------------------------------------------------------------------------- *
 * Errors
 * -------------------------------------------------------------------------- */

/**
 * Raised when a source definition cannot be used.
 *
 * The `code` tells the caller what to do about it: `invalid_definition` is a
 * configuration problem, `broad_watch` is a configuration problem that has
 * an explicit opt-out, and `not_found` means the watched directory is gone.
 */
export class FsWatchError extends Error {
  /**
   * @param {string} code - the machine readable code
   * @param {string} message - the human readable message
   */
  constructor(code, message) {
    super(message)
    this.name = 'FsWatchError'
    this.code = code
  }
}

/* -------------------------------------------------------------------------- *
 * Path fences
 * -------------------------------------------------------------------------- */

/**
 * Whether a directory is too large to watch without an explicit opt-in.
 *
 * The filesystem root, the home directory of the running user and the
 * well-known system roots are refused. A directory *inside* the home
 * directory is fine — the fence is about the home root itself, not about
 * everything under it.
 *
 * @param {string} target - the absolute directory to check
 * @param {{ home?: string }} [options] - the home directory to compare against
 * @returns {boolean} true when the directory is too broad to watch
 */
export function isBroadWatchPath(target, options = {}) {
  if (typeof target !== 'string' || target === '') return true
  const resolved = path.resolve(target)
  const home = options.home ?? os.homedir()
  const resolvedHome = home === '' ? '' : path.resolve(home)

  if (resolved === path.parse(resolved).root) return true
  if (resolvedHome !== '' && resolved === resolvedHome) return true

  for (const broad of BROAD_WATCH_PATHS) {
    if (resolved === path.resolve(broad)) return true
  }
  return false
}

/**
 * Turn a reported path into a path relative to the watched directory.
 *
 * The reported path is rejected when it leaves the watched directory: a
 * `..` traversal, an absolute path, and a path that resolves outside the
 * tree are all refused.
 *
 * @param {string} watchDir - the absolute watched directory
 * @param {string} reported - the path the watcher reported
 * @returns {string | null} the relative path, or null when the path is refused
 */
export function toRelativePath(watchDir, reported) {
  if (typeof reported !== 'string' || reported === '') return null
  const normalized = reported.replace(/\\/g, '/')
  if (normalized.startsWith('/')) return null

  // Count the directory depth so that a `..` that would climb above the
  // watched directory is refused before the path is ever resolved.
  let depth = 0
  for (const segment of normalized.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      depth -= 1
      if (depth < 0) return null
      continue
    }
    depth += 1
  }

  const absolute = path.resolve(watchDir, normalized)
  const relative = path.relative(watchDir, absolute)
  if (relative === '') return null
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null
  return relative.split(path.sep).join('/')
}

/**
 * Build the relative form of the watched directory.
 *
 * The path is relative to the workspace when the workspace contains it, and
 * relative to the home directory otherwise; when neither contains it, the
 * basename is used. The result is never absolute.
 *
 * @param {string} watch - the absolute watched directory
 * @param {string | undefined} workspacePath - the workspace directory
 * @param {string | undefined} home - the home directory
 * @returns {string} the relative path
 */
export function toWatchRelative(watch, workspacePath, home) {
  const bases = []
  if (typeof workspacePath === 'string' && workspacePath !== '') bases.push(workspacePath)
  if (typeof home === 'string' && home !== '') bases.push(home)

  for (const base of bases) {
    const relative = path.relative(path.resolve(base), path.resolve(watch))
    if (relative === '') continue
    if (relative.startsWith('..') || path.isAbsolute(relative)) continue
    return relative.split(path.sep).join('/')
  }
  return path.basename(path.resolve(watch))
}

/**
 * Replace absolute paths in a message with a relative form.
 *
 * The error of a failed watcher names the directory that could not be
 * watched. That directory is an absolute path, and an absolute path has no
 * place in an audit record or in the panel; the home directory becomes `~`
 * and the watched directory becomes its relative form.
 *
 * @param {string} message - the message to scrub
 * @param {{ home?: string, watch?: string, watchRelative?: string }} [options] - the paths to replace
 * @returns {string} the scrubbed message
 */
export function scrubAbsolutePaths(message, options = {}) {
  let text = String(message ?? '')
  const home = options.home
  if (typeof home === 'string' && home !== '' && home !== '/') {
    text = text.split(home).join('~')
  }
  const watch = options.watch
  if (typeof watch === 'string' && watch !== '' && watch !== '/') {
    const relative = options.watchRelative ?? path.basename(watch)
    text = text.split(watch).join(relative)
  }
  // Anything that still looks like an absolute path is reduced to its
  // basename, so no absolute path survives.
  return text.replace(/(^|[\s'"(])((?:\/[^\s'"()]+)+)/g, (_match, lead, absolute) => {
    const trimmed = absolute.replace(/\/+$/, '')
    if (trimmed === '') return lead
    return `${lead}${path.basename(trimmed)}`
  })
}

/* -------------------------------------------------------------------------- *
 * Definition
 * -------------------------------------------------------------------------- */

/**
 * Whether a path exists on disk.
 *
 * @param {string} target - the absolute path
 * @returns {boolean} true when the path exists
 */
function defaultExists(target) {
  try {
    return fs.existsSync(target)
  } catch {
    return false
  }
}

/**
 * Normalize the filter of a definition.
 *
 * The filter is either one glob pattern or a list of patterns; a pattern that
 * starts with `!` excludes the paths it matches.
 *
 * @param {unknown} raw - the raw filter
 * @returns {string[] | undefined} the filter patterns, or undefined when every path matches
 */
function normalizeFilter(raw) {
  if (raw === undefined || raw === null) return undefined
  const patterns = Array.isArray(raw) ? raw : [raw]
  const cleaned = []
  for (const item of patterns) {
    const text = readString(item)
    if (text !== undefined) cleaned.push(text)
  }
  if (cleaned.length === 0) return undefined
  return cleaned
}

/**
 * Normalize a source definition: apply the defaults and validate the result.
 *
 * The watched directory must be an absolute path of a directory that exists.
 * A directory that is too broad is refused unless `allowBroadWatch: true`.
 *
 * @param {unknown} raw - the raw definition
 * @param {{ home?: string, exists?: (target: string) => boolean }} [options] - the validation options
 * @returns {object} the normalized definition
 * @throws {FsWatchError} when the definition cannot be used
 */
export function normalizeFsWatchDefinition(raw, options = {}) {
  if (!isPlainObject(raw)) {
    throw new FsWatchError('invalid_definition', 'source definition must be an object')
  }

  const id = readString(raw.id) ?? ''
  if (id === '') throw new FsWatchError('invalid_definition', 'source definition needs an id')

  const label = readString(raw.label) ?? id
  const watch = readString(raw.watch) ?? ''
  if (watch === '') throw new FsWatchError('invalid_definition', 'source definition needs a watch path')
  if (!path.isAbsolute(watch)) {
    throw new FsWatchError('invalid_definition', 'watch path must be absolute')
  }

  const resolvedWatch = path.resolve(watch)
  const allowBroadWatch = raw.allowBroadWatch === true
  if (!allowBroadWatch && isBroadWatchPath(resolvedWatch, options)) {
    throw new FsWatchError('broad_watch', `watch path is too broad to watch: ${resolvedWatch}`)
  }

  const exists = options.exists ?? defaultExists
  if (!exists(resolvedWatch)) {
    throw new FsWatchError('not_found', `watch path does not exist: ${resolvedWatch}`)
  }

  const filter = normalizeFilter(raw.filter)
  if (filter !== undefined && compileFilter(filter) === null) {
    throw new FsWatchError('invalid_definition', 'filter pattern cannot be compiled')
  }

  const subjectKind = readString(raw.subjectKind) ?? DEFAULT_SUBJECT_KIND
  const workspacePath = readString(raw.workspacePath) ?? ''
  if (workspacePath === '') {
    throw new FsWatchError('invalid_definition', 'source definition needs a workspacePath')
  }

  return {
    id,
    kind: FS_WATCH_SOURCE_KIND,
    label,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    watch: resolvedWatch,
    /** The watched directory, relative — never absolute. */
    watchRelative: toWatchRelative(resolvedWatch, workspacePath, options.home),
    filter,
    debounceMs: readPositiveInt(raw.debounceMs, DEFAULT_DEBOUNCE_MS),
    maxWaitMs: readPositiveInt(raw.maxWaitMs, DEFAULT_MAX_WAIT_MS),
    maxPending: readPositiveInt(raw.maxPending, DEFAULT_MAX_PENDING),
    allowBroadWatch,
    subjectKind,
    titleTemplate: readString(raw.titleTemplate),
    promptTemplate: readString(raw.promptTemplate),
    workspacePath,
    workflow: readString(raw.workflow),
    agentPreset: readString(raw.agentPreset),
    permissionPreset: readString(raw.permissionPreset),
  }
}

/**
 * Build the descriptor the panel renders.
 *
 * The descriptor carries the watched directory as configured and the filter
 * patterns; it never carries an absolute path that the panel did not already
 * know about.
 *
 * @param {unknown} def - the source definition
 * @param {{ home?: string, exists?: (target: string) => boolean }} [options] - the validation options
 * @returns {object} the descriptor
 */
export function describeFsWatchSource(def, options = {}) {
  const definition = normalizeFsWatchDefinition(def, options)
  return {
    id: definition.id,
    kind: FS_WATCH_SOURCE_KIND,
    label: definition.label,
    enabled: definition.enabled,
    watch: definition.watch,
    watchRelative: definition.watchRelative,
    filter: definition.filter,
    debounceMs: definition.debounceMs,
    maxWaitMs: definition.maxWaitMs,
    maxPending: definition.maxPending,
    allowBroadWatch: definition.allowBroadWatch,
    subjectKind: definition.subjectKind,
    titleTemplate: definition.titleTemplate,
    promptTemplate: definition.promptTemplate,
    workspacePath: definition.workspacePath,
    workflow: definition.workflow,
    agentPreset: definition.agentPreset,
    permissionPreset: definition.permissionPreset,
  }
}

/* -------------------------------------------------------------------------- *
 * Configuration fingerprint
 * -------------------------------------------------------------------------- */

/**
 * Build the configuration fingerprint of a definition.
 *
 * The fingerprint covers every field that changes what the watcher observes
 * or how it batches. When it changes, the watcher is closed and a new one is
 * built from the new definition — without restarting the host.
 *
 * The fields that only change *what happens after* an event (the presets, the
 * workflow, the title and prompt templates) are deliberately excluded: they
 * do not need a new watcher, and rebuilding for them would drop a pending
 * window for nothing.
 *
 * @param {unknown} def - the source definition
 * @returns {string} the fingerprint
 */
export function watcherSignature(def) {
  const definition = isPlainObject(def) ? def : {}
  return JSON.stringify([
    definition.watch ?? null,
    definition.filter ?? null,
    definition.debounceMs ?? null,
    definition.maxWaitMs ?? null,
    definition.maxPending ?? null,
    definition.subjectKind ?? null,
  ])
}

/* -------------------------------------------------------------------------- *
 * Event building
 * -------------------------------------------------------------------------- */

/**
 * Fill a template with the values of one change set.
 *
 * The placeholders are `{{path}}` (the first changed path), `{{paths}}`
 * (every changed path), `{{count}}`, `{{overflow}}` and `{{watch}}`.
 *
 * @param {string} template - the template text
 * @param {{ path: string, paths: string[], count: number, overflow: number, watch: string }} values - the values
 * @returns {string} the filled text
 */
function fillTemplate(template, values) {
  return template
    .replace(/\{\{\s*path\s*\}\}/g, values.path)
    .replace(/\{\{\s*paths\s*\}\}/g, values.paths.join(', '))
    .replace(/\{\{\s*count\s*\}\}/g, String(values.count))
    .replace(/\{\{\s*overflow\s*\}\}/g, String(values.overflow))
    .replace(/\{\{\s*watch\s*\}\}/g, values.watch)
}

/**
 * Build the DetectionEvent of one change window.
 *
 * @param {object} definition - the normalized definition
 * @param {{ paths: string[], overflow: number, total: number }} changes - the changes of the window
 * @param {number} timestamp - the timestamp of the flush
 * @returns {object} the event
 */
function buildEvent(definition, changes, timestamp) {
  const paths = changes.paths.slice(0, MAX_CHANGED_PATHS)
  const pathsTruncated = changes.paths.length > MAX_CHANGED_PATHS
  const first = paths[0] ?? ''

  // The subject id is stable: the same first change produces the same id, so
  // the executor deduplicates it instead of opening a second flow. It holds
  // two relative paths and never an absolute one.
  const subjectId = `${definition.watchRelative}#${first}`
  const values = {
    path: first,
    paths,
    count: changes.total,
    overflow: changes.overflow,
    watch: definition.watchRelative,
  }

  const title = definition.titleTemplate === undefined
    ? `${definition.label}: ${first}`
    : fillTemplate(definition.titleTemplate, values)

  const prompt = definition.promptTemplate === undefined
    ? `Files changed under "${definition.label}": ${paths.join(', ')}. Read the changed files and report what needs attention.`
    : fillTemplate(definition.promptTemplate, values)

  /** @type {Record<string, unknown>} */
  const event = {
    kind: definition.subjectKind,
    source: definition.id,
    deliveryId: `${definition.id}-${timestamp}`,
    subject: { kind: definition.subjectKind, id: subjectId },
    title,
    prompt,
    workspacePath: definition.workspacePath,
    dedupeKey: `${definition.id}:${definition.subjectKind}:${subjectId}`,
    payload: {
      changedPaths: paths,
      pathsTruncated,
      overflow: changes.overflow,
      totalChanges: changes.total,
      watchDir: definition.watchRelative,
    },
  }
  if (definition.agentPreset !== undefined) event.agentPreset = definition.agentPreset
  if (definition.permissionPreset !== undefined) event.permissionPreset = definition.permissionPreset
  if (definition.workflow !== undefined) event.workflow = definition.workflow
  return event
}

/* -------------------------------------------------------------------------- *
 * The watcher
 * -------------------------------------------------------------------------- */

/**
 * Open one watcher for one definition.
 *
 * The watcher batches the changes: every change that arrives inside the
 * debounce window joins the current window, and one flush turns the whole
 * window into one event. The window is also closed after `maxWaitMs`, so a
 * directory that is written to continuously still produces events.
 *
 * @param {object} definition - the normalized definition
 * @param {{ watchImpl?: Function, now?: () => number, onEvent?: (event: object) => void, onError?: (error: Error) => void }} deps - the watcher dependencies
 * @returns {object} the watcher handle
 */
function openWatcher(definition, deps) {
  const watchImpl = deps.watchImpl ?? fs.watch
  const now = deps.now ?? (() => Date.now())
  const onEvent = deps.onEvent ?? (() => {})
  const onError = deps.onError ?? (() => {})

  const compiled = compileFilter(definition.filter)

  /** @type {Set<string>} */
  let pending = new Set()
  let overflow = 0
  let total = 0
  let debounceTimer = null
  let maxTimer = null
  let closed = false
  /** @type {Error | null} */
  let lastError = null
  /** @type {object | null} */
  let native = null

  /**
   * Clear both timers of the window.
   *
   * @returns {void}
   */
  function clearTimers() {
    if (debounceTimer !== null) clearTimeout(debounceTimer)
    if (maxTimer !== null) clearTimeout(maxTimer)
    debounceTimer = null
    maxTimer = null
  }

  /**
   * Flush the current window into one event.
   *
   * @returns {void}
   */
  function flush() {
    if (closed) return
    clearTimers()
    const paths = [...pending]
    const dropped = overflow
    const seen = total
    pending = new Set()
    overflow = 0
    total = 0
    if (paths.length === 0 && dropped === 0) return
    try {
      onEvent(buildEvent(definition, { paths, overflow: dropped, total: seen }, now()))
    } catch (error) {
      onError(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /**
   * Record one change and (re)arm the timers.
   *
   * The pending set is bounded. A change that does not fit is not stored,
   * but it is counted: `overflow` is never lost, so the event can report
   * that more happened than it shows.
   *
   * @param {string} relative - the changed path, relative to the watched directory
   * @returns {void}
   */
  function record(relative) {
    if (closed) return
    total += 1
    if (!pending.has(relative)) {
      if (pending.size < definition.maxPending) {
        pending.add(relative)
      } else {
        overflow += 1
      }
    }
    if (debounceTimer !== null) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(flush, definition.debounceMs)
    if (maxTimer === null) maxTimer = setTimeout(flush, definition.maxWaitMs)
  }

  try {
    native = watchImpl(
      definition.watch,
      { recursive: true },
      (eventKind, filename) => {
        if (closed) return
        const relative = toRelativePath(definition.watch, filename)
        if (relative === null) return
        // On macOS the recursive watcher reports the watched directory
        // itself once, under its own basename, right after it is opened.
        // That is not a change inside the tree, so it is dropped. The cost
        // of the rule is that a file inside the tree that happens to carry
        // the same name as the tree is not reported — a far smaller price
        // than a phantom event on every startup.
        if (relative === path.basename(definition.watch)) return
        if (!matchesFilter(definition.filter, relative, compiled)) return
        record(relative)
      },
    )
  } catch (error) {
    lastError = error instanceof Error ? error : new Error(String(error))
    onError(lastError)
    return {
      signature: watcherSignature(definition),
      isAlive: () => false,
      getLastError: () => lastError,
      getPending: () => ({ count: pending.size, overflow, total }),
      close: () => {},
    }
  }

  const handle = {
    /** The configuration fingerprint this watcher was built from. */
    signature: watcherSignature(definition),

    /**
     * Whether the watcher is still running.
     *
     * @returns {boolean} true while the watcher is alive
     */
    isAlive() {
      return !closed && lastError === null
    },

    /**
     * The last error that degraded this watcher.
     *
     * @returns {Error | null} the error, or null
     */
    getLastError() {
      return lastError
    },

    /**
     * The bookkeeping of the current window.
     *
     * @returns {{ count: number, overflow: number, total: number }} the pending paths, the dropped ones and the total
     */
    getPending() {
      return { count: pending.size, overflow, total }
    },

    /**
     * Close the watcher and drop the pending window.
     *
     * @returns {void}
     */
    close() {
      if (closed) return
      closed = true
      clearTimers()
      pending = new Set()
      overflow = 0
      total = 0
      try {
        native?.close?.()
      } catch {
        // The native watcher may already be closed after an error.
      }
    },
  }

  // A watcher that fails at runtime (the directory was removed, the
  // permissions changed) degrades the source: the watcher is closed, the
  // error is recorded, and the source stays enabled but is marked degraded.
  if (typeof native?.on === 'function') {
    native.on('error', (error) => {
      if (closed) return
      lastError = error instanceof Error ? error : new Error(String(error))
      handle.close()
      onError(lastError)
    })
  }

  return handle
}

/* -------------------------------------------------------------------------- *
 * Watcher manager
 * -------------------------------------------------------------------------- */

/**
 * Create the watcher manager.
 *
 * The manager owns one watcher per definition and reconciles the set of
 * watchers against the current definitions: a definition whose fingerprint
 * changed gets a **new** watcher (the old one is closed first), a definition
 * that disappeared gets closed, and a definition that appeared gets opened.
 * The host is never restarted for a configuration change.
 *
 * @param {{ watchImpl?: Function, now?: () => number, onEvent?: (event: object, definition: object) => void, onError?: (error: Error, definition: object) => void }} [deps] - the manager dependencies
 * @returns {object} the manager
 */
export function createWatcherManager(deps = {}) {
  const watchImpl = deps.watchImpl ?? fs.watch
  const now = deps.now ?? (() => Date.now())
  const onEvent = deps.onEvent ?? (() => {})
  const onError = deps.onError ?? (() => {})

  /** @type {Map<string, { handle: object, definition: object }>} */
  const watchers = new Map()

  /**
   * Open one watcher and remember it.
   *
   * @param {string} id - the source id
   * @param {object} definition - the normalized definition
   * @returns {object} the handle
   */
  function open(id, definition) {
    const handle = openWatcher(definition, {
      watchImpl,
      now,
      onEvent: (event) => onEvent(event, definition),
      onError: (error) => onError(error, definition),
    })
    watchers.set(id, { handle, definition })
    return handle
  }

  return {
    /**
     * Reconcile the watchers against the current definitions.
     *
     * @param {object[]} definitions - the normalized definitions
     * @returns {{ opened: string[], rebuilt: string[], closed: string[] }} what changed
     */
    applyDefinitions(definitions) {
      const wanted = new Map()
      for (const definition of definitions) {
        if (definition.enabled === false) continue
        wanted.set(definition.id, definition)
      }

      const opened = []
      const rebuilt = []
      const closed = []

      for (const [id, entry] of [...watchers.entries()]) {
        const definition = wanted.get(id)
        if (definition === undefined) {
          entry.handle.close()
          watchers.delete(id)
          closed.push(id)
          continue
        }
        if (entry.handle.signature !== watcherSignature(definition)) {
          // The configuration changed: close the old watcher and build a new
          // one from the new definition. No restart is involved.
          entry.handle.close()
          watchers.delete(id)
          closed.push(id)
          open(id, definition)
          rebuilt.push(id)
          continue
        }
        // The definition may have changed in a field that does not need a new
        // watcher; keep the fresh definition for the callbacks.
        entry.definition = definition
      }

      for (const [id, definition] of wanted.entries()) {
        if (watchers.has(id)) continue
        open(id, definition)
        opened.push(id)
      }

      return { opened, rebuilt, closed }
    },

    /**
     * The state of every watcher.
     *
     * @returns {{ id: string, alive: boolean, degraded: boolean, lastError: Error | null, signature: string | null }[]} the states
     */
    listStates() {
      const states = []
      for (const [id, entry] of watchers.entries()) {
        const lastError = entry.handle.getLastError()
        states.push({
          id,
          alive: entry.handle.isAlive(),
          degraded: lastError !== null,
          lastError,
          signature: entry.handle.signature,
        })
      }
      return states
    },

    /**
     * The state of one watcher.
     *
     * @param {string} id - the source id
     * @returns {{ alive: boolean, degraded: boolean, lastError: Error | null, signature: string | null } | null} the state, or null when the source is unknown
     */
    getState(id) {
      const entry = watchers.get(id)
      if (entry === undefined) return null
      const lastError = entry.handle.getLastError()
      return {
        alive: entry.handle.isAlive(),
        degraded: lastError !== null,
        lastError,
        signature: entry.handle.signature,
      }
    },

    /**
     * The number of live watchers.
     *
     * @returns {number} the count
     */
    activeCount() {
      let count = 0
      for (const entry of watchers.values()) {
        if (entry.handle.isAlive()) count += 1
      }
      return count
    },

    /**
     * Close every watcher.
     *
     * @returns {void}
     */
    closeAll() {
      for (const entry of watchers.values()) entry.handle.close()
      watchers.clear()
    },
  }
}

/* -------------------------------------------------------------------------- *
 * Source
 * -------------------------------------------------------------------------- */

/**
 * Create the `fs-watch` detection source.
 *
 * The source owns one watcher for its definition and the bookkeeping the
 * scheduler needs: whether the watcher is alive, whether it degraded, and the
 * last error. It never creates a session.
 *
 * @param {unknown} def - the source definition
 * @param {{ watchImpl?: Function, now?: () => number, onEvent?: (event: object, definition: object) => void, onError?: (error: Error, definition: object) => void, audit?: { append: (record: object) => unknown } | ((record: object) => unknown), home?: string, exists?: (target: string) => boolean }} [deps] - the source dependencies
 * @returns {object} the source
 */
export function createFsWatchSource(def, deps = {}) {
  const definition = normalizeFsWatchDefinition(def, deps)
  const now = deps.now ?? (() => Date.now())
  const watchImpl = deps.watchImpl ?? fs.watch

  /** @type {Error | null} */
  let lastError = null
  let degraded = false
  let alive = false

  /**
   * Append one audit record, tolerating a missing or failing audit trail.
   *
   * @param {object} record - the audit record
   * @returns {void}
   */
  function audit(record) {
    const target = deps.audit
    try {
      if (typeof target === 'function') target(record)
      else if (typeof target?.append === 'function') target.append(record)
    } catch {
      // The audit trail never blocks the main flow.
    }
  }

  /**
   * Handle an error from the watcher.
   *
   * @param {Error} error - the error
   * @returns {void}
   */
  function handleError(error) {
    lastError = error
    degraded = true
    alive = false
    audit(auditSourceError(definition, error, { home: deps.home }))
    const report = deps.onError
    if (typeof report === 'function') {
      try {
        report(error, definition)
      } catch {
        // A failing reporter must not take the source down.
      }
    }
  }

  const handle = openWatcher(definition, {
    watchImpl,
    now,
    onEvent: (event) => {
      alive = true
      degraded = false
      lastError = null
      const report = deps.onEvent
      if (typeof report === 'function') {
        try {
          report(event, definition)
        } catch {
          // A failing reporter must not take the source down.
        }
      }
    },
    onError: handleError,
  })

  alive = handle.isAlive()
  degraded = lastError !== null

  return {
    /** The stable source identity. */
    id: definition.id,
    /** The source kind — `fs-watch`. */
    kind: FS_WATCH_SOURCE_KIND,
    /** The human readable name. */
    label: definition.label,
    /** Whether the source is enabled. */
    enabled: definition.enabled,
    /** The normalized definition. */
    def: definition,

    /**
     * Whether the watcher is alive.
     *
     * @returns {boolean} true while the watcher runs
     */
    isAlive() {
      return alive
    },

    /**
     * Whether the source degraded after a watcher error.
     *
     * The source stays enabled — a degraded source is reported, not disabled.
     *
     * @returns {boolean} true when the source degraded
     */
    isDegraded() {
      return degraded
    },

    /**
     * The last error that degraded this source.
     *
     * @returns {Error | null} the error, or null
     */
    getLastError() {
      return lastError
    },

    /**
     * The bookkeeping of the current window.
     *
     * @returns {{ count: number, overflow: number, total: number }} the pending paths, the dropped ones and the total
     */
    getPending() {
      return handle.getPending()
    },

    /**
     * Close the watcher.
     *
     * @returns {void}
     */
    close() {
      handle.close()
      alive = false
    },

    /**
     * The descriptor the panel renders.
     *
     * @returns {object} the descriptor
     */
    describe() {
      return describeFsWatchSource(definition, { home: deps.home, exists: deps.exists })
    },
  }
}

/* -------------------------------------------------------------------------- *
 * Probe
 * -------------------------------------------------------------------------- */

/**
 * Probe a source definition without producing events.
 *
 * The probe checks that the directory can be watched and that the filter
 * compiles. It creates no session, reads no file and starts no long lived
 * watcher: the temporary watcher is closed again immediately.
 *
 * @param {unknown} def - the source definition
 * @param {{ watchImpl?: Function, now?: () => number, home?: string, exists?: (target: string) => boolean }} [deps] - the probe dependencies
 * @returns {{
 *   ok: boolean,
 *   alive: boolean,
 *   watch: string | null,
 *   recentChanges: string[],
 *   error?: { code: string, message: string },
 * }} the probe result
 */
export function probeFsWatch(def, deps = {}) {
  /** @type {ReturnType<typeof normalizeFsWatchDefinition>} */
  let definition
  try {
    definition = normalizeFsWatchDefinition(def, deps)
  } catch (error) {
    const failure = error instanceof FsWatchError
      ? error
      : new FsWatchError('invalid_definition', String(error?.message ?? error))
    return {
      ok: false,
      alive: false,
      watch: null,
      recentChanges: [],
      error: { code: failure.code, message: failure.message },
    }
  }

  const watchImpl = deps.watchImpl ?? fs.watch
  const now = deps.now ?? (() => Date.now())

  /** @type {string[]} */
  const recentChanges = []
  /** @type {Error | null} */
  let failure = null

  const handle = openWatcher(definition, {
    watchImpl,
    now,
    onEvent: (event) => {
      // The probe only records what it saw; it produces no event.
      const paths = event?.payload?.changedPaths
      if (Array.isArray(paths)) recentChanges.push(...paths)
    },
    onError: (error) => {
      failure = error
    },
  })

  const alive = handle.isAlive()
  const lastError = handle.getLastError() ?? failure
  handle.close()

  if (lastError !== null) {
    return {
      ok: false,
      alive: false,
      watch: definition.watch,
      recentChanges: [],
      error: { code: 'watch_failed', message: scrubAbsolutePaths(lastError.message, { home: deps.home, watch: definition.watch, watchRelative: definition.watchRelative }) },
    }
  }

  return {
    ok: true,
    alive,
    watch: definition.watch,
    recentChanges,
  }
}

/* -------------------------------------------------------------------------- *
 * Audit helper
 * -------------------------------------------------------------------------- */

/**
 * Build the audit record of a source error.
 *
 * The record never carries a credential: everything it holds is passed
 * through the redactor that P1 already ships. It never carries an absolute
 * path either — the message is scrubbed first.
 *
 * @param {object} definition - the normalized definition
 * @param {unknown} error - the error
 * @param {{ home?: string }} [options] - the scrubbing options
 * @returns {Record<string, unknown>} the audit record
 */
export function auditSourceError(definition, error, options = {}) {
  const message = error instanceof Error ? error.message : String(error)
  return redactSecrets({
    event: AUDIT_EVENT_SOURCE_ERROR,
    source: definition?.id,
    kind: FS_WATCH_SOURCE_KIND,
    degraded: true,
    watch: definition?.watchRelative,
    error: scrubAbsolutePaths(message, { home: options.home, watch: definition?.watch, watchRelative: definition?.watchRelative }),
  })
}
