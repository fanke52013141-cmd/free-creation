import { describe, expect, it } from 'vitest'
import { buildDataEdgePath } from '../src/renderer/src/canvas/edge-geometry'
import {
  buildDataEdgeCurve,
  distancePointToCubicBezier,
  edgeCurveHitAtPagePoint,
  type CubicBezierCurve
} from '../src/renderer/src/canvas/edge-hit-math'

function pointOnCurve(curve: CubicBezierCurve, t: number) {
  const mt = 1 - t
  const a = mt ** 3
  const b = 3 * mt ** 2 * t
  const c = 3 * mt * t ** 2
  const d = t ** 3
  return {
    x: a * curve.x0 + b * curve.c1x + c * curve.c2x + d * curve.x1,
    y: a * curve.y0 + b * curve.c1y + c * curve.c2y + d * curve.y1
  }
}

describe('edge-hit-math', () => {
  it('buildDataEdgeCurve produces the exact same SVG path as buildDataEdgePath', () => {
    const start = { x: 100, y: 200 }
    const end = { x: 420, y: 360 }
    expect(buildDataEdgeCurve(start, end).path).toBe(buildDataEdgePath(start, end))
    expect(buildDataEdgeCurve(end, start, { backward: true }).path).toBe(
      buildDataEdgePath(end, start, { backward: true })
    )
  })

  it('computes near-zero distance for points on the curve and large distance far away', () => {
    const { curve } = buildDataEdgeCurve({ x: 0, y: 0 }, { x: 200, y: 0 })
    expect(distancePointToCubicBezier(100, 0, curve, 20)).toBeLessThan(0.5)
    expect(distancePointToCubicBezier(100, 10, curve, 20)).toBeCloseTo(10, 0)
    expect(distancePointToCubicBezier(100, 100, curve, 20)).toBeGreaterThan(20)
  })

  it('hits the whole forward and return curve at actual canvas zoom levels', () => {
    const start = { x: -70, y: 20 }
    const end = { x: 930, y: 620 }
    const curves = [
      buildDataEdgeCurve(start, end).curve,
      buildDataEdgeCurve(end, start, { backward: true }).curve,
      buildDataEdgeCurve({ x: 40, y: 50 }, { x: 40, y: -300 }).curve
    ]
    for (const zoom of [0.1, 0.5, 1, 1.25, 1.5, 2, 4, 8]) {
      const pad = 7 / zoom + 1
      for (const curve of curves) {
        for (let i = 0; i <= 100; i++) {
          expect(edgeCurveHitAtPagePoint(pointOnCurve(curve, i / 100), curve, pad, zoom)).toBe(true)
        }
      }
    }
  })

  it('does not fill a bend, expand the radius, or lose steep/end-point hits', () => {
    const { curve } = buildDataEdgeCurve({ x: 800, y: 200 }, { x: 0, y: 200 }, { backward: true })
    expect(edgeCurveHitAtPagePoint({ x: 400, y: 200 }, curve, 5, 4)).toBe(false)
    expect(edgeCurveHitAtPagePoint({ x: 400, y: 50 }, curve, 5, 4)).toBe(true)
    expect(edgeCurveHitAtPagePoint({ x: 400, y: 55 }, curve, 5, 4)).toBe(true)
    expect(edgeCurveHitAtPagePoint({ x: 400, y: 55.01 }, curve, 5, 4)).toBe(false)
    expect(edgeCurveHitAtPagePoint({ x: 400, y: 44.99 }, curve, 5, 4)).toBe(false)
    expect(edgeCurveHitAtPagePoint({ x: 0, y: 205 }, curve, 5, 4)).toBe(true)
    expect(edgeCurveHitAtPagePoint({ x: 0, y: 205.01 }, curve, 5, 4)).toBe(false)
    expect(edgeCurveHitAtPagePoint({ x: 1000, y: 200 }, curve, 5, 4)).toBe(false)
  })

  it('agrees with an independent fine polyline oracle away from the hit boundary', () => {
    let seed = 417949
    const rnd = () => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      return seed / 0x100000000
    }
    for (let i = 0; i < 220; i++) {
      const { curve } = buildDataEdgeCurve(
        { x: 1500 * rnd(), y: 800 * rnd() },
        { x: 1500 * rnd(), y: 800 * rnd() },
        { backward: i % 2 === 0 }
      )
      const zoom = 0.2 + rnd() * 7.8
      const pad = 7 / zoom + 1
      const onCurve = pointOnCurve(curve, rnd())
      const point = { x: onCurve.x + (rnd() - 0.5) * 22, y: onCurve.y + (rnd() - 0.5) * 22 }
      // 2,048 segments make the chord error much smaller than the 0.01px boundary band.
      const oracle = distancePointToCubicBezier(point.x, point.y, curve, 2048)
      if (Math.abs(oracle - pad) > 0.01) {
        expect(edgeCurveHitAtPagePoint(point, curve, pad, zoom)).toBe(oracle < pad)
      }
    }
  })
})
