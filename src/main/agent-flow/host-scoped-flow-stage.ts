import { compositeDefaultInputValue } from '../../shared/composite/public-values'
import type Database from 'better-sqlite3'
import type { PortDecl, ProjectFile } from '../../shared/types'
import { readCompositeInstanceRef } from '../../shared/composite/outputs'
import { resolveCompositeTarget } from './composite-target'
import type { EffectiveInputSlot } from '../../shared/agent-flow/effective-input-contract'
import { flowNodeCapabilityRef, loopBodyInfo, type FlowGraph, type FlowNode } from '../../shared/agent-flow/flow-graph'
import { isScopedReviewBound } from '../../shared/agent-flow/scoped-graph-contract'
import { agentReplyOutputProjection } from '../../shared/agent-flow/agent-outputs'
import { readStoredNodeRunStatus } from '../../shared/engine/run-status'
import { flowTargetContract, flowTargetPorts } from '../../shared/agent-flow/video-adapter'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import type { FlowAssetStore } from './asset-store'
import { projectSemanticRevision } from './command-intent'
import type { CoordinationRun } from './coordination-store'
import {
  buildHostedEffectiveInputPlan,
  type HostInputEdge,
  type HostStageReceiver,
  type HostedEffectiveInputPlanReceipt,
  type HostedInputBinding,
  type HostedInputDelivery
} from './host-effective-input-plan'

const allKinds: EffectiveInputSlot['kinds'] = ['text', 'markdown', 'json', 'image', 'audio', 'video']

function kindsFor(type: string): EffectiveInputSlot['kinds'] {
  if (type === 'any') return allKinds
  if (type === 'text') return ['text', 'markdown']
  if (type === 'markdown' || type === 'json' || type === 'image' || type === 'audio' || type === 'video')
    return [type]
  throw new AgentRuntimeError('FLOW_SCOPED_INPUT_PORT_UNSUPPORTED', 'effective-input-plan')
}

function edgeKey(edge: Pick<HostInputEdge, 'from' | 'to'>): string {
  return canonicalFlowJson([edge.from.nodeId, edge.from.portId, edge.to.nodeId, edge.to.portId])
}

/** Public slots are version-specific; never infer them from a canvas card or the latest publication. */
export function scopedCompositePublicInputs(
  db: Database.Database | undefined,
  file: ProjectFile,
  nodeId: string,
  graph: FlowGraph
): PortDecl[] {
  const saved = (file.tldrawSnapshot as {
    store?: Record<string, { id?: string; type?: string; props?: { nodeType?: string; config?: string }; meta?: Record<string, unknown> }>
  } | undefined)?.store?.[nodeId]
  const declared = graph.nodes.find((stage) => stage.nodeId === nodeId)
  const expected = declared?.kind === 'capability' ? flowNodeCapabilityRef(declared) : null
  const ref = readCompositeInstanceRef(saved?.props?.config)
  // v1 ledger reads may recover historical inline snapshots. Scoped inputs instead require
  // an actual publication that agrees with the approved capability, including owned tools.
  const target = db && saved?.id === nodeId && saved.type === 'node-card' &&
    saved.props?.nodeType === 'composite' && ref && expected?.kind === 'composite' &&
    ref.capabilityId === expected.id && ref.version === expected.version &&
    resolveCompositeTarget(db, saved.props.config, saved.meta)
  if (!target || (saved?.meta?.compositeManifest !== undefined &&
      canonicalFlowJson(saved.meta.compositeManifest) !== canonicalFlowJson(target.manifest)))
    throw new AgentRuntimeError('FLOW_CONTRACT_MISMATCH', 'effective-input-plan')
  const defaulted = new Set(target.manifest.inputs.filter((p) => compositeDefaultInputValue(p) !== null).map((p) => 'in-' + p.id))
  return target.inputs.map((p) => defaulted.has(p.id) ? { ...p, required: false } : p)
}

