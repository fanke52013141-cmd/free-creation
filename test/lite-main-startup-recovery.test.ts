// Starts the actual Lite composition module, leaving native transport and disk/network
// effects mocked. This is intentionally distinct from isolated gateway registration.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '../src/shared/contracts'

const h = vi.hoisted(() => ({
  handlers: new Map<string, unknown>(),
  windows: [] as any[],
  resume: vi.fn(),
  showError: vi.fn(),
  quit: vi.fn(),
  seed: vi.fn(),
  step: vi.fn(),
  failure: vi.fn()
}))
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  class Window extends EventEmitter {
    dead = false
    isDestroyed = (): boolean => this.dead
    webContents = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      isDestroyed: () => this.dead,
      setWindowOpenHandler: vi.fn()
    })
    setMenu = vi.fn()
    show = vi.fn()
    loadFile = async (): Promise<void> => {
      this.emit('ready-to-show')
    }
    close = (): void => {
      this.dead = true
      this.emit('closed')
    }
    constructor() {
      super()
      h.windows.push(this)
    }
  }
  const app = Object.assign(new EventEmitter(), {
    whenReady: async () => {
      /* ready */
    },
    getAppPath: () => '/app',
    getPath: () => '/tmp',
    getVersion: () => '1',
    isPackaged: true,
    quit: h.quit
  })
  return {
    app,
    BrowserWindow: Window,
    Menu: {},
    shell: {},
    dialog: { showErrorBox: h.showError },
    net: { fetch: vi.fn() },
    ipcMain: {
      handle: (key: string, handler: unknown) => {
        if (h.handlers.has(key)) throw Error('Attempted to register a second handler')
        h.handlers.set(key, handler)
      },
      on: vi.fn()
    }
  }
})
vi.mock('../src/main/lite/startup-diagnostics', () => ({
  markLiteStartup: h.step,
  failLiteStartup: h.failure
}))
vi.mock('../src/main/media/desktop-protocol', () => ({ registerMediaProtocol: vi.fn() }))
vi.mock('../src/main/ipc/project.ipc', () => ({
  registerProjectIpc: vi.fn(),
  drainInFlightProjectSaves: vi.fn()
}))
vi.mock('../src/main/ipc/project-watcher', () => ({
  ProjectFileWatcher: class {
    stopWatching = vi.fn()
    notifyExternalWrite = vi.fn()
  }
}))
vi.mock('../src/main/ipc/library.ipc', () => ({ registerLibraryIpc: vi.fn() }))
vi.mock('../src/main/ipc/media.ipc', () => ({ registerMediaIpc: vi.fn() }))
vi.mock('../src/main/ipc/workspace-state.ipc', () => ({ registerWorkspaceStateIpc: vi.fn() }))
vi.mock('../src/main/ipc/window-chrome.ipc', () => ({
  registerWindowChromeIpc: vi.fn(),
  forwardWindowFullscreenState: vi.fn()
}))
vi.mock('../src/main/ipc/models.ipc', () => ({ registerModelIpc: vi.fn() }))
vi.mock('../src/main/ipc/node-pi.ipc', () => ({ registerNodePiIpc: vi.fn() }))
vi.mock('../src/main/ipc/diagnostics.ipc', () => ({
  initializeDesktopDiagnosticTransport: vi.fn(),
  registerDiagnosticsIpc: vi.fn(),
  reportDesktopLifecycleFallback: vi.fn(),
  setDiagnosticsService: vi.fn()
}))
vi.mock('../src/main/diagnostics/service', () => ({
  initDiagnosticsService: async () => ({ emit: vi.fn() })
}))
vi.mock('../src/main/diagnostics/gateway-events', () => ({
  setGatewayEventSink: vi.fn(),
  emitGatewayEvent: vi.fn()
}))
vi.mock('../src/main/diagnostics/renderer-shutdown', () => ({ drainRendererDiagnostics: vi.fn() }))
vi.mock('../src/main/gateway/image', () => ({ setImageNetworkFetch: vi.fn() }))
vi.mock('../src/main/gateway/qianwen-web-bridge', () => ({ closeQianwenBridge: vi.fn() }))
vi.mock('../src/main/gateway/providers.repo', () => ({
  bootstrapLegacyProvidersToCatalog: vi.fn(),
  saveProvider: h.seed
}))
vi.mock('../src/main/model-host/sqlite-model-host', () => ({ SqliteModelHost: class {} }))
vi.mock('../src/main/model-host/runtime', () => ({ createDesktopModelRuntime: vi.fn() }))
vi.mock('../src/main/store/process-lock', () => ({ acquireProcessLock: vi.fn() }))
vi.mock('../src/main/store/db', () => ({
  getDataDir: () => '/tmp',
  getDb: () => ({ prepare: () => ({ get: () => ({ present: true }) }) }),
  closeDb: vi.fn()
}))
vi.mock('../src/main/store/project-deletion', () => ({ recoverProjectDeletions: vi.fn() }))
vi.mock('../src/main/agent-access/reports', () => ({ registerLocalAgentTaskReports: vi.fn() }))
vi.mock('../src/main/gateway/chat', () => ({}))
vi.mock('../src/main/gateway/video', () => ({ resumePendingVideoTasks: h.resume }))
vi.mock('../src/main/gateway/provider-transfer', () => ({}))
vi.mock('../src/main/gateway/factory', () => ({ GatewayError: class extends Error {} }))
vi.mock('../src/main/gateway/provider-check', () => ({}))
vi.mock('../src/main/gateway/dreamina-cli', () => ({}))
vi.mock('../src/main/gateway/audio', () => ({}))
vi.mock('../src/main/gateway/voice', () => ({}))
vi.mock('../src/main/media/image-edit', () => ({}))
vi.mock('../src/main/gateway/generation-admission', () => ({}))
vi.mock('../src/main/ipc/generation-requests', () => ({}))

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  h.handlers.clear()
  h.windows.splice(0)
  h.resume.mockImplementation(async () => {
    // Recovery can only run against a real, live window, never before openWindow.
    expect(h.windows.filter((w) => !w.dead)).toHaveLength(1)
  })
})
afterEach(() => vi.unstubAllGlobals())

