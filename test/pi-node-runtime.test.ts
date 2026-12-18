import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatStartInput, GatewayEvent } from '../src/shared/contracts'
import { startChat, cancelChat } from '../src/main/gateway/chat'
import { registerPiBroker, type PiRunScope } from '../src/main/pi-capabilities/runtime'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { parseSkillUpload } from '../src/shared/skill-agent'
import { generateImageToAsset } from '../src/main/gateway/image'
import { waitForChat } from '../src/shared/engine/helpers'
import type { GatewayClient } from '../src/shared/engine/gateway-client'
import type { NodeAgentRequest } from '../src/shared/engine/skill-agent'

const provider = vi.hoisted(() => ({
  id: 'fixture',
  name: 'fixture',
  specId: 'toapis',
  apiKey: 'local-fixture-only',
  baseURL: '',
  models: [{ id: 'gpt-image-2-vip', modality: 'image', operations: ['image.generate'] }]
}))
vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))
vi.mock('../src/main/gateway/providers.repo', () => ({ getProvider: async () => provider }))
vi.mock('../src/main/gateway/image', () => ({ generateImageToAsset: vi.fn() }))
vi.mock('../src/main/gateway/generation-timing', () => ({ recordChatImageTiming: vi.fn() }))

type RequestBody = {
  messages: { role: string; content: unknown }[]
  tools?: { function: { name: string } }[]
}
function toolCall(name: string, input: object, id = 'tool-1', index = 0) {
  return { id, index, type: 'function', function: { name, arguments: JSON.stringify(input) } }
}
function sse(delta: object, finish = 'stop'): string {
  return (
    [delta, {}]
      .map(
        (item, index) =>
          'data: ' +
          JSON.stringify({
            id: 'completion',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'model',
            choices: [{ index: 0, delta: item, finish_reason: index ? finish : null }]
          }) +
          '\n\n'
      )
      .join('') + 'data: [DONE]\n\n'
  )
}
const requests: RequestBody[] = []
const events: GatewayEvent[] = []
const diagnostics: unknown[] = []
const queue: Array<{ body: string; status: number }> = []
const listeners = new Set<(event: GatewayEvent) => void>()
const gateway = {
  chatStart: async (input: ChatStartInput) => ({
    ok: true,
    data: {
      taskId: startChat((event) => {
        events.push(event)
        for (const listen of listeners) listen(event)
      }, input)
    }
  }),
  chatCancel: async (taskId: string) => ({ ok: true, data: cancelChat(taskId) }),
  onEvent: (listener: (event: GatewayEvent) => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
} as unknown as GatewayClient
const server = createServer((req, res) => {
  let data = ''
  req.setEncoding('utf8')
  req.on('data', (chunk) => {
    data += chunk
  })
  req.on('end', () => {
    requests.push(JSON.parse(data))
    const item = queue.shift() ?? { body: 'unplanned request', status: 500 }
    res.writeHead(item.status, {
      'content-type': item.status === 200 ? 'text/event-stream' : 'text/plain'
    })
    res.end(item.body)
  })
})
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  provider.baseURL = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
})
afterAll(
  async () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
)
beforeEach(() => {
  requests.length = events.length = diagnostics.length = queue.length = 0
  vi.clearAllMocks()
  setGatewayEventSink({
    emit(event) {
      if (event) diagnostics.push(event)
    }
  })
  registerPiBroker({
    openNodeTools: async () => {
      throw new Error('no grant')
    }
  })
})
afterEach(() => {
  setGatewayEventSink(null)
  expect(listeners.size).toBe(0)
})
const skill = parseSkillUpload('整理.md', '整理输入材料并核对结果。')
const agent = {
  skills: [
    { ...skill, resources: { 'guide.md': 'PRIVATE-RESOURCE', 'secret.md': 'OTHER-RESOURCE' } }
  ],
  maxSteps: 4
}
const chat: NodeAgentRequest = { kind: 'chat', nodeId: 'chat-node', sessionId: 'session-A', agent }
const processing: NodeAgentRequest = {
  kind: 'ai-process',
  nodeId: 'process-node',
  mode: 'json',
  jsonSchema: { id: 'json.any', version: 1 },
  agent
}
const binding = {
  skills: [],
  tools: [{ serverId: 'fixture', name: 'lookup', contentHash: 'sha256:' + '1'.repeat(64) }]
}
function request(policy: NodeAgentRequest = chat): ChatStartInput {
  return {
    projectId: 'project',
    providerId: 'fixture',
    modelId: 'model',
    messages: [{ role: 'user', content: 'PRIVATE-INPUT' }],
    nodeAgent: policy
  }
}
function answer(text: string): void {
  queue.push({ body: sse({ content: text }), status: 200 })
}
function tools(...calls: ReturnType<typeof toolCall>[]): void {
  queue.push({
    body: sse({ content: 'provisional', tool_calls: calls }, 'tool_calls'),
    status: 200
  })
}
function run(input = request()): Promise<string> {
  return waitForChat(gateway, input, { cancelled: false })
}
function broker(
  execute: (args: Record<string, unknown>, signal: AbortSignal) => Promise<string>,
  assertActive = (): void => {}
) {
  const close = vi.fn(async () => {})
  const openNodeTools = vi.fn(async (_scope: PiRunScope) => ({
    instructions: 'HOST-CORE',
    close,
    assertActive,
    tools: [
      {
        name: 'mcp_fixture_lookup',
        description: 'look up a single item',
        inputSchema: {
          type: 'object',
          properties: { key: { type: 'string' } },
          required: ['key'],
          additionalProperties: false
        },
        execute
      }
    ]
  }))
  registerPiBroker({ openNodeTools })
  return { close, openNodeTools }
}

