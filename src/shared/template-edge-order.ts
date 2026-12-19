// New ordinary templates retain the effective order at save time even when an
// old canvas only has ambiguous/equal ranks. The input list is the persisted
// semantic graph in its existing execution order (NOT alphabetical edge IDs).
import type { CanvasEdge } from './types'

export function templateEdgeOrder(edges: readonly CanvasEdge[]): CanvasEdge[] {
  const groups = new Map<string, CanvasEdge[]>()
  for (const edge of edges) {
    const key = JSON.stringify([edge.to.nodeId, edge.to.portId])
    const group = groups.get(key)
    if (group) group.push(edge)
    else groups.set(key, [edge])
  }
  const overrides = new Map<CanvasEdge, number>()
  for (const group of groups.values()) {
    if (group.length < 2 || (group.every(edge => Number.isSafeInteger(edge.connectOrder) &&
      edge.connectOrder! > 0 && edge.connectOrder! <= 999) && new Set(group.map(edge => edge.connectOrder)).size === group.length)) continue
    group.sort((a,b) => (a.connectOrder ?? Infinity) - (b.connectOrder ?? Infinity))
    group.forEach((edge,i) => overrides.set(edge,i+1))
  }
  return edges.map(edge => overrides.has(edge) ? {...edge,connectOrder:overrides.get(edge)!} : edge)
}
