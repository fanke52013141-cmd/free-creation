import type Database from 'better-sqlite3'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { HumanEditedOutputSchema } from '../../shared/agent-flow/human-gate'
import {
  StageRevisionCloneInputSchema,
  StageRevisionHistoryListInputSchema,
  StageRevisionHistoryListOutputSchema,
  type StageRevisionValue,
  type StageRevisionHistoryListInput,
  type StageRevisionHistoryListOutput
} from '../../shared/agent-flow/stage-revision'
import type { StageRevisionDeps } from './stage-revision-host'
import type { StageWorkspacePrincipal } from './stage-workspace-host'
import { FlowAssetStore } from './asset-store'
import { FlowTaskStore, agentThread } from './task-store'
import type { WorkspaceBinding, WorkspaceAccess } from './stage-workspace-store'
import type { WorkspaceView, WorkspaceReceipt } from '../../shared/agent-flow/stage-workspace'
import type { CoordinationRun } from './coordination-store'
import type { StageDeliveryRecord } from '../../shared/agent-flow/stage-contracts'
export interface StageRevisionHistoryConfirmation {
  projectId: string
  runId: string
  nodeId: string
  stageKey: string
  sourceTaskId: string
  versionId: string
  currentBaseVersionId: string
  branchId: string
  expectedRevision: number
  operationId: string
  content: StageRevisionValue
}
type EligibleHistory = {
  versionId: string
  taskId: string
  acceptedAt: number
  kind: 'text' | 'json'
  content: StageRevisionValue
}
interface HistoryFacts {
  binding: WorkspaceBinding
  access: WorkspaceAccess
  branch: WorkspaceView
  run: CoordinationRun
  current: StageDeliveryRecord
  eligible: EligibleHistory[]
}
const same = (a: unknown, b: unknown): boolean =>
  canonicalFlowJson(a ?? null) === canonicalFlowJson(b ?? null)
const deny = (code: string): never => {
  throw Error(code)
}
/** A historical source must be a previous accepted business delivery linked to the completed
 * human task and a projected published D4 receipt; no arbitrary asset ids or old grants. */
