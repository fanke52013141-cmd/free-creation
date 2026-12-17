import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { IPC } from '../src/shared/contracts'
import { receipts } from './harness/commercial-license/synthetic-receipts'
import {
  CommercialDesktop,
  retireCommercialWindow
} from '../src/main/security/license/commercial-desktop'
import {
  assertLicenseActive,
  setLicenseGateService,
  setCommercialBusinessSuspended
} from '../src/main/security/license/gate'
import {
  bindCommercialDesktop,
  businessMediaAllowed,
  ipcMain
} from '../src/main/security/license/business-ipc'

const native = vi.hoisted(() => ({
  select: vi.fn(),
  announce: vi.fn(async () => ({})),
  routes: new Map<string, (event: unknown, input: unknown) => unknown>()
}))
vi.mock('electron', () => ({
  dialog: { showOpenDialog: native.select, showMessageBox: native.announce },
  ipcMain: {
    handle: (name: string, handler: (event: unknown, input: unknown) => unknown) =>
      native.routes.set(name, handler),
    on: (name: string, handler: (event: unknown, input: unknown) => unknown) =>
      native.routes.set(name, handler)
  }
}))
vi.mock('../src/shared/edition', async (original) => ({
  ...(await original<typeof import('../src/shared/edition')>()),
  COMMERCIAL_OFFLINE_EDITION: true
}))

let dir: string
const page = 'file:///fixture/renderer/index.html'
function browser() {
  const frame = { detached: false, url: page, isDestroyed: () => false }
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    mainFrame: frame,
    focusedFrame: frame
  })
  const browser = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => false,
    isFocused: () => true,
    setEnabled: vi.fn(),
    hide: vi.fn(),
    close: vi.fn()
  })
  return browser
}
function asWindow(host: ReturnType<typeof browser>): Electron.BrowserWindow {
  return host as unknown as Electron.BrowserWindow
}
function eventFor(host: ReturnType<typeof browser>) {
  return {
    sender: host.webContents,
    senderFrame: host.webContents.mainFrame
  } as unknown as Electron.IpcMainInvokeEvent
}

async function setup(short = false) {
  const authority = receipts(dir)
  const license = await authority.issue(1, short)
  const service = authority.boot()
  await service.importLicense(license.text)
  setLicenseGateService(service)
  const window = browser()
  const system = { current: window, quitting: false }
  const stopped = vi.fn(),
    retire = vi.fn(async (): Promise<void> => {}),
    quit = vi.fn()
  const activation = Promise.withResolvers<boolean>()
  const restarted = vi.fn(() => assertLicenseActive('agent.access.start'))
  const reopen = vi.fn(() => {
    system.current = browser()
  })
  const vault = { suspend: vi.fn(), resume: vi.fn() }
  const desktop = new CommercialDesktop({
    service,
    vault,
    currentProject: () => 'project-a',
    currentWindow: () => asWindow(system.current),
    expectedPage: page,
    quitting: () => system.quitting,
    stopLocalAccess: stopped,
    restartLocalAccess: restarted,
    retireWindow: retire,
    waitForActivation: () => activation.promise,
    reopen,
    quit
  })
  const menu = desktop.menu(asWindow(window))
  const command = (menu.submenu as Electron.MenuItemConstructorOptions[])[0]
  const click = (target = window) =>
    command.click!({} as Electron.MenuItem, asWindow(target), {} as Electron.KeyboardEvent)
  const path = join(dir, 'policy.cspolicy')
  native.select.mockResolvedValue({ canceled: false, filePaths: [path] })
  const stateFile = join(dir, 'commercial-license.json')
  const original = readFileSync(stateFile)
  writeFileSync(path, authority.policy([license.id]))
  return {
    authority,
    license,
    service,
    desktop,
    menu,
    click,
    system,
    stopped,
    restarted,
    retire,
    reopen,
    activation,
    quit,
    vault,
    window,
    path,
    stateFile,
    original
  }
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fc-lic-l3c-desktop-'))
  vi.clearAllMocks()
})
afterEach(() => {
  setLicenseGateService(null)
  setCommercialBusinessSuspended(false)
  rmSync(dir, { recursive: true, force: true })
})

it('uses the active top-level local window only; no chooser from a different host, frame, or page', async () => {
  const { window, menu, click, desktop } = await setup()
  expect(menu.label).toBe('离线授权')
  expect((menu.submenu as Electron.MenuItemConstructorOptions[])[0].label).toBe('导入撤销策略…')
  const foreign = browser()
  click(foreign)
  window.webContents.focusedFrame = foreign.webContents.mainFrame
  click()
  window.webContents.focusedFrame = window.webContents.mainFrame
  window.webContents.mainFrame.url = 'https://example.invalid'
  click()
  expect(native.select).not.toHaveBeenCalled()
  expect(desktop.allows(eventFor(window), IPC.gateway.chatStart, {})).toBe(false)
  window.webContents.mainFrame.url = page
  expect(desktop.allows(eventFor(foreign), IPC.gateway.chatStart, {})).toBe(false)
  expect(
    desktop.allows({ ...eventFor(window), senderFrame: null }, IPC.gateway.chatStart, {})
  ).toBe(false)
  expect(desktop.allows(eventFor(window), IPC.gateway.chatStart, {})).toBe(true)
})

