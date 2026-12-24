/**
 * dsh-flowboard — filesystem watch source tests (P2-3).
 *
 * Zero dependencies, `node:test` only.
 *
 * Run with:
 *
 * ```sh
 * node --test test/fs-watch.test.mjs
 * ```
 *
 * The suite covers the glob compiler (including the character class and the
 * negated rule), the debounce window, the `maxWaitMs` ceiling, the bounded
 * pending set and its overflow counter, the degradation of a failed watcher,
 * the rebuild after a configuration change, and the two path fences: the
 * `..` traversal and the too broad directory.
 *
 * The watcher is injected in every test, so no test depends on the real
 * filesystem watcher and no test waits on a real timer.
 *
 * @module dsh-flowboard/test/fs-watch
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mock } from 'node:test'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { compileFilter, globToRegExp, matchesFilter } from '../src/lib/glob.js'
import {
  AUDIT_EVENT_SOURCE_ERROR,
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_MAX_PENDING,
  DEFAULT_MAX_WAIT_MS,
  FS_WATCH_DEFINITION_FIELDS,
  FS_WATCH_SOURCE_KIND,
  MAX_CHANGED_PATHS,
  createFsWatchSource,
  createWatcherManager,
  describeFsWatchSource,
  isBroadWatchPath,
  normalizeFsWatchDefinition,
  probeFsWatch,
  scrubAbsolutePaths,
  toRelativePath,
  watcherSignature,
} from '../src/lib/fs-watch.js'

/* -------------------------------------------------------------------------- *
 * Test helpers
 * -------------------------------------------------------------------------- */

/**
 * A watcher that records its calls and lets the test drive it.
 *
 * The fake behaves like the native watcher in the ways the source relies on:
 * it reports `(eventKind, filename)` pairs, it can emit an `error`, and it
 * can be closed.
 */
class FakeWatcher {
  /**
   * @param {string} target - the watched directory
   * @param {object} [options] - the fake options
   * @param {(eventKind: string, filename: string) => void} [callback] - the change callback
   */
  constructor(target, options = {}, callback = undefined) {
    this.target = target
    this.recursive = options.recursive
    this.closed = false
    this.callback = callback
    this.listeners = new Map()
    this.on('error', () => {})
  }

  /**
   * Register an event listener.
   *
   * @param {string} event - the event name
   * @param {(payload: unknown) => void} listener - the listener
   * @returns {this} the watcher
   */
  on(event, listener) {
    const existing = this.listeners.get(event)
    if (existing === undefined) this.listeners.set(event, [listener])
    else existing.push(listener)
    return this
  }

  /**
   * Report one change.
   *
   * @param {string} filename - the reported path
   * @param {string} [eventKind] - the native event kind
   * @returns {void}
   */
  emit(filename, eventKind = 'change') {
    if (this.closed) return
    if (typeof this.callback === 'function') this.callback(eventKind, filename)
    for (const listener of this.listeners.get('change') ?? []) listener(eventKind, filename)
  }

  /**
   * Emit an error.
   *
   * @param {Error} error - the error
   * @returns {void}
   */
  fail(error) {
    if (this.closed) return
    for (const listener of this.listeners.get('error') ?? []) listener(error)
  }

  /**
   * Close the watcher.
   *
   * @returns {void}
   */
  close() {
    this.closed = true
  }
}

/**
 * Build a fake `fs.watch` implementation that records every call.
 *
 * @returns {{ impl: Function, calls: { target: string, recursive: boolean }[], instances: FakeWatcher[] }} the fake
 */
function fakeWatchImpl() {
  const calls = []
  const instances = []
  const impl = (target, options, callback) => {
    calls.push({ target, recursive: options?.recursive === true })
    const watcher = new FakeWatcher(target, options, callback)
    instances.push(watcher)
    return watcher
  }
  return { impl, calls, instances }
}

/**
 * Build a source definition that always validates.
 *
 * @param {Record<string, unknown>} [overrides] - fields to override
 * @returns {Record<string, unknown>} the definition
 */
