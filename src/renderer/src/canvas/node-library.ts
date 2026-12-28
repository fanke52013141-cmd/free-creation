import { createShapeId, type Editor, type TLShapeId } from 'tldraw'
import { isOfficialFlowId } from '@shared/official-flows'
import type { CompositeManifest } from '@shared/composite/manifest'
import { readCompositeInstanceRef, readCompositeManifest } from '@shared/composite/outputs'
import { initialConfigString } from './initial-node-config'
import { useGatewayStore } from '../stores/gateway'
import type { CompositeCapabilitySummary } from '@shared/composite/types'
import { prepareTimelineWrite, type TimelineMediaCatalog } from '@shared/timeline-document'
import { useMediaStore } from '../stores/media'
import { useAppStore } from '../stores/app'
import { toast } from '../stores/toast'
import { useConfirmStore } from '../stores/confirm'
import { getNodePorts, getNodeType } from '../nodes/registry'
import type { NodeCardShape } from './NodeCardShape'
import { createEdge, portPairCompatible } from './graph'
import { markUndoPoint } from './history'
import { templateNodeProps, type WorkflowTemplate } from '../stores/workflow'

/** Some old writers stored a bound visual provenance arrow exactly like a
 * portless data edge. There is no safe way to infer intention from its endpoints. */
export function unmarkedTemplateEdges(entry: WorkflowTemplate): string[] {
  const label = (index: number): string => entry.nodes[index]?.title || `节点 ${index + 1}`
  return entry.edges.flatMap((edge, i) => !edge.fromPort && !edge.toPort
    ? [`#${i + 1}  ${label(edge.fromIdx)} → ${label(edge.toIdx)}`] : [])
}

export async function reviewLegacyTemplate(entry: WorkflowTemplate): Promise<boolean> {
  const missing = unmarkedTemplateEdges(entry)
  if (!missing.length) return true
  return useConfirmStore.getState().confirm({
    title: '核对旧模板连线',
    message: `以下 ${missing.length} 条线没有端口记录，无法区分是数据线还是来源标记。本次不连接；如确有需要，可在画布手动重连。\n\n${missing.join('\n')}`,
    confirmText: '跳过这些线并继续',
    cancelText: '取消'
  })
}

/** The node-library edit action must not expand the template onto the main canvas. */
export async function openReviewedTemplateEditor(
  entry: WorkflowTemplate,
  openEditor: (entry: WorkflowTemplate) => void
): Promise<void> {
  if (!unmarkedTemplateEdges(entry).length || await reviewLegacyTemplate(entry)) openEditor(entry)
}

