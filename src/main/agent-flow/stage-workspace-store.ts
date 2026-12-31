import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import {
  WorkspacePatchSchema,
  type WorkspaceMode,
  type WorkspacePatch,
  type WorkspaceReceipt,
  type WorkspaceSummary,
  type WorkspaceTurn,
  type WorkspaceView
} from '../../shared/agent-flow/stage-workspace'

export interface WorkspaceBinding {
  projectId: string
  coordinatorId: string
  nodeId: string
  stageKey: string
  identity:
    | { kind: 'preparation'; preparationId: string; definitionDigest?: string }
    | {
        kind: 'run'
        runId: string
        taskId: string
        round: number
        definitionRevision: string
        planId: string | null
        baseRef: string | null
        baseDigest: string
      }
}
export interface WorkspaceAccess {
  authorizationRevision?: string
  principalId: string
  readBody: boolean
  write: boolean
  canReadTurn: (turn: WorkspaceTurn) => boolean
}
type Token = { branchId: string; expectedRevision: number; operationId: string }
interface BranchRow {
  branch_id: string
  binding_json: string
  name: string
  revision: number
  mode: WorkspaceMode
  archived: number
  saved_at: number
  draft: string
  input_text: string
  parent_branch_id: string | null
  fork_seq: number | null
}
interface OpRow {
  action: string
  principal_id: string
  intent_digest: string
  branch_id: string
  result_revision: number
  saved_at: number
}
type State = WorkspaceTurn['state']
type TurnRow = {
  seq: number
  request_id: string
  role: WorkspaceTurn['role']
  body: string
  state: State
  scope_digest: string | null
  source_revision: number
  origin_branch_id: string
  history_pairs: string
  actor: string
}
const digest = (v: unknown): string =>
  createHash('sha256').update(canonicalFlowJson(v)).digest('hex')
function fail(code: string): never {
  throw new Error(code)
}
const key = z.string().min(1).max(256),
  rev = z.number().int().nonnegative().safe()
const tokenSchema = z.object({ branchId: key, expectedRevision: rev, operationId: key })
const toTurn = (r: TurnRow): WorkspaceTurn => ({
  seq: r.seq,
  requestId: r.request_id,
  role: r.role,
  body: r.body,
  state: r.state,
  scopeDigest: r.scope_digest,
  sourceRevision: r.source_revision,
  originBranchId: r.origin_branch_id,
  historyPairIds: JSON.parse(r.history_pairs) as string[]
})
const defaultId = (b: WorkspaceBinding): string => 'w_' + digest(b)
const summary = (r: BranchRow, access: WorkspaceAccess): WorkspaceSummary => ({
  branchId: r.branch_id,
  revision: r.revision,
  mode: r.mode,
  archived: !!r.archived,
  name: access.readBody ? r.name : '',
  savedAt: r.saved_at,
  parentBranchId: r.parent_branch_id,
  forkSeq: r.fork_seq
})
/** Main-process only. All caller identity, origin binding and permissions are re-resolved by
 * StageWorkspaceHost outside wire DTOs. No tools, queue dispatch, provider or task handles exist here. */
