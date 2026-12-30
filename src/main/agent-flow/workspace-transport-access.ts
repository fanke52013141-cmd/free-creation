import { createHash, randomUUID } from 'node:crypto'
import type { StageWorkspacePrincipal } from './stage-workspace-host'
import type { WorkspaceAccess, WorkspaceBinding } from './stage-workspace-store'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { HUMAN_DECISION_TIMEOUT_MS } from '../../shared/agent-access/ops/common'
type Principal = StageWorkspacePrincipal
type Permission = 'read' | 'edit'
type Row = {
  actor: string
  scope: string
  branch: string
  epoch: string
  expiresAt: number
  access: Permission
  window: object
  op: string
}
const ttl = 10 * 60 * 1000
const digest = (x: unknown): string =>
  createHash('sha256').update(canonicalFlowJson(x)).digest('hex')
/** Window-lifetime private branches, separate from model consent. Never serialized in an export.
 * A new grant ALWAYS has a new epoch, even for the same client, draft and permission. */
export class WorkspaceTransportAccess {
  private grants = new Map<string, Row>()
  private pending = new Map<string, { token: symbol; scope: string; branch: string }>()
  constructor(
    private readonly window: () => object | null,
    private readonly now: () => number = Date.now
  ) {}
  private key(p: Principal, b: WorkspaceBinding, branch: string): string {
    return digest([p.source, p.id, b, branch])
  }
  private expire(): void {
    const win = this.window(),
      now = this.now()
    for (const [key, g] of this.grants) {
      if (g.window !== win || g.expiresAt <= now) this.grants.delete(key)
    }
  }
  rights(p: Principal, b: WorkspaceBinding, branch: string | null): WorkspaceAccess {
    this.expire()
    if (p.source === 'desktop')
      return { principalId: p.id, readBody: true, write: true, canReadTurn: () => true }
    const g = branch ? this.grants.get(this.key(p, b, branch)) : undefined
    return {
      principalId: p.id,
      readBody: !!g,
      write: g?.access === 'edit',
      authorizationRevision: g?.epoch,
      canReadTurn: (t) => !!g && t.originBranchId === branch && t.role !== 'note'
    }
  }
  async request(
    p: Principal,
    b: WorkspaceBinding,
    branch: string,
    access: Permission,
    op: string,
    replay: boolean,
    confirm: () => Promise<boolean>,
    verify: () => boolean
  ): Promise<{ access: Permission; expiresAt: number }> {
    this.expire()
    const k = this.key(p, b, branch),
      win = this.window()
    if (p.source === 'desktop' || !win) throw Error('WORKSPACE_FORBIDDEN')
    const old = this.grants.get(k)
    if (replay || old?.op === op) {
      if (old?.op !== op || old.access !== access) throw Error('WORKSPACE_GRANT_EXPIRED')
      return { access: old.access, expiresAt: old.expiresAt }
    }
    if (!verify()) throw Error('WORKSPACE_REVISION_CONFLICT')
    if (this.pending.has(k)) throw Error('WORKSPACE_BUSY')
    const token = Symbol(),
      epoch = old?.epoch,
      deadline = this.now() + HUMAN_DECISION_TIMEOUT_MS
    // Remember only the binding key during native consent. Do not retain private content.
    this.pending.set(k, { token, scope: digest(b), branch })
    try {
      if (!(await confirm())) throw Error('WORKSPACE_ACCESS_DENIED')
      this.expire()
      if (
        this.now() >= deadline ||
        this.pending.get(k)?.token !== token ||
        this.window() !== win ||
        this.grants.get(k)?.epoch !== epoch ||
        !verify()
      )
        throw Error('WORKSPACE_BINDING_CHANGED')
      const row = {
        actor: digest([p.source, p.id]),
        scope: digest(b),
        branch,
        epoch: randomUUID(),
        expiresAt: this.now() + ttl,
        access,
        window: win,
        op
      }
      this.grants.set(k, row)
      return { access, expiresAt: row.expiresAt }
    } finally {
      if (this.pending.get(k)?.token === token) this.pending.delete(k)
    }
  }
  revoke(p: Principal, b: WorkspaceBinding, branch: string): { revoked: true } {
    this.expire()
    const k = this.key(p, b, branch)
    // pending may belong to an actor who had no prior grant; prevent its late confirmation.
    if (p.source === 'desktop') {
      for (const [key, item] of this.pending)
        if (item.scope === digest(b) && item.branch === branch) this.pending.delete(key)
      for (const [key, row] of this.grants)
        if (row.scope === digest(b) && row.branch === branch) this.grants.delete(key)
    } else {
      this.pending.delete(k)
      this.grants.delete(k)
    }
    return { revoked: true }
  }
}
