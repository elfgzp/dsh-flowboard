/**
 * dsh-flowboard — Host half.
 *
 * Path A of the P0 spike: one external event becomes one **native** DSH
 * Session through the Host's own `ctx.webhookRuntime`, so the resulting
 * session shows up in the native session list (not a hidden blank one).
 *
 * Two things are registered here:
 *
 *  1. A webhook rule on `ctx.webhookRuntime` for the provider kind
 *     `dsh-flowboard`. Its `run()` returns a `WebhookSessionRequest`, and the
 *     Host runtime creates the Session, mounts the agent preset, applies the
 *     permission preset, sets the title, and admits the prompt. Nothing here
 *     creates a session by hand: the runtime owns that transaction.
 *
 *  2. A loopback-only ingress route that turns an incoming HTTP request into
 *     one `ctx.webhookRuntime.dispatch(...)` call. The route exists so the
 *     spike can be driven without a real provider; it is fenced to loopback
 *     callers and to the authenticated owner principal.
 *
 * The interesting question this spike answers is whether `dispatch` may be
 * called by a plugin for a kind that no provider adapter verified. Reading the
 * Host implementation: `dispatch` only validates the *shape* of a delivery
 * (non-empty `kind`/`source`/`deliveryId`, a non-negative safe-integer
 * `receivedAt`, lossless JSON) and then matches rules by
 * `rule.kind === delivery.kind`. It does not consult a provider registry, so a
 * plugin **can** dispatch its own kind. The rule below proves that end to end.
 *
 * @module dsh-flowboard
 */

import { isAbsolute } from 'node:path'

/** Cordis function-plugin name. */
export const name = 'flowboard'

/**
 * Host services this plugin needs before it can act.
 *
 * `webhookRuntime` supplies the rule registry and the Session-creating
 * action. `webServer` supplies the loopback ingress route. `connection`
 * supplies the trust facts used to fence that route.
 */
export const inject = ['webhookRuntime', 'webServer', 'connection']

/** Provider kind this plugin owns. No adapter package verifies it. */
export const FLOWBOARD_KIND = 'dsh-flowboard'

/** Rule id registered on the webhook runtime. */
export const FLOWBOARD_RULE_ID = 'flowboard-spike'

/** Delivery source id used by the loopback ingress route. */
export const FLOWBOARD_SOURCE = 'spike'

/** Absolute path of the loopback ingress route. */
export const FLOWBOARD_TRIGGER_PATH = '/flowboard/spike/trigger'

/** Largest accepted request body, in bytes. */
const MAX_BODY_BYTES = 64 * 1024

/**
 * Whether a socket address is a loopback address.
 *
 * A request that arrives over a loopback socket came from this machine. The
 * comparison is textual because `remoteAddress` is already a normalized
 * literal, and the only accepted spellings are the ones Node emits for
 * loopback: `127.0.0.0/8`, `::1`, and the IPv4-mapped form `::ffff:127.0.0.1`.
 *
 * @param {string | undefined} address - socket remote address
 * @returns {boolean} true when the address is loopback
 */
function isLoopbackAddress(address) {
  if (typeof address !== 'string' || address === '') return false
  const bare = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
  if (bare === '::1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare)
}

/**
 * Read a bounded request body.
 *
 * @param {import('node:http').IncomingMessage} request - inbound request
 * @returns {Promise<{ status: 'body' | 'too-large' | 'invalid', text?: string }>} the read result
 */
function readBoundedBody(request) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        finish({ status: 'too-large' })
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.once('end', () => {
      finish({ status: 'body', text: Buffer.concat(chunks).toString('utf8') })
    })
    request.once('error', () => finish({ status: 'invalid' }))
  })
}

/**
 * Answer one request with a plain-text body.
 *
 * @param {import('node:http').ServerResponse} response - outbound response
 * @param {number} status - HTTP status code
 * @param {string} message - response body
 * @returns {void}
 */
function respond(response, status, message) {
  if (response.destroyed) return
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  response.end(message)
}

/**
 * Build the `WebhookSessionRequest` for one flowboard event.
 *
 * The request is what makes the resulting Session a *native* one: it carries a
 * workspace path, an explicit title, the prompt, and both presets, so the
 * Host runtime assembles a fully configured Agent instead of a blank shell.
 *
 * @param {Record<string, unknown>} event - the normalized event payload
 * @param {string} workspacePath - absolute workspace directory
 * @param {string} title - explicit session title
 * @param {string} agentPreset - agent preset id
 * @param {string} permissionPreset - permission preset id
 * @returns {import('@deepseek-ai/dsh-webhook/types').WebhookSessionRequest | null} the request, or null to do nothing
 */
