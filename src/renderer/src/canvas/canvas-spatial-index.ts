/** Page-coordinate AABB. Boundaries are inclusive, also for degenerate curves. */
export interface CanvasBounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

interface SpatialEntry<T> {
  bounds: CanvasBounds
  value: T
  cells: string[] | null
}

const MAX_CELLS_PER_ENTRY = 256
const MAX_CELLS_PER_QUERY = 1024

function boundsAreValid(bounds: CanvasBounds): boolean {
  return (
    Number.isFinite(bounds.minX) &&
    Number.isFinite(bounds.minY) &&
    Number.isFinite(bounds.maxX) &&
    Number.isFinite(bounds.maxY) &&
    bounds.minX <= bounds.maxX &&
    bounds.minY <= bounds.maxY
  )
}

export function canvasBoundsIntersect(left: CanvasBounds, right: CanvasBounds): boolean {
  // Unknown geometry is never a false rejection.
  if (!boundsAreValid(left) || !boundsAreValid(right)) return true
  return (
    left.minX <= right.maxX &&
    left.maxX >= right.minX &&
    left.minY <= right.maxY &&
    left.maxY >= right.minY
  )
}

export function expandCanvasBounds(bounds: CanvasBounds, padding: number): CanvasBounds {
  return {
    minX: bounds.minX - padding,
    maxX: bounds.maxX + padding,
    minY: bounds.minY - padding,
    maxY: bounds.maxY + padding
  }
}

/**
 * Incremental broad phase. Callers retain their original z/hit/graph order and
 * perform exact checks. Oversized items and queries use a full-scan fallback.
 */
export class CanvasSpatialIndex<T> {
  private readonly entries = new Map<string, SpatialEntry<T>>()
  private readonly cells = new Map<string, Set<string>>()
  private readonly overflow = new Set<string>()
  private readonly cellSize: number

  constructor(cellSize = 512) {
    this.cellSize = Number.isFinite(cellSize) && cellSize > 0 ? cellSize : 512
  }

  private cellKeys(bounds: CanvasBounds, maximum: number): string[] | null {
    if (!boundsAreValid(bounds)) return null
    const minX = Math.floor(bounds.minX / this.cellSize)
    const maxX = Math.floor(bounds.maxX / this.cellSize)
    const minY = Math.floor(bounds.minY / this.cellSize)
    const maxY = Math.floor(bounds.maxY / this.cellSize)
    if (
      ![minX, maxX, minY, maxY].every(Number.isSafeInteger) ||
      (maxX - minX + 1) * (maxY - minY + 1) > maximum
    )
      return null
    const keys: string[] = []
    for (let cx = minX; cx <= maxX; cx++) {
      for (let cy = minY; cy <= maxY; cy++) keys.push(cx + ':' + cy)
    }
    return keys
  }

  get(id: string): T | undefined {
    return this.entries.get(id)?.value
  }

  set(id: string, bounds: CanvasBounds, value: T): void {
    this.delete(id)
    const cells = this.cellKeys(bounds, MAX_CELLS_PER_ENTRY)
    this.entries.set(id, { bounds: { ...bounds }, value, cells })
    if (!cells) {
      this.overflow.add(id)
      return
    }
    for (const key of cells) {
      const bucket = this.cells.get(key)
      if (bucket) bucket.add(id)
      else this.cells.set(key, new Set([id]))
    }
  }

  delete(id: string): boolean {
    const entry = this.entries.get(id)
    if (!entry) return false
    this.entries.delete(id)
    if (!entry.cells) this.overflow.delete(id)
    else {
      for (const key of entry.cells) {
        const bucket = this.cells.get(key)
        if (bucket?.delete(id) && bucket.size === 0) this.cells.delete(key)
      }
    }
    return true
  }

  clear(): void {
    this.entries.clear()
    this.cells.clear()
    this.overflow.clear()
  }

  query(bounds: CanvasBounds): T[] {
    const keys = this.cellKeys(bounds, MAX_CELLS_PER_QUERY)
    const candidates = keys ? new Set(this.overflow) : null
    if (keys && candidates) {
      for (const key of keys) {
        const bucket = this.cells.get(key)
        if (bucket) for (const id of bucket) candidates.add(id)
      }
    }
    const matches: T[] = []
    for (const id of candidates ?? this.entries.keys()) {
      const entry = this.entries.get(id)
      if (entry && canvasBoundsIntersect(entry.bounds, bounds)) matches.push(entry.value)
    }
    return matches
  }
}