describe.each(['lite-image', 'lite-media'] as const)('actual %s desktop composition', (profile) => {
  it('registers gateway before first window, and never duplicates recovery or retargets old events', async () => {
    vi.stubGlobal('__CANVAS_LITE_EDITION__', profile)
    await import('../src/main/lite/index')
    await vi.waitFor(
      () => {
        if (h.failure.mock.calls[0]) throw h.failure.mock.calls[0][0]
        expect(h.showError).not.toHaveBeenCalled()
        expect(h.windows).toHaveLength(1)
      },
      { timeout: 1500 }
    )
    expect(h.handlers.has(IPC.gateway.chatStart)).toBe(true)
    expect(h.resume).toHaveBeenCalledTimes(profile === 'lite-image' ? 0 : 1)
    const first = h.windows[0]
    const recoveredSend = h.resume.mock.calls[0]?.[0]
    if (recoveredSend) {
      recoveredSend({ kind: 'video-error', taskId: 'synthetic-recovered' })
      expect(first.webContents.send).toHaveBeenCalledWith(IPC.gateway.event, {
        kind: 'video-error',
        taskId: 'synthetic-recovered'
      })
    }
    first.close()
    const { app } = await import('electron')
    app.emit('activate')
    await vi.waitFor(() => expect(h.windows).toHaveLength(2))
    expect(h.resume).toHaveBeenCalledTimes(profile === 'lite-image' ? 0 : 1)
    if (recoveredSend) {
      recoveredSend({ kind: 'video-error', taskId: 'late-prior-window' })
      expect(h.windows[1].webContents.send).not.toHaveBeenCalled()
    }
  })
})
