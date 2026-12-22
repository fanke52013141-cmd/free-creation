import { GENERATED_NODE_CONTRACTS } from '../agent-access/generated/node-contracts.generated'
import type { CanvasNode, PortDecl } from '../types'
import type { FlowGraph, FlowNode } from './flow-graph'

// No node-schemas import here: catalog → graph → contract must be initialization-safe.
export const subtitleSchema = { id: 'voice.subtitle', version: 1 } as const
export type MediaNode = Pick<CanvasNode, 'type' | 'contractVersion' | 'params'>
type LocalFlowMediaType = 'asr-subtitle' | 'timeline'

export interface FlowLocalMediaTarget {
  inputs: string[]
  /** Primary port for old callers; commit must honor every port in outputs. */
  output: string
  outputs: Array<{ id: string; required: true }>
  ports: PortDecl[]
}

export function localMediaConfig(value: unknown): Record<string, unknown> | null {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value || '{}') : (value ?? {})
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function isFlowLocalMediaNode(type: string): type is LocalFlowMediaType {
  return type === 'asr-subtitle' || type === 'timeline'
}

const portsByType = new Map(
  GENERATED_NODE_CONTRACTS.filter((record) => isFlowLocalMediaNode(record.typeId)).map((record) => [
    `${record.typeId}@${record.contractVersion}`,
    [...record.ports.in, ...record.ports.out].map((port): PortDecl => ({
      id: port.id,
      dir: port.dir,
      type: port.type as PortDecl['type'],
      required: port.required,
      cardinality: port.cardinality,
      name: port.name ?? port.id,
      description: port.description ?? '',
      ...(port.schema === 'voice.subtitle@1' ? { schema: subtitleSchema } : {}),
      ...(port.schema === 'list.items@1' ? { schema: { id: 'list.items', version: 1 } } : {}),
      ...(record.typeId === 'asr-subtitle' && port.dir === 'in'
        ? { exclusiveGroup: 'source-media' }
        : {})
    }))
  ])
)

/** Agent Flow enables local ASR only. Existing manual cloud ASR is unaffected. */
export function flowLocalMediaTarget(node: MediaNode): FlowLocalMediaTarget | null {
  if (!isFlowLocalMediaNode(node.type)) return null
  const version = node.type === 'asr-subtitle' ? 1 : 3
  const config = localMediaConfig(node.params.config)
  if (
    node.contractVersion !== version ||
    !config ||
    (node.type === 'asr-subtitle' && config.backend !== undefined && config.backend !== 'local') ||
    (node.type === 'timeline' &&
      config.assembleMode !== undefined &&
      config.assembleMode !== 'manual' &&
      config.assembleMode !== 'auto')
  )
    return null
  const ports = portsByType.get(`${node.type}@${node.contractVersion}`)
  if (!ports) return null
  const output = node.type === 'asr-subtitle' ? 'out-subtitle' : 'out-video'
  return {
    // All physical ports below are compared to the saved carrier. Only individually
    // frozen grants, never a canvas list of media identifiers, may be bound in a Flow.
    inputs: ports.filter((port) => port.dir === 'in' && port.id !== 'in-items').map((port) => port.id),
    output,
    // Timeline's ordinary editor permits an empty card; a successful Flow command does not.
    outputs: ports
      .filter((port) => port.dir === 'out')
      .map((port) => ({ id: port.id, required: true })),
    ports: ports.map((port) => ({
      ...port,
      ...(port.schema ? { schema: { ...port.schema } } : {})
    }))
  }
}

/** Check the static input route too. Runtime independently checks the frozen media, IDs and hashes. */
export function localMediaGraphInputIssue(
  graph: FlowGraph,
  node: FlowNode,
  type: LocalFlowMediaType
): string | undefined {
  const incoming = graph.edges.filter((edge) => edge.to.nodeId === node.nodeId)
  // A hand-authored list of asset IDs is not a frozen media grant. Canvas supports this
  // shortcut, but Agent Flow must keep each immutable media source explicitly granted.
  if (type === 'timeline' && incoming.some((edge) => edge.to.portId === 'in-items'))
    return 'Scoped timeline needs individual frozen media grants, not a canvas clip list'
  const source = (id: string): boolean =>
    type === 'asr-subtitle'
      ? id === 'in-video' || id === 'in-audio'
      : id === 'in-video' || id === 'in-image'
  const required = incoming.filter((edge) => source(edge.to.portId))
  if (type === 'asr-subtitle' && required.length !== 1)
    return 'Local ASR requires exactly one audio or video source'
  if (type === 'timeline' && !required.length)
    return 'Timeline requires at least one video or image source'
  if (graph.inputProtocol !== 'scoped-v2') {
    if (node.inputs) return 'Local media requires fixed inputs, not legacy text selectors'
    return undefined
  }
  const receiver = node.toolOf ? graph.nodes.find((item) => item.nodeId === node.toolOf) : node
  const grants =
    receiver?.scopedInputs?.selectors.filter(
      (selector) => selector.consumer.kind === 'tool' && selector.consumer.nodeId === node.nodeId
    ) ?? []
  if (
    !grants.some(
      ({ consumer, required }) =>
        consumer.kind === 'tool' && required && source(consumer.targetPortId)
    )
  )
    return 'Scoped local media needs an explicit required source grant'
  if (
    grants.some(
      ({ path, consumer, as = 'native' }) =>
        path !== '' ||
        (as !== 'native' &&
          !(consumer.kind === 'tool' && consumer.targetPortId === 'in-subtitle' && as === 'json'))
    )
  )
    return 'Local media accepts whole source versions only'
  return undefined
}