export class StageWorkspaceStore {
  constructor(
    readonly db: Database.Database,
    private readonly hasPendingAdoption?: (projectId: string, branchId: string) => boolean
  ) {}
  private project(b: WorkspaceBinding): void {
    if (!this.db.prepare('SELECT 1 FROM projects WHERE id=? AND deleted=0').get(b.projectId))
      fail('WORKSPACE_NOT_FOUND')
  }
  private row(b: WorkspaceBinding, id: string): BranchRow | undefined {
    this.project(b)
    return this.db
      .prepare(
        'SELECT * FROM flow_stage_branches WHERE project_id=? AND binding_key=? AND binding_json=? AND branch_id=?'
      )
      .get(b.projectId, digest(b), canonicalFlowJson(b), id) as BranchRow | undefined
  }
  private turns(b: WorkspaceBinding, id: string): TurnRow[] {
    return this.db
      .prepare('SELECT * FROM flow_stage_turns WHERE project_id=? AND branch_id=? ORDER BY seq')
      .all(b.projectId, id) as TurnRow[]
  }
  list(
    b: WorkspaceBinding,
    a: WorkspaceAccess,
    { limit = 100, after }: { limit?: number; after?: string } = {}
  ): WorkspaceSummary[] {
    this.project(b)
    const rows = this.db
      .prepare(
        'SELECT * FROM flow_stage_branches WHERE project_id=? AND binding_key=? AND binding_json=? AND branch_id>? ORDER BY branch_id LIMIT ?'
      )
      .all(
        b.projectId,
        digest(b),
        canonicalFlowJson(b),
        after ?? '',
        Math.max(1, Math.min(101, limit))
      ) as BranchRow[]
    return rows.map((r) => summary(r, a))
  }
  get(b: WorkspaceBinding, a: WorkspaceAccess, id: string): WorkspaceView {
    const r = this.row(b, id)
    if (!r) fail('WORKSPACE_NOT_FOUND')
    return {
      ...summary(r, a),
      draft: a.readBody ? r.draft : '',
      input: a.readBody ? r.input_text : '',
      turns: a.readBody ? this.turns(b, id).map(toTurn).filter(a.canReadTurn) : []
    }
  }
  open(b: WorkspaceBinding, a: WorkspaceAccess, branchId?: string): WorkspaceView {
    this.project(b)
    const id =
      branchId ??
      (
        this.db
          .prepare(
            'SELECT branch_id FROM flow_stage_branches WHERE project_id=? AND binding_key=? AND binding_json=? AND archived=0 ORDER BY saved_at DESC,rowid DESC LIMIT 1'
          )
          .get(b.projectId, digest(b), canonicalFlowJson(b)) as { branch_id: string } | undefined
      )?.branch_id
    if (id && this.row(b, id)) return this.get(b, a, id)
    // Once the default branch is archived the replacement has a new durable identity.
    const next = this.implicit(b)
    if (id && id !== next) fail('WORKSPACE_NOT_FOUND')
    return {
      branchId: next,
      name: a.readBody ? '试稿' : '',
      revision: 0,
      archived: false,
      savedAt: null,
      mode: 'selection',
      parentBranchId: null,
      forkSeq: null,
      draft: '',
      input: '',
      turns: []
    }
  }
  private implicit(b: WorkspaceBinding): string {
    const count = (
      this.db
        .prepare(
          'SELECT COUNT(*) AS n FROM flow_stage_branches WHERE project_id=? AND binding_key=? AND archived=1'
        )
        .get(b.projectId, digest(b)) as { n: number }
    ).n
    return defaultId(b) + (count ? '.' + count : '')
  }
  private receipt(
    b: WorkspaceBinding,
    a: WorkspaceAccess,
    action: string,
    t: Token,
    intent: unknown
  ): { hash: string; old: WorkspaceReceipt | null } {
    if (!a.write || !a.readBody || !a.principalId) fail('WORKSPACE_FORBIDDEN')
    tokenSchema.parse(t)
    this.project(b)
    const hash = digest([
      b,
      action,
      t.branchId,
      t.expectedRevision,
      a.authorizationRevision ?? null,
      intent
    ])
    if(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='flow_stage_revisions'").get() && this.db.prepare('SELECT 1 FROM flow_stage_revisions WHERE project_id=? AND revision_id=?').get(b.projectId,t.operationId)) fail('WORKSPACE_INTENT_CONFLICT')
    const old = this.db
      .prepare('SELECT * FROM flow_stage_operations WHERE project_id=? AND operation_id=?')
      .get(b.projectId, t.operationId) as OpRow | undefined
    if (
      old &&
      (old.principal_id !== a.principalId || old.intent_digest !== hash || old.action !== action)
    )
      fail('WORKSPACE_INTENT_CONFLICT')
    return {
      hash,
      old: old
        ? { branchId: old.branch_id, revision: old.result_revision, savedAt: old.saved_at }
        : null
    }
  }
  private record(
    b: WorkspaceBinding,
    a: WorkspaceAccess,
    action: string,
    t: Token,
    hash: string,
    r: WorkspaceReceipt
  ): WorkspaceReceipt {
    this.db
      .prepare(
        'INSERT INTO flow_stage_operations(project_id,operation_id,branch_id,action,principal_id,intent_digest,expected_revision,result_revision,saved_at) VALUES(?,?,?,?,?,?,?,?,?)'
      )
      .run(
        b.projectId,
        t.operationId,
        r.branchId,
        action,
        a.principalId,
        hash,
        t.expectedRevision,
        r.revision,
        r.savedAt
      )
    return r
  }
  private requireWritable(b: WorkspaceBinding, t: Token): BranchRow {
    const r = this.row(b, t.branchId)
    if (!r) fail('WORKSPACE_NOT_FOUND')
    if (r.archived) fail('WORKSPACE_ARCHIVED')
    if (r.revision !== t.expectedRevision) fail('WORKSPACE_REVISION_CONFLICT')
    return r
  }
  private create(
    b: WorkspaceBinding,
    id: string,
    name: string,
    parent: string | null,
    seq: number | null,
    at: number
  ): void {
    this.db
      .prepare("INSERT INTO flow_stage_branches VALUES(?,?,?,?,?,?,?,?,1,'','',0,?)")
      .run(b.projectId, id, canonicalFlowJson(b), digest(b), name, parent, seq, 'selection', at)
  }
  private append(
    b: WorkspaceBinding,
    id: string,
    turn: Omit<WorkspaceTurn, 'seq'>,
    actor: string
  ): void {
    this.db
      .prepare(
        `INSERT INTO flow_stage_turns(project_id,branch_id,seq,request_id,role,body,state,scope_digest,source_revision,origin_branch_id,history_pairs,actor)
      SELECT ?,?,COALESCE(MAX(seq),0)+1,?,?,?,?,?,?,?,?,? FROM flow_stage_turns WHERE project_id=? AND branch_id=?`
      )
      .run(
        b.projectId,
        id,
        turn.requestId,
        turn.role,
        turn.body,
        turn.state,
        turn.scopeDigest,
        turn.sourceRevision,
        turn.originBranchId,
        JSON.stringify(turn.historyPairIds),
        actor,
        b.projectId,
        id
      )
  }
  save(
    b: WorkspaceBinding,
    a: WorkspaceAccess,
    t: Token & { patch: WorkspacePatch }
  ): WorkspaceReceipt {
    const p = WorkspacePatchSchema.parse(t.patch)
    return this.db
      .transaction(() => {
        const { hash, old } = this.receipt(b, a, 'save', t, p)
        if (old) return old
        const at = Date.now()
        if (!this.row(b, t.branchId)) {
          if (t.branchId !== this.implicit(b) || t.expectedRevision !== 0)
            fail('WORKSPACE_NOT_FOUND')
          this.create(b, t.branchId, '试稿', null, null, at)
        } else this.requireWritable(b, t)
        const revision = t.expectedRevision + 1
        this.db
          .prepare(
            'UPDATE flow_stage_branches SET revision=?,saved_at=?,name=COALESCE(?,name),draft=COALESCE(?,draft),input_text=COALESCE(?,input_text),mode=COALESCE(?,mode) WHERE project_id=? AND branch_id=?'
          )
          .run(
            revision,
            at,
            p.name ?? null,
            p.draft ?? null,
            p.input ?? null,
            p.mode ?? null,
            b.projectId,
            t.branchId
          )
        if (p.note !== undefined)
          this.append(
            b,
            t.branchId,
            {
              role: 'note',
              body: p.note,
              requestId: t.operationId,
              state: 'complete',
              scopeDigest: null,
              sourceRevision: t.expectedRevision,
              originBranchId: t.branchId,
              historyPairIds: []
            },
            a.principalId
          )
        return this.record(b, a, 'save', t, hash, { revision, branchId: t.branchId, savedAt: at })
      })
      .immediate()
  }
  fork(
    b: WorkspaceBinding,
    a: WorkspaceAccess,
    t: Token & { forkSeq: number; name?: string }
  ): WorkspaceReceipt {
    rev.parse(t.forkSeq)
    const name = z
      .string()
      .trim()
      .min(1)
      .max(96)
      .parse(t.name ?? '新方向')
    return this.db
      .transaction(() => {
        const { hash, old } = this.receipt(b, a, 'fork', t, [t.forkSeq, name])
        if (old) return old
        const source = this.row(b, t.branchId)
        if (!source) fail('WORKSPACE_NOT_FOUND')
        if (source.revision !== t.expectedRevision) fail('WORKSPACE_REVISION_CONFLICT')
        const turns = this.turns(b, t.branchId)
        if (
          t.forkSeq > 0 &&
          !turns.some(
            (r) => r.seq === t.forkSeq && r.state === 'complete' && a.canReadTurn(toTurn(r))
          )
        )
          fail('WORKSPACE_FORK_POINT_INVALID')
        const id = 'w_' + digest([b, t.operationId]),
          at = Date.now()
        this.create(b, id, name, t.branchId, t.forkSeq, at)
        for (const r of turns) {
          const tr = toTurn(r)
          if (tr.seq > t.forkSeq) break
          if (tr.state !== 'complete' || tr.role === 'note' || !a.canReadTurn(tr)) continue
          // Preserve provenance; branch history never inherits a grant or drafts.
          this.append(b, id, { ...tr, scopeDigest: null, historyPairIds: [] }, a.principalId)
        }
        return this.record(b, a, 'fork', t, hash, { revision: 1, branchId: id, savedAt: at })
      })
      .immediate()
  }
  /** Verified official history -> independent selection draft. No turns or model grants inherit. */
  cloneHistorical(b:WorkspaceBinding,a:WorkspaceAccess,t:Token,source:{versionId:string;taskId:string;draft:string}):WorkspaceReceipt {
    return this.db.transaction(()=>{
      const {hash,old}=this.receipt(b,a,'history-clone',t,[source.versionId,source.taskId,digest(source.draft)])
      if(old)return old
      const current=this.open(b,a,t.branchId)
      if(current.archived||current.revision!==t.expectedRevision)fail('WORKSPACE_REVISION_CONFLICT')
      const id='w_'+digest([b,t.operationId,'history-clone']),at=Date.now()
      this.create(b,id,'历史正式稿试稿',this.row(b,t.branchId)?t.branchId:null,null,at)
      const patch=WorkspacePatchSchema.parse({draft:source.draft})
      this.db.prepare('UPDATE flow_stage_branches SET draft=? WHERE project_id=? AND branch_id=?').run(patch.draft,b.projectId,id)
      this.append(b,id,{role:'note',body:`历史正式版本 ${source.versionId}；原任务 ${source.taskId}`,requestId:t.operationId,state:'complete',scopeDigest:null,sourceRevision:0,originBranchId:id,historyPairIds:[]},a.principalId)
      return this.record(b,a,'history-clone',t,hash,{branchId:id,revision:1,savedAt:at})
    }).immediate()
  }
  archive(b: WorkspaceBinding, a: WorkspaceAccess, t: Token): WorkspaceReceipt {
    return this.db
      .transaction(() => {
        const { hash, old } = this.receipt(b, a, 'archive', t, {})
        if (old) return old
        this.requireWritable(b, t)
        if (
          this.hasPendingAdoption
            ? this.hasPendingAdoption(b.projectId, t.branchId)
            : this.db
                .prepare(
                  "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='flow_stage_revisions'"
                ).get() && this.db.prepare("SELECT 1 FROM flow_stage_revisions WHERE project_id=? AND branch_id=? AND (phase IN ('decision_saved','published') OR (phase='previewed' AND json_extract(body_json,'$.expiresAt')>?))").get(b.projectId,t.branchId,Date.now())
        )
          fail('WORKSPACE_ADOPTION_PENDING')
        this.interrupt(b.projectId, t.branchId)
        const at = Date.now(),
          revision = t.expectedRevision + 1
        this.db
          .prepare(
            'UPDATE flow_stage_branches SET archived=1,saved_at=?,revision=? WHERE project_id=? AND branch_id=?'
          )
          .run(at, revision, b.projectId, t.branchId)
        return this.record(b, a, 'archive', t, hash, {
          revision,
          branchId: t.branchId,
          savedAt: at
        })
      })
      .immediate()
  }
  beginTurn(
    b: WorkspaceBinding,
    a: WorkspaceAccess,
    t: Token & {
      message: string
      scopeDigest: string
      historyPairIds: string[]
      intentDigest?: string
    }
  ): WorkspaceReceipt & { dispatch: boolean; requestId: string; state: State } {
    z.string().trim().min(1).max(16384).parse(t.message)
    key.parse(t.scopeDigest)
    z.array(key)
      .max(64)
      .refine((ids) => new Set(ids).size === ids.length)
      .parse(t.historyPairIds)
    return this.db
      .transaction(() => {
        const intent =
          t.intentDigest === undefined
            ? [t.message, t.scopeDigest, t.historyPairIds]
            : z
                .string()
                .regex(/^(?:sha256:)?[0-9a-f]{64}$/)
                .parse(t.intentDigest)
        const { hash, old } = this.receipt(b, a, 'discuss', t, intent)
        if (old) {
          const prior = this.pendingRow(b, t.branchId, t.operationId)
          if (!prior) fail('WORKSPACE_NOT_FOUND')
          return { ...old, dispatch: false, requestId: t.operationId, state: prior.state }
        }
        this.requireWritable(b, t)
        if (
          this.db
            .prepare(
              "SELECT 1 FROM flow_stage_turns WHERE project_id=? AND branch_id=? AND state='pending'"
            )
            .get(b.projectId, t.branchId)
        )
          fail('WORKSPACE_BUSY')
        this.append(
          b,
          t.branchId,
          {
            role: 'user',
            requestId: t.operationId,
            body: t.message,
            scopeDigest: t.scopeDigest,
            state: 'pending',
            originBranchId: t.branchId,
            sourceRevision: t.expectedRevision,
            historyPairIds: t.historyPairIds
          },
          a.principalId
        )
        const at = Date.now(),
          revision = t.expectedRevision + 1
        this.db
          .prepare(
            'UPDATE flow_stage_branches SET revision=?,saved_at=? WHERE project_id=? AND branch_id=?'
          )
          .run(revision, at, b.projectId, t.branchId)
        const result = this.record(b, a, 'discuss', t, hash, {
          revision,
          branchId: t.branchId,
          savedAt: at
        })
        return { ...result, dispatch: true, requestId: t.operationId, state: 'pending' as State }
      })
      .immediate()
  }
  private pendingRow(b: WorkspaceBinding, id: string, req: string): TurnRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM flow_stage_turns WHERE project_id=? AND branch_id=? AND request_id=? AND role='user'"
      )
      .get(b.projectId, id, req) as TurnRow | undefined
  }
  finishTurn(
    b: WorkspaceBinding,
    a: WorkspaceAccess,
    t: { branchId: string; requestId: string; scopeDigest: string; reply: string }
  ): State {
    return this.db
      .transaction(() => {
        const r = this.row(b, t.branchId),
          p = this.pendingRow(b, t.branchId, t.requestId)
        if (!r || !p || p.actor !== a.principalId) fail('WORKSPACE_NOT_FOUND')
        if (p.state !== 'pending') return p.state
        if (
          r.archived ||
          !a.readBody ||
          !a.write ||
          t.scopeDigest !== p.scope_digest ||
          !a.canReadTurn(toTurn(p)) ||
          !t.reply.trim() ||
          t.reply.length > 262144
        ) {
          this.interrupt(b.projectId, t.branchId, t.requestId)
          return 'interrupted' as const
        }
        this.db
          .prepare(
            "UPDATE flow_stage_turns SET state='complete' WHERE project_id=? AND branch_id=? AND seq=?"
          )
          .run(b.projectId, t.branchId, p.seq)
        this.append(
          b,
          t.branchId,
          { ...toTurn(p), role: 'assistant', body: t.reply, state: 'complete' },
          a.principalId
        )
        this.db
          .prepare(
            'UPDATE flow_stage_branches SET revision=revision+1,saved_at=? WHERE project_id=? AND branch_id=?'
          )
          .run(Date.now(), b.projectId, t.branchId)
        return 'complete' as const
      })
      .immediate()
  }
  inspectTurn(
    b: WorkspaceBinding,
    a: WorkspaceAccess,
    t: { branchId: string; requestId: string; intentDigest?: string; expectedRevision?: number }
  ): { state: State; requestId: string; branchId: string; sourceRevision: number } | null {
    if (!a.readBody || !a.principalId || !this.row(b, t.branchId)) return null
    const row = this.pendingRow(b, t.branchId, t.requestId)
    if (!row || row.actor !== a.principalId) return null
    if (t.intentDigest !== undefined || t.expectedRevision !== undefined) {
      if (t.intentDigest === undefined || t.expectedRevision === undefined)
        fail('WORKSPACE_INTENT_CONFLICT')
      const token = {
        branchId: t.branchId,
        operationId: t.requestId,
        expectedRevision: t.expectedRevision
      }
      const r = this.receipt(
        b,
        a,
        'discuss',
        token,
        z
          .string()
          .regex(/^(?:sha256:)?[0-9a-f]{64}$/)
          .parse(t.intentDigest)
      )
      if (!r.old) fail('WORKSPACE_INTENT_CONFLICT')
    }
    return {
      state: row.state,
      requestId: t.requestId,
      branchId: t.branchId,
      sourceRevision: row.source_revision
    }
  }
  /** Internal, no model call. Ownership never comes from a wire parameter. */
  interrupt(projectId: string, branchId: string, requestId?: string): number {
    return this.db.transaction(() => {
      const changes = this.db
        .prepare(
          "UPDATE flow_stage_turns SET state='interrupted' WHERE project_id=? AND branch_id=? AND state='pending' AND (? IS NULL OR request_id=?)"
        )
        .run(projectId, branchId, requestId ?? null, requestId ?? null).changes
      if (changes)
        this.db
          .prepare(
            'UPDATE flow_stage_branches SET revision=revision+1,saved_at=? WHERE project_id=? AND branch_id=?'
          )
          .run(Date.now(), projectId, branchId)
      return changes
    })()
  }
}
