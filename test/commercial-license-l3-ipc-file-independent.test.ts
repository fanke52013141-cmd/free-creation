import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FILE_SIZE_LIMITS } from '../packages/license-protocol/src/index'
import type { LicenseService } from '../src/main/security/license/service'
import { IPC } from '../src/shared/contracts'

const fixture = vi.hoisted(() => ({
  path: '', append: null as Buffer | null, canceled: false,
  open: 0, reads: 0, readBytes: 0, wholeReads: 0,
  show: vi.fn(),
  window: { webContents: { mainFrame: { name: 'current' } }, isDestroyed: () => false },
  handlers: new Map<string, (event: unknown) => Promise<unknown>>()
}))
vi.mock('electron', () => ({
  app: { getVersion: () => 'test', quit: vi.fn() },
  dialog: {
    showOpenDialog: (...args: unknown[]) => {
      fixture.show(...args)
      return Promise.resolve({ canceled: fixture.canceled, filePaths: [fixture.path] })
    }
  },
  BrowserWindow: {
    fromWebContents: (sender: unknown) => sender === fixture.window.webContents ? fixture.window : null
  },
  ipcMain: { handle: (route: string, handler: (event: unknown) => Promise<unknown>) => fixture.handlers.set(route, handler) }
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: (...args: unknown[]) => {
      if (String(args[0]) === fixture.path) fixture.wholeReads++
      return Reflect.apply(actual.readFile, undefined, args)
    },
    open: async (...args: unknown[]) => {
      const handle = await Reflect.apply(actual.open, undefined, args) as Awaited<ReturnType<typeof actual.open>>
      if (String(args[0]) !== fixture.path) return handle
      fixture.open++
      return new Proxy(handle, {
        get(target, key) {
          const fn = Reflect.get(target, key, target) as unknown
          if (typeof fn !== 'function') return fn
          if (key === 'stat') return async (...options: unknown[]) => {
            const stat: unknown = await Reflect.apply(fn, target, options)
            const append = fixture.append
            fixture.append = null
            if (append) await actual.appendFile(fixture.path, append)
            return stat
          }
          if (key === 'read') return async (...options: unknown[]) => {
            fixture.reads++
            const result = await Reflect.apply(fn, target, options) as { bytesRead: number }
            fixture.readBytes += result.bytesRead
            return result
          }
          return (...options: unknown[]) => {
            if (key === 'readFile') fixture.wholeReads++
            return Reflect.apply(fn, target, options)
          }
        }
      })
    }
  }
})

const mockService = {
  importLicense: vi.fn(async () => ({ state: 'active' })),
  importChallenge: vi.fn(async () => ({ proofText: 'QA_ONLY', deviceSummary: 'QA_DEVICE' })),
  importRevocationPolicy: vi.fn(async () => ({ applied: true, sequence: 1 }))
}
const own = { sender: fixture.window.webContents, senderFrame: fixture.window.webContents.mainFrame }
const routes = [
  ['license', 'cslicense', IPC.license.importLicense, mockService.importLicense],
  ['challenge', 'cschallenge', IPC.license.importChallenge, mockService.importChallenge],
  ['policy', 'cspolicy', IPC.license.importPolicy, mockService.importRevocationPolicy]
] as const
function resetCounters(): void {
  fixture.open = fixture.reads = fixture.readBytes = fixture.wholeReads = 0
}
async function loadHarness(commercial: boolean): Promise<void> {
  vi.resetModules()
  vi.stubGlobal('__CANVAS_COMMERCIAL_OFFLINE__', commercial)
  vi.stubGlobal('__CANVAS_DISTRIBUTION__', false)
  vi.stubGlobal('__CANVAS_OWNER__', false)
  const ipc = await import('../src/main/ipc/license.ipc')
  ipc.setLicenseWindowForIpc(fixture.window as unknown as Electron.BrowserWindow)
  ipc.setLicenseServiceForIpc(mockService as unknown as LicenseService)
  ipc.registerLicenseIpc()
}
function unicodeAtLength(bytes: number): string {
  const tail = '中🌲'
  return 'a'.repeat(bytes - Buffer.byteLength(tail)) + tail
}