/** Add a saved node or connected node set to the current canvas view. */
export function addNodeLibraryEntry(
  editor: Editor,
  entry: WorkflowTemplate,
  markHistory = true,
  dropScreen?: { x: number; y: number }
): { nodeIds: TLShapeId[]; skippedEdges: number; error?: string } {
  // 先核完整批，不能插入前几个节点后才发现轨道素材属于别的项目。原模板保持不变。
  let media: TimelineMediaCatalog | undefined
  const prepared: WorkflowTemplate['nodes'] = []
  const official = isOfficialFlowId(entry.id)
  for (const original of entry.nodes) {
    let node = original
    if (official) {
      const spec = getNodeType(original.nodeType)
      if (!spec) return { nodeIds: [], skippedEdges: 0, error: '该模板包含当前版本不支持的节点。' }
      // The CLI/MCP graph-patch path uses exactly the same catalog and initial defaults.
      // Bindings are read locally at insertion; neither template browsing nor insertion executes anything.
      let patch: Record<string, unknown> | undefined
      if (original.config) {
        try {
          const parsed: unknown = JSON.parse(original.config)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
          patch = parsed as Record<string, unknown>
        } catch {
          return { nodeIds: [], skippedEdges: 0, error: '该模板节点配置无效，未插入画布。' }
        }
      }
      node = { ...original, config: initialConfigString(spec, patch, useGatewayStore.getState().modelBindings) }
    }
    if (node.nodeType !== 'timeline' || !node.text) {
      prepared.push(node)
      continue
    }
    const assets = useMediaStore.getState()
    const projectId = useAppStore.getState().currentProject?.id
    const ready = projectId && assets.projectId === projectId && assets.loaded && !assets.loadFailed
    media ??= new Map((ready ? assets.assets : []).map(asset => [asset.id, asset]))
    const result = prepareTimelineWrite(node.text, media)
    if (!result.ok) return {
      nodeIds: [], skippedEdges: 0,
      error: !ready && result.code === 'MEDIA_NOT_FOUND'
        ? '暂时无法核对轨道线素材，请先刷新当前项目素材库。'
        : result.reason
    }
    prepared.push({ ...node, text: result.text })
  }
  // 拖拽落点优先；没有落点时仍放在视口中心（搜索面板、加号按钮沿用）。
  const center = dropScreen
    ? editor.screenToPage({ x: dropScreen.x, y: dropScreen.y })
    : editor.getViewportPageBounds().center
  const nodeIds: TLShapeId[] = []
  let skippedEdges = 0

  if (markHistory) markUndoPoint(editor, 'before-apply-template')
  editor.run(() => {
    for (const node of prepared) {
      const id = createShapeId()
      nodeIds.push(id)
      editor.createShape({
        id,
        type: 'node-card',
        x: center.x + node.dx,
        y: center.y + node.dy,
        props: { ...templateNodeProps(node) }
      })
    }

    for (const edge of entry.edges) {
      const fromId = nodeIds[edge.fromIdx]
      const toId = nodeIds[edge.toIdx]
      if (!fromId || !toId || (!edge.fromPort && !edge.toPort)) {
        skippedEdges += 1
        continue
      }
      const fromShape = editor.getShape<NodeCardShape>(fromId)
      const toShape = editor.getShape<NodeCardShape>(toId)
      const fromSpec =
        fromShape?.type === 'node-card' ? getNodeType(fromShape.props.nodeType) : undefined
      const toSpec = toShape?.type === 'node-card' ? getNodeType(toShape.props.nodeType) : undefined
      const fromPorts = fromSpec && fromShape ? getNodePorts(fromSpec, fromShape).out : []
      const toPorts = toSpec && toShape ? getNodePorts(toSpec, toShape).in : []
      const fromPort = edge.fromPort
        ? fromPorts.find((port) => port.id === edge.fromPort)
        : fromPorts.length === 1
          ? fromPorts[0]
          : undefined
      const compatibleTargets = fromPort
        ? toPorts.filter((port) => portPairCompatible(fromPort, port))
        : []
      const toPort = edge.toPort
        ? compatibleTargets.find((port) => port.id === edge.toPort)
        : compatibleTargets.length === 1
          ? compatibleTargets[0]
          : undefined
      if (!fromPort || !toPort) {
        skippedEdges += 1
        continue
      }
      if (
        !createEdge(
          editor,
          { shapeId: fromId, portId: fromPort.id },
          { shapeId: toId, portId: toPort.id },
          false,
          edge.connectOrder
        )
      ) {
        skippedEdges += 1
      }
    }
  })

  if (markHistory) markUndoPoint(editor, 'apply-template')
  return { nodeIds, skippedEdges }
}

export async function insertPublishedNodeFlow(
  editor: Editor,
  capability: Pick<CompositeCapabilitySummary, 'id' | 'name' | 'latestVersion'>,
  dropScreen?: { x: number; y: number }
): Promise<'success' | 'failed' | 'cancelled'> {
  const version = capability.latestVersion
  if (!version) {
    toast('该组合还没有已发布版本')
    return 'failed'
  }
  const pageId = editor.getCurrentPageId()
  const center = dropScreen
    ? editor.screenToPage(dropScreen)
    : editor.getViewportPageBounds().center
  try {
    const result = await window.api.composite.versionGet({ capabilityId: capability.id, version })
    if (editor.isDisposed || editor.getCurrentPageId() !== pageId) return 'cancelled'
    if (!result.ok || !result.data) {
      toast('读取组合版本失败')
      return 'failed'
    }
    const id = createShapeId()
    markUndoPoint(editor, 'insert-composite-node')
    editor.createShape({
      id,
      type: 'node-card',
      x: center.x - 170,
      y: center.y - 130,
      props: {
        nodeType: 'composite',
        title: capability.name,
        w: 340,
        h: 260,
        config: JSON.stringify({
          capabilityId: capability.id,
          version,
          contentHash: result.data.contentHash
        })
      },
      meta: { compositeManifest: result.data.manifest }
    } as never)
    editor.select(id)
    toast(`已添加节点流「${capability.name} v${version.replace(/\.0\.0$/, '.0')}」`)
    return 'success'
  } catch {
    toast('添加节点流失败')
    return 'failed'
  }
}

type ExpandResult =
  | { ok: true; nodeIds: TLShapeId[] }
  | { ok: false; reason: string }

