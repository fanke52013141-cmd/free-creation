import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { createShapeId, Tldraw, useValue, type Editor, type TLShapeId } from 'tldraw'
import type { CompositeCapabilitySummary } from '@shared/composite/types'
import type { CompositeInput, CompositeManifest } from '@shared/composite/manifest'
import type { CanvasEdge } from '@shared/types'
import {
  COMPOSITE_PORT_TYPE_LABELS,
  PEELABLE_SOURCE_TYPE_LABELS,
  analyzeCompositeInputCandidates,
  exposablePortsForGraph,
  inputDraftForPeeledSource,
  inputPlanGraphFromCanvas,
  remapInputPlanGraph,
  toCompositeInput,
  toPublicPortId,
  uniquePublicPortId,
  type InputPlanGraph,
  type PeelableSourceCandidate,
  type PortExposureCandidate
} from '@shared/composite/input-plan'
import { flowInitialConfig } from '@shared/agent-flow/model-defaults'
import { DEFAULT_PALETTE_CATEGORY_ORDER } from '@shared/palette-menu-order'
import type { PaletteCategoryId } from '@shared/palette-preferences'
import { NodeCardUtil, type NodeCardShape } from '../canvas/NodeCardShape'
import { CarrierArrowUtil } from '../canvas/CarrierArrowUtil'
import { BackdropShapeUtil } from '../canvas/BackdropShape'
import { createEdge, deriveGraph, tryConnect, tryConnectFromInput } from '../canvas/graph'
import { markUndoPoint } from '../canvas/history'
import { NodeContractPanel } from '../canvas/NodeContractPanel'
import { NodeContextMenu } from '../canvas/NodeContextMenu'
import { addNodeLibraryEntry } from '../canvas/node-library'
import { DataEdgeLayer } from '../canvas/DataEdgeLayer'
import { NodeCreateMenu } from '../canvas/NodeCreateMenu'
import { CanvasBottomDock } from '../canvas/CanvasMinimap'
import { ConnectionLayer, PendingConnectionLayer } from '../canvas/ConnectionLayer'
import { setConnectionFinishOverride, type ConnectionFinish } from '../canvas/connection-drag'
import { NODE_PORT_OUTSET } from '../canvas/edge-geometry'
import { nodeTextField } from '../canvas/node-pointer-policy'
import { useDockMagnify } from '../canvas/useDockMagnify'
import { PALETTE_CATEGORY_META, nodesForPaletteCategory } from '../canvas/palette-categories'
import { allNodeTypes, getNodeType, nodeIconColor } from '../nodes/registry'
import { Icon } from '../components/Icon'
import { ModalShell } from '../components/ModalShell'
import { useGatewayStore } from '../stores/gateway'
import { useNodePanelStore } from '../stores/nodePanel'
import { imageGenInitialConfig } from '../stores/imageGenPreference'
import type { ConnectionFrom } from '../stores/connection'
import { toast } from '../stores/toast'

import { templatePayloadFromGraph, useWorkflowStore, type WorkflowTemplate } from '../stores/workflow'
import { topNotice } from '../stores/topNotice'
import { buildCompositeManifestFromEditor, resolveCompositeEditorManifestCache } from './editor-manifest'
import {
  applyCompositeEditorPolicy,
  compositeEditorPolicyFromManifest,
  type CompositeEditorPolicy
} from './editor-policy'
import {
  CompositePublishPreview,
  type CompositePublishValidationIssue
} from './CompositePublishPreview'
import { CompositeVersionSheet } from './CompositeVersionSheet'
import './composite-editor.css'

const EMPTY_INPUTS: readonly CompositeInput[] = []

const EMPTY_COMPONENTS = {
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
  ContextMenu: null
} as const

/**
 * 编辑目标：
 * - composite：已发布节点流——草稿、历史版本、另存为新版本；
 * - template：节点库条目（画布「保存节点 → 流程模板」存下的那类）——没有版本与发布，
 *   「保存」直接原位覆盖条目内容。
 */
export type CompositeCanvasEditTarget =
  | {
      kind: 'composite'
      capability: CompositeCapabilitySummary
      manifest: CompositeManifest
      /** 已恢复草稿的 revision；null 表示以已发布版本为基准。 */
      draftRevision: number | null
    }
  | { kind: 'template'; template: WorkflowTemplate }

interface Props {
  target: CompositeCanvasEditTarget
  projectId: string
  onClose: () => void
  /** 已有内容落盘（发布新版本 / 切换版本 / 覆盖条目）后通知入口刷新面板。 */
  onSaved: () => void
}

function versionLabel(version: string): string {
  return version.replace(/\.0\.0$/, '.0')
}

/**
 * 节点流「编辑节点」：与主画布同规格的全屏画布。
 * - 左侧节点面板、底部缩放/小地图坞、双击空白建节点菜单与主画布一致；
 * - 顶栏只显示节点流名称；右下角浮动动作簇：历史版本 / 保存 / 另存为新版本 / 取消；
 * - 取消即退出，不做二次确认（用户裁决 2026-11-11）；
 * - 历史版本从底部弹层查看，可载入旧版本或切换为旧版本；
 * - 编辑期间隐藏窗口标题栏控制钮，退出恢复；
 * - 保存 = 写入草稿（下次编辑自动恢复）；另存为新版本 = 发布不可变版本；
 * - 公开输入/输出随内部图按节点规范自动推导，不提供手动挑选；
 * - 节点库条目共用这一页（2026-11-23 用户裁决：节点流的编辑都用专门页面，不在主画布上铺开改）：
 *   没有「历史版本」「另存为新版本」，保存即原位覆盖条目。
 */
