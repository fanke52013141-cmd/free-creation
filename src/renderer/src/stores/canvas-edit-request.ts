// 节点流全屏编辑器的「打开请求」（2026-11-30 IA v3：保存与设计接口分离）。
//
// 保存节点弹窗挂载在 CanvasEditor，而编辑器的打开状态 canvasEdit 在 CanvasSidePanel 内部，
// 二者是兄弟组件，不层层透传回调：弹窗发布后把能力摘要写入本 store，
// SidePanel 订阅到请求后调用既有的 openCanvasEdit 并立即消费。
import { create } from 'zustand'
import type { CompositeCapabilitySummary } from '@shared/composite/types'

interface CanvasEditRequestState {
  /** 待处理的打开请求；null 表示没有。 */
  request: { capability: CompositeCapabilitySummary; version: number } | null
  /** 发起一次打开编辑器请求（重复请求同一能力也靠 version 递增被感知）。 */
  requestEdit: (capability: CompositeCapabilitySummary) => void
  /** SidePanel 处理后消费，避免重复打开。 */
  consume: () => void
}

export const useCanvasEditRequestStore = create<CanvasEditRequestState>((set) => ({
  request: null,
  requestEdit: (capability) =>
    set((state) => ({
      request: { capability, version: (state.request?.version ?? 0) + 1 }
    })),
  consume: () => set({ request: null })
}))
