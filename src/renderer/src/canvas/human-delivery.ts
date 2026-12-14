import { HumanTaskPendingSchema, type HumanTaskPending, type HumanTaskValue } from '@shared/agent-flow/node-contracts'
import { readStoredNodeRunStatus } from '@shared/engine/run-status'

/** Mirror admission: a failed attempt can be replaced; a live submission cannot. */
export function pendingHumanDelivery(
  meta: Record<string, unknown> | undefined,
  revision: number
): HumanTaskPending | null {
  if (typeof meta?.humanTaskPending !== 'string' || readStoredNodeRunStatus(meta.nodeRun) === 'failed')
    return null
  try {
    const pending = HumanTaskPendingSchema.safeParse(JSON.parse(meta.humanTaskPending))
    return pending.success && pending.data.expectedRevision === revision ? pending.data : null
  } catch {
    return null
  }
}

export function humanDeliveryText(value: HumanTaskValue | undefined): string {
  if (value?.kind === 'text') return value.text
  if (value?.kind === 'json') return JSON.stringify(value.data) ?? ''
  return ''
}
