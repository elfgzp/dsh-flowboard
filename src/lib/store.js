/**
 * dsh-flowboard — durable ledger.
 *
 * One JSON file under `$DSH_HOME/data/flowboard/state.json` holds everything
 * the plugin must not lose while work is running: the Flows, the runs that
 * are waiting to be picked up, the dedupe index, the receipts submitted
 * by the executing agents, and the Deliveries that ask a human for a
 * decision.
 *
 * Two rules shape this module:
 *
 *  1. **A reader never sees a partial file.** A write goes to a sibling
 *     temporary file and is then renamed over the target, so the target file
 *     is always either the previous complete content or the next complete
 *     content.
 *  2. **A writer never interleaves with another writer.** Every write runs on
 *     a single promise chain, so two concurrent updates cannot interleave
 *     their read-modify-write cycles or leave a temporary file behind.
 *
 * A corrupt file is a loud failure, not a silent reset: the ledger holds
 * running work, and quietly replacing it with an empty one would lose
 * whatever it still described.
 *
 * @module dsh-flowboard/store
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

/**
 * Current ledger schema version.
 *
 * A file written by a newer version is refused rather than downgraded: the
 * newer version may hold fields this build would drop on the next write.
 */
export const STATE_VERSION = 1

/** Suffix of the sibling temporary file used by an atomic replacement. */
const TMP_SUFFIX = '.tmp'

/**
 * Error thrown when the ledger file cannot be used.
 *
 * The message names the file and the reason, because this error is the only
 * signal an operator gets that a running Flow may be unrecoverable.
 */
export class StateFileError extends Error {
  /**
   * @param {string} message - human-readable description of the failure
   * @param {{ path?: string, cause?: unknown }} [options] - the file and the underlying error
   */
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'StateFileError'
    /** @type {string | undefined} the ledger file the failure refers to */
    this.path = options.path
  }
}

/**
 * Whether a value is a plain JSON object.
 *
 * @param {unknown} value - candidate
 * @returns {boolean} true when the value is a non-null, non-array object
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Create a fresh, empty ledger.
 *
 * @returns {{
 *   version: number,
 *   flows: Record<string, unknown>,
 *   pendingRuns: Record<string, unknown>,
 *   dedupe: Record<string, unknown>,
 *   receipts: Record<string, unknown>,
 * }} an empty ledger
 */
export function emptyState() {
  return {
    version: STATE_VERSION,
    flows: {},
    pendingRuns: {},
    dedupe: {},
    receipts: {},
    deliveries: {},
  }
}

/**
 * Normalize one Flow record so a partially written record still has the
 * containers later steps expect.
 *
 * Fields this build does not know are kept untouched: a newer caller may
 * store extra facts, and dropping them would lose information.
 *
 * @param {Record<string, unknown>} flow - the stored Flow record
 * @returns {Record<string, unknown>} the normalized record
 */
function normalizeFlow(flow) {
  const normalized = { ...flow }
  if (!isPlainObject(normalized.steps)) normalized.steps = {}
  if (!Array.isArray(normalized.sessions)) normalized.sessions = []
  return normalized
}

/**
 * Migrate a parsed ledger to the current schema version.
 *
 * Version 0 is the shape before the ledger gained its `version` field; it is
 * upgraded by filling in the containers it may have been missing. Version 1 is
 * current. A higher version is refused.
 *
 * @param {unknown} raw - the parsed ledger content
 * @param {string} source - the file name used in error messages
 * @returns {Record<string, unknown>} the migrated ledger
 * @throws {StateFileError} when the content is not a usable ledger
 */
export function migrateState(raw, source = 'state file') {
  if (!isPlainObject(raw)) {
    throw new StateFileError(`${source} does not contain a JSON object`)
  }
  const rawVersion = raw.version
  const version = rawVersion === undefined ? 0 : rawVersion
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
    throw new StateFileError(`${source} has an invalid version: ${JSON.stringify(rawVersion)}`)
  }
  if (version > STATE_VERSION) {
    throw new StateFileError(
      `${source} was written by a newer version (${version}); this build understands version ${STATE_VERSION}`,
    )
  }

  const migrated = { ...raw, version: STATE_VERSION }
  for (const key of ['flows', 'pendingRuns', 'dedupe', 'receipts', 'deliveries']) {
    if (migrated[key] === undefined) migrated[key] = {}
  }
  for (const key of ['flows', 'pendingRuns', 'dedupe', 'receipts', 'deliveries']) {
    if (!isPlainObject(migrated[key])) {
      throw new StateFileError(`${source} has a malformed "${key}" section`)
    }
  }
  if (isPlainObject(migrated.flows)) {
    const flows = {}
    for (const [id, flow] of Object.entries(migrated.flows)) {
      if (!isPlainObject(flow)) {
        throw new StateFileError(`${source} has a malformed flow record for "${id}"`)
      }
      flows[id] = normalizeFlow(flow)
    }
    migrated.flows = flows
  }
  return migrated
}