function CompositeFanInOrder({ editor, disabled }: { editor: Editor; disabled: boolean }): React.JSX.Element | null {
  const selection = useValue('节点流扇入顺序', () => {
    const ids = editor.getSelectedShapeIds()
    if (ids.length !== 1) return null
    const { nodes, edges } = deriveGraph(editor)
    const target = nodes.find((node) => node.id === ids[0])
    if (!target) return null
    const groups = target.ports.filter((port) => port.dir === 'in' && port.cardinality === 'many')
      .map((port) => ({
        port,
        incoming: edges.filter((edge) => edge.to.nodeId === target.id && edge.to.portId === port.id)
          .sort((a, b) => (a.connectOrder ?? Infinity) - (b.connectOrder ?? Infinity) || 0)
      }))
      .filter(({ incoming }) => incoming.length > 1)
    return { nodes, groups }
  }, [editor])
  if (!selection?.groups.length) return null

  const move = (incoming: CanvasEdge[], index: number, offset: number): void => {
    const reordered = [...incoming]
    const destination = index + offset
    ;[reordered[index], reordered[destination]] = [reordered[destination], reordered[index]]
    markUndoPoint(editor, 'composite-fan-in-order')
    editor.run(() => {
      for (const [order, edge] of reordered.entries()) {
        const shape = editor.getShape(edge.id as TLShapeId)
        if (shape?.type === 'arrow')
          editor.updateShape({ id: shape.id, type: 'arrow', meta: { ...shape.meta, connectOrder: order + 1 } })
      }
    })
  }

  return (
    <aside className="composite-fan-in scrollbar-hidden" aria-label="扇入顺序">
      {selection.groups.map(({ port, incoming }) => (
        <section key={port.id} aria-label={port.name}>
          <strong>{port.name}输入顺序</strong>
          <ol>
            {incoming.map((edge, index) => {
              const source = selection.nodes.find((node) => node.id === edge.from.nodeId)
              const title = source?.title || edge.from.portId
              return (
                <li key={edge.id}>
                  <span title={title}>{title}</span>
                  <button type="button" disabled={disabled || index === 0}
                    aria-label={`${title}上移`} onClick={() => move(incoming, index, -1)}>↑</button>
                  <button type="button" disabled={disabled || index === incoming.length - 1}
                    aria-label={`${title}下移`} onClick={() => move(incoming, index, 1)}>↓</button>
                </li>
              )
            })}
          </ol>
        </section>
      ))}
    </aside>
  )
}

