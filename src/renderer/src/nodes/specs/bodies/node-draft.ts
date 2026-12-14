import type { FocusEvent, KeyboardEvent } from 'react'

export const NODE_DRAFT_KEYS = '点击外部或 Ctrl/⌘ + Enter 保存，Esc 取消'

/**
 * 结束编辑会同步引发失焦。先标记本次编辑已经结束，再关闭编辑器，
 * 否则 onBlur 的旧闭包可能把刚刚取消的草稿二次提交。
 */
export function finishNodeDraft(
  event: KeyboardEvent<HTMLTextAreaElement>,
  cancel: () => void,
  commit: () => void
): boolean {
  if (event.nativeEvent.isComposing) return true
  const escape = event.key === 'Escape'
  if (!escape && !(event.key === 'Enter' && (event.ctrlKey || event.metaKey))) return false
  event.preventDefault()
  event.stopPropagation()
  // 某些调用方会在校验不通过时保留原编辑器。下一次真实输入应恢复失焦保存。
  const field = event.currentTarget
  if (field.dataset.draftFinished !== 'true') {
    field.dataset.draftFinished = 'true'
    field.addEventListener(
      'input',
      () => {
        delete field.dataset.draftFinished
      },
      { once: true }
    )
  }
  if (escape) cancel()
  else commit()
  return true
}

export function blurNodeDraft(event: FocusEvent<HTMLTextAreaElement>, commit: () => void): void {
  if (event.currentTarget.dataset.draftFinished !== 'true') commit()
}
