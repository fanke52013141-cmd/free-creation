import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect, vi, afterEach } from 'vitest'
import { IPC } from '../src/shared/contracts'
import {
  ACCESS_TASK_REPORT,
  ACCESS_DESKTOP_REPLY,
  ACCESS_DESKTOP_COMMIT
} from '../src/shared/agent-access/desktop'
import { CommercialDesktop } from '../src/main/security/license/commercial-desktop'
import {
  bindCommercialDesktop,
  businessMediaAllowed,
  ipcMain
} from '../src/main/security/license/business-ipc'
import {
  assertLicenseActive,
  setLicenseGateService,
  setCommercialBusinessSuspended
} from '../src/main/security/license/gate'
import { receipts } from './harness/commercial-license/synthetic-receipts'

const native = vi.hoisted(() => ({
  routes: new Map<string, (event: unknown, input: unknown) => unknown>(),
  pauseRead: null as null | (() => Promise<void>),
  failRename: false,
  simulateCollision: false
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, listener: (event: unknown, input: unknown) => unknown) =>
      native.routes.set(channel, listener),
    on: (channel: string, listener: (event: unknown, input: unknown) => unknown) =>
      native.routes.set(channel, listener)
  },
  dialog: {}
}))
vi.mock('../src/shared/edition', async (original) => ({
  ...(await original<typeof import('../src/shared/edition')>()),
  COMMERCIAL_OFFLINE_EDITION: true
}))
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]).endsWith('commercial-license.json') && native.pauseRead)
        await native.pauseRead()
      return fs.readFile(...args)
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      if (native.simulateCollision && String(args[0]).includes('.tmp-')) {
        await fs.writeFile(args[0], 'other-process-placeholder', { flag: 'wx' })
      }
      return fs.open(...args)
    },
    rename: async (...args: Parameters<typeof fs.rename>) => {
      if (String(args[1]).endsWith('commercial-license.json') && native.failRename)
        throw new Error('SYNTHETIC_RENAME_IO')
      return fs.rename(...args)
    }
  }
})

const dirs: string[] = []
function browser() {
  const frame = { detached: false, url: 'file:///local/index.html', isDestroyed: () => false }
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    focusedFrame: frame,
    isDestroyed: () => false
  })
  return Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => false,
    setEnabled: vi.fn(),
    hide: vi.fn()
  })
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'synthetic-license-qa-'))
  dirs.push(dir)
  const file = join(dir, 'commercial-license.json')
  const authority = receipts(dir)
  const license = await authority.issue(1)
  const service = authority.boot()
  await service.importLicense(license.text)
  setLicenseGateService(service)
  const window = browser()
  const own = { sender: window.webContents, senderFrame: window.webContents.mainFrame }
  const stop = vi.fn()
  const suspend = vi.fn()
  const resume = vi.fn()
  const close = Promise.withResolvers<void>()
  const reopen = vi.fn()
  const desktop = new CommercialDesktop({
    service,
    vault: { suspend, resume },
    currentWindow: () => window as unknown as Electron.BrowserWindow,
    currentProject: () => 'p-a',
    expectedPage: 'file:///local/index.html',
    quitting: () => false,
    stopLocalAccess: stop,
    retireWindow: () => close.promise,
    waitForActivation: async () => false,
    reopen,
    quit: vi.fn()
  })
  return {
    dir,
    file,
    authority,
    license,
    service,
    window,
    own,
    desktop,
    stop,
    suspend,
    resume,
    close,
    reopen
  }
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  native.pauseRead = null
  native.simulateCollision = false
  native.failRename = false
  setLicenseGateService(null)
  setCommercialBusinessSuspended(false)
})

