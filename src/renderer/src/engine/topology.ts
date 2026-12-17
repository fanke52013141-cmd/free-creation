import type { CanvasEdge, CanvasNode } from '@shared/types'

type Graph = { nodes: CanvasNode[]; edges: CanvasEdge[] }

/**
 * Stable Kahn traversal. Missing endpoints do not add a dependency (old snapshots);
 * a real cycle returns null. Both execution and the graph benchmark use this function.
 */
export function topoSort(graph: Graph): CanvasNode[] | null {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]))
  const indegree = new Map(graph.nodes.map((node) => [node.id, 0]))
  const adjacency = new Map<string, Set<string>>()
  for (const { from, to } of graph.edges) {
    if (!byId.has(from.nodeId) || !byId.has(to.nodeId)) continue
    const next = adjacency.get(from.nodeId) ?? new Set<string>()
    if (next.has(to.nodeId)) continue
    indegree.set(to.nodeId, indegree.get(to.nodeId)! + 1)
    next.add(to.nodeId)
    adjacency.set(from.nodeId, next)
  }
  const queue = graph.nodes.filter((node) => indegree.get(node.id) === 0)
  for (let head = 0; head < queue.length; head += 1) {
    for (const next of adjacency.get(queue[head].id) ?? []) {
      indegree.set(next, indegree.get(next)! - 1)
      if (indegree.get(next) === 0) queue.push(byId.get(next)!)
    }
  }
  return queue.length === graph.nodes.length ? queue : null
}

export interface IterationBodyPlan {
  /** All descendants within this loop, including children of nested loops. */
  members: Set<string>
  /** Only these nodes are executed directly by each item. */
  order: string[]
  external: CanvasEdge[]
}

export interface IterationGraphPlan {
  byId: Map<string, CanvasNode>
  incoming: Map<string, CanvasEdge[]>
  /** Preserve the old input-form interpretation of a dangling source without adding a dependency. */
  preflightIncoming: ReadonlyMap<string, readonly CanvasEdge[]>
  outgoing: Map<string, CanvasEdge[]>
  bodies: Map<string, IterationBodyPlan>
  bodyIds: Set<string>
  order: CanvasNode[] | null
  invalidScope?: string
}

/**
 * Compile once per graph snapshot. Lift each outside dependency to the loop,
 * without adding a data edge or changing the order of packets within a port.
 * out-items is the boundary between per-item nodes and aggregate consumers.
 */
export function compileIterationGraph(graph: Graph): IterationGraphPlan {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]))
  const incoming = new Map<string, CanvasEdge[]>()
  const outgoing = new Map<string, CanvasEdge[]>()
  let hasDanglingInput = false
  for (const edge of graph.edges) {
    if (!byId.has(edge.to.nodeId)) continue
    if (!byId.has(edge.from.nodeId)) {
      hasDanglingInput = true
      continue
    }
    const inputs = incoming.get(edge.to.nodeId) ?? []
    inputs.push(edge)
    incoming.set(edge.to.nodeId, inputs)
    const outputs = outgoing.get(edge.from.nodeId) ?? []
    outputs.push(edge)
    outgoing.set(edge.from.nodeId, outputs)
  }
  // Typical snapshots share the dependency index. For a legacy dangling arrow,
  // index the raw edges in their original order just for input-form preview.
  const preflightIncoming = hasDanglingInput ? new Map<string, CanvasEdge[]>() : incoming
  if (hasDanglingInput) {
    for (const edge of graph.edges) {
      if (!byId.has(edge.to.nodeId)) continue
      const inputs = preflightIncoming.get(edge.to.nodeId) ?? []
      inputs.push(edge)
      preflightIncoming.set(edge.to.nodeId, inputs)
    }
  }
  const bodies = new Map<string, IterationBodyPlan>()
  const bodyIds = new Set<string>()
  const owners = new Map<string, string[]>()
  const dependencies: CanvasEdge[] = []
  for (const [id, edges] of outgoing) {
    if (byId.get(id)?.type !== 'iterate') continue
    const pending = edges.filter((e) => e.from.portId === 'out-item').map((e) => e.to.nodeId)
    if (!pending.length) continue
    const boundary = new Set(
      edges.filter((e) => e.from.portId === 'out-items').map((e) => e.to.nodeId)
    )
    const members = new Set<string>()
    while (pending.length > 0) {
      const nodeId = pending.pop()!
      if (members.has(nodeId)) continue
      members.add(nodeId)
      bodyIds.add(nodeId)
      const belongsTo = owners.get(nodeId) ?? []
      belongsTo.push(id)
      owners.set(nodeId, belongsTo)
      for (const edge of outgoing.get(nodeId) ?? []) {
        if (!boundary.has(edge.to.nodeId)) pending.push(edge.to.nodeId)
      }
    }
    const external: CanvasEdge[] = []
    for (const nodeId of members) {
      for (const edge of incoming.get(nodeId) ?? []) {
        if (members.has(edge.from.nodeId) || edge.from.nodeId === id) continue
        external.push(edge)
        dependencies.push({ ...edge, to: { nodeId: id, portId: '' } })
      }
    }
    bodies.set(id, { members, external, order: [] })
  }
  // Detect a shared body before lifting edges. Otherwise each loop would be
  // treated as the other's dependency and reported as an ordinary cycle.
  const plan: IterationGraphPlan = {
    byId,
    incoming,
    preflightIncoming,
    outgoing,
    bodies,
    bodyIds,
    order: null
  }
  const direct = new Map<string, IterationBodyPlan>()
  for (const [nodeId, scopes] of owners) {
    // Nested loops are legal, but two sibling loops sharing a mutable body are not.
    const owner = scopes.find((candidate) =>
      scopes.every((other) => candidate === other || bodies.get(other)!.members.has(candidate))
    )
    if (!owner) {
      plan.invalidScope = '同一个循环体节点不能同时属于两个独立循环，请拆分循环体'
      return plan
    }
    direct.set(nodeId, bodies.get(owner)!)
  }
  plan.order = topoSort(
    dependencies.length ? { nodes: graph.nodes, edges: graph.edges.concat(dependencies) } : graph
  )
  for (const node of plan.order ?? []) direct.get(node.id)?.order.push(node.id)
  return plan
}