/** The only scoped input authority is the admitted saved topology plus official deliveries. */
export function compileHostedGraphStage(input: {
  db?: Database.Database
  run: CoordinationRun
  file: ProjectFile
  stage: FlowNode
  taskId: string
  round?: number
  edgeSatisfied: (edge: FlowGraph['edges'][number]) => boolean
  requiredPort: (nodeId: string, portId: string) => boolean
  assets: FlowAssetStore
}): HostedEffectiveInputPlanReceipt {
  const { run, file, stage, taskId, assets } = input
  const graph = run.config.graph
  if (graph?.inputProtocol !== 'scoped-v2' || !stage.scopedInputs ||
      stage.toolOf || (stage.kind === 'review' && !isScopedReviewBound(graph, stage)) ||
      !['agent', 'review', 'capability', 'human-task'].includes(stage.kind))
    throw new AgentRuntimeError('FLOW_SCOPED_STAGE_UNSUPPORTED', 'effective-input-plan')

  const review = stage.kind === 'review'
  const modelStage = stage.kind === 'agent' || review
  const receiver: HostStageReceiver = modelStage ? {
    kind: 'specialist',
    stageNodeId: stage.nodeId,
    allowedToolNodeIds: review ? [] : stage.allowedNodeIds ?? [],
    ownedTools: graph.nodes.flatMap((node) => node.toolOf
      ? [{ nodeId: node.nodeId, ownerNodeId: node.toolOf }] : []),
    businessNodeIds: graph.nodes.filter((node) => !node.toolOf).map((node) => node.nodeId)
  } : { kind: stage.kind === 'human-task' ? 'human' : 'capability', stageNodeId: stage.nodeId }

  const slots: EffectiveInputSlot[] = []
  if (modelStage) {
    slots.push({
      consumer: { kind: 'model' },
      cardinality: review ? 'one' : 'many',
      required: stage.scopedInputs.selectors.some((selector) => selector.consumer.kind === 'model' && selector.required),
      kinds: review ? ['text', 'json'] : allKinds
    })
  }
  const portTargets = review ? [] : stage.kind === 'agent' ? stage.allowedNodeIds ?? [] : [stage.nodeId]
  for (const id of portTargets) {
    const node = file.nodes.find((item) => item.id === id)
    if (!node) throw new AgentRuntimeError('FLOW_GRAPH_SCOPE_INVALID', 'effective-input-plan')
    const composite = node.type === 'composite'
    const ports = composite ? scopedCompositePublicInputs(input.db, file, id, graph) : flowTargetPorts(node)
    for (const port of ports) {
      if (port.dir !== 'in') continue
      // A physical canvas port alone does not grant a Flow tool input.
      if ((node.type === 'ai-process' || node.type === 'timeline') &&
          !flowTargetContract(node)?.inputs.includes(port.id)) continue
      const kind = stage.kind === 'human-task' ? 'human' : 'tool'
      const required = composite ? port.required : input.requiredPort(id, port.id)
      if (!required && !stage.scopedInputs.selectors.some((selector) => selector.consumer.kind === kind &&
          selector.consumer.nodeId === id && selector.consumer.targetPortId === port.id)) continue
      slots.push({
        consumer: { kind, nodeId: id, targetPortId: port.id },
        cardinality: port.cardinality,
        required,
        kinds: kindsFor(port.type)
      })
    }
  }

  const graphNodes = new Map(graph.nodes.map((node) => [node.nodeId, node]))
  const bodies = loopBodyInfo(graph)
  const roundOf = (id: string): number => {
    for (const [carrier, info] of bodies) {
      if (info.body.has(id)) return run.loopIterations?.[carrier] ?? 1
    }
    return run.loopIterations?.[id] ?? 1
  }
  const bindings: HostedInputBinding[] = []
  const deliveries = new Map<string, HostedInputDelivery>()
  const admitted = new Set<string>()
  const candidates = new Map<string, HostInputEdge[]>()
  for (const edge of file.edges) {
    const key = edgeKey(edge)
    candidates.set(key, [...(candidates.get(key) ?? []), edge])
  }
  for (const selector of stage.scopedInputs.selectors) {
    const receiverId = selector.consumer.kind === 'model' ? stage.nodeId : selector.consumer.nodeId
    const receiverPortId = selector.consumer.kind === 'model' ? undefined : selector.consumer.targetPortId
    const graphEdges = graph.edges.filter((edge) =>
      edge.from.nodeId === selector.sourceStageKey &&
      edge.from.portId === selector.sourcePortId &&
      edge.to.nodeId === receiverId &&
      (receiverPortId === undefined || edge.to.portId === receiverPortId)
    )
    if (graphEdges.length !== 1)
      throw new AgentRuntimeError('FLOW_INPUT_EDGE_BINDING_INVALID', 'effective-input-plan')
    const graphEdge = graphEdges[0]!
    const canvasEdges = candidates.get(edgeKey(graphEdge))
    if (!canvasEdges?.length)
      throw new AgentRuntimeError('FLOW_INPUT_EDGE_BINDING_INVALID', 'effective-input-plan')
    if (canvasEdges.length !== 1)
      throw new AgentRuntimeError('FLOW_INPUT_BINDING_AMBIGUOUS', 'effective-input-plan')
    const canvasEdge = canvasEdges[0]!
    const internal = graphNodes.get(receiverId)?.toolOf === stage.nodeId
    if (!internal && !input.edgeSatisfied(graphEdge)) continue
    if (internal && (graphEdge.condition?.length || graphEdge.otherwise))
      throw new AgentRuntimeError('FLOW_INPUT_EDGE_BINDING_INVALID', 'effective-input-plan')

    const sourceId = graphEdge.from.nodeId
    // A historical retained delivery cannot serve a new scoped input, even on private tool edges.
    const sourceRound = roundOf(sourceId)
    const source = run.children.findLast((child) =>
      child.nodeId === sourceId && child.state === 'completed' &&
      (child.round ?? 1) === sourceRound
    )
    if (!source) continue
    if (run.stageRefreshRequired?.includes(sourceId)) {
      // The only reader of an unadopted candidate is its own explicitly selected reviewer.
      // Verify the NEW exact producer task, not the old stage delivery or latest canvas value.
      const a=run.stageRefresh,cycle=run.reviews?.find(r=>r.nodeId===stage.nodeId)
      if(!review||!a||!a.approvedNodeIds.includes(sourceId)||a.taskIds[sourceId]!==source.taskId||
        a.taskIds[stage.nodeId]!==taskId||a.selectedNodeIds.length!==1||a.selectedNodeIds[0]!==stage.nodeId||
        a.approvedNodeIds.length!==2||!cycle||cycle.responsibleNodeId!==sourceId||cycle.requestId!==taskId||
        !['pending','passed','rejected'].includes(cycle.state))continue
    }
    if (review && source.outputs.length !== 1)
      throw new AgentRuntimeError('FLOW_REVIEW_SUBJECT_INVALID', 'effective-input-plan')
    const sourceKey = canonicalFlowJson([sourceId, source.taskId, selector.sourcePortId])
    let delivery = deliveries.get(sourceKey)
    if (!delivery) {
      const matching = source.outputs.filter((output) =>
        output.sourceNodeId === sourceId && output.sourcePortId === selector.sourcePortId
      )
      if (matching.length > 1)
        throw new AgentRuntimeError('FLOW_SCOPED_OUTPUT_BINDING_AMBIGUOUS', 'effective-input-plan')
      let ref = matching[0]
      if (graphNodes.get(sourceId)?.kind === 'agent') {
        // An Agent often publishes the exact version created by one of its tools.
        // Verify its logical public port projection without creating a copied version.
        const store = (file.tldrawSnapshot as {
          store?: Record<string, { meta?: Record<string, unknown> }>
        }).store
        const meta = store?.[sourceId]?.meta
        const raw = meta?.nodeResult
        const projected = typeof raw === 'string' ? JSON.parse(raw) as {
          taskId?: string
          refs?: unknown
          outputs?: unknown
        } : undefined
        const versions = assets.resolveInputs(run.projectId, source.outputs)
        const projection = agentReplyOutputProjection(source.outputs, versions.map((version) => version.value))
        if (projected?.taskId !== source.taskId ||
            (meta?.nodeRun as { runId?: string } | undefined)?.runId !== source.taskId ||
            readStoredNodeRunStatus(meta?.nodeRun) !== 'success' ||
            canonicalFlowJson(projected.refs ?? null) !== canonicalFlowJson(source.outputs) ||
            canonicalFlowJson(projected.outputs ?? null) !== canonicalFlowJson(projection))
          throw new AgentRuntimeError('FLOW_INPUT_DELIVERY_NOT_PROJECTED', 'effective-input-plan')
        const port = selector.sourcePortId as 'out-text' | 'out-json'
        if (!projection[port]) continue
        const candidates = versions.filter((version) =>
          ((version.value.kind === 'text' || version.value.kind === 'markdown') ? 'out-text' : 'out-json') === port
        )
        if (candidates.length !== 1 || versions.length > 2 ||
            (versions.length === 2 &&
              typeof projection['out-text'] === 'undefined'))
          throw new AgentRuntimeError('FLOW_SCOPED_OUTPUT_BINDING_AMBIGUOUS', 'effective-input-plan')
        ref = candidates[0]!.ref
      }
      if (!ref) continue
      delivery = {
        projectId: run.projectId,
        runId: run.taskId,
        sourceStageKey: selector.sourceStageKey,
        sourceNodeId: sourceId,
        sourcePortId: selector.sourcePortId,
        round: sourceRound,
        deliveryId: source.taskId,
        ref,
        value: assets.resolveInputs(run.projectId, [ref])[0]!.value
      }
      deliveries.set(sourceKey, delivery)
    }
    admitted.add(canvasEdge.id)
    bindings.push({
      ...selector,
      sourceNodeId: sourceId,
      targetNodeId: receiverId,
      targetPortId: canvasEdge.to.portId,
      edgeId: canvasEdge.id,
      deliveryId: delivery.deliveryId,
      sourceRound,
      ref: delivery.ref
    })
  }
  const { plan, hosted } = buildHostedEffectiveInputPlan({
    mode: 'graph',
    scope: {
      projectId: run.projectId,
      runId: run.taskId,
      taskId,
      stageKey: stage.nodeId,
      round: input.round ?? 1,
      definitionRevision: projectSemanticRevision(file)
    },
    receiver,
    canvasEdges: file.edges,
    admittedEdgeIds: [...admitted],
    authorizedBindings: bindings,
    selectors: stage.scopedInputs.selectors,
    deliveries: [...deliveries.values()],
    slots,
    budgetBytes: stage.scopedInputs.budgetBytes
  })
  if (plan.blocking)
    throw new AgentRuntimeError(plan.budget.exceeded
      ? 'FLOW_CONTEXT_OVER_BUDGET'
      : 'AGENT_EFFECTIVE_INPUT_BLOCKED', 'effective-input-plan')
  return hosted
}
