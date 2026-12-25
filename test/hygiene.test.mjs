/**
 * dsh-flowboard — C6 hygiene gate tests.
 *
 * Run with: `node --test test/`
 *
 * Zero dependencies, `node:test` only. Every fixture lives in a temporary
 * directory so the gate's own logic (not the state of the working tree) is
 * what gets exercised. The final test runs the gate against the real repo.
 *
 * The forbidden terms are assembled at runtime: a hygiene gate whose own
 * source contains a forbidden term would fail its own scan.
 *
 * @module dsh-flowboard/test/hygiene
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import {
  MAX_SKILL_DESCRIPTION_LENGTH,
  SKILL_NAME_PATTERN,
  checkDependencies,
  checkForbiddenTerms,
  checkHygiene,
  checkSkills,
  checkTopLevelInject,
  formatReport,
} from '../scripts/check-hygiene.mjs'

/** Absolute path of the repository that owns this test file. */
const REPO_ROOT = path.resolve(import.meta.dirname, '..')

/** Relative path of the CLI entry point. */
const CLI_PATH = path.join('scripts', 'check-hygiene.mjs')

/**
 * Assemble one forbidden term from fragments, so the literal never appears
 * in this file's bytes.
 *
 * @param {string[]} parts - fragments
 * @returns {string} the assembled term
 */
function term(parts) {
  return parts.join('')
}

/** All forbidden terms, assembled lazily. */
const TERMS = [
  term(['ta', 'pd']),
  term(['gong', 'feng']),
  'woa' + '.com',
  term(['it', 'fs']),
  term(['7011', '0000']),
  term(['GONG', 'FENG', '_FLOWBOARD_TOKEN']),
  term(['TA', 'PD', '_ACCESS_TOKEN']),
]

/** A clean `package.json` — no dependency maps at all. */
const CLEAN_PKG = JSON.stringify({ name: 'fixture', version: '1.0.0', type: 'module' })

/** The top-level inject declaration the plugin is expected to keep. */
const CLEAN_INJECT = "export const inject = ['webhookRuntime', 'webServer', 'tools']\n"

/**
 * Create a fresh temporary directory.
 *
 * @returns {string} absolute path
 */
function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fb-hygiene-'))
}

/**
 * Write one file under a fixture root, creating parent directories.
 *
 * @param {string} root - fixture root
 * @param {string} rel - relative path
 * @param {string} content - file content
 * @returns {void}
 */
function put(root, rel, content) {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
}

/**
 * Build a minimal, clean fixture repo.
 *
 * @param {string} root - fixture root
 * @returns {void}
 */
function cleanRepo(root) {
  put(root, 'package.json', CLEAN_PKG)
  put(root, 'index.js', CLEAN_INJECT)
  put(root, 'README.md', '# fixture\n')
}

/**
 * Run the CLI against a fixture root.
 *
 * @param {string} root - fixture root
 * @returns {{ status: number, stdout: string, stderr: string }} result
 */
function runCli(root) {
  const result = spawnSync(process.execPath, [path.join(REPO_ROOT, CLI_PATH), '--root', root], {
    encoding: 'utf8',
  })
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/**
 * Build a valid skill manifest with a given frontmatter name and description.
 *
 * @param {string} name - frontmatter name
 * @param {string} description - frontmatter description
 * @returns {string} SKILL.md content
 */
function skillMd(name, description) {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nBody.\n`
}

describe('forbidden-term scan', () => {
  it('passes a clean repo', () => {
    const root = tempDir()
    cleanRepo(root)
    assert.deepEqual(checkForbiddenTerms(root), [])
  })

  for (const [index, bad] of TERMS.entries()) {
    it(`reports forbidden term #${index + 1} with file and line`, () => {
      const root = tempDir()
      cleanRepo(root)
      put(root, 'src/lib/example.js', '// harmless\nexport const value = "' + bad + '"\n')
      const issues = checkForbiddenTerms(root)
      assert.ok(issues.length >= 1, 'expected at least one violation')
      assert.equal(issues[0].check, 'forbidden-terms')
      assert.equal(issues[0].file, 'src/lib/example.js')
      assert.equal(issues[0].line, 2)
      assert.match(issues[0].message, /forbidden term/)
    })
  }

  it('matches case-insensitively', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'notes.md', TERMS[1].toUpperCase() + '\n')
    assert.equal(checkForbiddenTerms(root).length, 1)
  })

  it('excludes docs/images', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'docs/images/readme.txt', TERMS[0] + '\n')
    put(root, 'docs/images/sub/notes.txt', TERMS[3] + '\n')
    assert.deepEqual(checkForbiddenTerms(root), [])
  })

  it('excludes .git and node_modules', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, '.git/config', TERMS[0] + '\n')
    put(root, 'node_modules/pkg/index.js', TERMS[1] + '\n')
    assert.deepEqual(checkForbiddenTerms(root), [])
  })

  it('still scans docs outside docs/images', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'docs/adr/0001.md', TERMS[2] + '\n')
    const issues = checkForbiddenTerms(root)
    assert.equal(issues.length, 1)
    assert.equal(issues[0].file, 'docs/adr/0001.md')
  })

  it('skips binary files', () => {
    const root = tempDir()
    cleanRepo(root)
    const file = path.join(root, 'blob.bin')
    fs.writeFileSync(file, Buffer.concat([Buffer.from(TERMS[0]), Buffer.from([0]), Buffer.from(TERMS[1])]))
    assert.deepEqual(checkForbiddenTerms(root), [])
  })
})

