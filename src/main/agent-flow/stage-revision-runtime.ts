import type Database from 'better-sqlite3'
import type { AgentFlowAssetRef } from '../../shared/agent-flow/node-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { FlowTaskStore, agentThread } from './task-store'
import { FlowCollaborationStore } from './collaboration-store'
import { CoordinationStore } from './coordination-store'
import { FlowAssetStore } from './asset-store'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
const same = (a: unknown, b: unknown): boolean =>
  canonicalFlowJson(a ?? null) === canonicalFlowJson(b ?? null)
/** Deterministic trusted edit has no new tool receipt. It must bind the previous accepted
 * business record and the actual new gate decision; never enters ordinary model finish. */
export function consumeStageRevision(
  db: Database.Database,
  assets: FlowAssetStore,
  input: {
    projectId: string
    runId: string
    nodeId: string
    revisionId: string
    taskId: string
    ref: AgentFlowAssetRef
    eventId: string
  }
): void {
  const fail = (): never => {
    throw new AgentRuntimeError('FLOW_STAGE_REVISION_UNVERIFIED', 'stage-revision-runtime')
  }
  if (!db.inTransaction) return fail()
  const row = db
    .prepare(
      'SELECT phase,body_json FROM flow_stage_revisions WHERE project_id=? AND revision_id=? AND run_id=?'
    )
    .get(input.projectId, input.revisionId, input.runId) as
    { phase: string; body_json: string } | undefined
  if (!row || row.phase !== 'published') return fail()
  const durable = JSON.parse(row.body_json),
    store = new FlowTaskStore(db),
    runs = new CoordinationStore(db),
    run = runs.byTask(input.projectId, input.runId)
  const thread = agentThread({
    projectId: input.projectId,
    agentNodeId: input.nodeId,
    taskId: input.taskId
  })
  const record = store.read(thread),
    snapshot = record.snapshot,
    source = snapshot.revisionOf,
    gate = record.humanGate
  if (
    !run ||
    !source ||
    !gate ||
    durable.existingGate ||
    durable.newTaskId !== input.taskId ||
    !same(durable.newRef, input.ref) ||
    durable.eventId !== input.eventId ||
    source.revisionId !== input.revisionId ||
    snapshot.coordinatorTaskId !== input.runId ||
    runs.owner(input.projectId, input.nodeId) !== input.runId ||
    run.stageRevision?.revisionId !== input.revisionId ||
    run.stageRevision?.oldTaskId !== source.oldTaskId ||
    run.stageRevision?.newTaskId !== input.taskId ||
    run.children.findLast((c) => c.nodeId === input.nodeId)?.taskId !== input.taskId ||
    snapshot.config.interactionMode !== 'collaborative' ||
    gate.purpose !== 'adoption' ||
    !same(gate.allowed, ['edit']) ||
    !same(gate.proposalRefs, [source.baseRef]) ||
    !same(gate.candidates, [source.baseRef])
  )
    return fail()
  const previous = run.stageDeliveries?.findLast(
    (x) => !x.stale && x.nodeId === input.nodeId && x.taskId === source.oldTaskId
  )
  const oldChild = run.children.find(
    (c) => c.taskId === source.oldTaskId && c.nodeId === input.nodeId
  )
  const oldThread = agentThread({
    projectId: input.projectId,
    agentNodeId: input.nodeId,
    taskId: source.oldTaskId
  })
  const old = store.read(oldThread),
    base = assets.read(input.projectId, source.baseRef.versionId)
  if (
    !previous ||
    !oldChild ||
    old.state !== 'completed' ||
    !oldChild.professionalDelivery ||
    !same(previous.outputRefs, [source.baseRef]) ||
    !same(oldChild.outputs, previous.outputRefs) ||
    !same(old.outputRefs, previous.outputRefs) ||
    !store.humanAccepted(oldThread, previous.outputRefs) ||
    !same(base.ref, source.baseRef) ||
    base.digest !== source.baseDigest
  )
    return fail()
  const event = new FlowCollaborationStore(db)
      .read(thread)
      .find((e) => e.eventId === input.eventId),
    decision = event?.humanDecision,
    version = assets.read(input.projectId, input.ref.versionId)
  if (
    !event ||
    !decision ||
    event.action !== 'submit' ||
    event.actor?.kind !== 'user' ||
    event.actor.roleId !== gate.roleId ||
    event.taskId !== input.taskId ||
    event.projectId !== input.projectId ||
    event.nodeId !== input.nodeId ||
    event.waitRevision !== record.waitRevision ||
    decision.action !== 'edit' ||
    decision.sourceEventId !== input.eventId ||
    decision.gateId !== gate.gateId ||
    !same(decision.outputRefs, [input.ref]) ||
    !same(version.ref, input.ref) ||
    version.ref.sourceNodeId !== input.nodeId ||
    version.value.kind !== base.value.kind
  )
    return fail()
  if (record.state === 'completed') {
    if (!store.humanAccepted(thread, [input.ref]) || !same(record.outputRefs, [input.ref]))
      return fail()
    return
  }
  if (record.state !== 'waiting' || record.waitKind !== 'human') return fail()
  store.response(thread, {
    taskId: input.taskId,
    waitRevision: record.waitRevision,
    semanticRevision: snapshot.semanticRevision,
    eventId: input.eventId,
    kind: 'human',
    accepted: true,
    humanDecision: decision,
    selectedOutputs: [input.ref]
  })
  store.setState(thread, 'completed', undefined, [input.ref])
}
