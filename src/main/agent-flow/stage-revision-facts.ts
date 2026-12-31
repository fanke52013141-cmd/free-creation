import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../shared/types'
import { HumanEditedOutputSchema } from '../../shared/agent-flow/human-gate'
import { validateProfessionalOutputs } from '../../shared/agent-flow/professional-validation'
import type {
  StageRevisionPreviewInput,
  StageRevisionValue
} from '../../shared/agent-flow/stage-revision'
import { agentReplyOutputProjection } from '../../shared/agent-flow/agent-outputs'
import { revisionProjectionMatches } from '../../shared/agent-flow/stage-revision-projection'
import type { StageWorkspaceHost, StageWorkspacePrincipal } from './stage-workspace-host'
import type { FlowCoordinatorHost } from './coordinator-host'
import { FlowAssetStore } from './asset-store'
import { FlowTaskStore, agentThread, type AgentTaskRecord } from './task-store'
import type { CoordinationRun } from './coordination-store'
import { FlowCollaborationStore } from './collaboration-store'
import { ProfessionalDeliveryHost } from './professional-delivery'
import {
  revisionHash as hash,
  revisionSame as same,
  revisionDeny as deny,
  revisionTarget as target,
  revisionRunId as runIdOf,
  type RevisionTicket
} from './stage-revision-store'
export const revisionMeta = (file: ProjectFile, nodeId: string): Record<string, unknown> =>
  (file.tldrawSnapshot as { store: Record<string, { meta?: Record<string, unknown> }> }).store[
    nodeId
  ]?.meta ?? {}
export interface RevisionFactDeps {
  workspace: StageWorkspaceHost
  coordinator: FlowCoordinatorHost
  readProject: (id: string) => ProjectFile | null
}
interface RevisionRead {
  fact: Omit<
    RevisionTicket,
    | 'input'
    | 'phase'
    | 'expiresAt'
    | 'previousRun'
    | 'newRef'
    | 'postADigest'
    | 'publishedRunDigest'
    | 'unchanged'
  >
  before: StageRevisionValue
  after: StageRevisionValue
  run: CoordinationRun
  old: AgentTaskRecord
}
/** Read authoritative, typed source. Physical sourceRef may be an allowed private tool; the
 * exact immutable business stage record and professional binding establish its origin. */
