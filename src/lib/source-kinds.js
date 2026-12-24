/**
 * Public source-kind registry.
 *
 * A source kind is owned by its adapter: the adapter supplies the closed
 * field table, the normalizer, the signature, the driver, and the probe.
 * The core holds no parallel list of kinds — it asks this registry, so a
 * third-party bundle can register a kind without changing core code.
 *
 * This module is deliberately free of any platform-specific knowledge and
 * has no runtime dependencies.
 *
 * @module dsh-flowboard/source-kinds
 */

import { normalizeEvent } from './sources.js'

/** The built-in kinds that need no polling or watching driver. */
export const BUILTIN_KINDS = Object.freeze(['manual', 'loopback-webhook'])

/**
 * Whether a value is a plain object.
 *
 * @param {unknown} value - candidate
 * @returns {boolean} true for a plain object
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Whether a value is a non-empty string.
 *
 * @param {unknown} value - candidate
 * @returns {value is string} true for a non-empty string
 */
function readString(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Create one source-kind registry.
 *
 * @returns {{
 *   register: (spec: object) => () => void,
 *   has: (kind: string) => boolean,
 *   get: (kind: string) => object | undefined,
 *   fieldsOf: (kind: string) => string[] | null,
 *   derivedOf: (kind: string) => string[],
 *   normalizeOf: (kind: string) => ((def: object) => object) | null,
 *   probeOf: (kind: string) => Function | undefined,
 *   signatureOf: (kind: string) => ((def: object) => string) | null,
 *   modeOf: (kind: string) => string | null,
 *   list: () => object[],
 *   snapshot: () => object[],
 *   dispose: () => void,
 * }} the registry
 */
export function createSourceKindRegistry() {
  /** @type {Map<string, object>} */
  const kinds = new Map()
  /** @type {Set<Function>} */
  const listeners = new Set()

  /**
   * Notify listeners that the registered kinds changed.
   *
   * @returns {void}
   */
  function notify() {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // A listener must never break registration.
      }
    }
  }

  /**
   * Validate a kind registration spec before accepting it.
   *
   * @param {object} spec - the registration spec
   * @returns {void}
   */
  function assertSpec(spec) {
    if (!isPlainObject(spec)) throw new TypeError('a source kind spec must be an object')
    const kind = readString(spec.kind)
    if (kind === undefined) throw new TypeError('a source kind spec needs a kind')
    if (!/^[a-z][a-z0-9-]*$/.test(kind)) {
      throw new TypeError(`invalid source kind "${kind}"`)
    }
    if (typeof spec.normalize !== 'function') {
      throw new TypeError(`source kind "${kind}" needs a normalize() function`)
    }
    if (!Array.isArray(spec.fields) || spec.fields.some((f) => typeof f !== 'string')) {
      throw new TypeError(`source kind "${kind}" needs a fields array`)
    }
    const mode = spec.mode
    if (mode !== undefined && mode !== 'poll' && mode !== 'watch' && mode !== 'builtin') {
      throw new TypeError(`source kind "${kind}" has an invalid mode "${String(mode)}"`)
    }
    if ((mode === 'poll' || mode === 'watch') && typeof spec.probe !== 'function') {
      throw new TypeError(`source kind "${kind}" needs a probe() function`)
    }
  }

  /**
   * Register one kind and return a disposer.
   *
   * @param {object} spec - the kind spec
   * @returns {() => void} the disposer
   */
  function register(spec) {
    assertSpec(spec)
    const kind = spec.kind
    if (kinds.has(kind)) {
      throw new Error(`source kind "${kind}" is already registered`)
    }
    const entry = Object.freeze({
      kind,
      mode: spec.mode ?? 'builtin',
      fields: Object.freeze([...spec.fields]),
      derivedFields: Object.freeze([...(Array.isArray(spec.derivedFields) ? spec.derivedFields : [])]),
      normalize: spec.normalize,
      signature: typeof spec.signature === 'function' ? spec.signature : undefined,
      createPoller: typeof spec.createPoller === 'function' ? spec.createPoller : undefined,
      watch: typeof spec.watch === 'function' ? spec.watch : undefined,
      probe: typeof spec.probe === 'function' ? spec.probe : undefined,
      clientFields: Object.freeze(
        Array.isArray(spec.clientFields) ? spec.clientFields.map((f) => Object.freeze({ ...f })) : [],
      ),
      label: isPlainObject(spec.label) ? Object.freeze({ ...spec.label }) : undefined,
      idPrefix: readString(spec.idPrefix),
    })
    kinds.set(kind, entry)
    notify()
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (kinds.get(kind) === entry) {
        kinds.delete(kind)
        notify()
      }
    }
  }

  return {
    register,
    has: (kind) => kinds.has(kind),
    get: (kind) => kinds.get(kind),
    fieldsOf: (kind) => kinds.get(kind)?.fields ?? null,
    derivedOf: (kind) => kinds.get(kind)?.derivedFields ?? [],
    normalizeOf: (kind) => kinds.get(kind)?.normalize ?? null,
    probeOf: (kind) => kinds.get(kind)?.probe,
    signatureOf: (kind) => kinds.get(kind)?.signature ?? null,
    modeOf: (kind) => kinds.get(kind)?.mode ?? null,
    list: () => [...kinds.values()],
    snapshot: () =>
      [...kinds.values()].map((entry) => ({
        kind: entry.kind,
        mode: entry.mode,
        label: entry.label ?? { zh: entry.kind, en: entry.kind },
        fields: [...entry.fields],
        clientFields: entry.clientFields.map((f) => ({ ...f })),
        idPrefix: entry.idPrefix ?? 'src',
      })),
    dispose: () => {
      kinds.clear()
      listeners.clear()
    },
    /** @param {Function} listener - called after a kind is registered or removed */
    onChange(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

/** The process-wide registry shared by core and third-party bundles. */
export const sourceKindRegistry = createSourceKindRegistry()

/**
 * Build the registration spec for a built-in kind.
 *
 * @param {string} kind - the built-in kind
 * @returns {object} the registration spec
 */
export function builtinKindSpec(kind) {
  return {
    kind,
    mode: 'builtin',
    fields: ['id', 'kind', 'label', 'enabled'],
    derivedFields: [],
    normalize: (def) => ({ ...def }),
    clientFields: [],
    label: kind === 'manual' ? { zh: '手动触发', en: 'Manual trigger' } : { zh: '本机回环', en: 'Loopback webhook' },
    idPrefix: kind,
  }
}

/**
 * Normalize a detection event through the core contract.
 *
 * Exposed so adapter bundles always produce the same event shape.
 *
 * @param {unknown} raw - raw event
 * @param {object} [opts] - defaults
 * @returns {object} the normalized event
 */
export function normalizeDetectionEvent(raw, opts) {
  return normalizeEvent(raw, opts)
}
