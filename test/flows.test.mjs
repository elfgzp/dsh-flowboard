/**
 * dsh-flowboard — FlowSpec loading and validation tests (P1-2).
 *
 * The FlowSpec is a closed field set (ADR 0002). These tests pin down all ten
 * validation rules with one positive and one negative case each, plus the
 * user-override behaviour: an override applies in memory, never rewrites the
 * system file, and an illegal override refuses to start the flow.
 *
 * Zero dependencies: `node:test` plus `node:assert/strict`.
 *
 *   node --test test/flows.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  applyFlowOverride,
  createFlowSpecStore,
  defaultCustomFlowsDir,
  defaultSystemFlowsDir,
  defaultUserFlowsDir,
  loadFlows,
  validateFlowSpec,
  DONE,
  DEFAULT_MAX_RUNS,
  DEFAULT_ONCE,
  DEFAULT_TIMEOUT,
  FAILURE_KINDS,
  FLOW_FIELDS,
  STEP_FIELDS,
} from '../src/lib/flows.js'
import { CUSTOM_FLOWS_DIR_NAME, flowboardPaths } from '../src/lib/paths.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = join(HERE, '..')
const BUILTIN_FLOWS_DIR = join(PACKAGE_ROOT, 'flows')

/**
 * Create a throwaway directory tree and return a disposer.
 *
 * @returns {{ dir: string, cleanup: () => void }} the directory and its disposer
 */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-flowboard-flows-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/**
 * Write a file, creating the parent directories.
 *
 * @param {string} file - absolute file path
 * @param {string} content - file content
 * @returns {void}
 */
function writeFile(file, content) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content, 'utf8')
}

/**
 * A minimal valid flow definition.
 *
 * @param {object} [overrides] - fields to override on the top level
 * @param {Record<string, object>} [stepOverrides] - per-step overrides
 * @returns {object} the raw flow definition
 */
function validFlow(overrides = {}, stepOverrides = {}) {
  const steps = {
    review: {
      prompt: 'review it',
      on_pass: 'fix',
      on_fail: { product: 'fix' },
      ...(stepOverrides.review ?? {}),
    },
    fix: {
      prompt: 'fix it',
      on_pass: 'review',
      max_runs: 2,
      ...(stepOverrides.fix ?? {}),
    },
  }
  return { name: 'demo-flow', entry: 'review', steps, ...overrides }
}

/**
 * Validate a raw definition and return the result.
 *
 * @param {unknown} raw - the raw definition
 * @param {object} [options] - validation options
 * @returns {{ ok: boolean, spec: object|null, errors: object[] }} the result
 */
function check(raw, options = {}) {
  return validateFlowSpec(raw, options)
}

/**
 * Whether a validation result carries an error for a given rule number.
 *
 * @param {{ errors: object[] }} result - the validation result
 * @param {number} ruleNumber - the rule number
 * @returns {boolean} true when the rule produced an error
 */
function hasRule(result, ruleNumber) {
  return result.errors.some((error) => error.ruleNumber === ruleNumber)
}

/* -------------------------------------------------------------------------- *
 * Rule 1 — the flow name
 * -------------------------------------------------------------------------- */

test('rule 1: a well-formed name whose stem matches the file name is accepted', () => {
  const { dir, cleanup } = tempDir()
  try {
    const file = join(dir, 'demo-flow.json')
    writeFile(file, JSON.stringify(validFlow()))
    const result = check(validFlow(), { file })
    assert.equal(result.ok, true, JSON.stringify(result.errors))
    assert.equal(result.spec.name, 'demo-flow')
  } finally {
    cleanup()
  }
})

test('rule 1: a name outside the pattern is rejected', () => {
  const result = check(validFlow({ name: 'Demo_Flow' }))
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 1), true)
})

test('rule 1: a name that disagrees with the file name is rejected', () => {
  const { dir, cleanup } = tempDir()
  try {
    const file = join(dir, 'other-name.json')
    writeFile(file, JSON.stringify(validFlow()))
    const result = check(validFlow(), { file })
    assert.equal(result.ok, false)
    assert.equal(hasRule(result, 1), true)
    assert.match(result.errors[0].message, /不一致/)
  } finally {
    cleanup()
  }
})

/* -------------------------------------------------------------------------- *
 * Rule 2 — the entry step
 * -------------------------------------------------------------------------- */

test('rule 2: an entry that names a step is accepted', () => {
  const result = check(validFlow({ entry: 'fix' }))
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.spec.entry, 'fix')
})

test('rule 2: an entry outside the step table is rejected', () => {
  const result = check(validFlow({ entry: 'missing' }))
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 2), true)
})

/* -------------------------------------------------------------------------- *
 * Rule 3 — jump targets
 * -------------------------------------------------------------------------- */

test('rule 3: targets naming a step or the terminal keyword are accepted', () => {
  const result = check(validFlow())
  assert.equal(result.ok, true, JSON.stringify(result.errors))
})

test('rule 3: an on_pass target that names no step is rejected', () => {
  const result = check(validFlow({}, { review: { on_pass: 'nowhere' } }))
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 3), true)
})

test('rule 3: an on_fail target that names no step is rejected', () => {
  const result = check(validFlow({}, { review: { on_fail: { product: 'nowhere' } } }))
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 3), true)
})

/* -------------------------------------------------------------------------- *
 * Rule 4 — the entry chain
 * -------------------------------------------------------------------------- */