export function CompositeCanvasEditor({
  target,
  projectId,
  onClose,
  onSaved
}: Props): React.JSX.Element {
  // 条目没有能力身份：草稿、版本、发布相关的入口对它一律不出现。
  const capability = target.kind === 'composite' ? target.capability : null
  const [editor, setEditor] = useState<Editor | null>(null)
  const [busy, setBusy] = useState(false)
  const [issues, setIssues] = useState<string[]>([])
  const [loadFailed, setLoadFailed] = useState(false)
  const [revision, setRevision] = useState<number | null>(
    target.kind === 'composite' ? target.draftRevision : null
  )
  const [dirty, setDirty] = useState(false)
  // 空白右键/拉线落空白：创建菜单；source/startPage 记录待连线的源端口。
  const [menu, setMenu] = useState<{
    x: number
    y: number
    source?: ConnectionFrom
    startPage?: { x: number; y: number }
  } | null>(null)
  // 节点右键：与主画布同一份节点操作菜单。
  const [nodeMenu, setNodeMenu] = useState<{ x: number; y: number; ids: TLShapeId[] } | null>(null)
  const [showVersions, setShowVersions] = useState(false)
  /** NF-8.4 / NF-8.5：可见性与持久编辑值分离；关闭“完成”不丢弃策略草稿。 */
  const [policyOpen, setPolicyOpen] = useState(false)
  const [policy, setPolicy] = useState<CompositeEditorPolicy>(() =>
    compositeEditorPolicyFromManifest(target.kind === 'composite' ? target.manifest : null)
  )
  // 单击只选中；契约面板由节点 info 按钮显式打开（与主画布 nodePanel store 一致）。
  const panelKind = useNodePanelStore((s) => s.kind)
  const panelShapeId = useNodePanelStore((s) => s.shapeId)
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const [activeCategory, setActiveCategory] = useState<{
    id: PaletteCategoryId
    top: number
  } | null>(null)
  const [preview, setPreview] = useState<{
    base: CompositeManifest | null
    next: CompositeManifest
    issues: CompositePublishValidationIssue[]
  } | null>(null)
  // 当前编辑基准：初始为入口传入的 manifest；「查看」旧版本会替换它。条目没有版本，恒为 null。
  const [base, setBase] = useState<CompositeManifest | null>(
    target.kind === 'composite' ? target.manifest : null
  )
  // NF-5.1（2026-11-30）：公开输入以显式定义为真值。null = 沿用基准 manifest 的 inputs；
  // 弹层里的增删改先落在 explicitInputs，保存成功后随 base 落盘并复位。
  const [explicitInputs, setExplicitInputs] = useState<CompositeInput[] | null>(null)
  const [inputsOpen, setInputsOpen] = useState(false)
  const inputsOpenRef = useRef(false)
  // 弹层用：以内部稳定 ID 表示的当前内部图；弹层打开时随用户改动刷新。
  const [planGraph, setPlanGraph] = useState<InputPlanGraph | null>(null)
  const [graphVersion, setGraphVersion] = useState(0)
  const internalIdByShape = useRef(new Map<string, string>())
  const initialized = useRef(false)
  const loadingManifest = useRef(false)
  const flyoutTimer = useRef<number | null>(null)
  // 与主画布一致：二级菜单鱼眼特效 + 从二级菜单直接拖出节点。
  const nodeFlyoutRef = useRef<HTMLDivElement | null>(null)
  const [nodeDrag, setNodeDrag] = useState<{ type: string; x: number; y: number } | null>(null)
  const suppressPickRef = useRef(false)
  const nodeFlyoutMagnify = useDockMagnify(nodeFlyoutRef, {
    direction: 'vertical',
    maxScale: 1.28,
    range: 64,
    maxTranslate: 3
  })
  const providers = useGatewayStore((state) => state.providers)
  // 发布目标版本由入口按最新发布自动递增，不提供手填，避免同版本覆盖被拒。
  const version = base?.version ?? ''

  // 编辑期间隐藏 Windows 标题栏覆盖按钮（最小化/最大化/关闭），退出恢复。
  useEffect(() => {
    void window.api.setTitleBarOverlay(false)
    return () => {
      void window.api.setTitleBarOverlay(true)
    }
  }, [])

  /**
   * 初始视图固定 100%：此前用 zoomToFit，内容一多就自动缩到 92%/160%（用户反馈
   * 打开即不是 100%）。这里只把内容居中，不改缩放倍率。
   */
  const resetViewport = (instance: Editor): void => {
    const bounds = instance.getCurrentPageBounds()
    if (!bounds) {
      instance.setCamera({ x: 0, y: 0, z: 1 })
      return
    }
    const viewport = instance.getViewportScreenBounds()
    instance.setCamera({
      x: viewport.w / 2 - bounds.center.x,
      y: viewport.h / 2 - bounds.center.y,
      z: 1
    })
  }

  /** 把一份 manifest 铺进编辑器：清空旧形状、重建节点与连线、固定内部 ID。 */
  const loadManifestIntoEditor = async (instance: Editor, m: CompositeManifest): Promise<void> => {
    loadingManifest.current = true
    const nestedManifests = await resolveCompositeEditorManifestCache(m, async ({ capabilityId, version }) => {
      const result = await window.api.composite.versionGet({ capabilityId, version })
      return result.ok && result.data
        ? { manifest: result.data.manifest, contentHash: result.data.contentHash }
        : null
    })
    if (instance.isDisposed) return
    instance.deleteShapes(instance.getCurrentPageShapes().map((shape) => shape.id))
    internalIdByShape.current.clear()
    const shapeByNode = new Map<string, TLShapeId>()
    for (const node of m.graph.nodes) {
      const id = createShapeId()
      shapeByNode.set(node.id, id)
      internalIdByShape.current.set(id, node.id)
      const nestedManifest = nestedManifests.get(node.id)
      instance.createShape<NodeCardShape>({
        id,
        type: 'node-card',
        x: node.dx,
        y: node.dy,
        meta: {
          compositeNodeId: node.id,
          ...(nestedManifest ? { compositeManifest: nestedManifest } : {})
        } as never,
        props: {
          nodeType: node.nodeType as NodeCardShape['props']['nodeType'],
          title: node.title,
          w: node.w,
          h: node.h,
          text: node.text ?? '',
          config: node.config ?? '',
          mediaId: node.mediaRefs?.[0]?.mediaId ?? '',
          mediaPath: node.mediaRefs?.[0]?.mediaPath ?? '',
          mediaMime: node.mediaRefs?.[0]?.mime ?? ''
        }
      })
    }
    const failedEdges: string[] = []
    for (const edge of m.graph.edges) {
      const from = shapeByNode.get(edge.from.nodeId)
      const to = shapeByNode.get(edge.to.nodeId)
      if (!from || !to) {
        failedEdges.push(`${edge.from.nodeId}.${edge.from.portId} -> ${edge.to.nodeId}.${edge.to.portId}`)
        continue
      }
      if (!createEdge(
        instance,
        { shapeId: from, portId: edge.from.portId },
        { shapeId: to, portId: edge.to.portId },
        false,
        edge.order
      )) {
        failedEdges.push(`${edge.from.nodeId}.${edge.from.portId} -> ${edge.to.nodeId}.${edge.to.portId}`)
      }
    }
    if (failedEdges.length > 0) {
      throw new Error(`内部连线无法恢复，已阻止保存以避免丢线：${failedEdges.join('；')}`)
    }
    resetViewport(instance)
    loadingManifest.current = false
  }

  const reportLoadFailure = (cause: unknown): void => {
    loadingManifest.current = false
    setLoadFailed(true)
    const message = cause instanceof Error ? cause.message : String(cause)
    setIssues([message])
    toast(message)
  }

  // 公开输入弹层的数据源：当前内部图，节点以内部稳定 ID 表示。为尚无 ID 的节点预分配，
  // 保证弹层里添加/转换的输入 targets 与保存后的内部图一致（构建器会复用这批 ID）。
  const refreshPlanGraph = useCallback((): void => {
    if (!editor) return
    const graph = deriveGraph(editor)
    graph.nodes.forEach((node) => {
      if (!internalIdByShape.current.has(node.id)) {
        internalIdByShape.current.set(node.id, `n-${crypto.randomUUID().slice(0, 8)}`)
      }
    })
    const plan = inputPlanGraphFromCanvas({
      nodes: graph.nodes,
      edges: graph.edges,
      selectedNodeIds: graph.nodes.map((node) => node.id)
    })
    setPlanGraph(remapInputPlanGraph(plan, (id) => internalIdByShape.current.get(id) ?? id))
  }, [editor])

  // 弹层打开期间，用户的每次图改动都刷新候选（关闭时不刷新，避免拖动节点时无谓重算）。
  useEffect(() => {
    inputsOpenRef.current = inputsOpen
    if (inputsOpen) refreshPlanGraph()
  }, [inputsOpen, graphVersion, refreshPlanGraph])

  useEffect(() => {
    if (!editor || initialized.current) return
    initialized.current = true
    if (target.kind === 'template') {
      // 条目按「铺到画布」同一条路径载入：节点属性、媒体清空与旧连线的端口推断都与
      // 画布套用一致——编辑页里看到的就是套用后的样子。不能照搬 manifest 的载入方式：
      // createEdge 对不上端口会静默不建线，老条目（连线没有端口 ID）会打开即丢线。
      addNodeLibraryEntry(editor, target.template, false)
      resetViewport(editor)
    } else if (base) {
      void loadManifestIntoEditor(editor, base).catch(reportLoadFailure)
    }
    // 初始化完成后才监听用户改动，避免把恢复快照本身记为未保存修改。
    const unsubscribeDirty = editor.store.listen(() => {
      if (loadingManifest.current) return
      setDirty(true)
      if (inputsOpenRef.current) setGraphVersion((value) => value + 1)
    }, {
      scope: 'document',
      source: 'user'
    })
    return () => {
      unsubscribeDirty()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在编辑器首次挂载时铺一次初始快照
  }, [editor])

  // 退出编辑时关闭节点面板，避免契约面板状态泄漏回主画布。
  useEffect(() => () => useNodePanelStore.getState().close(), [])

  // 与主画布一致：捕获阶段接管双击——文本节点 inline 编辑、标题改名、媒体/JSON 桥接，
  // 其余一律阻止默认行为（tldraw 双击空白建文本框、双击节点误触发退出等都由此屏蔽）。
  useEffect(() => {
    const el = overlayRef.current
    if (!el) return
    const dispatchNodeDoubleClick = (body: HTMLElement, event: MouseEvent): void => {
      event.preventDefault()
      event.stopPropagation()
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
      const field = nodeTextField(target)
      const fieldShapeId = field?.closest<HTMLElement>('.node-card-wrap')?.dataset.nodeId
      if (field && fieldShapeId) {
        if (document.activeElement !== field) {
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
      const mediaBody = target.closest<HTMLElement>('[data-node-interactive="media-preview"]')
      if (mediaBody) {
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
      const nodeTitle = target.closest<HTMLElement>('[data-node-interactive="node-title"]')
      if (nodeTitle && nodeTitle.getAttribute('contenteditable') !== 'true') {
        event.preventDefault()
        event.stopPropagation()
        nodeTitle.dispatchEvent(new CustomEvent('canvas:edit-node-title'))
        return
      }
      const textBody = target.closest<HTMLElement>('[data-node-interactive="text-content"]')
      if (textBody) {
        event.preventDefault()
        event.stopPropagation()
        textBody.dispatchEvent(new CustomEvent('canvas:edit-text-node'))
      }
    }
    const onDblClickCapture = (event: MouseEvent): void => {
      if (!event.isTrusted) return
      onNodeDoubleClick(event)
      event.preventDefault()
      event.stopPropagation()
    }
    el.addEventListener('dblclick', onDblClickCapture, { capture: true })
    // 与主画布一致：禁用 tldraw 绘制类快捷键，避免误建文本/图形。
    const blockedTools = new Set(['a', 'd', 'e', 'g', 'h', 'i', 'k', 'l', 'n', 'r', 't'])
    const onKeyDownCapture = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement
      const typing =
        target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable
      if (typing || event.ctrlKey || event.metaKey || event.altKey) return
      if (!blockedTools.has(event.key.toLowerCase())) return
      event.preventDefault()
      event.stopPropagation()
      editor?.setCurrentTool('select')
    }
    el.addEventListener('keydown', onKeyDownCapture, { capture: true })
    return () => {
      el.removeEventListener('dblclick', onDblClickCapture, { capture: true })
      el.removeEventListener('keydown', onKeyDownCapture, { capture: true })
    }
  }, [editor])

  // 端口拉线落点：覆盖主画布回调，在本编辑器内完成连接；落空白则弹兼容节点菜单。
  useEffect(() => {
    if (!editor) return
    const finish = (r: ConnectionFinish): void => {
      const pagePt = editor.screenToPage(r.screenPt)
      const target = editor.getShapeAtPoint(pagePt, {
        hitInside: true,
        margin: NODE_PORT_OUTSET + 8,
        filter: (s) => s.type === 'node-card' && s.id !== r.from.shapeId && !s.isLocked
      })
      if (target) {
        const error =
          r.from.direction === 'in'
            ? tryConnectFromInput(editor, r.from, target.id, pagePt)
            : tryConnect(editor, r.from, target.id, pagePt)
        if (error) toast(error)
        else if ((r.from.memberIds?.length ?? 0) > 1)
          toast(`已批量连接 ${r.from.memberIds?.length} 个节点`)
        return
      }
      setMenu({
        x: r.screenPt.x,
        y: r.screenPt.y,
        source: r.from,
        startPage: editor.screenToPage(r.startPt)
      })
    }
    setConnectionFinishOverride(finish)
    return () => setConnectionFinishOverride(null)
  }, [editor])

  // 与主画布 createNodeAt 同规格：注册表默认尺寸/标题/初始配置（含模型绑定）。
  const addNode = (nodeType: string, screenX: number, screenY: number): TLShapeId | null => {
    if (!editor) return null
    const spec = getNodeType(nodeType)
    if (!spec) return null
    const point = editor.screenToPage({ x: screenX, y: screenY })
    const id = createShapeId()
    const internalId = `n-${crypto.randomUUID().slice(0, 8)}`
    internalIdByShape.current.set(id, internalId)
    editor.createShape<NodeCardShape>({
      id,
      type: 'node-card',
      x: point.x - spec.defaultSize.w / 2,
      y: point.y - spec.defaultSize.h / 2,
      meta: { compositeNodeId: internalId },
      props: {
        nodeType: spec.type as NodeCardShape['props']['nodeType'],
        title: spec.label,
        w: spec.defaultSize.w,
        h: spec.defaultSize.h,
        ...(spec.initialConfig
          ? {
              config: flowInitialConfig(
                spec.type,
                spec.initialConfig,
                useGatewayStore.getState().modelBindings
              )
            }
          : {}),
        // 生图节点沿用上次选择的供应商/模型（与主画布一致）。
        ...(spec.type === 'image-gen'
          ? { config: imageGenInitialConfig(useGatewayStore.getState().providers) ?? '' }
          : {})
      }
    })
    editor.select(id)
    return id
  }

  /** 左侧面板点选节点：落在当前视口中心；中心已被占就向右下找空位。
   *  旧实现固定落中心，新节点正好压在已有卡片下面，用户会以为"点了没反应"。 */
  const addNodeAtCenter = (nodeType: string): void => {
    if (!editor) return
    const spec = getNodeType(nodeType)
    if (!spec) return
    const center = editor.pageToScreen(editor.getViewportPageBounds().center)
    const { w, h } = spec.defaultSize
    const occupied = editor.getCurrentPageShapes().flatMap((shape) => {
      const bounds = editor.getShapePageBounds(shape)
      return bounds ? [bounds] : []
    })
    const step = 24
    for (let i = 0; i < 40; i += 1) {
      const screen = { x: center.x + i * step, y: center.y + i * step }
      const point = editor.screenToPage(screen)
      const box = { x: point.x - w / 2, y: point.y - h / 2, w, h }
      const overlaps = occupied.some(
        (b) =>
          box.x < b.x + b.w && box.x + box.w > b.x && box.y < b.y + b.h && box.y + box.h > b.y
      )
      if (!overlaps) {
        addNode(nodeType, screen.x, screen.y)
        return
      }
    }
    addNode(nodeType, center.x, center.y)
  }

  /** 与主画布同一交互：从二级菜单按住拖出，松手落在画布位置建节点。 */
  const startNodeDrag = (event: ReactPointerEvent<HTMLButtonElement>, nodeType: string): void => {
    const startX = event.clientX
    const startY = event.clientY
    let dragged = false
    const onMove = (ev: PointerEvent): void => {
      if (Math.abs(ev.clientX - startX) > 6 || Math.abs(ev.clientY - startY) > 6) dragged = true
      setNodeDrag({ type: nodeType, x: ev.clientX, y: ev.clientY })
    }
    const onUp = (ev: PointerEvent): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      setNodeDrag(null)
      if (!dragged) return
      // 拖拽建节点后抑制随后的 click，避免再在视口中心建一个。
      suppressPickRef.current = true
      window.setTimeout(() => {
        suppressPickRef.current = false
      }, 0)
      addNode(nodeType, ev.clientX, ev.clientY)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const buildManifest = (): {
    manifest: CompositeManifest
    issues: string[]
  } => {
    // 两个调用方（保存草稿/另存为新版本）都先判过 editor；base 为 null 只可能是条目，
    // 而条目没有这两个入口。
    if (!editor || !base) throw new Error('没有可保存的节点流内容')
    if (loadFailed) throw new Error('内部图恢复失败，请修复版本引用或端口后重试')
    const graph = deriveGraph(editor)
    const result = buildCompositeManifestFromEditor({
      manifest: base,
      nodes: graph.nodes,
      edges: graph.edges,
      internalIdByShapeId: internalIdByShape.current,
      nextInternalId: () => `n-${crypto.randomUUID().slice(0, 8)}`,
      // NF-5.1：弹层里未保存的显式输入优先；否则沿用基准 manifest 的 inputs。
      explicitInputs: explicitInputs ?? base.inputs
    })
    // 把本次分配的稳定 ID 写回会话映射，后续保存不会再次重排。
    graph.nodes.forEach((node, index) => {
      const assigned = result.manifest.graph.nodes[index]?.id
      if (assigned) internalIdByShape.current.set(node.id, assigned)
    })
    const nextIssues = result.issues.map((item) => `${item.path}: ${item.message}`)
    // 输入清理说明（目标失效被移除）不阻断保存，但要让用户看见。
    setIssues([...nextIssues, ...result.notes.map((note) => `提示：${note}`)])
    const manifest = applyCompositeEditorPolicy(
      { ...result.manifest, version },
      policy
    )
    return {
      manifest,
      issues: nextIssues
    }
  }

  // 保存：写入草稿，不产生新版本；下次「编辑 / 编辑节点」自动恢复。
  const saveDraft = async (): Promise<CompositeManifest | null> => {
    if (!editor || !base) return null
    setBusy(true)
    try {
      const built = buildManifest()
      // 草稿允许未接完的图，但结构必须可解析；可运行的完整校验留给另存为新版本。
      const saved = await window.api.composite.draftSave({
        manifest: built.manifest,
        expectedRevision: revision ?? 0
      })
      if (!saved.ok) throw new Error(saved.error.message)
      setRevision(saved.data.revision)
      // 连续保存必须以最近一次已落盘内容为基准，尤其不能回滚刚保存的运行策略。
      setBase(built.manifest)
      // 显式输入已随草稿落盘，复位为「沿用基准」。
      setExplicitInputs(null)
      setDirty(false)
      topNotice('已保存，下次编辑会自动恢复')
      return built.manifest
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      setIssues((current) => [...current, message])
      toast(message)
      return null
    } finally {
      setBusy(false)
    }
  }

  // 条目的保存：把编辑页当前内部图原位写回条目（名称、创建时间不变），没有草稿与版本。
  const saveTemplateEntry = async (): Promise<void> => {
    if (!editor || target.kind !== 'template') return
    setBusy(true)
    try {
      await useWorkflowStore.getState().update(target.template.id, templatePayloadFromGraph(deriveGraph(editor)))
      setDirty(false)
      topNotice(`已保存，「${target.template.name}」的内容已更新`)
      onSaved()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      setIssues((current) => [...current, message])
      toast(message)
    } finally {
      setBusy(false)
    }
  }

  // 另存为新版本：完整校验 + 发布预览，确认后发布不可变新版本。
  const publish = async (): Promise<void> => {
    if (!editor || !capability) return
    setBusy(true)
    setIssues([])
    try {
      const built = buildManifest()
      const next = built.manifest
      if (built.issues.length > 0) throw new Error('内部图存在结构问题，请先修复')
      const latest = capability.latestVersion
      if (latest && Number.parseInt(next.version, 10) <= Number.parseInt(latest, 10))
        throw new Error(`新版本必须高于当前最新发布 v${versionLabel(latest)}`)
      const validated = await window.api.composite.validate({ manifest: next })
      const validationIssues: CompositePublishValidationIssue[] = validated.ok
        ? validated.data.issues
        : [
            {
              code: 'VALIDATE_FAILED',
              path: 'composite.validate',
              message: validated.error.message
            }
          ]
      // 发布预览（W2-B）：基准取最新发布快照，差异复用实例升级同一预检函数。
      let baseManifest: CompositeManifest | null = null
      if (latest) {
        const result = await window.api.composite.versionGet({
          capabilityId: capability.id,
          version: latest
        })
        if (result.ok && result.data) baseManifest = result.data.manifest
      }
      setPreview({ base: baseManifest, next, issues: validationIssues })
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      setIssues((current) => (current.length > 0 ? current : [message]))
      toast(message)
    } finally {
      setBusy(false)
    }
  }

  const confirmPublish = async (): Promise<void> => {
    if (!preview) return
    setBusy(true)
    try {
      const next = preview.next
      const saved = await window.api.composite.draftSave({
        manifest: next,
        expectedRevision: revision ?? 0
      })
      if (!saved.ok) throw new Error(saved.error.message)
      setRevision(saved.data.revision)
      const published = await window.api.composite.publish({
        manifest: next,
        expectedRevision: saved.data.revision
      })
      if (!published.ok) throw new Error(published.error.message)
      setDirty(false)
      setPreview(null)
        topNotice(`已另存为「${next.name}」v${versionLabel(next.version)}`)
        onSaved()
        onClose()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      // 发布失败保留草稿并回到编辑器展示问题。
      setPreview(null)
      setIssues((current) => (current.length > 0 ? current : [message]))
      toast(message)
    } finally {
      setBusy(false)
    }
  }

  // 取消 = 立即退出编辑，不做二次确认（用户裁决 2026-11-11）。
  const requestClose = (): void => {
    onClose()
  }

  // ---- NF-5.1 公开输入弹层：数据与操作 ----
  const workingInputs = explicitInputs ?? base?.inputs ?? EMPTY_INPUTS
  const addablePorts = planGraph ? exposablePortsForGraph(planGraph, workingInputs) : []
  const peelableSources = planGraph ? analyzeCompositeInputCandidates(planGraph).peelableSources : []
  const describeTargets = (input: CompositeInput): string => {
    if (!planGraph) return ''
    return input
      .targets.map((target) => {
        const node = planGraph.nodes.find((item) => item.id === target.nodeId)
        const port = node?.ports.find((item) => item.id === target.portId)
        return node && port ? `${node.title} · ${port.name}` : '目标已失效（保存时移除）'
      })
      .join('；')
  }
  const updateInputs = (next: CompositeInput[]): void => {
    setExplicitInputs(next)
    setDirty(true)
  }
  const patchInput = (
    id: string,
    patch: Partial<Pick<CompositeInput, 'label' | 'required' | 'cardinality' | 'defaultValue'>>
  ): void => {
    updateInputs(workingInputs.map((input) => (input.id === id ? { ...input, ...patch } : input)))
  }
  const removeInput = (id: string): void => {
    updateInputs(workingInputs.filter((input) => input.id !== id))
  }
  const addPortInput = (candidate: PortExposureCandidate): void => {
    const used = new Set(workingInputs.map((input) => input.id))
    const input: CompositeInput = {
      id: uniquePublicPortId(toPublicPortId(`${candidate.nodeTitle}-${candidate.portName}`), used),
      label: candidate.defaultLabel,
      type: candidate.type,
      required: candidate.required,
      cardinality: candidate.cardinality,
      ...(candidate.schemaRef ? { schemaRef: { ...candidate.schemaRef } } : {}),
      targets: [{ nodeId: candidate.nodeId, portId: candidate.portId }]
    }
    updateInputs([...workingInputs, input])
  }
  // 「转为外部输入」：删掉源卡，把它原来的下游目标交由一个公开输入接管（常量→变量）。
  const peelSource = (candidate: PeelableSourceCandidate): void => {
    if (!editor) return
    const draft = inputDraftForPeeledSource(candidate, workingInputs)
    if (!draft) {
      toast('这张源卡没有可接管的下游输入端口，或目标已被其他公开输入占用')
      return
    }
    const shapeEntry = [...internalIdByShape.current.entries()].find(
      ([, internalId]) => internalId === candidate.nodeId
    )
    if (!shapeEntry) return
    editor.deleteShapes([shapeEntry[0] as TLShapeId])
    updateInputs([...workingInputs, toCompositeInput(draft)])
    topNotice(`「${candidate.title}」已转为外部输入「${draft.label}」`)
  }

  // 与主画布一致：右键空白弹创建菜单，右键节点弹节点操作菜单。
  const handleContextMenu = (event: React.MouseEvent): void => {
    const target = event.target as HTMLElement
    if (
      target.closest('.node-palette') ||
      target.closest('.canvas-dock') ||
      target.closest('.node-contract-panel') ||
      target.closest('.nf-action-bar')
    )
      return
    if (!target.closest('.tl-canvas')) return
    event.preventDefault()
    // portal 事件会沿 React 树冒泡到主画布 wrapper 的 onContextMenu，
    // 不阻断会在主画布同时弹出一份创建菜单。
    event.stopPropagation()
    if (!editor || busy) return
    const hit = editor.getShapeAtPoint(editor.screenToPage({ x: event.clientX, y: event.clientY }), {
      hitInside: true,
      margin: 4,
      filter: (shape) => shape.type === 'node-card'
    })
    if (hit?.type === 'node-card') {
      const selected = editor
        .getSelectedShapeIds()
        .filter((id) => editor.getShape(id)?.type === 'node-card')
      const ids = selected.includes(hit.id) ? selected : [hit.id]
      if (!selected.includes(hit.id)) editor.select(hit.id)
      setNodeMenu({ x: event.clientX, y: event.clientY, ids })
      return
    }
    setMenu({ x: event.clientX, y: event.clientY })
  }

  // 左侧面板：与主画布同一份分类/节点数据与样式（鱼眼 Dock + 右侧展开列表）。
  const paletteCategories = DEFAULT_PALETTE_CATEGORY_ORDER.filter(
    (category) => nodesForPaletteCategory(allNodeTypes(), category).length > 0
  )
  const openCategory = (category: PaletteCategoryId, target: HTMLElement): void => {
    if (flyoutTimer.current !== null) {
      window.clearTimeout(flyoutTimer.current)
      flyoutTimer.current = null
    }
    setActiveCategory({
      id: category,
      // 与主画布一致：以按钮中心线校准首个二级项，并夹在窗口内。
      top: Math.max(
        12,
        Math.min(target.getBoundingClientRect().top + target.getBoundingClientRect().height / 2 - 16, window.innerHeight - 220)
      )
    })
  }
  const scheduleFlyoutClose = (): void => {
    if (flyoutTimer.current !== null) window.clearTimeout(flyoutTimer.current)
    flyoutTimer.current = window.setTimeout(() => setActiveCategory(null), 180)
  }
  const keepFlyout = (): void => {
    if (flyoutTimer.current !== null) {
      window.clearTimeout(flyoutTimer.current)
      flyoutTimer.current = null
    }
  }
  const flyoutNodes = activeCategory
    ? nodesForPaletteCategory(allNodeTypes(), activeCategory.id)
    : []

  // 侧栏祖先会形成层叠上下文，fixed overlay 若留在原处会被主顶栏盖住头部按钮；
  // 挂到 body 保证全屏编辑始终位于最上层。
  // 壳走 ModalShell 的全屏档：portal、层级与页内事件隔离沿用统一壳，但真·铺满窗口，
  // 不显示统一标题栏与右上角 X——顶栏是自有的纯黑顶栏（2026-11-23 用户裁决恢复；
  // 11-21 弹窗统一时曾被并进 XL 弹窗档）。取消=立即退出，不做遮罩/Esc 关闭防误退。
  const heading = target.kind === 'template' ? target.template.name : (base?.name ?? '')
  return (
    <ModalShell
      size="fullscreen"
      hideHeader
      title={heading}
      ariaLabel={heading}
      bodyClassName="modal-shell-body--flush"
      onClose={requestClose}
      closeOnEscape={false}
      closeOnOverlay={false}
    >
      <div className="composite-canvas-overlay" ref={overlayRef} onContextMenu={handleContextMenu}>
        {capability && <span hidden>{capability.id}</span>}
        {/* 顶栏仅显示名称，其余控件在画布底部（用户裁决 2026-11-11）；整条顶栏纯黑，
            与窗口右上角按钮连成一色（用户裁决 2026-11-16）。 */}
        <header className="composite-canvas-topbar">
          <div className="composite-canvas-heading">
            <h2 id="composite-canvas-title" title={heading}>
              {heading}
            </h2>
          </div>
        </header>
        <div className="composite-canvas-workspace">
        <div className="composite-canvas-stage">
          <Tldraw
            shapeUtils={[NodeCardUtil, CarrierArrowUtil, BackdropShapeUtil]}
            components={EMPTY_COMPONENTS as never}
            onMount={(instance) => {
              // 与主画布一致的深色主题；背景点阵由 composite-editor.css 统一去除。
              instance.user.updateUserPreferences({ colorScheme: 'dark' })
              instance.setCurrentTool('select')
              setEditor(instance)
            }}
          />
          {editor && <DataEdgeLayer editor={editor} interactive={false} />}
          {editor && <CompositeFanInOrder editor={editor} disabled={busy} />}
          <ConnectionLayer />

          {/* 左侧节点面板：与主画布同一套 Dock 分类 + 展开列表。 */}
          <div className="node-palette" onMouseLeave={scheduleFlyoutClose}>
            <div className="palette-node-scroll">
              <div className="palette-section palette-category-section">
                {paletteCategories.map((category) => {
                  const meta = PALETTE_CATEGORY_META[category]
                  const active = activeCategory?.id === category
                  return (
                    <button
                      key={category}
                      type="button"
                      className={`palette-item palette-category-item${active ? ' is-active' : ''}`}
                      aria-label={`展开${meta.label}节点`}
                      aria-expanded={active}
                      onPointerEnter={(event) => openCategory(category, event.currentTarget)}
                      onFocus={(event) => openCategory(category, event.currentTarget)}
                      onClick={(event) => openCategory(category, event.currentTarget)}
                    >
                      <span className="palette-icon" style={{ color: nodeIconColor(meta.color) }}>
                        <Icon name={meta.icon} size={20} strokeWidth={2} />
                      </span>
                      <span className="palette-label">{meta.shortLabel}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
          {activeCategory && (
            <div
              className="palette-node-flyout"
              style={{ left: 150, top: activeCategory.top }}
              onMouseEnter={keepFlyout}
              onMouseLeave={scheduleFlyoutClose}
            >
              <div
                className="palette-node-flyout-list scrollbar-hidden"
                ref={nodeFlyoutRef}
                onPointerMove={nodeFlyoutMagnify.onPointerMove}
                onPointerLeave={() => {
                  nodeFlyoutMagnify.onPointerLeave()
                  scheduleFlyoutClose()
                }}
              >
                {flyoutNodes.map((spec) => (
                  <button
                    key={spec.type}
                    type="button"
                    className="palette-item palette-node-item"
                    aria-label={`添加${spec.label}节点`}
                    onClick={() => {
                      if (suppressPickRef.current) return
                      addNodeAtCenter(spec.type)
                      setActiveCategory(null)
                    }}
                    onPointerDown={(event) => startNodeDrag(event, spec.type)}
                  >
                    <span
                      className="palette-icon"
                      style={{
                        color: nodeIconColor(spec.color),
                        ['--palette-accent' as string]: spec.color
                      }}
                    >
                      <Icon name={spec.icon} size={20} strokeWidth={2} />
                    </span>
                    <span className="palette-label">{spec.label}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 左下角：与主画布同一份小地图 + 缩放控制坞。 */}
          <CanvasBottomDock editor={editor} />

          {/* 拖拽预览：与主画布同一个 .add-drag-ghost 样式。 */}
          {nodeDrag && (
            <div
              className="add-drag-ghost"
              style={{ left: nodeDrag.x + 14, top: nodeDrag.y + 14 }}
            >
              {getNodeType(nodeDrag.type) && (
                <Icon name={getNodeType(nodeDrag.type)!.icon} size={16} />
              )}{' '}
              {getNodeType(nodeDrag.type)?.label}
            </div>
          )}

          {menu && (
            <NodeCreateMenu
              x={menu.x}
              y={menu.y}
              minimal
              source={menu.source ?? null}
              onPick={(choice) => {
                const source = menu.source
                const id = addNode(choice.type, menu.x, menu.y)
                setMenu(null)
                // 拉线到空白建节点：与主画布一致，建节点后自动接上源端口。
                if (source && id && editor) {
                  const error =
                    source.direction === 'in'
                      ? tryConnectFromInput(editor, source, id)
                      : tryConnect(editor, source, id)
                  if (error) toast(`未连线：${error}`)
                }
              }}
              onTemplate={() => setMenu(null)}
              onUpload={() => setMenu(null)}
              onGallery={() => setMenu(null)}
              onClose={() => setMenu(null)}
            />
          )}
          {editor && menu?.source && menu.startPage && (
            <PendingConnectionLayer
              editor={editor}
              startPage={menu.startPage}
              endPt={{ x: menu.x, y: menu.y }}
              from={menu.source}
            />
          )}
        </div>
        {editor && panelKind === 'contract' && panelShapeId && editor.getShape(panelShapeId) && (
          <NodeContractPanel
            editor={editor}
            projectId={projectId}
            providers={providers}
            onClose={() => useNodePanelStore.getState().close()}
          />
        )}
        {editor && nodeMenu && (
          <NodeContextMenu
            editor={editor}
            ids={nodeMenu.ids}
            x={nodeMenu.x}
            y={nodeMenu.y}
            onClose={() => setNodeMenu(null)}
          />
        )}
        {/* 动作簇与历史弹层挂在 workspace 层：右侧节点面板开合会改变 stage 宽度，
            若锚定 stage，按钮会在 pointerdown→pointerup 之间位移导致点击落空。 */}
        <div className="nf-action-bar" role="group" aria-label="节点流编辑动作">
          {capability && (
            <button
              type="button"
              className="nf-btn ghost"
              data-testid="nf-inputs-toggle"
              aria-expanded={inputsOpen}
              disabled={busy || !editor}
              title="定义实例运行时要传入的输入；固定素材留在内部图（NF-5.1：常量在流内，变量在流外）"
              onClick={() => {
                setPolicyOpen(false)
                setInputsOpen(true)
              }}
            >
              <Icon name="upload" size={14} /> 公开输入{workingInputs.length > 0 ? ` (${workingInputs.length})` : ''}
            </button>
          )}
          <button
            type="button"
            className="nf-btn ghost"
            disabled={busy}
            title="分支失败策略与内部并发（NF-8.4 / NF-8.5）"
            onClick={() => {
              setInputsOpen(false)
              setPolicyOpen(true)
            }}
          >
            <Icon name="settings" size={14} /> 运行策略
          </button>
          {capability && (
            <button
              type="button"
              className="nf-btn ghost"
              disabled={busy}
              title="查看历史版本，可载入或切换为旧版本"
              onClick={() => setShowVersions(true)}
            >
              <Icon name="history" size={14} /> 历史版本
            </button>
          )}
          <button
            type="button"
            className="nf-btn ghost"
            disabled={busy || !editor}
            title={
              capability
                ? '暂存当前内容，下次编辑自动恢复；不产生新版本'
                : '保存会直接覆盖这个节点流的节点与连线'
            }
            onClick={() => void (capability ? saveDraft() : saveTemplateEntry())}
          >
            <Icon name="check" size={14} /> 保存
          </button>
          {capability && (
            <button
              type="button"
              className="nf-btn primary"
              disabled={busy || !editor}
              title={`以当前内容发布不可变的新版本 v${versionLabel(version)}`}
              onClick={() => void publish()}
            >
              <Icon name="spark" size={14} />
              {busy ? '处理中…' : '另存为新版本'}
            </button>
          )}
          <button
            type="button"
            className="nf-btn ghost"
            disabled={busy}
            title="退出编辑，返回画布"
            onClick={requestClose}
          >
            取消
          </button>
        </div>
        {policyOpen && (
          <div className="nf-policy-pop" role="dialog" aria-label="运行策略">
            <header>
              <strong>运行策略</strong>
              <button type="button" className="nf-btn ghost" onClick={() => setPolicyOpen(false)}>
                完成
              </button>
            </header>
            <label>
              <span>分支失败策略</span>
              <select
                value={policy.onBranchFailure}
                onChange={(event) => {
                  setPolicy({
                    ...policy,
                    onBranchFailure: event.target.value as 'fail-fast' | 'continue'
                  })
                  setDirty(true)
                }}
              >
                <option value="fail-fast">fail-fast：任一失败即停止认领新节点</option>
                <option value="continue">continue：无关分支继续，失败分支下游不调度</option>
              </select>
            </label>
            <label>
              <span>内部并发</span>
              <select
                value={policy.maxConcurrency}
                onChange={(event) => {
                  setPolicy({ ...policy, maxConcurrency: Number(event.target.value) })
                  setDirty(true)
                }}
              >
                {[1, 2, 3, 4].map((value) => (
                  <option key={value} value={value}>
                    {value}
                    {value === 1 ? '（串行）' : ' 路'}
                  </option>
                ))}
              </select>
            </label>
            <p>并发只作用于无依赖关系的就绪节点；结果聚合顺序与完成顺序无关。保存或另存后生效。</p>
          </div>
        )}
        {/* NF-5.1 公开输入弹层：显式定义实例运行时要传入的变量；增删改即时生效，保存/另存时落盘。 */}
        {capability && inputsOpen && (
          <div className="nf-inputs-pop" role="dialog" aria-label="公开输入" data-testid="nf-inputs-pop">
            <header>
              <strong>
                公开输入 <span className="nf-inputs-count">{workingInputs.length}</span>
              </strong>
              <button type="button" className="nf-btn ghost" onClick={() => setInputsOpen(false)}>
                完成
              </button>
            </header>
            <p className="nf-inputs-note">
              常量在流内，变量在流外：实例每次运行要更换的图片、文本在这里公开；固定素材留在内部图即可。
              没有公开输入时实例一键直接运行。
            </p>
            <div className="nf-inputs-list scrollbar-hidden" data-testid="nf-inputs-current">
              {workingInputs.length === 0 && <p className="nf-inputs-empty">暂无公开输入</p>}
              {workingInputs.map((input) => (
                <div className="nf-input-row" key={input.id} data-testid={`nf-input-${input.id}`}>
                  <input
                    className="nf-input-label"
                    maxLength={80}
                    value={input.label}
                    aria-label="输入名称"
                    onChange={(event) => patchInput(input.id, { label: event.target.value })}
                  />
                  <span className="nf-chip">{COMPOSITE_PORT_TYPE_LABELS[input.type]}</span>
                  <span className="nf-chip">{input.cardinality === 'many' ? '多值' : '单值'}</span>
                  <label className="nf-check">
                    <input
                      type="checkbox"
                      checked={input.required}
                      onChange={(event) => patchInput(input.id, { required: event.target.checked })}
                    />
                    必填
                  </label>
                  <button
                    type="button"
                    className="nf-icon-btn"
                    aria-label={`删除公开输入 ${input.label}`}
                    onClick={() => removeInput(input.id)}
                  >
                    <Icon name="close" size={12} />
                  </button>
                  {(input.type === 'text' || input.type === 'markdown') && (
                    <input
                      className="nf-input-default"
                      data-testid={`nf-input-default-${input.id}`}
                      maxLength={2000}
                      value={input.defaultValue === undefined ? '' : String(input.defaultValue)}
                      placeholder="默认值（不填则每次使用时手动提供）"
                      onChange={(event) =>
                        patchInput(input.id, {
                          defaultValue: event.target.value === '' ? undefined : event.target.value
                        })
                      }
                    />
                  )}
                  <span className="nf-input-targets">{describeTargets(input)}</span>
                </div>
              ))}
            </div>
            {addablePorts.length > 0 && (
              <section className="nf-inputs-section">
                <h5>添加内部节点的输入端口</h5>
                <div className="nf-inputs-list scrollbar-hidden" data-testid="nf-inputs-addable">
                  {addablePorts.map((candidate) => (
                    <div className="nf-candidate-row" key={candidate.key}>
                      <span className="nf-candidate-label" title={`${candidate.nodeTitle} · ${candidate.portName}`}>
                        {candidate.nodeTitle} · {candidate.portName}
                      </span>
                      <span className="nf-chip">{COMPOSITE_PORT_TYPE_LABELS[candidate.type]}</span>
                      {candidate.mustExpose && <span className="nf-chip is-warn">必填未接线</span>}
                      <button type="button" className="nf-btn ghost" onClick={() => addPortInput(candidate)}>
                        公开
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}
            {peelableSources.length > 0 && (
              <section className="nf-inputs-section">
                <h5>源卡转为外部输入</h5>
                <div className="nf-inputs-list scrollbar-hidden" data-testid="nf-inputs-peelable">
                  {peelableSources.map((candidate) => (
                    <div className="nf-candidate-row" key={candidate.nodeId}>
                      <span className="nf-candidate-label" title={candidate.title}>
                        {candidate.title}
                      </span>
                      <span className="nf-chip">{PEELABLE_SOURCE_TYPE_LABELS[candidate.nodeType]}</span>
                      <span className="nf-chip">{candidate.hasContent ? '有内容' : '空'}</span>
                      <button
                        type="button"
                        className="nf-btn ghost"
                        disabled={Boolean(candidate.blockedReason)}
                        title={candidate.blockedReason ?? '从内部图移除这张卡，运行实例时再传入'}
                        onClick={() => peelSource(candidate)}
                      >
                        转为外部输入
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}
        {capability && showVersions && (
          <CompositeVersionSheet
            capability={capability}
            dirty={dirty}
            onClose={() => setShowVersions(false)}
            onLoadVersion={(loaded) => {
              if (!editor) return
              const nextBase: CompositeManifest = { ...loaded, version }
              setBase(nextBase)
              setExplicitInputs(null)
              setPolicy(compositeEditorPolicyFromManifest(nextBase))
              setLoadFailed(false)
              void loadManifestIntoEditor(editor, nextBase).catch(reportLoadFailure)
              setDirty(true)
            }}
            onSwitched={() => {
              onSaved()
              onClose()
            }}
          />
        )}
      </div>
      {issues.length > 0 && (
        <div className="composite-canvas-diagnostics" role="status">
          {issues.map((item) => (
            <span key={item} className="composite-canvas-warning">
              {item}
            </span>
          ))}
        </div>
      )}
      {preview && (
        <CompositePublishPreview
          capabilityName={base?.name ?? ''}
          baseManifest={preview.base}
          nextManifest={preview.next}
          validationIssues={preview.issues}
          busy={busy}
          onCancel={() => setPreview(null)}
          onConfirm={() => void confirmPublish()}
        />
      )}
      </div>
    </ModalShell>
  )
}
