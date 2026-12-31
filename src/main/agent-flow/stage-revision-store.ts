import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import type { AgentFlowAssetRef } from '../../shared/agent-flow/node-contracts'
import type {
  StageRevisionPreviewInput,
  StageRevisionReceipt
} from '../../shared/agent-flow/stage-revision'
import { StageRevisionReceiptSchema } from '../../shared/agent-flow/stage-revision'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import type { CoordinationRun } from './coordination-store'
import type { WorkspaceBinding } from './stage-workspace-store'
import type { WorkspaceTarget } from '../../shared/agent-flow/stage-workspace'

export type RevisionTicket = {
  input: StageRevisionPreviewInput
  actor: string
  epoch: string | null
  phase: StageRevisionReceipt['state']
  expiresAt: number
  existingGate: boolean
  oldTaskId: string
  oldRef: AgentFlowAssetRef
  baseDigest: string
  runDigest: string
  binding: WorkspaceBinding
  bindingDigest: string
  draftDigest: string
  planHash?: string
  newTaskId: string
  affected: string[]
  retained: string[]
  eventId: string
  previousRun?: CoordinationRun
  newRef?: AgentFlowAssetRef
  postADigest?: string
  publishedRunDigest?: string
  unchanged?: true
}
export const revisionHash = (v: unknown): string =>
  createHash('sha256').update(canonicalFlowJson(v)).digest('hex')
export const revisionSame = (a: unknown, b: unknown): boolean =>
  canonicalFlowJson(a ?? null) === canonicalFlowJson(b ?? null)
export const revisionDeny = (code: string): never => {
  throw Error(code)
}
export const revisionTarget = (x: StageRevisionPreviewInput): WorkspaceTarget => ({
  projectId: x.projectId,
  coordinatorId: x.coordinatorId,
  nodeId: x.nodeId,
  stageKey: x.stageKey,
  identity: x.identity
})
export const revisionRunId = (t: StageRevisionPreviewInput): string =>
  t.identity.kind === 'run' ? t.identity.runId : revisionDeny('FLOW_STAGE_REVISION_UNSUPPORTED')
/** Only callers holding an IMMEDIATE host transaction may create/update a receipt. SQLite
 * unique active-per-run index arbitrates concurrent native confirmations. */
export class StageRevisionStore {
  constructor(private readonly db: Database.Database) {}
  load(projectId: string, revisionId: string): RevisionTicket | null {
    const row = this.db
      .prepare(
        'SELECT phase,body_json FROM flow_stage_revisions WHERE project_id=? AND revision_id=?'
      )
      .get(projectId, revisionId) as
      { phase: RevisionTicket['phase']; body_json: string } | undefined
    if (!row) return null
    const r = JSON.parse(row.body_json) as RevisionTicket
    if (
      r.input.projectId !== projectId ||
      r.input.operationId !== revisionId ||
      r.phase !== row.phase
    )
      revisionDeny('FLOW_STAGE_REVISION_UNVERIFIED')
    return r
  }
  persist(r: RevisionTicket, insert = false): void {
    if (!this.db.inTransaction) revisionDeny('FLOW_STAGE_REVISION_CONFLICT')
    const x = r.input
    if (insert) {
      this.db
        .prepare(
          'INSERT INTO flow_stage_revisions(project_id,revision_id,run_id,stage_key,branch_id,phase,body_json) VALUES(?,?,?,?,?,?,?)'
        )
        .run(
          x.projectId,
          x.operationId,
          revisionRunId(x),
          x.stageKey,
          x.branchId,
          r.phase,
          JSON.stringify(r)
        )
    } else if (
      this.db
        .prepare(
          'UPDATE flow_stage_revisions SET phase=?,body_json=? WHERE project_id=? AND revision_id=?'
        )
        .run(r.phase, JSON.stringify(r), x.projectId, x.operationId).changes !== 1
    )
      revisionDeny('FLOW_STAGE_REVISION_CONFLICT')
  }
  receipt(r: RevisionTicket): StageRevisionReceipt {
    return StageRevisionReceiptSchema.parse({
      revisionId: r.input.operationId,
      stageKey: r.input.stageKey,
      route: r.existingGate ? 'current_gate' : 'revision',
      state: r.phase,
      affected: r.affected,
      retained: r.retained,
      expiresAt: r.expiresAt,
      cost: 'none',
      ...(['published', 'projected'].includes(r.phase) && r.newRef
        ? { versionId: r.newRef.versionId }
        : {})
    })
  }
}
