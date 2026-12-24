/**
 * dsh-flowboard — source configuration (P2-1).
 *
 * The panel can create, change, disable and remove detection sources, so the
 * source list is no longer a constant in the code: it is a **configuration
 * file the user owns**, kept under the Harness home:
 *
 * ```
 * $DSH_HOME/config/flowboard/sources.json
 * ```
 *
 * It sits in the `config` category on purpose. A source definition is
 * something a person edits by hand — it names a URL, a directory, the
 * environment variable a credential comes from — so losing it resets the
 * configuration, not any running work. The running work lives in the durable
 * ledger (`data/flowboard/state.json`).
 *
 * ## The shape
 *
 * ```json
 * { "version": 1, "sources": [ … ] }
 * ```
 *
 * ## The closed field table
 *
 * Every source kind has its own field table, and a field outside the table
 * is an error: the source is then disabled and the panel says why. The table
 * is closed on purpose — a definition is data a user types, and an unknown
 * field is either a typo or something this build does not understand.
 *
 * | kind | fields |
 * | --- | --- |
 * | `manual` (built-in) | `id`, `kind`, `label`, `enabled` |
 * | `loopback-webhook` (built-in) | `id`, `kind`, `label`, `enabled` |
 * | `http-poll` | `id`, `kind`, `label`, `enabled`, `url`, `intervalMs`, `tokenEnv`, `tokenHeader` |
 * | `fs-watch` | `id`, `kind`, `label`, `enabled`, `watch`, `intervalMs`, `tokenEnv`, `tokenHeader` |
 *
 * The two built-in sources always exist: they cannot be removed and their id
 * and kind cannot be changed. Only `label` and `enabled` are theirs to
 * change.
 *
 * ## The credential rule
 *
 * A definition never holds a credential. A secret is referenced by the name
 * of an environment variable (`tokenEnv`, `tokenHeader.env`), and a literal
 * in a credential-shaped field (`token`, `secret`, `apiKey`, `authorization`,
 * `password`) is refused: such a definition would hold a secret in a file,
 * in a response, and eventually in a log.
 *
 * ## A broken file does not break the panel
 *
 * The file belongs to the user, so it can be edited — and edited wrong. A
 * file that cannot be read or parsed is reported through the `error` field
 * and the built-in sources are served anyway: the panel stays usable.
 *
 * ## The exported surface
 *
 * | export | used by |
 * | --- | --- |
 * | {@link loadSourcesConfig} | the route layer (`GET /sources`) |
 * | {@link saveSourcesConfig} | the route layer (every write) |
 * | {@link updateSourcesConfig} | the route layer (read-modify-write) |
 * | {@link validateSourceDef} | the route layer (every write) |
 * | {@link createSourcesConfigStore} | the assembly (P2-4) |
 * | {@link redactSourceDef} | the route layer (every response) |
 *
 * @module dsh-flowboard/src/lib/sources-config
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

import { FLOWBOARD_DIR, resolveDshHome } from './paths.js'
import { FS_WATCH_DEFINITION_FIELDS, FS_WATCH_DERIVED_FIELDS, FS_WATCH_SOURCE_KIND, normalizeFsWatchDefinition } from './fs-watch.js'
import {
  DEFAULT_INTERVAL_MS,
  HTTP_POLL_DEFINITION_FIELDS,
  HTTP_POLL_SOURCE_KIND,
  MIN_INTERVAL_MS,
  normalizeHttpPollDefinition,
  redactSecretKeys,
} from './http-poll.js'
import {
  LOOPBACK_SOURCE_ID,
  LOOPBACK_SOURCE_KIND,
  MANUAL_SOURCE_ID,
  MANUAL_SOURCE_KIND,
} from './sources.js'
import { atomicWrite } from './store.js'

/* -------------------------------------------------------------------------- *
 * Constants
 * -------------------------------------------------------------------------- */

/** Id of the manual source. Re-exported so the configuration layer is one import away. */
export { LOOPBACK_SOURCE_ID, LOOPBACK_SOURCE_KIND, MANUAL_SOURCE_ID, MANUAL_SOURCE_KIND }

/** Current sources configuration schema version. */
export const SOURCES_CONFIG_VERSION = 1

/** File name of the sources configuration inside the config directory. */
export const SOURCES_CONFIG_FILE_NAME = 'sources.json'

/** Kind of the user source that polls an HTTP endpoint. */
export const HTTP_POLL_KIND = HTTP_POLL_SOURCE_KIND

/** Kind of the user source that watches a directory. */
export const FS_WATCH_KIND = FS_WATCH_SOURCE_KIND

