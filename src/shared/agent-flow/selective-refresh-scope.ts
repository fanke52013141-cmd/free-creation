import {
  deriveFlowReviewBindings,
  loopBodyInfo,
  type FlowEdge,
  type FlowGraph,
  type FlowNode
} from './flow-graph'
import { compileFixedOrderRouting, flowRouteState, nextReadyNodes } from './flow-graph-router'
import { flowBusinessGraph } from './scoped-graph-contract'
import type { FlowStage, StageCondition, StageEntryFacts } from './stage-contracts'

type RoutingGraph = ReturnType<typeof compileFixedOrderRouting>
export type RefreshDefinition =
  { kind: 'graph'; graph: FlowGraph } | { kind: 'fixed-order'; stages: readonly FlowStage[] }

export interface RefreshFacts {
  /** Main-only scope facts, read from the persisted parent and verified fixed references. */
  stageFacts: StageEntryFacts
  executionSkipped: ReadonlySet<string>
  loopIterations: Readonly<Record<string, number>>
  isRequiredInput?: (nodeId: string, portId: string) => boolean
}

type Reason =
  | 'data'
  | 'selector'
  | 'condition'
  | 'otherwise'
  | 'review'
  | 'loop'
  | 'loop-member'
  | 'fixed-order'
interface Dependency {
  from: string
  to: string
  reason: Reason
  edge?: FlowEdge
}

interface DefinitionIndex {
  graph: RoutingGraph
  dependencies: Dependency[]
  stageNode: (key: string) => string
  nodes: Map<string, FlowNode>
}

const conditionSource = (condition: StageCondition): string =>
  condition.kind === 'review-passed' ? condition.reviewNodeId : condition.stageKey

function indexDefinition(definition: RefreshDefinition): DefinitionIndex {
  const graph =
    definition.kind === 'graph'
      ? flowBusinessGraph(definition.graph)
      : compileFixedOrderRouting(definition.stages)
  const nodes = new Map(graph.nodes.map((node) => [node.nodeId, node]))
  const stageKeys = new Map(
    definition.kind === 'fixed-order'
      ? definition.stages.map((stage) => [stage.stageKey, stage.nodeId])
      : []
  )
  const stageNode = (key: string): string => stageKeys.get(key) ?? key
  const dependencies: Dependency[] = []
  const connect = (from: string, to: string, reason: Reason, edge?: FlowEdge): void => {
    if (nodes.has(from) && nodes.has(to) && from !== to)
      dependencies.push({ from, to, reason, ...(edge ? { edge } : {}) })
  }
  for (const edge of graph.edges) {
    connect(
      edge.from.nodeId,
      edge.to.nodeId,
      definition.kind === 'fixed-order' ? 'fixed-order' : 'data',
      edge
    )
    for (const condition of edge.condition ?? [])
      connect(conditionSource(condition), edge.to.nodeId, 'condition', edge)
    if (edge.otherwise) {
      for (const sibling of graph.edges) {
        if (sibling.from.nodeId !== edge.from.nodeId) continue
        for (const condition of sibling.condition ?? [])
          connect(conditionSource(condition), edge.to.nodeId, 'otherwise', edge)
      }
    }
  }
  if (definition.kind === 'graph') {
    for (const node of graph.nodes) {
      for (const selector of [
        ...(node.inputs?.selectors ?? []),
        ...(node.scopedInputs?.selectors ?? [])
      ])
        connect(selector.sourceStageKey, node.nodeId, 'selector')
      if (node.inputs?.summarySelector)
        connect(node.inputs.summarySelector.sourceStageKey, node.nodeId, 'selector')
      for (const condition of node.loop?.exitCondition ?? [])
        connect(conditionSource(condition), node.nodeId, 'loop')
      if (node.kind === 'review') {
        const binding = deriveFlowReviewBindings(definition.graph, node)
        if (binding.responsibleNodeId) connect(binding.responsibleNodeId, node.nodeId, 'review')
        for (const source of binding.subjectSources) {
          const owner = definition.graph.nodes.find((n) => n.nodeId === source.nodeId)?.toolOf
          connect(owner ?? source.nodeId, node.nodeId, 'review')
        }
        for (const gated of binding.gatedNodeIds) connect(node.nodeId, gated, 'review')
      }
    }
    for (const { carrierId, body } of loopBodyInfo(graph).values()) {
      for (const nodeId of body) {
        connect(carrierId, nodeId, 'loop-member')
        connect(nodeId, carrierId, 'loop-member')
      }
    }
  }
  return { graph, dependencies, nodes, stageNode }
}

