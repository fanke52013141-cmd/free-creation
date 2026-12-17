// 左下角停靠簇：小地图（弹出） + 缩放控制
// 小地图完全重写：即时拖拽响应（无动画延迟）、实时视口跟随、连线可视化、点击节点聚焦
import { memo, useEffect, useRef, useState } from 'react'
import { useValue, type Editor } from 'tldraw'
import { Icon } from '../components/Icon'
import { Tooltip } from '../components/Tooltip'
import { focusCanvas } from './focus-canvas'
import { applyFlowLayout } from './flow-layout-apply'
import { toast } from '../stores/toast'

import { useComputedValue } from './use-computed-value'
import { canvasMinimapScene, type MinimapScene } from './minimap-scene'
import {
  MINIMAP_WIDTH,
  MINIMAP_HEIGHT,
  fromMinimap,
  minimapProjection,
  minimapViewportBox,
  sameMinimapProjection,
  toMinimap,
  type MapProjection,
  type MapRect
} from './minimap-geometry'

function readViewport(editor: Editor): MapRect {
  const vp = editor.getViewportPageBounds()
  return { x: vp.minX, y: vp.minY, w: vp.w, h: vp.h }
}

const MinimapViewport = memo(function MinimapViewport({
  editor,
  projection
}: {
  editor: Editor
  projection: MapProjection
}): React.JSX.Element {
  const box = useValue(
    'minimap viewport box',
    () => minimapViewportBox(projection, readViewport(editor)),
    [editor, projection]
  )
  return (
    <rect
      data-minimap-viewport=""
      x={box.x}
      y={box.y}
      width={box.w}
      height={box.h}
      fill="none"
      stroke="var(--control-focus)"
      strokeWidth={1.5}
      strokeDasharray="4 3"
      rx={3}
      pointerEvents="none"
    />
  )
})

const MinimapContent = memo(function MinimapContent({
  editor,
  scene,
  projection
}: {
  editor: Editor
  scene: MinimapScene
  projection: MapProjection
}): React.JSX.Element {
  const selection = useValue('minimap selection', () => editor.getSelectedShapeIds(), [editor])
  const selected = new Set(selection)
  return (
    <g data-minimap-content="">
      {scene.edges.map((edge) => {
        const start = toMinimap(projection, edge.x1, edge.y1)
        const end = toMinimap(projection, edge.x2, edge.y2)
        return (
          <line
            key={edge.id}
            x1={start.x}
            y1={start.y}
            x2={end.x}
            y2={end.y}
            stroke="rgba(148,163,184,0.4)"
            strokeWidth="1"
            strokeLinecap="round"
          />
        )
      })}
      {scene.nodes.map((node) => {
        const point = toMinimap(projection, node.x, node.y)
        const w = Math.max(4, node.w * projection.scale)
        const h = Math.max(4, node.h * projection.scale)
        const active = selected.has(node.id)
        return (
          <rect
            key={node.id}
            data-minimap-node={node.id}
            x={point.x}
            y={point.y}
            width={w}
            height={h}
            rx={Math.min(3, w / 3)}
            ry={Math.min(3, h / 3)}
            fill={node.color}
            opacity={active ? 1 : 0.75}
            stroke={active ? '#fff' : 'none'}
            strokeWidth={active ? 1.5 : 0}
            style={{ cursor: 'pointer', transition: 'opacity 0.15s' }}
            onPointerDown={(event) => {
              event.stopPropagation()
              editor.setSelectedShapes([node.id])
              editor.zoomToSelection({ animation: { duration: 200 } })
            }}
          >
            <title>点击聚焦此节点</title>
          </rect>
        )
      })}
    </g>
  )
})

