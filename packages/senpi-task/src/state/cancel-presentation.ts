import { TERMINAL_STATUSES } from "../lifecycle/context"
import type { CancelRequest } from "./record-types"

export type CancelPresentationState = "cancelling" | "stop_unconfirmed"

export type CancelPresentation = {
  readonly state: CancelPresentationState
  readonly label: string
  readonly text: string
  readonly warning?: string
}

export const STOP_UNCONFIRMED_WARNING =
  "previous task may still be running on the host (risk of conflicting edits by subsequent tasks)"

export function cancelPresentation(record: {
  readonly status: string
  readonly cancel_requested?: CancelRequest
}): CancelPresentation | undefined {
  if (TERMINAL_STATUSES.has(record.status) || record.cancel_requested === undefined) return undefined
  if (record.cancel_requested.unconfirmed_at !== undefined) {
    return {
      state: "stop_unconfirmed",
      label: "stop unconfirmed - retry",
      warning: STOP_UNCONFIRMED_WARNING,
      text: `stop unconfirmed - retry: host never confirmed stop; ${STOP_UNCONFIRMED_WARNING}. Retry task_cancel or wait for host reconnect cleanup.`,
    }
  }
  return {
    state: "cancelling",
    label: "cancelling",
    text: "cancelling: waiting for host stop confirmation; the child may still be running on its host.",
  }
}
