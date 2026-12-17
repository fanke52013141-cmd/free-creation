import type { EdgePageRect } from './edge-visual-extents'

export interface EdgeViewBounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
}
const PAGE_PREWARM = 500
const MIN_SCREEN_PREWARM = 128
const WINDOW_CELL = 512

/** Stable between small camera movements. The screen-space guard also covers
 * non-scaling strokes and the transition window at very low zoom. */
export function edgeRenderWindow(viewport: EdgeViewBounds, zoom: number): EdgeViewBounds | null {
  const { minX, minY, maxX, maxY } = viewport
  if (
    ![minX, minY, maxX, maxY, zoom].every(Number.isFinite) ||
    maxX <= minX ||
    maxY <= minY ||
    zoom <= 0
  )
    return null
  const pad = Math.max(PAGE_PREWARM, MIN_SCREEN_PREWARM / zoom)
  return {
    minX: Math.floor((minX - pad) / WINDOW_CELL) * WINDOW_CELL,
    minY: Math.floor((minY - pad) / WINDOW_CELL) * WINDOW_CELL,
    maxX: Math.ceil((maxX + pad) / WINDOW_CELL) * WINDOW_CELL,
    maxY: Math.ceil((maxY + pad) / WINDOW_CELL) * WINDOW_CELL
  }
}

export function sameEdgeRenderWindow(a: EdgeViewBounds | null, b: EdgeViewBounds | null): boolean {
  return (
    a === b ||
    (!!a && !!b && a.minX === b.minX && a.minY === b.minY && a.maxX === b.maxX && a.maxY === b.maxY)
  )
}

function intersects(a: EdgeViewBounds, b: EdgeViewBounds): boolean {
  // Negated exclusion is intentionally conservative for unknown/non-finite data.
  return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY)
}
function boundsOf(rect: EdgePageRect): EdgeViewBounds {
  return {
    minX: rect.x,
    minY: rect.y,
    maxX: rect.x + rect.width,
    maxY: rect.y + rect.height
  }
}
interface RenderEdge {
  id: string
  curve: EdgeViewBounds
}
export interface EdgeViewportGeometry<T extends RenderEdge> {
  edges: readonly T[]
  nodeRects: readonly EdgePageRect[]
  mask: EdgePageRect
}

/**
 * Paint projection only. The cubic hull bounds include long/looping paths
 * whose endpoints are offscreen. Preserve edge stacking order and never write
 * back to the logical graph, hit snapshots, focus, minimap or export data.
 */
export function projectEdgeViewport<T extends RenderEdge>(
  edges: readonly T[],
  nodeRects: readonly EdgePageRect[],
  fullMask: EdgePageRect,
  window: EdgeViewBounds | null,
  selected?: string | null,
  hovered?: string | null
): EdgeViewportGeometry<T> {
  if (!window) return { edges, nodeRects, mask: fullMask }
  if (!intersects(boundsOf(fullMask), window)) return { edges: [], nodeRects: [], mask: fullMask }
  return {
    edges: edges.filter(
      (edge) => edge.id === selected || edge.id === hovered || intersects(edge.curve, window)
    ),
    // Keep the original mask raster bounds. Resizing them changes Chromium's
    // subpixel mask sampling, even when every visible silhouette is identical.
    nodeRects: nodeRects.filter((rect) => intersects(boundsOf(rect), window)),
    mask: fullMask
  }
}
