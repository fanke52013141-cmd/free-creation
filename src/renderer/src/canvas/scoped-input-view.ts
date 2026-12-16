import type { FlowAgentCollaborationView, FlowAgentEffectiveInputsView } from '@shared/agent-flow/desktop-tasks'

export function scopedInputView(view: FlowAgentCollaborationView | null | undefined): FlowAgentEffectiveInputsView | undefined {
  const data = view?.effectiveInputs
  if (data?.state === 'ready' && (data.taskId !== view?.task.taskId || data.waitRevision !== view?.task.waitRevision))
    return { state: 'unavailable' as const, code: 'FLOW_INPUT_SCOPE_CHANGED' }
  return data
}
