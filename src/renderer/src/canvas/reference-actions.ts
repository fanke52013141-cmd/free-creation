import { useValue, type Editor, type TLShapeId } from 'tldraw'
import type { GraphPatchOp } from '@shared/agent-access/graph-ops'
import type { ConnectedNodeInput } from './graph'
import { planGraphPatch } from './graph-patch'
import { markUndoPoint } from './history'
import { nodePageIndex } from './node-page-index'
import type { NodeCardShape } from './NodeCardShape'

function canRemoveReferences(editor: Editor, nodeId: TLShapeId): boolean {
  const node = editor.getShape<NodeCardShape>(nodeId)
  return node?.type === 'node-card' && !editor.getIsReadonly() &&
    !editor.isShapeOrAncestorLocked(nodeId) && !['pending', 'queued', 'running'].includes(node.props.exec)
}

export function useCanRemoveReferences(editor: Editor, nodeId: TLShapeId): boolean {
  return useValue('can disconnect input references', () => canRemoveReferences(editor, nodeId), [editor, nodeId])
}

export function removeNodeReferences(
  editor: Editor,
  nodeId: TLShapeId,
  inputs: readonly ConnectedNodeInput[],
  text?: string
): boolean {
  if (!canRemoveReferences(editor, nodeId)) return false
  const incoming = (nodePageIndex(editor).orderedIncomingByNode.get(nodeId) ?? [])
    .filter((edge) => !edge.iterationProvenance)
  const matches = (edge: (typeof incoming)[number], input: ConnectedNodeInput): boolean =>
    edge.startId === input.sourceNodeId && edge.fromPort === input.sourcePortId && edge.toPort === input.targetPortId
  if (inputs.some((input) => !incoming.some((edge) => edge.arrowId === input.edgeId && matches(edge, input)))) return false
  // Older projects can have duplicate arrows for one displayed reference.
  const edges = incoming.filter((edge) => inputs.some((input) => matches(edge, input)))
  if (edges.some((edge) => editor.isShapeOrAncestorLocked(edge.arrowId))) return false
  const ops: GraphPatchOp[] = edges.map(({ arrowId }) => ({ action: 'edge.delete', edgeId: arrowId }))
  if (text !== undefined) ops.push({ action: 'node.update', nodeId, text })
  if (!ops.length) return false
  const result = planGraphPatch(editor, ops, [])
  if (!result.ok) return false
  markUndoPoint(editor, 'remove-reference')
  editor.run(() => result.plan.apply(editor))
  markUndoPoint(editor, 'remove-reference')
  return true
}
