import { commitProjectedRebinding, type RebindingProjection, type ProjectionOutcome } from '../composite/projected-rebinding'
import { stableInputJson } from '@shared/engine/input-fingerprint'
import { requestSnapshotProposal, readSnapshotProposal } from './agent-snapshot-proposals'
import { ProjectSwitcher } from './ProjectSwitcher'
import { useDockNodeOverlap } from './use-dock-node-overlap'
import { canvasHistoryKey } from '@shared/history-restore'
import { bindCanvasHistorySession, isCanvasRestoreCommitting } from './history-restore-session'
import { invalidateNodeLifetimes } from '../engine/node-lifetime'
import { readCanvasSelection } from '@shared/agent-access/canvas-selection'
import { planAgentCompositeSelection } from '../composite/selection-plan'
import { admitHumanTaskSubmission } from '@shared/agent-flow/human-task-submission'
import { WorkflowInputDialog } from './WorkflowInputDialog'
import { WorkflowInputsDialog } from './WorkflowInputsDialog'
import { dismissWorkflowInputs, requestWorkflowInput, requestWorkflowInputs } from '../stores/workflowInput'
import { reportCanvasFailure } from './canvas-diagnostics'
import { ensureCanvasSaved } from './flow-asset-actions'
import { readNodeRunHistory, readNodeRunRecord } from '../engine/runRecord'
import { commitFlowBuild, commitFlowGraph } from './flow-build-actions'
import { applyFlowLayout } from './flow-layout-apply'
import { useAppStore } from '../stores/app'
import { nodeSelectableText, nodeTextField, ownsPanelAnchor } from './node-pointer-policy'
import { ResourceInsertRequest } from '../library/ResourceInsertRequest'
import { WorkflowSaveDialog } from './WorkflowSaveDialog'
import { CompositeUpgradeDialog } from '../composite/CompositeUpgradeDialog'
import { Box, Tldraw, createShapeId, type Editor, type TLShapeId } from 'tldraw'
import { localTldrawAssets } from './tldraw-assets'
import 'tldraw/tldraw.css'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProjectMeta, MediaAsset, NodeTypeId } from '@shared/types'
import {
  parseStateMachineInstance,
  projectFlowPhase,
  projectTrustedStateMachineEvent
} from '@shared/engine/executors/agentFlow'
import { StateMachineNodeConfigSchema } from '@shared/agent-flow/node-contracts'
import { Tooltip } from '../components/Tooltip'
import { NodeCardUtil, type NodeCardProps, type NodeCardShape } from './NodeCardShape'
import { CarrierArrowUtil } from './CarrierArrowUtil'
import { BackdropShapeUtil } from './BackdropShape'
import { syncBackdropLayouts } from './backdrop-layout'
import { applyBackdropAction } from './backdrop-actions'
import { repairTldrawSnapshot, loadInitialCanvasSnapshot } from './tldrawSnapshotRepair'
import { migrateLegacyImageGenNodes } from './migrate-legacy-image-gen'
import { migrateLegacyFlowTestInputs } from './flow-test-input-drafts'
import { enterNodeGroup, navigateNodeGroup } from './node-menu-keyboard'
import { NodeCreateMenu } from './NodeCreateMenu'
import { canvasClipboard, copyNodes, duplicateNodes, importClipboardMedia, pasteNodes, setCanvasClipboard } from './node-clipboard'
import { NodeContextMenu } from './NodeContextMenu'
import { ConnectionLayer, PendingConnectionLayer } from './ConnectionLayer'
import { CanvasBottomDock } from './CanvasMinimap'
import { MultiSelectToolbar } from './MultiSelectToolbar'
import { CanvasSidePanel, type SidePanelTab } from './CanvasSidePanel'
import { ChatSidePanel } from './ChatSidePanel'
import { ChatFloatingWindow } from './ChatFloatingWindow'
import { useChatFloatingStore } from '../stores/chatFloating'
import { NodeContractPanel } from './NodeContractPanel'
import { FlowStageRail } from './FlowStageRail'
import { AgentStageStudio } from './AgentStageStudio'
import { useNodePanelStore } from '../stores/nodePanel'
import { artifactShapeVisibility } from './artifact-grouping'
import { healOrphanTemplateMembers } from './iteration-lanes'
import { SearchPalette, type SearchDestination } from './SearchPalette'
import { CanvasSelectionBackground, GroupOutlineLayer } from './GroupOutlineLayer'
import { NodeSelectionForeground } from './NodeSelectionForeground'
import { DataEdgeLayer } from './DataEdgeLayer'
import { AgentFlowRelationLayer } from './AgentFlowRelationLayer'
import { FlowBuildPreviewLayer } from './FlowBuildPreviewLayer'
import { FlowGraphPreviewPanel } from './FlowGraphPreviewPanel'
import { useDockMagnify } from './useDockMagnify'
import { overCanvas, useDragGhostStore } from './drag-to-canvas'
import {
  setConnectionFinishHandler,
  teardownConnectionDrag,
  type ConnectionFinish
} from './connection-drag'
import {
  deriveGraph,
  tryAutoConnectNearby,
  tryConnect,
  tryConnectFromInput,
  createEdge
} from './graph'
import { latestBackgroundGenerationVersion, observeBackgroundGenerationSaves } from '../engine/background-image-runs'
import { mergeUnsavedLocalRecords, type StoreSnapshotLike } from './external-reload'
import { CanvasSaveSession } from './canvas-save-session'
import { leaveCanvas } from './canvas-navigation'
import { desktopOwner, registerDesktopTask, abortDesktopProjectTasks } from './desktop-routing'
import { planWholeCanvas, assertWholeCanvasAdmission, runAdmittedWholeCanvas } from '../engine/whole-canvas-run'
import { NODE_PORT_OUTSET, NODE_PORT_SIZE } from './edge-geometry'
import { NODE_UI } from './node-ui-tokens'
import { assetNodeTypeFor } from './asset-node-type'
import { planGraphPatch } from './graph-patch'
import { planChatPatch } from './chat-patch'
import { useConfirmStore } from '../stores/confirm'
import { projectBackdrops, toGraphView } from '@shared/agent-access/graph-ops'
import { watchCanvasActivity, installNodeRemoval } from './canvas-lifecycle'
import type { AiProcessConfig } from '../engine/executors/aiProcess'
import { markUndoPoint } from './history'
import { collapseSelection } from './stack-collapse'
import {
  getNodeType,
  allNodeTypes,
  needsNodeSizeMigration,
  needsTimelineHeightMigration,
  nodeIconColor
} from '../nodes/registry'
import { TIMELINE_UI } from './node-ui-tokens'
import { padTimelineTracks, parseTimeline, serializeTimeline } from '@shared/timeline'
import {
  registerBaseNodeTypes,
  registerScriptNodeType,
  registerExtendedNodeTypes
} from '../nodes/specs'
import { toast } from '../stores/toast'
import { useSaveCoordinator } from '../stores/save-coordinator'
import type { ConnectionFrom } from '../stores/connection'
import { useGatewayStore } from '../stores/gateway'
import { imageGenInitialConfig } from '../stores/imageGenPreference'
import { flowInitialConfig } from '@shared/agent-flow/model-defaults'
import type { BuildPreview } from '@shared/agent-flow/builder'
import type { FlowGraphPreview } from '@shared/agent-flow/flow-graph-compiler'
import { useEngineStore } from '../engine/store'
import {
  runWorkflow,
  runWorkflowForNodes,
  previewWorkflowInputs,
  runNodeManually,
  cancelFlowCommandExecution,
  workflowPaidReruns
} from '../engine/executor'
import { recoverRunningNodes } from '../engine/recoverVideoRuns'
import {
  runPreparedFlowNodeCommand,
  reportFlowBridgeFailure,
  reportFlowCanvasBindingFailure,
  publishFlowAgent
} from '../engine/flow-command-bridge'
import { useMediaStore } from '../stores/media'
import { useEditorStore } from '../stores/editor'
import { Icon } from '../components/Icon'
import { useEdgeSelectionStore } from '../stores/edgeSelection'
import { PALETTE_CATEGORY_META, nodesForPaletteCategory } from './palette-categories'
import type { PaletteCategoryId } from '@shared/palette-preferences'
import { DEFAULT_PALETTE_CATEGORY_ORDER } from '@shared/palette-menu-order'
import { routeCanvasWheel } from './canvas-wheel-routing'
import { revealInspectedFlowActions } from './reveal-node-growth'
import { findPortNearPagePoint } from './edge-hit-math'
import { disposeNodePageIndex, nodePageIndex } from './node-page-index'
import { disposeNodeRunDurationIndex } from './node-run-duration-index'
import { disposePortOcclusionIndex, mountPortOcclusionIndex } from './port-occlusion-index'
import {
  canvasPerfPolicy,
  DEFAULT_POLICY,
  disposeCanvasPerfPolicy,
  type CanvasPerfPolicy
} from './canvas-performance-tier'
import './canvas-performance-tiers.css'

// Stable by design: tldraw requires component overrides to keep their identity across renders.
const TL_COMPONENTS = {
  Toolbar: null,
  StylePanel: null,
  HelpMenu: null,
  PageMenu: null,
  DebugPanel: null,
  MainMenu: null,
  ZoomMenu: null,
  Minimap: null,
  NavigationPanel: null,
  SharePanel: null,
  ContextMenu: null,
  SelectionBackground: CanvasSelectionBackground,
  SelectionForeground: NodeSelectionForeground
} as const

registerBaseNodeTypes()
registerScriptNodeType()
registerExtendedNodeTypes()

// ── 一次性旧快照迁移（纯同步，返回迁移数量；由 handleMount 决定是否 toast）──
// 这些函数从 handleMount 抽出以提高可读性，便于单独理解每段迁移的职责与边界。
// 关键约束：迁移必须保持原有执行顺序，且不在迁移期间改变保存时机——
// handleMount 仍按原顺序调用它们，store.listen 注册位置不变。

