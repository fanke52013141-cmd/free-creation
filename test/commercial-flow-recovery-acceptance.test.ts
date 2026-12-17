// Real project IPC handlers + real SQLite and project files. The OS transport,
// window and license hardware are local fixtures; no customer/device/network use.
import Database from 'better-sqlite3'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { IPC } from '../src/shared/contracts'
import { receipts } from './harness/commercial-license/synthetic-receipts'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { registerProjectIpc, drainInFlightProjectSaves } from '../src/main/ipc/project.ipc'
import {
  createProject,
  hasRecoveryCopy,
  openProject,
  readRecoveryCopy
} from '../src/main/store/projects.repo'
import { CommercialDesktop } from '../src/main/security/license/commercial-desktop'
import {
  bindCommercialDesktop,
  businessMediaAllowed
} from '../src/main/security/license/business-ipc'
import {
  assertLicenseActive,
  setCommercialBusinessSuspended,
  setLicenseGateService
} from '../src/main/security/license/gate'

type Handler = (event: unknown, input: unknown) => unknown
const local = vi.hoisted(() => ({
  root: '',
  db: null as unknown as Database.Database,
  routes: new Map<string, Handler>()
}))
vi.mock('electron', () => ({
  ipcMain: {
    on: (channel: string, callback: Handler) => local.routes.set(channel, callback),
    handle: (channel: string, callback: Handler) => local.routes.set(channel, callback)
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), showMessageBox: vi.fn() }
}))
vi.mock('../src/shared/edition', async (original) => ({
  ...(await original<typeof import('../src/shared/edition')>()),
  COMMERCIAL_OFFLINE_EDITION: true
}))
vi.mock('../src/main/store/db', () => ({
  getDb: () => local.db,
  getDataDir: () => local.root,
  getProjectsDir: () => join(local.root, 'projects'),
  getSetting: () => null,
  setSetting: () => undefined
}))
vi.mock('../src/main/ipc/project-watcher', () => ({ ProjectFileWatcher: class {} }))
vi.mock('../src/main/store/transfer', () => ({ exportProject: vi.fn(), importProject: vi.fn() }))
vi.mock('../src/main/store/canvas-structure-transfer', () => ({
  exportCanvasStructure: vi.fn(),
  importCanvasStructure: vi.fn()
}))

const url = 'file:///acceptance/renderer/index.html'
function businessWindow() {
  const mainFrame = { detached: false, isDestroyed: () => false, url }
  return Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), {
      mainFrame,
      focusedFrame: mainFrame,
      isDestroyed: () => false
    }),
    isDestroyed: () => false,
    setEnabled: vi.fn(),
    hide: vi.fn(),
    isFocused: () => true
  })
}
function deliver(window: ReturnType<typeof businessWindow>, channel: string, input: unknown) {
  const e = {
    sender: window.webContents,
    senderFrame: window.webContents.mainFrame,
    returnValue: undefined as unknown
  }
  const handler = local.routes.get(channel)
  if (!handler) throw new Error('Missing paid IPC under test: ' + channel)
  const result = handler(e, input)
  return e.returnValue ?? result
}
function edit(id: string, version: number, label: string) {
  return {
    id,
    expectedGraphVersion: version,
    graph: {
      nodes: [
        {
          id: 'shape:one',
          type: 'text',
          contractVersion: 1,
          title: label,
          x: 0,
          y: 0,
          w: 300,
          h: 220,
          ports: [],
          params: {},
          content: { kind: 'empty' },
          exec: { status: 'idle' },
          meta: { source: 'input', createdAt: 1 }
        }
      ],
      edges: [],
      groups: []
    }
  }
}

