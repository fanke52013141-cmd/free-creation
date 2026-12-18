import { expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, any>(),
  emitters: [] as Array<(e: unknown) => void>,
  showMessageBox: vi.fn()
}))
vi.mock('electron', () => ({
  ipcMain: { handle: (k: string, f: any) => mocks.handlers.set(k, f) },
  shell: {},
  dialog: { showMessageBox: mocks.showMessageBox },
  app: {}
}))
vi.mock('../src/main/gateway/chat', () => ({
  cancelChat: vi.fn(() => true),
  startChat: (emit: any) => {
    mocks.emitters.push(emit)
    emit({ kind: 'completed' })
    return 'demo-chat'
  }
}))
vi.mock('../src/main/gateway/video', () => ({ resumePendingVideoTasks: () => {} }))
vi.mock('../src/main/gateway/providers.repo', () => ({}))
vi.mock('../src/main/gateway/provider-transfer', () => ({}))
vi.mock('../src/main/gateway/factory', () => ({ GatewayError: class extends Error {} }))
vi.mock('../src/main/gateway/provider-check', () => ({}))
vi.mock('../src/main/gateway/dreamina-cli', () => ({}))
vi.mock('../src/main/gateway/image', () => ({}))
vi.mock('../src/main/gateway/audio', () => ({
  generateSpeechToAsset: (_input: unknown, confirm: (at: number) => Promise<boolean>) => confirm(0)
}))
vi.mock('../src/main/gateway/voice', () => ({}))
vi.mock('../src/main/media/image-edit', () => ({}))
import { registerGatewayIpc } from '../src/main/ipc/gateway.ipc'
import { IPC } from '../src/shared/contracts'

it('requires a current desktop frame and a fresh native decision before releasing an unknown speech task', async () => {
  const frame = {}
  const owner = { isDestroyed: () => false, webContents: { mainFrame: frame } }
  let current = owner
  registerGatewayIpc(() => current as never)
  const speech = mocks.handlers.get(IPC.gateway.speechGenerate)
  const sender = { sender: owner.webContents, senderFrame: frame }
  mocks.showMessageBox.mockResolvedValueOnce({ response: 1 })
  expect(await speech(sender, {})).toEqual({ ok: true, data: false })
  expect(await speech({ ...sender, senderFrame: {} }, {})).toEqual({ ok: true, data: false })
  mocks.showMessageBox.mockResolvedValueOnce({ response: 0 })
  expect(await speech(sender, {})).toEqual({ ok: true, data: true })
  mocks.showMessageBox.mockImplementationOnce(async () => {
    current = { ...owner }
    return { response: 0 }
  })
  expect(await speech(sender, {})).toEqual({ ok: true, data: false })
})
it('A-20: after window replacement route only the new chat to the new owner', () => {
  let destroyed = false
  const a = { isDestroyed: () => destroyed, webContents: { send: vi.fn() } }
  const b = { isDestroyed: () => false, webContents: { send: vi.fn() } }
  let current = a
  registerGatewayIpc(() => current as never)
  const chat = mocks.handlers.get(IPC.gateway.chatStart)
  const first = chat({ sender: a.webContents }, {})
  expect(first.ok).toBe(true)
  destroyed = true
  current = b
  mocks.emitters[0]({ kind: 'late' })
  expect(chat({ sender: a.webContents }, {}).ok).toBe(false)
  const next = chat({ sender: b.webContents }, {})
  expect(next.ok).toBe(true)
  expect(a.webContents.send).toHaveBeenCalledTimes(1)
  expect(b.webContents.send).toHaveBeenCalledTimes(1)
  expect(mocks.emitters).toHaveLength(2)
})

it('A-20: a disabled pending bind closes before one authorized replacement can start', async () => {
  const { LocalAccessLifecycle } = await import('../src/main/agent-access/server-lifecycle')
  const first = Promise.withResolvers<{ close: () => void }>()
  const old = { close: vi.fn() },
    next = { close: vi.fn() }
  const start = vi
    .fn()
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(async () => {
      expect(old.close).toHaveBeenCalledTimes(1)
      return next
    })
  const report = vi.fn()
  const lifecycle = new LocalAccessLifecycle(start, report)
  const initial = lifecycle.enable()
  expect(lifecycle.enable()).toBe(initial)
  lifecycle.disable()
  const reactivated = lifecycle.enable()
  expect(start).toHaveBeenCalledTimes(1)
  first.resolve(old)
  await Promise.all([initial, reactivated])
  await lifecycle.enable()
  expect(start).toHaveBeenCalledTimes(2)
  expect(report.mock.calls).toEqual([[true]])
  lifecycle.disable()
  lifecycle.disable()
  expect(next.close).toHaveBeenCalledTimes(1)
})

it('only the active top-level frame can start a Pi node or cancel gateway requests', () => {
  const frame = {}
  const owner = { isDestroyed: () => false, webContents: { mainFrame: frame, send: vi.fn() } }
  registerGatewayIpc(() => owner as never)
  const chat = mocks.handlers.get(IPC.gateway.chatStart)
  const cancel = mocks.handlers.get(IPC.gateway.chatCancel)
  const request = { nodeAgent: { kind: 'chat' } }
  const startCount = mocks.emitters.length
  for (const event of [
    { sender: owner.webContents, senderFrame: null },
    { sender: owner.webContents, senderFrame: {} },
    { sender: { mainFrame: frame }, senderFrame: frame }
  ]) {
    expect(chat(event, request).ok).toBe(false)
    expect(cancel(event, { taskId: 'demo-chat' }).ok).toBe(false)
  }
  expect(mocks.emitters).toHaveLength(startCount)
  const event = { sender: owner.webContents, senderFrame: frame }
  expect(chat(event, request).ok).toBe(true)
  expect(cancel(event, { taskId: 'demo-chat' }).ok).toBe(true)
  expect(mocks.emitters).toHaveLength(startCount + 1)
})