it.each(['cancel', 'navigate', 'close', 'replace', 'quit', 'swap-frame'] as const)(
  'drops a stale file selection on %s and coalesces a double click',
  async (action) => {
    const f = await setup()
    const pending = Promise.withResolvers<unknown>()
    native.select.mockReturnValueOnce(pending.promise)
    f.click()
    f.click()
    expect(native.select).toHaveBeenCalledOnce()
    expect(native.select).toHaveBeenCalledWith(
      f.window,
      expect.objectContaining({
        properties: ['openFile'],
        filters: [{ name: '离线撤销策略', extensions: ['cspolicy'] }]
      })
    )
    if (action === 'navigate') f.window.webContents.emit('did-start-navigation')
    if (action === 'close') f.window.emit('close')
    if (action === 'replace') f.system.current = browser()
    if (action === 'quit') f.system.quitting = true
    if (action === 'swap-frame') f.window.webContents.mainFrame = browser().webContents.mainFrame
    pending.resolve({ canceled: action === 'cancel', filePaths: [f.path] })
    await vi.waitFor(() => expect(f.window.listenerCount('close')).toBe(0))
    expect(readFileSync(f.stateFile)).toEqual(f.original)
    expect(f.service.snapshot.state).toBe('active')
    expect(f.stopped).not.toHaveBeenCalled()
    expect(native.announce).not.toHaveBeenCalled()
  }
)

it('rejects a bad signature or oversize file without publishing paths or closing an active project', async () => {
  const f = await setup()
  for (const [n, content] of [
    receipts(join(dir, 'other')).policy([f.license.id]),
    'x'.repeat(1_048_577)
  ].entries()) {
    writeFileSync(f.path, content)
    f.click()
    await vi.waitFor(() => expect(native.announce).toHaveBeenCalledTimes(n + 1))
    const announcement = native.announce.mock.calls[n] as unknown as [
      unknown,
      { type: string; message: string }
    ]
    expect(announcement[1].type).toBe('warning')
    expect(announcement[1].message).not.toContain(dir)
    expect(announcement[1].message).not.toContain(content)
    expect(readFileSync(f.stateFile)).toEqual(f.original)
    expect(f.window.hide).not.toHaveBeenCalled()
    expect(f.service.snapshot.state).toBe('active')
  }
})

it('applies an unrelated policy once and gives distinct duplicate feedback without disabling business', async () => {
  const f = await setup()
  writeFileSync(f.path, f.authority.policy([randomUUID()]))
  f.click()
  await vi.waitFor(() => expect(native.announce).toHaveBeenCalledOnce())
  const bytes = readFileSync(f.stateFile)
  expect(bytes).not.toEqual(f.original)
  f.click()
  await vi.waitFor(() => expect(native.announce).toHaveBeenCalledTimes(2))
  expect(native.announce).toHaveBeenLastCalledWith(
    f.window,
    expect.objectContaining({ message: expect.stringMatching(/无需重复/) })
  )
  expect(readFileSync(f.stateFile)).toEqual(bytes)
  expect(f.desktop.canStartWork()).toBe(true)
  expect(f.stopped).not.toHaveBeenCalled()
  expect(f.reopen).not.toHaveBeenCalled()
})

