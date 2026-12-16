import type { Editor, TLShapeId } from 'tldraw'
import type { FlowAgentView } from '@shared/agent-flow/desktop-tasks'
import type { ProviderSummary } from '@shared/types'
import type { NodeCardShape } from './NodeCardShape'
import { ensureCanvasSaved } from './flow-asset-actions'
import type { runNodeManually as RunNodeManually } from '../engine/executor'

export type PendingDecision = NonNullable<FlowAgentView['humanDecisionPending']>

export function currentPendingDecision(task: FlowAgentView | null | undefined): PendingDecision | undefined {
  const pending = task?.humanDecisionPending
  return pending && task?.state === 'waiting' && task.waitKind === 'human' &&
      pending.taskId === task.taskId && pending.waitRevision === task.waitRevision &&
      pending.gateId === task.humanGate?.gateId &&
    Boolean(pending.coordinatorNodeId) === Boolean(pending.coordinatorTaskId) ? pending : undefined
}

/** Resume the exact durable receipt, never start a replacement task or infer owner from the canvas. */
export async function resumeHumanDecision(
  editor: Editor,
  projectId: string,
  providers: ProviderSummary[],
  nodeId: TLShapeId,
  expected: PendingDecision,
  stillCurrent: () => boolean
): Promise<Awaited<ReturnType<typeof RunNodeManually>>> {
  const stale = { status: 'failed' as const, reason: '已提交决定对应的流程已变化，请重新核对。' }
  if (!stillCurrent()) return stale
  await ensureCanvasSaved(projectId)
  const response = await window.api.inspectFlowAgent({ projectId, nodeId })
  if (!response.ok) return { status: 'failed', reason: response.error.message }
  const current = currentPendingDecision(response.data)
  if (!stillCurrent() || !current || current.gateId !== expected.gateId ||
      current.taskId !== expected.taskId || current.waitRevision !== expected.waitRevision ||
      current.coordinatorNodeId !== expected.coordinatorNodeId || current.coordinatorTaskId !== expected.coordinatorTaskId) return stale
  const targetId = (current.coordinatorNodeId ?? nodeId) as TLShapeId
  let targetTask = response.data
  if (current.coordinatorNodeId) {
    const owner = await window.api.inspectFlowAgent({ projectId, nodeId: targetId })
    if (!owner.ok) return { status: 'failed', reason: owner.error.message }
    targetTask = owner.data
    if (!targetTask || !current.coordinatorTaskId || targetTask.taskId !== current.coordinatorTaskId) return stale
  }
  if (!stillCurrent() || !targetTask || targetTask.state !== 'waiting') return stale
  const target = editor.getShape<NodeCardShape>(targetId)
  if (!target || target.props.nodeType !== 'agent') return stale
  editor.updateShape({ id: targetId, type: 'node-card', meta: { ...target.meta, agentTask: JSON.stringify(targetTask) } })
  await ensureCanvasSaved(projectId)
  if (!stillCurrent()) return stale
  const { runNodeManually } = await import('../engine/executor')
  if (!stillCurrent()) return stale
  // Expected resume is checked inside the real executor, after saving and queueing.
  return runNodeManually(editor, projectId, providers, targetId, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, { taskId: targetTask.taskId, waitRevision: targetTask.waitRevision })
}
