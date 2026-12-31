import type { AgentFlowAssetRef } from '../../shared/agent-flow/asset-ref'
import type { FlowCommandReceipt } from '../../shared/agent-flow/commands'
import type { FlowAgentEffectiveInputsView, FlowAgentView } from '../../shared/agent-flow/desktop-tasks'
import { loopBodyInfo } from '../../shared/agent-flow/flow-graph'
import type { HumanGateDecision } from '../../shared/agent-flow/human-gate'
import { ProfessionalStageContractSchema } from '../../shared/agent-flow/professional-contract'
import { ProfessionalDeliveryBindingSchema } from '../../shared/agent-flow/professional-validation'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { StageDeliveryRecordSchema } from '../../shared/agent-flow/stage-contracts'
import {
  projectFlowAgentWorkbench,
  workbenchRefs,
  type FlowAgentWorkbench,
  type FlowAgentWorkbenchDelivery
} from '../../shared/agent-flow/workbench'
import type { CoordinationRun } from './coordination-store'
import { professionalContractHash } from './professional-skills'
import type { AgentTaskRecord } from './task-store'

interface SpecialistWorkbenchFacts {
  record: AgentTaskRecord
  task: FlowAgentView
  parent: CoordinationRun | null
  semanticRevision?: string
  effectiveInputs?: FlowAgentEffectiveInputsView
  gateDecision?: HumanGateDecision
  receipts: () => readonly FlowCommandReceipt[]
  hasLegacyPublication: () => boolean
  humanAccepted: (refs: AgentFlowAssetRef[]) => boolean
  outputsAvailable: (refs: AgentFlowAssetRef[]) => boolean
}

const unknownCodes = new Set([
  'FLOW_COMMAND_OUTCOME_UNKNOWN', 'FLOW_MODEL_OUTCOME_UNKNOWN',
  'FLOW_REVIEW_OUTCOME_UNKNOWN', 'FLOW_VIDEO_OUTCOME_UNKNOWN'
])
const sameRefs = (left: readonly AgentFlowAssetRef[], right: readonly AgentFlowAssetRef[]): boolean =>
  canonicalFlowJson(left) === canonicalFlowJson(right)

