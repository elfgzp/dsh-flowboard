/**
 * dsh-flowboard — minimal glob matching (P2-3).
 *
 * ## Provenance
 *
 * The glob algorithm in this file is **inlined** from `dsh-event-gate`:
 *
 * | | |
 * | --- | --- |
 * | Upstream project | `dsh-event-gate` |
 * | Upstream file | `lib/globmini.js` |
 * | Upstream version | 0.4.0 |
 * | Upstream copyright | Copyright (c) 2026 dsh-event-gate contributors |
 * | Upstream license | MIT |
 *
 * The upstream work is distributed under the MIT License:
 *
 * ```
 * MIT License
 *
 * Copyright (c) 2026 dsh-event-gate contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 * ```
 *
 * Inlining keeps this plugin **dependency free**. The upstream file is two
 * small pure functions; copying them is cheaper than adding a package to a
 * plugin that is published to a public repository.
 *
 * ## What upstream gave us, and what this file adds
 *
 * Upstream behaviour, kept unchanged:
 *
 * - `**` crosses directory boundaries, `*` stays inside one path segment, `?`
 *   is exactly one character, everything else is a literal.
 * - Matching is case insensitive, because file systems on Windows are.
 * - A path matches when the whole relative path matches **or** when its
 *   basename matches — so `*.md` also matches `docs/readme.md`.
 * - An unusable filter fails closed: it matches nothing.
 *
 * Added here, because the `fs-watch` source needs it:
 *
 * - **Character classes** — `[0-9]`, `[a-z]`, and the negated spellings
 *   `[!abc]` / `[^abc]`.
 * - **Negated rules** — a filter may be a list of patterns, and a rule that
 *   starts with `!` *excludes* the paths it matches instead of selecting them.
 *
 * @module dsh-flowboard/glob
 */

/* -------------------------------------------------------------------------- *
 * Constants
 * -------------------------------------------------------------------------- */

/**
 * Characters that must be escaped when they appear literally in a pattern.
 *
 * `*` and `?` are handled separately, and `-` only matters inside a character
 * class.
 */
const LITERAL_SPECIALS = /[.+^${}()|[\]\\]/g

/**
 * Characters that must be escaped when they appear literally inside a
 * character class.
 *
 * `-` is escaped as well, because a range is emitted explicitly by the class
 * reader; every other `-` is a literal dash.
 */
const CLASS_LITERALS = /[\\\]\^\-]/g

/* -------------------------------------------------------------------------- *
 * Pattern compilation
 * -------------------------------------------------------------------------- */

/**
 * Escape one character for use inside a character class.
 *
 * @param {string} char - the character to escape
 * @returns {string} the escaped character
 */
function escapeClassChar(char) {
  return char.replace(CLASS_LITERALS, '\\$&')
}

/**
 * Read a character class starting at `[`.
 *
 * The class ends at the first `]` that is not the first character of the
 * class, so `[]]` is the class that contains a literal `]`. A class that is
 * never closed is not a class at all: the reader reports that, and the caller
 * treats the `[` as a literal.
 *
 * @param {string} pattern - the whole pattern
 * @param {number} start - the index of the opening `[`
 * @returns {{ source: string, next: number } | null} the class source, or null when the class is unterminated
 */
function readCharacterClass(pattern, start) {
  let index = start + 1
  let negated = false
  if (pattern[index] === '!' || pattern[index] === '^') {
    negated = true
    index += 1
  }

  let body = ''
  let first = true
  while (index < pattern.length) {
    const char = pattern[index]
    if (char === ']') {
      if (first) {
        // A `]` right after the opening bracket is a literal.
        body += '\\]'
        index += 1
        first = false
        continue
      }
      return { source: `[${negated ? '^' : ''}${body}]`, next: index + 1 }
    }
    if (char === '-' && body.length > 0 && index + 1 < pattern.length && pattern[index + 1] !== ']') {
      // A dash between two members of the class is a range.
      body += '-'
      index += 1
      continue
    }
    if (char === '\\' && index + 1 < pattern.length) {
      body += escapeClassChar(pattern[index + 1])
      index += 2
      first = false
      continue
    }
    body += escapeClassChar(char)
    index += 1
    first = false
  }
  return null
}