it('keeps paid close/recovery writes durable across expiry, revocation and reactivation without admitting new work', async ({
  onTestFinished
}) => {
  const prefix = 'fc-acceptance-paid-save-'
  const temporaryRoot = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => {
    if (
      resolve(temporaryRoot, '..') !== resolve(tmpdir()) ||
      !basename(temporaryRoot).startsWith(prefix)
    ) {
      throw new Error('FIXTURE_CLEANUP_REJECTED')
    }
    rmSync(temporaryRoot, { recursive: true, force: true })
  })
  local.root = temporaryRoot
  const file = join(local.root, 'user.db')
  local.db = new Database(file)
  const openData = () => {
    local.db.pragma('journal_mode = WAL')
    local.db.pragma('foreign_keys = ON')
    migrateDatabase(local.db)
  }
  const reopenData = () => {
    local.db.close()
    local.db = new Database(file)
    openData()
    expect(local.db.pragma('quick_check', { simple: true })).toBe('ok')
    expect(local.db.pragma('foreign_key_check')).toEqual([])
  }
  try {
    openData()
    const provider = receipts(local.root)
    const first = await provider.issue(1, true)
    const license = provider.boot()
    await license.importLicense(first.text)
    setLicenseGateService(license)
    const a = createProject('Working'),
      other = createProject('Other')
    const original = businessWindow()
    let active = original
    const close = Promise.withResolvers<void>()
    const activate = Promise.withResolvers<boolean>()
    const again = Promise.withResolvers<void>()
    const retire = vi
      .fn(async () => {})
      .mockImplementationOnce(() => close.promise)
      .mockImplementationOnce(() => again.promise)
    const stop = vi.fn(),
      quit = vi.fn()
    const reopen = vi.fn(() => {
      active = businessWindow()
    })
    const vault = { suspend: vi.fn(), resume: vi.fn() }
    const activation = vi.fn(async () => false).mockImplementationOnce(() => activate.promise)
    const desktop = new CommercialDesktop({
      service: license,
      vault,
      currentWindow: () => active as unknown as Electron.BrowserWindow,
      currentProject: () => a.id,
      expectedPage: url,
      quitting: () => false,
      stopLocalAccess: stop,
      retireWindow: retire,
      waitForActivation: activation,
      reopen,
      quit
    })
    registerProjectIpc()
    const denied = { ok: false, error: { code: 'LICENSE_REQUIRED' } }
    expect(deliver(original, IPC.project.saveSync, edit(a.id, 0, 'premature'))).toMatchObject(
      denied
    )
    bindCommercialDesktop(desktop)
    expect(deliver(original, IPC.project.saveSync, edit(a.id, 0, 'disk'))).toMatchObject({
      ok: true,
      data: { graphVersion: 1 }
    })
    provider.setClock(first.expiresAt!)
    expect(await deliver(original, IPC.project.remove, { id: a.id })).toMatchObject(denied)
    expect(retire).toHaveBeenCalledOnce()
    expect(stop).toHaveBeenCalledOnce()
    expect(businessMediaAllowed()).toBe(false)
    expect(() => assertLicenseActive('agent.access.dispatch')).toThrow()
    expect(await deliver(original, IPC.project.save, edit(a.id, 1, 'blocked'))).toMatchObject(
      denied
    )
    expect(deliver(original, IPC.project.saveSync, edit(other.id, 0, 'blocked'))).toMatchObject(
      denied
    )
    expect(
      deliver(original, IPC.project.saveRecoveryCopySync, edit(other.id, 0, 'blocked'))
    ).toMatchObject(denied)
    expect(deliver(original, IPC.project.saveSync, edit(a.id, 0, 'draft'))).toMatchObject({
      ok: false,
      error: { code: 'REVISION_CONFLICT' }
    })
    expect(deliver(original, IPC.project.saveRecoveryCopySync, edit(a.id, 0, 'draft'))).toEqual({
      ok: true,
      data: true
    })
    await drainInFlightProjectSaves()
    reopenData()
    expect(openProject(a.id)?.nodes[0].title).toBe('disk')
    expect(readRecoveryCopy(a.id)?.nodes[0].title).toBe('draft')
    expect(openProject(other.id)?.meta.graphVersion).toBe(0)
    expect(hasRecoveryCopy(other.id)).toBe(false)
    close.resolve()
    await vi.waitFor(() => expect(activation).toHaveBeenCalledOnce())
    const second = await provider.issue(2)
    await license.importLicense(second.text)
    expect(license.snapshot.state).toBe('active')
    expect(desktop.canStartWork()).toBe(false)
    expect(deliver(original, IPC.project.saveSync, edit(a.id, 1, 'retired'))).toMatchObject(denied)
    activate.resolve(true)
    await vi.waitFor(() => expect(reopen).toHaveBeenCalledOnce())
    expect(active).not.toBe(original)
    expect(desktop.canStartWork()).toBe(true)
    expect(deliver(original, IPC.project.saveSync, edit(a.id, 1, 'stale'))).toMatchObject(denied)
    expect(openProject(a.id)?.meta.graphVersion).toBe(1)
    await license.importRevocationPolicy(provider.policy([second.id]))
    expect(retire).toHaveBeenCalledTimes(2)
    expect(stop).toHaveBeenCalledTimes(2)
    expect(businessMediaAllowed()).toBe(false)
    expect(await deliver(active, IPC.project.remove, { id: a.id })).toMatchObject(denied)
    expect(deliver(active, IPC.project.saveSync, edit(a.id, 1, 'close'))).toMatchObject({
      ok: true,
      data: { graphVersion: 2 }
    })
    again.resolve()
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce())
    reopenData()
    expect(openProject(a.id)?.nodes[0].title).toBe('close')
    expect(openProject(other.id)?.meta.graphVersion).toBe(0)
    expect(reopen).toHaveBeenCalledOnce()
    await expect(provider.boot().evaluateOnBoot()).resolves.toMatchObject({
      state: 'locked',
      reasonCode: 'LICENSE_REVOKED'
    })
  } finally {
    setLicenseGateService(null)
    setCommercialBusinessSuspended(false)
    if (local.db.open) local.db.close()
  }
})
