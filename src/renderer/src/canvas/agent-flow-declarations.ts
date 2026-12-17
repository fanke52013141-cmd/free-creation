import { computed, type Computed, type Editor } from 'tldraw'
import type { NodeCardShape } from './NodeCardShape'
import { getNodeType, getNodePorts } from '../nodes/registry'
import { deriveGraph } from './graph'
import {
  resolveFlowDeclaration,
  type FlowControlRelation,
  type FlowDeclarationNode,
  type FlowDeclarationEdge
} from '@shared/agent-flow/declarations'
import { nodePageIndex, type NodePageIndex } from './node-page-index'

export function canvasFlowDeclarations(editor: Editor): {
  nodes: FlowDeclarationNode[]
  shapes: NodeCardShape[]
  edges: FlowDeclarationEdge[]
} {
  const shapes = editor
    .getCurrentPageShapes()
    .filter((shape): shape is NodeCardShape => shape.type === 'node-card')
  return {
    shapes,
    nodes: shapes.map((shape) => ({
      id: shape.id,
      type: shape.props.nodeType,
      config: shape.props.config,
      outputPortIds: getNodeType(shape.props.nodeType)
        ? getNodePorts(getNodeType(shape.props.nodeType)!, shape).out.map((port) => port.id)
        : []
    })),
    edges: deriveGraph(editor).edges
  }
}

type ShapeRecord = {
  typeName?: string
  type?: string
  parentId?: string
  props?: { nodeType?: string; config?: string }
}

function controlConfigChanged(diff: unknown): boolean {
  if (!diff || typeof diff !== 'object' || !('updated' in diff)) return true
  const updates = Object.values(diff.updated as Record<string, [ShapeRecord, ShapeRecord]>)
  return updates.some(([before, after]) => {
    if (after.typeName !== 'shape') return false
    // A container can bring its descendants into or out of the current page.
    if (before.parentId !== after.parentId) return true
    return after.type === 'node-card' && before.props?.config !== after.props?.config
  })
}

interface ControlDeclarationFrame {
  pageId: string
  topology: NodePageIndex
  relations: readonly FlowControlRelation[]
}

const relationFrames = new WeakMap<Editor, Computed<ControlDeclarationFrame>>()

function resolveCanvasControlRelations(editor: Editor): readonly FlowControlRelation[] {
  const graph = canvasFlowDeclarations(editor)
  return graph.nodes.flatMap(
    (node) => resolveFlowDeclaration(node, graph.nodes, graph.edges).relations
  )
}

/** The overlay is a projection of the same declarations as the inspector. Only
 * the overlay's final relation list is cached; inspector validation stays live. */
export function canvasControlRelations(editor: Editor): readonly FlowControlRelation[] {
  const history = editor.store?.history
  if (!history?.getDiffSince) return resolveCanvasControlRelations(editor)
  let frame = relationFrames.get(editor)
  if (!frame) {
    frame = computed<ControlDeclarationFrame>('canvas control declarations', (previous, epoch) => {
      history.get()
      const pageId = editor.getCurrentPageId()
      const topology = nodePageIndex(editor)
      if (
        previous &&
        typeof previous === 'object' &&
        'pageId' in previous &&
        previous.pageId === pageId &&
        previous.topology === topology
      ) {
        const changes = history.getDiffSince(epoch)
        if (Array.isArray(changes) && !changes.some(controlConfigChanged)) return previous
      }
      return { pageId, topology, relations: resolveCanvasControlRelations(editor) }
    })
    relationFrames.set(editor, frame)
  }
  return frame.get().relations
}
