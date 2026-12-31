/**
 * dsh-flowboard — polling and watching scheduler.
 *
 * This module owns the *timing* of the user detection sources: when an
 * `http-poll` source is asked for its endpoint, and when an `fs-watch`
 * source is asked for its directory. It owns nothing else. The events it
 * produces travel the P1 pipeline unchanged — `normalizeEvent`, then
 * `shouldMerge`, then `executor.handleEvent` — so a polled event and a
 * loopback event are the same kind of thing to the rest of the plugin.
 *
 * ## Why there is no `schedule` service here
 *
 * The host's scheduler delivers a *prompt* into a session. That is the
 * right shape for "ask a human every morning", and the wrong shape for
 * "ask this endpoint every thirty seconds": a prompt-delivery scheduler
 * would open a session on every tick, and every one of those sessions is
 * a real conversation with a real model. The plugin already owns the
 * session lifecycle for a flow, and it must not open a second, parallel
 * one just because a timer fired. So the scheduler is a plain interval
 * per source, and the interval produces an *event*, not a prompt.
 *
 * ## The rules
 *
 *  1. **One timer per enabled source.** The timer lives inside a
 *     `ctx.effect`, so the host tears it down when the plugin unloads.
 *     It never keeps the host's event loop alive on its own: the handle
 *     is `unref`ed.
 *  2. **The first tick waits a full interval.** A plugin that restarts
 *     must not immediately hammer the upstream endpoint; it waits, and
 *     then it polls.
 *  3. **A failing source backs off.** The delay grows as
 *     `interval * 2^(failures - 1)` and is capped. A source that recovers
 *     starts over at the plain interval.
 *  4. **The backoff lives in memory.** It is a property of *this* run, not
 *     of the configuration: a restart starts a fresh backoff. The
 *     `changed` baseline is different — it is persisted in `state.json`,
 *     so a restart does not re-announce everything it saw before.
 *  5. **A disabled source stops.** Disabling a source closes its timer
 *     and its watcher; enabling it again starts them, still without an
 *     immediate first tick.
 *  6. **The configuration is hot.** `refresh()` re-reads the
 *     configuration and reconciles: only the sources whose fingerprint
 *     changed are rebuilt. The host is never restarted.
 *
 * ## The backoff, made observable
 *
 * The timer of a polling source is a plain interval of `intervalMs`. The
 * *effective* poll rate is decided inside the tick: a poll is only made
 * when enough time has passed since the last one, and the time that is
 * enough is `nextDelayMs()`. A source that failed once therefore polls
 * every `2 * interval`, one that failed twice every `4 * interval`, and
 * the cap ends the growth.
 *
 * The consequence is that the delay is a property of the *entry*, not of
 * the timer handle, so a test can read it: `getStates()` reports the
 * delay the next poll will wait for.
 *
 * @module dsh-flowboard/scheduler
 */

import {
  DEFAULT_INTERVAL_MS,
  HTTP_POLL_SOURCE_KIND,
  backoffDelay,
  createHttpPollSource,
} from './http-poll.js'
import {
  FS_WATCH_SOURCE_KIND,
  auditSourceError,
  createWatcherManager,
  normalizeFsWatchDefinition,
  watcherSignature,
} from './fs-watch.js'
import { sourceKindRegistry } from './source-kinds.js'
import './builtin-kinds.js'
import { tryNormalizeEvent } from './sources.js'

/**
 * The kind of a source that is polled over HTTP.
 *
 * The adapter owns the name: the scheduler never spells it out again.
 *
 * @type {string}
 */
export const HTTP_POLL_KIND = HTTP_POLL_SOURCE_KIND

/**
 * The kind of a source that watches a directory.
 *
 * @type {string}
 */
export const FS_WATCH_KIND = FS_WATCH_SOURCE_KIND

/**
 * The audit event of a source failure.
 *
 * The scheduler writes `source.error` itself; it never writes
 * `event.received`, because the executor owns that record.
 *
 * @type {string}
 */
export const AUDIT_EVENT_SOURCE_ERROR = 'source.error'

