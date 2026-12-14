import type { Editor } from 'tldraw'
import { useResourceQueue } from './resource-queue'

// Undo can recreate the very same tldraw ID. A deleted incarnation stays invalid.
const owners = new WeakMap<Editor, Map<string, object>>()

export function nodeLifetime(editor: Editor, nodeId: string): () => boolean {
  const nodes = owners.get(editor) ?? new Map<string, object>()
  owners.set(editor, nodes)
  const incarnation = nodes.get(nodeId) ?? {}
  nodes.set(nodeId, incarnation)
  return () => owners.get(editor) === nodes && nodes.get(nodeId) === incarnation
}

/** A snapshot replacement may suppress individual tldraw delete events. */
export function invalidateNodeLifetimes(editor: Editor): void {
  owners.delete(editor)
}

export function invalidateNode(editor: Editor, projectId: string, nodeId: string): void {
  owners.get(editor)?.delete(nodeId)
  for (const task of useResourceQueue.getState().tasks)
    if (task.projectId === projectId && task.ownerNodeId === nodeId) task.cancel()
}
