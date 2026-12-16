import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js'
import type { PiCapabilityScope } from '../../shared/pi-capabilities'
import { newSpanId, newTraceId } from '../../shared/observability'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { digest, fail, normalizeError, PiCapabilityError } from './errors'
import type { SavedServer, SavedTool } from './store'

const MAX_PACKET = 512 * 1024
const MAX_TIME = 30000
const BYTES = 8 * 1024 * 1024
const NAME = /^[A-Za-z0-9_.:-]{1,128}$/
export function endpointOf(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    fail('PI_ENDPOINT_INVALID')
  }
  if (
    url.username ||
    url.password ||
    /[?#\\]/.test(raw) ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  )
    fail('PI_ENDPOINT_INVALID')
  return url
}

/** Only standalone scripts selected by a native chooser. No command, argv or env from a project. */
export function localFile(path: string): { bytes: Buffer; hash: string } {
  try {
    const stat = lstatSync(path)
    if (
      !isAbsolute(path) ||
      !stat.isFile() ||
      stat.size > BYTES ||
      !['.js', '.cjs', '.mjs'].includes(extname(path))
    )
      fail('PI_LOCAL_INVALID')
    const bytes = readFileSync(path)
    if (!bytes.length || bytes.length > BYTES) fail('PI_LOCAL_INVALID')
    return { bytes, hash: 'sha256:' + createHash('sha256').update(bytes).digest('hex') }
  } catch {
    fail('PI_LOCAL_INVALID')
  }
}

function localTransport(server: SavedServer, directory: string): StdioClientTransport {
  const { bytes, hash } = localFile(server.endpoint)
  if (hash !== server.localHash) fail('PI_REVISION_MISMATCH')
  // Run the verified bytes, not a mutable path. Node permissions are guardrails,
  // not a malicious-code sandbox. A trusted local server can access the network.
  const file = join(directory, 'server' + extname(server.endpoint))
  writeFileSync(file, bytes, { mode: 0o400, flag: 'wx' })
  return new StdioClientTransport({
    command: process.execPath,
    args: ['--permission', '--no-addons', '--max-old-space-size=96', '--', file],
    cwd: directory,
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      PATH: '',
      SHELL: '',
      HOME: directory,
      USERPROFILE: directory,
      APPDATA: directory,
      LOCALAPPDATA: directory,
      TEMP: directory,
      LOGNAME: '',
      USER: '',
      USERNAME: ''
    },
    stderr: 'ignore',
    maxBufferSize: MAX_PACKET
  })
}

function httpTransport(
  server: SavedServer,
  token: string,
  signal: AbortSignal,
  check: () => void,
  scope: PiCapabilityScope
): StreamableHTTPClientTransport {
  const address = endpointOf(server.endpoint)
  return new StreamableHTTPClientTransport(address, {
    reconnectionOptions: {
      maxReconnectionDelay: 1000,
      initialReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
      maxRetries: 0
    },
    requestInit: { redirect: 'error' },
    fetch: async (input, init) => {
      const destination = input instanceof Request ? input.url : String(input)
      if (destination !== address.href) {
        emitGatewayEvent(
          'pi.capabilities.failed',
          '拒绝 MCP 地址变更',
          {
            projectId: scope.projectId,
            nodeId: scope.nodeId,
            traceId: newTraceId(),
            spanId: newSpanId()
          },
          { status: 'failed', attributes: { phase: 'mcp-address', code: 'PI_ENDPOINT_INVALID' } }
        )
        fail('PI_ENDPOINT_INVALID')
      }
      if (signal.aborted) fail('PI_CANCELLED')
      check()
      const headers = new Headers(init?.headers)
      if (token) headers.set('authorization', 'Bearer ' + token)
      const response = await fetch(address, {
        ...init,
        headers,
        credentials: 'omit',
        redirect: 'error',
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal
      })
      if (!response.body) return response
      let size = 0
      const stream = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            size += chunk.byteLength
            if (size > MAX_PACKET) throw new Error('MCP_PACKET_TOO_LARGE')
            controller.enqueue(chunk)
          }
        })
      )
      return new Response(stream, { status: response.status, headers: response.headers })
    }
  })
}

function containsSecret(value: string, token: string): boolean {
  return !!token && (value.includes(token) || value.includes(JSON.stringify(token).slice(1, -1)))
}

