/**
 * dsh-flowboard — public source-kind registry tests (P3-1).
 *
 * Zero dependencies, `node:test` only.
 *
 * The registry is the single extension seam: a third-party bundle registers
 * a kind with its own field table, normalizer, signature, driver and probe,
 * and the core picks it up without knowing the kind's name.
 *
 * @module dsh-flowboard/test/source-kinds
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createExecutor } from '../src/lib/executor.js'
import { openAudit } from '../src/lib/audit.js'
import { createRoutes, API_PREFIX } from '../src/lib/routes.js'
import { createScheduler } from '../src/lib/scheduler.js'
import {
  createSourceKindRegistry,
  sourceKindRegistry,
} from '../src/lib/source-kinds.js'
import {
  createSourcesConfigStore,
  sourceFieldTable,
  validateSourceDef,
} from '../src/lib/sources-config.js'
import { openStore } from '../src/lib/store.js'
import * as sdk from '../src/lib/sdk.js'

/** A minimal third-party kind spec — no platform-specific names. */
function thirdPartyKindSpec() {
  return {
    kind: 'demo-third-party',
    mode: 'poll',
    fields: ['id', 'kind', 'label', 'enabled', 'endpoint', 'intervalMs', 'workspacePath', 'subjectKind'],
    derivedFields: [],
    normalize: (def) => ({
      id: def.id,
      kind: def.kind,
      label: def.label ?? def.id,
      enabled: def.enabled !== false,
      endpoint: def.endpoint,
      intervalMs: def.intervalMs ?? 5000,
      workspacePath: def.workspacePath,
      subjectKind: def.subjectKind ?? 'demo',
    }),
    signature: (def) => JSON.stringify([def.endpoint, def.intervalMs, def.workspacePath]),
    createPoller: (def, deps) => ({
      id: def.id,
      async pollOnce() {
        return { ok: true, events: [], values: {}, total: 0, matched: 0 }
      },
      nextDelayMs: () => def.intervalMs ?? 5000,
    }),
    probe: async (def) => ({ ok: true, status: 200, preview: [{ endpoint: def.endpoint }] }),
    clientFields: [
      { name: 'endpoint', type: 'text' },
      { name: 'intervalMs', type: 'number' },
      { name: 'workspacePath', type: 'text' },
    ],
    label: { zh: '第三方示例', en: 'Third-party demo' },
    idPrefix: 'demo',
  }
}

test('the public SDK exports the stable extension surface', () => {
  for (const name of [
    'createSourceKindRegistry',
    'normalizeDetectionEvent',
    'tryNormalizeEvent',
    'resolveDedupeKey',
    'evaluateCondition',
    'backoffDelay',
    'redactSecrets',
    'getByPath',
    'interpolate',
  ]) {
    assert.equal(typeof sdk[name], 'function', `sdk.${name} is a function`)
  }
  assert.equal(typeof sdk.sourceKindRegistry.register, 'function')
})

test('built-in kinds are registered in the shared registry', () => {
  assert.deepEqual(
    sourceKindRegistry.list().map((k) => k.kind).sort(),
    ['fs-watch', 'http-poll', 'loopback-webhook', 'manual'],
  )
})

test('the field table invariant holds for every registered kind', () => {
  const minimal = {
    id: 'src-1',
    kind: 'http-poll',
    label: 'Demo',
    enabled: true,
    url: 'https://example.test/items',
    subjectKind: 'issue',
    workspacePath: '/tmp/flowboard-workspace',
    endpoint: 'https://example.test/demo',
    watch: '/tmp',
  }
  for (const entry of sourceKindRegistry.list()) {
    const table = sourceFieldTable(entry.kind)
    assert.notEqual(table, null, `${entry.kind} has a field table`)
    assert.deepEqual(table, [...entry.fields], `${entry.kind} table is the adapter table`)
    const normalized = entry.normalize(
      entry.mode === 'builtin'
        ? { id: 'src-1', kind: entry.kind, label: 'Demo', enabled: true }
        : { ...minimal, kind: entry.kind },
    )
    for (const key of Object.keys(normalized)) {
      if (entry.derivedFields.includes(key)) continue
      assert.ok(table.includes(key), `${entry.kind} table covers "${key}"`)
    }
  }
})

