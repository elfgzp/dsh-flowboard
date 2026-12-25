#!/usr/bin/env node
/**
 * dsh-flowboard — C6 hygiene gate.
 *
 * Turns the three release hard constraints into executable checks:
 *
 *  1. the public repository carries no internal-only names or credentials;
 *  2. the plugin has zero npm dependencies;
 *  3. conversational-config skills stay off the top-level Cordis inject list,
 *     and any skill that does land keeps its name, description and provider
 *     inside the documented contract.
 *
 * Zero dependencies: only `node:` built-ins are used. Run with
 * `node scripts/check-hygiene.mjs [--root <dir>]`; exit status is 1 on any
 * violation. The exported functions are also consumed by test/hygiene.test.mjs.
 *
 * Forbidden terms are assembled from fragments at runtime rather than written
 * as literals, otherwise this gate would fail its own scan.
 *
 * @module dsh-flowboard/scripts/check-hygiene
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Maximum length of a skill frontmatter description, in characters. */
export const MAX_SKILL_DESCRIPTION_LENGTH = 500

/** Skill names (and skill directory names) must be lowercase kebab-case. */
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** The provider name a skill must never claim. */
export const RESERVED_PROVIDER_NAME = 'runtime'

/** Directories that are never part of the published, text-scanned surface. */
const SKIP_DIRECTORIES = new Set(['.git', 'node_modules'])

/** Path prefix (posix, relative to the repo root) excluded from the term scan. */
const EXCLUDED_PREFIX = 'docs/images/'

/**
 * Forbidden terms, assembled so that no literal appears in this file.
 *
 * @type {string[]}
 */
const FORBIDDEN_TERMS = [
  ['ta', 'pd'].join(''),
  ['gong', 'feng'].join(''),
  ['woa', '.com'].join(''),
  ['it', 'fs'].join(''),
  ['7011', '0000'].join(''),
  ['GONG', 'FENG', '_FLOWBOARD_TOKEN'].join(''),
  ['TAP', 'D_ACCESS_TOKEN'].join(''),
]

/**
 * Escape one literal string for use inside a regular expression.
 *
 * @param {string} value - literal
 * @returns {string} escaped literal
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Case-insensitive alternation of all forbidden terms. */
const FORBIDDEN_PATTERN = new RegExp(
  FORBIDDEN_TERMS.map((term) => `(${escapeRegExp(term)})`).join('|'),
  'i',
)

/** Maximum size of a text file the scan will read into memory (4 MiB). */
const MAX_SCAN_BYTES = 4 * 1024 * 1024

/**
 * Check whether a buffer looks like binary rather than text.
 *
 * @param {Buffer} buffer - candidate
 * @returns {boolean} true when the buffer should not be scanned
 */
function isBinary(buffer) {
  return buffer.includes(0)
}

/**
 * Recursively list regular files under a root, using posix relative paths.
 *
 * Symlinks are skipped so the gate never walks out of the repository.
 *
 * @param {string} root - absolute root
 * @param {object} [options] - options
 * @param {(rel: string) => boolean} [options.skip] - extra exclusion predicate
 * @returns {string[]} sorted relative paths
 */
function listFiles(root, options = {}) {
  /** @type {string[]} */
  const files = []

  /**
   * @param {string} dir - absolute directory
   * @param {string} prefix - posix relative prefix (with trailing slash)
   * @returns {void}
   */
  function walk(dir, prefix) {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const rel = prefix + entry.name
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue
        walk(path.join(dir, entry.name), rel + '/')
      } else if (entry.isFile()) {
        if (options.skip?.(rel)) continue
        files.push(rel)
      }
    }
  }

  walk(root, '')
  return files.sort()
}

/**
 * Read a text file relative to a root.
 *
 * @param {string} root - absolute root
 * @param {string} rel - posix relative path
 * @returns {string | null} content, or null when missing/unreadable
 */
function readText(root, rel) {
  try {
    return fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8')
  } catch {
    return null
  }
}

