/**
 * dsh-flowboard — bundled skill provider tests (P7 C2).
 *
 * The provider is hand-written (core has zero dependencies) but must match
 * the host skill registry's contract exactly: kebab-case name, provider
 * ownership, bundled rank, and a `SKILL.md`-missing degradation that never
 * stops the plugin from activating.
 *
 * Zero dependencies: `node:test` plus `node:assert/strict`.
 *
 *   node --test test/skill.test.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  BUNDLED_SKILL_RANK,
  SKILL_BODY_PATH,
  SKILL_DESCRIPTION,
  SKILL_NAME,
  SKILL_PROVIDER_NAME,
  SKILL_RESOURCE_BASE,
  createSkillProvider,
  readSkillBody,
  registerSkillProvider,
} from '../src/lib/skill.js'
import { apply, inject } from '../index.js'
import {
  MAX_SKILL_DESCRIPTION_LENGTH,
  SKILL_NAME_PATTERN,
  checkHygiene,
} from '../scripts/check-hygiene.mjs'

/* -------------------------------------------------------------------------- *
 * The provider contract
 * -------------------------------------------------------------------------- */

test('the skill name, provider and rank satisfy the registry contract', () => {
  assert.equal(SKILL_NAME, 'flowboard-config')
  assert.ok(SKILL_NAME_PATTERN.test(SKILL_NAME))
  assert.equal(SKILL_PROVIDER_NAME, 'flowboard')
  assert.notEqual(SKILL_PROVIDER_NAME, 'runtime')
  // The documented value of the host's BUNDLED_SKILL_RANK.
  assert.equal(BUNDLED_SKILL_RANK, 600)
  assert.ok(SKILL_DESCRIPTION.length > 0)
  assert.ok(SKILL_DESCRIPTION.length <= MAX_SKILL_DESCRIPTION_LENGTH)
  assert.equal(SKILL_RESOURCE_BASE.kind, 'directory')
  assert.equal(typeof SKILL_RESOURCE_BASE.path, 'string')
})

test('skills is not in the top-level inject list', () => {
  assert.equal(inject.includes('skills'), false)
  assert.ok(inject.includes('tools'))
})

test('a missing SKILL.md degrades to an empty catalog and warns once', async () => {
  const warnings = []
  const provider = createSkillProvider({
    logger: { warn: (message) => warnings.push(message) },
    load: async () => null,
  })
  assert.equal(provider.name, SKILL_PROVIDER_NAME)
  assert.deepEqual(await provider.list(), [])
  assert.deepEqual(await provider.list(), [])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /SKILL\.md|skill body/i)
  await assert.rejects(() => provider.get({}), /skill body is missing/)
})

test('a provider with a body answers one candidate and the loaded definition', async () => {
  const candidate = {
    name: SKILL_NAME,
    description: SKILL_DESCRIPTION,
    invocation: { modelInvocable: true, userInvocable: true },
    provider: SKILL_PROVIDER_NAME,
    source: 'bundled',
    resourceBase: SKILL_RESOURCE_BASE,
    rank: BUNDLED_SKILL_RANK,
    locator: SKILL_BODY_PATH,
  }
  const definition = {
    name: SKILL_NAME,
    description: SKILL_DESCRIPTION,
    invocation: { modelInvocable: true, userInvocable: true },
    provider: SKILL_PROVIDER_NAME,
    source: 'bundled',
    resourceBase: SKILL_RESOURCE_BASE,
    content: '# flowboard-config\n\nBody.\n',
  }
  let loads = 0
  const provider = createSkillProvider({
    load: async () => {
      loads += 1
      return { candidate, definition }
    },
  })
  const listed = await provider.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].provider, provider.name)
  assert.equal(listed[0].rank, BUNDLED_SKILL_RANK)
  assert.equal(listed[0].name, SKILL_NAME)
  assert.equal(listed[0].invocation.modelInvocable, true)
  assert.equal(listed[0].invocation.userInvocable, true)
  assert.equal((await provider.get(listed[0])).content, definition.content)
  // The body is read once per registration lifetime.
  assert.equal(loads, 1)
})

test('readSkillBody answers null while the skill content card has not landed', async () => {
  const loaded = await readSkillBody()
  if (fs.existsSync(SKILL_BODY_PATH)) {
    assert.ok(loaded !== null)
    assert.equal(typeof loaded.definition.content, 'string')
  } else {
    assert.equal(loaded, null)
  }
})