test('rule 4: a chain that reaches the terminal keyword is accepted', () => {
  const result = check(
    validFlow(
      { entry: 'fix' },
      { review: { on_pass: 'done' }, fix: { on_pass: 'done', max_runs: 2 } },
    ),
  )
  assert.equal(result.ok, true, JSON.stringify(result.errors))
})

test('rule 4: a chain that can never reach the terminal keyword is rejected', () => {
  // `fix` points back at `review`, and `review` points at `fix`: the chain
  // never reaches "done" and the loop has no run budget of its own.
  const result = check(
    validFlow({}, { review: { on_pass: 'fix' }, fix: { on_pass: 'review', max_runs: 1 } }),
  )
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 4), true)
})

test('rule 4: an unbounded cycle is rejected', () => {
  // Both steps keep a run budget of 1, so the loop has no budget at all.
  const result = check(
    validFlow(
      { entry: 'review' },
      { review: { on_pass: 'fix' }, fix: { on_pass: 'review', max_runs: 1 } },
    ),
  )
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 4), true)
  assert.ok(result.errors.some((error) => error.rule === 'chain-cycle'))
})

test('rule 4: a bounded cycle is accepted, and rejected in strict mode', () => {
  const raw = validFlow(
    { entry: 'review' },
    { review: { on_pass: 'fix' }, fix: { on_pass: 'review', max_runs: 2 } },
  )
  assert.equal(check(raw).ok, true, 'a cycle backed by a run budget is legal')
  const strict = check(raw, { allowBoundedCycles: false })
  assert.equal(strict.ok, false)
  assert.equal(hasRule(strict, 4), true)
})

/* -------------------------------------------------------------------------- *
 * Rule 5 — max_runs and once
 * -------------------------------------------------------------------------- */

test('rule 5: a positive max_runs and a boolean once are accepted', () => {
  const result = check(validFlow({}, { fix: { max_runs: 3, once: true } }))
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.spec.steps.fix.max_runs, 3)
  assert.equal(result.spec.steps.fix.once, true)
})

test('rule 5: omitted max_runs and once fall back to their defaults', () => {
  const result = check(validFlow({}, { review: { max_runs: undefined } }))
  const raw = validFlow()
  delete raw.steps.review.max_runs
  delete raw.steps.review.once
  const withDefaults = check(raw)
  assert.equal(withDefaults.ok, true, JSON.stringify(withDefaults.errors))
  assert.equal(withDefaults.spec.steps.review.max_runs, DEFAULT_MAX_RUNS)
  assert.equal(withDefaults.spec.steps.review.once, DEFAULT_ONCE)
})

test('rule 5: a max_runs below one is rejected', () => {
  const result = check(validFlow({}, { fix: { max_runs: 0 } }))
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 5), true)
})

test('rule 5: a non-integer max_runs is rejected', () => {
  const result = check(validFlow({}, { fix: { max_runs: 1.5 } }))
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 5), true)
})

test('rule 5: a non-boolean once is rejected', () => {
  const result = check(validFlow({}, { fix: { once: 'yes' } }))
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 5), true)
})

/* -------------------------------------------------------------------------- *
 * Rule 6 — the timeout
 * -------------------------------------------------------------------------- */

test('rule 6: a timeout that matches the pattern is accepted', () => {
  const result = check(validFlow({}, { review: { timeout: '90s' } }))
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.spec.steps.review.timeout, '90s')
})

test('rule 6: an omitted timeout falls back to the default', () => {
  const raw = validFlow()
  delete raw.steps.review.timeout
  const result = check(raw)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.spec.steps.review.timeout, DEFAULT_TIMEOUT)
})

test('rule 6: a timeout without a unit is rejected', () => {
  const result = check(validFlow({}, { review: { timeout: '30' } }))
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 6), true)
})

test('rule 6: a timeout with an unknown unit is rejected', () => {
  const result = check(validFlow({}, { review: { timeout: '30d' } }))
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 6), true)
})

test('rule 6: a zero-length timeout is rejected', () => {
  const result = check(validFlow({}, { review: { timeout: '0s' } }))
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 6), true)
})

/* -------------------------------------------------------------------------- *
 * Rule 7 — the prompt
 * -------------------------------------------------------------------------- */

test('rule 7: an inline prompt is accepted', () => {
  const result = check(validFlow())
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.spec.steps.review.prompt, 'review it')
})

test('rule 7: a relative prompt_file that exists and is not empty is accepted', () => {
  const { dir, cleanup } = tempDir()
  try {
    writeFile(join(dir, 'prompts', 'review.md'), '# review\n')
    const raw = validFlow({}, { review: { prompt: undefined, prompt_file: 'prompts/review.md' } })
    delete raw.steps.review.prompt
    const result = check(raw, { file: join(dir, 'demo-flow.json') })
    assert.equal(result.ok, true, JSON.stringify(result.errors))
    assert.equal(result.spec.steps.review.prompt_file, 'prompts/review.md')
    assert.equal(result.spec.steps.review.resolvedPromptFile, join(dir, 'prompts', 'review.md'))
  } finally {
    cleanup()
  }
})

test('rule 7: declaring both prompt and prompt_file is rejected', () => {
  const { dir, cleanup } = tempDir()
  try {
    writeFile(join(dir, 'prompts', 'review.md'), '# review\n')
    const raw = validFlow({}, { review: { prompt_file: 'prompts/review.md' } })
    const result = check(raw, { file: join(dir, 'demo-flow.json') })
    assert.equal(result.ok, false)
    assert.equal(hasRule(result, 7), true)
  } finally {
    cleanup()
  }
})

