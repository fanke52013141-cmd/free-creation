import type { ReviewDecision } from '../../shared/agent-flow/node-contracts'
import type { ProjectFile } from '../../shared/types'
import { effectiveInputScopeHash } from '../../shared/agent-flow/effective-input-plan'
import { HostedEffectiveInputPlanReceiptSchema } from '../../shared/agent-flow/host-effective-input-contract'
import {
  AgentRuntimeError,
  type AgentTaskSnapshot
} from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { readStoredNodeRunStatus } from '../../shared/engine/run-status'
import type { FlowAssetStore } from './asset-store'
import { projectSemanticRevision } from './command-intent'
import type { CoordinationReview, CoordinationRun } from './coordination-store'
import {
  hostEffectiveInputPlanHash,
  restoreHostedEffectiveInputPlan,
  type HostedEffectiveInputPlanReceipt
} from './host-effective-input-plan'
import { compileHostedGraphStage } from './host-scoped-flow-stage'
import { reviewBinding, reviewDigest, type ReviewRecord } from './review-store'
import { assertScopedReviewBindings } from './scoped-review'
import type { AgentTaskRecord } from './task-store'

const same = (a: unknown, b: unknown): boolean =>
  canonicalFlowJson(a ?? null) === canonicalFlowJson(b ?? null)

/** Only the current rejected physical subject can authorize actionable feedback. */
export function scopedReworkFeedback(decision: ReviewDecision): string {
  const [subject] = decision.subjects
  if (
    decision.passed ||
    !subject ||
    decision.subjects.length !== 1 ||
    decision.issues.some(
      (issue) => issue.assetId !== subject.assetId || issue.versionId !== subject.versionId
    )
  )
    throw new AgentRuntimeError('FLOW_REVIEW_NOT_READY', 'review-feedback')
  const messages = new Set([decision.feedback, ...decision.issues.map((issue) => issue.feedback)])
  const feedback = [...messages].join('\n')
  // The execution envelope and snapshot have the same field ceiling. Never silently
  // truncate an issue. The SDK separately enforces the actual serialized byte limit.
  if (feedback.length > 16384)
    throw new AgentRuntimeError('FLOW_REWORK_FEEDBACK_OVER_BUDGET', 'review-feedback')
  return feedback
}

/** Check persistence/recovery with the same identity and fixed projection as the first review. */
export function assertScopedReviewRecord(
  run: CoordinationRun,
  file: ProjectFile,
  assets: FlowAssetStore,
  cycle: CoordinationReview,
  record: ReviewRecord | undefined | null,
  requireProjection = true
): void {
  const graph = run.config.graph
  if (graph?.inputProtocol !== 'scoped-v2') return
  const stage = graph.nodes.find((node) => node.nodeId === cycle.nodeId)
  const child = run.children.findLast((entry) => entry.nodeId === cycle.responsibleNodeId)
  assertScopedReviewBindings(file, graph)
  const current = reviewBinding(file, cycle.nodeId)
  const meta = current.shape.meta
  if (
    !record?.scopedInputPlan ||
    !stage ||
    stage.kind !== 'review' ||
    !child ||
    child.state !== 'completed' ||
    child.outputs.length !== 1 ||
    current.config.responsibleNodeId !== child.nodeId ||
    record.projectId !== run.projectId ||
    record.nodeId !== stage.nodeId ||
    record.requestId !== cycle.requestId ||
    record.cycleId !== current.cycleId ||
    record.signature !== current.signature ||
    record.round !== cycle.round + 1 ||
    record.requestBudgetBytes !== stage.scopedInputs?.requestBudgetBytes ||
    record.decision.reviewRevision !== cycle.round ||
    record.decision.reviewNodeId !== stage.nodeId ||
    record.decision.cycleId !== record.cycleId ||
    record.decision.rulesVersion !== current.config.rulesVersion ||
    record.decision.reviewId !==
      'review-' + reviewDigest([run.projectId, cycle.requestId]).slice(0, 24) ||
    !same(record.decision.subjects, child.outputs) ||
    (cycle.state !== 'pending' &&
      (!same(record.decision, cycle.decision) ||
        (cycle.state === 'passed') !== record.decision.passed)) ||
    (requireProjection &&
      (readStoredNodeRunStatus(meta?.nodeRun) !== 'success' ||
        (meta?.nodeRun as { runId?: string } | undefined)?.runId !== cycle.requestId ||
        !same(JSON.parse(meta?.nodeResult ?? '{}'), record.decision)))
  )
    throw new AgentRuntimeError('FLOW_REVIEW_NOT_READY', 'review-control')
  // Re-derive the approved binding, including the agent's physical version, before
  // using a report to route, restart an interrupted review or create a rework task.
  const expected = compileHostedGraphStage({
    run,
    file,
    stage,
    assets,
    taskId: cycle.requestId,
    round: cycle.round + 1,
    edgeSatisfied: (edge) => !edge.otherwise && !edge.condition?.length,
    requiredPort: () => false
  })
  const entry = expected.receipt.entries[0]
  if (
    !same(expected, record.scopedInputPlan) ||
    expected.receipt.entries.length !== 1 ||
    entry?.deliveryId !== child.taskId ||
    !same(entry.ref, child.outputs[0])
  )
    throw new AgentRuntimeError('FLOW_REVIEW_NOT_READY', 'review-control')
}

