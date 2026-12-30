/** Read-only flow state for trusted, in-process consumers of flowboardSources. */
import { isDeepStrictEqual } from 'node:util'
import { ERROR_CAUSES, FLOW_STATUSES } from './executor.js'
import { openStore } from './store.js'

// Keep only native flow IDs and closed codes. In particular, neither an event's
// subject nor a step name is safe to publish: either can contain arbitrary text.
function project(flows) {
  const rows = []
  for (const id of Object.keys(flows).sort()) {
    const flow = flows[id]
    if (!/^fb-[0-9a-f]{16}$/.test(id) || flow?.id !== id || !FLOW_STATUSES.includes(flow.status)) continue
    rows.push(Object.freeze({
      id,
      status: flow.status,
      round: Number.isSafeInteger(flow.round) && flow.round > 0 ? flow.round : null,
      updatedAt: Number.isSafeInteger(flow.updatedAt) && flow.updatedAt >= 0 ? flow.updatedAt : null,
      errorCause: ERROR_CAUSES.includes(flow.errorCause) ? flow.errorCause : null,
    }))
  }
  return Object.freeze(rows)
}

/** Hold the last committed projection, never a reference to a mutable row. */
export function openObservedStore(paths) {
  const listeners = new Set()
  let disposed = false
  const store = openStore(paths, {
    prepareCommit(flows) {
      if (disposed) return
      const rows = project(flows)
      if (isDeepStrictEqual(rows, summary.flows)) return
      return () => {
        const revision = summary.revision + 1
        summary = Object.freeze({ revision, flows: rows })
        const notice = Object.freeze({ revision })
        for (const entry of listeners) {
          // Ignore both synchronous throws and rejected promises. Slow consumers
          // can reconcile at the newest revision without stalling ledger writes.
          void Promise.resolve().then(() => {
            if (listeners.has(entry)) return entry(notice)
          }).catch(() => {})
        }
      }
    },
  })
  let summary = Object.freeze({ revision: 0, flows: project(store.state.flows) })
  return {
    store,
    getStateSummary: () => summary,
    subscribeState(listener) {
      if (typeof listener !== 'function') throw new TypeError('Expected a state listener')
      if (disposed) throw new Error('Flowboard state is closed')
      const entry = notice => listener(notice)
      listeners.add(entry)
      return () => { listeners.delete(entry) }
    },
    dispose() {
      disposed = true
      listeners.clear()
    },
  }
}
