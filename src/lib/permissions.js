import { createHash } from 'node:crypto'

// "owner-choice" is a Flowboard instruction, never a DSH preset. Only a
// separately authorized, newly opened flow can use the Host's default.
export const OWNER_CHOICE = 'owner-choice'

export function hostDefault(ctx) {
  try {
    const service = ctx?.permissionPresets
    const name = service?.defaultPreset
    if (typeof name !== 'string' || !name || name.trim() !== name ||
        ['auto', 'custom', OWNER_CHOICE].includes(name)) return null
    const { sandbox, approval } = service.resolve(name)
    if (![sandbox, approval].every(value => typeof value === 'string' && value.trim())) return null
    return { name, sandbox, approval }
  } catch {
    return null
  }
}

export function matchesDefault(current, choice) {
  return !!current && current.name === choice?.name &&
    current.sandbox === choice.sandbox && current.approval === choice.approval
}

// Only a scheduler-owned definition supplies the identity and target.
// Keep the endpoint out of the ledger. A changed or removed profile rule
// invalidates that authorization before a later step or retry can reuse it.
function rulePin(rules, flow) {
  if (!Array.isArray(rules)) return null
  const rows = rules.filter(row => row?.id === flow.source)
  if (rows.length !== 1) return null
  const { id, kind, target, workflow, workspacePath } = rows[0]
  if (!['http-poll', 'fs-watch'].includes(kind) || typeof target !== 'string' || !target ||
      workflow !== flow.workflow || workspacePath !== flow.workspacePath) return null
  return createHash('sha256').update(JSON.stringify([id, kind, target, workflow, workspacePath])).digest('hex')
}

export function permissionForFlow(ctx, rules, event, admission) {
  if (event.permissionPreset) return null
  const { hostPermission, scheduled } = admission
  if (hostPermission && event.source === 'manual' && event.kind === 'manual') {
    return matchesDefault(hostDefault(ctx), hostPermission) ? { ...hostPermission } : null
  }
  if (!scheduled || scheduled.id !== event.source || scheduled.permissionPreset ||
      scheduled.workspacePath !== event.workspacePath || scheduled.workflow !== event.workflow) return null
  const pin = rulePin(rules, event)
  if (!pin) return null
  const rule = rules.find(row => row?.id === scheduled.id)
  const target = scheduled.kind === 'http-poll' ? scheduled.url : scheduled.watch
  if (rule.kind !== scheduled.kind || rule.target !== target) return null
  const current = hostDefault(ctx)
  return current ? { ...current, rulePin: pin } : null
}

export function stepPermission(ctx, rules, flow, preset, path, fallback) {
  if (flow.permissionPreset === 'read-only') return fallback
  if (preset !== OWNER_CHOICE) return preset ?? flow.permissionPreset ?? fallback
  const choice = flow.hostPermission
  if (!choice || path !== flow.workspacePath || flow.permissionPreset ||
      (choice.rulePin ? choice.rulePin !== rulePin(rules, flow) : flow.source !== 'manual')) return fallback
  return matchesDefault(hostDefault(ctx), choice) ? choice.name : fallback
}

// A provider name is not authentication. Accept exactly one copy of a
// delivery emitted by our own executor, including its actual prompt and path.
// The runtime snapshots JSON before invoking rules, so identity won't work.
export function bindDeliveries(runtime) {
  const pending = new Map()
  return {
    dispatch(delivery) {
      const id = delivery.deliveryId
      const timer = setTimeout(() => pending.delete(id), 30000)
      timer.unref?.()
      pending.set(id, { timer, bytes: JSON.stringify(delivery) })
      try {
        return runtime.dispatch(delivery)
      } catch (error) {
        clearTimeout(timer)
        pending.delete(id)
        throw error
      }
    },
    consume(delivery) {
      const item = pending.get(delivery?.deliveryId)
      if (!item || item.bytes !== JSON.stringify(delivery)) return false
      clearTimeout(item.timer)
      pending.delete(delivery.deliveryId)
      return true
    },
    close() {
      for (const item of pending.values()) clearTimeout(item.timer)
      pending.clear()
    },
  }
}
