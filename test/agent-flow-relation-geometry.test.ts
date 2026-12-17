import { describe, expect, it } from 'vitest'
import {
  buildControlRelationGeometry,
  createRelationObstacleIndex,
  createRelationLabelOccupancy,
  type RelationRect
} from '../src/renderer/src/canvas/agent-flow-relation-geometry'

const CARD = { w: 340, h: 260 }

function card(x: number, y: number): RelationRect {
  return { x, y, ...CARD }
}

function numbers(path: string): number[] {
  return (path.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)
}

function samplePath(path: string, steps = 40): { x: number; y: number }[] {
  const [x0, y0, x1, y1, x2, y2, x3, y3] = numbers(path)
  const points: { x: number; y: number }[] = []
  for (let index = 0; index <= steps; index += 1) {
    const t = index / steps
    const mt = 1 - t
    points.push({
      x: mt ** 3 * x0 + 3 * mt ** 2 * t * x1 + 3 * mt * t ** 2 * x2 + t ** 3 * x3,
      y: mt ** 3 * y0 + 3 * mt ** 2 * t * y1 + 3 * mt * t ** 2 * y2 + t ** 3 * y3
    })
  }
  return points
}

function onBounds(point: { x: number; y: number }, rect: RelationRect): boolean {
  const eps = 0.5
  return (
    (Math.abs(point.x - rect.x) < eps &&
      point.y >= rect.y - eps &&
      point.y <= rect.y + rect.h + eps) ||
    (Math.abs(point.x - (rect.x + rect.w)) < eps &&
      point.y >= rect.y - eps &&
      point.y <= rect.y + rect.h + eps) ||
    (Math.abs(point.y - rect.y) < eps &&
      point.x >= rect.x - eps &&
      point.x <= rect.x + rect.w + eps) ||
    (Math.abs(point.y - (rect.y + rect.h)) < eps &&
      point.x >= rect.x - eps &&
      point.x <= rect.x + rect.w + eps)
  )
}

function labelBox(geometry: ReturnType<typeof buildControlRelationGeometry>): RelationRect {
  return { x: geometry.labelX - 36, y: geometry.labelY - 11, w: 72, h: 22 }
}

