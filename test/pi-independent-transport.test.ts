import { chatOutputText, parseChat } from '../src/shared/engine/chat-data'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startChat, cancelChat } from '../src/main/gateway/chat'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { chatExecutor } from '../src/shared/engine/executors/chat'
import { aiProcessExecutor } from '../src/shared/engine/executors/aiProcess'
import { parseSkillUpload } from '../src/shared/skill-agent'
import type { ChatStartInput, GatewayEvent } from '../src/shared/contracts'
import type { NodeExecutionContext } from '../src/shared/engine/executor-types'

// Request the real main gateway and compatible-stream SDK; replace only the local
// provider account and final network transport. Capture the actual HTTP payload.
const account = vi.hoisted(() => ({
  id: 'provider-qa',
  name: '本地测试',
  specId: 'toapis',
  baseURL: 'https://mock-pi.invalid/v1',
  apiKey: 'synthetic-fixture-not-a-key',
  hasApiKey: true,
  createdAt: 1,
  models: [
    { id: 'text-qa', modality: 'text', operations: ['text.generate'] },
    { id: 'gpt-image-2-vip', modality: 'image', operations: ['image.generate'] }
  ]
}))
vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))
vi.mock('../src/main/gateway/providers.repo', async (original) => ({
  ...(await original<typeof import('../src/main/gateway/providers.repo')>()),
  getProvider: async () => account
}))
const modelKey = account.id + '::text-qa'
const refMark = 'PRIVATE-DO-NOT-INJECT'
const agent = {
  skills: [
    {
      ...parseSkillUpload(
        'SKILL.md',
        '---\nname: QA技能\nversion: v3\n---\n整理输入材料并检查结果。'
      ),
      resources: { 'guide.md': refMark }
    }
  ],
  maxSteps: 4
}
const events = new Set<(event: GatewayEvent) => void>()
const diagnostics: unknown[] = []
type Body = { messages: unknown[]; tools?: { function: { name: string } }[] }
const captured: Body[] = []
const gatewayCalls: ChatStartInput[] = []
function stream(content: string, finish = 'stop') {
  const event = (delta: unknown, finish_reason: string | null) =>
    'data: ' +
    JSON.stringify({
      id: 'fixture-1',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'text-qa',
      choices: [{ index: 0, delta, finish_reason }]
    }) +
    '\n\n'
  return new Response(
    event({ role: 'assistant', content }, null) + event({}, finish) + 'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } }
  )
}
let respond: (body: Body) => Response
beforeEach(() => {
  respond = (body) => {
    const wire = JSON.stringify(body)
    const answer = wire.includes('问题乙') ? '答复乙' : '答复甲'
    return stream(
      wire.includes('每一步只返回一个 JSON 对象')
        ? JSON.stringify({ action: 'complete', output: answer })
        : answer
    )
  }
  setGatewayEventSink({
    emit(event) {
      if (event) diagnostics.push(event)
    }
  })
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(String(url)).toBe(account.baseURL + '/chat/completions')
    const body: Body = JSON.parse(String(init?.body))
    captured.push(body)
    return respond(body)
  })
})
afterEach(() => {
  setGatewayEventSink(null)
  vi.unstubAllGlobals()
  events.clear()
  gatewayCalls.length = 0
  captured.length = 0
  diagnostics.length = 0
})
function make(
  kind: 'chat' | 'ai-process',
  projectId = 'p1',
  label = '问题甲',
  config: Record<string, unknown> = {},
  enabled = false
) {
  const id = 'shape:same-id'
  const input = {
    messages: [{ role: 'user', content: label }],
    modelKey,
    imageSkill: { enabled, modelKey: 'provider-qa::gpt-image-2-vip', resolution: '1k' }
  }
  const patches: string[] = []
  const results: string[] = []
  const ctx = {
    runId: projectId + '-run',
    projectId,
    node: { id, type: kind },
    shape: {
      id,
      props: {
        nodeType: kind,
        text: JSON.stringify(input),
        config: JSON.stringify({ modelKey, mode: 'text', ...config })
      },
      meta: {}
    },
    providers: [account],
    signal: { cancelled: false },
    inputs: new Map([
      [
        'in-text',
        [
          {
            type: 'text',
            value: { kind: 'text', text: 'UPSTREAM-' + label },
            source: { nodeId: 'brief', portId: 'out-text', runId: 'brief-run' },
            createdAt: 0
          }
        ]
      ]
    ]),
    updateProps: (patch: { text?: string }) => {
      if (patch.text) patches.push(patch.text)
    },
    updateResult: (value: string) => {
      results.push(value)
    },
    trace: vi.fn(),
    gateway: {
      chatStart: async (request: ChatStartInput) => {
        gatewayCalls.push(structuredClone(request))
        return {
          ok: true,
          data: {
            taskId: startChat((event) => {
              for (const fn of events) fn(event)
            }, request)
          }
        }
      },
      onEvent: (fn: (event: GatewayEvent) => void) => {
        events.add(fn)
        return () => events.delete(fn)
      },
      chatCancel: async (taskId: string) => ({ ok: true, data: cancelChat(taskId) }),
      resolveModelFeature: async ({
        featureKey,
        operation
      }: {
        featureKey: string
        operation: string
      }) => {
        const modelId = operation === 'image.generate' ? 'gpt-image-2-vip' : 'text-qa'
        return {
          ok: true,
          data: {
            featureKey,
            operation,
            modelId,
            providerId: account.id,
            modelKey: account.id + '::' + modelId
          }
        }
      }
    }
  } as unknown as NodeExecutionContext
  return {
    ctx,
    patches,
    results,
    run: () => (kind === 'chat' ? chatExecutor(ctx) : aiProcessExecutor(ctx))
  }
}
describe('独立链路：真实节点 → 主进程 → 合成 SSE', () => {
  it('生图选项不影响技能的按需读取；普通对话首轮不泄露材料', async () => {
    for (const enabled of [false, true]) {
      const q = make('chat', 'p1', '问题甲', { agent }, enabled)
      expect(await q.run()).toMatchObject({ status: 'done' })
      expect(JSON.parse(q.patches.at(-1)!).messages.at(-1).content).toBe('答复甲')
    }
    expect(captured).toHaveLength(2)
    expect(JSON.stringify(captured).includes(refMark)).toBe(false)
    for (const body of captured) {
      expect(JSON.stringify(body.messages)).toContain('整理输入材料并检查结果')
      expect(body.tools?.some((t) => t.function.name.includes('resource'))).toBe(true)
    }
    expect(gatewayCalls.map((g) => g.nodeAgent?.kind)).toEqual(['chat', 'chat'])
    for (const needle of [account.apiKey, refMark, '问题甲', '答复甲'])
      expect(JSON.stringify(diagnostics)).not.toContain(needle)
    expect(events.size).toBe(0)
  })
  it('同名节点跨项目并行，分别返回给对话历史和处理结果', async () => {
    const a = make('chat')
    const b = make('ai-process', 'p2', '问题乙')
    expect((await Promise.all([a.run(), b.run()])).map((r) => r.status)).toEqual(['done', 'done'])
    expect(JSON.parse(a.patches.at(-1)!).messages.at(-1).content).toBe('答复甲')
    expect(JSON.parse(b.results.at(-1)!)).toMatchObject({ kind: 'text', text: '答复乙' })
    expect(captured).toHaveLength(2)
    for (const marker of ['问题甲', '问题乙'])
      expect(captured.filter((b) => JSON.stringify(b.messages).includes(marker))).toHaveLength(1)
    expect(gatewayCalls.map((g) => [g.projectId, g.nodeAgent?.kind]).sort()).toEqual([
      ['p1', 'chat'],
      ['p2', 'ai-process']
    ])
    expect(events.size).toBe(0)
  })
  it.each(['chat', 'ai-process'] as const)(
    '%s 配置引用不完整时拒绝发送，不回退普通模型',
    async (kind) => {
      const q = make(kind, 'p1', '问题甲', {
        piCapabilities: {
          skills: [{ id: 'qa', version: 'v1', contentHash: 'malformed' }],
          tools: []
        }
      })
      expect(await q.run()).toMatchObject({ status: 'failed' })
      expect([...q.patches, ...q.results, ...gatewayCalls, ...captured]).toHaveLength(0)
    }
  )
  it('专业工作流固定 JSON 与外部工具不能混用，不发送请求', async () => {
    const q = make('ai-process', 'p1', '问题甲', {
      mode: 'json',
      modelKey: '',
      featureKey: 'text.process',
      jsonSchema: { id: 'storyboard.shots', version: 2 },
      flowJsonModel: {
        featureKey: 'text.process',
        expectedModelKey: modelKey,
        requestBudgetBytes: 10000
      },
      piCapabilities: {
        skills: [],
        tools: [{ serverId: 'demo', name: 'qa', contentHash: 'sha256:' + 'a'.repeat(64) }]
      }
    })
    const called = vi.fn().mockResolvedValue({ ok: false, error: { message: 'unreachable' } })
    q.ctx.gateway.chatStart = called
    expect(await q.run()).toMatchObject({ status: 'failed' })
    expect(called).not.toHaveBeenCalled()
    expect([...q.patches, ...q.results, ...captured]).toHaveLength(0)
  })
  it('启用技能时无效分镜 JSON 不进入下游，即使设置有重试也只请求一次', async () => {
    respond = () => stream('{"shots":[],"boards":[]}')
    const q = make('ai-process', 'p1', '问题甲', {
      mode: 'json',
      jsonSchema: { id: 'storyboard.shots', version: 2 },
      agent,
      retry: { maxRetries: 2 }
    })
    expect(await q.run()).toMatchObject({ status: 'failed' })
    expect(q.results).toHaveLength(0)
    expect(captured).toHaveLength(1)
    expect(events.size).toBe(0)
  })
  it.each([
    { id: 'storyboard.shots', version: '2' },
    { id: 'unknown.schema', version: 1 }
  ])('已选 JSON 契约无效时不降级为宽松模式：%o', async (jsonSchema) => {
    respond = () => stream('{"shots":[]}')
    const q = make('ai-process', 'p1', '问题甲', { mode: 'json', jsonSchema })
    expect(await q.run()).toMatchObject({ status: 'failed' })
    expect([...q.results, ...gatewayCalls, ...captured]).toHaveLength(0)
  })
  it('未指定契约的旧 JSON 配置仍可接受普通 JSON', async () => {
    respond = () => stream('{"legacy":true}')
    const q = make('ai-process', 'p1', '问题甲', { mode: 'json' })
    expect(await q.run()).toMatchObject({ status: 'done' })
    expect(JSON.parse(q.results.at(-1)!)).toEqual({ kind: 'json', data: { legacy: true } })
    expect(captured).toHaveLength(1)
  })
  it('响应被截断不允许交付半段回答或再次发起请求', async () => {
    respond = () => stream('这是截断的回答', 'length')
    const q = make('chat')
    expect(await q.run()).toMatchObject({ status: 'failed' })
    for (const serialized of q.patches) {
      const m = JSON.parse(serialized).messages.at(-1)
      if (m?.role === 'assistant') expect(m.completion).not.toBe('complete')
    }
    expect(captured).toHaveLength(1)
    expect(events.size).toBe(0)
  })
})