describe('Pi 1.10 + application gateway + loopback OpenAI-compatible transport', () => {
  it('disables DeepSeek Flash thinking for AI processing while preserving chat behavior', async () => {
    const modelId = 'deepseek-v4.1-flash-1214'
    answer('{"ok":true}')
    expect(await run({ ...request(processing), modelId })).toBe('{"ok":true}')
    expect(requests[0]).toMatchObject({ thinking: { type: 'disabled' } })

    answer('reply')
    expect(await run({ ...request(chat), modelId })).toBe('reply')
    expect(requests[1]).not.toHaveProperty('thinking')
  })
  it('reads one bound resource on demand, does not log content or retain a tool preamble in the answer', async () => {
    tools(toolCall('read_resource', { skillId: skill.id, name: 'guide.md' }))
    answer('PRIVATE-OUTPUT')
    expect(await run()).toBe('PRIVATE-OUTPUT')
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[0])).not.toContain('PRIVATE-RESOURCE')
    expect(JSON.stringify(requests[1].messages.at(-1))).toContain('PRIVATE-RESOURCE')
    expect(JSON.stringify(requests)).not.toContain('OTHER-RESOURCE')
    expect(JSON.stringify(diagnostics)).not.toMatch(/PRIVATE|local-fixture-only/)
    const attempts = diagnostics.filter((event) =>
      JSON.stringify(event).includes('model.request.attempt_started')
    )
    expect(attempts).toHaveLength(2)
    expect(attempts[1]).toMatchObject({
      attempt: 2,
      attributes: { toolCallCount: 1, requestBytes: expect.any(Number) }
    })
    expect(events.filter((e) => e.kind === 'chat-tool').map((e) => e.status)).toEqual([
      'running',
      'done'
    ])
    expect(JSON.stringify(events)).not.toContain('PRIVATE-RESOURCE')
  })
  it('rejects inherited resource names without exposing prototypes', async () => {
    tools(toolCall('read_resource', { skillId: skill.id, name: 'toString' }))
    answer('done')
    expect(await run()).toBe('done')
    expect(JSON.stringify(requests[1].messages.at(-1))).toContain('资源不存在')
    expect(JSON.stringify(requests[1])).not.toMatch(/native code|PRIVATE-RESOURCE/)
  })
  it('offers at most one in-loop format correction for content-only generic JSON, never an outer replay', async () => {
    answer('not json')
    answer('{"ok":true}')
    expect(await run(request(processing))).toBe('{"ok":true}')
    expect(requests).toHaveLength(2)
    expect(requests[1].messages.at(-1)?.content).toContain('输出校验失败')
    answer('bad')
    answer('still bad')
    await expect(run(request(processing))).rejects.toThrow('格式校验')
    expect(requests).toHaveLength(4)
  })
  it('rejects unknown tools and unconsumable last-turn calls before any effect', async () => {
    tools(toolCall('not_bound', {}))
    await expect(run()).rejects.toThrow()
    tools(toolCall('read_resource', { skillId: skill.id, name: 'guide.md' }))
    await expect(run(request({ ...chat, agent: { ...agent, maxSteps: 1 } }))).rejects.toThrow(
      '1 步执行上限'
    )
    expect(requests).toHaveLength(2)
    expect(events.some((e) => e.kind === 'chat-tool')).toBe(false)
  })
  it('cancels before dispatch and does not replay or leak provider failures', async () => {
    await expect(waitForChat(gateway, request(), { cancelled: true })).rejects.toThrow('已取消')
    expect(requests).toHaveLength(0)
    queue.push({ body: 'PRIVATE-ERROR', status: 503 })
    await expect(run()).rejects.toThrow()
    expect(requests).toHaveLength(1)
    expect(JSON.stringify([events, diagnostics])).not.toContain('PRIVATE-ERROR')
  })
  it.each([
    [400, '请求参数', 'INVALID_INPUT'],
    [401, '鉴权失败', 'AUTH_FAILED'],
    [404, '找不到模型', 'UPSTREAM_FAILED'],
    [429, '限流', 'RATE_LIMITED'],
    [503, '服务暂不可用', 'UPSTREAM_FAILED']
  ] as const)(
    'reports HTTP %i safely without a repeated request',
    async (status, message, code) => {
      queue.push({ body: 'PRIVATE-ERROR', status })
      await expect(run(request(processing))).rejects.toThrow(message)
      expect(requests).toHaveLength(1)
      expect(JSON.stringify(diagnostics)).toContain(code)
      expect(JSON.stringify([events, diagnostics])).not.toContain('PRIVATE-ERROR')
    }
  )
  it('measures the UTF-8 final envelope before network dispatch', async () => {
    const input = request()
    input.system = '汉'.repeat(700000)
    await expect(run(input)).rejects.toThrow('上下文上限')
    expect(requests).toHaveLength(0)
  })
  it('runs a pinned host tool exactly once and releases the node grant', async () => {
    const execute = vi.fn(async () => 'PRIVATE-RESULT')
    const { close, openNodeTools } = broker(execute)
    tools(toolCall('mcp_fixture_lookup', { key: 'PRIVATE-ARG' }))
    answer('done')
    expect(await run(request({ ...chat, piCapabilities: binding }))).toBe('done')
    expect(openNodeTools).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: 'chat-node',
        projectId: 'project',
        kind: 'chat',
        sessionId: 'session-A',
        runId: expect.any(String),
        signal: expect.any(AbortSignal)
      }),
      binding
    )
    expect(execute).toHaveBeenCalledWith({ key: 'PRIVATE-ARG' }, expect.any(AbortSignal))
    expect(execute).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(requests[0])).not.toContain('PRIVATE-RESULT')
    expect(JSON.stringify(requests[1].messages.at(-1))).toContain('PRIVATE-RESULT')
    expect(JSON.stringify([events, diagnostics])).not.toMatch(/PRIVATE-ARG|PRIVATE-RESULT/)
    expect(close).toHaveBeenCalledOnce()
  })
  it('checks the complete batch before dispatching even the first external action', async () => {
    const execute = vi.fn(async () => 'receipt')
    const { close } = broker(execute)
    tools(
      toolCall('mcp_fixture_lookup', { key: 'first' }),
      toolCall('mcp_fixture_lookup', {}, 'bad', 1)
    )
    await expect(run(request({ ...chat, piCapabilities: binding }))).rejects.toThrow('工具参数')
    expect(execute).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(1)
  })
  it('a truncated tool call, even with syntactically valid arguments, has no external effect', async () => {
    const execute = vi.fn(async () => 'receipt')
    const { close } = broker(execute)
    queue.push({
      body: sse({ tool_calls: [toolCall('mcp_fixture_lookup', { key: 'first' })] }, 'length'),
      status: 200
    })
    await expect(run(request({ ...chat, piCapabilities: binding }))).rejects.toThrow('截断')
    expect(execute).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
  })
  it('rejects repeated external calls even when call IDs differ', async () => {
    const execute = vi.fn(async () => 'receipt')
    const { close } = broker(execute)
    tools(toolCall('mcp_fixture_lookup', { key: 'item' }))
    tools(toolCall('mcp_fixture_lookup', { key: 'item' }, 'tool-2'))
    await expect(run(request({ ...chat, piCapabilities: binding }))).rejects.toThrow('重复')
    expect(execute).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })
  it('never retries after a tool throws; no raw tool errors become model messages, GUI errors or traces', async () => {
    const execute = vi.fn(async () => {
      throw new Error('SECRET-TOOL-ERROR')
    })
    const { close } = broker(execute)
    tools(toolCall('mcp_fixture_lookup', { key: 'item' }))
    await expect(run(request({ ...processing, piCapabilities: binding }))).rejects.toThrow('工具')
    expect(execute).toHaveBeenCalledTimes(1)
    expect(requests).toHaveLength(1)
    expect(JSON.stringify([events, diagnostics])).not.toContain('SECRET-TOOL-ERROR')
    expect(close).toHaveBeenCalledOnce()
  })
  it('a revoked grant cannot send another turn', async () => {
    let revoked = false
    const { close } = broker(
      async () => {
        revoked = true
        return 'NEVER-TRANSMIT'
      },
      () => {
        if (revoked) throw new Error('REVOKED')
      }
    )
    tools(toolCall('mcp_fixture_lookup', { key: 'item' }))
    await expect(run(request({ ...chat, piCapabilities: binding }))).rejects.toThrow('授权')
    expect(requests).toHaveLength(1)
    expect(close).toHaveBeenCalledOnce()
  })
  it('a cancelled in-flight tool sees the abort signal and cannot produce a late answer', async () => {
    let cancel: () => void = () => {}
    let started = (): void => {}
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    const { close } = broker(async (_args, signal) => {
      started()
      return new Promise<string>((resolve) =>
        signal.addEventListener('abort', () => resolve('LATE'), { once: true })
      )
    })
    tools(toolCall('mcp_fixture_lookup', { key: 'item' }))
    const pending = waitForChat(gateway, request({ ...chat, piCapabilities: binding }), {
      cancelled: false,
      onCancel: (listener) => {
        cancel = listener
        return () => {}
      }
    })
    await ready
    cancel()
    await expect(pending).rejects.toThrow('已取消')
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(requests).toHaveLength(1)
    expect(events.some((e) => e.kind === 'chat-done')).toBe(false)
    expect(JSON.stringify(events)).not.toContain('LATE')
  })
  it('preserves a single generated image when the model requests the tool twice in the same turn', async () => {
    vi.mocked(generateImageToAsset).mockResolvedValue({
      id: 'image-1',
      path: 'image.png',
      mime: 'image/png',
      name: 'blue'
    } as never)
    tools(
      toolCall('generate_image', { prompt: '蓝色正方形' }),
      toolCall('generate_image', { prompt: '重复' }, 'tool-2', 1)
    )
    answer('已生成图片。')
    const input = request()
    input.imageSkill = {
      providerId: 'fixture',
      modelId: 'gpt-image-2-vip',
      projectId: 'project',
      resolution: '1k',
      generation: { nodeId: 'chat-node' }
    }
    expect(await run(input)).toBe('已生成图片。')
    expect(generateImageToAsset).toHaveBeenCalledOnce()
    expect(events.filter((e) => e.kind === 'chat-image')).toHaveLength(1)
    expect(JSON.stringify(requests)).not.toContain('PRIVATE-RESOURCE')
  })
})
