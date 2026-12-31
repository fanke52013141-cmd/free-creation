import type { FlowAgentReply, FlowAgentView } from './desktop-tasks'
import { readStoredNodeRunStatus } from '../engine/run-status'
import { canonicalFlowJson } from './semantic-revision'

/** Readback only: never a node execution grant or an instruction to resume a task. */
export interface ExternalRootProjection {
  kind: 'external-root-receipt'
  projectId: string
  nodeId: string
  taskId: string
  semanticRevision: string
  traceId: string
  spanId: string
  receipt: FlowAgentReply
}

export function terminalAgentResult(receipt: FlowAgentReply): string | undefined {
  if (receipt.historicalReplay || receipt.task.state !== 'completed') return
  return JSON.stringify({
    schemaVersion: 1,
    taskId: receipt.task.taskId,
    outputs: receipt.outputs,
    refs: receipt.refs
  })
}

export function rootIdentityMatches(view: FlowAgentView | null, receipt: FlowAgentReply): boolean {
  return (
    !!view &&
    !receipt.historicalReplay &&
    view.taskId === receipt.task.taskId &&
    view.state === receipt.task.state &&
    view.waitRevision === receipt.task.waitRevision
  )
}

export function savedRootMatches(
  meta: Record<string, unknown> | undefined,
  receipt: FlowAgentReply
): boolean {
  const expected = terminalAgentResult(receipt)
  if (
    !expected ||
    !meta ||
    typeof meta.nodeResult !== 'string' ||
    readStoredNodeRunStatus(meta.nodeRun) !== 'success' ||
    (meta.nodeRun as { runId: string }).runId !== receipt.task.taskId
  )
    return false
  try {
    return (
      rootIdentityMatches(JSON.parse(String(meta.agentTask)), receipt) &&
      canonicalFlowJson(JSON.parse(meta.nodeResult)) === canonicalFlowJson(JSON.parse(expected))
    )
  } catch {
    return false
  }
}