/** Assemble display evidence, never advance a wait, load a model, publish the canvas, or infer consent. */
export function specialistWorkbench(input: SpecialistWorkbenchFacts): FlowAgentWorkbench {
  const { record, task } = input
  const snapshot = record.snapshot
  const { projectId, taskId, agentNodeId } = snapshot
  const runId = snapshot.coordinatorTaskId ?? taskId
  const parent = input.parent && input.parent.taskId === snapshot.coordinatorTaskId && input.parent.projectId === projectId
    ? input.parent : null
  const stage = parent?.config.graph?.nodes.find((node) => node.nodeId === agentNodeId)
  const revisionPending = parent?.stageRevision?.newTaskId === taskId
  // A keeps the old official binding until B. A provisional newer task ID cannot
  // become the stage's current child merely because it was appended last.
  const currentChild = parent?.children.findLast((child) => child.nodeId === agentNodeId &&
    (!parent.stageRevision || child.taskId !== parent.stageRevision.newTaskId))
  const stageRows = parent?.stageDeliveries?.filter((row) => row.nodeId === agentNodeId && row.taskId === taskId) ?? []
  const currentStage = stageRows.find((row) => !row.stale)
  const fixedOrder = parent?.config.executionMode === 'fixed-order'
    ? parent.config.stages?.find((item) => item.nodeId === agentNodeId)
    : undefined
  const stageKey = stage?.nodeId ?? fixedOrder?.stageKey
  const contract = ProfessionalStageContractSchema.safeParse(stage?.professional)
  const pinMatches = contract.success && professionalContractHash(contract.data) === snapshot.professionalContractHash
  const contractUnavailable = Boolean(stage?.professional || snapshot.professionalContractHash) && !pinMatches
  const declarations = pinMatches
    ? contract.data.outputs.map(({ portId, kind, minCount, maxCount, schemaRef }) => ({
        portId, kind, minCount, maxCount, ...(schemaRef ? { schemaRef } : {})
      }))
    : []
  const definitionChanged = input.semanticRevision !== snapshot.semanticRevision
  const carrier = stage && parent?.config.graph
    ? [...loopBodyInfo(parent.config.graph).values()].find((loop) => loop.body.has(agentNodeId))?.carrierId ?? agentNodeId
    : agentNodeId
  const oldRound = Boolean(currentChild?.taskId === taskId &&
    (currentChild.round ?? 1) !== (parent?.loopIterations?.[carrier] ?? 1))
  const stale = definitionChanged || oldRound || Boolean(
    !currentStage && (stageRows.some((row) => row.stale) ||
      parent?.reworkHistory?.some((row) => row.nodeId === agentNodeId && row.taskId === taskId && row.stale)) ||
    parent?.skippedNodeIds?.includes(agentNodeId) ||
    parent?.stageRefreshRequired?.includes(agentNodeId) ||
    !revisionPending && currentChild && currentChild.taskId !== taskId && currentChild.taskId !== snapshot.parentTaskId
  )
  const receipts = (): FlowCommandReceipt[] =>
    input.receipts().filter((receipt) => receipt.projectId === projectId && receipt.taskId === taskId)
  const isCurrentGate = task.state === 'waiting' && task.waitKind === 'human' &&
    task.humanGate?.taskId === taskId && task.humanGate.waitRevision === record.waitRevision
  const candidates = isCurrentGate ? task.humanGate!.candidates
    : receipts().filter((item) => item.state === 'committed').flatMap((item) => item.outputRefs)
  const unsettled = ['running', 'waiting', 'blocked'].includes(task.state)
  const outcomeUnknown = unsettled
    ? receipts().findLast((item) => item.state === 'unknown')
    : undefined
  const externalUnknown = unsettled && (
    unknownCodes.has(task.code ?? '') || task.waitKind === 'reconcile' || outcomeUnknown !== undefined
  )
  let code = definitionChanged ? 'FLOW_REVISION_CONFLICT' : stale ? 'RESUME_CONFLICT'
    : task.code ?? (externalUnknown ? outcomeUnknown?.code ?? 'FLOW_COMMAND_OUTCOME_UNKNOWN' : undefined)
  let delivery: FlowAgentWorkbenchDelivery = { state: 'none', refs: [] }
  let reviewPending = false
  const pending = (): FlowAgentWorkbenchDelivery => ({ state: 'pending', refs: [] })
  const unavailable = (problem: string): FlowAgentWorkbenchDelivery => {
    code ??= problem
    return { state: 'unavailable', refs: [] }
  }
  if (task.state === 'completed' && !stale) {
    const output = workbenchRefs(record.outputRefs)
    const proof = (): FlowAgentWorkbenchDelivery => {
      if (revisionPending) return pending()
      if (!output.length || !sameRefs(output, record.outputRefs) || !input.outputsAvailable(output))
        return unavailable('AGENT_OUTPUT_UNVERIFIED')
      if (snapshot.config.interactionMode === 'collaborative' && !input.humanAccepted(output))
        return unavailable('HUMAN_DECISION_REQUIRED')
      if (!snapshot.coordinatorTaskId)
        return { state: 'confirmed', refs: output, source: 'task-ledger' }
      if (!parent || !currentChild)
        return unavailable('FLOW_HUMAN_DECISION_OWNER_UNAVAILABLE')
      if (currentChild.taskId !== taskId || currentChild.state !== 'completed' || currentChild.adoptionPending)
        return pending()
      if (!sameRefs(currentChild.outputs, output)) return unavailable('AGENT_OUTPUT_UNVERIFIED')
      if (contractUnavailable) return unavailable('PROFESSIONAL_CONTRACT_INVALID')
      if (parent.config.graph?.inputProtocol === 'scoped-v2') {
        const plan = snapshot.effectiveInputPlan
        const scope = currentChild.effectiveInputPlan?.receipt.scope
        if (
          !plan || !scope || plan.hash !== currentChild.effectiveInputPlan?.hash ||
          scope.projectId !== projectId || scope.runId !== runId || scope.taskId !== taskId ||
          scope.stageKey !== agentNodeId || scope.definitionRevision !== snapshot.semanticRevision ||
          scope.round !== (snapshot.rework ? snapshot.rework.round + 1 : currentChild.round ?? 1)
        ) return unavailable('AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH')
      }
      if (!stageKey) {
        // Legacy model-mediated flows have no StageDeliveryRecord. The trusted completion
        // event is emitted only after the matching child is published, not on a draft.
        const legacyModel = (parent.config.executionMode ?? 'model') === 'model'
        return legacyModel && input.hasLegacyPublication()
          ? { state: 'confirmed', refs: output, source: 'coordinator-event' }
          : legacyModel ? pending() : unavailable('AGENT_OUTPUT_UNVERIFIED')
      }
      if (pinMatches) {
        const accepted = currentChild.professionalDelivery
        const binding = ProfessionalDeliveryBindingSchema.safeParse(accepted?.binding)
        if (!accepted) {
          reviewPending = contract.data.approval === 'ai-review'
          return pending()
        }
        if (
          !binding.success || binding.data.projectId !== projectId ||
          binding.data.runId !== runId || binding.data.stageNodeId !== agentNodeId ||
          binding.data.taskId !== taskId || binding.data.contractHash !== snapshot.professionalContractHash ||
          binding.data.definitionHash !== (parent.sourceGraph?.contentHash ?? `sha256:${parent.scopeRevision}`) ||
          !sameRefs(binding.data.subjects.map(({ ref }) => ref), output)
        ) return unavailable('PROFESSIONAL_OUTPUT_UNCONFIRMED')
        if (contract.data.approval === 'human' &&
          (!accepted.evidenceId || accepted.evidenceId !== input.gateDecision?.sourceEventId ||
            !input.humanAccepted(output)))
          return unavailable('PROFESSIONAL_APPROVAL_STALE')
        if (contract.data.approval === 'ai-review') {
          const owned = (parent.reviews ?? []).filter((item) => item.responsibleNodeId === agentNodeId)
          const review = owned[0]
          if (owned.length !== 1 || review?.state !== 'passed' || !review.decision?.passed ||
            !accepted.evidenceId || accepted.evidenceId !== review.decision.reviewId ||
            !sameRefs(review.decision.subjects, output))
            return unavailable('PROFESSIONAL_APPROVAL_STALE')
        }
      }
      if (!currentStage)
        return parent.state === 'completed' || parent.state === 'failed' || parent.state === 'cancelled' || parent.state === 'blocked'
          ? unavailable('AGENT_OUTPUT_UNVERIFIED')
          : pending()
      const stageProof = StageDeliveryRecordSchema.safeParse(currentStage)
      if (
        !stageProof.success || stageProof.data.stageKey !== stageKey ||
        stageProof.data.definitionRevision !== `sha256:${parent.scopeRevision}` ||
        !sameRefs(stageProof.data.outputRefs, output)
      ) return unavailable('AGENT_OUTPUT_UNVERIFIED')
      // A manually revised task has an independent revision attempt, not an invented
      // loop or review round. Bind its new fixed record, not the historical receipt.
      if (snapshot.revisionOf &&
          (currentChild.stageRevisionRound !== snapshot.revisionOf.round ||
           stageProof.data.sourceRevisionId !== snapshot.revisionOf.revisionId ||
           !stageProof.data.previousRefs?.length ||
           !stageProof.data.humanDecided))
        return unavailable('AGENT_OUTPUT_UNVERIFIED')
      if ((fixedOrder?.requireHumanDecision || (pinMatches && contract.data.approval === 'human')) &&
          !stageProof.data.humanDecided) {
        reviewPending = true
        return pending()
      }
      return { state: 'confirmed', refs: output, source: 'stage-receipt' }
    }
    delivery = proof()
  }
  return projectFlowAgentWorkbench({
    task, runId, definitionRevision: snapshot.semanticRevision, effectiveInputs: input.effectiveInputs,
    candidateRefs: candidates, gateDecision: input.gateDecision, delivery, declarations,
    stale, externalUnknown, reviewPending, code
  })
}
