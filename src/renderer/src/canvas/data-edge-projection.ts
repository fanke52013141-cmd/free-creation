// 纯派生的连线几何与按序快照：不读 DOM，不改变编辑器图或业务记录。
import {
  computed,
  unsafe__withoutCapture,
  type Computed,
  type Editor,
  type TLShape,
  type TLShapeId
} from 'tldraw'
import { getNodeType, PORT_COLORS } from '../nodes/registry'
import type { ConnectionFrom } from '../stores/connection'
import type { NodeCardShape } from './NodeCardShape'
import { isBackwardEdge, NODE_PORT_OUTSET } from './edge-geometry'
import { buildDataEdgeCurve, type CubicBezierCurve } from './edge-hit-math'
import { portPairCompatible } from './graph'
import { canvasNodePortLayout, resolveNodeCanvasPorts } from './node-port-layout'
import { readIterationSnapshot } from './iteration-lanes'
import { canvasGeometryIndex, type CanvasGeometryIndex } from './canvas-geometry-index'
import { nodePageIndex } from './node-page-index'
import { edgePathPositions, reuseDirtyEdgePaths } from './edge-path-reuse'

export interface PageEdge {
  id: TLShapeId
  path: string
  curve: CubicBezierCurve
  color: string
  /** 视觉流向始终由真实数据源指向真实消费者（或由操作节点指向其产物）。 */
  sourceId: TLShapeId
  targetId: TLShapeId
  provenance?: boolean
  /** 可选虚线间隔（如循环体框↔循环节点的关联虚线）；缺省为实线。 */
  dash?: string
  /**
   * 端口已不存在（backend 切换、参数删除等）的存量边。必须继续画出警示样式：
   * 此前直接跳过会让它在画布上不可见、不可选中，运行期才报「连线指向不存在的
   * 输入端口」。仅可视化与可删除，不做自动清理。
   */
  invalid?: boolean
}

