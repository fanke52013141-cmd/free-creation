import { createShapeId, type Editor, type TLPageId } from 'tldraw'
import type { ProducedArtifact } from '@shared/engine/executor-types'
import { getNodeType } from '../nodes/registry'
import type { NodeCardProps, NodeCardShape } from './NodeCardShape'

import { assetNodeTypeFor } from './asset-node-type'
import type { NodeValue } from '@shared/engine/values'
import { findNodeContinuationPlacement } from './node-placement'

/** Keep the normal layout when visible, otherwise choose the nearest free viewport slot. */
function visibleArtifactPosition(
  editor: Editor,
  preferred: { x: number; y: number },
  { w, h }: { w: number; h: number }
): { x: number; y: number } {
  const viewport = editor.getViewportPageBounds?.()
  if (!viewport) return preferred
  const margin = 24
  const left = viewport.x + margin
  const top = viewport.y + margin
  const right = viewport.x + viewport.w - margin - w
  const bottom = viewport.y + viewport.h - margin - h
  if (right < left || bottom < top) return preferred
  if (preferred.x >= left && preferred.x <= right && preferred.y >= top && preferred.y <= bottom)
    return preferred

  const occupied = editor
    .getCurrentPageShapes()
    .filter((shape) => shape.type === 'node-card')
    .map((shape) => editor.getShapePageBounds(shape.id))
    .filter(
      (bounds) =>
        bounds &&
        bounds.x < right + w &&
        bounds.x + bounds.w > left &&
        bounds.y < bottom + h &&
        bounds.y + bounds.h > top
    )
  const xs = [left, right, Math.max(left, Math.min(right, preferred.x))]
  const ys = [top, bottom, Math.max(top, Math.min(bottom, preferred.y))]
  for (const bounds of occupied) {
    if (!bounds) continue
    xs.push(bounds.x - w - margin, bounds.x + bounds.w + margin)
    ys.push(bounds.y - h - margin, bounds.y + bounds.h + margin)
  }
  let nearest = preferred
  let distance = Infinity
  for (const x of xs) {
    if (x < left || x > right) continue
    for (const y of ys) {
      if (y < top || y > bottom) continue
      const offset = (x - preferred.x) ** 2 + (y - preferred.y) ** 2
      if (
        offset >= distance ||
        occupied.some(
          (bounds) =>
            bounds &&
            x < bounds.x + bounds.w &&
            x + w > bounds.x &&
            y < bounds.y + bounds.h &&
            y + h > bounds.y
        )
      )
        continue
      nearest = { x, y }
      distance = offset
    }
  }
  return nearest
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
  const siblings = editor
    .getCurrentPageShapes()
    .filter(
      (shape) => shape.type === 'node-card' && shape.meta.artifactProducerId === producer.id
    ).length
  const position = visibleArtifactPosition(
    editor,
    {
      x: producer.x + producer.props.w + 100 + (siblings % 3) * (spec.defaultSize.w + 80),
      y: producer.y + Math.floor(siblings / 3) * (spec.defaultSize.h + 80)
    },
    spec.defaultSize
  )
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
    options?.position ?? ordinaryPosition(editor, producer, artifact, spec.defaultSize)
  const id = createShapeId()
  return {
    id,
    type: 'node-card' as const,
    ...(options?.pageId ? { parentId: options.pageId } : {}),
    x: position.x,
    y: position.y,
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
      ...(options?.extraMeta ?? {})
    }
  }
}

function ordinaryPosition(
  editor: Editor,
  producer: NodeCardShape,
  artifact: ProducedArtifact,
  size: { w: number; h: number }
): { x: number; y: number } {
  const pageShapes = editor.getCurrentPageShapes().filter((shape) => shape.type === 'node-card')
  if (producer.props.nodeType === 'video' && artifact.kind === 'video') {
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
  const siblings = pageShapes.filter(
    (shape) => shape.meta.artifactProducerId === producer.id
  ).length
  const cols = artifact.layoutColumns === 2 ? 2 : 3
  return visibleArtifactPosition(
    editor,
    {
      x: producer.x + producer.props.w + 100 + (siblings % cols) * (size.w + 80),
      y: producer.y + Math.floor(siblings / cols) * (size.h + 80)
    },
    size
  )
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