/**
 * Reissue only a verified, pre-existing grant under a fresh task / round. Rebuilding
 * from the current graph would let an optional, previously absent field slip in.
 */
export function nextScopedReworkPlan(input: {
  run: CoordinationRun
  file: ProjectFile
  assets: FlowAssetStore
  previous: AgentTaskRecord
  taskId: string
  rework: NonNullable<AgentTaskSnapshot['rework']>
  report: ReviewRecord | null
}): HostedEffectiveInputPlanReceipt {
  const { run, previous, file, assets, taskId, rework, report } = input
  const snapshot = previous.snapshot
  const old = snapshot.effectiveInputPlan
  const graph = run.config.graph
  const stage = graph?.nodes.find((node) => node.nodeId === snapshot.agentNodeId)
  const cycle = run.reviews?.find((entry) => entry.nodeId === rework.reviewNodeId)
  const child = run.children.findLast((item) => item.nodeId === snapshot.agentNodeId)
  if (
    !old ||
    old.material ||
    old.targetNodeIds.length !== 1 ||
    graph?.inputProtocol !== 'scoped-v2' ||
    !stage ||
    stage.kind !== 'agent' ||
    stage.loop ||
    !same(stage.allowedNodeIds, old.targetNodeIds) ||
    !same(
      snapshot.targets.map(({ nodeId }) => nodeId),
      old.targetNodeIds
    ) ||
    !graph.nodes.some(
      (tool) => tool.nodeId === old.targetNodeIds[0] && tool.toolOf === stage.nodeId
    ) ||
    run.state !== 'running' ||
    previous.state !== 'completed' ||
    !cycle ||
    cycle.state !== 'rejected' ||
    !cycle.decision ||
    cycle.decision.passed ||
    cycle.responsibleNodeId !== stage.nodeId ||
    child?.taskId !== snapshot.taskId ||
    !same(child.effectiveInputPlan, old) ||
    !same(child.outputs, previous.outputRefs) ||
    !same(rework.rejectedOutputs, previous.outputRefs) ||
    rework.originalTaskId !== (snapshot.rework?.originalTaskId ?? snapshot.taskId) ||
    rework.round !== cycle.round + 1 ||
    old.receipt.scope.round !== rework.round ||
    old.receipt.scope.stageKey !== stage.nodeId ||
    rework.reviewId !== cycle.decision.reviewId ||
    rework.rulesVersion !== cycle.decision.rulesVersion ||
    rework.feedback !== scopedReworkFeedback(cycle.decision) ||
    rework.videoTargetNodeId ||
    taskId === snapshot.taskId ||
    taskId !== reviewDigest([run.taskId, stage.nodeId, rework.reviewId, rework.round])
  )
    throw new AgentRuntimeError('FLOW_SCOPED_REWORK_PLAN_REQUIRED', 'rework')
  assertScopedReviewRecord(run, file, assets, cycle, report)
  const current = reviewBinding(file, cycle.nodeId)
  if (
    current.config.rejectPolicy !== 'rework' ||
    rework.round > current.config.maxReworks ||
    current.shape.props.text !== rework.criteria
  )
    throw new AgentRuntimeError('FLOW_REWORK_SCOPE_INVALID', 'rework')
  restoreHostedEffectiveInputPlan(
    old,
    {
      projectId: run.projectId,
      runId: run.taskId,
      taskId: snapshot.taskId,
      definitionRevision: projectSemanticRevision(file)
    },
    (ref) => assets.resolveInputs(run.projectId, [ref])[0]!.value
  )
  const scope = { ...old.receipt.scope, taskId, round: rework.round + 1 }
  const receipt = { ...old.receipt, scope, scopeHash: effectiveInputScopeHash(scope) }
  const next = { ...old, receipt }
  return HostedEffectiveInputPlanReceiptSchema.parse({
    ...next,
    hash: hostEffectiveInputPlanHash(next)
  })
}
