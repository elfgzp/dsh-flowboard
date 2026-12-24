/**
 * Registration of the two built-in user source kinds.
 *
 * The field table, normalizer, signature, and probe of each kind still live
 * in its adapter — this module only registers them with the shared registry
 * so the core never has a parallel list of kinds.
 *
 * @module dsh-flowboard/builtin-kinds
 */

import {
  FS_WATCH_DEFINITION_FIELDS,
  FS_WATCH_DERIVED_FIELDS,
  FS_WATCH_SOURCE_KIND,
  normalizeFsWatchDefinition,
  probeFsWatch,
  watcherSignature,
} from './fs-watch.js'
import {
  DEFAULT_INTERVAL_MS,
  HTTP_POLL_DEFINITION_FIELDS,
  HTTP_POLL_SOURCE_KIND,
  MIN_INTERVAL_MS,
  createHttpPollSource,
  normalizeHttpPollDefinition,
  probeHttpPoll,
} from './http-poll.js'
import { pollSignature } from './scheduler.js'
import { BUILTIN_KINDS, builtinKindSpec, sourceKindRegistry } from './source-kinds.js'

/**
 * Register every built-in kind once.
 *
 * @returns {void}
 */
export function registerBuiltinSourceKinds() {
  for (const kind of BUILTIN_KINDS) {
    if (!sourceKindRegistry.has(kind)) sourceKindRegistry.register(builtinKindSpec(kind))
  }
  if (!sourceKindRegistry.has(HTTP_POLL_SOURCE_KIND)) {
    sourceKindRegistry.register({
      kind: HTTP_POLL_SOURCE_KIND,
      mode: 'poll',
      fields: HTTP_POLL_DEFINITION_FIELDS,
      derivedFields: [],
      normalize: (def) => normalizeHttpPollDefinition(def),
      signature: (def) => pollSignature(def),
      createPoller: (def, deps) =>
        createHttpPollSource(def, { fetchImpl: deps?.fetchImpl, env: deps?.env, now: deps?.now }),
      probe: (def, deps) => probeHttpPoll(def, deps),
      clientFields: [
        { name: 'url', type: 'text' },
        { name: 'method', type: 'select', options: ['GET', 'POST'] },
        { name: 'tokenEnv', type: 'env' },
        { name: 'intervalMs', type: 'number', min: MIN_INTERVAL_MS, default: DEFAULT_INTERVAL_MS },
        { name: 'path', type: 'text' },
        { name: 'subjectKind', type: 'text' },
        { name: 'workspacePath', type: 'text' },
      ],
      label: { zh: 'HTTP 轮询', en: 'HTTP poll' },
      idPrefix: 'poll',
    })
  }
  if (!sourceKindRegistry.has(FS_WATCH_SOURCE_KIND)) {
    sourceKindRegistry.register({
      kind: FS_WATCH_SOURCE_KIND,
      mode: 'watch',
      fields: FS_WATCH_DEFINITION_FIELDS,
      derivedFields: FS_WATCH_DERIVED_FIELDS,
      normalize: (def, ctx) => normalizeFsWatchDefinition(def, ctx),
      signature: (def) => watcherSignature(def),
      watch: (def) => def,
      probe: (def, deps) => probeFsWatch(def, deps),
      clientFields: [
        { name: 'watch', type: 'text' },
        { name: 'filter', type: 'text' },
        { name: 'workspacePath', type: 'text' },
        { name: 'debounceMs', type: 'number' },
        { name: 'maxWaitMs', type: 'number' },
      ],
      label: { zh: '目录监视', en: 'Directory watch' },
      idPrefix: 'fs',
    })
  }
}

registerBuiltinSourceKinds()