/**
 * The audit event of an event the pipeline refused.
 *
 * @type {string}
 */
export const AUDIT_EVENT_IGNORED = 'event.ignored'

/**
 * The default poll interval, in milliseconds.
 *
 * It is the adapter's default: the scheduler never invents one.
 *
 * @type {number}
 */
export { DEFAULT_INTERVAL_MS }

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
 * Read a trimmed non-empty string.
 *
 * @param {unknown} value - candidate
 * @returns {string | undefined} the trimmed string, or undefined
 */
function readString(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Read a positive integer.
 *
 * @param {unknown} value - candidate
 * @returns {number | undefined} the integer, or undefined
 */
function readPositiveInt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  if (!Number.isInteger(value) || value <= 0) return undefined
  return value
}

/**
 * The fingerprint of a polling source.
 *
 * It covers every field that changes *when* the source is polled or *what*
 * it reports. A changed fingerprint means the timer must be rebuilt; an
 * unchanged fingerprint means the running timer is already correct.
 *
 * @param {object} def - the source definition
 * @returns {string} the fingerprint
 */
export function pollSignature(def) {
  const definition = isPlainObject(def) ? def : {}
  return JSON.stringify([
    definition.url ?? null,
    definition.method ?? null,
    definition.intervalMs ?? null,
    definition.timeoutMs ?? null,
    definition.maxBackoffMs ?? null,
    definition.path ?? null,
    definition.condition ?? null,
    definition.subjectKind ?? null,
    definition.subjectIdPath ?? null,
    definition.titlePath ?? null,
    definition.dedupeKeyPath ?? null,
    definition.promptTemplate ?? null,
    definition.workspacePath ?? null,
    definition.workflow ?? null,
    definition.agentPreset ?? null,
    definition.permissionPreset ?? null,
    definition.model ?? null,
  ])
}

/**
 * Build the fingerprint of any source definition.
 *
 * A watching source has its own fingerprint (the one the watcher manager
 * uses); a polling source has the one above.
 *
 * @param {object} def - the source definition
 * @param {string} [kind] - the kind of the source
 * @returns {string} the fingerprint
 */
export function sourceSignature(def, kind) {
  const definition = isPlainObject(def) ? def : {}
  const resolvedKind = readString(kind) ?? readString(definition.kind) ?? ''
  const custom = sourceKindRegistry.signatureOf(resolvedKind)
  if (typeof custom === 'function') return custom(definition)
  if (resolvedKind === FS_WATCH_KIND) return watcherSignature(definition)
  return pollSignature(definition)
}

/**
 * Read the persisted baseline of one source.
 *
 * @param {object} state - the live ledger
 * @param {string} id - the source id
 * @returns {object | undefined} the stored record, or undefined
 */
function readSourceState(state, id) {
  const all = state?.sourceState
  if (!isPlainObject(all)) return undefined
  const record = all[id]
  return isPlainObject(record) ? record : undefined
}

/**
 * Build the audit record of a polling source failure.
 *
 * The record never carries a credential: the message is the one the
 * source produced, and the source scrubs its own secrets before it
 * reports a failure.
 *
 * @param {string} id - the source id
 * @param {unknown} error - the failure
 * @returns {Record<string, unknown>} the audit record
 */
function sourceErrorRecord(id, error) {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return {
    event: AUDIT_EVENT_SOURCE_ERROR,
    source: id,
    kind: HTTP_POLL_KIND,
    degraded: true,
    detail: message,
  }
}

