import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
const fx = vi.hoisted(() => ({
  handlers: new Map<string, (e: IpcMainInvokeEvent, q: unknown) => Promise<any>>(),
  confirm: false,
  dialogs: 0
}))
vi.mock('electron', () => ({
  app: { isPackaged: false },
  dialog: {
    showMessageBox: async () => {
      fx.dialogs++
      return { response: fx.confirm ? 1 : 0 }
    }
  },
  ipcMain: { handle: (n: string, h: any) => fx.handlers.set(n, h) },
  BrowserWindow: {}
}))
import { closeDb, getDb, getDataDir, setSetting } from '../src/main/store/db'
import { FlowAgentDesktopHost } from '../src/main/agent-flow/desktop-host'
import { FlowCoordinatorHost } from '../src/main/agent-flow/coordinator-host'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { createProject, openProject, saveProject } from '../src/main/store/projects.repo'
import { createFlowRendererTrust } from '../src/main/agent-flow/flow-renderer-trust'
import { registerStageWorkspacesIpc } from '../src/main/ipc/stage-workspaces.ipc'
import { LocalAccessService } from '../src/main/agent-access/service'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { stageWorkspaceFlagKey } from '../src/main/agent-flow/stage-workspace-host'
import { publishStageTransportPort } from '../src/main/agent-access/stage-workspace-bridge'
import { IPC } from '../src/shared/contracts'
import type { StageAction } from '../src/shared/agent-flow/workspace-transport'
const dir0 = process.env.CANVAS_DATA_DIR,
  origin0 = process.env.ELECTRON_RENDERER_URL
let dir = '',
  p = '',
  active = '',
  svc: LocalAccessService
const origin = 'http://127.0.0.1:5173/'
const frame = { url: origin, detached: false, isDestroyed: () => false },
  contents = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    getURL: () => frame.url
  }),
  win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isVisible: () => true,
    webContents: contents
  })
const event = { senderFrame: frame, sender: contents } as unknown as IpcMainInvokeEvent
const key = () => Date.now() + ':' + randomUUID(),
  cli = 'a'.repeat(64),
  mcp = 'b'.repeat(64)
const t = () => ({
  projectId: p,
  coordinatorId: 'shape:c',
  nodeId: 'shape:s',
  stageKey: 'shape:s',
  identity: { kind: 'preparation', preparationId: 'qa' }
})
const gui = (a: StageAction, data: unknown, e = event) =>
  fx.handlers.get(IPC.flowStage[a])!(e, data)