/** The kinds a user may configure. */
export const USER_SOURCE_KINDS = Object.freeze([HTTP_POLL_KIND, FS_WATCH_KIND])

/** The ids of the sources that ship with the plugin. */
export const BUILTIN_SOURCE_IDS = Object.freeze([MANUAL_SOURCE_ID, LOOPBACK_SOURCE_ID])

/** The smallest interval a polling source may ask for, in milliseconds. */
export { MIN_INTERVAL_MS }

/**
 * The interval a polling source gets when it does not name one.
 *
 * Both values belong to the `http-poll` adapter — it is the adapter that
 * enforces the floor and fills the default — so they are re-exported here
 * for the callers that still ask this module for them.
 */
export { DEFAULT_INTERVAL_MS }

/** The largest interval a polling source may ask for, in milliseconds. */
export const MAX_INTERVAL_MS = 24 * 60 * 60 * 1000

/** The shape a legal environment variable name has. */
export const ENV_VAR_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/

/** The shape a legal source id has. */
export const SOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** The shape a legal HTTP header name has. */
export const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/

/** Fields every source definition may carry. */
const COMMON_FIELDS = Object.freeze(['id', 'kind', 'label', 'enabled'])

/** The fields a built-in source may carry. */
const BUILTIN_FIELDS = Object.freeze([...COMMON_FIELDS])

/** The kind each built-in source has. */
const BUILTIN_KIND_BY_ID = Object.freeze({
  [MANUAL_SOURCE_ID]: MANUAL_SOURCE_KIND,
  [LOOPBACK_SOURCE_ID]: LOOPBACK_SOURCE_KIND,
})

/**
 * The fields an adapter *derives* rather than reads.
 *
 * A derived field is computed by the adapter from the fields the user
 * supplied — `watchRelative` is computed from `watch` and `workspacePath`.
 * It is not part of a definition, so it is not in the field table, and it
 * must be dropped before a definition is written back: otherwise the
 * adapter's own output would be refused by the next validation.
 *
 * @type {Record<string, readonly string[]>}
 */
const DERIVED_FIELDS_BY_KIND = Object.freeze({
  [FS_WATCH_KIND]: FS_WATCH_DERIVED_FIELDS,
})

/** The default label of each built-in source. */
const BUILTIN_LABEL_BY_ID = Object.freeze({
  [MANUAL_SOURCE_ID]: 'Manual trigger',
  [LOOPBACK_SOURCE_ID]: 'Loopback webhook',
})

/**
 * Key fragments that mark a field as credential-shaped.
 *
 * A credential-shaped field is only allowed to name an environment variable;
 * a literal in it is refused.
 */
const SECRET_KEY_FRAGMENTS = Object.freeze([
  'token',
  'secret',
  'password',
  'passwd',
  'credential',
  'apikey',
  'authorization',
])

/**
 * The credential-shaped fields that are allowed to hold a *reference*.
 *
 * `tokenEnv` names an environment variable; `tokenHeader` is the container of
 * the header the credential is sent in (`{ name, env }`).
 */
const SECRET_FIELD_ALLOWLIST = new Set(['tokenEnv', 'tokenHeader'])

/* -------------------------------------------------------------------------- *
 * Small helpers
 * -------------------------------------------------------------------------- */

/**
 * Whether a value is a plain object (not null, not an array).
 *
 * @param {unknown} value - candidate value
 * @returns {boolean} true for plain objects
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read a trimmed non-empty string.
 *
 * @param {unknown} value - candidate value
 * @returns {string | undefined} the trimmed string, or undefined when unusable
 */
function readString(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Whether a key name looks like it holds a credential.
 *
 * @param {string} key - the key name
 * @returns {boolean} true when the key must not hold a literal
 */
function isSecretKey(key) {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '')
  return SECRET_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment))
}

/**
 * Whether a string spells an environment variable reference.
 *
 * Both `${NAME}` and `$NAME` are accepted; a bare `NAME` is not, because a
 * secret that happens to look like a variable name is still a literal.
 *
 * @param {unknown} value - candidate value
 * @returns {boolean} true when the value is a reference
 */
function isEnvReference(value) {
  if (typeof value !== 'string') return false
  return /^\$\{?[A-Z_][A-Z0-9_]*\}?$/.test(value.trim())
}

/**
 * Whether a value holds a literal credential.
 *
 * @param {unknown} value - candidate value
 * @returns {boolean} true when the value is a literal and not a reference
 */
function holdsLiteralSecret(value) {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return false
    return !isEnvReference(trimmed)
  }
  return true
}

/**
 * Copy an object without the bookkeeping fields this module adds.
 *
 * @param {object} value - the object
 * @returns {object} the definition fields
 */
