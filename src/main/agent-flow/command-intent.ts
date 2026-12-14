import { createHash } from 'node:crypto'
import type { ProjectFile } from '../../shared/types'
import {
  canonicalFlowJson,
  semanticProjectPayload
} from '../../shared/agent-flow/semantic-revision'
import { NodeExecuteCommandSchema, type NodeExecuteCommand } from '../../shared/agent-flow/commands'

const fingerprint = (value: unknown): string =>
  `sha256:${createHash('sha256').update(canonicalFlowJson(value)).digest('hex')}`

export const projectSemanticRevision = (project: ProjectFile): string =>
  fingerprint(semanticProjectPayload(project))

/**
 * This never grants authority. Only a post-execution receipt may ignore a caption
 * on an isolated text card outside the agent scope. All wiring (including order),
 * node content, asset versions, permissions and target configuration stay signed.
 */
export function commandSettlementRevision(
  project: ProjectFile,
  command: NodeExecuteCommand
): string {
  const payload = semanticProjectPayload(project) as {
    nodes: Array<{ id: string; type: string; title?: unknown; config?: string }>
  }
  const agent = payload.nodes.find((node) => node.id === command.agentNodeId)
  let scope: unknown
  try {
    scope = JSON.parse(agent?.config ?? '{}').allowedNodeIds
  } catch {
    return fingerprint(payload)
  }
  if (!Array.isArray(scope)) return fingerprint(payload)
  const fixed = new Set([
    command.agentNodeId,
    command.targetNodeId,
    ...scope,
    ...command.inputs.flatMap((input) => input.assets.map((ref) => ref.sourceNodeId)),
    ...project.edges.flatMap((edge) => [edge.from.nodeId, edge.to.nodeId])
  ])
  for (const node of payload.nodes) {
    if (node.type === 'text' && !fixed.has(node.id)) delete node.title
  }
  return fingerprint(payload)
}

/** Goal and authorized material edits require explicit revision; scope/edges stay fixed. */
export function collaborationScopeRevision(project: ProjectFile, agentNodeId: string): string {
  const inputs = project.edges.filter((edge) => edge.to.nodeId === agentNodeId)
  const shape = (project.tldrawSnapshot as { store: Record<string, { props: { config: string } }> })
    .store[agentNodeId]
  const targets: string[] = JSON.parse(shape.props.config).allowedNodeIds
  const sources = new Set(
    [...inputs, ...project.edges.filter((edge) => targets.includes(edge.to.nodeId))].map(
      (edge) => edge.from.nodeId
    )
  )
  const payload = semanticProjectPayload(project) as {
    nodes: Array<Record<string, unknown> & { id: string; type: string }>
  }
  for (const node of payload.nodes) {
    if (
      node.id === agentNodeId ||
      (sources.has(node.id) && ['text', 'json', 'processor'].includes(node.type))
    ) {
      node.text = ''
      node.content = { kind: 'empty' }
      if (sources.has(node.id)) {
        delete node.pinnedOutput
        delete node.flowAssetRef
      }
    }
  }
  return fingerprint(payload)
}

/** Receipt identity is separate from diagnostics; a retry may use a fresh trace/span. */
export function nodeCommandIntentSignature(raw: NodeExecuteCommand): string {
  const command = NodeExecuteCommandSchema.parse(raw)
  const { traceId: _traceId, spanId: _spanId, ...intent } = command
  void _traceId
  void _spanId
  return fingerprint({
    ...intent,
    // Port map order is irrelevant; asset order within each port remains significant.
    inputs: [...command.inputs].sort((a, b) => a.targetPortId.localeCompare(b.targetPortId))
  })
}
