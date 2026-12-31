import type { AgentFlowAssetRef } from '../../shared/agent-flow/asset-ref'
import { loopBodyInfo } from '../../shared/agent-flow/flow-graph'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import type { CoordinationRun } from './coordination-store'

function invalid(): never {
  throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'graph-exits')
}

/**
 * Terminal scoped-v2 projection. Exit order is part of the frozen graph, not the
 * completion order. Never walk tool outputs, resolve "latest", or copy asset bodies.
 * A review exit names the reviewed version, not the review text or an alias.
 */
export function scopedExitRefs(run: CoordinationRun): AgentFlowAssetRef[] {
  const graph = run.config.graph
  if (graph?.inputProtocol !== 'scoped-v2' || run.stageRevision || run.stageRefresh || run.stageRefreshRequired?.length) return invalid()
  const nodes = new Map(graph.nodes.map((node) => [node.nodeId, node]))
  const skipped = new Set(run.skippedNodeIds ?? [])
  const bodies = [...loopBodyInfo(graph).values()]
  const ordered = new Map<string, AgentFlowAssetRef>()
  const stageRefs = (nodeId: string): AgentFlowAssetRef[] => {
    const node = nodes.get(nodeId)
    if (
      !node ||
      node.toolOf ||
      skipped.has(nodeId) ||
      !['agent', 'human-task', 'capability'].includes(node.kind)
    )
      return invalid()
    const body = bodies.find((info) => info.body.has(nodeId))
    const carrier = body?.carrierId ?? nodeId
    const round = run.loopIterations?.[carrier] ?? 1
    const child = run.children.findLast((entry) => entry.nodeId === nodeId)
    const scope = child?.effectiveInputPlan?.receipt.scope
    const reviews = (run.reviews ?? []).filter((cycle) => cycle.responsibleNodeId === nodeId)
    // Graph iteration and specialist review attempts are separate counters. The
    // latter can advance only for the accepted, persisted rework of this exact
    // non-loop Agent. Never let a higher scope round alone prove a current delivery.
    const reworks = reviews.filter((cycle) => cycle.round !== 0 || cycle.reworkTaskId !== undefined)
    let inputRound = round
    if (reworks.length) {
      const [cycle] = reworks
      const review = nodes.get(cycle.nodeId)
      if (
        reworks.length !== 1 ||
        node.kind !== 'agent' ||
        node.loop ||
        body ||
        round !== 1 ||
        review?.kind !== 'review' ||
        review.review?.rejectPolicy !== 'rework' ||
        !Number.isInteger(cycle.round) ||
        cycle.round < 1 ||
        cycle.round > review.review.maxReworks ||
        !child ||
        cycle.reworkTaskId !== child.taskId ||
        cycle.state !== 'passed' ||
        !cycle.decision?.passed ||
        cycle.decision.reviewRevision !== cycle.round
      )
        return invalid()
      inputRound = cycle.round + 1
    }
    if (
      !child ||
      child.state !== 'completed' ||
      child.adoptionPending ||
      (child.round ?? 1) !== round ||
      !scope ||
      scope.taskId !== child.taskId ||
      scope.round !== inputRound ||
      scope.runId !== run.taskId ||
      scope.stageKey !== nodeId ||
      scope.projectId !== run.projectId
    )
      return invalid()
    if (node.professional) {
      const accepted = child.professionalDelivery?.binding
      if (
        (node.professional.approval && !child.professionalDelivery?.evidenceId) ||
        (node.professional.approval === 'ai-review' &&
          (reviews.length !== 1 ||
            reviews[0].decision?.reviewId !== child.professionalDelivery?.evidenceId)) ||
        !accepted ||
        accepted.stageNodeId !== nodeId ||
        accepted.runId !== run.taskId ||
        accepted.taskId !== child.taskId ||
        accepted.projectId !== run.projectId ||
        canonicalFlowJson(accepted.subjects.map((subject) => subject.ref)) !==
          canonicalFlowJson(child.outputs)
      )
        return invalid()
    }
    // An empty ordinary projection is not a proof of review or an erased delivery.
    const historicalDelivery = run.stageDeliveries?.some(
      (item) => item.nodeId === nodeId && item.taskId === child.taskId
    )
    const delivery = run.stageDeliveries?.find(
      (item) => item.nodeId === nodeId && item.taskId === child.taskId && !item.stale
    )
    for (const cycle of reviews) {
      if (
        cycle.state !== 'passed' ||
        !cycle.decision?.passed ||
        cycle.decision.reviewNodeId !== cycle.nodeId ||
        cycle.decision.reviewRevision !== cycle.round ||
        canonicalFlowJson(cycle.decision.subjects) !== canonicalFlowJson(child.outputs)
      )
        return invalid()
    }
    if (!child.outputs.length) {
      if (node.professional || reviews.length || historicalDelivery) return invalid()
      return []
    }
    if (!delivery || delivery.stageKey !== nodeId ||
        canonicalFlowJson(delivery.outputRefs) !== canonicalFlowJson(child.outputs)) return invalid()
    return child.outputs
  }

  for (const id of graph.exits) {
    const node = nodes.get(id)
    if (!node || node.toolOf) return invalid()
    if (skipped.has(id)) continue
    let refs: AgentFlowAssetRef[]
    if (node.kind === 'review') {
      const cycle = run.reviews?.find((entry) => entry.nodeId === id)
      if (
        cycle?.state !== 'passed' ||
        !cycle.responsibleNodeId ||
        !cycle.decision?.passed ||
        cycle.decision.reviewNodeId !== id
      )
        return invalid()
      refs = stageRefs(cycle.responsibleNodeId)
    } else refs = stageRefs(id)
    for (const ref of refs) {
      const prior = ordered.get(ref.versionId)
      if (prior && canonicalFlowJson(prior) !== canonicalFlowJson(ref)) return invalid()
      if (!prior) ordered.set(ref.versionId, ref)
    }
  }
  if (!ordered.size || ordered.size > 128) return invalid()
  return [...ordered.values()]
}

/** A saved subset, permutation, stale branch or internal child is not a valid replay. */
export function assertScopedExitReceipt(run: CoordinationRun): void {
  if (run.config.graph?.inputProtocol !== 'scoped-v2') return
  if (canonicalFlowJson(scopedExitRefs(run)) !== canonicalFlowJson(run.outputs)) invalid()
}