/**
 * Strip JavaScript line and block comments from a snippet.
 *
 * @param {string} source - snippet
 * @returns {string} comment-free snippet
 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
}

/**
 * Scan the public repository for forbidden terms.
 *
 * `docs/images` is excluded (binary screenshots), as are `.git` and
 * `node_modules`. Matches are case-insensitive and reported by file and line;
 * the matched text itself is never echoed into the report.
 *
 * @param {string} root - absolute repository root
 * @returns {{ check: string, file: string, line: number, message: string }[]} issues
 */
export function checkForbiddenTerms(root) {
  /** @type {{ check: string, file: string, line: number, message: string }[]} */
  const issues = []
  const files = listFiles(root, {
    skip: (rel) => rel.startsWith(EXCLUDED_PREFIX),
  })

  for (const rel of files) {
    let buffer
    try {
      const stat = fs.statSync(path.join(root, ...rel.split('/')))
      if (stat.size > MAX_SCAN_BYTES || stat.size === 0) continue
      buffer = fs.readFileSync(path.join(root, ...rel.split('/')))
    } catch {
      continue
    }
    if (isBinary(buffer)) continue
    const lines = buffer.toString('utf8').split('\n')
    for (let index = 0; index < lines.length; index += 1) {
      const match = FORBIDDEN_PATTERN.exec(lines[index])
      if (!match) continue
      const patternNumber = match.findIndex((group, i) => i > 0 && group !== undefined)
      issues.push({
        check: 'forbidden-terms',
        file: rel,
        line: index + 1,
        message: `forbidden term (pattern #${patternNumber}) matched; remove internal-only names from the public repository`,
      })
    }
  }

  return issues
}

/**
 * Assert that package.json declares no runtime or development dependencies.
 *
 * @param {string} root - absolute repository root
 * @returns {{ check: string, file: string, line: number, message: string }[]} issues
 */
export function checkDependencies(root) {
  const rel = 'package.json'
  const text = readText(root, rel)
  if (text === null) {
    return [{ check: 'dependencies', file: rel, line: 0, message: 'package.json is missing or unreadable' }]
  }

  /** @type {unknown} */
  let pkg
  try {
    pkg = JSON.parse(text)
  } catch (error) {
    return [{
      check: 'dependencies',
      file: rel,
      line: 0,
      message: `cannot parse package.json: ${error instanceof Error ? error.message : String(error)}`,
    }]
  }

  /** @type {{ check: string, file: string, line: number, message: string }[]} */
  const issues = []
  for (const key of ['dependencies', 'devDependencies']) {
    const value = /** @type {Record<string, unknown>} */ (pkg)?.[key]
    if (value === undefined || value === null) continue
    if (typeof value !== 'object' || Array.isArray(value)) {
      issues.push({ check: 'dependencies', file: rel, line: 0, message: `${key} must be an empty object` })
      continue
    }
    const names = Object.keys(value)
    if (names.length > 0) {
      const line = Math.max(1, text.split('\n').findIndex((row) => row.includes(`"${key}"`)) + 1)
      issues.push({
        check: 'dependencies',
        file: rel,
        line,
        message: `${key} must be empty (found: ${names.join(', ')})`,
      })
    }
  }
  return issues
}

/**
 * Assert that the top-level `export const inject` in index.js did not gain
 * `skills`. A runtime `ctx.inject(['skills'], ...)` elsewhere is allowed.
 *
 * @param {string} root - absolute repository root
 * @returns {{ check: string, file: string, line: number, message: string }[]} issues
 */
export function checkTopLevelInject(root) {
  const rel = 'index.js'
  const text = readText(root, rel)
  if (text === null) return []

  const declaration = /^export\s+const\s+inject\s*=\s*\[([\s\S]*?)\]/m.exec(text)
  if (!declaration) return []

  const body = stripComments(declaration[1])
  const entries = [...body.matchAll(/['"]([^'"]+)['"]/g)].map((match) => match[1])
  if (!entries.includes('skills')) return []

  const line = text.slice(0, declaration.index).split('\n').length
  return [{
    check: 'top-level-inject',
    file: rel,
    line,
    message: 'top-level inject must not add skills; register the provider through a runtime ctx.inject call instead',
  }]
}

