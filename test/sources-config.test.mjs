/**
 * dsh-flowboard — source configuration tests (P2-1).
 *
 * The configuration file is something a person edits by hand, so these tests
 * pin down two things: what the validator accepts and refuses, and what
 * happens when the file is broken.
 *
 * The harness is a temporary directory: every test writes into a fresh one
 * under the system temp directory and removes it afterwards. Nothing outside
 * that directory is touched.
 *
 * Zero dependencies: `node:test` plus `node:assert/strict`.
 *
 *   node --test test/sources-config.test.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  FS_WATCH_KIND,
  HTTP_POLL_KIND,
  LOOPBACK_SOURCE_ID,
  MANUAL_SOURCE_ID,
  MIN_INTERVAL_MS,
  SOURCES_CONFIG_FILE_NAME,
  builtinSourceDefs,
  createSourcesConfigStore,
  isBuiltinSourceId,
  loadSourcesConfig,
  migrateSourcesConfig,
  newSourceId,
  redactSourceDef,
  saveSourcesConfig,
  sourceFieldTable,
  updateSourcesConfig,
  validateSourceDef,
} from '../src/lib/sources-config.js'
import { DEFAULT_INTERVAL_MS, HTTP_POLL_DEFINITION_FIELDS, normalizeHttpPollDefinition } from '../src/lib/http-poll.js'
import { FS_WATCH_DEFINITION_FIELDS, normalizeFsWatchDefinition } from '../src/lib/fs-watch.js'

/* -------------------------------------------------------------------------- *
 * Helpers
 * -------------------------------------------------------------------------- */

/**
 * Create a temporary directory and remove it when the test ends.
 *
 * @param {import('node:test').TestContext} t - the test context
 * @returns {string} the directory
 */
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-flowboard-sources-'))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

/**
 * Read the configuration file of a directory.
 *
 * @param {string} dir - the configuration directory
 * @returns {string} the raw file content
 */
function readFile(dir) {
  return fs.readFileSync(path.join(dir, SOURCES_CONFIG_FILE_NAME), 'utf8')
}

/* -------------------------------------------------------------------------- *
 * The field table
 * -------------------------------------------------------------------------- */

test('every kind has its own field table', () => {
  assert.deepEqual(sourceFieldTable('manual'), ['id', 'kind', 'label', 'enabled'])
  assert.deepEqual(sourceFieldTable('loopback-webhook'), ['id', 'kind', 'label', 'enabled'])
  assert.ok(sourceFieldTable(HTTP_POLL_KIND).includes('url'))
  assert.ok(sourceFieldTable(HTTP_POLL_KIND).includes('intervalMs'))
  assert.ok(sourceFieldTable(FS_WATCH_KIND).includes('watch'))
  assert.equal(sourceFieldTable('no-such-kind'), null)
})

test('the built-in ids are recognized', () => {
  assert.equal(isBuiltinSourceId(MANUAL_SOURCE_ID), true)
  assert.equal(isBuiltinSourceId(LOOPBACK_SOURCE_ID), true)
  assert.equal(isBuiltinSourceId('src-1234'), false)
})

/* -------------------------------------------------------------------------- *
 * The field table is the adapter's — the anti-divergence check
 * -------------------------------------------------------------------------- */

