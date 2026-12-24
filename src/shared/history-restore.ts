import { chatConversations, parseChat } from './engine/chat-data'
import { timelineMediaIds } from './timeline-document'
import { stableInputJson } from './engine/input-fingerprint'

// T05（F02）：快照恢复前的媒体完整性预检。纯函数，供 CanvasSidePanel 的
// 恢复流程与单元测试共用；不做任何 IO。
/** 从 tldraw store 快照中提取全部节点卡片引用的媒体 ID（按出现顺序去重）。 */
export function extractSnapshotMediaIds(snapshot: unknown): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const store = (snapshot as { store?: Record<string, unknown> } | null)?.store
  if (!store) return out
  const add = (id: unknown): void => {
    if (typeof id === 'string' && id && !seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  // Only inspect declared persistence containers and media reference fields.
  // Free text, prompts, chat documents and diagnostic messages are never scanned.
  const referenceKeys = new Set([
    'mediaId',
    'selectedMediaId',
    'referenceMediaId',
    'refMediaId',
    'backgroundMediaId',
    'depthMediaId'
  ])
  const referenceLists = new Set(['referenceMediaIds', 'sourceMediaIds'])
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit)
      return
    }
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      if (referenceKeys.has(key)) add(child)
      else if (referenceLists.has(key) && Array.isArray(child)) child.forEach(add)
      else if (!['text', 'prompt', 'system', 'content', 'documents'].includes(key)) visit(child)
    }
  }
  const parseContainer = (value: unknown): void => {
    if (typeof value !== 'string') return visit(value)
    try {
      visit(JSON.parse(value))
    } catch {
      /* Legacy invalid JSON is not a media reference. */
    }
  }
  for (const record of Object.values(store)) {
    if (!record || typeof record !== 'object') continue
    const shape = record as {
      type?: string
      props?: { nodeType?: string; text?: string; mediaId?: unknown; config?: unknown }
      meta?: { nodeResult?: unknown; nodeExtra?: unknown; pinnedOutput?: unknown; storyboardFrameRefs?: unknown }
    }
    if (shape.type !== 'node-card') continue
    if (shape.props?.nodeType === 'chat' && shape.props.text) {
      for (const conversation of chatConversations(parseChat(shape.props.text)))
        for (const message of conversation.messages)
          for (const image of message.images ?? []) add(image.mediaId)
    }
    if (shape.props?.nodeType === 'timeline') {
      for (const id of timelineMediaIds(shape.props.text)) add(id)
    }
    if (shape.props?.nodeType === 'storyboard') {
      const pinsByShot = shape.meta?.storyboardFrameRefs
      if (pinsByShot && typeof pinsByShot === 'object' && !Array.isArray(pinsByShot)) {
        for (const pins of Object.values(pinsByShot)) {
          if (!Array.isArray(pins)) continue
          for (const pin of pins) {
            if (pin && typeof pin === 'object') add((pin as { mediaId?: unknown }).mediaId)
          }
        }
      }
    }
    add(shape.props?.mediaId)
    parseContainer(shape.props?.config)
    parseContainer(shape.meta?.nodeResult)
    parseContainer(shape.meta?.nodeExtra)
    parseContainer(shape.meta?.pinnedOutput)
  }
  return out
}

export interface SnapshotMediaDiff {
  /** 快照引用且当前项目媒体库中存在的 ID。 */
  available: string[]
  /** 快照引用但媒体库缺失的 ID——恢复后这些预览将无法显示。 */
  missing: string[]
}

/** 对照当前项目媒体库，划分快照引用的媒体为可用/缺失。 */
export function diffSnapshotMedia(
  snapshotMediaIds: string[],
  availableMediaIds: ReadonlySet<string>
): SnapshotMediaDiff {
  const available: string[] = []
  const missing: string[] = []
  for (const id of snapshotMediaIds) {
    ;(availableMediaIds.has(id) ? available : missing).push(id)
  }
  return { available, missing }
}