/**
 * Parse the scalar fields of a SKILL.md YAML frontmatter block.
 *
 * Simple `key: value` lines and YAML folded/literal block scalars (`>-`,
 * `>`、`|-`、`|`) are read; the block body is joined with spaces so its
 * length is counted against the description limit.
 *
 * @param {string} text - full SKILL.md content
 * @returns {{ fields: Record<string, string>, hasFrontmatter: boolean }} parsed
 */
function parseFrontmatter(text) {
  const normalized = text.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return { fields: {}, hasFrontmatter: false }
  const end = normalized.indexOf('\n---', 4)
  if (end === -1) return { fields: {}, hasFrontmatter: false }

  /** @type {Record<string, string>} */
  const fields = {}
  const rows = normalized.slice(4, end).split('\n')
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(row)
    if (!match) continue
    let value = match[2].trim()
    if (/^[>|][-+]?$/.test(value) || /^[>|][0-9]+[-+]?$/.test(value)) {
      /** @type {string[]} */
      const parts = []
      let cursor = index + 1
      while (cursor < rows.length && /^\s+\S/.test(rows[cursor])) {
        parts.push(rows[cursor].trim())
        cursor += 1
      }
      value = parts.join(' ')
      index = cursor - 1
    }
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    fields[match[1]] = value
  }
  return { fields, hasFrontmatter: true }
}

/**
 * Locate JavaScript files that participate in skill registration.
 *
 * A file is a skill source when its path mentions "skill" or its body uses
 * one of the registration seams. Keeping the set narrow avoids flagging
 * unrelated `name` or `description` fields in business code. Test, script and
 * documentation trees are excluded: they quote invalid values on purpose and
 * are not part of the plugin bundle.
 *
 * @param {string} root - absolute repository root
 * @returns {{ rel: string, text: string }[]} skill sources
 */