/**
 * Compile a glob pattern into a regular expression.
 *
 * @param {string} pattern - glob pattern: `**` matches across directories
 *   (e.g. `**\/*.json`), `*` matches inside one segment (e.g. `report-*.csv`),
 *   `?` matches exactly one character, `[...]` matches a character class.
 * @returns {RegExp | null} a case-insensitive regular expression, or null when
 *   the pattern is unusable
 */
export function globToRegExp(pattern) {
  if (typeof pattern !== 'string' || pattern.trim().length === 0) return null

  let source = ''
  let index = 0
  while (index < pattern.length) {
    const char = pattern[index]
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        // Swallow every `*` and the `/` that follows it, so `**/` matches
        // zero directories as well as many.
        while (pattern[index] === '*') index += 1
        if (pattern[index] === '/') index += 1
        source += '.*'
        continue
      }
      source += '[^/]*'
      index += 1
      continue
    }
    if (char === '?') {
      source += '[^/]'
      index += 1
      continue
    }
    if (char === '[') {
      const parsed = readCharacterClass(pattern, index)
      if (parsed === null) {
        // An unterminated class is a literal bracket.
        source += '\\['
        index += 1
        continue
      }
      source += parsed.source
      index = parsed.next
      continue
    }
    source += char.replace(LITERAL_SPECIALS, '\\$&')
    index += 1
  }

  try {
    return new RegExp(`^${source}$`, 'i')
  } catch {
    return null
  }
}

/* -------------------------------------------------------------------------- *
 * Filter compilation
 * -------------------------------------------------------------------------- */

/**
 * Compile a filter into its list of rules.
 *
 * A filter is either one pattern or a list of patterns. A pattern that starts
 * with `!` is a **negated** rule: it excludes the paths it matches. Every
 * other pattern is a **positive** rule: it selects the paths it matches. A
 * path matches the filter when at least one positive rule matches it and no
 * negated rule matches it; a filter that only holds negated rules excludes
 * what it names and lets everything else through.
 *
 * @param {string | string[] | null | undefined} filter - the filter
 * @returns {{ rules: { re: RegExp, negated: boolean }[] } | null} the compiled
 *   filter, or null when the filter is empty or unusable
 */
export function compileFilter(filter) {
  if (filter === undefined || filter === null) return null
  const patterns = Array.isArray(filter) ? filter : [filter]
  const rules = []
  for (const raw of patterns) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed === '') continue
    const negated = trimmed.startsWith('!')
    const body = negated ? trimmed.slice(1).trim() : trimmed
    if (body === '') continue
    const re = globToRegExp(body)
    if (re === null) return null
    rules.push({ re, negated })
  }
  if (rules.length === 0) return null
  return { rules }
}

/**
 * Whether a reported path passes the filter (an absent filter matches all).
 *
 * The path matches when the whole relative path matches the pattern **or**
 * when its basename does, so `*.md` also matches `docs/readme.md`.
 *
 * @param {string | string[] | null | undefined} filter - the filter
 * @param {string} reportedPath - the path as reported by the event source
 * @param {RegExp | { rules: { re: RegExp, negated: boolean }[] } | null} [compiled] -
 *   an optional precompiled filter, as returned by {@link compileFilter} or by
 *   {@link globToRegExp}
 * @returns {boolean} whether the path matches; an invalid filter fails closed
 */
export function matchesFilter(filter, reportedPath, compiled) {
  if (filter === undefined || filter === null) return true

  const normalized = String(reportedPath ?? '').replace(/\\/g, '/')
  const basename = normalized.split('/').pop() ?? ''

  /** @type {{ re: RegExp, negated: boolean }[]} */
  let rules
  if (compiled instanceof RegExp) {
    rules = [{ re: compiled, negated: false }]
  } else if (compiled !== undefined && compiled !== null && Array.isArray(compiled.rules)) {
    rules = compiled.rules
  } else {
    const built = compileFilter(filter)
    if (built === null) return false
    rules = built.rules
  }

  let sawPositive = false
  let matchedPositive = false
  for (const rule of rules) {
    const hit = rule.re.test(normalized) || rule.re.test(basename)
    if (rule.negated) {
      if (hit) return false
    } else {
      sawPositive = true
      if (hit) matchedPositive = true
    }
  }
  if (!sawPositive) return true
  return matchedPositive
}