test('the field table of every kind covers every key the adapter normalizes', () => {
  // The point of this test: the configuration layer and the adapter must
  // never drift apart. The table the configuration layer enforces is the
  // adapter's own table, and the adapter's normalizer must not produce a
  // key the table does not name — otherwise a source the adapter accepted
  // would be refused by the configuration layer.
  const httpPoll = normalizeHttpPollDefinition({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    label: 'Build',
    enabled: true,
    url: 'https://example.test/api/items',
    method: 'POST',
    headers: { 'x-tenant': 'acme' },
    body: JSON.stringify({ page: 1 }),
    tokenEnv: 'POLL_TOKEN',
    tokenHeader: { name: 'x-api-token', env: 'POLL_TOKEN' },
    intervalMs: 30000,
    timeoutMs: 15000,
    maxBackoffMs: 600000,
    path: '$.data.items',
    condition: { path: '$.state', op: 'eq', value: 'open' },
    subjectKind: 'ticket',
    subjectIdPath: '$.id',
    titlePath: '$.title',
    dedupeKeyPath: '$.key',
    promptTemplate: 'Issue {{id}}',
    workspacePath: '/tmp/flowboard-workspace',
    agentPreset: 'standard',
    permissionPreset: 'read-only',
    workflow: 'review-loop',
    model: { provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'high', maxTokens: 4096 },
  })

  const fsWatch = normalizeFsWatchDefinition({
    id: 'src-2',
    kind: FS_WATCH_KIND,
    label: 'Watch',
    enabled: true,
    watch: os.tmpdir(),
    filter: '*.md',
    debounceMs: 3000,
    maxWaitMs: 60000,
    maxPending: 500,
    allowBroadWatch: false,
    subjectKind: 'file',
    titleTemplate: '{{path}}',
    promptTemplate: '{{paths}}',
    workspacePath: '/tmp/flowboard-workspace',
    agentPreset: 'standard',
    permissionPreset: 'read-only',
    workflow: 'review-loop',
  })

  const httpTable = sourceFieldTable(HTTP_POLL_KIND)
  const fsTable = sourceFieldTable(FS_WATCH_KIND)

  for (const key of Object.keys(httpPoll)) {
    assert.ok(httpTable.includes(key), `the http-poll field table is missing "${key}"`)
  }
  for (const key of Object.keys(fsWatch)) {
    // `watchRelative` is derived by the adapter, not read from the user.
    if (key === 'watchRelative') continue
    assert.ok(fsTable.includes(key), `the fs-watch field table is missing "${key}"`)
  }
})

test('the field table of a kind is the adapter table itself', () => {
  assert.deepEqual(sourceFieldTable(HTTP_POLL_KIND), [...HTTP_POLL_DEFINITION_FIELDS])
  assert.deepEqual(sourceFieldTable(FS_WATCH_KIND), [...FS_WATCH_DEFINITION_FIELDS])
})

test('the fs-watch field table has no interval and no credential fields', () => {
  assert.equal(FS_WATCH_DEFINITION_FIELDS.includes('intervalMs'), false)
  assert.equal(FS_WATCH_DEFINITION_FIELDS.includes('tokenEnv'), false)
  assert.equal(FS_WATCH_DEFINITION_FIELDS.includes('tokenHeader'), false)
})

/* -------------------------------------------------------------------------- *
 * The validator — the accepting paths
 * -------------------------------------------------------------------------- */

test('a well formed http-poll source is accepted', () => {
  const result = validateSourceDef({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    label: 'Build server',
    enabled: true,
    url: 'https://example.com/hooks',
    intervalMs: 30000,
    tokenEnv: 'BUILD_TOKEN',
    tokenHeader: { name: 'X-Token', env: 'BUILD_TOKEN' },
    subjectKind: 'ticket',
    workspacePath: '/tmp/flowboard-workspace',
  })

  assert.equal(result.ok, true)
  assert.equal(result.source.id, 'src-1')
  assert.equal(result.source.url, 'https://example.com/hooks')
  assert.equal(result.source.intervalMs, 30000)
  assert.equal(result.source.tokenEnv, 'BUILD_TOKEN')
  assert.deepEqual(result.source.tokenHeader, { name: 'X-Token', env: 'BUILD_TOKEN' })
  assert.equal(result.source.subjectKind, 'ticket')
  assert.equal(result.source.workspacePath, '/tmp/flowboard-workspace')
})

test('a source without an interval gets the default one', () => {
  const result = validateSourceDef({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    url: 'http://example.com/',
    subjectKind: 'ticket',
    workspacePath: '/tmp/flowboard-workspace',
  })

  assert.equal(result.ok, true)
  assert.equal(result.source.intervalMs, DEFAULT_INTERVAL_MS)
})

test('a source without a label falls back to its id', () => {
  const result = validateSourceDef({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    url: 'http://example.com/',
    subjectKind: 'ticket',
    workspacePath: '/tmp/flowboard-workspace',
  })

  assert.equal(result.ok, true)
  assert.equal(result.source.label, 'src-1')
  assert.equal(result.source.enabled, true)
})

