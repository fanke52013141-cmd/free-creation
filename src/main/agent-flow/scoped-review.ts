import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../shared/types'
import type { NodeShape } from '../../shared/engine/executor-types'
import { deriveFlowReviewBindings, type FlowGraph } from '../../shared/agent-flow/flow-graph'
import { AgentNodeConfigSchema } from '../../shared/agent-flow/node-contracts'
import type { ReviewRequest } from '../../shared/agent-flow/review'
import type { AgentFlowAssetRef } from '../../shared/agent-flow/asset-ref'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { isScopedReviewBound } from '../../shared/agent-flow/scoped-graph-contract'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import type { FlowAssetStore } from './asset-store'
import { CoordinationStore } from './coordination-store'
import { compileHostedGraphStage } from './host-scoped-flow-stage'
import { reviewBinding } from './review-store'
import { agentThread } from './task-store'
import { assertSelectiveReviewLease } from './selective-review-lease'

/** The graph authorizes review; editable reviewer props cannot widen the compiled grant. */
export function assertScopedReviewBindings(file: ProjectFile, graph: FlowGraph): void {
  if (graph.inputProtocol !== 'scoped-v2') return
  for (const node of graph.nodes) {
    if (node.kind !== 'review') continue
    const { shape, config } = reviewBinding(file, node.nodeId)
    const expected = deriveFlowReviewBindings(graph, node)
    const incoming = file.edges.filter((edge) => edge.to.nodeId === node.nodeId)
    const edge = graph.edges.find((item) => item.to.nodeId === node.nodeId)
    if (
      !isScopedReviewBound(graph, node) ||
      !edge ||
      incoming.length !== 1 ||
      canonicalFlowJson(incoming[0]!.from) !== canonicalFlowJson(edge.from) ||
      canonicalFlowJson(incoming[0]!.to) !== canonicalFlowJson(edge.to) ||
      shape.props.text !== node.review?.criteria ||
      canonicalFlowJson(config) !==
        canonicalFlowJson({
          schemaVersion: 1,
          rulesVersion: 'flow-interpreter-v1',
          reviewMode: 'text-json',
          modelDefinitionId: node.modelDefinitionId,
          rejectPolicy: node.review.rejectPolicy,
          maxReworks: node.review.maxReworks,
          ...expected,
          relations: []
        })
    )
      throw new AgentRuntimeError('FLOW_REVIEW_BINDING_REQUIRED', 'review-scope')
  }
}

/** No standalone IPC request may turn an idle scoped review back into a legacy full-context review. */
function scopedCoordinator(file: ProjectFile, nodeId: string): boolean {
  const { store } = file.tldrawSnapshot as { store: Record<string, NodeShape> }
  return file.nodes.some((node) => {
    if (node.type !== 'agent') return false
    try {
      const config = JSON.parse(store[node.id]!.props.config)
      return (
        config.role === 'coordinator' &&
        config.graph?.inputProtocol === 'scoped-v2' &&
        Array.isArray(config.graph.nodes) &&
        config.graph.nodes.some((stage: { nodeId?: string }) => stage?.nodeId === nodeId)
      )
    } catch {
      return false
    }
  })
}

interface ScopedReviewGrant {
  plan: ReturnType<typeof compileHostedGraphStage>
  ref: AgentFlowAssetRef
  round: number
  requestBudgetBytes: number
}

/**
 * The pending request is the only entry point. Rebuild from the persisted owner, not
 * from renderer data, and pin the real physical asset even when a tool produced it.
 */
export function scopedReviewGrant(
  db: Database.Database,
  assets: FlowAssetStore,
  file: ProjectFile,
  input: ReviewRequest
): ScopedReviewGrant | undefined {
  const store = new CoordinationStore(db)
  const owner = store.owner(input.projectId, input.nodeId)
  const run = owner ? store.byTask(input.projectId, owner) : null
  const graph = run?.config.graph
  if (!run || graph?.inputProtocol !== 'scoped-v2') {
    if (scopedCoordinator(file, input.nodeId))
      throw new AgentRuntimeError('FLOW_CONTROL_OCCUPIED', 'review-scope')
    return undefined
  }
  const canvas = (
    file.tldrawSnapshot as { store: Record<string, NodeShape & { meta?: Record<string, unknown> }> }
  ).store
  const root = canvas[run.nodeId]
  if (
    file.meta.id !== input.projectId ||
    run.projectId !== input.projectId ||
    run.taskId !== owner ||
    store.owner(input.projectId, run.nodeId) !== owner ||
    root?.props.nodeType !== 'agent' ||
    canonicalFlowJson(AgentNodeConfigSchema.parse(JSON.parse(root.props.config))) !==
      canonicalFlowJson(run.config)
  )
    throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'review-scope')
  assertSelectiveReviewLease(db,run,input.nodeId,input.requestId)
  const stage = graph.nodes.find((node) => node.nodeId === input.nodeId)
  const cycle = run.reviews?.find((item) => item.nodeId === input.nodeId)
  if (
    !stage ||
    !stage.scopedInputs?.requestBudgetBytes ||
    stage.kind !== 'review' ||
    run.state !== 'running' ||
    cycle?.state !== 'pending' ||
    cycle.requestId !== input.requestId ||
    cycle.responsibleNodeId !== deriveFlowReviewBindings(graph, stage).responsibleNodeId
  )
    throw new AgentRuntimeError('FLOW_CONTROL_OCCUPIED', 'review-scope')
  assertScopedReviewBindings(file, graph)
  const plan = compileHostedGraphStage({
    run,
    file,
    stage,
    assets,
    taskId: input.requestId,
    round: cycle.round + 1,
    edgeSatisfied: (edge) => !edge.otherwise && !edge.condition?.length,
    requiredPort: () => false
  })
  const entry = plan.receipt.entries[0]
  const source = run.children.findLast((child) => child.nodeId === cycle.responsibleNodeId)
  if (
    plan.receipt.entries.length !== 1 ||
    !entry ||
    source?.state !== 'completed' ||
    entry.deliveryId !== source.taskId ||
    source.outputs.length !== 1 ||
    canonicalFlowJson(entry.ref) !== canonicalFlowJson(source.outputs[0])
  )
    throw new AgentRuntimeError('FLOW_REVIEW_SUBJECT_INVALID', 'review-scope')
  // Cross-check only immutable execution facts, not the writer's prompt or Skill bodies.
  const task = db
    .prepare(
      `SELECT output_refs_json FROM flow_agent_tasks
    WHERE thread=? AND project_id=? AND agent_node_id=? AND task_id=? AND state='completed'
    AND json_extract(snapshot_json,'$.coordinatorTaskId')=?`
    )
    .get(
      agentThread({ projectId: run.projectId, agentNodeId: source.nodeId, taskId: source.taskId }),
      run.projectId,
      source.nodeId,
      source.taskId,
      run.taskId
    ) as { output_refs_json: string } | undefined
  if (
    !task ||
    canonicalFlowJson(JSON.parse(task.output_refs_json)) !== canonicalFlowJson(source.outputs) ||
    canvas[source.nodeId]?.meta?.pinnedOutput ||
    canvas[source.nodeId]?.meta?.flowAssetRef
  )
    throw new AgentRuntimeError('FLOW_REVIEW_SUBJECT_INVALID', 'review-scope')
  return {
    plan,
    ref: entry.ref,
    round: cycle.round,
    requestBudgetBytes: stage.scopedInputs.requestBudgetBytes
  }
}
