import {
  computed,
  unsafe__withoutCapture,
  type Computed,
  type Editor,
  type TLShapeId
} from 'tldraw'
import { getNodeType } from '../nodes/registry'
import type { NodeCardShape } from './NodeCardShape'
import type { PortDecl } from '@shared/types'
import { resolveNodeCanvasPorts } from './node-port-layout'
import { CanvasSpatialIndex, type CanvasBounds } from './canvas-spatial-index'
import { nodePageIndex, type NodePageIndex } from './node-page-index'

export interface CanvasNodeGeometry extends CanvasBounds {
  id: TLShapeId
  x: number
  y: number
  width: number
  height: number
  opacity: number
  maskEligible: boolean
}

export interface CanvasGeometryChange {
  fromRevision: number
  /** Membership/order or history loss: callers rebuild from the current page. */
  full: boolean
  /** Node IDs whose rendered bounds or node-controlled visual relationships may change. */
  ids: ReadonlySet<TLShapeId>
  /** Node IDs whose visual port geometry/contract can change even at the same coordinates. */
  portIds: ReadonlySet<TLShapeId>
  /** Real and legacy/provenance arrows incident to the changed nodes/bindings. */
  arrowIds: ReadonlySet<TLShapeId>
}

export interface CanvasGeometryIndex {
  pageId: string | null
  revision: number
  topologyVersion: number
  entries: ReadonlyMap<TLShapeId, CanvasNodeGeometry>
  changes: CanvasGeometryChange
  entry(id: TLShapeId): CanvasNodeGeometry | undefined
  query(bounds: CanvasBounds): CanvasNodeGeometry[]
}

interface IndexState extends CanvasGeometryIndex {
  topology: NodePageIndex
}

interface StoreRecord {
  id?: string
  typeName?: string
  type?: string
  x?: number
  y?: number
  rotation?: number
  index?: string
  opacity?: number
  parentId?: string
  fromId?: string
  toId?: string
  props?: Readonly<Record<string, unknown>>
  meta?: Readonly<Record<string, unknown>>
}

interface StoreDiff {
  added: Record<string, StoreRecord>
  updated: Record<string, [StoreRecord, StoreRecord]>
  removed: Record<string, StoreRecord>
}

interface StoreHistory {
  get: () => number
  getDiffSince: (epoch: number) => unknown
}

const SHAPE_META = [
  'artifactProducerId',
  'artifactProducerPortId',
  'artifactLinkHidden',
  'iterationTemplateCard',
  'iterationTemplateBodyIds',
  'iterationTemplateExpanded',
  'iterationTemplateLoopId',
  'iterationTemplateMember',
  'iterationLaneRole',
  'stackRole'
] as const

function sameField(left: unknown, right: unknown): boolean {
  if (left === right) return true
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, i) => value === right[i])
  )
}

function sameVisualPortContract(before: readonly PortDecl[], after: readonly PortDecl[]): boolean {
  return (
    before.length === after.length &&
    before.every((port, index) => {
      const next = after[index]
      return (
        port.id === next.id &&
        port.dir === next.dir &&
        port.type === next.type &&
        port.schema?.id === next.schema?.id &&
        port.schema?.version === next.schema?.version &&
        port.cardinality === next.cardinality &&
        port.required === next.required &&
        port.exclusiveGroup === next.exclusiveGroup
      )
    })
  )
}

function portContractChanged(before: StoreRecord, after: StoreRecord): boolean {
  if (before.props?.nodeType !== after.props?.nodeType) return true
  const type = after.props?.nodeType
  if (
    typeof type !== 'string' ||
    (before.props?.config === after.props?.config &&
      (type !== 'composite' || before.meta?.compositeManifest === after.meta?.compositeManifest)) ||
    !getNodeType(type)?.resolvePorts
  )
    return false

  try {
    // Editing business text (e.g. source code) can change config without affecting
    // either anchor positions or drag compatibility. Compare the actual ordered ports.
    const previous = resolveNodeCanvasPorts(before as unknown as NodeCardShape).ports
    const current = resolveNodeCanvasPorts(after as unknown as NodeCardShape).ports
    return (
      !sameVisualPortContract(previous.in, current.in) ||
      !sameVisualPortContract(previous.out, current.out)
    )
  } catch {
    // A damaged/not yet supported contract never reuses stale geometry.
    return true
  }
}

function readGeometry(editor: Editor, shape: NodeCardShape): CanvasNodeGeometry | undefined {
  const bounds = editor.getShapePageBounds(shape.id)
  if (!bounds) return undefined
  return {
    id: shape.id,
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minX: bounds.minX,
    minY: bounds.minY,
    maxX: bounds.maxX,
    maxY: bounds.maxY,
    opacity: shape.opacity,
    maskEligible: shape.opacity !== 0 && !shape.meta?.iterationTemplateCard
  }
}