function stripError(value) {
  const copy = { ...value }
  delete copy.error
  return copy
}

/**
 * Copy a definition without the fields its adapter derives.
 *
 * A derived field is computed by the adapter from the fields the user
 * supplied — `watchRelative` is computed from `watch` and `workspacePath`.
 * It is not part of a definition, so it is not in the field table: keeping
 * it would make the adapter's own output un-loadable and un-savable.
 *
 * @param {object} value - the definition
 * @returns {object} the definition without its derived fields
 */
function stripDerivedFields(value) {
  const copy = stripError(value)
  for (const derived of DERIVED_FIELDS_BY_KIND[readString(copy.kind) ?? ''] ?? []) {
    delete copy[derived]
  }
  return copy
}

/**
 * Scan a definition for a literal credential.
 *
 * The scan runs before the field table is applied, so the message names the
 * credential problem instead of "unknown field".
 *
 * @param {unknown} raw - the definition
 * @param {string[]} [prefix] - the path walked so far
 * @param {number} [depth] - the current recursion depth
 * @returns {string[]} one message per literal credential
 */
function scanForLiteralSecrets(raw, prefix = [], depth = 0) {
  const errors = []
  if (depth > 6 || !isPlainObject(raw)) return errors
  for (const [key, value] of Object.entries(raw)) {
    const here = [...prefix, key]
    if (isSecretKey(key) && !SECRET_FIELD_ALLOWLIST.has(key)) {
      if (holdsLiteralSecret(value)) {
        errors.push(
          `field "${here.join('.')}" must not hold a literal secret; name an environment variable instead ("tokenEnv" or "tokenHeader.env")`,
        )
      }
      continue
    }
    if (isPlainObject(value)) errors.push(...scanForLiteralSecrets(value, here, depth + 1))
  }
  return errors
}

/**
 * The field table of one source kind.
 *
 * The table of a user source is the one its **adapter** owns: the
 * `http-poll` adapter exports {@link HTTP_POLL_DEFINITION_FIELDS} and the
 * `fs-watch` adapter exports {@link FS_WATCH_DEFINITION_FIELDS}. This module
 * keeps no parallel list, so the two layers cannot drift apart: a field the
 * adapter knows is a field the configuration accepts, and a field the
 * adapter does not know is refused before it reaches the adapter.
 *
 * @param {string | undefined} kind - the source kind
 * @returns {string[] | null} the allowed fields, or null for an unknown kind
 */
export function sourceFieldTable(kind) {
  if (kind === MANUAL_SOURCE_KIND || kind === LOOPBACK_SOURCE_KIND) return BUILTIN_FIELDS
  if (kind === HTTP_POLL_KIND) return HTTP_POLL_DEFINITION_FIELDS
  if (kind === FS_WATCH_KIND) return FS_WATCH_DEFINITION_FIELDS
  return null
}

/**
 * Whether a kind is one this build knows.
 *
 * @param {unknown} kind - candidate kind
 * @returns {boolean} true for a known kind
 */
export function isKnownSourceKind(kind) {
  return sourceFieldTable(readString(kind) ?? '') !== null
}

/**
 * Whether an id belongs to a built-in source.
 *
 * @param {unknown} id - candidate id
 * @returns {boolean} true for a built-in id
 */
export function isBuiltinSourceId(id) {
  return BUILTIN_SOURCE_IDS.includes(readString(id) ?? '')
}

/**
 * The definitions of the sources that ship with the plugin.
 *
 * @returns {{ id: string, kind: string, label: string, enabled: boolean }[]} the built-in definitions
 */
export function builtinSourceDefs() {
  return [
    {
      id: MANUAL_SOURCE_ID,
      kind: MANUAL_SOURCE_KIND,
      label: BUILTIN_LABEL_BY_ID[MANUAL_SOURCE_ID],
      enabled: true,
    },
    {
      id: LOOPBACK_SOURCE_ID,
      kind: LOOPBACK_SOURCE_KIND,
      label: BUILTIN_LABEL_BY_ID[LOOPBACK_SOURCE_ID],
      enabled: true,
    },
  ]
}

/**
 * Create a fresh source id.
 *
 * @returns {string} a fresh id, such as `src-1a2b3c4d`
 */
export function newSourceId() {
  return `src-${randomBytes(4).toString('hex')}`
}

/* -------------------------------------------------------------------------- *
 * The validator
 * -------------------------------------------------------------------------- */

/**
 * Validate the interval of a polling source.
 *
 * @param {unknown} value - the raw value
 * @param {string[]} errors - the error list to append to
 * @returns {void}
 */
