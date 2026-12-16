import { describe, expect, it } from 'vitest'
import {
  CanvasSpatialIndex,
  canvasBoundsIntersect,
  type CanvasBounds
} from '@renderer/canvas/canvas-spatial-index'

describe('canvas AABB broad phase', () => {
  it('matches exact inclusive bounds through randomized updates and queries', () => {
    const index = new CanvasSpatialIndex<number>(65)
    const oracle = new Map<number, CanvasBounds>()
    let seed = 20261216
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x100000000
    const box = (span: number): CanvasBounds => {
      const x = (random() - 0.5) * 6000
      const y = (random() - 0.5) * 6000
      return { minX: x, minY: y, maxX: x + random() * span, maxY: y + random() * span }
    }
    for (let i = 0; i < 1000; i++) {
      const id = Math.floor(random() * 280)
      if (i % 7 === 0) expect(index.delete(String(id))).toBe(oracle.delete(id))
      else {
        const bounds = box(i % 11 === 0 ? 48000 : 390)
        index.set(String(id), bounds, id)
        oracle.set(id, bounds)
      }
      const bounds = box(i % 13 === 0 ? 230000 : 720)
      const expected = [...oracle]
        .filter(([, b]) => canvasBoundsIntersect(b, bounds))
        .map(([n]) => n)
        .sort((a, b) => a - b)
      expect(index.query(bounds).sort((a, b) => a - b)).toEqual(expected)
    }
    index.clear()
    expect(index.query(box(100000))).toEqual([])
  })

  it('includes negative grid boundaries, zero area and overflow without dropping matches', () => {
    const index = new CanvasSpatialIndex<string>(10)
    index.set('boundary', { minX: -20, minY: -10, maxX: -10, maxY: -10 }, 'boundary')
    index.set('overflow', { minX: -2e6, minY: -2e6, maxX: 2e6, maxY: 2e6 }, 'overflow')
    index.set('unknown', { minX: NaN, minY: 0, maxX: 0, maxY: 0 }, 'unknown')
    expect(index.query({ minX: -10, minY: -10, maxX: -10, maxY: -10 }).sort()).toEqual([
      'boundary',
      'overflow',
      'unknown'
    ])
    expect(index.query({ minX: -9, minY: -10, maxX: -9, maxY: -10 }).sort()).toEqual([
      'overflow',
      'unknown'
    ])
    index.set('boundary', { minX: 5, minY: 5, maxX: 5, maxY: 5 }, 'moved')
    expect(index.get('boundary')).toBe('moved')
    expect(index.query({ minX: -10, minY: -10, maxX: -10, maxY: -10 }).sort()).toEqual([
      'overflow',
      'unknown'
    ])
  })
})
