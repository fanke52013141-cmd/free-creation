import type { Editor, TLShapeId } from 'tldraw'
import type { NodeCardShape } from '../canvas/NodeCardShape'
import { deriveCanvasNode, deriveGraph } from '../canvas/graph'
import {
  isCompositeBindingBusy,
  planCompositeInstanceBinding
} from '@shared/composite/instance-binding'
import { readCompositeInstanceManifest } from '@shared/composite/outputs'
import { planCompositeUpgrade, type CompositeConnectedPort } from '@shared/composite/upgrade'
import type { CompositeManifest } from '@shared/composite/manifest'
import { stableInputJson } from '@shared/engine/input-fingerprint'

export interface RebindingProjection {
  readonly snapshot: ReturnType<Editor['store']['getStoreSnapshot']>
  readonly graph: ReturnType<typeof deriveGraph>
  readonly original: ReturnType<Editor['store']['getStoreSnapshot']>
  readonly version: number
}
export interface RebindingProjectionHost {
  /** Must be the authoritative exclusive SaveCoordinator slot, not a second writer. */
  persist(projection: RebindingProjection): Promise<{ graphVersion: number }>
  ownsCanvas(expected: number): boolean
  recheckCompatibility?: (shape: NodeCardShape) => boolean
}
export type ProjectionOutcome =
  | { status: 'completed'; graphVersion: number; projection: RebindingProjection }
  | { status: 'unknown'; reason: 'reply-lost' | 'superseded' | 'invalid-receipt' }
  | { status: 'not-admitted'; reason: 'stale' | 'incompatible' }
  | { status: 'live-original-storage-failure' }

function compatible(editor: Editor, shape: NodeCardShape, next: CompositeManifest): boolean {
  const current = readCompositeInstanceManifest(shape)
  if (!current || isCompositeBindingBusy(shape)) return false
  const connected: CompositeConnectedPort[] = []
  for (const edge of deriveGraph(editor).edges) {
    if (edge.from.nodeId === shape.id) {
      const port = current.outputs.find((p) => 'out-' + p.id === edge.from.portId)
      if (!port) return false
      connected.push({
        dir: 'out',
        portId: edge.from.portId,
        type: port.type,
        cardinality: port.cardinality,
        nodeId: edge.to.nodeId,
        edgeId: edge.id
      })
    }
    if (edge.to.nodeId === shape.id) {
      const port = current.inputs.find((p) => 'in-' + p.id === edge.to.portId)
      if (!port) return false
      connected.push({
        dir: 'in',
        portId: edge.to.portId,
        type: port.type,
        cardinality: port.cardinality,
        nodeId: edge.from.nodeId,
        edgeId: edge.id
      })
    }
  }
  return planCompositeUpgrade(current, next, connected).ok
}

/** The published fixed graph tree is immutable. A later incident edit may
 * invalidate an input-group/default judgment made by the authoritative main
 * preview. Keep all unrelated edits, but do not install the projection when
 * the actual incident links or either peer's contract changed mid-commit. */
function incidentWitness(graph: ReturnType<typeof deriveGraph>, id: string): string {
  const related = graph.edges.filter((edge) => edge.from.nodeId === id || edge.to.nodeId === id)
  const peers = related
    .map((edge) => {
      const other = edge.from.nodeId === id ? edge.to : edge.from
      const node = graph.nodes.find((n) => n.id === other.nodeId)
      return {
        edge,
        peer: node
          ? {
              type: node.type,
              config: node.params.config,
              port: node.ports.find((p) => p.id === other.portId)
            }
          : null
      }
    })
    .sort((a, b) => a.edge.id.localeCompare(b.edge.id))
  return stableInputJson(peers)
}

/** Failed/unknown writes never mutate live history. A receipt is
 * necessary (not sufficient) to install the one real binding change. Caller
 * must serialize the projection with normal saving and reconcile durable facts
 * for unknown results. GUI and external single-version binding share this path. */
export async function commitProjectedRebinding(
  editor: Editor,
  nodeId: TLShapeId,
  next: CompositeManifest,
  contentHash: string,
  version: number,
  host: RebindingProjectionHost
): Promise<ProjectionOutcome> {
  const before = editor.getShape<NodeCardShape>(nodeId)
  if (!before || before.props.nodeType !== 'composite' || !host.ownsCanvas(version))
    return { status: 'not-admitted', reason: 'stale' }
  const isCompatible = (shape: NodeCardShape): boolean =>
    !isCompositeBindingBusy(shape) &&
    (host.recheckCompatibility?.(shape) ?? compatible(editor, shape, next))
  if (!isCompatible(before)) return { status: 'not-admitted', reason: 'incompatible' }
  const changes = planCompositeInstanceBinding(before, next, contentHash)
  const staged = {
    ...before,
    props: { ...before.props, ...changes.props },
    meta: changes.meta
  } as NodeCardShape
  const original = editor.store.getStoreSnapshot('document')
  const graph = deriveGraph(editor)
  const originalIncident = incidentWitness(graph, nodeId)
  const projection: RebindingProjection = {
    original,
    version,
    snapshot: { ...original, store: { ...original.store, [nodeId]: staged } },
    graph: {
      ...graph,
      nodes: graph.nodes.map((n) => (n.id === nodeId ? deriveCanvasNode(staged) : n))
    }
  }
  let receipt: { graphVersion: number }
  // An exception is not a failed-write proof: main may already have persisted it.
  try {
    receipt = await host.persist(projection)
  } catch {
    return { status: 'unknown', reason: 'reply-lost' }
  }
  if (!Number.isSafeInteger(receipt?.graphVersion) || receipt.graphVersion !== version + 1)
    return { status: 'unknown', reason: 'invalid-receipt' }
  const current = editor.getShape<NodeCardShape>(nodeId)
  if (
    !host.ownsCanvas(version) ||
    !current ||
    current.props.nodeType !== 'composite' ||
    current.props.config !== before.props.config ||
    !isCompatible(current) ||
    incidentWitness(deriveGraph(editor), nodeId) !== originalIncident
  )
    return { status: 'unknown', reason: 'superseded' }
  // Use the latest shape, never overwrite a title, move, or other independent
  // editing that legitimately entered the editor during the disk transaction.
  editor.markHistoryStoppingPoint('before-confirmed-rebinding')
  editor.updateShape({
    id: nodeId,
    type: 'node-card',
    ...planCompositeInstanceBinding(current, next, contentHash)
  } as never)
  editor.markHistoryStoppingPoint('confirmed-rebinding')
  return { status: 'completed', graphVersion: receipt.graphVersion, projection }
}