/** 无序集合比较：长度相同且每个 id 都在对方集合中（选择集更新守卫用）。 */
function sameShapeIdSet(a: readonly TLShapeId[], b: readonly TLShapeId[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(b)
  return a.every((id) => set.has(id))
}

/** 退役旧「分组节点」（成员迁移为 tldraw 原生 group）与「合成节点」（直接移除）。返回迁移的分组数。 */
function migrateRetiredNodes(editor: Editor): number {
  const retiredNodes: TLShapeId[] = []
  let migratedGroups = 0
  for (const current of editor.getCurrentPageShapes()) {
    if (current.type !== 'node-card') continue
    if (current.props.nodeType === 'compose') {
      retiredNodes.push(current.id)
      continue
    }
    if (current.props.nodeType !== 'group') continue
    try {
      const parsed = JSON.parse(current.props.text) as { memberIds?: unknown }
      const memberIds = Array.isArray(parsed.memberIds)
        ? parsed.memberIds.filter(
            (id): id is TLShapeId =>
              typeof id === 'string' && editor.getShape(id as TLShapeId)?.type === 'node-card'
          )
        : []
      if (memberIds.length >= 2) {
        editor.groupShapes(memberIds)
        migratedGroups += 1
      }
    } catch {
      // 损坏的旧分组不阻断项目打开；旧分组卡片仍会被移除。
    }
    retiredNodes.push(current.id)
  }
  if (retiredNodes.length > 0) editor.deleteShapes(retiredNodes)
  return migratedGroups
}

/** 把旧版本默认尺寸或明显异常的超大节点修正为当前标准尺寸。返回修正数量。 */
function migrateLegacyNodeSizes(editor: Editor): number {
  const updates = editor
    .getCurrentPageShapes()
    .filter((shape): shape is typeof shape & { type: 'node-card' } => shape.type === 'node-card')
    .flatMap((shape) => {
      const spec = getNodeType(shape.props.nodeType)
      if (!spec) return []
      // 轨道线：迁移旧默认高度，并把旧的默认两轨补齐到三轨。
      if (shape.props.nodeType === 'timeline') {
        const props: { w?: number; h?: number; text?: string } = {}
        if (
          shape.meta?.nodeHeightMode !== 'manual' &&
          needsTimelineHeightMigration(shape.props.nodeType, shape.props.h)
        ) {
          props.h = spec.defaultSize.h
        }
        const parsed = parseTimeline(shape.props.text)
        if (parsed.ok) {
          const padded = padTimelineTracks(parsed.data, TIMELINE_UI.trackCount)
          if (padded.added > 0) props.text = serializeTimeline(padded.data)
        }
        if (Object.keys(props).length === 0) return []
        return [{ id: shape.id, type: 'node-card' as const, props }]
      }
      if (!needsNodeSizeMigration(shape.props.nodeType, shape.props.w, shape.props.h)) {
        return []
      }
      return [
        {
          id: shape.id,
          type: 'node-card' as const,
          props: { w: spec.defaultSize.w, h: spec.defaultSize.h }
        }
      ]
    })
  if (updates.length > 0) editor.updateShapes(updates)
  return updates.length
}

interface CanvasEditorProps {
  project: ProjectMeta
  initialSnapshot: unknown
}

interface CreateMenuState {
  kind: 'create'
  x: number
  y: number
  source?: ConnectionFrom
  // 画布坐标：缩放、平移后临时引线仍能重新投影到源端口。
  startPage?: { x: number; y: number }
}

interface NodeMenuState {
  kind: 'node'
  x: number
  y: number
  ids: TLShapeId[]
}

type MenuState = CreateMenuState | NodeMenuState

/**
 * 画布只承载工作流实体，不是通用白板。tldraw 内置的 draw / text / geo 等形状既无法
 * 参与端口契约，又会干扰节点布局；分组和背景板是专用布局对象。
 */
function isWorkflowCanvasShape(shape: { type: string; meta?: Record<string, unknown> }): boolean {
  if (shape.type === 'node-card' || shape.type === 'group' || shape.type === 'backdrop') return true
  if (shape.type === 'arrow' && typeof shape.meta?.iterationProvenance === 'string') return true
  return (
    shape.type === 'arrow' &&
    typeof shape.meta?.fromPort === 'string' &&
    typeof shape.meta?.toPort === 'string'
  )
}

/** 清理历史快照中遗留的自由笔迹、白板文本等非工作流形状。 */
function removeUnsupportedCanvasShapes(editor: Editor): number {
  const ids = editor
    .getCurrentPageShapes()
    .filter((shape) => shape.type !== 'image' && !isWorkflowCanvasShape(shape))
    .map((shape) => shape.id)
  if (ids.length > 0) editor.deleteShapes(ids)
  return ids.length
}

/**
 * 新建节点必须落在顶栏之下：顶栏悬浮于画布之上，卡片标题行的运行/说明按钮
 * 若被顶栏覆盖，命中测试会被顶栏截获而不可点。返回顶栏底边在屏幕空间的
 * y 坐标（外加安全边距）；顶栏不存在（例如纯浏览器无头布局）时返回 0，表示
 * 不施加约束。
 */
function topbarSafeScreenY(editor: Editor): number {
  const topbar = editor.getContainer().ownerDocument.querySelector('.canvas-topbar')
  if (!topbar) return 0
  // 悬浮标题条从卡片顶边向上伸出 34px（ui-surfaces .node-header top:-34px），
  // 只保证卡片顶边会让标题/运行按钮被顶栏截获（F-IMG-01）。
  const FLOATING_HEADER_OVERHANG = 34
  return topbar.getBoundingClientRect().bottom + 12 + FLOATING_HEADER_OVERHANG
}

/**
 * 左侧调色板也是覆盖在画布上的浮层。若自动创建的节点落在它下面，首个点击会被
 * 调色板拦截，表现为「节点选不中、Delete 要按两次」。新节点必须避开该命中区域。
 */
function paletteSafeScreenX(editor: Editor): number {
  const palette = editor.getContainer().ownerDocument.querySelector('.node-palette')
  if (!palette) return 0
  return palette.getBoundingClientRect().right + 16
}

/**
 * 插入后只在新卡或连线出界时调整相机。不改文档坐标，不带入视口外的旧节点。
 * 预留浮层净空，优先平移；需要缩小时，尽量保留原来可操作的旧卡。
 */
function revealInsertedNodes(editor: Editor, ids: TLShapeId[]): void {
  if (editor.isDisposed || editor.getCameraOptions().isLocked) return
  const boxes = ids.flatMap((id) => {
    const bounds = editor.getShapePageBounds(id)
    return bounds ? [bounds] : []
  })
  if (!boxes.length) return
  let box = Box.Common(boxes)
  const viewport = editor.getViewportScreenBounds()
  const host = editor.getContainer().closest('.canvas-host')
  const panel = host?.querySelector('.side-panel, .node-contract-panel, .chat-side-panel')
  const dockTops = Array.from(host?.querySelectorAll('.palette-utility, .dock-search, .dock-controls') ?? [])
    .filter((el) => el.getClientRects().length)
    .map((el) => el.getBoundingClientRect().top)
  const gutter = NODE_PORT_OUTSET + NODE_PORT_SIZE / 2
  const left = Math.max(viewport.x, paletteSafeScreenX(editor)) + gutter
  const top = Math.max(viewport.y, topbarSafeScreenY(editor))
  const right = Math.min(viewport.maxX, panel?.getBoundingClientRect().left ?? viewport.maxX) - gutter
  const bottom = Math.min(viewport.maxY, ...dockTops) - 12
  if (left >= right || top >= bottom) return
  const current = editor.getCamera().z
  const origin = editor.pageToScreen(box)
  if (
    origin.x >= left &&
    origin.y >= top &&
    origin.x + box.w * current <= right &&
    origin.y + box.h * current <= bottom
  ) return

  const fit = (bounds: Box): number =>
    Math.min(current, (right - left) / bounds.w, (bottom - top) / bounds.h)
  // 只保留变焦前可操作的节点部分，不因远处节点或隐藏的折叠成员缩小整个画布。
  const inserted = new Set(ids)
  const oldTop = Math.max(
    viewport.y,
    editor.getContainer().ownerDocument.querySelector('.canvas-topbar')?.getBoundingClientRect()
      .bottom ?? 0
  )
  const inView = editor.getCurrentPageShapes().flatMap((shape) => {
    if (shape.type !== 'node-card' || inserted.has(shape.id) || editor.isShapeHidden(shape)) return []
    const bounds = editor.getShapePageBounds(shape.id)
    if (!bounds) return []
    const screen = editor.pageToScreen(bounds)
    const header = Math.min(bounds.h, NODE_UI.header.height)
    if (
      screen.x < left ||
      screen.y < oldTop ||
      screen.x + bounds.w * current > right ||
      screen.y + header * current > bottom
    ) return []
    return [new Box(bounds.x, bounds.y, bounds.w, Math.min(bounds.h, (bottom - screen.y) / current))]
  })
  if (inView.length) {
    // 仅为旧卡最多缩小当前视图的 1/4；密集场景放不下整卡时，先保住操作栏。
    // 若新卡组本就需要更小的比例，旧卡不得让它继续缩小。
    const minContextZoom = Math.min(current * 0.75, fit(box))
    const withContext = Box.Common([box, ...inView])
    const withHeaders = Box.Common([
      box,
      ...inView.map(
        (bounds) => new Box(bounds.x, bounds.y, bounds.w, Math.min(bounds.h, NODE_UI.header.height))
      )
    ])
    if (fit(withContext) >= minContextZoom) box = withContext
    else if (fit(withHeaders) >= minContextZoom) box = withHeaders
  }
  const center = editor.pageToScreen(box.center)
  const zoom = fit(box)
  const x = Math.max(left + box.w * zoom / 2, Math.min(center.x, right - box.w * zoom / 2))
  const y = Math.max(top + box.h * zoom / 2, Math.min(center.y, bottom - box.h * zoom / 2))
  if (zoom === current && x === center.x && y === center.y) return
  editor.stopCameraAnimation()
  editor.setCamera(
    { x: (x - viewport.x) / zoom - box.center.x, y: (y - viewport.y) / zoom - box.center.y, z: zoom },
    { immediate: true }
  )
}

// SAVE_FAILED toast 的重复提示最小间隔：防抖保存失败时避免按 800ms 节奏刷屏。
const SAVE_FAILED_TOAST_THROTTLE_MS = 30_000

export function CanvasEditor({
  project,
  initialSnapshot
}: CanvasEditorProps): React.JSX.Element {
  const editorRef = useRef<Editor | null>(null)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  // 上传提示延迟隐藏定时器：HTML5 dragleave 会因进子元素误触发，用延迟避免闪烁
  const dragHideTimer = useRef<number | null>(null)
  // 真实文件下落只允许触发一次导入。外部 drop 会同时经过 React 捕获层和画布内层，
  // 没有这道门闩时同一份图片/视频/音频会被创建出两份资产节点。
  const dropImportInFlightRef = useRef(false)
  // 节点已拖入画布时，浏览器随后仍会派发 click；拦住它以避免再在视口中心创建一份。
  const suppressNodePickRef = useRef(false)
  const cancelNodeDragRef = useRef<(() => void) | null>(null)
  useEffect(() => () => cancelNodeDragRef.current?.(), [])
  // 快照恢复失败后置位：跳过一切自动保存，避免把空画布写回覆盖原数据
  const restoreFailedRef = useRef(false)
  const restoreQuarantinedRef = useRef<string | null>(null)
  const saveSession = useRef(new CanvasSaveSession())
  const recoveryCleanup = useRef<(() => void) | null>(null)
  // SAVE_FAILED 提示节流：防抖保存持续失败（磁盘满/写锁）时 30 秒内只弹一次 toast，
  // 避免 800ms 防抖节奏的重复失败刷屏；保存成功后复位，新一轮失败立即可见。
  // 拉线到空白处松手：暂存连线来源，待菜单选定节点类型后自动连线（LibTV 交互）
  const pendingConnectRef = useRef<ConnectionFrom | null>(null)
  // 画布挂载前（tldraw 初始化完成前）的建节点请求：先排队，编辑器就绪后补建。
  // 旧行为是直接静默 return，启动初期点击左侧调色板会像「按钮坏了」一样无反馈。
  const pendingCreationRef = useRef<
    Array<{ type: NodeTypeId; screenX: number; screenY: number; preferredTargetPortId?: string }>
  >([])
  // 节点剪贴板：Ctrl+C / 右键「复制」暂存节点 props 与相对整体左上角的偏移，粘贴时按原布局重建
  const pasteAtRef = useRef<((screenX: number, screenY: number) => Promise<void>) | null>(null)
  const clipboardPasteInFlight = useRef(false)
  // 剪贴板节点数进入 React 状态，让「新建节点」菜单能响应式显示「粘贴」入口
  const [clipboardCount, setClipboardCount] = useState(() => canvasClipboard?.nodes.items.length ?? 0)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [workflowSaveSelection, setWorkflowSaveSelection] = useState<TLShapeId[] | null>(null)
  const [upgradeTarget, setUpgradeTarget] = useState<TLShapeId | null>(null)
  // 拉线到空白后的菜单锚点由实际 DOM 尺寸测得；不能再把鼠标松手点误当菜单左上角。
  const [menuAnchor, setMenuAnchor] = useState<{ x: number; y: number } | null>(null)
  const [dragOver, setDragOver] = useState(false)
  // 外部文件拖入时只在指针落点提供反馈，不能用整张画布的高亮边框抢走视觉焦点。
  const [dropPoint, setDropPoint] = useState<{ x: number; y: number } | null>(null)
  // W8：自动保存被暂停（快照恢复失败）必须常驻可见——一次性 toast 消失后用户
  // 对「编辑不会落盘」毫无感知，实测会静默丢掉整轮工作。
  const [savePaused, setSavePaused] = useState(false)

  // 外部文件的 drop/dragend 可能先被 tldraw 内层元素消费。无论导入是否成功，
  // 只要松手或拖拽源结束，投放浮标都必须立即撤掉，绝不能滞留在画布上。
  useEffect(() => {
    const clearDropFeedback = (): void => {
      if (dragHideTimer.current) clearTimeout(dragHideTimer.current)
      dragHideTimer.current = null
      setDragOver(false)
      setDropPoint(null)
    }
    window.addEventListener('drop', clearDropFeedback, { capture: true })
    window.addEventListener('dragend', clearDropFeedback, { capture: true })
    return () => {
      window.removeEventListener('drop', clearDropFeedback, { capture: true })
      window.removeEventListener('dragend', clearDropFeedback, { capture: true })
    }
  }, [])
  // 在 React 状态中持有 editor，让右下角停靠簇能订阅画布变化（editorRef 变化不会触发重渲染）
  const [editorInstance, setEditorInstance] = useState<Editor | null>(null)
  const [perfPolicy, setPerfPolicy] = useState<CanvasPerfPolicy>(DEFAULT_POLICY)
  useEffect(() => {
    if (!editorInstance) return
    const syncPolicy = (): void => {
      const next = canvasPerfPolicy(editorInstance)
      setPerfPolicy((prev) =>
        prev.tier === next.tier && prev.useMediaThumbnails === next.useMediaThumbnails ? prev : next
      )
    }
    syncPolicy()
    const offDoc = editorInstance.store.listen(
      (change) => {
        if (
          Object.keys(change.changes.added).length > 0 ||
          Object.keys(change.changes.removed).length > 0
        ) {
          syncPolicy()
        }
      },
      { scope: 'document' }
    )
    const el = wrapRef.current
    let dragging = false
    const onPointerMove = (): void => {
      const nowDragging = editorInstance.inputs.isDragging
      if (nowDragging === dragging) return
      dragging = nowDragging
      el?.classList.toggle('is-canvas-dragging', dragging)
    }
    const onPointerUp = (): void => {
      if (!dragging) return
      dragging = false
      el?.classList.remove('is-canvas-dragging')
    }
    window.addEventListener('pointermove', onPointerMove, { passive: true })
    window.addEventListener('pointerup', onPointerUp, { passive: true })
    window.addEventListener('pointercancel', onPointerUp, { passive: true })
    return () => {
      offDoc()
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerUp)
      el?.classList.remove('is-canvas-dragging')
      disposeCanvasPerfPolicy(editorInstance)
    }
  }, [editorInstance])
  // 右键侧栏面板：资产 / 工作流 / 历史记录
  const [panelTab, setPanelTab] = useState<SidePanelTab | null>(null)
  const [searchDestination, setSearchDestination] = useState<(SearchDestination & { selection: number }) | null>(null)
  // 节点右上角 info 图标显式打开的面板目标（选中不触发；对话节点→聊天，其余→契约窗）
  const nodePanelKind = useNodePanelStore((s) => s.kind)
  const openSidePanel = (tab: SidePanelTab): void => {
    // Dismiss the prior inspector on click, not on pointerdown: otherwise
    // the toolbar jumps under the pointer and the intended click disappears.
    const inspector = useNodePanelStore.getState()
    if (inspector.kind === 'contract') inspector.close()
    setPanelTab(tab)
  }
  useEffect(() => {
    if (!panelTab && nodePanelKind !== 'contract') return
    const dismiss = (event: PointerEvent): void => {
      if (!(event.target instanceof Element) || ownsPanelAnchor(event.target)) return
      if (
        event.target.closest(
          '.side-panel, .node-contract-panel, .app-select-content, .modal-shell-overlay, [role="dialog"], [role="alertdialog"]'
        )
      )
        return
      if (panelTab) setPanelTab(null)
      else useNodePanelStore.getState().close()
    }
    document.addEventListener('pointerdown', dismiss, true)
    return () => document.removeEventListener('pointerdown', dismiss, true)
  }, [panelTab, nodePanelKind])
  const nodePanelShapeId = useNodePanelStore((s) => s.shapeId)
  useEffect(() => {
    const host = wrapRef.current
    if (!editorInstance || !host || panelTab || nodePanelKind !== 'contract' || !nodePanelShapeId) return
    let frame = 0
    const reveal = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => revealInspectedFlowActions(editorInstance, host, nodePanelShapeId))
      })
    }
    // This only follows real layout changes; a deliberate canvas pan remains untouched.
    const observer = new ResizeObserver(reveal)
    observer.observe(host)
    reveal()
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [editorInstance, panelTab, nodePanelKind, nodePanelShapeId])

  // 对话节点的悬浮对话窗：非模态，不占用右侧区域，也不与下列详情面板互斥。
  const chatFloatingShapeIds = useChatFloatingStore((s) => s.shapeIds)
  useEffect(() => () => useChatFloatingStore.getState().close(), [project.id])
  // 右侧区域是单例：节点详情请求（info 图标、卡片配置按钮、选中对话节点）
  // 到达时，若资产/工作流/历史/运行中心等侧栏面板正开着，必须先关闭它再渲染详情，
  // 否则打开动作会被静默吞掉（QA-NODE-AUDIT-2026-09-06 P1-2）。
  // 订阅 openVersion 变化而非 kind/shapeId：重复打开同一节点也要触发收口；
  // 收口发生在 store 回调（事件路径）而非 effect 同步体，避免级联渲染。
  useEffect(
    () =>
      useNodePanelStore.subscribe((state, prev) => {
        if (state.openVersion === prev.openVersion) return
        if (!state.kind || !state.shapeId) return
        setPanelTab((current) => (current === null ? current : null))
      }),
    []
  )
  // 画布配色：dark（深色）/ light（米黄色）
  // 左侧节点面板拖拽状态
  const [nodeDrag, setNodeDrag] = useState<{ type: NodeTypeId; x: number; y: number } | null>(null)
  const [activePaletteCategory, setActivePaletteCategory] = useState<{
    id: PaletteCategoryId
    top: number
  } | null>(null)
  const paletteCloseTimerRef = useRef<number | null>(null)
  // macOS Dock 风格鱼眼放大：左侧节点面板（纵向）+ 底部工具栏（横向）
  const nodeScrollRef = useRef<HTMLDivElement>(null)
  const nodeFlyoutRef = useRef<HTMLDivElement>(null)
  const paletteUtilityRef = useRef<HTMLDivElement>(null)
  useDockNodeOverlap(editorInstance, wrapRef)
  const nodeMagnify = useDockMagnify(nodeScrollRef, {
    direction: 'vertical',
    maxScale: 1.28,
    range: 85,
    maxTranslate: 3
  })
  const nodeFlyoutMagnify = useDockMagnify(nodeFlyoutRef, {
    direction: 'vertical',
    maxScale: 1.28,
    range: 64,
    maxTranslate: 3
  })
  const utilityMagnify = useDockMagnify(paletteUtilityRef, {
    direction: 'horizontal',
    maxScale: 1.32,
    range: 75
  })

  // 执行引擎：注册 run 闭包到全局 store，顶部栏通过 store 触发（捕获 editor + projectId + providers）
  const providers = useGatewayStore((s) => s.providers)
  useEffect(() => {
    void useGatewayStore
      .getState()
      .load()
      .catch(() => reportCanvasFailure(project.id, 'model-defaults'))
  }, [project.id])
  useEffect(() => {
    if (!editorInstance) return
    const unsubscribeAgent = window.api.onFlowAgentPublication?.((grant) => {
      void publishFlowAgent(editorInstance, grant)
    })
    // O1：协调器可信状态投影——把已核对的可信事实应用到画布状态机节点（可见自动推进）。
    // 修订 CAS / 去重 / 合法性由 projectTrustedStateMachineEvent 校验；不匹配则静默跳过（run.phase 权威）。
    const unsubscribeProjection = window.api.onFlowAgentStateProjection?.((projection) => {
      if (projection.projectId !== project.id) return
      const shape = editorInstance.getShape<NodeCardShape>(projection.stateNodeId as TLShapeId)
      if (!shape || shape.type !== 'node-card' || shape.props.nodeType !== 'state-machine') return
      const meta = shape.meta as Record<string, unknown> | undefined
      const instance = parseStateMachineInstance(meta?.stateMachine)
      const configParsed = StateMachineNodeConfigSchema.safeParse(
        (() => {
          try {
            return JSON.parse(shape.props.config || '{}')
          } catch {
            return null
          }
        })()
      )
      if (!configParsed.success) return
      const next = projection.phaseProjection
        ? projectFlowPhase(instance, configParsed.data.states, configParsed.data.initialState, {
            ...projection.phaseProjection,
            stateNodeId: projection.stateNodeId,
            event: projection.event,
            eventId: projection.eventId
          })
        : instance && projectTrustedStateMachineEvent(instance, configParsed.data.transitions, {
            eventId: projection.eventId,
            event: projection.event,
            expectedRevision: projection.expectedRevision,
            source: 'agent'
          })
      if (!next) return
      editorInstance.updateShape({
        id: projection.stateNodeId as TLShapeId,
        type: 'node-card',
        meta: { stateMachine: JSON.stringify(next), stateMachinePending: '' }
      })
      void ensureCanvasSaved()
    })
    const unsubscribe = window.api.onFlowCommandGrant((grant) => {
      void runPreparedFlowNodeCommand(
        editorInstance,
        project.id,
        useGatewayStore.getState().providers,
        grant
      ).catch(() => reportFlowBridgeFailure(grant))
    })
    const unsubscribeCancel = window.api.onFlowCommandCancel((input) => {
      if (input.projectId === project.id) cancelFlowCommandExecution(input)
    })
    void window.api
      .activateFlowCanvas({ projectId: project.id })
      .catch(() => reportFlowCanvasBindingFailure(project.id, 'attach'))
    return () => {
      unsubscribeAgent?.()
      unsubscribeProjection?.()
      unsubscribe()
      unsubscribeCancel()
      void window.api
        .deactivateFlowCanvas({ projectId: project.id })
        .catch(() => reportFlowCanvasBindingFailure(project.id, 'detach'))
    }
  }, [editorInstance, project.id])
  useEffect(() => {
    const run = (): void => {
      const editor = editorRef.current
      if (!editor) return
      void runWorkflow(editor, project.id, providers, {
        requestInput: requestWorkflowInput,
        offerCompositeOverrides: true,
        requestInputs: requestWorkflowInputs
      })
    }
    useEngineStore.getState().register(run)
    return () => {
      // 卸载时清空，避免 stale 闭包残留
      useEngineStore.getState().register(null)
    }
  }, [project.id, providers])

  // EXT-04：从真实运行状态推导占用；编辑器解绑不是任务的完成回执。
  useEffect(() => watchCanvasActivity(project.id), [project.id])

  // 调试钩子：本地验收脚本据此确定性地选择/读取画布状态（不参与业务逻辑）。
  useEffect(() => {
    if (!editorInstance) return
    ;(window as unknown as { __canvasEditor?: Editor }).__canvasEditor = editorInstance
    return () => {
      delete (window as unknown as { __canvasEditor?: Editor }).__canvasEditor
    }
  }, [editorInstance])

  // Ctrl / Cmd + 框选 = **加选**（2026-11-09 需求；2026-11-10 改为拖动过程中实时并入）。
  //
  // tldraw 的语义：Brushing 里 Shift 才是加选；Ctrl 是"包裹模式"（只选完全框住的形状，
  // 且每一帧都用框内结果**替换**选择）。所以只做"松手后合并"会让原选择在拖动中消失。
  // 这里在拖动过程中持续把「按下时已选 + 框选矩形相交的形状 + tldraw 当前选择」合并回选择，
  // 让原选择全程保持高亮；松手后再兜底合并一次。
  useEffect(() => {
    const el = wrapRef.current
    if (!el || !editorInstance) return
    let base: TLShapeId[] = []
    let active = false
    let frame = 0

    /**
     * 期望选择集：base + 框选矩形相交的节点/分组 + tldraw 当前选择。
     * 分组内的节点用**分组 id**代替节点 id，避免 tldraw 里"同时选中分组与子节点"的非法组合。
     */
    const desiredSelection = (
      editor: Editor,
      rect: { x: number; y: number; w: number; h: number } | null,
      baseIds: readonly TLShapeId[] = base
    ): TLShapeId[] => {
      const selected = new Set<TLShapeId>([...baseIds, ...editor.getSelectedShapeIds()])
      if (rect) {
        const maxX = rect.x + rect.w
        const maxY = rect.y + rect.h
        for (const shape of editor.getCurrentPageShapes()) {
          if (shape.type !== 'node-card' && shape.type !== 'group') continue
          const bounds = editor.getShapePageBounds(shape.id)
          if (!bounds) continue
          if (!(
            bounds.x <= maxX &&
            bounds.maxX >= rect.x &&
            bounds.y <= maxY &&
            bounds.maxY >= rect.y
          ))
            continue
          // 节点在分组内时，选分组本身，保持 tldraw 选择结构合法。
          const parentId = (shape as { parentId?: unknown }).parentId
          if (
            shape.type === 'node-card' &&
            typeof parentId === 'string' &&
            editor.getShape(parentId as TLShapeId)?.type === 'group'
          ) {
            selected.add(parentId as TLShapeId)
          } else {
            selected.add(shape.id)
          }
        }
      }
      return [...selected]
    }

    const apply = (): void => {
      const editor = editorRef.current
      if (!editor || !active) return
      const state = editor.getInstanceState()
      const brush = state.brush as { x: number; y: number; w: number; h: number } | null
      const rect = brush && brush.w > 1 && brush.h > 1 ? { ...brush } : null
      const desired = desiredSelection(editor, rect)
      // 集合比较而非数量比较：数量相等但成员不同（如换了一个选中对象）时也必须更新，
      // 否则旧选中残留，出现"两节点同时处于选中态"的假象（2026-11-24 用户反馈）。
      const current = editor.getSelectedShapeIds()
      if (sameShapeIdSet(desired, current)) return
      editor.select(...desired)
    }

    const scheduleApply = (): void => {
      if (!active || frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        apply()
      })
    }
    const onPointerMove = (): void => scheduleApply()
    // tldraw 每次移动都会用自己的结果覆盖选择；没有后续 pointermove 时（例如停顿/截图），
    // 只靠 pointermove 补不回来。这里监听选择变化，一旦发现被覆盖就立刻并回 base。
    const unsubscribeSelection = editorInstance.store.listen(scheduleApply, { scope: 'session' })
    const onPointerDown = (event: PointerEvent): void => {
      if (event.button !== 0) return
      const additive = event.ctrlKey || event.metaKey
      base = additive ? [...editorInstance.getSelectedShapeIds()] : []
      active = additive && base.length > 0
    }
    const onPointerUp = (): void => {
      if (!active) return
      const editor = editorRef.current
      // 松手瞬间把 base 与框选矩形固定下来：tldraw 随后的 pointerup 会清空 brush，
      // 而下面延迟执行的合并如果读实时 base，会拿到已经清空的数组。
      const finalBase = [...base]
      const stateAtUp = editor?.getInstanceState()
      const brushAtUp = stateAtUp?.brush as { x: number; y: number; w: number; h: number } | null
      const rectAtUp = brushAtUp && brushAtUp.w > 1 && brushAtUp.h > 1 ? { ...brushAtUp } : null
      apply()
      active = false
      base = []
      if (frame) {
        window.cancelAnimationFrame(frame)
        frame = 0
      }
      // tldraw 会在自己的 pointerup 里再写一次选择，稍后兜底合并。
      if (!editor) return
      const merge = (): void => {
        const desired = desiredSelection(editor, rectAtUp, finalBase)
        const current = editor.getSelectedShapeIds()
        if (!sameShapeIdSet(desired, current)) editor.select(...desired)
      }
      window.setTimeout(merge, 0)
      window.setTimeout(merge, 80)
    }
    el.addEventListener('pointerdown', onPointerDown, { capture: true })
    window.addEventListener('pointermove', onPointerMove, { capture: true })
    window.addEventListener('pointerup', onPointerUp, { capture: true })
    window.addEventListener('pointercancel', onPointerUp, { capture: true })
    return () => {
      el.removeEventListener('pointerdown', onPointerDown, { capture: true })
      window.removeEventListener('pointermove', onPointerMove, { capture: true })
      window.removeEventListener('pointerup', onPointerUp, { capture: true })
      window.removeEventListener('pointercancel', onPointerUp, { capture: true })
      unsubscribeSelection()
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [editorInstance])

  // One capture listener routes the wheel to the selected node or pans the canvas.
  // Keep this ahead of tldraw's focus-dependent wheel handler.
  useEffect(() => {
    const el = wrapRef.current
    if (!el || !editorInstance) return
    let settleTimer: number | undefined
    const onWheel = (e: WheelEvent): void => {
      const editor = editorRef.current
      if (!editor) return
      routeCanvasWheel(e, editor)
      // 滚轮改变相机期间提升合成层：直接缩放已有纹理，避免每个步进整层重栅格化
      // （快速 Ctrl+滚轮时表现为"闪一下 / 加载不完全"）。停止 220ms 后恢复默认。
      const pageEl = el.closest('.canvas-page')
      el.classList.add('is-camera-interacting')
      pageEl?.classList.add('is-camera-interacting')
      window.clearTimeout(settleTimer)
      settleTimer = window.setTimeout(() => {
        el.classList.remove('is-camera-interacting')
        pageEl?.classList.remove('is-camera-interacting')
      }, 220)
    }
    el.addEventListener('wheel', onWheel, { capture: true, passive: false })
    return () => {
      window.clearTimeout(settleTimer)
      el.classList.remove('is-camera-interacting')
      el.closest('.canvas-page')?.classList.remove('is-camera-interacting')
      el.removeEventListener('wheel', onWheel, { capture: true })
    }
  }, [editorInstance])

  // 分组空白区拖动：tldraw 只有按中具体 shape 才能拖动，分组内部的空白区域会被当成
  // 空画布开始框选。这里在捕获阶段接管落在分组范围（与 GroupOutlineLayer 视觉框一致，
  // 含标题带留白）内的空白按下：单击选中分组，按住拖动即整组移动。
  useEffect(() => {
    if (!editorInstance) return
    const GROUP_SIDE_PAD = 12
    const GROUP_HEADER_OVERHANG = 34
    const GROUP_TOP_PAD = 12
    const DRAG_THRESHOLD_PX = 3

    let drag: {
      childIds: TLShapeId[]
      lastPage: { x: number; y: number }
      startX: number
      startY: number
      moved: boolean
    } | null = null

    const hitGroupAtPoint = (clientX: number, clientY: number): TLShapeId | null => {
      const editor = editorRef.current
      if (!editor) return null
      const page = editor.screenToPage({ x: clientX, y: clientY })
      // 点中具体形状（节点、连线等）时不接管，保持 tldraw 原生交互。
      if (editor.getShapeAtPoint(page)) return null
      const zoom = editor.getCamera().z || 1
      const sidePad = GROUP_SIDE_PAD / zoom
      const topPad = (GROUP_HEADER_OVERHANG + GROUP_TOP_PAD) / zoom
      let topmost: TLShapeId | null = null
      // getCurrentPageShapes 按 z 序返回；取命中的最上层分组。
      for (const shape of editor.getCurrentPageShapes()) {
        if (shape.type !== 'group') continue
        const childCount = editor
          .getSortedChildIdsForParent(shape.id)
          .filter((id) => editor.getShape(id)?.type === 'node-card').length
        if (childCount < 2) continue
        const bounds = editor.getShapePageBounds(shape.id)
        if (!bounds) continue
        if (
          page.x >= bounds.x - sidePad &&
          page.x <= bounds.maxX + sidePad &&
          page.y >= bounds.y - topPad &&
          page.y <= bounds.maxY + sidePad
        ) {
          topmost = shape.id
        }
      }
      return topmost
    }

    const onPointerDown = (event: PointerEvent): void => {
      if (event.button !== 0 || drag) return
      const target = event.target
      if (!(target instanceof Element)) return
      // 只接管画布表面（含分组外框层）的按下；HTML 节点内容有自己的 target。
      if (!target.closest('.tl-canvas') && !target.closest('.canvas-group-outline-layer')) return
      if (target.closest('.tl-html-layer')) return
      const editor = editorRef.current
      if (!editor) return
      const groupId = hitGroupAtPoint(event.clientX, event.clientY)
      if (!groupId) return
      event.preventDefault()
      event.stopPropagation()
      editor.select(groupId)
      drag = {
        childIds: editor
          .getSortedChildIdsForParent(groupId)
          .filter((id) => editor.getShape(id)?.type === 'node-card'),
        lastPage: editor.screenToPage({ x: event.clientX, y: event.clientY }),
        startX: event.clientX,
        startY: event.clientY,
        moved: false
      }
    }

    const onPointerMove = (event: PointerEvent): void => {
      if (!drag) return
      const editor = editorRef.current
      if (!editor) return
      if (!drag.moved) {
        if (
          Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_THRESHOLD_PX
        )
          return
        drag.moved = true
        editor.markHistoryStoppingPoint('move-group')
      }
      const page = editor.screenToPage({ x: event.clientX, y: event.clientY })
      const dx = page.x - drag.lastPage.x
      const dy = page.y - drag.lastPage.y
      if (dx === 0 && dy === 0) return
      drag.lastPage = page
      const moving = drag.childIds
        .map((id) => editor.getShape(id))
        .filter((shape): shape is NonNullable<typeof shape> => Boolean(shape))
      if (!moving.length) return
      editor.updateShapes(
        moving.map((shape) => ({
          id: shape.id,
          type: shape.type,
          x: shape.x + dx,
          y: shape.y + dy
        }))
      )
    }

    const onPointerUp = (): void => {
      drag = null
    }

    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('pointermove', onPointerMove, true)
    window.addEventListener('pointerup', onPointerUp, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('pointermove', onPointerMove, true)
      window.removeEventListener('pointerup', onPointerUp, true)
      drag = null
    }
  }, [editorInstance])

  // 左侧节点面板：点击在视口中心创建；拖拽到画布在落点创建
  const nodeTypes = allNodeTypes()
  const paletteCategories = DEFAULT_PALETTE_CATEGORY_ORDER.filter(
    (category) => nodesForPaletteCategory(nodeTypes, category).length > 0
  )
  const activePaletteNodes = activePaletteCategory
    ? nodesForPaletteCategory(nodeTypes, activePaletteCategory.id)
    : []
  const openPaletteCategory = (category: PaletteCategoryId, target: HTMLElement): void => {
    if (paletteCloseTimerRef.current !== null) {
      window.clearTimeout(paletteCloseTimerRef.current)
      paletteCloseTimerRef.current = null
    }
    const rect = target.getBoundingClientRect()
    setActivePaletteCategory({
      id: category,
      // 以可见按钮的中心线校准首个二级项；鱼眼放大时仍与一级项严格齐平。
      top: Math.max(12, Math.min(rect.top + rect.height / 2 - 16, window.innerHeight - 220))
    })
  }
  const keepPaletteOpen = (): void => {
    if (paletteCloseTimerRef.current !== null) {
      window.clearTimeout(paletteCloseTimerRef.current)
      paletteCloseTimerRef.current = null
    }
  }
  // 允许指针越过一级、二级菜单之间的留白；真正离开后立即回收，避免菜单悬在画布上。
  const schedulePaletteClose = (): void => {
    keepPaletteOpen()
    paletteCloseTimerRef.current = window.setTimeout(() => {
      paletteCloseTimerRef.current = null
      setActivePaletteCategory(null)
    }, 180)
  }
  useEffect(() => {
    if (!activePaletteCategory) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as HTMLElement
      if (target.closest('.node-palette') || target.closest('.palette-node-flyout')) return
      setActivePaletteCategory(null)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setActivePaletteCategory(null)
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      if (paletteCloseTimerRef.current !== null) {
        window.clearTimeout(paletteCloseTimerRef.current)
        paletteCloseTimerRef.current = null
      }
    }
  }, [activePaletteCategory])
  // 左侧面板直接使用 spec.label —— 不再维护第二份名字表。
  //
  // 用户 2026-09-18 的规则是「节点叫什么，左侧就得叫什么」。此前这里有一份
  // paletteLabels 覆盖表，于是同一个节点出现了两个名字：左侧「克隆」而卡片默认标题
  // 是「语音克隆」、左侧「数据」而卡片是「JSON」。删除覆盖表后，面板文字、tooltip、
  // aria-label 与新建卡片的标题同源，分叉在结构上不再可能发生。
  const handleNodePick = (type: NodeTypeId): void => {
    // 点击直接在视口中心创建
    const editor = editorRef.current
    if (!editor) return
    const center = editor.getViewportPageBounds().center
    const screen = editor.pageToScreen(center)
    createNodeAt(type, screen.x, screen.y)
  }

  const startNodeDrag = (e: React.PointerEvent, type: NodeTypeId): void => {
    if (e.button !== 0 || !e.isPrimary) return
    cancelNodeDragRef.current?.()
    suppressNodePickRef.current = false
    const { pointerId, clientX: startX, clientY: startY } = e
    let dragged = false
    const onMove = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointerId) return
      if (Math.abs(ev.clientX - startX) > 6 || Math.abs(ev.clientY - startY) > 6) dragged = true
      if (dragged) setNodeDrag({ type, x: ev.clientX, y: ev.clientY })
    }
    const cleanup = (): void => {
      cancelNodeDragRef.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', cancel)
      window.removeEventListener('keydown', onKey, true)
      setNodeDrag(null)
    }
    const cancel = (): void => {
      suppressNodePickRef.current = true
      cleanup()
    }
    const onCancel = (ev: PointerEvent): void => {
      if (ev.pointerId === pointerId) cancel()
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      cancel()
      setActivePaletteCategory(null)
    }
    const onUp = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointerId) return
      cleanup()
      if (!dragged) return
      suppressNodePickRef.current = true
      if (ev.button === 0 && overCanvas(ev.clientX, ev.clientY)) {
        createNodeAt(type, ev.clientX, ev.clientY, undefined, true)
      }
    }
    cancelNodeDragRef.current = cancel
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', cancel)
    window.addEventListener('keydown', onKey, true)
  }

  // 右键空白画布弹出创建菜单；右键节点则显示节点操作。
  const handleContextMenu = (e: React.MouseEvent): void => {
    const target = e.target as HTMLElement
    if (
      target.closest('.node-palette') ||
      target.closest('.canvas-dock') ||
      target.closest('.side-panel') ||
      target.closest('.chat-side-panel')
    )
      return
    if (!target.closest('.tl-canvas')) return
    e.preventDefault()
    const editor = editorRef.current
    const hit = editor?.getShapeAtPoint(editor.screenToPage({ x: e.clientX, y: e.clientY }), {
      hitInside: true,
      margin: 4,
      filter: (shape) => shape.type === 'node-card'
    })
    if (hit?.type === 'node-card' && editor) {
      const selected = editor
        .getSelectedShapeIds()
        .filter((id) => editor.getShape(id)?.type === 'node-card')
      const ids = selected.includes(hit.id) ? selected : [hit.id]
      if (!selected.includes(hit.id)) editor.select(hit.id)
      setMenu({ kind: 'node', x: e.clientX, y: e.clientY, ids })
      return
    }
    setMenu({ kind: 'create', x: e.clientX, y: e.clientY })
  }

  // 保存载荷：快照 + 从 shapes 派生的图数据（nodes/edges，M4 执行引擎的消费源）
  // expectedGraphVersion 是画布侧乐观锁：外部（Agent/CLI/MCP）写入会推进版本，
  // 本地保存冲突时返回 REVISION_CONFLICT 而不是静默覆盖外部修改。
  const graphVersionRef = useRef<number>(project.graphVersion)

  const collectSaveInput = (): {
    id: string
    tldrawSnapshot: unknown
    graph: { nodes: unknown[]; edges: unknown[]; groups: unknown[] }
    expectedGraphVersion: number
  } | null => {
    const editor = editorRef.current
    if (!editor || !saveSession.current.ready || restoreFailedRef.current) return null
    return {
      id: project.id,
      tldrawSnapshot: editor.store.getStoreSnapshot(),
      graph: deriveGraph(editor),
      expectedGraphVersion: graphVersionRef.current
    }
  }

  // Merge against the last acknowledged document, not the document seen before disk I/O.
  const reloadFromDisk = async (): Promise<void> => {
    const editor = editorRef.current
    if (!editor) return
    const reloadId = ++saveSession.current.reloadId
    const isCurrent = (): boolean =>
      editorRef.current === editor && useEditorStore.getState().editor === editor &&
      reloadId === saveSession.current.reloadId && useAppStore.getState().currentProject?.id === project.id
    // openProject also transfers main-process watcher ownership. Checking
    // only after the await lets an obsolete A callback steal B's watcher.
    if (!isCurrent()) return
    try {
      const res = await window.api.openProject(project.id)
      if (!isCurrent()) return
      if (!res.ok || !res.data || res.data.meta.id !== project.id) throw new Error('LOAD_FAILED')
      const version = res.data.meta.graphVersion
      if (version < graphVersionRef.current) return
      // A reload cannot reset a still-running save. Its own conflict handler will retry.
      if (useSaveCoordinator.getState().inFlight) {
        await ensureCanvasSaved(project.id)
        if (isCurrent()) void reloadFromDisk()
        return
      }
      const repaired = repairTldrawSnapshot(res.data.tldrawSnapshot) as StoreSnapshotLike | null
      if (!repaired?.store) {
        if (res.data.tldrawSnapshot || res.data.nodes.length || restoreFailedRef.current)
          throw new Error('SNAPSHOT_MISSING')
        graphVersionRef.current = version
        saveSession.current.needsInitialization = true
        useSaveCoordinator.getState().markDirty()
        void useSaveCoordinator.getState().flush()
        return
      }
      const disk = editor.store.migrateSnapshot(repaired as never)
      const local = editor.store.getStoreSnapshot('document')
      const summary = { changed: 0, conflicts: 0 }
      const merged = mergeUnsavedLocalRecords(disk, local, saveSession.current.baseline, summary)
      if (summary.conflicts > 0) {
        const checkpoint = await window.api.workspace.saveSnapshot({
          projectId: project.id,
          snapshot: local,
          nodeCount: editor.getCurrentPageShapes().filter((s) => s.type === 'node-card').length,
          label: '外部更新冲突前的本地版本'
        })
        if (!isCurrent()) return
        if (!checkpoint.ok || !checkpoint.data) throw new Error('CHECKPOINT_FAILED')
        // Never apply a stale merge if a later edit arrived while the backup was written.
        if (useSaveCoordinator.getState().inFlight ||
            JSON.stringify(local.store) !== JSON.stringify(editor.store.getStoreSnapshot('document').store))
          throw new Error('CHANGED_DURING_CHECKPOINT')
        void import('../stores/history-snapshots').then(({ useHistorySnapshots }) => {
          if (!isCurrent()) return
          useHistorySnapshots.setState({ loaded: false })
          void useHistorySnapshots.getState().load(project.id).catch(() => undefined)
        })
      }
      const camera = editor.getCamera()
      const selectedIds = editor.getSelectedShapeIds()
      const wasInitialFailure = !saveSession.current.ready
      editor.store.loadStoreSnapshot(editor.store.migrateSnapshot(merged as never))
      graphVersionRef.current = version
      saveSession.current.baseline = summary.changed ? disk : editor.store.getStoreSnapshot('document')
      saveSession.current.ready = true
      saveSession.current.needsInitialization = false
      restoreFailedRef.current = false
      setSavePaused(false)
      useSaveCoordinator.getState().reset(version)
      migrateLegacyFlowTestInputs(editor, project.id)
      if (wasInitialFailure) {
        migrateLegacyImageGenNodes(editor)
        migrateRetiredNodes(editor)
        healOrphanTemplateMembers(editor)
        removeUnsupportedCanvasShapes(editor)
        migrateLegacyNodeSizes(editor)
      }
      recoveryCleanup.current?.()
      recoveryCleanup.current = recoverRunningNodes(editor, project.id)
      editor.setCamera(camera)
      if (selectedIds.length && selectedIds.every((id) => editor.getShape(id))) editor.select(...selectedIds)
      if (summary.changed || saveSession.current.hasUncommittedDocument(editor)) {
        useSaveCoordinator.getState().markDirty()
        void useSaveCoordinator.getState().flush()
      }
      if (summary.conflicts) {
        toast('发现同一内容的冲突，已在历史版本保留本地副本；冲突项采用磁盘版本', 6000)
      } else if (summary.changed) {
        toast(`已重载，并保留 ${summary.changed} 项未保存的新增内容、修改或删除`, 5000)
      } else {
        toast('已重新加载最新内容', 4000)
      }
    } catch {
      if (!isCurrent()) return
      reportCanvasFailure(project.id, 'conflict-reload')
      restoreFailedRef.current = true
      useSaveCoordinator.getState().setPaused(true)
      setSavePaused(true)
      toast('外部修改加载失败，已暂停自动保存，以防覆盖原有数据', 6000)
    }
  }

  // SAVE_FAILED（磁盘满/写锁/IO 错误）对用户必须可见：toast 节流提示 + 脱敏诊断事件。
  // REVISION_CONFLICT 走重载恢复，不在此列。
  const reportSaveFailure = (reason: string): void => {
    reportCanvasFailure(project.id, 'save-feedback')
    if (!saveSession.current.shouldWarn(SAVE_FAILED_TOAST_THROTTLE_MS)) return
    toast(`项目保存失败：${reason}，请检查磁盘空间后重试`, 6000)
  }

  useEffect(
    () =>
      window.api.onLocalAgentDesktopRequest?.((request) => {
        if (desktopOwner(request.action) !== 'canvas' || request.projectId !== project.id) return
        void (async () => {
          try {
            if (Date.now() >= request.expiresAt) throw new Error('REQUEST_EXPIRED')
            const editor = editorRef.current
            if (
              !editor ||
              restoreFailedRef.current ||
              useAppStore.getState().currentProject?.id !== project.id
            )
              throw new Error('CANVAS_NOT_READY')
            // 注意：读取型请求（read-graph/execute-nodes/cancel-run）不得取消
            // 自动保存防抖计时器——否则未保存编辑会失去唯一的落盘调度。
            // ── F2 read-graph：只读权威宿主 latest 视图；不保存、不修改 ──
            if (request.action === 'request-snapshot-restore' || request.action === 'read-snapshot-restore-status') {
              try {
                if (!request.snapshotProposalId) throw new Error('INVALID_INPUT')
                if (request.action === 'request-snapshot-restore' && !request.snapshotId) throw new Error('INVALID_INPUT')
                const receipt = request.action === 'request-snapshot-restore'
                  ? requestSnapshotProposal(project.id, request.snapshotId!, request.snapshotProposalId)
                  : await readSnapshotProposal(project.id, request.snapshotProposalId, () =>
                      editorRef.current === editor && useAppStore.getState().currentProject?.id === project.id
                    )
                if (editorRef.current !== editor || useAppStore.getState().currentProject?.id !== project.id)
                  throw new Error('DESKTOP_CHANGED')
                window.api.replyLocalAgentDesktop({ requestId: request.requestId, projectId: project.id,
                  graphVersion: graphVersionRef.current, ok: true, result: receipt })
              } catch (error) {
                const known = ['INVALID_INPUT', 'HOST_NOT_READY', 'RESOURCE_BUSY', 'IDEMPOTENCY_CONFLICT',
                  'PROPOSAL_NOT_FOUND', 'PROPOSAL_LIMIT_REACHED', 'PROPOSAL_STORAGE_UNAVAILABLE', 'DESKTOP_CHANGED']
                const code = error instanceof Error && known.includes(error.message) ? error.message : 'HOST_NOT_READY'
                window.api.replyLocalAgentDesktop({ requestId: request.requestId, projectId: project.id,
                  graphVersion: graphVersionRef.current, ok: false, validated: true, errorCode: code })
              }
              return
            }
            if (request.action === 'read-canvas-selection') {
              const result = readCanvasSelection(editor.getSelectedShapeIds(), (id) => editor.getShape(id))
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                graphVersion: graphVersionRef.current,
                ...(result ? { ok: true, result } : { ok: false, validated: true, errorCode: 'SELECTION_LIMIT_EXCEEDED' })
              })
              return
            }
            if (request.action === 'plan-composite-selection') {
              if (!request.compositeSelection || request.compositeSelection.projectId !== project.id)
                throw new Error('INVALID_INPUT')
              const state = useSaveCoordinator.getState()
              const graphVersion = graphVersionRef.current
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId, projectId: project.id, ok: true, graphVersion,
                result: planAgentCompositeSelection(deriveGraph(editor), request.compositeSelection, {
                  graphVersion, unsaved: saveSession.current.isUnsaved(editor, state)
                })
              })
              return
            }
            if (request.action === 'canvas-run-plan' || request.action === 'execute-canvas') {
              const identifyCanvas = (): number =>
                editorRef.current === editor && !restoreFailedRef.current &&
                useAppStore.getState().currentProject?.id === project.id ? graphVersionRef.current : -1
              const reply = (ok: boolean, fields: { errorCode?: string; result?: unknown } = {}): void => {
                window.api.replyLocalAgentDesktop({
                  requestId: request.requestId, projectId: project.id, ok,
                  graphVersion: graphVersionRef.current, ...(!ok ? { validated: true } : {}), ...fields
                })
              }
              try {
                const before = identifyCanvas()
                const plan = await planWholeCanvas(editor, project.id)
                if (before < 0 || before !== identifyCanvas()) throw new Error('REVISION_CONFLICT')
                if (Date.now() >= request.expiresAt) throw new Error('REQUEST_EXPIRED')
                if (request.action === 'canvas-run-plan') {
                  reply(true, { result: { scopeHash: plan.scopeHash, nodeCount: plan.nodeCount, edgeCount: plan.edgeCount } })
                  return
                }
                if (!request.taskId || request.expectedGraphVersion === undefined || !request.expectedScopeHash)
                  throw new Error('INVALID_INPUT')
                if (useEngineStore.getState().phase !== 'idle') throw new Error('ENGINE_BUSY')
                const admission = {
                  expectedGraphVersion: request.expectedGraphVersion, expectedScopeHash: request.expectedScopeHash,
                  getGraphVersion: identifyCanvas
                }
                assertWholeCanvasAdmission(plan, admission)
                const taskId = request.taskId
                const task = registerDesktopTask(project.id, taskId, true)
                if (!task) throw new Error('TASK_ALREADY_RUNNING')
                const report = (status: 'running' | 'completed' | 'failed' | 'cancelled' | 'handed-off', fields?: { error?: string; handoffNodeId?: string }): void => {
                  window.api.reportLocalAgentTask({ taskId, projectId: project.id, status, ...fields })
                }
                report('running')
                const result = runAdmittedWholeCanvas(editor, project.id, useGatewayStore.getState().providers,
                  { ...admission, abortSignal: task.signal }, plan)
                reply(true)
                void (async () => {
                  try {
                    const finished = await result
                    const outcome = task.signal.aborted && finished === 'waiting' ? 'cancelled' : finished
                    task.committing()
                    const waitingNode = outcome === 'waiting' ? useEngineStore.getState().lastWait?.nodeId : undefined
                    if (outcome === 'completed' || outcome === 'waiting') await ensureCanvasSaved(project.id)
                    if (outcome === 'waiting') {
                      report('handed-off', waitingNode && /^shape:[a-zA-Z0-9_-]{1,160}$/.test(waitingNode)
                        ? { handoffNodeId: waitingNode } : {})
                    } else if (outcome === 'completed') report('completed')
                    else if (outcome === 'cancelled' || task.signal.aborted) report('cancelled')
                    else report('failed', { error: 'WORKFLOW_FAILED' })
                  } catch (error) {
                    const code = error instanceof Error && ['REVISION_CONFLICT', 'HUMAN_WAIT_UNVERIFIED'].includes(error.message)
                      ? error.message : 'WORKFLOW_OR_SAVE_FAILED'
                    report(task.signal.aborted ? 'cancelled' : 'failed', { error: code })
                  } finally { task.finish() }
                })()
              } catch (error) {
                const code = error instanceof Error ? error.message : ''
                reply(false, { errorCode: [
                  'REVISION_CONFLICT', 'WORKFLOW_CYCLE', 'INVALID_WORKFLOW_SCOPE', 'REQUEST_EXPIRED',
                  'EMPTY_CANVAS', 'TASK_ALREADY_RUNNING', 'ENGINE_BUSY', 'INVALID_INPUT'
                ].includes(code) ? code : 'CANVAS_NOT_READY' })
              }
              return
            }
            if (request.action === 'workflow-run-plan') {
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                ok: true,
                graphVersion: graphVersionRef.current,
                result: previewWorkflowInputs(editor, request.nodeIds ?? [])
              })
              return
            }
            if (request.action === 'read-graph') {
              const save = useSaveCoordinator.getState()
              const view = toGraphView(
                { ...deriveGraph(editor), backdrops: projectBackdrops(editor.getCurrentPageShapes()) },
                request.offset ?? 0,
                request.limit ?? 100,
                request.pages
              )
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                ok: true,
                graphVersion: graphVersionRef.current,
                result: {
                  graphVersion: graphVersionRef.current,
                  unsaved: saveSession.current.isUnsaved(editor, save),
                  ...view
                }
              })
              return
            }
            // ── F6 chat.patch：对话节点会话/消息结构编辑（与 GUI 同一 chat-data 解析）──
            if (
              request.action === 'graph-patch' &&
              (request.ops ?? []).some((op) => (op as { action?: string }).action === 'chat.patch')
            ) {
              const replyFail = (validated: boolean, code: string, detail?: string): void => {
                window.api.replyLocalAgentDesktop({
                  requestId: request.requestId,
                  projectId: project.id,
                  ok: false,
                  validated,
                  errorCode: code,
                  ...(detail ? { errorDetail: detail.slice(0, 300) } : {})
                })
              }
              const chatOps = (request.ops ?? []).filter(
                (op) => (op as { action?: string }).action === 'chat.patch'
              ) as Array<{ action: 'chat.patch'; nodeId: string; ops: unknown }>
              // main 预检已确认 chat.patch 的 nodeId 都是对话节点；宿主再核对类型。
              for (const entry of chatOps) {
                const target = editor.getShape<NodeCardShape>(entry.nodeId as TLShapeId)
                if (!target || target.type !== 'node-card' || target.props.nodeType !== 'chat') {
                  replyFail(true, 'CHAT_NODE_REQUIRED', entry.nodeId)
                  return
                }
              }
              if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
              saveTimerRef.current = null
              await ensureCanvasSaved(project.id)
              if (
                editorRef.current !== editor ||
                useAppStore.getState().currentProject?.id !== project.id
              )
                throw new Error('CANVAS_CHANGED')
              if (graphVersionRef.current !== request.expectedGraphVersion) {
                replyFail(
                  true,
                  'REVISION_CONFLICT',
                  `expected ${request.expectedGraphVersion}, current ${graphVersionRef.current}`
                )
                return
              }
              const admission = await window.api.commitLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                graphVersion: graphVersionRef.current
              })
              if (
                !admission.ok ||
                Date.now() >= request.expiresAt ||
                editorRef.current !== editor ||
                useAppStore.getState().currentProject?.id !== project.id
              )
                throw new Error('CHAT_PATCH_NOT_ADMITTED')
              // 逐条应用；任一失败按 unknown 核对（准入后语义）。
              for (const entry of chatOps) {
                const target = editor.getShape<NodeCardShape>(entry.nodeId as TLShapeId)
                if (!target || target.type !== 'node-card' || target.props.nodeType !== 'chat') {
                  replyFail(false, 'CHAT_NODE_REQUIRED', entry.nodeId)
                  return
                }
                const planned = planChatPatch(
                  target.props.text ?? '',
                  entry.ops as never,
                  request.mediaResolutions
                )
                if (!planned.ok) {
                  replyFail(false, planned.issue.code, `op[${planned.issue.index}]`)
                  return
                }
                editor.updateShape({
                  id: target.id,
                  type: 'node-card',
                  props: { text: planned.nextText }
                })
              }
              markUndoPoint(editor, 'agent-chat-patch')
              await ensureCanvasSaved()
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                ok: true,
                graphVersion: graphVersionRef.current
              })
              return
            }
            // F9 收尾：把节点的运行记录交给 main 导出（外部导出节点诊断用）。
            // 记录来源与 GUI 面板的"导出诊断信息"完全相同（readNodeRunRecord/History）。
            if (request.action === 'read-node-runs') {
              const nodeId = request.nodeId as TLShapeId | undefined
              const target = nodeId ? editor.getShape<NodeCardShape>(nodeId) : undefined
              if (!target || target.type !== 'node-card') {
                window.api.replyLocalAgentDesktop({
                  requestId: request.requestId,
                  projectId: project.id,
                  ok: false,
                  validated: true,
                  graphVersion: graphVersionRef.current,
                  errorCode: 'NODE_NOT_FOUND',
                  errorDetail: String(request.nodeId ?? '').slice(0, 80)
                })
                return
              }
              const latest = readNodeRunRecord(target.meta?.nodeRun)
              const history = readNodeRunHistory(target.meta?.nodeRunHistory)
              const records = latest
                ? [latest, ...history.filter((record) => record.runId !== latest.runId)].slice(
                    0,
                    13
                  )
                : history.slice(0, 13)
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                ok: true,
                graphVersion: graphVersionRef.current,
                result: {
                  nodeType: target.props.nodeType,
                  nodeTitle: target.props.title,
                  runs: records,
                  // 节点正文作为脱敏值一起交给 main：导出前会被抹掉，不会进入报告。
                  redactValues: [target.props.text].filter(
                    (value): value is string => typeof value === 'string' && value.length >= 3
                  )
                }
              })
              return
            }
            // F9 收尾：敏感动作（凭据包导入等）必须由**人在 GUI 亲眼确认**。
            // 复用 GUI 自己的确认弹窗；外部没有伪造这一步的通道。
            if (request.action === 'confirm-sensitive') {
              const allowed = await useConfirmStore.getState().confirm({
                title: (request.confirmTitle ?? '外部 Agent 请求敏感操作').slice(0, 120),
                message: (request.confirmMessage ?? '外部 Agent 想执行一个有风险的敏感操作，请看完说明后决定是否允许。').slice(
                  0,
                  1000
                ),
                confirmText: (request.confirmText ?? '允许').slice(0, 40),
                cancelText: (request.cancelText ?? '拒绝').slice(0, 40)
              })
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                ok: allowed,
                graphVersion: graphVersionRef.current
              })
              return
            }
            // ── F2 graph-patch：整批校验 → 保存用户未保存内容 → 版本核对 →
            // 准入 → 重校验 → 原子应用（单撤销步）→ 保存屏障 → 回执 ──
            if (request.action === 'graph-patch') {
              const replyFail = (validated: boolean, code: string, detail?: string): void => {
                window.api.replyLocalAgentDesktop({
                  requestId: request.requestId,
                  projectId: project.id,
                  ok: false,
                  validated,
                  // 失败也带上当前版本：版本冲突时 main 会把它作为结构化
                  // error.currentGraphVersion 回传，客户端可直接用它重试。
                  graphVersion: graphVersionRef.current,
                  errorCode: code,
                  ...(detail ? { errorDetail: detail.slice(0, 300) } : {})
                })
              }
              const bindings = useGatewayStore.getState().modelBindings
              const planned = planGraphPatch(
                editor,
                request.ops,
                bindings,
                request.mediaResolutions,
                request.compositeResolutions
              )
              if (!planned.ok) {
                // 校验失败发生在任何变更之前：整批不留半图。
                replyFail(true, planned.issue.code, planned.issue.detail)
                return
              }
              // 先按正式协议协调未保存内容：仅在确有未保存修改时落盘保存，
              // 不因一次读取型 flush 无谓推进图版本。取消防抖计时器由这里的
              // flush 兜底（保存后计时器无存在意义）。
              if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
              saveTimerRef.current = null
              await ensureCanvasSaved(project.id)
              if (
                editorRef.current !== editor ||
                useAppStore.getState().currentProject?.id !== project.id
              )
                throw new Error('CANVAS_CHANGED')
              if (graphVersionRef.current !== request.expectedGraphVersion) {
                replyFail(
                  true,
                  'REVISION_CONFLICT',
                  `expected ${request.expectedGraphVersion}, current ${graphVersionRef.current}`
                )
                return
              }
              const admission = await window.api.commitLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                graphVersion: graphVersionRef.current
              })
              if (
                !admission.ok ||
                Date.now() >= request.expiresAt ||
                editorRef.current !== editor ||
                useAppStore.getState().currentProject?.id !== project.id
              )
                throw new Error('PATCH_NOT_ADMITTED')
              // 准入与校验之间用户可能继续编辑：整批重新校验；此时失败按 unknown 核对。
              const replanned = planGraphPatch(
                editor,
                request.ops,
                bindings,
                request.mediaResolutions,
                request.compositeResolutions
              )
              if (!replanned.ok) {
                replyFail(false, replanned.issue.code, replanned.issue.detail)
                return
              }
              let autoLayoutResult: { mode: 'flow' | 'lanes' | 'grid'; moved: number } | undefined
              const applyPatch = (): void => {
                editor.run(() => {
                  replanned.plan.apply(editor)
                  // L2：autoLayout 与建图同一撤销步；布局只改坐标，不碰配置。
                  if (request.autoLayout)
                    autoLayoutResult = applyFlowLayout(editor, 'auto', undefined, {
                      undo: false,
                      focus: false
                    })
                })
                markUndoPoint(editor, 'agent-graph-patch')
              }
              // Only the standalone version binding has this isolated owner.
              // Never attempt node-scoped rollback for layout or mixed patches.
              const op = request.ops?.length === 1 ? request.ops[0] : undefined
              if (!request.autoLayout && op?.action === 'node.update' &&
                  Object.keys(op).every(k => ['action','nodeId','config'].includes(k)) &&
                  request.compositeResolutions?.['node:' + op.nodeId]) {
                const resolution = request.compositeResolutions['node:' + op.nodeId]!
                const run = useSaveCoordinator.getState().deps?.rebindComposite
                if (!run || request.expectedGraphVersion === undefined) throw new Error('CANVAS_NOT_READY')
                const outcome = await run(editor, op.nodeId as TLShapeId, resolution.manifest, resolution.contentHash,
                  request.expectedGraphVersion, () => planGraphPatch(editor, request.ops, bindings,
                    request.mediaResolutions, request.compositeResolutions).ok)
                if (outcome.status === 'live-original-storage-failure') {
                  replyFail(false, 'COMPOSITE_REBIND_ROLLBACK_CANDIDATE')
                  return
                }
                if (outcome.status !== 'completed') throw new Error('COMPOSITE_REBIND_OUTCOME_UNKNOWN')
              } else {
                applyPatch()
                await ensureCanvasSaved()
              }
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                ok: true,
                graphVersion: graphVersionRef.current,
                result: {
                  created: replanned.plan.created.map((created) => ({
                    ...(created.ref ? { ref: created.ref } : {}),
                    nodeId: created.nodeId
                  })),
                  groups: replanned.plan.groups.map((group) => ({
                    ...(group.ref ? { ref: group.ref } : {}),
                    groupId: group.groupId
                  })),
                  counts: replanned.plan.counts,
                  ...(autoLayoutResult ? { layout: autoLayoutResult } : {})
                }
              })
              return
            }
            // ── L2 graph-layout：智能整理（与 GUI 按钮同一 layoutGraph）──
            // 握手骨架与 graph-patch 一致：保存未保存内容 → 版本核对 → 准入 →
            // 原子应用（单撤销步）→ 保存屏障 → 回执。只改坐标，不改配置。
            if (request.action === 'graph-layout') {
              const replyFail = (validated: boolean, code: string, detail?: string): void => {
                window.api.replyLocalAgentDesktop({
                  requestId: request.requestId,
                  projectId: project.id,
                  ok: false,
                  validated,
                  graphVersion: graphVersionRef.current,
                  errorCode: code,
                  ...(detail ? { errorDetail: detail.slice(0, 300) } : {})
                })
              }
              if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
              saveTimerRef.current = null
              await ensureCanvasSaved(project.id)
              if (
                editorRef.current !== editor ||
                useAppStore.getState().currentProject?.id !== project.id
              )
                throw new Error('CANVAS_CHANGED')
              if (graphVersionRef.current !== request.expectedGraphVersion) {
                replyFail(
                  true,
                  'REVISION_CONFLICT',
                  `expected ${request.expectedGraphVersion}, current ${graphVersionRef.current}`
                )
                return
              }
              const admission = await window.api.commitLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                graphVersion: graphVersionRef.current
              })
              if (
                !admission.ok ||
                Date.now() >= request.expiresAt ||
                editorRef.current !== editor ||
                useAppStore.getState().currentProject?.id !== project.id
              )
                throw new Error('PATCH_NOT_ADMITTED')
              const layout = applyFlowLayout(editor, request.layoutMode ?? 'auto', request.nodeIds)
              await ensureCanvasSaved()
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                ok: true,
                graphVersion: graphVersionRef.current,
                result: { mode: layout.mode, moved: layout.moved }
              })
              return
            }
            // ── C3 state-machine-event：人工事件提交（与 GUI 提交事件按钮同一写入）──
            // 修订核对 → 准入 → 写 meta.stateMachinePending → 保存屏障 → 回执。
            // 迁移合法性由运行节点时的 stateMachineExecutor 校验，此处不推进状态。
            if (request.action === 'state-machine-event') {
              const replyFail = (validated: boolean, code: string, detail?: string): void => {
                window.api.replyLocalAgentDesktop({
                  requestId: request.requestId,
                  projectId: project.id,
                  ok: false,
                  validated,
                  graphVersion: graphVersionRef.current,
                  errorCode: code,
                  ...(detail ? { errorDetail: detail.slice(0, 300) } : {})
                })
              }
              const nodeId = request.nodeId ?? ''
              const shape = editor.getShape<NodeCardShape>(nodeId as TLShapeId)
              if (!shape || shape.type !== 'node-card' || shape.props.nodeType !== 'state-machine') {
                replyFail(true, 'INVALID_INPUT', 'state-machine-node-required')
                return
              }
              const event = request.stateMachineEvent ?? ''
              const expectedRevision = request.stateMachineExpectedRevision ?? 0
              if (!event || expectedRevision < 1) {
                replyFail(true, 'INVALID_INPUT', 'event/expectedRevision required')
                return
              }
              const meta = shape.meta as Record<string, unknown> | undefined
              let currentRevision = 1
              try {
                const instance = JSON.parse(String(meta?.stateMachine ?? '')) as { revision?: number }
                if (typeof instance?.revision === 'number') currentRevision = instance.revision
              } catch {
                // 无实例：初始修订 1（与执行器初始化一致）。
              }
              if (expectedRevision !== currentRevision) {
                replyFail(
                  true,
                  'STATE_MACHINE_REVISION_CONFLICT',
                  `expected ${expectedRevision}, current ${currentRevision}`
                )
                return
              }
              if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
              saveTimerRef.current = null
              await ensureCanvasSaved(project.id)
              if (
                editorRef.current !== editor ||
                useAppStore.getState().currentProject?.id !== project.id
              )
                throw new Error('CANVAS_CHANGED')
              const admission = await window.api.commitLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                graphVersion: graphVersionRef.current
              })
              if (
                !admission.ok ||
                Date.now() >= request.expiresAt ||
                editorRef.current !== editor ||
                useAppStore.getState().currentProject?.id !== project.id
              )
                throw new Error('PATCH_NOT_ADMITTED')
              const eventId = request.stateMachineEventId ?? crypto.randomUUID()
              const source = request.stateMachineEventSource ?? 'human'
              if (source === 'agent') {
                // O1：协调器可信投影——把已核对的可信事实（账本回执/资产/审核）立即应用到
                // meta.stateMachine，使可见状态机节点随节点完成自动推进。仅内部 desktop 调用可达。
                const instance = parseStateMachineInstance(meta?.stateMachine)
                const configParsed = StateMachineNodeConfigSchema.safeParse(
                  (() => {
                    try {
                      return JSON.parse(shape.props.config || '{}')
                    } catch {
                      return null
                    }
                  })()
                )
                if (!instance || !configParsed.success) {
                  replyFail(true, 'STATE_MACHINE_TRUSTED_PROJECTION_INVALID', 'instance/config required')
                  return
                }
                const next = projectTrustedStateMachineEvent(
                  instance,
                  configParsed.data.transitions,
                  { eventId, event, expectedRevision, source: 'agent' }
                )
                if (!next) {
                  replyFail(
                    true,
                    'STATE_MACHINE_TRUSTED_PROJECTION_DENIED',
                    `revision/event mismatch at ${currentRevision}`
                  )
                  return
                }
                editor.updateShape({
                  id: nodeId as TLShapeId,
                  type: 'node-card',
                  meta: { stateMachine: JSON.stringify(next), stateMachinePending: '' }
                })
                await ensureCanvasSaved()
                window.api.replyLocalAgentDesktop({
                  requestId: request.requestId,
                  projectId: project.id,
                  ok: true,
                  graphVersion: graphVersionRef.current,
                  result: { revision: next.revision, eventId, event, state: next.state }
                })
                return
              }
              editor.updateShape({
                id: nodeId as TLShapeId,
                type: 'node-card',
                meta: {
                  stateMachinePending: JSON.stringify({ eventId, event, expectedRevision, source: 'human' })
                }
              })
              await ensureCanvasSaved()
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                ok: true,
                graphVersion: graphVersionRef.current,
                result: { revision: currentRevision, eventId, event }
              })
              return
            }
            // ── C4 human-task-submit：人工任务结果提交（与 GUI 提交结果按钮同一写入）──
            // 修订核对 → 准入 → 写 meta.humanTaskPending → 保存屏障 → 回执。
            // 完成状态由运行节点时的 humanTaskExecutor 校验，此处不推进完成。
            if (request.action === 'human-task-submit') {
              const replyFail = (validated: boolean, code: string, detail?: string): void => {
                window.api.replyLocalAgentDesktop({
                  requestId: request.requestId,
                  projectId: project.id,
                  ok: false,
                  validated,
                  graphVersion: graphVersionRef.current,
                  errorCode: code,
                  ...(detail ? { errorDetail: detail.slice(0, 300) } : {})
                })
              }
              const nodeId = request.nodeId ?? ''
              const shape = editor.getShape<NodeCardShape>(nodeId as TLShapeId)
              if (!shape || shape.type !== 'node-card' || shape.props.nodeType !== 'human-task') {
                replyFail(true, 'INVALID_INPUT', 'human-task-node-required')
                return
              }
              const expectedRevision = request.humanTaskExpectedRevision ?? 0
              const value = request.humanTaskValue
              if (expectedRevision < 1 || !value) {
                replyFail(true, 'INVALID_INPUT', 'expectedRevision/value required')
                return
              }
              if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
              saveTimerRef.current = null
              await ensureCanvasSaved(project.id)
              if (
                editorRef.current !== editor ||
                useAppStore.getState().currentProject?.id !== project.id
              )
                throw new Error('CANVAS_CHANGED')
              const admission = await window.api.commitLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                graphVersion: graphVersionRef.current
              })
              if (
                !admission.ok ||
                Date.now() >= request.expiresAt ||
                editorRef.current !== editor ||
                useAppStore.getState().currentProject?.id !== project.id
              )
                throw new Error('PATCH_NOT_ADMITTED')
              const latest = editor.getShape<NodeCardShape>(nodeId as TLShapeId)
              if (!latest || latest.type !== 'node-card') {
                replyFail(true, 'INVALID_INPUT', 'human-task-node-required')
                return
              }
              const submitted = admitHumanTaskSubmission(latest, {
                submissionId: request.humanTaskSubmissionId ?? crypto.randomUUID(),
                ...(request.humanTaskBinding ? { binding: request.humanTaskBinding } : {}),
                expectedRevision,
                value,
                ...(request.humanTaskHandoffNote ? { handoffNote: request.humanTaskHandoffNote } : {})
              })
              if (!submitted.ok) {
                replyFail(true, submitted.code)
                return
              }
              const { submissionId } = submitted.pending
              if (!submitted.replay) {
                editor.updateShape({
                  id: latest.id,
                  type: 'node-card',
                  meta: { humanTaskPending: JSON.stringify(submitted.pending), humanTaskDraft: '' }
                })
              }
              await ensureCanvasSaved()
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                ok: true,
                graphVersion: graphVersionRef.current,
                result: { revision: expectedRevision, submissionId }
              })
              return
            }
            // ── F8 收官：外部提交建图预览到权威画布 ──
            // 与 GUI 面板同一 commitFlowBuild（authorize → 语义修订核对 → 单撤销步 →
            // 保存屏障 → confirm）。main 只给 buildId，预览内容来自 main 侧同一宿主；
            // 外部不能自带图内容，也不能跳过撤销步、保存屏障或确认。
            if (request.action === 'flow-build') {
              const replyFail = (validated: boolean, code: string, detail?: string): void => {
                window.api.replyLocalAgentDesktop({
                  requestId: request.requestId,
                  projectId: project.id,
                  ok: false,
                  validated,
                  errorCode: code,
                  ...(detail ? { errorDetail: detail.slice(0, 300) } : {})
                })
              }
              const buildId = request.buildId ?? ''
              const nodeId = request.nodeId ?? ''
              if (!buildId || !nodeId) {
                replyFail(true, 'INVALID_INPUT', 'buildId/nodeId missing')
                return
              }
              const inspected = await window.api.buildFlowAgent({
                projectId: project.id,
                nodeId,
                buildId,
                action: 'inspect'
              })
              if (!inspected.ok) {
                replyFail(true, inspected.error.code, 'build preview read failed')
                return
              }
              const preview = inspected.data
              if (!preview) {
                replyFail(true, 'FLOW_BUILD_MISSING', 'no persisted build preview for this buildId')
                return
              }
              if (preview.state === 'committed') {
                // 持久化事实已是 committed：不重复应用画布变更，只回执已存在的节点 ID。
                window.api.replyLocalAgentDesktop({
                  requestId: request.requestId,
                  projectId: project.id,
                  ok: true,
                  graphVersion: graphVersionRef.current,
                  result: {
                    buildId,
                    state: 'committed',
                    nodeIds: preview.nodes.map((node) => node.id)
                  }
                })
                return
              }
              if (preview.state !== 'preview') {
                replyFail(true, 'FLOW_BUILD_UNCONFIRMED', `build state is ${preview.state}`)
                return
              }
              let committed: BuildPreview
              try {
                committed = await commitFlowBuild(editor, preview)
              } catch (error) {
                const detail = error instanceof Error ? error.message : '建图提交失败'
                // 未写入任何建图节点 = 准入前失败（可安全 failed）；已写入但保存/确认失败
                // = unknown，由 main 按已保存图核对，不能报成功。
                const applied = preview.nodes.some((node) => editor.getShape(node.id as TLShapeId))
                replyFail(
                  !applied,
                  applied ? 'FLOW_BUILD_COMMIT_FAILED' : 'FLOW_BUILD_COMMIT_REJECTED',
                  detail
                )
                return
              }
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                ok: true,
                graphVersion: graphVersionRef.current,
                result: {
                  buildId,
                  state: committed.state,
                  nodeIds: committed.nodes.map((node) => node.id)
                }
              })
              return
            }
            // ── P5.3：外部 FlowGraph 建图预览经渲染器权威 commitFlowGraph 落画布 ──
            // 与 GUI 预览面板同一 commitFlowGraph（authorize → CAS → 单撤销步 → 保存屏障
            // → confirm）。main 只给 buildId，预览内容来自同一宿主；外部不能自确认。
            if (request.action === 'flow-graph') {
              const replyFail = (validated: boolean, code: string, detail?: string): void => {
                window.api.replyLocalAgentDesktop({
                  requestId: request.requestId,
                  projectId: project.id,
                  ok: false,
                  validated,
                  errorCode: code,
                  ...(detail ? { errorDetail: detail.slice(0, 300) } : {})
                })
              }
              const buildId = request.buildId ?? ''
              if (!buildId) {
                replyFail(true, 'INVALID_INPUT', 'buildId missing')
                return
              }
              const inspected = await window.api.graphFlowAgent({
                projectId: project.id,
                buildId,
                action: 'preview'
              })
              if (!inspected.ok) {
                replyFail(true, inspected.error.code, 'graph preview read failed')
                return
              }
              const preview = inspected.data as FlowGraphPreview | null
              if (!preview) {
                replyFail(true, 'FLOW_BUILD_MISSING', 'no persisted graph preview for this buildId')
                return
              }
              if (preview.state === 'committed') {
                window.api.replyLocalAgentDesktop({
                  requestId: request.requestId,
                  projectId: project.id,
                  ok: true,
                  graphVersion: graphVersionRef.current,
                  result: { buildId, state: 'committed', nodeIds: preview.nodes.map((node) => node.id) }
                })
                return
              }
              if (preview.state !== 'preview') {
                replyFail(true, 'FLOW_BUILD_UNCONFIRMED', `graph preview state is ${preview.state}`)
                return
              }
              let committed: FlowGraphPreview
              try {
                committed = await commitFlowGraph(editor, preview)
              } catch (error) {
                const detail = error instanceof Error ? error.message : '外部建图提交失败'
                const applied = preview.nodes.some((node) => editor.getShape(node.id as TLShapeId))
                replyFail(
                  !applied,
                  applied ? 'FLOW_BUILD_COMMIT_FAILED' : 'FLOW_BUILD_COMMIT_REJECTED',
                  detail
                )
                return
              }
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                ok: true,
                graphVersion: graphVersionRef.current,
                result: {
                  buildId,
                  state: committed.state,
                  nodeIds: committed.nodes.map((node) => node.id)
                }
              })
              return
            }
            // ── F3 execute-nodes：受理回执立即返回；终态经任务报告通道异步回填 ──
            if (request.action === 'execute-nodes') {
              const replyFail = (code: string, detail?: string): void => {
                window.api.replyLocalAgentDesktop({
                  requestId: request.requestId,
                  projectId: project.id,
                  ok: false,
                  validated: true,
                  graphVersion: graphVersionRef.current,
                  errorCode: code,
                  ...(detail ? { errorDetail: detail.slice(0, 300) } : {})
                })
              }
              const taskId = request.taskId ?? ''
              const executeMode = request.mode ?? 'subgraph'
              const executeNodeIds = request.nodeIds ?? []
              if (!taskId || executeNodeIds.length === 0) {
                replyFail('INVALID_INPUT')
                return
              }
              if (useEngineStore.getState().phase !== 'idle') {
                replyFail('ENGINE_BUSY')
                return
              }
              if (graphVersionRef.current !== request.expectedGraphVersion) {
                replyFail(
                  'REVISION_CONFLICT',
                  `expected ${request.expectedGraphVersion}, current ${graphVersionRef.current}`
                )
                return
              }
              const executeGraph = deriveGraph(editor)
              const missing = executeNodeIds.filter(
                (id) => !executeGraph.nodes.some((candidate) => candidate.id === id)
              )
              if (missing.length > 0) {
                replyFail('NODE_NOT_FOUND', missing[0])
                return
              }
              const rerunPaid = workflowPaidReruns(executeGraph, executeNodeIds, executeMode)
              if (rerunPaid.length > 0 && !request.confirmPaidRerun) {
                replyFail('PAID_RERUN_CONFIRM_REQUIRED', `upstream=${rerunPaid.length}`)
                return
              }
              const task = registerDesktopTask(project.id, taskId)
              if (!task) {
                replyFail('TASK_ALREADY_RUNNING')
                return
              }
              window.api.reportLocalAgentTask({
                taskId,
                projectId: project.id,
                status: 'running'
              })
              const reportTerminal = (
                status: 'completed' | 'failed' | 'cancelled',
                error?: string
              ): void => {
                task.finish()
                window.api.reportLocalAgentTask({
                  taskId,
                  projectId: project.id,
                  status,
                  ...(error ? { error: error.slice(0, 500) } : {})
                })
              }
              void (async () => {
                try {
                  let outcome: 'completed' | 'failed' | 'cancelled'
                  let failureReason: string | undefined
                  let backgroundSaved = false
                  if (executeMode === 'single') {
                    const result = await runNodeManually(
                      editor,
                      project.id,
                      // 本 effect 依赖仅 [project.id]，闭包 providers 是注册时的旧值
                      // （gateway store 异步 load 完成后不会重注册）。执行时新鲜读取，
                      // 与 flow command 路径一致，避免组合内部模型节点拿到空目录。
                      useGatewayStore.getState().providers,
                      executeNodeIds[0] as TLShapeId,
                      undefined, undefined, undefined,
                      { inputs: request.inputs, confirmPaidRerun: request.confirmPaidRerun, abortSignal: task.signal,
                        onBackgroundGenerationCommitted: () => { backgroundSaved = true } }
                    )
                    if (result.status === 'done') outcome = 'completed'
                    else if (result.cancelled || task.signal.aborted) outcome = 'cancelled'
                    else {
                      outcome = 'failed'
                      failureReason = result.reason ?? '节点未执行'
                    }
                  } else {
                    const result = await runWorkflowForNodes(
                      editor,
                      project.id,
                      // 同上：执行时新鲜读取，避免闭包陈旧 providers。
                      useGatewayStore.getState().providers,
                      executeNodeIds as TLShapeId[],
                      { inputs: request.inputs, confirmPaidRerun: request.confirmPaidRerun, abortSignal: task.signal }
                    )
                    if (result === 'cancelled' || (result !== 'completed' && task.signal.aborted))
                      outcome = 'cancelled'
                    else if (result !== 'completed') {
                      outcome = 'failed'
                      failureReason = '子图执行失败'
                    } else outcome = 'completed'
                  }
                  task.committing()
                  // 终态前保存屏障：正式结果落盘后才报告 completed（保存失败如实报 failed）。
                  if (outcome === 'completed' && !backgroundSaved) {
                    try {
                      await ensureCanvasSaved(project.id)
                    } catch (saveError) {
                      outcome = 'failed'
                      failureReason = `结果保存未完成：${saveError instanceof Error ? saveError.message : '保存失败'}`
                    }
                  }
                  reportTerminal(outcome, failureReason)
                } catch (error) {
                  reportTerminal(task.signal.aborted ? 'cancelled' : 'failed', error instanceof Error ? error.message : '执行异常')
                }
              })()
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                ok: true,
                graphVersion: graphVersionRef.current
              })
              return
            }
            if (request.action === 'flush') {
              if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
              saveTimerRef.current = null
              await ensureCanvasSaved(project.id)
              if (editorRef.current !== editor || Date.now() >= request.expiresAt)
                throw new Error('CANVAS_CHANGED')
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId, projectId: project.id, ok: true,
                graphVersion: graphVersionRef.current
              })
              return
            }
            await ensureCanvasSaved(project.id)
            if (
              editorRef.current !== editor ||
              useEditorStore.getState().editor !== editor ||
              useAppStore.getState().currentProject?.id !== project.id
            )
              throw new Error('CANVAS_CHANGED')
            if (Date.now() >= request.expiresAt) throw new Error('REQUEST_EXPIRED')
            if (request.action === 'bind-skills') {
              const idle = (): boolean => useEngineStore.getState().phase === 'idle'
              const getTarget = (): NodeCardShape => {
                const node = editor.getShape<NodeCardShape>(request.nodeId as TLShapeId)
                if (
                  !node ||
                  node.type !== 'node-card' ||
                  node.props.nodeType !== 'chat' ||
                  !idle() ||
                  ['running', 'queued', 'pending'].includes(node.props.exec) ||
                  (node.meta?.nodeRun as { status?: string } | undefined)?.status === 'running'
                )
                  throw new Error('CHAT_NODE_UNAVAILABLE')
                return node
              }
              getTarget()
              if (!request.agent) throw new Error('SKILL_CONFIG_MISSING')
              const admission = await window.api.commitLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                graphVersion: graphVersionRef.current
              })
              if (
                !admission.ok ||
                Date.now() >= request.expiresAt ||
                useAppStore.getState().currentProject?.id !== project.id ||
                editorRef.current !== editor
              )
                throw new Error('SKILL_BIND_NOT_ADMITTED')
              const node = getTarget()
              const config = JSON.parse(node.props.config || '{}') as Record<string, unknown>
              editor.updateShape({
                id: node.id,
                type: 'node-card',
                props: {
                  config: JSON.stringify({ ...config, agent: request.agent })
                }
              })
              await ensureCanvasSaved()
              if (
                Date.now() >= request.expiresAt ||
                editorRef.current !== editor ||
                useAppStore.getState().currentProject?.id !== project.id
              )
                throw new Error('CANVAS_CHANGED')
            }
            if (request.action === 'rename') {
              const result = await window.api.commitLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                graphVersion: graphVersionRef.current
              })
              if (!result.ok || !result.meta) throw new Error('METADATA_NOT_COMMITTED')
              if (
                editorRef.current !== editor ||
                useEditorStore.getState().editor !== editor ||
                useAppStore.getState().currentProject?.id !== project.id
              )
                throw new Error('CANVAS_CHANGED')
              graphVersionRef.current = result.meta.graphVersion
              useAppStore.getState().openProject(result.meta)
            }
            // ── F2 撤销/重做：与 GUI 历史坞同一 editor 历史栈 ──
            // main 不维护历史副本（必然与 GUI 分叉），这里只执行并保存屏障后回真实版本。
            if (request.action === 'history') {
              const replyHistory = (ok: boolean, code?: string, detail?: string): void => {
                window.api.replyLocalAgentDesktop({
                  requestId: request.requestId,
                  projectId: project.id,
                  ok,
                  // 成功与失败都带上当前版本：客户端拿到它可以直接重试，不必解析 detail 文本。
                  graphVersion: graphVersionRef.current,
                  ...(ok
                    ? {}
                    : {
                        validated: true,
                        ...(code ? { errorCode: code } : {}),
                        ...(detail ? { errorDetail: detail.slice(0, 300) } : {})
                      })
                })
              }
              // 版本只作建议值：撤销/重做操作的是**编辑器自己的历史栈**，不会覆盖别人的内容，
              // 因此允许"期望版本低于当前"（保存屏障会推进版本，严格相等会让 Agent 永远追不上），
              // 只拒绝"期望版本超前"（那才是真正的状态错乱）。
              if ((request.expectedGraphVersion ?? 0) > graphVersionRef.current) {
                replyHistory(
                  false,
                  'REVISION_CONFLICT',
                  `expected ${request.expectedGraphVersion} is ahead of current ${graphVersionRef.current}`
                )
                return
              }
              if (request.direction !== 'undo' && request.direction !== 'redo') {
                replyHistory(false, 'INVALID_INPUT', 'direction')
                return
              }
              // 撤销/重做改变画布内容：先取消待执行保存，执行后立刻走保存屏障。
              if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
              saveTimerRef.current = null
              if (request.direction === 'undo') editor.undo()
              else editor.redo()
              await ensureCanvasSaved()
              replyHistory(true)
              return
            }
            // ── F2 关闭项目：先保存再回项目列表（与项目菜单"返回"同一动作）──
            if (request.action === 'close-project') {
              await leaveCanvas(project.id, async () => {
                const result = await window.api.closeProject()
                if (!result.ok || !result.data) throw new Error('PROJECT_CLOSE_FAILED')
                return () => useAppStore.getState().setHome()
              }, () => {
                if (Date.now() >= request.expiresAt) throw new Error('REQUEST_EXPIRED')
              })
              window.api.replyLocalAgentDesktop({
                requestId: request.requestId,
                projectId: project.id,
                ok: true,
                graphVersion: graphVersionRef.current
              })
              return
            }
            if (request.action !== 'bind-skills' && request.action !== 'rename')
              throw new Error('UNSUPPORTED_DESKTOP_ACTION')
            window.api.replyLocalAgentDesktop({
              requestId: request.requestId,
              projectId: project.id,
              ok: true,
              graphVersion: graphVersionRef.current
            })
          } catch {
            window.api.replyLocalAgentDesktop({
              requestId: request.requestId,
              projectId: project.id,
              ok: false
            })
          }
        })()
      }),
    [project.id]
  )

  const flushSave = (): void => {
    if (restoreFailedRef.current || !editorRef.current ||
        useSaveCoordinator.getState().deps?.projectId !== project.id) return
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    // T04：快照收集仍在本组件（需要 editorRef），保存事务与状态迁移全在协调器。
    void useSaveCoordinator.getState().flush()
  }

  useEffect(() => {
    // T04（F01）：关窗保存语义重写。此前冲突时剥离乐观锁无锁覆盖外部修改（静默
    // 抢占）；现在改为把本地最后视图写入恢复副本 project.json.local-recovery，
    // project.json 与 .bak 保持外部版本不动，下次打开由用户裁决。
    // beforeunload 阶段无法可靠弹出 UI，因此「告诉用户」的方式是：下次打开项目时
    // 检测恢复副本并弹出选择（见 openProject 后的 hasRecoveryCopy 流程）。
    const onBeforeUnload = (): void => {
      if (isCanvasRestoreCommitting(project.id) || restoreFailedRef.current || !editorRef.current || !saveSession.current.ready) return
      const disposition = saveSession.current.closeDisposition(editorRef.current)
      if (disposition === 'none') return
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
      const input = collectSaveInput()
      if (!input) return
      if (disposition === 'normal') {
        try {
          const res = window.api.saveProjectSync(input)
          if (res?.ok && res.data && Number.isSafeInteger(res.data.graphVersion) &&
              res.data.graphVersion > input.expectedGraphVersion) return
        } catch {
          // Preserve the unacknowledged view under a different filename.
        }
      }
      try {
        const copy = window.api.saveRecoveryCopySync(input)
        if (!copy?.ok || !copy.data) reportCanvasFailure(project.id, 'close-recovery-copy')
      } catch {
        reportCanvasFailure(project.id, 'close-recovery-copy')
      }
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id])

  // T04（F01）：保存状态机绑定。编辑序号与在途合并由协调器承载；
  // 本组件负责收集快照（collectSaveInput），顶栏不再展示保存状态。
  // 置于函数声明之后以满足 react-hooks 的声明序检查。
  useEffect(() => {
    useSaveCoordinator.getState().bind({
      projectId: project.id,
      ownsReadyEditor: (candidate) => editorRef.current === candidate && saveSession.current.ready && !restoreFailedRef.current,
      getGraphVersion: () => graphVersionRef.current,
      hasUncommittedDocument: () => saveSession.current.hasUncommittedDocument(editorRef.current),
      hasCommittedDocument: () => saveSession.current.hasCommittedDocument(editorRef.current),
      rebindComposite: async (editor, nodeId, next, hash, expectedVersion, recheckCompatibility): Promise<ProjectionOutcome> => {
        const sourceSaver = useSaveCoordinator.getState()
        let projection: RebindingProjection | undefined
        let explicitSaveFailure = false
        let projectionEpoch: number | undefined
        let ownsProjection: () => boolean = () => false
        let explicitOriginalAtFailure = false
        let callFailure: unknown
        try {
          const value = await useSaveCoordinator.getState().commitProjection(editor, expectedVersion, async stillOwns => {
            ownsProjection = stillOwns
            let receipt: { graphVersion: number } | undefined
            const outcome = await commitProjectedRebinding(editor, nodeId, next, hash, expectedVersion, {
              ownsCanvas: expected => stillOwns() && graphVersionRef.current === expected && useAppStore.getState().currentProject?.id === project.id,
              recheckCompatibility,
              persist: async candidate => {
                projection = candidate
                // The pending baseline is the LIVE original, not the projected snapshot.
                // Concurrent user changes remain visible and dirty while the disk write is in flight.
                projectionEpoch = editor.store.history.lastChangedEpoch
                saveSession.current.beginProjection(candidate.original)
                try {
                  const res = await window.api.saveProject({ id:project.id, tldrawSnapshot:candidate.snapshot,
                    graph:candidate.graph, expectedGraphVersion:expectedVersion })
                  if (!res.ok) {
                    explicitSaveFailure = res.error.code === 'SAVE_FAILED'
                    const diffs = projectionEpoch !== undefined ? editor.store.history.getDiffSince(projectionEpoch) : undefined
                    explicitOriginalAtFailure = explicitSaveFailure && ownsProjection() && Array.isArray(diffs) &&
                      diffs.every(diff => editor.store.filterChangesByScope(diff,'document') === null) &&
                      graphVersionRef.current === expectedVersion
                    throw Object.assign(new Error(res.error.message),{code:res.error.code})
                  }
                  if (!res.data || res.data.graphVersion !== expectedVersion + 1)
                    throw new Error('投影保存回执无效')
                  receipt = res.data
                  return receipt
                } catch (error) { callFailure = error; throw error }
              }
            })
            if (!receipt || !projection || !stillOwns() || useAppStore.getState().currentProject?.id !== project.id) {
              if (outcome.status === 'not-admitted')
                throw Object.assign(new Error('投影保存前画布已变化'),{code:'REVISION_CONFLICT'})
              throw callFailure ?? new Error('投影保存回执未核实')
            }
            graphVersionRef.current = receipt.graphVersion
            // A real editor update may create structurally identical new record
            // objects. Reuse their immutable identity only where equal to the
            // actual persisted candidate. Independent dirty records still differ.
            const live = editor.store.getStoreSnapshot('document').store
            const persisted = Object.fromEntries(Object.entries(projection.snapshot.store).map(([id,data]) => {
              const current = live[id as keyof typeof live]
              return [id, current && stableInputJson(current) === stableInputJson(data) ? current : data]
            }))
            saveSession.current.baseline = { store: persisted }
            saveSession.current.needsInitialization = false
            // Normal follow-up saves from the slot must see the committed baseline.
            saveSession.current.finishProjection(projection.original)
            return { result: outcome, graphVersion: receipt.graphVersion }
          })
          // If independent edits arrived while the projection saved, the ordinary
          // dirty follow-up must finish before we report a successful upgrade.
          if (value.status === 'completed') {
            await ensureCanvasSaved(project.id)
            const current = editor.getShape<NodeCardShape>(nodeId)
            if (editorRef.current !== editor || useAppStore.getState().currentProject?.id !== project.id ||
                current?.props.config !== JSON.stringify({ capabilityId:next.capabilityId,version:next.version,contentHash:hash }))
              return { status:'unknown', reason:'superseded' }
          }
          return value
        } catch (error) {
          const observedSaver = useSaveCoordinator.getState()
          const sameOwner = observedSaver.deps === sourceSaver.deps && observedSaver.generation === sourceSaver.generation &&
            !observedSaver.inFlight && editorRef.current === editor && !restoreFailedRef.current &&
            useAppStore.getState().currentProject?.id === project.id && graphVersionRef.current === expectedVersion
          const diffs = sameOwner && projectionEpoch !== undefined ? editor.store.history.getDiffSince(projectionEpoch) : undefined
          const noConcurrentDocument = Array.isArray(diffs) && diffs.every(diff => editor.store.filterChangesByScope(diff,'document') === null)
          const stillOriginal = projection && explicitOriginalAtFailure && noConcurrentDocument && sameOwner &&
            stableInputJson(editor.store.getStoreSnapshot('document').store) === stableInputJson(projection.original.store)
          if (explicitSaveFailure && stillOriginal) return { status:'live-original-storage-failure' }
          if (!projection && (error as { code?:string }).code === 'REVISION_CONFLICT') return { status:'not-admitted', reason:'stale' }
          return { status:'unknown', reason:'reply-lost' }
        } finally {
          // Only the same owner may clear its pending reservation, never the
          // newer project/ordinary save's pending baseline.
          if (projection) saveSession.current.finishProjection(projection.original)
        }
      },
      save: async () => {
        const input = collectSaveInput()
        const editor = editorRef.current
        if (!input || !editor) throw new Error('画布不可用，未保存')
        const snapshot = input.tldrawSnapshot as StoreSnapshotLike
        const { deps, generation } = useSaveCoordinator.getState()
        saveSession.current.pending = snapshot
        try {
          const res = await window.api.saveProject(input)
          if (!res.ok) throw Object.assign(new Error(res.error.message), { code: res.error.code })
          if (!res.data || !Number.isSafeInteger(res.data.graphVersion) ||
              res.data.graphVersion <= input.expectedGraphVersion) throw new Error('未收到有效的项目保存回执')
          const current = useSaveCoordinator.getState()
          if (editorRef.current !== editor || current.deps !== deps || current.generation !== generation ||
              input.expectedGraphVersion !== graphVersionRef.current)
            throw new Error('画布已切换，原保存未确认')
          graphVersionRef.current = res.data.graphVersion
          saveSession.current.baseline = snapshot
          saveSession.current.needsInitialization = false
          return { graphVersion: res.data.graphVersion }
        } finally {
          if (saveSession.current.pending === snapshot) saveSession.current.pending = undefined
        }
      },
      onConflict: () => {
        void reloadFromDisk()
      },
      onFailure: (err) => reportSaveFailure(err?.message ?? '未知原因'),
      onSuccess: () => {
        saveSession.current.resetWarning()
      }
    })
    const bound = useSaveCoordinator.getState().deps
    useSaveCoordinator.getState().reset(project.graphVersion)
    if (restoreFailedRef.current) useSaveCoordinator.getState().setPaused(true)
    return () => {
      ++saveSession.current.reloadId
      if (useSaveCoordinator.getState().deps === bound)
        useSaveCoordinator.setState({ deps: null, inFlight: false })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id])

  useEffect(() => bindCanvasHistorySession({
    projectId:project.id,
    getEditor:() => editorRef.current,
    graphVersion:() => graphVersionRef.current,
    isQuarantined:() => restoreQuarantinedRef.current === project.id,
    collect:() => {
      const editor = editorRef.current
      if (!editor || restoreFailedRef.current || !saveSession.current.ready)
        throw new Error('画布尚未完成恢复')
      return {snapshot:editor.store.getStoreSnapshot('document'),graph:deriveGraph(editor)}
    },
    adopt:(doc,version) => {
      const editor = editorRef.current
      if (!editor) throw new Error('画布已切换')
      ++saveSession.current.reloadId
      const view = editor.getCamera()
      const before = editor.store.getStoreSnapshot('document')
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
      invalidateNodeLifetimes(editor)
      let result: {snapshot: StoreSnapshotLike}
      try {
        editor.store.loadStoreSnapshot(doc.snapshot as Parameters<typeof editor.store.loadStoreSnapshot>[0])
        const actual = {snapshot:editor.store.getStoreSnapshot('document'),graph:deriveGraph(editor)}
        if (canvasHistoryKey(actual) !== canvasHistoryKey(doc)) throw new Error('恢复后画布与目标版本不一致')
        result = actual
      } catch (error) {
        editor.store.loadStoreSnapshot(before)
        throw error
      }
      editor.setCamera(view)
      editor.selectNone()
      graphVersionRef.current = version
      saveSession.current.baseline = result.snapshot
      saveSession.current.pending = undefined
      saveSession.current.needsInitialization = false
      useSaveCoordinator.getState().reset(version)
    },
    quarantine: (retainDraft) => {
      const input = retainDraft ? collectSaveInput() : null
      restoreFailedRef.current = true
      restoreQuarantinedRef.current = project.id
      ++saveSession.current.reloadId
      if (input) {
        try {
          const copy = window.api.saveRecoveryCopySync(input)
          if (!copy?.ok || !copy.data) reportCanvasFailure(project.id, 'close-recovery-copy')
        } catch { reportCanvasFailure(project.id, 'close-recovery-copy') }
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [project.id])

  // 外部写入主动通知：Agent/CLI/MCP 修改 project.json 后，主进程 fs.watch 推送
  // externalChange 事件。有未保存的本地修改时先 flushSave（冲突走 REVISION_CONFLICT
  // 重载），否则直接重载最新数据。
  useEffect(() => {
    const loading = new Set<number>()
    const reloadVersion = (version: number): void => {
      if (loading.has(version) || isCanvasRestoreCommitting(project.id) || restoreQuarantinedRef.current === project.id) return
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
      loading.add(version)
      void reloadFromDisk().finally(() => loading.delete(version))
    }
    const unsubscribe = window.api.onExternalProjectChange((payload) => {
      if (payload.projectId === project.id) reloadVersion(payload.graphVersion)
    })
    const observe = (version: number): void => {
      if (editorInstance && version > graphVersionRef.current) reloadVersion(version)
    }
    const stop = observeBackgroundGenerationSaves(project.id, observe)
    observe(latestBackgroundGenerationVersion(project.id))
    return () => { unsubscribe(); stop() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, editorInstance])

  // 双击必须等第二次点击完成，避免单击后拖动被提前当成双击。
  // tldraw 的指针捕获会重定向事件目标，用实际坐标恢复节点内命中区域。
  // 节点使用自己的编辑器，空白画布不通过双击创建独立文本框。
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const dispatchEditText = (textBody: HTMLElement, event: MouseEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      textBody.dispatchEvent(new CustomEvent('canvas:edit-text-node'))
    }
    const dispatchEditNodeTitle = (title: HTMLElement, event: MouseEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      title.dispatchEvent(new CustomEvent('canvas:edit-node-title'))
    }
    const dispatchNodeDoubleClick = (body: HTMLElement, event: MouseEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      // 转发给节点自己的双击处理器；非可信的转发事件不再次桥接。
      body.dispatchEvent(
        new MouseEvent('dblclick', {
          bubbles: true,
          cancelable: true,
          detail: 2,
          clientX: event.clientX,
          clientY: event.clientY
        })
      )
    }
    const onNodeDoubleClick = (event: MouseEvent): void => {
      const target = document.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null
      if (!target) return
      const header = target.closest('.node-header')
      const nodeTitle = target.closest<HTMLElement>('[data-node-interactive="node-title"]') ??
        (header && !target.closest('button, a, input, select, textarea, [role="button"], [tabindex="0"]')
          ? header.querySelector<HTMLElement>('.node-title.editable')
          : null)
      if (nodeTitle) {
        if (nodeTitle.getAttribute('contenteditable') !== 'true') dispatchEditNodeTitle(nodeTitle, event)
        return
      }
      const field = nodeTextField(target)
      const fieldShapeId = field?.closest<HTMLElement>('.node-card-wrap')?.dataset.nodeId
      if (field && fieldShapeId) {
        if (document.activeElement !== field) {
          const editor = editorRef.current
          editor?.cancel()
          field.dataset.nodeInlineEditing = 'true'
          editor?.setEditingShape(fieldShapeId as TLShapeId)
          field.focus()
        }
        return
      }
      const jsonBody = target.closest<HTMLElement>(
        '[data-node-interactive="json-content"], [data-node-interactive="double-click-content"]'
      )
      const jsonControl = target.closest('button, input, textarea, select, [role="combobox"]')
      if (
        jsonBody &&
        (!jsonControl || (jsonControl === jsonBody && jsonBody.dataset.nodePointer === 'surface'))
      ) {
        dispatchNodeDoubleClick(jsonBody, event)
        return
      }
      const websiteBody = target.closest<HTMLElement>(
        '[data-node-interactive="website-empty"], [data-node-interactive="website-link"]'
      )
      if (websiteBody) {
        dispatchNodeDoubleClick(websiteBody, event)
        return
      }
      const chatCard = target.closest<HTMLElement>('.node-card[data-node-type="chat"]')
      if (chatCard) {
        // 完成双击后再打开聊天，单击和拖动继续由画布处理。
        const nestedControl = target.closest<HTMLElement>(
          'button, input, textarea, select, a, [contenteditable="true"]'
        )
        if (nestedControl && chatCard.contains(nestedControl)) return
        const shapeId = chatCard.closest<HTMLElement>('.node-card-wrap')?.dataset.nodeId
        if (shapeId) {
          const panel = useNodePanelStore.getState()
          if (panel.kind !== 'chat' || panel.shapeId !== shapeId) {
            panel.open('chat', shapeId as TLShapeId, 'settings')
          }
        }
        return
      }
      const mediaBody = target.closest<HTMLElement>('[data-node-interactive="media-preview"]')
      if (mediaBody) {
        // 卡片内的“设为当前 / 删除 / 文件操作”等按钮维持自己的双击语义，不把它们
        // 当成媒体预览热区；只有图片本体或结果卡空白区走下面的预览桥接。
        const nestedControl = target.closest<HTMLElement>(
          'button, input, textarea, select, a, [contenteditable="true"]'
        )
        if (
          nestedControl &&
          mediaBody.contains(nestedControl) &&
          nestedControl.dataset.nodePointer !== 'surface'
        )
          return
        dispatchNodeDoubleClick(mediaBody, event)
        return
      }
      // 循环体模板卡：双击=展开/收起（正文下方的提示文案承诺的行为），
      // 不能落进 text-content 兜底（模板卡没有文本编辑监听，双击会静默失效）。
      const templateBody = target.closest<HTMLElement>('.iteration-template-body')
      if (templateBody && !target.closest('button')) {
        dispatchNodeDoubleClick(templateBody, event)
        return
      }
      const textBody = target.closest<HTMLElement>('[data-node-interactive="text-content"]')
      if (textBody) dispatchEditText(textBody, event)
    }
    const onDblClickCapture = (event: MouseEvent): void => {
      if (!event.isTrusted) return
      // This is a canvas pointer-capture bridge, not a handler for the overlaid stage controls.
      if (event.target instanceof Element && event.target.closest('.flow-stage-pill')) return
      onNodeDoubleClick(event)
      event.preventDefault()
      event.stopPropagation()
    }
    el.addEventListener('dblclick', onDblClickCapture, { capture: true })
    return () => {
      el.removeEventListener('dblclick', onDblClickCapture, { capture: true })
    }
  }, [])

  // 禁用 tldraw 的绘制类快捷键；输入控件和常用组合键不受影响。
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const blockedTools = new Set(['a', 'd', 'e', 'g', 'h', 'i', 'k', 'l', 'n', 'r', 't'])
    const onKeyDownCapture = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement
      const typing =
        target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable
      if (typing || event.ctrlKey || event.metaKey || event.altKey) return
      if (!blockedTools.has(event.key.toLowerCase())) return
      event.preventDefault()
      event.stopPropagation()
      editorRef.current?.setCurrentTool('select')
    }
    el.addEventListener('keydown', onKeyDownCapture, { capture: true })
    return () => el.removeEventListener('keydown', onKeyDownCapture, { capture: true })
  }, [])

  // 把选中的 node-card 写入节点剪贴板（保留相对整体左上角的偏移，粘贴时恢复布局）
  const copySelectionToClipboard = useCallback((editor: Editor): number => {
    const clipboard = copyNodes(editor, editor.getSelectedShapeIds())
    if (!clipboard) return 0
    setCanvasClipboard(project.id, clipboard)
    setClipboardCount(clipboard.items.length)
    return clipboard.items.length
  }, [project.id])

  // 全局快捷键（window 捕获阶段，先于 tldraw 容器自身的快捷键管线）：
  // Delete 删除选中节点/分组/连线，Ctrl+C/V 复制粘贴节点，Ctrl+D 原地复制。
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const editor = editorRef.current
      if (!editor) return
      // 全屏节点流编辑页（节点流编辑/新建）打开时，主画布不接管键盘：
      // 它这个监听在 window 捕获阶段，会先把 Delete/Backspace 吞掉，
      // 导致编辑页里选中的节点永远删不掉（2026-11-24 用户实测）。
      // 模态弹窗也可能在画布外的 portal 中；即使画布保留选区也不能改动底层节点。
      if (e.defaultPrevented || e.isComposing) return
      if (document.querySelector('[aria-modal="true"]')) {
        // tldraw 还在 body 注册了另一套快捷键，仅 return 仍会复制或删除底层选区。
        // 输入框保留原生编辑和组件按键；Esc、Tab、Enter 等仍由最上层弹窗处理。
        const target = e.target
        const editing = target instanceof HTMLElement &&
          (target.matches('input, textarea, select') || target.isContentEditable)
        const command = (e.ctrlKey || e.metaKey) && /^[acdkvxyz]$/i.test(e.key)
        if (!editing && (command || e.key === 'Delete' || e.key === 'Backspace')) {
          e.preventDefault()
          e.stopPropagation()
        }
        return
      }
      if (document.querySelector('.composite-canvas-overlay')) return
      // 正在编辑文本（节点内文本/标题、顶栏项目名、各类输入框）时不拦截，
      // 避免把画布快捷键误注入到用户的输入上下文
      const active = document.activeElement
      const typing =
        !!editor.getEditingShape() ||
        (active instanceof HTMLElement &&
          (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable))
      if (typing) return
      // 焦点落在交互控件（按钮/下拉/弹层选项/对话框）上时，删除键属于该控件的
      // 上下文：必须在窗口捕获阶段吞掉 Delete/Backspace。仅本处理器提前 return
      // 不够——事件会继续传播到 tldraw 容器级处理，借「有选中形状」把选中节点
      // 删掉（R-47 实测：AppSelect 触发器、运行按钮、Radix portal 选项均误删）。
      const controlFocus =
        active instanceof HTMLElement &&
        active.closest('button, select, [role="listbox"], [role="option"], [role="dialog"]') !==
          null
      if (controlFocus && (e.key === 'Delete' || e.key === 'Backspace')) {
        e.preventDefault()
        e.stopPropagation()
        return
      }
      // 焦点不在画布且画布上无选中时不接管，避免误伤侧栏/顶栏的快捷键语义
      const container = editor.getContainer()
      const inCanvas =
        container === active ||
        (container !== null && container.contains(active)) ||
        editor.getSelectedShapeIds().length > 0
      const mod = e.ctrlKey || e.metaKey
      // 例外：粘贴剪贴板图片不要求画布有焦点。用户常从别的窗口复制图片后直接按 Ctrl+V，
      // 此时焦点在页面根节点上，原生 paste 事件到不了画布。弹窗内不触发，避免贴到被遮挡的画布。
      const pasteImageShortcut =
        mod &&
        !e.shiftKey &&
        (e.key === 'v' || e.key === 'V') &&
        !(active instanceof HTMLElement && active.closest('[role="dialog"]'))
      const key = e.key.toLowerCase()
      const historyFocus = active instanceof HTMLElement && active.closest('.undo-redo-group')
      if ((inCanvas || historyFocus) && mod && !e.altKey &&
          (key === 'z' || (key === 'y' && !e.shiftKey))) {
        e.preventDefault()
        e.stopPropagation()
        if (editor.getIsReadonly()) return
        if (key === 'y' || e.shiftKey) editor.redo()
        else editor.undo()
        return
      }
      if (!inCanvas && !pasteImageShortcut) return
      if (e.key === 'Delete' || e.key === 'Backspace') {
        // 专用连线选中态优先于画布历史选区：点选一条线后，Delete 必须只断开该线。
        const selectedDataEdge = useEdgeSelectionStore.getState().selectedEdgeId
        if (selectedDataEdge && editor.getShape(selectedDataEdge as TLShapeId)?.type === 'arrow') {
          e.preventDefault()
          e.stopPropagation()
          markUndoPoint(editor, 'delete-connections')
          editor.deleteShapes([selectedDataEdge as TLShapeId])
          useEdgeSelectionStore.getState().clear()
          toast('已断开 1 条连线')
          return
        }
        // 轨道线已明确选中片段时，让其 window 捕获处理器接手。不能先删除整个节点。
        // DOM 标志只在本画布单选该卡且片段仍存在时挂载；框选及卡头点击仍是画布操作。
        if (editor.getContainer().querySelector('[data-timeline-selected="true"]')) return
        const selectedShapes = editor.getSelectedShapes()
        const selectedBackdrop = selectedShapes.length === 1 && selectedShapes[0].type === 'backdrop'
          ? selectedShapes[0]
          : undefined
        if (selectedBackdrop) {
          e.preventDefault()
          e.stopPropagation()
          applyBackdropAction(editor, { action: 'backdrop.delete', backdropId: selectedBackdrop.id })
          return
        }
        // 节点/分组批量删除会一起回收关联线。
        const selected = selectedShapes
          .filter((shape) => shape.type === 'node-card' || shape.type === 'group')
          .map((shape) => shape.id)
        if (selected.length > 0) {
          e.preventDefault()
          e.stopPropagation()
          const selectedIds = new Set(selected)
          // tldraw 删除节点时 binding 的回收时机晚于 afterDelete；在同一事务中
          // 显式删除所有两端绑定到所选节点的 carrier arrow，保证一次 Delete 不会
          // 留下可见但不可用的业务线。
          const linkedArrows = editor
            .getCurrentPageShapes()
            .filter((shape) => {
              if (shape.type !== 'arrow') return false
              return editor
                .getBindingsFromShape(shape.id, 'arrow')
                .some((binding) => selectedIds.has(binding.toId))
            })
            .map((shape) => shape.id)
          markUndoPoint(editor, 'delete-nodes')
          editor.run(() => editor.deleteShapes([...selected, ...linkedArrows]))
          useEdgeSelectionStore.getState().clear()
          toast(`已删除 ${selected.length} 项及 ${linkedArrows.length} 条关联连线`)
          return
        }
        // 兼容历史上曾被 tldraw 默认工具选中的箭头。
        const arrows = editor
          .getSelectedShapes()
          .filter((shape) => shape.type === 'arrow')
          .map((shape) => shape.id)
        if (arrows.length > 0) {
          e.preventDefault()
          e.stopPropagation()
          markUndoPoint(editor, 'delete-connections')
          editor.deleteShapes(arrows)
          toast(`已断开 ${arrows.length} 条连线`)
          return
        }
      }
      if (mod && !e.shiftKey && (e.key === 'c' || e.key === 'C')) {
        const selection = window.getSelection()
        const selectedText = selection?.anchorNode
        const target = selectedText instanceof Element ? selectedText : selectedText?.parentElement
        if (selection && !selection.isCollapsed && target && nodeSelectableText(target)) {
          // Keep the browser's native copy while bypassing both canvas shortcut handlers.
          e.stopPropagation()
          return
        }
        const n = copySelectionToClipboard(editor)
        if (n > 0) {
          e.preventDefault()
          e.stopPropagation()
          toast(`已复制 ${n} 个节点，可在空白处粘贴`)
        }
        return
      }
      if (mod && !e.shiftKey && (e.key === 'v' || e.key === 'V')) {
        const clipboard = canvasClipboard?.nodes
        // 焦点不在画布容器内时（例如刚点过顶栏或空白界面），原生 paste 事件到不了画布；
        // 这里直接读系统剪贴板，把图片贴到视口中心。
        if (
          !clipboard &&
          !(wrapRef.current && wrapRef.current.contains(document.activeElement))
        ) {
          e.preventDefault()
          const center = editor.pageToScreen(editor.getViewportPageBounds().center)
          void pasteAtRef.current?.(center.x, center.y)
          return
        }
        if (clipboard) {
          e.preventDefault()
          e.stopPropagation()
          // 粘贴到视口中心：先把锚点从整体左上角回退半个整体尺寸，实现整体居中
          const center = editor.getViewportPageBounds().center
          const point = editor.pageToScreen({
            x: center.x - clipboard.width / 2,
            y: center.y - clipboard.height / 2
          })
          void pasteAtRef.current?.(point.x, point.y)
        }
        return
      }
      if (mod && (e.key === 'd' || e.key === 'D')) {
        const sel = editor.getSelectedShapeIds().filter((id) => {
          const s = editor.getShape(id)
          return s?.type === 'node-card'
        })
        if (sel.length === 0) return
        e.preventDefault()
        e.stopPropagation()
        duplicateNodes(editor, sel)
      }
    }
    // 捕获阶段监听：在 tldraw 容器处理之前接管 Delete / Ctrl+C / Ctrl+V 等键位语义
    window.addEventListener('keydown', onKey, { capture: true })
    return () => window.removeEventListener('keydown', onKey, { capture: true })
  }, [copySelectionToClipboard])

  // 消费「拉线到空白」的待连线；返回是否成功建线（失败也要打撤销分段点）。
  // out 方向：新建节点作为目标，pending 指向其目标输入；
  // in 方向：新建节点作为上游，pending 指向已存在的输入，新节点需解析源输出。
  const connectPendingTo = (
    editor: Editor,
    targetId: TLShapeId,
    preferredPortId?: string
  ): boolean => {
    const pending = pendingConnectRef.current
    pendingConnectRef.current = null
    if (!pending) return false
    const error =
      pending.direction === 'in'
        ? tryConnectFromInput(editor, pending, targetId, undefined, preferredPortId)
        : tryConnect(editor, pending, targetId, undefined, preferredPortId)
    if (error) {
      toast(`未连线：${error}`)
      return false
    }
    const pendingBatchCount = pending.memberIds?.length ?? 0
    if (pendingBatchCount > 1) {
      toast(`已批量连接 ${pendingBatchCount} 个节点`)
    }
    return true
  }

  /**
   * 左侧节点工具栏连续点击时，所有节点的默认落点相同会导致卡片、端口和
   * 顶部操作区完全重叠。保留用户指定的落点；只有检测到重叠时，才按最近
   * 的网格候选点寻找空位。正在从端口拉线创建目标节点时不做避让，确保目标
   * 节点仍然落在用户松开鼠标的位置。
   *
   * 避让网格只在卡片之间避让；顶栏悬浮在画布上方，若候选点落在顶栏之下，
   * 卡片标题行（运行/说明按钮）会被顶栏截获命中而不可点。因此每个候选点都
   * 先在屏幕空间做顶栏净空归一，再做卡片重叠判断。
   */
  const findNodePlacement = (
    editor: Editor,
    point: { x: number; y: number },
    size: { w: number; h: number },
    connectionDirection?: 'in' | 'out',
    sourceBounds?: { x: number; y: number; maxX: number; maxY: number }
  ): { x: number; y: number } => {
    const minScreenY = topbarSafeScreenY(editor)
    // 反拉时不能把左侧候选点全部夹到同一个 x，否则上游会被挤到画面下方。
    // 建线后由相机把两张卡一起带回可操作区。
    const minScreenX = connectionDirection === 'in' ? -Infinity : paletteSafeScreenX(editor)
    const existing = editor
      .getCurrentPageShapes()
      .filter((shape): shape is NodeCardShape => shape.type === 'node-card')
      .map((shape) => editor.getShapePageBounds(shape.id))
      .filter((bounds): bounds is NonNullable<typeof bounds> => Boolean(bounds))
    const normalize = (candidate: { x: number; y: number }): { x: number; y: number } => {
      const zoom = editor.getCamera().z || 1
      const screen = editor.pageToScreen(candidate)
      return {
        x: screen.x >= minScreenX ? candidate.x : candidate.x + (minScreenX - screen.x) / zoom,
        y: screen.y >= minScreenY ? candidate.y : candidate.y + (minScreenY - screen.y) / zoom
      }
    }
    // 节点卡片顶部有向上伸出 34px 的悬浮标题栏，垂直重叠判断必须计入标题高度和边距。
    const HEADER_OVERHANG = 38
    const overlaps = (x: number, y: number): boolean =>
      existing.some(
        (bounds) =>
          x < bounds.maxX + 32 &&
          x + size.w > bounds.x - 32 &&
          y - HEADER_OVERHANG < bounds.maxY + 32 &&
          y + size.h > bounds.y - HEADER_OVERHANG - 32
      )

    let startX = point.x - size.w / 2
    const startY = point.y - size.h / 2

    if (sourceBounds && connectionDirection === 'out') {
      // 从输出端口拉线：放置在源节点右侧，保持至少 64px 间距，杜绝遮挡源卡片
      startX = Math.max(startX, sourceBounds.maxX + 64)
    } else if (sourceBounds && connectionDirection === 'in') {
      // 从输入端口拉线：放置在源节点左侧，保持至少 64px 间距，杜绝遮挡源卡片
      startX = Math.min(startX, sourceBounds.x - size.w - 64)
    }

    const origin = normalize({ x: startX, y: startY })
    if (!overlaps(origin.x, origin.y)) return origin

    const stepX = size.w + 48
    const stepY = size.h + 48
    const offsets: Array<[number, number]> = []

    if (connectionDirection === 'out') {
      // 向后延伸优先往右及上下寻找空位，禁止跳回源节点重合区
      for (let dx = 0; dx <= 6; dx += 1) {
        for (let dy = 0; dy <= 6; dy += 1) {
          if (dx === 0 && dy === 0) continue
          offsets.push([dx, dy])
          if (dy > 0) offsets.push([dx, -dy])
        }
      }
    } else if (connectionDirection === 'in') {
      // 向前延伸优先往左及上下寻找空位，禁止跳向源节点重合区
      for (let dx = 0; dx >= -6; dx -= 1) {
        for (let dy = 0; dy <= 6; dy += 1) {
          if (dx === 0 && dy === 0) continue
          offsets.push([dx, dy])
          if (dy > 0) offsets.push([dx, -dy])
        }
      }
    } else {
      // 逐圈枚举网格，避免固定候选数量在连续添加 20+ 个节点时再次回退到重叠位置。
      for (let radius = 1; radius <= 8; radius += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          for (let dy = -radius; dy <= radius; dy += 1) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) === radius) offsets.push([dx, dy])
          }
        }
      }
    }

    for (const [dx, dy] of offsets) {
      const candidate = normalize({ x: origin.x + dx * stepX, y: origin.y + dy * stepY })
      if (!overlaps(candidate.x, candidate.y)) return candidate
    }
    // 极端情况下所有候选都被占用，也要保持可读的网格间距，不能退化成 24px 级联。
    const fallbackColumns = 8
    const fallbackCol = existing.length % fallbackColumns
    const fallbackRow = Math.floor(existing.length / fallbackColumns)
    return normalize({
      x: origin.x + (fallbackCol - Math.floor(fallbackColumns / 2)) * stepX,
      y: origin.y + (fallbackRow + 1) * stepY
    })
  }

  const createNodeAt = (
    type: NodeTypeId,
    screenX: number,
    screenY: number,
    preferredTargetPortId?: string,
    exactCentered?: boolean
  ): void => {
    const editor = editorRef.current
    if (!editor) {
      // tldraw 尚未挂载：排队等 handleMount 补建，而不是静默丢弃
      pendingCreationRef.current.push({ type, screenX, screenY, preferredTargetPortId })
      return
    }
    const spec = getNodeType(type)
    if (!spec) return
    const point = editor.screenToPage({ x: screenX, y: screenY })
    const pending = pendingConnectRef.current
    const sourceBounds = pending ? editor.getShapePageBounds(pending.shapeId) : undefined
    const placement = exactCentered
      ? { x: point.x - spec.defaultSize.w / 2, y: point.y - spec.defaultSize.h / 2 }
      : findNodePlacement(
          editor,
          point,
          spec.defaultSize,
          pending?.direction,
          sourceBounds ?? undefined
        )
    const id = createShapeId()
    editor.createShape({
      id,
      type: 'node-card',
      x: placement.x,
      y: placement.y,
      props: {
        nodeType: type,
        title: spec.label,
        w: spec.defaultSize.w,
        h: spec.defaultSize.h,
        ...(spec.initialConfig
          ? {
              config: flowInitialConfig(
                type,
                spec.initialConfig,
                useGatewayStore.getState().modelBindings
              )
            }
          : {}),
        // 生图节点沿用上次选择的供应商/模型（用户裁决 2026-11-16）。
        ...(type === 'image-gen'
          ? { config: imageGenInitialConfig(useGatewayStore.getState().providers) ?? '' }
          : {})
      } satisfies Partial<NodeCardProps>
    })
    // 有待连线且成功建线时由 createEdge 统一打点（节点+连线并为一步）；
    // 建线失败（类型不兼容等）或无待连线时，节点创建独立成步
    const connected = connectPendingTo(editor, id, preferredTargetPortId)
    if (!connected) markUndoPoint(editor, 'create-node')
    if (!exactCentered) revealInsertedNodes(editor, connected && pending ? [pending.shapeId, id] : [id])
  }

  const createMediaNodes = (assets: MediaAsset[], screenX: number, screenY: number): void => {
    const editor = editorRef.current
    if (!editor) return
    let firstId: TLShapeId | null = null
    assets.forEach((asset, i) => {
      // 文本类文件（txt/md/json）：内容直接填进文本节点，可编辑
      const isTextFile = asset.kind === 'file'
      const nodeType = isTextFile ? 'text' : assetNodeTypeFor(asset.kind)
      const spec = getNodeType(nodeType)
      if (!spec) return
      const point = editor.screenToPage({ x: screenX + i * 24, y: screenY + i * 24 })
      // 与调色板/右键菜单建节点一致地走避让网格：反复导入时不再堆叠在同一坐标
      const placement = findNodePlacement(editor, point, spec.defaultSize)
      const id = createShapeId()
      if (!firstId) firstId = id
      editor.createShape({
        id,
        type: 'node-card',
        x: placement.x,
        y: placement.y,
        props: {
          nodeType,
          title: asset.name ?? spec.label,
          text: asset.textContent ?? '',
          w: spec.defaultSize.w,
          h: spec.defaultSize.h,
          mediaId: asset.id,
          mediaPath: asset.path,
          mediaMime: asset.mime
        } satisfies Partial<NodeCardProps>
      })
    })
    // 建线成功时由 createEdge 打点（导入+连线并为一步）；失败/无待连线时导入独立成步
    const connected = firstId ? connectPendingTo(editor, firstId) : false
    if (!connected) {
      pendingConnectRef.current = null
      markUndoPoint(editor, 'import-media')
    }
  }

  // 剧本 → 分镜工作流模板（路线图 R3）
  // 一键搭建「文本 → AI处理 → 分镜板」三条节点并预连线：
  //   文本.out-text → AI处理.in-text（剧本文本喂给 AI）
  //   AI处理.out-json → 分镜板.in-json（AI 产出 storyboard.shots，交给分镜板编辑）
  // AI 处理节点预置 json/storyboard.shots@1 输出模式，用户填入剧本即可一键生成分镜。
  const createStoryboardTemplate = (screenX: number, screenY: number): void => {
    const editor = editorRef.current
    if (!editor) return
    const center = editor.screenToPage({ x: screenX, y: screenY })
    const cfg: AiProcessConfig = {
      modelKey: '',
      system:
        '你是一位专业的影视分镜导演。请将剧本文本拆解为分镜 JSON 数组。每个元素必须严格包含 scene（画面描述）、dialogue（台词）、sound（音效）、duration（时长）字段。只输出 JSON 数组，不要添加 Markdown。',
      mode: 'json',
      jsonSchema: { id: 'storyboard.shots', version: 1 },
      temperature: 0.7,
      maxTokens: 4096,
      retry: { maxRetries: 0, backoffMs: 2000 }
    }
    const pick = (type: NodeTypeId): { id: TLShapeId; w: number; h: number } => {
      const spec = getNodeType(type)!
      const id = createShapeId()
      return { id, w: spec.defaultSize.w, h: spec.defaultSize.h }
    }
    const textNode = pick('text')
    const aiNode = pick('ai-process')
    const boardNode = pick('storyboard')
    // 两个端口的命中盒之间仍留一段可见、可点的连线。
    const gap = Math.max(textNode.w, aiNode.w, boardNode.w) + 2 * (NODE_PORT_OUTSET + NODE_PORT_SIZE)

    markUndoPoint(editor, 'before-template-storyboard')
    editor.run(() => {
      editor.createShape({
        id: textNode.id,
        type: 'node-card',
        x: center.x - textNode.w / 2 - gap,
        y: center.y - textNode.h / 2,
        props: {
          nodeType: 'text',
          title: '剧本',
          w: textNode.w,
          h: textNode.h
        } satisfies Partial<NodeCardProps>
      })
      editor.createShape({
        id: aiNode.id,
        type: 'node-card',
        x: center.x - aiNode.w / 2,
        y: center.y - aiNode.h / 2,
        props: {
          nodeType: 'ai-process',
          title: 'AI 拆解',
          config: JSON.stringify(cfg),
          w: aiNode.w,
          h: aiNode.h
        } satisfies Partial<NodeCardProps>
      })
      editor.createShape({
        id: boardNode.id,
        type: 'node-card',
        x: center.x - boardNode.w / 2 + gap,
        y: center.y - boardNode.h / 2,
        props: {
          nodeType: 'storyboard',
          title: '分镜板',
          w: boardNode.w,
          h: boardNode.h
        } satisfies Partial<NodeCardProps>
      })
      // 两条预连线归本次模板插入所有；普通拖线仍由 createEdge 独立分段。
      createEdge(
        editor,
        { shapeId: textNode.id, portId: 'out-text' },
        { shapeId: aiNode.id, portId: 'in-text' },
        false
      )
      createEdge(
        editor,
        { shapeId: aiNode.id, portId: 'out-json' },
        { shapeId: boardNode.id, portId: 'in-json' },
        false
      )
    })
    markUndoPoint(editor, 'template-storyboard')
    revealInsertedNodes(editor, [textNode.id, aiNode.id, boardNode.id])
  }

  const reportImport = (imported: number, errors: { path: string; reason: string }[]): void => {
    if (errors.length === 0) return
    const first = errors[0]
    const extra = !imported && errors.length > 1 ? ` 等 ${errors.length} 个文件` : ''
    const status = imported ? `已导入 ${imported} 个文件，${errors.length} 个失败` : '导入失败'
    toast(`${status}：${first.path.split(/[\\/]/).pop()}（${first.reason}）${extra}`)
  }

  const handleUpload = async (screenX: number, screenY: number): Promise<void> => {
    let res: Awaited<ReturnType<typeof window.api.pickMedia>>
    try {
      res = await window.api.pickMedia(project.id)
    } catch {
      pendingConnectRef.current = null
      reportCanvasFailure(project.id, 'pick-media')
      toast('上传失败：未收到文件选择结果，请检查素材库后重试')
      return
    }
    if (!res.ok) {
      // 取消/失败都没有新节点，清掉待连线，避免残留到下一次建节点时误连
      pendingConnectRef.current = null
      toast(`上传失败：${res.error.message}`)
      return
    }
    if (res.data.assets.length > 0) {
      createMediaNodes(res.data.assets, screenX, screenY)
    } else {
      // 用户在系统对话框点了取消（返回空 assets）
      pendingConnectRef.current = null
    }
    reportImport(res.data.assets.length, res.data.errors)
  }

  const handleDrop = async (e: React.DragEvent): Promise<void> => {
    e.preventDefault()
    e.stopPropagation()
    setDragOver(false)
    setDropPoint(null)
    const files = Array.from(e.dataTransfer.files)
    if (files.length === 0) return
    if (dropImportInFlightRef.current) return
    dropImportInFlightRef.current = true
    try {
      const paths = files.map((f) => window.api.getDroppedFilePath(f))
      // Electron 会提供受控的本地路径；浏览器验收页没有路径权限，必须直接把 File
      // 内容送到同一导入 API。这样拖入的视频/音频不会落到“导入失败”或空播放器状态。
      if (paths.every(Boolean)) {
        const res = await window.api.importMedia({ projectId: project.id, paths })
        if (!res.ok) {
          toast(`导入失败：${res.error.message}`)
          return
        }
        if (res.data.assets.length > 0) createMediaNodes(res.data.assets, e.clientX, e.clientY)
        reportImport(res.data.assets.length, res.data.errors)
      } else {
        const assets: MediaAsset[] = []
        const errors: { path: string; reason: string }[] = []
        for (const file of files) {
          // 单个文件读取或 IPC 失败不能丢掉同批已成功的素材，也不回显异常中的本地路径。
          const name = file.name || '拖入文件'
          let phase: 'read' | 'import' = 'read'
          try {
            const data = new Uint8Array(await file.arrayBuffer())
            phase = 'import'
            const res = await window.api.importMediaBuffer({
              projectId: project.id,
              mime: file.type || 'application/octet-stream',
              name,
              data
            })
            if (res.ok) assets.push(res.data)
            else errors.push({ path: name, reason: res.error.message })
          } catch {
            reportCanvasFailure(project.id, 'drop-media-' + phase)
            errors.push({
              path: name,
              reason: phase === 'read' ? '无法读取文件' : '未收到导入结果，请检查素材库'
            })
          }
        }
        if (assets.length > 0) createMediaNodes(assets, e.clientX, e.clientY)
        reportImport(assets.length, errors)
        void useMediaStore.getState().refresh(project.id)
      }
    } catch {
      reportCanvasFailure(project.id, 'drop-media')
      toast('导入失败：未能完成文件导入，请检查素材库后重试')
    } finally {
      dropImportInFlightRef.current = false
    }
  }

  // 右键菜单「粘贴」与 Ctrl+V 的统一出口：先贴节点剪贴板；没有节点时贴系统剪贴板里的图片。
  // 读剪贴板走主进程（media:read-clipboard-image），因此不依赖焦点落在画布容器上。
  const pasteAt = async (screenX: number, screenY: number): Promise<void> => {
    const clipboard = canvasClipboard
    const editor = editorRef.current
    if (clipboard && editor) {
      if (clipboardPasteInFlight.current) return
      const isCurrent = (): boolean => editorRef.current === editor && !editor.isDisposed
      const anchor = editor.screenToPage({ x: screenX, y: screenY })
      clipboardPasteInFlight.current = true
      try {
        const crossProject = clipboard.projectId !== project.id
        const nodes = crossProject
          ? await importClipboardMedia(clipboard, project.id, isCurrent)
          : clipboard.nodes
        if (!isCurrent()) return
        const count = pasteNodes(editor, nodes, anchor)
        if (crossProject) void useMediaStore.getState().refresh(project.id)
        if (count > 0) toast(`已粘贴 ${count} 个节点`)
      } catch (error) {
        if (isCurrent()) toast(`粘贴失败：${error instanceof Error ? error.message : '无法复制原图'}`)
      } finally {
        clipboardPasteInFlight.current = false
      }
      return
    }
    let image: { mime: 'image/png'; name: string; data: number[] } | null = null
    try {
      const result = await window.api.readClipboardImage()
      image = result.ok ? result.data : null
    } catch {
      image = null
    }
    if (!image) return toast('剪贴板里没有可粘贴的节点或图片')
    const imported = await window.api.importMediaBuffer({
      projectId: project.id,
      mime: image.mime,
      name: image.name,
      data: new Uint8Array(image.data)
    })
    if (!imported.ok) return toast(`粘贴失败：${imported.error.message}`)
    createMediaNodes([imported.data], screenX, screenY)
    void useMediaStore.getState().refresh(project.id)
  }

  useEffect(() => {
    pasteAtRef.current = pasteAt
  })

  const handlePaste = async (e: React.ClipboardEvent): Promise<void> => {
    if (document.querySelector('[aria-modal="true"], .composite-canvas-overlay')) return
    const imageFiles = Array.from(e.clipboardData.items)
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => Boolean(file))
    if (imageFiles.length === 0) return

    // 阻止 tldraw 把剪贴板图片创建成无法参与工作流的原生 image shape。
    e.preventDefault()
    e.stopPropagation()
    const editor = editorRef.current
    if (!editor) return
    const center = editor.pageToScreen(editor.getViewportPageBounds().center)
    const assets: MediaAsset[] = []
    for (const file of imageFiles) {
      const data = new Uint8Array(await file.arrayBuffer())
      const result = await window.api.importMediaBuffer({
        projectId: project.id,
        mime: file.type || 'image/png',
        name: file.name || '粘贴图片',
        data
      })
      if (result.ok) assets.push(result.data)
      else toast(`粘贴失败：${result.error.message}`)
    }
    if (assets.length > 0) {
      createMediaNodes(assets, center.x, center.y)
      void useMediaStore.getState().refresh(project.id)
    }
  }

  const handleMount = (editor: Editor): (() => void) => {
    const disposers: Array<() => void> = []
    editorRef.current = editor
    setEditorInstance(editor)
    useEditorStore.getState().setEditor(editor, project.id)
    // 不能恢复上一次 tldraw 会话遗留的画笔/文本工具；工作流画布始终从选择工具开始。
    editor.setCurrentTool('select')
    // LibTV 式深色画布（tldraw 默认浅色，与整体 UI 不符）
    editor.user.updateUserPreferences({ colorScheme: 'dark' })
    if (initialSnapshot) {
      try {
        // 保留 running 状态：视频任务可能仍在主进程轮询；加载完成后由
        // recoverRunningNodes 按持久化 taskId 接回，无任务号的才标记中断。
        loadInitialCanvasSnapshot(editor, initialSnapshot)
      } catch {
        reportCanvasFailure(project.id, 'mount-restore')
        restoreFailedRef.current = true
        setSavePaused(true)
        useSaveCoordinator.getState().setPaused(true)
        toast('画布数据恢复失败，已暂停自动保存，以防覆盖原有数据', 6000)
      }
    }
    saveSession.current.ready = !restoreFailedRef.current
    saveSession.current.baseline = saveSession.current.ready ? editor.store.getStoreSnapshot('document') : undefined
    saveSession.current.needsInitialization = !initialSnapshot
    if (saveSession.current.ready) migrateLegacyFlowTestInputs(editor, project.id)
    // 补建挂载前排队的节点：用户在画布初始化完成前的点击不丢失
    const queued = pendingCreationRef.current.splice(0)
    if (queued.length > 0) {
      for (const item of queued) {
        createNodeAt(item.type, item.screenX, item.screenY, item.preferredTargetPortId)
      }
      toast(`画布就绪，已补建 ${queued.length} 个初始化期间请求的节点`)
    }
    // 旧版“图片”兼具资产和生成两种职责：有生成配置或尚无媒体的迁移为“生图”，
    // 已导入的媒体保留为纯图片资产，避免再出现一个节点两种含义。
    const migratedImageGen = migrateLegacyImageGenNodes(editor)
    if (migratedImageGen > 0) toast(`已将 ${migratedImageGen} 个旧图片生成节点迁移为“生图”`)

    // 退役旧“分组节点”：成员关系迁移为 tldraw 原生 group；旧“合成节点”直接移出画布。
    const migratedGroups = migrateRetiredNodes(editor)
    if (migratedGroups > 0) toast(`已将 ${migratedGroups} 个旧分组迁移为画布分组状态`)

    // 自愈孤儿模板成员（2026-11-30）：模板卡已删、成员仍挂在折叠态 opacity:0 的遗留节点，
    // 肉眼不可见却可被选中——会莫名撑大选区范围框。恢复为可见的普通节点。
    const healedOrphans = healOrphanTemplateMembers(editor)
    if (healedOrphans > 0) toast(`已恢复 ${healedOrphans} 个不可见的遗留节点`)

    // 后台仍在生成的视频任务：按持久化 taskId 接回；其余 running 记录标记中断。
    if (saveSession.current.ready) recoveryCleanup.current = recoverRunningNodes(editor, project.id)
    disposers.push(() => {
      recoveryCleanup.current?.()
      recoveryCleanup.current = null
    })

    // 兼容旧版本由 tldraw 默认粘贴产生的原生 image shape：成功落盘后再替换为图片节点。
    const rawImages = editor.getCurrentPageShapes().filter((shape) => shape.type === 'image')
    if (rawImages.length > 0) {
      void (async () => {
        let migrated = 0
        for (const raw of rawImages) {
          const assetId = (raw.props as { assetId?: string }).assetId
          if (!assetId) continue
          const asset = editor.getAsset(assetId as Parameters<typeof editor.getAsset>[0])
          const src = (asset?.props as { src?: unknown } | undefined)?.src
          if (typeof src !== 'string' || !src) continue
          try {
            const response = await fetch(src)
            const blob = await response.blob()
            if (!blob.type.startsWith('image/')) continue
            const result = await window.api.importMediaBuffer({
              projectId: project.id,
              mime: blob.type,
              name: (asset?.props as { name?: string } | undefined)?.name || '粘贴图片',
              data: new Uint8Array(await blob.arrayBuffer())
            })
            if (!result.ok) continue
            const screen = editor.pageToScreen({ x: raw.x, y: raw.y })
            createMediaNodes([result.data], screen.x, screen.y)
            editor.deleteShapes([raw.id])
            migrated += 1
          } catch {
            // 远程或已失效的旧资源保留原状，避免丢失画布内容。
          }
        }
        if (migrated > 0) {
          toast(`已将 ${migrated} 张旧粘贴图片转换为可连线图片节点`)
          void useMediaStore.getState().refresh(project.id)
        }
      })()
    }
    const removedUnsupported = removeUnsupportedCanvasShapes(editor)
    if (removedUnsupported > 0) toast(`已移除 ${removedUnsupported} 个不属于工作流的白板元素`)
    let backdropLayoutDirty = false
    const markBackdropLayoutDirty = (shape: { type: string }): void => {
      if (shape.type === 'node-card' || shape.type === 'group' || shape.type === 'backdrop')
        backdropLayoutDirty = true
    }
    disposers.push(
      editor.sideEffects.registerAfterCreateHandler('shape', markBackdropLayoutDirty),
      editor.sideEffects.registerAfterChangeHandler('shape', (_, shape) =>
        markBackdropLayoutDirty(shape)
      ),
      editor.sideEffects.registerAfterDeleteHandler('shape', markBackdropLayoutDirty),
      editor.sideEffects.registerOperationCompleteHandler(() => {
        if (!backdropLayoutDirty) return
        backdropLayoutDirty = false
        if (nodePageIndex(editor).counts.backdrops === 0) return
        syncBackdropLayouts(editor)
      })
    )
    if (nodePageIndex(editor).counts.backdrops > 0) syncBackdropLayouts(editor)
    mountPortOcclusionIndex(editor)
    disposers.push(
      () => disposeNodePageIndex(editor),
      () => disposeNodeRunDurationIndex(editor),
      () => disposePortOcclusionIndex(editor)
    )
    disposers.push(
      editor.store.listen(
        ({ changes }) => {
          if (restoreFailedRef.current || editorRef.current !== editor ||
              !saveSession.current.hasChanges(changes, editor)) return
          // T04：编辑事件 → 协调器 markDirty（状态徽标即时变「未保存」），800ms 防抖后 flush。
          useSaveCoordinator.getState().markDirty()
          if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
          saveTimerRef.current = setTimeout(() => {
            if (typeof window.requestIdleCallback === 'function') {
              window.requestIdleCallback(() => void flushSave(), { timeout: 1200 })
            } else {
              void flushSave()
            }
          }, 800)
        },
        { scope: 'document' }
      )
    )
    // 双节点自动连接只关注“两个节点相对位置发生变化”。两个节点作为一个整体拖动时
    // 相对关系不变，不会产生意外连线；这里使用页面坐标，分组或嵌套分组也能正确判断。
    let selectedPairKey = ''
    let previousPairDelta: { x: number; y: number } | null = null
    let autoConnectFrame: number | null = null
    disposers.push(
      editor.store.listen(
        () => {
          const selected = editor
            .getSelectedShapeIds()
            .map((id) => editor.getShape<NodeCardShape>(id))
            .filter((shape): shape is NodeCardShape => shape?.type === 'node-card')
          if (selected.length !== 2) {
            selectedPairKey = ''
            previousPairDelta = null
            return
          }
          const [first, second] = selected
          const firstBounds = editor.getShapePageBounds(first.id)
          const secondBounds = editor.getShapePageBounds(second.id)
          if (!firstBounds || !secondBounds) return
          const pairKey = [first.id, second.id].sort().join(':')
          const delta = {
            x: secondBounds.center.x - firstBounds.center.x,
            y: secondBounds.center.y - firstBounds.center.y
          }
          const relativeMove =
            pairKey === selectedPairKey &&
            previousPairDelta !== null &&
            Math.hypot(delta.x - previousPairDelta.x, delta.y - previousPairDelta.y) > 0.5
          selectedPairKey = pairKey
          previousPairDelta = delta
          if (!relativeMove) return
          if (autoConnectFrame !== null) cancelAnimationFrame(autoConnectFrame)
          autoConnectFrame = requestAnimationFrame(() => {
            autoConnectFrame = null
            const latestSelected = editor
              .getSelectedShapeIds()
              .map((id) => editor.getShape<NodeCardShape>(id))
              .filter((shape): shape is NodeCardShape => shape?.type === 'node-card')
            if (latestSelected.length !== 2 ||
                !latestSelected.some((shape) => shape.id === first.id) ||
                !latestSelected.some((shape) => shape.id === second.id)) return
            const a = editor.getShapePageBounds(first.id)
            const b = editor.getShapePageBounds(second.id)
            if (!a || !b || Math.hypot(
              b.center.x - a.center.x - delta.x, b.center.y - a.center.y - delta.y
            ) > 0.5) return
            if (tryAutoConnectNearby(editor, first.id, second.id)) {
              toast('已按兼容端口自动连接两个节点')
            }
          })
        },
        { scope: 'document' }
      )
    )
    // 一次性兼容旧快照：只修正旧版本默认尺寸或明显异常的超大节点。
    const resizedNodes = migrateLegacyNodeSizes(editor)
    if (resizedNodes > 0) toast(`已将 ${resizedNodes} 个旧节点调整为标准尺寸`)

    disposers.push(installNodeRemoval(editor, project.id, healOrphanTemplateMembers))
    // 即使 tldraw 的隐藏快捷键或外部拖放尝试创建默认图形，也在创建后立刻移除，
    // 形成第二道约束，确保画布只保留可参与真实数据依赖的节点/连线/分组。
    disposers.push(
      editor.sideEffects.registerAfterCreateHandler('shape', (created) => {
        if (!isWorkflowCanvasShape(created)) editor.deleteShapes([created.id])
      })
    )
    return () => {
      for (const dispose of disposers) dispose()
      abortDesktopProjectTasks(project.id)
      dismissWorkflowInputs(project.id)
      ++saveSession.current.reloadId
      if (autoConnectFrame !== null) cancelAnimationFrame(autoConnectFrame)
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
      if (editorRef.current === editor) editorRef.current = null
      if (useEditorStore.getState().editor === editor) useEditorStore.getState().setEditor(null)
    }
  }

  // 连线松手：命中节点则校验连线；落在空白则暂存来源并弹创建菜单（新节点自动连线）。
  // out 方向：找目标输入；in 方向（从输入口反向拖出）：找上游输出。
  const handleConnectionFinish = useCallback((r: ConnectionFinish): void => {
    const editor = editorRef.current
    if (!editor) return
    const upstreamDrag = r.from.direction === 'in'
    let notice: string | null = null
    const connectDropped = (
      targetId: TLShapeId,
      drop: { x: number; y: number }
    ): string | null => {
      if (upstreamDrag) return tryConnectFromInput(editor, r.from, targetId, drop)
      // Only an actually displayed input underneath the pointer can explain retargeting.
      // Grouped or hidden contract ports share anchors but were not user drop targets.
      const hit = r.hitInput?.nodeId === targetId ? r.hitInput : undefined
      return tryConnect(editor, r.from, targetId, drop, undefined, (dest) => {
        notice = hit && hit.portId !== dest.id
          ? `已改连「${dest.name}」（落点：${hit.label}）`
          : null
      })
    }
    const pagePt = editor.screenToPage(r.screenPt)
    const target = editor.getShapeAtPoint(pagePt, {
      hitInside: true,
      // 端口位于卡片外侧；保留足够的命中余量，释放在线框外的输入端口上仍能连接。
      margin: NODE_PORT_OUTSET + 8,
      filter: (s) => s.type === 'node-card' && s.id !== r.from.shapeId && !s.isLocked
    })
    if (target) {
      const error = connectDropped(target.id, pagePt)
      if (error) toast(error)
      else {
        const batchCount = r.from.memberIds?.length ?? 0
        if (batchCount > 1) toast(`已批量连接 ${batchCount} 个节点`)
        // 落点端口与实际接入端口不一致（dim 端口磁吸改连）时，明确告知用户。
        else {
          if (notice) toast(notice)
        }
      }
      return
    }
    // 框选两个节点后，允许把线拖到另一个已选节点的“附近”而非精确压中端口。
    // 半径保持为屏幕像素，缩放画布不会让吸附范围忽大忽小。
    const selected = editor
      .getSelectedShapeIds()
      .map((id) => editor.getShape<NodeCardShape>(id))
      .filter((shape): shape is NodeCardShape => shape?.type === 'node-card')
    const candidate =
      selected.length === 2 && selected.some((shape) => shape.id === r.from.shapeId)
        ? selected.find((shape) => shape.id !== r.from.shapeId)
        : undefined
    if (candidate) {
      const bounds = editor.getShapePageBounds(candidate.id)
      const zoom = editor.getCamera().z || 1
      const dx = Math.max(bounds ? bounds.x - pagePt.x : 0, 0, bounds ? pagePt.x - bounds.maxX : 0)
      const dy = Math.max(bounds ? bounds.y - pagePt.y : 0, 0, bounds ? pagePt.y - bounds.maxY : 0)
      if (bounds && Math.hypot(dx, dy) <= 56 / zoom) {
        const error = connectDropped(candidate.id, pagePt)
        if (error) toast(error)
        else {
          const batchCount = r.from.memberIds?.length ?? 0
          if (batchCount > 1) toast(`已批量连接 ${batchCount} 个节点`)
          else {
            toast(notice ?? '已吸附连接到已选节点')
          }
        }
        return
      }
    }
    pendingConnectRef.current = r.from
    setMenuAnchor(null)
    setMenu({
      kind: 'create',
      x: r.screenPt.x,
      y: r.screenPt.y,
      source: r.from,
      startPage: editor.screenToPage(r.startPt)
    })
  }, [])

  useEffect(() => {
    setConnectionFinishHandler(handleConnectionFinish)
    return () => {
      setConnectionFinishHandler(null)
      teardownConnectionDrag()
    }
  }, [handleConnectionFinish])

  const closeMenu = (): void => {
    pendingConnectRef.current = null
    setMenuAnchor(null)
    setMenu(null)
  }

  const updateCreateMenuAnchor = useCallback((next: { x: number; y: number }): void => {
    setMenuAnchor((current) =>
      current && Math.abs(current.x - next.x) < 1 && Math.abs(current.y - next.y) < 1
        ? current
        : next
    )
  }, [])

  return (
    <div
      className={`canvas-host canvas-theme-dark ${dragOver ? 'drag-over' : ''}`}
      data-perf-tier={perfPolicy.tier}
      ref={wrapRef}
      onPointerDownCapture={(event) => {
        const target = event.target as HTMLElement
        // Capture before tldraw's canvas so a run-button click stays on that button.
        if (event.button === 0 && target.closest('.node-run-btn')) {
          const nodeId = target.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId
          if (
            nodeId &&
            editorRef.current &&
            !editorRef.current.getSelectedShapeIds().includes(nodeId as TLShapeId)
          ) {
            editorRef.current.select(nodeId as TLShapeId)
          }
          event.stopPropagation()
          return
        }
        // 选中覆盖层可能遮住端口。补偿命中只覆盖卡外的端口，不接管卡片上的按下。
        if (
          event.button === 0 &&
          editorRef.current &&
          target.closest('.tl-container') &&
          !target.closest('.node-card-wrap, .port-dot')
        ) {
          const editor = editorRef.current
          const zoom = editor.getCamera().z || 1
          const pagePt = editor.screenToPage({ x: event.clientX, y: event.clientY })
          const hitPort = findPortNearPagePoint(editor, pagePt, (NODE_PORT_SIZE / 2) * zoom)
          if (hitPort && !editor.getShapeAtPoint(pagePt, {
            hitInside: true,
            filter: (shape) => shape.type === 'node-card' && shape.opacity !== 0
          })) {
            const port = wrapRef.current?.querySelector<HTMLElement>(
              `[data-node-id="${hitPort.shapeId}"] .port-dot.${hitPort.side}[data-port-id="${hitPort.portId}"]`
            )
            if (port) {
              event.preventDefault()
              event.stopPropagation()
              port.dispatchEvent(
                new PointerEvent('pointerdown', {
                  bubbles: true,
                  clientX: event.clientX,
                  clientY: event.clientY,
                  button: event.button,
                  pointerId: event.pointerId,
                  pointerType: event.pointerType
                })
              )
              return
            }
          }
        }
        // 防御性重置：默认工具不应参与本应用的节点画布交互。
        if (
          !target.closest('.node-card-wrap') &&
          editorRef.current?.getCurrentToolId() !== 'select'
        ) {
          editorRef.current?.setCurrentTool('select')
        }
        if (!target.closest('.data-edge-hit')) useEdgeSelectionStore.getState().clear()
      }}
      onContextMenu={handleContextMenu}
      onDragEnter={(e) => {
        // 只在拖入真实文件时提示上传；画布内拖动节点/框选等会冒泡 dragover，那些不提示
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        if (dragHideTimer.current) clearTimeout(dragHideTimer.current)
        setDragOver(true)
        const bounds = wrapRef.current?.getBoundingClientRect()
        if (bounds) {
          setDropPoint({
            x: Math.min(Math.max(e.clientX - bounds.left, 122), bounds.width - 122),
            y: Math.min(Math.max(e.clientY - bounds.top, 94), bounds.height - 36)
          })
        }
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        if (dragHideTimer.current) clearTimeout(dragHideTimer.current)
        setDragOver(true)
        const bounds = wrapRef.current?.getBoundingClientRect()
        if (bounds) {
          setDropPoint({
            x: Math.min(Math.max(e.clientX - bounds.left, 122), bounds.width - 122),
            y: Math.min(Math.max(e.clientY - bounds.top, 94), bounds.height - 36)
          })
        }
      }}
      onDragLeave={() => {
        // HTML5 dragleave 在指针移入子元素时也会触发，延迟隐藏避免提示闪烁
        if (dragHideTimer.current) clearTimeout(dragHideTimer.current)
        dragHideTimer.current = window.setTimeout(() => {
          setDragOver(false)
          setDropPoint(null)
        }, 120)
      }}
      // 捕获阶段先接住外部文件，避免画布内部组件 stopPropagation 后没有导入、
      // 但投放浮标仍停留的假状态。
      onDropCapture={(e) => void handleDrop(e)}
      onPasteCapture={(e) => void handlePaste(e)}
    >
      <WorkflowInputDialog />
      <WorkflowInputsDialog />
      {savePaused && (
        <div className="save-paused-banner" role="alert">
          <span>
            自动保存已暂停：画布数据恢复失败，此时的编辑不会落盘。可重试从磁盘重新加载（本地未
            保存的新增内容会被保留合并）。
          </span>
          <button
            type="button"
            className="save-paused-retry"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => void reloadFromDisk()}
          >
            重试加载
          </button>
        </div>
      )}
      <Tldraw
        assetUrls={localTldrawAssets}
        onMount={handleMount}
        getShapeVisibility={artifactShapeVisibility}
        shapeUtils={[NodeCardUtil, CarrierArrowUtil, BackdropShapeUtil]}
        cameraOptions={{
          // 统一滚轮路由使用这些 Ctrl / Cmd 缩放档位。
          zoomSteps: [0.1, 0.25, 0.5, 1, 2, 4]
        }}
        components={TL_COMPONENTS}
      />
      {editorInstance && (
        <GroupOutlineLayer
          editor={editorInstance}
          hostRef={wrapRef}
          onRunFlow={(ids) =>
            void runWorkflowForNodes(editorInstance, project.id, providers, ids, {
              requestInput: requestWorkflowInput,
              offerCompositeOverrides: true,
              requestInputs: requestWorkflowInputs
            })
          }
        />
      )}
      {editorInstance && (
        <DataEdgeLayer
          editor={editorInstance}
          activeOnlyEdgeFlow={perfPolicy.activeOnlyEdgeFlow}
          skipEdgeHitDom={perfPolicy.skipEdgeHitDom}
          cullOffscreenEdges={perfPolicy.cullOffscreenEdges}
        />
      )}
      {editorInstance && <AgentFlowRelationLayer editor={editorInstance} hostRef={wrapRef} />}
      {editorInstance && <FlowStageRail editor={editorInstance} projectId={project.id} onOpenOverview={() => openSidePanel('flow')} />}
      {editorInstance && (
        <FlowBuildPreviewLayer editor={editorInstance} hostRef={wrapRef} projectId={project.id} />
      )}
      {editorInstance && <FlowGraphPreviewPanel editor={editorInstance} projectId={project.id} />}
      {/* 左侧节点面板：一级分类保持鱼眼 Dock，二级节点在右侧抽屉中展开。 */}
      <div className="node-palette" data-dock-overlap-target>
        <div
          className="palette-node-scroll"
          ref={nodeScrollRef}
          onPointerMove={nodeMagnify.onPointerMove}
          onPointerEnter={keepPaletteOpen}
          onPointerLeave={() => {
            nodeMagnify.onPointerLeave()
            schedulePaletteClose()
          }}
        >
          <div className="palette-section palette-category-section">
            {paletteCategories.map((category) => {
              const meta = PALETTE_CATEGORY_META[category]
              const active = activePaletteCategory?.id === category
              return (
                <button
                  key={category}
                  className={`palette-item palette-category-item${active ? ' is-active' : ''}`}
                  aria-label={`展开${meta.label}节点`}
                  aria-expanded={active}
                  onKeyDown={(event) =>
                    enterNodeGroup(event, () => openPaletteCategory(category, event.currentTarget), () => nodeFlyoutRef.current)
                  }
                  onPointerEnter={(event) => openPaletteCategory(category, event.currentTarget)}
                  onFocus={(event) => openPaletteCategory(category, event.currentTarget)}
                  onClick={(event) => openPaletteCategory(category, event.currentTarget)}
                >
                  <span className="palette-icon" style={{ color: nodeIconColor(meta.color) }}>
                    <Icon name={meta.icon} size={20} strokeWidth={2} />
                  </span>
                  <span className="palette-label">{meta.label}</span>
                </button>
              )
            })}
          </div>
        </div>
      </div>
      {activePaletteCategory && (
        <div className="palette-node-flyout" data-dock-overlap-target style={{ left: 174, top: activePaletteCategory.top }}>
          <div
            className="palette-node-flyout-list"
            ref={nodeFlyoutRef}
            onFocus={keepPaletteOpen}
            onKeyDown={(event) => navigateNodeGroup(event, () => {
              nodeScrollRef.current?.querySelector<HTMLButtonElement>('.palette-category-item.is-active')?.focus()
              keepPaletteOpen()
              setActivePaletteCategory(null)
            })}
            onPointerMove={nodeFlyoutMagnify.onPointerMove}
            onPointerEnter={keepPaletteOpen}
            onPointerLeave={() => {
              nodeFlyoutMagnify.onPointerLeave()
              schedulePaletteClose()
            }}
          >
            {activePaletteNodes.map((t) => (
              <button
                key={t.type}
                className="palette-item palette-node-item"
                aria-label={`添加${t.label}节点`}
                onClick={(event) => {
                  // 只拦同一次指针手势产生的 click，后续键盘激活和搜索结果不受影响。
                  if (event.detail === 0 || !suppressNodePickRef.current) handleNodePick(t.type)
                  setActivePaletteCategory(null)
                }}
                onPointerDown={(event) => startNodeDrag(event, t.type)}
              >
                <span
                  className="palette-icon"
                  style={{ color: nodeIconColor(t.color), ['--palette-accent' as string]: t.color }}
                >
                  <Icon name={t.icon} size={20} strokeWidth={2} />
                </span>
                <span className="palette-label">{t.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      <div
        className="palette-utility"
        data-dock-overlap-target
        ref={paletteUtilityRef}
        onPointerMove={utilityMagnify.onPointerMove}
        onPointerLeave={utilityMagnify.onPointerLeave}
      >
        <div className="palette-section">
          <ProjectSwitcher projectId={project.id} />
          <Tooltip label="上传本地文件">
            <button
              className="palette-item"
              aria-label="上传本地文件"
              onClick={() => {
                const editor = editorRef.current
                if (!editor) return
                const center = editor.getViewportPageBounds().center
                const screen = editor.pageToScreen(center)
                void handleUpload(screen.x, screen.y)
              }}
            >
              <span className="palette-icon">
                <Icon name="upload" size={20} />
              </span>
              <span className="palette-label">上传</span>
            </button>
          </Tooltip>
          <Tooltip label="打开资产管理">
            <button
              className="palette-item"
              aria-label="打开资产管理"
              onClick={() => {
                setSearchDestination(null)
                openSidePanel('assets')
              }}
            >
              <span className="palette-icon">
                <Icon name="assets" size={20} />
              </span>
              <span className="palette-label">资产</span>
            </button>
          </Tooltip>
          <Tooltip label="打开节点流">
            <button
              className="palette-item"
              aria-label="打开节点流"
              onClick={() => {
                setSearchDestination(null)
                openSidePanel('workflow')
              }}
            >
              <span className="palette-icon">
                <Icon name="node-library" size={20} />
              </span>
              <span className="palette-label">节点流</span>
            </button>
          </Tooltip>
          <Tooltip label="打开历史记录">
            <button
              className="palette-item"
              aria-label="打开历史记录"
              onClick={() => openSidePanel('history')}
            >
              <span className="palette-icon">
                <Icon name="history" size={20} />
              </span>
              <span className="palette-label">历史</span>
            </button>
          </Tooltip>
          <Tooltip label="打开运行中心">
            <button
              className="palette-item"
              aria-label="打开运行中心"
              onClick={() => openSidePanel('runs')}
            >
              <span className="palette-icon">
                <Icon name="play" size={20} />
              </span>
              <span className="palette-label">运行</span>
            </button>
          </Tooltip>
          <Tooltip label="打开待你处理收件箱">
            <button
              className="palette-item"
              aria-label="打开待你处理收件箱"
              onClick={() => openSidePanel('tasks')}
            >
              <span className="palette-icon">
                <Icon name="edit" size={20} />
              </span>
              <span className="palette-label">待办</span>
            </button>
          </Tooltip>
          <Tooltip label="打开流程总览：实时进度 / 审核门禁 / 待你处理">
            <button
              className="palette-item"
              aria-label="打开流程总览"
              onClick={() => openSidePanel('flow')}
            >
              <span className="palette-icon">
                <Icon name="state-machine" size={20} />
              </span>
              <span className="palette-label">流程</span>
            </button>
          </Tooltip>
        </div>
      </div>
      {editorInstance && (
        <SearchPalette
          editor={editorInstance}
          projectId={project.id}
          onOpenResult={(destination) => {
            setSearchDestination((previous) => ({
              ...destination,
              selection: (previous?.selection ?? 0) + 1
            }))
            openSidePanel(destination.kind === 'workflow' ? 'workflow' : 'assets')
          }}
          onCreateNode={handleNodePick}
          onDropNode={(type, x, y) => createNodeAt(type, x, y, undefined, true)}
          onDropMedia={(asset, x, y) => createMediaNodes([asset], x, y)}
        />
      )}
      <CanvasBottomDock editor={editorInstance} />
      {/* 多选浮动工具栏：选中 2+ 节点时显示对齐与打组 */}
      {editorInstance && (
        <MultiSelectToolbar
          editor={editorInstance}
          projectId={project.id}
          onRunFlow={(ids) =>
            void runWorkflowForNodes(editorInstance, project.id, providers, ids, {
              requestInput: requestWorkflowInput,
              offerCompositeOverrides: true,
              requestInputs: requestWorkflowInputs
            })
          }
          onSaveWorkflow={(ids) => setWorkflowSaveSelection(ids)}
        />
      )}
      {editorInstance && <ResourceInsertRequest editor={editorInstance} projectId={project.id} />}
      {editorInstance && workflowSaveSelection && (
        <WorkflowSaveDialog
          editor={editorInstance}
          nodeIds={workflowSaveSelection}
          onClose={() => setWorkflowSaveSelection(null)}
          onSaved={(kind, name) => {
            // 保存为流程模板后，把所选节点收拢成折叠堆叠，画布保持简洁；
            // 分组名沿用模板名，标签条上的展开图标可随时还原布局。
            if (kind === 'template' && workflowSaveSelection.length > 1) {
              const editor = editorRef.current
              if (editor) collapseSelection(editor, workflowSaveSelection, name)
            }
            setWorkflowSaveSelection(null)
            setSearchDestination(null)
            openSidePanel(kind === 'resource' ? 'assets' : 'workflow')
          }}
        />
      )}
      <CanvasSidePanel
        tab={panelTab}
        searchDestination={searchDestination}
        projectId={project.id}
        editor={editorInstance}
        onClose={() => {
          setSearchDestination(null)
          setPanelTab(null)
        }}
        onImport={() => {
          const editor = editorRef.current
          if (!editor) return
          const screen = editor.pageToScreen(editor.getViewportPageBounds().center)
          void handleUpload(screen.x, screen.y).then(() => {
            void useMediaStore.getState().refresh(project.id)
          })
        }}
        onDropMedia={(asset, clientX, clientY) => {
          if (!editorRef.current) return
          // 以光标落点为中心创建媒体节点，与节点面板拖拽落点一致。
          createMediaNodes([asset], clientX, clientY)
        }}
      />
      {!panelTab && editorInstance && nodePanelKind === 'contract' && nodePanelShapeId && (
        <NodeContractPanel
          editor={editorInstance}
          projectId={project.id}
          providers={providers}
          onClose={() => useNodePanelStore.getState().close()}
        />
      )}
      {/* 对话节点的居中聊天 Dialog（选中节点或点右上角图标打开） */}
      {!panelTab && editorInstance && nodePanelKind === 'chat' && nodePanelShapeId && (
        <ChatSidePanel
          key={nodePanelShapeId}
          editor={editorInstance}
          shapeId={nodePanelShapeId}
          onClose={() => useNodePanelStore.getState().close()}
        />
      )}
      {/* 对话节点的悬浮对话窗（点节点标题栏右上角的悬浮图标打开；可拖动，不遮挡画布操作） */}
      {editorInstance && chatFloatingShapeIds.map((shapeId, slot) => (
        <ChatFloatingWindow
          key={shapeId}
          editor={editorInstance}
          shapeId={shapeId}
          slot={slot}
        />
      ))}
      {!panelTab && editorInstance && nodePanelKind === 'stage-studio' && nodePanelShapeId && (
        <AgentStageStudio
          key={nodePanelShapeId}
          editor={editorInstance}
          projectId={project.id}
          shapeId={nodePanelShapeId}
          onClose={() => useNodePanelStore.getState().close()}
        />
      )}
      {nodeDrag && (
        <div className="add-drag-ghost" style={{ left: nodeDrag.x + 14, top: nodeDrag.y + 14 }}>
          {getNodeType(nodeDrag.type) && <Icon name={getNodeType(nodeDrag.type)!.icon} size={16} />}{' '}
          {getNodeType(nodeDrag.type)?.label}
        </div>
      )}
      <DragToCanvasGhost />
      {dragOver && dropPoint && (
        <div
          className="drop-hint"
          role="status"
          aria-live="polite"
          style={{ left: dropPoint.x, top: dropPoint.y }}
        >
          <span className="drop-hint-icon">
            <Icon name="upload" size={18} />
          </span>
          <span>
            <strong>松开以添加资产</strong>
          </span>
        </div>
      )}
      <ConnectionLayer />
      {editorInstance && menu?.kind === 'create' && menu.source && menu.startPage && (
        <PendingConnectionLayer
          editor={editorInstance}
          startPage={menu.startPage}
          endPt={menuAnchor ?? { x: menu.x, y: menu.y }}
          from={menu.source}
        />
      )}
      {menu?.kind === 'create' && (
        <NodeCreateMenu
          x={menu.x}
          y={menu.y}
          onPick={(choice) => {
            createNodeAt(choice.type, menu.x, menu.y, choice.targetPortId)
            setMenu(null)
          }}
          onUpload={() => {
            void handleUpload(menu.x, menu.y)
            setMenu(null)
          }}
          onGallery={() => {
            setMenu(null)
            toast('图库功能将在后续版本开放')
          }}
          onTemplate={() => {
            createStoryboardTemplate(menu.x, menu.y)
            setMenu(null)
          }}
          pasteCount={clipboardCount}
          onPaste={() => {
            void pasteAt(menu.x, menu.y)
            setMenu(null)
          }}
          onClose={closeMenu}
          source={menu.source ?? null}
          onAnchorChange={menu.source ? updateCreateMenuAnchor : undefined}
        />
      )}
      {menu?.kind === 'node' && editorInstance && (
        <NodeContextMenu
          editor={editorInstance}
          ids={menu.ids}
          x={menu.x}
          y={menu.y}
          onCopy={() => copySelectionToClipboard(editorInstance)}
          onSaveWorkflow={(ids) => setWorkflowSaveSelection(ids)}
          onUpgrade={(id) => setUpgradeTarget(id)}
          onClose={closeMenu}
        />
      )}
      {upgradeTarget && editorInstance && (
        <CompositeUpgradeDialog
          editor={editorInstance}
          projectId={project.id}
          shapeId={upgradeTarget}
          onClose={() => setUpgradeTarget(null)}
        />
      )}
    </div>
  )
}

// 资产/资源库拖拽到画布时的全局跟随预览：深色精致小卡片，避免实心品牌色药丸。
function DragToCanvasGhost(): React.JSX.Element | null {
  const ghost = useDragGhostStore((s) => s.ghost)
  if (!ghost) return null
  return (
    <div className="drag-to-canvas-ghost" style={{ left: ghost.x + 14, top: ghost.y + 14 }}>
      {ghost.image ? (
        <img className="drag-to-canvas-ghost-thumb" src={ghost.image} alt="" />
      ) : ghost.icon ? (
        <span className="drag-to-canvas-ghost-icon">
          <Icon name={ghost.icon} size={13} />
        </span>
      ) : null}
      <span className="drag-to-canvas-ghost-label">{ghost.label}</span>
    </div>
  )
}