describe('L3 independent real-file bounds through actual license IPC (OS dialog and service double)', () => {
  let directory: string
  beforeEach(() => {
    vi.clearAllMocks()
    fixture.canceled = false
    fixture.append = null
    fixture.handlers.clear()
    resetCounters()
    directory = mkdtempSync(join(tmpdir(), 'fc-l3-license-ipc-'))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(directory, { recursive: true, force: true })
  })

  it.each(routes)('%s preserves multibyte UTF-8 at limit−1 and limit, rejects limit+1 before reading', async (kind, suffix, channel, downstream) => {
    await loadHarness(true)
    const call = fixture.handlers.get(channel)!
    fixture.path = join(directory, 'selected.' + suffix)
    const limit = FILE_SIZE_LIMITS[kind]
    for (const count of [limit - 1, limit]) {
      const text = unicodeAtLength(count)
      writeFileSync(fixture.path, text, 'utf8')
      resetCounters()
      downstream.mockClear()
      expect(await call(own)).toMatchObject({ ok: true })
      expect(downstream).toHaveBeenCalledExactlyOnceWith(text)
      expect(fixture.open).toBe(1)
      expect(fixture.wholeReads).toBe(0)
      expect(fixture.readBytes).toBe(count)
    }
    writeFileSync(fixture.path, unicodeAtLength(limit + 1))
    resetCounters()
    downstream.mockClear()
    const response = await call(own)
    expect(response).toMatchObject({ ok: false, error: { code: 'FILE_TOO_LARGE' } })
    expect(JSON.stringify(response)).not.toContain(directory)
    expect(downstream).not.toHaveBeenCalled()
    expect(fixture.reads + fixture.wholeReads).toBe(0)
  })

  it('rejects an appended file using no more than max+1 bytes, never reopening or bulk reading', async () => {
    await loadHarness(true)
    fixture.path = join(directory, 'changing.cslicense')
    writeFileSync(fixture.path, unicodeAtLength(FILE_SIZE_LIMITS.license))
    fixture.append = Buffer.alloc(512, 0x61)
    expect(await fixture.handlers.get(IPC.license.importLicense)!(own)).toMatchObject({
      ok: false, error: { code: 'FILE_TOO_LARGE' }
    })
    expect(fixture.append).toBeNull()
    expect(fixture.open).toBe(1)
    expect(fixture.wholeReads).toBe(0)
    expect(fixture.readBytes).toBe(FILE_SIZE_LIMITS.license + 1)
    expect(mockService.importLicense).not.toHaveBeenCalled()
  })

  it('rejects invalid UTF-8, nonregular/missing files and foreign frames; cancellation reads nothing', async () => {
    await loadHarness(true)
    const call = fixture.handlers.get(IPC.license.importLicense)!
    fixture.path = join(directory, 'invalid.cslicense')
    writeFileSync(fixture.path, Buffer.from([0xc3, 0x28]))
    expect(await call(own)).toMatchObject({ ok: false, error: { code: 'JSON_MALFORMED' } })
    fixture.path = join(directory, 'not-a-file.cslicense')
    mkdirSync(fixture.path)
    expect(await call(own)).toMatchObject({ ok: false, error: { code: 'LICENSE_FILE_NOT_REGULAR' } })
    fixture.path = join(directory, 'absent.cslicense')
    expect(await call(own)).toMatchObject({ ok: false, error: { code: 'LICENSE_FILE_UNREADABLE' } })
    resetCounters()
    fixture.show.mockClear()
    expect(await call({ ...own, senderFrame: {} })).toMatchObject({ ok: false, error: { code: 'LICENSE_WINDOW_ONLY' } })
    expect(fixture.show).not.toHaveBeenCalled()
    fixture.canceled = true
    expect(await call(own)).toMatchObject({ ok: true, data: { imported: false } })
    expect(fixture.open + fixture.reads + fixture.wholeReads).toBe(0)
    expect(mockService.importLicense).not.toHaveBeenCalled()
  })

  it('keeps legacy import behavior unchanged', async () => {
    await loadHarness(false)
    fixture.path = join(directory, 'legacy.cslicense')
    const text = '{"license":"legacy-route-fixture"}'
    writeFileSync(fixture.path, text)
    expect(await fixture.handlers.get(IPC.license.importLicense)!(own)).toMatchObject({ ok: true })
    expect(mockService.importLicense).toHaveBeenCalledExactlyOnceWith(text)
    expect(fixture.open).toBe(0)
  })
})