function makeSnapshot(
  pageId: string | null,
  revision: number,
  topology: NodePageIndex,
  entries: ReadonlyMap<TLShapeId, CanvasNodeGeometry>,
  changes: CanvasGeometryChange
): IndexState {
  // No eager grid rebuild on render revisions. Clients doing repeated spatial
  // queries within a snapshot share its grid, while older snapshots stay stable.
  let spatial: CanvasSpatialIndex<CanvasNodeGeometry> | undefined
  return {
    pageId,
    revision,
    topologyVersion: topology.version,
    topology,
    entries,
    changes,
    entry: (id) => entries.get(id),
    query: (bounds) => {
      if (!spatial) {
        spatial = new CanvasSpatialIndex()
        for (const item of entries.values()) spatial.set(item.id, item, item)
      }
      return spatial.query(bounds)
    }
  }
}

function buildAll(editor: Editor, pageId: string | null, previous?: IndexState): IndexState {
  const topology = nodePageIndex(editor)
  const entries = new Map<TLShapeId, CanvasNodeGeometry>()
  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.type !== 'node-card') continue
    const entry = readGeometry(editor, shape)
    if (entry) entries.set(shape.id, entry)
  }
  const last = previous?.revision ?? 0
  return makeSnapshot(pageId, last + 1, topology, entries, {
    fromRevision: last,
    full: true,
    ids: new Set(),
    portIds: new Set(),
    arrowIds: new Set()
  })
}

