/**
 * Run-token binding helpers.
 *
 * A *run token* is the opaque string the core mints for one step execution
 * (`fb-<16 hex>`). The core writes it into `pendingRuns[token]` and appends the
 * marker line `flowboard-run: <token>` to the tail of that step's prompt.
 *
 * This module owns exactly one job: turning a *user-authored* message stream
 * into the run token it carries. It never looks at model-authored output, and
 * it never guesses a binding from prose. Every function here is pure: no I/O,
 * no clock, no ambient state.
 *
 * @module dsh-flowboard/src/lib/bindings
 */

/**
 * The marker the step prompt carries.
 *
 * Matches `flowboard-run:` (also `flowboard-run：` and `flowboard-run `)
 * followed by the token. The token charset is lowercase alphanumerics and
 * dashes, length 8..64.
 */
export const RUN_TOKEN_PATTERN = /flowboard-run[：:\s]*([a-z0-9-]{8,64})/i

/**
 * Extract the plain text of one message.
 *
 * Only `text` blocks contribute. Every other block kind (images, files,
 * tool-call payloads, reasoning) is skipped without being interpreted.
 *
 * @param {unknown} content - the `content` array of a message
 * @returns {string} the concatenated text of the message, `''` when there is none
 */
export function extractText(content) {
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'text') continue
    if (typeof block.text !== 'string') continue
    text += block.text
  }
  return text
}

/**
 * Read the run token out of a derived message list.
 *
 * Only user-authored messages are scanned: a token is an instruction the core
 * wrote into the step prompt, so it is read from the prompt side of the
 * conversation and from nowhere else. Model-authored messages are never
 * inspected for a token.
 *
 * When several markers are present, the first one in message order wins.
 *
 * @param {unknown} messages - the `Message[]` returned by `deriveMessages()`
 * @returns {string | null} the run token, or `null` when the prompt carries none
 */
export function parseRunToken(messages) {
  if (!Array.isArray(messages)) return null
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    if (message.role !== 'user') continue
    const text = extractText(message.content)
    if (text === '') continue
    const matched = RUN_TOKEN_PATTERN.exec(text)
    if (matched !== null) return matched[1]
  }
  return null
}

/**
 * Resolve the session id an event belongs to.
 *
 * The `session/event` feed delivers the session as its first argument; the
 * event payload itself carries no session identity. A caller that knows the
 * session passes it explicitly; otherwise the id is read from the event when
 * the host attached one.
 *
 * @param {unknown} event - the delivered session event
 * @param {unknown} sessionId - the owning session id, when the caller has it
 * @returns {string | null} the session id, or `null` when it cannot be resolved
 */
function resolveSessionId(event, sessionId) {
  if (typeof sessionId === 'string' && sessionId !== '') return sessionId
  if (event !== null && typeof event === 'object') {
    const direct = event.sessionId
    if (typeof direct === 'string' && direct !== '') return direct
    const data = event.data
    if (data !== null && typeof data === 'object') {
      const nested = data.sessionId
      if (typeof nested === 'string' && nested !== '') return nested
    }
  }
  return null
}

/**
 * Bind a run token to its session from one `session/event` delivery.
 *
 * This is the *early binding* path: it runs when the step prompt is admitted,
 * which is usually before the model calls the receipt tool. It is best-effort
 * by design — the tool binds the token itself on its first successful call, so
 * correctness never depends on this listener having run.
 *
 * The function refuses to do anything when `pendingRuns` is empty: with no
 * pending run there is nothing to bind, and the scan is skipped entirely.
 *
 * A token already bound to a different session is left alone. The tool's own
 * cross-session fence decides that case, and it must not be pre-empted here.
 *
 * @param {unknown} event - one `session/event` delivery
 * @param {unknown} pendingRuns - the live `pendingRuns` map
 * @param {unknown} [sessionId] - the owning session id, when the caller has it
 * @returns {{ token: string, sessionId: string | null } | null} the binding, or `null` when there is nothing to bind
 */
export function bindFromSessionEvent(event, pendingRuns, sessionId) {
  if (event === null || typeof event !== 'object') return null
  if (event.type !== 'user/message') return null
  if (pendingRuns === null || typeof pendingRuns !== 'object') return null

  const runs = pendingRuns
  let pendingCount = 0
  for (const _key of Object.keys(runs)) {
    pendingCount += 1
    if (pendingCount > 1) break
  }
  if (pendingCount === 0) return null

  const data = event.data
  const token = parseRunToken([
    {
      role: 'user',
      content: data !== null && typeof data === 'object' ? data.content : undefined,
    },
  ])
  if (token === null) return null

  const pending = runs[token]
  if (pending === null || typeof pending !== 'object') return null

  const owner = resolveSessionId(event, sessionId)
  if (typeof pending.sessionId !== 'string' && owner !== null) {
    pending.sessionId = owner
  }
  return { token, sessionId: typeof pending.sessionId === 'string' ? pending.sessionId : owner }
}
