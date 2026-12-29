import type { CanvasEdge } from '../types'

/** Capture both endpoints, not merely an arrow ID (the scene semantic digest excludes arrow IDs).
 * A child assignment can also own tool edges: never publish those as the Agent's own inputs. */
export function freezePublicationInputs(
  edges: readonly CanvasEdge[], receiver: string, admitted: readonly string[]
): CanvasEdge[] {
  const ids = new Set(admitted)
  return edges.filter(e => e.to.nodeId === receiver && ids.has(e.id)).map(e => ({
    id: e.id, from: { ...e.from }, to: { ...e.to },
    ...(e.connectOrder === undefined ? {} : {connectOrder: e.connectOrder})
  }))
}

/** On replay validate the frozen wires before using any saved source or asking for a task reply.
 * A present empty array means no incoming wire was admitted; undefined is handled by the caller. */
export function matchPublicationInputs(
  live: readonly CanvasEdge[], receiver: string, frozen: readonly CanvasEdge[]
): boolean {
  const byId = new Map(live.map(e => [e.id, e]))
  const ids = new Set(frozen.map(e => e.id))
  if (byId.size !== live.length || ids.size !== frozen.length) return false
  const effectiveOrder = live.filter(e => ids.has(e.id))
  if (effectiveOrder.length !== frozen.length || effectiveOrder.some((e, i) => e.id !== frozen[i].id)) return false
  return frozen.every(e => {
    const saved = byId.get(e.id)
    return !!saved && e.to.nodeId === receiver && saved.to.nodeId === receiver &&
      e.to.portId === saved.to.portId && e.from.nodeId === saved.from.nodeId &&
      e.from.portId === saved.from.portId && e.connectOrder === saved.connectOrder
  })
}