/** Pure conservative impact. Display the edited stage, but never implicitly schedule it. */
export function selectiveRefreshImpact(definition: RefreshDefinition, target: string): string[] {
  const index = indexDefinition(definition)
  target = index.stageNode(target)
  if (!index.nodes.has(target)) throw Error('FLOW_STAGE_MISSING')
  const impacted = new Set([target])
  for (const id of impacted) {
    for (const dependency of index.dependencies) {
      if (dependency.from === id) impacted.add(dependency.to)
    }
  }
  return index.graph.nodes.filter((node) => impacted.has(node.nodeId)).map((node) => node.nodeId)
}

export interface RefreshScopePlan {
  /** Stable business node order from the definition, never private carrier IDs. */
  selected: string[]
  /** Additional stale prerequisites; possible conditional branches need explicit consent too. */
  required: string[]
  approvedCandidate: string[]
  retainedStale: string[]
  /** Runtime wave intersected with the calculated candidate; must be checked again before dispatch. */
  ready: string[]
  skipped: string[]
  reasons: Array<{ nodeId: string; neededBy: string; reason: Reason }>
  blockers: Array<{ nodeId: string; code: string; alternatives?: string[] }>
}

/**
 * Calculate only intent/scope. No scheduling, model invocation, persistent mutation or payment.
 * The same function is rerun against new authority after each completed stage. Guards consuming
 * this result must compare the full persisted admission scope; no new dependency grants itself.
 */