const x = (
  action: StageAction,
  input: unknown,
  actor = cli,
  client = 'cli',
  idempotencyKey?: string
) =>
  svc.dispatch(
    {
      requestId: randomUUID(),
      operationId: 'flowStage.' + action,
      expectedDataStoreId: svc.dataStoreId,
      operationVersion: 1,
      apiVersion: 1,
      clientId: client,
      input,
      ...(idempotencyKey ? { idempotencyKey } : {})
    },
    actor
  )
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fc-stage-port-'))
  process.env.CANVAS_DATA_DIR = dir
  process.env.ELECTRON_RENDERER_URL = origin
  fx.confirm = false
  fx.dialogs = 0
  fx.handlers.clear()
  frame.url = origin
  setGatewayEventSink({ emit: () => undefined })
  svc = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'fixture',
    exportDirectory: join(getDataDir(), 'exports'),
    activeProjectId: () => active,
    desktop: {
      async run() {
        throw Error('unexpected desktop write')
      },
      async ask() {
        throw Error('unexpected approval path')
      }
    }
  })
  p = createProject('synthetic').id
  active = p
  const cfg = {
    schemaVersion: 1,
    role: 'coordinator',
    interactionMode: 'collaborative',
    skills: [],
    tools: [],
    allowedNodeIds: ['shape:s'],
    maxSteps: 4,
    relations: []
  }
  const ids = ['shape:c', 'shape:s'],
    nodes = ids.map((id) => ({
      id,
      type: 'agent',
      title: id,
      contractVersion: 1,
      x: 0,
      y: 0,
      w: 340,
      h: 260,
      ports: [],
      params: { config: '{}' },
      content: { kind: 'text', text: '' },
      exec: { status: 'idle' },
      meta: { source: 'input', createdAt: 1 }
    }))
  saveProject({
    id: p,
    graph: { nodes, edges: [], groups: [] },
    tldrawSnapshot: {
      store: Object.fromEntries(
        ids.map((id) => [
          id,
          {
            id,
            type: 'node-card',
            props: {
              nodeType: 'agent',
              config: JSON.stringify(id === 'shape:c' ? cfg : { ...cfg, role: 'specialist' })
            }
          }
        ])
      )
    }
  })
  registerStageWorkspacesIpc(
    () => win as unknown as BrowserWindow,
    (id) => id === active, undefined, undefined, createFlowRendererTrust({kind:'development',url:origin})
  )
})
afterEach(() => {
  publishStageTransportPort(undefined)
  closeDb()
  rmSync(dir, { force: true, recursive: true })
  if (dir0 === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = dir0
  if (origin0 === undefined) delete process.env.ELECTRON_RENDERER_URL
  else process.env.ELECTRON_RENDERER_URL = origin0
})
describe('L2 actual typed desktop handler + authenticated LocalAccessService + disk; renderer and consent are fixture ports, not native/human', () => {
  it('requires authentic frame, active opt-in and stable external actor before access', async () => {
    expect(await gui('feature', { projectId: p })).toMatchObject({
      ok: true,
      data: { enabled: false }
    })
    expect(await gui('open', t())).toMatchObject({
      ok: false,
      error: { code: 'WORKSPACE_DISABLED' }
    })
    const otherFrame = { ...event, senderFrame: { url: origin } } as unknown as IpcMainInvokeEvent
    expect(await gui('feature', { projectId: p }, otherFrame)).toMatchObject({
      ok: false,
      error: { code: 'WORKSPACE_FORBIDDEN' }
    })
    frame.url = 'https://not-an-app.invalid/'
    expect(await gui('feature', { projectId: p })).toMatchObject({
      ok: false,
      error: { code: 'WORKSPACE_FORBIDDEN' }
    })
    frame.url = origin
    expect(await x('list', t(), '')).toMatchObject({ error: { code: 'ACTOR_SCOPE_REQUIRED' } })
    active = 'other'
    expect(await x('get', { ...t(), branchId: 'b' })).toMatchObject({
      error: { code: 'ACTIVE_PROJECT_REQUIRED' }
    })
    expect(fx.dialogs).toBe(0)
  })
  it('serves the same saved draft through mixed entries; rejects unauthorized and stale replays, never leaks body in receipts', async () => {
    setSetting(stageWorkspaceFlagKey(p), 'true')
    const opened = await gui('open', t())
    expect(opened).toMatchObject({ ok: true })
    const branchId = opened.data.branchId,
      scope = { ...t(), branchId },
      v1 = { ...scope, expectedRevision: 1 }
    expect(
      await gui('save', {
        ...scope,
        expectedRevision: 0,
        operationId: 'gui-save',
        patch: {
          name: 'PRIVATE_NAME',
          draft: 'PRIVATE_DRAFT',
          input: 'PRIVATE_INPUT',
          note: 'PRIVATE_NOTE'
        }
      })
    ).toMatchObject({ ok: true, data: { revision: 1 } })
    expect(await x('get', scope)).toMatchObject({
      status: 'completed',
      data: { name: '', draft: '', input: '', turns: [] }
    })
    expect(await x('get', { ...scope, includeBody: true })).toMatchObject({
      error: { code: 'WORKSPACE_FORBIDDEN' }
    })
    const edit = { ...v1, patch: { draft: 'PRIVATE_NEW_DRAFT' } },
      writeKey = key()
    expect(await x('save', edit, cli, 'cli', key())).toMatchObject({
      error: { code: 'WORKSPACE_FORBIDDEN' }
    })
    expect(await x('requestAccess', { ...v1, access: 'edit' }, cli, 'cli', key())).toMatchObject({
      error: { code: 'WORKSPACE_ACCESS_DENIED' }
    })
    fx.confirm = true // synthetic dialog response only; no OS approval, model, or real user data.
    const grantKey = key()
    expect(await x('requestAccess', { ...v1, access: 'edit' }, cli, 'cli', grantKey)).toMatchObject(
      { status: 'completed', data: { access: 'edit' } }
    )
    expect(await x('get', { ...scope, includeBody: true })).toMatchObject({
      status: 'completed',
      data: { draft: 'PRIVATE_DRAFT', input: '', turns: [] }
    })
    expect(await x('get', { ...scope, includeBody: true }, mcp, 'mcp')).toMatchObject({
      error: { code: 'WORKSPACE_FORBIDDEN' }
    })
    expect(await x('save', edit, cli, 'cli', writeKey)).toMatchObject({
      status: 'completed',
      data: { branchId, revision: 2 }
    })
    expect(await x('save', edit, cli, 'cli', writeKey)).toMatchObject({
      status: 'completed',
      data: { revision: 2 }
    })
    expect(
      await x('save', { ...edit, patch: { draft: 'OTHER' } }, cli, 'cli', writeKey)
    ).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } })
    expect(await x('save', edit, mcp, 'mcp', writeKey)).toMatchObject({
      error: { code: 'IDEMPOTENCY_CONFLICT' }
    })
    expect(await gui('get', scope)).toMatchObject({
      ok: true,
      data: { revision: 2, input: 'PRIVATE_INPUT', draft: 'PRIVATE_NEW_DRAFT' }
    })
    // Same approved request may be read after a legitimate draft edit, without re-prompting.
    expect(await x('requestAccess', { ...v1, access: 'edit' }, cli, 'cli', grantKey)).toMatchObject(
      { status: 'completed', data: { access: 'edit' } }
    )
    for (const patch of [{ input: 'replace private input' }, { note: 'insert private note' }]) {
      expect(
        await x('save', { ...scope, expectedRevision: 2, patch }, cli, 'cli', key())
      ).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }
    expect(await gui('get', scope)).toMatchObject({
      ok: true,
      data: { revision: 2, input: 'PRIVATE_INPUT' }
    })
    const revokeKey = key()
    expect(
      await gui('revokeAccess', { ...scope, expectedRevision: 2, operationId: revokeKey })
    ).toMatchObject({ ok: true })
    expect(await x('save', edit, cli, 'cli', writeKey)).toMatchObject({
      error: { code: 'WORKSPACE_FORBIDDEN' }
    })
    expect(await x('get', { ...scope, includeBody: true })).toMatchObject({
      error: { code: 'WORKSPACE_FORBIDDEN' }
    })
    expect(
      await x('requestAccess', { ...v1, access: 'edit' }, cli, 'cli', grantKey)
    ).not.toMatchObject({ status: 'completed' })
    const current = { ...scope, expectedRevision: 2 }
    expect(
      await x('requestAccess', { ...current, access: 'edit' }, cli, 'cli', key())
    ).toMatchObject({ status: 'completed' })
    expect(await gui('revokeAccess', { ...current, operationId: revokeKey })).toMatchObject({
      ok: true
    })
    expect(await x('get', { ...scope, includeBody: true })).toMatchObject({ status: 'completed' })
    expect(
      await gui('revokeAccess', { ...current, expectedRevision: 1, operationId: revokeKey })
    ).toMatchObject({ ok: false, error: { code: 'WORKSPACE_INTENT_CONFLICT' } })
    expect(await x('save', edit, cli, 'cli', writeKey)).toMatchObject({
      error: { code: 'WORKSPACE_FORBIDDEN' }
    })
    expect(fx.dialogs).toBe(3)
    // Reopen the isolated on-disk SQLite file and a new authority: grants do not survive;
    // the old GUI revocation still resolves its original receipt, even after a new grant.
    closeDb()
    registerStageWorkspacesIpc(
      () => win as unknown as BrowserWindow,
      (id) => id === active, undefined, undefined, createFlowRendererTrust({kind:'development',url:origin})
    )
    expect(await x('get', { ...scope, includeBody: true })).toMatchObject({
      error: { code: 'WORKSPACE_FORBIDDEN' }
    })
    expect(
      await x('requestAccess', { ...current, access: 'edit' }, cli, 'cli', key())
    ).toMatchObject({ status: 'completed' })
    expect(await gui('revokeAccess', { ...current, operationId: revokeKey })).toMatchObject({
      ok: true,
      data: { revoked: true }
    })
    expect(await x('get', { ...scope, includeBody: true })).toMatchObject({ status: 'completed' })
    expect(
      await gui('revokeAccess', { ...current, operationId: '1000000000000:' + randomUUID() })
    ).toMatchObject({ ok: false, error: { code: 'IDEMPOTENCY_EXPIRED' } })
    expect(await x('get', { ...scope, includeBody: true })).toMatchObject({ status: 'completed' })
    expect(fx.dialogs).toBe(4)
    const receipts = JSON.stringify(
      getDb().prepare('SELECT receipt_json FROM local_agent_operations').all()
    )
    for (const needle of [
      'PRIVATE_NAME',
      'PRIVATE_DRAFT',
      'PRIVATE_NOTE',
      'PRIVATE_INPUT',
      'PRIVATE_NEW_DRAFT'
    ])
      expect(receipts).not.toContain(needle)
  })
})

