import { Box, type Editor, type TLShapeId } from 'tldraw'

/** Fit the current page's nodes into the unobscured viewport without moving them. */
export function focusCanvas(editor: Editor, ids?: readonly TLShapeId[]): void {
  if (ids && (editor.isDisposed || editor.getCameraOptions().isLocked)) return
  const shapes = ids ? ids.map((id) => editor.getShape(id)) : editor.getCurrentPageShapes()
  const bounds = shapes.flatMap((shape) => {
    if (shape?.type !== 'node-card') return []
    const box = editor.getShapePageBounds(shape.id)
    return box ? [box] : []
  })
  if (!bounds.length) {
    if (ids) return
    editor.centerOnPoint({ x: 0, y: 0 }, { animation: { duration: 300 } })
    return
  }

  const viewport = editor.getViewportScreenBounds()
  const palette = editor.getContainer().ownerDocument.querySelector('.node-palette')
  const paletteWidth = palette ? palette.getBoundingClientRect().right - viewport.x : 0
  const box = Box.Common(bounds)
  const left = Math.max(32, paletteWidth + 32)
  const top = 48
  const inspector = ids
    ? editor
        .getContainer()
        .closest('.canvas-host')
        ?.querySelector('.side-panel, .node-contract-panel, .chat-side-panel')
    : undefined
  const right = inspector
    ? Math.min(viewport.w, inspector.getBoundingClientRect().left - viewport.x)
    : viewport.w
  const width = Math.max(1, right - left - 32)
  const height = Math.max(1, viewport.h - top - 88)
  const zoom = Math.min(1, width / Math.max(1, box.w), height / Math.max(1, box.h))
  editor.setCamera(
    {
      x: (left + width / 2) / zoom - box.center.x,
      y: (top + height / 2) / zoom - box.center.y,
      z: zoom
    },
    { animation: { duration: 300 } }
  )
}

/**
 * Reveal the controls and ports on the right of the active card when its inspector opens.
 * Only pan as far as necessary; the inspector must not edit the document or change the zoom.
 * If the card is too wide, preserve its left controls rather than pushing them offscreen.
 */
export function revealPanelNode(editor: Editor, id: TLShapeId, panel: HTMLElement): void {
  if (editor.isDisposed || editor.getCameraOptions().isLocked) return
  const box = editor.getShapePageBounds(id)
  if (!box) return
  const { x, y, z } = editor.getCamera()
  const left = editor.pageToScreen(box).x
  const right = left + box.w * z
  const portGutter = 24
  const overflow = right + portGutter - panel.getBoundingClientRect().left
  if (overflow <= 0) return
  const viewportLeft = editor.getViewportScreenBounds().x
  const palette = panel.parentElement?.querySelector('.node-palette')
  const limit = Math.max(viewportLeft, palette?.getBoundingClientRect().right ?? viewportLeft)
  const shift = Math.min(overflow, left - limit - portGutter)
  if (shift <= 0) return
  editor.stopCameraAnimation()
  editor.setCamera({ x: x - shift / z, y, z }, { immediate: true })
}