/** 便利封装：一步完成提取+对照。 */
export function checkSnapshotMedia(
  snapshot: unknown,
  availableMediaIds: ReadonlySet<string>
): SnapshotMediaDiff {
  return diffSnapshotMedia(extractSnapshotMediaIds(snapshot), availableMediaIds)
}

type RecordData = Record<string, unknown>
function record(value: unknown): value is RecordData {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export interface CanvasHistoryDocument {
  snapshot: unknown
  graph: { nodes: unknown[]; edges: unknown[]; groups: unknown[] }
}

export interface CanvasRestoreChange {
  id: string
  label: string
}

export type CanvasRestoreDiff = Record<
  'added' | 'removed' | 'modified',
  { count: number; examples: CanvasRestoreChange[] }
>

export interface CanvasRestorePreview {
  restoreId: string
  snapshotId: string
  label: string
  createdAt: number
  currentNodes: number
  targetNodes: number
  changes: Record<'nodes' | 'edges' | 'groups' | 'backdrops', CanvasRestoreDiff>
  media: SnapshotMediaDiff
  noChange: boolean
}

export interface CanvasRestoreReceipt {
  projectId: string
  restoreId: string
  snapshotId: string
  outcome: 'applied' | 'no-change' | 'not-applied' | 'unknown'
  graphVersion: number
  checkpointSnapshotId?: string
}

export interface CanvasRestoreIdentity {
  projectId: string
  restoreId: string
}

export interface CanvasRestorePreviewInput {
  projectId: string
  snapshotId: string
  current: CanvasHistoryDocument
}

export interface CanvasRestoreCommitInput extends CanvasRestoreIdentity {
  expectedGraphVersion: number
}

export interface CanvasRestorePlan {
  restoreId: string
  preview: CanvasRestorePreview
  target: CanvasHistoryDocument
}

/** tldraw camera/selection/presence are session records, not restorable content. */
export function canvasDocumentRecords(snapshot: unknown): RecordData {
  if (!record(snapshot) || !record(snapshot.store)) throw new Error('SNAPSHOT_INVALID')
  return Object.fromEntries(
    Object.entries(snapshot.store).filter(([id]) =>
      /^(shape|binding|asset|page|document):/.test(id)
    )
  )
}

export function canvasDocumentKey(snapshot: unknown): string {
  return stableInputJson(canvasDocumentRecords(snapshot))
}

/** Ignore the volatile creation timestamp injected by deriveGraph, not layout or persisted values. */
export function canvasHistoryKey(doc: CanvasHistoryDocument): string {
  const withoutClock = (item: unknown): unknown => {
    if (!record(item) || !record(item.meta)) return item
    const meta = { ...item.meta }
    delete meta.createdAt
    return { ...item, meta }
  }
  const sort = (items: unknown[]): unknown[] =>
    [...items].sort((a, b) =>
      String(record(a) ? a.id : '').localeCompare(String(record(b) ? b.id : ''))
    )
  return stableInputJson({
    document: canvasDocumentRecords(doc.snapshot),
    nodes: sort(doc.graph.nodes.map(withoutClock)),
    edges: sort(doc.graph.edges),
    groups: sort(doc.graph.groups)
  })
}

// These are the editor's projections of delivered content/receipts, not canvas definitions.
// Restore keeps the latest projection on a surviving logical node and never revives the old one.
const CURRENT_DELIVERY_META = [
  'nodeRun',
  'nodeRunHistory',
  'nodeResult',
  'nodeExtra',
  'archivedDeliveries',
  'humanTask',
  'humanTaskDraft',
  'humanTaskView',
  'agentTask',
  'agentAssetVersionId',
  'stateMachine',
  'compositePartial',
  'compositeResultStale',
  'artifactRunId',
  'iterationLaneRunId'
] as const
// Resumable task pointers must never be materialized from a canvas snapshot.
const LIVE_TASK_META = [
  'videoTaskId',
  'videoTaskOwner',
  'agentTaskId',
  'humanTaskPending',
  'stateMachinePending',
  'iterationCheckpoint',
  'iterationLaneStatus',
  'compositeRunId',
  'compositeCanvasRunId',
  'compositeWaiting'
] as const
const OUTPUT_MEDIA = new Set([
  'image-gen',
  'image-edit',
  'image-crop',
  'image-split',
  'timeline',
  'composite',
  'video',
  'video-clip',
  'video-depth',
  'video-clay',
  'video-frame',
  'speech',
  'tts',
  'sound-adjust',
  'silence-trim',
  'asr-subtitle',
  'vocal-separate'
])
const MEDIA_PROPS = ['mediaId', 'mediaPath', 'mediaMime'] as const
const TRANSIENT = new Set(['running', 'queued', 'pending'])
const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** Same projection for preview and commit. Preserve conversation and delivery only from live nodes. */
export function projectCanvasRestoreTarget(
  current: CanvasHistoryDocument,
  target: CanvasHistoryDocument
): CanvasHistoryDocument {
  const liveStore = canvasDocumentRecords(current.snapshot)
  const targetStore = canvasDocumentRecords(target.snapshot)
  const patchedProps = new Map<string, RecordData>()
  for (const [id, value] of Object.entries(targetStore)) {
    if (!record(value) || value.type !== 'node-card' || !record(value.props)) continue
    const props: RecordData = { ...value.props }
    const meta: RecordData = record(value.meta) ? { ...value.meta } : {}
    const live = liveStore[id]
    const existing =
      record(live) &&
      live.type === value.type &&
      record(live.props) &&
      live.props.nodeType === props.nodeType
        ? live
        : null
    const liveProps = existing && record(existing.props) ? existing.props : {}
    const liveMeta = existing && record(existing.meta) ? existing.meta : {}
    const liveStatus = text(liveProps.exec)
    props.exec = liveStatus && !TRANSIENT.has(liveStatus) ? liveStatus : 'idle'
    for (const key of CURRENT_DELIVERY_META) {
      if (Object.hasOwn(liveMeta, key)) meta[key] = liveMeta[key]
      else delete meta[key]
    }
    for (const key of LIVE_TASK_META) delete meta[key]
    const nodeType = text(props.nodeType)
    if (nodeType === 'chat') {
      // props.text includes conversations, attachments and their per-conversation configuration.
      // If the node was deleted, the recreated shell starts with an empty conversation.
      props.text = text(liveProps.text)
      for (const key of MEDIA_PROPS) props[key] = text(liveProps[key])
    } else if (OUTPUT_MEDIA.has(nodeType) && !meta.flowAssetRef && !meta.pinnedOutput) {
      // Input media and explicit pins belong to the restored definition; generation output does not.
      const livePinned = liveMeta.flowAssetRef || liveMeta.pinnedOutput
      for (const key of MEDIA_PROPS) props[key] = livePinned ? '' : text(liveProps[key])
    }
    if (nodeType === 'video' && typeof props.config === 'string' && props.config) {
      try {
        const config: unknown = JSON.parse(props.config)
        if (record(config) && Object.hasOwn(config, 'taskId')) {
          delete config.taskId
          props.config = JSON.stringify(config)
        }
      } catch {
        /* Do not manufacture a configuration when the original is unparseable. */
      }
    }
    targetStore[id] = { ...value, props, meta }
    patchedProps.set(id, props)
  }
  if (!record(target.snapshot)) throw new Error('SNAPSHOT_INVALID')
  return {
    snapshot: { ...target.snapshot, store: targetStore },
    graph: {
      ...target.graph,
      nodes: target.graph.nodes.map((node) => {
        if (!record(node) || typeof node.id !== 'string') return node
        const props = patchedProps.get(node.id)
        if (!props) return node
        const params = record(node.params) ? { ...node.params } : {}
        for (const key of ['config', 'mediaPath', 'mediaMime'] as const) {
          if (text(props[key])) params[key] = props[key]
          else delete params[key]
        }
        const mediaId = text(props.mediaId),
          body = text(props.text)
        const meta = record(node.meta) ? { ...node.meta } : {}
        delete meta.taskId
        return {
          ...node,
          params,
          meta,
          exec: { status: props.exec },
          content: mediaId
            ? { kind: 'media', mediaId }
            : body
              ? { kind: 'text', text: body }
              : { kind: 'empty' }
        }
      })
    }
  }
}

function entries(
  store: RecordData,
  type: 'node-card' | 'group' | 'backdrop'
): Map<string, { label: string; data: unknown }> {
  const entries = new Map<string, { label: string; data: unknown }>()
  for (const [id, value] of Object.entries(store)) {
    if (!record(value) || value.type !== type) continue
    const props = record(value.props) ? value.props : {}
    const label =
      typeof props.title === 'string' && props.title.trim()
        ? props.title.trim().slice(0, 64)
        : ({ group: '分组', backdrop: '背景板', 'node-card': '节点' }[type] ?? '对象')
    entries.set(id, { label, data: value })
  }
  return entries
}

function differences(
  a: Map<string, { label: string; data: unknown }>,
  b: Map<string, { label: string; data: unknown }>
): CanvasRestoreDiff {
  const result: CanvasRestoreDiff = {
    added: { count: 0, examples: [] },
    removed: { count: 0, examples: [] },
    modified: { count: 0, examples: [] }
  }
  for (const id of new Set([...a.keys(), ...b.keys()])) {
    const before = a.get(id),
      after = b.get(id)
    const change = !before
      ? result.added
      : !after
        ? result.removed
        : stableInputJson(before.data) !== stableInputJson(after.data)
          ? result.modified
          : null
    if (!change) continue
    change.count++
    if (change.examples.length < 24)
      change.examples.push({ id, label: after?.label ?? before?.label ?? '对象' })
  }
  return result
}

export function previewCanvasHistory(
  current: CanvasHistoryDocument,
  target: CanvasHistoryDocument,
  info: { restoreId: string; snapshotId: string; label: string; createdAt: number },
  assets: ReadonlySet<string>
): CanvasRestorePreview {
  const currentStore = canvasDocumentRecords(current.snapshot)
  const targetStore = canvasDocumentRecords(target.snapshot)
  const nodeA = entries(currentStore, 'node-card'),
    nodeB = entries(targetStore, 'node-card')
  const edgeEntries = (
    doc: CanvasHistoryDocument,
    nodes: ReturnType<typeof entries>
  ): ReturnType<typeof entries> =>
    new Map(
      doc.graph.edges.flatMap((e): Array<[string, { label: string; data: unknown }]> => {
        if (!record(e) || typeof e.id !== 'string') return []
        const name = (port: unknown): string =>
          record(port) && typeof port.nodeId === 'string'
            ? (nodes.get(port.nodeId)?.label ?? '节点')
            : '节点'
        return [[e.id, { label: name(e.from) + ' → ' + name(e.to), data: e }]]
      })
    )
  return {
    ...info,
    currentNodes: nodeA.size,
    targetNodes: nodeB.size,
    changes: {
      nodes: differences(nodeA, nodeB),
      edges: differences(edgeEntries(current, nodeA), edgeEntries(target, nodeB)),
      groups: differences(entries(currentStore, 'group'), entries(targetStore, 'group')),
      backdrops: differences(entries(currentStore, 'backdrop'), entries(targetStore, 'backdrop'))
    },
    media: checkSnapshotMedia(target.snapshot, assets),
    noChange: canvasHistoryKey(current) === canvasHistoryKey(target)
  }
}