const MinimapCanvas = memo(function MinimapCanvas({
  editor
}: {
  editor: Editor
}): React.JSX.Element {
  const scene = useValue('minimap document scene', () => canvasMinimapScene(editor), [editor])
  const bounds = scene.bounds
  const projection = useComputedValue(
    'minimap content projection',
    () => minimapProjection(bounds, readViewport(editor)),
    sameMinimapProjection,
    [editor, bounds]
  )
  const svgRef = useRef<SVGSVGElement>(null)
  const draggingRef = useRef(false)

  const navigateToPoint = (clientX: number, clientY: number): void => {
    const svg = svgRef.current
    if (!svg) return
    const rect = svg.getBoundingClientRect()
    const x = (clientX - rect.left) * (MINIMAP_WIDTH / rect.width)
    const y = (clientY - rect.top) * (MINIMAP_HEIGHT / rect.height)
    editor.centerOnPoint(fromMinimap(projection, x, y))
  }

  const handlePointerDown = (event: React.PointerEvent<SVGSVGElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    draggingRef.current = true
    navigateToPoint(event.clientX, event.clientY)
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const handlePointerMove = (event: React.PointerEvent<SVGSVGElement>): void => {
    if (draggingRef.current) navigateToPoint(event.clientX, event.clientY)
  }

  const handlePointerUp = (event: React.PointerEvent<SVGSVGElement>): void => {
    draggingRef.current = false
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId)
  }

  if (!scene.nodes.length) return <span className="dock-minimap-empty">空画布</span>
  return (
    <svg
      ref={svgRef}
      className="dock-minimap-svg"
      viewBox={`0 0 ${MINIMAP_WIDTH} ${MINIMAP_HEIGHT}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
    >
      <defs>
        <pattern id="mm-grid" width="20" height="20" patternUnits="userSpaceOnUse">
          <path
            d="M 20 0 L 0 0 0 20"
            fill="none"
            stroke="rgba(255,255,255,0.04)"
            strokeWidth="0.5"
          />
        </pattern>
      </defs>
      <rect width={MINIMAP_WIDTH} height={MINIMAP_HEIGHT} fill="url(#mm-grid)" />
      <MinimapContent editor={editor} scene={scene} projection={projection} />
      <MinimapViewport editor={editor} projection={projection} />
    </svg>
  )
})

function DockZoomLabel({ editor }: { editor: Editor | null }): React.JSX.Element {
  const percent = useValue(
    'dock zoom percentage',
    () => Math.round((editor?.getZoomLevel() ?? 1) * 100),
    [editor]
  )
  return <span className="dock-zoom-label">{percent}%</span>
}

interface DockProps {
  editor: Editor | null
}

/** 画布智能整理：agent flow → 角色泳道；有数据边 → 拓扑分层；否则网格兜底。
 *  与 graph.layout op / graph.patch autoLayout 共用 layoutGraph 纯函数（三入口 parity）。 */
function organizeCanvas(editor: Editor): void {
  const result = applyFlowLayout(editor, 'auto')
  if (result.moved === 0) return
  toast(
    result.mode === 'lanes'
      ? '已按角色泳道整理（控制→执行→成果→审核）'
      : result.mode === 'flow'
        ? '已按流程分层整理（左→右）'
        : '已整理为网格'
  )
}

export function CanvasBottomDock({ editor }: DockProps): React.JSX.Element {
  const [showMap, setShowMap] = useState(false)
  const hideMapTimerRef = useRef<number | null>(null)

  const revealMinimap = (): void => {
    if (hideMapTimerRef.current !== null) {
      window.clearTimeout(hideMapTimerRef.current)
      hideMapTimerRef.current = null
    }
    setShowMap(true)
  }

  const hideMinimapSoon = (): void => {
    if (hideMapTimerRef.current !== null) window.clearTimeout(hideMapTimerRef.current)
    hideMapTimerRef.current = window.setTimeout(() => {
      hideMapTimerRef.current = null
      setShowMap(false)
    }, 100)
  }

  useEffect(
    () => () => {
      if (hideMapTimerRef.current !== null) window.clearTimeout(hideMapTimerRef.current)
    },
    []
  )

  // 画布整理快捷键 Shift + Alt + F
  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      if (e.shiftKey && e.altKey && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault()
        if (editor) organizeCanvas(editor)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [editor])

  return (
    <div className="canvas-dock">
      {showMap && (
        <div
          className="dock-minimap dock-minimap-popup"
          id="canvas-minimap"
          onPointerEnter={revealMinimap}
          onPointerLeave={hideMinimapSoon}
          onFocusCapture={revealMinimap}
          onBlurCapture={hideMinimapSoon}
        >
          {editor ? (
            <MinimapCanvas editor={editor} />
          ) : (
            <span className="dock-minimap-empty">空画布</span>
          )}
        </div>
      )}
      <div className="dock-controls">
        <div className="dock-tool-group">
          <div
            onKeyDown={(event) => {
              if (!showMap || event.key !== 'Escape' || event.nativeEvent.isComposing) return
              event.preventDefault()
              event.stopPropagation()
              if (hideMapTimerRef.current !== null) window.clearTimeout(hideMapTimerRef.current)
              hideMapTimerRef.current = null
              setShowMap(false)
            }}
            className="dock-minimap-trigger"
            onPointerEnter={revealMinimap}
            onPointerLeave={hideMinimapSoon}
            onFocusCapture={revealMinimap}
            onBlurCapture={(event) => {
              const nextTarget = event.relatedTarget
              if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
                hideMinimapSoon()
              }
            }}
          >
            <Tooltip label="小地图导航">
              <button
                className="dock-btn"
                aria-label="小地图导航"
                aria-controls="canvas-minimap"
                aria-expanded={showMap}
                onClick={revealMinimap}
              >
                <Icon name="minimap" size={16} />
              </button>
            </Tooltip>
          </div>
        </div>
        <div className="dock-zoom">
          <Tooltip label="放大">
            <button
              className="dock-btn"
              aria-label="放大"
              onClick={() =>
                editor &&
                editor.zoomIn(editor.getViewportPageBounds().center, {
                  animation: { duration: 180 }
                })
              }
            >
              <Icon name="zoom-in" size={16} />
            </button>
          </Tooltip>
          <DockZoomLabel editor={editor} />
          <Tooltip label="缩小">
            <button
              className="dock-btn"
              aria-label="缩小"
              onClick={() =>
                editor &&
                editor.zoomOut(editor.getViewportPageBounds().center, {
                  animation: { duration: 180 }
                })
              }
            >
              <Icon name="zoom-out" size={16} />
            </button>
          </Tooltip>
          <Tooltip label="智能整理（流程分层/角色泳道）Shift+Alt+F">
            <button
              className="dock-btn"
              aria-label="智能整理画布"
              onClick={() => editor && organizeCanvas(editor)}
            >
              <Icon name="auto-layout" size={16} />
            </button>
          </Tooltip>
          <Tooltip label="定位画布内容">
            <button
              className="dock-btn"
              aria-label="定位画布内容"
              onClick={() => editor && focusCanvas(editor)}
            >
              <Icon name="focus-canvas" size={16} />
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  )
}
