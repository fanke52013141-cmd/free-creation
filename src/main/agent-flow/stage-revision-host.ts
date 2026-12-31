import type Database from 'better-sqlite3'
import type { StageWorkspacePrincipal } from './stage-workspace-host'
import {
  StageRevisionPreviewInputSchema,
  StageRevisionIntentSchema,
  StageRevisionInspectInputSchema,
  type StageRevisionValue,
  type StageRevisionReceipt,
  type StageRevisionPreviewOutput,
  type StageRevisionCloneInput,
  type StageRevisionHistoryListInput,
  type StageRevisionHistoryListOutput
} from '../../shared/agent-flow/stage-revision'
import { agentThread } from './task-store'
import type { WorkspaceReceipt } from '../../shared/agent-flow/stage-workspace'
import { FlowCollaborationStore } from './collaboration-store'
import {
  StageRevisionStore,
  revisionHash as hash,
  revisionSame as same,
  revisionDeny as deny,
  revisionTarget as target,
  type RevisionTicket
} from './stage-revision-store'
import { StageRevisionFacts, type RevisionFactDeps } from './stage-revision-facts'
import { StageRevisionPublicationHost } from './stage-revision-publication'
import {
  StageRevisionHistoryHost,
  type StageRevisionHistoryConfirmation
} from './stage-revision-history'
export interface StageRevisionConfirmation {
  projectId: string
  nodeId: string
  stageKey: string
  revisionId: string
  baseVersionId: string
  branchId: string
  expectedRevision: number
  before: StageRevisionValue
  after: StageRevisionValue
  affected: string[]
  retained: string[]
  cost: 'none'
}
export interface StageRevisionDeps extends RevisionFactDeps {
  confirm: (p: StageRevisionConfirmation) => Promise<boolean>
  confirmHistory?: (p: StageRevisionHistoryConfirmation) => Promise<boolean>
  /** Fault injection only through private test construction; production native adapter supplies none. */
  fault?: (point: 'A' | 'afterA' | 'afterB' | 'afterProjection') => void
}
/** No renderer/MCP/CLI payload can claim a human confirmed; only the main-native port can decide.
 * Each mutator reads the exact receipt and current scoped access again. No body is replayed after
 * decision, and the original waiting gate never creates a new task or consumes itself. */