function collectEdges(
  editor: Editor,
  draftFrom: ConnectionFrom | null,
  geometry: CanvasGeometryIndex,
  shapes: readonly TLShape[]
): PageEdge[] {
  const result: PageEdge[] = []
  const { portConnections: connections, rawArrowById } = nodePageIndex(editor)
  const layouts = new Map<string, Map<string, number>>()
  const getOffsets = (
    shape: NodeCardShape,
    direction: 'in' | 'out',
    ports: ReturnType<typeof getNodePortsForShape>['in']
  ): Map<string, number> => {
    const key = `${shape.id}:${direction}`
    const cached = layouts.get(key)
    if (cached) return cached
    const candidates = new Set(
      !draftFrom || draftFrom.shapeId === shape.id
        ? []
        : direction === 'in' && draftFrom.direction !== 'in'
          ? ports
              .filter((port) =>
                portPairCompatible({ type: draftFrom.portType, schema: draftFrom.schema }, port)
              )
              .map((port) => port.id)
          : direction === 'out' && draftFrom.direction === 'in'
            ? ports
                .filter((port) =>
                  portPairCompatible(port, {
                    type: draftFrom.portType,
                    schema: draftFrom.schema
                  })
                )
                .map((port) => port.id)
            : []
    )
    const visible = canvasNodePortLayout(
      shape,
      direction,
      connections.get(shape.id)?.[direction],
      candidates
    ).offsets
    layouts.set(key, visible)
    return visible
  }

  for (const shape of shapes) {
    if (shape.type === 'arrow') {
      const arrow = shape
      const indexed = rawArrowById.get(arrow.id)
      const start = indexed?.startId
      const end = indexed?.endId
      if (typeof arrow.meta?.iterationProvenance === 'string' && start && end) {
        const source = editor.getShape<NodeCardShape>(start)
        const target = editor.getShape<NodeCardShape>(end)
        if (source?.type !== 'node-card' || target?.type !== 'node-card') continue
        const sourceBounds = geometry.entry(source.id)
        const targetBounds = geometry.entry(target.id)
        if (!sourceBounds || !targetBounds) continue
        const sourceSnapshot = readIterationSnapshot(source)
        const sourceSpec = sourceSnapshot
          ? getNodeType(sourceSnapshot.role)
          : getNodeType(source.props.nodeType)
        const { path, curve } = buildDataEdgeCurve(
          { x: sourceBounds.maxX + NODE_PORT_OUTSET, y: sourceBounds.y + sourceBounds.height / 2 },
          { x: targetBounds.x - NODE_PORT_OUTSET, y: targetBounds.y + targetBounds.height / 2 },
          {
            backward: isBackwardEdge(
              sourceBounds.x + sourceBounds.width / 2,
              targetBounds.x + targetBounds.width / 2
            )
          }
        )
        result.push({
          id: arrow.id,
          color: sourceSpec?.color ?? '#94a3b8',
          sourceId: source.id,
          targetId: target.id,
          provenance: true,
          curve,
          path
        })
        continue
      }
      if (
        !start ||
        !end ||
        typeof arrow.meta?.fromPort !== 'string' ||
        typeof arrow.meta?.toPort !== 'string'
      ) {
        continue
      }
      const source = editor.getShape<NodeCardShape>(start)
      const target = editor.getShape<NodeCardShape>(end)
      if (source?.type !== 'node-card' || target?.type !== 'node-card') continue
      if (source.opacity === 0 || target.opacity === 0 || arrow.opacity === 0) continue
      const srcMember = Boolean((source.meta as Record<string, unknown>)?.iterationTemplateMember)
      const tgtMember = Boolean((target.meta as Record<string, unknown>)?.iterationTemplateMember)
      if (srcMember !== tgtMember) continue
      const sourcePorts = getNodePortsForShape(source)
      const targetPorts = getNodePortsForShape(target)
      const fromIndex = sourcePorts.out.findIndex((port) => port.id === arrow.meta.fromPort)
      const toIndex = targetPorts.in.findIndex((port) => port.id === arrow.meta.toPort)
      const portMissing = fromIndex < 0 || toIndex < 0
      const fromY = portMissing
        ? undefined
        : getOffsets(source, 'out', sourcePorts.out).get(arrow.meta.fromPort)
      const toY = portMissing
        ? undefined
        : getOffsets(target, 'in', targetPorts.in).get(arrow.meta.toPort)
      if (!portMissing && (fromY === undefined || toY === undefined)) continue
      const sourceBounds = geometry.entry(source.id)
      const targetBounds = geometry.entry(target.id)
      if (!sourceBounds || !targetBounds) continue
      const sourceAnchorY =
        fromY === undefined
          ? sourceBounds.y + sourceBounds.height / 2
          : source.props.h > 0
            ? sourceBounds.y + (sourceBounds.height * fromY) / source.props.h
            : sourceBounds.y
      const targetAnchorY =
        toY === undefined
          ? targetBounds.y + targetBounds.height / 2
          : target.props.h > 0
            ? targetBounds.y + (targetBounds.height * toY) / target.props.h
            : targetBounds.y
      const fromPort = sourcePorts.out[fromIndex]
      const { path, curve } = buildDataEdgeCurve(
        { x: sourceBounds.maxX + NODE_PORT_OUTSET, y: sourceAnchorY },
        { x: targetBounds.x - NODE_PORT_OUTSET, y: targetAnchorY },
        {
          backward: isBackwardEdge(
            sourceBounds.x + sourceBounds.width / 2,
            targetBounds.x + targetBounds.width / 2
          )
        }
      )
      result.push({
        id: arrow.id,
        color:
          getNodeType(source.props.nodeType)?.color ??
          PORT_COLORS[fromPort?.type ?? 'any'] ??
          '#8f73ff',
        sourceId: source.id,
        targetId: target.id,
        invalid: portMissing,
        curve,
        path
      })
      continue
    }

    if (shape.type !== 'node-card') continue
    const card = shape as NodeCardShape
    const meta = card.meta as Record<string, unknown> | undefined
    const producerId = meta?.artifactProducerId
    if (typeof producerId === 'string' && meta?.artifactLinkHidden !== true) {
      const producer = editor.getShape<NodeCardShape>(producerId as TLShapeId)
      if (producer && producer.type === 'node-card') {
        const producerBounds = geometry.entry(producer.id)
        const assetBounds = geometry.entry(card.id)
        if (producerBounds && assetBounds) {
          const producerPorts = getNodePortsForShape(producer)
          const artifactPortId = meta?.artifactProducerPortId
          const fromIndex =
            typeof artifactPortId === 'string'
              ? producerPorts.out.findIndex((p) => p.id === artifactPortId)
              : -1
          const outIdx = fromIndex >= 0 ? fromIndex : producerPorts.out.length > 0 ? 0 : -1
          const producerOutOffsets = getOffsets(producer, 'out', producerPorts.out)
          const fromY =
            outIdx >= 0 ? producerOutOffsets.get(producerPorts.out[outIdx].id) : undefined
          const sourceAnchorY =
            fromY !== undefined && producer.props.h > 0
              ? producerBounds.y + (producerBounds.height * fromY) / producer.props.h
              : producerBounds.y + producerBounds.height / 2

          const assetPorts = getNodePortsForShape(card)
          const inIdx = assetPorts.in.length > 0 ? 0 : -1
          const toY =
            inIdx >= 0
              ? getOffsets(card, 'in', assetPorts.in).get(assetPorts.in[inIdx].id)
              : undefined
          const targetAnchorY =
            toY !== undefined && card.props.h > 0
              ? assetBounds.y + (assetBounds.height * toY) / card.props.h
              : assetBounds.y + assetBounds.height / 2

          const outPort = outIdx >= 0 ? producerPorts.out[outIdx] : undefined
          const producerSnapshot = readIterationSnapshot(producer)
          const producerSpec = producerSnapshot
            ? getNodeType(producerSnapshot.role)
            : getNodeType(producer.props.nodeType)
          const assetOutType = assetPorts.out[0]?.type
          const { path, curve } = buildDataEdgeCurve(
            { x: producerBounds.maxX + NODE_PORT_OUTSET, y: sourceAnchorY },
            { x: assetBounds.x - NODE_PORT_OUTSET, y: targetAnchorY },
            {
              backward: isBackwardEdge(
                producerBounds.x + producerBounds.width / 2,
                assetBounds.x + assetBounds.width / 2
              )
            }
          )
          result.push({
            id: `artifact:${card.id}` as TLShapeId,
            color:
              producerSpec?.color ??
              (assetOutType
                ? (PORT_COLORS[assetOutType] ?? '#94a3b8')
                : outPort
                  ? (PORT_COLORS[outPort.type] ?? '#94a3b8')
                  : '#94a3b8'),
            sourceId: producer.id,
            targetId: card.id,
            provenance: true,
            curve,
            path
          })
        }
      }
    }

    const loopId = meta?.iterationTemplateCard
    if (typeof loopId === 'string') {
      const cardBounds = geometry.entry(card.id)
      const loopBounds = geometry.entry(loopId as TLShapeId)
      if (cardBounds && loopBounds) {
        const sx = cardBounds.x + cardBounds.width / 2
        const sy = cardBounds.maxY
        const tx = loopBounds.x + loopBounds.width / 2
        const ty = loopBounds.y
        const midY = (sy + ty) / 2
        const path = `M ${sx} ${sy} C ${sx} ${midY}, ${tx} ${midY}, ${tx} ${ty}`
        const curve: CubicBezierCurve = {
          x0: sx,
          y0: sy,
          c1x: sx,
          c1y: midY,
          c2x: tx,
          c2y: midY,
          x1: tx,
          y1: ty,
          minX: Math.min(sx, tx),
          minY: Math.min(sy, ty, midY),
          maxX: Math.max(sx, tx),
          maxY: Math.max(sy, ty, midY)
        }
        result.push({
          id: `template-link:${card.id}` as TLShapeId,
          color: '#e0a458',
          sourceId: card.id,
          targetId: loopId as TLShapeId,
          provenance: true,
          dash: '9 7',
          curve,
          path
        })
      }
      if (meta?.iterationTemplateExpanded && cardBounds) {
        const bodyIds = (
          Array.isArray(meta.iterationTemplateBodyIds) ? meta.iterationTemplateBodyIds : []
        ).filter((id): id is string => typeof id === 'string')
        const bodies = bodyIds
          .map((id) => editor.getShape<NodeCardShape>(id as TLShapeId))
          .filter(
            (s): s is NodeCardShape => s !== undefined && s.type === 'node-card' && s.opacity !== 0
          )
        if (bodies.length > 0) {
          const first = geometry.entry(bodies[0].id)
          const last = geometry.entry(bodies[bodies.length - 1].id)
          if (first && last) {
            const frameCenterY = cardBounds.y + cardBounds.height / 2
            const inRes = buildDataEdgeCurve(
              { x: cardBounds.x, y: frameCenterY },
              { x: first.x - NODE_PORT_OUTSET, y: first.y + first.height / 2 },
              { backward: false }
            )
            result.push({
              id: `boundary-link:${card.id}:input` as TLShapeId,
              color: '#34d399',
              sourceId: card.id,
              targetId: bodies[0].id,
              provenance: true,
              curve: inRes.curve,
              path: inRes.path
            })
            const outRes = buildDataEdgeCurve(
              { x: last.maxX + NODE_PORT_OUTSET, y: last.y + last.height / 2 },
              { x: cardBounds.maxX, y: frameCenterY },
              { backward: false }
            )
            result.push({
              id: `boundary-link:${card.id}:output` as TLShapeId,
              color: '#34d399',
              sourceId: bodies[bodies.length - 1].id,
              targetId: card.id,
              provenance: true,
              curve: outRes.curve,
              path: outRes.path
            })
          }
        }
      }
    }
  }
  return result
}

