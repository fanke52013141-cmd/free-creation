import { useId, useLayoutEffect, useMemo, useRef, type RefObject } from 'react'
import { react, useValue, type Editor, type TLShapeId } from 'tldraw'
import { canvasControlRelations } from './agent-flow-declarations'
import { CONTROL_LABELS } from '@shared/agent-flow/declarations'
import { NODE_ACCENTS } from '../nodes/registry'
import { useNodePanelStore } from '../stores/nodePanel'
import { useEdgeSelectionStore } from '../stores/edgeSelection'
import { useFlowFocusStore } from '../stores/flowFocus'
import { nodePageIndex } from './node-page-index'
import './agent-flow-relations.css'
import { NODE_UI } from './node-ui-tokens'
import {
  buildControlRelationGeometry,
  createRelationObstacleIndex,
  createRelationLabelOccupancy,
  type RelationRect
} from './agent-flow-relation-geometry'
import { useComputedValue } from './use-computed-value'

type CardRect = RelationRect & { id: string }

function sameRects(left: CardRect[], right: CardRect[]): boolean {
  return (
    left.length === right.length &&
    left.every((a, index) => {
      const b = right[index]
      return a.id === b.id && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h
    })
  )
}

function visiblePageRects(editor: Editor): CardRect[] {
  return editor.getCurrentPageShapes().flatMap((shape) => {
    if (shape.type !== 'node-card' || editor.isShapeHidden(shape.id)) return []
    const bounds = editor.getShapePageBounds(shape.id)
    return bounds ? [{ id: shape.id, x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h }] : []
  })
}

/** Read-only control view. Config is the only persisted truth, not another shape/edge graph. */
export function AgentFlowRelationLayer({
  editor,
  hostRef
}: {
  editor: Editor
  hostRef: RefObject<HTMLDivElement | null>
}): React.JSX.Element | null {
  const hasControlNodes = useValue(
    'agent-flow control nodes present',
    () => nodePageIndex(editor).counts.controlFlowNodes > 0,
    [editor]
  )
  // 画布无控制类节点时不挂载任何监听/tick，彻底零开销。
  if (!hasControlNodes) return null
  return <AgentFlowRelationContent editor={editor} hostRef={hostRef} />
}