it('guards every named business contract when locked, plus all three local-access replies; only allows existing-document synchronous close and diagnostics', async () => {
  const f = await setup()
  const sections = Object.entries(IPC).filter(([name]) => name !== 'license')
  const namedChannels = (value: unknown): string[] => {
    if (typeof value === 'string') return [value]
    if (!value || typeof value !== 'object') return []
    return Object.values(value).flatMap(namedChannels)
  }
  const channels = new Set([
    ...sections.flatMap(([, group]) => namedChannels(group)),
    ACCESS_TASK_REPORT,
    ACCESS_DESKTOP_REPLY,
    ACCESS_DESKTOP_COMMIT
  ])
  expect(channels.size).toBeGreaterThanOrEqual(211)
  for (const keyChannel of Object.values(IPC.gateway.keys))
    expect(channels.has(keyChannel)).toBe(true)
  const sync = new Set<string>([IPC.project.saveSync, IPC.project.saveRecoveryCopySync])
  const notify = new Set<string>([...sync, ACCESS_TASK_REPORT, ACCESS_DESKTOP_REPLY])
  const hit = vi.fn()
  for (const ch of channels) {
    if (notify.has(ch))
      ipcMain.on(ch, () => {
        hit(ch)
      })
    else
      ipcMain.handle(ch, () => {
        hit(ch)
      })
  }
  for (const route of native.routes.values()) route({ ...f.own }, { id: 'p-a' })
  expect(hit).not.toHaveBeenCalled()
  bindCommercialDesktop(f.desktop)
  for (const route of native.routes.values()) route({ ...f.own }, { id: 'p-a' })
  expect(hit).toHaveBeenCalledTimes(channels.size)
  hit.mockClear()
  const imposter = browser()
  for (const route of native.routes.values()) {
    route(
      { sender: imposter.webContents, senderFrame: imposter.webContents.mainFrame },
      { id: 'p-a' }
    )
    route({ sender: f.own.sender, senderFrame: imposter.webContents.mainFrame }, { id: 'p-a' })
  }
  expect(hit).not.toHaveBeenCalled()
  const policy = f.authority.policy([f.authority.certId], 1, 'issuer-revocations')
  await f.service.importRevocationPolicy(policy)
  expect(f.service.snapshot.state).toBe('locked')
  expect(f.stop).toHaveBeenCalledOnce()
  expect(businessMediaAllowed()).toBe(false)
  expect(() => assertLicenseActive('gateway.chat')).toThrow()
  for (const [ch, route] of native.routes) {
    const event = { ...f.own, returnValue: undefined }
    const result = route(event, { id: 'p-b' })
    if (sync.has(ch))
      expect(event.returnValue).toMatchObject({ ok: false, error: { code: 'LICENSE_REQUIRED' } })
    else if (notify.has(ch)) expect(result).toBeUndefined()
    else if (ch === IPC.windowChrome.setFullscreen) expect(result).toBe(false)
    else if (ch !== IPC.diagnostics.event)
      expect(result).toMatchObject({ ok: false, error: { code: 'LICENSE_REQUIRED' } })
  }
  expect(hit.mock.calls).toEqual([[IPC.diagnostics.event]])
  hit.mockClear()
  for (const route of native.routes.values()) route({ ...f.own }, { id: 'p-a' })
  expect(hit.mock.calls.map((x) => x[0]).sort()).toEqual([IPC.diagnostics.event, ...sync].sort())
  hit.mockClear()
  f.close.resolve()
  await vi.waitFor(() => {
    const e = { ...f.own, returnValue: undefined }
    native.routes.get(IPC.project.saveSync)!(e, { id: 'p-a' })
    expect(e.returnValue).toMatchObject({ ok: false, error: { code: 'LICENSE_REQUIRED' } })
  })
  expect(f.reopen).not.toHaveBeenCalled()
  expect(f.stop).toHaveBeenCalledOnce()
})

it('stale before commit leaves the old active receipt and no discarded policy temp file', async () => {
  const f = await setup()
  const oldBytes = readFileSync(f.file)
  const oldNames = readdirSync(f.dir)
  const policy = f.authority.policy([f.license.id])
  let seenTemp = false
  const current = () => {
    seenTemp = readdirSync(f.dir).some((name) => name.startsWith('.tmp-'))
    return !seenTemp
  }
  await expect(f.service.importRevocationPolicy(policy, current)).rejects.toThrow()
  expect(seenTemp).toBe(true)
  expect(readFileSync(f.file)).toEqual(oldBytes)
  expect(f.desktop.canStartWork()).toBe(true)
  expect((await f.authority.boot().evaluateOnBoot()).state).toBe('active')
  expect(readdirSync(f.dir)).toEqual(oldNames)
})

it('an interrupted rename keeps the original state intact without leaving staged license bytes behind', async () => {
  const f = await setup()
  const oldBytes = readFileSync(f.file)
  const oldNames = readdirSync(f.dir)
  native.failRename = true
  await expect(
    f.service.importRevocationPolicy(f.authority.policy([f.license.id]))
  ).rejects.toMatchObject({ code: 'ACTIVATION_STORE_FAILED' })
  native.failRename = false
  expect(readFileSync(f.file)).toEqual(oldBytes)
  expect(f.desktop.canStartWork()).toBe(true)
  expect(readdirSync(f.dir)).toEqual(oldNames)
})