it('denies every new business IPC while revoked; only current-document close writes survive, even during reactivation', async () => {
  const f = await setup()
  bindCommercialDesktop(f.desktop)
  const handler = vi.fn(() => ({ ok: true }))
  const sync = vi.fn()
  for (const channel of [
    IPC.gateway.chatStart,
    IPC.project.remove,
    IPC.models.saveConnection,
    IPC.project.save,
    IPC.project.export,
    IPC.flowAgents.graph
  ])
    ipcMain.handle(channel, handler)
  for (const channel of [IPC.project.saveSync, IPC.project.saveRecoveryCopySync])
    ipcMain.on(channel, sync)
  const own = eventFor(f.window)
  expect(native.routes.get(IPC.project.remove)!(own, {})).toEqual({ ok: true })
  expect(businessMediaAllowed()).toBe(true)
  f.click()
  await vi.waitFor(() => expect(f.retire).toHaveBeenCalledOnce())
  expect(f.window.hide).toHaveBeenCalledOnce()
  expect(f.window.setEnabled).toHaveBeenCalledWith(false)
  expect(f.stopped).toHaveBeenCalledOnce()
  expect(f.vault.suspend).toHaveBeenCalled()
  expect(businessMediaAllowed()).toBe(false)
  expect(f.service.snapshot).toMatchObject({ state: 'locked', reasonCode: 'LICENSE_REVOKED' })
  await expect(f.authority.boot().evaluateOnBoot()).resolves.toMatchObject({
    state: 'locked',
    reasonCode: 'LICENSE_REVOKED'
  })
  expect(() => assertLicenseActive('agent.access.dispatch')).toThrow()
  for (const [channel, route] of native.routes) {
    if (channel === IPC.project.saveSync || channel === IPC.project.saveRecoveryCopySync) {
      const rejected = { ...own, returnValue: undefined }
      route(rejected, { id: 'other-project' })
      expect(rejected.returnValue).toMatchObject({ ok: false, error: { code: 'LICENSE_REQUIRED' } })
    } else {
      expect(route(own, {})).toMatchObject({ ok: false, error: { code: 'LICENSE_REQUIRED' } })
    }
  }
  expect(sync).not.toHaveBeenCalled()
  expect(handler).toHaveBeenCalledOnce()
  const next = await f.authority.issue(2)
  await f.service.importLicense(next.text)
  expect(f.desktop.canStartWork()).toBe(false)
  expect(() => assertLicenseActive('agent.access.dispatch')).toThrow()
  f.activation.resolve(true)
  await vi.waitFor(() => expect(f.reopen).toHaveBeenCalledOnce())
  expect(f.restarted).toHaveBeenCalledOnce()
  expect(f.restarted.mock.results[0].type).toBe('return')
  expect(f.vault.resume).toHaveBeenCalledOnce()
  expect(f.desktop.canStartWork()).toBe(true)
  expect(f.desktop.allows(own, IPC.gateway.chatStart, {})).toBe(false)
  expect(f.desktop.allows(eventFor(f.system.current), IPC.gateway.chatStart, {})).toBe(true)
  expect(() => assertLicenseActive('agent.access.dispatch')).not.toThrow()
})

it('locks an expired term before starting business, coalesces resume and allows synchronous save for that project only', async () => {
  const f = await setup(true)
  const closed = Promise.withResolvers<void>()
  f.retire.mockImplementationOnce(() => closed.promise)
  f.authority.setClock(f.license.expiresAt!)
  const own = eventFor(f.window)
  expect(f.desktop.allows(own, IPC.models.saveConnection, {})).toBe(false)
  expect(f.desktop.allows(own, IPC.project.saveSync, { id: 'project-a' })).toBe(true)
  expect(f.desktop.allows(own, IPC.project.saveRecoveryCopySync, { id: 'project-a' })).toBe(true)
  expect(f.desktop.allows(own, IPC.project.saveSync, { id: 'project-b' })).toBe(false)
  expect(f.desktop.allows(own, IPC.project.save, { id: 'project-a' })).toBe(false)
  await f.service.evaluateOnBoot('resume')
  expect(f.retire).toHaveBeenCalledOnce()
  expect(f.stopped).toHaveBeenCalledOnce()
  closed.resolve()
  f.activation.resolve(false)
  await vi.waitFor(() => expect(f.quit).toHaveBeenCalledOnce())
  expect(f.reopen).not.toHaveBeenCalled()
})

it('keeps external admission and vault locked when reopening the new workbench fails', async () => {
  const f = await setup()
  f.reopen.mockImplementationOnce(() => {
    throw new Error('synthetic window creation failure')
  })
  f.click()
  await vi.waitFor(() => expect(f.retire).toHaveBeenCalledOnce())
  const replacement = await f.authority.issue(2)
  await f.service.importLicense(replacement.text)
  f.activation.resolve(true)
  await vi.waitFor(() => expect(f.quit).toHaveBeenCalledOnce())
  expect(f.desktop.canStartWork()).toBe(false)
  expect(f.restarted).not.toHaveBeenCalled()
  expect(f.vault.resume).not.toHaveBeenCalled()
  expect(() => assertLicenseActive('agent.access.dispatch')).toThrow()
})

it('does not re-enable a workspace if close is vetoed; normal close drains writes before and after', async () => {
  const w = browser()
  const drain = vi.fn(async () => undefined)
  w.close.mockImplementationOnce(() => w.emit('closed'))
  await retireCommercialWindow(asWindow(w), drain, 100)
  expect(drain).toHaveBeenCalledTimes(2)
  await expect(retireCommercialWindow(asWindow(w), drain, 10)).rejects.toThrow(
    'COMMERCIAL_WINDOW_DRAIN_TIMED_OUT'
  )
  expect(w.listenerCount('closed')).toBe(0)
})

it('does not silently register new desktop routes outside of the paid business IPC facade', () => {
  const violations: string[] = []
  for (const file of readdirSync('src/main', { recursive: true, encoding: 'utf8' })) {
    const name = file.replaceAll('\\', '/')
    if (
      !name.endsWith('.ts') ||
      [
        'ipc/license.ipc.ts',
        'security/license/business-ipc.ts',
        'store/save-recovery-electron.ts'
      ].includes(name)
    )
      continue
    const source = readFileSync(join('src/main', name), 'utf8')
    if (/import\s*\{[^}]*\bipcMain\b[^}]*\}\s*from\s*['"]electron['"]/.test(source))
      violations.push(name)
  }
  expect(violations).toEqual([])
})
