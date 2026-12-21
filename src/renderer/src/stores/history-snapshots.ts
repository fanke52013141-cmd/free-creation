// 画布历史版本快照：通过主进程 SQLite 按项目隔离保存。
import { create } from 'zustand'
import { useAppStore } from './app'
import type { HistorySnapshotRecord } from '@shared/contracts'

export interface HistorySnapshot extends HistorySnapshotRecord {
  /** tldraw store 快照（序列化后的完整画布状态） */
  snapshot: unknown
}

interface HistorySnapshotsState {
  projectId: string | null
  snapshots: HistorySnapshot[]
  loaded: boolean
  load: (projectId: string, options?: { force?: boolean }) => Promise<void>
  add: (
    projectId: string,
    snapshot: unknown,
    nodeCount: number,
    label: string
  ) => Promise<HistorySnapshot>
  remove: (projectId: string, id: string) => Promise<void>
}

let historyRequest = 0
const EMPTY_HISTORY: HistorySnapshot[] = []

export const useHistorySnapshots = create<HistorySnapshotsState>((set, get) => ({
  projectId: null,
  snapshots: [],
  loaded: false,

  load: async (projectId, options) => {
    if (!options?.force && get().loaded && get().projectId === projectId) return
    const active = useAppStore.getState().currentProject?.id
    if (active && active !== projectId) return
    const seq = ++historyRequest
    if (get().projectId !== projectId) set({ projectId, snapshots: [], loaded: false })
    const result = await window.api.workspace.listSnapshots(projectId)
    if (
      seq !== historyRequest ||
      get().projectId !== projectId ||
      useAppStore.getState().currentProject?.id !== active
    )
      return
    if (!result.ok) throw new Error(result.error.message)
    set({ projectId, snapshots: result.data, loaded: true })
  },

  add: async (projectId, snapshot, nodeCount, label) => {
    if (useAppStore.getState().currentProject?.id !== projectId) throw new Error('画布已切换')
    const result = await window.api.workspace.saveSnapshot({
      projectId,
      snapshot,
      nodeCount,
      label
    })
    if (!result.ok) throw new Error(result.error.message)
    const entry = result.data
    if (useAppStore.getState().currentProject?.id === projectId && get().projectId === projectId) {
      // A pending list read may predate the checkpoint. Invalidate it, then refetch if needed.
      ++historyRequest
      if (!get().loaded) await get().load(projectId)
      if (get().projectId === projectId)
        set({
          snapshots: [entry, ...get().snapshots.filter((s) => s.id !== entry.id)].slice(0, 30)
        })
    }
    return entry
  },

  remove: async (projectId, id) => {
    if (
      get().projectId !== projectId ||
      useAppStore.getState().currentProject?.id !== projectId ||
      !get().snapshots.some((s) => s.id === id)
    )
      throw new Error('历史版本已失效')
    const result = await window.api.workspace.deleteSnapshot({ projectId, id })
    if (!result.ok) throw new Error(result.error.message)
    if (get().projectId === projectId) {
      ++historyRequest
      set({ snapshots: get().snapshots.filter((snapshot) => snapshot.id !== id) })
    }
  }
}))

export function useProjectHistory(projectId: string): HistorySnapshot[] {
  return useHistorySnapshots((s) => (s.projectId === projectId ? s.snapshots : EMPTY_HISTORY))
}

export function ownsSnapshot(projectId: string, snapshot: HistorySnapshot): boolean {
  const state = useHistorySnapshots.getState()
  return (
    useAppStore.getState().currentProject?.id === projectId &&
    state.projectId === projectId &&
    state.snapshots.includes(snapshot)
  )
}

useAppStore.subscribe((state, before) => {
  const projectId = state.currentProject?.id ?? null
  if (projectId === before.currentProject?.id) return
  ++historyRequest
  useHistorySnapshots.setState({ projectId, snapshots: [], loaded: false })
})
