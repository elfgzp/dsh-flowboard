/**
 * dsh-flowboard — storage layer tests (paths + durable ledger).
 *
 * Run with: `node --test test/`
 *
 * Only `node:test` and `node:assert` are used; the plugin has no third-party
 * dependency and the tests keep that property.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'

import {
  AUDIT_FILE_NAME,
  FLOWBOARD_DIR,
  PACKAGE_ROOT,
  STATE_FILE_NAME,
  SYSTEM_FLOWS_DIR,
  flowboardPaths,
  resolveDshHome,
} from '../src/lib/paths.js'
import { openAudit } from '../src/lib/audit.js'
import {
  STATE_VERSION,
  StateFileError,
  atomicWrite,
  createWriteQueue,
  emptyState,
  migrateState,
  newFlowId,
  newRunToken,
  openStore,
  readState,
} from '../src/lib/store.js'

/** @type {string} */
let workspace

/**
 * Create a temporary directory for one test.
 *
 * @param {string} name - directory name
 * @returns {string} the absolute path of the directory
 */
function tempDir(name) {
  return fs.mkdtempSync(path.join(workspace, `${name}-`))
}

/**
 * List the files in a directory.
 *
 * @param {string} dir - the directory
 * @returns {string[]} the file names, sorted
 */
function listFiles(dir) {
  try {
    return fs.readdirSync(dir).sort()
  } catch {
    return []
  }
}

before(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-store-'))
})

after(() => {
  fs.rmSync(workspace, { recursive: true, force: true })
})

describe('emptyState', () => {
  it('carries the current version and the five sections', () => {
    const state = emptyState()
    assert.equal(state.version, STATE_VERSION)
    assert.deepEqual(Object.keys(state).sort(), [
      'dedupe',
      'deliveries',
      'flows',
      'pendingRuns',
      'receipts',
      'version',
    ])
    assert.deepEqual(state.flows, {})
    assert.deepEqual(state.pendingRuns, {})
    assert.deepEqual(state.dedupe, {})
    assert.deepEqual(state.receipts, {})
    assert.deepEqual(state.deliveries, {})
  })
})

describe('migrateState', () => {
  it('fills in the sections a version 0 file was missing', () => {
    const migrated = migrateState({ flows: {} })
    assert.equal(migrated.version, STATE_VERSION)
    assert.deepEqual(migrated.pendingRuns, {})
    assert.deepEqual(migrated.dedupe, {})
    assert.deepEqual(migrated.receipts, {})
  })

  it('keeps a version 1 file as it is', () => {
    const migrated = migrateState({ version: 1, flows: {}, pendingRuns: {}, dedupe: {}, receipts: {} })
    assert.equal(migrated.version, 1)
  })

  it('refuses a file written by a newer version', () => {
    assert.throws(() => migrateState({ version: 99 }), StateFileError)
  })

  it('refuses content that is not a JSON object', () => {
    assert.throws(() => migrateState([]), StateFileError)
    assert.throws(() => migrateState(null), StateFileError)
    assert.throws(() => migrateState('nope'), StateFileError)
  })

  it('refuses a malformed section', () => {
    assert.throws(() => migrateState({ version: 1, flows: [] }), StateFileError)
  })

  it('normalizes a flow record so the containers exist', () => {
    const migrated = migrateState({ version: 1, flows: { a: { id: 'fb-a' } } })
    assert.deepEqual(migrated.flows.a.steps, {})
    assert.deepEqual(migrated.flows.a.sessions, [])
    assert.equal(migrated.flows.a.id, 'fb-a')
  })
})

describe('readState', () => {
  it('reads an empty ledger when the file does not exist', () => {
    const dir = tempDir('missing')
    const state = readState(path.join(dir, 'state.json'))
    assert.deepEqual(state, emptyState())
  })

  it('raises a clear error for a corrupt file', () => {
    const dir = tempDir('corrupt')
    const file = path.join(dir, 'state.json')
    fs.writeFileSync(file, '{ this is not json')
    assert.throws(
      () => readState(file),
      (error) => {
        assert.ok(error instanceof StateFileError)
        assert.match(error.message, /not valid JSON/)
        assert.equal(error.path, file)
        return true
      },
    )
  })

  it('raises a clear error for an empty file', () => {
    const dir = tempDir('blank')
    const file = path.join(dir, 'state.json')
    fs.writeFileSync(file, '')
    assert.throws(() => readState(file), /is empty/)
  })
})