test('rule 7: declaring neither prompt nor prompt_file is rejected', () => {
  const raw = validFlow()
  delete raw.steps.review.prompt
  const result = check(raw)
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 7), true)
})

test('rule 7: an absolute prompt_file is rejected', () => {
  const raw = validFlow({}, { review: { prompt_file: '/etc/hosts' } })
  delete raw.steps.review.prompt
  const result = check(raw)
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 7), true)
  assert.match(result.errors[0].message, /绝对路径/)
})

test('rule 7: a prompt_file that traverses out of the flow directory is rejected', () => {
  const { dir, cleanup } = tempDir()
  try {
    const flowDir = join(dir, 'flows')
    mkdirSync(flowDir, { recursive: true })
    writeFile(join(dir, 'outside.md'), '# outside\n')
    const raw = validFlow({}, { review: { prompt_file: '../outside.md' } })
    delete raw.steps.review.prompt
    const result = check(raw, { file: join(flowDir, 'demo-flow.json') })
    assert.equal(result.ok, false)
    assert.equal(hasRule(result, 7), true)
  } finally {
    cleanup()
  }
})

test('rule 7: a prompt_file that does not exist is rejected', () => {
  const { dir, cleanup } = tempDir()
  try {
    const raw = validFlow({}, { review: { prompt_file: 'prompts/missing.md' } })
    delete raw.steps.review.prompt
    const result = check(raw, { file: join(dir, 'demo-flow.json') })
    assert.equal(result.ok, false)
    assert.equal(hasRule(result, 7), true)
    assert.match(result.errors[0].message, /不存在/)
  } finally {
    cleanup()
  }
})

test('rule 7: an empty prompt_file is rejected', () => {
  const { dir, cleanup } = tempDir()
  try {
    writeFile(join(dir, 'prompts', 'review.md'), '   \n')
    const raw = validFlow({}, { review: { prompt_file: 'prompts/review.md' } })
    delete raw.steps.review.prompt
    const result = check(raw, { file: join(dir, 'demo-flow.json') })
    assert.equal(result.ok, false)
    assert.equal(hasRule(result, 7), true)
    assert.match(result.errors[0].message, /为空/)
  } finally {
    cleanup()
  }
})

/* -------------------------------------------------------------------------- *
 * Rule 8 — the failure attribution vocabulary
 * -------------------------------------------------------------------------- */

test('rule 8: every attribution in the vocabulary is accepted', () => {
  for (const kind of FAILURE_KINDS) {
    const result = check(validFlow({}, { review: { on_fail: { [kind]: 'fix' } } }))
    assert.equal(result.ok, true, `${kind}: ${JSON.stringify(result.errors)}`)
  }
})

test('rule 8: an attribution outside the vocabulary is rejected', () => {
  const result = check(validFlow({}, { review: { on_fail: { production: 'fix' } } }))
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 8), true)
  assert.match(result.errors[0].message, /词表/)
})

test('rule 8: an on_fail string target is accepted', () => {
  const result = check(validFlow({}, { review: { on_fail: 'fix' } }))
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.spec.steps.review.on_fail, 'fix')
})

/* -------------------------------------------------------------------------- *
 * Rule 9 — the step name
 * -------------------------------------------------------------------------- */

test('rule 9: a step name inside the pattern is accepted', () => {
  const result = check(validFlow())
  assert.equal(result.ok, true, JSON.stringify(result.errors))
})

test('rule 9: a step name outside the pattern is rejected', () => {
  const raw = validFlow()
  raw.steps['Bad Step'] = { prompt: 'x', on_pass: DONE }
  raw.entry = 'Bad Step'
  const result = check(raw)
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 9), true)
})

/* -------------------------------------------------------------------------- *
 * Rule 10 — unknown fields
 * -------------------------------------------------------------------------- */

test('rule 10: an unknown top-level field is rejected', () => {
  const result = check(validFlow({ description: 'a flow' }))
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 10), true)
})

test('rule 10: an unknown step field is rejected', () => {
  const result = check(validFlow({}, { review: { retry: 3 } }))
  assert.equal(result.ok, false)
  assert.equal(hasRule(result, 10), true)
})

test('rule 10: the closed field sets are exactly the documented ones', () => {
  assert.deepEqual([...FLOW_FIELDS], ['name', 'entry', 'steps'])
  assert.deepEqual(
    [...STEP_FIELDS],
    [
      'prompt',
      'prompt_file',
      'on_pass',
      'on_fail',
      'max_runs',
      'once',
      'timeout',
      'agent_preset',
      'permission_preset',
      'workspace_path',
    ],
  )
})

/* -------------------------------------------------------------------------- *
 * The optional preset and workspace fields
 * -------------------------------------------------------------------------- */

test('the optional preset and workspace fields are accepted and normalized', () => {
  const result = check(
    validFlow(
      {},
      {
        review: {
          agent_preset: 'standard',
          permission_preset: 'read-only',
          workspace_path: null,
        },
      },
    ),
  )
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.spec.steps.review.agent_preset, 'standard')
  assert.equal(result.spec.steps.review.permission_preset, 'read-only')
  assert.equal(result.spec.steps.review.workspace_path, null)
})

test('an empty agent_preset is rejected', () => {
  const result = check(validFlow({}, { review: { agent_preset: '  ' } }))
  assert.equal(result.ok, false)
})