function validateInterval(value, errors) {
  if (value === undefined) return
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    errors.push('intervalMs must be an integer number of milliseconds')
    return
  }
  if (value < MIN_INTERVAL_MS) {
    errors.push(`intervalMs must be at least ${MIN_INTERVAL_MS} milliseconds`)
  }
  if (value > MAX_INTERVAL_MS) {
    errors.push(`intervalMs must not be larger than ${MAX_INTERVAL_MS} milliseconds`)
  }
}

/**
 * Validate the name of the environment variable a credential comes from.
 *
 * @param {unknown} value - the raw value
 * @param {string[]} errors - the error list to append to
 * @returns {void}
 */
function validateTokenEnv(value, errors) {
  if (value === undefined) return
  if (typeof value !== 'string' || !ENV_VAR_NAME_PATTERN.test(value)) {
    errors.push('tokenEnv must name an environment variable (^[A-Z_][A-Z0-9_]*$)')
  }
}

/**
 * Validate the header a credential is sent in.
 *
 * @param {unknown} value - the raw value
 * @param {string[]} errors - the error list to append to
 * @returns {void}
 */
function validateTokenHeader(value, errors) {
  if (value === undefined) return
  if (!isPlainObject(value)) {
    errors.push('tokenHeader must be an object')
    return
  }
  for (const key of Object.keys(value)) {
    if (key !== 'name' && key !== 'env') errors.push(`unknown field "tokenHeader.${key}"`)
  }
  if (value.name !== undefined) {
    if (typeof value.name !== 'string' || !HEADER_NAME_PATTERN.test(value.name)) {
      errors.push('tokenHeader.name must be a valid HTTP header name')
    }
  }
  if (value.env !== undefined) {
    if (typeof value.env !== 'string' || !ENV_VAR_NAME_PATTERN.test(value.env)) {
      errors.push('tokenHeader.env must name an environment variable (^[A-Z_][A-Z0-9_]*$)')
    }
  }
}

/**
 * Validate one source definition.
 *
 * The validator is the only gate between a user's input and the file, so it
 * is closed on purpose: an unknown field is an error, a literal credential is
 * an error, and the two built-in sources keep their id, their kind and their
 * existence.
 *
 * The returned source is **normalized**: the defaults are filled in and only
 * the fields of the kind's table survive.
 *
 * @param {unknown} raw - the definition to validate
 * @param {object} [options] - the validation options
 * @param {'create' | 'update'} [options.mode='create'] - whether the definition is new or replaces a stored one
 * @param {object} [options.previous] - the stored definition, in `update` mode
 * @returns {{ ok: true, source: object } | { ok: false, errors: string[] }} the outcome
 */
