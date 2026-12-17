import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.resetModules()
  vi.doUnmock('electron')
  vi.doUnmock('@electron-toolkit/preload')
  vi.doUnmock('../src/shared/edition')
})

it.each([
  { paid: true, isolated: true, expected: ['api'] },
  { paid: true, isolated: false, expected: [] },
  { paid: false, isolated: true, expected: ['api', 'electron'] },
  { paid: false, isolated: false, expected: ['api', 'electron'] }
])(
  'development env must not expose generic IPC or fallback on a paid profile: %o',
  async ({ paid, isolated, expected }) => {
    const exposed: string[] = []
    vi.doMock('electron', () => ({
      contextBridge: {
        exposeInMainWorld: (key: string) => {
          exposed.push(key)
        }
      },
      ipcRenderer: { invoke: vi.fn(), sendSync: vi.fn(), on: vi.fn(), off: vi.fn() },
      webUtils: { getPathForFile: () => '' }
    }))
    vi.doMock('@electron-toolkit/preload', () => ({ electronAPI: {} }))
    vi.doMock('../src/shared/edition', async (original) => ({
      ...(await original<typeof import('../src/shared/edition')>()),
      COMMERCIAL_OFFLINE_EDITION: paid
    }))
    const host = globalThis as unknown as Record<string, unknown>
    const previous = { process: host.process, window: host.window }
    const page = {}
    try {
      host.process = { contextIsolated: isolated, env: { NODE_ENV: 'development' } }
      host.window = page
      await import('../src/preload/index')
    } finally {
      host.process = previous.process
      host.window = previous.window
    }
    expect(exposed).toEqual(isolated ? expected : [])
    expect(Object.keys(page)).toEqual(isolated ? [] : expected)
  }
)
