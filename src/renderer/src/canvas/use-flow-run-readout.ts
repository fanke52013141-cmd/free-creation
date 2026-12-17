import { useCallback, useSyncExternalStore } from 'react'
import type { FlowRunOverview } from '@shared/agent-flow/run-overview'

type Snapshot = { loaded: boolean; refreshFailed: boolean; overview: FlowRunOverview | null; canvasVersion?: FlowRunOverview['canvasVersion'] }
type Subscription = { snapshot: Snapshot; observers: Set<() => void>; dispose: () => void }
const subscriptions = new Map<string, Subscription>()
const EMPTY: Snapshot = { loaded: false, refreshFailed: false, overview: null }

function subscribe(id: string, projectId: string, nodeId: string, notify: () => void): () => void {
  let subscription = subscriptions.get(id)
  if (!subscription) {
    const live: Subscription = { snapshot: EMPTY, observers: new Set(), dispose: () => {} }
    subscription = live
    subscriptions.set(id, live)
    let disposed = false
    let request = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const update = (snapshot: Snapshot): void => {
      live.snapshot = snapshot
      for (const observer of live.observers) observer()
    }
    const tick = async (): Promise<void> => {
      const version = ++request
      clearTimeout(timer)
      let delay = 3000
      if (!document.hidden && window.api?.flowRunOverview) {
        try {
          const reply = await window.api.flowRunOverview({ projectId, nodeId })
          if (disposed || request !== version) return
          if (!reply.ok || reply.data.projectId !== projectId ||
              (reply.data.overview && (reply.data.overview.nodeId !== nodeId ||
                reply.data.overview.projectId !== projectId))) {
            update({ ...live.snapshot, loaded: true, refreshFailed: true })
          } else {
            const { overview, canvasVersion } = reply.data
            update({ loaded: true, refreshFailed: false, overview,
              canvasVersion: canvasVersion ?? overview?.canvasVersion })
            if (overview && ['ready', 'waiting', 'running'].includes(overview.state)) delay = 750
          }
        } catch {
          if (disposed || request !== version) return
          update({ ...live.snapshot, loaded: true, refreshFailed: true })
        }
      }
      if (!disposed && request === version) timer = setTimeout(() => void tick(), delay)
    }
    const refresh = (): void => { void tick() }
    window.addEventListener('canvas-agent-task-updated', refresh)
    document.addEventListener('visibilitychange', refresh)
    live.dispose = () => {
      disposed = true
      clearTimeout(timer)
      window.removeEventListener('canvas-agent-task-updated', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
    refresh()
  }
  subscription.observers.add(notify)
  return () => {
    subscription.observers.delete(notify)
    if (subscription.observers.size === 0) {
      subscription.dispose()
      subscriptions.delete(id)
    }
  }
}

/** One authoritative poll per selected coordinator even when two views are mounted.
 * Delayed replies cannot replace the newly selected project, node or poll result. */
export function useFlowRunReadout(projectId: string, nodeId: string | null): Snapshot {
  const id = JSON.stringify([projectId, nodeId])
  const register = useCallback((notify: () => void) => nodeId ? subscribe(id, projectId, nodeId, notify) : () => {}, [id, projectId, nodeId])
  const get = useCallback(() => subscriptions.get(id)?.snapshot ?? EMPTY, [id])
  return useSyncExternalStore(register, get, get)
}
