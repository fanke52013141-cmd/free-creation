import { expect, it, vi } from 'vitest'
import type { NodeExecutionContext } from '../src/shared/engine/executor-types'
import type { GatewayClient } from '../src/shared/engine/gateway-client'
import type { GatewayEvent } from '../src/shared/contracts'
import type { ProviderSummary } from '../src/shared/types'
import { chatExecutor } from '../src/shared/engine/executors/chat'
import { parseChat } from '../src/shared/engine/chat-data'

const provider = {
  id: 'provider-1',
  name: 'fixture',
  specId: 'relay',
  baseURL: 'https://example.invalid',
  hasApiKey: true,
  createdAt: 0,
  models: [{ id: 'text-model', name: 'fixture', modality: 'text', providerId: 'provider-1' }]
} as ProviderSummary

it.each([
  ['zero output completion', []],
  ['whitespace-only', [{ kind: 'chat-delta', taskId: 'fixture-chat', text: ' \n' }]],
  ['reasoning-only', [{ kind: 'chat-reasoning', taskId: 'fixture-chat', text: 'thinking' }]]
] as const)(
  'rejects %s instead of treating an empty assistant turn as success',
  async (_label, parts) => {
    let receive: ((event: GatewayEvent) => void) | undefined
    const taskId = 'fixture-chat'
    const gateway = {
      chatStart: vi.fn().mockResolvedValue({ ok: true, data: { taskId } }),
      chatCancel: vi.fn(),
      onEvent: vi.fn((listener) => {
        receive = listener
        return () => undefined
      })
    } as unknown as GatewayClient
    let text = JSON.stringify({
      modelKey: 'provider-1::text-model',
      messages: [{ role: 'user', content: '你好' }]
    })
    const ctx = {
      shape: { props: { text } },
      inputs: new Map(),
      providers: [provider],
      signal: { cancelled: false },
      gateway,
      updateProps: (patch: { text?: string }) => {
        if (patch.text) text = patch.text
      }
    } as unknown as NodeExecutionContext
    const pending = chatExecutor(ctx)
    await vi.waitFor(() => expect(receive).toBeTypeOf('function'))
    for (const part of parts) receive?.({ ...part })
    receive?.({ kind: 'chat-done', taskId })
    await expect(pending).resolves.toEqual({ status: 'failed', reason: '模型返回为空' })
    const messages = parseChat(text).messages
    expect(messages[0]).toMatchObject({ role: 'user', content: '你好' })
    expect(messages.some((m) => m.role === 'assistant' && m.completion === 'complete')).toBe(false)
    expect(gateway.chatStart).toHaveBeenCalledTimes(1)
  }
)
