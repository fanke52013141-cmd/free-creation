import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { closeDb, getDataDir, getDb } from '../src/main/store/db'
import { createProject, saveProject } from '../src/main/store/projects.repo'
import { LocalAccessService } from '../src/main/agent-access/service'
import { publishPiAccess } from '../src/main/agent-access/pi-capabilities-ops'
import { registerPiCapabilityIpc } from '../src/main/ipc/pi-capabilities.ipc'
import { openNodeTools } from '../src/main/pi-capabilities/runtime'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { IPC, type IpcEnvelope } from '../src/shared/contracts'
import type {
  PiCapabilityBinding,
  PiCapabilityCatalog,
  PiCapabilityScope
} from '../src/shared/pi-capabilities'
import { operationSpec } from '../src/shared/agent-access/registry'
import type { DiagnosticsEventInput } from '../src/shared/observability'

vi.mock('electron', () => ({
  app: undefined,
  ipcMain: { handle: vi.fn() },
  dialog: { showMessageBox: vi.fn(), showOpenDialog: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false, getSelectedStorageBackend: () => 'basic_text' }
}))

let location: string
let scope: PiCapabilityScope
let service: LocalAccessService
let active: string | null
const frame = {}
const contents = { mainFrame: frame }
const sender = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent
const window = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow
const details: DiagnosticsEventInput[] = []
const original = process.env.CANVAS_DATA_DIR
const entries = [{ path: 'SKILL.md', content: '---\nname: 审校\nversion: 1\n---\nDO_NOT_EXPOSE' }]
function invoke(request: unknown, event = sender): Promise<IpcEnvelope<PiCapabilityCatalog>> {
  const handle = vi
    .mocked(ipcMain.handle)
    .mock.calls.find(([id]) => id === IPC.piCapabilities.manage)![1]
  return handle(event, request)
}
function call(operationId: string, input: unknown, key?: string) {
  return service.dispatch({
    apiVersion: 1,
    operationVersion: 1,
    operationId,
    input,
    requestId: randomUUID(),
    expectedDataStoreId: service.dataStoreId,
    ...(key ? { idempotencyKey: key } : {})
  })
}
function key(): string {
  return Date.now() + ':' + randomUUID()
}
function configure(request: Record<string, unknown>, idempotencyKey = key()) {
  return call(
    'pi.capability.configure',
    { projectId: scope.projectId, request: { ...scope, ...request } },
    idempotencyKey
  )
}
beforeEach(() => {
  vi.resetAllMocks()
  location = mkdtempSync(join(tmpdir(), 'pi-access-'))
  process.env.CANVAS_DATA_DIR = location
  details.length = 0
  setGatewayEventSink({
    emit: (event) => {
      if (event) details.push(event)
    }
  })
  const project = createProject('能力权限')
  active = project.id
  scope = { projectId: project.id, nodeId: 'shape:authorized', kind: 'chat' }
  saveProject({
    id: project.id,
    graph: {
      nodes: [
        {
          id: scope.nodeId,
          type: 'chat',
          contractVersion: 1,
          title: '对话',
          x: 0,
          y: 0,
          w: 340,
          h: 260,
          ports: [],
          params: { config: '{}' },
          content: { kind: 'text', text: '' },
          exec: { status: 'idle' },
          meta: { source: 'input', createdAt: 1 }
        }
      ],
      edges: [],
      groups: []
    }
  })
  registerPiCapabilityIpc(
    () => window,
    (id) => active === id
  )
  service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(getDataDir(), 'agent-exports'),
    activeProjectId: () => active
  })
  vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false })
})
afterEach(() => {
  publishPiAccess(undefined)
  setGatewayEventSink(null)
  closeDb()
  if (original === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = original
  rmSync(location, { force: true, recursive: true })
  expect(JSON.stringify(details)).not.toMatch(/DO_NOT_EXPOSE|PRIVATE_BEARER/)
  const starts = details.filter((e) => e.event === 'pi.capabilities.started')
  for (const start of starts) {
    expect(
      details.filter(
        (e) => e.traceId === start.traceId && /^pi\.capabilities\.(completed|failed)$/.test(e.event)
      )
    ).toHaveLength(1)
  }
})
describe('Pi capability IPC and CLI/MCP share one authority', () => {
  it('requires the active desktop main frame, the saved node kind, and protected credentials', async () => {
    const request = { ...scope, action: 'list' }
    for (const event of [
      { ...sender, senderFrame: {} },
      { ...sender, sender: {} },
      { ...sender, senderFrame: null }
    ])
      expect(await invoke(request, event as IpcMainInvokeEvent)).toMatchObject({
        ok: false,
        error: { code: 'PI_SENDER_REJECTED' }
      })
    for (const extra of [{ nodeId: 'missing' }, { kind: 'ai-process' }, { projectId: 'another' }])
      expect(await invoke({ ...request, ...extra })).toMatchObject({
        ok: false,
        error: { code: 'PI_PROJECT_INACTIVE' }
      })
    expect(
      await invoke({
        ...scope,
        action: 'add-server',
        name: 'secret',
        url: 'https://example.invalid',
        token: 'PRIVATE_BEARER'
      })
    ).toMatchObject({ ok: false, error: { code: 'PI_SECRET_UNAVAILABLE' } })
    expect(
      await invoke({ ...scope, action: 'add-local-server', name: 'bad', command: 'forbidden' })
    ).toMatchObject({ ok: false, error: { code: 'PI_INVALID_INPUT' } })
    expect(await invoke(request)).toMatchObject({ ok: true, data: { skills: [], servers: [] } })
    expect(details.some((e) => e.event === 'pi.capabilities.failed')).toBe(true)
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()
  })
  it('prevents CLI from forging consent, crossing projects, injecting credentials, or probing without network approval', async () => {
    expect(operationSpec('pi.capability.configure')).toMatchObject({
      interactive: true,
      idempotent: false,
      openWorld: true
    })
    const request = { action: 'install-skill', entries, trusted: true }
    for (const forged of [
      { ...request, approved: true },
      { ...request, confirm: true },
      { action: 'add-server', name: 'x', url: 'https://example.invalid', token: 'PRIVATE_BEARER' }
    ]) {
      expect(await configure(forged)).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }
    expect(await configure({ ...request, projectId: 'wrong' })).toMatchObject({
      error: { code: 'ACTIVE_PROJECT_REQUIRED' }
    })
    expect(await configure({ action: 'test-server', serverId: 'unknown' })).toMatchObject({
      error: { code: 'NETWORK_CONFIRM_REQUIRED' }
    })
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    expect(await configure(request)).toMatchObject({ error: { code: 'PI_CONFIRM_REQUIRED' } })
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    expect(await invoke({ ...scope, action: 'list' })).toMatchObject({
      ok: true,
      data: { skills: [] }
    })
    active = null
    expect(await call('pi.capability.list', scope)).toMatchObject({
      error: { code: 'ACTIVE_PROJECT_REQUIRED' }
    })
  })
  it('replays an approved receipt without another write, binds only hashes and rejects an old run after a host revoke', async () => {
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false })
    const request = { action: 'install-skill', entries }
    const receipt = key()
    expect(await configure(request, receipt)).toMatchObject({ status: 'completed' })
    expect(await configure(request, receipt)).toMatchObject({ status: 'completed' })
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    const list = await invoke({ ...scope, action: 'list' })
    if (!list.ok) throw new Error(list.error.code)
    const { id, version, contentHash } = list.data.skills[0]
    const binding: PiCapabilityBinding = { skills: [{ id, version, contentHash }], tools: [] }
    expect(
      await invoke({ ...scope, action: 'enable-skill', id, version, enabled: true })
    ).toMatchObject({ ok: true })
    expect(await configure({ action: 'grant', binding })).toMatchObject({
      status: 'completed',
      data: { binding }
    })
    const remote = await call('pi.capability.list', scope)
    expect(remote).toMatchObject({
      status: 'completed',
      data: { binding, skills: [{ id, version, contentHash, resourceCount: 0 }] }
    })
    expect(JSON.stringify(remote)).not.toContain('DO_NOT_EXPOSE')
    expect(
      JSON.stringify(getDb().prepare('select * from local_agent_operations').all())
    ).not.toContain('DO_NOT_EXPOSE')
    const context = await openNodeTools(
      { ...scope, runId: 'run', signal: new AbortController().signal },
      binding
    )
    expect(context.instructions).toContain('DO_NOT_EXPOSE')
    expect(await configure({ action: 'revoke' })).toMatchObject({ status: 'completed' })
    expect(() => context.assertActive?.()).toThrow()
    await context.close()
  })
})
