import { computed, type Computed, type Editor, type TLShape, type TLShapeId } from 'tldraw'

export interface IndexedArrowEdge {
  arrow: TLShape
  arrowId: TLShapeId
  startId: TLShapeId | null
  endId: TLShapeId | null
  fromPort: string | null
  toPort: string | null
  connectOrder: number | null
  iterationProvenance: string | null
}

export interface NodePageCounts {
  nodes: number
  edges: number
  mediaNodes: number
  groups: number
  backdrops: number
  controlFlowNodes: number
  humanTaskNodes: number
}

export interface NodePageIndex {
  version: number
  signature: string
  sequence: Map<string, number>
  /** Original editor visit order, independent of the displayed card sequence. */
  nodeCardIds: readonly TLShapeId[]
  nodeCardIdSet: ReadonlySet<TLShapeId>
  /** Bound and unbound arrows, including legacy/provenance shapes, not execution edges. */
  rawArrowById: ReadonlyMap<TLShapeId, IndexedArrowEdge>
  templateCardByLoopId: ReadonlyMap<string, TLShapeId>
  templateMemberIdsByLoopId: ReadonlyMap<string, readonly TLShapeId[]>
  templateFrameIdsByBodyId: ReadonlyMap<string, readonly TLShapeId[]>
  /** 兼容既有字段：与某节点相连的全部 arrow shape。 */
  arrows: Map<string, TLShape[]>
  /** 预解析、已按 shape.index 排好序的入边（O(deg_in) 直接消费）。 */
  incomingByNode: Map<string, readonly IndexedArrowEdge[]>
  /** 预解析、已按 connectOrder 优先 + shape.index 排好序的入边（供多图/多视频引用）。 */
  orderedIncomingByNode: Map<string, readonly IndexedArrowEdge[]>
  /** 预解析出边。 */
  outgoingByNode: Map<string, readonly IndexedArrowEdge[]>
  /** 每节点已连接的 in/out 端口集合（直接替代 collectNodePortConnections 全页扫描）。 */
  portConnections: Map<string, { in: Set<string>; out: Set<string> }>
  artifacts: Map<string, TLShape[]>
  /** 画布规模统计（供性能档位状态机与覆盖层快速短路，O(1) 读取）。 */
  counts: NodePageCounts
}

const MEDIA_NODE_TYPES = new Set([
  'image',
  'image-gen',
  'image-edit',
  'image-crop',
  'image-split',
  'video',
  'video-asset',
  'video-frame',
  'video-clip',
  'video-depth',
  'video-clay'
])

const CONTROL_FLOW_NODE_TYPES = new Set(['agent', 'state-machine', 'ai-review'])

function compareIndex(a: TLShape, b: TLShape): number {
  return String(a.index ?? '').localeCompare(String(b.index ?? ''))
}

function compareConnectOrder(a: IndexedArrowEdge, b: IndexedArrowEdge): number {
  if (a.connectOrder !== null && b.connectOrder !== null) return a.connectOrder - b.connectOrder
  if (a.connectOrder !== null) return -1
  if (b.connectOrder !== null) return 1
  return compareIndex(a.arrow, b.arrow)
}

