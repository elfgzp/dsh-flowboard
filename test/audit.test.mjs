/**
 * dsh-flowboard — audit trail tests.
 *
 * Run with: `node --test test/`
 *
 * Only `node:test` and `node:assert` are used; the plugin has no third-party
 * dependency and the tests keep that property.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'

import {
  AUDIT_MAX_BYTES,
  AUDIT_MAX_SEGMENTS,
  append,
  auditSegmentPaths,
  openAudit,
  rotateIfNeeded,
} from '../src/lib/audit.js'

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
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-audit-'))
})

after(() => {
  fs.rmSync(workspace, { recursive: true, force: true })
})

describe('auditSegmentPaths', () => {
  it('names the rotated segments next to the active file', () => {
    const { active, segments } = auditSegmentPaths('/home/u/.dsh/state/flowboard/audit.jsonl')
    assert.equal(active, '/home/u/.dsh/state/flowboard/audit.jsonl')
    assert.deepEqual(segments, [
      '/home/u/.dsh/state/flowboard/audit.1.jsonl',
      '/home/u/.dsh/state/flowboard/audit.2.jsonl',
    ])
  })
})

describe('append', () => {
  it('writes one JSON line per record', async () => {
    const dir = tempDir('lines')
    const file = path.join(dir, 'state', 'flowboard', 'audit.jsonl')
    assert.equal(await append(file, { kind: 'flow.started', flowId: 'fb-1' }), true)
    assert.equal(await append(file, { kind: 'flow.finished', flowId: 'fb-1' }), true)

    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '')
    assert.equal(lines.length, 2)
    assert.deepEqual(JSON.parse(lines[0]), { kind: 'flow.started', flowId: 'fb-1' })
    assert.deepEqual(JSON.parse(lines[1]), { kind: 'flow.finished', flowId: 'fb-1' })
  })

  it('creates the parent directory', async () => {
    const dir = tempDir('mkdir')
    const file = path.join(dir, 'state', 'flowboard', 'audit.jsonl')
    await append(file, { kind: 'x' })
    assert.ok(fs.existsSync(file))
  })

  it('never throws when the file cannot be written', async () => {
    const dir = tempDir('failure')
    // A directory in place of the audit file makes every append fail.
    const file = path.join(dir, 'audit.jsonl')
    fs.mkdirSync(file)
    const written = await append(file, { kind: 'x' })
    assert.equal(written, false)
  })

  it('never throws when the record cannot be serialized', async () => {
    const dir = tempDir('unserializable')
    const file = path.join(dir, 'audit.jsonl')
    const circular = {}
    circular.self = circular
    assert.equal(await append(file, circular), false)
  })

  it('reports the failure through the context logger', async () => {
    const dir = tempDir('logged')
    const file = path.join(dir, 'audit.jsonl')
    fs.mkdirSync(file)
    const warnings = []
    const ctx = { logger: { warn: (message) => warnings.push(message) } }
    assert.equal(await append(file, { kind: 'x' }, { ctx }), false)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /cannot append to audit file/)
  })
})

describe('rotateIfNeeded', () => {
  it('does nothing while the file stays under the limit', async () => {
    const dir = tempDir('small')
    const file = path.join(dir, 'audit.jsonl')
    fs.writeFileSync(file, 'small\n')
    await rotateIfNeeded(file)
    assert.deepEqual(listFiles(dir), ['audit.jsonl'])
  })

  it('does nothing when the file does not exist', async () => {
    const dir = tempDir('absent')
    await rotateIfNeeded(path.join(dir, 'audit.jsonl'))
    assert.deepEqual(listFiles(dir), [])
  })

  it('rotates the active file into the first segment when it is over the limit', async () => {
    const dir = tempDir('rotate')
    const file = path.join(dir, 'audit.jsonl')
    fs.writeFileSync(file, 'x'.repeat(AUDIT_MAX_BYTES + 1))
    await rotateIfNeeded(file)
    assert.deepEqual(listFiles(dir), ['audit.1.jsonl', 'audit.jsonl'])
    assert.equal(fs.statSync(path.join(dir, 'audit.1.jsonl')).size, AUDIT_MAX_BYTES + 1)
    assert.equal(fs.statSync(file).size, 0)
  })

  it('shifts the older segments up and drops the oldest one', async () => {
    const dir = tempDir('shift')
    const file = path.join(dir, 'audit.jsonl')
    // The active file must be over the limit, otherwise nothing rotates.
    fs.writeFileSync(file, 'newest\n'.repeat(AUDIT_MAX_BYTES))
    fs.writeFileSync(path.join(dir, 'audit.1.jsonl'), 'middle\n')
    fs.writeFileSync(path.join(dir, 'audit.2.jsonl'), 'oldest\n')
    await rotateIfNeeded(file)
    assert.deepEqual(listFiles(dir), ['audit.1.jsonl', 'audit.2.jsonl', 'audit.jsonl'])
    assert.equal(fs.readFileSync(path.join(dir, 'audit.2.jsonl'), 'utf8'), 'middle\n')
    assert.equal(fs.statSync(path.join(dir, 'audit.1.jsonl')).size, 'newest\n'.length * AUDIT_MAX_BYTES)
  })

  it('keeps at most three segments', async () => {
    const dir = tempDir('bounded')
    const file = path.join(dir, 'audit.jsonl')
    for (let round = 0; round < 5; round += 1) {
      fs.writeFileSync(file, 'x'.repeat(AUDIT_MAX_BYTES + 1))
      await rotateIfNeeded(file)
    }
    const files = listFiles(dir)
    assert.ok(files.length <= AUDIT_MAX_SEGMENTS)
    assert.ok(files.includes('audit.jsonl'))
  })

  it('rotates when an append pushes the file past the limit', async () => {
    const dir = tempDir('append-rotate')
    const file = path.join(dir, 'audit.jsonl')
    const filler = 'x'.repeat(AUDIT_MAX_BYTES - 10)
    fs.writeFileSync(file, filler)
    await append(file, { kind: 'x', filler: 'y'.repeat(100) })
    assert.deepEqual(listFiles(dir), ['audit.1.jsonl', 'audit.jsonl'])
    assert.equal(fs.statSync(path.join(dir, 'audit.1.jsonl')).size, filler.length)
    assert.equal(fs.statSync(file).size, Buffer.byteLength(`${JSON.stringify({ kind: 'x', filler: 'y'.repeat(100) })}\n`))
  })
})

describe('openAudit', () => {
  it('appends and reads back the records', async () => {
    const dir = tempDir('open')
    const file = path.join(dir, 'audit.jsonl')
    const audit = openAudit(file)
    await audit.append({ kind: 'flow.started', flowId: 'fb-1' })
    await audit.append({ kind: 'flow.finished', flowId: 'fb-1' })
    const lines = await audit.read()
    assert.equal(lines.length, 2)
    assert.equal(JSON.parse(lines[0]).kind, 'flow.started')
  })

  it('creates the trail file as soon as the trail is open', () => {
    const dir = tempDir('eager')
    const file = path.join(dir, 'state', 'flowboard', 'audit.jsonl')
    openAudit(file)
    assert.ok(fs.existsSync(file))
    assert.equal(fs.statSync(file).size, 0)
  })

  it('reads an empty trail as no lines', async () => {
    const dir = tempDir('empty-read')
    const audit = openAudit(path.join(dir, 'audit.jsonl'))
    assert.deepEqual(await audit.read(), [])
  })

  it('lists the segments it owns', () => {
    const dir = tempDir('segments')
    const audit = openAudit(path.join(dir, 'audit.jsonl'))
    assert.deepEqual(audit.segments(), [
      path.join(dir, 'audit.jsonl'),
      path.join(dir, 'audit.1.jsonl'),
      path.join(dir, 'audit.2.jsonl'),
    ])
  })
})
