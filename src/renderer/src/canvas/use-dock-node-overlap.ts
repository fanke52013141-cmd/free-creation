import { useEffect, type RefObject } from 'react'
import { react, type Editor } from 'tldraw'
import { canvasGeometryIndex, type CanvasGeometryIndex } from './canvas-geometry-index'

const targetSelector = ':scope > [data-dock-overlap-target]'
const coveringAttribute = 'data-dock-covering-node'

function coversNode(editor: Editor, geometry: CanvasGeometryIndex, menu: HTMLElement): boolean {
  const bounds = menu.getBoundingClientRect()
  const viewport = editor.getViewportScreenBounds()
  const left = Math.max(bounds.left, viewport.minX)
  const top = Math.max(bounds.top, viewport.minY)
  const right = Math.min(bounds.right, viewport.maxX)
  const bottom = Math.min(bounds.bottom, viewport.maxY)
  if (right <= left || bottom <= top) return false

  const start = editor.screenToPage({ x: left, y: top })
  const end = editor.screenToPage({ x: right, y: bottom })
  const candidates = geometry.query({ minX: start.x, minY: start.y, maxX: end.x, maxY: end.y })
  return candidates.some((node) =>
    node.opacity > 0 && !editor.isShapeHidden(node.id) &&
    Math.min(node.maxX, end.x) > Math.max(node.minX, start.x) &&
    Math.min(node.maxY, end.y) > Math.max(node.minY, start.y)
  )
}

/** Update only the dock surfaces. Camera movement must never re-render the canvas tree. */
export function useDockNodeOverlap(
  editor: Editor | null,
  hostRef: RefObject<HTMLDivElement | null>
): void {
  useEffect(() => {
    const host = hostRef.current
    if (!editor || !host) return
    let frame: number | null = null
    let menus = new Set<HTMLElement>()

    const schedule = (): void => {
      if (frame !== null) return
      frame = window.requestAnimationFrame(() => {
        frame = null
        const geometry = canvasGeometryIndex(editor)
        for (const menu of menus) menu.toggleAttribute(coveringAttribute, coversNode(editor, geometry, menu))
      })
    }
    const resized = new ResizeObserver(schedule)
    resized.observe(host)
    const observeMenus = (): void => {
      const next = new Set(host.querySelectorAll<HTMLElement>(targetSelector))
      for (const menu of menus) if (!next.has(menu)) resized.unobserve(menu)
      for (const menu of next) if (!menus.has(menu)) resized.observe(menu)
      menus = next
      schedule()
    }
    const changed = new MutationObserver(observeMenus)
    changed.observe(host, { childList: true })
    observeMenus()
    const stop = react('dock overlaps node', () => {
      editor.getCamera()
      editor.getViewportScreenBounds()
      canvasGeometryIndex(editor)
      schedule()
    })
    host.addEventListener('animationend', schedule)
    window.addEventListener('resize', schedule)
    return () => {
      stop()
      changed.disconnect()
      resized.disconnect()
      host.removeEventListener('animationend', schedule)
      window.removeEventListener('resize', schedule)
      if (frame !== null) window.cancelAnimationFrame(frame)
      for (const menu of menus) menu.removeAttribute(coveringAttribute)
    }
  }, [editor, hostRef])
}
