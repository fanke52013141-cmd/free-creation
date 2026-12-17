import type Database from 'better-sqlite3'
import { z } from 'zod'
import { FLOW_MCP_TOOL_REF, type FlowMcpTool } from '../../shared/agent-flow/flow-mcp-tool'
import { ProfessionalHashSchema } from '../../shared/agent-flow/professional-contract'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { flowMcpDigest, rejectFlowMcp } from './flow-mcp-intent'

const schemaKinds = z.enum(['string', 'integer', 'boolean'])
const recordedTool = z.object({
  name: z.string(), description: z.string().max(512), contentHash: ProfessionalHashSchema,
  inputSchema: z.object({
    type: z.literal('object'),
    properties: z.record(z.string(), z.object({ type: schemaKinds, title: z.string().max(120).optional(),
      description: z.string().max(512).optional() }).strict()),
    required: z.array(z.string()).min(1).max(12),
    additionalProperties: z.literal(false)
  }).strict()
}).strict()

export interface FlowMcpToolMetadata {
  readonly connectionId: string
  readonly endpoint: string
  readonly transport: 'http'
  readonly revision: string
  readonly toolName: string
  readonly toolHash: string
  readonly schemaHash: string
}

interface ServerRow {
  endpoint: string
  transport: string
  enabled: number
  tools_json: string
  flow_mcp_revision: string
}

function endpoint(raw: string): string {
  if (raw.length > 2_048) return rejectFlowMcp('FLOW_MCP_RECEIVER_UNAVAILABLE')
  let url: URL
  try { url = new URL(raw) } catch { return rejectFlowMcp('FLOW_MCP_RECEIVER_UNAVAILABLE') }
  if (url.username || url.password || /[?#\\]/.test(raw) ||
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))))
    return rejectFlowMcp('FLOW_MCP_RECEIVER_UNAVAILABLE')
  return url.href
}

/** Device-local catalog, read only. Never SELECT secret, grant rows or runtime scopes. */
export function readFlowMcpToolMetadata(db: Database.Database, projectId: string, tool: FlowMcpTool): FlowMcpToolMetadata {
  const row = db.prepare(`SELECT endpoint,transport,enabled,tools_json,flow_mcp_revision
    FROM pi_servers WHERE project_id=? AND server_id=?`)
    .get(projectId, tool.recipient.connectionId) as ServerRow | undefined
  if (!row || row.enabled !== 1 || row.transport !== 'http' ||
      !/^[a-f0-9]{32}$/.test(row.flow_mcp_revision) || Buffer.byteLength(row.tools_json, 'utf8') > 1_048_576)
    return rejectFlowMcp('FLOW_MCP_RECEIVER_UNAVAILABLE')
  const address = endpoint(row.endpoint)
  let candidates: unknown
  try { candidates = JSON.parse(row.tools_json) } catch { return rejectFlowMcp('FLOW_MCP_RECEIVER_UNAVAILABLE') }
  if (!Array.isArray(candidates) || candidates.length > 64) return rejectFlowMcp('FLOW_MCP_RECEIVER_UNAVAILABLE')
  const matching = candidates.filter((item) =>
    item && typeof item === 'object' && Object.hasOwn(item, 'name') && item.name === tool.recipient.toolName)
  const parsed = recordedTool.safeParse(matching.length === 1 ? matching[0] : undefined)
  if (!parsed.success || parsed.data.contentHash !== tool.recipient.toolHash)
    return rejectFlowMcp('FLOW_MCP_RECEIVER_CHANGED')
  const schema = parsed.data.inputSchema
  const expected = tool.inputs.map(({ key }) => key).sort()
  if (canonicalFlowJson(Object.keys(schema.properties).sort()) !== canonicalFlowJson(expected) ||
      canonicalFlowJson([...schema.required].sort()) !== canonicalFlowJson(expected) ||
      tool.inputs.some(({ key, kind }) => schema.properties[key]?.type !== kind))
    return rejectFlowMcp('FLOW_MCP_RECEIVER_CHANGED')
  return Object.freeze({
    connectionId: tool.recipient.connectionId, endpoint: address, transport: 'http',
    revision: row.flow_mcp_revision, toolName: parsed.data.name, toolHash: parsed.data.contentHash,
    schemaHash: flowMcpDigest(['reviewed-tool-input-v1', schema])
  })
}

/** Exact current recipient for authority, distinct from stable audience for effect deduplication. */
export function flowMcpRecipientFingerprint(metadata: FlowMcpToolMetadata, audience: string): string {
  if (!ProfessionalHashSchema.safeParse(audience).success) return rejectFlowMcp('FLOW_MCP_RECEIVER_UNAVAILABLE')
  return flowMcpDigest([FLOW_MCP_TOOL_REF, metadata, audience])
}