function inspectJson(value: unknown, schema = false, depth = 0): void {
  if (depth > 16) fail('PI_LIMIT')
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return
  if (typeof value !== 'object') fail('PI_INVALID_INPUT')
  for (const [key, child] of Object.entries(value)) {
    if (
      ['__proto__', 'constructor', 'prototype'].includes(key) ||
      (schema &&
        ['$ref', '$dynamicRef', '$recursiveRef', 'pattern', 'patternProperties'].includes(key))
    )
      fail('PI_INVALID_INPUT')
    inspectJson(child, schema, depth + 1)
  }
}
export function checkedArguments(
  schema: Record<string, unknown>,
  args: Record<string, unknown>
): Record<string, unknown> {
  try {
    inspectJson(args)
    const json = JSON.stringify(args)
    if (Buffer.byteLength(json) > 8192) fail('PI_LIMIT')
    const copy = JSON.parse(json) as Record<string, unknown>
    if (!new AjvJsonSchemaValidator().getValidator(schema)(copy).valid) fail('PI_INVALID_INPUT')
    return copy
  } catch (error) {
    throw normalizeError(error, 'PI_INVALID_INPUT')
  }
}

interface McpContext {
  scope: PiCapabilityScope
  server: SavedServer
  token: string
  signal: AbortSignal
  check: () => void
}

/** No roots, filesystem, sampling, elicitation, URL redirects, automatic tool retries, or other servers. */
export async function withMcp<T>(
  context: McpContext,
  operation: (
    tools: SavedTool[],
    call: (tool: SavedTool, args: Record<string, unknown>) => Promise<string>
  ) => Promise<T>
): Promise<T> {
  const { server, scope, token, check } = context
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(MAX_TIME)])
  const client = new Client({ name: 'free-creation-pi', version: '1.0.0' }, { capabilities: {} })
  let temporary: string | undefined
  let pending = false
  const stop = (): void => {
    void client.close().catch(() => undefined)
  }
  try {
    if (signal.aborted) fail('PI_CANCELLED')
    check()
    if (server.transport === 'stdio') temporary = mkdtempSync(join(tmpdir(), 'fc-mcp-'))
    const transport = temporary
      ? localTransport(server, temporary)
      : httpTransport(server, token, signal, check, scope)
    const options = { timeout: MAX_TIME, signal }
    signal.addEventListener('abort', stop, { once: true })
    await client.connect(transport, options)
    const tools: SavedTool[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      check()
      // Read descriptors without implicitly compiling arbitrary remote output schemas.
      const page = await client.request(
        { method: 'tools/list', params: cursor ? { cursor } : {} },
        ListToolsResultSchema,
        options
      )
      cursor = page.nextCursor
      if (++pages > 8 || tools.length + page.tools.length > 64) fail('PI_LIMIT')
      for (const tool of page.tools) {
        const json = JSON.stringify(tool)
        if (
          !NAME.test(tool.name) ||
          tools.some((item) => item.name === tool.name) ||
          containsSecret(json, token) ||
          Buffer.byteLength(json) > 16384
        )
          fail('PI_MCP_FAILED')
        inspectJson(tool.inputSchema, true)
        new AjvJsonSchemaValidator().getValidator(tool.inputSchema)
        tools.push({
          name: tool.name,
          description: (tool.description ?? tool.name).slice(0, 512),
          inputSchema: tool.inputSchema,
          contentHash: digest([server.serverId, server.endpoint, server.localHash ?? null, tool])
        })
      }
    } while (cursor)
    if (!tools.length) fail('PI_TEST_REQUIRED')
    check()
    return await operation(
      tools.sort((a, b) => a.name.localeCompare(b.name)),
      async (tool, args) => {
        check()
        pending = true
        const result = await client.callTool(
          { name: tool.name, arguments: args },
          undefined,
          options
        )
        check()
        if (result.isError || !Array.isArray(result.content)) fail('PI_MCP_RESULT_UNKNOWN')
        const content: string[] = []
        for (const entry of result.content)
          if (entry.type === 'text' && typeof entry.text === 'string') content.push(entry.text)
        if (result.structuredContent !== undefined)
          content.push(JSON.stringify(result.structuredContent))
        const text = content.join('\n')
        if (!text || Buffer.byteLength(text) > 32768 || containsSecret(text, token))
          fail('PI_MCP_RESULT_UNKNOWN')
        pending = false
        return text
      }
    )
  } catch (error) {
    if (pending) fail('PI_MCP_RESULT_UNKNOWN')
    if (error instanceof PiCapabilityError) throw error
    if (context.signal.aborted) fail('PI_CANCELLED')
    throw normalizeError(error, 'PI_MCP_FAILED')
  } finally {
    signal.removeEventListener('abort', stop)
    await client.close().catch(() => undefined)
    if (temporary) rmSync(temporary, { force: true, recursive: true, maxRetries: 2 })
  }
}
