import { canonicalFlowJson } from '@shared/agent-flow/semantic-revision'
import { checksPublishedInputFingerprint, type visibleOutputs } from '@shared/engine/output-visibility'
import type { Editor, TLShapeId } from 'tldraw'
import { hasFixedFlowAssetMarker } from '@shared/engine/output-visibility'
import { previewFixedVersion,sameFixedBinding,verifyFixedVersion,type VersionProofs } from './fixed-version-proof'
import {nodeLifetime} from './node-lifetime'
import { computeInputFingerprint, packetFingerprintSources } from '@shared/engine/input-fingerprint'
import type { FlowCommandGrant } from '@shared/agent-flow/commands'
import type { NodeCardShape } from '../canvas/NodeCardShape'
import { nodePageIndex } from '../canvas/node-page-index'
import { getNodeType } from '../nodes/registry'
import { projectNodeVisibility, type NodeValue } from '../nodes/nodeValues'
import type { ContractInputMap } from './contracts'
import { readNodeRunHistory, readNodeRunRecord, snapshotRunValue, type NodeRunRecord } from './runRecord'

type FingerprintInputs = ReadonlyMap<
  string,
  readonly { source: { nodeId: string; portId: string }; value: NodeValue | undefined }[]
>

export function fingerprintNodeInputs(
  shape: NodeCardShape,
  inputs: FingerprintInputs | ContractInputMap
): string {
  return computeInputFingerprint({
    contractVersion: getNodeType(shape.props.nodeType)?.contractVersion ?? 0,
    config: shape.props.config,
    text: shape.props.text,
    sources: packetFingerprintSources(inputs)
  })
}

type FrozenEdge = { nodeId: string; sourcePortId: string; portId: string }

/** A frozen result is tied to its receiver, selected edges and immutable versions, not draft
 * canvas values. Do not read the full upstream bodies to compare against a field projection. */
function topologyFingerprint(
  shape: NodeCardShape,
  edgeIds: readonly string[],
  edges: ReadonlyMap<string, FrozenEdge>
): string {
  return computeInputFingerprint({
    contractVersion: getNodeType(shape.props.nodeType)?.contractVersion ?? 0,
    config: shape.props.config,
    text: shape.props.text,
    sources: edgeIds.map((id) => ({
      ...(edges.get(id) ?? { nodeId: '', sourcePortId: '', portId: '' }),
      value: id
    }))
  })
}

