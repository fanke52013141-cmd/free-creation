import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

/** Completely inert MCP protocol fixture, not a network-capable workflow tool. */
export const WitnessToolName = 'qa_p4b3_record_label'
export const StateReaderName = 'qa_p4b3_read_receipt'
export const WitnessSchema = {
  type: 'object',
  properties: { label: { type: 'string' } },
  required: ['label'],
  additionalProperties: false
} as const
export const WitnessTool = {
  name: WitnessToolName,
  description: 'Record only one synthetic test label in memory',
  inputSchema: WitnessSchema
} as const
export const FrozenTestResult = [{ id: 'qa-p4b3-only', title: 'Inert label recorded' }]

export interface WitnessRequest {
  readonly ordinal: number
  readonly method: string
  readonly path: string
  readonly initiator: string
  readonly body: string
  readonly params?: Record<string, unknown>
}

type WitnessFault = 'none' | 'disconnect-after-effect' | 'redirect-once' | 'invalid-result'
type ReceiptFactory = (event: WitnessRequest) => unknown
interface WitnessOpts {
  result?: ReceiptFactory
  reconciliation?: ReceiptFactory
  beforeEffect?: (event: WitnessRequest) => void
  beforeListing?: (event: WitnessRequest) => void | Promise<void>
}
const LIMIT = 32 * 1024

function recordJSON(res: ServerResponse, id: unknown, result: unknown) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
}
function errorJSON(res: ServerResponse, id: unknown, code: number) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: { code, message: 'QA witness denied this operation' }
    })
  )
}
async function envelope(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
    bytes += next.length
    if (bytes > LIMIT) throw new Error('Local QA request is oversized')
    chunks.push(next)
  }
  const body = Buffer.concat(chunks).toString('utf8')
  const payload: unknown = JSON.parse(body)
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    throw new Error('single JSON-RPC object required')
  return {
    body,
    frame: payload as { id?: unknown; method?: unknown; params?: Record<string, unknown> }
  }
}

export async function loopbackWitness(opts: WitnessOpts = {}) {
  const requests: WitnessRequest[] = []
  const effects: WitnessRequest[] = []
  const reconciles: WitnessRequest[] = []
  const forbiddenPaths: string[] = []
  const unexpectedTools: string[] = []
  let fault: WitnessFault = 'none'
  const server = createServer((req, res) => {
    void (async () => {
      const path = req.url ?? ''
      const from = req.socket.remoteAddress ?? ''
      if (path !== '/qa-mcp' || from !== '127.0.0.1') {
        forbiddenPaths.push(path)
        res.writeHead(404).end()
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end()
        return
      }
      let received: Awaited<ReturnType<typeof envelope>>
      try {
        received = await envelope(req)
      } catch {
        res.writeHead(400).end()
        return
      }
      const { body, frame } = received
      if (typeof frame.method !== 'string') {
        errorJSON(res, frame.id, -32600)
        return
      }
      const event: WitnessRequest = {
        ordinal: requests.length + 1,
        method: frame.method,
        path,
        initiator: from,
        body,
        params: frame.params
      }
      requests.push(event)
      if (frame.id === undefined) {
        res.writeHead(202).end()
        return
      }
      if (frame.method === 'initialize') {
        recordJSON(res, frame.id, {
          protocolVersion: frame.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'inert-local-witness', version: '1' }
        })
        return
      }
      if (frame.method === 'tools/list') {
        await opts.beforeListing?.(event)
        recordJSON(res, frame.id, { tools: [WitnessTool] })
        return
      }
      if (frame.method === 'tools/call') {
        const target = frame.params?.name
        if (target === StateReaderName && opts.reconciliation) {
          reconciles.push(event)
          recordJSON(res, frame.id, opts.reconciliation(event))
          return
        }
        if (target !== WitnessToolName) {
          unexpectedTools.push(String(target))
          errorJSON(res, frame.id, -32602)
          return
        }
        effects.push(event)
        opts.beforeEffect?.(event)
        if (fault === 'disconnect-after-effect') {
          res.destroy()
          return
        }
        if (fault === 'redirect-once') {
          res.writeHead(307, { location: '/qa-forbidden-redirect' }).end()
          return
        }
        const structured = opts.result?.(event) ?? {
          receiptId: 'qa-p4b3-ref',
          result: FrozenTestResult
        }
        recordJSON(
          res,
          frame.id,
          fault === 'invalid-result'
            ? { content: [{ type: 'text', text: 'invalid' }] }
            : {
                content: [{ type: 'text', text: JSON.stringify(structured) }],
                structuredContent: structured
              }
        )
        return
      }
      if (frame.method === 'ping') {
        recordJSON(res, frame.id, {})
        return
      }
      errorJSON(res, frame.id, -32601)
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Loopback port missing')
  const endpoint = 'http://127.0.0.1:' + address.port + '/qa-mcp'
  return {
    endpoint,
    requests,
    effects,
    reconciles,
    forbiddenPaths,
    unexpectedTools,
    changeFault(value: WitnessFault) {
      fault = value
    },
    async close() {
      if (!server.listening) return
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    }
  }
}
