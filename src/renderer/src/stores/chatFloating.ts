// AI 对话节点的悬浮对话窗开关（全局状态）。
//
// 与右侧节点面板（nodePanel）解耦：悬浮窗是非模态的，查看契约、打开资源库等侧栏
// 不应把它关掉，它也不占用右侧区域。同一时刻至多一个悬浮窗，绑定一个对话节点。
import { create } from 'zustand'
import type { TLShapeId } from 'tldraw'

interface ChatFloatingState {
  /** 悬浮窗当前绑定的对话节点 id；null 表示未打开。 */
  shapeId: TLShapeId | null
  /** 打开（或切换到）某个对话节点的悬浮窗。 */
  open: (shapeId: TLShapeId) => void
  /** 收起悬浮窗；进行中的回复不受影响，结果仍写回节点。 */
  close: () => void
  /** 同一节点再次点击则收起，否则切换到该节点。 */
  toggle: (shapeId: TLShapeId) => void
}

export const useChatFloatingStore = create<ChatFloatingState>((set, get) => ({
  shapeId: null,
  open: (shapeId) => set({ shapeId }),
  close: () => set({ shapeId: null }),
  toggle: (shapeId) => set({ shapeId: get().shapeId === shapeId ? null : shapeId })
}))