describe('dependency gate', () => {
  it('passes absent dependency maps', () => {
    const root = tempDir()
    cleanRepo(root)
    assert.deepEqual(checkDependencies(root), [])
  })

  it('passes empty dependency maps', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'package.json', JSON.stringify({ name: 'fixture', dependencies: {}, devDependencies: {} }))
    assert.deepEqual(checkDependencies(root), [])
  })

  it('fails a non-empty dependencies map', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'package.json', JSON.stringify({ name: 'fixture', dependencies: { lodash: '^4' } }))
    const issues = checkDependencies(root)
    assert.equal(issues.length, 1)
    assert.equal(issues[0].check, 'dependencies')
    assert.match(issues[0].message, /lodash/)
  })

  it('fails a non-empty devDependencies map', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'package.json', JSON.stringify({ name: 'fixture', devDependencies: { vitest: '^2' } }))
    const issues = checkDependencies(root)
    assert.equal(issues.length, 1)
    assert.match(issues[0].message, /devDependencies/)
  })

  it('fails an unparseable package.json', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'package.json', '{ not json')
    const issues = checkDependencies(root)
    assert.equal(issues.length, 1)
    assert.match(issues[0].message, /parse/i)
  })
})

describe('top-level inject gate', () => {
  it('passes the baseline inject list', () => {
    const root = tempDir()
    cleanRepo(root)
    assert.deepEqual(checkTopLevelInject(root), [])
  })

  it('fails when skills is added to the top-level inject list', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'index.js', "export const inject = [\n  'webhookRuntime',\n  'skills',\n]\n")
    const issues = checkTopLevelInject(root)
    assert.equal(issues.length, 1)
    assert.equal(issues[0].check, 'top-level-inject')
    assert.match(issues[0].message, /skills/)
  })

  it('allows a runtime ctx.inject call elsewhere in the file', () => {
    const root = tempDir()
    cleanRepo(root)
    put(
      root,
      'index.js',
      CLEAN_INJECT + "\nctx.inject(['skills'], (ctx) => { ctx.skills.registerProvider(provider) })\n",
    )
    assert.deepEqual(checkTopLevelInject(root), [])
  })

  it('does not treat comments as inject entries', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'index.js', "// do not add 'skills' to inject\n" + CLEAN_INJECT)
    assert.deepEqual(checkTopLevelInject(root), [])
  })

  it('passes gracefully when no top-level inject declaration exists', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'index.js', 'export const name = "fixture"\n')
    assert.deepEqual(checkTopLevelInject(root), [])
  })
})

describe('skill name pattern', () => {
  it('accepts kebab-case lowercase names', () => {
    for (const name of ['flowboard-config', 'a', 'a1', 'abc-123-def']) {
      assert.ok(SKILL_NAME_PATTERN.test(name), name)
    }
  })

  it('rejects uppercase, underscores, leading or trailing dashes, empty', () => {
    for (const name of ['FlowBoard', 'flow_board', '-flow', 'flow-', 'flow--board', '', 'a.b']) {
      assert.ok(!SKILL_NAME_PATTERN.test(name), name)
    }
  })
})