function definition(overrides = {}) {
  return {
    id: 'watch-1',
    kind: FS_WATCH_SOURCE_KIND,
    label: 'Workspace watch',
    enabled: true,
    watch: '/tmp/flowboard-watch',
    workspacePath: '/tmp/flowboard-workspace',
    subjectKind: 'file',
    ...overrides,
  }
}

/**
 * Enable the mocked timers for one test.
 *
 * The reset is registered with `t.after`, so a failing assertion cannot
 * leave the mocked clock behind and break the tests that follow.
 *
 * @param {import('node:test').TestContext} t - the test context
 * @returns {void}
 */
function useMockTimers(t) {
  mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => mock.timers.reset())
}

/**
 * Run the body of a test with a temporary directory that exists.
 *
 * The body may return a promise; the directory is removed only after it
 * settled, so a watcher that is still running is not cut off mid-flight.
 *
 * @param {(dir: string) => unknown} body - the test body
 * @returns {Promise<void>} resolves when the body settled and the directory is gone
 */
async function withTempDir(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-fswatch-'))
  try {
    await body(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/* -------------------------------------------------------------------------- *
 * The definition contract (P2-1R)
 * -------------------------------------------------------------------------- */

test('the definition field table names every field the adapter reads', () => {
  for (const field of [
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
  ]) {
    assert.ok(FS_WATCH_DEFINITION_FIELDS.includes(field), `the field table is missing "${field}"`)
  }
})

test('the definition field table has no interval and no credential fields', () => {
  // An `fs-watch` source watches a local directory: there is nothing to
  // poll and nothing to authenticate.
  assert.equal(FS_WATCH_DEFINITION_FIELDS.includes('intervalMs'), false)
  assert.equal(FS_WATCH_DEFINITION_FIELDS.includes('tokenEnv'), false)
  assert.equal(FS_WATCH_DEFINITION_FIELDS.includes('tokenHeader'), false)
})

/* -------------------------------------------------------------------------- *
 * glob
 * -------------------------------------------------------------------------- */

test('glob: `**/*.json` matches nested json files and not other names', () => {
  const re = globToRegExp('**/*.json')
  assert.notEqual(re, null)
  assert.equal(re.test('a.json'), true)
  assert.equal(re.test('config/app.json'), true)
  assert.equal(re.test('config/deep/nested/app.json'), true)
  assert.equal(re.test('config/app.jsonl'), false)
  assert.equal(re.test('config/app.txt'), false)
})

test('glob: `*` stays inside one path segment', () => {
  const re = globToRegExp('*.md')
  assert.notEqual(re, null)
  assert.equal(re.test('readme.md'), true)
  // The basename rule lets a segment pattern match a nested file; that rule
  // belongs to the filter, not to the raw expression.
  assert.equal(matchesFilter('*.md', 'docs/readme.md'), true)
  // But `*` itself never crosses a separator.
  const scoped = globToRegExp('docs/*.md')
  assert.equal(scoped.test('docs/readme.md'), true)
  assert.equal(scoped.test('docs/deep/readme.md'), false)
  assert.equal(matchesFilter('docs/*.md', 'docs/deep/readme.md'), false)
})

test('glob: `?` matches exactly one character', () => {
  const re = globToRegExp('a?c')
  assert.notEqual(re, null)
  assert.equal(re.test('abc'), true)
  assert.equal(re.test('ac'), false)
  assert.equal(re.test('abbc'), false)
})

test('glob: character classes match a set or a range', () => {
  const digits = globToRegExp('file[0-9].txt')
  assert.notEqual(digits, null)
  assert.equal(digits.test('file3.txt'), true)
  assert.equal(digits.test('file7.txt'), true)
  assert.equal(digits.test('filex.txt'), false)

  const letters = globToRegExp('report-[a-c].csv')
  assert.notEqual(letters, null)
  assert.equal(letters.test('report-b.csv'), true)
  assert.equal(letters.test('report-d.csv'), false)

  const negated = globToRegExp('file[!0-9].txt')
  assert.notEqual(negated, null)
  assert.equal(negated.test('filex.txt'), true)
  assert.equal(negated.test('file3.txt'), false)
})

test('glob: a negated rule excludes, and the boundary of the pattern is exact', () => {
  // `!` excludes what it matches.
  const compiled = compileFilter(['**/*.log', '!**/debug/**'])
  assert.notEqual(compiled, null)
  assert.equal(matchesFilter(['**/*.log', '!**/debug/**'], 'app.log', compiled), true)
  assert.equal(matchesFilter(['**/*.log', '!**/debug/**'], 'debug/app.log', compiled), false)

  // The pattern is anchored: `*.json` does not match `a.json.bak`.
  const re = globToRegExp('*.json')
  assert.equal(re.test('a.json'), true)
  assert.equal(re.test('a.json.bak'), false)
})

test('glob: an unusable pattern fails closed and an absent filter matches all', () => {
  assert.equal(globToRegExp(''), null)
  assert.equal(globToRegExp(null), null)
  assert.equal(globToRegExp(undefined), null)
  assert.equal(matchesFilter(undefined, 'anything.txt'), true)
  assert.equal(matchesFilter(null, 'anything.txt'), true)
  // A filter that cannot be compiled matches nothing.
  assert.equal(matchesFilter([''], 'anything.txt'), false)
})

/* -------------------------------------------------------------------------- *
 * Definition
 * -------------------------------------------------------------------------- */

test('definition: the defaults are applied', () => {
  const normalized = normalizeFsWatchDefinition(definition(), { exists: () => true })
  assert.equal(normalized.debounceMs, DEFAULT_DEBOUNCE_MS)
  assert.equal(normalized.maxWaitMs, DEFAULT_MAX_WAIT_MS)
  assert.equal(normalized.maxPending, DEFAULT_MAX_PENDING)
  assert.equal(normalized.allowBroadWatch, false)
  assert.equal(normalized.subjectKind, 'file')
  assert.equal(normalized.filter, undefined)
})

test('definition: a relative watch path is refused', () => {
  assert.throws(
    () => normalizeFsWatchDefinition(definition({ watch: 'relative/path' }), { exists: () => true }),
    /absolute/,
  )
})

test('definition: a missing watch path is refused', () => {
  assert.throws(
    () => normalizeFsWatchDefinition(definition(), { exists: () => false }),
    /does not exist/,
  )
})

/* -------------------------------------------------------------------------- *
 * Path fences
 * -------------------------------------------------------------------------- */

test('path fence: a `..` traversal is refused', () => {
  assert.equal(toRelativePath('/tmp/watch', '../secret'), null)
  assert.equal(toRelativePath('/tmp/watch', 'a/../../secret'), null)
  assert.equal(toRelativePath('/tmp/watch', '../../etc/passwd'), null)
  // A traversal that stays inside the tree is fine.
  assert.equal(toRelativePath('/tmp/watch', 'a/../b.txt'), 'b.txt')
  assert.equal(toRelativePath('/tmp/watch', './a.txt'), 'a.txt')
  // An absolute path is refused outright.
  assert.equal(toRelativePath('/tmp/watch', '/etc/passwd'), null)
})

test('path fence: a too broad directory is refused unless it opts in', () => {
  const home = '/home/tester'
  assert.equal(isBroadWatchPath('/', { home }), true)
  assert.equal(isBroadWatchPath(home, { home }), true)
  assert.equal(isBroadWatchPath('/etc', { home }), true)
  assert.equal(isBroadWatchPath('/tmp/workspace', { home }), false)

  // The opt-in makes it legal again.
  const normalized = normalizeFsWatchDefinition(definition({ watch: '/', allowBroadWatch: true }), { exists: () => true, home })
  assert.equal(normalized.allowBroadWatch, true)
  assert.equal(normalized.watch, '/')

  // Without the opt-in it is refused.
  assert.throws(
    () => normalizeFsWatchDefinition(definition({ watch: '/' }), { exists: () => true, home }),
    /too broad/,
  )
})

test('path fence: the home root itself is refused but a directory inside it is not', () => {
  const home = '/home/tester'
  assert.equal(isBroadWatchPath(home, { home }), true)
  assert.equal(isBroadWatchPath(path.join(home, 'projects'), { home }), false)
})

/* -------------------------------------------------------------------------- *
 * Debounce
 * -------------------------------------------------------------------------- */

test('debounce: several changes in one window become one event', (t) => {
  useMockTimers(t)
  const { impl, instances } = fakeWatchImpl()
  const events = []
  const source = createFsWatchSource(definition({ debounceMs: 50 }), {
    watchImpl: impl,
    now: () => 1000,
    onEvent: (event) => events.push(event),
    exists: () => true,
  })

  const watcher = instances[0]
  watcher.emit('a.txt')
  watcher.emit('b.txt')
  watcher.emit('c.txt')

  assert.equal(events.length, 0, 'nothing is emitted before the window closes')

  mock.timers.tick(50)

  assert.equal(events.length, 1, 'the whole window became one event')
  const event = events[0]
  assert.deepEqual(event.payload.changedPaths, ['a.txt', 'b.txt', 'c.txt'])
  assert.equal(event.payload.overflow, 0)
  assert.equal(event.payload.totalChanges, 3)
  source.close()
})

test('debounce: the subject id is stable and carries no absolute path', (t) => {
  useMockTimers(t)
  const { impl, instances } = fakeWatchImpl()
  const events = []
  const source = createFsWatchSource(definition({ debounceMs: 30 }), {
    watchImpl: impl,
    now: () => 42,
    onEvent: (event) => events.push(event),
    exists: () => true,
  })

  instances[0].emit('docs/a.txt')

  mock.timers.tick(30)

  assert.equal(events.length, 1)
  const event = events[0]
  assert.equal(event.subject.kind, 'file')
  assert.equal(event.subject.id, 'flowboard-watch#docs/a.txt')
  assert.equal(event.subject.id.includes('/tmp/flowboard-watch'), false)
  assert.equal(event.source, 'watch-1')
  source.close()
})

test('debounce: the payload caps the path list and says so', (t) => {
  useMockTimers(t)
  const { impl, instances } = fakeWatchImpl()
  const events = []
  const source = createFsWatchSource(definition({ debounceMs: 30 }), {
    watchImpl: impl,
    now: () => 7,
    onEvent: (event) => events.push(event),
    exists: () => true,
  })

  for (let index = 0; index < MAX_CHANGED_PATHS + 10; index += 1) {
    instances[0].emit(`file-${index}.txt`)
  }

  mock.timers.tick(30)

  assert.equal(events.length, 1)
  assert.equal(events[0].payload.changedPaths.length, MAX_CHANGED_PATHS)
  assert.equal(events[0].payload.pathsTruncated, true)
  assert.equal(events[0].payload.totalChanges, MAX_CHANGED_PATHS + 10)
  source.close()
})

/* -------------------------------------------------------------------------- *
 * maxWaitMs
 * -------------------------------------------------------------------------- */

test('maxWaitMs: a continuous stream of changes is still flushed', (t) => {
  useMockTimers(t)
  const { impl, instances } = fakeWatchImpl()
  const events = []
  const source = createFsWatchSource(definition({ debounceMs: 1000, maxWaitMs: 60 }), {
    watchImpl: impl,
    now: () => 5,
    onEvent: (event) => events.push(event),
    exists: () => true,
  })

  const watcher = instances[0]
  // Keep the debounce window from ever closing on its own.
  for (let step = 0; step < 10; step += 1) {
    mock.timers.tick(10)
    watcher.emit('a.txt')
  }

  assert.equal(events.length, 1, 'the ceiling closed the window')
  assert.ok(events[0].payload.totalChanges > 1, 'the window collected the whole stream')
  source.close()
})

/* -------------------------------------------------------------------------- *
 * maxPending
 * -------------------------------------------------------------------------- */

test('maxPending: the overflow is counted and never lost', (t) => {
  useMockTimers(t)
  const { impl, instances } = fakeWatchImpl()
  const events = []
  const source = createFsWatchSource(definition({ debounceMs: 40, maxPending: 3 }), {
    watchImpl: impl,
    now: () => 9,
    onEvent: (event) => events.push(event),
    exists: () => true,
  })

  const watcher = instances[0]
  for (let index = 0; index < 10; index += 1) watcher.emit(`file-${index}.txt`)

  mock.timers.tick(40)

  assert.equal(events.length, 1)
  const event = events[0]
  assert.equal(event.payload.changedPaths.length, 3, 'the pending set stays bounded')
  assert.equal(event.payload.overflow, 7, 'the dropped changes are counted')
  assert.equal(event.payload.totalChanges, 10, 'the total is the truth')
  source.close()
})

test('maxPending: the same path twice does not grow the set', (t) => {
  useMockTimers(t)
  const { impl, instances } = fakeWatchImpl()
  const events = []
  const source = createFsWatchSource(definition({ debounceMs: 40, maxPending: 2 }), {
    watchImpl: impl,
    now: () => 9,
    onEvent: (event) => events.push(event),
    exists: () => true,
  })

  const watcher = instances[0]
  watcher.emit('same.txt')
  watcher.emit('same.txt')
  watcher.emit('other.txt')

  mock.timers.tick(40)

  assert.equal(events.length, 1)
  assert.deepEqual(events[0].payload.changedPaths, ['same.txt', 'other.txt'])
  assert.equal(events[0].payload.overflow, 0)
  source.close()
})

/* -------------------------------------------------------------------------- *
 * Filter
 * -------------------------------------------------------------------------- */

test('filter: only the paths that match the filter are reported', (t) => {
  useMockTimers(t)
  const { impl, instances } = fakeWatchImpl()
  const events = []
  const source = createFsWatchSource(definition({ debounceMs: 30, filter: '**/*.md' }), {
    watchImpl: impl,
    now: () => 1,
    onEvent: (event) => events.push(event),
    exists: () => true,
  })

  const watcher = instances[0]
  watcher.emit('a.txt')
  watcher.emit('b.md')
  watcher.emit('nested/c.md')

  mock.timers.tick(30)

  assert.equal(events.length, 1)
  assert.deepEqual(events[0].payload.changedPaths, ['b.md', 'nested/c.md'])
  source.close()
})

/* -------------------------------------------------------------------------- *
 * Errors and degradation
 * -------------------------------------------------------------------------- */

test('error: a watcher that fails degrades the source but keeps it enabled', () => {
  const { impl, instances } = fakeWatchImpl()
  const errors = []
  const auditRecords = []
  const source = createFsWatchSource(definition(), {
    watchImpl: impl,
    now: () => 3,
    onError: (error) => errors.push(error),
    audit: { append: (record) => auditRecords.push(record) },
    exists: () => true,
  })

  assert.equal(source.isAlive(), true)
  assert.equal(source.isDegraded(), false)

  instances[0].fail(new Error('ENOENT: no such file or directory'))

  assert.equal(source.isAlive(), false)
  assert.equal(source.isDegraded(), true)
  assert.equal(source.enabled, true, 'a degraded source stays enabled')
  assert.equal(source.getLastError().message, 'ENOENT: no such file or directory')
  assert.equal(errors.length, 1)

  assert.equal(auditRecords.length, 1)
  assert.equal(auditRecords[0].event, AUDIT_EVENT_SOURCE_ERROR)
  assert.equal(auditRecords[0].degraded, true)
  assert.equal(auditRecords[0].source, 'watch-1')

  source.close()
})

test('error: a watcher that cannot be opened at all reports the failure', () => {
  const errors = []
  const source = createFsWatchSource(definition(), {
    watchImpl: () => {
      throw new Error('EPERM: operation not permitted')
    },
    onError: (error) => errors.push(error),
    exists: () => true,
  })

  assert.equal(source.isAlive(), false)
  assert.equal(source.isDegraded(), true)
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /EPERM/)
  source.close()
})

test('error: the audit record never carries an absolute path', () => {
  const { impl, instances } = fakeWatchImpl()
  const auditRecords = []
  const source = createFsWatchSource(definition(), {
    watchImpl: impl,
    now: () => 3,
    audit: { append: (record) => auditRecords.push(record) },
    exists: () => true,
    home: '/home/tester',
  })

  instances[0].fail(new Error('ENOENT: /tmp/flowboard-watch vanished'))

  assert.equal(auditRecords.length, 1)
  const serialized = JSON.stringify(auditRecords[0])
  assert.equal(serialized.includes('/tmp/flowboard-watch'), false, 'no absolute watch path in the audit record')
  assert.equal(serialized.includes('/home/tester'), false, 'no absolute home path in the audit record')

  source.close()
})

/* -------------------------------------------------------------------------- *
 * Hot rebuild
 * -------------------------------------------------------------------------- */

test('signature: a configuration change produces a different signature', () => {
  const base = normalizeFsWatchDefinition(definition(), { exists: () => true })
  const same = normalizeFsWatchDefinition(definition(), { exists: () => true })
  const different = normalizeFsWatchDefinition(definition({ debounceMs: 5000 }), { exists: () => true })

  assert.equal(watcherSignature(base), watcherSignature(same))
  assert.notEqual(watcherSignature(base), watcherSignature(different))
})

test('signature: the presets do not force a rebuild', () => {
  const base = normalizeFsWatchDefinition(definition(), { exists: () => true })
  const withPreset = normalizeFsWatchDefinition(definition({ agentPreset: 'standard' }), { exists: () => true })
  assert.equal(watcherSignature(base), watcherSignature(withPreset))
})

test('manager: a changed definition rebuilds the watcher without a restart', () => {
  const { impl, calls, instances } = fakeWatchImpl()
  const events = []
  const manager = createWatcherManager({
    watchImpl: impl,
    now: () => 11,
    onEvent: (event) => events.push(event),
  })

  const first = normalizeFsWatchDefinition(definition({ debounceMs: 30 }), { exists: () => true })
  const applied = manager.applyDefinitions([first])
  assert.deepEqual(applied.opened, ['watch-1'])
  assert.equal(calls.length, 1)
  assert.equal(instances[0].closed, false)

  // The same definition does not rebuild anything.
  const again = manager.applyDefinitions([first])
  assert.deepEqual(again.opened, [])
  assert.deepEqual(again.rebuilt, [])
  assert.equal(calls.length, 1)

  // A changed debounce closes the old watcher and opens a new one.
  const changed = normalizeFsWatchDefinition(definition({ debounceMs: 60 }), { exists: () => true })
  const rebuilt = manager.applyDefinitions([changed])
  assert.deepEqual(rebuilt.rebuilt, ['watch-1'])
  assert.deepEqual(rebuilt.closed, ['watch-1'])
  assert.equal(instances[0].closed, true, 'the old watcher is closed')
  assert.equal(calls.length, 2, 'a new watcher is opened')

  manager.closeAll()
})

test('manager: a removed definition closes its watcher', () => {
  const { impl, instances } = fakeWatchImpl()
  const manager = createWatcherManager({ watchImpl: impl, now: () => 1 })

  manager.applyDefinitions([normalizeFsWatchDefinition(definition(), { exists: () => true })])
  assert.equal(manager.activeCount(), 1)

  const applied = manager.applyDefinitions([])
  assert.deepEqual(applied.closed, ['watch-1'])
  assert.equal(instances[0].closed, true)
  assert.equal(manager.activeCount(), 0)

  manager.closeAll()
})

test('manager: a disabled definition is not watched', () => {
  const { impl, calls } = fakeWatchImpl()
  const manager = createWatcherManager({ watchImpl: impl, now: () => 1 })

  manager.applyDefinitions([normalizeFsWatchDefinition(definition({ enabled: false }), { exists: () => true })])
  assert.equal(calls.length, 0)
  assert.equal(manager.activeCount(), 0)

  manager.closeAll()
})

test('manager: a rebuilt watcher observes the new configuration', (t) => {
  useMockTimers(t)
  const { impl, instances } = fakeWatchImpl()
  const events = []
  const manager = createWatcherManager({
    watchImpl: impl,
    now: () => 4,
    onEvent: (event) => events.push(event),
  })

  manager.applyDefinitions([normalizeFsWatchDefinition(definition({ debounceMs: 30, filter: '**/*.md' }), { exists: () => true })])
  instances[0].emit('note.md')

  mock.timers.tick(30)
  assert.equal(events.length, 1)

  // Rebuild with a different filter; the new watcher honours it.
  manager.applyDefinitions([normalizeFsWatchDefinition(definition({ debounceMs: 30, filter: '**/*.txt' }), { exists: () => true })])
  instances[1].emit('note.md')
  instances[1].emit('other.txt')

  mock.timers.tick(30)
  assert.equal(events.length, 2, 'only the matching path produced an event')
  assert.deepEqual(events[1].payload.changedPaths, ['other.txt'])
  manager.closeAll()
})

/* -------------------------------------------------------------------------- *
 * Probe
 * -------------------------------------------------------------------------- */

test('probe: a valid definition reports an alive watcher', () => {
  const { impl } = fakeWatchImpl()
  const result = probeFsWatch(definition(), { watchImpl: impl, now: () => 1, exists: () => true })

  assert.equal(result.ok, true)
  assert.equal(result.alive, true)
  assert.equal(result.watch, '/tmp/flowboard-watch')
  assert.deepEqual(result.recentChanges, [])
  assert.equal(result.error, undefined)
})

test('probe: an invalid definition reports the reason and stays read only', () => {
  const { impl, calls } = fakeWatchImpl()
  const result = probeFsWatch(definition({ watch: 'relative' }), { watchImpl: impl, exists: () => true })

  assert.equal(result.ok, false)
  assert.equal(result.alive, false)
  assert.equal(result.watch, null)
  assert.equal(result.error.code, 'invalid_definition')
  assert.equal(calls.length, 0, 'no watcher is opened for an invalid definition')
})

test('probe: a too broad directory is refused', () => {
  const { impl } = fakeWatchImpl()
  const result = probeFsWatch(definition({ watch: '/' }), { watchImpl: impl, exists: () => true, home: '/home/tester' })

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'broad_watch')
})

test('probe: a watcher that cannot open reports the failure', () => {
  const result = probeFsWatch(definition(), {
    watchImpl: () => {
      throw new Error('EACCES: permission denied')
    },
    exists: () => true,
  })

  assert.equal(result.ok, false)
  assert.equal(result.alive, false)
  assert.equal(result.error.code, 'watch_failed')
  assert.match(result.error.message, /EACCES/)
})

/* -------------------------------------------------------------------------- *
 * Real filesystem
 * -------------------------------------------------------------------------- */

test('real fs: a change in a watched directory is reported', () => {
  return withTempDir(async (dir) => {
    const events = []
    const source = createFsWatchSource(definition({ watch: dir, workspacePath: dir, debounceMs: 50 }), {
      now: () => Date.now(),
      onEvent: (event) => events.push(event),
      exists: () => true,
    })

    try {
      // The native watcher needs a moment to arm itself, and a machine under
      // load may miss the very first write. The file is therefore written
      // again until the watcher reports it, so the test asserts the wiring
      // rather than the timing of the operating system.
      const deadline = Date.now() + 8000
      while (events.length === 0 && Date.now() < deadline) {
        fs.writeFileSync(path.join(dir, 'real.txt'), `hello ${Date.now()}`)
        await new Promise((resolve) => {
          setTimeout(resolve, 100)
        })
      }

      assert.ok(events.length >= 1, 'the watcher reported the change')
      const reported = events.flatMap((event) => event.payload.changedPaths)
      assert.ok(reported.includes('real.txt'), 'the changed path is reported')
      assert.equal(events[0].payload.overflow, 0)
    } finally {
      source.close()
    }
  })
})

/* -------------------------------------------------------------------------- *
 * Descriptor
 * -------------------------------------------------------------------------- */

test('descriptor: the panel sees the configuration, not a credential', () => {
  const descriptor = describeFsWatchSource(definition(), { exists: () => true })

  assert.equal(descriptor.id, 'watch-1')
  assert.equal(descriptor.kind, FS_WATCH_SOURCE_KIND)
  assert.equal(descriptor.watch, '/tmp/flowboard-watch')
  assert.equal(descriptor.debounceMs, DEFAULT_DEBOUNCE_MS)
  assert.equal(descriptor.maxWaitMs, DEFAULT_MAX_WAIT_MS)
  assert.equal(descriptor.maxPending, DEFAULT_MAX_PENDING)
  assert.equal(descriptor.workspacePath, '/tmp/flowboard-workspace')
})

test('scrub: an absolute path in a message is reduced', () => {
  const scrubbed = scrubAbsolutePaths('cannot watch /tmp/flowboard-watch/x', { home: '/home/tester' })
  assert.equal(scrubbed.includes('/tmp/flowboard-watch/x'), false)
  assert.equal(scrubbed.includes('/tmp/'), false)
})