test('registerSkillProvider uses a runtime ctx.inject, not a hard dependency', () => {
  const calls = []
  const disposers = []
  const ctx = {
    logger: { warn: () => {} },
    inject(deps, callback) {
      calls.push(deps)
      callback({ skills: { registerProvider: (create) => {
        const provider = create()
        disposers.push(provider.name)
        return () => {}
      } } })
      return () => {}
    },
  }
  registerSkillProvider(ctx, { logger: ctx.logger, load: async () => null })
  assert.deepEqual(calls, [['skills']])
  assert.deepEqual(disposers, [SKILL_PROVIDER_NAME])
})

test('registerSkillProvider tolerates a host without ctx.inject', () => {
  assert.doesNotThrow(() => registerSkillProvider({ logger: { warn: () => {} } }))
  assert.doesNotThrow(() => registerSkillProvider(undefined))
})

test('a broken registerProvider does not throw out of registerSkillProvider', () => {
  const warnings = []
  assert.doesNotThrow(() =>
    registerSkillProvider(
      {
        logger: { warn: (message) => warnings.push(message) },
        inject() { throw new Error('service unavailable') },
      },
      { logger: { warn: (message) => warnings.push(message) } },
    ),
  )
  assert.equal(warnings.length, 1)
})

/* -------------------------------------------------------------------------- *
 * The assembly: activation never depends on the skills service
 * -------------------------------------------------------------------------- */

/**
 * A fake host context for the real `apply()`.
 *
 * @param {string} home - the isolated Harness home
 * @param {object} [options] - the host options
 * @param {boolean} [options.withInject=true] - whether ctx.inject exists
 * @returns {object} the fake host
 */
function createHost(home, options = {}) {
  const tools = []
  const effects = []
  const injections = []
  const routes = []
  const ctx = {
    webhookRuntime: {
      register() { return () => {} },
      dispatch() { return { ok: true } },
    },
    webServer: {
      register(route) { routes.push(route); return () => {} },
      routes,
    },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    tools: {
      register(tool) { tools.push(tool); return () => {} },
      tools,
    },
    logger: { warn: () => {} },
    effect(execute) {
      const dispose = execute()
      effects.push({ dispose })
      return () => { if (typeof dispose === 'function') dispose() }
    },
    on() { return () => {} },
    get(name) { return name === 'dshHomePath' ? () => home : undefined },
  }
  if (options.withInject !== false) {
    ctx.inject = (deps, callback) => {
      injections.push({ deps, callback })
      return { deps, callback }
    }
  }
  return { ctx, tools, effects, injections, routes }
}

/**
 * Make a temporary directory that is removed after the test.
 *
 * @param {import('node:test').TestContext} t - the test context
 * @returns {string} the absolute path
 */
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-skill-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('apply activates with no skills service and still injects skills at runtime', async (t) => {
  const home = tempDir(t)
  const { ctx, tools, effects, injections } = createHost(home, { withInject: false })
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    assert.doesNotThrow(() => apply(ctx, {}))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
  try {
    assert.ok(tools.some((tool) => tool.name === 'flowboard_config'))
    assert.ok(tools.some((tool) => tool.name === 'flowboard_report'))
    assert.equal(injections.length, 0)
  } finally {
    for (const effect of effects.splice(0)) {
      if (typeof effect.dispose === 'function') effect.dispose()
    }
  }
})

test('apply uses ctx.inject([skills]) and a real registry would accept the provider', async (t) => {
  const home = tempDir(t)
  const { ctx, effects, injections } = createHost(home)
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    apply(ctx, {})
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
  try {
    assert.equal(injections.length, 1)
    assert.deepEqual(injections[0].deps, ['skills'])
    // Exercise the callback with a registry that validates the provider shape.
    const registered = []
    injections[0].callback({
      skills: {
        registerProvider(create) {
          const provider = create({ signal: new AbortController().signal, invalidate() {} })
          assert.equal(typeof provider.list, 'function')
          assert.equal(typeof provider.get, 'function')
          registered.push(provider)
          return () => {}
        },
      },
    })
    assert.equal(registered.length, 1)
    assert.equal(registered[0].name, SKILL_PROVIDER_NAME)
    assert.ok(Array.isArray(await registered[0].list()))
  } finally {
    for (const effect of effects.splice(0)) {
      if (typeof effect.dispose === 'function') effect.dispose()
    }
  }
})

test('the repository passes the hygiene gate', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
  const report = checkHygiene(root)
  assert.deepEqual(report.issues, [])
})
