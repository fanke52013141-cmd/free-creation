// 工作流执行引擎状态（Zustand）。
// 持有运行进度、错误汇总，以及由 CanvasEditor 注册的 run/stop 闭包——
// 顶部工具栏通过此 store 触发执行，无需直接访问 editor（editor 生命周期由 CanvasEditor 管）。
import { create } from 'zustand'

export type EnginePhase = 'idle' | 'starting' | 'running' | 'paused' | 'stopping'

/** 错误发生的阶段 */
export type ErrorPhase = 'input' | 'execution' | 'output'

export interface RunError {
  label: string
  reason: string
  /** 出错节点的 shape ID（用于诊断定位） */
  nodeId?: string
  /** 错误阶段：输入校验 / 执行过程 / 输出校验 */
  phase?: ErrorPhase
  /** 时间戳（ms） */
  kind?: 'blocked' | 'review' | 'skipped'
  rootCauseIds?: string[]
  timestamp: number
}

/** Keep informational skips and dependency blocks separate from actual execution failures. */
export function issueSummary(errors: readonly RunError[]): string {
  const counts = new Map<string, number>()
  for (const e of errors) {
    const label = e.kind === 'blocked' ? '受阻' : e.kind === 'review' ? '待核对'
      : e.kind === 'skipped' ? '未执行' : e.nodeId ? '失败' : '流程问题'
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return ['失败', '受阻', '待核对', '未执行', '流程问题'].flatMap((label) =>
    counts.has(label) ? [`${counts.get(label)} ${label}`] : []
  ).join(' · ')
}

interface EngineState {
  projectId?: string
  attachProject: (projectId: string) => void
  phase: EnginePhase
  total: number
  done: number
  currentLabel: string
  currentNodeId: string | null
  lastWait: { nodeId: string; label: string } | null
  errors: RunError[]
  /** CanvasEditor 挂载时注册、卸载时清空（捕获 editor + projectId 闭包） */
  run: (() => void) | null
  /** runWorkflow 启动时注册 cancel 令牌、结束时清空 */
  stop: (() => void) | null
  /** 运行器注册的协作式暂停/继续入口；仅在可安全暂停的检查点生效。 */
  pause: (() => void) | null
  resume: (() => void) | null
  register: (run: (() => void) | null) => void
  setStop: (stop: (() => void) | null) => void
  setPause: (pause: (() => void) | null) => void
  setResume: (resume: (() => void) | null) => void
  beginRun: (total: number) => void
  setCurrent: (label: string, nodeId?: string) => void
  nodeDone: () => void
  addError: (
    label: string,
    reason: string,
    detail?: Pick<RunError, 'nodeId' | 'phase' | 'kind' | 'rootCauseIds'>
  ) => void
  setStopping: () => void
  setPaused: () => void
  setRunning: () => void
  endRun: () => void
}

export const useEngineStore = create<EngineState>((set) => ({
  attachProject: (projectId) => set((state) =>
    state.projectId === projectId || state.phase !== 'idle'
      ? state
      : { projectId, lastWait: null, errors: [], total: 0, done: 0, currentLabel: '', currentNodeId: null,
          stop: null, pause: null, resume: null }
  ),
  phase: 'idle',
  total: 0,
  done: 0,
  currentLabel: '',
  currentNodeId: null,
  errors: [],
  lastWait: null,
  run: null,
  stop: null,
  pause: null,
  resume: null,
  register: (run) => set({ run }),
  setStop: (stop) => set({ stop }),
  setPause: (pause) => set({ pause }),
  setResume: (resume) => set({ resume }),
  beginRun: (total) => set({ phase: 'running', total, done: 0, lastWait: null, currentLabel: '', currentNodeId: null, errors: [] }),
  setCurrent: (label, nodeId) => set({ currentLabel: label, currentNodeId: nodeId ?? null }),
  nodeDone: () => set((s) => ({ done: s.done + 1 })),
  addError: (label, reason, detail) =>
    set((s) => ({
      errors: [
        ...s.errors,
        {
          label,
          reason,
          ...detail,
          timestamp: Date.now()
        }
      ]
    })),
  setStopping: () => set({ phase: 'stopping' }),
  setPaused: () => set({ phase: 'paused' }),
  setRunning: () => set({ phase: 'running' }),
  endRun: () => set({ phase: 'idle', currentLabel: '', currentNodeId: null })
}))
