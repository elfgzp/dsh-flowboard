/**
 * dsh-flowboard — bundled skill provider (P7 C2).
 *
 * A skill is how the model learns that `flowboard_config` exists and how to
 * use it. Core is a **zero-dependency** plugin, so it does not import
 * `@deepseek-ai/dsh-skill`: the provider is written by hand in the shape the
 * host's skill registry accepts (`{ name, list(), get() }`), the same shape
 * `@deepseek-ai/dsh-skill-badge` uses.
 *
 * The provider is registered through a runtime `ctx.inject(['skills'], …)`,
 * never through the top-level `inject`: `skills` is an optional host service,
 * and requiring it at the top level would stop the whole plugin from
 * activating when the service is absent.
 *
 * The body of the skill is a `SKILL.md` shipped by a later card. Until then
 * the provider **degrades**: it warns once and contributes no candidate at
 * all. A missing skill body must never keep this plugin from activating.
 *
 * @module dsh-flowboard/src/lib/skill
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** The provider name. `runtime` is reserved by the host skill registry. */
export const SKILL_PROVIDER_NAME = 'flowboard'

/** The kebab-case name of the one skill this provider contributes. */
export const SKILL_NAME = 'flowboard-config'

/**
 * The standard precedence rank of packaged skill providers.
 *
 * The host exports this as `BUNDLED_SKILL_RANK` from its skill package; core
 * cannot import that package (zero dependencies), so the constant is written
 * here with its documented value.
 */
export const BUNDLED_SKILL_RANK = 600

/** The model-facing description of the skill, also used as the catalog description. */
export const SKILL_DESCRIPTION =
  'Configure dsh-flowboard through conversation: connect a detection source, create a ' +
  'workflow, and inspect running flows and events with the flowboard_config tool. ' +
  'Use when the user asks to configure flows, add a source, or create a workflow.'

/** The invocation policy: available to the model and to explicit user commands. */
const INVOCATION = Object.freeze({ modelInvocable: true, userInvocable: true })

/** The package root, resolved from this module's own location. */
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** The absolute path of the skill body shipped by the skill-content card. */
export const SKILL_BODY_PATH = path.join(PACKAGE_ROOT, 'skills', SKILL_NAME, 'SKILL.md')

/** The resource base of every candidate this provider contributes. */
export const SKILL_RESOURCE_BASE = Object.freeze({
  kind: 'directory',
  path: path.join(PACKAGE_ROOT, 'skills', SKILL_NAME),
})

/**
 * Report a warning once without letting a broken logger fail activation.
 *
 * @param {unknown} logger - the plugin logger
 * @param {string} message - the warning
 * @returns {void}
 */
function warn(logger, message) {
  try {
    if (logger !== null && typeof logger === 'object' && typeof logger.warn === 'function') {
      logger.warn(`[flowboard] ${message}`)
    } else if (typeof logger === 'function') {
      const named = logger('flowboard')
      if (named !== null && typeof named === 'object' && typeof named.warn === 'function') {
        named.warn(message)
      }
    }
  } catch {
    // A logger that throws must not become a reason the plugin failed.
  }
}

/**
 * Read the skill body and answer the shape the host registry validates.
 *
 * The frontmatter of `SKILL.md` is the documentation contract of the skill
 * content card; this provider reads the whole file as the body and uses the
 * fixed name, description, provider, invocation and rank. Only the fields
 * the registry requires are set — no extra metadata can drift.
 *
 * @returns {Promise<object | null>} the candidate and body, or null when the body is missing
 */
export async function readSkillBody() {
  let content
  try {
    content = await readFile(SKILL_BODY_PATH, 'utf8')
  } catch {
    return null
  }
  if (typeof content !== 'string' || content.trim() === '') return null
  const candidate = {
    name: SKILL_NAME,
    description: SKILL_DESCRIPTION,
    invocation: INVOCATION,
    provider: SKILL_PROVIDER_NAME,
    source: 'bundled',
    resourceBase: SKILL_RESOURCE_BASE,
    rank: BUNDLED_SKILL_RANK,
    locator: SKILL_BODY_PATH,
  }
  const definition = {
    name: SKILL_NAME,
    description: SKILL_DESCRIPTION,
    invocation: INVOCATION,
    provider: SKILL_PROVIDER_NAME,
    source: 'bundled',
    resourceBase: SKILL_RESOURCE_BASE,
    content,
  }
  return { candidate, definition }
}

/**
 * Build the hand-written provider.
 *
 * `list()` is a Promise of candidates; `get()` is a Promise of the loaded
 * definition. When `SKILL.md` is absent, `list()` answers an empty catalog
 * and the plugin stays active.
 *
 * @param {object} [options] - the provider options
 * @param {unknown} [options.logger] - the logger used for the one-time warning
 * @param {() => Promise<object | null>} [options.load] - the body loader, replaced in tests
 * @returns {{ name: string, list: () => Promise<object[]>, get: (candidate: object) => Promise<object> }} the provider
 */
export function createSkillProvider(options = {}) {
  const load = typeof options.load === 'function' ? options.load : readSkillBody
  let warned = false
  let cached = null

  /**
   * Read the body once per registration lifetime.
   *
   * @returns {Promise<object | null>} the loaded skill, or null
   */
  async function current() {
    if (cached !== null) return cached
    const loaded = await load()
    if (loaded === null) {
      if (!warned) {
        warned = true
        warn(options.logger, `the ${SKILL_NAME} skill body is missing; the skill is omitted from the catalog`)
      }
      return null
    }
    cached = loaded
    return loaded
  }

  return {
    name: SKILL_PROVIDER_NAME,
    async list() {
      const loaded = await current()
      return loaded === null ? [] : [loaded.candidate]
    },
    async get(_candidate) {
      const loaded = await current()
      if (loaded === null) throw new Error(`the ${SKILL_NAME} skill body is missing`)
      return loaded.definition
    },
  }
}

/**
 * Register the skill provider if the host offers the `skills` service.
 *
 * The injection is a runtime `ctx.inject`, so an absent service simply never
 * invokes the callback. Registering the provider is a Cordis effect; the
 * returned disposer (or the effect itself) withdraws it when the plugin
 * unloads.
 *
 * @param {object} ctx - the plugin context
 * @param {object} [options] - provider options (logger, body loader)
 * @returns {void}
 */
export function registerSkillProvider(ctx, options = {}) {
  if (typeof ctx?.inject !== 'function') return
  try {
    ctx.inject(['skills'], (injected) => {
      if (typeof injected?.skills?.registerProvider !== 'function') return
      return injected.skills.registerProvider(() => createSkillProvider({ ...options, logger: options.logger ?? ctx?.logger }))
    })
  } catch (error) {
    warn(options.logger ?? ctx?.logger, `the ${SKILL_NAME} skill provider could not be registered: ${error instanceof Error ? error.message : String(error)}`)
  }
}