/**
 * Read and migrate the ledger from disk.
 *
 * A missing file is an empty ledger, which is what a first run should see.
 * An unreadable or malformed file raises: the ledger holds running work, and
 * replacing it silently would lose it.
 *
 * @param {string} file - absolute path of the ledger file
 * @returns {Record<string, unknown>} the migrated ledger
 * @throws {StateFileError} when the file cannot be read or parsed
 */
export function readState(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyState()
    throw new StateFileError(`cannot read state file ${file}: ${error?.message ?? String(error)}`, {
      path: file,
      cause: error,
    })
  }
  if (text.trim() === '') {
    throw new StateFileError(`state file ${file} is empty`, { path: file })
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new StateFileError(`state file ${file} is not valid JSON: ${error?.message ?? String(error)}`, {
      path: file,
      cause: error,
    })
  }
  return migrateState(parsed, `state file ${file}`)
}

/**
 * Replace a file with new content, atomically.
 *
 * The content is written to a sibling temporary file and then renamed over
 * the target, so a reader sees either the old or the new content and never a
 * partial one. The temporary file is removed when anything fails, so a failed
 * write leaves no residue next to the target.
 *
 * @param {string} target - absolute path of the file to replace
 * @param {string | Uint8Array} data - the complete new content
 * @param {{ mode?: number }} [options] - file mode for the new content
 * @returns {Promise<void>} resolves once the target holds the new content
 */
export async function atomicWrite(target, data, options = {}) {
  const dir = path.dirname(target)
  await fsp.mkdir(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomBytes(4).toString('hex')}${TMP_SUFFIX}`)
  try {
    await fsp.writeFile(tmp, data, options.mode === undefined ? undefined : { mode: options.mode })
    await fsp.rename(tmp, target)
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Replace a file with new content, atomically and synchronously.
 *
 * Used for the one-time creation of a ledger file, where the caller needs the
 * file to exist as soon as the store is open.
 *
 * @param {string} target - absolute path of the file to replace
 * @param {string | Uint8Array} data - the complete new content
 * @returns {void}
 */
export function atomicWriteSync(target, data) {
  const dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomBytes(4).toString('hex')}${TMP_SUFFIX}`)
  try {
    fs.writeFileSync(tmp, data)
    fs.renameSync(tmp, target)
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      // The temporary file is already gone or unreachable; the original error matters.
    }
    throw error
  }
}

/**
 * Create a promise chain that runs tasks one after another.
 *
 * A failed task does not break the chain: the next task still runs. This is
 * what makes the store usable after a write error — the next update must
 * still be able to land.
 *
 * @returns {{
 *   enqueue: <T>(task: () => Promise<T>) => Promise<T>,
 *   idle: () => Promise<void>,
 * }} the queue
 */
export function createWriteQueue() {
  let tail = Promise.resolve()
  return {
    /**
     * Append a task to the chain.
     *
     * @template T
     * @param {() => Promise<T>} task - the work to run
     * @returns {Promise<T>} the task's result
     */
    enqueue(task) {
      const run = tail.then(task, task)
      tail = run.then(
        () => undefined,
        () => undefined,
      )
      return run
    },
    /**
     * Wait until the chain is empty.
     *
     * @returns {Promise<void>} resolves when every queued task has settled
     */
    idle() {
      return tail
    },
  }
}

/**
 * Create a Flow identifier.
 *
 * @returns {string} a fresh identifier, such as `fb-1a2b3c4d5e6f7081`
 */
export function newFlowId() {
  return `fb-${randomBytes(8).toString('hex')}`
}

/**
 * Create a run token.
 *
 * The token is what a receipt is filed under, so it must be unique per run.
 *
 * @returns {string} a fresh token, such as `fb-1a2b3c4d5e6f7081`
 */
