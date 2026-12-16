import { useEffect, useRef } from 'react'

/** DOM events report screen pixels; the timeline ruler, clip styles and pps use logical pixels. */
export function timelineScale(element: HTMLElement): number {
  const width = element.offsetWidth
  const scale = width > 0 ? element.getBoundingClientRect().width / width : 1
  return Number.isFinite(scale) && scale > 0 ? scale : 1
}

export function timelineTimeMs(element: HTMLElement, clientX: number, pps: number): number {
  if (!(pps > 0)) return 0
  const logicalX = (clientX - element.getBoundingClientRect().left) / timelineScale(element)
  return Math.max(0, Math.round((logicalX * 1000) / pps))
}

export function timelineDropTarget(
  scope: HTMLElement | null,
  x: number,
  y: number
): { trackId: string; startMs: number } | null {
  const lane = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-timeline-lane]')
  if (!lane || !scope?.contains(lane)) return null
  const trackId = lane.dataset.timelineLane
  const pps = Number(lane.dataset.timelinePps)
  if (!trackId || !(pps > 0)) return null
  return { trackId, startMs: timelineTimeMs(lane, x, pps) }
}

type Gesture = {
  move: (event: PointerEvent) => void
  end: (event: PointerEvent) => void
  cancel: () => void
}

export function primaryTimelinePointer(event: React.PointerEvent): boolean {
  return event.button === 0 && event.isPrimary !== false
}

/** Only the originating primary pointer can commit. All other ways out discard the preview. */
export function useTimelineGesture(): (event: React.PointerEvent, gesture: Gesture) => void {
  const active = useRef<(() => void) | null>(null)
  useEffect(() => () => active.current?.(), [])
  return (event, gesture) => {
    if (!primaryTimelinePointer(event)) return
    active.current?.()
    const { pointerId } = event
    const modal = event.currentTarget.closest<HTMLElement>('.tl-modal')
    if (modal) modal.dataset.timelineGesture = 'true'
    const cleanup = (): void => {
      active.current = null
      if (modal) delete modal.dataset.timelineGesture
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancelPointer)
      window.removeEventListener('keydown', escape, true)
      window.removeEventListener('blur', cancel)
    }
    const cancel = (): void => {
      cleanup()
      gesture.cancel()
    }
    const move = (e: PointerEvent): void => {
      if (e.pointerId === pointerId) gesture.move(e)
    }
    const up = (e: PointerEvent): void => {
      if (e.pointerId !== pointerId) return
      if (e.button !== 0) return cancel()
      cleanup()
      gesture.end(e)
    }
    const cancelPointer = (e: PointerEvent): void => {
      if (e.pointerId === pointerId) cancel()
    }
    const escape = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.isComposing) return
      e.preventDefault()
      e.stopPropagation()
      cancel()
    }
    active.current = cancel
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancelPointer)
    window.addEventListener('keydown', escape, true)
    window.addEventListener('blur', cancel)
  }
}
