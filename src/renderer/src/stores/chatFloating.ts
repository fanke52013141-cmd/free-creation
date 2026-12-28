// AI 对话节点的悬浮对话窗开关（全局状态）。
//
// 与右侧节点面板（nodePanel）解耦：悬浮窗是非模态的，查看契约、打开资源库等侧栏
// 不应把它关掉。每个节点拥有自己的悬浮窗。
import { create } from 'zustand'
import type { TLShapeId } from 'tldraw'

interface ChatFloatingState {
  shapeIds: TLShapeId[]
  /** 当前置顶的节点。 */
  shapeId: TLShapeId | null
  dockedShapeId: TLShapeId | null
  open: (shapeId: TLShapeId) => void
  focus: (shapeId: TLShapeId) => void
  dock: (shapeId: TLShapeId, enabled: boolean) => void
  close: (shapeId?: TLShapeId) => void
  toggle: (shapeId: TLShapeId) => void
}

export const useChatFloatingStore = create<ChatFloatingState>((set, get) => ({
  shapeIds: [],
  shapeId: null,
  dockedShapeId: null,
  open: (shapeId) => set(state => ({
    shapeIds: state.shapeIds.includes(shapeId) ? state.shapeIds : [...state.shapeIds, shapeId],
    shapeId
  })),
  focus: (shapeId) => {
    if (get().shapeId !== shapeId && get().shapeIds.includes(shapeId)) set({ shapeId })
  },
  dock: (shapeId, enabled) => set(state => ({
    dockedShapeId: enabled ? shapeId : state.dockedShapeId === shapeId ? null : state.dockedShapeId
  })),
  close: (shapeId) => set(state => {
    if (!shapeId) return { shapeId: null, shapeIds: [], dockedShapeId: null }
    const shapeIds = state.shapeIds.filter(id => id !== shapeId)
    return {
      shapeIds,
      shapeId: state.shapeId === shapeId ? shapeIds.at(-1) ?? null : state.shapeId,
      dockedShapeId: state.dockedShapeId === shapeId ? null : state.dockedShapeId
    }
  }),
  toggle: (shapeId) => {
    const state = get()
    if (state.shapeIds.includes(shapeId)) state.close(shapeId)
    else state.open(shapeId)
  }
}))
