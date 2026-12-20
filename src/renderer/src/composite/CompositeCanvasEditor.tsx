import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { createShapeId, Tldraw, useValue, type Editor, type TLShapeId } from 'tldraw'
import { disposePortOcclusionIndex, mountPortOcclusionIndex } from '../canvas/port-occlusion-index'
import { localTldrawAssets } from '../canvas/tldraw-assets'
import type { CompositeCapabilitySummary } from '@shared/composite/types'
import type { CompositeManifest } from '@shared/composite/manifest'
import type { CanvasEdge } from '@shared/types'
import {
  analyzeCompositeInputCandidates,
  inputPlanGraphFromCanvas,
  remapInputPlanGraph,
  type InputPlanGraph
} from '@shared/composite/input-plan'
import { CompositeSaveSettings, SaveSectionsNav } from './CompositeSaveSettings'
import { planSaveInputs, type SaveInputChoices } from './save-inputs'
import { modalBtn } from '../components/modal-btn'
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
import { topNotice, useTopNoticeStore } from '../stores/topNotice'
import { buildCompositeManifestFromEditor, resolveCompositeEditorManifestCache } from './editor-manifest'
import {
  applyCompositeEditorPolicy,
  compositeEditorPolicyFromManifest,
  type CompositeEditorPolicy
} from './editor-policy'
import { CompositePublishImpact, PublishImpactShortcut } from './CompositePublishImpact'
import { CompositeVersionSheet } from './CompositeVersionSheet'
import './composite-editor.css'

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
 * - 顶栏显示流程名称、状态及保存入口；保存面板确认输入和运行方式。
 * - 取消即退出，不做二次确认（用户裁决 2026-11-11）；
 * - 历史版本从底部弹层查看，可载入旧版本或切换为旧版本；
 * - 编辑期间隐藏窗口标题栏控制钮，退出恢复；
 * - 保存 = 写入草稿（下次编辑自动恢复）；另存为新版本 = 发布不可变版本；
 * - 公开输入按端口显式确认；公开输出从内部图推导。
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
  const [publishedBaseline, setPublishedBaseline] = useState<CompositeManifest | null>(null)
  const [baselineFailed, setBaselineFailed] = useState(false)
  const baselineRequest = useRef(0)
  const [choices, setChoices] = useState<SaveInputChoices>({})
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
  // 当前编辑基准：初始为入口传入的 manifest；「查看」旧版本会替换它。条目没有版本，恒为 null。
  const [base, setBase] = useState<CompositeManifest | null>(
    target.kind === 'composite' ? target.manifest : null
  )
  // 弹层用：以内部稳定 ID 表示的当前内部图；弹层打开时随用户改动刷新。
  const [saveGraph, setSaveGraph] = useState<{ plan: InputPlanGraph; graph: ReturnType<typeof deriveGraph>; internalIds: ReadonlyMap<string, string> } | null>(null)
  const planGraph = saveGraph?.plan
  const internalIdByShape = useRef(new Map<string, string>())
  const initialized = useRef<Editor | null>(null)
  const [loadedManifestEditor, setLoadedManifestEditor] = useState<Editor | null>(null)
  const readyEditor = target.kind === 'template' ? editor : loadedManifestEditor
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
  const loadPublishedBaseline = useCallback(async (): Promise<void> => {
    const latest = capability?.latestVersion
    const request = ++baselineRequest.current
    setBaselineFailed(false)
    setPublishedBaseline(null)
    if (!capability || !latest) return
    try {
      const result = await window.api.composite.versionGet({ capabilityId: capability.id, version: latest })
      if (request !== baselineRequest.current) return
      if (!result.ok || !result.data) {
        setBaselineFailed(true)
        return
      }
      setPublishedBaseline(result.data.manifest)
    } catch {
      if (request === baselineRequest.current) setBaselineFailed(true)
    }
  }, [capability])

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
    const mapped = remapInputPlanGraph(plan, (id) => internalIdByShape.current.get(id) ?? id)
    setChoices({ dispositions: Object.fromEntries(
      analyzeCompositeInputCandidates(mapped).peelableSources.map((source) => [source.nodeId, 'keep-fixed'])
    ) })
    setPolicy(compositeEditorPolicyFromManifest(base))
    setIssues([])
    setSaveGraph({ plan: mapped, graph, internalIds: new Map(internalIdByShape.current) })
    void loadPublishedBaseline()
  }, [editor, base, loadPublishedBaseline])

  useEffect(() => {
    if (!editor || initialized.current === editor) return
    initialized.current = editor
    if (target.kind === 'template') {
      // 条目按「铺到画布」同一条路径载入：节点属性、媒体清空与旧连线的端口推断都与
      // 画布套用一致——编辑页里看到的就是套用后的样子。不能照搬 manifest 的载入方式：
      // createEdge 对不上端口会静默不建线，老条目（连线没有端口 ID）会打开即丢线。
      const { error } = addNodeLibraryEntry(editor, target.template, false)
      if (error) {
        toast(error)
        onClose()
        return
      }
      resetViewport(editor)
    } else if (base) {
      void loadManifestIntoEditor(editor, base)
        .then(() => {
          if (!editor.isDisposed) setLoadedManifestEditor(editor)
        })
        .catch(reportLoadFailure)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在编辑器首次挂载时铺一次初始快照
  }, [editor])

  useEffect(() => {
    if (!editor) return
    mountPortOcclusionIndex(editor)
    return () => { disposePortOcclusionIndex(editor) }
  }, [editor])

  // store.listen 在订阅时先刷新积压事件。等异步铺图真正完成后再订阅，
  // 单靠 loading 标记挡不住下一帧才到达的初始化事件。
  useEffect(() => {
    if (!readyEditor || readyEditor !== editor) return
    return editor.store.listen(() => {
      if (!loadingManifest.current) setDirty(true)
    }, { scope: 'document', source: 'user' })
  }, [editor, readyEditor])

  // 仅在仍处于初始视图时随窗口重排，用户已平移或缩放后不抢相机。
  useEffect(() => {
    if (!editor || readyEditor !== editor || dirty) return
    let initial = editor.getCamera()
    const observer = new ResizeObserver(() => {
      if (editor.isDisposed) return
      const camera = editor.getCamera()
      if (camera.z !== 1 || camera.x !== initial.x || camera.y !== initial.y) {
        observer.disconnect()
        return
      }
      resetViewport(editor)
      initial = editor.getCamera()
    })
    observer.observe(editor.getContainer())
    return () => observer.disconnect()
  }, [editor, readyEditor, dirty])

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
    peeledShapes: TLShapeId[]
    routedShapes: TLShapeId[]
    inputPlanIssues: string[]
    notes: string[]
  } => {
    // 两个调用方（保存草稿/另存为新版本）都先判过 editor；base 为 null 只可能是条目，
    // 而条目没有这两个入口。
    if (!editor || !base) throw new Error('没有可保存的节点流内容')
    if (loadFailed) throw new Error('内部图恢复失败，请修复版本引用或端口后重试')
    if (!saveGraph) throw new Error('请先打开保存设置')
    const { graph, plan: planGraph, internalIds } = saveGraph
    const { plan, inputs } = planSaveInputs(planGraph, choices, base.inputs)
    const peeled = new Set(plan.peeledNodeIds)
    const peeledShapes = graph.nodes.filter((node) => peeled.has(internalIds.get(node.id) ?? node.id)).map((node) => node.id)
    const peeledShapeIds = new Set<string>(peeledShapes)
    const routed = new Set(plan.routedNodeIds)
    const retainedNodes = graph.nodes.filter((node) => !peeledShapeIds.has(node.id))
      .map((node) => routed.has(internalIds.get(node.id) ?? node.id)
        ? { ...node, content: { kind: 'empty' as const } } : node)
    const result = buildCompositeManifestFromEditor({
      manifest: base,
      nodes: retainedNodes,
      edges: graph.edges,
      internalIdByShapeId: internalIds,
      nextInternalId: () => `n-${crypto.randomUUID().slice(0, 8)}`,
      explicitInputs: inputs
    })
    const inputPlanIssues = plan.issues.map((item) => item.message)
    const nextIssues = [...plan.issues, ...result.issues].map((item) => `${item.path}: ${item.message}`)
    const manifest = applyCompositeEditorPolicy(
      { ...result.manifest, version },
      policy
    )
    return {
      manifest,
      issues: nextIssues,
      peeledShapes: peeledShapes as TLShapeId[],
      routedShapes: graph.nodes.filter((node) => routed.has(internalIds.get(node.id) ?? node.id)).map((node) => node.id as TLShapeId),
      inputPlanIssues,
      notes: [...plan.warnings, ...result.notes]
    }
  }

  // 保存：写入草稿，不产生新版本；下次「编辑 / 编辑节点」自动恢复。
  const saveDraft = async (): Promise<CompositeManifest | null> => {
    if (!editor || !base) return null
    setBusy(true)
    try {
      const built = buildManifest()
      if (built.inputPlanIssues.length) throw new Error(built.inputPlanIssues.join('；'))
      // 草稿允许未接完的图，但结构必须可解析；可运行的完整校验留给另存为新版本。
      const saved = await window.api.composite.draftSave({
        manifest: built.manifest,
        expectedRevision: revision ?? 0
      })
      if (!saved.ok) throw new Error(saved.error.message)
      setRevision(saved.data.revision)
      // 连续保存必须以最近一次已落盘内容为基准，尤其不能回滚刚保存的运行策略。
      setBase(built.manifest)
      setIssues(built.notes)
      if (built.peeledShapes.length) editor.deleteShapes(built.peeledShapes)
      if (built.routedShapes.length)
        editor.updateShapes(built.routedShapes.map((id) => ({
          id, type: 'node-card' as const, props: { text: '' }
        })))
      setSaveGraph(null)
      setDirty(false)
      topNotice('草稿已保存，下次编辑会自动恢复')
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

  // 发布前完整校验，失败时在当前保存面板保留已填写的内容。
  const publish = async (): Promise<void> => {
    if (!editor || !capability) return
    const notice = useTopNoticeStore.getState()
    if (notice.msg === '草稿已保存，下次编辑会自动恢复') notice.clear()
    setBusy(true)
    setIssues([])
    try {
      const built = buildManifest()
      const next = built.manifest
      if (built.issues.length > 0) throw new Error(built.issues.join('；'))
      const validated = await window.api.composite.validate({ manifest: next })
      if (!validated.ok) throw new Error(validated.error.message)
      if (!validated.data.ok) throw new Error(validated.data.issues.map((item) => item.message).join('；'))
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
      if (!published.ok) throw new Error(`新版本暂未发布，修改已保存为草稿。${published.error.message}`)
      setDirty(false)
      topNotice(`已另存为「${next.name}」v${versionLabel(next.version)}`)
      onSaved()
      onClose()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      setIssues([message])
    } finally {
      setBusy(false)
    }
  }

  // 取消 = 立即退出编辑，不做二次确认（用户裁决 2026-11-11）。
  const requestClose = (): void => {
    onClose()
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

  // 侧栏祖先会形成层叠上下文，fixed overlay 若留在原处会被主顶栏盖住；
  // 挂到 body 保证全屏编辑始终位于最上层。
  // 壳走 ModalShell 的全屏档：portal、层级与页内事件隔离沿用统一壳，但真·铺满窗口，
  // 不显示统一标题栏与右上角 X——顶栏是自有的纯黑顶栏（2026-11-23 用户裁决恢复；
  // 11-21 弹窗统一时曾被并进 XL 弹窗档）。取消=立即退出，不做遮罩/Esc 关闭防误退。
  const savePreview = saveGraph && editor && base ? buildManifest() : null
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

        <header className="composite-canvas-topbar">
          <div className="composite-canvas-heading">
            <h2 id="composite-canvas-title" title={heading}>
              {heading}
            </h2>
            {capability && <span className="wf-save-hint">{dirty ? '有未保存修改' : revision ? '草稿' : '已发布'}</span>}
          </div>
        </header>
        <div className="composite-canvas-workspace">
        <div className="composite-canvas-stage">
          <Tldraw
            assetUrls={localTldrawAssets}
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
        {/* 锚定工作区，保持右侧节点面板开合时动作栏位置稳定。 */}
        <div className="nf-action-bar" role="group" aria-label="节点流编辑动作">
          {capability && (
            <button type="button" className="nf-btn ghost" disabled={busy} onClick={() => setShowVersions(true)}>
              <Icon name="history" size={14} /> 历史版本
            </button>
          )}
          <button type="button" className="nf-btn primary" data-testid="nf-save-open" disabled={busy || !editor || loadFailed}
            onClick={() => capability ? refreshPlanGraph() : void saveTemplateEntry()}>
            保存
          </button>
          <button type="button" className="nf-btn ghost" disabled={busy} title="退出编辑，返回画布" onClick={requestClose}>取消</button>
        </div>
        {capability && showVersions && (
          <CompositeVersionSheet
            capability={capability}
            dirty={dirty}
            onClose={() => setShowVersions(false)}
            onLoadVersion={(loaded) => {
              if (!editor) return
              const nextBase: CompositeManifest = { ...loaded, version }
              setBase(nextBase)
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
      {planGraph && (
        <ModalShell size="l" className="wf-save-modal" title="保存节点流" ariaLabel="保存节点流" bodyClassName="scrollbar-hidden" onClose={() => !busy && setSaveGraph(null)}
          closeOnEscape={!busy} closeOnOverlay={!busy}
          headerActions={<SaveSectionsNav />}
          footerLeft={issues.length > 0 ? (
            <div className="modal-error wf-save-feedback" role="alert">
              {[...new Set(issues)].map((message) => <p key={message}>{message}</p>)}
            </div>
          ) : publishedBaseline && savePreview ? <PublishImpactShortcut previous={publishedBaseline} next={savePreview.manifest} /> : null}
          footer={<>
            <button type="button" className={modalBtn('secondary')} disabled={busy} onClick={() => setSaveGraph(null)}>返回编辑</button>
            <button type="button" className={modalBtn('secondary')} disabled={busy}
              title="下次打开编辑时继续" onClick={() => void saveDraft()}>保存草稿</button>
            <button type="button" className={modalBtn('primary')}
              disabled={busy || Boolean(capability?.latestVersion && !publishedBaseline && !baselineFailed)}
              onClick={() => void publish()}>
              {busy ? '处理中…' : '发布新版本'}
            </button>
          </>}>
          <div className="wf-composite">
            <CompositeSaveSettings graph={planGraph} existing={base?.inputs} choices={choices} onChoices={setChoices}
              policy={policy} onPolicy={setPolicy} manifest={savePreview?.manifest} disabled={busy} />
            {capability && (
              <section className="wf-save-section" aria-label="版本与标识" tabIndex={-1}>
                <h3>版本与标识</h3>
                <ul className="wf-save-summary-list">
                  <li><span>节点流 ID</span><small>{capability.id}</small></li>
                  <li><span>新版本</span><small>{versionLabel(version)}</small></li>
                </ul>
              </section>
            )}
            {publishedBaseline && savePreview && (
              <CompositePublishImpact previous={publishedBaseline} next={savePreview.manifest} />
            )}
            {!publishedBaseline && capability?.latestVersion && (
              <section className="wf-save-section" aria-label="发布影响">
                <p className="wf-save-hint">
                  {baselineFailed ? '暂时无法显示升级影响。已有实例继续使用原版本。' : '正在检查新版本的影响…'}
                </p>
                {baselineFailed && (
                  <button type="button" className={modalBtn('secondary')} disabled={busy}
                    onClick={() => void loadPublishedBaseline()}>重新检查</button>
                )}
              </section>
            )}
            {savePreview?.notes.map((message) => <p className="wf-warning" key={message}>{message}</p>)}
          </div>
        </ModalShell>
      )}
      </div>
    </ModalShell>
  )
}