export function validateSourceDef(raw, options = {}) {
  const mode = options.mode === 'update' ? 'update' : 'create'
  const previous = isPlainObject(options.previous) ? stripError(options.previous) : undefined
  /** @type {string[]} */
  const errors = []

  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['source definition must be a JSON object'] }
  }

  // ① A literal credential is refused first, so the message names the
  //    credential problem rather than "unknown field".
  errors.push(...scanForLiteralSecrets(raw))

  // ② The identity.
  let id = readString(raw.id)
  if (id === undefined) {
    if (mode === 'update' && previous !== undefined) id = readString(previous.id)
    else errors.push('id must be a non-empty string')
  } else if (!SOURCE_ID_PATTERN.test(id)) {
    errors.push('id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
  }

  let kind = readString(raw.kind)
  if (kind === undefined) {
    if (mode === 'update' && previous !== undefined) kind = readString(previous.kind)
    else errors.push('kind must be a non-empty string')
  }

  if (id !== undefined && previous !== undefined && mode === 'update') {
    const previousId = readString(previous.id)
    if (previousId !== undefined && readString(raw.id) !== undefined && readString(raw.id) !== previousId) {
      errors.push('the id of a source cannot be changed')
    }
  }

  // ③ The kind decides the field table.
  const builtin = id !== undefined && isBuiltinSourceId(id)
  if (kind !== undefined && !isKnownSourceKind(kind)) {
    errors.push(`unknown source kind "${kind}"`)
  } else if (kind !== undefined) {
    if (builtin && kind !== BUILTIN_KIND_BY_ID[id]) {
      errors.push(`the kind of the built-in source "${id}" cannot be changed`)
    }
    if (!builtin && (kind === MANUAL_SOURCE_KIND || kind === LOOPBACK_SOURCE_KIND)) {
      const owner = kind === MANUAL_SOURCE_KIND ? MANUAL_SOURCE_ID : LOOPBACK_SOURCE_ID
      errors.push(`the source kind "${kind}" belongs to the built-in source "${owner}"`)
    }
    if (mode === 'update' && previous !== undefined) {
      const previousKind = readString(previous.kind)
      if (
        previousKind !== undefined &&
        isKnownSourceKind(previousKind) &&
        readString(raw.kind) !== undefined &&
        readString(raw.kind) !== previousKind
      ) {
        errors.push('the kind of a source cannot be changed')
      }
    }
    if (mode === 'create' && builtin) {
      errors.push(`the source id "${id}" is reserved by the built-in source`)
    }
  }

  // ④ The closed field table.
  const table = sourceFieldTable(kind ?? '')
  if (table !== null) {
    for (const key of Object.keys(raw)) {
      if (key === 'id' || key === 'kind') continue
      if (table.includes(key)) continue
      if (builtin) {
        errors.push(`the built-in source "${id}" only accepts "label" and "enabled"`)
      } else {
        errors.push(`unknown field "${key}" for source kind "${kind}"`)
      }
    }
  }

  // ⑤ The merged definition: in `update` mode the stored fields are kept and
  //    the given ones replace them.
  let merged
  if (mode === 'update' && previous !== undefined) {
    merged = { ...previous }
    for (const key of table ?? []) {
      if (key === 'id' || key === 'kind') continue
      if (raw[key] !== undefined) merged[key] = raw[key]
    }
  } else {
    merged = { ...raw }
  }

  // ⑥ The shared fields.
  const label = readString(merged.label)
  if (merged.label !== undefined && label === undefined) {
    errors.push('label must be a non-empty string')
  }
  const enabled = merged.enabled === undefined ? true : merged.enabled
  if (typeof enabled !== 'boolean') errors.push('enabled must be a boolean')

  // ⑦ The kind-specific fields. The adapter owns them: the orchestration
  //    layer does not second-guess a rule the adapter enforces. What the
  //    adapter says is the truth, and the normalized definition it returns
  //    is what gets stored.
  /** @type {Record<string, unknown>} */
  const source = {}
  if (id !== undefined) source.id = id
  if (kind !== undefined) source.kind = kind
  source.label =
    label ?? (builtin ? BUILTIN_LABEL_BY_ID[id] : undefined) ?? (id ?? '')
  source.enabled = enabled

  if (kind === HTTP_POLL_KIND) {
    const url = readString(merged.url)
    if (url === undefined) {
      errors.push('url must be a non-empty string')
    } else {
      let parsed = null
      try {
        parsed = new URL(url)
      } catch {
        errors.push('url must be an absolute http or https URL')
      }
      if (parsed !== null) {
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          errors.push('url must use the http or https scheme')
        }
        if (parsed.username !== '' || parsed.password !== '') {
          errors.push('url must not carry credentials')
        }
      }
    }
    validateInterval(merged.intervalMs, errors)
    validateTokenEnv(merged.tokenEnv, errors)
    validateTokenHeader(merged.tokenHeader, errors)
  }

  if (kind === FS_WATCH_KIND) {
    const watch = readString(merged.watch)
    if (watch === undefined) {
      errors.push('watch must be a non-empty string')
    } else if (!path.isAbsolute(watch)) {
      errors.push('watch must be an absolute path')
    } else if (!fs.existsSync(watch)) {
      errors.push('watch must point at an existing path')
    }
  }

  // ⑧ The second layer: the adapter's own normalizer. The orchestration
  //    layer checked the identity, the credential literals and the closed
  //    field table; the adapter checks what its kind actually means.
  //
  //    An adapter that refuses the definition disables **that source** and
  //    nothing else: the other sources in the file keep working.
  if (errors.length === 0 && (kind === HTTP_POLL_KIND || kind === FS_WATCH_KIND)) {
    const normalized = normalizeWithAdapter(kind, merged)
    if (normalized.ok) {
      Object.assign(source, normalized.source)
    } else {
      errors.push(...normalized.errors)
    }
  }

  if (errors.length > 0) return { ok: false, errors }

  return { ok: true, source }
}

/**
 * Run a definition through the normalizer of its adapter.
 *
 * The adapter is the second layer of the validation: the orchestration layer
 * has already checked the identity, the credential literals and the closed
 * field table, and the adapter now says whether the definition *means*
 * something.
 *
 * The adapter's answer is the normalized definition — the one with the
 * defaults filled in — and it becomes what is stored.
 *
 * @param {string} kind - the source kind
 * @param {object} definition - the merged definition
 * @returns {{ ok: true, source: object } | { ok: false, errors: string[] }} the outcome
 */