describe('atomicWrite', () => {
  it('replaces the target and leaves no temporary file behind', async () => {
    const dir = tempDir('atomic')
    const target = path.join(dir, 'state.json')
    fs.writeFileSync(target, 'old')
    await atomicWrite(target, 'new')
    assert.equal(fs.readFileSync(target, 'utf8'), 'new')
    assert.deepEqual(listFiles(dir), ['state.json'])
  })

  it('creates the parent directory when it is missing', async () => {
    const dir = tempDir('nested')
    const target = path.join(dir, 'a', 'b', 'state.json')
    await atomicWrite(target, '{}')
    assert.equal(fs.readFileSync(target, 'utf8'), '{}')
    assert.deepEqual(listFiles(path.join(dir, 'a', 'b')), ['state.json'])
  })

  it('leaves the target untouched and leaves no residue when the write fails', async () => {
    const dir = tempDir('failure')
    const target = path.join(dir, 'state.json')
    // A directory in place of the target makes the replacement fail.
    fs.mkdirSync(target)
    await assert.rejects(() => atomicWrite(target, 'new'))
    // The target is still the directory it was, and the temporary file is gone.
    assert.ok(fs.statSync(target).isDirectory())
    assert.deepEqual(listFiles(dir), ['state.json'])
  })
})

describe('createWriteQueue', () => {
  it('runs queued tasks one after another', async () => {
    const queue = createWriteQueue()
    const order = []
    const first = queue.enqueue(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      order.push('first')
    })
    const second = queue.enqueue(async () => {
      order.push('second')
    })
    await Promise.all([first, second])
    assert.deepEqual(order, ['first', 'second'])
  })

  it('keeps the chain alive after a task fails', async () => {
    const queue = createWriteQueue()
    const failing = queue.enqueue(async () => {
      throw new Error('boom')
    })
    await assert.rejects(() => failing, /boom/)
    const next = queue.enqueue(async () => 'ok')
    assert.equal(await next, 'ok')
  })
})

describe('openStore', () => {
  it('creates the ledger file when it opens', () => {
    const dir = tempDir('create')
    const file = path.join(dir, 'data', 'flowboard', 'state.json')
    const store = openStore({ stateFile: file })
    assert.ok(fs.existsSync(file))
    assert.equal(store.state.version, STATE_VERSION)
    assert.deepEqual(store.state.flows, {})
  })

  it('persists an update and reloads it', async () => {
    const dir = tempDir('persist')
    const file = path.join(dir, 'state.json')
    const store = openStore({ stateFile: file })

    await store.update((state) => {
      state.flows['fb-1'] = { id: 'fb-1', status: 'running', sessions: [], steps: {} }
      state.receipts['fb-token'] = { verdict: 'passed', failureKind: null, summary: 'ok', failedCases: [], ref: null, at: 1 }
    })

    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(onDisk.version, STATE_VERSION)
    assert.equal(onDisk.flows['fb-1'].status, 'running')
    assert.equal(onDisk.receipts['fb-token'].verdict, 'passed')

    await store.reload()
    assert.equal(store.state.flows['fb-1'].status, 'running')
  })

  it('serializes concurrent updates without losing any of them', async () => {
    const dir = tempDir('concurrent')
    const file = path.join(dir, 'state.json')
    const store = openStore({ stateFile: file })

    await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        store.update((state) => {
          state.dedupe[`key-${index}`] = { flowId: `fb-${index}`, at: index }
        }),
      ),
    )
    await store.flush()

    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(Object.keys(onDisk.dedupe).length, 25)
    for (let index = 0; index < 25; index += 1) {
      assert.equal(onDisk.dedupe[`key-${index}`].flowId, `fb-${index}`)
    }
  })

  it('leaves no temporary file behind after many updates', async () => {
    const dir = tempDir('residue')
    const file = path.join(dir, 'state.json')
    const store = openStore({ stateFile: file })
    for (let index = 0; index < 10; index += 1) {
      await store.update((state) => {
        state.dedupe[`k${index}`] = { flowId: 'fb-x', at: index }
      })
    }
    await store.flush()
    assert.deepEqual(listFiles(dir), ['state.json'])
  })

  it('refuses to open a corrupt ledger', () => {
    const dir = tempDir('bad-open')
    const file = path.join(dir, 'state.json')
    fs.writeFileSync(file, 'not json at all')
    assert.throws(() => openStore({ stateFile: file }), StateFileError)
  })

  it('accepts a bare file path', () => {
    const dir = tempDir('bare')
    const file = path.join(dir, 'state.json')
    const store = openStore(file)
    assert.equal(store.stateFile, file)
  })

  it('lets an update replace the whole state', async () => {
    const dir = tempDir('replace')
    const file = path.join(dir, 'state.json')
    const store = openStore({ stateFile: file })
    await store.update(() => emptyState())
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(onDisk.flows, {})
  })

  it('reports a failed write without breaking the next update', async () => {
    const dir = tempDir('recover')
    const file = path.join(dir, 'state.json')
    const store = openStore({ stateFile: file })
    // Replace the target with a directory so the rename fails.
    await fsp.rm(file)
    await fsp.mkdir(file)
    await assert.rejects(() =>
      store.update((state) => {
        state.dedupe.a = { flowId: 'fb-a', at: 1 }
      }),
    )
    await fsp.rmdir(file)
    await store.update((state) => {
      state.dedupe.b = { flowId: 'fb-b', at: 2 }
    })
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(onDisk.dedupe.b.flowId, 'fb-b')
  })
})

