import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../shared/types'
import { commandInputMap } from '../../shared/agent-flow/command-inputs'
import { NodeExecuteCommandSchema, type FlowCommandReceipt } from '../../shared/agent-flow/commands'
import { humanTaskWaitView } from '../../shared/agent-flow/human-task-view'
import {
  HumanTaskInstanceSchema,
  HumanTaskPendingSchema
} from '../../shared/agent-flow/node-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { readStoredNodeRunStatus } from '../../shared/engine/run-status'
import type { CoordinationRun, CoordinationStore } from './coordination-store'
import type { FlowAssetStore } from './asset-store'
import { scopedCommandInputs } from './command-input-plan'
import { projectSemanticRevision } from './command-intent'
import { verifyHumanTaskWait } from './human-task-input'

type Child = CoordinationRun['children'][number]
type Attempt = NonNullable<Child['humanTaskAttempt']>
type Meta = Record<string, unknown> | undefined
type Outcome =
  | { state: 'waiting'; humanTaskWaitRevision: number; humanTaskViewHash: string }
  | { state: 'completed'; outputs: FlowCommandReceipt['outputRefs']; handoffNote?: string }

const digest = (pending: unknown): string =>
  'sha256:' +
  createHash('sha256')
    .update(canonicalFlowJson(HumanTaskPendingSchema.parse(pending)))
    .digest('hex')

/** Pin the submitted value by digest, not another copy of its contents in the coordinator. */
export function humanTaskAttempt(commandId: string, pending?: unknown): Attempt {
  return typeof pending === 'string'
    ? { commandId, submissionHash: digest(JSON.parse(pending)) }
    : { commandId }
}

export function matchesAppliedHumanSubmission(child: Child, meta: Meta): boolean {
  try {
    const applied = HumanTaskInstanceSchema.parse(JSON.parse(String(meta?.humanTask)))
    if (
      !child.humanTaskAttempt?.submissionHash ||
      !applied.binding ||
      applied.nodeId !== child.nodeId ||
      applied.scope !== child.taskId ||
      applied.status !== 'completed' ||
      applied.actor?.kind !== 'user' ||
      applied.binding.waitRevision !== child.humanTaskWaitRevision ||
      applied.revision !== applied.binding.waitRevision + 1
    )
      return false
    return (
      child.humanTaskAttempt.submissionHash ===
      digest({
        submissionId: applied.lastSubmissionId,
        expectedRevision: applied.binding.waitRevision,
        binding: applied.binding,
        value: applied.result,
        handoffNote: applied.handoffNote
      })
    )
  } catch {
    return false
  }
}

/**
 * The ledger transaction may be durable even though the following coordinator save was
 * interrupted. A settled receipt for this exact attempt can repair that checkpoint. Never
 * issue a command, settle another session's lease or infer success from a saved card.
 */