test('a well formed fs-watch source is accepted', () => {
  const result = validateSourceDef({
    id: 'src-2',
    kind: FS_WATCH_KIND,
    watch: os.tmpdir(),
    workspacePath: '/tmp/flowboard-workspace',
  })

  assert.equal(result.ok, true)
  assert.equal(result.source.watch, os.tmpdir())
  assert.equal(result.source.workspacePath, '/tmp/flowboard-workspace')
})

test('a built-in source may keep its id and change its label', () => {
  const result = validateSourceDef(
    { label: 'Trigger by hand', enabled: false },
    { mode: 'update', previous: builtinSourceDefs()[0] },
  )

  assert.equal(result.ok, true)
  assert.equal(result.source.id, MANUAL_SOURCE_ID)
  assert.equal(result.source.kind, 'manual')
  assert.equal(result.source.label, 'Trigger by hand')
  assert.equal(result.source.enabled, false)
})

/* -------------------------------------------------------------------------- *
 * The validator — the refusing paths
 * -------------------------------------------------------------------------- */

test('an unknown field is refused', () => {
  const result = validateSourceDef({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    url: 'http://example.com/',
    retries: 3,
  })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('retries')))
})

test('a url that is not http or https is refused', () => {
  for (const url of ['ftp://example.com/', 'file:///etc/passwd', 'example.com', '/tmp/x']) {
    const result = validateSourceDef({ id: 'src-1', kind: HTTP_POLL_KIND, url })
    assert.equal(result.ok, false, `expected ${url} to be refused`)
    assert.ok(result.errors.some((error) => error.includes('url')))
  }
})

test('a url that carries credentials is refused', () => {
  const result = validateSourceDef({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    url: 'https://user:pass@example.com/',
  })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('credentials')))
})

test('a relative watch path is refused', () => {
  const result = validateSourceDef({ id: 'src-2', kind: FS_WATCH_KIND, watch: 'relative/dir' })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('absolute')))
})

test('a watch path that does not exist is refused', () => {
  const result = validateSourceDef({
    id: 'src-2',
    kind: FS_WATCH_KIND,
    watch: path.join(os.tmpdir(), 'dsh-flowboard-does-not-exist-9f2a'),
  })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('existing path')))
})

test('an interval below the floor is refused', () => {
  const result = validateSourceDef({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    url: 'http://example.com/',
    intervalMs: MIN_INTERVAL_MS - 1,
  })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('intervalMs')))
})

test('an interval that is not an integer is refused', () => {
  const result = validateSourceDef({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    url: 'http://example.com/',
    intervalMs: 1234.5,
  })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('intervalMs')))
})

test('a tokenEnv that is not an environment variable name is refused', () => {
  for (const tokenEnv of ['lowercase', '1LEADING_DIGIT', 'WITH-DASH', 'WITH SPACE', '']) {
    const result = validateSourceDef({
      id: 'src-1',
      kind: HTTP_POLL_KIND,
      url: 'http://example.com/',
      tokenEnv,
    })
    assert.equal(result.ok, false, `expected ${JSON.stringify(tokenEnv)} to be refused`)
    assert.ok(result.errors.some((error) => error.includes('tokenEnv')))
  }
})

test('a literal secret is refused', () => {
  for (const field of ['token', 'secret', 'apiKey', 'authorization', 'password']) {
    const result = validateSourceDef({
      id: 'src-1',
      kind: HTTP_POLL_KIND,
      url: 'http://example.com/',
      [field]: 'super-secret-value',
    })
    assert.equal(result.ok, false, `expected the literal in "${field}" to be refused`)
    assert.ok(result.errors.some((error) => error.includes('literal secret')))
  }
})

test('a literal secret nested in a container is refused', () => {
  const result = validateSourceDef({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    url: 'http://example.com/',
    headers: { authorization: 'Bearer super-secret-value' },
  })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('literal secret')))
})

