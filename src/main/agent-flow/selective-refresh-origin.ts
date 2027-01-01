import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../shared/types'
import { StageDeliveryRecordSchema } from '../../shared/agent-flow/stage-contracts'
import { agentReplyOutputProjection } from '../../shared/agent-flow/agent-outputs'
import { revisionProjectionMatches } from '../../shared/agent-flow/stage-revision-projection'
import { StageRevisionStore, revisionHash, revisionSame as same } from './stage-revision-store'
import { FlowReviewStore, reviewBinding } from './review-store'
import { deriveFlowReviewBindings } from '../../shared/agent-flow/flow-graph'
import { revisionMeta } from './stage-revision-facts'
import type { CoordinationRun } from './coordination-store'
import type { FlowAssetStore } from './asset-store'

/** D4 projected receipt and current stage binding together prove a refresh origin.
 * A historical receipt, provisional candidate or other run/project is never a grant. */
export function hasProjectedRefreshOrigin(
  db: Database.Database, run: CoordinationRun, file: ProjectFile, assets: FlowAssetStore
): boolean {
  const stale = run.stageRefreshRequired ?? []
  if (!stale.length || new Set(stale).size !== stale.length || run.stageRevision || file.meta.id !== run.projectId) return false
  const records = run.stageDeliveries ?? []
  const revisions = new StageRevisionStore(db)
  return records.some((raw) => {
    try {
      const parsed = StageDeliveryRecordSchema.safeParse(raw)
      if (!parsed.success) return false
      const official = parsed.data
      if (official.stale || !official.humanDecided || !official.sourceRevisionId || official.outputRefs.length !== 1) return false
      const r = revisions.load(run.projectId, official.sourceRevisionId)
      if (!r || r.phase !== 'projected' || r.existingGate || !r.newRef ||
        revisions.receipt(r).state !== 'projected' || r.input.identity.kind !== 'run' ||
        r.input.identity.runId !== run.taskId || r.input.projectId !== run.projectId ||
        r.input.coordinatorId !== run.nodeId || r.input.nodeId !== official.nodeId ||
        r.input.stageKey !== official.stageKey || r.newTaskId !== official.taskId ||
        !same(official.outputRefs, [r.newRef]) || !stale.every(id => r.affected.includes(id)) ||
        !stale.every(id => {
          const previous=(node:string): (typeof records)[number] | undefined=>records.find(d=>d.nodeId===node&&d.stale&&
            d.staleReason==='upstream_revision'&&d.sourceRevisionId===official.sourceRevisionId)
          if(previous(id))return true
          // Review is a verdict over a fixed delivery, not another stage output. D4 assigns
          // an exact new ready-request identity while retaining the prior signed SQLite report.
          const graph=run.config.graph,stage=graph?.nodes.find(n=>n.nodeId===id)
          if(!graph||stage?.kind!=='review')return false
          const owner=deriveFlowReviewBindings(graph,stage).responsibleNodeId
          const cycle=run.reviews?.find(v=>v.nodeId===id),delivery=owner?previous(owner):undefined
          const last=new FlowReviewStore(db).latest(run.projectId,id),binding=reviewBinding(file,id)
          return !!owner&&!!delivery&&!!cycle&&cycle.state==='ready'&&!cycle.decision&&
            cycle.responsibleNodeId===owner&&cycle.requestId===revisionHash([r.input.operationId,id])&&
            !!last&&last.projectId===run.projectId&&last.nodeId===id&&last.requestId!==cycle.requestId&&
            last.scopedInputPlan?.receipt.scope.runId===run.taskId&&last.signature===binding.signature&&
            last.cycleId===binding.cycleId&&last.decision.passed&&last.decision.reviewRevision===cycle.round&&
            same(last.decision.subjects,delivery.outputRefs)
        })) return false
      const child = run.children.findLast(c => c.nodeId === official.nodeId)
      if (!child || child.taskId !== official.taskId || child.state !== 'completed' ||
        child.adoptionPending || !child.humanDecided || !same(child.outputs, official.outputRefs)) return false
      const versions = assets.resolveInputs(run.projectId, official.outputRefs)
      return revisionProjectionMatches(revisionMeta(file, official.nodeId), child.taskId,
        official.outputRefs, agentReplyOutputProjection(official.outputRefs, versions.map(v => v.value)))
    } catch { return false }
  })
}