it('a queued resume immediately blocks new business work even if a harmless replay is pending behind slow IO', async () => {
  const f = await setup()
  const policy = f.authority.policy([randomUUID()])
  await f.service.importRevocationPolicy(policy)
  expect(f.desktop.canStartWork()).toBe(true)
  const waiting = Promise.withResolvers<void>()
  const io = Promise.withResolvers<void>()
  native.pauseRead = async () => {
    native.pauseRead = null
    waiting.resolve()
    await io.promise
  }
  const replay = f.service.importRevocationPolicy(policy)
  await waiting.promise
  const resume = f.service.evaluateOnBoot('resume')
  const immediate = f.service.snapshot.state
  await new Promise<void>((resolve) => setImmediate(resolve))
  const whileQueued = f.desktop.canStartWork()
  io.resolve()
  await replay
  await resume
  expect(f.desktop.canStartWork()).toBe(true)
  expect(whileQueued).toBe(false)
  expect(immediate).toBe('checking')
})

it('an unreadable active receipt fails closed after resume and preserves both corrupt original and unrelated project', async () => {
  const f = await setup()
  const project = join(f.dir, 'project.json')
  writeFileSync(project, 'synthetic-project-original')
  writeFileSync(f.file, '{')
  const snapshot = await f.service.evaluateOnBoot('resume')
  expect(snapshot.state).toBe('locked')
  expect(f.desktop.canStartWork()).toBe(false)
  expect(f.stop).toHaveBeenCalledOnce()
  expect(f.suspend).toHaveBeenCalled()
  expect(f.resume).not.toHaveBeenCalled()
  expect(readFileSync(f.file, 'utf8')).toBe('{')
  expect(readFileSync(project, 'utf8')).toBe('synthetic-project-original')
})

it('a failed exclusive open must not clean up the other writer’s file', async () => {
  const f = await setup()
  const original = readFileSync(f.file)
  native.simulateCollision = true
  await expect(
    f.service.importRevocationPolicy(f.authority.policy([f.license.id]))
  ).rejects.toMatchObject({ code: 'ACTIVATION_STORE_FAILED' })
  const tmp = readdirSync(f.dir).filter((name) => name.startsWith('.tmp-'))
  expect(tmp).toHaveLength(1)
  expect(readFileSync(join(f.dir, tmp[0]), 'utf8')).toBe('other-process-placeholder')
  expect(readFileSync(f.file)).toEqual(original)
  expect(f.desktop.canStartWork()).toBe(true)
})

it('overlapping wakes cannot briefly resume the vault or business between checks', async () => {
  const f = await setup()
  const firstWaiting = Promise.withResolvers<void>(),
    firstIo = Promise.withResolvers<void>()
  native.pauseRead = async () => {
    native.pauseRead = null
    firstWaiting.resolve()
    await firstIo.promise
  }
  const first = f.service.evaluateOnBoot('resume')
  await firstWaiting.promise
  expect(f.suspend).toHaveBeenCalledOnce()
  const second = f.service.evaluateOnBoot('resume')
  expect(f.suspend).toHaveBeenCalledTimes(2)
  expect(() => assertLicenseActive('agent.access.dispatch')).toThrow()
  firstIo.resolve()
  expect((await first).state).toBe('checking')
  // If the second verification is already running we still must see no intermediate active event.
  expect(f.resume).not.toHaveBeenCalled()
  expect(f.desktop.canStartWork()).toBe(false)
  expect(f.service.snapshot.state).toBe('checking')
  await second
  expect(f.resume).toHaveBeenCalledOnce()
  expect(f.desktop.canStartWork()).toBe(true)
  expect(f.stop).not.toHaveBeenCalled()
})

it('an earlier commercial activation cannot publish or return an active state over a queued wake', async () => {
  const f = await setup()
  const replacement = await f.authority.issue(2)
  const waiting = Promise.withResolvers<void>()
  const io = Promise.withResolvers<void>()
  native.pauseRead = async () => {
    native.pauseRead = null
    waiting.resolve()
    await io.promise
  }
  const activation = f.service.importLicense(replacement.text)
  await waiting.promise
  const resume = f.service.evaluateOnBoot('resume')
  io.resolve()
  expect((await activation).state).toBe('checking')
  expect(f.resume).not.toHaveBeenCalled()
  expect(f.desktop.canStartWork()).toBe(false)
  expect(await resume).toMatchObject({ state: 'active', licenseId: replacement.id })
  expect(f.resume).toHaveBeenCalledOnce()
  expect(f.desktop.canStartWork()).toBe(true)
})