it('actual three entry adapters decline adoption in a preparation-only project, with no formal writes or approvals', async () => {
  const never = vi.fn(async () => {
    throw Error('no provider or projection')
  })
  const db = getDb(),
    isActive = (id: string) => id === active
  const desktop = { ledger: new FlowCommandLedger(db, openProject), isActive, deliver: never }
  const main = new FlowAgentDesktopHost(db, openProject, desktop, never)
  const coordinator = new FlowCoordinatorHost(db, openProject, isActive, main, never, never)
  main.setCoordinator(coordinator)
  registerStageWorkspacesIpc(() => win as unknown as BrowserWindow, isActive, coordinator, undefined, createFlowRendererTrust({kind:'development',url:origin}))
  setSetting(stageWorkspaceFlagKey(p), 'true')
  const open = await gui('open', t()),
    scope = { ...t(), branchId: open.data.branchId }
  const v = await gui('save', {
    ...scope,
    expectedRevision: 0,
    operationId: 'synth',
    patch: { draft: 'DRAFT_ONLY' }
  })
  expect(v.ok).toBe(true)
  const input = {
      ...scope,
      expectedRevision: v.data.revision,
      baseVersionId: 'not-a-preparation-result'
    },
    ticket = key()
  expect(await gui('previewAdoption', { ...input, operationId: ticket })).toMatchObject({
    ok: false,
    error: { code: 'FLOW_STAGE_REVISION_UNSUPPORTED' }
  })
  expect(await gui('inspectAdoption', { projectId: p, revisionId: ticket })).toMatchObject({
    ok: false,
    error: { code: 'WORKSPACE_NOT_FOUND' }
  })
  for (const [actor, client] of [
    [cli, 'cli'],
    [mcp, 'mcp']
  ] as const) {
    expect(await x('previewAdoption', input, actor, client, key())).toMatchObject({
      error: { code: 'WORKSPACE_FORBIDDEN' }
    })
    expect(
      await x(
        'applyAdoption',
        { projectId: p, revisionId: ticket, humanConfirmed: true },
        actor,
        client,
        key()
      )
    ).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(
      await x('inspectAdoption', { projectId: p, revisionId: ticket }, actor, client)
    ).toMatchObject({ error: { code: 'WORKSPACE_FORBIDDEN' } })
    for (const op of ['applyAdoption', 'cancelAdoption', 'recoverAdoption'] as const) {
      expect(await x(op, { projectId: p, revisionId: ticket }, actor, client, key())).toMatchObject({
        status: 'failed',
        error: { code: 'WORKSPACE_FORBIDDEN' }
      })
    }
  }
  expect(fx.dialogs).toBe(0)
  fx.confirm = true // fixture approves temporary branch edit only; no production human decision or model.
  expect(
    await x(
      'requestAccess',
      { ...scope, expectedRevision: v.data.revision, access: 'edit' },
      cli,
      'cli',
      key()
    )
  ).toMatchObject({ status: 'completed' })
  expect(
    await x('previewAdoption', { ...input, includeBody: true }, cli, 'cli', key())
  ).toMatchObject({ error: { code: 'FLOW_STAGE_REVISION_UNSUPPORTED' } })
  expect(fx.dialogs).toBe(1)
  expect(db.prepare('SELECT COUNT(*) AS n FROM flow_stage_revisions').get()).toEqual({ n: 0 })
  expect(never).not.toHaveBeenCalled()
})