function buildNodePageIndex(
  editor: Editor,
  version: number,
  computeSignature: boolean
): NodePageIndex {
  const sequence = new Map<string, number>()
  const arrows = new Map<string, TLShape[]>()
  const incomingByNode = new Map<string, IndexedArrowEdge[]>()
  const outgoingByNode = new Map<string, IndexedArrowEdge[]>()
  const portConnections = new Map<string, { in: Set<string>; out: Set<string> }>()
  const artifacts = new Map<string, TLShape[]>()
  const arrowSignatures: Array<[string, string, string]> = []

  const shapes = editor.getCurrentPageShapes()
  const nodeCards: TLShape[] = []
  const nodeCardIds = new Set<TLShapeId>()
  const rawArrowById = new Map<TLShapeId, IndexedArrowEdge>()
  const templateCardByLoopId = new Map<string, TLShapeId>()
  const templateMemberIdsByLoopId = new Map<string, TLShapeId[]>()
  const templateFrameIdsByBodyId = new Map<string, TLShapeId[]>()
  const appendId = (map: Map<string, TLShapeId[]>, key: string, id: TLShapeId): void => {
    const list = map.get(key)
    if (list) list.push(id)
    else map.set(key, [id])
  }
  const arrowShapes: TLShape[] = []

  let mediaNodes = 0
  let groups = 0
  let backdrops = 0
  let controlFlowNodes = 0
  let humanTaskNodes = 0

  for (const shape of shapes) {
    if (shape.type === 'node-card') {
      nodeCards.push(shape)
      nodeCardIds.add(shape.id)
      const nodeType = String((shape.props as { nodeType?: unknown } | undefined)?.nodeType ?? '')
      if (MEDIA_NODE_TYPES.has(nodeType)) mediaNodes += 1
      if (CONTROL_FLOW_NODE_TYPES.has(nodeType)) controlFlowNodes += 1
      if (nodeType === 'human-task') humanTaskNodes += 1
      const meta = shape.meta
      if (typeof meta?.iterationTemplateCard === 'string') {
        if (!templateCardByLoopId.has(meta.iterationTemplateCard)) {
          templateCardByLoopId.set(meta.iterationTemplateCard, shape.id)
        }
        if (Array.isArray(meta.iterationTemplateBodyIds)) {
          for (const bodyId of meta.iterationTemplateBodyIds) {
            if (typeof bodyId === 'string') appendId(templateFrameIdsByBodyId, bodyId, shape.id)
          }
        }
      }
      if (
        meta?.iterationTemplateMember === true &&
        typeof meta.iterationTemplateLoopId === 'string'
      ) {
        appendId(templateMemberIdsByLoopId, meta.iterationTemplateLoopId, shape.id)
      }
    } else if (shape.type === 'arrow') {
      arrowShapes.push(shape)
    } else if (shape.type === 'group') {
      groups += 1
    } else if (shape.type === 'backdrop') {
      backdrops += 1
    }
  }

  nodeCards.sort(compareIndex)
  nodeCards.forEach((shape, idx) => sequence.set(shape.id, idx + 1))

  const forPortConn = (id: string): { in: Set<string>; out: Set<string> } => {
    let entry = portConnections.get(id)
    if (!entry) {
      entry = { in: new Set<string>(), out: new Set<string>() }
      portConnections.set(id, entry)
    }
    return entry
  }

  const appendShape = (map: Map<string, TLShape[]>, id: string, shape: TLShape): void => {
    const list = map.get(id) ?? []
    list.push(shape)
    map.set(id, list)
  }

  const appendEdge = (
    map: Map<string, IndexedArrowEdge[]>,
    id: string,
    edge: IndexedArrowEdge
  ): void => {
    const list = map.get(id) ?? []
    list.push(edge)
    map.set(id, list)
  }

  arrowShapes.sort(compareIndex)
  let edgeCount = 0

  for (const shape of arrowShapes) {
    const bindings = editor.getBindingsFromShape(shape.id, 'arrow')
    const start = bindings.find((b) => b.props?.terminal === 'start')
    const end = bindings.find((b) => b.props?.terminal === 'end')
    const startId = (start?.toId as TLShapeId | undefined) ?? null
    const endId = (end?.toId as TLShapeId | undefined) ?? null
    const fromPort = typeof shape.meta?.fromPort === 'string' ? shape.meta.fromPort : null
    const toPort = typeof shape.meta?.toPort === 'string' ? shape.meta.toPort : null
    const connectOrder =
      typeof shape.meta?.connectOrder === 'number' ? shape.meta.connectOrder : null
    const iterationProvenance =
      typeof shape.meta?.iterationProvenance === 'string' ? shape.meta.iterationProvenance : null

    const edge: IndexedArrowEdge = {
      arrow: shape,
      arrowId: shape.id,
      startId,
      endId,
      fromPort,
      toPort,
      connectOrder,
      iterationProvenance
    }

    rawArrowById.set(shape.id, edge)

    const endpoints = new Set(bindings.map((binding) => binding.toId))
    for (const id of endpoints) appendShape(arrows, id, shape)
    if (startId) appendEdge(outgoingByNode, startId, edge)
    if (endId) appendEdge(incomingByNode, endId, edge)

    if (startId && endId && fromPort && toPort) {
      edgeCount += 1
      if (nodeCardIds.has(startId)) forPortConn(startId).out.add(fromPort)
      if (nodeCardIds.has(endId)) forPortConn(endId).in.add(toPort)
    }

    if (computeSignature) {
      arrowSignatures.push([
        shape.id,
        shape.index,
        bindings
          .map((binding) => `${binding.toId}:${binding.props?.terminal ?? ''}`)
          .sort()
          .join(',')
      ])
    }
  }

  for (const shape of nodeCards) {
    const meta = shape.meta as Record<string, unknown> | undefined
    if (typeof meta?.artifactProducerId === 'string') {
      appendShape(artifacts, meta.artifactProducerId, shape)
      if (meta.artifactLinkHidden !== true && typeof meta.artifactProducerPortId === 'string') {
        forPortConn(meta.artifactProducerId).out.add(meta.artifactProducerPortId)
      }
    }
  }

  const orderedIncomingByNode = new Map<string, readonly IndexedArrowEdge[]>()
  for (const [nodeId, list] of incomingByNode) {
    const hasConnectOrder = list.some((e) => e.connectOrder !== null)
    orderedIncomingByNode.set(nodeId, hasConnectOrder ? [...list].sort(compareConnectOrder) : list)
  }

  const signature = computeSignature
    ? JSON.stringify([
        [...sequence],
        groups,
        backdrops,
        [...arrows].map(([id, items]) => [
          id,
          items.map((item) => [
            item.id,
            item.meta?.fromPort,
            item.meta?.toPort,
            item.meta?.connectOrder
          ])
        ]),
        arrowSignatures,
        nodeCards.map((shape) => [shape.id, (shape.props as { nodeType?: string })?.nodeType]),
        [...nodeCardIds],
        [...templateCardByLoopId],
        [...templateMemberIdsByLoopId],
        [...templateFrameIdsByBodyId],
        [...rawArrowById.values()].map((arrow) => [
          arrow.arrowId,
          arrow.startId,
          arrow.endId,
          arrow.fromPort,
          arrow.toPort,
          arrow.connectOrder,
          arrow.iterationProvenance,
          arrow.arrow.opacity
        ]),
        [...artifacts].map(([id, items]) => [
          id,
          items.map((item) => [
            item.id,
            item.meta?.artifactProducerPortId,
            item.meta?.artifactLinkHidden === true
          ])
        ])
      ])
    : `v:${version}`

  return {
    version,
    signature,
    sequence,
    nodeCardIds: [...nodeCardIds],
    nodeCardIdSet: nodeCardIds,
    rawArrowById,
    templateCardByLoopId,
    templateMemberIdsByLoopId,
    templateFrameIdsByBodyId,
    arrows,
    incomingByNode,
    orderedIncomingByNode,
    outgoingByNode,
    portConnections,
    artifacts,
    counts: {
      nodes: nodeCards.length,
      edges: edgeCount,
      mediaNodes,
      groups,
      backdrops,
      controlFlowNodes,
      humanTaskNodes
    }
  }
}

