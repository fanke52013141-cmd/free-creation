// The dock keeps the exact 220×150 fit, including the live viewport when it
// extends beyond the graph. All world/mini/client conversions share this fit.
export const MINIMAP_WIDTH = 220
export const MINIMAP_HEIGHT = 150
const PAD = 12
const WORLD_PAD = 100

export interface MapRect {
  x: number
  y: number
  w: number
  h: number
}

export interface MapBounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

export interface MapProjection {
  minX: number
  minY: number
  scale: number
  offX: number
  offY: number
}

export function minimapDocumentBounds(nodes: readonly MapRect[]): MapBounds | null {
  if (!nodes.length) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const rect of nodes) {
    minX = Math.min(minX, rect.x)
    minY = Math.min(minY, rect.y)
    maxX = Math.max(maxX, rect.x + rect.w)
    maxY = Math.max(maxY, rect.y + rect.h)
  }
  return { minX, minY, maxX, maxY }
}

export function minimapProjection(
  bounds: MapBounds | null,
  viewport: MapRect | null
): MapProjection {
  let minX = bounds?.minX ?? Infinity
  let minY = bounds?.minY ?? Infinity
  let maxX = bounds?.maxX ?? -Infinity
  let maxY = bounds?.maxY ?? -Infinity
  if (viewport) {
    minX = Math.min(minX, viewport.x)
    minY = Math.min(minY, viewport.y)
    maxX = Math.max(maxX, viewport.x + viewport.w)
    maxY = Math.max(maxY, viewport.y + viewport.h)
  }
  if (!bounds && !viewport) {
    minX = -200
    minY = -150
    maxX = 200
    maxY = 150
  } else {
    minX -= WORLD_PAD
    minY -= WORLD_PAD
    maxX += WORLD_PAD
    maxY += WORLD_PAD
  }
  const cw = Math.max(1, maxX - minX)
  const ch = Math.max(1, maxY - minY)
  const scale = Math.min((MINIMAP_WIDTH - PAD * 2) / cw, (MINIMAP_HEIGHT - PAD * 2) / ch) || 1
  return {
    minX,
    minY,
    scale,
    offX: PAD + (MINIMAP_WIDTH - PAD * 2 - cw * scale) / 2,
    offY: PAD + (MINIMAP_HEIGHT - PAD * 2 - ch * scale) / 2
  }
}

export function sameMinimapProjection(a: MapProjection, b: MapProjection): boolean {
  return (
    a.minX === b.minX &&
    a.minY === b.minY &&
    a.scale === b.scale &&
    a.offX === b.offX &&
    a.offY === b.offY
  )
}

export function toMinimap(
  projection: MapProjection,
  x: number,
  y: number
): { x: number; y: number } {
  return {
    x: projection.offX + (x - projection.minX) * projection.scale,
    y: projection.offY + (y - projection.minY) * projection.scale
  }
}

export function fromMinimap(
  projection: MapProjection,
  x: number,
  y: number
): { x: number; y: number } {
  return {
    x: projection.minX + (x - projection.offX) / projection.scale,
    y: projection.minY + (y - projection.offY) / projection.scale
  }
}

export function minimapViewportBox(projection: MapProjection, viewport: MapRect): MapRect {
  const a = toMinimap(projection, viewport.x, viewport.y)
  const b = toMinimap(projection, viewport.x + viewport.w, viewport.y + viewport.h)
  return { x: a.x, y: a.y, w: Math.max(5, b.x - a.x), h: Math.max(5, b.y - a.y) }
}