it('trusted main load entry accepts the actual compiled renderer, not a chunk-relative sibling', async () => {
  const rendererFile = join(dir, 'product/out/renderer/index.html')
  const correct = pathToFileURL(rendererFile).href
  registerStageWorkspacesIpc(() => win as unknown as BrowserWindow, id => id === active,
    undefined, undefined, createFlowRendererTrust({kind:'file',path:rendererFile}))
  frame.url = correct
  expect(await gui('feature', { projectId: p })).toMatchObject({ ok: true, data: { enabled: false } })
  setSetting(stageWorkspaceFlagKey(p), 'true')
  frame.url = correct + '#/workspace'
  expect(await gui('feature', { projectId: p })).toMatchObject({ ok: true, data: { enabled: true } })
  const blocked = { ok: false, error: { code: 'WORKSPACE_FORBIDDEN' } }
  expect(await gui('feature', { projectId: p }, {
    ...event, senderFrame: { url: correct }
  } as unknown as IpcMainInvokeEvent)).toMatchObject(blocked)
  expect(await gui('feature', { projectId: p }, {
    ...event, sender: { mainFrame: frame }
  } as unknown as IpcMainInvokeEvent)).toMatchObject(blocked)
  for (const url of [
    pathToFileURL(join(dir, 'product/out/main/renderer/index.html')).href,
    pathToFileURL(join(dir, 'other/renderer/index.html')).href,
    correct + '?different=entry',
    origin,
    'https://example.invalid/'
  ]) {
    frame.url = url
    expect(await gui('feature', { projectId: p })).toMatchObject(blocked)
  }
  frame.url = correct
  registerStageWorkspacesIpc(() => win as unknown as BrowserWindow, id => id === active)
  expect(await gui('feature', { projectId: p })).toMatchObject(blocked)
  expect(fx.dialogs).toBe(0)
})