function AgentFlowRelationContent({
  editor,
  hostRef
}: {
  editor: Editor
  hostRef: RefObject<HTMLDivElement | null>
}): React.JSX.Element | null {
  const showControlRelations = useFlowFocusStore((state) => state.showControlRelations)
  const maskId = `flow-relations-${useId().replace(/:/g, '')}`
  const relations = useValue(
    'control relation declarations',
    () => canvasControlRelations(editor),
    [editor]
  )
  const hasRelations = relations.length > 0
  const pageRects = useComputedValue(
    'visible control relation card boxes',
    () => (hasRelations ? visiblePageRects(editor) : []),
    sameRects,
    [editor, hasRelations]
  )
  const zoom = useValue('control relation zoom', () => editor.getZoomLevel(), [editor])
  const selectedIds = useValue('control relation selection', () => editor.getSelectedShapeIds(), [
    editor
  ])
  const { rects, lines } = useMemo(() => {
    // Still solve in screen pixels (fixed obstacle margins and label sizes).
    // At this zoom a camera pan is a common translation, not a new layout.
    const header = NODE_UI.header.height * zoom
    const rects = pageRects.map((rect) => ({
      id: rect.id,
      x: rect.x * zoom,
      y: rect.y * zoom - header,
      w: rect.w * zoom,
      h: rect.h * zoom + header
    }))
    const byId = new Map(rects.map((rect) => [rect.id, rect]))
    const obstacleIndex = rects.length >= 24 ? createRelationObstacleIndex(rects) : undefined
    const occupiedLabels = createRelationLabelOccupancy()
    const lines = relations.flatMap((relation) => {
      const source = byId.get(relation.sourceNodeId)
      const target = byId.get(relation.targetNodeId)
      if (!source || !target) return []
      const geometry = buildControlRelationGeometry(source, target, rects, undefined, {
        preferBottom: relation.kind === 'rework',
        obstacleIndex,
        occupiedLabels
      })
      occupiedLabels.reserve(geometry.labelX, geometry.labelY)
      return [{ ...relation, ...geometry }]
    })
    return { rects, lines }
  }, [pageRects, relations, zoom])
  const cutouts = useRef<SVGGElement>(null)
  const curves = useRef<SVGGElement>(null)
  const labels = useRef<SVGGElement>(null)
  const visible = lines.length > 0

  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host || !visible) return
    let offset = host.getBoundingClientRect()
    let applied = ''
    const project = (): void => {
      const camera = editor.getCamera()
      const viewport = editor.getViewportScreenBounds()
      // Same translation as editor.pageToScreen({ x: 0, y: 0 }), but read the
      // viewport reactively so there is no permanent camera tick listener.
      const x = camera.x * camera.z + viewport.x - offset.left
      const y = camera.y * camera.z + viewport.y - offset.top
      const transform = `translate(${x} ${y})`
      if (applied === transform) return
      applied = transform
      cutouts.current?.setAttribute('transform', transform)
      curves.current?.setAttribute('transform', transform)
      labels.current?.setAttribute('transform', transform)
    }
    const updateViewport = (): void => {
      offset = host.getBoundingClientRect()
      project()
    }
    const observer = new ResizeObserver(updateViewport)
    observer.observe(host)
    const stopProjecting = react('control relation camera translation', project)
    editor.on('resize', updateViewport)
    window.addEventListener('resize', updateViewport)
    return () => {
      observer.disconnect()
      stopProjecting()
      editor.off('resize', updateViewport)
      window.removeEventListener('resize', updateViewport)
    }
  }, [editor, hostRef, visible])
  const maskRects = useMemo(
    () =>
      rects.map((rect) => (
        <rect key={rect.id} x={rect.x} y={rect.y} width={rect.w} height={rect.h} fill="black" />
      )),
    [rects]
  )
  if (!visible) return null
  const selection = new Set<string>(selectedIds)
  const focusActive = selection.size > 0
  const isDimmed = (line: (typeof lines)[number]): boolean =>
    focusActive && !selection.has(line.sourceNodeId) && !selection.has(line.targetNodeId)
  // 降噪：未开启「编排虚线」且未选中节点时，非返工控制线默认隐身（保留 DOM 与语义 stroke 供几何/色值检测）。
  const isQuiet = (line: (typeof lines)[number]): boolean =>
    !showControlRelations && !focusActive && line.kind !== 'rework'
  const openOwner = (id: string): void => {
    useEdgeSelectionStore.getState().clear()
    editor.select(id as TLShapeId)
    useNodePanelStore.getState().open('contract', id as TLShapeId, 'settings')
  }
  const CONTROL_KINDS = ['controls', 'observes', 'review-gate', 'rework'] as const
  return (
    <svg className="agent-flow-relation-layer" aria-label="控制关系（虚线，不是数据连线）">
      <defs>
        {CONTROL_KINDS.map((kind) => (
          <marker
            key={kind}
            id={`${maskId}-arrow-${kind}`}
            viewBox="0 0 8 8"
            refX={7}
            refY={4}
            markerWidth={7}
            markerHeight={7}
            orient="auto"
          >
            <path d="M 0 0 L 8 4 L 0 8" fill="none" className={`flow-arrow-${kind}`} />
          </marker>
        ))}
        <mask id={maskId}>
          <rect width="100%" height="100%" fill="white" />
          <g ref={cutouts}>{maskRects}</g>
        </mask>
      </defs>
      <g mask={`url(#${maskId})`}>
        <g ref={curves} data-relation-plane="curves">
          {lines.map((line) => (
            <path
              key={line.id}
              data-control-kind={line.kind}
              data-control-owner={line.ownerNodeId}
              data-control-target={line.targetNodeId}
              data-control-source={line.sourceNodeId}
              data-anchor-source={line.source.side}
              data-anchor-target={line.target.side}
              data-arrow-x={line.target.x}
              data-arrow-y={line.target.y}
              d={line.path}
              markerEnd={`url(#${maskId}-arrow-${line.kind})`}
              stroke={NODE_ACCENTS['state-machine']}
              className={`agent-flow-control-path${isDimmed(line) ? ' is-dimmed' : ''}${isQuiet(line) ? ' is-flow-quiet' : ''}`}
            />
          ))}
        </g>
      </g>
      <g ref={labels}>
        {lines.map((line) => (
          <g
            key={line.id}
            role="button"
            tabIndex={isQuiet(line) ? -1 : 0}
            aria-hidden={isQuiet(line) || undefined}
            aria-label={`配置控制关系：${CONTROL_LABELS[line.kind]}`}
            className={`agent-flow-control-label${isDimmed(line) ? ' is-dimmed' : ''}${isQuiet(line) ? ' is-flow-quiet' : ''}`}
            transform={`translate(${line.labelX},${line.labelY})`}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => openOwner(line.ownerNodeId)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                openOwner(line.ownerNodeId)
              }
            }}
          >
            <rect x={-36} y={-11} width={72} height={22} rx={5} />
            <text textAnchor="middle" dominantBaseline="middle">
              {CONTROL_LABELS[line.kind]}
            </text>
            <title>点击打开所属节点设置</title>
          </g>
        ))}
      </g>
    </svg>
  )
}
