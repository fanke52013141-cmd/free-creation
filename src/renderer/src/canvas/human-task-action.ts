import type { Editor } from 'tldraw'
import {
  HumanTaskInstanceSchema,
  HumanTaskNodeConfigSchema,
  HumanTaskValueSchema,
  type HumanTaskInstance,
  type HumanTaskValue
} from '@shared/agent-flow/node-contracts'
import { admitHumanTaskSubmission } from '@shared/agent-flow/human-task-submission'
import { readHumanTaskViewState } from '@shared/agent-flow/human-task-view'
import { humanTaskOwners, isCurrentHumanWait } from '@shared/agent-flow/human-task-ownership'
import type { NodeCardShape } from './NodeCardShape'

export function humanTaskOwner(editor: Editor, nodeId: string): string | undefined {
  return humanTaskOwners(
    editor.getCurrentPageShapes().filter((item): item is NodeCardShape => item.type === 'node-card')
  ).get(nodeId)
}

export function isDraftOnly(
  ownerId: string | undefined,
  observed: HumanTaskInstance | null
): boolean {
  return !!ownerId && (!observed?.binding || observed.status !== 'pending')
}

type Intent =
  | { ok: true; kind: 'draft' | 'pending' | 'replay'; meta: Record<string, string> }
  | { ok: false; message: string }

const stale: Intent = { ok: false, message: '本轮任务或输入已变化，请重新核对后提交' }

/** Check the live owner before binding a local action. A picker may have crossed a run boundary. */
export async function prepareHumanTaskAction({
  editor,
  projectId,
  shapeId,
  observed,
  ownerId,
  value
}: {
  editor: Editor
  projectId?: string
  shapeId: NodeCardShape['id']
  observed: HumanTaskInstance | null
  ownerId?: string
  value: HumanTaskValue
}): Promise<Intent> {
  const draftOnly = isDraftOnly(ownerId, observed)
  let observedView: unknown
  if (!draftOnly && observed?.binding) {
    if (!projectId || !ownerId) return stale
    observedView = editor.getShape<NodeCardShape>(shapeId)?.meta?.humanTaskView
    if (readHumanTaskViewState(observedView, observed).status !== 'ready')
      return { ok: false, message: '本轮任务包缺失或已变化，请重新打开当前待办核对后再提交' }
    try {
      const response = await window.api.flowRunOverview({ projectId, nodeId: ownerId })
      if (
        !response.ok ||
        response.data.projectId !== projectId ||
        response.data.overview?.nodeId !== ownerId ||
        !isCurrentHumanWait(response.data.overview, shapeId, observed.binding)
      )
        return stale
    } catch {
      return { ok: false, message: '暂时无法核对当前流程，已保留内容，请稍后再试' }
    }
  }
  const current = editor.getShape<NodeCardShape>(shapeId)
  if (
    !current ||
    current.type !== 'node-card' ||
    current.props.nodeType !== 'human-task' ||
    (!draftOnly && observed?.binding && current.meta?.humanTaskView !== observedView) ||
    humanTaskOwner(editor, shapeId) !== ownerId
  )
    return stale
  const expectedRevision = observed?.revision ?? 1
  if (draftOnly) {
    try {
      const config = HumanTaskNodeConfigSchema.parse(JSON.parse(current.props.config || '{}'))
      const raw = current.meta?.humanTask
      const latest =
        typeof raw === 'string' && raw ? HumanTaskInstanceSchema.parse(JSON.parse(raw)) : null
      if (
        config.outputType !== value.kind ||
        latest?.revision !== observed?.revision ||
        latest?.scope !== observed?.scope ||
        !isDraftOnly(ownerId, latest)
      )
        return stale
      return {
        ok: true,
        kind: 'draft',
        meta: {
          humanTaskDraft: JSON.stringify({
            value: HumanTaskValueSchema.parse(value),
            afterTaskId: latest?.scope
          })
        }
      }
    } catch {
      return stale
    }
  }

  const result = admitHumanTaskSubmission(current, {
    submissionId: crypto.randomUUID(),
    expectedRevision,
    value,
    ...(observed?.binding ? { binding: observed.binding } : {})
  })
  if (!result.ok)
    return result.code === 'HUMAN_TASK_SUBMISSION_CONFLICT'
      ? { ok: false, message: '本轮已有待应用的提交，请继续所属流程' }
      : stale
  if (result.replay) return { ok: true, kind: 'replay', meta: {} }
  return {
    ok: true,
    kind: 'pending',
    meta: { humanTaskPending: JSON.stringify(result.pending), humanTaskDraft: '' }
  }
}
