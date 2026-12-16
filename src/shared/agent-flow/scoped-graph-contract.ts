import { z } from 'zod'
import { EffectiveInputSelectorSchema } from './effective-input-contract'
import type { FlowGraph, FlowNode } from './flow-graph'

/** The final measured SDK envelope, including provider rewrites and tool schemas. */
export const MAX_SCOPED_AGENT_REQUEST_BYTES = 262144

export const ScopedParallelismSchema = z.number().int().min(1).max(4)

/** Observations are restricted to this task's committed tool receipts, not business graph edges. */
export const ScopedObservationSelectorSchema = z.object({
  toolNodeId: EffectiveInputSelectorSchema.shape.sourceStageKey,
  sourcePortId: EffectiveInputSelectorSchema.shape.sourcePortId,
  path: EffectiveInputSelectorSchema.shape.path,
  required: z.boolean(),
  as: EffectiveInputSelectorSchema.shape.as,
  purpose: EffectiveInputSelectorSchema.shape.purpose
}).strict()

/** Opt-in declaration. No implicit whole-value inputs or implicit tool targets. */
export const ScopedStageInputsSchema = z.object({
  selectors: z.array(EffectiveInputSelectorSchema).max(128),
  observations: z.array(ScopedObservationSelectorSchema).max(128).optional(),
  budgetBytes: z.number().int().min(0).max(1048576),
  requestBudgetBytes: z.number().int().min(1).max(1048576).optional()
}).strict().superRefine((input, ctx) => {
  const keys = input.selectors.map((s) => JSON.stringify([s.sourceStageKey, s.sourcePortId, s.path, s.consumer]))
  if (new Set(keys).size !== keys.length)
    ctx.addIssue({ code: 'custom', path: ['selectors'], message: 'Duplicate scoped input selector' })
  const observations = (input.observations ?? []).map((s) => JSON.stringify([s.toolNodeId, s.sourcePortId, s.path]))
  if (new Set(observations).size !== observations.length)
    ctx.addIssue({ code: 'custom', path: ['observations'], message: 'Duplicate tool observation selector' })
})

export function flowBusinessGraph<T extends Pick<FlowGraph, 'inputProtocol' | 'nodes' | 'edges'>>(graph: T): T {
  if (graph.inputProtocol !== 'scoped-v2') return graph
  const tools = new Set(graph.nodes.filter((node) => node.toolOf).map((node) => node.nodeId))
  return {
    ...graph,
    nodes: graph.nodes.filter((node) => !tools.has(node.nodeId)),
    edges: graph.edges.filter((edge) => !tools.has(edge.from.nodeId) && !tools.has(edge.to.nodeId))
  }
}

interface ScopedGraphIssue {
  nodeId?: string
  message: string
}

/** A full-subject verdict cannot be issued for a fragment, a conditional edge or a mixture of versions. */
export function isScopedReviewBound(graph: FlowGraph, node: FlowNode): boolean {
  const scope = node.scopedInputs
  const selector = scope?.selectors[0]
  const incoming = graph.edges.filter((edge) => edge.to.nodeId === node.nodeId)
  const edge = incoming[0]
  const owner = graph.nodes.find((source) => source.nodeId === edge?.from.nodeId)
  if (
    node.kind !== 'review' || node.participation !== 'autonomous' || node.loop ||
    !node.modelDefinitionId?.trim() || !node.review?.criteria.trim() ||
    !scope?.requestBudgetBytes || scope.selectors.length !== 1 ||
    scope.observations?.length || !selector || selector.consumer.kind !== 'model' ||
    !selector.required || selector.path !== '' || (selector.as ?? 'native') !== 'native' ||
    incoming.length !== 1 || !edge || edge.condition?.length || edge.otherwise ||
    edge.from.nodeId !== selector.sourceStageKey || edge.from.portId !== selector.sourcePortId ||
    owner?.kind !== 'agent' ||
    (node.review.rejectPolicy === 'rework' && node.review.maxReworks > 0 &&
      (owner.allowedNodeIds?.length !== 1 || owner.loop ||
        graph.nodes.some((candidate) => candidate.loop?.body?.includes(owner.nodeId)))) ||
    (node.responsibleNodeId !== undefined && node.responsibleNodeId !== edge.from.nodeId) ||
    (node.subjectSources !== undefined && (node.subjectSources.length !== 1 ||
      node.subjectSources[0]?.nodeId !== edge.from.nodeId || node.subjectSources[0]?.portId !== edge.from.portId))
  ) return false
  return (edge.from.portId === 'out-text' && edge.to.portId === 'in-text') ||
    (edge.from.portId === 'out-json' && edge.to.portId === 'in-json')
}