it('trusted development entry is exact, locally configured and cannot be reused by another frame', async () => {
  const approved = 'http://127.0.0.1:5173/qa?entry=flow'
  const invoke = () => gui('feature', { projectId: p })
  registerStageWorkspacesIpc(() => win as unknown as BrowserWindow, id => id === active,
    undefined, undefined, createFlowRendererTrust({kind:'development',url:approved}))
  frame.url = approved + '#route'
  expect(await invoke()).toMatchObject({ ok: true, data: { enabled: false } })
  const blocked = { ok: false, error: { code: 'WORKSPACE_FORBIDDEN' } }
  for (const url of [
    'http://localhost:5173/qa?entry=flow',
    'http://127.0.0.1:5174/qa?entry=flow',
    'http://127.0.0.1:5173/other?entry=flow',
    'http://127.0.0.1:5173/qa',
    'http://user:pass@127.0.0.1:5173/qa?entry=flow',
    pathToFileURL(join(dir, 'product/out/renderer/index.html')).href
  ]) {
    frame.url = url
    expect(await invoke()).toMatchObject(blocked)
  }
  for (const url of ['https://example.invalid/','http://user@localhost:5173/','file:///renderer/index.html','invalid']) {
    registerStageWorkspacesIpc(() => win as unknown as BrowserWindow, id => id === active,
      undefined, undefined, createFlowRendererTrust({kind:'development',url}))
    frame.url = url
    expect(await invoke()).toMatchObject(blocked)
  }
  frame.url = approved
  registerStageWorkspacesIpc(() => null, id => id === active,
    undefined, undefined, createFlowRendererTrust({kind:'development',url:approved}))
  expect(await invoke()).toMatchObject(blocked)
  expect(fx.dialogs).toBe(0)
})
