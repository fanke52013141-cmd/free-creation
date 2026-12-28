import { beforeEach, expect, it, vi } from 'vitest'
import type { ChatStartInput, GatewayEvent } from '../src/shared/contracts'

const fixture = vi.hoisted(() => ({
  requests: [] as Record<string, unknown>[],
  png: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4ryAAAANRATBQ0IpfAAAAAElFTkSuQmCC',
    'base64'
  ),
  enabled: true,
  vision: true,
  verified: true,
  owner: true,
  migrated: false,
  streaming: true,
  rejected: false,
  unavailable: false,
  empty: false,
  whitespace: false
}))
vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))
vi.mock('../src/main/store/db', () => ({ getDb: () => ({}) }))
vi.mock('../src/main/store/media.repo', () => ({
  listMedia: () =>
    fixture.owner
      ? [
          {
            id: 'media-1',
            path: 'projects/p/media/image.png',
            mime: 'image/png',
            sizeBytes: fixture.png.length
          }
        ]
      : [],
  readMediaBuffer: async () => ({ buf: fixture.png, mime: 'image/png' })
}))
vi.mock('../src/main/gateway/providers.repo', () => ({
  resolveChatCatalogId: async (id: string) => 'legacy-' + id,
  getProvider: async (id: string) => {
    expect(id).toBe('provider')
    return {
      id,
      name: id,
      specId: 'relay',
      baseURL: 'https://example.invalid/v1',
      apiKey: 'fixture'
    }
  }
}))
vi.mock('../src/main/model-host/sqlite-model-host', () => ({
  SqliteModelHost: class {
    listConnections() {
      return [{ id: fixture.migrated ? 'legacy-provider' : 'provider', enabled: fixture.enabled }]
    }
    listModels(id: string) {
      if (fixture.migrated && id !== 'legacy-provider') return []
      return [
        {
          modelId: 'model',
          enabled: true,
          capabilities: [
            {
              operation: 'text.generate',
              streaming: fixture.streaming,
              acceptedAssetKinds: fixture.vision ? ['image'] : [],
              controls: { chat: { reasoningEfforts: [], maxOutputTokens: 128 } }
            }
          ],
          validation: { 'text.generate': { status: fixture.verified ? 'verified' : 'unverified' } }
        }
      ]
    }
  }
}))
vi.mock('../src/main/gateway/glm-request', () => {
  const fetchFinal: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    fixture.requests.push(body)
    if (fixture.unavailable) return Response.json({ error: { message: 'temporary quota/availability' } },
      { status: 503, headers: { 'retry-after': '0.1' } })
    if (fixture.rejected) {
      return Response.json({ error: { message: 'Image input unsupported' } }, { status: 400 })
    }
    if (!body.stream)
      return Response.json({
        id: '1',
        object: 'chat.completion',
        created: 1,
        model: 'model',
        choices: [
          { index: 0, message: { role: 'assistant', content: '看到了' }, finish_reason: 'stop' }
        ]
      })
    const chunks = [
      !fixture.empty && {
        id: '1',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'model',
        choices: [
          {
            index: 0,
            delta: { content: fixture.whitespace ? ' \n' : '看到了' },
            finish_reason: null
          }
        ]
      },
      {
        id: '1',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'model',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
      }
    ].filter(Boolean)
    return new Response(
      chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } }
    )
  }
  return {
    providerNetworkFetch: fetchFinal,
    glmCompatibleFetch: fetchFinal,
    createGlmCompatibleFetch: (fetcher = fetchFinal) => fetcher
  }
})
import { startChat } from '../src/main/gateway/chat'
import { parseChat, serializeChat } from '../src/shared/engine/chat-data'
import { remapMediaReferences } from '../src/shared/media-reference-remap'