test('a workspace_path that is neither a string nor null is rejected', () => {
  const result = check(validFlow({}, { review: { workspace_path: 42 } }))
  assert.equal(result.ok, false)
})

/* -------------------------------------------------------------------------- *
 * The shipped review-loop flow
 * -------------------------------------------------------------------------- */

test('the shipped review-loop flow loads and validates', () => {
  const { flows, errors } = loadFlows({ systemDir: BUILTIN_FLOWS_DIR })
  assert.deepEqual(errors, [])
  const flow = flows.get('review-loop')
  assert.ok(flow, 'review-loop must be present')
  assert.equal(flow.entry, 'review')
  assert.equal(flow.steps.review.on_pass, 'fix')
  assert.equal(flow.steps.review.on_fail.product, 'fix')
  assert.equal(flow.steps.review.on_fail.test, DONE)
  assert.equal(flow.steps.fix.on_pass, 'review')
  assert.equal(flow.steps.fix.max_runs, 2)
  for (const step of Object.values(flow.steps)) {
    assert.ok(step.resolvedPromptFile, 'each step points at a readable prompt file')
  }
})

test('the shipped flow directory is the default system directory', () => {
  assert.equal(defaultSystemFlowsDir(), BUILTIN_FLOWS_DIR)
})

test('the default user directory sits under the harness home', () => {
  assert.equal(defaultUserFlowsDir({ DSH_HOME: '/tmp/harness-home' }), '/tmp/harness-home/config/flowboard/user-flows')
})

test('the default custom flow directory sits under the config category, next to the overrides', () => {
  assert.equal(defaultCustomFlowsDir({ DSH_HOME: '/tmp/harness-home' }), '/tmp/harness-home/config/flowboard/flows')
  assert.equal(CUSTOM_FLOWS_DIR_NAME, 'flows')
  const paths = flowboardPaths({ get: () => () => '/tmp/harness-home' })
  assert.equal(paths.customFlowsDir, '/tmp/harness-home/config/flowboard/flows')
  assert.notEqual(paths.customFlowsDir, paths.systemFlowsDir)
})

/* -------------------------------------------------------------------------- *
 * User overrides
 * -------------------------------------------------------------------------- */

test('an override that changes one field applies in memory and leaves the system file untouched', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    const userDir = join(dir, 'user')
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(validFlow(), null, 2))
    const systemFile = join(systemDir, 'demo-flow.json')
    const before = readFileSync(systemFile, 'utf8')

    writeFile(join(userDir, 'demo-flow.json'), JSON.stringify({ name: 'demo-flow', steps: { fix: { max_runs: 5 } } }))

    const { flows, errors } = loadFlows({ systemDir, userDir })
    assert.deepEqual(errors, [])
    const flow = flows.get('demo-flow')
    assert.ok(flow)
    assert.equal(flow.steps.fix.max_runs, 5, 'the override value is in effect')
    assert.equal(flow.steps.review.max_runs, DEFAULT_MAX_RUNS, 'untouched fields keep the system value')
    assert.equal(readFileSync(systemFile, 'utf8'), before, 'the system file is byte-identical')
    assert.equal(flow.overrideFile, join(userDir, 'demo-flow.json'))
  } finally {
    cleanup()
  }
})

test('an override may change the entry point', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    const userDir = join(dir, 'user')
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(validFlow()))
    writeFile(join(userDir, 'demo-flow.json'), JSON.stringify({ name: 'demo-flow', entry: 'fix' }))

    const { flows, errors } = loadFlows({ systemDir, userDir })
    assert.deepEqual(errors, [])
    assert.equal(flows.get('demo-flow').entry, 'fix')
  } finally {
    cleanup()
  }
})

test('an override that points at an unknown step fails to load with a reason', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    const userDir = join(dir, 'user')
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(validFlow()))
    writeFile(join(userDir, 'demo-flow.json'), JSON.stringify({ name: 'demo-flow', steps: { ghost: { max_runs: 2 } } }))

    const { flows, errors } = loadFlows({ systemDir, userDir })
    assert.equal(flows.has('demo-flow'), false, 'the flow refuses to start')
    assert.equal(errors.length > 0, true)
    assert.equal(errors[0].rule, 'override-unknown-step')
    assert.match(errors[0].message, /未知步骤/)
  } finally {
    cleanup()
  }
})

test('an override that names an unknown flow fails to load with a reason', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    const userDir = join(dir, 'user')
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(validFlow()))
    writeFile(join(userDir, 'other-flow.json'), JSON.stringify({ name: 'other-flow', steps: {} }))

    const { flows, errors } = loadFlows({ systemDir, userDir })
    assert.equal(flows.has('other-flow'), false)
    assert.equal(errors.length > 0, true)
    assert.equal(errors[0].rule, 'override-unknown-flow')
  } finally {
    cleanup()
  }
})

test('an override with an unknown field fails to load with a reason', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    const userDir = join(dir, 'user')
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(validFlow()))
    writeFile(join(userDir, 'demo-flow.json'), JSON.stringify({ name: 'demo-flow', steps: { fix: { retries: 3 } } }))

    const { flows, errors } = loadFlows({ systemDir, userDir })
    assert.equal(flows.has('demo-flow'), false)
    assert.equal(errors.length > 0, true)
    assert.equal(errors[0].rule, 'unknown-field')
  } finally {
    cleanup()
  }
})