export function newRunToken() {
  return `fb-${randomBytes(8).toString('hex')}`
}

/**
 * Open the durable ledger.
 *
 * The store owns one file. Its `state` property is the live ledger; it is
 * replaced in place on reload, so a caller that captured `store.state` keeps
 * seeing the current content.
 *
 * The returned object is the surface P1-6 and P1-9 use:
 *
 * ```js
 * const store = openStore(flowboardPaths(ctx))
 * await store.update((state) => {
 *   state.flows[id] = createFlow({ subject, workflow: 'review-loop' })
 * })
 * ```
 *
 * @param {{ stateFile: string } | string} paths - the resolved paths, or the ledger file path
 * @param {{ indent?: number, prepareCommit?: (flows: object) => Function | undefined }} [options] - formatting and internal projection hook
 * @returns {{
 *   state: Record<string, unknown>,
 *   stateFile: string,
 *   update: (mutate: (state: Record<string, unknown>) => unknown) => Promise<void>,
 *   flush: () => Promise<void>,
 *   reload: () => Promise<void>,
 *   close: () => Promise<void>,
 * }} the open store
 * @throws {StateFileError} when the ledger file exists but cannot be used
 */
export function openStore(paths, options = {}) {
  const stateFile = typeof paths === 'string' ? paths : paths?.stateFile
  if (typeof stateFile !== 'string' || stateFile === '') {
    throw new StateFileError('openStore requires a state file path')
  }
  const indent = options.indent === undefined ? 2 : options.indent

  let state = readState(stateFile)
  // A first run must leave the file in place: the ledger exists as soon as
  // the plugin is up, so an operator can see where the plugin keeps its state.
  if (!fs.existsSync(stateFile)) {
    atomicWriteSync(stateFile, `${JSON.stringify(state, null, indent)}\n`)
  }

  const queue = createWriteQueue()

  /**
   * Serialize the live state and replace the file with it.
   *
   * @returns {Promise<void>} resolves once the file holds the current state
   */
  const persist = async () => {
    const payload = `${JSON.stringify(state, null, indent)}\n`
    // Capture immutable fields before yielding to the filesystem. A failed
    // rename must leave the published projection at the last committed state.
    let publish
    try {
      publish = options.prepareCommit?.(state.flows)
    } catch {
      // An optional projection must never veto a write.
    }
    await atomicWrite(stateFile, payload)
    try {
      publish?.()
    } catch {
      // A committed write cannot be reported as a failure to its caller.
    }
  }

  /**
   * Apply a mutation to the ledger and persist the result.
   *
   * The mutation runs synchronously against the live state, so the change is
   * visible immediately. The write is queued behind every write issued before
   * it, which keeps two concurrent updates from interleaving.
   *
   * The mutation may return a replacement ledger object; returning nothing
   * keeps the current one.
   *
   * @param {(state: Record<string, unknown>) => unknown} mutate - the mutation to apply
   * @returns {Promise<void>} resolves once the change is on disk
   */
  const update = (mutate) =>
    queue.enqueue(async () => {
      const replacement = mutate(state)
      if (replacement !== undefined && replacement !== null) {
        state = migrateState(replacement, `state file ${stateFile}`)
      }
      await persist()
    })

  /**
   * Wait until every queued write has landed.
   *
   * @returns {Promise<void>} resolves when the ledger is fully written
   */
  const flush = () => queue.idle()

  /**
   * Re-read the ledger from disk.
   *
   * The reload is queued behind the pending writes, so it never observes a
   * state older than an update that was already applied. The live state is
   * replaced in place, keeping the object identity callers hold.
   *
   * @returns {Promise<void>} resolves once the live state matches the file
   */
  const reload = () =>
    queue.enqueue(async () => {
      const loaded = readState(stateFile)
      for (const key of Object.keys(state)) delete state[key]
      Object.assign(state, loaded)
    })

  /**
   * Flush the ledger and mark the store closed.
   *
   * @returns {Promise<void>} resolves once the ledger is fully written
   */
  const close = async () => {
    await flush()
  }

  return {
    /** The live ledger. */
    get state() {
      return state
    },
    /** Absolute path of the ledger file. */
    stateFile,
    update,
    flush,
    reload,
    close,
  }
}