export function normalizeWithAdapter(kind, definition) {
  try {
    if (kind === HTTP_POLL_KIND) {
      return { ok: true, source: normalizeHttpPollDefinition(definition) }
    }
    if (kind === FS_WATCH_KIND) {
      return { ok: true, source: normalizeFsWatchDefinition(definition) }
    }
    return { ok: false, errors: [`no adapter for the source kind "${kind}"`] }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, errors: [message] }
  }
}

/* -------------------------------------------------------------------------- *
 * Redaction
 * -------------------------------------------------------------------------- */

/**
 * Replace a literal credential in a definition by a placeholder.
 *
 * The redaction itself belongs to the `http-poll` adapter — it owns
 * {@link redactSecretKeys}, the one definition of "this key holds a
 * credential". This module only decides which fields are *allowed* to hold a
 * reference instead of a literal: `tokenEnv` and `tokenHeader` name an
 * environment variable, they do not hold one, so the names survive — the
 * panel has to be able to tell the user which variable to set.
 *
 * @param {unknown} value - the value to redact
 * @param {number} [depth] - the current recursion depth
 * @returns {unknown} the redacted value
 */
export function redactSourceDef(value, depth = 0) {
  if (depth > 6) return '[redacted]'
  if (Array.isArray(value)) return value.map((item) => redactSourceDef(item, depth + 1))
  if (!isPlainObject(value)) return value
  const result = {}
  for (const [key, item] of Object.entries(value)) {
    if (isSecretKey(key) && !SECRET_FIELD_ALLOWLIST.has(key)) {
      result[key] = '[redacted]'
      continue
    }
    result[key] = redactSourceDef(item, depth + 1)
  }
  return result
}

/* -------------------------------------------------------------------------- *
 * Storage
 * -------------------------------------------------------------------------- */

/**
 * Raised when a sources configuration cannot be stored.
 *
 * The message names the source and the reason, but never a value: the
 * definition may hold the very literal this module refuses to write.
 */
export class SourcesConfigError extends Error {
  /**
   * @param {string} message - human-readable description of the failure
   * @param {{ cause?: unknown }} [options] - the underlying error
   */
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'SourcesConfigError'
  }
}

/**
 * Resolve the directory the configuration lives in.
 *
 * @param {string | undefined} configDir - the directory, when the caller knows it
 * @returns {string} the absolute directory
 */
export function resolveSourcesConfigDir(configDir) {
  const dir = readString(configDir)
  if (dir !== undefined) return path.resolve(dir)
  return path.join(resolveDshHome(), 'config', FLOWBOARD_DIR)
}

/**
 * The absolute path of the configuration file.
 *
 * @param {string | undefined} configDir - the directory, when the caller knows it
 * @returns {string} the absolute path of `sources.json`
 */
export function sourcesConfigPath(configDir) {
  return path.join(resolveSourcesConfigDir(configDir), SOURCES_CONFIG_FILE_NAME)
}

/**
 * Migrate a parsed configuration to the current schema version.
 *
 * Version 0 is the shape before the file gained its `version` field; it is
 * upgraded by filling in the `sources` list. A higher version is refused:
 * the newer version may hold fields this build would drop on the next write.
 *
 * @param {unknown} raw - the parsed content
 * @param {string} [source] - the file name used in the error message
 * @returns {{ version: number, sources: object[] }} the migrated configuration
 * @throws {SourcesConfigError} when the content is not a usable configuration
 */
export function migrateSourcesConfig(raw, source = 'sources configuration') {
  if (!isPlainObject(raw)) {
    throw new SourcesConfigError(`${source} does not contain a JSON object`)
  }
  const rawVersion = raw.version
  const version = rawVersion === undefined ? 0 : rawVersion
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
    throw new SourcesConfigError(`${source} has an invalid version`)
  }
  if (version > SOURCES_CONFIG_VERSION) {
    throw new SourcesConfigError(
      `${source} was written by a newer version (${version}); this build understands version ${SOURCES_CONFIG_VERSION}`,
    )
  }
  const list = raw.sources
  if (list !== undefined && !Array.isArray(list)) {
    throw new SourcesConfigError(`${source} has a malformed "sources" list`)
  }
  return {
    version: SOURCES_CONFIG_VERSION,
    sources: Array.isArray(list) ? list : [],
  }
}

/**
 * Read the configuration from disk.
 *
 * The file is read on every call, so a file the user edited is picked up
 * without a restart.
 *
 * A missing file is the default configuration: the two built-in sources and
 * nothing else. A file that cannot be read or parsed is reported through the
 * `error` field, and the built-in sources are served anyway — a broken file
 * must not take the panel down.
 *
 * @param {string} [configDir] - the directory the configuration lives in
 * @returns {{
 *   version: number,
 *   file: string,
 *   sources: { id: string, kind: string, label: string, enabled: boolean, error: string | null }[],
 *   error: string | null,
 * }} the configuration
 */
