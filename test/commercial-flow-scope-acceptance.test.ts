// Reuse the canonical paid desktop window gate, real SQLite command ledger and
// actual AI SDK transport. Only the OS, hardware state transitions and network
// are fixtures. Never contacts a provider or imports any production key.
import { EventEmitter } from 'node:events'
import Database from 'better-sqlite3'
import { generateText } from 'ai'
import { expect, it, vi } from 'vitest'
import { IPC } from '../src/shared/contracts'
import type { CanvasNode, ProjectFile } from '../src/shared/types'
import { PROCESSOR_PORTS } from '../src/shared/agent-flow/processor-contract'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { projectSemanticRevision } from '../src/main/agent-flow/command-intent'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { CommercialDesktop } from '../src/main/security/license/commercial-desktop'
import { bindCommercialDesktop, ipcMain } from '../src/main/security/license/business-ipc'
import { setCommercialBusinessSuspended } from '../src/main/security/license/gate'
import type { LicenseService, LicenseSnapshot } from '../src/main/security/license/service'
import { registerFlowCommandsIpc, type FlowCommandDesktop } from '../src/main/ipc/flow-commands.ipc'
import { registerFlowPiSkillsIpc } from '../src/main/ipc/flow-pi-skills.ipc'
import { createCatalogScopedAgentChatTransport } from '../src/main/agent-flow/catalog-agent-transport'
import type { FlowCommandGrant } from '../src/shared/agent-flow/commands'

const env = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  file: null as unknown as ProjectFile,
  handlers: new Map<string, (event: unknown, input: unknown) => unknown>()
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (e: unknown, i: unknown) => unknown) =>
      env.handlers.set(channel, fn)
  },
  app: { on: vi.fn() },
  dialog: { showMessageBox: vi.fn() }
}))
vi.mock('../src/shared/edition', async (original) => ({
  ...(await original<typeof import('../src/shared/edition')>()),
  COMMERCIAL_OFFLINE_EDITION: true
}))
vi.mock('../src/main/store/db', () => ({ getDb: () => env.db }))
vi.mock('../src/main/store/projects.repo', () => ({
  openProject: (id: string) => (id === env.file?.meta.id ? env.file : null)
}))

const url = 'file:///acceptance/index.html'
function workbench() {
  const mainFrame = { detached: false, isDestroyed: () => false, url }
  return Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), {
      mainFrame,
      focusedFrame: mainFrame,
      isDestroyed: () => false,
      send: vi.fn()
    }),
    isDestroyed: () => false,
    setEnabled: vi.fn(),
    hide: vi.fn(),
    isFocused: () => true
  })
}

function canvas() {
  const node = (id: string, nodeType: CanvasNode['type'], text = '', config = '') => ({
    id,
    type: 'node-card',
    props: {
      nodeType,
      title: nodeType,
      text,
      config,
      mediaId: '',
      mediaPath: '',
      mediaMime: '',
      exec: 'idle',
      w: 340,
      h: 260
    },
    meta: {}
  })
  const shapes = [
    node('shape:source', 'text', 'input'),
    node('shape:target', 'processor'),
    node(
      'shape:agent',
      'agent',
      'goal',
      JSON.stringify({
        schemaVersion: 1,
        role: 'specialist',
        interactionMode: 'autonomous',
        skills: [],
        tools: [],
        allowedNodeIds: ['shape:target'],
        maxSteps: 4,
        relations: []
      })
    )
  ]
  env.file = {
    version: 1,
    meta: { id: 'p', name: 'fixture', graphVersion: 1, createdAt: 0, updatedAt: 0 },
    groups: [],
    edges: [],
    nodes: shapes.map(({ id, props }): CanvasNode => ({
      id,
      type: props.nodeType,
      title: props.title,
      contractVersion: 1,
      x: 0,
      y: 0,
      w: 340,
      h: 260,
      params: {},
      content: { kind: 'empty' },
      ports: props.nodeType === 'processor' ? [...PROCESSOR_PORTS.in, ...PROCESSOR_PORTS.out] : [],
      exec: { status: 'idle' },
      meta: { source: 'input', createdAt: 0 }
    })),
    tldrawSnapshot: { store: Object.fromEntries(shapes.map((shape) => [shape.id, shape])) }
  }
  const asset = new FlowAssetStore(env.db, () => env.file).submit({
    projectId: 'p',
    nodeId: 'shape:source',
    portId: 'out-text',
    submissionId: 'source',
    expectedGraphVersion: 1,
    traceId: 'trace',
    spanId: 'span'
  })
  return {
    schemaVersion: 1,
    kind: 'node.execute',
    commandId: 'cmd',
    projectId: 'p',
    taskId: 'task',
    agentNodeId: 'shape:agent',
    targetNodeId: 'shape:target',
    expectedSemanticRevision: projectSemanticRevision(env.file),
    contractVersion: 1,
    inputs: [{ targetPortId: 'in-value', assets: [asset.ref] }],
    traceId: 'cmd-trace',
    spanId: 'cmd-span'
  }
}

