import type { FlowAgentCollaboration, FlowAgentView } from '@shared/agent-flow/desktop-tasks'
import type { AgentFlowAssetRef } from '@shared/agent-flow/node-contracts'

type Gate = NonNullable<FlowAgentView['humanGate']>
type Editable = NonNullable<FlowAgentCollaboration['editedOutput']>
type Decision = NonNullable<FlowAgentCollaboration['decision']>

export function editableCandidate(value: { kind: string; text?: string; data?: unknown }): { kind: 'text' | 'json'; body: string } | undefined {
  if (value.kind === 'text' && typeof value.text === 'string') return { kind: 'text', body: value.text }
  if (value.kind === 'json') return { kind: 'json', body: JSON.stringify(value.data, null, 2) }
  return undefined
}

export function parseHumanEdit(kind: 'text' | 'json', body: string): { value: Editable } | { error: string } {
  if (kind === 'text') return body.trim() ? { value: { kind: 'text', text: body } } : { error: '交付正文不能为空。' }
  try {
    return { value: { kind: 'json', data: JSON.parse(body) } }
  } catch {
    return { error: '请修正 JSON 格式后再确认。' }
  }
}

export function canSubmitDecision(gate: Gate | undefined, decision: Decision, selection?: AgentFlowAssetRef, edited?: Editable): boolean {
  if (!gate) return false
  if (!gate.allowed.includes(decision)) return false
  const selected = selection && gate.candidates.some((ref) =>
    ref.assetId === selection.assetId && ref.versionId === selection.versionId &&
    ref.sourceNodeId === selection.sourceNodeId && ref.sourcePortId === selection.sourcePortId)
  if (decision === 'approve') return selection ? Boolean(selected) : gate.proposalRefs.length > 0
  if (decision === 'edit') return Boolean(selected && edited)
  return true
}

export function gatePayload(gate: Gate, decision: Decision, selection?: AgentFlowAssetRef, edited?: Editable): Pick<FlowAgentCollaboration, 'decision' | 'gateId' | 'editedOutput' | 'selectedOutputs' | 'accepted'> {
  return {
    gateId: gate.gateId,
    decision,
    accepted: decision === 'approve' || decision === 'edit',
    selectedOutputs: (decision === 'approve' || decision === 'edit') && selection ? [selection] : [],
    ...(decision === 'edit' && edited ? { editedOutput: edited } : {})
  }
}