interface StoreChangeRecord {
  typeName?: string
  type?: string
  index?: string
  parentId?: string
  currentPageId?: string
  opacity?: number
  fromId?: string
  toId?: string
  props?: Record<string, unknown>
  meta?: Record<string, unknown>
}

function recordAffectsTopology(
  before: StoreChangeRecord | undefined,
  after: StoreChangeRecord | undefined
): boolean {
  const rec = after ?? before
  if (!rec) return false
  if (rec.typeName === 'instance') {
    return before?.currentPageId !== after?.currentPageId
  }
  if (rec.typeName === 'binding') {
    if (!before || !after) return true
    return (
      before.fromId !== after.fromId ||
      before.toId !== after.toId ||
      before.props?.terminal !== after.props?.terminal
    )
  }
  if (rec.typeName !== 'shape') return false
  if (!before || !after) {
    return (
      rec.type === 'node-card' ||
      rec.type === 'arrow' ||
      rec.type === 'group' ||
      rec.type === 'backdrop'
    )
  }
  // A container or an unbound arrow may leave the current page without any
  // of its descendant node-card or binding records being modified.
  if (before.parentId !== after.parentId || before.type !== after.type) return true
  if (after.type === 'node-card') {
    return (
      before.index !== after.index ||
      before.props?.nodeType !== after.props?.nodeType ||
      before.meta?.artifactProducerId !== after.meta?.artifactProducerId ||
      before.meta?.artifactLinkHidden !== after.meta?.artifactLinkHidden ||
      before.meta?.artifactProducerPortId !== after.meta?.artifactProducerPortId ||
      before.meta?.iterationTemplateCard !== after.meta?.iterationTemplateCard ||
      before.meta?.iterationTemplateMember !== after.meta?.iterationTemplateMember ||
      before.meta?.iterationTemplateLoopId !== after.meta?.iterationTemplateLoopId ||
      before.meta?.iterationTemplateBodyIds !== after.meta?.iterationTemplateBodyIds
    )
  }
  if (after.type === 'arrow') {
    return (
      before.index !== after.index ||
      before.opacity !== after.opacity ||
      before.meta?.fromPort !== after.meta?.fromPort ||
      before.meta?.toPort !== after.meta?.toPort ||
      before.meta?.connectOrder !== after.meta?.connectOrder ||
      before.meta?.iterationProvenance !== after.meta?.iterationProvenance
    )
  }
  return false
}