export function loadSourcesConfig(configDir) {
  const dir = resolveSourcesConfigDir(configDir)
  const file = path.join(dir, SOURCES_CONFIG_FILE_NAME)

  /**
   * The configuration the panel falls back to.
   *
   * @param {string | null} error - the reason the file could not be used
   * @returns {{
   *   version: number,
   *   file: string,
   *   sources: { id: string, kind: string, label: string, enabled: boolean, error: string | null }[],
   *   error: string | null,
   * }} the fallback configuration
   */
  const fallback = (error) => ({
    version: SOURCES_CONFIG_VERSION,
    file,
    sources: builtinSourceDefs().map((definition) => ({ ...definition, error: null })),
    error,
  })

  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return fallback(null)
    const detail = error instanceof Error ? error.message : String(error)
    return fallback(`the sources configuration could not be read: ${detail}`)
  }

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return fallback(`the sources configuration is not valid JSON: ${detail}`)
  }

  let migrated
  try {
    migrated = migrateSourcesConfig(parsed, `the sources configuration ${file}`)
  } catch (error) {
    return fallback(error instanceof Error ? error.message : String(error))
  }

  /** @type {Map<string, object>} */
  const byId = new Map()
  for (const definition of builtinSourceDefs()) {
    byId.set(definition.id, { ...definition, error: null })
  }

  /** @type {string[]} */
  const structuralErrors = []

  for (const entry of migrated.sources) {
    if (!isPlainObject(entry)) {
      structuralErrors.push('a source entry is not an object')
      continue
    }
    const id = readString(entry.id)
    if (id === undefined) {
      structuralErrors.push('a source entry has no id')
      continue
    }

    // The fields the adapter *derives* are dropped here, once, at the
    // boundary of the file: a definition is what the user supplies, and a
    // derived field is the adapter's own output. Keeping it would make the
    // adapter's own answer un-loadable.
    const definition = stripDerivedFields(stripError(entry))

    const builtin = byId.get(id)
    if (builtin !== undefined && BUILTIN_KIND_BY_ID[id] !== undefined) {
      // A stored built-in entry may only carry what a built-in may carry.
      const validated = validateSourceDef(definition, { mode: 'update', previous: builtin })
      if (validated.ok) {
        builtin.enabled = validated.source.enabled
        builtin.label = validated.source.label
      } else {
        builtin.enabled = false
        builtin.error = validated.errors.join('; ')
      }
      continue
    }

    const validated = validateSourceDef(definition, { mode: 'create' })
    if (validated.ok) {
      byId.set(id, { ...validated.source, error: null })
      continue
    }
    // The definition is kept as the user wrote it: one toggle must not
    // throw the user's work away. The source is disabled, and the panel
    // says why.
    byId.set(id, {
      ...definition,
      id,
      kind: readString(entry.kind) ?? 'unknown',
      label: readString(entry.label) ?? id,
      enabled: false,
      error: validated.errors.join('; '),
    })
  }

  return {
    version: SOURCES_CONFIG_VERSION,
    file,
    sources: [...byId.values()],
    error: structuralErrors.length === 0 ? null : structuralErrors.join('; '),
  }
}

/**
 * Write the configuration to disk.
 *
 * The write is atomic: the content goes to a sibling temporary file and is
 * then renamed over the target, so a reader sees either the old or the new
 * content. The P1 store owns that primitive, and it is reused here.
 *
 * Every source is validated before it is written, so a literal credential
 * can never reach the file: an invalid source aborts the write.
 *
 * @param {string} configDir - the directory the configuration lives in
 * @param {{ version?: number, sources?: object[] }} config - the configuration to write
 * @returns {Promise<void>} resolves once the file holds the new content
 * @throws {SourcesConfigError} when a source cannot be stored
 */
export async function saveSourcesConfig(configDir, config) {
  const dir = resolveSourcesConfigDir(configDir)
  const file = path.join(dir, SOURCES_CONFIG_FILE_NAME)
  const payload = {
    version: SOURCES_CONFIG_VERSION,
    sources: sanitizeSourcesForStorage(config),
  }
  await atomicWrite(file, `${JSON.stringify(payload, null, 2)}\n`)
}

/**
 * Reduce the sources of a configuration to the fields that may be stored.
 *
 * A source that carries an `error` is one this build could not understand.
 * Its definition is kept — otherwise one toggle would quietly throw the
 * user's work away — but the literal secrets in it are replaced, because a
 * broken definition is still a definition and must not become a place a
 * credential is written down.
 *
 * Every other source is validated, so an unknown field or a literal
 * credential aborts the write instead of reaching the disk.
 *
 * @param {{ sources?: object[] }} config - the configuration
 * @returns {object[]} the sources to store
 * @throws {SourcesConfigError} when a source cannot be stored
 */
