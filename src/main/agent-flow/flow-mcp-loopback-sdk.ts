import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { FLOW_MCP_TOOL_REF } from '../../shared/agent-flow/flow-mcp-tool'
import { ProfessionalIdSchema } from '../../shared/agent-flow/professional-contract'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { flowMcpDigest, rejectFlowMcp } from './flow-mcp-intent'
import type {
  FlowMcpApprovedRequest, FlowMcpReviewedAdapter, FlowMcpWireAdmission
} from './flow-mcp-host'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { newRequestId } from '../../shared/observability'
import { boundedMcpResponse } from '../pi-capabilities/mcp-http-boundary'

const ownedLoopbackAdapters = new WeakSet<FlowMcpReviewedAdapter>()
export function isLoopbackFlowMcpAdapter(adapter: FlowMcpReviewedAdapter): boolean {
  return ownedLoopbackAdapters.has(adapter)
}
const MAX_BODY_BYTES = 24 * 1024
const MAX_TIME = 30_000
const READ_ONLY_METHODS = new Set(['initialize', 'notifications/initialized', 'tools/list', 'ping'])
const bodySchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string(),
  params: z.unknown().optional()
}).strict()
const callParams = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()) }).strict()
const replySchema = z.object({ receiptId: ProfessionalIdSchema, result: z.json() }).strict()