test('an override with an illegal jump fails to load with a reason', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    const userDir = join(dir, 'user')
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(validFlow()))
    writeFile(join(userDir, 'demo-flow.json'), JSON.stringify({ name: 'demo-flow', steps: { fix: { on_pass: 'nowhere' } } }))

    const { flows, errors } = loadFlows({ systemDir, userDir })
    assert.equal(flows.has('demo-flow'), false)
    assert.equal(errors.length > 0, true)
    assert.equal(errors[0].rule, 'target')
  } finally {
    cleanup()
  }
})

test('an override with an illegal duration fails to load with a reason', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    const userDir = join(dir, 'user')
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(validFlow()))
    writeFile(join(userDir, 'demo-flow.json'), JSON.stringify({ name: 'demo-flow', steps: { fix: { timeout: 'soon' } } }))

    const { flows, errors } = loadFlows({ systemDir, userDir })
    assert.equal(flows.has('demo-flow'), false)
    assert.equal(errors.length > 0, true)
    assert.equal(errors[0].rule, 'timeout')
  } finally {
    cleanup()
  }
})

test('an override cannot add a step', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    const userDir = join(dir, 'user')
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(validFlow()))
    writeFile(
      join(userDir, 'demo-flow.json'),
      JSON.stringify({ name: 'demo-flow', steps: { 'brand-new': { prompt: 'x', on_pass: 'done' } } }),
    )

    const { flows, errors } = loadFlows({ systemDir, userDir })
    assert.equal(flows.has('demo-flow'), false)
    assert.equal(errors[0].rule, 'override-unknown-step')
  } finally {
    cleanup()
  }
})

test('an override cannot rename a flow', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    const userDir = join(dir, 'user')
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(validFlow()))
    // The file name says "demo-flow" but the body renames it: refused.
    writeFile(join(userDir, 'demo-flow.json'), JSON.stringify({ name: 'renamed-flow', steps: { fix: { max_runs: 2 } } }))

    const { flows, errors } = loadFlows({ systemDir, userDir })
    assert.equal(flows.has('demo-flow'), false)
    assert.equal(flows.has('renamed-flow'), false)
    assert.equal(errors.length > 0, true)
    assert.ok(errors.some((error) => error.rule === 'name' || error.rule === 'override-unknown-flow'))
  } finally {
    cleanup()
  }
})

test('an override may not declare a prompt and a prompt_file at once', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    const userDir = join(dir, 'user')
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(validFlow()))
    writeFile(
      join(userDir, 'demo-flow.json'),
      JSON.stringify({ name: 'demo-flow', steps: { review: { prompt: 'x', prompt_file: 'p.md' } } }),
    )

    const { flows, errors } = loadFlows({ systemDir, userDir })
    assert.equal(flows.has('demo-flow'), false)
    assert.equal(errors.some((error) => error.rule === 'prompt'), true)
  } finally {
    cleanup()
  }
})

test('an override that swaps the prompt source drops the other one', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    const userDir = join(dir, 'user')
    writeFile(join(systemDir, 'prompts', 'review.md'), '# review\n')
    const base = validFlow({}, { review: { prompt_file: 'prompts/review.md' } })
    delete base.steps.review.prompt
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(base))
    writeFile(join(userDir, 'demo-flow.json'), JSON.stringify({ name: 'demo-flow', steps: { review: { prompt: 'inline now' } } }))

    const { flows, errors } = loadFlows({ systemDir, userDir })
    assert.deepEqual(errors, [])
    const flow = flows.get('demo-flow')
    assert.equal(flow.steps.review.prompt, 'inline now')
    assert.equal(flow.steps.review.prompt_file, undefined, 'the system prompt_file is dropped')
    assert.equal(flow.steps.review.resolvedPromptFile, undefined)
  } finally {
    cleanup()
  }
})

test('an override whose prompt_file is missing is rejected', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    const userDir = join(dir, 'user')
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(validFlow()))
    writeFile(
      join(userDir, 'demo-flow.json'),
      JSON.stringify({ name: 'demo-flow', steps: { review: { prompt_file: 'missing.md' } } }),
    )

    const { flows, errors } = loadFlows({ systemDir, userDir })
    assert.equal(flows.has('demo-flow'), false)
    assert.equal(errors.some((error) => error.rule === 'prompt-file'), true)
  } finally {
    cleanup()
  }
})

test('an override whose prompt_file traverses out of its own directory is rejected', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    const userDir = join(dir, 'user')
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(validFlow()))
    writeFile(join(userDir, 'outside.md'), '# outside\n')
    writeFile(
      join(userDir, 'demo-flow.json'),
      JSON.stringify({ name: 'demo-flow', steps: { review: { prompt_file: '../outside.md' } } }),
    )

    const { flows, errors } = loadFlows({ systemDir, userDir })
    assert.equal(flows.has('demo-flow'), false)
    assert.equal(errors.some((error) => error.rule === 'prompt-file'), true)
  } finally {
    cleanup()
  }
})

test('an override that turns the main line into an unbounded cycle is rejected', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    const userDir = join(dir, 'user')
    // The system flow is a straight line to the terminal keyword.
    const base = validFlow(
      { entry: 'review' },
      { review: { on_pass: 'done' }, fix: { on_pass: 'done', max_runs: 2 } },
    )
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(base))
    // The override closes a loop with no run budget.
    writeFile(
      join(userDir, 'demo-flow.json'),
      JSON.stringify({ name: 'demo-flow', steps: { review: { on_pass: 'fix' }, fix: { on_pass: 'review', max_runs: 1 } } }),
    )

    const { flows, errors } = loadFlows({ systemDir, userDir })
    assert.equal(flows.has('demo-flow'), false)
    assert.equal(errors.some((error) => error.rule === 'chain-cycle'), true)
  } finally {
    cleanup()
  }
})

