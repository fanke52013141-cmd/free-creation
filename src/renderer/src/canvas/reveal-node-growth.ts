import type { Editor } from 'tldraw'

type Area = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>

/** Pan only enough to expose the footer. Keep the header accessible even at large zoom. */
export function growthOffset(
  node: Area,
  viewport: Area,
  obstacles: readonly Area[],
  growth: number
): number {
  if (
    growth <= 0 ||
    node.top >= viewport.bottom ||
    node.bottom <= viewport.top ||
    node.left >= viewport.right ||
    node.right <= viewport.left
  )
    return 0
  let safeBottom = viewport.bottom
  for (const obstacle of obstacles) {
    if (obstacle.bottom <= node.top || obstacle.right <= node.left || obstacle.left >= node.right)
      continue
    safeBottom = Math.min(safeBottom, obstacle.top)
  }
  return Math.max(0, Math.min(node.bottom + growth - safeBottom + 8, node.top - viewport.top - 8))
}

/**
 * Remember only direct user edits. Opening a project, receiving execution results and
 * zooming the canvas must not continuously re-centre all visible nodes.
 */
export function watchNodeGrowth(
  editor: Editor,
  body: HTMLElement
): { reveal(delta: number): void; dispose(): void } {
  const card = body.closest<HTMLElement>('.node-card-wrap')
  const host = card?.closest('.canvas-host')
  let until = 0
  let origin: ReturnType<Editor['getCamera']> | undefined
  const intent = (): void => {
    until = performance.now() + 1800
    origin = editor.getCamera()
  }
  const events = ['input', 'change', 'click']
  for (const name of events) card?.addEventListener(name, intent, true)
  return {
    reveal(delta: number): void {
      if (!card || !host || delta <= 0 || !origin || performance.now() > until) return
      const { x, y, z } = editor.getCamera()
      // A user-initiated pan or zoom since the edit takes precedence.
      if (x !== origin.x || y !== origin.y || z !== origin.z || editor.inputs.isDragging) return
      const viewport = editor.getContainer().getBoundingClientRect()
      const targets = host.querySelectorAll<HTMLElement>('.palette-utility, .dock-search')
      const obstacles = Array.from(targets, (el) => el.getBoundingClientRect()).filter(
        (r) => r.width && r.height
      )
      const offset = growthOffset(card.getBoundingClientRect(), viewport, obstacles, delta * z)
      if (offset < 1) return
      editor.setCamera({ x, y: y - offset / z, z }, { immediate: true })
      origin = editor.getCamera()
    },
    dispose(): void {
      for (const name of events) card?.removeEventListener(name, intent, true)
    }
  }
}
