/**
 * dsh-flowboard — scheduler tests (P2-4).
 *
 * Zero dependencies, `node:test` only.
 *
 * Run with:
 *
 * ```sh
 * node --test test/scheduler.test.mjs
 * ```
 *
 * The suite covers the six things the scheduler promises: the first tick
 * waits a full interval, a condition decides whether an event is produced
 * at all, a failing source backs off and a recovered one starts over, a
 * disabled source stops and a changed configuration is rebuilt, the
 * `changed` baseline survives in the ledger, and the whole thing works
 * when it is wired into the host assembly.
 *
 * The clock is fake — `node:test`'s mocked timers drive both the interval
 * and the wall clock — and the `fetch` is fake, so no test waits on a real
 * timer and no test reaches the network.
 *
 * @module dsh-flowboard/test/scheduler
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mock } from 'node:test'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  AUDIT_EVENT_SOURCE_ERROR,
  FS_WATCH_KIND,
  HTTP_POLL_KIND,
  createScheduler,
  pollSignature,
} from '../src/lib/scheduler.js'
import { openStore } from '../src/lib/store.js'

/* -------------------------------------------------------------------------- *
 * Fixtures
 * -------------------------------------------------------------------------- */

/**
 * Enable the mocked timers for one test.
 *
 * The clock is mocked too, so `Date.now()` moves with the tick and the
 * scheduler's own "is a poll due" check sees the same time as the timer.
 *
 * @param {import('node:test').TestContext} t - the test context
 * @returns {void}
 */
function useMockTimers(t) {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  t.after(() => mock.timers.reset())
}

/**
 * Let the event loop drain the promises the poll started.
 *
 * The mocked clock freezes the timers, but the promises the poll awaits
 * still settle on the microtask queue; a turn of the event loop is enough
 * for them to finish.
 *
 * @returns {Promise<void>} resolves when the loop drained
 */