export function sanitizeSourcesForStorage(config) {
  const list = Array.isArray(config?.sources) ? config.sources : []
  const stored = []
  for (const entry of list) {
    if (!isPlainObject(entry)) continue
    const id = readString(entry.id)
    if (id === undefined) continue
    if (readString(entry.error) !== undefined) {
      // The definition is kept as it is, with the literals scrubbed. It
      // stays broken, so the panel keeps saying why.
      stored.push(redactSourceDef(stripError(entry)))
      continue
    }
    // The `error` field is the bookkeeping this module adds; it is not part
    // of a definition and must not reach the validator's field table. The
    // fields the adapter *derives* are dropped for the same reason: they
    // are computed from the definition, not part of it.
    const definition = stripDerivedFields(entry)
    const previous =
      BUILTIN_KIND_BY_ID[id] === undefined ? undefined : builtinSourceDefs().find((d) => d.id === id)
    const validated = validateSourceDef(definition, {
      mode: previous === undefined ? 'create' : 'update',
      previous,
    })
    if (!validated.ok) {
      throw new SourcesConfigError(
        `the source "${id}" cannot be stored: ${validated.errors.join('; ')}`,
      )
    }
    stored.push(validated.source)
  }
  return stored
}

/* -------------------------------------------------------------------------- *
 * The write queue
 * -------------------------------------------------------------------------- */

/** @type {Map<string, Promise<void>>} one tail per configuration file */
const writeTails = new Map()

/**
 * Run one task behind every earlier task for the same file.
 *
 * Two concurrent updates must not interleave their read-modify-write cycles,
 * so every write to one file runs on a single promise chain.
 *
 * @template T
 * @param {string} key - the file the tasks belong to
 * @param {() => Promise<T>} task - the work to run
 * @returns {Promise<T>} the task's result
 */
function enqueue(key, task) {
  const previous = writeTails.get(key) ?? Promise.resolve()
  const run = previous.then(task, task)
  writeTails.set(
    key,
    run.then(
      () => undefined,
      () => undefined,
    ),
  )
  return run
}

/**
 * Read the configuration, change it, and write it back — as one step.
 *
 * @param {string} configDir - the directory the configuration lives in
 * @param {(config: { version: number, file: string, sources: object[], error: string | null }) => unknown} mutate - the change
 * @returns {Promise<{ version: number, file: string, sources: object[], error: string | null }>} the stored configuration
 */
export function updateSourcesConfig(configDir, mutate) {
  const dir = resolveSourcesConfigDir(configDir)
  const file = path.join(dir, SOURCES_CONFIG_FILE_NAME)
  return enqueue(file, async () => {
    const config = loadSourcesConfig(dir)
    const replacement = await mutate(config)
    const next = isPlainObject(replacement) && Array.isArray(replacement.sources) ? replacement : config
    await saveSourcesConfig(dir, next)
    return loadSourcesConfig(dir)
  })
}

/**
 * Create the store the route layer talks to.
 *
 * The store is the seam between the route layer and the file: it is the
 * only thing the routes need, and it can be replaced by a fake in the tests.
 *
 * @param {string} configDir - the directory the configuration lives in
 * @returns {{
 *   configDir: string,
 *   file: string,
 *   load: () => { version: number, file: string, sources: object[], error: string | null },
 *   save: (config: { sources?: object[] }) => Promise<void>,
 *   update: (mutate: (config: object) => unknown) => Promise<object>,
 * }} the store
 */
export function createSourcesConfigStore(configDir) {
  const dir = resolveSourcesConfigDir(configDir)
  return {
    /** The directory the configuration lives in. */
    configDir: dir,
    /** The absolute path of the configuration file. */
    file: path.join(dir, SOURCES_CONFIG_FILE_NAME),
    /**
     * Read the configuration from disk.
     *
     * @returns {object} the configuration
     */
    load() {
      return loadSourcesConfig(dir)
    },
    /**
     * Write the configuration to disk.
     *
     * @param {object} config - the configuration to write
     * @returns {Promise<void>} resolves once the file holds the new content
     */
    async save(config) {
      await saveSourcesConfig(dir, config)
    },
    /**
     * Read the configuration, change it, and write it back.
     *
     * @param {(config: object) => unknown} mutate - the change
     * @returns {Promise<object>} the stored configuration
     */
    update(mutate) {
      return updateSourcesConfig(dir, mutate)
    },
  }
}