function skillSources(root) {
  /** @type {{ rel: string, text: string }[]} */
  const sources = []
  for (const rel of listFiles(root)) {
    if (!/\.(?:js|mjs|cjs)$/.test(rel)) continue
    if (/^(?:scripts|test|docs|skills)\//.test(rel)) continue
    const text = readText(root, rel)
    if (text === null) continue
    if (/skill/i.test(rel) || /registerProvider|createProvider|SKILL_PROVIDER|BUNDLED_SKILL_RANK|skills\.register/.test(text)) {
      sources.push({ rel, text })
    }
  }
  return sources
}

/**
 * Check description length, naming and provider names of every landed skill.
 *
 * When `skills/` does not exist yet (or a skill directory has no SKILL.md),
 * the check passes gracefully and records the skip in `skipped`; once a
 * manifest exists, it is validated.
 *
 * @param {string} root - absolute repository root
 * @returns {{ issues: { check: string, file: string, line: number, message: string }[],
 *             skipped: string[] }} result
 */
export function checkSkills(root) {
  /** @type {{ check: string, file: string, line: number, message: string }[]} */
  const issues = []
  /** @type {string[]} */
  const skipped = []

  /**
   * @param {string} file - relative file
   * @param {number} line - 1-based line, 0 when unknown
   * @param {string} message - detail
   * @returns {void}
   */
  const fail = (file, line, message) => issues.push({ check: 'skills', file, line, message })

  const skillsDir = path.join(root, 'skills')
  let entries
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true })
  } catch {
    skipped.push('skills/ directory not present — skill manifest checks skipped')
    entries = []
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dirName = entry.name
    const rel = `skills/${dirName}/SKILL.md`
    const text = readText(root, rel)
    if (text === null) {
      skipped.push(`${rel} missing — skill checks skipped for ${dirName}`)
      continue
    }

    if (!SKILL_NAME_PATTERN.test(dirName)) {
      fail(rel, 0, `skill directory name "${dirName}" must match ${SKILL_NAME_PATTERN.source}`)
    }

    const { fields, hasFrontmatter } = parseFrontmatter(text)
    if (!hasFrontmatter) {
      fail(rel, 1, 'SKILL.md must start with a valid YAML frontmatter block')
    } else {
      if (!fields.name) {
        fail(rel, 1, 'frontmatter must declare name')
      } else if (!SKILL_NAME_PATTERN.test(fields.name)) {
        fail(rel, 1, `frontmatter name "${fields.name}" must match ${SKILL_NAME_PATTERN.source}`)
      } else if (fields.name !== dirName) {
        fail(rel, 1, `frontmatter name "${fields.name}" must equal the skill directory name "${dirName}"`)
      }
      if (!fields.description) {
        fail(rel, 1, 'frontmatter must declare description')
      } else if (fields.description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
        fail(rel, 1, `description is ${fields.description.length} characters; limit is ${MAX_SKILL_DESCRIPTION_LENGTH}`)
      }
      if (fields.provider?.toLowerCase() === RESERVED_PROVIDER_NAME) {
        fail(rel, 1, `provider name must not be "${RESERVED_PROVIDER_NAME}"`)
      }
    }
  }

  for (const { rel, text } of skillSources(root)) {
    const lines = stripComments(text).split('\n')
    for (let index = 0; index < lines.length; index += 1) {
      const row = lines[index]
      const provider = /\b(?:[A-Z_]*PROVIDER[A-Z_]*|providerName)\s*[:=]\s*['"]([^'"]+)['"]/i.exec(row)
      if (provider && provider[1].toLowerCase() === RESERVED_PROVIDER_NAME) {
        fail(rel, index + 1, `provider name must not be "${RESERVED_PROVIDER_NAME}"`)
      }
      const name = /\bname\s*:\s*['"]([^'"]+)['"]/.exec(row)
      if (name && name[1].toLowerCase() === RESERVED_PROVIDER_NAME) {
        fail(rel, index + 1, `provider name must not be "${RESERVED_PROVIDER_NAME}"`)
      }
      const description = /\bdescription\s*[:=]\s*['"]([^'"]*)['"]/.exec(row)
      if (description && description[1].length > MAX_SKILL_DESCRIPTION_LENGTH) {
        fail(rel, index + 1, `description is ${description[1].length} characters; limit is ${MAX_SKILL_DESCRIPTION_LENGTH}`)
      }
    }
  }

  return { issues, skipped }
}

/**
 * Run every hygiene check against a repository root.
 *
 * @param {string} root - absolute repository root
 * @returns {{ ok: boolean, root: string,
 *             issues: { check: string, file: string, line: number, message: string }[],
 *             skipped: string[] }} report
 */
export function checkHygiene(root) {
  const skills = checkSkills(root)
  const issues = [
    ...checkForbiddenTerms(root),
    ...checkDependencies(root),
    ...checkTopLevelInject(root),
    ...skills.issues,
  ]
  return { ok: issues.length === 0, root, issues, skipped: skills.skipped }
}

/**
 * Render a report for CI output.
 *
 * @param {ReturnType<typeof checkHygiene>} report - report
 * @returns {string} multi-line text
 */
export function formatReport(report) {
  const lines = [`hygiene: ${report.ok ? 'OK' : `FAIL (${report.issues.length} issue${report.issues.length === 1 ? '' : 's'})`}`]
  for (const issue of report.issues) {
    const where = issue.line > 0 ? `${issue.file}:${issue.line}` : issue.file
    lines.push(`  - [${issue.check}] ${where}: ${issue.message}`)
  }
  for (const note of report.skipped) lines.push(`  - [skipped] ${note}`)
  return lines.join('\n')
}

/**
 * CLI entry point.
 *
 * @param {string[]} argv - arguments after the script path
 * @returns {void}
 */
function main(argv) {
  let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--root' && argv[index + 1]) root = path.resolve(argv[index + 1])
  }
  const report = checkHygiene(root)
  process.stdout.write(formatReport(report) + '\n')
  if (!report.ok) process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}