test('an environment variable reference is not a literal secret', () => {
  const result = validateSourceDef({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    url: 'http://example.com/',
    token: '${BUILD_TOKEN}',
  })

  // The value is a reference, so the credential rule does not fire. The
  // closed field table still refuses the field itself: only `tokenEnv` and
  // `tokenHeader.env` may name a credential.
  assert.equal(result.ok, false)
  assert.equal(result.errors.some((error) => error.includes('literal secret')), false)
  assert.ok(result.errors.some((error) => error.includes('unknown field')))
})

test('a built-in source cannot be created with a reserved id', () => {
  const result = validateSourceDef({ id: MANUAL_SOURCE_ID, kind: 'manual', label: 'mine' })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('reserved')))
})

test('a built-in source cannot change its id', () => {
  const result = validateSourceDef(
    { id: 'manual-renamed' },
    { mode: 'update', previous: builtinSourceDefs()[0] },
  )

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('id')))
})

test('a built-in source cannot change its kind', () => {
  const result = validateSourceDef(
    { kind: HTTP_POLL_KIND },
    { mode: 'update', previous: builtinSourceDefs()[0] },
  )

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('kind')))
})

test('a built-in source cannot take a foreign field', () => {
  const result = validateSourceDef(
    { url: 'http://example.com/' },
    { mode: 'update', previous: builtinSourceDefs()[0] },
  )

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('built-in')))
})

test('a user source cannot claim the kind of a built-in source', () => {
  const result = validateSourceDef({ id: 'src-1', kind: 'manual', label: 'mine' })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('built-in source')))
})

test('an unknown kind is refused', () => {
  const result = validateSourceDef({ id: 'src-1', kind: 'carrier-pigeon', label: 'x' })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('unknown source kind')))
})

test('a definition that is not an object is refused', () => {
  const result = validateSourceDef('not an object')

  assert.equal(result.ok, false)
  assert.ok(result.errors.length > 0)
})

test('a source without an id is refused in create mode', () => {
  const result = validateSourceDef({ kind: HTTP_POLL_KIND, url: 'http://example.com/' })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('id')))
})

/* -------------------------------------------------------------------------- *
 * The nested structures are closed too (R2)
 * -------------------------------------------------------------------------- */

test('an unknown key inside a condition is refused and the path is named', () => {
  const result = validateSourceDef({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    url: 'http://example.com/',
    subjectKind: 'ticket',
    workspacePath: '/tmp/flowboard-workspace',
    condition: { path: '$.state', op: 'eq', value: 'open', foo: 'bar' },
  })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('condition.foo')))
})

test('an unknown key inside a model is refused and the path is named', () => {
  const result = validateSourceDef({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    url: 'http://example.com/',
    subjectKind: 'ticket',
    workspacePath: '/tmp/flowboard-workspace',
    model: { provider: 'deepseek-official', model: 'deepseek-chat', foo: 'bar' },
  })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('model.foo')))
})

test('an unknown key inside a tokenHeader is refused and the path is named', () => {
  const result = validateSourceDef({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    url: 'http://example.com/',
    subjectKind: 'ticket',
    workspacePath: '/tmp/flowboard-workspace',
    tokenHeader: { name: 'x-api-token', env: 'POLL_TOKEN', foo: 'bar' },
  })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('tokenHeader.foo')))
})

/* -------------------------------------------------------------------------- *
 * The adapter is the second layer (R3)
 * -------------------------------------------------------------------------- */

test('an http-poll source without a subjectKind is refused', () => {
  const result = validateSourceDef({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    url: 'http://example.com/',
    workspacePath: '/tmp/flowboard-workspace',
  })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('subjectKind')))
})

test('an http-poll source without a workspacePath is refused', () => {
  const result = validateSourceDef({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    url: 'http://example.com/',
    subjectKind: 'ticket',
  })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('workspacePath')))
})

test('an fs-watch source without a workspacePath is refused', () => {
  const result = validateSourceDef({ id: 'src-2', kind: FS_WATCH_KIND, watch: os.tmpdir() })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('workspacePath')))
})

