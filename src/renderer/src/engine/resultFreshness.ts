import type { Editor } from 'tldraw'
import { computeInputFingerprint, packetFingerprintSources } from '@shared/engine/input-fingerprint'
import type { FlowCommandGrant } from '@shared/agent-flow/commands'
import type { NodeCardShape } from '../canvas/NodeCardShape'
import { nodePageIndex } from '../canvas/node-page-index'
import { getNodeType } from '../nodes/registry'
import { projectNodeOutputs, type NodeValue } from '../nodes/nodeValues'
import type { ContractInputMap } from './contracts'
import { readNodeRunHistory, readNodeRunRecord, type NodeRunRecord } from './runRecord'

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
export function currentNodeFingerprint(editor: Editor, shape: NodeCardShape): string {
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
      source?.type === 'node-card' ? projectNodeOutputs(source)[sourcePortId] : undefined
    const packets = inputs.get(portId) ?? []
    packets.push({ source: { nodeId: startId, portId: sourcePortId }, value })
    inputs.set(portId, packets)
  }
  return fingerprintNodeInputs(shape, inputs)
}

export function successfulInputFingerprint(shape: NodeCardShape): string | undefined {
  const run = successfulRun(shape)
  return run?.effectiveInputPlanHash &&
    run.frozenInputTopologyHash &&
    Array.isArray(run.frozenInputEdgeIds)
    ? run.frozenInputTopologyHash
    : run?.inputFingerprint
}
