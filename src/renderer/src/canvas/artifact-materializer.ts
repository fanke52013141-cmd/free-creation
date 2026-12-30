import { createShapeId, type Editor, type TLPageId } from 'tldraw'
import type { ProducedArtifact } from '@shared/engine/executor-types'
import { getNodeType } from '../nodes/registry'
import type { NodeCardProps, NodeCardShape } from './NodeCardShape'

import { assetNodeTypeFor } from './asset-node-type'
import type { NodeValue } from '@shared/engine/values'
import { findNodeContinuationPlacement } from './node-placement'
import { gatherUpstreamMediaSources } from './graph'
import { readVideoMarkers } from '@shared/video-markers'

function pageBounds(
  editor: Editor,
  card: NodeCardShape
): { x: number; y: number; w: number; h: number } {
  return (
    editor.getShapePageBounds?.(card.id) ?? {
      x: card.x,
      y: card.y,
      w: card.props.w,
      h: card.props.h
    }
  )
}

function pageCards(editor: Editor, pageId?: TLPageId): NodeCardShape[] {
  const shapes =
    pageId && pageId !== editor.getCurrentPageId()
      ? Array.from(editor.getPageShapeIds(pageId), (id) => editor.getShape(id))
      : editor.getCurrentPageShapes()
  return shapes.filter((s): s is NodeCardShape => s?.type === 'node-card')
}

/** Ordinary receipts keep the producer's right-hand columns in page space, independent of camera. */
function ordinaryPlacement(
  editor: Editor,
  producer: NodeCardShape,
  size: { w: number; h: number },
  columns: number
): { x: number; y: number; parentId?: TLPageId } {
  const pageId = editor.getAncestorPageId?.(producer.id)
  const source = pageBounds(editor, producer)
  const cards = pageCards(editor, pageId)
  const boxes = cards.map((card) => pageBounds(editor, card))
  const gapX = 100
  const pitchX = size.w + 80
  const pitchY = size.h + 80
  const firstX = source.x + source.w + gapX
  const siblings = cards.flatMap((card, index) =>
    card.meta?.artifactProducerId === producer.id ? [boxes[index]] : []
  )
  const col = siblings.length % columns
  let y = source.y + Math.floor(siblings.length / columns) * pitchY
  // Existing results still aligned to the output columns define their reading order,
  // including results from previous runs. Freely moved cards outside the lanes do not.
  siblings.forEach((box) => {
    const lane = (box.x - firstX) / pitchX
    if (Math.abs(lane - Math.round(lane)) < 0.001 && lane >= 0 && lane < columns) {
      y = Math.max(y, box.y + (col === 0 ? pitchY : 0))
    }
  })
  const position = findNodeContinuationPlacement({
    source: { ...source, x: source.x + col * pitchX, y },
    existing: boxes,
    targetW: size.w,
    targetH: size.h,
    gapX
  })
  return { ...position, ...(pageId ? { parentId: pageId } : {}) }
}

/** Document results use the same provenance relation as media; no implicit DAG edges. */
export function materializeDocumentArtifact(
  editor: Editor,
  producer: NodeCardShape,
  portId: string,
  value: NodeValue,
  runId: string
): void {
  if (value.kind !== 'text' && value.kind !== 'markdown' && value.kind !== 'json') {
    throw new Error('该输出类型不支持文档产物')
  }
  const nodeType = value.kind === 'json' ? 'json' : 'text'
  const spec = getNodeType(nodeType)
  if (!spec) throw new Error('文档产物节点尚未注册')
  const text = value.kind === 'json' ? JSON.stringify(value.data, null, 2) : value.text
  const position = ordinaryPlacement(editor, producer, spec.defaultSize, 3)
  editor.createShape({
    id: createShapeId(),
    type: 'node-card',
    ...position,
    props: {
      nodeType,
      title: `${producer.props.title || 'AI 处理'} · ${value.kind === 'json' ? 'JSON' : '文本'}结果`,
      text,
      w: spec.defaultSize.w,
      h: spec.defaultSize.h
    },
    meta: {
      artifactProducerId: producer.id,
      artifactProducerPortId: portId,
      artifactRunId: runId,
      runGroupId: runId,
      artifactCreatedAt: Date.now(),
      artifactDocumentKind: value.kind
    }
  })
}

interface ArtifactPlacement {
  /** 覆盖落点（循环泳道等运行投影排布）。 */
  position?: { x: number; y: number }
  pageId?: TLPageId
  /** 覆盖溯源父节点（泳道内产物挂在提示词卡下，真实生产节点另存 extraMeta）。 */
  producerId?: string
  producerPortId?: string
  extraMeta?: Record<string, unknown>
}

/**
 * 运行产物的唯一落点：创建独立、不可变的资产节点，并在 meta 中保存生产关系。
 * 生产关系不是数据边，不能影响 DAG 排序或导致拆图结果重复执行。
 */
export function materializeArtifact(
  editor: Editor,
  producer: NodeCardShape,
  artifact: ProducedArtifact,
  runId?: string,
  options?: ArtifactPlacement
): void {
  const shape = artifactCardShape(editor, producer, artifact, runId, options)
  if (shape) editor.createShape(shape)
}