export class StageRevisionHistoryHost {
  private readonly assets: FlowAssetStore
  private readonly tasks: FlowTaskStore
  constructor(
    private readonly db: Database.Database,
    private readonly deps: StageRevisionDeps
  ) {
    this.assets = new FlowAssetStore(db, deps.readProject)
    this.tasks = new FlowTaskStore(db)
  }
  private facts(
    t: StageRevisionHistoryListInput,
    p: StageWorkspacePrincipal,
    write = false
  ): HistoryFacts {
    const { branchId, ...target } = t,
      { binding, access } = this.deps.workspace.resolve(target, p, write ? 'save' : 'get', branchId, true)
    if (
      !access.readBody ||
      (write && !access.write) ||
      (p.source !== 'desktop' && !access.authorizationRevision)
    )
      deny('WORKSPACE_FORBIDDEN')
    const branch = this.deps.workspace.store.open(binding, access, branchId)
    if (branch.archived || binding.identity.kind !== 'run' || target.identity.kind !== 'run')
      return deny('WORKSPACE_HISTORY_SCOPE_INVALID')
    const run = this.deps.coordinator.store.byTask(t.projectId, target.identity.runId)
    if (
      !run ||
      run.nodeId !== t.coordinatorId ||
      run.stageRevision ||
      this.deps.coordinator.store.latest(t.projectId, t.coordinatorId)?.taskId !== run.taskId
    )
      return deny('WORKSPACE_HISTORY_SCOPE_INVALID')
    const current = run.stageDeliveries?.findLast(
      (d) => !d.stale && d.nodeId === t.nodeId && d.stageKey === t.stageKey
    )
    if (!current || current.outputRefs.length !== 1 || binding.identity.taskId !== current.taskId)
      return deny('WORKSPACE_HISTORY_SCOPE_INVALID')
    const eligible: EligibleHistory[] = []
    const published = (
      this.db
        .prepare(
          "SELECT body_json FROM flow_stage_revisions WHERE project_id=? AND run_id=? AND stage_key=? AND phase='projected'"
        )
        .all(t.projectId, run.taskId, t.stageKey) as { body_json: string }[]
    ).map((r) => JSON.parse(r.body_json))
    for (const old of run.reworkHistory ?? []) {
      if (
        old.nodeId !== t.nodeId ||
        old.stageKey !== t.stageKey ||
        old.outputRefs.length !== 1 ||
        !old.humanDecided
      )
        continue
      const ref = old.outputRefs[0]
      if (
        ref.versionId === current.outputRefs[0].versionId ||
        eligible.some((v) => v.versionId === ref.versionId) ||
        !published.some(
          (r) =>
            !r.existingGate &&
            r.input?.nodeId === t.nodeId &&
            r.input?.identity?.runId === run.taskId &&
            r.oldTaskId === old.taskId &&
            same(r.oldRef, ref)
        )
      )
        continue
      try {
        const record = this.tasks.read(
          agentThread({ projectId: t.projectId, agentNodeId: t.nodeId, taskId: old.taskId })
        )
        if (
          record.state !== 'completed' ||
          record.snapshot.coordinatorTaskId !== run.taskId ||
          !same(record.outputRefs, [ref]) ||
          !this.tasks.humanAccepted(agentThread(record.snapshot), [ref])
        )
          continue
        const asset = this.assets.read(t.projectId, ref.versionId)
        if (!same(asset.ref, ref)) continue
        const content = HumanEditedOutputSchema.parse(asset.value)
        eligible.push({
          versionId: ref.versionId,
          taskId: old.taskId,
          acceptedAt: old.acceptedAt,
          kind: content.kind,
          content
        })
      } catch {
        continue
      }
    }
    return { binding, access, branch, run, current, eligible }
  }
  history(raw: unknown, p: StageWorkspacePrincipal): StageRevisionHistoryListOutput {
    const t = StageRevisionHistoryListInputSchema.parse(raw)
    return StageRevisionHistoryListOutputSchema.parse({
      versions: this.facts(t, p).eligible.map(({ versionId, taskId, acceptedAt, kind }) => ({
        versionId,
        taskId,
        acceptedAt,
        kind
      }))
    })
  }
  async cloneHistory(raw: unknown, p: StageWorkspacePrincipal): Promise<WorkspaceReceipt> {
    const q = StageRevisionCloneInputSchema.parse(raw),
      { expectedRevision, historyVersionId, operationId, ...source } = q,
      f = this.facts(source, p, true),
      old = f.eligible.find((v) => v.versionId === historyVersionId)
    if (!old) return deny('WORKSPACE_HISTORY_UNVERIFIED')
    if (f.branch.revision !== expectedRevision) deny('WORKSPACE_REVISION_CONFLICT')
    const material = {
        versionId: old.versionId,
        taskId: old.taskId,
        draft: old.content.kind === 'text' ? old.content.text : JSON.stringify(old.content.data)
      },
      token = { branchId: q.branchId, expectedRevision, operationId }
    if (
      this.db
        .prepare('SELECT 1 FROM flow_stage_operations WHERE project_id=? AND operation_id=?')
        .get(q.projectId, operationId)
    )
      return this.deps.workspace.store.cloneHistorical(f.binding, f.access, token, material)
    if (
      p.source !== 'desktop' &&
      (!this.deps.confirmHistory ||
        !(await this.deps.confirmHistory({
          projectId: q.projectId,
          runId: f.run.taskId,
          nodeId: q.nodeId,
          stageKey: q.stageKey,
          sourceTaskId: old.taskId,
          versionId: old.versionId,
          currentBaseVersionId: f.current.outputRefs[0].versionId,
          branchId: q.branchId,
          expectedRevision,
          operationId,
          content: old.content
        })))
    )
      deny('WORKSPACE_ACCESS_DENIED')
    return this.db
      .transaction(() => {
        const next = this.facts(source, p, true),
          verified = next.eligible.find((v) => v.versionId === historyVersionId)
        if (
          !same(next.binding, f.binding) ||
          next.access.authorizationRevision !== f.access.authorizationRevision ||
          next.branch.revision !== expectedRevision ||
          !same(verified, old) ||
          !same(next.current, f.current)
        )
          deny('WORKSPACE_REVISION_CONFLICT')
        return this.deps.workspace.store.cloneHistorical(next.binding, next.access, token, material)
      })
      .immediate()
  }
}
