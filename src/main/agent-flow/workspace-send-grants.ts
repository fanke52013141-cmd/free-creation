import { workspaceAudit } from './workspace-audit'
import { randomUUID } from 'node:crypto'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import type { WorkspaceTarget } from '../../shared/agent-flow/stage-workspace'
import {
  AuthorizeDiscussionSchema,
  RevokeDiscussionSchema,
  DiscussionScopeRequestSchema,
  DiscussionGrantChoiceSchema,
  DiscussionGrantScopeSchema,
  type DiscussionGrantChoice,
  type DiscussionGrantScope
} from '../../shared/agent-flow/workspace-discussion'
import type { WorkspaceAccess, WorkspaceBinding } from './stage-workspace-store'
import type { StageWorkspaceHost, StageWorkspacePrincipal } from './stage-workspace-host'
import { workspaceHash, type WorkspaceSendGrant } from './workspace-context'
export type RecipientScope = {
  recipientId: string
  modelLabel: string
  recipientHost: string
  materialFields: DiscussionGrantScope['materialFields']
}
type Confirm = (
  scope: Readonly<{
    projectId: string
    nodeId: string
    stageKey: string
    branchId: string
    source: string
    principalId: string
    modelLabel: string
    recipientHost: string
    fields: string[]
    allowDraft: boolean
    allowHistory: boolean
  }>
) => Promise<boolean>
const fail = (code: string): never => {
  throw new AgentRuntimeError(code, 'workspace-permission')
}
type GrantRow = {
  binding_digest: string
  recipient_digest: string
  scope_json: string
  grant_revision: string
}
type OperationRow = { principal_id: string; action: string; intent_digest: string }
type Token = { branchId: string; operationId: string; expectedRevision: number }
const targetOf = (x: WorkspaceTarget): WorkspaceTarget => ({
  projectId: x.projectId,
  coordinatorId: x.coordinatorId,
  nodeId: x.nodeId,
  stageKey: x.stageKey,
  identity: x.identity
})
/** The only way to persist a new send permission calls a real trusted desktop confirm callback.
 * Neither a prior Flow execute decision nor a CLI/MCP/UI payload constitutes permission. */
