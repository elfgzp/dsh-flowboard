/**
 * Public SDK of dsh-flowboard for third-party source adapters.
 *
 * Everything exported here is part of the stable extension surface: pure
 * standard-library code, no runtime dependencies, and no platform-specific
 * knowledge. An adapter imports `dsh-flowboard/sdk` and never reaches into
 * core internals.
 *
 * @module dsh-flowboard/sdk
 */

export {
  BUILTIN_KINDS,
  builtinKindSpec,
  createSourceKindRegistry,
  normalizeDetectionEvent,
  sourceKindRegistry,
} from './source-kinds.js'

export {
  EventValidationError,
  normalizeEvent,
  resolveDedupeKey,
  resolveSubjectKey,
  shouldMerge,
  tryNormalizeEvent,
} from './sources.js'

export {
  backoffDelay,
  evaluateCondition,
  redactSecretKeys,
} from './http-poll.js'

export { redactSecrets } from './sources.js'

export { getByPath, hasPath, interpolate, interpolateValue, isValidPath, parsePath } from './jsonpath.js'