interface EdgePathSnapshot {
  geometry: CanvasGeometryIndex
  edges: PageEdge[]
  positions: ReadonlyMap<string, number> | null
  incremental: boolean
  built: number
}

function regularEdgeShape(shape: TLShape, pageId: string | null): boolean {
  if (shape.parentId !== pageId) return false
  if (shape.type === 'arrow') return typeof shape.meta?.iterationProvenance !== 'string'
  if (shape.type !== 'node-card') return false
  const card = shape as NodeCardShape
  const meta = card.meta
  return (
    typeof meta?.artifactProducerId !== 'string' &&
    typeof meta?.iterationTemplateCard !== 'string' &&
    !meta?.iterationTemplateLoopId &&
    !meta?.iterationTemplateMember &&
    !meta?.iterationTemplateExpanded &&
    card.props.nodeType !== 'iterate' &&
    card.props.nodeType !== 'composite' &&
    !readIterationSnapshot(card)
  )
}

/** The path string includes every cubic point. Neither CSS flags nor
 * accessibility state are derived from mutable data on a retained path. */
function sameEdgePath(before: PageEdge, after: PageEdge): boolean {
  return (
    before.id === after.id &&
    before.path === after.path &&
    before.color === after.color &&
    before.sourceId === after.sourceId &&
    before.targetId === after.targetId &&
    before.provenance === after.provenance &&
    before.dash === after.dash &&
    before.invalid === after.invalid
  )
}