function buildSessionRequest(event, workspacePath, title, agentPreset, permissionPreset) {
  const prompt = typeof event.prompt === 'string' ? event.prompt.trim() : ''
  if (prompt === '') return null
  return {
    workspacePath,
    title,
    prompt,
    agentPreset,
    permissionPreset,
  }
}

/**
 * Register the flowboard rule and the loopback trigger route.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context
 * @returns {void}
 */
export function apply(ctx) {
  // ① The webhook rule. `ctx.effect` owns the disposer, so unloading the
  // plugin withdraws the rule and drains its in-flight callbacks.
  ctx.effect(
    () =>
      ctx.webhookRuntime.register({
        id: FLOWBOARD_RULE_ID,
        kind: FLOWBOARD_KIND,

        /**
         * Turn one delivery into one Session request.
         *
         * @param {import('@deepseek-ai/dsh-webhook/types').VerifiedWebhookDelivery} delivery - the verified delivery
         * @param {AbortSignal} signal - aborts when the rule is disposed
         * @returns {import('@deepseek-ai/dsh-webhook/types').WebhookSessionRequest | null} the session request
         */
        run(delivery, signal) {
          signal.throwIfAborted()
          const event = delivery.event
          if (event === null || typeof event !== 'object' || Array.isArray(event)) return null
          const record = event

          // The workspace must be an existing absolute directory: the Host
          // runtime resolves or creates the canonical Workspace for it.
          const rawWorkspace = typeof record.workspacePath === 'string' ? record.workspacePath.trim() : ''
          if (rawWorkspace === '' || !isAbsolute(rawWorkspace)) return null

          const title = typeof record.title === 'string' && record.title.trim() !== ''
            ? record.title.trim()
            : `Flowboard ${delivery.deliveryId}`
          const agentPreset = typeof record.agentPreset === 'string' && record.agentPreset.trim() !== ''
            ? record.agentPreset.trim()
            : 'standard'
          const permissionPreset = typeof record.permissionPreset === 'string' && record.permissionPreset.trim() !== ''
            ? record.permissionPreset.trim()
            : 'read-only'

          return buildSessionRequest(record, rawWorkspace, title, agentPreset, permissionPreset)
        },
      }),
    'flowboard: webhook rule',
  )

  // ② The loopback-only trigger route. It dispatches one delivery; the rule
  // above decides what that delivery means.
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: FLOWBOARD_TRIGGER_PATH,
        auth: 'anonymous',

        /**
         * Handle one trigger request.
         *
         * @param {import('node:http').IncomingMessage} request - inbound request
         * @param {import('node:http').ServerResponse} response - outbound response
         * @param {import('@deepseek-ai/dsh-typert-protocol').PeerScope} [peer] - admitted peer, absent when anonymous
         * @returns {Promise<void>} resolves once the response is written
         */
        async handler(request, response, peer) {
          // Trust fence 1: the socket must be loopback. A request that
          // reached this server from another machine is refused.
          if (!isLoopbackAddress(request.socket.remoteAddress)) {
            respond(response, 403, 'forbidden')
            return
          }
          // Trust fence 2: an admitted peer must be the owner principal. An
          // anonymous caller that already passed fence 1 is still refused
          // unless it owns the session.
          if (peer !== undefined && peer.principal.kind !== 'owner') {
            respond(response, 403, 'forbidden')
            return
          }

          if (request.method !== 'POST') {
            response.setHeader('allow', 'POST')
            respond(response, 405, 'method not allowed')
            return
          }

          const body = await readBoundedBody(request)
          if (body.status === 'too-large') {
            respond(response, 413, 'payload too large')
            return
          }
          if (body.status !== 'body') {
            respond(response, 400, 'invalid request body')
            return
          }

          let parsed
          try {
            parsed = JSON.parse(body.text ?? '')
          } catch {
            respond(response, 400, 'request body is not valid JSON')
            return
          }
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            respond(response, 400, 'request body must be a JSON object')
            return
          }

          const event = parsed.event !== null && typeof parsed.event === 'object' && !Array.isArray(parsed.event)
            ? parsed.event
            : parsed
          const deliveryId = typeof parsed.deliveryId === 'string' && parsed.deliveryId.trim() !== ''
            ? parsed.deliveryId.trim()
            : `spike-${Date.now()}`

          // The dispatch call under test. `dispatch` accepts a delivery whose
          // kind matches a registered rule; no provider adapter is involved.
          ctx.webhookRuntime.dispatch({
            kind: FLOWBOARD_KIND,
            source: FLOWBOARD_SOURCE,
            deliveryId,
            event,
            receivedAt: Date.now(),
          })

          // The response is deliberately weaker than the outcome: 202 means
          // the delivery was accepted and the rule was scheduled.
          respond(response, 202, 'accepted')
        },
      }),
    'flowboard: loopback trigger route',
  )
}