describe('skill gate', () => {
  it('passes gracefully when skills/ does not exist', () => {
    const root = tempDir()
    cleanRepo(root)
    const result = checkSkills(root)
    assert.deepEqual(result.issues, [])
    assert.ok(result.skipped.some((line) => /skills\//.test(line)))
  })

  it('passes gracefully when a skill directory has no SKILL.md', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'skills/flowboard-config/notes.txt', 'placeholder\n')
    const result = checkSkills(root)
    assert.deepEqual(result.issues, [])
    assert.ok(result.skipped.length >= 1)
  })

  it('passes a valid skill with a valid provider', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'skills/flowboard-config/SKILL.md', skillMd('flowboard-config', 'Configure flows and sources.'))
    put(root, 'src/lib/skill.js', "export function createProvider() { return { name: 'flowboard', rank: 600 } }\n")
    const result = checkSkills(root)
    assert.deepEqual(result.issues, [])
  })

  it(`fails a description longer than ${MAX_SKILL_DESCRIPTION_LENGTH} characters`, () => {
    const root = tempDir()
    cleanRepo(root)
    const description = 'x'.repeat(MAX_SKILL_DESCRIPTION_LENGTH + 1)
    put(root, 'skills/flowboard-config/SKILL.md', skillMd('flowboard-config', description))
    const issues = checkSkills(root).issues
    assert.ok(issues.some((issue) => /description/.test(issue.message)))
    assert.ok(issues.some((issue) => /501/.test(issue.message)))
  })

  it(`passes a description of exactly ${MAX_SKILL_DESCRIPTION_LENGTH} characters`, () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'skills/flowboard-config/SKILL.md', skillMd('flowboard-config', 'x'.repeat(MAX_SKILL_DESCRIPTION_LENGTH)))
    assert.deepEqual(checkSkills(root).issues, [])
  })

  it('fails an invalid frontmatter name', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'skills/flowboard-config/SKILL.md', skillMd('FlowBoard_Config', 'Short.'))
    const issues = checkSkills(root).issues
    assert.ok(issues.some((issue) => /name/.test(issue.message)))
  })

  it('fails an invalid skill directory name', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'skills/FlowBoard_Config/SKILL.md', skillMd('flowboard-config', 'Short.'))
    assert.ok(checkSkills(root).issues.some((issue) => /directory name/.test(issue.message)))
  })

  it('fails a frontmatter provider named runtime', () => {
    const root = tempDir()
    cleanRepo(root)
    put(
      root,
      'skills/flowboard-config/SKILL.md',
      '---\nname: flowboard-config\ndescription: Short.\nprovider: runtime\n---\n\nBody.\n',
    )
    assert.ok(checkSkills(root).issues.some((issue) => /provider/.test(issue.message)))
  })

  it('fails a JS provider named runtime', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'skills/flowboard-config/SKILL.md', skillMd('flowboard-config', 'Short.'))
    put(root, 'src/lib/skill.js', "export function createProvider() { return { name: 'runtime', rank: 600 } }\n")
    assert.ok(checkSkills(root).issues.some((issue) => /provider/.test(issue.message)))
  })

  it('fails a provider constant named runtime', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'skills/flowboard-config/SKILL.md', skillMd('flowboard-config', 'Short.'))
    put(root, 'src/lib/skill.js', "export const SKILL_PROVIDER_NAME = 'runtime'\n")
    assert.ok(checkSkills(root).issues.some((issue) => /provider/.test(issue.message)))
  })

  it('fails an overlong JS description', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'skills/flowboard-config/SKILL.md', skillMd('flowboard-config', 'Short.'))
    put(root, 'src/lib/skill.js', "export const description = '" + 'y'.repeat(501) + "'\n")
    assert.ok(checkSkills(root).issues.some((issue) => /description/.test(issue.message)))
  })

  it('fails a SKILL.md without frontmatter', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'skills/flowboard-config/SKILL.md', '# flowboard-config\n\nNo frontmatter.\n')
    assert.ok(checkSkills(root).issues.some((issue) => /frontmatter/.test(issue.message)))
  })

  it('counts a folded YAML description against the 500-character limit', () => {
    const root = tempDir()
    cleanRepo(root)
    const long = 'x'.repeat(300) + '\n  ' + 'y'.repeat(300)
    put(
      root,
      'skills/flowboard-config/SKILL.md',
      `---\nname: flowboard-config\ndescription: >-\n  ${long}\n---\n\nBody.\n`,
    )
    assert.ok(checkSkills(root).issues.some((issue) => /description/.test(issue.message)))
  })
})

describe('aggregate gate', () => {
  it('passes the real repository', () => {
    const report = checkHygiene(REPO_ROOT)
    assert.deepEqual(report.issues, [], formatReport(report))
    assert.equal(report.ok, true)
  })

  it('aggregates issues from every check', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'README.md', TERMS[0] + '\n')
    put(root, 'package.json', JSON.stringify({ dependencies: { lodash: '^4' } }))
    put(root, 'index.js', "export const inject = ['skills']\n")
    put(root, 'skills/Bad_Name/SKILL.md', skillMd('Bad_Name', 'z'.repeat(501)))
    const report = checkHygiene(root)
    assert.equal(report.ok, false)
    assert.deepEqual(
      new Set(report.issues.map((issue) => issue.check)),
      new Set(['forbidden-terms', 'dependencies', 'top-level-inject', 'skills']),
    )
  })

  it('formatReport names each failing check', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'README.md', TERMS[1] + '\n')
    const report = checkHygiene(root)
    const text = formatReport(report)
    assert.match(text, /FAIL/)
    assert.match(text, /forbidden-terms/)
    assert.equal(report.ok, false)
  })

  it('CLI exits 0 on the real repository', () => {
    const result = runCli(REPO_ROOT)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /hygiene/i)
  })

  it('CLI exits 1 on a dirty fixture', () => {
    const root = tempDir()
    cleanRepo(root)
    put(root, 'README.md', TERMS[0] + '\n')
    const result = runCli(root)
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /forbidden-terms/)
  })
})