describe('identifiers', () => {
  it('creates distinct flow ids', () => {
    const ids = new Set(Array.from({ length: 50 }, () => newFlowId()))
    assert.equal(ids.size, 50)
    for (const id of ids) assert.match(id, /^fb-[0-9a-f]{16}$/)
  })

  it('creates distinct run tokens', () => {
    const tokens = new Set(Array.from({ length: 50 }, () => newRunToken()))
    assert.equal(tokens.size, 50)
    for (const token of tokens) assert.match(token, /^fb-[0-9a-f]{16}$/)
  })
})

describe('resolveDshHome', () => {
  it('prefers the runtime-provided service', () => {
    const provided = path.join(workspace, 'provided-home')
    const ctx = { get: (name) => (name === 'dshHomePath' ? () => provided : undefined) }
    assert.equal(resolveDshHome(ctx), provided)
  })

  it('falls back to $DSH_HOME when the service is absent', () => {
    process.env.DSH_HOME = path.join(workspace, 'env-home')
    assert.equal(resolveDshHome(undefined), path.join(workspace, 'env-home'))
    assert.equal(resolveDshHome({ get: () => undefined }), path.join(workspace, 'env-home'))
  })

  it('ignores a blank $DSH_HOME', () => {
    process.env.DSH_HOME = '   '
    assert.equal(resolveDshHome(undefined), path.join(os.homedir(), '.dsh'))
  })

  it('survives a service that throws', () => {
    process.env.DSH_HOME = path.join(workspace, 'env-home')
    const ctx = {
      get: () => () => {
        throw new Error('boom')
      },
    }
    assert.equal(resolveDshHome(ctx), path.join(workspace, 'env-home'))
  })
})