function overlaps(a: RelationRect, b: RelationRect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

describe('控制关系连线几何', () => {
  it('横向排列从相对的左右边出入，箭头落在目标左边缘', () => {
    const source = card(100, 100)
    const target = card(760, 100)
    const geometry = buildControlRelationGeometry(source, target)

    expect(geometry.source.side).toBe('right')
    expect(geometry.target.side).toBe('left')
    expect(geometry.source.x).toBe(source.x + source.w)
    expect(geometry.target.x).toBe(target.x)
    expect(geometry.target.y).toBeGreaterThanOrEqual(target.y)
    expect(geometry.target.y).toBeLessThanOrEqual(target.y + target.h)
  })

  it('反向横向排列仍然从相对的左右边出入', () => {
    const source = card(760, 100)
    const target = card(100, 100)
    const geometry = buildControlRelationGeometry(source, target)

    expect(geometry.source.side).toBe('left')
    expect(geometry.target.side).toBe('right')
    expect(geometry.target.x).toBe(target.x + target.w)
  })

  it('纵向排列从上下边出入，箭头落在目标上边缘', () => {
    const source = card(300, 100)
    const target = card(300, 640)
    const geometry = buildControlRelationGeometry(source, target)

    expect(geometry.source.side).toBe('bottom')
    expect(geometry.target.side).toBe('top')
    expect(geometry.target.y).toBe(target.y)
    expect(geometry.target.x).toBeGreaterThanOrEqual(target.x)
    expect(geometry.target.x).toBeLessThanOrEqual(target.x + target.w)
  })

  it('目标在上方时从上方出、下方入', () => {
    const source = card(300, 640)
    const target = card(300, 100)
    const geometry = buildControlRelationGeometry(source, target)

    expect(geometry.source.side).toBe('top')
    expect(geometry.target.side).toBe('bottom')
    expect(geometry.target.y).toBe(target.y + target.h)
  })

  it('斜向布局取较短边，不再默认接顶部', () => {
    const source = card(100, 100)
    const target = card(760, 640)
    const geometry = buildControlRelationGeometry(source, target)

    expect(geometry.source.side).not.toBe('top')
    expect(geometry.target.side).not.toBe('top')
    expect(geometry.target.side === 'left' || geometry.target.side === 'top').toBe(true)
    expect(onBounds({ x: geometry.target.x, y: geometry.target.y }, target)).toBe(true)
  })

  it('45° 斜向布局不因浮点误差退回顶部锚点', () => {
    const source = card(100, 100)
    const target = card(760, 760)
    const geometry = buildControlRelationGeometry(source, target)

    expect(geometry.source.side).toBe('right')
    expect(geometry.target.side).toBe('left')
  })

  it('近邻与重叠布局仍把箭头放在目标外边缘，标签不压卡片', () => {
    const source = card(100, 100)
    const target = card(260, 180)
    const geometry = buildControlRelationGeometry(source, target, [source, target])

    expect(onBounds({ x: geometry.target.x, y: geometry.target.y }, target)).toBe(true)
    expect(overlaps(labelBox(geometry), source)).toBe(false)
    expect(overlaps(labelBox(geometry), target)).toBe(false)
  })

  it('中间有阻挡卡片时选择不穿过卡片的路径', () => {
    const source = card(0, 100)
    const target = card(900, 100)
    const obstacle = { x: 420, y: 0, w: 180, h: 520 }
    const geometry = buildControlRelationGeometry(source, target, [source, obstacle, target])

    const points = samplePath(geometry.path)
    expect(
      points.some(
        (point) =>
          point.x > obstacle.x + 2 &&
          point.x < obstacle.x + obstacle.w - 2 &&
          point.y > obstacle.y + 2 &&
          point.y < obstacle.y + obstacle.h - 2
      )
    ).toBe(false)
    expect(onBounds({ x: geometry.target.x, y: geometry.target.y }, target)).toBe(true)
  })

  it('标签避开阻挡卡片', () => {
    const source = card(0, 100)
    const target = card(900, 100)
    const obstacle = { x: 480, y: 40, w: 120, h: 160 }
    const geometry = buildControlRelationGeometry(source, target, [source, obstacle, target])
    const box = labelBox(geometry)

    expect(overlaps(box, obstacle)).toBe(false)
    expect(overlaps(box, source)).toBe(false)
    expect(overlaps(box, target)).toBe(false)
  })

  it('移动与缩放页面坐标时锚点和标签等比缩放', () => {
    const source = card(100, 100)
    const target = card(760, 640)
    const original = buildControlRelationGeometry(source, target, [source, target])
    const double = (rect: RelationRect): RelationRect => ({
      x: rect.x * 2,
      y: rect.y * 2,
      w: rect.w * 2,
      h: rect.h * 2
    })
    const scaled = buildControlRelationGeometry(double(source), double(target), [
      double(source),
      double(target)
    ])

    expect(scaled.source.x).toBeCloseTo(original.source.x * 2)
    expect(scaled.source.y).toBeCloseTo(original.source.y * 2)
    expect(scaled.target.x).toBeCloseTo(original.target.x * 2)
    expect(scaled.target.y).toBeCloseTo(original.target.y * 2)
    const originalNumbers = numbers(original.path)
    const scaledNumbers = numbers(scaled.path)
    expect(scaledNumbers).toHaveLength(originalNumbers.length)
    for (let index = 0; index < originalNumbers.length; index += 1) {
      expect(scaledNumbers[index]).toBeCloseTo(originalNumbers[index] * 2, 1)
    }
  })

  it('箭头终点位于目标卡片外边缘且不进入卡片内部', () => {
    for (const [dx, dy] of [
      [420, 0],
      [-420, 0],
      [0, 360],
      [0, -360],
      [420, 360],
      [-420, -360]
    ]) {
      const source = card(500, 500)
      const target = card(500 + dx, 500 + dy)
      const geometry = buildControlRelationGeometry(source, target, [source, target])
      expect(onBounds({ x: geometry.target.x, y: geometry.target.y }, target)).toBe(true)
      const [lastX, lastY] = numbers(geometry.path).slice(-2)
      expect(lastX).toBeCloseTo(geometry.target.x)
      expect(lastY).toBeCloseTo(geometry.target.y)
    }
  })

  it('L3：preferBottom（返工线）水平布局时改走底边→底边下弧', () => {
    const source = card(760, 100)
    const target = card(100, 100)
    const plain = buildControlRelationGeometry(source, target)
    const rework = buildControlRelationGeometry(source, target, [source, target], undefined, {
      preferBottom: true
    })
    expect(rework.source.side).toBe('bottom')
    expect(rework.target.side).toBe('bottom')
    // 下弧：路径采样点整体不低于两端底边（向外法线向下）。
    const bottomY = source.y + source.h
    for (const point of samplePath(rework.path)) expect(point.y).toBeGreaterThanOrEqual(bottomY - 1)
    // 不传偏好时保持原选边（左右相对边）。
    expect(plain.source.side).toBe('left')
    expect(plain.target.side).toBe('right')
  })

  it('L3：preferBottom 遇穿卡障碍仍让位于避障罚分', () => {
    const source = card(100, 100)
    const target = card(760, 100)
    // 底边路径正下方放一张障碍卡：底→底曲线会穿卡，罚分应压过偏好。
    const blocker = card(380, 420)
    const geometry = buildControlRelationGeometry(
      source,
      target,
      [source, target, blocker],
      undefined,
      {
        preferBottom: true
      }
    )
    const hitsBlocker = samplePath(geometry.path).some(
      (point) =>
        point.x > blocker.x &&
        point.x < blocker.x + blocker.w &&
        point.y > blocker.y &&
        point.y < blocker.y + blocker.h
    )
    expect(hitsBlocker).toBe(false)
  })
})

describe('control relation conservative obstacle index', () => {
  it('exactly matches exhaustive paths, anchors and labels across 320 deterministic layouts', () => {
    let state = 0x12ab34cd
    const random = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return state / 0x100000000
    }
    for (let index = 0; index < 320; index += 1) {
      const zoom = [0.18, 0.5, 0.75, 1, 1.6, 2.5][index % 6]
      const shift = index % 17 === 0 ? 1_000_000 : (random() - 0.5) * 2_000
      const rect = (x: number, y: number, w = 340, h = 260): RelationRect => ({
        x: (shift + x) * zoom,
        y: y * zoom,
        w: w * zoom,
        h: h * zoom
      })
      const source = rect(0, 0)
      const span = index % 7 === 0 ? 18_000 : 420
      const target =
        index % 8 === 0
          ? rect(152, index % 16 === 0 ? 0 : 92)
          : rect((index % 2 ? -1 : 1) * span, [0, span, -span, 20][index % 4])
      const rects = [source, target]
      for (let n = 0; n < 40; n++) {
        const area = n % 2 === 0 ? 1_050 : span * 3
        rects.push(
          rect(
            (random() - 0.5) * area,
            (random() - 0.5) * area,
            n % 15 === 0 ? 0 : 120 + random() * 520,
            n % 11 === 0 ? 0 : 90 + random() * 460
          )
        )
      }
      // Repeated overlapping obstacles, huge rectangles, and identical IDs:
      // the original algorithm excludes objects, not IDs or equal bounds.
      if (index % 11 === 0) rects.push(rect(-5, -220, span + 240, 880), { ...source })
      const label = index % 3 === 0 ? { width: 105, height: 28 } : undefined
      const preferBottom = index % 2 === 1
      const expected = buildControlRelationGeometry(source, target, rects, label, { preferBottom })
      const optimized = buildControlRelationGeometry(source, target, rects, label, {
        preferBottom,
        obstacleIndex: createRelationObstacleIndex(rects)
      })
      expect(optimized, `layout ${index}`).toEqual(expected)
    }
  })

  it('keeps an off-screen rectangle in the legacy all-labels-blocked fallback', () => {
    const source = card(0, 0)
    const target = card(1200, 0)
    const rects = [
      source,
      target,
      { x: -1500, y: -1500, w: 4500, h: 3000 },
      { x: 90000, y: -12000, w: 66, h: 44 }
    ]
    const expected = buildControlRelationGeometry(source, target, rects)
    expect(expected.labelY).toBe(-12017)
    expect(
      buildControlRelationGeometry(source, target, rects, undefined, {
        obstacleIndex: createRelationObstacleIndex(rects)
      })
    ).toEqual(expected)
  })

  it('does not reuse a mismatched index or index malformed rectangle bounds', () => {
    const source = card(0, 0)
    const target = card(730, 35)
    const rects = [source, target, { x: 300, y: 200, w: -1, h: 2 }]
    const malformed = createRelationObstacleIndex(rects)
    expect(malformed.usable).toBe(false)
    const expected = buildControlRelationGeometry(source, target, rects)
    expect(
      buildControlRelationGeometry(source, target, rects, undefined, { obstacleIndex: malformed })
    ).toEqual(expected)
    const otherFrame = createRelationObstacleIndex([source, target, card(450, -3)])
    expect(
      buildControlRelationGeometry(source, target, rects, undefined, { obstacleIndex: otherFrame })
    ).toEqual(expected)
  })

  it('eliminates distant obstacle candidates without redefining the hit or tie predicates', () => {
    const source = card(0, 0)
    const target = card(730, 35)
    const rects = [
      source,
      target,
      card(470, -9),
      ...Array.from({ length: 1200 }, (_, index) =>
        card(2000 + (index % 50) * 450, 1900 + Math.floor(index / 50) * 380)
      )
    ]
    const base = createRelationObstacleIndex(rects)
    let visits = 0
    let queries = 0
    const indexed = buildControlRelationGeometry(source, target, rects, undefined, {
      obstacleIndex: {
        ...base,
        query(bounds) {
          const candidates = base.query(bounds)
          queries++
          visits += candidates.length
          return candidates
        }
      }
    })
    expect(indexed).toEqual(buildControlRelationGeometry(source, target, rects))
    expect(queries).toBeGreaterThan(16)
    expect(visits).toBeLessThan(queries * 8)
  })
})

it('reserves non-overlapping labels for six colliding control relations without changing paths', () => {
  const source = card(140, 105), target = card(520, 105)
  const obstacles = [source, target], occupiedLabels = createRelationLabelOccupancy()
  const baseline = buildControlRelationGeometry(source, target, obstacles)
  const labels: Array<{ x: number; y: number }> = []
  for (let n = 0; n < 6; n++) {
    const placed = buildControlRelationGeometry(source, target, obstacles, undefined, { occupiedLabels })
    expect(placed.path).toBe(baseline.path)
    for (const prior of labels) {
      expect(Math.abs(prior.x - placed.labelX) >= 72 || Math.abs(prior.y - placed.labelY) >= 22).toBe(true)
    }
    occupiedLabels.reserve(placed.labelX, placed.labelY)
    labels.push({ x: placed.labelX, y: placed.labelY })
  }
})