function artifactCardShape(
  editor: Editor,
  producer: NodeCardShape,
  artifact: ProducedArtifact,
  runId?: string,
  options?: ArtifactPlacement
): Parameters<Editor['createShape']>[0] | undefined {
  const assetNodeType = assetNodeTypeFor(artifact.kind)
  const spec = getNodeType(assetNodeType)
  if (!spec) return
  // Explicit positions (batch/iteration) are already collision checked by their owner.
  const position =
    options?.position ?? ordinaryMediaPosition(editor, producer, artifact, spec.defaultSize)
  const id = createShapeId()
  const clipSource = artifact.videoClipSource
  const videoSource = clipSource && gatherUpstreamMediaSources(editor, producer.id, 'in-video', 'video')
    .find(({ value }) => value.mediaId === clipSource.mediaId)?.source
  const markers = clipSource && videoSource
    ? readVideoMarkers(videoSource.meta.videoMarkers)
        .find(({ mediaId }) => mediaId === clipSource.mediaId)?.timesMs
        .filter((time) => time >= clipSource.startMs && time <= clipSource.endMs)
        .map((time) => time - clipSource.startMs)
    : undefined
  return {
    id,
    type: 'node-card' as const,
    ...position,
    ...(options?.pageId ? { parentId: options.pageId } : {}),
    props: {
      nodeType: assetNodeType,
      title: artifact.title || `${producer.props.title || '运行'}的产物`,
      mediaId: artifact.mediaId,
      mediaPath: artifact.mediaPath,
      mediaMime: artifact.mime,
      w: spec.defaultSize.w,
      h: spec.defaultSize.h
    } satisfies Partial<NodeCardProps>,
    meta: {
      artifactProducerId: options?.producerId ?? producer.id,
      artifactProducerPortId: options?.producerPortId ?? artifact.portId,
      artifactRunId: runId,
      runGroupId: runId,
      artifactCreatedAt: Date.now(),
      ...(markers?.length ? { videoMarkers: [{ mediaId: artifact.mediaId, timesMs: markers }] } : {}),
      ...(options?.extraMeta ?? {})
    }
  }
}

function ordinaryMediaPosition(
  editor: Editor,
  producer: NodeCardShape,
  artifact: ProducedArtifact,
  size: { w: number; h: number }
): { x: number; y: number; parentId?: TLPageId } {
  if (producer.props.nodeType === 'video' && artifact.kind === 'video') {
    const pageShapes = editor.getCurrentPageShapes().filter((shape) => shape.type === 'node-card')
    return findNodeContinuationPlacement({
      source: editor.getShapePageBounds(producer.id) ?? {
        x: producer.x,
        y: producer.y,
        w: producer.props.w,
        h: producer.props.h
      },
      existing: pageShapes.flatMap((shape) => editor.getShapePageBounds(shape.id) ?? []),
      targetW: size.w,
      targetH: size.h,
      gapX: 100
    })
  }
  return ordinaryPlacement(editor, producer, size, artifact.layoutColumns === 2 ? 2 : 3)
}

/** Commit one homogeneous row-major media receipt. Positions are page-space, never viewport-space.
 * A replay of the last receipt cannot recreate a card the user moved or removed. */
export function materializeArtifactGrid(
  editor: Editor,
  producer: NodeCardShape,
  artifacts: ProducedArtifact[],
  columns: number,
  runId: string
): void {
  const current = editor.getShape<NodeCardShape>(producer.id)
  if (!current || current.meta.artifactGridRunId === runId || !artifacts.length) return
  const size = getNodeType(assetNodeTypeFor(artifacts[0].kind))?.defaultSize
  if (!size) return
  const cols = Math.min(artifacts.length, Math.max(1, Math.trunc(columns)))
  const rows = Math.ceil(artifacts.length / cols)
  const pageId = editor.getAncestorPageId?.(current.id) ?? editor.getCurrentPageId?.()
  const pageShapes =
    pageId && pageId !== editor.getCurrentPageId()
      ? [...editor.getPageShapeIds(pageId)].map((id) => editor.getShape(id))
      : editor.getCurrentPageShapes()
  const boundsOf = (card: NodeCardShape): { x: number; y: number; w: number; h: number } =>
    editor.getShapePageBounds?.(card.id) ?? {
      x: card.x,
      y: card.y,
      w: card.props.w,
      h: card.props.h
    }
  const source = boundsOf(current)
  const x = source.x + source.w + 100
  const pitchX = size.w + 80
  const pitchY = size.h + 80
  const right = x + (cols - 1) * pitchX + size.w
  const gridHeight = (rows - 1) * pitchY + size.h
  const occupied = pageShapes
    .flatMap((shape) =>
      shape?.type === 'node-card' && shape.id !== current.id
        ? [boundsOf(shape as NodeCardShape)]
        : []
    )
    .filter((box) => box.x < right + 24 && box.x + box.w + 24 > x)
    .sort((a, b) => a.y - b.y)
  // Scan obstacles once; jump whole rows, not individual siblings. Keep the 34px
  // external title and an additional 8px breathing room clear even on tall cards.
  let y = source.y
  for (const box of occupied) {
    if (box.y >= y + gridHeight + 42) break
    if (box.y + box.h + 42 > y) {
      y = source.y + Math.ceil((box.y + box.h + 42 - source.y) / pitchY) * pitchY
    }
  }
  const cards = artifacts.map((artifact, index) => {
    const card = artifactCardShape(editor, current, artifact, runId, {
      pageId,
      position: { x: x + (index % cols) * pitchX, y: y + Math.floor(index / cols) * pitchY },
      extraMeta: { artifactGridIndex: index, artifactGridColumns: cols }
    })
    if (!card) throw new Error('拆图产物卡片尚未注册')
    return card
  })
  if (editor.canCreateShapes && !editor.canCreateShapes(cards)) {
    throw new Error('画布剩余空间不足以放置整批卡片；已生成的图片保存在资产库')
  }
  editor.run(() => {
    editor.createShapes(cards)
    editor.updateShape({ id: current.id, type: 'node-card', meta: { artifactGridRunId: runId } })
  })
}