export class StageRevisionHost {
  private readonly store: StageRevisionStore
  private readonly facts: StageRevisionFacts
  private readonly publication: StageRevisionPublicationHost
  private readonly historyHost: StageRevisionHistoryHost
  private readonly confirming = new Set<string>()
  constructor(
    private readonly db: Database.Database,
    private readonly deps: StageRevisionDeps
  ) {
    this.store = new StageRevisionStore(db)
    this.facts = new StageRevisionFacts(db, deps)
    this.publication = new StageRevisionPublicationHost(db, deps, this.store, this.facts)
    this.historyHost = new StageRevisionHistoryHost(db, deps)
  }
  preview(raw: unknown, p: StageWorkspacePrincipal): StageRevisionPreviewOutput {
    const input = StageRevisionPreviewInputSchema.parse(raw)
    return this.db
      .transaction(() => {
        const prior = this.store.load(input.projectId, input.operationId)
        if (prior) {
          this.facts.authorized(prior, p)
          if (!same(prior.input, input)) deny('FLOW_STAGE_REVISION_CONFLICT')
          if (prior.unchanged) {
            this.facts.checked(prior, p)
            return { state: 'unchanged' as const }
          }
          if (prior.phase !== 'previewed') return this.store.receipt(prior)
          const f = this.facts.checked(prior, p)
          return {
            ...this.store.receipt(prior),
            state: 'previewed' as const,
            before: f.before,
            after: f.after
          }
        }
        if (
          this.db
            .prepare('SELECT 1 FROM flow_stage_operations WHERE project_id=? AND operation_id=?')
            .get(input.projectId, input.operationId)
        )
          deny('WORKSPACE_INTENT_CONFLICT')
        const f = this.facts.read(input, p)
        if (same(f.before, f.after)) {
          this.store.persist(
            {
              input,
              ...f.fact,
              phase: 'cancelled',
              unchanged: true,
              expiresAt: Date.now() + 120000
            },
            true
          )
          return { state: 'unchanged' as const }
        }
        const r: RevisionTicket = {
          input,
          ...f.fact,
          phase: 'previewed',
          expiresAt: Date.now() + 120000
        }
        this.store.persist(r, true)
        return {
          ...this.store.receipt(r),
          state: 'previewed' as const,
          before: f.before,
          after: f.after
        }
      })
      .immediate()
  }
  inspect(raw: unknown, p: StageWorkspacePrincipal): StageRevisionReceipt | null {
    const q = StageRevisionInspectInputSchema.parse(raw)
    if ('revisionId' in q) {
      const r = this.store.load(q.projectId, q.revisionId)
      if (!r) return deny(p.source === 'desktop' ? 'WORKSPACE_NOT_FOUND' : 'WORKSPACE_FORBIDDEN')
      this.facts.authorized(r, p, 'inspect')
      return this.store.receipt(r)
    }
    if (p.source !== 'desktop' && !q.branchId) deny('WORKSPACE_FORBIDDEN')
    const ids = this.db
      .prepare(
        "SELECT revision_id FROM flow_stage_revisions WHERE project_id=? AND stage_key=? AND phase IN ('previewed','decision_saved','published') ORDER BY rowid DESC"
      )
      .all(q.projectId, q.stageKey) as { revision_id: string }[]
    for (const id of ids) {
      const r = this.store.load(q.projectId, id.revision_id)!
      if (
        !same(target(r.input), {
          projectId: q.projectId,
          coordinatorId: q.coordinatorId,
          nodeId: q.nodeId,
          stageKey: q.stageKey,
          identity: q.identity
        }) ||
        (q.branchId && q.branchId !== r.input.branchId)
      )
        continue
      if (r.phase === 'previewed' && Date.now() >= r.expiresAt) continue
      if (p.source !== 'desktop' && r.actor !== JSON.stringify([p.source, p.id])) continue
      this.facts.authorized(r, p, 'inspect')
      return this.store.receipt(r)
    }
    this.deps.workspace.resolve(
      {
        projectId: q.projectId,
        coordinatorId: q.coordinatorId,
        nodeId: q.nodeId,
        stageKey: q.stageKey,
        identity: q.identity
      },
      p,
      'get',
      q.branchId ?? null,
      true
    )
    return null
  }
  async apply(raw: unknown, p: StageWorkspacePrincipal): Promise<StageRevisionReceipt> {
    const q = StageRevisionIntentSchema.parse(raw),
      r = this.store.load(q.projectId, q.revisionId)
    if (!r) return deny(p.source === 'desktop' ? 'WORKSPACE_NOT_FOUND' : 'WORKSPACE_FORBIDDEN')
    this.facts.authorized(r, p)
    if (r.phase !== 'previewed') return this.store.receipt(r)
    const key = hash(q)
    if (this.confirming.has(key)) deny('FLOW_STAGE_REVISION_BUSY')
    this.confirming.add(key)
    try {
      const f = this.facts.checked(r, p),
        x = r.input
      const consent = await this.deps.confirm({
        projectId: x.projectId,
        nodeId: x.nodeId,
        stageKey: x.stageKey,
        revisionId: x.operationId,
        baseVersionId: x.baseVersionId,
        branchId: x.branchId,
        expectedRevision: x.expectedRevision,
        before: f.before,
        after: f.after,
        affected: r.affected,
        retained: r.retained,
        cost: 'none'
      })
      const result = this.db
        .transaction(() => {
          const live = this.store.load(q.projectId, q.revisionId)!
          this.facts.authorized(live, p)
          if (live.phase !== 'previewed') return this.store.receipt(live)
          if (!consent) {
            live.phase = 'cancelled'
            this.store.persist(live)
            return this.store.receipt(live)
          }
          const exact = this.facts.checked(live, p)
          if (!live.existingGate) {
            live.previousRun = structuredClone(exact.run)
            const fresh = this.deps.coordinator.prepareStageRevision(
              exact.run,
              x.nodeId,
              live.newTaskId,
              x.operationId,
              live.oldRef,
              live.baseDigest,
              live.planHash!
            )
            const task = this.facts.tasks.create(fresh, exact.old.skills),
              thread = agentThread(task.snapshot)
            this.facts.tasks.setState(thread, 'running')
            this.facts.tasks.openHumanGate(thread, {
              purpose: 'adoption',
              allowed: ['edit'],
              candidates: [live.oldRef],
              proposalRefs: [live.oldRef]
            })
          }
          const thread = agentThread({
              projectId: x.projectId,
              agentNodeId: x.nodeId,
              taskId: live.newTaskId
            }),
            task = this.facts.tasks.read(thread),
            gate = task.humanGate!
          const [ref] = this.deps.coordinator.submitWorkspaceEdit({
            projectId: x.projectId,
            nodeId: x.nodeId,
            taskId: live.newTaskId,
            waitRevision: gate.waitRevision,
            revision: new FlowCollaborationStore(this.db).read(thread).length,
            eventId: live.eventId,
            action: 'submit',
            text: '',
            decision: 'edit',
            gateId: gate.gateId,
            selectedOutputs: [live.oldRef],
            editedOutput: exact.after
          })
          if (!ref || ref.versionId === live.oldRef.versionId)
            return deny('FLOW_STAGE_REVISION_UNVERIFIED')
          live.newRef = ref
          live.phase = 'decision_saved'
          live.postADigest = hash(this.facts.current(live))
          this.store.persist(live)
          this.deps.fault?.('A')
          return this.store.receipt(live)
        })
        .immediate()
      if (result.state === 'decision_saved') this.deps.fault?.('afterA')
      return result
    } finally {
      this.confirming.delete(key)
    }
  }
  async recover(raw: unknown, p: StageWorkspacePrincipal): Promise<StageRevisionReceipt> {
    return this.publication.recover(StageRevisionIntentSchema.parse(raw), p)
  }
  cancel(raw: unknown, p: StageWorkspacePrincipal): StageRevisionReceipt {
    const q = StageRevisionIntentSchema.parse(raw)
    return this.db
      .transaction(() => {
        const r = this.store.load(q.projectId, q.revisionId)
        if (!r) return deny(p.source === 'desktop' ? 'WORKSPACE_NOT_FOUND' : 'WORKSPACE_FORBIDDEN')
        // A trusted desktop may recover the receipt of its completed withdrawal
        // even when the original external actor's specific grant is permanently gone.
        // This does not authorize that actor or allow publishing the withdrawn decision.
        this.facts.authorized(
          r, p, r.phase === 'decision_saved' || r.phase === 'withdrawn' ? 'withdraw' : 'exact'
        )
        if (['cancelled', 'withdrawn'].includes(r.phase)) return this.store.receipt(r)
        if (r.phase === 'previewed') {
          r.phase = 'cancelled'
          this.store.persist(r)
          return this.store.receipt(r)
        }
        if (
          r.phase !== 'decision_saved' ||
          r.existingGate ||
          p.source !== 'desktop' ||
          !r.previousRun
        )
          return deny('FLOW_STAGE_REVISION_CANCEL_UNAVAILABLE')
        const run = this.facts.current(r)
        this.deps.coordinator.assertRevisionCommandsKnown(run)
        if (hash(run) !== r.postADigest || run.stageRevision?.revisionId !== q.revisionId)
          deny('FLOW_STAGE_REVISION_CONFLICT')
        this.facts.tasks.setState(
          agentThread({ projectId: q.projectId, agentNodeId: r.input.nodeId, taskId: r.newTaskId }),
          'cancelled',
          'STAGE_REVISION_WITHDRAWN'
        )
        const previous = r.previousRun
        previous.revision = run.revision
        previous.waitRevision = run.waitRevision + 1
        this.deps.coordinator.store.save(previous, false, run.revision)
        if (previous.state === 'completed') this.deps.coordinator.store.release(previous)
        r.phase = 'withdrawn'
        delete r.previousRun
        this.store.persist(r)
        return this.store.receipt(r)
      })
      .immediate()
  }
  history(
    raw: StageRevisionHistoryListInput,
    p: StageWorkspacePrincipal
  ): StageRevisionHistoryListOutput {
    return this.historyHost.history(raw, p)
  }
  cloneHistory(
    raw: StageRevisionCloneInput,
    p: StageWorkspacePrincipal
  ): Promise<WorkspaceReceipt> {
    return this.historyHost.cloneHistory(raw, p)
  }
}
