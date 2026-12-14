// 通用「拖到画布」机制：pointer 阈值 + 全局 ghost + 落点判断。
// 资产卡片与资源库卡片复用同一套交互：点击与拖拽互不干扰，只有真正拖到画布才放置。
import { useCallback, useEffect, useRef } from 'react'
import { create } from 'zustand'
import type { IconName } from '../components/Icon'

// 位置阈值无法识别右侧资产面板、工具栏和弹层；以松手时的真实命中区域为准。
export function overCanvas(x: number, y: number): boolean {
  const target = document.elementFromPoint(x, y)
  return Boolean(target?.closest('.tl-canvas, .canvas-group-outline-layer') &&
    !target.closest('.side-panel, .canvas-dock, .dock-search, .node-palette, [role=dialog], [role=menu]'))
}
const DRAG_THRESHOLD = 6

export interface DragGhostPayload {
  label: string
  icon?: IconName
  image?: string
}

interface DragGhostState {
  ghost: (DragGhostPayload & { x: number; y: number }) | null
  setGhost: (ghost: DragGhostState['ghost']) => void
}

export const useDragGhostStore = create<DragGhostState>((set) => ({
  ghost: null,
  setGhost: (ghost) => set({ ghost })
}))

export interface DragToCanvas {
  startDrag: (
    e: React.PointerEvent,
    payload: DragGhostPayload,
    onDrop: (x: number, y: number) => void,
    canDrop?: (x: number, y: number) => boolean
  ) => void
  handleClick: (cb: () => void) => void
}

export function useDragToCanvas(): DragToCanvas {
  const suppressClickRef = useRef(false)
  const cancelRef = useRef<(() => void) | null>(null)
  // 搜索条件改变导致旧卡卸载时，不能留下 window 的落点回调。
  useEffect(() => () => { cancelRef.current?.() }, [])

  const startDrag = useCallback(
    (
      e: React.PointerEvent,
      payload: DragGhostPayload,
      onDrop: (x: number, y: number) => void,
      canDrop: (x: number, y: number) => boolean = overCanvas
    ): void => {
      if (e.button !== 0 || !e.isPrimary) return
      cancelRef.current?.()
      const source = e.currentTarget
      const pointerId = e.pointerId
      const startX = e.clientX
      const startY = e.clientY
      let dragged = false
      // 每次新的 pointer 交互都清掉上一轮可能残留的抑制标记。
      suppressClickRef.current = false

      const onMove = (ev: PointerEvent): void => {
        if (ev.pointerId !== pointerId) return
        if (
          !dragged &&
          (Math.abs(ev.clientX - startX) > DRAG_THRESHOLD ||
            Math.abs(ev.clientY - startY) > DRAG_THRESHOLD)
        ) {
          dragged = true
        }
        if (dragged) {
          useDragGhostStore.getState().setGhost({ ...payload, x: ev.clientX, y: ev.clientY })
        }
      }
      const cleanup = (): void => {
        cancelRef.current = null
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('blur', cleanup)
        window.removeEventListener('keydown', onKey, true)
        useDragGhostStore.getState().setGhost(null)
      }
      const onKey = (event: KeyboardEvent): void => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        suppressClickRef.current = true
        cleanup()
      }
      const onCancel = (ev: PointerEvent): void => {
        if (ev.pointerId === pointerId) cleanup()
      }
      const onUp = (ev: PointerEvent): void => {
        if (ev.pointerId !== pointerId) return
        cleanup()
        if (dragged) {
          // 抑制拖拽后紧接着派发的 click，避免一次拖拽既落点又触发点击动作。
          suppressClickRef.current = true
          if (source.isConnected && canDrop(ev.clientX, ev.clientY)) onDrop(ev.clientX, ev.clientY)
        }
      }
      cancelRef.current = cleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', cleanup, { once: true })
      window.addEventListener('keydown', onKey, true)
    },
    []
  )

  const handleClick = useCallback((cb: () => void): void => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    cb()
  }, [])

  return { startDrag, handleClick }
}
