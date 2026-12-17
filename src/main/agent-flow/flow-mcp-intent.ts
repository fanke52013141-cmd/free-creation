import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  MAX_FLOW_MCP_ARGUMENT_BYTES, MAX_FLOW_MCP_INPUTS, MAX_FLOW_MCP_TEXT_BYTES,
  FlowMcpFieldKeySchema, FlowMcpToolSchema, flowMcpInputPort
} from '../../shared/agent-flow/flow-mcp-tool'
import { ProfessionalHashSchema, ProfessionalIdSchema } from '../../shared/agent-flow/professional-contract'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'

const primitive = z.union([z.string().max(MAX_FLOW_MCP_TEXT_BYTES), z.number().int(), z.boolean()])
const fields = z.record(FlowMcpFieldKeySchema, primitive).refine((value) => {
  const count = Object.keys(value).length
  return count >= 1 && count <= MAX_FLOW_MCP_INPUTS
})
const projection = z.object({ targetPortId: ProfessionalIdSchema, value: primitive }).strict()
const prepareInput = z.object({
  projectId: ProfessionalIdSchema,
  // A durable business occurrence, never an Agent nonce, task, wait, run, event,
  // grant or tool-call ID. Slot names a stable business operation in that occurrence.
  occurrence: z.object({ anchor: ProfessionalHashSchema, slot: ProfessionalIdSchema }).strict(),
  tool: FlowMcpToolSchema,
  // The future native host obtains these from the exact saved owner's frozen
  // scoped plan. No generic parameter object can come from the model.
  projections: z.array(projection).min(1).max(MAX_FLOW_MCP_INPUTS),
  // Reviewed adapter code only, with verified service/account identity. Never a
  // graph override, unstable credential revision, or a provider-supplied alias.
  semantics: z.object({
    audience: ProfessionalHashSchema, family: ProfessionalIdSchema, effect: fields
  }).strict()
}).strict()
export type PrepareFlowMcpIntentInput = z.input<typeof prepareInput>
export type FlowMcpArguments = z.infer<typeof fields>
export const FlowMcpIntentIdentitySchema = z.object({
  projectId: ProfessionalIdSchema, occurrenceKey: ProfessionalHashSchema,
  effectKey: ProfessionalHashSchema, requestDigest: ProfessionalHashSchema
}).strict()
export type FlowMcpIntentIdentity = z.infer<typeof FlowMcpIntentIdentitySchema>

export function rejectFlowMcp(code: string): never {
  throw new AgentRuntimeError(code, 'flow-mcp-intent')
}
export function flowMcpDigest(value: unknown): string {
  return 'sha256:' + createHash('sha256').update(canonicalFlowJson(value)).digest('hex')
}
function measureFields(value: FlowMcpArguments): void {
  if (
    Object.values(value).some((field) =>
      typeof field === 'string' && Buffer.byteLength(field, 'utf8') > MAX_FLOW_MCP_TEXT_BYTES) ||
    Buffer.byteLength(canonicalFlowJson(value), 'utf8') > MAX_FLOW_MCP_ARGUMENT_BYTES
  ) rejectFlowMcp('FLOW_MCP_FIELDS_TOO_LARGE')
}

/** Reconstruct only the declared primitive fields before any native adapter reads them. */
export function projectFlowMcpArguments(tool: PrepareFlowMcpIntentInput['tool'],
  projections: PrepareFlowMcpIntentInput['projections']): FlowMcpArguments {
  const input = z.array(projection).min(1).max(MAX_FLOW_MCP_INPUTS).safeParse(projections)
  if (!input.success) return rejectFlowMcp('FLOW_MCP_FIELDS_INVALID')
  const byPort = new Map(input.data.map((item) => [item.targetPortId, item.value]))
  if (byPort.size !== input.data.length || byPort.size !== tool.inputs.length)
    return rejectFlowMcp('FLOW_MCP_FIELDS_INVALID')
  const args: FlowMcpArguments = {}
  for (const { key, kind } of tool.inputs) {
    const value = byPort.get(flowMcpInputPort(key))
    if (kind === 'integer' ? !Number.isSafeInteger(value) :
      kind === 'string' ? typeof value !== 'string' : typeof value !== 'boolean')
      return rejectFlowMcp('FLOW_MCP_FIELDS_INVALID')
    args[key] = value!
  }
  measureFields(args)
  return args
}

/** Main-only pure construction. No catalog fallback, argument expansion or dispatch. */
export function prepareFlowMcpIntent(raw: PrepareFlowMcpIntentInput): {
  identity: FlowMcpIntentIdentity
  arguments: FlowMcpArguments
} {
  const parsed = prepareInput.safeParse(raw)
  if (!parsed.success) return rejectFlowMcp('FLOW_MCP_INTENT_INVALID')
  const input = parsed.data
  const args = projectFlowMcpArguments(input.tool, input.projections)
  measureFields(input.semantics.effect)
  return {
    arguments: args,
    identity: {
      projectId: input.projectId,
      occurrenceKey: flowMcpDigest(['mcp-occurrence-v1', input.projectId, input.occurrence]),
      effectKey: flowMcpDigest(['mcp-effect-v1', input.semantics.audience, input.semantics.family, input.semantics.effect]),
      requestDigest: flowMcpDigest(['mcp-request-v1', input.tool, args])
    }
  }
}
