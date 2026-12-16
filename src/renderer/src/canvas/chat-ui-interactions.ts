import { useEffect, useLayoutEffect, useRef, useState, type RefObject, type UIEvent } from 'react'
import type { ChatImageAttachment, ChatMessage } from '@shared/types'
import { useConfirmStore } from '../stores/confirm'

/** Follow live output only while the reader is near the end, or has sent a new turn. */
export function useChatThreadScroll(
  sessionId: string,
  messages: ChatMessage[],
  running: boolean
): { scrollRef: RefObject<HTMLElement | null>; onScroll: (event: UIEvent<HTMLElement>) => void } {
  const scrollRef = useRef<HTMLElement>(null)
  const follow = useRef(true)
  const lastUserIndex = messages.findLastIndex((message) => message.role === 'user')
  const latest = messages.at(-1)
  const anchor = useRef({ sessionId, lastUserIndex })
  useLayoutEffect(() => {
    if (sessionId !== anchor.current.sessionId || lastUserIndex > anchor.current.lastUserIndex)
      follow.current = true
    anchor.current = { sessionId, lastUserIndex }
    const element = scrollRef.current
    if (element && follow.current) element.scrollTop = element.scrollHeight
  }, [sessionId, lastUserIndex, messages.length, latest, running])
  return {
    scrollRef,
    onScroll: ({ currentTarget: element }) => {
      follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 36
    }
  }
}

/** Both surfaces use the same blocking confirmation and cancellation/focus policy. */
export async function confirmChatEdit(removed: number): Promise<boolean> {
  if (removed <= 0) return true
  return useConfirmStore.getState().confirm({
    title: '确认截断后续对话',
    message: '会删除之后 ' + removed + ' 条对话，并用修改后的上下文重新生成回复。此操作不能撤销。',
    cancelText: '返回修改',
    confirmText: '保存并重新生成',
    danger: true
  })
}

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'

export function keepChatTabInside(
  event: Pick<KeyboardEvent, 'shiftKey' | 'preventDefault'>,
  scope: HTMLElement
): void {
  const items = Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (item) =>
      item.tabIndex >= 0 &&
      !item.closest('[hidden], [inert]') &&
      item.getClientRects().length > 0 &&
      getComputedStyle(item).visibility === 'visible'
  )
  const first = items[0] ?? scope
  const last = items.at(-1) ?? scope
  if (!scope.contains(document.activeElement) || document.activeElement === scope) {
    event.preventDefault()
    ;(event.shiftKey ? last : first).focus()
  } else if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}

export function useChatImagePreview(): {
  preview: ChatImageAttachment | null
  openPreview: (image: ChatImageAttachment) => void
  closePreview: () => void
} {
  const [preview, setPreview] = useState<ChatImageAttachment | null>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const open = preview !== null
  useEffect(() => {
    if (!open) return
    return () => {
      const target = returnFocus.current
      if (target?.isConnected) target.focus({ preventScroll: true })
      returnFocus.current = null
    }
  }, [open])
  return {
    preview,
    openPreview: (image) => {
      returnFocus.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null
      setPreview(image)
    },
    closePreview: () => setPreview(null)
  }
}

/** A restored inline draft can be above the viewport after changing surfaces. */
export function useChatEditFocus(
  sessionId: string,
  index: number | null
): RefObject<HTMLTextAreaElement | null> {
  const editor = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const field = editor.current
    if (index === null || !field) return
    field.focus({ preventScroll: true })
    field.scrollIntoView({ block: 'nearest' })
    field.setSelectionRange(field.value.length, field.value.length)
  }, [sessionId, index])
  return editor
}