function backlog() {
  const q = make('chat', 'p1', '问题甲', { agent })
  const delivery = { versionId: randomUUID(), sessionId: 'selected', content: '锁定的最早答复' }
  const messages = []
  for (let i = 0; i < 20; i++)
    messages.push(
      { role: 'user', content: 'UPSTREAM-问题甲' },
      {
        role: 'assistant',
        content: i ? '答复' + i : delivery.content,
        deliveryVersion: i ? undefined : delivery.versionId
      }
    )
  messages.push({ role: 'user', content: '问题甲' })
  const docs = [{ name: '文档甲.txt', content: 'ONLY-CURRENT-DOC' }]
  const chats = [
    {
      id: 'other',
      title: '备用',
      messages: [{ role: 'user', content: 'TURN-MUST-NOT-APPEAR' }],
      documents: [{ name: 'other.txt', content: 'SIBLING-DOC' }],
      createdAt: 1,
      updatedAt: 1
    },
    {
      id: 'selected',
      title: '当前',
      messages,
      documents: docs,
      summary: 'CARRY-OVER',
      createdAt: 2,
      updatedAt: 2
    }
  ]
  q.ctx.shape.props.text = JSON.stringify({
    messages,
    documents: docs,
    conversations: chats,
    activeConversationId: 'selected',
    delivery,
    modelKey,
    autoCompress: true
  })
  return { q, delivery }
}
describe('独立补压：21 轮压缩与隔离', () => {
  it('第 21 轮携带用户已经固定但将要被压缩的第一个回答，主回复与摘要分开，不向摘要转发材料', async () => {
    const { q, delivery } = backlog()
    const result = await q.run()
    expect(result).toMatchObject({ status: 'done' })
    expect(captured).toHaveLength(2)
    const first = JSON.stringify(captured[0]),
      rewrite = JSON.stringify(captured[1])
    expect(first.split('UPSTREAM-问题甲')).toHaveLength(2)
    expect(first.split('ONLY-CURRENT-DOC')).toHaveLength(2)
    expect(rewrite).toContain('CARRY-OVER')
    expect(rewrite).toContain(delivery.content)
    for (const needle of ['UPSTREAM-问题甲', 'ONLY-CURRENT-DOC', refMark, '整理输入材料并检查结果'])
      expect(rewrite).not.toContain(needle)
    for (const needle of [refMark, 'TURN-MUST-NOT-APPEAR', 'SIBLING-DOC'])
      expect(JSON.stringify(captured)).not.toContain(needle)
    const saved = parseChat(q.patches.at(-1)!)
    expect(saved).not.toHaveProperty('delivery')
    expect(saved.messages).toHaveLength(40)
    expect(chatOutputText(saved)).not.toBe(delivery.content)
    expect(saved.conversations![0].messages[0].content).toBe('TURN-MUST-NOT-APPEAR')
    expect(events.size).toBe(0)
  })
  it('摘要失败时第一条固定内容和 42 条原始消息都在，不重发主模型请求', async () => {
    const { q, delivery } = backlog()
    const invoke = q.ctx.gateway.chatStart
    let starts = 0
    q.ctx.gateway.chatStart = async (input) => {
      if (++starts === 2) return { ok: false, error: { code: 'QA', message: '拒绝摘要' } }
      return invoke(input)
    }
    expect(await q.run()).toMatchObject({ status: 'done' })
    expect(captured).toHaveLength(1)
    expect(starts).toBe(2)
    const saved = parseChat(q.patches.at(-1)!)
    expect(saved).not.toHaveProperty('delivery')
    expect(saved.messages).toHaveLength(42)
    expect(chatOutputText(saved)).not.toBe(delivery.content)
    expect(events.size).toBe(0)
  })
})
