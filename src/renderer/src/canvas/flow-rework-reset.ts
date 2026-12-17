import type { Editor, JsonObject, TLShapeId } from 'tldraw'
import type { NodeCardShape } from './NodeCardShape'
import { deriveGraph } from './graph'
import { HumanTaskInstanceSchema, type HumanTaskValue } from '@shared/agent-flow/node-contracts'
import { readHumanTaskDraft } from '@shared/agent-flow/human-task-view'
import { isLegacyArchivedExecutionResult } from '@shared/engine/archived-execution-result'
import { appendNodeRunHistory, readNodeRunRecord } from '../engine/runRecord'

export interface ArchivedDeliverySnapshot {
  archiveId: string
  archivedAt: number
  reason: 'upstream-rework'
  sourceNodeId: string
  text?: string
  nodeExtra?: string
  mediaId?: string
  mediaPath?: string
  mediaMime?: string
  nodeResult?: string
  humanTask?: string
  agentTask?: string
}

const MAX_ARCHIVED_SNAPSHOTS = 10

/** 沿有向数据边 BFS 收集所有受 startNodeId 路径依赖影响的下游节点 id（不含无关并行分支）。 */
export function collectDownstreamNodeIds(
  edges: ReadonlyArray<{ from: string; to: string }>,
  startNodeId: string
): string[] {
  const adjacency = new Map<string, string[]>()
  for (const edge of edges) {
    const list = adjacency.get(edge.from)
    if (list) list.push(edge.to)
    else adjacency.set(edge.from, [edge.to])
  }
  const visited = new Set<string>([startNodeId])
  const result: string[] = []
  const queue: string[] = [startNodeId]
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i]
    for (const next of adjacency.get(current) ?? []) {
      if (visited.has(next)) continue
      visited.add(next)
      result.push(next)
      queue.push(next)
    }
  }
  return result
}

export function readArchivedDeliveries(shape: NodeCardShape): ArchivedDeliverySnapshot[] {
  const raw = (shape.meta as Record<string, unknown> | undefined)?.archivedDeliveries
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as ArchivedDeliverySnapshot[]) : []
  } catch {
    return []
  }
}

function hasLiveDelivery(shape: NodeCardShape): boolean {
  const meta = (shape.meta as Record<string, unknown> | undefined) ?? {}
  if (typeof meta.nodeResult === 'string' && meta.nodeResult.trim()) return !isLegacyArchivedExecutionResult(shape)
  if (typeof meta.nodeExtra === 'string' && meta.nodeExtra.trim()) return true
  if (typeof meta.humanTask === 'string' && meta.humanTask.trim()) return true
  if (typeof meta.agentTask === 'string' && meta.agentTask.trim()) return true
  if (shape.props.mediaId || shape.props.mediaPath) return true
  if (shape.props.exec && shape.props.exec !== 'idle') return true
  return false
}