test('an override that merges an on_fail table keeps the untouched attributions', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    const userDir = join(dir, 'user')
    const base = validFlow(
      {},
      { review: { on_fail: { product: 'fix', test: DONE, environment: DONE, unknown: DONE } } },
    )
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(base))
    writeFile(
      join(userDir, 'demo-flow.json'),
      JSON.stringify({ name: 'demo-flow', steps: { review: { on_fail: { product: 'done' } } } }),
    )

    const { flows, errors } = loadFlows({ systemDir, userDir })
    assert.deepEqual(errors, [])
    const flow = flows.get('demo-flow')
    assert.equal(flow.steps.review.on_fail.product, 'done')
    assert.equal(flow.steps.review.on_fail.test, DONE, 'the untouched attribution keeps the system value')
  } finally {
    cleanup()
  }
})

test('applyFlowOverride merges onto a validated system flow', () => {
  const { dir, cleanup } = tempDir()
  try {
    const file = join(dir, 'demo-flow.json')
    writeFile(file, JSON.stringify(validFlow()))
    const base = validateFlowSpec(validFlow(), { file })
    assert.equal(base.ok, true, JSON.stringify(base.errors))

    const merged = applyFlowOverride(base.spec, { steps: { fix: { max_runs: 4 } } }, { file: join(dir, 'demo-flow.json') })
    assert.equal(merged.ok, true, JSON.stringify(merged.errors))
    assert.equal(merged.spec.steps.fix.max_runs, 4)
    assert.equal(merged.spec.steps.review.max_runs, DEFAULT_MAX_RUNS)
    assert.equal(merged.spec.name, 'demo-flow')
  } finally {
    cleanup()
  }
})

/* -------------------------------------------------------------------------- *
 * Directory loading
 * -------------------------------------------------------------------------- */

test('a system file that fails validation is reported and left out of the flow set', () => {
  const { dir, cleanup } = tempDir()
  try {
    writeFile(join(dir, 'broken.json'), JSON.stringify({ name: 'broken', entry: 'ghost', steps: {} }))
    const { flows, errors } = loadFlows({ systemDir: dir })
    assert.equal(flows.size, 0)
    assert.equal(errors.length > 0, true)
    assert.equal(errors[0].file.endsWith('broken.json'), true)
  } finally {
    cleanup()
  }
})

test('a malformed JSON file is reported without a throw', () => {
  const { dir, cleanup } = tempDir()
  try {
    writeFile(join(dir, 'broken.json'), '{ not json')
    const { flows, errors } = loadFlows({ systemDir: dir })
    assert.equal(flows.size, 0)
    assert.equal(errors[0].rule, 'json')
  } finally {
    cleanup()
  }
})

test('a missing user override directory is not an error', () => {
  const { dir, cleanup } = tempDir()
  try {
    const systemDir = join(dir, 'system')
    writeFile(join(systemDir, 'demo-flow.json'), JSON.stringify(validFlow()))
    const { flows, errors } = loadFlows({ systemDir, userDir: join(dir, 'no-such-dir') })
    assert.equal(flows.size, 1)
    assert.deepEqual(errors, [])
  } finally {
    cleanup()
  }
})

/* -------------------------------------------------------------------------- *
 * User-authored complete flows (the third channel)
 * -------------------------------------------------------------------------- */

/**
 * Build a three-directory fixture for the custom channel tests.
 *
 * @returns {{ dir: string, systemDir: string, customDir: string, userDir: string, cleanup: () => void }} the fixture
 */
function customFixture() {
  const { dir, cleanup } = tempDir()
  return {
    dir,
    systemDir: join(dir, 'system'),
    customDir: join(dir, 'custom'),
    userDir: join(dir, 'user'),
    cleanup,
  }
}

/**
 * A reasonable, healthy authored flow plus a companion second healthy flow.
 *
 * @param {string} name - the flow name
 * @returns {object} the raw definition
 */
function authoredFlow(name = 'my-flow') {
  return {
    name,
    entry: 'work',
    steps: {
      work: { prompt: `do ${name}`, on_pass: 'done' },
    },
  }
}

/**
 * Write a complete flow definition into a directory.
 *
 * @param {string} dir - the target directory
 * @param {string} name - the file stem
 * @param {object} raw - the raw definition
 * @returns {string} the written file path
 */
function writeFlow(dir, name, raw) {
  const file = join(dir, `${name}.json`)
  writeFile(file, JSON.stringify(raw, null, 2))
  return file
}

