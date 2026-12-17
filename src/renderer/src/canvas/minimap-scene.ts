import { computed, type Computed, type Editor, type TLShape, type TLShapeId } from 'tldraw'
import { getNodeType } from '../nodes/registry'
import type { NodeCardShape } from './NodeCardShape'
import { minimapDocumentBounds, type MapBounds, type MapRect } from './minimap-geometry'

export interface MinimapNode extends MapRect {
  id: TLShapeId
  color: string
}

interface MinimapEdge {
  id: TLShapeId
  x1: number
  y1: number
  x2: number
  y2: number
}

export interface MinimapScene {
  pageId: string
  nodes: MinimapNode[]
  edges: MinimapEdge[]
  bounds: MapBounds | null
}

function readScene(editor: Editor, pageId: string): MinimapScene {
  const nodes: MinimapNode[] = []
  const arrows: TLShape[] = []
  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.type === 'node-card') {
      const node: NodeCardShape = shape
      nodes.push({
        id: node.id,
        x: node.x,
        y: node.y,
        w: node.props.w,
        h: node.props.h,
        color: getNodeType(node.props.nodeType)?.color ?? '#09caf5'
      })
    } else if (shape.type === 'arrow') arrows.push(shape)
  }

  const byId = new Map(nodes.map((node) => [node.id, node]))
  const edges: MinimapEdge[] = []
  for (const arrow of arrows) {
    const bindings = editor.getBindingsFromShape(arrow.id, 'arrow')
    const start = bindings.find((binding) => binding.props.terminal === 'start')
    const end = bindings.find((binding) => binding.props.terminal === 'end')
    const from = start && byId.get(start.toId)
    const to = end && byId.get(end.toId)
    if (!from || !to) continue
    edges.push({
      id: arrow.id,
      x1: from.x + from.w,
      y1: from.y + from.h / 2,
      x2: to.x,
      y2: to.y + to.h / 2
    })
  }
  return { pageId, nodes, edges, bounds: minimapDocumentBounds(nodes) }
}

interface SceneRecord {
  typeName?: string
  type?: string
  parentId?: string
  index?: string
  x?: number
  y?: number
  fromId?: string
  toId?: string
  props?: { nodeType?: string; w?: number; h?: number; terminal?: string }
}

function recordChangesScene(before?: SceneRecord, after?: SceneRecord): boolean {
  const record = after ?? before
  if (record?.typeName === 'binding') {
    return (
      !before ||
      !after ||
      before.type !== after.type ||
      before.fromId !== after.fromId ||
      before.toId !== after.toId ||
      before.props?.terminal !== after.props?.terminal
    )
  }
  if (record?.typeName !== 'shape') return false
  if (!before || !after) return true
  if (before.parentId !== after.parentId || before.type !== after.type) return true
  if (record.type === 'arrow') return before.index !== after.index
  if (record.type !== 'node-card') return false
  return (
    before.x !== after.x ||
    before.y !== after.y ||
    before.index !== after.index ||
    before.props?.w !== after.props?.w ||
    before.props?.h !== after.props?.h ||
    before.props?.nodeType !== after.props?.nodeType
  )
}

function changesScene(diff: unknown): boolean {
  if (!diff || typeof diff !== 'object' || !('updated' in diff)) return true
  const changes = diff as {
    updated: Record<string, [SceneRecord, SceneRecord]>
    added: Record<string, SceneRecord>
    removed: Record<string, SceneRecord>
  }
  return (
    Object.values(changes.added).some((record) => recordChangesScene(undefined, record)) ||
    Object.values(changes.removed).some((record) => recordChangesScene(record)) ||
    Object.values(changes.updated).some(([before, after]) => recordChangesScene(before, after))
  )
}

const scenes = new WeakMap<Editor, Computed<MinimapScene>>()

/** Reactive document-only drawing snapshot. Camera/selection never participates
 * in the calculation; text, token streaming and run state don't change the map. */
export function canvasMinimapScene(editor: Editor): MinimapScene {
  const history = editor.store?.history
  if (!history?.getDiffSince) return readScene(editor, editor.getCurrentPageId())
  let scene = scenes.get(editor)
  if (!scene) {
    scene = computed<MinimapScene>('minimap document geometry', (previous, epoch) => {
      history.get()
      const pageId = editor.getCurrentPageId()
      if (
        previous &&
        typeof previous === 'object' &&
        'pageId' in previous &&
        previous.pageId === pageId
      ) {
        const changes = history.getDiffSince(epoch)
        if (Array.isArray(changes) && !changes.some(changesScene)) return previous
      }
      return readScene(editor, pageId)
    })
    scenes.set(editor, scene)
  }
  return scene.get()
}
