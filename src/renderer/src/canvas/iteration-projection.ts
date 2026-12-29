import type { Editor, TLShape, TLShapeId } from 'tldraw'
import type { CanvasNode } from '@shared/types'
import type { ProducedArtifact } from '@shared/engine/executor-types'
import type { IterationSlot } from '@shared/engine/executors/iterate'
import type { NodeCardShape } from './NodeCardShape'
import {
  createIterationLane,
  iterationFanoutLayout,
  setIterationLaneStatus,
  setupIterationTemplateCard,
  type IterationLaneCards
} from './iteration-lanes'

interface Lane extends IterationLaneCards {
  runId: string
  tailNodeId?: string
}

export interface IterationProjection {
  lanes: Map<number, Lane>
  retainOriginalImage(nodeId: string, image: ProducedArtifact): boolean
  finish(): void
}

/** Never publish progress or an artifact into a previous invocation's lane. */
export function ownsLane(
  shape: NodeCardShape | undefined,
  loopId: string,
  runId: string
): shape is NodeCardShape {
  return !!shape && shape.meta.iterationLaneLoopId === loopId && shape.meta.artifactRunId === runId
}

function linkedCards(editor: Editor, shapes: TLShape[]): Set<TLShapeId> {
  const linked = new Set<TLShapeId>()
  for (const shape of shapes) {
    if (shape.type !== 'arrow' || shape.meta.iterationProvenance) continue
    for (const binding of editor.getBindingsFromShape(shape.id, 'arrow')) linked.add(binding.toId)
  }
  return linked
}

/**
 * A projection belongs to one loop invocation, not a workflow or an item index.
 * Keep the previous row visible while a replacement is pending. A row that has
 * been wired elsewhere, or is still referenced by a reused result, is not ours
 * to remove. Its history and media remain addressable by their original IDs.
 */