test('an fs-watch source with an interval is refused', () => {
  const result = validateSourceDef({
    id: 'src-2',
    kind: FS_WATCH_KIND,
    watch: os.tmpdir(),
    workspacePath: '/tmp/flowboard-workspace',
    intervalMs: 30000,
  })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('intervalMs')))
})

test('an fs-watch source with a tokenEnv is refused', () => {
  const result = validateSourceDef({
    id: 'src-2',
    kind: FS_WATCH_KIND,
    watch: os.tmpdir(),
    workspacePath: '/tmp/flowboard-workspace',
    tokenEnv: 'WATCH_TOKEN',
  })

  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => error.includes('tokenEnv')))
})

test('the normalized definition is the adapter one', () => {
  const result = validateSourceDef({
    id: 'src-1',
    kind: HTTP_POLL_KIND,
    url: 'http://example.com/',
    subjectKind: 'ticket',
    workspacePath: '/tmp/flowboard-workspace',
  })

  assert.equal(result.ok, true)
  // The adapter fills its own defaults in.
  assert.equal(result.source.method, 'GET')
  assert.equal(result.source.path, '$.data.items')
  assert.equal(result.source.timeoutMs, 10000)
  assert.equal(result.source.maxBackoffMs, 300000)
  assert.equal(result.source.intervalMs, DEFAULT_INTERVAL_MS)
})

test('a derived field does not break the write-back', async (t) => {
  const dir = tempDir(t)

  // The adapter's own output carries `watchRelative`, which it *derives*.
  // The definition table does not name it, so the write-back has to drop it
  // — otherwise the adapter's output would be refused by the next
  // validation and the source could never be saved.
  const definition = normalizeFsWatchDefinition({
    id: 'src-2',
    kind: FS_WATCH_KIND,
    label: 'Watch',
    enabled: true,
    watch: os.tmpdir(),
    workspacePath: '/tmp/flowboard-workspace',
  })
  assert.equal(typeof definition.watchRelative, 'string')

  await saveSourcesConfig(dir, { sources: [definition] })

  const config = loadSourcesConfig(dir)
  const source = config.sources.find((entry) => entry.id === 'src-2')
  assert.equal(source.error, null)
  assert.equal(source.enabled, true)
})

test('an adapter error disables only that source', (t) => {  const dir = tempDir(t)
  fs.writeFileSync(
    path.join(dir, SOURCES_CONFIG_FILE_NAME),
    JSON.stringify({
      version: 1,
      sources: [
        {
          id: 'ok-1',
          kind: HTTP_POLL_KIND,
          label: 'Good',
          enabled: true,
          url: 'http://example.com/',
          subjectKind: 'ticket',
          workspacePath: '/tmp/flowboard-workspace',
        },
        {
          id: 'bad-1',
          kind: HTTP_POLL_KIND,
          label: 'Bad',
          enabled: true,
          url: 'http://example.com/',
          subjectKind: 'ticket',
          workspacePath: '/tmp/flowboard-workspace',
          condition: { path: '$.s', op: 'eq', foo: 'bar' },
        },
      ],
    }),
  )

  const config = loadSourcesConfig(dir)

  const good = config.sources.find((entry) => entry.id === 'ok-1')
  const bad = config.sources.find((entry) => entry.id === 'bad-1')

  // The broken source is disabled and says why…
  assert.equal(bad.enabled, false)
  assert.match(bad.error, /condition\.foo/)
  // …and every other source keeps working.
  assert.equal(good.enabled, true)
  assert.equal(good.error, null)
  assert.equal(config.error, null)
})

/* -------------------------------------------------------------------------- *
 * Redaction
 * -------------------------------------------------------------------------- */

test('redaction hides a literal but keeps the name of an environment variable', () => {
  const redacted = redactSourceDef({
    id: 'src-1',
    token: 'super-secret-value',
    tokenEnv: 'BUILD_TOKEN',
    tokenHeader: { name: 'X-Token', env: 'BUILD_TOKEN' },
  })

  assert.equal(redacted.token, '[redacted]')
  assert.equal(redacted.tokenEnv, 'BUILD_TOKEN')
  assert.deepEqual(redacted.tokenHeader, { name: 'X-Token', env: 'BUILD_TOKEN' })
})

