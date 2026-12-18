// 节点数据连线覆盖层（页面坐标 + 镜像 tldraw 相机变换）。
//
// 此前的实现是"屏幕坐标 SVG"：每当相机变化（编辑器 tick / resize），就用 requestAnimationFrame
// 触发一次 React 全量重渲染，把每条连线的 path 的 d、strokeWidth、drop-shadow 半径、mask 都
// 按新 zoom 重写一遍，再用页面坐标换算端点。快速 Ctrl+滚轮缩放时这等于每帧重算整层：
//   - 连线几何与节点卡片各自在不同的帧提交，端点会短暂脱离端口（视觉上"线闪一下/消失再出现"）；
//   - drop-shadow 半径随 zoom 每帧变化，而 .data-edge-visible 的 transition 又包含 filter，
//     等于每帧重新启动一次滤镜过渡，整层滤镜持续重算；
//   - 大面积 mask + 每帧失效的 SVG 内容，让缩放路径上的光栅化远超一帧预算。
//
// 现在几何只依赖页面坐标，缩放/平移交给与 tldraw 完全一致的 CSS transform 镜像：
// 路径、滤镜、mask 只在文档变化时重算，相机变化只写一个 transform 字符串（在绘制前由
// MutationObserver 同步），连线因此与节点卡片在同一合成层节奏上移动，不再闪烁。
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useValue, type Editor, type TLShapeId } from 'tldraw'
import type { NodeCardShape } from './NodeCardShape'
import { useEdgeSelectionStore } from '../stores/edgeSelection'
import { edgeCurveHitAtPagePoint, findPortNearPagePoint } from './edge-hit-math'
import { useConnectionStore } from '../stores/connection'
import { createDataEdgePathSignal, type PageEdge } from './data-edge-projection'
import { edgeMaskExtents, type EdgePageRect } from './edge-visual-extents'
import {
  edgeRenderWindow,
  projectEdgeViewport,
  sameEdgeRenderWindow
} from './edge-viewport-culling'
import { useComputedValue } from './use-computed-value'
import { markUndoPoint } from './history'
import { toast } from '../stores/toast'
import type { CanvasGeometryIndex } from './canvas-geometry-index'

type PageRect = EdgePageRect

/**
 * 节点页面边界（不是屏幕边界）。
 *
 * 数据线会被这些矩形挖空。节点始终是画布最上层的实体，连线不能穿透其内容区。
 */
function collectNodeRects(entries: CanvasGeometryIndex['entries']): PageRect[] {
  const result: PageRect[] = []
  for (const box of entries.values()) {
    if (box.maskEligible) result.push(box)
  }
  return result
}

/**
 * 把 tldraw 的相机变换镜像到连线层。
 *
 * tldraw 4.x 把 `scale(z) translate(x, y)` 写在 `.tl-html-layer.tl-shapes` 的 inline style 上；
 * 连线层使用同样的 1×1 盒模型与默认 transform-origin，直接复制该字符串即可与节点逐像素同步，
 * 不依赖 tldraw 内部坐标常量的推算。MutationObserver 在浏览器绘制前回调，因此同一帧内对齐。
 */
function mirrorCameraTransform(editor: Editor, frame: HTMLElement): () => void {
  const container = editor.getContainer()
  let layer: HTMLElement | null = null
  let attached = false
  let retryTimer: number | undefined
  const observer = new MutationObserver(() => sync())

  const sync = (): void => {
    if (!layer || !layer.isConnected) {
      const next = container.querySelector<HTMLElement>('.tl-shapes')
      if (!next) return
      if (next !== layer) {
        // tldraw 重挂载时层节点可能被替换；始终把观察器挂到当前节点上。
        observer.disconnect()
        observer.observe(next, { attributes: true, attributeFilter: ['style'] })
        layer = next
        attached = true
      }
    }
    const transform = layer.style.transform
    if (transform && frame.style.transform !== transform) frame.style.transform = transform
    // 命中层需要保持屏幕空间恒定的 14px 容差，页面坐标下折算成 14/zoom（见 CSS）。
    const zoom = editor.getCamera().z || 1
    const hitWidth = `${14 / zoom}px`
    if (frame.style.getPropertyValue('--edge-hit-width') !== hitWidth) {
      frame.style.setProperty('--edge-hit-width', hitWidth)
    }
  }

  sync()
  if (!attached) {
    // 编辑器挂载通常早于本层；极少数情况下重试几次，避免永久丢失同步。
    let retries = 0
    retryTimer = window.setInterval(() => {
      sync()
      retries += 1
      if (attached || retries > 40) {
        window.clearInterval(retryTimer)
        retryTimer = undefined
      }
    }, 50)
  }
  return () => {
    observer.disconnect()
    if (retryTimer !== undefined) window.clearInterval(retryTimer)
  }
}