test('a legal custom flow loads with the full spec, and a missing custom directory is not an error', () => {
  const { systemDir, customDir, cleanup } = customFixture()
  try {
    writeFlow(systemDir, 'demo-flow', validFlow())
    writeFlow(customDir, 'my-flow', authoredFlow())
    writeFile(join(customDir, 'prompts', 'work.md'), '# work\n')
    const withPromptFile = authoredFlow('prompt-file-flow')
    delete withPromptFile.steps.work.prompt
    withPromptFile.steps.work.prompt_file = 'prompts/work.md'
    writeFlow(customDir, 'prompt-file-flow', withPromptFile)

    const { flows, errors } = loadFlows({ systemDir, customDir })
    assert.deepEqual(errors, [])
    assert.deepEqual([...flows.keys()].sort(), ['demo-flow', 'my-flow', 'prompt-file-flow'])
    const mine = flows.get('my-flow')
    assert.equal(mine.source, 'user')
    assert.equal(mine.entry, 'work')
    assert.equal(mine.steps.work.prompt, 'do my-flow')
    assert.equal(mine.steps.work.on_pass, DONE)
    assert.equal(mine.steps.work.max_runs, DEFAULT_MAX_RUNS)
    assert.equal(mine.steps.work.timeout, DEFAULT_TIMEOUT)
    assert.equal(mine.file, join(customDir, 'my-flow.json'))
    assert.equal(mine.baseDir, customDir)
    assert.equal(mine.overrideFile, null)
    assert.equal(
      flows.get('prompt-file-flow').steps.work.resolvedPromptFile,
      join(customDir, 'prompts', 'work.md'),
      'prompt_file resolves relative to the custom directory',
    )

    const absent = loadFlows({ systemDir, customDir: join(customDir, 'no-such-dir') })
    assert.deepEqual(absent.errors, [])
    assert.equal(absent.flows.size, 1)
  } finally {
    cleanup()
  }
})

test('a custom flow cannot shadow a system flow: duplicate-flow, and the system definition is untouched', () => {
  const { systemDir, customDir, userDir, cleanup } = customFixture()
  try {
    writeFlow(systemDir, 'demo-flow', validFlow())
    const systemText = readFileSync(join(systemDir, 'demo-flow.json'), 'utf8')
    writeFlow(customDir, 'demo-flow', authoredFlow('demo-flow'))
    writeFlow(customDir, 'my-flow', authoredFlow())
    writeFile(join(userDir, 'demo-flow.json'), JSON.stringify({ steps: { fix: { max_runs: 7 } } }))

    const { flows, errors } = loadFlows({ systemDir, customDir, userDir })
    const duplicate = errors.filter((error) => error.rule === 'duplicate-flow')
    assert.equal(duplicate.length, 1)
    assert.equal(duplicate[0].flow, 'demo-flow')
    assert.equal(duplicate[0].file, join(customDir, 'demo-flow.json'))
    assert.equal(
      flows.get('demo-flow').steps.work,
      undefined,
      'the authored definition must not replace the system one',
    )
    assert.equal(flows.get('demo-flow').entry, 'review')
    assert.equal(
      flows.get('demo-flow').steps.fix.max_runs,
      7,
      'the override still applies to the system flow',
    )
    assert.ok(flows.has('my-flow'), 'a sibling custom flow is unaffected')
    assert.equal(readFileSync(join(systemDir, 'demo-flow.json'), 'utf8'), systemText)
  } finally {
    cleanup()
  }
})

test('an illegal custom flow is isolated: it is refused, and its siblings plus the system flows load', () => {
  const { systemDir, customDir, userDir, cleanup } = customFixture()
  try {
    writeFlow(systemDir, 'demo-flow', validFlow())
    writeFile(join(userDir, 'demo-flow.json'), JSON.stringify({ steps: { fix: { max_runs: 9 } } }))
    writeFlow(customDir, 'healthy-flow', authoredFlow('healthy-flow'))
    writeFlow(customDir, 'another-flow', authoredFlow('another-flow'))

    // Each case: a bad definition plus the rule that must reject it.
    const cases = [
      ['unknown-field', { ...authoredFlow('unknown-field'), rogue: 1 }, 'unknown-field', 10],
      ['bad-entry', { ...authoredFlow('bad-entry'), entry: 'ghost' }, 'entry', 2],
      ['bad-target', { ...authoredFlow('bad-target'), steps: { work: { prompt: 'x', on_pass: 'ghost' } } }, 'target', 3],
      [
        'unbounded-cycle',
        {
          name: 'unbounded-cycle',
          entry: 'a',
          steps: {
            a: { prompt: 'x', on_pass: 'b' },
            b: { prompt: 'x', on_pass: 'a' },
          },
        },
        'chain-cycle',
        4,
      ],
      [
        'traversal',
        {
          name: 'traversal',
          entry: 'work',
          steps: { work: { prompt_file: '../outside.md', on_pass: 'done' } },
        },
        'prompt-file',
        7,
      ],
    ]
    for (const [stem, raw] of cases) writeFlow(customDir, stem, raw)
    writeFile(join(customDir, 'outside.md'), '# outside\n')

    // Symbolic-link escape: `escape.md` is a link inside the custom directory
    // that resolves to a file outside it, so the realpath check must reject it.
    writeFile(join(dirname(customDir), 'outside-target.md'), '# outside target\n')
    symlinkSync(join(dirname(customDir), 'outside-target.md'), join(customDir, 'escape.md'))
    writeFlow(customDir, 'symlink-escape', {
      name: 'symlink-escape',
      entry: 'work',
      steps: { work: { prompt_file: 'escape.md', on_pass: 'done' } },
    })

    const { flows, errors } = loadFlows({ systemDir, customDir, userDir })
    for (const [stem, , rule, ruleNumber] of cases) {
      assert.equal(flows.has(stem), false, `${stem} must be refused`)
      assert.ok(
        errors.some((error) => error.file === join(customDir, `${stem}.json`) && error.rule === rule && error.ruleNumber === ruleNumber),
        `${stem} must report ${rule} (rule ${ruleNumber}): ${JSON.stringify(errors.map((e) => e.rule))}`,
      )
    }
    assert.equal(flows.has('symlink-escape'), false)
    assert.ok(
      errors.some((error) => error.flow === 'symlink-escape' && error.rule === 'prompt-file'),
      'the symbolic-link escape must be reported',
    )

    // Isolation: every other flow is still usable, including the overridden one.
    assert.deepEqual(
      [...flows.keys()].sort(),
      ['another-flow', 'demo-flow', 'healthy-flow'],
    )
    assert.equal(flows.get('demo-flow').steps.fix.max_runs, 9)
    assert.equal(flows.get('healthy-flow').steps.work.on_pass, DONE)
  } finally {
    cleanup()
  }
})