export function planSelectiveRefresh(
  definition: RefreshDefinition,
  staleNodes: readonly string[],
  selectedNodes: readonly string[],
  snapshot: RefreshFacts
): RefreshScopePlan {
  const index = indexDefinition(definition)
  const { graph, nodes, dependencies } = index
  // Durable refresh/selection identifiers are physical business node IDs. Fixed
  // order stage keys are resolved only at the impact entrypoint (separate type).
  const stale = new Set(staleNodes)
  const requested = [...selectedNodes]
  if (
    stale.size !== staleNodes.length ||
    [...stale].some((id) => !nodes.has(id)) ||
    !requested.length ||
    new Set(requested).size !== requested.length ||
    requested.some((id) => !stale.has(id) || !nodes.has(id))
  )
    throw Error('FLOW_REFRESH_SCOPE_INVALID')

  // Callers may hand us the pre-refresh facts, including historical outputs and reviews.
  // Discard these here, rather than depending on all future callers to remember the filter.
  const facts: StageEntryFacts = {
    deliveries: snapshot.stageFacts.deliveries.filter((d) => !stale.has(d.nodeId)),
    reviews: snapshot.stageFacts.reviews.filter((r) => !stale.has(r.nodeId))
  }
  const valid = new Set(facts.deliveries.map((d) => d.nodeId))
  const executionSkipped = new Set([...snapshot.executionSkipped].filter((id) => !stale.has(id)))
  const iterations = Object.fromEntries(
    Object.entries(snapshot.loopIterations).filter(([id]) => !stale.has(id))
  )
  const route = flowRouteState(
    graph,
    facts,
    valid,
    iterations,
    snapshot.isRequiredInput,
    executionSkipped
  )
  const next = nextReadyNodes(
    graph,
    facts,
    valid,
    iterations,
    snapshot.isRequiredInput,
    executionSkipped
  )
  const approved = new Set(requested)
  const selected = new Set(requested)
  const reasons: RefreshScopePlan['reasons'] = []
  const blockers: RefreshScopePlan['blockers'] = next.ambiguous.map((nodeId) => ({
    nodeId,
    code: 'FLOW_BRANCH_AMBIGUOUS'
  }))
  const missingByNode = new Map<string, Set<string>>()
  const addBlock = (nodeId: string, code: string, alternatives?: string[]): void => {
    if (!blockers.some((b) => b.nodeId === nodeId && b.code === code))
      blockers.push({ nodeId, code, ...(alternatives ? { alternatives } : {}) })
  }
  // Reject a torn loop snapshot even if an old body's output happens to satisfy
  // the selected exit. D4 must invalidate every member together.
  for (const [carrierId, { body }] of loopBodyInfo(graph)) {
    const members = new Set([carrierId, ...body])
    if ([...members].some((id) => stale.has(id)) && [...members].some((id) => !stale.has(id)))
      addBlock(carrierId, 'FLOW_REFRESH_LOOP_SCOPE_INCOMPLETE')
  }
  const requiredSelectors = (node: FlowNode, from: string): boolean => {
    const legacy = node.inputs?.selectors ?? []
    const scoped = node.scopedInputs?.selectors ?? []
    return (
      [...legacy, ...scoped].some(
        (selector) => selector.sourceStageKey === from && selector.required
      ) ||
      (node.inputs?.summarySelector?.sourceStageKey === from &&
        node.inputs.summarySelector.required === true)
    )
  }
  const order = (items: ReadonlySet<string>): string[] =>
    graph.nodes.filter((node) => items.has(node.nodeId)).map((node) => node.nodeId)
  const require = (dependency: Dependency): void => {
    const { from, to, reason } = dependency
    if (reason === 'loop-member' || (reason === 'loop' && sameBody(from, to))) {
      // Restart is an indivisible bounded component. Reusing a clean member's
      // previous-round output in a new partial loop is not safe.
      if (!stale.has(from)) addBlock(to, 'FLOW_REFRESH_LOOP_SCOPE_INCOMPLETE')
      else {
        approved.add(from)
        reasons.push({ nodeId: from, neededBy: to, reason })
      }
      return
    }
    if (route.settled.has(from)) return
    if (route.skipped.has(from)) {
      // A dead data path may be legitimately absent. Required selectors/review
      // cannot be replaced with an older version that happened to have data.
      if (reason === 'review' || (reason === 'selector' && requiredSelectors(nodes.get(to)!, from)))
        addBlock(to, 'FLOW_REFRESH_REQUIRED_INPUT_MISSING')
      return
    }
    if (!stale.has(from)) {
      addBlock(to, 'FLOW_REFRESH_REQUIRED_INPUT_MISSING')
      return
    }
    approved.add(from)
    reasons.push({ nodeId: from, neededBy: to, reason })
    const missing = missingByNode.get(to) ?? new Set<string>()
    missing.add(from)
    missingByNode.set(to, missing)
  }
  const bodyMember = new Map<string, string>()
  for (const [carrierId, body] of loopBodyInfo(graph)) {
    bodyMember.set(carrierId, carrierId)
    for (const member of body.body) bodyMember.set(member, carrierId)
  }
  const sameBody = (a: string, b: string): boolean =>
    bodyMember.has(a) && bodyMember.get(a) === bodyMember.get(b)

  for (const id of approved) {
    if (route.skipped.has(id)) continue
    const node = nodes.get(id)!
    const incoming = dependencies.filter((d) => d.to === id)
    // The original router decides satisfaction/dead paths, including execution-skip
    // and otherwise. Respect any-join when a current branch is already available.
    const direct = graph.edges.filter(
      (e) =>
        e.to.nodeId === id &&
        // Body-to-carrier edge is previous-round input, not a first-round prerequisite.
        !(node.loop?.body && sameBody(e.from.nodeId, id))
    )
    const pending = direct.filter((e) => route.edgeState(e) === 'pending')
    const available = direct.some((e) => ['satisfied', 'absent'].includes(route.edgeState(e)))
    let candidates = pending
    if ((node.joinPolicy ?? 'all') === 'any') {
      if (available) candidates = []
      else if (pending.length > 1) {
        const selectedEdges = pending.filter((e) => selected.has(e.from.nodeId))
        // Do not secretly choose a branch or execute every competing branch.
        if (!selectedEdges.length) {
          addBlock(
            id,
            'FLOW_REFRESH_ANY_CHOICE_REQUIRED',
            order(new Set(pending.map((e) => e.from.nodeId)))
          )
          candidates = []
        } else candidates = selectedEdges
      }
    }
    for (const dependency of incoming) {
      if (dependency.edge) {
        if (!candidates.includes(dependency.edge)) continue
      } else if (dependency.reason === 'selector' && !requiredSelectors(node, dependency.from)) {
        // A missing optional selector isn't permission to rerun another branch.
        continue
      }
      require(dependency)
    }
  }

  // Loop members are approved as a bounded component, but the original round router
  // still decides which member can run first. Do not require every cycle member up front.
  const ready = new Set(
    next.ready.filter((id) => approved.has(id) && (missingByNode.get(id)?.size ?? 0) === 0)
  )
  // Reviews are driven by the coordinator review controller, which must apply the
  // same per-wave scope even when it doesn't come through ordinary dispatch.
  return {
    selected: order(selected),
    required: order(new Set([...approved].filter((id) => !selected.has(id)))),
    approvedCandidate: order(approved),
    retainedStale: order(new Set([...stale].filter((id) => !approved.has(id)))),
    ready: order(ready),
    skipped: order(new Set([...approved].filter((id) => route.skipped.has(id)))),
    reasons: reasons.filter(
      (r, i) =>
        reasons.findIndex(
          (x) => x.nodeId === r.nodeId && x.neededBy === r.neededBy && x.reason === r.reason
        ) === i
    ),
    blockers
  }
}

/** A newly required scope member is a new user decision, never a scheduling hint. */
export function approvedRefreshWave(
  plan: RefreshScopePlan,
  frozenApprovedNodes: readonly string[]
): string[] {
  const frozen = new Set(frozenApprovedNodes)
  if (plan.blockers.length) throw Error(plan.blockers[0].code)
  if (plan.approvedCandidate.some((id) => !frozen.has(id)))
    throw Error('FLOW_REFRESH_SCOPE_CHANGED')
  return plan.ready.filter((id) => frozen.has(id))
}
