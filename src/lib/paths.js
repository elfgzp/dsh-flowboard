/**
 * dsh-flowboard — path layer.
 *
 * Everything this plugin persists lives under the DeepSeek Harness home, in
 * one of the home categories the harness defines:
 *
 * | Artifact | Path | Category | Loss means |
 * | --- | --- | --- | --- |
 * | Durable ledger | `$DSH_HOME/data/flowboard/state.json` | `data` | the running Flows are lost |
 * | Audit trail | `$DSH_HOME/state/flowboard/audit.jsonl` | `state` | only the history is lost |
 * | User flow overrides | `$DSH_HOME/config/flowboard/user-flows/` | `config` | the user's overrides are lost |
 * | User-authored flows | `$DSH_HOME/config/flowboard/flows/` | `config` | the user's own flows are lost |
 * | System flow definitions | `<package>/flows/` | — (shipped, read-only) | the deployment is replaced |
 *
 * The split follows the harness rule that a record whose loss loses user work
 * belongs to `data`, a record whose loss only resets history belongs to
 * `state`, and a file a person edits by hand belongs to `config`. The system
 * flow directory is read-only and ships with the package, so it is resolved
 * from this module's own location rather than from the home.
 *
 * This module is pure: it computes paths and never creates a directory, never
 * reads a file, and never touches anything outside the Harness home.
 *
 * @module dsh-flowboard/paths
 */

import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Directory name this plugin owns inside each Harness home category. */
export const FLOWBOARD_DIR = 'flowboard'

/** File name of the durable ledger inside the `data` category. */
export const STATE_FILE_NAME = 'state.json'

/** File name of the append-only audit trail inside the `state` category. */
export const AUDIT_FILE_NAME = 'audit.jsonl'

/** Directory name of the user flow override directory inside the `config` category. */
export const USER_FLOWS_DIR_NAME = 'user-flows'

/** Directory name of the user-authored flow directory inside the `config` category. */
export const CUSTOM_FLOWS_DIR_NAME = 'flows'

/** Directory name of the system flow directory shipped inside the package. */
export const SYSTEM_FLOWS_DIR_NAME = 'flows'

/** Directory this module lives in (`<package>/src/lib`). */
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))

/** Root of the installed package (`<package>/src/lib` → `<package>`). */
export const PACKAGE_ROOT = path.resolve(MODULE_DIR, '..', '..')

/** Absolute path of the system flow directory shipped with the package. */
export const SYSTEM_FLOWS_DIR = path.join(PACKAGE_ROOT, SYSTEM_FLOWS_DIR_NAME)

/**
 * Expand a leading tilde against the operating-system home.
 *
 * Only the bare `~`, `~/`, and `~\` forms are expanded; every other spelling
 * is returned unchanged, which matches the harness home resolver.
 *
 * @param {string} value - path that may begin with a tilde
 * @returns {string} the expanded path, or the original value
 */
function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir(), value.slice(2))
  return value
}

/**
 * Read the Harness home path provided by the runtime, when there is one.
 *
 * The host provides `dshHomePath` as a service (see `dsh-app-boot`, which
 * registers the `dsh-home-paths` helper). The service resolves the configured
 * home, then `$DSH_HOME`, then `~/.dsh`, so reading it keeps this plugin in
 * step with the harness even when the home was configured explicitly.
 *
 * @param {import('@deepseek-ai/cordis').Context | undefined} ctx - plugin context, optional
 * @returns {string | undefined} the absolute Harness home, or undefined when the runtime provides none
 */
function providedHome(ctx) {
  const service = ctx?.get?.('dshHomePath')
  if (typeof service !== 'function') return undefined
  try {
    const home = service()
    if (typeof home !== 'string' || home.trim() === '') return undefined
    return path.resolve(home)
  } catch {
    // A service that throws must not take the plugin down; the fallback below
    // resolves the same home from the environment.
    return undefined
  }
}

/**
 * Resolve the Harness home this plugin writes under.
 *
 * Precedence: the runtime-provided `dshHomePath` service, then `$DSH_HOME`,
 * then `~/.dsh`. A blank `$DSH_HOME` counts as unset, so a stray empty
 * variable never redirects the plugin to the current working directory.
 *
 * @param {import('@deepseek-ai/cordis').Context | undefined} ctx - plugin context, optional
 * @returns {string} the absolute Harness home
 */
export function resolveDshHome(ctx) {
  const provided = providedHome(ctx)
  if (provided !== undefined) return provided
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return path.resolve(expandHome(fromEnv.trim()))
  }
  return path.join(homedir(), '.dsh')
}

/**
 * Resolve every path this plugin owns.
 *
 * The returned object is a pure description of locations; nothing is created
 * on disk. In particular the user flow directories are resolved but never
 * created: the path layer only reads them.
 *
 * @param {import('@deepseek-ai/cordis').Context | undefined} ctx - plugin context, optional
 * @returns {{
 *   dataDir: string,
 *   stateFile: string,
 *   auditFile: string,
 *   userFlowsDir: string,
 *   customFlowsDir: string,
 *   systemFlowsDir: string,
 * }} the resolved locations
 */
export function flowboardPaths(ctx) {
  const home = resolveDshHome(ctx)
  const dataDir = path.join(home, 'data', FLOWBOARD_DIR)
  return {
    /** Directory holding the durable ledger. */
    dataDir,
    /** The durable ledger itself. */
    stateFile: path.join(dataDir, STATE_FILE_NAME),
    /** The append-only audit trail. */
    auditFile: path.join(home, 'state', FLOWBOARD_DIR, AUDIT_FILE_NAME),
    /** The user's own flow override directory (read-only in P1-1). */
    userFlowsDir: path.join(home, 'config', FLOWBOARD_DIR, USER_FLOWS_DIR_NAME),
    /** The user's own complete flow definitions (never the shipped ones). */
    customFlowsDir: path.join(home, 'config', FLOWBOARD_DIR, CUSTOM_FLOWS_DIR_NAME),
    /** The system flow definitions shipped with the package. */
    systemFlowsDir: SYSTEM_FLOWS_DIR,
  }
}
