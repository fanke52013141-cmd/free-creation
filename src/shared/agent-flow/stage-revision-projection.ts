import type { AgentFlowAssetRef } from './node-contracts'
import type { FlowAssetValue } from './assets'
import type { FlowAgentView } from './desktop-tasks'
import { canonicalFlowJson } from './semantic-revision'
import { readStoredNodeRunStatus } from '../engine/run-status'

export type RevisionOutput = Partial<Record<'out-text' | 'out-json', FlowAssetValue>>
export interface StageRevisionProjection {
  revisionId: string
  oldTaskId: string
  oldRefs: AgentFlowAssetRef[]
  oldOutputs: RevisionOutput
  newRefs: AgentFlowAssetRef[]
  newOutputs: RevisionOutput
}
const object = (v: unknown): Record<string, unknown> | null => {
  try {
    const o = typeof v === 'string' ? JSON.parse(v) : v
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null
  } catch {
    return null
  }
}
export function revisionProjectionMatches(
  meta: Record<string, unknown>,
  taskId: string,
  refs: AgentFlowAssetRef[],
  outputs: RevisionOutput
): boolean {
  const task = object(meta.agentTask),
    run = object(meta.nodeRun),
    result = object(meta.nodeResult)
  return (
    !!task &&
    !!run &&
    !!result &&
    task.taskId === taskId &&
    task.state === 'completed' &&
    readStoredNodeRunStatus(run) === 'success' &&
    run.runId === taskId &&
    canonicalFlowJson(result) === canonicalFlowJson({ schemaVersion: 1, taskId, refs, outputs })
  )
}
/** Must be called on the live shape AFTER all async reads, immediately before a single
 * synchronous editor update. Exact old result is the CAS; unchanged/new id parity is not
 * enough. A concurrent edit stays intact. No executor or provider call accompanies revision. */
export function prepareRevisionProjection(
  meta: Record<string, unknown>,
  task: FlowAgentView,
  proof: StageRevisionProjection
): { state: 'already' | 'conflict' } | { state: 'apply'; patch: Record<string, unknown> } {
  if (
    task.state !== 'completed' ||
    task.taskId === proof.oldTaskId ||
    proof.newRefs.length !== 1 ||
    proof.oldRefs.length !== 1 ||
    proof.newRefs[0].versionId === proof.oldRefs[0].versionId
  )
    return { state: 'conflict' }
  if (revisionProjectionMatches(meta, task.taskId, proof.newRefs, proof.newOutputs))
    return { state: 'already' }
  if (!revisionProjectionMatches(meta, proof.oldTaskId, proof.oldRefs, proof.oldOutputs))
    return { state: 'conflict' }
  const prior = object(meta.nodeRun)!
  const now=Date.now()
  return {
    state: 'apply',
    patch: {
      agentTask: JSON.stringify(task),
      nodeResult: JSON.stringify({
        schemaVersion: 1,
        taskId: task.taskId,
        outputs: proof.newOutputs,
        refs: proof.newRefs
      }),
      nodeRun: {
        ...prior,
        runId: task.taskId,
        status: 'success',
        startedAt: now,
        finishedAt: now
      }
    }
  }
}
