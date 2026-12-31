import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../shared/types'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { StageDeliveryRecordSchema, type StageDeliveryRecord } from '../../shared/agent-flow/stage-contracts'
import {
  captureHistoricalRefreshInputs,
  HistoricalRefreshInputRefsSchema,
  ownsHistoricalRefreshSource,
  type HistoricalRefreshInputRefs
} from './selective-refresh-history'
import { flowBusinessGraph } from '../../shared/agent-flow/scoped-graph-contract'
import type { AgentFlowAssetRef } from '../../shared/agent-flow/asset-ref'
import type {
  RefreshDiscoverResult,
  RefreshStaleBinding
} from '../../shared/agent-flow/selective-refresh-transport'
import type { CoordinationRun } from './coordination-store'
import { coordinationScopePayload } from './coordinator-reviews'
import { hasProjectedRefreshOrigin } from './selective-refresh-origin'
import { FlowAssetStore } from './asset-store'
import { StageRevisionStore } from './stage-revision-store'

type Projection = Pick<RefreshDiscoverResult, 'selectiveRefreshNodeIds' | 'staleStageBindings'>
const same = (a: unknown, b: unknown): boolean => canonicalFlowJson(a) === canonicalFlowJson(b)
const unavailable = (): never => {
  throw Error('FLOW_REFRESH_SAVED_AUTHORITY_REQUIRED')
}
export function assertRefreshDiscoverySource(
  run: CoordinationRun,
  file: ProjectFile | null
): asserts file is ProjectFile {
  if (!file || file.meta.id !== run.projectId) return unavailable()
  let stamp: string
  try {
    stamp = createHash('sha256')
      .update(canonicalFlowJson(coordinationScopePayload(file, run.scopeIds, run.reviews)))
      .digest('hex')
  } catch {
    return unavailable()
  }
  if (stamp !== run.scopeRevision) throw Error('FLOW_REVISION_CONFLICT')
}

/** A formal adoption can change the physical carrier (private tool -> public typed
 * Agent port) while keeping the logical stage. Bind the exact persisted replacement
 * chain, not a latest-asset lookup or guessed V number. Historical records never
 * need to be re-projected onto the current canvas. */
function followsProjectedAdoption(
  db: Database.Database,
  run: CoordinationRun,
  file: ProjectFile,
  assets: FlowAssetStore,
  current: StageDeliveryRecord,
  previous: AgentFlowAssetRef,
  candidate: AgentFlowAssetRef
): boolean {
  try {
    if (!current.humanDecided || current.stale || current.outputRefs.length !== 1 ||
        !same(current.outputRefs[0], candidate) || candidate.sourceNodeId !== current.nodeId ||
        !same(assets.publishedAgentPortVersion(file,current.nodeId,candidate.sourcePortId).ref,candidate))
      return false
    const revisions = new StageRevisionStore(db)
    const seen = new Set<string>()
    const seenVersions = new Set([candidate.versionId])
    let record = current
    // Each link consumes one retained history row; reject cycles, missing links,
    // duplicate rows, provisional decisions and synthetic/foreign version IDs.
    for (let depth=0; depth<Math.min(10,run.reworkHistory?.length??0); depth++) {
      const id = record.sourceRevisionId
      if (!id || seen.has(id) || !record.humanDecided || record.outputRefs.length!==1 ||
          record.definitionRevision!==`sha256:${run.scopeRevision}`) return false
      seen.add(id)
      const ticket = revisions.load(run.projectId,id)
      if (!ticket || ticket.phase!=='projected' || ticket.existingGate || !ticket.newRef ||
          ticket.input.identity.kind!=='run' || ticket.input.identity.runId!==run.taskId ||
          ticket.input.projectId!==run.projectId || ticket.input.coordinatorId!==run.nodeId ||
          ticket.input.nodeId!==current.nodeId || ticket.input.stageKey!==current.stageKey ||
          ticket.newTaskId!==record.taskId || ticket.input.baseVersionId!==ticket.oldRef.versionId ||
          !same(record.outputRefs,[ticket.newRef]) || !same(record.previousRefs,[ticket.oldRef]) ||
          ticket.newRef.sourceNodeId!==current.nodeId ||
          !ownsHistoricalRefreshSource(run,current.nodeId,ticket.oldRef.sourceNodeId)) return false
      const [old,next]=assets.resolveInputs(run.projectId,[ticket.oldRef,ticket.newRef])
      if (!same(old.ref,ticket.oldRef) || !same(next.ref,ticket.newRef) || old.digest!==ticket.baseDigest ||
          seenVersions.has(old.ref.versionId) ||
          (old.value.kind!==next.value.kind && !(old.value.kind==='markdown'&&next.value.kind==='text')) ||
          (next.value.kind!=='text'&&next.value.kind!=='json') ||
          next.ref.sourcePortId!==(next.value.kind==='text'?'out-text':'out-json')) return false
      const history=(run.reworkHistory??[]).filter(row=>row.taskId===ticket.oldTaskId &&
        row.nodeId===current.nodeId && row.stageKey===current.stageKey)
      if (history.length!==1) return false
      const prior=StageDeliveryRecordSchema.parse(history[0])
      if (!prior.stale || !prior.humanDecided || prior.definitionRevision!==record.definitionRevision ||
          !same(prior.outputRefs,[ticket.oldRef])) return false
      if (same(ticket.oldRef,previous)) return true
      seenVersions.add(old.ref.versionId)
      record=prior
    }
    return false
  } catch {
    return false
  }
}