/** Validate each consumer against declared ownership and an actual, uniquely matched edge. */
export function scopedGraphIssues(graph: FlowGraph, options: { readSnapshot?: boolean } = {}): ScopedGraphIssue[] {
  const issues: ScopedGraphIssue[] = []
  const limit = graph.budgets?.maxParallelTasks
  if (limit !== undefined && (graph.inputProtocol !== 'scoped-v2' || !ScopedParallelismSchema.safeParse(limit).success))
    issues.push({ message: 'maxParallelTasks requires scoped-v2 and an integer in 1..4' })
  const issue = (node: FlowNode, message: string): void => { issues.push({ nodeId: node.nodeId, message }) }
  if (graph.inputProtocol !== 'scoped-v2') {
    for (const node of graph.nodes)
      if (node.scopedInputs !== undefined || node.toolOf !== undefined)
        issue(node, 'Scoped inputs and tool ownership require graph.inputProtocol=scoped-v2')
    return issues
  }
  const nodes = new Map(graph.nodes.map((node) => [node.nodeId, node]))
  const tools = new Set(graph.nodes.filter((node) => node.toolOf).map((node) => node.nodeId))
  for (const node of graph.nodes) {
    if (node.inputs) issue(node, 'Do not combine legacy input selectors with scoped inputs')
    if (node.toolOf) {
      const owner = nodes.get(node.toolOf)
      if (node.kind !== 'capability' || node.participation !== 'autonomous' ||
          (node.decider !== undefined && node.decider !== 'none') || owner?.kind !== 'agent' ||
          owner.toolOf || !owner.allowedNodeIds?.includes(node.nodeId))
        issue(node, 'Internal carrier must be an autonomous capability explicitly owned by a business Agent')
      if (node.scopedInputs !== undefined || node.loop || node.decisions || node.joinPolicy ||
          graph.entry === node.nodeId || graph.exits.includes(node.nodeId))
        issue(node, 'Internal carrier is not a business stage; only its owner declares inputs')
      continue
    }
    if (!node.scopedInputs) {
      issue(node, 'Scoped stage must explicitly declare inputs (use an empty selector list if none)')
      continue
    }
    if ((node.kind === 'agent' || node.kind === 'review') && node.scopedInputs.requestBudgetBytes === undefined)
      issue(node, 'Agent and review stages must declare their serialized model request budget')
    // Preserve readability of earlier snapshots; compilation and host admission use the real SDK ceiling.
    if (!options.readSnapshot && (node.kind === 'agent' || node.kind === 'review') &&
        (node.scopedInputs.requestBudgetBytes ?? 0) > MAX_SCOPED_AGENT_REQUEST_BYTES)
      issue(node, 'The final model request budget exceeds the SDK transport limit')
    if (node.kind === 'review' && !isScopedReviewBound(graph, node))
      issue(node, 'Scoped review needs one complete required text/JSON grant; rework needs one owned tool outside loops')
    if (node.kind === 'agent' &&
        (!node.allowedNodeIds?.length || node.allowedNodeIds.some((id) => nodes.get(id)?.toolOf !== node.nodeId)))
      issue(node, 'Scoped Agent must explicitly allow only its owned internal capability carriers')
    for (const observation of node.scopedInputs.observations ?? []) {
      if (node.kind !== 'agent' || !node.allowedNodeIds?.includes(observation.toolNodeId) ||
          nodes.get(observation.toolNodeId)?.toolOf !== node.nodeId)
        issue(node, 'Tool observation must select a committed output of this Agent’s owned private tool')
    }
    if (node.loop?.body?.some((id) => tools.has(id))) issue(node, 'Internal tool cannot belong to a business loop')
    for (const selector of node.scopedInputs.selectors) {
      if (!nodes.has(selector.sourceStageKey) || tools.has(selector.sourceStageKey) ||
          selector.sourceStageKey === node.nodeId) {
        issue(node, 'Scoped input source must be a separate business stage')
        continue
      }
      const consumer = selector.consumer
      let targetId = node.nodeId
      let targetPortId: string | undefined
      if (consumer.kind === 'model') {
        if (node.kind !== 'agent' && node.kind !== 'review') {
          issue(node, 'Model consumer belongs to an Agent or review stage')
          continue
        }
      } else {
        targetId = consumer.nodeId
        targetPortId = consumer.targetPortId
        const valid = consumer.kind === 'human'
          ? node.kind === 'human-task' && targetId === node.nodeId
          : (node.kind === 'capability' && targetId === node.nodeId) ||
            (node.kind === 'agent' && node.allowedNodeIds?.includes(targetId) &&
              nodes.get(targetId)?.toolOf === node.nodeId)
        if (!valid) {
          issue(node, 'Consumer outside the scoped stage or its authorized internal carrier')
          continue
        }
      }
      const matches = graph.edges.filter((edge) =>
        edge.from.nodeId === selector.sourceStageKey && edge.from.portId === selector.sourcePortId &&
        edge.to.nodeId === targetId && (targetPortId === undefined || edge.to.portId === targetPortId))
      if (matches.length !== 1)
        issue(node, 'Scoped selector must identify exactly one actual source-port to consumer edge')
    }
  }
  for (const edge of graph.edges) {
    const source = nodes.get(edge.from.nodeId)
    const target = nodes.get(edge.to.nodeId)
    if (source?.toolOf) issue(source, 'Internal tool output is consumed via its owner receipt, not a business edge')
    if (target?.toolOf && (edge.condition?.length || edge.otherwise))
      issue(target, 'Conditional routing belongs to business edges, not private tool inputs')
  }
  return issues
}