type ResolvedCanvasMedia = { mediaId: string; mediaPath: string; mediaMime: string }

/**
 * Preflight and materialize a fixed composite version as ordinary canvas nodes.
 *
 * This is deliberately separate from the destructive composite-delete unpack
 * operation.  It adds a fresh editable copy to the current canvas and leaves
 * the published capability, its version and all existing instances untouched.
 */
export function expandCompositeManifestToCanvas(
  editor: Editor,
  manifest: CompositeManifest,
  nestedManifests: ReadonlyMap<string, CompositeManifest>,
  markHistory = true,
  dropScreen?: { x: number; y: number },
  mediaResolutions: ReadonlyMap<string, ResolvedCanvasMedia> = new Map()
): ExpandResult {
  const resolvedNodes = manifest.graph.nodes.map((node) => {
    const inline = readCompositeManifest(node.config)
    const ref = readCompositeInstanceRef(node.config)
    const nested = inline ?? (ref ? nestedManifests.get(`${ref.capabilityId}@${ref.version}`) : undefined)
    if (node.nodeType === 'composite' && !nested) {
      return { node, error: `内部节点流「${node.title}」的固定版本无法解析。` }
    }
    const spec = getNodeType(node.nodeType)
    if (!spec || spec.contractVersion !== node.contractVersion) {
      return { node, error: `节点「${node.title}」的固定契约在当前版本不可用。` }
    }
    const requiredMedia = node.mediaRefs ?? []
    const media = requiredMedia[0] ? mediaResolutions.get(requiredMedia[0].mediaId) : undefined
    if (requiredMedia.some((ref) => !mediaResolutions.has(ref.mediaId))) {
      return { node, error: `节点「${node.title}」引用的固定素材不在当前项目中。` }
    }
    const shape = {
      id: `preflight:${node.id}` as TLShapeId,
      type: 'node-card' as const,
      x: node.dx,
      y: node.dy,
      props: {
        nodeType: node.nodeType,
        title: node.title,
        w: node.w,
        h: node.h,
        text: node.text ?? '',
        config: node.config ?? '',
        mediaId: media?.mediaId ?? '',
        mediaPath: media?.mediaPath ?? '',
        mediaMime: media?.mediaMime ?? '',
        exec: ''
      },
      meta: nested ? { compositeManifest: nested } : {}
    } as NodeCardShape
    return { node, shape, inPorts: getNodePorts(spec, shape).in, outPorts: getNodePorts(spec, shape).out, nested, media }
  })
  const unresolved = resolvedNodes.find((item) => 'error' in item)
  if (unresolved?.error) return { ok: false, reason: unresolved.error }

  const byInternalId = new Map(
    resolvedNodes.map((item) => [item.node.id, item as Exclude<typeof item, { node: typeof item.node; error: string }>])
  )
  const occupiedSingleInputs = new Set<string>()
  const seenEdges = new Set<string>()
  for (const edge of manifest.graph.edges) {
    const from = byInternalId.get(edge.from.nodeId)
    const to = byInternalId.get(edge.to.nodeId)
    const fromPort = from?.outPorts.find((port) => port.id === edge.from.portId)
    const toPort = to?.inPorts.find((port) => port.id === edge.to.portId)
    const edgeKey = `${edge.from.nodeId}:${edge.from.portId}>${edge.to.nodeId}:${edge.to.portId}`
    const targetKey = `${edge.to.nodeId}:${edge.to.portId}`
    if (!from || !to || !fromPort || !toPort || !portPairCompatible(fromPort, toPort)) {
      return { ok: false, reason: '固定版本的内部连线已无法按当前节点契约恢复。' }
    }
    if (seenEdges.has(edgeKey) || (toPort.cardinality === 'one' && occupiedSingleInputs.has(targetKey))) {
      return { ok: false, reason: '固定版本包含无法安全恢复的重复内部连线。' }
    }
    seenEdges.add(edgeKey)
    if (toPort.cardinality === 'one') occupiedSingleInputs.add(targetKey)
  }

  const center = dropScreen
    ? editor.screenToPage(dropScreen)
    : editor.getViewportPageBounds().center
  const nodeIds: TLShapeId[] = []
  const shapeByInternalId = new Map<string, TLShapeId>()
  const beforeShapeIds = new Set(editor.getCurrentPageShapes().map((shape) => shape.id))
  let edgeCreationFailed = false
  if (markHistory) markUndoPoint(editor, 'before-expand-published-node-flow')
  editor.run(() => {
    for (const item of resolvedNodes) {
      const id = createShapeId()
      nodeIds.push(id)
      shapeByInternalId.set(item.node.id, id)
      editor.createShape({
        id,
        type: 'node-card',
        x: center.x + item.node.dx,
        y: center.y + item.node.dy,
        props: {
          nodeType: item.node.nodeType,
          title: item.node.title,
          w: item.node.w,
          h: item.node.h,
          text: item.node.text ?? '',
          config: item.node.config ?? '',
          mediaId: item.media?.mediaId ?? '',
          mediaPath: item.media?.mediaPath ?? '',
          mediaMime: item.media?.mediaMime ?? ''
        },
        ...(item.nested ? { meta: { compositeManifest: item.nested } } : {})
      } as never)
    }
    for (const edge of manifest.graph.edges) {
      const from = shapeByInternalId.get(edge.from.nodeId)!
      const to = shapeByInternalId.get(edge.to.nodeId)!
      // Preflight normally makes this impossible.  If the editor nevertheless
      // rejects a line, remove every shape this operation created so a partial
      // flow can never be left on the canvas.
      if (!createEdge(editor, { shapeId: from, portId: edge.from.portId }, { shapeId: to, portId: edge.to.portId }, false, edge.order))
        edgeCreationFailed = true
    }
  })
  if (edgeCreationFailed) {
    editor.deleteShapes(
      editor.getCurrentPageShapes().filter((shape) => !beforeShapeIds.has(shape.id)).map((shape) => shape.id)
    )
    return { ok: false, reason: '内部连线未能创建，已回滚本次铺开。' }
  }
  if (markHistory) markUndoPoint(editor, 'expand-published-node-flow')
  editor.select(...nodeIds)
  return { ok: true, nodeIds }
}