async function drain() {
  for (let index = 0; index < 5; index += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/**
 * A `fetch` that answers with a fixed document, and counts its calls.
 *
 * @param {object | ((call: number) => object)} document - the body, or a function of the call number
 * @returns {{ impl: Function, calls: string[], bodies: object[] }} the fake
 */
function createFetch(document) {
  const calls = []
  const bodies = []
  const impl = async (url) => {
    calls.push(url)
    const body = typeof document === 'function' ? document(calls.length) : document
    bodies.push(body)
    const text = JSON.stringify(body)
    return {
      status: 200,
      headers: {
        get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json' : undefined),
      },
      async text() {
        return text
      },
    }
  }
  return { impl, calls, bodies }
}

/**
 * A `fetch` that always fails.
 *
 * @param {string} [message] - the failure message
 * @returns {{ impl: Function, calls: number[] }} the fake
 */
function createFailingFetch(message = 'the endpoint is unreachable') {
  const calls = []
  const impl = async () => {
    calls.push(1)
    throw new Error(message)
  }
  return { impl, calls }
}

/**
 * A fake audit trail that keeps every line in memory.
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
 * A fake executor that records every event it is handed.
 *
 * @param {object} [options] - the options
 * @param {boolean} [options.fail] - whether `handleEvent()` throws
 * @returns {object} the fake executor
 */
function createFakeExecutor(options = {}) {
  const events = []
  return {
    events,
    async handleEvent(event) {
      if (options.fail === true) throw new Error('the executor refused the event')
      events.push(event)
      return { status: 'started', flowId: `flow-${events.length}` }
    },
  }
}

/**
 * A store backed by a file.
 *
 * @param {string} dir - the directory the ledger lives in
 * @returns {{ store: object, stateFile: string }} the store and its file
 */
function createStore(dir) {
  const stateFile = path.join(dir, 'state.json')
  return { store: openStore(stateFile), stateFile }
}

/**
 * A fake watcher that lets the test drive the changes.
 *
 * @param {string} target - the watched directory
 * @param {object} options - the watcher options
 * @param {Function} callback - the change callback
 * @returns {object} the fake watcher
 */
function createFakeWatcher(target, options, callback) {
  const listeners = new Map()
  return {
    target,
    recursive: options?.recursive === true,
    closed: false,
    on(event, listener) {
      const existing = listeners.get(event)
      if (existing === undefined) listeners.set(event, [listener])
      else existing.push(listener)
      return this
    },
    emit(filename) {
      if (this.closed) return
      if (typeof callback === 'function') callback('change', filename)
      for (const listener of listeners.get('change') ?? []) listener('change', filename)
    },
    fail(error) {
      if (this.closed) return
      for (const listener of listeners.get('error') ?? []) listener(error)
    },
    close() {
      this.closed = true
    },
  }
}

/**
 * A `watchImpl` that hands out fake watchers.
 *
 * @returns {{ impl: Function, instances: object[], calls: object[] }} the fake
 */
function createFakeWatchImpl() {
  const instances = []
  const calls = []
  const impl = (target, options, callback) => {
    calls.push({ target, recursive: options?.recursive === true })
    const watcher = createFakeWatcher(target, options, callback)
    instances.push(watcher)
    return watcher
  }
  return { impl, instances, calls }
}

/**
 * Build a polling source definition.
 *
 * @param {object} [overrides] - fields to override
 * @returns {object} the definition
 */
function pollDef(overrides = {}) {
  return {
    id: 'poll-1',
    kind: HTTP_POLL_KIND,
    label: 'Build server',
    enabled: true,
    url: 'https://example.test/api/items',
    method: 'GET',
    intervalMs: 5000,
    timeoutMs: 10000,
    path: '$.data.items',
    subjectKind: 'issue',
    subjectIdPath: '$.id',
    workspacePath: '/tmp/flowboard-workspace',
    ...overrides,
  }
}

/**
 * Build a watching source definition.
 *
 * @param {object} [overrides] - fields to override
 * @returns {object} the definition
 */
function watchDef(overrides = {}) {
  return {
    id: 'watch-1',
    kind: FS_WATCH_KIND,
    label: 'Workspace watch',
    enabled: true,
    watch: '/tmp/flowboard-watch',
    workspacePath: '/tmp/flowboard-workspace',
    subjectKind: 'file',
    debounceMs: 30,
    ...overrides,
  }
}

/**
 * Build a scheduler over the given definitions.
 *
 * @param {object} options - the options
 * @param {object[]} options.defs - the definitions
 * @param {Function} [options.fetchImpl] - the fake `fetch`
 * @param {Function} [options.watchImpl] - the fake watcher
 * @param {object} [options.executor] - the fake executor
 * @param {string} [options.dir] - the directory the ledger lives in
 * @returns {object} the fixture
 */
function createFixture(options) {
  const dir = options.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-scheduler-'))
  const { store, stateFile } = createStore(dir)
  const audit = createFakeAudit()
  const executor = options.executor ?? createFakeExecutor()
  const effects = []

  // The host context: `ctx.effect` owns a scope and hands back its
  // disposer, exactly like the cordis fiber does.
  const ctx = {
    effect(execute, label) {
      const dispose = execute()
      const wrapped = () => {
        if (typeof dispose === 'function') dispose()
      }
      effects.push({ label, wrapped })
      return wrapped
    },
  }

  const scheduler = createScheduler({
    ctx,
    store,
    audit,
    executor,
    sourceDefs: options.defs,
    deps: {
      fetchImpl: options.fetchImpl,
      watchImpl: options.watchImpl,
      now: () => Date.now(),
      env: {},
      home: dir,
      exists: () => true,
      logger: { warn: () => {} },
    },
  })

  return {
    dir,
    store,
    stateFile,
    audit,
    executor,
    effects,
    scheduler,
    cleanup() {
      scheduler.close()
      for (const effect of effects.splice(0)) effect.wrapped()
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

/**
 * Advance the mocked clock and let the promises settle.
 *
 * @param {object} scheduler - the scheduler whose work must settle
 * @param {number} ms - how far the clock moves
 * @returns {Promise<void>} resolves when the work settled
 */
async function tick(scheduler, ms) {
  mock.timers.tick(ms)
  await scheduler.idle()
}

/* -------------------------------------------------------------------------- *
 * ① The interval — the first tick waits a full interval
 * -------------------------------------------------------------------------- */

test('the first tick waits a full interval', async (t) => {
  useMockTimers(t)
  const fetch = createFetch({ data: { items: [{ id: 'a' }] } })
  const fixture = createFixture({ defs: [pollDef()], fetchImpl: fetch.impl })
  try {
    await fixture.scheduler.start()

    assert.equal(fetch.calls.length, 0, 'the start does not call the endpoint')

    // One tick before the interval is over: still nothing.
    await tick(fixture.scheduler, 4999)
    assert.equal(fetch.calls.length, 0, 'nothing is polled before the interval is over')

    // The interval is over: the source is polled.
    await tick(fixture.scheduler, 1)
    assert.equal(fetch.calls.length, 1, 'the source is polled once the interval is over')
  } finally {
    fixture.cleanup()
  }
})

test('the source keeps polling at its interval', async (t) => {
  useMockTimers(t)
  const fetch = createFetch({ data: { items: [{ id: 'a' }] } })
  const fixture = createFixture({ defs: [pollDef()], fetchImpl: fetch.impl })
  try {
    await fixture.scheduler.start()

    for (let index = 0; index < 3; index += 1) {
      await tick(fixture.scheduler, 5000)
    }

    assert.equal(fetch.calls.length, 3, 'one poll per interval')
  } finally {
    fixture.cleanup()
  }
})

/* -------------------------------------------------------------------------- *
 * ② The condition — an event only when the condition holds
 * -------------------------------------------------------------------------- */

test('a changed condition builds a baseline first and only then fires', async (t) => {
  useMockTimers(t)
  const fetch = createFetch((call) => ({
    data: { items: [{ id: 'a', status: call === 1 ? 'open' : 'closed' }] },
  }))
  const fixture = createFixture({
    defs: [pollDef({ condition: { path: '$.status', op: 'changed' } })],
    fetchImpl: fetch.impl,
  })
  try {
    await fixture.scheduler.start()

    // The first poll only establishes the baseline.
    await tick(fixture.scheduler, 5000)
    assert.equal(fixture.executor.events.length, 0, 'the first poll produces no event')

    // The baseline is in the ledger.
    const stored = fixture.store.state.sourceState['poll-1']
    assert.ok(stored, 'the baseline is written to the ledger')
    assert.equal(stored.values.a, 'open')

    // The second poll sees a different value: an event.
    await tick(fixture.scheduler, 5000)
    assert.equal(fixture.executor.events.length, 1, 'a changed value produces one event')
    assert.equal(fixture.executor.events[0].source, 'poll-1')
    assert.equal(fixture.executor.events[0].subject.id, 'a')
  } finally {
    fixture.cleanup()
  }
})

test('an unchanged value produces no event', async (t) => {
  useMockTimers(t)
  const fetch = createFetch({ data: { items: [{ id: 'a', status: 'open' }] } })
  const fixture = createFixture({
    defs: [pollDef({ condition: { path: '$.status', op: 'changed' } })],
    fetchImpl: fetch.impl,
  })
  try {
    await fixture.scheduler.start()
    for (let index = 0; index < 3; index += 1) {
      await tick(fixture.scheduler, 5000)
    }
    assert.equal(fixture.executor.events.length, 0, 'the same value never produces an event')
  } finally {
    fixture.cleanup()
  }
})

test('a condition that never holds produces no event', async (t) => {
  useMockTimers(t)
  const fetch = createFetch({ data: { items: [{ id: 'a', status: 'open' }] } })
  const fixture = createFixture({
    defs: [pollDef({ condition: { path: '$.status', op: 'eq', value: 'closed' } })],
    fetchImpl: fetch.impl,
  })
  try {
    await fixture.scheduler.start()
    await tick(fixture.scheduler, 5000)
    assert.equal(fixture.executor.events.length, 0, 'an unmatched entry produces no event')
  } finally {
    fixture.cleanup()
  }
})

/* -------------------------------------------------------------------------- *
 * ③ The backoff — failures grow the delay, success clears it
 * -------------------------------------------------------------------------- */

test('consecutive failures grow the delay and the cap ends it', async (t) => {
  useMockTimers(t)
  const fetch = createFailingFetch()
  const fixture = createFixture({
    defs: [pollDef({ intervalMs: 5000, maxBackoffMs: 20000 })],
    fetchImpl: fetch.impl,
  })
  try {
    await fixture.scheduler.start()
    const entry = fixture.scheduler.getEntry('poll-1')

    assert.equal(entry.failures, 0)
    assert.equal(fixture.scheduler.getStates()[0].nextDelayMs, 5000, 'the first delay is the plain interval')

    // One failure: the delay is still the interval. The growth starts at
    // the second failure, which is the `2^(failures - 1)` rule the poll
    // source uses.
    await tick(fixture.scheduler, 5000)
    assert.equal(entry.failures, 1)
    assert.equal(fixture.scheduler.getStates()[0].nextDelayMs, 5000, 'the first failure keeps the interval')

    // Two failures: the delay doubles.
    await tick(fixture.scheduler, 5000)
    assert.equal(entry.failures, 2)
    assert.equal(fixture.scheduler.getStates()[0].nextDelayMs, 10000, 'the delay is doubled')

    // Three failures: it doubles again.
    await tick(fixture.scheduler, 10000)
    assert.equal(entry.failures, 3)
    assert.equal(fixture.scheduler.getStates()[0].nextDelayMs, 20000, 'the delay is doubled again')

    // Four failures: the cap ends the growth.
    await tick(fixture.scheduler, 20000)
    assert.equal(entry.failures, 4)
    assert.equal(fixture.scheduler.getStates()[0].nextDelayMs, 20000, 'the delay is capped')
  } finally {
    fixture.cleanup()
  }
})

test('a failing source is polled less often as the backoff grows', async (t) => {
  useMockTimers(t)
  const fetch = createFailingFetch()
  const fixture = createFixture({
    defs: [pollDef({ intervalMs: 5000, maxBackoffMs: 20000 })],
    fetchImpl: fetch.impl,
  })
  try {
    await fixture.scheduler.start()

    // The first poll happens after one interval.
    await tick(fixture.scheduler, 5000)
    assert.equal(fetch.calls.length, 1)

    // The second one too: the first failure keeps the plain interval.
    await tick(fixture.scheduler, 5000)
    assert.equal(fetch.calls.length, 2)

    // Now the backoff is 10s: the tick at 15s finds the delay is not over.
    await tick(fixture.scheduler, 5000)
    assert.equal(fetch.calls.length, 2, 'the poll waits out the backoff')

    // The tick at 20s finds the delay over.
    await tick(fixture.scheduler, 5000)
    assert.equal(fetch.calls.length, 3, 'the poll happens once the backoff is over')
  } finally {
    fixture.cleanup()
  }
})

test('a failure is audited as a source error', async (t) => {
  useMockTimers(t)
  const fetch = createFailingFetch('the endpoint refused the connection')
  const fixture = createFixture({ defs: [pollDef()], fetchImpl: fetch.impl })
  try {
    await fixture.scheduler.start()
    await tick(fixture.scheduler, 5000)

    const errors = fixture.audit.lines.filter((line) => line.event === AUDIT_EVENT_SOURCE_ERROR)
    assert.equal(errors.length, 1, 'the failure is recorded once')
    assert.equal(errors[0].source, 'poll-1')
    assert.equal(errors[0].degraded, true)

    // The scheduler never writes `event.received` — the executor owns it.
    const received = fixture.audit.lines.filter((line) => line.event === 'event.received')
    assert.equal(received.length, 0, 'the scheduler does not write the received record')
  } finally {
    fixture.cleanup()
  }
})

test('a recovered source starts over at the plain interval', async (t) => {
  useMockTimers(t)
  let failing = true
  const impl = async () => {
    if (failing) throw new Error('the endpoint is unreachable')
    const text = JSON.stringify({ data: { items: [{ id: 'a' }] } })
    return {
      status: 200,
      headers: {
        get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json' : undefined),
      },
      async text() {
        return text
      },
    }
  }
  const fixture = createFixture({ defs: [pollDef()], fetchImpl: impl })
  try {
    await fixture.scheduler.start()
    const entry = fixture.scheduler.getEntry('poll-1')

    // Three failures: the delay is four times the interval.
    await tick(fixture.scheduler, 5000)
    await tick(fixture.scheduler, 5000)
    await tick(fixture.scheduler, 10000)
    assert.equal(entry.failures, 3)
    assert.equal(fixture.scheduler.getStates()[0].nextDelayMs, 20000)

    // The endpoint recovers.
    failing = false
    await tick(fixture.scheduler, 20000)

    assert.equal(entry.failures, 0, 'the failure count is cleared')
    assert.equal(fixture.scheduler.getStates()[0].nextDelayMs, 5000, 'the delay is the plain interval again')
    assert.equal(fixture.scheduler.getStates()[0].lastError, null)
    assert.equal(fixture.executor.events.length, 1, 'the recovered poll produces its event')
  } finally {
    fixture.cleanup()
  }
})

/* -------------------------------------------------------------------------- *
 * ④ The configuration — a disabled source stops, a changed one is rebuilt
 * -------------------------------------------------------------------------- */

test('a disabled source never polls', async (t) => {
  useMockTimers(t)
  const fetch = createFetch({ data: { items: [{ id: 'a' }] } })
  const fixture = createFixture({
    defs: [pollDef({ enabled: false })],
    fetchImpl: fetch.impl,
  })
  try {
    await fixture.scheduler.start()
    await tick(fixture.scheduler, 60000)

    assert.equal(fetch.calls.length, 0, 'a disabled source is never polled')
    assert.equal(fixture.scheduler.getStates().length, 0, 'a disabled source is not known')
  } finally {
    fixture.cleanup()
  }
})

test('a source that is disabled while running stops', async (t) => {
  useMockTimers(t)
  const fetch = createFetch({ data: { items: [{ id: 'a' }] } })
  const defs = [pollDef()]
  const fixture = createFixture({ defs, fetchImpl: fetch.impl })
  try {
    await fixture.scheduler.start()
    assert.equal(fixture.scheduler.getStates().length, 1)

    // The panel disables the source.
    defs[0].enabled = false
    const applied = await fixture.scheduler.refresh()
    assert.deepEqual(applied.removed, ['poll-1'], 'the source is removed')

    await tick(fixture.scheduler, 60000)

    assert.equal(fetch.calls.length, 0, 'the stopped source never polls')
    assert.equal(fixture.scheduler.getStates().length, 0)
  } finally {
    fixture.cleanup()
  }
})

test('a changed definition is rebuilt and an unchanged one is left alone', async (t) => {
  useMockTimers(t)
  const fetch = createFetch({ data: { items: [{ id: 'a' }] } })
  const defs = [pollDef()]
  const fixture = createFixture({ defs, fetchImpl: fetch.impl })
  try {
    await fixture.scheduler.start()
    const first = fixture.scheduler.getEntry('poll-1')

    // The same definition: nothing is rebuilt.
    const same = await fixture.scheduler.refresh()
    assert.deepEqual(same.rebuilt, [])
    assert.equal(fixture.scheduler.getEntry('poll-1'), first, 'the entry is the same one')

    // A changed URL: the source is rebuilt.
    defs[0] = pollDef({ url: 'https://example.test/api/other' })
    const changed = await fixture.scheduler.refresh()
    assert.deepEqual(changed.rebuilt, ['poll-1'], 'the source is rebuilt')
    assert.notEqual(fixture.scheduler.getEntry('poll-1'), first, 'a new entry is built')

    // The rebuilt source polls the new URL.
    await tick(fixture.scheduler, 5000)
    assert.equal(fetch.calls[0], 'https://example.test/api/other')
  } finally {
    fixture.cleanup()
  }
})

test('a new source is picked up by a refresh', async (t) => {
  useMockTimers(t)
  const fetch = createFetch({ data: { items: [{ id: 'a' }] } })
  const defs = []
  const fixture = createFixture({ defs, fetchImpl: fetch.impl })
  try {
    await fixture.scheduler.start()
    assert.equal(fixture.scheduler.getStates().length, 0)

    defs.push(pollDef())
    const applied = await fixture.scheduler.refresh()
    assert.deepEqual(applied.added, ['poll-1'])
    assert.equal(fixture.scheduler.getStates().length, 1)
  } finally {
    fixture.cleanup()
  }
})

test('the fingerprint of a polling source covers the fields that matter', () => {
  const base = pollDef()
  assert.equal(pollSignature(base), pollSignature(pollDef()))
  assert.notEqual(pollSignature(base), pollSignature(pollDef({ url: 'https://example.test/other' })))
  assert.notEqual(pollSignature(base), pollSignature(pollDef({ intervalMs: 6000 })))
  assert.notEqual(
    pollSignature(base),
    pollSignature(pollDef({ condition: { path: '$.a', op: 'eq', value: 1 } })),
  )
  // A label does not change what the source reports, so it does not
  // rebuild the timer.
  assert.equal(pollSignature(base), pollSignature(pollDef({ label: 'Another name' })))
})

/* -------------------------------------------------------------------------- *
 * ⑤ The ledger — the baseline survives
 * -------------------------------------------------------------------------- */

test('the baseline is written to the ledger and survives a restart', async (t) => {
  useMockTimers(t)
  const fetch = createFetch({ data: { items: [{ id: 'a', status: 'open' }] } })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-scheduler-'))
  try {
    const first = createFixture({
      defs: [pollDef({ condition: { path: '$.status', op: 'changed' } })],
      fetchImpl: fetch.impl,
      dir,
    })
    await first.scheduler.start()
    await tick(first.scheduler, 5000)
    assert.equal(first.executor.events.length, 0, 'the first poll only builds the baseline')
    first.scheduler.close()

    // The ledger holds the baseline.
    const stored = JSON.parse(fs.readFileSync(first.stateFile, 'utf8'))
    assert.ok(stored.sourceState, 'the ledger holds a source state section')
    assert.equal(stored.sourceState['poll-1'].values.a, 'open')

    // A new run of the plugin reads the baseline back.
    const second = createFixture({
      defs: [pollDef({ condition: { path: '$.status', op: 'changed' } })],
      fetchImpl: fetch.impl,
      dir,
    })
    await second.scheduler.start()
    await tick(second.scheduler, 5000)
    assert.equal(second.executor.events.length, 0, 'the baseline survives: the same value fires nothing')
    second.scheduler.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

/* -------------------------------------------------------------------------- *
 * ⑥ The watching source
 * -------------------------------------------------------------------------- */

test('a watching source turns a change into an event', async (t) => {
  useMockTimers(t)
  const { impl, instances } = createFakeWatchImpl()
  const watchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-scheduler-'))
  const fixture = createFixture({
    defs: [watchDef({ watch: watchDir })],
    watchImpl: impl,
  })
  try {
    await fixture.scheduler.start()
    assert.equal(instances.length, 1, 'one watcher is opened')

    instances[0].emit('notes.md')
    await tick(fixture.scheduler, 30)

    assert.equal(fixture.executor.events.length, 1, 'the change produced one event')
    assert.equal(fixture.executor.events[0].source, 'watch-1')
    assert.deepEqual(fixture.executor.events[0].payload.changedPaths, ['notes.md'])
  } finally {
    fixture.cleanup()
    fs.rmSync(watchDir, { recursive: true, force: true })
  }
})

test('a watching source that fails is audited and degraded', async (t) => {
  useMockTimers(t)
  const { impl, instances } = createFakeWatchImpl()
  const watchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-scheduler-'))
  const fixture = createFixture({
    defs: [watchDef({ watch: watchDir })],
    watchImpl: impl,
  })
  try {
    await fixture.scheduler.start()

    instances[0].fail(new Error('the watched directory disappeared'))
    await drain()

    const errors = fixture.audit.lines.filter((line) => line.event === AUDIT_EVENT_SOURCE_ERROR)
    assert.equal(errors.length, 1, 'the failure is recorded')
    assert.equal(errors[0].source, 'watch-1')

    const state = fixture.scheduler.getStates()[0]
    assert.equal(state.degraded, true, 'the source is degraded')
  } finally {
    fixture.cleanup()
    fs.rmSync(watchDir, { recursive: true, force: true })
  }
})

test('a watching source is rebuilt when its definition changes', async (t) => {
  useMockTimers(t)
  const { impl, instances } = createFakeWatchImpl()
  const watchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-scheduler-'))
  const defs = [watchDef({ watch: watchDir })]
  const fixture = createFixture({ defs, watchImpl: impl })
  try {
    await fixture.scheduler.start()
    assert.equal(instances.length, 1)

    // The same definition: nothing is rebuilt.
    await fixture.scheduler.refresh()
    assert.equal(instances.length, 1, 'the watcher is left alone')

    // A changed debounce: the watcher is rebuilt.
    defs[0] = watchDef({ watch: watchDir, debounceMs: 90 })
    const applied = await fixture.scheduler.refresh()
    assert.deepEqual(applied.rebuilt, ['watch-1'])
    assert.equal(instances.length, 2, 'a new watcher is opened')
    assert.equal(instances[0].closed, true, 'the old watcher is closed')
  } finally {
    fixture.cleanup()
    fs.rmSync(watchDir, { recursive: true, force: true })
  }
})

/* -------------------------------------------------------------------------- *
 * ⑦ The assembly — the whole thing, wired together
 * -------------------------------------------------------------------------- */

test('the scheduler is wired to the host assembly and the event reaches the pipeline', async (t) => {
  useMockTimers(t)
  const fetch = createFetch({ data: { items: [{ id: 'a' }] } })
  const { impl: watchImpl } = createFakeWatchImpl()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-scheduler-'))
  try {
    const { store } = createStore(dir)
    const audit = createFakeAudit()
    const executor = createFakeExecutor()
    const effects = []

    // The host context: `ctx.effect` owns a scope and hands back its
    // disposer, exactly like the cordis fiber does.
    const ctx = {
      effect(execute, label) {
        const dispose = execute()
        const wrapped = () => {
          if (typeof dispose === 'function') dispose()
        }
        effects.push({ label, wrapped })
        return wrapped
      },
    }

    const scheduler = createScheduler({
      ctx,
      store,
      audit,
      executor,
      sourceDefs: [pollDef()],
      deps: {
        fetchImpl: fetch.impl,
        watchImpl,
        now: () => Date.now(),
        env: {},
        logger: { warn: () => {} },
      },
    })

    await scheduler.start()
    assert.equal(effects.length, 1, 'the timer lives in an effect')
    assert.match(effects[0].label, /poll-1/)

    // The first tick waits a full interval.
    assert.equal(fetch.calls.length, 0)
    await tick(scheduler, 5000)

    assert.equal(fetch.calls.length, 1, 'the source is polled')
    assert.equal(executor.events.length, 1, 'the event reached the pipeline')
    assert.equal(executor.events[0].source, 'poll-1')

    // The host unloads the plugin: the effect's disposer stops the timer.
    effects[0].wrapped()
    scheduler.close()
    await tick(scheduler, 60000)
    assert.equal(fetch.calls.length, 1, 'the timer is gone after the unload')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the scheduler refuses to run without a store or an executor', () => {
  assert.throws(
    () => createScheduler({ executor: createFakeExecutor() }),
    /store with an update\(\) method/,
  )
  assert.throws(
    () => createScheduler({ store: { update: async () => {} } }),
    /executor with a handleEvent\(\) method/,
  )
})