/**
 * Create the scheduler.
 *
 * The scheduler is a plain object with a handful of operations:
 *
 * ```js
 * const scheduler = createScheduler({
 *   ctx,            // the plugin context — supplies `ctx.effect`
 *   store,          // the durable ledger — holds `state.sourceState`
 *   audit,          // the append-only trail
 *   sourcesConfig,  // the configuration store (`load()`)
 *   executor,       // the P1 executor — `handleEvent()` opens the flows
 *   sourceDefs,     // optional: the definitions to use instead of the file
 *   deps,           // optional: `fetchImpl`, `env`, `now`, `watchImpl`, `logger`
 * })
 * await scheduler.start()
 * await scheduler.refresh()   // after the configuration changed
 * scheduler.getStates()
 * scheduler.close()
 * ```
 *
 * The definitions come from `sourcesConfig.load()` when the scheduler
 * starts and from `sourceDefs` when the caller supplies them — the second
 * form exists so the tests do not need a file on disk.
 *
 * @param {object} deps - the dependencies
 * @param {object} deps.ctx - the plugin context; `ctx.effect` owns the timers
 * @param {object} deps.store - the durable ledger (`state.sourceState`)
 * @param {object} deps.audit - the audit trail (`append()`)
 * @param {object} deps.sourcesConfig - the configuration store (`load()`)
 * @param {object} deps.executor - the executor (`handleEvent()`)
 * @param {object[]} [deps.sourceDefs] - the definitions, when the caller holds them
 * @param {object} [deps.deps] - the injected collaborators
 * @param {Function} [deps.deps.fetchImpl] - the `fetch` used by `http-poll`
 * @param {object} [deps.deps.env] - the environment the token is read from
 * @param {() => number} [deps.deps.now] - the clock
 * @param {Function} [deps.deps.watchImpl] - the watcher used by `fs-watch`
 * @param {string} [deps.deps.home] - the home directory the paths are relative to
 * @param {(target: string) => boolean} [deps.deps.exists] - the existence check
 * @param {{ warn: (message: string) => void }} [deps.deps.logger] - the logger
 * @param {number} [deps.deps.maxBackoffMs] - the cap of the backoff
 * @returns {{
 *   start: () => Promise<void>,
 *   close: () => void,
 *   refresh: () => Promise<{ added: string[], removed: string[], rebuilt: string[] }>,
 *   getStates: () => object[],
 *   idle: () => Promise<void>,
 *   pollNow: (id: string) => Promise<object>,
 *   getEntry: (id: string) => object | null,
 * }} the scheduler
 */
