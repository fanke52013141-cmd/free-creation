// 连线拖拽控制（非组件模块）：pointerdown 时同步挂载 window 监听，
// 监听必须先于后续 pointer 事件就绪；松手交给 CanvasEditor 注册的回调
import type { ConnectionFrom, Pt } from '../stores/connection'
import { useConnectionStore } from '../stores/connection'

export interface ConnectionFinish {
  from: ConnectionFrom
  startPt: Pt
  screenPt: Pt
  hitInput?: { nodeId: string; portId: string; label: string }
}

let finishHandler: ((r: ConnectionFinish) => void) | null = null
let detachListeners: (() => void) | null = null
// 全屏节点流编辑等覆盖层注册自己的落点处理；存在时优先于主画布回调，
// 退出覆盖层置 null 即恢复主画布，互不破坏。
let overrideHandler: ((r: ConnectionFinish) => void) | null = null

export function setConnectionFinishHandler(fn: ((r: ConnectionFinish) => void) | null): void {
  finishHandler = fn
}

export function setConnectionFinishOverride(fn: ((r: ConnectionFinish) => void) | null): void {
  overrideHandler = fn
}

/** 从输出端口开始拖线（由端口 pointerdown 调用，同步挂载监听） */
export function beginConnectionDrag(from: ConnectionFrom, pt: Pt): void {
  detachListeners?.()
  useConnectionStore.getState().start(from, pt)

  let moveFrame = 0
  let latestPt: Pt | null = null
  const onMove = (e: PointerEvent): void => {
    latestPt = { x: e.clientX, y: e.clientY }
    if (moveFrame) return
    moveFrame = requestAnimationFrame(() => {
      moveFrame = 0
      if (latestPt) useConnectionStore.getState().move(latestPt)
    })
  }
  const onUp = (e: PointerEvent): void => {
    if (moveFrame) {
      cancelAnimationFrame(moveFrame)
      moveFrame = 0
    }
    const current = useConnectionStore.getState().draft
    // Highlighted ports disappear when the draft clears; capture the true release target first.
    const portEl = document.elementsFromPoint(e.clientX, e.clientY)
      .map(el => el.closest<HTMLElement>('.port-dot.in[data-port-id]')).find(Boolean)
    const nodeId = portEl?.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId
    const portId = portEl?.dataset.portId
    const label = portEl?.getAttribute('aria-label')?.split(' · ')[0]
    const hitInput = nodeId && portId && label ? { nodeId, portId, label } : undefined
    cleanup()
    useConnectionStore.getState().clear()
    if (!current) return
    // 原地点击端口（无拖动）不算拉线，静默取消
    const moved = Math.abs(e.clientX - current.startPt.x) + Math.abs(e.clientY - current.startPt.y)
    if (moved < 4) return
    ;(overrideHandler ?? finishHandler)?.({
      from: current.from,
      startPt: current.startPt,
      screenPt: { x: e.clientX, y: e.clientY },
      hitInput
    })
  }
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      cleanup()
      useConnectionStore.getState().clear()
    }
  }
  const cleanup = (): void => {
    if (moveFrame) {
      cancelAnimationFrame(moveFrame)
      moveFrame = 0
    }
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('keydown', onKey)
    if (detachListeners === cleanup) detachListeners = null
  }

  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('keydown', onKey)
  detachListeners = cleanup
}

/** 画布页卸载时兜底清理（防监听残留） */
export function teardownConnectionDrag(): void {
  detachListeners?.()
  detachListeners = null
  finishHandler = null
  useConnectionStore.getState().clear()
}
