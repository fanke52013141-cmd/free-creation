import type { IpcEnvelope } from '@shared/contracts'
import { setProjectQueueLimit } from './resource-queue'

interface QueueSettingsBridge {
  getProjectConcurrency?: (projectId: string) => Promise<IpcEnvelope<number>>
  setProjectConcurrency?: (input: { projectId: string; limit: number }) => Promise<IpcEnvelope<number>>
  onProjectConcurrencyChanged?: (listener: (projectId: string, limit: number) => void) => () => void
}

// The shared setting is authoritative in main. A delayed read or write reply must not
// overwrite a newer GUI/CLI/MCP change for the same project.
const revisions = new Map<string, number>()
function apply(projectId: string, limit: number): void {
  revisions.set(projectId, (revisions.get(projectId) ?? 0) + 1)
  setProjectQueueLimit(projectId, limit)
}

export function bindProjectQueuePolicy(projectId: string, bridge: QueueSettingsBridge): {
  ready: Promise<void>
  dispose: () => void
} {
  let live = true
  const rev = revisions.get(projectId)
  const unsubscribe = bridge.onProjectConcurrencyChanged?.((id, limit) => {
    if (live && id === projectId) apply(id, limit)
  })
  const ready = (async () => {
    try {
      const result = await bridge.getProjectConcurrency?.(projectId)
      if (live && result?.ok && revisions.get(projectId) === rev) apply(projectId, result.data)
    } catch {
      // The main gateway still enforces its saved cap even if this optional projection is unavailable.
    }
  })()
  return { ready, dispose: () => { live = false; unsubscribe?.() } }
}

export async function saveProjectQueueLimit(projectId: string, limit: number, bridge: QueueSettingsBridge): Promise<boolean> {
  const rev = revisions.get(projectId)
  try {
    const result = await bridge.setProjectConcurrency?.({ projectId, limit })
    if (!result?.ok) return false
    if (revisions.get(projectId) === rev) apply(projectId, result.data)
    return true
  } catch {
    return false
  }
}