test('a third-party kind can be registered, used, and disposed', async (t) => {
  const registry = createSourceKindRegistry()
  const spec = thirdPartyKindSpec()
  const dispose = registry.register(spec)

  assert.equal(registry.has(spec.kind), true)
  assert.deepEqual(registry.fieldsOf(spec.kind), spec.fields)
  assert.equal(registry.modeOf(spec.kind), 'poll')
  assert.equal(typeof registry.probeOf(spec.kind), 'function')
  assert.throws(() => registry.register(spec), /already registered/)
  assert.equal(registry.snapshot().find((k) => k.kind === spec.kind).idPrefix, 'demo')

  dispose()
  assert.equal(registry.has(spec.kind), false)
  registry.dispose()
})

test('registering a third kind makes it visible to config, scheduler, and probe routes', async (t) => {
  const dispose = sourceKindRegistry.register(thirdPartyKindSpec())
  t.after(dispose)

  const def = {
    id: 'demo-1',
    kind: 'demo-third-party',
    label: 'Demo source',
    enabled: true,
    endpoint: 'https://example.test/demo',
    intervalMs: 5000,
    workspacePath: '/tmp/flowboard-demo',
    subjectKind: 'demo',
  }
  assert.deepEqual(sourceFieldTable('demo-third-party'), [...thirdPartyKindSpec().fields])
  assert.equal(validateSourceDef(def).ok, true)
  assert.equal(validateSourceDef({ ...def, unknownField: 1 }).ok, false)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-p3-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const sourcesConfig = createSourcesConfigStore(dir)
  await sourcesConfig.save({ version: 1, sources: [def] })

  const store = openStore(path.join(dir, 'state.json'))
  const audit = openAudit(path.join(dir, 'audit.jsonl'))
  const dispatched = []
  const executor = createExecutor({
    ctx: {},
    store,
    audit,
    flows: new Map(),
    webhookRuntime: { dispatch: (d) => dispatched.push(d) },
  })
  const scheduler = createScheduler({
    ctx: {},
    store,
    audit,
    sourcesConfig,
    executor,
    deps: { now: () => Date.now() },
  })
  const routes = createRoutes({
    ctx: {},
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    store,
    audit,
    sourcesConfig,
    executor,
    logger: { warn() {} },
  })
  t.after(() => {
    scheduler.close()
    routes.dispose()
  })

  // Direct handler invocation (same as routes.test.mjs)
  const [route] = routes.routes
  const captured = []
  const req = {
    url: `${API_PREFIX}/source-kinds`,
    method: 'GET',
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
  }
  const res = {
    status: 0,
    headers: {},
    headersSent: false,
    destroyed: false,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value
    },
    writeHead(status, headers) {
      this.status = status
      this.headersSent = true
      for (const [name, value] of Object.entries(headers ?? {})) {
        this.headers[name.toLowerCase()] = value
      }
    },
    end(body) {
      if (body !== undefined) this.body = body
      this.headersSent = true
      if (this.body) captured.push({ status: this.status, body: JSON.parse(this.body) })
    },
  }
  await route.handler(req, res, { principal: { kind: 'owner' } })
  assert.equal(captured[0].status, 200)
  assert.ok(captured[0].body.data.some((k) => k.kind === 'demo-third-party'))

  await scheduler.start()
  assert.equal(scheduler.getEntry('demo-1')?.kind, 'demo-third-party')
  assert.equal(scheduler.getStates().some((s) => s.id === 'demo-1' && s.kind === 'demo-third-party'), true)
})

test('an unregistered kind is still refused', () => {
  assert.equal(sourceFieldTable('no-such-kind'), null)
  assert.equal(validateSourceDef({ id: 'x', kind: 'no-such-kind', label: 'X', enabled: true }).ok, false)
})
