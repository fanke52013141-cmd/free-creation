import type { IndexKey, TLPageId, TLShapeId } from 'tldraw'
import { getNodeType } from '../nodes/registry'
import type { NodeCardShape } from './NodeCardShape'
import { isBackwardEdge, NODE_PORT_OUTSET, type EdgePoint } from './edge-geometry'
import type { FlowBuildPreviewLike } from './flow-build-preview-store'
import { canvasNodePortLayout } from './node-port-layout'

interface EdgeAnchorPair {
  start: EdgePoint
  end: EdgePoint
  backward: boolean
}

interface ScopedPorts {
  shape: NodeCardShape
  inIds: Set<string>
  outIds: Set<string>
}

const unresolved: ReadonlyMap<string, EdgeAnchorPair> = new Map()

/**
 * Only the compiler's new-to-new edges have the same authoritative config and default sizes
 * used by commitFlowGraph. Never guess an existing or runtime-resolved endpoint's final ports.
 * This projection touches only the preview and never creates a shape, scans the live canvas,
 * loads a composite manifest, or changes confirmation eligibility.
 */
export function compiledPreviewPortAnchors(
  preview: FlowBuildPreviewLike
): ReadonlyMap<string, EdgeAnchorPair> {
  if (preview.source !== 'graph' || !preview.edges.length) return unresolved
  const cards = new Map<string, ScopedPorts>()
  for (const node of preview.nodes) {
    const spec = getNodeType(node.type)
    // References to a composite manifest are verified only during actual confirmation.
    // Explicit size overrides are not part of the compiler's create shape contract.
    if (!spec || spec.contractVersion !== node.contractVersion || node.type === 'composite' ||
        node.w !== undefined || node.h !== undefined) continue
    const shape: NodeCardShape = {
      id: node.id as TLShapeId,
      typeName: 'shape',
      type: 'node-card',
      x: node.x,
      y: node.y,
      parentId: 'page:flow-preview' as TLPageId,
      index: 'a1' as IndexKey,
      rotation: 0,
      opacity: 1,
      isLocked: false,
      meta: {},
      props: {
        ...spec.defaultSize, nodeType: node.type, title: node.title, text: node.text, config: node.config,
        mediaId: '', mediaPath: '', mediaMime: '', exec: 'idle'
      }
    }
    cards.set(node.id, { shape, inIds: new Set(), outIds: new Set() })
  }
  for (const { from, to } of preview.edges) {
    if (from.portId) cards.get(from.nodeId)?.outIds.add(from.portId)
    if (to.portId) cards.get(to.nodeId)?.inIds.add(to.portId)
  }
  const known = new Map<string, EdgeAnchorPair>()
  preview.edges.forEach(({ from, to }, i) => {
    const source = cards.get(from.nodeId), target = cards.get(to.nodeId)
    if (!source || !target || !from.portId || !to.portId) return
    try {
      const fromOffset = canvasNodePortLayout(source.shape, 'out', source.outIds).offsets.get(from.portId)
      const toOffset = canvasNodePortLayout(target.shape, 'in', target.inIds).offsets.get(to.portId)
      if (fromOffset === undefined || toOffset === undefined) return
      const a = source.shape, b = target.shape
      known.set('data-' + i, {
        start: { x: a.x + a.props.w + NODE_PORT_OUTSET, y: a.y + fromOffset },
        end: { x: b.x - NODE_PORT_OUTSET, y: b.y + toOffset },
        backward: isBackwardEdge(a.x + a.props.w / 2, b.x + b.props.w / 2)
      })
    } catch {
      // A malformed or unresolved declaration only leaves an approximate preview.
      // The same authoritative submit validation still runs before any changes.
    }
  })
  return known
}
