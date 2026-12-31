// 撤销历史分段：tldraw 的变更默认累积到 pendingDiff，没有分段点时一次 Ctrl+Z
// 会回退多步操作。每个逻辑操作结束后同步打一个分段点（stop mark）。
// 不用 rAF/microtask 延迟：页面不可见时 rAF 不触发，会导致分段点丢失。
import type { Editor } from 'tldraw'

export function markUndoPoint(editor: Editor, name: string): void {
  editor.markHistoryStoppingPoint(name)
}

/** 画布业务历史：一次用户操作只撤销/重做一个文档分段。
 * tldraw 的选区也进入原生历史。右键预览、取消后点击空白等纯会话
 * 分段不能占用一次业务撤销。复用原栈并正常迁移到另一侧，不清栈、
 * 不 squash/bail，也不改变 tldraw 自身手势中使用的撤销行为。
 */
export function applyCanvasDocumentHistory(
  editor: Editor,
  direction: 'undo' | 'redo'
): 'document' | 'exhausted' | 'unobservable' {
  if (editor.getIsReadonly()) return 'exhausted'
  const available = (): boolean => (direction === 'undo' ? editor.canUndo() : editor.canRedo())
  let outcome: 'document' | 'exhausted' | 'unobservable' = 'exhausted'
  // 每次原生步都会消费一个分段或分段标记。只跨过确实未修改文档的步；
  // 如增量历史超界/不可观测则立即停止，绝不能误跨一项真实文档编辑。
  editor.run(() => {
    while (available()) {
      const epoch = editor.store.history.lastChangedEpoch
      if (direction === 'undo') editor.undo()
      else editor.redo()
      const changes = editor.store.history.getDiffSince(epoch)
      if (!Array.isArray(changes)) {
        outcome = 'unobservable'
        break
      }
      if (changes.some((diff) => editor.store.filterChangesByScope(diff, 'document') !== null)) {
        outcome = 'document'
        break
      }
    }
  })
  return outcome
}
