import { useCallback, useSyncExternalStore } from 'react'
import type { FlowAgentView } from '@shared/agent-flow/desktop-tasks'
import { frozenAgentConfiguration } from './agent-workbench-view'

interface Inspection {
  status: 'checking' | 'available' | 'unavailable'
  task: FlowAgentView | null
}

interface Reader {
  version: number
  launchReadUntil: number
  timer?: ReturnType<typeof setTimeout>
  snapshot: Inspection
  listeners: Set<() => void>
  refresh: () => Promise<void>
}

const checking: Inspection = { status: 'checking', task: null }
const unavailable: Inspection = { status: 'unavailable', task: null }
const readers = new Map<string, Reader>()
const keyFor = (projectId: string, nodeId: string): string => JSON.stringify([projectId, nodeId])
const supported = (): boolean => typeof window.api?.inspectFlowAgent === 'function'
const publish = (reader: Reader, snapshot: Inspection): void => {
  reader.snapshot = snapshot
  for (const listener of reader.listeners) listener()
}

function invalidateByEvent(event: Event): void {
  const detail = (event as CustomEvent<{ projectId: string; nodeId: string; task?: FlowAgentView }>).detail
  if (!detail) {
    for (const reader of readers.values()) void reader.refresh()
    return
  }
  const reader = readers.get(keyFor(detail.projectId, detail.nodeId))
  if (!reader) return
  // Do not promote a possibly delayed coordinator-completion event to unlock or closure.
  // Release an active lock only using an authoritative inspection or explicit action receipt.
  if (detail.task && (detail.task.state !== 'completed' || !Array.isArray(detail.task.children))) {
    if (frozenAgentConfiguration(detail.task) || !frozenAgentConfiguration(reader.snapshot.task))
      publish(reader, { ...reader.snapshot, task: detail.task })
  }
  void reader.refresh()
}

function invalidateByVisibility(): void {
  if (!document.hidden) for (const reader of readers.values()) void reader.refresh()
}

/** A visible card and its settings/children reuse each project+owner read instead of polling N times. */
export function subscribeFlowAgentInspection(
  projectId: string,
  nodeId: string,
  update: () => void
): () => void {
  if (!supported()) return () => {}
  const key = keyFor(projectId, nodeId)
  let reader = readers.get(key)
  if (!reader) {
    if (readers.size === 0) {
      window.addEventListener('canvas-agent-task-updated', invalidateByEvent)
      document.addEventListener('visibilitychange', invalidateByVisibility)
    }
    const newReader: Reader = {
      version: 0,
      launchReadUntil: 0,
      snapshot: checking,
      listeners: new Set(),
      refresh: async () => {
        clearTimeout(newReader.timer)
        const version = ++newReader.version
        if (document.hidden) return
        let delay = 5000
        const current = (): boolean =>
          readers.get(key) === newReader && version === newReader.version
        try {
          const reply = await window.api.inspectFlowAgent({ projectId, nodeId })
          if (!current()) return
          if (reply.ok) {
            publish(newReader, { status: 'available', task: reply.data })
            const readyToControl = reply.data?.state === 'running' &&
              reply.data.waitRevision !== undefined && typeof reply.data.paused === 'boolean'
            if (readyToControl) newReader.launchReadUntil = 0
            // A local runner can acquire its slot before the host has created its task.
            // Do not hide pause for the entire idle-backoff period, but never infer a task.
            if (Date.now() < newReader.launchReadUntil) delay = 125
            else if (reply.data) delay = 750
          } else {
            publish(newReader, { ...newReader.snapshot, status: 'unavailable' })
          }
        } catch {
          if (!current()) return
          publish(newReader, { ...newReader.snapshot, status: 'unavailable' })
        }
        if (current()) newReader.timer = setTimeout(() => void newReader.refresh(), delay)
      }
    }
    readers.set(key, newReader)
    reader = newReader
    // Let subscriptions register even for synchronous embedders/mocks.
    queueMicrotask(() => {
      if (readers.get(key) === newReader && !newReader.version) void newReader.refresh()
    })
  }
  reader.listeners.add(update)
  return () => {
    reader.listeners.delete(update)
    if (reader.listeners.size === 0 && readers.get(key) === reader) {
      clearTimeout(reader.timer)
      readers.delete(key)
      if (!readers.size) {
        window.removeEventListener('canvas-agent-task-updated', invalidateByEvent)
        document.removeEventListener('visibilitychange', invalidateByVisibility)
      }
    }
  }
}

export function currentFlowAgentInspection(projectId: string, nodeId: string): Inspection {
  return readers.get(keyFor(projectId, nodeId))?.snapshot ?? (supported() ? checking : unavailable)
}

/** Wake the existing owner reader for the short renderer-to-host admission gap. */
export function observeFlowAgentLaunch(projectId: string, nodeId: string): void {
  const reader = readers.get(keyFor(projectId, nodeId))
  if (!reader || document.hidden) return
  reader.launchReadUntil = Date.now() + 2000
  void reader.refresh()
}

export function recordFlowAgentReceipt(
  projectId: string,
  nodeId: string,
  task: FlowAgentView | null
): void {
  const reader = readers.get(keyFor(projectId, nodeId))
  if (!reader) return
  publish(reader, { status: 'available', task })
  void reader.refresh()
}

export function useFlowAgentInspection(projectId: string | undefined, nodeId: string): Inspection {
  const subscribe = useCallback(
    (update: () => void) => projectId ? subscribeFlowAgentInspection(projectId, nodeId, update) : () => {},
    [projectId, nodeId]
  )
  const get = useCallback(
    () => projectId ? currentFlowAgentInspection(projectId, nodeId) : unavailable,
    [projectId, nodeId]
  )
  return useSyncExternalStore(subscribe, get, get)
}