export class StageRevisionFacts {
  readonly assets: FlowAssetStore
  readonly tasks: FlowTaskStore
  readonly delivery: ProfessionalDeliveryHost
  constructor(
    private readonly db: Database.Database,
    private readonly deps: RevisionFactDeps
  ) {
    this.assets = new FlowAssetStore(db, deps.readProject)
    this.tasks = new FlowTaskStore(db)
    this.delivery = new ProfessionalDeliveryHost(db, deps.readProject)
  }
  access(
    x: StageRevisionPreviewInput,
    p: StageWorkspacePrincipal
  ): ReturnType<StageWorkspaceHost['resolve']> {
    const r = this.deps.workspace.resolve(target(x), p, 'save', x.branchId, true)
    if (
      !r.access.write ||
      !r.access.readBody ||
      (p.source !== 'desktop' && !r.access.authorizationRevision)
    )
      deny('WORKSPACE_FORBIDDEN')
    return r
  }
  authorized(
    r: RevisionTicket,
    p: StageWorkspacePrincipal,
    purpose: 'exact' | 'inspect' | 'withdraw' | 'project' = 'exact'
  ): void {
    // Do not reveal the existence or current graph state of another actor's private ticket.
    if (p.source !== 'desktop' && r.actor !== JSON.stringify([p.source, p.id]))
      deny('WORKSPACE_FORBIDDEN')
    // Old permissions only authorize the matching receipt, never the successor draft. A native
    // desktop owner may inspect metadata or sync already-published evidence, but never consume
    // another actor's A decision after its grant was revoked.
    const afterSwitch =
      r.phase === 'published' ||
      r.phase === 'projected' ||
      (r.existingGate && r.phase === 'decision_saved')
    const { access } = afterSwitch
      ? this.deps.workspace.resolveRevisionReceipt(target(r.input), r.binding, p, r.input.branchId)
      : this.access(r.input, p)
    if (hash(r.binding) !== r.bindingDigest || !access.readBody || !access.write)
      deny('WORKSPACE_FORBIDDEN')
    const ownerOnly =
      p.source === 'desktop' &&
      (purpose === 'inspect' ||
        purpose === 'withdraw' ||
        (purpose === 'project' && ['published', 'projected'].includes(r.phase)))
    if (
      !ownerOnly &&
      (access.principalId !== r.actor || (access.authorizationRevision ?? null) !== r.epoch)
    )
      deny('WORKSPACE_FORBIDDEN')
  }
  current(r: RevisionTicket): CoordinationRun {
    const run = this.deps.coordinator.store.byTask(r.input.projectId, runIdOf(r.input))
    if (
      !run ||
      run.nodeId !== r.input.coordinatorId ||
      this.deps.coordinator.store.latest(run.projectId, run.nodeId)?.taskId !== run.taskId
    )
      return deny('FLOW_STAGE_REVISION_CONFLICT')
    return run
  }
  read(x: StageRevisionPreviewInput, p: StageWorkspacePrincipal): RevisionRead {
    const { binding, access } = this.access(x, p),
      view = this.deps.workspace.store.get(binding, access, x.branchId)
    if (
      view.revision !== x.expectedRevision ||
      view.archived ||
      this.db
        .prepare(
          "SELECT 1 FROM flow_stage_turns WHERE project_id=? AND branch_id=? AND state='pending'"
        )
        .get(x.projectId, x.branchId)
    )
      deny('FLOW_STAGE_REVISION_CONFLICT')
    const run = this.deps.coordinator.store.byTask(x.projectId, runIdOf(x))
    if (!run || run.nodeId !== x.coordinatorId || binding.identity.kind !== 'run')
      return deny('FLOW_STAGE_REVISION_CONFLICT')
    const child = run.children.findLast((c) => c.nodeId === x.nodeId)
    if (!child) return deny('FLOW_STAGE_REVISION_UNVERIFIED')
    const old = this.tasks.read(
        agentThread({ projectId: x.projectId, agentNodeId: x.nodeId, taskId: child.taskId })
      ),
      gate = old.humanGate,
      existingGate = old.state === 'waiting'
    const stage = run.config.graph?.nodes.find((n) => n.nodeId === x.nodeId)
    if (
      !stage?.professional ||
      old.snapshot.coordinatorTaskId !== run.taskId ||
      old.snapshot.config.interactionMode !== 'collaborative' ||
      !gate ||
      !gate.allowed.includes('edit') ||
      gate.purpose !== 'adoption' ||
      gate.taskId !== old.snapshot.taskId ||
      gate.waitRevision !== old.waitRevision
    )
      return deny('FLOW_STAGE_REVISION_UNSUPPORTED')
    const delivery = run.stageDeliveries?.findLast(
      (d) =>
        d.nodeId === x.nodeId && d.stageKey === x.stageKey && !d.stale && d.taskId === child.taskId
    )
    const refs = existingGate ? gate.proposalRefs : (delivery?.outputRefs ?? [])
    if (
      refs.length !== 1 ||
      refs[0].versionId !== x.baseVersionId ||
      (!existingGate &&
        (!delivery?.humanDecided ||
          old.state !== 'completed' ||
          !same(refs, child.outputs) ||
          !same(refs, old.outputRefs)))
    )
      return deny('FLOW_STAGE_REVISION_UNVERIFIED')
    const scope = {
      projectId: x.projectId,
      runId: run.taskId,
      stageNodeId: x.nodeId,
      taskId: child.taskId
    }
    const accepted = existingGate ? this.delivery.resolve(scope) : this.delivery.finalize(scope)
    if (
      (existingGate ? accepted.state !== 'candidate' : accepted.state !== 'accepted') ||
      !('binding' in accepted) ||
      !same(
        accepted.binding.subjects.map((v) => v.ref),
        refs
      )
    )
      return deny('FLOW_STAGE_REVISION_UNVERIFIED')
    const base = this.assets.read(x.projectId, refs[0].versionId)
    if (!same(base.ref, refs[0]) || !['text', 'json'].includes(base.value.kind))
      return deny('FLOW_STAGE_REVISION_UNSUPPORTED')
    const before = HumanEditedOutputSchema.parse(base.value)
    let after: StageRevisionValue
    try {
      after = HumanEditedOutputSchema.parse(
        before.kind === 'text'
          ? { kind: 'text', text: view.draft }
          : { kind: 'json', data: JSON.parse(view.draft) }
      )
    } catch {
      return deny('FLOW_STAGE_REVISION_INVALID_DRAFT')
    }
    const portId = before.kind === 'text' ? 'out-text' : 'out-json'
    if (
      !validateProfessionalOutputs({
        projectId: x.projectId,
        contract: stage.professional,
        candidates: [{ portId, asset: { ...base, value: after } }]
      }).ok
    )
      deny('FLOW_STAGE_REVISION_INVALID_DRAFT')
    const file = this.deps.readProject(x.projectId)
    if (
      !file ||
      (!existingGate &&
        !revisionProjectionMatches(
          revisionMeta(file, x.nodeId),
          child.taskId,
          refs,
          agentReplyOutputProjection(refs, [before])
        ))
    )
      return deny('FLOW_STAGE_REVISION_PROJECTION_CONFLICT')
    if (
      existingGate &&
      new FlowCollaborationStore(this.db)
        .read(agentThread(old.snapshot))
        .some((e) => e.humanDecision?.gateId === gate.gateId)
    )
      deny('FLOW_STAGE_REVISION_BUSY')
    const newTaskId = existingGate
        ? child.taskId
        : hash([run.taskId, x.nodeId, x.operationId, 'stage-revision']),
      assessed = this.deps.coordinator.stageRevisionPlan(run, x.nodeId, newTaskId, existingGate)
    const fact = {
      actor: access.principalId,
      epoch: access.authorizationRevision ?? null,
      existingGate,
      oldTaskId: child.taskId,
      oldRef: refs[0],
      baseDigest: base.digest,
      runDigest: hash(run),
      binding,
      bindingDigest: hash(binding),
      draftDigest: hash(after),
      planHash: assessed.plan?.hash,
      newTaskId,
      affected: assessed.affected,
      retained: assessed.retained,
      eventId: 'stage-revision:' + hash([x.projectId, x.operationId])
    }
    return { fact, before, after, run, old }
  }
  checked(r: RevisionTicket, p: StageWorkspacePrincipal): RevisionRead {
    this.authorized(r, p)
    if (Date.now() >= r.expiresAt) deny('FLOW_STAGE_REVISION_EXPIRED')
    const f = this.read(r.input, p)
    if (Object.entries(f.fact).some(([k, v]) => !same(r[k as keyof RevisionTicket], v)))
      deny('FLOW_STAGE_REVISION_CONFLICT')
    return f
  }
}