export function prepareIterationProjection(
  editor: Editor,
  loop: NodeCardShape,
  slots: readonly IterationSlot[],
  body: CanvasNode[]
): IterationProjection | undefined {
  if (!slots.some((slot) => slot.runId) || !body.length) return
  const anchor = { x: loop.x, y: loop.y, w: loop.props.w, h: loop.props.h }
  const layout = iterationFanoutLayout(loop, slots.length, anchor)
  const previous = new Map<number, TLShape[]>()
  const occupied = new Set<number>()
  const rowAt = (y: number): number => Math.round((y - layout.fanTop) / layout.pitch)
  for (const shape of editor.getCurrentPageShapes()) {
    const { iterationLaneLoopId, iterationLaneIndex, iterationLaneRole } = shape.meta
    if (iterationLaneRole && Math.abs(shape.x - layout.originX) < 1) occupied.add(rowAt(shape.y))
    if (iterationLaneLoopId !== loop.id || typeof iterationLaneIndex !== 'number') continue
    const row = previous.get(iterationLaneIndex) ?? []
    row.push(shape)
    previous.set(iterationLaneIndex, row)
  }
  const retained = new Set(
    slots.flatMap((slot) => (slot.retainedRunId ? [slot.retainedRunId] : []))
  )
  // A successful resume may generate no new image: its paid step was restored.
  // Protect its original card even if a reorder puts another item into that row.
  const retainedMedia = new Set(slots.flatMap((slot) => slot.retainedMediaIds ?? []))
  const lanes = new Map<number, Lane>()
  const head = body[0].type
  const tailNode = body.length > 1 ? body[body.length - 1] : undefined
  const tail = tailNode?.type ?? 'iterate'
  let overflow = slots.length
  setupIterationTemplateCard(
    editor,
    loop,
    body.map((node) => node.id),
    anchor
  )
  slots.forEach(({ runId }, index) => {
    if (!runId) return
    while (occupied.has(overflow)) overflow++
    const row = occupied.has(index) ? overflow++ : index
    occupied.add(row)
    const cards = createIterationLane(editor, loop, index, {}, runId, slots.length, anchor, {
      head,
      tail,
      layout,
      top: layout.fanTop + layout.pitch * row
    })
    lanes.set(index, { ...cards, runId, tailNodeId: tailNode?.id })
  })

  // Index only the old projection, not user-created or newly emitted cards.
  const originals = new Map<string, TLShapeId[]>()
  for (const row of previous.values()) for (const shape of row) {
    if (shape.type !== 'node-card' || !shape.meta.artifactOriginNodeId) continue
    const mediaId = (shape as NodeCardShape).props.mediaId
    if (!mediaId) continue
    const ids = originals.get(mediaId) ?? []
    ids.push(shape.id)
    originals.set(mediaId, ids)
  }
  return {
    lanes,
    retainOriginalImage: (nodeId, image) => {
      if (image.kind !== 'image') return false
      const existing = originals.get(image.mediaId)?.some((id) => {
        const card = editor.getShape<NodeCardShape>(id)
        return card?.type === 'node-card' && card.meta.iterationLaneLoopId === loop.id &&
          card.meta.artifactOriginNodeId === nodeId && card.meta.artifactOriginPortId === image.portId &&
          card.props.mediaId === image.mediaId && card.props.mediaPath === image.mediaPath &&
          card.props.mediaMime === image.mime
      })
      if (existing) retainedMedia.add(image.mediaId)
      return Boolean(existing)
    },
    finish: () => {
      const shapes = editor.getCurrentPageShapes()
      const linked = linkedCards(editor, shapes)
      const rows = new Map<string, TLShape[]>()
      for (const shape of shapes) {
        const artifactRunId = shape.meta.iterationLaneRunId ?? shape.meta.artifactRunId
        if (shape.meta.iterationLaneLoopId !== loop.id || typeof artifactRunId !== 'string')
          continue
        const row = rows.get(artifactRunId) ?? []
        row.push(shape)
        rows.set(artifactRunId, row)
      }
      const stale: TLShapeId[] = []
      const moves: Array<{ id: TLShapeId; type: 'node-card' | 'arrow'; y: number }> = []
      for (const [index, lane] of lanes) {
        const end = editor.getShape<NodeCardShape>(lane.genCardId)
        if (!ownsLane(end, loop.id, lane.runId)) continue
        const oldRow = previous.get(index) ?? []
        const newRow = rows.get(lane.runId) ?? []
        const status = end.meta.iterationLaneStatus
        if (status !== 'done') {
          // A cancelled replacement without new material must not obscure its old result.
          if (
            oldRow.length &&
            status !== 'failed' &&
            newRow.every(
              (card) =>
                !linked.has(card.id) && (card.type === 'arrow' || !!card.meta.iterationLaneRole)
            )
          ) {
            stale.push(...newRow.map((card) => card.id))
          } else {
            for (const id of [lane.aiCardId, lane.genCardId]) {
              const shape = editor.getShape<NodeCardShape>(id)
              if (
                ownsLane(shape, loop.id, lane.runId) &&
                ['pending', 'running'].includes(String(shape.meta.iterationLaneStatus))
              )
                setIterationLaneStatus(editor, id, 'skipped')
            }
          }
          continue
        }
        if (
          !oldRow.length ||
          oldRow.some(
            (card) =>
              linked.has(card.id) ||
              retained.has(String(card.meta.artifactRunId)) ||
              (card.type === 'node-card' && retainedMedia.has((card as NodeCardShape).props.mediaId))
          )
        )
          continue
        stale.push(...oldRow.map((card) => card.id))
        // Only move into a row we actually retired, not a neighbouring reused item.
        const oldHead = oldRow.find(
          (card) =>
            card.meta.iterationLaneRole &&
            Math.abs(card.x - layout.originX) < 1 &&
            rowAt(card.y) === index
        )
        if (!oldHead) continue
        for (const shape of newRow) {
          if (shape.type === 'node-card' || shape.type === 'arrow')
            moves.push({ id: shape.id, type: shape.type, y: shape.y + layout.tops[index] - end.y })
        }
      }
      if (stale.length) editor.deleteShapes(stale)
      if (moves.length) editor.updateShapes(moves)
      lanes.clear()
    }
  }
}