/**
 * 节点数据连线覆盖层。
 *
 * 事件策略：本层此前用 14px 宽的透明描边路径直接拦截 pointerdown（DOM 层级在
 * tldraw 画布之外，事件无法传入 .tl-canvas），导致在连线附近按下鼠标时 tldraw
 * 的框选/平移永远无法启动。现在命中路径关闭 DOM 指针事件，选中、悬停与右键
 * 改为在 window 捕获阶段用 SVGGeometryElement.isPointInStroke 手动判定：
 * 命中连线才拦截事件，其余区域完全放行给 tldraw。
 */
function GradientBeam({ edge }: { edge: PageEdge }): React.JSX.Element | null {
  const id = useId()
  const { x0, y0, x1, y1 } = edge.curve
  const dx = x1 - x0
  const dy = y1 - y0
  if (dx === 0 && dy === 0) return null

  return (
    <g className="data-edge-flow">
      <defs>
        <linearGradient
          id={id}
          gradientUnits="userSpaceOnUse"
          x1={x0}
          y1={y0}
          x2={x0 + dx * 0.24}
          y2={y0 + dy * 0.24}
        >
          <stop offset="0" stopColor={edge.color} stopOpacity="0" />
          <stop offset="0.38" stopColor={edge.color} stopOpacity="0.22" />
          <stop offset="0.78" stopColor={edge.color} stopOpacity="1" />
          <stop offset="1" stopColor={edge.color} stopOpacity="0" />
          <animateTransform
            attributeName="gradientTransform"
            type="translate"
            from={`${-dx * 0.24} ${-dy * 0.24}`}
            to={`${dx} ${dy}`}
            dur="4.05s"
            repeatCount="indefinite"
          />
        </linearGradient>
      </defs>
      <path d={edge.path} stroke={`url(#${id})`} vectorEffect="non-scaling-stroke" />
    </g>
  )
}

const DataEdgeItem = memo(function DataEdgeItem({
  edge,
  active,
  hovered,
  dimmed,
  showFlow
}: {
  edge: PageEdge
  active: boolean
  hovered: boolean
  dimmed: boolean
  showFlow: boolean
}): React.JSX.Element {
  if (edge.provenance) {
    return (
      <g data-edge-id={edge.id} className={dimmed ? 'is-dimmed' : undefined}>
        <path
          className="data-edge-visible artifact-provenance-edge"
          d={edge.path}
          vectorEffect="non-scaling-stroke"
          style={{
            stroke: edge.color,
            color: edge.color,
            ...(edge.dash ? { strokeDasharray: edge.dash } : {})
          }}
        />
        {showFlow && !edge.dash && <GradientBeam edge={edge} />}
      </g>
    )
  }
  if (edge.invalid) {
    return (
      <g
        className={`data-edge is-invalid${active ? ' is-selected' : ''}${
          hovered ? ' is-hovered' : ''
        }${dimmed ? ' is-dimmed' : ''}`}
        data-edge-id={edge.id}
      >
        <path
          className="data-edge-visible"
          d={edge.path}
          vectorEffect="non-scaling-stroke"
          style={{ strokeDasharray: '10 7' }}
        />
      </g>
    )
  }
  return (
    <g
      className={`data-edge${active ? ' is-selected' : ''}${
        hovered ? ' is-hovered' : ''
      }${dimmed ? ' is-dimmed' : ''}`}
      data-edge-id={edge.id}
    >
      <path
        className="data-edge-visible"
        d={edge.path}
        vectorEffect="non-scaling-stroke"
        style={{ stroke: edge.color, color: edge.color }}
      />
      {showFlow && <GradientBeam edge={edge} />}
    </g>
  )
})

