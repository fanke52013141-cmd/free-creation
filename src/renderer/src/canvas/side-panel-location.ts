import type { Editor, TLShapeId } from 'tldraw'

type Area = { x: number; y: number; w: number; h: number }
type ScreenLimits = { paletteRight: number; panelLeft: number; railBottom: number }

export function fitNodeBesidePanel(card: Area, viewport: Area, limits: ScreenLimits): { x: number; y: number; z: number } | null {
  const left = Math.max(viewport.x, limits.paletteRight) + 20
  const right = Math.min(viewport.x + viewport.w, limits.panelLeft) - 24
  const top = Math.max(viewport.y + 48, limits.railBottom) + 12
  const bottom = viewport.y + viewport.h - 70
  if (right <= left || bottom <= top || card.w <= 0 || card.h <= 0) return null
  const z = Math.min(1, (right - left) / card.w, (bottom - top) / card.h)
  return {
    x: ((left + right) / 2 - viewport.x) / z - (card.x + card.w / 2),
    y: ((top + bottom) / 2 - viewport.y) / z - (card.y + card.h / 2),
    z
  }
}

/** An explicit locate action may also zoom, unlike opening the inspector. */
export function showNodeBesidePanel(editor: Editor, id: TLShapeId, panel: HTMLElement | null): void {
  if (editor.isDisposed) return
  editor.setSelectedShapes([id])
  if (!panel || editor.getCameraOptions().isLocked) return
  const card = editor.getShapePageBounds(id)
  if (!card) return
  const viewport = editor.getViewportScreenBounds()
  const root = panel.parentElement ?? panel.ownerDocument
  const palette = root.querySelector('.node-palette')
  const rail = root.querySelector('.flow-stage-rail')
  const camera = fitNodeBesidePanel(card, viewport, {
    paletteRight: palette?.getBoundingClientRect().right ?? viewport.x,
    panelLeft: panel.getBoundingClientRect().left,
    railBottom: rail?.getBoundingClientRect().bottom ?? viewport.y
  })
  if (camera) {
    editor.stopCameraAnimation()
    editor.setCamera(camera, { animation: { duration: 220 } })
  }
}
