import type {
  WorkspaceSummary,
  WorkspaceView,
  WorkspaceReceipt
} from '../../shared/agent-flow/stage-workspace'
import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import type { ProjectFile } from '../../shared/types'
import { AgentNodeConfigSchema } from '../../shared/agent-flow/node-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import {
  WorkspaceInputs,
  WorkspaceTargetSchema,
  type WorkspaceTarget
} from '../../shared/agent-flow/stage-workspace'
import { emitDomainEvent } from '../diagnostics/ipc-domain-events'
import { coordinationScopePayload } from './coordinator-reviews'
import { CoordinationStore } from './coordination-store'
import {
  StageWorkspaceStore,
  type WorkspaceBinding,
  type WorkspaceAccess
} from './stage-workspace-store'

type Action = keyof typeof WorkspaceInputs
export interface StageWorkspacePrincipal {
  /** Bound by authenticated main-process transport/session, never read from a business DTO. */
  id: string
  source: 'desktop' | 'cli' | 'mcp'
}
export interface StageWorkspaceHostDeps {
  readProject: (projectId: string) => ProjectFile | null
  /** Main-only stricter authority for D4; not a public scope override. */
  readRevisionProject?: (projectId: string) => ProjectFile | null
  isActive: (projectId: string) => boolean
  authorize: (
    p: StageWorkspacePrincipal,
    b: WorkspaceBinding,
    action: Action | 'context' | 'discuss',
    branchId: string | null
  ) => WorkspaceAccess | null
  pendingAdoption?: (projectId: string, branchId: string) => boolean
}
function deny(code: string): never {
  throw new Error(code)
}
const hash = (v: unknown): string =>
  'sha256:' + createHash('sha256').update(canonicalFlowJson(v)).digest('hex')
export const stageWorkspaceFlagKey = (projectId: string): string => 'stageWorkspaceV1:' + projectId
export function isStageWorkspaceEnabled(db: Database.Database, projectId: string): boolean {
  return (
    db
      .prepare('SELECT value FROM settings WHERE key=?')
      .pluck()
      .get(stageWorkspaceFlagKey(projectId)) === 'true'
  )
}
function stageKey(
  config: z.infer<typeof AgentNodeConfigSchema>,
  nodeId: string
): string | undefined {
  if (config.role !== 'coordinator' || !config.allowedNodeIds.includes(nodeId)) return undefined
  if (config.executionMode === 'fixed-order')
    return config.stages?.find((s) => s.nodeId === nodeId)?.stageKey
  if (config.executionMode === 'graph')
    return config.graph?.nodes.find((s) => s.nodeId === nodeId)?.nodeId
  return nodeId
}
/** Local-only workspace port; every action reads a saved authoritative scope and fresh access.
 * No model, canvas mutation, human gate, or runtime dispatch is available from this service. */
