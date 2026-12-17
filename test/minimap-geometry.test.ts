import { describe, expect, it } from 'vitest'
import {
  fromMinimap,
  minimapDocumentBounds,
  minimapProjection,
  minimapViewportBox,
  sameMinimapProjection,
  toMinimap,
  type MapRect
} from '@renderer/canvas/minimap-geometry'

// Independent copy of the pre-split CanvasBottomDock fit. Do not reuse the
// candidate's bounds/constants: a different pad, fit or min-size must fail.
function original(nodes: MapRect[], viewport: MapRect | null) {
  const all = viewport ? [...nodes, viewport] : nodes
  const minX = all.length ? Math.min(...all.map((n) => n.x)) - 100 : -200
  const minY = all.length ? Math.min(...all.map((n) => n.y)) - 100 : -150
  const maxX = all.length ? Math.max(...all.map((n) => n.x + n.w)) + 100 : 200
  const maxY = all.length ? Math.max(...all.map((n) => n.y + n.h)) + 100 : 150
  const cw = Math.max(1, maxX - minX)
  const ch = Math.max(1, maxY - minY)
  const scale = Math.min(196 / cw, 126 / ch) || 1
  const offX = 12 + (196 - cw * scale) / 2
  const offY = 12 + (126 - ch * scale) / 2
  const mini = (x: number, y: number) => ({
    x: offX + (x - minX) * scale,
    y: offY + (y - minY) * scale
  })
  const world = (x: number, y: number) => ({
    x: minX + (x - offX) / scale,
    y: minY + (y - offY) / scale
  })
  let box: MapRect | null = null
  if (viewport) {
    const a = mini(viewport.x, viewport.y)
    const b = mini(viewport.x + viewport.w, viewport.y + viewport.h)
    box = { x: a.x, y: a.y, w: Math.max(5, b.x - a.x), h: Math.max(5, b.y - a.y) }
  }
  return { projection: { minX, minY, scale, offX, offY }, mini, world, box }
}

describe('小地图：保留 220×150 世界坐标、视口和逆向命中', () => {
  it('matches the original empty, edge, far-outside and fractional fits exactly', () => {
    let seed = 17
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
    const rect = (span: number): MapRect => ({
      x: (random() - 0.5) * span,
      y: (random() - 0.5) * span,
      w: 1000 * random(),
      h: 750 * random()
    })
    for (let i = 0; i < 320; i++) {
      const nodes = Array.from({ length: i % 24 }, () => rect(8000))
      const viewport = i % 13 === 0 ? null : rect([500, 16000, 2e9, 8000][i % 4])
      const old = original(nodes, viewport)
      const projection = minimapProjection(minimapDocumentBounds(nodes), viewport)
      expect(projection).toEqual(old.projection)
      if (viewport) expect(minimapViewportBox(projection, viewport)).toEqual(old.box)
      const x = random() * 240 - 10
      const y = random() * 170 - 10
      expect(fromMinimap(projection, x, y)).toEqual(old.world(x, y))
      expect(nodes.map((n) => toMinimap(projection, n.x, n.y))).toEqual(
        nodes.map((n) => old.mini(n.x, n.y))
      )
    }
  })

  it('a 1,500-card map keeps its fit for interior pan/zoom and refits on each outside boundary', () => {
    const nodes = Array.from({ length: 1500 }, (_, i) => ({
      x: (i % 50) * 400,
      y: Math.floor(i / 50) * 320,
      w: 340,
      h: 300
    }))
    const bounds = minimapDocumentBounds(nodes)!
    const start = { x: 0, y: 0, w: 1250, h: 700 }
    const fit = minimapProjection(bounds, start)
    for (let i = 1; i <= 120; i++) {
      const viewport = { x: 100 * i, y: 50 * i, w: 1250 / i, h: 700 / i }
      const next = minimapProjection(bounds, viewport)
      expect(sameMinimapProjection(fit, next)).toBe(true)
      expect(minimapViewportBox(fit, viewport)).toEqual(original(nodes, viewport).box)
    }
    for (const outside of [{ x: -1 }, { y: -1 }, { x: bounds.maxX }, { y: bounds.maxY }]) {
      const viewport = { ...start, ...outside }
      const next = minimapProjection(bounds, viewport)
      expect(sameMinimapProjection(fit, next)).toBe(false)
      expect(next).toEqual(original(nodes, viewport).projection)
    }
  })
})