describe('flowboardPaths', () => {
  it('places the ledger under the data category', () => {
    process.env.DSH_HOME = path.join(workspace, 'home')
    const paths = flowboardPaths(undefined)
    assert.equal(paths.dataDir, path.join(workspace, 'home', 'data', FLOWBOARD_DIR))
    assert.equal(paths.stateFile, path.join(workspace, 'home', 'data', FLOWBOARD_DIR, STATE_FILE_NAME))
  })

  it('places the audit trail under the state category', () => {
    process.env.DSH_HOME = path.join(workspace, 'home')
    const paths = flowboardPaths(undefined)
    assert.equal(paths.auditFile, path.join(workspace, 'home', 'state', FLOWBOARD_DIR, AUDIT_FILE_NAME))
  })

  it('places the user flow directory under the config category', () => {
    process.env.DSH_HOME = path.join(workspace, 'home')
    const paths = flowboardPaths(undefined)
    assert.equal(paths.userFlowsDir, path.join(workspace, 'home', 'config', FLOWBOARD_DIR, 'user-flows'))
  })

  it('resolves the system flow directory inside the package', () => {
    const paths = flowboardPaths(undefined)
    assert.equal(paths.systemFlowsDir, SYSTEM_FLOWS_DIR)
    assert.ok(paths.systemFlowsDir.startsWith(PACKAGE_ROOT + path.sep))
    assert.equal(path.basename(paths.systemFlowsDir), 'flows')
  })

  it('uses the runtime service when the context provides one', () => {
    const home = path.join(workspace, 'provided')
    const ctx = { get: (name) => (name === 'dshHomePath' ? () => home : undefined) }
    const paths = flowboardPaths(ctx)
    assert.equal(paths.dataDir, path.join(home, 'data', FLOWBOARD_DIR))
    assert.equal(paths.auditFile, path.join(home, 'state', FLOWBOARD_DIR, AUDIT_FILE_NAME))
    assert.equal(paths.userFlowsDir, path.join(home, 'config', FLOWBOARD_DIR, 'user-flows'))
  })

  it('creates nothing on disk', () => {
    const home = path.join(workspace, 'untouched')
    process.env.DSH_HOME = home
    const ctx = { get: (name) => (name === 'dshHomePath' ? () => home : undefined) }
    flowboardPaths(ctx)
    assert.equal(fs.existsSync(home), false)
  })
})

describe('an isolated home', () => {
  it('holds the ledger under data and the trail under state, and nothing under config', async () => {
    const home = tempDir('isolated-home')
    const ctx = { get: (name) => (name === 'dshHomePath' ? () => home : undefined) }
    const paths = flowboardPaths(ctx)

    const store = openStore(paths)
    await store.update((state) => {
      state.flows['fb-1'] = {
        id: 'fb-1',
        subject: { kind: 'ticket', id: 'T-1', attrs: {} },
        workflow: 'review-loop',
        status: 'running',
        currentStep: 'review',
        round: 1,
        steps: { review: { runs: 1, lastVerdict: 'passed', lastFailureKind: null, lastSummary: 'ok' } },
        sessions: [{ step: 'review', round: 1, sessionId: 'webhook-1', runToken: 'fb-token' }],
        createdAt: 0,
        updatedAt: 0,
        ref: null,
      }
    })
    await store.flush()

    const audit = openAudit(paths.auditFile, { ctx })
    await audit.append({ kind: 'flow.started', flowId: 'fb-1' })

    // The ledger lives under data, the trail under state.
    assert.ok(fs.existsSync(path.join(home, 'data', 'flowboard', 'state.json')))
    assert.ok(fs.existsSync(path.join(home, 'state', 'flowboard', 'audit.jsonl')))

    // The config category is read-only in P1-1: it holds nothing.
    assert.equal(fs.existsSync(path.join(home, 'config')), false)

    // The ledger holds the expected shape and no audit lines.
    const onDisk = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8'))
    assert.equal(onDisk.version, 1)
    assert.equal(onDisk.flows['fb-1'].workflow, 'review-loop')
    assert.equal(onDisk.flows['fb-1'].steps.review.lastVerdict, 'passed')
    assert.equal(onDisk.flows['fb-1'].sessions[0].runToken, 'fb-token')
    assert.deepEqual(onDisk.pendingRuns, {})
    assert.deepEqual(onDisk.dedupe, {})
    assert.deepEqual(onDisk.receipts, {})
    assert.equal('audit' in onDisk, false)
    assert.equal('auditLines' in onDisk, false)

    // The trail holds exactly the one record.
    const lines = await audit.read()
    assert.equal(lines.length, 1)
    assert.deepEqual(JSON.parse(lines[0]), { kind: 'flow.started', flowId: 'fb-1' })

    // Nothing was written outside the home.
    assert.deepEqual(listFiles(home).sort(), ['data', 'state'])
  })
})