it('never revives a queued Flow grant, queued IPC or old model transport after paid revocation and reactivation', async () => {
  env.db = new Database(':memory:')
  try {
    migrateDatabase(env.db)
    env.db
      .prepare("INSERT INTO projects(id,name,created_at,updated_at) VALUES ('p','fixture',0,0)")
      .run()
    const command = canvas()
    const versions = () =>
      env.db.prepare('SELECT version_id,digest FROM flow_asset_versions ORDER BY 1').all()
    const before = versions()
    const original = workbench()
    let active = original
    const window = () => active as unknown as Electron.BrowserWindow
    const invoke = (channel: string, input: unknown) =>
      env.handlers.get(channel)!(
        {
          sender: active.webContents,
          senderFrame: active.webContents.mainFrame
        },
        input
      )
    const next = Promise.withResolvers<boolean>()
    let admitted = true
    let publish!: (state: LicenseSnapshot['state']) => void
    const service = {
      assertActive: () => {
        if (!admitted) throw new Error('denied')
      },
      observeCommercialState: (callback: typeof publish) => {
        publish = callback
      }
    } as unknown as LicenseService
    const desktop = new CommercialDesktop({
      service,
      currentWindow: window,
      expectedPage: url,
      currentProject: () => 'p',
      quitting: () => false,
      vault: { suspend: vi.fn(), resume: vi.fn() },
      stopLocalAccess: vi.fn(),
      retireWindow: async () => {},
      waitForActivation: () => next.promise,
      reopen: () => {
        active = workbench()
      },
      quit: vi.fn()
    })
    bindCommercialDesktop(desktop)
    let port!: FlowCommandDesktop
    const ledger = registerFlowCommandsIpc(window, (value) => {
      port = value
    })
    registerFlowPiSkillsIpc(window, () => true)
    expect(invoke(IPC.flowCommands.attach, { projectId: 'p' })).toMatchObject({ ok: true })
    const lookup = { projectId: 'p', commandId: 'cmd' }
    const prepared = invoke(IPC.flowCommands.prepare, command) as {
      data: { grant: FlowCommandGrant }
    }
    const grant = prepared.data.grant
    expect(ledger.pendingPhase({ ...lookup, leaseId: grant.leaseId })).toBe('admission')
    const transportFetch = vi.fn(async () =>
      Response.json({
        id: 'local-fixture',
        object: 'chat.completion',
        created: 1,
        model: 'fixture',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      })
    )
    const create = () =>
      createCatalogScopedAgentChatTransport(
        {
          connectionId: 'test',
          baseURL: 'http://127.0.0.1:1/v1',
          modelId: 'fixture'
        },
        transportFetch
      )
    const send = (transport: ReturnType<typeof create>) =>
      transport.withBudget(
        4096,
        async () =>
          (await generateText({ model: transport.model, prompt: 'ping', maxRetries: 0 })).text
      )
    const old = create()
    expect((await send(old)).result).toBe('ok')
    const queued = Promise.withResolvers<void>()
    ipcMain.handle('fixture:deferred', async () => {
      await queued.promise
      return send(create())
    })
    const awaiting = invoke('fixture:deferred', {})
    const attemptDelivery = async () => {
      const controller = new AbortController()
      const deadline = setTimeout(() => controller.abort(), 300)
      try {
        await port.deliver(grant, controller.signal)
        return 'sent'
      } catch (error) {
        return (error as { code: string }).code
      } finally {
        clearTimeout(deadline)
      }
    }
    admitted = false
    publish('locked')
    expect.soft(await invoke(IPC.skillLibrary.flowPiGrant, {})).toMatchObject({
      ok: false,
      error: { code: 'LICENSE_REQUIRED' }
    })
    expect.soft(port.isActive('p')).toBe(false)
    expect.soft(await attemptDelivery()).toBe('FLOW_PROJECT_INACTIVE')
    await expect.soft(send(old)).rejects.toMatchObject({ code: 'LICENSE_REQUIRED' })
    expect.soft(original.webContents.send).not.toHaveBeenCalled()
    expect.soft(transportFetch).toHaveBeenCalledTimes(1)
    admitted = true
    publish('active')
    next.resolve(true)
    await vi.waitFor(() => expect(active).not.toBe(original))
    expect.soft(port.isActive('p')).toBe(false)
    expect(invoke(IPC.flowCommands.attach, { projectId: 'p' })).toMatchObject({ ok: true })
    expect(port.isActive('p')).toBe(true)
    expect.soft(ledger.lookup(lookup)).toMatchObject({ state: 'unknown' })
    expect.soft(await attemptDelivery()).toBe('FLOW_LEASE_REJECTED')
    expect
      .soft(invoke(IPC.flowCommands.dispatch, command))
      .toMatchObject({ data: { state: 'unknown' } })
    expect.soft(active.webContents.send).not.toHaveBeenCalled()
    await expect.soft(send(old)).rejects.toMatchObject({ code: 'LICENSE_REQUIRED' })
    queued.resolve()
    await expect.soft(awaiting).rejects.toMatchObject({ code: 'LICENSE_REQUIRED' })
    expect.soft(transportFetch).toHaveBeenCalledTimes(1)
    expect((await send(create())).result).toBe('ok')
    expect.soft(transportFetch).toHaveBeenCalledTimes(2)
    expect(versions()).toEqual(before)
  } finally {
    setCommercialBusinessSuspended(false)
    env.db.close()
  }
})