function applyDiff(
  editor: Editor,
  pageId: string | null,
  previous: IndexState,
  diffs: readonly StoreDiff[]
): IndexState {
  const boundsIds = new Set<TLShapeId>()
  const ids = new Set<TLShapeId>()
  const portIds = new Set<TLShapeId>()
  const arrowIds = new Set<TLShapeId>()
  const changedLoopIds = new Set<string>()
  let rebuild = false

  const onRecord = (before?: StoreRecord, after?: StoreRecord): void => {
    const record = after ?? before
    if (!record?.id) return
    if (record.typeName === 'binding') {
      if (record.type !== 'arrow') return
      // Normalized anchor drags do not change the derived card port geometry.
      if (
        !before ||
        !after ||
        before.fromId !== after.fromId ||
        before.toId !== after.toId ||
        before.props?.terminal !== after.props?.terminal
      ) {
        if (before?.fromId) arrowIds.add(before.fromId as TLShapeId)
        if (after?.fromId) arrowIds.add(after.fromId as TLShapeId)
        if (before?.toId) portIds.add(before.toId as TLShapeId)
        if (after?.toId) portIds.add(after.toId as TLShapeId)
      }
      return
    }
    if (record.typeName !== 'shape') return
    const id = record.id as TLShapeId
    if (record.type === 'arrow') {
      if (
        !before ||
        !after ||
        before.index !== after.index ||
        before.opacity !== after.opacity ||
        before.parentId !== after.parentId ||
        before.meta?.fromPort !== after.meta?.fromPort ||
        before.meta?.toPort !== after.meta?.toPort ||
        before.meta?.iterationProvenance !== after.meta?.iterationProvenance
      )
        arrowIds.add(id)
      return
    }
    if (
      !before ||
      !after ||
      before.parentId !== after.parentId ||
      before.index !== after.index ||
      before.type !== after.type
    ) {
      // Page membership, reparenting and paint order require rebuilding the ordered view.
      if (record.type === 'node-card' || record.type === 'group' || record.type === 'frame')
        rebuild = true
      return
    }
    const moved =
      before.x !== after.x ||
      before.y !== after.y ||
      before.rotation !== after.rotation ||
      before.opacity !== after.opacity ||
      before.props?.w !== after.props?.w ||
      before.props?.h !== after.props?.h
    if (record.type !== 'node-card') {
      if (!moved && before.meta?.collapsed === after.meta?.collapsed) return
      if (typeof editor.getShapeAndDescendantIds !== 'function') {
        rebuild = true
        return
      }
      for (const child of editor.getShapeAndDescendantIds([id])) {
        if (previous.entries.has(child)) {
          boundsIds.add(child)
          ids.add(child)
          portIds.add(child)
        }
        if (previous.topology.rawArrowById.has(child)) arrowIds.add(child)
      }
      return
    }

    if (moved || before.meta?.iterationTemplateCard !== after.meta?.iterationTemplateCard) {
      boundsIds.add(id)
      ids.add(id)
    }
    if (
      portContractChanged(before, after) ||
      before.meta?.stackRole !== after.meta?.stackRole ||
      before.meta?.iterationLaneRole !== after.meta?.iterationLaneRole ||
      before.props?.h !== after.props?.h
    )
      portIds.add(id)
    if (SHAPE_META.some((key) => !sameField(before.meta?.[key], after.meta?.[key]))) {
      ids.add(id)
      for (const raw of [before.meta?.artifactProducerId, after.meta?.artifactProducerId]) {
        if (typeof raw === 'string') portIds.add(raw as TLShapeId)
      }
      for (const raw of [before.meta?.iterationTemplateCard, after.meta?.iterationTemplateCard]) {
        if (typeof raw === 'string') changedLoopIds.add(raw)
      }
    }
  }

  for (const diff of diffs) {
    for (const record of Object.values(diff.added)) onRecord(undefined, record)
    for (const [before, after] of Object.values(diff.updated)) onRecord(before, after)
    for (const record of Object.values(diff.removed)) onRecord(record, undefined)
  }
  if (rebuild) return buildAll(editor, pageId, previous)
  if (!ids.size && !portIds.size && !arrowIds.size) return previous

  const topology = nodePageIndex(editor)
  const knownNodes = topology.nodeCardIdSet
  const addNodeIfPresent = (id: TLShapeId | null, set: Set<TLShapeId>): void => {
    if (id && (previous.entries.has(id) || knownNodes.has(id))) set.add(id)
  }
  for (const id of arrowIds) {
    for (const raw of [topology.rawArrowById.get(id), previous.topology.rawArrowById.get(id)]) {
      if (!raw) continue
      addNodeIfPresent(raw.startId, portIds)
      addNodeIfPresent(raw.endId, portIds)
    }
  }
  for (const loopId of changedLoopIds) {
    for (const topologyIndex of [topology, previous.topology]) {
      for (const member of topologyIndex.templateMemberIdsByLoopId.get(loopId) ?? [])
        ids.add(member)
    }
  }

  // Only actual geometry changes need a copy. Other changes retain the entry map
  // (e.g. a source switches to a different port, same box).
  let entries: ReadonlyMap<TLShapeId, CanvasNodeGeometry> = previous.entries
  let edited: Map<TLShapeId, CanvasNodeGeometry> | undefined
  for (const id of boundsIds) {
    if (!knownNodes.has(id)) continue
    const shape = editor.getShape<NodeCardShape>(id)
    const prior = previous.entries.get(id)
    const item = shape?.type === 'node-card' ? readGeometry(editor, shape) : undefined
    if (Boolean(prior) !== Boolean(item)) return buildAll(editor, pageId, previous)
    if (!item) continue
    edited ??= new Map(previous.entries)
    edited.set(id, item)
  }
  if (edited) entries = edited

  for (const id of portIds) addNodeIfPresent(id, ids)
  // Keep synthetic relationships discoverable without pretending that they are real arrows.
  const relatedNodes = new Set<TLShapeId>()
  for (const id of ids) {
    for (const topologyIndex of [topology, previous.topology]) {
      for (const asset of topologyIndex.artifacts.get(id) ?? []) relatedNodes.add(asset.id)
      for (const frame of topologyIndex.templateFrameIdsByBodyId.get(id) ?? [])
        relatedNodes.add(frame)
      const loopFrame = topologyIndex.templateCardByLoopId.get(id)
      if (loopFrame) relatedNodes.add(loopFrame)
      for (const arrow of topologyIndex.arrows.get(id) ?? []) arrowIds.add(arrow.id)
    }
  }
  for (const id of relatedNodes) ids.add(id)
  return makeSnapshot(pageId, previous.revision + 1, topology, entries, {
    fromRevision: previous.revision,
    full: false,
    ids,
    portIds,
    arrowIds
  })
}

const indexes = new WeakMap<Editor, Computed<IndexState>>()

/** Same-tick derived state. Non-Electron/lightweight stores can safely rebuild. */
export function canvasGeometryIndex(editor: Editor): CanvasGeometryIndex {
  const history = (editor.store as { history?: StoreHistory } | undefined)?.history
  if (!history || typeof history.getDiffSince !== 'function') {
    return buildAll(editor, editor.getCurrentPageId?.() ?? null)
  }
  let index = indexes.get(editor)
  if (!index) {
    index = computed<IndexState>('canvas page geometry', (old, epoch) => {
      history.get()
      const pageId = editor.getCurrentPageId?.() ?? null
      const previous = old && typeof old === 'object' && 'revision' in old ? old : undefined
      return unsafe__withoutCapture(() => {
        if (!previous || previous.pageId !== pageId) return buildAll(editor, pageId, previous)
        const diffs = history.getDiffSince(epoch)
        if (!Array.isArray(diffs)) return buildAll(editor, pageId, previous)
        return applyDiff(editor, pageId, previous, diffs as StoreDiff[])
      })
    })
    indexes.set(editor, index)
  }
  return index.get()
}