/* -------------------------------------------------------------------------- *
 * The storage
 * -------------------------------------------------------------------------- */

test('a missing file yields the built-in sources', (t) => {
  const dir = tempDir(t)

  const config = loadSourcesConfig(dir)

  assert.equal(config.error, null)
  assert.deepEqual(
    config.sources.map((source) => source.id),
    [MANUAL_SOURCE_ID, LOOPBACK_SOURCE_ID],
  )
  assert.equal(config.sources[0].kind, 'manual')
  assert.equal(config.sources[1].kind, 'loopback-webhook')
})

test('the configuration is written atomically and read back', async (t) => {
  const dir = tempDir(t)

  await saveSourcesConfig(dir, {
    sources: [
      {
        id: 'src-1',
        kind: HTTP_POLL_KIND,
        label: 'Build',
        enabled: true,
        url: 'http://example.com/',
        intervalMs: 30000,
        subjectKind: 'ticket',
        workspacePath: '/tmp/flowboard-workspace',
      },
    ],
  })

  const raw = readFile(dir)
  assert.ok(raw.includes('"version": 1'))
  assert.ok(raw.includes('"src-1"'))
  // The write leaves no temporary file behind.
  const entries = fs.readdirSync(dir)
  assert.deepEqual(entries, [SOURCES_CONFIG_FILE_NAME])

  const config = loadSourcesConfig(dir)
  assert.equal(config.error, null)
  assert.ok(config.sources.some((source) => source.id === 'src-1'))
})

test('the file is picked up without a restart', async (t) => {
  const dir = tempDir(t)

  await saveSourcesConfig(dir, {
    sources: [
      {
        id: 'src-1',
        kind: HTTP_POLL_KIND,
        label: 'Build',
        enabled: true,
        url: 'http://example.com/',
        subjectKind: 'ticket',
        workspacePath: '/tmp/flowboard-workspace',
      },
    ],
  })

  // The user edits the file by hand.
  fs.writeFileSync(
    path.join(dir, SOURCES_CONFIG_FILE_NAME),
    JSON.stringify({
      version: 1,
      sources: [
        {
          id: 'src-9',
          kind: FS_WATCH_KIND,
          label: 'By hand',
          enabled: true,
          watch: os.tmpdir(),
          workspacePath: '/tmp/flowboard-workspace',
        },
      ],
    }),
  )

  const config = loadSourcesConfig(dir)
  assert.ok(config.sources.some((source) => source.id === 'src-9'))
  // The file is the whole truth: the source it no longer names is gone.
  assert.equal(config.sources.some((source) => source.id === 'src-1'), false)
})

test('a corrupt file is reported and the built-in sources are still served', (t) => {
  const dir = tempDir(t)
  fs.writeFileSync(path.join(dir, SOURCES_CONFIG_FILE_NAME), '{ this is not json')

  const config = loadSourcesConfig(dir)

  assert.ok(config.error !== null)
  assert.match(config.error, /not valid JSON/)
  assert.deepEqual(
    config.sources.map((source) => source.id),
    [MANUAL_SOURCE_ID, LOOPBACK_SOURCE_ID],
  )
})

test('a file with an unknown version is reported', (t) => {
  const dir = tempDir(t)
  fs.writeFileSync(path.join(dir, SOURCES_CONFIG_FILE_NAME), JSON.stringify({ version: 99, sources: [] }))

  const config = loadSourcesConfig(dir)

  assert.ok(config.error !== null)
  assert.match(config.error, /newer version/)
})

test('a source with an unknown field is disabled and carries the reason', (t) => {
  const dir = tempDir(t)
  fs.writeFileSync(
    path.join(dir, SOURCES_CONFIG_FILE_NAME),
    JSON.stringify({
      version: 1,
      sources: [{ id: 'src-1', kind: HTTP_POLL_KIND, label: 'Broken', enabled: true, url: 'http://example.com/', retries: 3 }],
    }),
  )

  const config = loadSourcesConfig(dir)
  const source = config.sources.find((entry) => entry.id === 'src-1')

  assert.ok(source !== undefined)
  assert.equal(source.enabled, false)
  assert.ok(typeof source.error === 'string' && source.error.includes('retries'))
})

