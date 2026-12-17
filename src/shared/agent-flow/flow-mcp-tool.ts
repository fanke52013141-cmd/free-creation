import { z } from 'zod'
import type { FlowGraph, FlowNode } from './flow-graph'
import {
  ProfessionalHashSchema, ProfessionalIdSchema, ProfessionalSchemaRefSchema,
  professionalSchemaRegistered
} from './professional-contract'

/** Reserved, private graph capability. Never part of the default tool catalog. */
export const FLOW_MCP_TOOL_REF = { kind: 'node', id: 'flow-mcp-tool', version: '1' } as const
/** The private canvas carrier intentionally is not a public NodeTypeId. */
export function isPrivateFlowMcpCarrier(type: string | undefined): boolean {
  return type === FLOW_MCP_TOOL_REF.id
}
export const FLOW_MCP_RESULT_PORT = 'out-json'
export const MAX_FLOW_MCP_INPUTS = 12
export const MAX_FLOW_MCP_ARGUMENT_BYTES = 16_384
export const MAX_FLOW_MCP_TEXT_BYTES = 4_096

const reserved = new Set(['constructor', 'prototype', '__proto__'])
export const FlowMcpFieldKeySchema = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/)
  .refine((key) => !reserved.has(key))
export const FlowMcpInputFieldSchema = z.object({
  key: FlowMcpFieldKeySchema,
  kind: z.enum(['string', 'integer', 'boolean'])
}).strict()

/** Exact pins only: a template never contains credentials, routes, arguments or consent. */
export const FlowMcpToolSchema = z.object({
  protocol: z.literal('flow-mcp-tool-v1'),
  adapter: z.object({
    id: ProfessionalIdSchema, version: ProfessionalIdSchema, contractHash: ProfessionalHashSchema
  }).strict(),
  recipient: z.object({
    connectionId: ProfessionalIdSchema,
    toolName: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/),
    toolHash: ProfessionalHashSchema, recipientFingerprint: ProfessionalHashSchema
  }).strict(),
  // Every field is explicitly selected and required in v1: no ambient object,
  // dynamic argument map, file, constant bag, or provider-selected extra value.
  inputs: z.array(FlowMcpInputFieldSchema).min(1).max(MAX_FLOW_MCP_INPUTS),
  resultSchema: ProfessionalSchemaRefSchema.refine((ref) =>
    ref.id !== 'json.any' && professionalSchemaRegistered(ref))
}).strict().refine((tool) => new Set(tool.inputs.map(({ key }) => key)).size === tool.inputs.length,
  { path: ['inputs'], message: 'MCP input fields must be unique' })

export type FlowMcpTool = z.infer<typeof FlowMcpToolSchema>
export const FlowMcpCarrierConfigSchema = z.object({
  schemaVersion: z.literal(1), ownerNodeId: ProfessionalIdSchema, tool: FlowMcpToolSchema
}).strict()
export function flowMcpInputPort(key: string): string {
  return 'in-' + key
}
export function isReservedFlowMcpNode(node: FlowNode): boolean {
  return !!node.flowMcpTool || node.capabilityRef?.id === FLOW_MCP_TOOL_REF.id ||
    node.capability?.split('@', 1)[0] === FLOW_MCP_TOOL_REF.id
}

export function flowMcpCarrierIssue(node: FlowNode): string | undefined {
  if (!isReservedFlowMcpNode(node)) return
  if (
    node.kind !== 'capability' || node.participation !== 'autonomous' ||
    !node.toolOf || node.carrierNodeId || node.params !== undefined || node.professional || node.capability ||
    node.capabilityRef?.kind !== FLOW_MCP_TOOL_REF.kind ||
    node.capabilityRef?.id !== FLOW_MCP_TOOL_REF.id ||
    node.capabilityRef?.version !== FLOW_MCP_TOOL_REF.version ||
    !FlowMcpToolSchema.safeParse(node.flowMcpTool).success
  ) return 'MCP requires an exact flow-mcp-tool@1 declaration on a private autonomous carrier'
  return undefined
}

/** Stronger constraints in addition to general scoped graph/port validation. */
export function flowMcpGraphIssues(graph: FlowGraph): Array<{ nodeId: string; message: string }> {
  const issues: Array<{ nodeId: string; message: string }> = []
  for (const node of graph.nodes) {
    if (!isReservedFlowMcpNode(node)) continue
    const add = (message: string): void => { issues.push({ nodeId: node.nodeId, message }) }
    const invalid = flowMcpCarrierIssue(node)
    if (invalid) { add(invalid); continue }
    const owner = graph.nodes.find((candidate) => candidate.nodeId === node.toolOf)
    if (graph.inputProtocol !== 'scoped-v2' || owner?.kind !== 'agent' || !owner.professional ||
        !owner.scopedInputs || owner.toolOf ||
        owner.allowedNodeIds?.filter((id) => id === node.nodeId).length !== 1 ||
        graph.nodes.some((candidate) => candidate !== owner && candidate.allowedNodeIds?.includes(node.nodeId))) {
      add('MCP requires one scoped-v2 professional Agent owner and no other owner')
      continue
    }
    const ports = node.flowMcpTool!.inputs.map(({ key }) => flowMcpInputPort(key))
    const targetEdges = graph.edges.filter((edge) => edge.to.nodeId === node.nodeId)
    const selectors = owner.scopedInputs.selectors.filter(({ consumer }) =>
      consumer.kind === 'tool' && consumer.nodeId === node.nodeId)
    if (graph.entry === node.nodeId || graph.exits.includes(node.nodeId) ||
        graph.edges.some((edge) => edge.from.nodeId === node.nodeId)) {
      add('MCP cannot route the business graph or expose a public output edge')
    }
    if (targetEdges.length !== ports.length || selectors.length !== ports.length || ports.some((port) => {
      const edges = targetEdges.filter(({ to }) => to.portId === port)
      const grants = selectors.filter(({ consumer }) => consumer.kind === 'tool' && consumer.targetPortId === port)
      const edge = edges[0]
      const grant = grants[0]
      return edges.length !== 1 || grants.length !== 1 || !edge || !grant ||
        !grant.required || grant.as !== 'json' || !grant.path.length ||
        edge.from.nodeId !== grant.sourceStageKey || edge.from.portId !== grant.sourcePortId ||
        edge.otherwise || !!edge.condition?.length
    })) add('MCP requires one exact required JSON field selector and source edge per fixed argument')
    if (owner.scopedInputs.observations?.some((obs) =>
      obs.toolNodeId === node.nodeId && (obs.sourcePortId !== FLOW_MCP_RESULT_PORT || !obs.path.length)))
      add('MCP observations may consume only explicitly selected fields of its fixed result')
  }
  return issues
}
