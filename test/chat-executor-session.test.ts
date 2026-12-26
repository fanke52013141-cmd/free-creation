import { describe, expect, it, vi } from 'vitest'
import type { ProviderSummary } from '../src/shared/types'
import type { NodeExecutionContext } from '../src/shared/engine/executor-types'
import type { GatewayClient } from '../src/shared/engine/gateway-client'
import { chatExecutor } from '../src/shared/engine/executors/chat'

const provider = {
  id: 'provider-1',
  name: '测试供应商',
  specId: 'relay',
  baseURL: 'https://example.invalid',
  hasApiKey: true,
  createdAt: 0,
  models: [{ id: 'text-model', name: '文本模型', modality: 'text', providerId: 'provider-1' }]
} as ProviderSummary

describe('对话执行器的当前会话', () => {
  it('只读取 activeConversationId 对应的消息，并把回复写回同一会话', async () => {
    let listener: ((event: { kind: string; taskId: string; text?: string }) => void) | undefined
    const gateway = {
      chatStart: vi.fn().mockResolvedValue({ ok: true, data: { taskId: 'chat-session-1' } }),
      chatCancel: vi.fn(),
      onEvent: vi.fn((next) => {
        listener = next
        return () => undefined
      })
    } as unknown as GatewayClient
    const saved: { text?: string } = {}
    const config = JSON.stringify({
      modelKey: 'provider-1::text-model',
      messages: [{ role: 'user', content: '旧镜像，不应被执行' }],
      activeConversationId: 'active',
      conversations: [
        {
          id: 'older',
          title: '旧会话',
          messages: [{ role: 'user', content: '旧会话问题' }],
          createdAt: 1,
          updatedAt: 1
        },
        {
          id: 'active',
          title: '当前会话',
          messages: [{ role: 'user', content: '当前问题' }],
          createdAt: 2,
          updatedAt: 2
        }
      ]
    })
    const ctx = {
      shape: { props: { text: config } },
      inputs: new Map(),
      providers: [provider],
      signal: { cancelled: false },
      gateway,
      updateProps: (patch) => Object.assign(saved, patch)
    } as unknown as NodeExecutionContext

    const pending = chatExecutor(ctx)
    await vi.waitFor(() => expect(listener).toBeTypeOf('function'))
    expect(gateway.chatStart).toHaveBeenCalledWith(
      expect.objectContaining({ messages: [{ role: 'user', content: '当前问题' }] })
    )
    listener?.({ kind: 'chat-delta', taskId: 'chat-session-1', text: '当前回答' })
    listener?.({ kind: 'chat-done', taskId: 'chat-session-1' })
    await expect(pending).resolves.toEqual({ status: 'done' })
    const persisted = JSON.parse(saved.text ?? '{}')
    expect(persisted.messages.at(-1)).toEqual({
      role: 'assistant',
      completion: 'complete',
      content: '当前回答'
    })
    expect(
      persisted.conversations.find((item: { id: string }) => item.id === 'active').messages.at(-1)
    ).toEqual({
      role: 'assistant',
      completion: 'complete',
      content: '当前回答'
    })
    expect(
      persisted.conversations.find((item: { id: string }) => item.id === 'older').messages
    ).toEqual([{ role: 'user', content: '旧会话问题' }])
  })
})

describe('聊天摘要提交边界', () => {
  it.each(
    [false, true].flatMap((withHistoricalImage) =>
      ['', ' \n', '有效的压缩摘要', null].map((summaryResult) => ({
        withHistoricalImage,
        summaryResult
      }))
    )
  )(
    '第21轮后仅有有效的摘要才替换历史（含已归档图片: $withHistoricalImage，摘要: $summaryResult）',
    async ({ withHistoricalImage, summaryResult }) => {
      let receive:
        | ((event: { kind: string; taskId: string; text?: string; error?: string }) => void)
        | undefined
      const gateway = {
        chatStart: vi
          .fn()
          .mockResolvedValueOnce({ ok: true, data: { taskId: 'reply' } })
          .mockResolvedValueOnce({ ok: true, data: { taskId: 'summary' } }),
        chatCancel: vi.fn(),
        onEvent: vi.fn((next) => {
          receive = next
          return () => undefined
        })
      } as unknown as GatewayClient
      const history = Array.from({ length: 20 }, (_, i) => [
        {
          role: 'user',
          content: `问题 ${i + 1}`,
          ...(withHistoricalImage && i === 0
            ? {
                images: [
                  {
                    mediaId: 'img-1',
                    mediaPath: 'projects/p/media/img.png',
                    mime: 'image/png',
                    name: '原图.png'
                  }
                ]
              }
            : {})
        },
        { role: 'assistant', content: `回答 ${i + 1}` }
      ]).flat()
      const saved: { text?: string } = {}
      const config = JSON.stringify({
        modelKey: 'provider-1::text-model',
        summary: '原有摘要必须保留',
        messages: [...history, { role: 'user', content: '当前问题' }],
        autoCompress: true
      })
      const ctx = {
        shape: { props: { text: config } },
        inputs: new Map(),
        providers: [provider],
        projectId: 'project-for-chat',
        signal: { cancelled: false },
        gateway,
        updateProps: (patch) => Object.assign(saved, patch)
      } as unknown as NodeExecutionContext
      const pending = chatExecutor(ctx)
      await vi.waitFor(() => expect(gateway.chatStart).toHaveBeenCalledTimes(1))
      // The older image is still retained in the conversation but does not
      // re-enter the compressed effective window or get sent for a summary.
      const request = vi.mocked(gateway.chatStart).mock.calls[0][0]
      expect(request.projectId).toBe('project-for-chat')
      expect(request.messages).toHaveLength(withHistoricalImage ? 40 : 41)
      expect(request.messages.some((message) => message.images?.length)).toBe(false)
      receive?.({ kind: 'chat-delta', taskId: 'reply', text: '当前回答' })
      receive?.({ kind: 'chat-done', taskId: 'reply' })
      await vi.waitFor(() => expect(gateway.chatStart).toHaveBeenCalledTimes(2))
      if (summaryResult) receive?.({ kind: 'chat-delta', taskId: 'summary', text: summaryResult })
      if (summaryResult === null)
        receive?.({ kind: 'chat-error', taskId: 'summary', error: '供应商失败' })
      else receive?.({ kind: 'chat-done', taskId: 'summary' })
      await expect(pending).resolves.toEqual({ status: 'done' })
      const persisted = JSON.parse(saved.text ?? '{}')
      expect(persisted.messages.at(-1)).toMatchObject({
        role: 'assistant',
        completion: 'complete',
        content: '当前回答'
      })
      if (summaryResult?.trim()) {
        expect(persisted.summary).toBe(summaryResult)
        expect(persisted.messages).toHaveLength(withHistoricalImage ? 41 : 40)
        if (withHistoricalImage) expect(persisted.messages[0]).toEqual(history[0])
      } else {
        expect(persisted.summary).toBe('原有摘要必须保留')
        expect(persisted.messages).toHaveLength(42)
        expect(persisted.messages.slice(0, 2)).toEqual(history.slice(0, 2))
      }
      expect(gateway.chatStart).toHaveBeenCalledTimes(2)
      const summaryRequest = vi.mocked(gateway.chatStart).mock.calls[1][0]
      expect(summaryRequest.projectId).toBe(request.projectId)
      expect(summaryRequest.messages.some((message) => message.images?.length)).toBe(false)
    }
  )
})
