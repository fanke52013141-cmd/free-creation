import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import type { GatewayClient } from '../src/shared/engine/gateway-client'
import type { GatewayEvent } from '../src/shared/contracts'
import { CHAT_CANCEL_SETTLEMENT_MS, waitForChat } from '../src/shared/engine/helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

function setup() {
  let send!: (event: GatewayEvent) => void
  let ack!: (value: unknown) => void
  const off = vi.fn()
  const chatCancel = vi.fn()
  const onProgress = vi.fn()
  const gateway = {
    onEvent: (fn: typeof send) => {
      send = fn
      return off
    },
    chatStart: () =>
      new Promise((resolve) => {
        ack = resolve
      }),
    chatCancel
  } as unknown as GatewayClient
  const signal = { cancelled: false }
  const pending = waitForChat(gateway, {} as never, signal, onProgress)
  return {
    pending,
    send,
    off,
    chatCancel,
    onProgress,
    signal,
    ack: () => ack({ ok: true, data: { taskId: 'mine' } })
  }
}

it('replays only this conversation and preserves the original pre-ack failure', async () => {
  const test = setup()
  test.send({ taskId: 'other', kind: 'chat-delta', text: 'other conversation' })
  test.send({ taskId: 'mine', kind: 'chat-delta', text: 'mine' })
  test.send({ taskId: 'mine', kind: 'chat-error', error: 'original' })
  test.ack()
  await expect(test.pending).rejects.toThrow('original')
  expect(test.onProgress.mock.calls).toEqual([[{ text: 'mine', reasoning: '' }]])
  expect(test.off).toHaveBeenCalledOnce()
  expect(test.chatCancel).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('expires a missing start reply and cancels exactly once if its ID arrives late', async () => {
  const test = setup()
  const rejected = expect(test.pending).rejects.toThrow('首条响应超时')
  await vi.advanceTimersByTimeAsync(120_000)
  await rejected
  test.ack()
  await vi.advanceTimersByTimeAsync(0)
  expect(test.chatCancel.mock.calls).toEqual([['mine']])
  expect(test.off).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('releases subscriptions after idle and hard time limits', async () => {
  for (const continuouslyActive of [true, false]) {
    const test = setup()
    test.ack()
    test.send({ taskId: 'mine', kind: 'chat-delta', text: 'first' })
    const rejected = expect(test.pending).rejects.toThrow(
      continuouslyActive ? '等待超时' : '长时间没有响应'
    )
    if (continuouslyActive) {
      for (let i = 0; i < 11; i++) {
        await vi.advanceTimersByTimeAsync(4 * 60_000)
        test.send({ taskId: 'mine', kind: 'chat-delta', text: 'still here' })
      }
    }
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await rejected
    expect(test.chatCancel).toHaveBeenCalledOnce()
    expect(test.off).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  }
})

it('an explicit cancel keeps the local admission until a delayed start reply is settled', async () => {
  const test = setup()
  let settled = false
  void test.pending.catch(() => {
    settled = true
  })
  test.signal.cancelled = true
  await vi.advanceTimersByTimeAsync(400)
  expect(settled).toBe(false)
  expect(test.off).toHaveBeenCalledOnce()
  test.ack()
  await expect(test.pending).rejects.toThrow('已取消')
  expect(test.chatCancel.mock.calls).toEqual([['mine']])
  expect(vi.getTimerCount()).toBe(0)
})

it('an unresolved cancel receipt cannot stall the provider slot forever; a late ID is still cancelled', async () => {
  const test = setup()
  const rejected = expect(test.pending).rejects.toThrow('已取消')
  test.signal.cancelled = true
  await vi.advanceTimersByTimeAsync(400 + CHAT_CANCEL_SETTLEMENT_MS)
  await rejected
  expect(test.chatCancel).not.toHaveBeenCalled()
  test.ack()
  await vi.advanceTimersByTimeAsync(0)
  expect(test.chatCancel.mock.calls).toEqual([['mine']])
  expect(test.off).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('a local admission wait can exceed the first-token timeout without cancelling an unsent chat', async () => {
  const test = setup()
  test.send({ taskId: 'mine', kind: 'chat-queue', phase: 'queued' })
  test.ack()
  await vi.advanceTimersByTimeAsync(180000)
  expect(test.chatCancel).not.toHaveBeenCalled()
  test.send({ taskId: 'mine', kind: 'chat-queue', phase: 'admitted' })
  const rejected = expect(test.pending).rejects.toThrow('首条响应超时')
  await vi.advanceTimersByTimeAsync(120001)
  await rejected
  expect(test.chatCancel).toHaveBeenCalledOnce()
})
