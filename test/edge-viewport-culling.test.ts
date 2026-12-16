import { describe, expect, it } from 'vitest'
import { buildDataEdgeCurve } from '../src/renderer/src/canvas/edge-hit-math'
import { edgeMaskExtents } from '../src/renderer/src/canvas/edge-visual-extents'
import {
  edgeRenderWindow,
  projectEdgeViewport,
  sameEdgeRenderWindow
} from '../src/renderer/src/canvas/edge-viewport-culling'

const vp = { minX: 0, minY: 0, maxX: 1000, maxY: 700 }
const window = edgeRenderWindow(vp, 1)!
const full = { x: -7000, y: -7000, width: 14000, height: 14000 }
function edge(id: string, x: number, y: number, u: number, v: number, backward = false) {
  return { id, curve: buildDataEdgeCurve({ x, y }, { x: u, y: v }, { backward }).curve }
}

describe('edge viewport paint projection', () => {
  it('buckets within a conservative window for both zoom and small pan', () => {
    expect(sameEdgeRenderWindow(edgeRenderWindow({ ...vp, minX: 4, maxX: 1004 }, 1), window)).toBe(
      true
    )
    expect(window.minX).toBeLessThanOrEqual(vp.minX - 500)
    expect(window.maxX).toBeGreaterThanOrEqual(vp.maxX + 500)
    expect(window.minY).toBeLessThanOrEqual(vp.minY - 500)
    expect(window.maxY).toBeGreaterThanOrEqual(vp.maxY + 500)
    expect(sameEdgeRenderWindow(edgeRenderWindow(vp, 0.1), window)).toBe(false)
    expect(edgeRenderWindow(vp, 0.1)?.minY).toBeLessThanOrEqual(-1280)
    expect(edgeRenderWindow(vp, 0)).toBeNull()
    expect(edgeRenderWindow({ ...vp, maxX: Infinity }, 1)).toBeNull()
    expect(edgeRenderWindow({ ...vp, maxY: 0 }, 1)).toBeNull()
  })

  it('retains long and backward curves with BOTH endpoints outside', () => {
    const across = edge('across', -9000, 300, 9500, 300)
    const backwards = edge('backward', 8000, 2260, -9000, 2200, true)
    expect(backwards.curve.y0).toBeGreaterThan(window.maxY)
    expect(backwards.curve.y1).toBeGreaterThan(window.maxY)
    const old = [backwards, edge('offscreen', 4200, 4200, 4500, 4500), across]
    const cropped = projectEdgeViewport(old, [], full, window)
    expect(cropped.edges).toEqual([backwards, across])
    expect(cropped.edges[0]).toBe(backwards)
    expect(cropped.edges[1]).toBe(across)
    expect(old).toHaveLength(3)
  })

  it('preserves explicitly selected/hovered edges and array stacking order', () => {
    const selected = edge('selected', 4200, 4200, 4500, 4500)
    const visible = edge('visible', 0, 300, 600, 300)
    const hovered = edge('hovered', 4300, 4300, 4600, 4600)
    const absent = edge('outside', 4400, 4400, 4700, 4700)
    expect(
      projectEdgeViewport(
        [selected, absent, visible, hovered],
        [],
        full,
        window,
        selected.id,
        hovered.id
      ).edges
    ).toEqual([selected, visible, hovered])
  })

  it('preserves intersecting rectangles exactly, preserves the legacy raster sampling bounds', () => {
    const covered = { x: 50, y: 50, width: 340, height: 260 }
    const border = { x: window.maxX - 10, y: 100, width: 300, height: 220 }
    const touches = { x: window.maxX, y: 50, width: 260, height: 290 }
    const outside = { x: 6000, y: 5800, width: 340, height: 260 }
    const rects = [covered, border, touches, outside]
    const old = edgeMaskExtents(rects)
    const view = projectEdgeViewport([], rects, old, window)
    expect(view.mask).toBe(old)
    expect(view.nodeRects).toEqual([covered, border, touches])
    expect(view.nodeRects[1]).toBe(border)
    expect(view.nodeRects[1].width).toBe(300)
    expect(rects).toHaveLength(4)
  })

  it('does not reveal pixels outside the prior mask or change the low tier paint path', () => {
    const old = { x: 5, y: 5, width: 50, height: 50 }
    const rects = [{ x: 10, y: 10, width: 30, height: 30 }]
    const edges = [edge('outside', -9000, -5000, -7000, -4500)]
    const cropped = projectEdgeViewport(edges, rects, old, window)
    expect(cropped.edges).toHaveLength(0)
    expect(cropped.mask).toEqual(old)
    const original = projectEdgeViewport(edges, rects, old, null)
    expect(original.edges).toBe(edges)
    expect(original.nodeRects).toBe(rects)
    expect(original.mask).toBe(old)
    expect(
      projectEdgeViewport(edges, rects, old, { minX: 500, minY: 500, maxX: 900, maxY: 900 }).edges
    ).toHaveLength(0)
  })
})
