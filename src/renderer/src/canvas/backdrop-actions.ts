import type { Editor, TLShapeId } from 'tldraw'
import type { GraphPatchOp } from '@shared/agent-access/graph-ops'
import { toast } from '../stores/toast'
import { planGraphPatch } from './graph-patch'

type BackdropAction = Extract<GraphPatchOp, { action: `backdrop.${string}` }>

export function applyBackdropAction(
  editor: Editor,
  op: BackdropAction | BackdropAction[]
): boolean {
  const operations = Array.isArray(op) ? op : [op]
  const result = planGraphPatch(editor, operations, [])
  if (!result.ok) {
    toast('无法更新背景板')
    return false
  }
  editor.markHistoryStoppingPoint(operations[0]?.action ?? 'backdrop.update')
  editor.run(() => result.plan.apply(editor))
  editor.markHistoryStoppingPoint('backdrop-complete')
  if (!Array.isArray(op) && op.action === 'backdrop.create') editor.select(op.backdropId as TLShapeId)
  return true
}
