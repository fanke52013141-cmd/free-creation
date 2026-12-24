import type { Editor, TLShapeId } from 'tldraw'
import { parseIterateResult } from '@shared/engine/executors/iterate'
import { stableInputJson } from '@shared/engine/input-fingerprint'
import type { NodeCardShape } from './NodeCardShape'
import { missingFrameImages } from '../engine/storyboard-media'
import { deriveGraph } from './graph'

type FrameTarget = { loop: TLShapeId; generator: TLShapeId }

/** Look up a shot in its actual loop(s); position/finishing order and similarly named cards are irrelevant. */
export function storyboardFrameTargets(editor: Editor, boardId: string): FrameTarget[] {
  const graph = deriveGraph(editor)
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  const pairs: FrameTarget[] = []
  for (const edge of graph.edges) {
    if (
      edge.from.nodeId !== boardId ||
      edge.from.portId !== 'out-items' ||
      edge.to.portId !== 'in-list' ||
      byId.get(edge.to.nodeId)?.type !== 'iterate'
    )
      continue
    for (const step of graph.edges) {
      if (
        step.from.nodeId === edge.to.nodeId &&
        step.from.portId === 'out-item' &&
        step.to.portId === 'in-prompt' &&
        byId.get(step.to.nodeId)?.type === 'image-gen'
      )
        pairs.push({ loop: edge.to.nodeId as TLShapeId, generator: step.to.nodeId as TLShapeId })
    }
  }
  return pairs
}
function recordedFrameIds(
  editor: Editor,
  boardId: string,
  item: Record<string, unknown>
): string[] {
  const result = new Set<string>()
  for (const { loop, generator } of storyboardFrameTargets(editor, boardId)) {
    const shape = editor.getShape<NodeCardShape>(loop)
    const parsed = parseIterateResult(
      String(shape?.meta.nodeResult ?? ''),
      shape?.meta.iterationCheckpoint
    )
    const bound = parsed?.items.find(
      (entry) =>
        entry.source?.itemId === item.id &&
        (entry.status === 'done' || entry.status === 'reused') &&
        stableInputJson(entry.item) === stableInputJson(item)
    )
    const value = bound?.outputs?.[generator]?.['out-image'] as
      { kind?: unknown; mediaId?: unknown } | undefined
    if (value?.kind === 'image' && typeof value.mediaId === 'string') result.add(value.mediaId)
  }
  return [...result]
}

export async function storyboardCurrentFrameIds(
  editor: Editor, boardId: string, item: Record<string, unknown>, projectId: string
): Promise<string[]> {
  const recorded = recordedFrameIds(editor, boardId, item)
  if (!recorded.length) return []
  const missing = await missingFrameImages(projectId, recorded)
  const current = new Set(recordedFrameIds(editor, boardId, item))
  return recorded.filter(id => !missing.has(id) && current.has(id))
}