test('a version 0 file is migrated', () => {
  const migrated = migrateSourcesConfig({ sources: [] })

  assert.equal(migrated.version, 1)
  assert.deepEqual(migrated.sources, [])
})

test('a file with a malformed sources list is refused', () => {
  assert.throws(() => migrateSourcesConfig({ version: 1, sources: 'nope' }), /malformed/)
})

test('a broken source keeps its definition when the file is written back', async (t) => {
  const dir = tempDir(t)
  fs.writeFileSync(
    path.join(dir, SOURCES_CONFIG_FILE_NAME),
    JSON.stringify({
      version: 1,
      sources: [{ id: 'src-1', kind: HTTP_POLL_KIND, label: 'Broken', enabled: true, url: 'http://example.com/', retries: 3 }],
    }),
  )

  // The update that a toggle does: read, change one flag, write.
  await updateSourcesConfig(dir, (config) => {
    const source = config.sources.find((entry) => entry.id === 'src-1')
    source.enabled = false
    return config
  })

  const stored = JSON.parse(readFile(dir))
  const source = stored.sources.find((entry) => entry.id === 'src-1')
  // The user's work is not thrown away by a toggle.
  assert.equal(source.retries, 3)
  assert.equal(source.enabled, false)
})

test('a broken source never writes a literal secret back to the file', async (t) => {
  const dir = tempDir(t)
  fs.writeFileSync(
    path.join(dir, SOURCES_CONFIG_FILE_NAME),
    JSON.stringify({
      version: 1,
      sources: [{ id: 'src-1', kind: HTTP_POLL_KIND, label: 'Broken', enabled: true, url: 'http://example.com/', token: 'super-secret-value' }],
    }),
  )

  await updateSourcesConfig(dir, (config) => {
    const source = config.sources.find((entry) => entry.id === 'src-1')
    source.enabled = false
    return config
  })

  assert.equal(readFile(dir).includes('super-secret-value'), false)
})

test('a literal secret never reaches the file', async (t) => {
  const dir = tempDir(t)

  await assert.rejects(
    () =>
      saveSourcesConfig(dir, {
        sources: [{ id: 'src-1', kind: HTTP_POLL_KIND, label: 'x', enabled: true, url: 'http://example.com/', token: 'super-secret-value' }],
      }),
    /cannot be stored/,
  )

  const file = path.join(dir, SOURCES_CONFIG_FILE_NAME)
  assert.equal(fs.existsSync(file), false)
})

test('an update writes the new state and reads it back', async (t) => {
  const dir = tempDir(t)

  const stored = await updateSourcesConfig(dir, (config) => ({
    ...config,
    sources: [
      ...config.sources,
      {
        id: 'src-1',
        kind: HTTP_POLL_KIND,
        label: 'Build',
        enabled: true,
        url: 'http://example.com/',
        subjectKind: 'ticket',
        workspacePath: '/tmp/flowboard-workspace',
      },
    ],
  }))

  assert.ok(stored.sources.some((source) => source.id === 'src-1'))
  assert.ok(readFile(dir).includes('src-1'))
})

test('the store exposes the file it owns', (t) => {
  const dir = tempDir(t)
  const store = createSourcesConfigStore(dir)

  assert.equal(store.file, path.join(dir, SOURCES_CONFIG_FILE_NAME))
  assert.equal(store.load().error, null)
})

/* -------------------------------------------------------------------------- *
 * Identifiers
 * -------------------------------------------------------------------------- */

test('a fresh source id is usable', () => {
  const id = newSourceId()

  assert.match(id, /^src-[0-9a-f]{8}$/)
  const result = validateSourceDef({
    id,
    kind: HTTP_POLL_KIND,
    url: 'http://example.com/',
    subjectKind: 'ticket',
    workspacePath: '/tmp/flowboard-workspace',
  })
  assert.equal(result.ok, true)
})
