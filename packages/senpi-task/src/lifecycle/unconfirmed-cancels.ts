import { log } from "@oh-my-opencode/utils"

import { claimantAlive, reconciliationActive, TERMINAL_STATUSES, type LifecycleContext } from "./context"
import { isHostSessionRecord } from "./host-session"
import { finishPendingCancel } from "./pending-cancel"
import type { ReconcileOutcome } from "./types"

export type UnconfirmedCancelScope = {
  readonly parentSessionId?: string
  readonly socket?: string
}

const activePasses = new WeakMap<LifecycleContext, Set<string>>()

function passKeysOf(context: LifecycleContext): Set<string> {
  const existing = activePasses.get(context)
  if (existing !== undefined) return existing
  const created = new Set<string>()
  activePasses.set(context, created)
  return created
}

export function hasUnconfirmedCancels(context: LifecycleContext, scope: UnconfirmedCancelScope = {}): boolean {
  return collectCandidates(context, scope).length > 0
}

function collectCandidates(context: LifecycleContext, scope: UnconfirmedCancelScope) {
  return context.store.list().records.filter((record) => {
    if (TERMINAL_STATUSES.has(record.status)) return false
    if (record.cancel_requested?.unconfirmed_at === undefined) return false
    if (!isHostSessionRecord(record)) return false
    if (scope.socket !== undefined && record.host_session.socket !== scope.socket) return false
    if (scope.parentSessionId !== undefined && record.parent_session_id !== scope.parentSessionId) return false
    if (scope.parentSessionId === undefined && scope.socket === undefined) {
      if (context.registry.ownsRecord?.(record) === false) return false
    }
    if (context.registry.get(record.task_id) !== undefined) return false
    if (record.host_pid !== undefined && record.host_pid !== context.hostPid && claimantAlive(context, record)) {
      return false
    }
    return true
  })
}

export async function retryUnconfirmedCancels(
  context: LifecycleContext,
  scope: UnconfirmedCancelScope = {},
): Promise<readonly ReconcileOutcome[]> {
  if (!reconciliationActive(context)) return []
  const passKey = `${scope.parentSessionId ?? "*"}::${scope.socket ?? "*"}`
  const keys = passKeysOf(context)
  if (keys.has(passKey)) return []
  const candidates = collectCandidates(context, scope)
  if (candidates.length === 0) return []
  keys.add(passKey)
  const outcomes: ReconcileOutcome[] = []
  try {
    if (scope.socket !== undefined) context.hostSessionProbe.refresh(scope.socket)
    else context.hostSessionProbe.refresh()
    for (const candidate of candidates) {
      if (!reconciliationActive(context)) break
      const fresh = context.store.load(candidate.task_id)
      if (fresh === null || TERMINAL_STATUSES.has(fresh.status) || fresh.cancel_requested === undefined) continue
      try {
        const outcome = await finishPendingCancel(context, fresh)
        if (outcome !== undefined) outcomes.push(outcome)
      } catch (error) {
        log("senpi-task unconfirmed cancel reconnect cleanup failed", {
          taskId: candidate.task_id,
          error: String(error),
        })
      }
    }
  } finally {
    keys.delete(passKey)
  }
  return outcomes
}