export class WorkspaceSendGrants {
  private outstanding = new Set<string>()
  constructor(
    private readonly host: StageWorkspaceHost,
    private readonly recipient: (b: WorkspaceBinding) => RecipientScope,
    private readonly confirm: Confirm
  ) {}
  private stored(b: WorkspaceBinding, principalId: string, branchId: string): GrantRow | undefined {
    return this.host.db
      .prepare(
        'SELECT binding_digest,recipient_digest,scope_json,grant_revision FROM flow_stage_send_grants WHERE project_id=? AND branch_id=? AND principal_id=?'
      )
      .get(b.projectId, branchId, principalId) as GrantRow | undefined
  }
  read(
    b: WorkspaceBinding,
    access: WorkspaceAccess,
    branchId: string,
    r: RecipientScope
  ): WorkspaceSendGrant | null {
    const row = this.stored(b, access.principalId, branchId)
    if (
      b.identity.kind !== 'run' ||
      !b.identity.planId ||
      !row ||
      row.binding_digest !== workspaceHash([b, access.authorizationRevision ?? null]) ||
      row.recipient_digest !== r.recipientId
    )
      return null
    let material: unknown
    try {
      material = JSON.parse(row.scope_json)
    } catch {
      return null
    }
    const choice = DiscussionGrantChoiceSchema.safeParse(material)
    if (!choice.success) return null
    return {
      purpose: 'workspace-discussion',
      projectId: b.projectId,
      taskId: b.identity.taskId,
      branchId,
      planId: b.identity.planId,
      recipientId: r.recipientId,
      modelLabel: r.modelLabel,
      grantRevision: row.grant_revision,
      ...choice.data
    }
  }
  private address(
    t: WorkspaceTarget & { branchId: string },
    p: StageWorkspacePrincipal,
    write: boolean
  ): {
    binding: WorkspaceBinding
    access: WorkspaceAccess
    branch: ReturnType<StageWorkspaceHost['store']['open']>
  } {
    const { binding, access } = this.host.resolve(
      targetOf(t),
      p,
      write ? 'discuss' : 'context',
      t.branchId
    )
    if (!access.readBody || (write && !access.write)) fail('WORKSPACE_FORBIDDEN')
    const branch = this.host.store.open(binding, access, t.branchId)
    if (branch.archived) fail('WORKSPACE_ARCHIVED')
    return { binding, access, branch }
  }
  scope(raw: unknown, p: StageWorkspacePrincipal): DiscussionGrantScope {
    const t = DiscussionScopeRequestSchema.parse(raw),
      { binding, access } = this.address(t, p, false),
      r = this.recipient(binding)
    const g = this.read(binding, access, t.branchId, r)
    return DiscussionGrantScopeSchema.parse({
      purpose: 'workspace-discussion',
      modelLabel: r.modelLabel,
      recipientHost: r.recipientHost,
      materialFields: r.materialFields,
      grant: g
        ? {
            materialIndexes: g.materialIndexes,
            allowDraft: g.allowDraft,
            allowHistory: g.allowHistory
          }
        : null
    })
  }
  private operation(
    b: WorkspaceBinding,
    a: WorkspaceAccess,
    action: string,
    t: Token,
    choice: unknown
  ): { hash: string; old: OperationRow | undefined } {
    const hash = workspaceHash([
      b,
      action,
      t.branchId,
      t.expectedRevision,
      a.authorizationRevision ?? null,
      choice
    ])
    const old = this.host.db
      .prepare(
        'SELECT principal_id,action,intent_digest FROM flow_stage_operations WHERE project_id=? AND operation_id=?'
      )
      .get(b.projectId, t.operationId) as
      { principal_id: string; action: string; intent_digest: string } | undefined
    if (
      old &&
      (old.action !== action || old.principal_id !== a.principalId || old.intent_digest !== hash)
    )
      fail('WORKSPACE_INTENT_CONFLICT')
    return { hash, old }
  }
  private save(
    b: WorkspaceBinding,
    a: WorkspaceAccess,
    action: string,
    t: Token,
    rDigest: string,
    choice: DiscussionGrantChoice | null,
    hash: string
  ): void {
    let revision = t.expectedRevision
    if (revision === 0) {
      revision = this.host.store.save(b, a, {
        branchId: t.branchId,
        expectedRevision: 0,
        operationId: 'ws-prepare:' + workspaceHash([a.principalId, t.operationId]),
        patch: { mode: 'selection' }
      }).revision
    }
    this.host.db
      .prepare(
        'INSERT INTO flow_stage_send_grants(project_id,branch_id,principal_id,binding_digest,recipient_digest,scope_json,grant_revision) VALUES(?,?,?,?,?,?,?) ON CONFLICT(project_id,branch_id,principal_id) DO UPDATE SET binding_digest=excluded.binding_digest,recipient_digest=excluded.recipient_digest,scope_json=excluded.scope_json,grant_revision=excluded.grant_revision'
      )
      .run(
        b.projectId,
        t.branchId,
        a.principalId,
        workspaceHash([b, a.authorizationRevision ?? null]),
        rDigest,
        JSON.stringify(choice),
        randomUUID()
      )
    this.host.db
      .prepare(
        'INSERT INTO flow_stage_operations(project_id,operation_id,branch_id,action,principal_id,intent_digest,expected_revision,result_revision,saved_at) VALUES(?,?,?,?,?,?,?,?,?)'
      )
      .run(
        b.projectId,
        t.operationId,
        t.branchId,
        action,
        a.principalId,
        hash,
        t.expectedRevision,
        revision,
        Date.now()
      )
  }
  authorize(raw: unknown, p: StageWorkspacePrincipal): Promise<DiscussionGrantScope> {
    return workspaceAudit('authorizeDiscussion', () => this.persistAuthorization(raw, p))
  }
  private async persistAuthorization(
    raw: unknown,
    p: StageWorkspacePrincipal
  ): Promise<DiscussionGrantScope> {
    const t = AuthorizeDiscussionSchema.parse(raw),
      { binding: b, access: a, branch } = this.address(t, p, true),
      r = this.recipient(b)
    const choice = {
      materialIndexes: [...t.materialIndexes].sort((x, y) => x - y),
      allowDraft: t.allowDraft,
      allowHistory: t.allowHistory
    }
    if (
      r.materialFields.some((f) => f.required && !choice.materialIndexes.includes(f.index)) ||
      choice.materialIndexes.some((i) => !r.materialFields.some((f) => f.index === i))
    )
      fail('WORKSPACE_GRANT_FIELD_INVALID')
    const action = 'authorizeDiscussion',
      intent = { ...choice, recipientId: r.recipientId }
    const { hash, old } = this.operation(b, a, action, t, intent)
    const scopeRequest = { ...targetOf(t), branchId: t.branchId }
    if (old) return this.scope(scopeRequest, p)
    if (branch.revision !== t.expectedRevision) fail('WORKSPACE_REVISION_CONFLICT')
    const previous = this.stored(b, a.principalId, t.branchId)?.grant_revision,
      lock = workspaceHash([b.projectId, t.operationId])
    if (this.outstanding.has(lock)) fail('WORKSPACE_BUSY')
    this.outstanding.add(lock)
    try {
      const allow = await this.confirm({
        projectId: b.projectId,
        nodeId: b.nodeId,
        stageKey: b.stageKey,
        branchId: t.branchId,
        source: p.source,
        principalId: p.id,
        modelLabel: r.modelLabel,
        recipientHost: r.recipientHost,
        fields: r.materialFields
          .filter((f) => choice.materialIndexes.includes(f.index))
          .map((f) => f.label),
        allowDraft: t.allowDraft,
        allowHistory: t.allowHistory
      })
      if (!allow) fail('WORKSPACE_GRANT_DECLINED')
      this.host.db
        .transaction(() => {
          const current = this.address(t, p, true),
            fresh = this.recipient(current.binding)
          if (
            canonicalFlowJson(current.binding) !== canonicalFlowJson(b) ||
            current.access.principalId !== a.principalId ||
            current.access.authorizationRevision !== a.authorizationRevision ||
            current.branch.revision !== t.expectedRevision ||
            canonicalFlowJson(fresh) !== canonicalFlowJson(r) ||
            this.stored(b, a.principalId, t.branchId)?.grant_revision !== previous
          )
            fail('FLOW_DISCUSSION_SELECTION_STALE')
          if (!this.operation(b, a, action, t, intent).old)
            this.save(b, a, action, t, r.recipientId, choice, hash)
        })
        .immediate()
      return this.scope(scopeRequest, p)
    } finally {
      this.outstanding.delete(lock)
    }
  }
  revoke(raw: unknown, p: StageWorkspacePrincipal): { revoked: boolean } {
    return workspaceAudit('revokeDiscussion', () => this.revokeGrant(raw, p))
  }
  private revokeGrant(raw: unknown, p: StageWorkspacePrincipal): { revoked: boolean } {
    const t = RevokeDiscussionSchema.parse(raw)
    return this.host.db
      .transaction(() => {
        const { binding: b, access: a, branch } = this.address(t, p, true),
          action = 'revokeDiscussion'
        const { hash, old } = this.operation(b, a, action, t, null)
        if (old) return { revoked: true }
        if (branch.revision !== t.expectedRevision) fail('WORKSPACE_REVISION_CONFLICT')
        this.save(b, a, action, t, 'revoked', null, hash)
        return { revoked: true }
      })
      .immediate()
  }
}