/** 仅清理下游“执行产出”，不破坏用户填写的提示词/任务说明配置。 */
const MEDIA_OUTPUT_NODE_TYPES = new Set([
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

/**
 * 上游撤销/重做时的下游失效处理：
 * 1. 将每个受影响下游节点的当前有效产物归档进 meta.archivedDeliveries（软归档，不物理删毁）；
 * 2. 立即清空当前界面态的下游产出并将 exec 重置为 idle，避免脏数据混入流程。
 */
export function archiveAndClearDownstreamCanvasNodes(
  editor: Editor,
  startNodeId: string
): { clearedIds: string[]; archivedCount: number } {
  const graph = deriveGraph(editor)
  const downstreamIds = collectDownstreamNodeIds(
    graph.edges.map((e) => ({ from: e.from.nodeId, to: e.to.nodeId })),
    startNodeId
  )
  if (downstreamIds.length === 0) return { clearedIds: [], archivedCount: 0 }

  const patches: Parameters<Editor['updateShapes']>[0] = []
  const clearedIds: string[] = []
  let archivedCount = 0

  for (const id of downstreamIds) {
    const shape = editor.getShape<NodeCardShape>(id as TLShapeId)
    if (!shape || shape.type !== 'node-card') continue
    // Tldraw shallow-merges metadata: omitting a property does not clear it.
    const meta: JsonObject = { nodeResult: '', nodeRun: null, nodeExtra: '' }
    const previous = shape.meta
    for (const key of ['agentTask', 'agentTaskId', 'agentAssetVersionId']) {
      if (Object.hasOwn(previous, key)) meta[key] = ''
    }
    const priorRun = readNodeRunRecord(previous.nodeRun)
    if (priorRun && priorRun.status !== 'running')
      meta.nodeRunHistory = JSON.parse(JSON.stringify(appendNodeRunHistory(previous.nodeRunHistory, priorRun)))
    const existing = readArchivedDeliveries(shape)

    if (hasLiveDelivery(shape)) {
      const snapshot: ArchivedDeliverySnapshot = {
        archiveId: crypto.randomUUID(),
        archivedAt: Date.now(),
        reason: 'upstream-rework',
        sourceNodeId: startNodeId,
        ...(shape.props.mediaId ? { mediaId: shape.props.mediaId } : {}),
        ...(shape.props.mediaPath ? { mediaPath: shape.props.mediaPath } : {}),
        ...(shape.props.mediaMime ? { mediaMime: shape.props.mediaMime } : {}),
        ...(typeof previous.nodeResult === 'string' && previous.nodeResult ? { nodeResult: previous.nodeResult } : {}),
        ...(typeof previous.nodeExtra === 'string' && previous.nodeExtra ? { nodeExtra: previous.nodeExtra } : {}),
        ...(typeof previous.humanTask === 'string' && previous.humanTask ? { humanTask: previous.humanTask } : {}),
        ...(typeof previous.agentTask === 'string' && previous.agentTask ? { agentTask: previous.agentTask } : {})
      }
      meta.archivedDeliveries = JSON.stringify([snapshot, ...existing].slice(0, MAX_ARCHIVED_SNAPSHOTS))
      archivedCount += 1
    }

    if (shape.props.nodeType === 'human-task') {
      const draft = readHumanTaskDraft(previous.humanTaskDraft)
      meta.humanTask = ''
      meta.humanTaskPending = ''
      meta.humanTaskView = ''
      // Preserve text the person has not submitted. Never promote it to a receipt.
      meta.humanTaskDraft = draft ? JSON.stringify({ value: draft }) : ''
    } else if (shape.props.nodeType === 'state-machine') {
      meta.stateMachine = ''
      meta.stateMachinePending = ''
    } else if (shape.props.nodeType === 'iterate') {
      meta.iterationCheckpoint = ''
    } else if (shape.props.nodeType === 'composite') {
      meta.compositeRunId = ''
      meta.compositeCanvasRunId = ''
      meta.compositeWaiting = false
      meta.compositePartial = ''
      meta.compositeResultStale = true
    } else if (shape.props.nodeType === 'video') {
      meta.videoTaskId = ''
      meta.videoTaskOwner = ''
    }
    const clearMedia = MEDIA_OUTPUT_NODE_TYPES.has(shape.props.nodeType) &&
      !previous.flowAssetRef && !previous.pinnedOutput
    patches.push({
      id: shape.id,
      type: 'node-card',
      props: { exec: 'idle', ...(clearMedia ? { mediaId: '', mediaPath: '', mediaMime: '' } : {}) },
      meta
    })
    clearedIds.push(id)
  }
  // Confirmed rework cannot be undone into an apparently valid old approval.
  editor.run(() => editor.updateShapes(patches), { history: 'ignore' })
  return { clearedIds, archivedCount }
}

export function archivedHumanDraft(snapshot: ArchivedDeliverySnapshot): HumanTaskValue | undefined {
  if (!snapshot.humanTask) return undefined
  try {
    return HumanTaskInstanceSchema.parse(JSON.parse(snapshot.humanTask)).result
  } catch {
    return undefined
  }
}
