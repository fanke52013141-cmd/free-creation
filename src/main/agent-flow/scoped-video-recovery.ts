import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { SCOPED_LEASE_PREFIX } from '../../shared/agent-flow/command-inputs'
import type { NodeExecuteCommand } from '../../shared/agent-flow/commands'

const recoveryPrefix = SCOPED_LEASE_PREFIX + 'resume:'

export function isScopedVideoRecovery(leaseId: string): boolean {
  return leaseId.startsWith(recoveryPrefix)
}

function boundPrefix(taskId: string): string {
  return recoveryPrefix + createHash('sha256').update(taskId).digest('hex') + ':'
}

/** Only a previously submitted, unique supplier task may be reconciled. A recovery
 * lease remains pinned to that task even if its row disappears or is replaced later. */
export function boundVideoRecoveryTask(
  db: Database.Database,
  command: NodeExecuteCommand,
  leaseId: string
): string | undefined {
  const rows = db
    .prepare(
      `SELECT id,status FROM tasks WHERE project_id=? AND node_id=? AND kind='video'
       AND json_extract(input,'$.flowCommandId')=? LIMIT 2`
    )
    .all(command.projectId, command.targetNodeId, command.commandId) as {
    id: string
    status: string
  }[]
  const task = rows[0]
  if (
    rows.length !== 1 ||
    !task.id ||
    !['unknown', 'success', 'failed', 'cancelled'].includes(task.status) ||
    (isScopedVideoRecovery(leaseId) && !leaseId.startsWith(boundPrefix(task.id)))
  )
    return undefined
  return task.id
}

export function newVideoRecoveryLease(taskId: string): string {
  return boundPrefix(taskId) + randomUUID()
}
