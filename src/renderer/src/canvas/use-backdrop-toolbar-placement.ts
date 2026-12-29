import { useLayoutEffect, useRef, type RefObject } from 'react'
import { react, type Editor, type TLShapeId } from 'tldraw'

/** Keep the selection island at its normal position unless it obscures the chosen
 * board's title or tools. Only the island moves; never move the camera or the board. */
export function useBackdropToolbarPlacement(
  editor: Editor,
  backdropId: TLShapeId | undefined
): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const bar = ref.current
    const host = bar?.parentElement
    if (!bar || !host || !backdropId) return

    let frame = 0
    let shift = 0
    const place = (): void => {
      const header = host.querySelector<HTMLElement>(
        `[data-canvas-backdrop="${CSS.escape(backdropId)}"] .backdrop-controls`
      )
      const box = bar.getBoundingClientRect()
      const anchor = box.top - shift
      const title = header?.getBoundingClientRect()
      const gap = 8
      let next = 0
      if (title && box.left < title.right && box.right > title.left &&
        anchor < title.bottom + gap && anchor + box.height > title.top - gap) {
        const area = host.getBoundingClientRect()
        const below = Math.ceil(title.bottom + gap - anchor)
        const above = Math.floor(title.top - gap - box.height - anchor)
        next = anchor + below + box.height <= area.bottom - gap || anchor + above < area.top + gap
          ? below : above
      }
      if (next === shift) return
      shift = next
      bar.style.translate = next ? `0 ${next}px` : ''
    }
    const schedule = (): void => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; place() })
    }
    const stop = react('avoid selected backdrop header', () => {
      editor.getCamera()
      editor.getShapePageBounds(backdropId)
      editor.getViewportScreenBounds()
      schedule()
    })
    const observer = new ResizeObserver(schedule)
    observer.observe(bar)
    observer.observe(host)
    place()
    return () => {
      stop()
      observer.disconnect()
      cancelAnimationFrame(frame)
      bar.style.translate = ''
    }
  }, [editor, backdropId])
  return ref
}
