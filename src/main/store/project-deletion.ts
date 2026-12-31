import { existsSync, renameSync, rmSync } from 'fs'
import { join } from 'path'
import { nanoid } from 'nanoid'
import { getDb, getProjectsDir } from './db'
import { acquireProcessLock } from './process-lock'
import { emitDomainEvent } from '../diagnostics/ipc-domain-events'
import { generationConcurrencyKey } from '../../shared/engine/generation-concurrency'

interface Deletion {
  project_id: string
  token: string
}

/** No caller-provided path ever enters recursive deletion or restoration. */
function directories({ project_id: id, token }: Deletion): { active: string; staged: string } {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id) || !/^[a-zA-Z0-9_-]{21}$/.test(token))
    throw new Error('PROJECT_DELETION_ID_INVALID')
  return {
    active: join(getProjectsDir(), id),
    staged: join(getProjectsDir(), '.deleting-' + token)
  }
}

function removeExclusiveData(id: string): void {
  const db = getDb()
  // M37 decoupled pending writes from checkpoints. Delete them before the
  // parent project cascades through tasks, assets, commands, reviews and scope.
  db.prepare(
    'DELETE FROM flow_agent_checkpoint_writes WHERE thread IN (SELECT thread FROM flow_agent_tasks WHERE project_id=?)'
  ).run(id)
  for (const table of [
    'composite_run_step_outputs',
    'composite_run_steps',
    'composite_run_waits'
  ]) {
    db.prepare(
      `DELETE FROM ${table} WHERE run_id IN (SELECT id FROM composite_runs WHERE project_id=?)`
    ).run(id)
  }
  // Do not purge shared library resources, capability definitions, global
  // settings or the short-lived replay ledger (which prevents repeated effects).
  for (const table of [
    'history',
    'history_snapshots',
    'tasks',
    'run_artifacts',
    'runs',
    'agent_idempotency',
    'library_usages',
    'artifact_recipes',
    'external_runs',
    'director_publish_requests',
    'composite_runs',
    'flow_selective_refresh_authorities',
    'flow_stage_send_grants',
    'flow_stage_operations',
    'flow_stage_turns',
    'flow_stage_branches',
    'flow_definitions',
    'pi_skills',
    'pi_servers',
    'flow_pi_skill_grants',
    // Command bindings reference this project's input versions. Keep the
    // independent flow_mcp_intents ledger: unknown effects must stay fenced.
    'flow_mcp_command_bindings',
    'pi_grants',
    'pi_tool_calls'
  ]) {
    db.prepare(`DELETE FROM ${table} WHERE project_id=?`).run(id)
  }
  db.prepare('DELETE FROM settings WHERE key=?').run('stageWorkspaceV1:' + id)
  const prefix = `projects/${id}/media/`
  db.prepare('DELETE FROM media WHERE substr(path,1,length(?))=?').run(prefix, prefix)
  db.prepare("DELETE FROM settings WHERE key='lastProjectId' AND value=?").run(id)
  db.prepare('DELETE FROM settings WHERE key=?').run(generationConcurrencyKey(id))
  if (db.prepare('DELETE FROM projects WHERE id=?').run(id).changes !== 1)
    throw new Error('PROJECT_DELETE_CONFLICT')
}

/** The project row and all private records commit together. Its presence is
 * the decision record after a crash: restore the staged directory or purge it.
 * A failed filesystem retry leaves the token for the next startup.
 */
function finishDeletion(record: Deletion): void {
  const db = getDb()
  const { active, staged } = directories(record)
  const id = record.project_id
  if (existsSync(staged)) {
    if (db.prepare('SELECT 1 FROM projects WHERE id=?').get(id)) {
      if (existsSync(active)) throw new Error('PROJECT_RESTORE_CONFLICT')
      renameSync(staged, active)
    } else {
      rmSync(staged, { recursive: true, force: true })
    }
  }
  db.prepare('DELETE FROM project_deletions WHERE project_id=? AND token=?').run(id, record.token)
}

/** Called with the project's normal write lock already held. No file is moved
 * before the guard, revision and impact have all been checked under BEGIN IMMEDIATE.
 */
export function deleteLockedProject(id: string, verify: () => void): void {
  const db = getDb()
  const record = { project_id: id, token: nanoid() }
  const { active, staged } = directories(record)
  if (db.inTransaction || existsSync(staged)) throw new Error('PROJECT_DELETE_CONFLICT')
  db.prepare('INSERT INTO project_deletions(project_id, token) VALUES (?,?)').run(id, record.token)
  try {
    db.transaction(() => {
      verify()
      renameSync(active, staged)
      removeExclusiveData(id)
    }).immediate()
  } finally {
    try {
      finishDeletion(record)
    } catch {
      // If the database committed, the project is already gone. Never ask a
      // stale canvas to save it again; keep the cleanup job instead.
      emitDomainEvent('project.delete.pending', '项目文件清理或还原待重试', {
        status: 'failed',
        attributes: { phase: 'delete', count: 1 }
      })
    }
  }
}

export function recoverProjectDeletions(): number {
  const db = getDb()
  const entries = db.prepare('SELECT project_id,token FROM project_deletions').all() as Deletion[]
  let pending = 0
  for (const entry of entries) {
    try {
      const { active } = directories(entry)
      const lock = acquireProcessLock('project:' + join(active, 'project.json.write-lock'))
      try {
        // Another process may have finished recovery while we waited.
        const current = db
          .prepare('SELECT 1 FROM project_deletions WHERE project_id=? AND token=?')
          .get(entry.project_id, entry.token)
        if (current) finishDeletion(entry)
      } finally {
        lock.release()
      }
    } catch {
      pending++
    }
  }
  return pending
}
