import type Database from 'better-sqlite3'
import { HumanEditedOutputSchema } from '../../shared/agent-flow/human-gate'
import { StageDeliveryRecordSchema } from '../../shared/agent-flow/stage-contracts'
import { agentReplyOutputProjection } from '../../shared/agent-flow/agent-outputs'
import { revisionProjectionMatches } from '../../shared/agent-flow/stage-revision-projection'
import { projectSemanticRevision } from './command-intent'
import type { StageWorkspacePrincipal } from './stage-workspace-host'
import { consumeStageRevision } from './stage-revision-runtime'
import {
  StageRevisionStore,
  revisionHash as hash,
  revisionSame as same,
  revisionDeny as deny,
  type RevisionTicket
} from './stage-revision-store'
import { StageRevisionFacts, revisionMeta } from './stage-revision-facts'
import type { StageRevisionDeps } from './stage-revision-host'
import type {
  StageRevisionIntent,
  StageRevisionReceipt
} from '../../shared/agent-flow/stage-revision'
/** B consumes the sole persisted decision, publishes one immutable binding, invalidates only the
 * affected closure and leaves all downstream execution to a separate approved operation. */
export class StageRevisionPublicationHost {
  constructor(
    private readonly db: Database.Database,
    private readonly deps: StageRevisionDeps,
    private readonly store: StageRevisionStore,
    private readonly facts: StageRevisionFacts
  ) {}
  private commit(q: StageRevisionIntent, p: StageWorkspacePrincipal): void {
    this.db
      .transaction(() => {
        const r = this.store.load(q.projectId, q.revisionId)!
        this.facts.authorized(r, p, 'project')
        if (r.phase !== 'decision_saved' || r.existingGate) return
        const run = this.facts.current(r),
          x = r.input
        this.deps.coordinator.assertRevisionCommandsKnown(run)
        const access = this.facts.access(x, p),
          branch = this.deps.workspace.store.get(access.binding, access.access, x.branchId)
        if (
          hash(run) !== r.postADigest ||
          run.stageRevision?.revisionId !== x.operationId ||
          !r.newRef ||
          hash(access.binding) !== r.bindingDigest ||
          branch.archived ||
          branch.revision !== x.expectedRevision
        )
          return deny('FLOW_STAGE_REVISION_CONFLICT')
        // An independent canvas edit before B cannot be overwritten by this old intent either.
        const file = this.deps.readProject(x.projectId),
          old = this.facts.assets.read(x.projectId, r.oldRef.versionId)
        if (
          !file ||
          !revisionProjectionMatches(
            revisionMeta(file, x.nodeId),
            r.oldTaskId,
            [r.oldRef],
            agentReplyOutputProjection([r.oldRef], [old.value])
          )
        )
          return deny('FLOW_STAGE_REVISION_PROJECTION_CONFLICT')
        // A provisional asset is deliberately unavailable outside the writing transaction. B grants
        // read access only inside this transaction; any failing contract/decision rolls it all back.
        r.phase = 'published'
        this.store.persist(r)
        consumeStageRevision(this.db, this.facts.assets, {
          projectId: x.projectId,
          runId: run.taskId,
          nodeId: x.nodeId,
          revisionId: x.operationId,
          taskId: r.newTaskId,
          ref: r.newRef,
          eventId: r.eventId
        })
        const child = run.children.find((c) => c.taskId === r.newTaskId)!
        child.state = 'completed'
        child.outputs = [r.newRef]
        child.humanDecided = true
        this.deps.coordinator.store.save(run)
        const accepted = this.facts.delivery.finalize({
          projectId: x.projectId,
          runId: run.taskId,
          stageNodeId: x.nodeId,
          taskId: child.taskId
        })
        if (accepted.state !== 'accepted') return deny('FLOW_STAGE_REVISION_UNVERIFIED')
        child.professionalDelivery = { binding: accepted.binding, evidenceId: accepted.evidenceId }
        const prior = run.stageDeliveries?.findLast((d) => d.taskId === r.oldTaskId && !d.stale)
        if (!prior) return deny('FLOW_STAGE_REVISION_UNVERIFIED')
        const affected = new Set(r.affected)
        run.reworkHistory = [...(run.reworkHistory ?? []), { ...prior, stale: true }]
        run.stageDeliveries = (run.stageDeliveries ?? [])
          .filter((d) => d.taskId !== prior.taskId)
          .map((d) =>
            affected.has(d.nodeId)
              ? {
                  ...d,
                  stale: true,
                  staleReason: 'upstream_revision' as const,
                  sourceRevisionId: x.operationId
                }
              : d
          )
        const record = StageDeliveryRecordSchema.parse({
          ...prior,
          taskId: child.taskId,
          outputRefs: child.outputs,
          humanDecided: true,
          reviewPassed: false,
          acceptedAt: Date.now(),
          stale: false,
          sourceRevisionId: x.operationId,
          previousRefs: prior.outputRefs,
          staleReason: undefined
        })
        run.stageDeliveries.push(record)
        run.children = run.children.filter((c) => c.taskId !== r.oldTaskId)
        run.stageRefreshRequired = [
          ...new Set([...(run.stageRefreshRequired ?? []), ...r.affected])
        ].filter((id) => id !== x.nodeId)
        run.reviews = run.reviews?.map((v) =>
          affected.has(v.nodeId)
            ? {
                nodeId: v.nodeId,
                responsibleNodeId: v.responsibleNodeId,
                requestId: hash([x.operationId, v.nodeId]),
                state: 'ready',
                round: v.round
              }
            : v
        )
        run.outputs = []
        run.decisionPending = false
        run.state = 'blocked'
        run.code = 'FLOW_STAGE_REFRESH_REQUIRED'
        run.paused = true
        delete run.stageRevision
        this.deps.coordinator.store.save(run, false)
        r.publishedRunDigest = hash(this.facts.current(r))
        delete r.previousRun
        this.store.persist(r)
      })
      .immediate()
  }
  private observeExisting(r: RevisionTicket, p: StageWorkspacePrincipal): StageRevisionReceipt {
    return this.db
      .transaction(() => {
        const live = this.store.load(r.input.projectId, r.input.operationId)!
        this.facts.authorized(live, p)
        if (live.phase !== 'decision_saved') return this.store.receipt(live)
        const run = this.facts.current(live),
          x = live.input,
          a = run.stageDeliveries?.findLast(
            (d) => !d.stale && d.nodeId === x.nodeId && d.taskId === live.newTaskId
          )
        if (live.newRef && a && same(a.outputRefs, [live.newRef])) {
          const file = this.deps.readProject(x.projectId),
            v = this.facts.assets.read(x.projectId, live.newRef.versionId)
          if (
            file &&
            revisionProjectionMatches(
              revisionMeta(file, x.nodeId),
              live.newTaskId,
              [live.newRef],
              agentReplyOutputProjection([live.newRef], [v.value])
            )
          ) {
            live.phase = 'projected'
            this.store.persist(live)
          }
        }
        return this.store.receipt(live)
      })
      .immediate()
  }
  async recover(q: StageRevisionIntent, p: StageWorkspacePrincipal): Promise<StageRevisionReceipt> {
    let r = this.store.load(q.projectId, q.revisionId)
    if (!r) return deny(p.source === 'desktop' ? 'WORKSPACE_NOT_FOUND' : 'WORKSPACE_FORBIDDEN')
    this.facts.authorized(r, p, 'project')
    if (r.phase === 'decision_saved' && r.existingGate) return this.observeExisting(r, p)
    if (r.phase === 'decision_saved') {
      this.commit(q, p)
      this.deps.fault?.('afterB')
    }
    r = this.store.load(q.projectId, q.revisionId)!
    this.facts.authorized(r, p, 'project')
    if (r.phase !== 'published') return this.store.receipt(r)
    const proof = r,
      x = proof.input,
      run = this.facts.current(proof),
      file = this.deps.readProject(x.projectId),
      newRef = proof.newRef
    if (!file || hash(run) !== proof.publishedRunDigest || !newRef)
      return deny('FLOW_STAGE_REVISION_CONFLICT')
    const before = HumanEditedOutputSchema.parse(
        this.facts.assets.read(x.projectId, proof.oldRef.versionId).value
      ),
      after = HumanEditedOutputSchema.parse(
        this.facts.assets.read(x.projectId, newRef.versionId).value
      )
    const oldOutputs = agentReplyOutputProjection([proof.oldRef], [before]),
      newOutputs = agentReplyOutputProjection([newRef], [after]),
      saved = revisionMeta(file, x.nodeId)
    if (!revisionProjectionMatches(saved, proof.newTaskId, [newRef], newOutputs)) {
      if (!revisionProjectionMatches(saved, proof.oldTaskId, [proof.oldRef], oldOutputs))
        return deny('FLOW_STAGE_REVISION_PROJECTION_CONFLICT')
      await this.deps.coordinator.publishStageRevision({
        projectId: x.projectId,
        nodeId: x.nodeId,
        taskId: proof.newTaskId,
        semanticRevision: projectSemanticRevision(file),
        traceId: run.traceId,
        spanId: run.spanId,
        stageRevision: {
          revisionId: x.operationId,
          oldTaskId: proof.oldTaskId,
          oldRefs: [proof.oldRef],
          oldOutputs,
          newRefs: [newRef],
          newOutputs
        }
      })
      this.deps.fault?.('afterProjection')
    }
    return this.db
      .transaction(() => {
        const live = this.store.load(q.projectId, q.revisionId)!
        this.facts.authorized(live, p, 'project')
        if (live.phase !== 'published') return this.store.receipt(live)
        const f = this.deps.readProject(x.projectId)
        if (
          !f ||
          hash(this.facts.current(live)) !== live.publishedRunDigest ||
          !revisionProjectionMatches(
            revisionMeta(f, x.nodeId),
            live.newTaskId,
            [newRef],
            newOutputs
          )
        )
          return deny('FLOW_STAGE_REVISION_PROJECTION_PENDING')
        live.phase = 'projected'
        this.store.persist(live)
        return this.store.receipt(live)
      })
      .immediate()
  }
}
