// Real gateway handler registration, isolated Electron sink and provider transport.
// No generated media, provider calls, database writes or renderer required.
import { beforeEach, expect, it, vi } from 'vitest'
import { IPC } from '../src/shared/contracts'
import type { BrowserWindow } from 'electron'
const state = vi.hoisted(() => ({
  edition: 'media' as 'image' | 'media' | 'full',
  handlers: new Map<string, (...args: any[]) => unknown>(),
  recover: vi.fn(async (_sink: (event: unknown) => void) => {})
}))
vi.mock('../src/shared/edition', async (original) => ({
  ...(await original<typeof import('../src/shared/edition')>()),
  get LITE_EDITION() {
    return state.edition !== 'full'
  },
  get LITE_IMAGE_EDITION() {
    return state.edition === 'image'
  },
  get LITE_MEDIA_EDITION() {
    return state.edition === 'media'
  }
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => unknown) =>
      state.handlers.set(channel, handler)
  },
  shell: {},
  dialog: {},
  app: {}
}))
vi.mock('../src/main/gateway/chat', () => ({}))
vi.mock('../src/main/gateway/video', () => ({ resumePendingVideoTasks: state.recover }))
vi.mock('../src/main/gateway/providers.repo', () => ({}))
vi.mock('../src/main/gateway/provider-transfer', () => ({}))
vi.mock('../src/main/gateway/factory', () => ({ GatewayError: class extends Error {} }))
vi.mock('../src/main/gateway/provider-check', () => ({}))
vi.mock('../src/main/gateway/dreamina-cli', () => ({}))
vi.mock('../src/main/gateway/qianwen-web-bridge', () => ({}))
vi.mock('../src/main/gateway/image', () => ({}))
vi.mock('../src/main/gateway/audio', () => ({}))
vi.mock('../src/main/gateway/voice', () => ({}))
vi.mock('../src/main/media/image-edit', () => ({}))
vi.mock('../src/main/gateway/generation-admission', () => ({}))
vi.mock('../src/main/ipc/generation-requests', () => ({}))
beforeEach(() => {
  vi.resetModules()
  state.handlers.clear()
  state.recover.mockClear()
})
function win() {
  return { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: vi.fn() } }
}
it('image: registers gateway before the first BrowserWindow and never attempts video recovery', async () => {
  state.edition = 'image'
  const { registerGatewayIpc } = await import('../src/main/ipc/gateway.ipc')
  let window: ReturnType<typeof win> | null = null
  const recover = registerGatewayIpc(() => window as unknown as BrowserWindow, undefined, {
    deferVideoRecovery: true
  })
  expect(state.handlers.has(IPC.gateway.chatStart)).toBe(true)
  expect(state.handlers.has(IPC.gateway.imageGenerate)).toBe(true)
  expect(state.handlers.has(IPC.gateway.videoSubmit)).toBe(false)
  expect(state.recover).not.toHaveBeenCalled()
  window = win()
  await recover()
  expect(state.recover).not.toHaveBeenCalled()
})
it('media: registration no longer throws before the window exists; recover once with the first real owner, not later windows', async () => {
  state.edition = 'media'
  const { registerGatewayIpc } = await import('../src/main/ipc/gateway.ipc')
  let window: ReturnType<typeof win> | null = null
  const recover = registerGatewayIpc(() => window as unknown as BrowserWindow, undefined, {
    deferVideoRecovery: true
  })
  expect(state.handlers.has(IPC.gateway.videoSubmit)).toBe(true)
  expect(state.recover).not.toHaveBeenCalled()
  await expect(recover()).rejects.toThrow('GATEWAY_WINDOW_UNAVAILABLE')
  expect(state.recover).not.toHaveBeenCalled()
  const first = win()
  window = first
  await recover()
  const emit = state.recover.mock.calls[0][0]
  const event = { kind: 'video-progress' }
  emit(event)
  expect(first.webContents.send).toHaveBeenCalledWith(IPC.gateway.event, event)
  const replacement = win()
  window = replacement
  await recover()
  emit(event)
  expect(state.recover).toHaveBeenCalledTimes(1)
  expect(first.webContents.send).toHaveBeenCalledTimes(1)
  expect(replacement.webContents.send).not.toHaveBeenCalled()
})
it('full default behavior still immediately recovers against its existing window', async () => {
  state.edition = 'full'
  const { registerGatewayIpc } = await import('../src/main/ipc/gateway.ipc')
  const owner = win()
  registerGatewayIpc(owner as unknown as BrowserWindow)
  expect(state.recover).toHaveBeenCalledTimes(1)
  const event = { kind: 'video-completed' }
  state.recover.mock.calls[0][0](event)
  expect(owner.webContents.send).toHaveBeenCalledWith(IPC.gateway.event, event)
})