export function recoverHumanTaskAttempt(
  db: Database.Database,
  store: CoordinationStore,
  assets: FlowAssetStore,
  run: CoordinationRun,
  child: Child,
  file: ProjectFile,
  meta: Meta
): Outcome | undefined {
  const attempt = child.humanTaskAttempt
  if (
    !attempt ||
    run.children.findLast((item) => item.nodeId === child.nodeId) !== child ||
    store.owner(run.projectId, run.nodeId) !== run.taskId ||
    store.owner(run.projectId, child.nodeId) !== run.taskId
  )
    return undefined
  const row = db
    .prepare(
      `SELECT command_json, receipt_json, state, run_id, lease_id FROM flow_commands
      WHERE project_id=? AND task_id=? AND target_node_id=? AND command_id=?
        AND principal='internal' AND admitted=1 AND state IN ('skipped','committed')`
    )
    .get(run.projectId, child.taskId, child.nodeId, attempt.commandId) as
    | {
        command_json: string
        receipt_json: string
        state: string
        run_id: string
        lease_id: string
      }
    | undefined
  if (!row) return undefined
  try {
    const command = NodeExecuteCommandSchema.parse(JSON.parse(row.command_json))
    const receipt = JSON.parse(row.receipt_json) as FlowCommandReceipt
    const record = meta?.nodeRun as Record<string, unknown> | undefined
    if (
      !command.scopedHumanTask ||
      command.agentNodeId !== run.nodeId ||
      command.parentCoordinatorTaskId !== run.taskId ||
      command.projectId !== run.projectId ||
      command.targetNodeId !== child.nodeId ||
      command.taskId !== child.taskId ||
      command.commandId !== attempt.commandId ||
      command.expectedSemanticRevision !== projectSemanticRevision(file) ||
      command.effectiveInputPlanHash !== child.effectiveInputPlan?.hash ||
      receipt.projectId !== run.projectId ||
      receipt.commandId !== attempt.commandId ||
      receipt.targetNodeId !== child.nodeId ||
      receipt.taskId !== child.taskId ||
      receipt.state !== row.state ||
      receipt.runId !== row.run_id ||
      receipt.effectiveInputPlanHash !== child.effectiveInputPlan?.hash ||
      receipt.humanTaskInputManifestHash !== child.contextManifest?.manifestHash ||
      canonicalFlowJson(receipt.inputs) !== canonicalFlowJson(command.inputs) ||
      !record ||
      record.commandId !== attempt.commandId ||
      record.runId !== row.run_id ||
      record.commandLeaseId !== row.lease_id ||
      record.nodeExecutionId !== receipt.nodeExecutionId
    )
      return undefined

    if (
      receipt.state === 'skipped' &&
      receipt.code === 'FLOW_EXECUTION_SKIPPED' &&
      readStoredNodeRunStatus(record) === 'skipped' &&
      child.state === 'ready' &&
      !attempt.submissionHash &&
      !receipt.outputRefs.length
    ) {
      const { binding, viewHash } = verifyHumanTaskWait(run.taskId, child, meta)
      // A crash can occur before the display hash was saved. Re-project only frozen
      // versions to avoid accepting a replacement snapshot during that gap.
      const inputs = child.effectiveInputPlan
        ? scopedCommandInputs(assets, file, command, child.effectiveInputPlan)
        : command.inputs.map(({ targetPortId, assets: refs }) => ({
            targetPortId,
            versions: assets.resolveInputs(run.projectId, refs)
          }))
      const packets = commandInputMap({ command, inputs, runId: receipt.runId })
      if (
        humanTaskWaitView(child.nodeId, binding, packets, child.contextManifest) !==
        meta?.humanTaskView
      )
        return undefined
      return {
        state: 'waiting',
        humanTaskWaitRevision: binding.waitRevision,
        humanTaskViewHash: viewHash
      }
    }
    if (
      receipt.state !== 'committed' ||
      readStoredNodeRunStatus(record) !== 'success' ||
      child.state !== 'waiting' ||
      !matchesAppliedHumanSubmission(child, meta) ||
      receipt.outputRefs.length !== 1
    )
      return undefined
    const [output] = assets.resolveInputs(run.projectId, receipt.outputRefs)
    const applied = HumanTaskInstanceSchema.parse(JSON.parse(String(meta?.humanTask)))
    if (
      !applied.result ||
      applied.handoffNote !== receipt.handoffNote ||
      output.ref.sourceNodeId !== child.nodeId ||
      output.ref.sourcePortId !== 'out-' + applied.result.kind ||
      output.value.kind !== applied.result.kind ||
      ('mediaId' in applied.result
        ? !('mediaId' in output.value) || applied.result.mediaId !== output.value.mediaId
        : canonicalFlowJson(applied.result) !== canonicalFlowJson(output.value))
    )
      return undefined
    return { state: 'completed', outputs: receipt.outputRefs, handoffNote: receipt.handoffNote }
  } catch {
    // Unreadable or contradictory evidence must stay blocked with no raw content in logs.
    return undefined
  }
}