/** Only persisted formal deliverables and the exact historical host input receipt are used.
 * No graph-layout guess, current canvas nodeResult alone, private discussion, or inferred V numbers.
 * The candidate list is discovery, not a validated execution plan or an entitlement to send.
 */
export function projectRefreshDiscovery(
  db: Database.Database,
  run: CoordinationRun,
  file: ProjectFile
): Projection {
  assertRefreshDiscoverySource(run, file)
  const graph = run.config.graph
  const empty: Projection = {
    selectiveRefreshNodeIds: [],
    staleStageBindings: []
  }
  if (
    !graph ||
    graph.inputProtocol !== 'scoped-v2' ||
    run.config.executionMode !== 'graph' ||
    !run.stageRefreshRequired?.length
  )
    return empty
  const assets = new FlowAssetStore(db, (id) => (id === file.meta.id ? file : null))
  if (!hasProjectedRefreshOrigin(db, run, file, assets)) return empty
  const business = flowBusinessGraph(graph)
  const records = (run.stageDeliveries ?? []).map((raw) => StageDeliveryRecordSchema.parse(raw))
  const verified = new Map<string, number | null>()
  const ordinal = (ref: AgentFlowAssetRef): number | null => {
    const key = canonicalFlowJson(ref)
    const cached = verified.get(key)
    if (cached !== undefined) return cached
    let value: number | null = null
    try {
      const version = assets.resolveInputs(run.projectId, [ref])[0]
      if (same(version.ref, ref) && Number.isSafeInteger(version.ordinal) && version.ordinal > 0) value = version.ordinal
    } catch {
      /* This version is not verified. */
    }
    verified.set(key, value)
    return value
  }
  const verify = (ref: AgentFlowAssetRef): boolean => ordinal(ref) !== null
  const captured = captureHistoricalRefreshInputs(run, run.stageRefreshRequired, assets, file)
  const preserved: HistoricalRefreshInputRefs[] = []
  // Exact non-body snapshots are captured inside admission before stale child routing bindings
  // are removed. These are not renderer-provided locators or grants.
  for (const raw of [
    ...(run.stageRefresh?.historicalInputRefs ?? []),
    ...(run.stageRefreshHistory ?? []).flatMap((row) => row.historicalInputRefs ?? [])
  ]) {
    const parsed = HistoricalRefreshInputRefsSchema.safeParse(raw)
    if (parsed.success) preserved.push(parsed.data)
  }
  const staleStageBindings: RefreshStaleBinding[] = []
  for (const nodeId of run.stageRefreshRequired) {
    if (!business.nodes.some((n) => n.nodeId === nodeId) || !run.scopeIds.includes(nodeId)) continue
    const matches = records.filter(
      (d) => d.nodeId === nodeId && d.stale && d.staleReason === 'upstream_revision'
    )
    if (matches.length !== 1) continue
    const record = matches[0]
    const children = run.children.filter((c) => c.nodeId === nodeId && c.taskId === record.taskId)
    const stillBound =
      children.length === 1 &&
      children[0].state === 'completed' &&
      same(children[0].outputs, record.outputRefs)
    const historical = preserved.filter(
      (row) =>
        row.nodeId === nodeId && row.stageKey === record.stageKey && row.taskId === record.taskId
    )
    const oldSelected =
      run.stageRefresh?.approvedNodeIds.includes(nodeId) &&
      run.stageRefresh.taskIds[nodeId] !== record.taskId
    if ((!stillBound && !oldSelected && !historical.length) || !record.outputRefs.every(verify))
      continue
    const snapshots = [
      ...captured.filter(
        (row) =>
          row.nodeId === nodeId && row.stageKey === record.stageKey && row.taskId === record.taskId
      ),
      ...historical
    ]
    const evidence =
      snapshots.length && snapshots.every((row) => same(row, snapshots[0])) ? snapshots[0] : null
    const inputs: RefreshStaleBinding['inputs'] = []
    for (const e of evidence?.refs ?? []) {
      // A professional stage may publish a fixed ref physically owned by its private tool.
      // The original hosted binding identifies the logical publishing stage.
      const previousOrdinal = ordinal(e.ref)
      if (previousOrdinal === null || !ownsHistoricalRefreshSource(run, e.sourceNodeId, e.ref.sourceNodeId))
        continue
      const current = records.filter(
        (d) => d.stageKey === e.sourceStageKey && d.nodeId === e.sourceNodeId && !d.stale
      )
      const currentChild =
        current.length === 1
          ? run.children.filter(
              (c) => c.nodeId === current[0].nodeId && c.taskId === current[0].taskId
            )
          : []
      const currentRefs =
        current.length === 1 &&
        current[0].definitionRevision === `sha256:${run.scopeRevision}` &&
        currentChild.length === 1 &&
        currentChild[0].state === 'completed' &&
        !currentChild[0].adoptionPending &&
        same(currentChild[0].outputs, current[0].outputRefs)
          ? current[0].outputRefs.filter(
              (r) =>
                verify(r) && (
                  (r.sourceNodeId === e.ref.sourceNodeId && r.sourcePortId === e.ref.sourcePortId) ||
                  (currentChild[0].humanDecided && followsProjectedAdoption(db,run,file,assets,current[0],e.ref,r))
                )
            )
          : []
      const currentOrdinal = currentRefs.length === 1 ? ordinal(currentRefs[0]) : null
      const previous = {
        sourceStageNodeId: e.sourceNodeId,
        sourceStageKey: e.sourceStageKey,
        previousOrdinal,
        sourceNodeId: e.ref.sourceNodeId,
        sourcePortId: e.ref.sourcePortId,
        previousVersionId: e.ref.versionId
      }
      const value = currentOrdinal === null
        ? previous
        : { ...previous, currentVersionId: currentRefs[0].versionId, currentOrdinal }
      if (!inputs.some((saved) => same(saved, value))) inputs.push(value)
    }
    staleStageBindings.push({
      nodeId,
      stageKey: record.stageKey,
      oldOutputRefs: record.outputRefs,
      inputs
    })
  }
  // Original D4 stale set is retained even while an existing operation is being reconciled.
  // Only idle, exact current projected-origin rows are new selectable candidates.
  return {
    selectiveRefreshNodeIds:
      run.stageRefresh || run.stageRevision ? [] : staleStageBindings.map((d) => d.nodeId),
    staleStageBindings
  }
}