function changesAffectTopology(changes: {
  added: Record<string, unknown>
  updated: Record<string, [unknown, unknown]>
  removed: Record<string, unknown>
}): boolean {
  for (const key in changes.added) {
    if (recordAffectsTopology(undefined, changes.added[key] as StoreChangeRecord)) return true
  }
  for (const key in changes.removed) {
    if (recordAffectsTopology(changes.removed[key] as StoreChangeRecord, undefined)) return true
  }
  for (const key in changes.updated) {
    const [before, after] = changes.updated[key] as [StoreChangeRecord, StoreChangeRecord]
    if (recordAffectsTopology(before, after)) return true
  }
  return false
}

interface StoreHistoryAtom {
  get: () => number
  getDiffSince: (epoch: number) => unknown
}

const incrementalIndexes = new WeakMap<Editor, Computed<NodePageIndex>>()
const fallbackIndexes = new WeakMap<Editor, NodePageIndex>()

/**
 * 编辑器级共享拓扑与序号索引。
 *
 * - 真实 Editor：直接订阅 `editor.store.history`（同步推进，不经过 `store.listen` 的 rAF 节流）
 *   并通过 `getDiffSince(lastComputedEpoch)` 增量判断拓扑变更：
 *   纯坐标移动（x/y）、尺寸调整（w/h）、文本编辑、运行状态更新期间 O(1) 返回旧引用，
 *   零全页扫描、零排序、零 JSON.stringify；新增/删除节点或连线则在同 tick 同步可见。
 * - 无 `store.history` 的轻量编辑器：无法保证存在响应式依赖，重算签名后复用不变的索引。
 */
export function nodePageIndex(editor: Editor): NodePageIndex {
  const history = (editor.store as unknown as { history?: StoreHistoryAtom } | undefined)?.history
  if (history && typeof history.get === 'function' && typeof history.getDiffSince === 'function') {
    let index = incrementalIndexes.get(editor)
    if (!index) {
      let version = 0
      index = computed<NodePageIndex>(
        'node page relation index',
        (prev, lastComputedEpoch) => {
          history.get()
          if (prev && typeof prev === 'object' && 'version' in prev) {
            const diffs = history.getDiffSince(lastComputedEpoch)
            if (
              Array.isArray(diffs) &&
              !diffs.some((diff) =>
                changesAffectTopology(
                  diff as {
                    added: Record<string, unknown>
                    updated: Record<string, [unknown, unknown]>
                    removed: Record<string, unknown>
                  }
                )
              )
            ) {
              return prev as NodePageIndex
            }
          }
          version += 1
          return buildNodePageIndex(editor, version, false)
        },
        { isEqual: (a: NodePageIndex, b: NodePageIndex) => a === b }
      )
      incrementalIndexes.set(editor, index)
    }
    return index.get()
  }

  const previous = fallbackIndexes.get(editor)
  const current = buildNodePageIndex(editor, (previous?.version ?? 0) + 1, true)
  if (previous?.signature === current.signature) return previous
  fallbackIndexes.set(editor, current)
  return current
}

export function disposeNodePageIndex(editor: Editor): void {
  incrementalIndexes.delete(editor)
  fallbackIndexes.delete(editor)
}
