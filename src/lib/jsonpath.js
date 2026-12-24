/**
 * dsh-flowboard — minimal dot path helpers (P2-2).
 *
 * The `http-poll` source needs to read a value out of a JSON document and to
 * fill a template with values taken from that document. Both needs are met
 * by a deliberately tiny path language:
 *
 * - only `$.a.b[0].c` style paths are understood;
 * - there is **no** wildcard, **no** recursive descent and **no** filter
 *   expression;
 * - there is **no** dependency — the module only uses the standard library.
 *
 * A path that does not resolve is **not** an error: `getByPath` answers
 * `undefined` and the caller skips that entry. A source that fails to find
 * one field of a remote document must not stop the world.
 *
 * ## Grammar
 *
 * ```text
 * path    := "$" | "$" segment+
 * segment := "." identifier | "[" digits "]"
 * ```
 *
 * A leading `$` is optional, so `a.b` and `$.a.b` address the same value.
 * Identifiers are made of `A-Z a-z 0-9 _ $ -`.
 *
 * Only **own** properties are read: `$.constructor` and `$.__proto__` do not
 * reach the prototype chain, so a path can never walk into the runtime's
 * internals.
 *
 * @module dsh-flowboard/lib/jsonpath
 */

/**
 * Characters allowed in a path identifier.
 *
 * `$` is **not** allowed: it is the root marker, so `$.a` addresses the
 * field `a` of the root and never a field literally named `$a`.
 *
 * @type {RegExp}
 */
const IDENTIFIER_CHAR = /[A-Za-z0-9_-]/

/**
 * Whether a string is a valid path.
 *
 * @param {unknown} path - the candidate path
 * @returns {boolean} true when the path can be parsed
 */
export function isValidPath(path) {
  return parsePath(path) !== null
}

/**
 * Parse a path into its segments.
 *
 * The returned segments are plain data:
 *
 * ```js
 * [{ type: 'key', value: 'a' }, { type: 'index', value: 0 }]
 * ```
 *
 * @param {unknown} path - the path to parse
 * @returns {{ type: 'key' | 'index', value: string | number }[] | null} the segments, or null when the path is not valid
 */
export function parsePath(path) {
  if (typeof path !== 'string') return null
  const trimmed = path.trim()
  if (trimmed === '') return null

  let rest = trimmed
  if (rest.startsWith('$')) {
    rest = rest.slice(1)
    if (rest === '') return []
    const first = rest[0]
    if (!(first === '.' || first === '[' || IDENTIFIER_CHAR.test(first))) return null
  }

  /** @type {{ type: 'key' | 'index', value: string | number }[]} */
  const segments = []
  let index = 0

  while (index < rest.length) {
    const char = rest[index]

    if (char === '.') {
      index += 1
      const start = index
      while (index < rest.length && IDENTIFIER_CHAR.test(rest[index])) index += 1
      if (index === start) return null
      segments.push({ type: 'key', value: rest.slice(start, index) })
      continue
    }

    if (char === '[') {
      index += 1
      const start = index
      while (index < rest.length && rest[index] >= '0' && rest[index] <= '9') index += 1
      if (index === start) return null
      const position = Number(rest.slice(start, index))
      if (rest[index] !== ']') return null
      index += 1
      segments.push({ type: 'index', value: position })
      continue
    }

    // A bare identifier is only allowed as the very first segment, so that
    // `a.b` works while `a..b` or `a.b.` do not.
    if (IDENTIFIER_CHAR.test(char)) {
      if (segments.length > 0) return null
      const start = index
      while (index < rest.length && IDENTIFIER_CHAR.test(rest[index])) index += 1
      segments.push({ type: 'key', value: rest.slice(start, index) })
      continue
    }

    return null
  }

  return segments
}

/**
 * Read a value out of a document with a dot path.
 *
 * @param {unknown} document - the document to read
 * @param {unknown} path - the path, such as `$.data.items[0].id`
 * @returns {unknown} the value, or undefined when the path does not resolve
 */
export function getByPath(document, path) {
  const segments = parsePath(path)
  if (segments === null) return undefined

  let current = document
  for (const segment of segments) {
    if (current === null || current === undefined) return undefined
    if (segment.type === 'key') {
      if (typeof current !== 'object') return undefined
      if (!Object.prototype.hasOwnProperty.call(current, segment.value)) return undefined
      current = current[segment.value]
      continue
    }
    if (!Array.isArray(current)) return undefined
    const position = segment.value
    if (position >= current.length) return undefined
    current = current[position]
  }

  return current
}

/**
 * Whether a path resolves in a document.
 *
 * @param {unknown} document - the document to read
 * @param {unknown} path - the path
 * @returns {boolean} true when the path resolves to something other than undefined
 */
export function hasPath(document, path) {
  return getByPath(document, path) !== undefined
}

/**
 * Turn a value into the text that a template placeholder receives.
 *
 * @param {unknown} value - the value to format
 * @returns {string} the formatted text
 */
function formatValue(value) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}

/**
 * Fill a template with values taken from a document.
 *
 * A placeholder is `{{path}}`; the path is a dot path relative to the
 * document. A placeholder whose path does not resolve becomes empty text —
 * a missing field must not leak `{{...}}` into a prompt.
 *
 * ```js
 * interpolate('Issue {{id}} is {{state}}', { id: 7, state: 'open' })
 * // → 'Issue 7 is open'
 * ```
 *
 * A second document may be given as a **fallback scope**: a placeholder is
 * first looked up in the first document and only then in the fallback. This
 * lets a caller template over an element while still reaching the document
 * the element came from.
 *
 * @param {unknown} template - the template text
 * @param {unknown} document - the document the placeholders are read from
 * @param {unknown} [fallback] - the fallback document
 * @returns {string} the interpolated text
 */
export function interpolate(template, document, fallback) {
  if (typeof template !== 'string') return ''
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, rawPath) => {
    const direct = getByPath(document, rawPath)
    if (direct !== undefined) return formatValue(direct)
    if (fallback === undefined) return ''
    return formatValue(getByPath(fallback, rawPath))
  })
}

/**
 * Fill a template with values taken from a document, keeping the type of
 * every placeholder when the whole template is a single placeholder.
 *
 * @param {unknown} template - the template text
 * @param {unknown} document - the document the placeholders are read from
 * @returns {unknown} the interpolated value
 */
export function interpolateValue(template, document) {
  if (typeof template !== 'string') return ''
  const single = /^\{\{\s*([^{}]+?)\s*\}\}$/.exec(template.trim())
  if (single !== null) return getByPath(document, single[1])
  return interpolate(template, document)
}
