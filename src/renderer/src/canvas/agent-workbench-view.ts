import type { FlowAgentCollaborationView, FlowAgentView } from '@shared/agent-flow/desktop-tasks'
import type { FlowAgentWorkbench } from '@shared/agent-flow/workbench'
import type { AgentFlowAssetRef } from '@shared/agent-flow/node-contracts'
import { currentPendingDecision } from './resume-human-decision'

type WorkbenchPhase = FlowAgentWorkbench['phase']
export type AgentStagePhase =
  WorkbenchPhase | 'loading' | 'no-task' | 'unavailable' | 'child-active' | 'paused' | 'finished'
export interface AgentStageStatusView {
  phase: AgentStagePhase
  label: string
  detail?: string
}

const phaseLabels: Record<AgentStagePhase, string> = {
  loading: '正在读取任务',
  'no-task': '尚未启动',
  unavailable: '状态未确认',
  ready: '待启动',
  running: 'AI 正在执行',
  'child-active': '正在执行子任务',
  'review-pending': '等待审核',
  'decision-pending': '等待人工决定',
  'delivery-pending': '决定已保存，待继续',
  delivered: '已完成',
  rejected: '本轮未采用',
  blocked: '已停滞，待核对',
  'external-unknown': '外部执行结果待核对',
  stale: '任务已变化，待核对',
  cancelled: '已停止',
  failed: '执行失败',
  paused: '已暂停派发',
  finished: '执行已结束'
}

function status(phase: AgentStagePhase, detail?: string): AgentStageStatusView {
  return { phase, label: phaseLabels[phase], detail }
}

/** A view for a different wait is a hard UI refusal, never a fallback to older outputs. */
export function currentWorkbench(
  view?: FlowAgentCollaborationView | null
): FlowAgentWorkbench | undefined {
  if (!view?.workbench) return
  const { workbench, task } = view
  if (
    !workbench.scope.runId ||
    !workbench.scope.definitionRevision ||
    workbench.scope.taskId !== task.taskId ||
    workbench.scope.waitRevision !== task.waitRevision ||
    (workbench.scope.gateId !== undefined && workbench.scope.gateId !== task.humanGate?.gateId)
  )
    return
  return workbench
}

export function agentTaskStatus(task?: FlowAgentView | null): AgentStageStatusView {
  if (!task) return status('no-task')
  if (task.state === 'ready')
    return task.prepared
      ? { phase: 'ready', label: task.reviewFeedback ? '返工待启动' : '新版本待启动' }
      : { phase: 'ready', label: '准备中' }
  if (task.state === 'waiting') {
    if (currentPendingDecision(task)) return status('delivery-pending')
    if (task.waitKind === 'reconcile')
      return status('external-unknown', '先核对外部结果，不要重复运行。')
    if (task.waitReason === 'paused') return status('paused')
    if (task.waitReason === 'active-child') return status('child-active')
    if (task.waitReason === 'pending-review') return status('review-pending')
    if (task.waitReason === 'blocked') return status('blocked')
    if (task.waitKind === 'human' || task.waitReason === 'human') return status('decision-pending')
    return status('unavailable', '请重新读取当前任务。')
  }
  if (task.state === 'completed') return status('finished')
  return status(task.state)
}

export function collaborationStatus(
  view: FlowAgentCollaborationView | null,
  read: string
): AgentStageStatusView {
  if (!view)
    return read === 'error'
      ? status('unavailable', '重新读取后再决定。')
      : status(read === 'loading' ? 'loading' : 'no-task')
  const scope = currentWorkbench(view)
  if (!scope)
    return view.workbench
      ? status('stale', '显示内容可能不是当前轮。重新读取后再决定。')
      : agentTaskStatus(view.task)
  if (scope.phase === 'delivered' && scope.delivery.state !== 'confirmed')
    return { phase: 'unavailable', label: '交付尚未核对', detail: '当前没有可确认的正式交付。' }
  if (scope.phase === 'external-unknown')
    return status(scope.phase, '先核对外部结果，不要重复运行。')
  if (scope.phase === 'stale') return status(scope.phase, '重新读取本轮任务，不使用旧版本。')
  if (scope.phase === 'review-pending') return status(scope.phase, '等待审核，不是人工待办。')
  if (scope.decision?.action === 'reject' || scope.decision?.action === 'respond')
    return { phase: scope.phase, label: '未采用，待继续' }
  return status(scope.phase)
}