test('a custom flow whose name disagrees with its file name is refused by rule 1', () => {
  const { systemDir, customDir, cleanup } = customFixture()
  try {
    writeFlow(systemDir, 'demo-flow', validFlow())
    writeFlow(customDir, 'on-disk-name', authoredFlow('different-name'))
    writeFlow(customDir, 'healthy-flow', authoredFlow('healthy-flow'))

    const { flows, errors } = loadFlows({ systemDir, customDir })
    assert.equal(flows.has('on-disk-name'), false)
    assert.equal(flows.has('different-name'), false)
    assert.ok(
      errors.some((error) => error.rule === 'name' && error.ruleNumber === 1 && error.file.endsWith('on-disk-name.json')),
      JSON.stringify(errors),
    )
    assert.ok(flows.has('healthy-flow'), 'a sibling custom flow is unaffected')
  } finally {
    cleanup()
  }
})

test('an illegal custom file name is reported and refused', () => {
  const { systemDir, customDir, cleanup } = customFixture()
  try {
    writeFlow(systemDir, 'demo-flow', validFlow())
    writeFlow(customDir, '../evil', authoredFlow('evil'))
    writeFlow(customDir, 'UPPER', authoredFlow('UPPER'))
    writeFlow(customDir, 'healthy-flow', authoredFlow('healthy-flow'))

    const { flows, errors } = loadFlows({ systemDir, customDir })
    assert.equal(errors.some((error) => error.rule === 'name' && error.ruleNumber === 1), true)
    assert.ok(flows.has('demo-flow'))
    assert.ok(flows.has('healthy-flow'))
    assert.equal(flows.size, 2)
  } finally {
    cleanup()
  }
})

test('an override never applies to a custom flow, only to a system flow', () => {
  const { systemDir, customDir, userDir, cleanup } = customFixture()
  try {
    writeFlow(systemDir, 'demo-flow', validFlow())
    writeFlow(customDir, 'my-flow', authoredFlow())
    writeFile(join(userDir, 'my-flow.json'), JSON.stringify({ steps: { work: { max_runs: 3 } } }))

    const { flows, errors } = loadFlows({ systemDir, customDir, userDir })
    assert.ok(errors.some((error) => error.rule === 'override-unknown-flow' && error.flow === 'my-flow'))
    assert.equal(flows.get('my-flow').steps.work.max_runs, DEFAULT_MAX_RUNS)
    assert.equal(flows.get('demo-flow').steps.fix.max_runs, 2, 'the system flow keeps its own shipped value')
  } finally {
    cleanup()
  }
})

/* -------------------------------------------------------------------------- *
 * The user-authored flow read/write port
 * -------------------------------------------------------------------------- */

test('createFlowSpecStore writes atomically, reads back, and reports a missing flow as null', async () => {
  const { systemDir, customDir, cleanup } = customFixture()
  try {
    writeFlow(systemDir, 'demo-flow', validFlow())
    const store = createFlowSpecStore(customDir)
    assert.equal(store.dir, customDir)
    const missing = await store.read('not-yet')
    assert.equal(missing.ok, true)
    assert.equal(missing.raw, null)
    assert.equal(missing.file, join(customDir, 'not-yet.json'))

    const raw = authoredFlow()
    const written = await store.write('my-flow', raw)
    assert.equal(written.file, join(customDir, 'my-flow.json'))
    assert.deepEqual(written.raw, raw)
    assert.equal(readFileSync(written.file, 'utf8'), `${JSON.stringify(raw, null, 2)}\n`)

    const readBack = await store.read('my-flow')
    assert.deepEqual(readBack.raw, raw)

    // The port's output is a complete definition the loader accepts.
    const { flows, errors } = loadFlows({ systemDir, customDir })
    assert.deepEqual(errors, [])
    assert.equal(flows.get('my-flow').steps.work.on_pass, DONE)

    // Atomic replacement: no sibling temporary file survives the write.
    const siblings = readdirSync(customDir)
    assert.deepEqual(siblings, ['my-flow.json'])

    await assert.rejects(() => store.write('../escape', raw), /illegal workflow name/)
    assert.equal(store.fileOf('../../etc/passwd'), null)
    assert.equal(store.fileOf('a/b'), null)
    assert.equal(store.fileOf(''), null)
    assert.equal(store.fileOf(undefined), null)
    assert.equal(store.fileOf('ok-name'), join(customDir, 'ok-name.json'))
    assert.equal(await store.remove('not-yet'), false)
    assert.equal(await store.remove('my-flow'), true)
    assert.equal((await store.read('my-flow')).raw, null)
  } finally {
    cleanup()
  }
})