export class StageWorkspaceHost {
  readonly store: StageWorkspaceStore
  private readonly runs: CoordinationStore
  constructor(
    readonly db: Database.Database,
    private readonly deps: StageWorkspaceHostDeps
  ) {
    this.runs = new CoordinationStore(db)
    this.store = new StageWorkspaceStore(db, deps.pendingAdoption)
  }
  private resolveBinding(target:WorkspaceTarget,revision=false):WorkspaceBinding {
    const t = WorkspaceTargetSchema.parse(target)
    if (!isStageWorkspaceEnabled(this.db, t.projectId)) deny('WORKSPACE_DISABLED')
    if (!this.deps.isActive(t.projectId)) deny('FLOW_PROJECT_INACTIVE')
    const reader = revision ? this.deps.readRevisionProject ?? this.deps.readProject : this.deps.readProject
    const file = reader(t.projectId)
    if (!file || file.meta.id !== t.projectId) deny('WORKSPACE_NOT_FOUND')
    const nodes = (
      file.tldrawSnapshot as {
        store?: Record<
          string,
          { id: string; type: string; props?: { nodeType?: string; config?: string } }
        >
      }
    )?.store
    const coordinator = nodes?.[t.coordinatorId],
      stage = nodes?.[t.nodeId]
    if (
      !coordinator ||
      coordinator.id !== t.coordinatorId ||
      coordinator.type !== 'node-card' ||
      coordinator.props?.nodeType !== 'agent' ||
      !stage ||
      stage.id !== t.nodeId ||
      stage.type !== 'node-card' ||
      !stage.props?.nodeType ||
      !file.nodes.some((n) => n.id === t.nodeId && n.type === stage.props?.nodeType) ||
      !file.nodes.some((n) => n.id === t.coordinatorId && n.type === 'agent')
    )
      deny('WORKSPACE_NOT_FOUND')
    let raw: unknown
    try {
      raw = JSON.parse(coordinator.props.config ?? 'null')
    } catch {
      deny('WORKSPACE_BINDING_CHANGED')
    }
    const config = AgentNodeConfigSchema.safeParse(raw)
    if (!config.success || stageKey(config.data, t.nodeId) !== t.stageKey)
      deny('WORKSPACE_BINDING_CHANGED')
    let binding: WorkspaceBinding
    if (t.identity.kind === 'preparation') {
      binding = {
        ...t,
        identity: {
          ...t.identity,
          definitionDigest: hash([config.data, stage.props.nodeType, stage.props.config ?? ''])
        }
      }
    } else {
      const run = this.runs.byTask(t.projectId, t.identity.runId)
      if (
        !run ||
        run.projectId !== t.projectId ||
        run.nodeId !== t.coordinatorId ||
        run.taskId !== t.identity.runId ||
        !run.scopeIds.includes(t.nodeId) ||
        stageKey(run.config, t.nodeId) !== t.stageKey
      )
        deny('WORKSPACE_NOT_FOUND')
      if (
        hash(coordinationScopePayload(file, run.scopeIds, run.reviews)) !==
        'sha256:' + run.scopeRevision
      )
        deny('WORKSPACE_BINDING_CHANGED')
      const pending=run.stageRevision
      const child=(pending?run.children.find(c=>c.nodeId===t.nodeId&&c.taskId===pending.oldTaskId):undefined)??run.children.findLast(c=>c.nodeId===t.nodeId)
      if (!child) deny('WORKSPACE_STAGE_NOT_STARTED')
      const delivery = run.stageDeliveries?.findLast(
        (d) =>
          !d.stale &&
          d.stageKey === t.stageKey &&
          d.nodeId === t.nodeId &&
          d.taskId === child.taskId
      )
      // Output references come from the accepted delivery, never from an unadopted task or renderer.
      const refs = delivery?.outputRefs ?? []
      binding = {
        ...t,
        identity: {
          kind: 'run',
          runId: run.taskId,
          taskId: child.taskId,
          round: child.stageRevisionRound ?? child.round ?? 1,
          definitionRevision: delivery?.definitionRevision ?? 'sha256:' + run.scopeRevision,
          planId: child.effectiveInputPlan?.hash ?? null,
          baseRef: refs.length ? canonicalFlowJson(refs) : null,
          baseDigest: hash(refs)
        }
      }
    }
    return binding
  }
  /** Main-only for D2 and D4; scope is reconstructed from the saved canvas/run. */
  resolve(target:WorkspaceTarget,p:StageWorkspacePrincipal,action:Action|'context'|'discuss',branchId:string|null=null,revision=false):{binding:WorkspaceBinding;access:WorkspaceAccess} {
    return this.authorizeBinding(this.resolveBinding(target,revision),p,action,branchId)
  }
  /** Main-only receipt recovery after B: the exact old branch grant does not become a new
   * workspace grant merely because the authoritative task/version changed. Current graph/run
   * must still match; the original persisted binding is used solely for the receipt. */
  resolveRevisionReceipt(target:WorkspaceTarget,original:WorkspaceBinding,p:StageWorkspacePrincipal,branchId:string):{binding:WorkspaceBinding;access:WorkspaceAccess} {
    const current=this.resolveBinding(target,true)
    if(current.identity.kind!=='run'||original.identity.kind!=='run'||current.projectId!==original.projectId||current.nodeId!==original.nodeId||current.coordinatorId!==original.coordinatorId||current.stageKey!==original.stageKey||current.identity.runId!==original.identity.runId||current.identity.definitionRevision!==original.identity.definitionRevision)
      return deny('WORKSPACE_BINDING_CHANGED')
    if(this.runs.latest(current.projectId,current.coordinatorId)?.taskId!==current.identity.runId)return deny('WORKSPACE_BINDING_CHANGED')
    const r=this.authorizeBinding(original,p,'save',branchId)
    // This exact old branch is a real persisted branch, never an implicit new one.
    this.store.get(original,r.access,branchId)
    return r
  }
  private authorizeBinding(binding:WorkspaceBinding,p:StageWorkspacePrincipal,action:Action|'context'|'discuss',branchId:string|null):{binding:WorkspaceBinding;access:WorkspaceAccess} {
    const access = this.deps.authorize(p, binding, action, branchId)
    if (!access || !p.id || access.principalId !== p.id) deny('WORKSPACE_FORBIDDEN')
    // An external client cannot turn a branch-specific grant into a list or implicit open of its siblings.
    const metadataOnly = p.source !== 'desktop' && (!branchId || action === 'list')
    return {
      binding,
      access: {
        ...access,
        readBody: !metadataOnly && access.readBody,
        write: !metadataOnly && access.write,
        principalId: canonicalFlowJson([p.source, p.id])
      }
    }
  }
  private resolved(
    t: WorkspaceTarget & { branchId?: string },
    p: StageWorkspacePrincipal,
    a: Action
  ): { binding: WorkspaceBinding; access: WorkspaceAccess } {
    return this.resolve(
      {
        projectId: t.projectId,
        coordinatorId: t.coordinatorId,
        nodeId: t.nodeId,
        stageKey: t.stageKey,
        identity: t.identity
      },
      p,
      a,
      t.branchId ?? null
    )
  }
  private listResult(
    raw: unknown,
    p: StageWorkspacePrincipal
  ): { branches: WorkspaceSummary[]; after?: string } {
    const t = WorkspaceInputs.list.parse(raw),
      { binding, access } = this.resolved(t, p, 'list')
    const limit = t.limit ?? 32
    const branches = this.store.list(binding, access, { limit: limit + 1, after: t.after })
    return {
      branches: branches.slice(0, limit),
      ...(branches.length > limit ? { after: branches[limit - 1].branchId } : {})
    }
  }
  private openResult(raw: unknown, p: StageWorkspacePrincipal): WorkspaceView {
    const t = WorkspaceInputs.open.parse(raw),
      s = this.resolved(t, p, 'open')
    return this.store.open(s.binding, s.access, t.branchId)
  }
  private getResult(raw: unknown, p: StageWorkspacePrincipal): WorkspaceView {
    const t = WorkspaceInputs.get.parse(raw),
      s = this.resolved(t, p, 'get')
    return this.store.get(s.binding, s.access, t.branchId)
  }
  private saveResult(raw: unknown, p: StageWorkspacePrincipal): WorkspaceReceipt {
    const t = WorkspaceInputs.save.parse(raw),
      s = this.resolved(t, p, 'save')
    return this.store.save(s.binding, s.access, t)
  }
  private forkResult(raw: unknown, p: StageWorkspacePrincipal): WorkspaceReceipt {
    const t = WorkspaceInputs.fork.parse(raw),
      s = this.resolved(t, p, 'fork')
    return this.store.fork(s.binding, s.access, t)
  }
  private archiveResult(raw: unknown, p: StageWorkspacePrincipal): WorkspaceReceipt {
    const t = WorkspaceInputs.archive.parse(raw),
      s = this.resolved(t, p, 'archive')
    return this.store.archive(s.binding, s.access, t)
  }
  private audit<T>(action: Action, fn: () => T): T {
    const context = {
      traceId: randomUUID().replaceAll('-', ''),
      spanId: randomUUID().replaceAll('-', '').slice(0, 16)
    }
    const log = (event: 'started' | 'completed' | 'failed'): void => {
      try {
        emitDomainEvent('workspace.stage.' + event, '环节工作区', {
          context,
          attributes: { operation: action },
          ...(event === 'started' ? {} : { status: event === 'completed' ? 'success' : 'failed' })
        })
      } catch {
        /* diagnostics unavailable; never retry the business operation */
      }
    }
    log('started')
    try {
      const value = fn()
      log('completed')
      return value
    } catch (e) {
      log('failed')
      throw e
    }
  }
  list(raw: unknown, p: StageWorkspacePrincipal): { branches: WorkspaceSummary[]; after?: string } {
    return this.audit('list', () => this.listResult(raw, p))
  }
  get(raw: unknown, p: StageWorkspacePrincipal): WorkspaceView {
    return this.audit('get', () => this.getResult(raw, p))
  }
  open(raw: unknown, p: StageWorkspacePrincipal): WorkspaceView {
    return this.audit('open', () => this.openResult(raw, p))
  }
  save(raw: unknown, p: StageWorkspacePrincipal): WorkspaceReceipt {
    return this.audit('save', () => this.db.transaction(() => this.saveResult(raw, p)).immediate())
  }
  fork(raw: unknown, p: StageWorkspacePrincipal): WorkspaceReceipt {
    return this.audit('fork', () => this.db.transaction(() => this.forkResult(raw, p)).immediate())
  }
  archive(raw: unknown, p: StageWorkspacePrincipal): WorkspaceReceipt {
    return this.audit('archive', () =>
      this.db.transaction(() => this.archiveResult(raw, p)).immediate()
    )
  }
}