export function canDecideInWorkbench(view?: FlowAgentCollaborationView | null): boolean {
  if (
    !view ||
    view.task.state !== 'waiting' ||
    view.task.waitKind !== 'human' ||
    currentPendingDecision(view.task)
  )
    return false
  return view.workbench ? currentWorkbench(view)?.phase === 'decision-pending' : true
}

export function canResumeInWorkbench(view?: FlowAgentCollaborationView | null): boolean {
  const pending = currentPendingDecision(view?.task)
  if (!view || !pending) return false
  if (!view.workbench) return true
  const scope = currentWorkbench(view)
  return Boolean(
    scope?.decision &&
    scope.decision.action === pending.action &&
    ['delivery-pending', 'decision-pending', 'rejected'].includes(scope.phase)
  )
}

export interface AgentDeliveryView {
  state: 'none' | 'pending' | 'confirmed' | 'unavailable'
  message: string
  refs: readonly AgentFlowAssetRef[]
}

export function agentDeliveryView(view?: FlowAgentCollaborationView | null): AgentDeliveryView {
  const scope = currentWorkbench(view)
  const pending = currentPendingDecision(view?.task)
  if (view?.workbench && !scope)
    return { state: 'unavailable', message: '无法核对本轮交付，请重新读取任务。', refs: [] }
  if (scope?.phase === 'stale' || scope?.phase === 'external-unknown')
    return { state: 'unavailable', message: '当前结果待核对，不显示旧版本。', refs: [] }
  if (scope?.delivery.state === 'confirmed' && scope.delivery.refs.length)
    return { state: 'confirmed', message: '正式交付版本已确认。', refs: scope.delivery.refs }
  if (scope?.delivery.state === 'unavailable' || scope?.delivery.state === 'confirmed')
    return { state: 'unavailable', message: '正式交付尚无法核对，不显示旧版本。', refs: [] }
  if (pending?.action === 'reject' || pending?.action === 'respond')
    return {
      state: 'none',
      message:
        pending.action === 'reject'
          ? '已拒绝本轮提案，未交付成果。'
          : '回复已保存，没有采用或交付成果。',
      refs: []
    }
  if (scope?.phase === 'delivery-pending' && !pending)
    return { state: 'pending', message: '等待流程确认正式交付，不使用旧版本。', refs: [] }
  if (
    scope?.delivery.state === 'pending' ||
    pending?.action === 'approve' ||
    pending?.action === 'edit'
  ) {
    return {
      state: 'pending',
      message:
        pending?.state === 'resume-recorded'
          ? '继续请求已记录，等待流程确认交付。'
          : pending?.coordinatorNodeId
            ? '采用决定已保存。继续所属流程后才会正式交付。'
            : '采用决定已保存。继续当前任务后才会正式交付。',
      refs:
        scope?.decision?.action === 'approve' || scope?.decision?.action === 'edit'
          ? scope.decision.selectedRefs
          : []
    }
  }
  return {
    state: 'none',
    message: scope?.phase === 'rejected' ? '本轮未采用，没有正式交付。' : '本轮还没有正式交付。',
    refs: []
  }
}

export function frozenAgentConfiguration(task?: FlowAgentView | null): boolean {
  return Boolean(
    task &&
    (task.state === 'running' ||
      task.state === 'waiting' ||
      task.state === 'blocked' ||
      (task.state === 'ready' && !task.prepared))
  )
}

export const FROZEN_AGENT_CONFIGURATION =
  '本轮已固定配置。完成或停止当前任务后才能更改；保存新版模板不会替换正在执行的任务。'
