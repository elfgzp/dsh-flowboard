// Public adapter helpers. The adapter owns device trust, transport, readiness
// checks, and the decision to request a review. No input string is a command.
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const record = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const text = x => typeof x === 'string' && x.length > 0 && x.trim() === x && !x.includes('\0')
const slug = x => text(x) && /^[a-z][a-z0-9-]*$/.test(x)
const fields = ['id','kind','enabled','label','intervalMs']

/** Return one registered id, or null. A label is a routing hint only. */
export function resolveTarget(description, labels) {
  if (typeof description !== 'string' || !record(labels)) return null
  // Only bracketed names opt in to Han text. Keep each name whole so
  // that e.g. [工位A] cannot also select a worker called A.
  const tokens = new Set()
  const rest = description.toLowerCase().replace(
    /\[([a-z0-9一-鿿_-]+)\]|【([a-z0-9一-鿿_-]+)】/g,
    (_, square, wide) => { tokens.add(square ?? wide); return ' ' },
  )
  for (const token of rest.match(/[a-z0-9_-]+/g) ?? []) tokens.add(token)
  const ids = Object.keys(labels).filter(id => text(labels[id]) && tokens.has(labels[id].toLowerCase()))
  return ids.length === 1 ? ids[0] : null
}

/** Only applied receipts in the current round are evidence. */
export function reviewProgress(state, flow, step) {
  if (!text(flow?.id) || !Number.isSafeInteger(flow.round) || !text(step)) throw Error('Invalid review step')
  const matches = x => x?.flowId === flow.id && x.round === flow.round && x.step === step
  const receipt = Object.values(state.receipts ?? {}).filter(x => matches(x) && x.applied === true)
    .sort((a,b) => b.ts - a.ts)[0]
  const run = Object.values(state.pendingRuns ?? {}).filter(matches).sort((a,b) => b.startedAt - a.startedAt)[0]
  return {receipt, run, sessionId:receipt?.sessionId || run?.sessionId}
}

/**
 * A fixed read-only review following an adapter's device dispatch.
 * Pick a unique request id per kind, including across sources of that kind.
 * Pass a trusted, isolated workspace, never a path received over the wire.
 */
export function createDispatchWorkflow({kind, workflow, prompt, title, label}) {
  if (!slug(kind) || !slug(workflow) || !text(prompt) || typeof title !== 'string' ||
      !title.trim() || !text(label?.zh) || !text(label.en)) throw Error('Invalid dispatch definition')
  const labels = {zh:label.zh, en:label.en}
  const subject = kind + '-review'
  function key(id) {
    if (!text(id) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(id)) throw Error('Invalid request id')
    return kind + ':review:' + id
  }
  function event({requestId, sourceId, workspacePath, model}) {
    const dedupeKey = key(requestId)
    if (!text(sourceId) || !text(workspacePath) || !isAbsolute(workspacePath)) throw Error('Invalid review context')
    const result = {kind, source:sourceId, deliveryId:dedupeKey, dedupeKey,
      subject:{kind:subject, id:requestId}, workflow, workspacePath,
      permissionPreset:'read-only', agentPreset:'standard', title:title + requestId, prompt}
    if (model != null) {
      if (!record(model) || !text(model.provider) || !text(model.model) ||
          Object.keys(model).some(k => !['provider','model','reasoningEffort','maxTokens'].includes(k)) ||
          (model.reasoningEffort !== undefined && !text(model.reasoningEffort)) ||
          (model.maxTokens !== undefined && (!Number.isSafeInteger(model.maxTokens) || model.maxTokens < 1))) {
        throw Error('Invalid model selection')
      }
      result.model = {...model}
    }
    return result
  }
  function find(state, requestId) {
    const id = key(requestId)
    if (!record(state?.flows)) throw Error('Missing flow ledger')
    const hits = Object.values(state.flows).filter(x => x?.dedupeKey === id ||
      (x?.subject?.kind === subject && x.subject.id === requestId))
    if (hits.length > 1) throw Error('Ambiguous review')
    return hits[0] ?? null
  }
  function normalize(raw) {
    if (!record(raw) || raw.kind !== kind || !text(raw.id) ||
        (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') ||
        Object.keys(raw).some(k => !fields.includes(k))) throw Error('Invalid source')
    const intervalMs = raw.intervalMs ?? 60000
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 5000 || intervalMs > 86400000) throw Error('Invalid interval')
    return {...raw,intervalMs}
  }
  function validate(rows, sourceId) {
    if (!Array.isArray(rows)) throw Error('Invalid event batch')
    const batch = new Map()
    for (const row of rows) {
      const item = event({requestId:row?.subject?.id, workspacePath:row?.workspacePath, model:row?.model, sourceId})
      if (!isDeepStrictEqual(row,item) || (batch.has(item.dedupeKey) &&
          !isDeepStrictEqual(batch.get(item.dedupeKey),item))) throw Error('Conflicting review payload')
      batch.set(item.dedupeKey,item)
    }
    return [...batch.values()]
  }
  function source({probe,dispatch}) {
    if (typeof probe !== 'function' || typeof dispatch !== 'function') throw Error('Missing source callbacks')
    let busy = false
    return {
      kind, mode:'poll', fields:[...fields], normalize, idPrefix:kind, label:{...labels},
      signature:def => String(def.intervalMs),
      clientFields:[{name:'intervalMs',type:'number',min:5000,default:60000,
        label:{zh:'轮询间隔（毫秒）',en:'Poll interval (ms)'}}],
      async probe() {
        try {
          const info = await probe()
          if (!record(info) || info.ok === false) throw Error()
          return {ok:true,status:200,total:info.total ?? 0,matched:info.matched ?? 0,preview:info.preview ?? []}
        } catch {
          return {ok:false,status:null,preview:[],error:{code:'probe_failed',message:'Snapshot unavailable'}}
        }
      },
      createPoller({error,...config}) {
        if (error || config.enabled === false) throw Error('Inactive source')
        const def = normalize(config)
        return {id:def.id,kind,def,async pollOnce({previousValues = {}} = {}) {
          const failure = {ok:false,events:[],values:previousValues,errorType:'dispatch_failed',lastError:'Dispatch unavailable'}
          if (busy) return {...failure,errorType:'busy'}
          busy = true
          try {
            const result = await dispatch({sourceId:def.id,previousValues:structuredClone(previousValues ?? {})})
            if (result?.ok === false || !record(result?.values)) return failure
            const events = validate(result.events ?? [],def.id)
            return {ok:true,events,values:result.values,total:result.total ?? 0,matched:result.matched ?? events.length}
          } catch {
            return failure
          } finally {
            busy = false
          }
        }}
      }
    }
  }
  return {event,find,source}
}
