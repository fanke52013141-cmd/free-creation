/** Real SQLite, project/recovery stores, external dispatcher and commercial policy service.
 * Only Electron transport/window objects and the device are synthetic; no production issuance.
 */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { IPC } from '../src/shared/contracts'
import { receipts } from './harness/commercial-license/synthetic-receipts'
import { closeDb } from '../src/main/store/db'
import {
  createProject,
  openProject,
  hasRecoveryCopy,
  readRecoveryCopy
} from '../src/main/store/projects.repo'
import { registerProjectIpc } from '../src/main/ipc/project.ipc'
import { LocalAccessService } from '../src/main/agent-access/service'
import { CommercialDesktop } from '../src/main/security/license/commercial-desktop'
import { bindCommercialDesktop } from '../src/main/security/license/business-ipc'
import {
  setLicenseGateService,
  setCommercialBusinessSuspended
} from '../src/main/security/license/gate'

const state = vi.hoisted(() => ({
  dir: '',
  handlers: new Map<string, (event: unknown, input: unknown) => unknown>()
}))
vi.mock('electron', () => ({
  app: { getPath: () => state.dir, getVersion: () => 'qa' },
  dialog: {},
  BrowserWindow: class {},
  ipcMain: {
    on: (channel: string, fn: (event: unknown, input: unknown) => unknown) =>
      state.handlers.set(channel, fn),
    handle: (channel: string, fn: (event: unknown, input: unknown) => unknown) =>
      state.handlers.set(channel, fn)
  }
}))
vi.mock('../src/shared/edition', async (original) => ({
  ...(await original<typeof import('../src/shared/edition')>()),
  COMMERCIAL_OFFLINE_EDITION: true
}))

afterEach(() => {
  setLicenseGateService(null)
  setCommercialBusinessSuspended(false)
  closeDb()
  if (state.dir) rmSync(state.dir, { recursive: true, force: true })
})

it('drains only the open project, preserves a conflicting edit, and gates an existing external dispatcher through reactivation', async () => {
  state.dir = mkdtempSync(join(tmpdir(), 'fc-commercial-drain-'))
  const fixture = receipts(join(state.dir, 'authorization'))
  const first = await fixture.issue(1)
  const second = await fixture.issue(2)
  const service = fixture.boot()
  await service.importLicense(first.text)
  setLicenseGateService(service)
  const project = createProject('source')
  const other = createProject('other')
  const page = 'file:///fixture/renderer/index.html'
  const frame = { detached: false, url: page, isDestroyed: () => false }
  const old = {
    webContents: { mainFrame: frame, isDestroyed: () => false },
    setEnabled: vi.fn(),
    hide: vi.fn(),
    isDestroyed: () => false
  }
  let current = old
  const drained = Promise.withResolvers<void>()
  const reopen = vi.fn(() => {
    current = { ...old, webContents: { ...old.webContents } }
  })
  const quit = vi.fn()
  const session = new CommercialDesktop({
    service,
    vault: { suspend: vi.fn(), resume: vi.fn() },
    currentWindow: () => current as unknown as Electron.BrowserWindow,
    currentProject: () => project.id,
    expectedPage: page,
    quitting: () => false,
    stopLocalAccess: vi.fn(),
    retireWindow: () => drained.promise,
    waitForActivation: async () => service.snapshot.state === 'active',
    reopen,
    quit
  })
  bindCommercialDesktop(session)
  registerProjectIpc()
  const external = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(state.dir, 'test-exports'),
    activeProjectId: () => project.id
  })
  const list = () =>
    external.dispatch({
      apiVersion: 1,
      operationVersion: 1,
      operationId: 'project.list',
      requestId: randomUUID(),
      expectedDataStoreId: external.dataStoreId,
      input: {}
    })
  const call = (channel: string, value: unknown) => {
    const event = { sender: old.webContents, senderFrame: frame, returnValue: undefined }
    const result = state.handlers.get(channel)!(event, value)
    return result ?? event.returnValue
  }
  expect((await list()).data).toMatchObject({ total: 2 })
  expect(await call(IPC.project.open, project.id)).toMatchObject({ ok: true })
  const data = {
    id: project.id,
    expectedGraphVersion: 0,
    graph: { nodes: [], edges: [], groups: [] }
  }
  const blocked = { ok: false, error: { code: 'LICENSE_REQUIRED' } }
  await service.importRevocationPolicy(fixture.policy([first.id]))
  expect(await list()).toMatchObject({ status: 'failed', error: { code: 'AUTH_FAILED' } })
  expect(await call(IPC.project.save, data)).toMatchObject(blocked)
  expect(await call(IPC.project.open, other.id)).toMatchObject(blocked)
  expect(call(IPC.project.saveSync, { ...data, id: other.id })).toMatchObject(blocked)
  expect(call(IPC.project.saveRecoveryCopySync, { ...data, id: other.id })).toMatchObject(blocked)
  expect(call(IPC.project.saveSync, data)).toMatchObject({ ok: true, data: { graphVersion: 1 } })
  expect(call(IPC.project.saveSync, data)).toMatchObject({
    ok: false,
    error: { code: 'REVISION_CONFLICT' }
  })
  expect(call(IPC.project.saveRecoveryCopySync, data)).toMatchObject({ ok: true, data: true })
  expect(openProject(project.id)?.meta.graphVersion).toBe(1)
  expect(openProject(other.id)?.meta.graphVersion).toBe(0)
  expect(hasRecoveryCopy(other.id)).toBe(false)
  expect(readRecoveryCopy(project.id)?.meta.id).toBe(project.id)
  await service.importLicense(second.text)
  expect(service.snapshot.state).toBe('active')
  expect(await list()).toMatchObject({ status: 'failed', error: { code: 'AUTH_FAILED' } })
  expect(await call(IPC.project.open, project.id)).toMatchObject(blocked)
  drained.resolve()
  await vi.waitFor(() => expect(reopen).toHaveBeenCalledOnce())
  expect(quit).not.toHaveBeenCalled()
  expect((await list()).data).toMatchObject({ total: 2 })
  expect(await call(IPC.project.open, project.id)).toMatchObject(blocked)
  closeDb()
  expect(openProject(project.id)?.meta.graphVersion).toBe(1)
  expect(hasRecoveryCopy(project.id)).toBe(true)
}, 15000)