export function createScheduler(deps = {}) {
  const ctx = deps.ctx
  const store = deps.store
  const audit = deps.audit
  const sourcesConfig = deps.sourcesConfig
  const executor = deps.executor
  const injected = isPlainObject(deps.deps) ? deps.deps : {}
  const now = typeof injected.now === 'function' ? injected.now : () => Date.now()
  const env = injected.env ?? process.env
  const logger = injected.logger ?? ctx?.logger
  const maxBackoffMs = readPositiveInt(injected.maxBackoffMs)

  if (!isPlainObject(store) || typeof store.update !== 'function') {
    throw new TypeError('createScheduler requires a store with an update() method')
  }
  if (!isPlainObject(executor) || typeof executor.handleEvent !== 'function') {
    throw new TypeError('createScheduler requires an executor with a handleEvent() method')
  }

  /**
   * The running polling sources, keyed by source id.
   *
   * @type {Map<string, object>}
   */
  const pollers = new Map()

  /**
   * The watcher manager, created on the first start.
   *
   * @type {object | null}
   */
  let watcherManager = null

  /**
   * The disposer of the effect that owns the watcher manager.
   *
   * @type {(() => void) | null}
   */
  let watcherScope = null

  /**
   * The last error of every watching source.
   *
   * @type {Map<string, string>}
   */
  const watchErrors = new Map()

  /**
   * The definitions the scheduler last reconciled against.
   *
   * @type {Map<string, object>}
   */
  let currentDefs = new Map()

  /**
   * Whether the scheduler is running.
   *
   * @type {boolean}
   */
  let started = false

  /**
   * The background work that is in flight right now.
   *
   * Every poll and every ingested event is tracked here, so `idle()` can
   * wait for the whole pipeline to settle — the tests need that to make
   * their assertions deterministic.
   *
   * @type {Set<Promise<unknown>>}
   */
  const pendingWork = new Set()

  /**
   * Track one piece of background work.
   *
   * @param {Promise<unknown>} work - the work to track
   * @returns {Promise<unknown>} the work
   */
  function track(work) {
    pendingWork.add(work)
    const settle = () => {
      pendingWork.delete(work)
    }
    void Promise.resolve(work).then(settle, settle)
    return work
  }

  /**
   * Report a failure without letting it reach the host.
   *
   * @param {string} message - what failed
   * @returns {void}
   */
  function warn(message) {
    try {
      if (typeof logger?.warn === 'function') {
        logger.warn(message)
        return
      }
    } catch {
      // A logger that throws must not become the reason the plugin failed.
    }
    console.error(`[flowboard] ${message}`)
  }

  /**
   * Append one audit record, tolerating a missing or failing trail.
   *
   * @param {Record<string, unknown>} record - the record
   * @returns {Promise<void>} resolves once the record was written
   */
  async function auditRecord(record) {
    try {
      if (typeof audit?.append === 'function') await audit.append(record)
    } catch {
      // The audit trail never blocks the main flow.
    }
  }

  /**
   * Hand one raw event to the P1 pipeline.
   *
   * The event is normalized first — the same whitelist the loopback
   * ingress uses — and then handed to the executor, which owns the
   * `event.received` record and the merge decision. The scheduler never
   * writes `event.received` itself: two writers would produce two records
   * for one event.
   *
   * @param {unknown} raw - the raw event
   * @param {string} sourceId - the source that produced it
   * @param {object} definition - the scheduler-owned source configuration
   * @returns {Promise<object>} the outcome
   */
  async function ingest(raw, sourceId, definition) {
    const normalized = tryNormalizeEvent(raw)
    if (!normalized.ok) {
      await auditRecord({
        event: AUDIT_EVENT_IGNORED,
        source: sourceId,
        detail: `the event was rejected: ${normalized.error.issues.join('; ')}`,
      })
      return { status: 'ignored', reason: 'invalid_event' }
    }
    try {
      const scheduled = definition?.id === sourceId ? definition : undefined
      return await executor.handleEvent(normalized.event, { scheduled })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      warn(`the event from the source "${sourceId}" could not be handled: ${detail}`)
      return { status: 'ignored', reason: 'executor_error', detail }
    }
  }

  /**
   * Write the baseline of one polling source into the ledger.
   *
   * The baseline is what a `changed` condition compares against, so it
   * has to survive a restart: otherwise every source with a `changed`
   * condition would re-announce everything it ever saw.
   *
   * @param {string} id - the source id
   * @param {object} values - the values of the last successful poll
   * @returns {Promise<void>} resolves once the ledger holds the baseline
   */
  async function persistValues(id, values) {
    try {
      await store.update((state) => {
        if (!isPlainObject(state.sourceState)) state.sourceState = {}
        const record = isPlainObject(state.sourceState[id]) ? { ...state.sourceState[id] } : {}
        record.values = isPlainObject(values) ? values : {}
        record.updatedAt = now()
        state.sourceState[id] = record
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      warn(`the baseline of the source "${id}" could not be stored: ${detail}`)
    }
  }

  /**
   * Record a failure of one polling source.
   *
   * @param {object} entry - the polling entry
   * @param {unknown} error - the failure
   * @param {string | null} [errorType] - the classification of the failure
   * @returns {Promise<void>} resolves once the record was written
   */
  async function recordFailure(entry, error, errorType) {
    entry.failures += 1
    entry.lastError = error instanceof Error ? error.message : String(error ?? '')
    entry.lastErrorType = errorType ?? null
    await auditRecord(sourceErrorRecord(entry.id, error))
  }

  /**
   * Run one poll of one source.
   *
   * The poll never throws: a failure is described by the state of the
   * entry, so the timer keeps running and the backoff can grow.
   *
   * @param {object} entry - the polling entry
   * @returns {Promise<object>} the outcome of the poll
   */
  async function runPoll(entry) {
    if (entry.running) return { status: 'skipped', reason: 'already_running' }
    entry.running = true
    try {
      const previous = readSourceState(store.state, entry.id)?.values
      const result = await entry.source.pollOnce({ previousValues: previous })

      if (!result.ok) {
        await recordFailure(
          entry,
          result.error ?? new Error(result.lastError ?? 'the poll failed'),
          result.errorType ?? null,
        )
        return { status: 'failed', errorType: result.errorType ?? null }
      }

      // A success clears the backoff and the error.
      entry.failures = 0
      entry.lastError = null
      entry.lastErrorType = null

      // The baseline is written before the events are handed over: an
      // event that the merge rule drops must not make the source
      // re-announce the same entry on the next poll.
      await persistValues(entry.id, result.values)

      const events = Array.isArray(result.events) ? result.events : []
      for (const event of events) {
        await ingest(event, entry.id, entry.def)
      }
      return { status: 'ok', events: events.length }
    } catch (error) {
      await recordFailure(entry, error, null)
      return { status: 'failed', errorType: null }
    } finally {
      entry.running = false
    }
  }

  /**
   * The delay before the next poll of one source.
   *
   * The delay is `interval * 2^(failures - 1)`, capped. The backoff is
   * **in memory**: it belongs to this run of the plugin, not to the
   * configuration, so a restart starts over. The baseline in
   * `state.json` is the part that survives a restart.
   *
   * @param {object} entry - the polling entry
   * @returns {number} the delay in milliseconds
   */
  function nextDelayMs(entry) {
    const interval = readPositiveInt(entry.def?.intervalMs) ?? DEFAULT_INTERVAL_MS
    const cap = readPositiveInt(entry.def?.maxBackoffMs) ?? maxBackoffMs
    return cap === undefined
      ? backoffDelay(interval, entry.failures)
      : backoffDelay(interval, entry.failures, cap)
  }

  /**
   * The interval of one polling source.
   *
   * @param {object} entry - the polling entry
   * @returns {number} the interval in milliseconds
   */
  function intervalMs(entry) {
    return readPositiveInt(entry.def?.intervalMs) ?? DEFAULT_INTERVAL_MS
  }

  /**
   * Whether the next poll is due.
   *
   * A poll is due when a full delay has passed since the last one. The
   * first poll is therefore one full interval away from the start: a
   * plugin that restarts never calls the upstream endpoint right away.
   *
   * @param {object} entry - the polling entry
   * @returns {boolean} true when the source may be polled
   */
  function isDue(entry) {
    const elapsed = Math.max(0, now() - entry.lastPollAt)
    return elapsed >= nextDelayMs(entry)
  }

  /**
   * Stop the timer of one polling source.
   *
   * @param {object} entry - the polling entry
   * @returns {void}
   */
  function stopTimer(entry) {
    if (entry.dispose !== null) {
      try {
        entry.dispose()
      } catch {
        // A disposer that throws must not stop the other sources from
        // being closed.
      }
      entry.dispose = null
    }
    entry.timer = null
  }

  /**
   * Start the timer of one polling source.
   *
   * The timer is a plain interval of `intervalMs`, owned by a
   * `ctx.effect` so the host tears it down when the plugin unloads. It
   * never keeps the host's event loop alive on its own: the handle is
   * `unref`ed.
   *
   * The *effective* poll rate is decided inside the tick — a poll is only
   * made when `nextDelayMs()` has passed — so the backoff is observable
   * without rebuilding the timer.
   *
   * @param {object} entry - the polling entry
   * @returns {void}
   */
  function startTimer(entry) {
    stopTimer(entry)

    const scope = () => {
      const timer = setInterval(() => {
        if (!started) return
        if (!isDue(entry)) return
        entry.lastPollAt = now()
        const work = track(runPoll(entry))
        entry.pending = work
        void work.finally(() => {
          if (entry.pending === work) entry.pending = null
        })
      }, intervalMs(entry))
      // The timer must not keep the host's event loop alive on its own.
      timer.unref?.()
      entry.timer = timer
      return () => clearInterval(timer)
    }
    try {
      if (typeof ctx?.effect === 'function') {
        entry.dispose = ctx.effect(scope, `flowboard: poll ${entry.id}`)
      } else {
        // Without a host context the scheduler still works; the timer is
        // then owned by the scheduler itself.
        entry.dispose = scope()
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      warn(`the timer of the source "${entry.id}" could not be started: ${detail}`)
      entry.dispose = null
    }
  }

  /**
   * Build the polling entry of one definition.
   *
   * @param {object} def - the source definition
   * @returns {object | null} the entry, or null when the definition is unusable
   */
  function createPoller(def) {
    const kind = readString(def?.kind)
    const custom = kind === undefined ? undefined : sourceKindRegistry.get(kind)
    let source
    try {
      source =
        custom !== undefined && typeof custom.createPoller === 'function'
          ? custom.createPoller(def, {
              fetchImpl: injected.fetchImpl,
              env,
              now,
              ctx: ctx ?? undefined,
              hostCtx: ctx ?? undefined,
            })
          : createHttpPollSource(def, { fetchImpl: injected.fetchImpl, env, now })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      warn(`the polling source "${def?.id}" could not be built: ${detail}`)
      return null
    }
    return {
      id: source.id,
      kind: kind ?? HTTP_POLL_KIND,
      def,
      source,
      signature: sourceSignature(def),
      failures: 0,
      lastError: null,
      lastErrorType: null,
      timer: null,
      dispose: null,
      lastPollAt: now(),
      pending: null,
      running: false,
    }
  }

  /**
   * The definitions the scheduler should reconcile against.
   *
   * The caller may hand the definitions over directly; otherwise they are
   * read from the configuration store. A configuration that cannot be read
   * is reported and yields no definitions — the scheduler then keeps the
   * sources it already runs.
   *
   * @returns {Promise<object[]>} the definitions
   */
  async function readDefinitions() {
    if (Array.isArray(deps.sourceDefs)) return deps.sourceDefs
    try {
      const config = typeof sourcesConfig?.load === 'function' ? sourcesConfig.load() : undefined
      const list = Array.isArray(config?.sources) ? config.sources : []
      return list
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      warn(`the sources configuration could not be read: ${detail}`)
      return []
    }
  }

  /**
   * The definitions that are usable: enabled, of a known kind, and free
   * of a validation error.
   *
   * A definition that carries an `error` is one the configuration could
   * not understand; it is skipped rather than half-run.
   *
   * @param {object[]} definitions - the raw definitions
   * @returns {object[]} the usable definitions
   */
  function usableDefinitions(definitions) {
    const usable = []
    for (const def of definitions) {
      if (!isPlainObject(def)) continue
      const id = readString(def.id)
      if (id === undefined) continue
      const kind = readString(def.kind)
      if (kind === undefined || !sourceKindRegistry.has(kind)) continue
      const mode = sourceKindRegistry.modeOf(kind)
      if (mode !== 'poll' && mode !== 'watch') continue
      if (def.enabled === false) continue
      if (readString(def.error) !== undefined) continue
      usable.push(def)
    }
    return usable
  }

  /**
   * The normalized watching definitions.
   *
   * A watching definition is only used when it validates: the watched
   * directory must exist, it must not be too broad, and it must name a
   * workspace. A definition that fails is reported and skipped — the
   * watcher is never opened on a path that cannot be watched.
   *
   * @param {object[]} definitions - the raw definitions
   * @returns {object[]} the normalized definitions
   */
  function normalizedWatchDefinitions(definitions) {
    const normalized = []
    for (const def of definitions) {
      try {
        normalized.push(
          normalizeFsWatchDefinition(def, { home: injected.home, exists: injected.exists }),
        )
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        warn(`the watching source "${def?.id}" could not be built: ${detail}`)
      }
    }
    return normalized
  }

  /**
   * The watcher manager, created on demand.
   *
   * @returns {object} the manager
   */
  function ensureWatcherManager() {
    if (watcherManager !== null) return watcherManager
    watcherManager = createWatcherManager({
      watchImpl: injected.watchImpl,
      now,
      onEvent: (event, definition) => {
        const id = readString(definition?.id) ?? ''
        watchErrors.delete(id)
        track(ingest(event, id, definition))
      },
      onError: (error, definition) => {
        const id = readString(definition?.id) ?? ''
        watchErrors.set(id, error instanceof Error ? error.message : String(error))
        void auditRecord(auditSourceError(definition, error, { home: injected.home }))
      },
    })
    return watcherManager
  }

  /**
   * Reconcile the running sources against the current definitions.
   *
   * Only what changed is rebuilt: a polling source whose fingerprint
   * changed gets a new timer, a source that disappeared is stopped, and
   * a source that appeared is started. The host is never restarted.
   *
   * @param {object[]} definitions - the definitions
   * @returns {{ added: string[], removed: string[], rebuilt: string[] }} what changed
   */
  function reconcile(definitions) {
    const usable = usableDefinitions(definitions)
    const wanted = new Map()
    for (const def of usable) wanted.set(readString(def.id), def)

    const added = []
    const removed = []
    const rebuilt = []

    // ① The polling sources.
    for (const [id, entry] of [...pollers.entries()]) {
      const def = wanted.get(id)
      const defKind = def === undefined ? undefined : readString(def.kind)
      const defMode = defKind === undefined ? null : sourceKindRegistry.modeOf(defKind)
      if (def === undefined || defMode !== 'poll') {
        stopTimer(entry)
        pollers.delete(id)
        removed.push(id)
        continue
      }
      const signature = sourceSignature(def)
      if (signature !== entry.signature) {
        // The configuration changed: the timer is rebuilt, and the
        // backoff starts over — a new definition is a new source.
        stopTimer(entry)
        const next = createPoller(def)
        if (next === null) {
          pollers.delete(id)
          removed.push(id)
          continue
        }
        pollers.set(id, next)
        rebuilt.push(id)
        if (started) startTimer(next)
        continue
      }
      // The definition may have changed in a field the fingerprint does
      // not cover; the fresh definition wins.
      entry.def = def
    }

    for (const [id, def] of wanted.entries()) {
      if (pollers.has(id)) continue
      if (sourceKindRegistry.modeOf(readString(def.kind) ?? '') !== 'poll') continue
      const entry = createPoller(def)
      if (entry === null) continue
      pollers.set(id, entry)
      added.push(id)
      if (started) startTimer(entry)
    }

    // ② The watching sources. The watcher manager does its own
    // reconciliation: it compares the fingerprints and rebuilds only what
    // changed.
    const watchDefs = normalizedWatchDefinitions(
      usable.filter((def) => def.kind === FS_WATCH_KIND),
    )
    if (started && watchDefs.length > 0) {
      const applied = ensureWatcherManager().applyDefinitions(watchDefs)
      for (const id of applied.opened) added.push(id)
      for (const id of applied.rebuilt) rebuilt.push(id)
      for (const id of applied.closed) removed.push(id)
    }

    currentDefs = wanted
    return { added, removed, rebuilt }
  }

  /**
   * The states of every source the scheduler knows about.
   *
   * @returns {object[]} one state per source
   */
  function getStates() {
    const states = []
    for (const [id, def] of currentDefs.entries()) {
      const entry = pollers.get(id)
      if (entry !== undefined) {
        states.push({
          id,
          kind: entry.kind ?? HTTP_POLL_KIND,
          enabled: true,
          running: entry.timer !== null,
          failures: entry.failures,
          lastError: entry.lastError,
          lastErrorType: entry.lastErrorType ?? null,
          nextDelayMs: entry.timer === null ? null : nextDelayMs(entry),
          degraded: entry.lastError !== null,
        })
        continue
      }
      const watcher = watcherManager?.getState?.(id)
      states.push({
        id,
        kind: readString(def.kind) ?? FS_WATCH_KIND,
        enabled: true,
        running: watcher?.alive === true,
        failures: 0,
        lastError: watchErrors.get(id) ?? watcher?.lastError?.message ?? null,
        lastErrorType: null,
        nextDelayMs: null,
        degraded: watcher?.degraded === true || watchErrors.has(id),
      })
    }
    return states
  }

  return {
    /**
     * Start the scheduler.
     *
     * The definitions are read once; the timers and the watchers are
     * created from them. The first tick of every source waits a full
     * interval, so a start never calls the upstream endpoint.
     *
     * @returns {Promise<void>} resolves once the scheduler is running
     */
    async start() {
      if (started) return
      started = true
      const definitions = await readDefinitions()
      reconcile(definitions)
      const watchDefs = normalizedWatchDefinitions(
        usableDefinitions(definitions).filter((def) => def.kind === FS_WATCH_KIND),
      )
      if (watchDefs.length > 0) {
        const manager = ensureWatcherManager()
        // The scope only hands the disposer back: the watchers themselves
        // are opened below, so the setup must not close them.
        const scope = () => () => {
          manager.closeAll()
        }
        try {
          if (typeof ctx?.effect === 'function') {
            watcherScope = ctx.effect(scope, 'flowboard: watchers')
          } else {
            watcherScope = scope()
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          warn(`the watchers could not be started: ${detail}`)
          watcherScope = null
        }
        manager.applyDefinitions(watchDefs)
      }
    },

    /**
     * Re-read the configuration and reconcile.
     *
     * The host is never restarted: only the sources whose fingerprint
     * changed are rebuilt.
     *
     * @returns {Promise<{ added: string[], removed: string[], rebuilt: string[] }>} what changed
     */
    async refresh() {
      const definitions = await readDefinitions()
      return reconcile(definitions)
    },

    /**
     * Stop the scheduler.
     *
     * Every timer is cleared and every watcher is closed. The baseline in
     * `state.json` is left alone: it belongs to the configuration, not to
     * the run.
     *
     * @returns {void}
     */
    close() {
      started = false
      for (const entry of pollers.values()) stopTimer(entry)
      pollers.clear()
      if (watcherScope !== null) {
        try {
          watcherScope()
        } catch {
          // A disposer that throws must not stop the other sources from
          // being closed.
        }
        watcherScope = null
      }
      watcherManager?.closeAll?.()
      watcherManager = null
      watchErrors.clear()
      currentDefs = new Map()
    },

    /**
     * The states of every source.
     *
     * @returns {object[]} one state per source
     */
    getStates,

    /**
     * Wait until every poll in flight has settled.
     *
     * The tests use it to make the pipeline deterministic: the poll a
     * timer started is awaited here, so the assertions never race the
     * event loop.
     *
     * @returns {Promise<void>} resolves when no poll is in flight
     */
    async idle() {
      // The set is drained in a loop: a poll may hand work to the
      // executor, and the executor may hand work back to the scheduler.
      //
      // The loop starts with one turn of the event loop, because a poll
      // that was just started by a timer is still waiting for its first
      // `await` to settle — the tracked promise may not exist yet.
      for (let round = 0; round < 20; round += 1) {
        await new Promise((resolve) => setImmediate(resolve))
        if (pendingWork.size === 0) continue
        const batch = [...pendingWork]
        await Promise.allSettled(batch)
        if (batch.every((work) => pendingWork.has(work))) {
          // Nothing new arrived; the work that is still tracked is stuck
          // behind something the caller does not own. Stop here rather
          // than spin forever.
          break
        }
      }
    },

    /**
     * Run one poll of one source, now.
     *
     * This is the seam the tests use to drive the pipeline without a
     * clock: it runs the same code the timer runs.
     *
     * @param {string} id - the source id
     * @returns {Promise<object>} the outcome of the poll
     */
    async pollNow(id) {
      const entry = pollers.get(id)
      if (entry === undefined) return { status: 'unknown', reason: 'unknown_source' }
      entry.lastPollAt = now()
      const work = track(runPoll(entry))
      entry.pending = work
      const outcome = await work
      if (entry.pending === work) entry.pending = null
      return outcome
    },

    /**
     * The scheduler's own view of one source.
     *
     * @param {string} id - the source id
     * @returns {object | null} the entry, or null when the source is unknown
     */
    getEntry(id) {
      return pollers.get(id) ?? null
    },
  }
}