const attachment = {
  mediaId: 'media-1',
  mediaPath: 'projects/p/media/image.png',
  name: '图片.png',
  mime: 'image/png'
}
beforeEach(() => {
  fixture.requests.length = 0
  fixture.enabled = fixture.vision = fixture.verified = fixture.owner = true
  fixture.empty = false
  fixture.migrated = false
  fixture.streaming = true
  fixture.rejected = false
  fixture.unavailable = false
  fixture.whitespace = false
})
const picturedQuestion: ChatStartInput['messages'] = [
  { role: 'user', content: '图片是什么？', images: [attachment] }
]
async function run(mode: boolean | 'plain' | 'ai-process' | 'chat' = false, withImage: boolean | ChatStartInput['messages'] = true) {
  const events: GatewayEvent[] = []
  startChat((event) => events.push(event), {
    providerId: 'provider',
    modelId: 'model',
    projectId: 'p',
    messages: Array.isArray(withImage) ? withImage : [
      { role: 'user', content: '图片是什么？', ...(withImage ? { images: [attachment] } : {}) }
    ],
    maxTokens: 512,
    ...(mode === 'chat'
      ? {
          nodeAgent: {
            kind: 'chat',
            nodeId: 'chat-node',
            sessionId: 'session',
            agent: { skills: [], maxSteps: 2 }
          }
        }
      : (mode === true || mode === 'ai-process')
        ? {
            nodeAgent: {
              kind: 'ai-process',
              nodeId: 'process-node',
              mode: 'text',
              agent: { skills: [], maxSteps: 2 }
            }
          }
        : {})
  })
  await vi.waitFor(
    () =>
      expect(
        events.some((event) => event.kind === 'chat-done' || event.kind === 'chat-error')
      ).toBe(true),
    { timeout: 5_000 }
  )
  return events
}
it.each([true, false])(
  'legacy text chat uses the saved output cap and streaming option (Pi: %s)',
  async (pi) => {
    fixture.migrated = true
    fixture.streaming = false
    fixture.vision = false
    expect((await run(pi, false)).at(-1)?.kind).toBe('chat-done')
    expect(fixture.requests).toHaveLength(1)
    expect(fixture.requests[0]).toMatchObject({ max_tokens: 128 })
    expect(fixture.requests[0].stream).not.toBe(true)
  }
)

it.each(['plain', 'chat', 'ai-process'] as const)(
  'temporary text failure requires an explicit retry; one HTTP submission for %s',
  async mode => {
    fixture.unavailable = true
    const events = await run(mode, [{ role: 'user', content: '只有文字' }])
    expect(events.at(-1)?.kind).toBe('chat-error')
    expect(events.some(e => e.kind === 'chat-done')).toBe(false)
    expect(fixture.requests).toHaveLength(1)
  }
)

it('已验证视觉模型收到真正的图片内容', async () => {
  const events = await run()
  expect(events.at(-1)?.kind).toBe('chat-done')
  expect(JSON.stringify(fixture.requests[0])).toContain(
    'data:image/png;base64,' + fixture.png.toString('base64')
  )
  expect(JSON.stringify(fixture.requests[0])).toContain('图片是什么')
  expect(fixture.requests[0].stream).toBe(true)
})

it.each(['chat', false] as const)(
  'sends declared images without a separate probe (mode: %s)',
  async (mode) => {
    fixture.migrated = true
    fixture.verified = false
    expect((await run(mode)).at(-1)?.kind).toBe('chat-done')
    expect(fixture.requests).toHaveLength(1)
    expect(JSON.stringify(fixture.requests[0])).toContain('data:image/png;base64,' + fixture.png.toString('base64'))
  }
)

it('AI 处理仍要求图片能力已验证', async () => {
  fixture.verified = false
  expect((await run(true)).at(-1)?.kind).toBe('chat-error')
  expect(fixture.requests).toHaveLength(0)
})

it.each(['chat', false] as const)('供应商拒绝图片时结束本轮并且只请求一次：%s', async (mode) => {
  fixture.verified = false
  fixture.rejected = true
  const events = await run(mode)
  expect(events.at(-1)?.kind).toBe('chat-error')
  expect(events.some(event => event.kind === 'chat-done')).toBe(false)
  expect(fixture.requests).toHaveLength(1)
})

