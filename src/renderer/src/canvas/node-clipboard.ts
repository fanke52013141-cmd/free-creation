import { LITE_EDITION, isEditionNodeTypeAllowed } from '@shared/edition'
import { createShapeId, type Editor, type TLShapeId } from 'tldraw'
import type { CanvasEdge } from '@shared/types'
import type { NodeCardProps, NodeCardShape } from './NodeCardShape'
import { createEdge, deriveGraph } from './graph'
import { markUndoPoint } from './history'
import { toast } from '../stores/toast'
import { mediaUrl } from '../nodes/registry'
import { DiagnosticsProducer, newProducerId, newTraceId } from '@shared/observability'
import { emitDiagnosticsEvent } from '../engine/diagnosticsReporter'

const clipboardDiagnostics = new DiagnosticsProducer({
  process: 'renderer',
  producerId: newProducerId('renderer')
})

interface CardCopy {
  source: TLShapeId
  props: NodeCardProps
  meta: NodeCardShape['meta']
  dx: number
  dy: number
}

export interface NodeClipboard {
  items: CardCopy[]
  edges: CanvasEdge[]
  x: number
  y: number
  width: number
  height: number
}

export let canvasClipboard: { projectId: string; nodes: NodeClipboard } | undefined

export function setCanvasClipboard(projectId: string, nodes: NodeClipboard): void {
  canvasClipboard = { projectId, nodes }
}

export async function importClipboardMedia(
  clipboard: NonNullable<typeof canvasClipboard>,
  projectId: string,
  isCurrent: () => boolean
): Promise<NodeClipboard> {
  if (LITE_EDITION && clipboard.nodes.items.some((item) => !isEditionNodeTypeAllowed(item.props.nodeType))) {
    throw new Error('剪贴板包含当前版本不支持的节点。')
  }
  const imported = new Map<string, Pick<NodeCardProps, 'mediaId' | 'mediaPath' | 'mediaMime'>>()
  const items: CardCopy[] = []
  for (const item of clipboard.nodes.items) {
    const { mediaPath, mediaMime, title } = item.props
    let media = imported.get(mediaPath)
    if (!media && mediaPath) {
      let data: Uint8Array
      let mime: string
      try {
        const response = await fetch(mediaUrl(mediaPath))
        if (!response.ok) throw new Error()
        data = new Uint8Array(await response.arrayBuffer())
        mime = mediaMime || response.headers.get('content-type') || ''
      } catch {
        emitDiagnosticsEvent(clipboardDiagnostics.build(
          'media.clipboard_read_failed', undefined, '无法读取原项目的素材',
          { traceId: newTraceId(), projectId, nodeId: item.source },
          { status: 'failed' }
        ))
        throw new Error('无法读取原项目的素材')
      }
      if (!isCurrent()) throw new Error('目标画布已切换')
      const result = await window.api.importMediaBuffer({
        projectId,
        mime,
        name: title,
        data
      })
      if (!result.ok) throw new Error(result.error.message)
      media = { mediaId: result.data.id, mediaPath: result.data.path, mediaMime: result.data.mime }
      imported.set(mediaPath, media)
    }
    items.push(media ? { ...item, props: { ...item.props, ...media } } : item)
  }
  return { ...clipboard.nodes, items }
}

/** Copies are new definitions, never a second owner of a run, lease or task. */
export function copyDefinition(card: NodeCardShape): Pick<CardCopy, 'props' | 'meta'> {
  const props = { ...card.props, exec: 'idle' }
  if (props.nodeType === 'video' && props.config) {
    try {
      const config = JSON.parse(props.config)
      if (config && typeof config === 'object' && 'taskId' in config) {
        delete config.taskId
        props.config = JSON.stringify(config)
      }
    } catch {
      // Preserve an unparseable legacy configuration rather than losing the user's data.
    }
  }
  // Same-project media inputs live in props. Only the fixed composite manifest
  // is needed for its public ports. Generated nodeResult belongs to the source.
  const meta = card.meta?.compositeManifest
    ? { compositeManifest: card.meta.compositeManifest }
    : {}
  return { props, meta }
}

export function copyNodes(editor: Editor, ids: readonly TLShapeId[]): NodeClipboard | null {
  const items: CardCopy[] = []
  let x = Infinity,
    y = Infinity,
    right = -Infinity,
    bottom = -Infinity
  for (const id of new Set(ids)) {
    const card = editor.getShape<NodeCardShape>(id)
    if (card?.type !== 'node-card') continue
    const bounds = editor.getShapePageBounds(id)
    if (!bounds) continue
    x = Math.min(x, bounds.x)
    y = Math.min(y, bounds.y)
    right = Math.max(right, bounds.x + bounds.w)
    bottom = Math.max(bottom, bounds.y + bounds.h)
    items.push({ source: id, ...copyDefinition(card), dx: bounds.x, dy: bounds.y })
  }
  if (items.length === 0) return null
  for (const item of items) {
    item.dx -= x
    item.dy -= y
  }
  const sources = new Set<string>(items.map((item) => item.source))
  const edges =
    sources.size > 1
      ? deriveGraph(editor).edges.filter(
          (edge) => sources.has(edge.from.nodeId) && sources.has(edge.to.nodeId)
        )
      : []
  return { items, edges, x, y, width: right - x, height: bottom - y }
}

export function pasteNodes(
  editor: Editor,
  clipboard: NodeClipboard,
  anchor: { x: number; y: number }
): number {
  if (LITE_EDITION && clipboard.items.some((item) => !isEditionNodeTypeAllowed(item.props.nodeType))) {
    toast('剪贴板包含当前版本不支持的节点。')
    return 0
  }
  const ids = new Map<string, TLShapeId>()
  let skipped = 0
  markUndoPoint(editor, 'paste-nodes')
  editor.run(() => {
    for (const item of clipboard.items) {
      const id = createShapeId()
      ids.set(item.source, id)
      editor.createShape({
        id,
        type: 'node-card',
        x: anchor.x + item.dx,
        y: anchor.y + item.dy,
        props: item.props,
        meta: item.meta
      })
    }
    for (const edge of clipboard.edges) {
      const source = ids.get(edge.from.nodeId)
      const target = ids.get(edge.to.nodeId)
      if (
        !source ||
        !target ||
        !createEdge(
          editor,
          { shapeId: source, portId: edge.from.portId },
          { shapeId: target, portId: edge.to.portId },
          false,
          edge.connectOrder
        )
      )
        skipped++
    }
    editor.select(...ids.values())
  })
  if (skipped) toast(`有 ${skipped} 条连线的端口已变化，未复制`)
  return ids.size
}

export function duplicateNodes(editor: Editor, ids: readonly TLShapeId[]): number {
  const clipboard = copyNodes(editor, ids)
  return clipboard
    ? pasteNodes(editor, clipboard, {
        x: clipboard.x + 16 / editor.getZoomLevel(),
        y: clipboard.y + 16 / editor.getZoomLevel()
      })
    : 0
}
