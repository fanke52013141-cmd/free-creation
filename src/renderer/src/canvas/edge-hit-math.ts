import type { Editor, TLShapeId } from 'tldraw'
import type { EdgePoint } from './edge-geometry'
import { NODE_PORT_OUTSET } from './edge-geometry'
import type { NodeCardShape } from './NodeCardShape'
import { canvasNodePortLayout } from './node-port-layout'
import { nodePageIndex } from './node-page-index'

export interface CubicBezierCurve {
  x0: number
  y0: number
  c1x: number
  c1y: number
  c2x: number
  c2y: number
  x1: number
  y1: number
  minX: number
  minY: number
  maxX: number
  maxY: number
}

/**
 * 与 edge-geometry.ts buildDataEdgePath 完全同源的三次贝塞尔几何与保守控制点 AABB。
 * 同时产出 SVG path 字符串与纯数学命中曲线，消除 path.getBBox() 与 isPointInStroke() DOM 调用。
 */
export function buildDataEdgeCurve(
  start: EdgePoint,
  end: EdgePoint,
  opts?: { backward?: boolean }
): { path: string; curve: CubicBezierCurve } {
  let c1x: number
  let c1y: number
  let c2x: number
  let c2y: number
  if (opts?.backward) {
    const lift = Math.abs(end.x - start.x) * 0.25
    const topY = Math.min(start.y, end.y) - lift
    c1x = start.x
    c1y = topY
    c2x = end.x
    c2y = topY
  } else {
    const dx = end.x - start.x
    const handle = Math.abs(dx) * 0.46
    const direction = dx >= 0 ? 1 : -1
    c1x = start.x + direction * handle
    c1y = start.y
    c2x = end.x - direction * handle
    c2y = end.y
  }

  const curve: CubicBezierCurve = {
    x0: start.x,
    y0: start.y,
    c1x,
    c1y,
    c2x,
    c2y,
    x1: end.x,
    y1: end.y,
    minX: Math.min(start.x, c1x, c2x, end.x),
    minY: Math.min(start.y, c1y, c2y, end.y),
    maxX: Math.max(start.x, c1x, c2x, end.x),
    maxY: Math.max(start.y, c1y, c2y, end.y)
  }

  return {
    path: `M ${start.x} ${start.y} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${end.x} ${end.y}`,
    curve
  }
}

function pointToSegmentDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax
  const dy = by - ay
  const lenSq = dx * dx + dy * dy
  if (lenSq === 0) {
    const ex = px - ax
    const ey = py - ay
    return ex * ex + ey * ey
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq))
  const projX = ax + t * dx
  const projY = ay + t * dy
  const ex = px - projX
  const ey = py - projY
  return ex * ex + ey * ey
}

/** 计算页面坐标点到三次贝塞尔曲线的近似最短距离。固定段数不保证屏幕像素误差，
 * 交互命中请使用 edgeCurveHitAtPagePoint。 */
export function distancePointToCubicBezier(
  px: number,
  py: number,
  curve: CubicBezierCurve,
  steps = 16
): number {
  let prevX = curve.x0
  let prevY = curve.y0
  let bestSq = Number.POSITIVE_INFINITY
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps
    const mt = 1 - t
    const mt2 = mt * mt
    const t2 = t * t
    const a = mt2 * mt
    const b = 3 * mt2 * t
    const c = 3 * mt * t2
    const d = t2 * t
    const x = a * curve.x0 + b * curve.c1x + c * curve.c2x + d * curve.x1
    const y = a * curve.y0 + b * curve.c1y + c * curve.c2y + d * curve.y1
    const distSq = pointToSegmentDistSq(px, py, prevX, prevY, x, y)
    if (distSq < bestSq) bestSq = distSq
    prevX = x
    prevY = y
  }
  return Math.sqrt(bestSq)
}

/**
 * Conservative hit test. The tolerance is page pixels, not a segment count.
 * A cubic lies inside its control-point bounds. Inside that broad phase we
 * split only ambiguous intervals and accept only an actual curve witness,
 * or a chord point whose deviation bound proves the witness is in range.
 */