export interface LoopbackMcpProfile extends Omit<FlowMcpReviewedAdapter, 'transport' | 'call' | 'preflight'> {
  readonly endpoint: string
  readonly connectionId: string
  readonly expectedToolHash: string
}
function loopback(raw: string): URL {
  let url: URL
  try { url = new URL(raw) } catch { return rejectFlowMcp('FLOW_MCP_RECEIVER_UNAVAILABLE') }
  // This module is intentionally not a production transport. No host names
  // (DNS), default ports, remote origins, stdio, redirects, cookies or secrets.
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || url.search || url.hash || raw !== url.href ||
      /[\\?#]/.test(raw)) return rejectFlowMcp('FLOW_MCP_RECEIVER_UNAVAILABLE')
  return url
}

/** Uses the production MCP SDK protocol with only the independently reserved
 * local synthetic service. No production registry imports this factory. */
export function createLoopbackFlowMcpAdapter(profile: LoopbackMcpProfile): FlowMcpReviewedAdapter {
  const address = loopback(profile.endpoint)
  const adapter: FlowMcpReviewedAdapter = Object.freeze({
    ...profile, transport: 'loopback-sdk-v1' as const,
    async call(request: FlowMcpApprovedRequest, signal: AbortSignal, admitAtWire?: FlowMcpWireAdmission): Promise<unknown> {
      if (!admitAtWire || request.endpoint !== address.href) return rejectFlowMcp('FLOW_MCP_DISPATCH_REFUSED')
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(MAX_TIME)])
      const options = { signal: bounded, timeout: MAX_TIME }
      const client = new Client({ name: FLOW_MCP_TOOL_REF.id, version: '1.0.0' }, { capabilities: {} })
      let writeOffered = false
      let guardError: unknown
      const transport = new StreamableHTTPClientTransport(address, {
        reconnectionOptions: { maxReconnectionDelay: 1000, initialReconnectionDelay: 1000,
          reconnectionDelayGrowFactor: 1, maxRetries: 0 },
        requestInit: { redirect: 'error' },
        fetch: async (input, init): Promise<Response> => {
          try {
            const url = input instanceof Request ? input.url : String(input)
            if (url !== address.href || bounded.aborted) return rejectFlowMcp('FLOW_MCP_DISPATCH_REFUSED')
            const headers = new Headers(init?.headers)
            if (headers.has('authorization') || headers.has('cookie')) return rejectFlowMcp('FLOW_MCP_DISPATCH_REFUSED')
            const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
            // Opaque Request streams are not the SDK's auditable serialization.
            if (input instanceof Request && input.body !== null) return rejectFlowMcp('FLOW_MCP_WIRE_BODY_INVALID')
            const wireSignal = init?.signal ? AbortSignal.any([bounded, init.signal]) : bounded
            if (method === 'POST') {
              if (typeof init?.body !== 'string' || Buffer.byteLength(init.body, 'utf8') > MAX_BODY_BYTES)
                return rejectFlowMcp('FLOW_MCP_WIRE_BODY_INVALID')
              let raw: unknown
              try { raw = JSON.parse(init.body) } catch { return rejectFlowMcp('FLOW_MCP_WIRE_BODY_INVALID') }
              const body = bodySchema.safeParse(raw)
              // We own this actual SDK path: reject ambiguous duplicate keys or a
              // serialization shape which differs from the SDK's plain JSON writer.
              if (!body.success || JSON.stringify(raw) !== init.body || !raw || typeof raw !== 'object' ||
                  Object.hasOwn(raw, '__proto__')) return rejectFlowMcp('FLOW_MCP_WIRE_BODY_INVALID')
              if (body.data.method === 'tools/call') {
                const params = callParams.safeParse(body.data.params)
                if (writeOffered || body.data.id === undefined || !params.success ||
                    canonicalFlowJson(body.data.params) !==
                      canonicalFlowJson({ name: request.toolName, arguments: request.arguments }))
                  return rejectFlowMcp('FLOW_MCP_WIRE_BODY_INVALID')
                if (wireSignal.aborted) return rejectFlowMcp('FLOW_MCP_CANCELLED')
                // Last synchronous hop after discovery and actual SDK serialization.
                // No application await occurs before calling the low-level sender.
                writeOffered = true
                admitAtWire()
              } else if (!READ_ONLY_METHODS.has(body.data.method)) return rejectFlowMcp('FLOW_MCP_WIRE_BODY_INVALID')
            } else if ((method !== 'GET' && method !== 'DELETE') || init?.body) {
              return rejectFlowMcp('FLOW_MCP_WIRE_BODY_INVALID')
            }
            return boundedMcpResponse(await fetch(address, {
              ...init, headers, credentials: 'omit', redirect: 'error', signal: wireSignal
            }))
          } catch (error) {
            guardError ??= error
            throw error
          }
        }
      })
      // One correlated transport request, not one event per SDK HTTP hop. The local
      // request ID carries no user identity. Never interpolate raw messages, tool
      // arguments, addresses, credentials, receipts or vendor errors into telemetry.
      const diagnostics = { requestId: newRequestId() }
      const startedAt = Date.now()
      let phase: 'discovery' | 'request' | 'receipt' = 'discovery'
      emitGatewayEvent('agent.flow_mcp.started', '本机 MCP 传输开始', diagnostics, {
        attributes: { phase }
      })
      try {
        await client.connect(transport, options)
        const listed = await client.request({ method: 'tools/list' }, ListToolsResultSchema, options)
        const found = listed.tools.filter((tool) => tool.name === request.toolName)
        if (listed.nextCursor || listed.tools.length > 64 || found.length !== 1 ||
            flowMcpDigest([profile.connectionId, address.href, null, found[0]]) !== profile.expectedToolHash)
          return rejectFlowMcp('FLOW_MCP_RECEIVER_CHANGED')
        phase = 'request'
        const result = await client.callTool({ name: request.toolName, arguments: request.arguments }, undefined, options)
        phase = 'receipt'
        if (result.isError || !writeOffered) return rejectFlowMcp('FLOW_MCP_EVIDENCE_INVALID')
        const reply = replySchema.safeParse(result.structuredContent)
        if (!reply.success) return rejectFlowMcp('FLOW_MCP_EVIDENCE_INVALID')
        emitGatewayEvent('agent.flow_mcp.completed', '本机 MCP 已收到结构化回复', diagnostics, {
          status: 'success', durationMs: Date.now() - startedAt, attributes: { phase }
        })
        return { businessActionId: request.businessActionId, requestDigest: request.requestDigest,
          recipientFingerprint: request.recipientFingerprint, ...reply.data }
      } catch (error) {
        // Failure after a possible send is still unknown to the ledger; it must not be retried.
        emitGatewayEvent('agent.flow_mcp.failed', '本机 MCP 未取得有效回复', diagnostics, {
          status: 'failed', durationMs: Date.now() - startedAt, attributes: { phase }
        })
        throw guardError ?? error
      } finally { await client.close().catch(() => undefined) }
    }
  })
  ownedLoopbackAdapters.add(adapter)
  return adapter
}