function readEdgePathSnapshot(
  editor: Editor,
  draftFrom: ConnectionFrom | null,
  geometry: CanvasGeometryIndex,
  previous: EdgePathSnapshot | undefined,
  allowIncremental: boolean
): EdgePathSnapshot {
  const { changes } = geometry
  const visible = (edge: PageEdge): boolean =>
    !editor.isShapeHidden(edge.sourceId) && !editor.isShapeHidden(edge.targetId)
  if (
    allowIncremental &&
    !draftFrom &&
    previous?.positions &&
    geometry.pageId === previous.geometry.pageId &&
    geometry.topologyVersion === previous.geometry.topologyVersion &&
    changes.fromRevision === previous.geometry.revision &&
    !changes.full &&
    changes.arrowIds.size <= Math.max(12, previous.edges.length / 4)
  ) {
    // B1 reports declared port/visibility and ancestor geometry changes.
    // Any new synthetic owner or a missing arrow makes this scope unsafe.
    const ordinary = [...changes.ids].every((id) => {
      const shape = editor.getShape(id)
      return !!shape && regularEdgeShape(shape, geometry.pageId)
    })
    if (ordinary) {
      const dirtyShapes = [...changes.arrowIds].map((id) => editor.getShape(id))
      if (
        dirtyShapes.every(
          (shape): shape is TLShape =>
            shape?.type === 'arrow' && regularEdgeShape(shape, geometry.pageId)
        )
      ) {
        const rebuilt = collectEdges(editor, null, geometry, dirtyShapes).filter(visible)
        const reused = reuseDirtyEdgePaths(
          previous.edges,
          changes.arrowIds,
          rebuilt,
          sameEdgePath,
          previous.positions
        )
        if (reused) {
          return {
            geometry,
            edges: reused,
            positions: previous.positions,
            incremental: true,
            built: dirtyShapes.length
          }
        }
      }
    }
  }

  const shapes = editor.getCurrentPageShapes()
  const edges = collectEdges(editor, draftFrom, geometry, shapes).filter(visible)
  return {
    geometry,
    edges,
    positions:
      allowIncremental &&
      !draftFrom &&
      shapes.every((shape) => regularEdgeShape(shape, geometry.pageId))
        ? edgePathPositions(edges)
        : null,
    incremental: false,
    built: edges.length
  }
}

export function createDataEdgePathSignal(
  editor: Editor,
  draftFrom: ConnectionFrom | null,
  allowIncremental: boolean
): Computed<EdgePathSnapshot> {
  return computed<EdgePathSnapshot>('data-edge path snapshot', (previous) => {
    const geometry = canvasGeometryIndex(editor)
    return unsafe__withoutCapture(() =>
      readEdgePathSnapshot(
        editor,
        draftFrom,
        geometry,
        typeof previous === 'object' && previous && 'edges' in previous ? previous : undefined,
        allowIncremental
      )
    )
  })
}

function getNodePortsForShape(
  shape: NodeCardShape
): ReturnType<typeof resolveNodeCanvasPorts>['ports'] {
  return resolveNodeCanvasPorts(shape).ports
}