export function edgeCurveHitAtPagePoint(
  point: EdgePoint,
  curve: CubicBezierCurve,
  tolerance: number,
  zoom: number
): boolean {
  if (!Number.isFinite(tolerance) || tolerance < 0) return false
  const { x, y } = point
  if (
    x < curve.minX - tolerance ||
    x > curve.maxX + tolerance ||
    y < curve.minY - tolerance ||
    y > curve.maxY + tolerance
  )
    return false

  const toleranceSq = tolerance * tolerance
  const subpixel = 1 / (1024 * (zoom > 0 && Number.isFinite(zoom) ? zoom : 1))
  const visit = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    x3: number,
    y3: number,
    depth: number
  ): boolean => {
    const dx = x3 - x0
    const dy = y3 - y0
    const chordSq = dx * dx + dy * dy
    const t = chordSq ? Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / chordSq)) : 0
    const chordDistance = Math.hypot(x - x0 - t * dx, y - y0 - t * dy)
    // The straight chord expressed as a cubic has its controls at 1/3 and 2/3.
    // Interior Bernstein weights sum to at most 3/4, giving a pointwise error bound.
    const deviation =
      0.75 *
      Math.max(
        Math.hypot(x1 - x0 - dx / 3, y1 - y0 - dy / 3),
        Math.hypot(x2 - x3 + dx / 3, y2 - y3 + dy / 3)
      )
    if (chordDistance > tolerance + deviation) return false
    if (chordDistance + deviation <= tolerance) return true

    const mt = 1 - t
    const a = mt * mt * mt
    const b = 3 * mt * mt * t
    const c = 3 * mt * t * t
    const d = t * t * t
    const qx = x - (a * x0 + b * x1 + c * x2 + d * x3)
    const qy = y - (a * y0 + b * y1 + c * y2 + d * y3)
    if (qx * qx + qy * qy <= toleranceSq) return true
    // At the threshold we sample a real curve point, never inflate the hit area.
    if (deviation <= subpixel || depth >= 22) return false

    const x01 = (x0 + x1) / 2
    const y01 = (y0 + y1) / 2
    const x12 = (x1 + x2) / 2
    const y12 = (y1 + y2) / 2
    const x23 = (x2 + x3) / 2
    const y23 = (y2 + y3) / 2
    const x012 = (x01 + x12) / 2
    const y012 = (y01 + y12) / 2
    const x123 = (x12 + x23) / 2
    const y123 = (y12 + y23) / 2
    const xm = (x012 + x123) / 2
    const ym = (y012 + y123) / 2
    return (
      visit(x0, y0, x01, y01, x012, y012, xm, ym, depth + 1) ||
      visit(xm, ym, x123, y123, x23, y23, x3, y3, depth + 1)
    )
  }

  return visit(
    curve.x0,
    curve.y0,
    curve.c1x,
    curve.c1y,
    curve.c2x,
    curve.c2y,
    curve.x1,
    curve.y1,
    0
  )
}

/**
 * 纯数学判断页面坐标是否落在端口范围内。半径入参使用屏幕 CSS px，内部换算为页面坐标。
 * 替代全页 document.querySelectorAll('.port-dot') + getBoundingClientRect() 强制回流。
 */
export function findPortNearPagePoint(
  editor: Editor,
  pagePt: EdgePoint,
  screenRadiusPx: number
): { shapeId: TLShapeId; portId: string; side: 'in' | 'out' } | null {
  const zoom = editor.getCamera().z || 1
  const pageRadius = screenRadiusPx / zoom
  const searchMargin = NODE_PORT_OUTSET + pageRadius + 4
  const candidate = editor.getShapeAtPoint(pagePt, {
    hitInside: true,
    margin: searchMargin,
    filter: (s) => s.type === 'node-card' && s.opacity !== 0
  }) as NodeCardShape | undefined
  if (!candidate || candidate.type !== 'node-card') return null
  const bounds = editor.getShapePageBounds(candidate.id)
  if (!bounds) return null
  const conn = nodePageIndex(editor).portConnections.get(candidate.id)
  const inLayout = canvasNodePortLayout(candidate, 'in', conn?.in)
  const outLayout = canvasNodePortLayout(candidate, 'out', conn?.out)
  const toPageY = (offset: number): number =>
    candidate.props.h > 0 ? bounds.y + (bounds.height * offset) / candidate.props.h : bounds.y

  for (const p of inLayout.ports) {
    const px = bounds.x - NODE_PORT_OUTSET
    const py = toPageY(inLayout.offsets.get(p.id) ?? candidate.props.h / 2)
    if (Math.hypot(pagePt.x - px, pagePt.y - py) <= pageRadius) {
      return { shapeId: candidate.id, portId: p.id, side: 'in' }
    }
  }
  for (const p of outLayout.ports) {
    const px = bounds.maxX + NODE_PORT_OUTSET
    const py = toPageY(outLayout.offsets.get(p.id) ?? candidate.props.h / 2)
    if (Math.hypot(pagePt.x - px, pagePt.y - py) <= pageRadius) {
      return { shapeId: candidate.id, portId: p.id, side: 'out' }
    }
  }
  return null
}