export function DataEdgeLayer({
  editor,
  interactive = true,
  activeOnlyEdgeFlow = false,
  skipEdgeHitDom = false,
  cullOffscreenEdges = false
}: {
  editor: Editor
  interactive?: boolean
  activeOnlyEdgeFlow?: boolean
  skipEdgeHitDom?: boolean
  cullOffscreenEdges?: boolean
}): React.JSX.Element {
  const selectedEdgeId = useEdgeSelectionStore((state) => state.selectedEdgeId)
  // `from` is stable while the pointer moves, so edge anchors reflow once when a
  // connection gesture starts or ends instead of recalculating on every mouse frame.
  const draftFrom = useConnectionStore((state) => state.draft?.from ?? null)
  const select = useEdgeSelectionStore((state) => state.select)
  const clearEdgeSelection = useEdgeSelectionStore((state) => state.clear)
  const [hoveredEdge, setHoveredEdge] = useState<{
    id: TLShapeId
    clientX: number
    clientY: number
  } | null>(null)
  // L3 聚焦：选中节点时淡化无关节点连线。useValue 追踪选区（实例态），
  // 不触发几何重算——只改 class，相机/文档监听口径不变。
  const selectedNodeIds = useValue(
    'data-edge focus selection',
    () =>
      new Set(
        editor
          .getSelectedShapes()
          .filter((shape) => shape.type === 'node-card')
          .map((shape) => shape.id)
      ),
    [editor]
  )
  const isDimmed = (edge: PageEdge): boolean =>
    selectedNodeIds.size > 0 &&
    !selectedNodeIds.has(edge.sourceId) &&
    !selectedNodeIds.has(edge.targetId)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const frameRef = useRef<HTMLDivElement | null>(null)
  const reactId = useId().replace(/:/g, '')
  const overlapMaskId = `data-edge-node-mask-${reactId}`

  useLayoutEffect(() => {
    const frame = frameRef.current
    if (!frame) return
    const unmirror = mirrorCameraTransform(editor, frame)
    const host = frame.closest('.canvas-host')
    const svg = svgRef.current
    if (!host || !svg) return unmirror
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    const syncMotion = (): void => {
      const pause = reducedMotion.matches ||
        host.classList.contains('is-camera-interacting') ||
        (activeOnlyEdgeFlow && host.classList.contains('is-canvas-dragging'))
      if (pause && !svg.animationsPaused()) svg.pauseAnimations()
      if (!pause && svg.animationsPaused()) svg.unpauseAnimations()
    }
    const motionObserver = new MutationObserver(syncMotion)
    motionObserver.observe(host, { attributes: true, attributeFilter: ['class'] })
    reducedMotion.addEventListener('change', syncMotion)
    syncMotion()
    return () => {
      unmirror()
      motionObserver.disconnect()
      reducedMotion.removeEventListener('change', syncMotion)
    }
  }, [editor, activeOnlyEdgeFlow])

  // The same-tick geometry snapshot isolates actual visual changes from
  // streaming text and persistence. Hide grouped/synthetic uncertainty behind
  // the full authoritative projection, not an inferred partial update.
  const pathSignal = useMemo(
    () => createDataEdgePathSignal(editor, draftFrom, cullOffscreenEdges),
    [editor, draftFrom, cullOffscreenEdges]
  )
  const { geometry, edges, built, incremental } = useValue(pathSignal)
  const nodeRects = useMemo(() => collectNodeRects(geometry.entries), [geometry.entries])
  const nodeRectsRef = useRef<PageRect[]>([])
  const edgesRef = useRef<PageEdge[]>([])
  useLayoutEffect(() => {
    nodeRectsRef.current = nodeRects
    edgesRef.current = edges
  })
  const hoveredEdgeId = hoveredEdge?.id ?? null
  const fullMask = useMemo(() => edgeMaskExtents(nodeRects), [nodeRects])
  const renderWindow = useComputedValue(
    'data edge conservative render window',
    () =>
      cullOffscreenEdges
        ? edgeRenderWindow(editor.getViewportPageBounds(), editor.getCamera().z)
        : null,
    sameEdgeRenderWindow,
    [editor, cullOffscreenEdges]
  )
  const {
    edges: paintedEdges,
    nodeRects: paintedNodeRects,
    mask
  } = useMemo(
    () =>
      projectEdgeViewport(edges, nodeRects, fullMask, renderWindow, selectedEdgeId, hoveredEdgeId),
    [edges, nodeRects, fullMask, renderWindow, selectedEdgeId, hoveredEdgeId]
  )
  const hoveredEdgeIsArtifact = hoveredEdge !== null && hoveredEdge.id.startsWith('artifact:')

  // window 捕获阶段处理连线交互：先于 tldraw 与 React 合成事件，能精确决定
  // “这次按下属于连线选中”还是“完全放行给画布框选”。
  useEffect(() => {
    if (!interactive) return
    /** 纯数学命中测试：无 SVG getScreenCTM / getBBox / isPointInStroke，无 .port-dot DOM 扫描。 */
    const hitTest = (clientX: number, clientY: number): TLShapeId | null => {
      const point = editor.screenToPage({ x: clientX, y: clientY })
      // 数据线即使几何上穿过卡片，也只能在节点下方；节点内部不能选中线、更不能出现剪刀。
      if (
        nodeRectsRef.current.some(
          (node) =>
            point.x >= node.x &&
            point.x <= node.x + node.width &&
            point.y >= node.y &&
            point.y <= node.y + node.height
        )
      ) {
        return null
      }
      const scale = editor.getCamera().z || 1
      // 端口可在无可见半圆提示的范围内跟随鼠标。该范围优先属于端口，不属于连线删除。
      if (findPortNearPagePoint(editor, point, 27)) {
        return null
      }
      // 命中描边恒为屏幕 14px，半宽换算到页面坐标。
      const pad = 7 / scale + 1
      for (const edge of edgesRef.current) {
        if (edgeCurveHitAtPagePoint(point, edge.curve, pad, scale)) {
          return edge.id
        }
      }
      return null
    }

    // This listener runs before the modal can stop bubbling. Ignore the
    // underlying canvas even when a modal/backdrop overlaps an actual edge.
    const canvasCovered = (): boolean =>
      Boolean(document.querySelector('.composite-canvas-overlay, .modal-shell-overlay'))
    const onPointerDown = (event: PointerEvent): void => {
      if (canvasCovered()) return
      // 剪刀是唯一会删除连线的显式操作，不能被窗口捕获阶段的连线选中逻辑截获。
      if (event.target instanceof Element && event.target.closest('.data-edge-scissors')) return
      // 预览弹层通过 portal 挂到 body；弹层上方即使覆盖着一条画布连线，也不能
      // 被连线的 window 捕获监听抢走 pointerdown，否则关闭按钮会收不到 click。
      if (event.target instanceof Element && event.target.closest('.media-preview-mask')) return
      if (event.target instanceof Element && event.target.closest('.agent-flow-control-label'))
        return
      // 端口与节点卡片在连接层之上（呈现规范 §8）。连线的 14px 命中描边端点
      // 恰好覆盖端口圆心，若不在这里放行，输出端口一旦接过一条连线就永远
      // 无法再从该端口拖出新连线，所有"一输出扇出多输入"的流程都会被阻断。
      if (event.target instanceof Element && event.target.closest('.node-card-wrap')) return
      const hit = hitTest(event.clientX, event.clientY)
      if (!hit || hit.startsWith('artifact:')) return
      // 命中连线：选中并终止传播，画布不会开始框选/平移，已选连线也不会被清除。
      event.preventDefault()
      event.stopPropagation()
      // 一条数据线被选中时，必须解除之前的节点选区。否则 Delete 会按节点批量删除
      // 的分支执行，把上游节点和其余关联线一并删掉。
      editor.setSelectedShapes([])
      select(hit)
    }
    const onContextMenu = (event: MouseEvent): void => {
      if (canvasCovered()) return
      if (event.target instanceof Element && event.target.closest('.agent-flow-control-label'))
        return
      if (event.target instanceof Element && event.target.closest('.media-preview-mask')) return
      // 与 pointerdown 同理：落在节点/端口上的右键属于节点，交给节点侧处理。
      if (event.target instanceof Element && event.target.closest('.node-card-wrap')) return
      const hit = hitTest(event.clientX, event.clientY)
      if (!hit || hit.startsWith('artifact:')) return
      // 右键落在连线上：选中该连线，且不让空白处的创建菜单弹出。
      event.preventDefault()
      event.stopPropagation()
      editor.setSelectedShapes([])
      select(hit)
    }
    let moveFrame = 0
    const onPointerMove = (event: PointerEvent): void => {
      if (
        canvasCovered() ||
        (event.target instanceof Element && event.target.closest('.agent-flow-control-label'))
      ) {
        if (moveFrame) cancelAnimationFrame(moveFrame)
        moveFrame = 0
        setHoveredEdge(null)
        return
      }
      if (moveFrame) return
      const { clientX, clientY } = event
      moveFrame = requestAnimationFrame(() => {
        moveFrame = 0
        const hit = hitTest(clientX, clientY)
        setHoveredEdge((current) => {
          if (!hit) return current === null ? current : null
          if (current?.id === hit && current.clientX === clientX && current.clientY === clientY) {
            return current
          }
          return { id: hit, clientX, clientY }
        })
      })
    }
    window.addEventListener('pointerdown', onPointerDown, { capture: true })
    window.addEventListener('pointermove', onPointerMove, { capture: true })
    window.addEventListener('contextmenu', onContextMenu, { capture: true })
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, { capture: true })
      window.removeEventListener('pointermove', onPointerMove, { capture: true })
      window.removeEventListener('contextmenu', onContextMenu, { capture: true })
      if (moveFrame) cancelAnimationFrame(moveFrame)
    }
  }, [editor, interactive, select])

  const deleteHoveredEdge = (): void => {
    if (!hoveredEdge) return
    // 追溯线（artifact:）不是可删除的数据边，剪刀只把产物节点标记为“已隐藏追溯线”；
    // 普通数据边仍走真实删除。两者文案必须区分，不能把隐藏说成断线。
    const isArtifactLink = hoveredEdge.id.startsWith('artifact:')
    if (isArtifactLink) {
      const edge = edges.find((item) => item.id === hoveredEdge.id && item.provenance)
      const asset = edge && editor.getShape<NodeCardShape>(edge.targetId)
      if (!asset || asset.type !== 'node-card') return
      markUndoPoint(editor, 'hide-artifact-link')
      editor.updateShape({ id: asset.id, type: 'node-card', meta: { artifactLinkHidden: true } })
    } else {
      if (!editor.getShape(hoveredEdge.id)) return
      markUndoPoint(editor, 'delete-connection')
      editor.deleteShapes([hoveredEdge.id])
    }
    clearEdgeSelection()
    setHoveredEdge(null)
    toast(isArtifactLink ? '已隐藏追溯线' : '已断开 1 条连线')
  }

  return (
    <>
      <div className="data-edge-clip">
        <div className="data-edge-frame" ref={frameRef}>
          <svg
            className="data-edge-layer"
            data-edge-path-build={
              import.meta.env.DEV ? (incremental ? 'incremental' : 'full') : undefined
            }
            data-edge-path-count={import.meta.env.DEV ? built : undefined}
            ref={svgRef}
            aria-label="节点数据连线"
            xmlns="http://www.w3.org/2000/svg"
          >
            <defs>
              <mask
                id={overlapMaskId}
                maskUnits="userSpaceOnUse"
                x={mask.x}
                y={mask.y}
                width={mask.width}
                height={mask.height}
              >
                <rect x={mask.x} y={mask.y} width={mask.width} height={mask.height} fill="white" />
                {paintedNodeRects.map(({ x, y, width, height }, index) => {
                  // Only project painted rectangles into DOM attributes. Geometry records
                  // also contain internal IDs/opacity which must not leak into the mask.
                  const rect = { x, y, width, height }
                  return <rect key={index} {...rect} fill="black" />
                })}
              </mask>
            </defs>
            {paintedEdges.length > 0 && (
              <g mask={`url(#${overlapMaskId})`}>
                {paintedEdges.map((edge) => {
                  const active = edge.id === selectedEdgeId
                  const hovered = edge.id === hoveredEdgeId
                  const dimmed = isDimmed(edge)
                  const showFlow =
                    !activeOnlyEdgeFlow ||
                    active ||
                    hovered ||
                    selectedNodeIds.has(edge.sourceId) ||
                    selectedNodeIds.has(edge.targetId)
                  return (
                    <DataEdgeItem
                      key={edge.id}
                      edge={edge}
                      active={active}
                      hovered={hovered}
                      dimmed={dimmed}
                      showFlow={showFlow}
                    />
                  )
                })}
              </g>
            )}
            {interactive &&
              !skipEdgeHitDom &&
              paintedEdges.map((edge) => (
                <path
                  className="data-edge-hit"
                  key={`hit-${edge.id}`}
                  d={edge.path}
                  data-edge-id={edge.id}
                />
              ))}
          </svg>
        </div>
      </div>
      {interactive && hoveredEdge && edges.some((edge) => edge.id === hoveredEdge.id) && (
        <button
          className="data-edge-scissors"
          type="button"
          aria-label={hoveredEdgeIsArtifact ? '隐藏追溯线' : '删除此连线'}
          title={hoveredEdgeIsArtifact ? '隐藏追溯线' : '删除此连线'}
          style={{ left: hoveredEdge.clientX, top: hoveredEdge.clientY }}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            deleteHoveredEdge()
          }}
        >
          <span aria-hidden="true">✂</span>
        </button>
      )}
    </>
  )
}