it.each(['empty', 'whitespace'] as const)('图片请求的空响应明确失败：%s', async (kind) => {
  fixture[kind] = true
  const events = await run()
  expect(events.at(-1)).toMatchObject({
    kind: 'chat-error',
    error: '模型没有返回可显示的内容，请检查图片输入能力和供应商响应'
  })
  expect(events.some((event) => event.kind === 'chat-done')).toBe(false)
})

it('Pi 对话空回复与普通对话显示相同失败原因', async () => {
  fixture.empty = true
  expect((await run('chat')).at(-1)).toMatchObject({
    kind: 'chat-error',
    error: '模型没有返回可显示的内容，请检查图片输入能力和供应商响应'
  })
  expect(fixture.requests).toHaveLength(1)
})

it('AI 处理通过 Pi 执行链发送真实图片，模型不支持视觉时提交前拒绝', async () => {
  const events = await run('ai-process')
  expect(events.at(-1)?.kind).toBe('chat-done')
  expect(JSON.stringify(fixture.requests[0])).toContain(
    'data:image/png;base64,' + fixture.png.toString('base64')
  )
  fixture.requests.length = 0
  fixture.vision = false
  const rejected = await run('ai-process')
  expect(rejected.at(-1)?.kind).toBe('chat-error')
  expect(fixture.requests).toHaveLength(0)
})
it.each(['vision', 'enabled', 'owner'] as const)(
  '未启用或图片不属于项目时阻止提交：%s',
  async (key) => {
    fixture[key] = false
    const events = await run()
    expect(events.at(-1)?.kind).toBe('chat-error')
    expect(fixture.requests).toHaveLength(0)
  }
)
it('Pi 对话在验证了视觉输入的模型上只提交一次，保留正确的 PNG 字节并返回正文', async () => {
  const events = await run('chat', picturedQuestion)
  expect(events.at(-1)?.kind).toBe('chat-done')
  expect(events).toContainEqual(expect.objectContaining({ kind: 'chat-delta', text: '看到了' }))
  expect(fixture.requests).toHaveLength(1)
  const sent = fixture.requests[0].messages as Array<{ role: string; content: unknown }>
  expect(sent.find((message) => message.role === 'user')?.content).toEqual([
    { type: 'text', text: '图片是什么？' },
    {
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,' + fixture.png.toString('base64') }
    }
  ])
})

it('Pi 图片对话失败时说明是本轮图片；有图历史的纯文字续问给出恢复方法；新会话纯文字可用', async () => {
  fixture.vision = false
  const first = await run('chat', picturedQuestion)
  expect(first.at(-1)).toMatchObject({
    kind: 'chat-error',
    error: expect.stringMatching(/本条消息.*图片.*未发送/)
  })
  const followup = { role: 'user' as const, content: '只回答 OK' }
  const same = await run('chat', [...picturedQuestion, followup])
  expect(same.at(-1)).toMatchObject({
    kind: 'chat-error',
    error: expect.stringMatching(/历史.*图片.*新建.*会话/)
  })
  expect(fixture.requests).toHaveLength(0)
  const fresh = await run('chat', [followup])
  expect(fresh.at(-1)?.kind).toBe('chat-done')
  expect(fixture.requests).toHaveLength(1)
  expect(JSON.stringify(fixture.requests[0].messages)).not.toContain('data:image')
})

it('用户图片附件可持久化并随项目导入重映射', () => {
  const text = JSON.stringify({
    messages: [{ role: 'user', content: '分析', images: [attachment] }]
  })
  expect(parseChat(text).messages[0].images).toEqual([attachment])
  const imported = remapMediaReferences(serializeChat(parseChat(text)), {
    ids: new Map([['media-1', 'media-2']]),
    paths: new Map([['projects/p/media/image.png', 'projects/q/media/new.png']])
  })
  expect(parseChat(imported).messages[0].images?.[0]).toMatchObject({
    mediaId: 'media-2',
    mediaPath: 'projects/q/media/new.png'
  })
})