export function scopedCommandTopology(
  shape: NodeCardShape,
  grant: FlowCommandGrant
): { frozenInputEdgeIds: string[]; frozenInputTopologyHash: string } {
  const edges = new Map<string, FrozenEdge>()
  for (const input of grant.inputs) {
    for (const [i, version] of input.versions.entries()) {
      const source = input.sources?.[i]
      if (!('projection' in version) || !source) throw new Error('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
      edges.set(version.projection.edgeId, {
        nodeId: source.nodeId,
        sourcePortId: source.portId,
        portId: input.targetPortId
      })
    }
  }
  const frozenInputEdgeIds = [...edges.keys()]
  return {
    frozenInputEdgeIds,
    frozenInputTopologyHash: topologyFingerprint(shape, frozenInputEdgeIds, edges)
  }
}

function successfulRun(shape: NodeCardShape): NodeRunRecord | undefined {
  const current = readNodeRunRecord(shape.meta.nodeRun)
  return current?.status === 'success'
    ? current
    : readNodeRunHistory(shape.meta.nodeRunHistory).find((run) => run.status === 'success')
}

/** Uses the same saved arrow order as deriveGraph; missing outputs remain detectable. */
type ReadScope={pins?:VersionProofs;projectId?:string;visiting:Set<string>;cache:Map<string,ReturnType<typeof visibleOutputs>>}
export function outputReadScope(projectId?:string): ReadScope {return {projectId,visiting:new Set(),cache:new Map()}}
// The synchronous preview may wait for a tracked read. Admission must independently
// resolve the complete *relevant* dependency chain and cannot reuse that UI cache.
export function prepareTaskRead(editor:Editor,projectId:string,nodeIds:readonly string[]): {scope:ReadScope; wait?:Promise<void>} {
  const pins:VersionProofs=new Map(),scope:ReadScope={...outputReadScope(projectId),pins}
  const seen=new Set<string>(),pending:Promise<void>[]=[]
  const visit=(id:string):void=>{
    if(seen.has(id))return
    seen.add(id)
    const shape=editor.getShape<NodeCardShape>(id as TLShapeId)
    if(!shape || shape.type!=='node-card')return
    if(hasFixedFlowAssetMarker(shape.meta)){
      const live=nodeLifetime(editor,id)
      pending.push(verifyFixedVersion(projectId,shape).then(proof=>{if(live())pins.set(id,proof)}))
      return
    }
    const run=readNodeRunRecord(shape.meta.nodeRun)
    if(!checksPublishedInputFingerprint(shape.props.nodeType) || run?.status!=='success' ||
      !run.inputFingerprint || (run.effectiveInputPlanHash && run.frozenInputTopologyHash &&
        Array.isArray(run.frozenInputEdgeIds)))return
    for(const edge of nodePageIndex(editor).orderedIncomingByNode.get(shape.id)??[])if(edge.startId)visit(edge.startId)
  }
  nodeIds.forEach(visit)
  return {scope,...(pending.length?{wait:Promise.all(pending).then(()=>undefined)}:{})}
}
export function currentNodeFingerprint(editor: Editor, shape: NodeCardShape, scope=outputReadScope()): string {
  const frozen = successfulRun(shape)
  if (
    frozen?.effectiveInputPlanHash &&
    frozen.frozenInputTopologyHash &&
    Array.isArray(frozen.frozenInputEdgeIds)
  ) {
    const edges = new Map<string, FrozenEdge>()
    for (const edge of nodePageIndex(editor).orderedIncomingByNode.get(shape.id) ?? []) {
      if (edge.startId && edge.fromPort && edge.toPort)
        edges.set(edge.arrowId, {
          nodeId: edge.startId,
          sourcePortId: edge.fromPort,
          portId: edge.toPort
        })
    }
    return topologyFingerprint(shape, frozen.frozenInputEdgeIds, edges)
  }
  return fingerprintNodeInputs(shape, currentFingerprintInputs(editor, shape, scope))
}

function currentFingerprintInputs(editor:Editor,shape:NodeCardShape,scope:ReadScope): FingerprintInputs {
  const inputs = new Map<
    string,
    Array<{ source: { nodeId: string; portId: string }; value: NodeValue | undefined }>
  >()
  const seen = new Set<string>()
  // 与执行时的输入包完全同序：显式 connectOrder 优先，再以图层顺序兜底。
  for (const edge of nodePageIndex(editor).orderedIncomingByNode.get(shape.id) ?? []) {
    const { startId, fromPort: sourcePortId, toPort: portId } = edge
    if (!startId || !sourcePortId || !portId) continue
    const key = JSON.stringify([startId, sourcePortId, portId])
    if (seen.has(key)) continue
    seen.add(key)
    const source = editor.getShape<NodeCardShape>(startId)
    const value =
      source?.type === 'node-card' ? currentCanvasOutputs(editor,source,scope)[sourcePortId] : undefined
    const packets = inputs.get(portId) ?? []
    packets.push({ source: { nodeId: startId, portId: sourcePortId }, value })
    inputs.set(portId, packets)
  }
  return inputs
}


/** Reconstruct the prior fingerprint from the current *actual* packet values, but
 * in the saved isolated editor's source-ID namespace. Only then can an immutable
 * checkpoint be relocated to a newly constructed editor. The caller must establish
 * ownership and equality of the durable checkpoint after claiming the same run. */
export function relocatedCompositeInputFingerprint(
  editor: Editor, shape: NodeCardShape, record: NodeRunRecord, scope: ReadScope
): string | null {
  if (record.status !== 'success' || !record.inputFingerprint || !record.inputValues ||
      record.effectiveInputPlanHash || record.frozenInputTopologyHash || record.frozenInputEdgeIds) return null
  const live = currentFingerprintInputs(editor, shape, scope)
  const previous = new Map<string, Array<{ source: {nodeId:string;portId:string}; value:NodeValue }>>()
  const oldToNew = new Map<string,string>()
  const newToOld = new Map<string,string>()
  if (live.size !== Object.keys(record.inputs).length || live.size !== Object.keys(record.inputValues).length) return null
  for (const [portId, packets] of live) {
    if (!Object.hasOwn(record.inputs,portId) || !Object.hasOwn(record.inputValues,portId)) return null
    const sources = record.inputs[portId]
    const values = record.inputValues[portId]
    if (!Array.isArray(sources) || !Array.isArray(values) || sources.length !== packets.length ||
      values.length !== packets.length) return null
    const reconstructed: Array<{ source: {nodeId:string;portId:string}; value:NodeValue }> = []
    for (const [index, packet] of packets.entries()) {
      const original = sources[index]
      const value = packet.value
      if (!original || typeof original.nodeId !== 'string' || !original.nodeId ||
        original.portId !== packet.source.portId || !value || values[index]===undefined ||
        canonicalFlowJson(snapshotRunValue(value)) !== canonicalFlowJson(values[index]) ||
        (oldToNew.has(original.nodeId) && oldToNew.get(original.nodeId)!==packet.source.nodeId) ||
        (newToOld.has(packet.source.nodeId) && newToOld.get(packet.source.nodeId)!==original.nodeId)) return null
      oldToNew.set(original.nodeId,packet.source.nodeId)
      newToOld.set(packet.source.nodeId,original.nodeId)
      reconstructed.push({source:{nodeId:original.nodeId,portId:original.portId},value})
    }
    previous.set(portId,reconstructed)
  }
  if (fingerprintNodeInputs(shape,previous) !== record.inputFingerprint) return null
  return fingerprintNodeInputs(shape,live)
}

export function successfulInputFingerprint(shape: NodeCardShape): string | undefined {
  const run = successfulRun(shape)
  return run?.effectiveInputPlanHash &&
    run.frozenInputTopologyHash &&
    Array.isArray(run.frozenInputEdgeIds)
    ? run.frozenInputTopologyHash
    : run?.inputFingerprint
}

export function canvasVisibility(editor:Editor,shape:NodeCardShape,scope=outputReadScope()): ReturnType<typeof visibleOutputs> {
  const prior=scope.cache.get(shape.id)
  if(prior)return prior
  if(scope.visiting.has(shape.id))return {kind:'blocked',outputs:{}}
  scope.visiting.add(shape.id)
  try {
    const expected=checksPublishedInputFingerprint(shape.props.nodeType) && readNodeRunRecord(shape.meta.nodeRun)?.status==='success' ? successfulInputFingerprint(shape):undefined
    let v=projectNodeVisibility(shape,{projectId:scope.projectId,stale:!!expected && currentNodeFingerprint(editor,shape,scope)!==expected})
    if(v.kind==='pinned' && hasFixedFlowAssetMarker(shape.meta) &&
      !(scope.pins ? sameFixedBinding(shape,scope.pins.get(shape.id)) : previewFixedVersion(editor,scope.projectId,shape)))
      v={kind:'blocked',outputs:{}}
    scope.cache.set(shape.id,v)
    return v
  } finally {scope.visiting.delete(shape.id)}
}
export function currentCanvasOutputs(editor:Editor,shape:NodeCardShape,scope=outputReadScope()): ReturnType<typeof visibleOutputs>['outputs'] {
  return canvasVisibility(editor,shape,scope).outputs
}
