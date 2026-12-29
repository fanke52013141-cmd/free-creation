import type { Editor, TLShapeId } from 'tldraw'
import type { NodeCardShape } from '../canvas/NodeCardShape'
import { rollbackOwnedBinding } from './rollback-binding'
import { isCompositeBindingBusy } from '@shared/composite/instance-binding'

// The external upgrade operation is one fixed-binding change. Until its save
// barrier succeeds it is not a committed upgrade, even on the visible canvas.
export async function saveAgentRebinding(
  editor: Editor, nodeId: TLShapeId, apply: () => void, save: () => Promise<void>
): Promise<void> {
  const before = editor.getShape<NodeCardShape>(nodeId)
  if (!before || before.props.nodeType !== 'composite') throw new Error('COMPOSITE_INSTANCE_MISSING')
  const mark = editor.markHistoryStoppingPoint('agent-upgrade-start')
  apply()
  const applied = editor.getShape<NodeCardShape>(nodeId)
  const epoch = editor.store.history.get()
  try {
    await save()
  } catch (failure) {
    // A later edit is not part of our transaction. Bail globally only while
    // the same document epoch is still current; otherwise restore only owned
    // binding/result fields. Never resurrect a deleted node or a newer run.
    const current = editor.getShape<NodeCardShape>(nodeId)
    if (current && !isCompositeBindingBusy(current)) {
      if (epoch === editor.store.history.get() && current === applied) {
        editor.bailToMark(mark)
      } else if (applied) {
        const restored = rollbackOwnedBinding(before, applied, current)
        if (restored) editor.store.put([restored])
      }
    }
    throw failure
  }
}
