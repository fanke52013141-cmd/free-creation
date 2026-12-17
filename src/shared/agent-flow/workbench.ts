import { AgentFlowAssetRefSchema, type AgentFlowAssetRef } from './asset-ref'
import type { FlowAgentEffectiveInputsView, FlowAgentView } from './desktop-tasks'
import type { HumanDecisionAction, HumanGateDecision } from './human-gate'
import type { ProfessionalOutputContract } from './professional-contract'

export type FlowAgentWorkbenchPhase =
  | 'ready'
  | 'running'
  | 'review-pending'
  | 'decision-pending'
  | 'delivery-pending'
  | 'delivered'
  | 'rejected'
  | 'blocked'
  | 'external-unknown'
  | 'stale'
  | 'cancelled'
  | 'failed'

export type FlowAgentWorkbenchDeclaration = Pick<
  ProfessionalOutputContract, 'portId' | 'kind' | 'minCount' | 'maxCount' | 'schemaRef'
>
export type FlowAgentWorkbenchDelivery =
  | { state: 'none' | 'pending' | 'unavailable'; refs: [] }
  | {
      state: 'confirmed'
      refs: AgentFlowAssetRef[]
      source: 'task-ledger' | 'stage-receipt' | 'coordinator-event'
    }

/** Display only: no authorization, executor state machine, editable body, or provider details. */
export interface FlowAgentWorkbench {
  scope: {
    runId: string
    taskId: string
    waitRevision: number
    definitionRevision: string
    gateId?: string
  }
  phase: FlowAgentWorkbenchPhase
  inputs: {
    state: 'ready' | 'unavailable' | 'unrecorded' | 'legacy'
    count?: number
    code?: string
  }
  candidateRefs: AgentFlowAssetRef[]
  proposedRefs: AgentFlowAssetRef[]
  decision?: {
    action: HumanDecisionAction
    state: 'pending-resume' | 'resume-recorded'
    selectedRefs: AgentFlowAssetRef[]
  }
  delivery: FlowAgentWorkbenchDelivery
  declarations: FlowAgentWorkbenchDeclaration[]
  code?: string
}

interface WorkbenchFacts {
  task: FlowAgentView
  runId: string
  definitionRevision: string
  effectiveInputs?: FlowAgentEffectiveInputsView
  candidateRefs: readonly AgentFlowAssetRef[]
  gateDecision?: HumanGateDecision
  /** Independently read by Main from the exact current task/assignment, never the candidate list. */
  delivery: FlowAgentWorkbenchDelivery
  declarations: FlowAgentWorkbenchDeclaration[]
  stale: boolean
  externalUnknown?: boolean
  reviewPending?: boolean
  code?: string
}

/** Keep only immutable ref metadata, in original order, with a bounded DTO. */
export function workbenchRefs(refs: readonly AgentFlowAssetRef[]): AgentFlowAssetRef[] {
  const out = new Map<string, AgentFlowAssetRef>()
  for (const raw of refs) {
    const result = AgentFlowAssetRefSchema.safeParse(raw)
    if (!result.success) continue
    const ref = result.data
    const key = JSON.stringify([ref.assetId, ref.versionId, ref.sourceNodeId, ref.sourcePortId])
    out.set(key, ref)
    if (out.size === 128) break
  }
  return [...out.values()]
}

export function projectFlowAgentWorkbench(facts: WorkbenchFacts): FlowAgentWorkbench {
  const { task, runId, definitionRevision, gateDecision, effectiveInputs } = facts
  const gate = task.state === 'waiting' && task.waitKind === 'human' &&
    task.humanGate?.taskId === task.taskId && task.humanGate.waitRevision === task.waitRevision
    ? task.humanGate
    : undefined
  let code = facts.code ?? task.code
  const stale = facts.stale || code === 'FLOW_REVISION_CONFLICT'
  const externalUnknown = facts.externalUnknown ||
    (task.waitKind === 'reconcile' && (task.state === 'waiting' || task.state === 'blocked'))
  const actionBlocked = stale || externalUnknown || code === 'FLOW_HUMAN_DECISION_OWNER_UNAVAILABLE'
  const pending = task.humanDecisionPending
  let decision: FlowAgentWorkbench['decision']
  if (
    !actionBlocked && gate && pending && gateDecision &&
    pending.taskId === task.taskId && pending.waitRevision === task.waitRevision &&
    pending.gateId === gate.gateId && gateDecision.gateId === gate.gateId &&
    gate.allowed.includes(gateDecision.action) && pending.action === gateDecision.action
  ) {
    const adopts = gateDecision.action === 'approve' || gateDecision.action === 'edit'
    const selected = adopts ? workbenchRefs(gateDecision.outputRefs) : []
    if (!adopts || (selected.length > 0 && selected.length === gateDecision.outputRefs.length))
      decision = { action: pending.action, state: pending.state, selectedRefs: selected }
  }
  const adopts = decision?.action === 'approve' || decision?.action === 'edit'
  let delivery: FlowAgentWorkbenchDelivery = { state: 'none', refs: [] }
  if (!stale && !externalUnknown && task.state === 'completed') delivery = facts.delivery
  else if (!actionBlocked && adopts) delivery = { state: 'pending', refs: [] }

  let phase: FlowAgentWorkbenchPhase
  if (stale) phase = 'stale'
  else if (task.state === 'cancelled' || task.state === 'failed') phase = task.state
  else if (externalUnknown) phase = 'external-unknown'
  else if (code === 'HUMAN_REJECTED') phase = 'rejected'
  else if (task.state === 'blocked' || actionBlocked) phase = 'blocked'
  else if (decision) phase = adopts ? 'delivery-pending' : 'decision-pending'
  else if (pending) {
    // Inconsistent evidence is not a second approval opportunity.
    phase = 'blocked'
    code ??= 'HUMAN_DECISION_INVALID'
  }
  else if (task.state === 'completed') {
    phase = delivery.state === 'confirmed' ? 'delivered'
      : delivery.state === 'unavailable' ? 'blocked'
        : facts.reviewPending ? 'review-pending' : 'delivery-pending'
  } else if (task.state === 'waiting') {
    phase = task.waitKind === 'human' && !facts.reviewPending ? 'decision-pending' : 'review-pending'
  }
  else phase = task.state

  const inputs: FlowAgentWorkbench['inputs'] = !effectiveInputs ? { state: 'legacy' }
    : effectiveInputs.state === 'ready'
      ? effectiveInputs.taskId === task.taskId && effectiveInputs.waitRevision === task.waitRevision
        ? { state: 'ready', count: effectiveInputs.entries.length }
        : { state: 'unavailable', code: 'AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH' }
      : effectiveInputs.state === 'unavailable'
        ? { state: 'unavailable', code: effectiveInputs.code }
        : { state: 'unrecorded' }

  return {
    scope: {
      runId, taskId: task.taskId, waitRevision: task.waitRevision, definitionRevision,
      ...(!actionBlocked && gate ? { gateId: gate.gateId } : {})
    },
    phase,
    inputs,
    candidateRefs: stale ? [] : workbenchRefs(facts.candidateRefs),
    proposedRefs: gate && !actionBlocked ? workbenchRefs(gate.proposalRefs) : [],
    ...(decision ? { decision } : {}),
    delivery,
    declarations: facts.declarations,
    ...(code ? { code } : {})
  }
}