/** Add the latest published fixed version as independently editable canvas nodes. */
export async function expandPublishedNodeFlow(
  editor: Editor,
  capability: Pick<CompositeCapabilitySummary, 'id' | 'name' | 'latestVersion'>,
  dropScreen?: { x: number; y: number }
): Promise<'success' | 'failed' | 'cancelled'> {
  const version = capability.latestVersion
  if (!version) {
    toast('该节点流还没有已发布版本')
    return 'failed'
  }
  const pageId = editor.getCurrentPageId()
  try {
    const result = await window.api.composite.versionGet({ capabilityId: capability.id, version })
    if (editor.isDisposed || editor.getCurrentPageId() !== pageId) return 'cancelled'
    if (!result.ok || !result.data) {
      toast('读取节点流固定版本失败')
      return 'failed'
    }
    const nested = new Map<string, CompositeManifest>()
    for (const node of result.data.manifest.graph.nodes) {
      const ref = readCompositeInstanceRef(node.config)
      if (!ref) continue
      const nestedResult = await window.api.composite.versionGet({ capabilityId: ref.capabilityId, version: ref.version })
      if (editor.isDisposed || editor.getCurrentPageId() !== pageId) return 'cancelled'
      if (!nestedResult.ok || !nestedResult.data ||
        (ref.contentHash && nestedResult.data.contentHash !== ref.contentHash)) {
        toast(`内部节点流固定版本无法解析：${ref.capabilityId}@${ref.version}`)
        return 'failed'
      }
      nested.set(`${ref.capabilityId}@${ref.version}`, nestedResult.data.manifest)
    }
    const currentProjectId = useAppStore.getState().currentProject?.id
    const assets = useMediaStore.getState()
    const requiresMedia = result.data.manifest.graph.nodes.some((node) => (node.mediaRefs?.length ?? 0) > 0)
    if (requiresMedia && (!currentProjectId || assets.projectId !== currentProjectId || !assets.loaded || assets.loadFailed)) {
      toast('当前项目素材尚未就绪，无法安全铺开含固定素材的节点流。')
      return 'failed'
    }
    const media = new Map(
      assets.assets.map((asset) => [asset.id, {
        mediaId: asset.id,
        mediaPath: asset.path,
        mediaMime: asset.mime
      }])
    )
    const expanded = expandCompositeManifestToCanvas(editor, result.data.manifest, nested, true, dropScreen, media)
    if (!expanded.ok) {
      toast(expanded.reason)
      return 'failed'
    }
    toast(`已铺开节点流「${capability.name}」`)
    return 'success'
  } catch {
    toast('铺开节点流失败')
    return 'failed'
  }
}
