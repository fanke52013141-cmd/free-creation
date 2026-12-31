import { afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import type { ProjectFile, CanvasNode } from '../src/shared/types'
import { PROCESSOR_PORTS } from '../src/shared/agent-flow/processor-contract'
import { projectSemanticRevision } from '../src/main/agent-flow/command-intent'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { migrateDatabase } from '../src/main/store/db-migrations'
import {
  registerFlowCommandsIpc,
  type FlowCommandDesktop
} from '../src/main/ipc/flow-commands.ipc'
import { newVideoRecoveryLease } from '../src/main/agent-flow/scoped-video-recovery'
import type { FlowCommandGrant } from '../src/shared/agent-flow/commands'
import { registerFlowAgentsIpc } from '../src/main/ipc/flow-agents.ipc'
import { registerFlowAssetsIpc } from '../src/main/ipc/flow-assets.ipc'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { IPC } from '../src/shared/contracts'
import type { DiagnosticsEventInput } from '../src/shared/observability'

const state = vi.hoisted(() => ({
  db: null as Database.Database | null,
  file: null as ProjectFile | null,
  handlers: new Map<string, (event: unknown, input: unknown) => unknown>()
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, run: (event: unknown, input: unknown) => unknown) =>
      state.handlers.set(name, run)
  },
  // Production binds renderer-loss recovery to every window creation; tests
  // only exercise registered handlers, so app event wiring is a no-op here.
  app: { on: (): void => {} }
}))
vi.mock('../src/main/store/db', () => ({ getDb: () => state.db }))
vi.mock('../src/main/store/projects.repo', () => ({
  // The stage-workspace handlers share registration with command IPC. These
  // command-only tests must not touch the formal publication reader.
  readStageRevisionProject: () => { throw Error('unexpected formal revision read in command fixture') },
  openProject: (id: string) => (state.file?.meta.id === id ? state.file : null),
  // The publication wait stat-gates on this path; a missing file falls back to
  // openProject on every tick, matching the pre-gate behavior in tests.
  projectJsonPath: (id: string) => `projects/${id}/project.json`
}))
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  state.db?.close()
  state.db = null
  setGatewayEventSink(null)
  state.handlers.clear()
})
function fixture() {
  vi.useFakeTimers()
  const db = new Database(':memory:')
  state.db = db
  migrateDatabase(db)
  db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?, ?, 0, 0)').run(
    'p',
    'fixture'
  )
  const node = (id: string, type: string, config = '', text = '') => ({
    id,
    type: 'node-card',
    props: {
      nodeType: type,
      config,
      text,
      title: type,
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
    node('shape:source', 'text', '', 'private-fixture-body'),
    node('shape:target', 'processor'),
    node(
      'shape:agent',
      'agent',
      JSON.stringify({
        schemaVersion: 1,
        role: 'specialist',
        interactionMode: 'autonomous',
        skills: [],
        tools: [],
        allowedNodeIds: ['shape:target'],
        maxSteps: 4,
        relations: []
      }),
      'private-fixture-goal'
    )
  ]
  const file: ProjectFile = {
    version: 1,
    meta: { id: 'p', name: 'fixture', graphVersion: 1, createdAt: 0, updatedAt: 0 },
    groups: [],
    edges: [],
    nodes: shapes.map((shape): CanvasNode => ({
      id: shape.id,
      type: shape.props.nodeType as CanvasNode['type'],
      contractVersion: 1,
      title: shape.props.title,
      x: 0,
      y: 0,
      w: 340,
      h: 260,
      params: {},
      content: { kind: 'empty' },
      ports:
        shape.props.nodeType === 'processor' ? [...PROCESSOR_PORTS.in, ...PROCESSOR_PORTS.out] : [],
      exec: { status: 'idle' },
      meta: { source: 'input', createdAt: 0 }
    })),
    tldrawSnapshot: { store: Object.fromEntries(shapes.map((shape) => [shape.id, shape])) }
  }
  state.file = file
  const assets = new FlowAssetStore(db, (id) => (id === 'p' ? file : null))
  const asset = assets.submit({
    projectId: 'p',
    nodeId: 'shape:source',
    portId: 'out-text',
    submissionId: 'source',
    expectedGraphVersion: 1,
    traceId: 'trace',
    spanId: 'span'
  })
  const events: DiagnosticsEventInput[] = []
  setGatewayEventSink({
    emit: (event) => {
      if (event) events.push(event)
    }
  })
  const contents = { mainFrame: {}, on: vi.fn(), send: vi.fn() }
  const window = { isDestroyed: () => false, webContents: contents }
  let desktop!: FlowCommandDesktop
  const ledger = registerFlowCommandsIpc(() => window as never, (port) => { desktop = port })
  const event = { sender: contents, senderFrame: contents.mainFrame }
  const call = (channel: string, input: unknown, sender: unknown = event) =>
    state.handlers.get(channel)!(sender, input) as {
      ok: boolean
      data?: { state?: string }
      error?: { code: string }
    }
  const command = {
    schemaVersion: 1,
    kind: 'node.execute',
    commandId: 'cmd',
    projectId: 'p',
    taskId: 'task',
    agentNodeId: 'shape:agent',
    targetNodeId: 'shape:target',
    expectedSemanticRevision: projectSemanticRevision(file),
    contractVersion: 1,
    inputs: [{ targetPortId: 'in-value', assets: [asset.ref] }],
    traceId: 'trace-command',
    spanId: 'span-command'
  }
  call(IPC.flowCommands.attach, { projectId: 'p' })
  events.length = 0
  return { db, file, window, contents, event, call, ledger, desktop, command, events }
}
describe('desktop command IPC lifecycle and recovery', () => {
  it.each(['submit', 'list', 'read'] as const)('SEC-05 trusted-window asset %s cannot resolve an unknown project', async (operation) => {
    const f = fixture()
    registerFlowAssetsIpc(() => f.window as never)
    const original = f.db.prepare('SELECT version_id,digest FROM flow_asset_versions ORDER BY version_id').all()
    const version = original[0] as { version_id: string }
    const input = operation === 'read' ? { projectId: 'foreign-project', versionId: version.version_id }
      : operation === 'list' ? { projectId: 'foreign-project', nodeId: 'shape:source', portId: 'out-text' }
      : { projectId: 'foreign-project', nodeId: 'shape:source', portId: 'out-text', submissionId: 'foreign-submit', expectedGraphVersion: 1, traceId: 'trace', spanId: 'span' }
    expect(await state.handlers.get(IPC.flowAssets[operation])!(f.event, input)).toMatchObject({ ok: false, error: { code: 'ASSET_PROJECT_MISSING' } })
    expect(f.db.prepare('SELECT version_id,digest FROM flow_asset_versions ORDER BY version_id').all()).toEqual(original)
    expect(f.contents.send).not.toHaveBeenCalled()
    expect(JSON.stringify(f.events)).not.toContain('private-fixture')
  })
  it.each(['run', 'build', 'review', 'inspect', 'stop', 'pause', 'catalog', 'collaboration', 'cooperate'] as const)('SEC-01 blocks foreign sources on Agent %s before task effects', async (operation) => {
    const f = fixture()
    registerFlowAgentsIpc(() => f.window as never, { ledger: f.ledger, isActive: () => true, deliver: async () => { throw new Error('must not dispatch') } })
    for (const source of [{ sender: {}, senderFrame: {} }, { sender: f.contents, senderFrame: {} }]) {
      const result = await state.handlers.get(IPC.flowAgents[operation])!(source, { projectId: 'p', nodeId: 'shape:agent' })
      expect(result).toMatchObject({ ok: false, error: { code: 'FLOW_SENDER_REJECTED' } })
    }
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_agent_tasks').get()).toEqual({ n: 0 })
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_commands').get()).toEqual({ n: 0 })
    expect(f.contents.send).not.toHaveBeenCalled()
  })
  it('cancels only the matching Agent preflight and does not start a task', async () => {
    const f = fixture()
    const agent = (f.file.tldrawSnapshot as { store: Record<string, { props: { config: string } }> })
      .store['shape:agent']
    agent.props.config = JSON.stringify({
      ...JSON.parse(agent.props.config),
      modelDefinitionId: 'fixture-model'
    })
    let entered!: () => void, release!: () => void
    const admitted = new Promise<void>((done) => { entered = done })
    const gate = new Promise<void>((done) => { release = done })
    const model = vi.spyOn(SqliteModelHost.prototype, 'getModel').mockImplementationOnce(async () => {
      entered()
      await gate
      return {
        enabled: true, connectionId: 'fixture-connection', validation: {},
        capabilities: [{ operation: 'text.generate' }],
        agentToolCallingValidation: { status: 'verified' }
      } as unknown as NonNullable<Awaited<ReturnType<SqliteModelHost['getModel']>>>
    })
    const connection = vi.spyOn(SqliteModelHost.prototype, 'getConnection').mockResolvedValue({
      enabled: true, protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:5200/v1'
    } as unknown as NonNullable<Awaited<ReturnType<SqliteModelHost['getConnection']>>>)
    const secret = vi.spyOn(SqliteModelHost.prototype, 'readSecretForRequest').mockResolvedValue(null)
    const host = registerFlowAgentsIpc(() => f.window as never, {
      ledger: f.ledger,
      isActive: () => true,
      deliver: async () => { throw new Error('must not deliver') }
    })
    const run = vi.spyOn(host, 'run').mockRejectedValue(new Error('must not start'))
    const stop = vi.spyOn(host, 'stop')
    const address = { projectId: 'p', nodeId: 'shape:agent' }
    const raw = { ...address, requestId: 'preflight-owner', action: 'start', traceId: 't', spanId: 's' }
    const pending = state.handlers.get(IPC.flowAgents.run)!(f.event, raw)
    await admitted
    try {
      await expect(state.handlers.get(IPC.flowAgents.run)!(f.event, raw)).resolves.toMatchObject({
        ok: false, error: { code: 'AGENT_TASK_BUSY' }
      })
      const cancelled = await state.handlers.get(IPC.flowAgents.stop)!(f.event, {
        ...address, expectedRequestId: raw.requestId
      })
      expect(cancelled).toEqual({ ok: true, data: null })
    } finally { release() }
    try {
      await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'AGENT_CANCELLED' } })
      expect(run).not.toHaveBeenCalled()
      expect(stop).not.toHaveBeenCalled()
      expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_agent_tasks').get()).toEqual({ n: 0 })
      expect(f.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: 'agent.desktop.completed', attributes: expect.objectContaining({ cancellation: 'preflight' }) })
      ]))
    } finally {
      model.mockRestore(); connection.mockRestore(); secret.mockRestore(); run.mockRestore(); stop.mockRestore()
    }
  })
  it('CFG-03 rejects an unverified text-only model before creating an Agent task or model request', async () => {
    const f = fixture()
    const snapshot = f.file.tldrawSnapshot as {
      store: Record<string, { props: { config: string } }>
    }
    const config = JSON.parse(snapshot.store['shape:agent'].props.config) as Record<string, unknown>
    config.modelDefinitionId = 'text-only-model'
    snapshot.store['shape:agent'].props.config = JSON.stringify(config)

    const modelHost = new SqliteModelHost(f.db)
    modelHost.saveConnection({
      id: 'test-connection',
      name: 'local text-only fixture',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:5200/v1'
    })
    modelHost.saveModel({
      id: 'text-only-model',
      connectionId: 'test-connection',
      modelId: 'text-only',
      name: 'text-only',
      capabilities: [{
        operation: 'text.generate',
        asynchronous: false,
        streaming: true,
        acceptedAssetKinds: [],
        producedAssetKinds: [],
        controls: {}
      }]
    })
    registerFlowAgentsIpc(() => f.window as never, {
      ledger: f.ledger,
      isActive: () => true,
      deliver: async () => { throw new Error('must not dispatch') }
    })
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchSpy)
    f.events.length = 0

    const result = await state.handlers.get(IPC.flowAgents.run)!(f.event, {
      projectId: 'p',
      nodeId: 'shape:agent',
      action: 'start',
      requestId: 'request-cfg03',
      traceId: 'trace-cfg03',
      spanId: 'span-cfg03'
    }) as { ok: boolean; error?: { code: string } }

    expect(result).toMatchObject({ ok: false, error: { code: 'AGENT_MODEL_TOOL_UNVERIFIED' } })
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_agent_tasks').get()).toEqual({ n: 0 })
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_commands').get()).toEqual({ n: 0 })
    expect(f.file.meta.graphVersion).toBe(1)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(f.events.some((event) => event.event.startsWith('workflow.'))).toBe(false)
    expect(f.events.some((event) => event.event.startsWith('model.request.'))).toBe(false)
    expect(f.events.some((event) => event.event === 'node.started')).toBe(false)
  })
  it.each(['submit', 'list', 'read'] as const)('SEC-01 blocks foreign sources on asset %s before version effects', async (operation) => {
    const f = fixture()
    registerFlowAssetsIpc(() => f.window as never)
    const before = f.db.prepare('SELECT COUNT(*) AS n FROM flow_asset_versions').get()
    for (const source of [{ sender: {}, senderFrame: {} }, { sender: f.contents, senderFrame: {} }]) {
      expect(await state.handlers.get(IPC.flowAssets[operation])!(source, { projectId: 'p' })).toMatchObject({ ok: false, error: { code: 'ASSET_SENDER_REJECTED' } })
    }
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_asset_versions').get()).toEqual(before)
    expect(f.contents.send).not.toHaveBeenCalled()
  })
  it.each(['prepare', 'dispatch', 'check', 'commit', 'lookup', 'unknown', 'abort', 'availability', 'attach', 'detach'] as const)('SEC-01 rejects foreign window and child-frame calls to %s without side effects', (operation) => {
    const f = fixture()
    const input = ['prepare', 'dispatch'].includes(operation) ? f.command
      : ['check', 'unknown', 'abort'].includes(operation) ? { projectId: 'p', commandId: 'cmd', leaseId: 'lease' }
      : operation === 'availability' ? { projectId: 'p', nodeId: 'shape:target' }
      : ['attach', 'detach'].includes(operation) ? { projectId: 'p' }
      : { projectId: 'p', commandId: 'cmd' }
    for (const source of [{ sender: {}, senderFrame: {} }, { sender: f.contents, senderFrame: {} }]) {
      expect(f.call(IPC.flowCommands[operation], input, source)).toMatchObject({ ok: false, error: { code: 'FLOW_SENDER_REJECTED' } })
    }
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_commands').get()).toEqual({ n: 0 })
    expect(f.contents.send).not.toHaveBeenCalled()
    const starts = f.events.filter(event => event.event === 'command.operation.started')
    const ends = f.events.filter(event => event.event === 'command.operation.failed')
    expect(starts).toHaveLength(2)
    for (const start of starts) expect(ends.filter(end => end.traceId === start.traceId && end.spanId === start.spanId)).toHaveLength(1)
    // Unauthorized attach/detach must not change the active project's owner.
    expect(f.call(IPC.flowCommands.availability, { projectId: 'p', nodeId: 'shape:target' }).ok).toBe(true)
  })
  it.each(['long-id', 'unknown-key', 'prototype-key', 'duplicate-port', 'too-many-refs', 'self-target'])('SEC-02 rejects %s at command IPC without persistence or dispatch', (variant) => {
    const f = fixture()
    let command: unknown = f.command
    if (variant === 'long-id') command = { ...f.command, commandId: 'x'.repeat(129) }
    if (variant === 'unknown-key') command = { ...f.command, executeShell: true }
    if (variant === 'prototype-key') command = JSON.parse(JSON.stringify(f.command).slice(0, -1) + ',"__proto__":{"polluted":true}}')
    if (variant === 'duplicate-port') command = { ...f.command, inputs: [f.command.inputs[0], f.command.inputs[0]] }
    if (variant === 'too-many-refs') command = { ...f.command, inputs: [{ ...f.command.inputs[0], assets: Array(129).fill(f.command.inputs[0].assets[0]) }] }
    if (variant === 'self-target') command = { ...f.command, targetNodeId: f.command.agentNodeId }
    const result = f.call(IPC.flowCommands.dispatch, command)
    if (variant === 'prototype-key') {
      // Confirm the malformed value carries an own key so the IPC boundary is
      // tested against the raw object, not merely inherited prototype state.
      expect(Object.prototype.hasOwnProperty.call(command, '__proto__')).toBe(true)
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
      expect(result).toMatchObject({ ok: false, error: { code: 'FLOW_INPUT_INVALID' } })
      expect(JSON.stringify(result)).not.toContain('polluted')
    }
    expect(result.ok).toBe(false)
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_commands').get()).toEqual({ n: 0 })
    expect(f.contents.send).not.toHaveBeenCalled()
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(JSON.stringify(f.events)).not.toContain('executeShell')
    if (variant === 'prototype-key') {
      expect(JSON.stringify(f.events)).not.toContain('__proto__')
      expect(JSON.stringify(f.events)).not.toContain('polluted')
    }
  })
  it('rejects inactive projects before reserving or dispatching a command', () => {
    const f = fixture()
    f.call(IPC.flowCommands.detach, { projectId: 'p' })
    expect(f.call(IPC.flowCommands.dispatch, f.command).error?.code).toBe('FLOW_PROJECT_INACTIVE')
    expect(f.db.prepare('SELECT COUNT(*) n FROM flow_commands').get()).toEqual({ n: 0 })
    expect(f.contents.send).not.toHaveBeenCalled()
  })
  it('rejects foreign windows and child frames with one terminal and no private body', () => {
    const f = fixture(),
      input = { projectId: 'p', commandId: 'cmd' }
    expect(
      f.call(IPC.flowCommands.lookup, input, { sender: {}, senderFrame: {} }).error?.code
    ).toBe('FLOW_SENDER_REJECTED')
    expect(
      f.call(IPC.flowCommands.lookup, input, { sender: f.contents, senderFrame: {} }).error?.code
    ).toBe('FLOW_SENDER_REJECTED')
    const starts = f.events.filter((event) => event.event === 'command.operation.started')
    const ends = f.events.filter((event) => event.event === 'command.operation.failed')
    expect(starts).toHaveLength(2)
    expect(ends).toHaveLength(2)
    for (const start of starts)
      expect(
        ends.filter((end) => end.spanId === start.spanId && end.traceId === start.traceId)
      ).toHaveLength(1)
    expect(JSON.stringify(f.events)).not.toContain('private-fixture')
  })
  it('persists before dispatch, does not redispatch duplicates, and expires pending to unknown', () => {
    const f = fixture()
    expect(f.call(IPC.flowCommands.dispatch, f.command).data?.state).toBe('pending')
    expect(f.ledger.lookup({ projectId: 'p', commandId: 'cmd' }).state).toBe('pending')
    f.call(IPC.flowCommands.dispatch, { ...f.command, traceId: 'retry' })
    expect(f.contents.send).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(60000)
    expect(f.ledger.lookup({ projectId: 'p', commandId: 'cmd' }).state).toBe('unknown')
    expect(
      f.call(IPC.flowCommands.availability, { projectId: 'p', nodeId: 'shape:target' }).error?.code
    ).toBe('FLOW_NODE_OCCUPIED')
    expect(
      f.events.some(
        (event) => event.event === 'command.recovered' && event.attributes?.phase === 'timeout'
      )
    ).toBe(true)
  })
  it('keeps business reservation and response intact when the diagnostic sink throws', () => {
    const f = fixture()
    setGatewayEventSink({
      emit: () => {
        throw new Error('fake-secret-key')
      }
    })
    expect(f.call(IPC.flowCommands.dispatch, f.command).ok).toBe(true)
    expect(f.ledger.lookup({ projectId: 'p', commandId: 'cmd' }).state).toBe('pending')
    expect(f.contents.send).toHaveBeenCalledTimes(1)
  })
  it('logs a startup recovery failure without replay or exposing the database error', () => {
    const f = fixture()
    f.call(IPC.flowCommands.prepare, f.command)
    f.db.exec(
      "CREATE TRIGGER fail_recovery BEFORE UPDATE ON flow_commands BEGIN SELECT RAISE(ABORT, 'fake-secret-key'); END"
    )
    registerFlowCommandsIpc(() => f.window as never)
    f.call(IPC.flowCommands.attach, { projectId: 'p' })
    expect(
      f.events.some(
        (event) =>
          event.event === 'command.recovery_failed' && event.attributes?.phase === 'startup'
      )
    ).toBe(true)
    expect(f.call(IPC.flowCommands.dispatch, f.command).data?.state).toBe('pending')
    expect(f.contents.send).not.toHaveBeenCalled()
    expect(JSON.stringify(f.events)).not.toContain('fake-secret-key')
  })
})

it('A-19: an admitted command outlives the handshake timeout, not its parent budget', () => {
  const f = fixture()
  const command = { ...f.command, parentDeadlineAt: Date.now() + 600_000 }
  expect(f.call(IPC.flowCommands.dispatch, command).data?.state).toBe('pending')
  const grant = f.contents.send.mock.calls.at(-1)?.[1]
  const lookup = { projectId: 'p', commandId: 'cmd' }
  expect(f.call(IPC.flowCommands.check, { ...lookup, leaseId: grant.leaseId }).ok).toBe(true)
  vi.advanceTimersByTime(61_000)
  expect(f.ledger.lookup(lookup).state).toBe('pending')
  vi.advanceTimersByTime(538_999)
  expect(f.ledger.lookup(lookup).state).toBe('pending')
  vi.advanceTimersByTime(1)
  expect(f.ledger.lookup(lookup)).toMatchObject({
    state: 'unknown',
    code: 'FLOW_RESULT_UNCONFIRMED'
  })
  expect(f.contents.send).toHaveBeenCalledTimes(1)
  expect(
    f.call(IPC.flowCommands.availability, { projectId: 'p', nodeId: 'shape:target' }).error?.code
  ).toBe('FLOW_NODE_OCCUPIED')
})

it('an old scoped delivery poll cannot cancel or disarm a newer recovery lease', async () => {
  const f = fixture()
  const lookup = { projectId: 'p', commandId: 'cmd' }
  expect(f.call(IPC.flowCommands.dispatch, f.command).ok).toBe(true)
  const grant = f.contents.send.mock.calls.at(-1)?.[1] as FlowCommandGrant
  const rotate = () => {
    const leaseId = newVideoRecoveryLease('bound-supplier')
    f.db.prepare("UPDATE flow_commands SET lease_id=?,admitted=0 WHERE command_id='cmd'").run(leaseId)
    return { ...grant, command: { ...grant.command, effectiveInputPlanHash: 'sha256:' + 'a'.repeat(64) }, leaseId }
  }
  const first = rotate()
  const old = new AbortController()
  const stale = f.desktop.deliver(first, old.signal).catch((error: Error) => error.message)
  const live = f.desktop.deliver(rotate(), new AbortController().signal)
  old.abort()
  await vi.advanceTimersByTimeAsync(100)
  expect(await stale).toBe('FLOW_LEASE_REJECTED')
  expect(f.contents.send.mock.calls.filter(([topic]) => topic === IPC.flowCommands.cancel)).toEqual([])
  expect(f.ledger.lookup(lookup).state).toBe('pending')
  await vi.advanceTimersByTimeAsync(60_100)
  await live
  expect(f.ledger.lookup(lookup)).toMatchObject({
    state: 'unknown',
    code: 'FLOW_RESULT_UNCONFIRMED'
  })
})

it.each(['legacy', 'scoped'] as const)('a current %s delivery still relays cancellation', async (kind) => {
  const f = fixture()
  const lookup = { projectId: 'p', commandId: 'cmd' }
  expect(f.call(IPC.flowCommands.dispatch, f.command).ok).toBe(true)
  const original = f.contents.send.mock.calls.at(-1)?.[1] as FlowCommandGrant
  const leaseId = kind === 'scoped' ? newVideoRecoveryLease('bound-supplier') : original.leaseId
  f.db.prepare("UPDATE flow_commands SET lease_id=? WHERE command_id='cmd'").run(leaseId)
  const signal = new AbortController()
  const live = f.desktop.deliver({ ...original, leaseId }, signal.signal)
  signal.abort()
  await vi.advanceTimersByTimeAsync(100)
  await live
  expect(f.contents.send.mock.calls.filter(([topic]) => topic === IPC.flowCommands.cancel)).toEqual([
    [IPC.flowCommands.cancel, kind === 'scoped' ? { ...lookup, leaseId } : lookup]
  ])
  expect(f.ledger.lookup(lookup).state).toBe('unknown')
})


it('P3 adoption/readback IPC only accepts the active window main frame', async () => {
  const f = fixture()
  const host = registerFlowAgentsIpc(() => f.window as never, f.desktop)
  const adopt = {
    projectId: 'p',
    nodeId: 'shape:agent',
    taskId: 'p3-task',
    waitRevision: 1,
    revision: 0,
    eventId: 'p3-approve',
    action: 'submit',
    decision: 'approve',
    gateId: 'sha256:' + '3'.repeat(64),
    text: ''
  }
  const response = {
    task: {
      taskId: 'p3-task', state: 'waiting', waitKind: 'human', waitRevision: 1, decisions: 1, tools: 1
    },
    goal: 'P3 test',
    revision: 1,
    messages: [],
    inputs: [],
    candidates: []
  } as const
  const cooperate = vi.spyOn(host, 'cooperate')
    .mockResolvedValue(response as unknown as Awaited<ReturnType<typeof host.cooperate>>)
  const read = vi.spyOn(host, 'collaboration')
    .mockReturnValue(response as unknown as ReturnType<typeof host.collaboration>)
  const secondWindow = { mainFrame: {} }
  const otherRenderer = { sender: secondWindow, senderFrame: secondWindow.mainFrame }
  const childFrame = { sender: f.contents, senderFrame: {} }
  for (const context of [otherRenderer, childFrame]) {
    await expect(state.handlers.get(IPC.flowAgents.cooperate)!(context, adopt)).resolves.toMatchObject({
      ok: false, error: { code: 'FLOW_SENDER_REJECTED' }
    })
    await expect(state.handlers.get(IPC.flowAgents.collaboration)!(context, {
      projectId: adopt.projectId, nodeId: adopt.nodeId
    })).resolves.toMatchObject({ ok: false, error: { code: 'FLOW_SENDER_REJECTED' } })
  }
  expect(cooperate).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  await expect(state.handlers.get(IPC.flowAgents.cooperate)!(f.event, adopt)).resolves.toMatchObject({ ok: true })
  expect(cooperate).toHaveBeenCalledExactlyOnceWith(adopt)
  await expect(state.handlers.get(IPC.flowAgents.collaboration)!(f.event, {
    projectId: adopt.projectId, nodeId: adopt.nodeId
  })).resolves.toMatchObject({ ok: true })
  expect(read).toHaveBeenCalledExactlyOnceWith({ projectId: adopt.projectId, nodeId: adopt.nodeId })
})

it('accepts desktop dispatch controls only from the business main frame and only for an exact wait', async () => {
  const f = fixture()
  const host = registerFlowAgentsIpc(() => f.window as never, f.desktop)
  const control = vi.spyOn(host, 'controlDispatch').mockReturnValue({
    taskId: 'known-task', state: 'waiting', waitKind: null, paused: false, waitRevision: 2, decisions: 0, tools: 0
  })
  const address = { projectId: 'p', nodeId: 'shape:agent' }
  const dispatch = { ...address, action: 'unpause', expectedTaskId: 'known-task',
    expectedWaitRevision: 2, expectedState: 'waiting' }
  const handler = state.handlers.get(IPC.flowAgents.pause)!
  await expect(handler({ sender: f.contents, senderFrame: {} }, dispatch))
    .resolves.toMatchObject({ ok: false, error: { code: 'FLOW_SENDER_REJECTED' } })
  for (const raw of [address, { ...dispatch, expectedWaitRevision: -1 },
    { ...dispatch, action: 'resume' }, { ...dispatch, humanConfirmed: 'gui' }]) {
    await expect(handler(f.event, raw)).resolves.toMatchObject({ ok: false, error: { code: 'AGENT_INPUT_INVALID' } })
  }
  expect(control).not.toHaveBeenCalled()
  await expect(handler(f.event, dispatch)).resolves.toMatchObject({ ok: true, data: { paused: false } })
  expect(control).toHaveBeenCalledExactlyOnceWith(dispatch)
})

it('H06 narrow preview rejects external actor and client approval fields; trusted query only',async()=>{
  const f=fixture()
  const host=registerFlowAgentsIpc(()=>f.window as never,f.desktop)
  const query={projectId:'p',nodeId:'shape:agent',expectedTaskId:'fixture-wait',expectedWaitRevision:1}
  const preview=vi.spyOn(host,'previewAdoption').mockReturnValue({
    binding:{projectId:'p',coordinatorNodeId:query.nodeId,parentTaskId:query.expectedTaskId,waitRevision:1,
      childNodeId:'child',childTaskId:'child-task',round:1,reworkRound:0,scopeRevision:'fixture',candidates:[],downstream:[]},
    values:[],digest:'a'.repeat(64)})
  const handler=state.handlers.get(IPC.flowAgents.adoptionPreview)!
  await expect(handler({sender:f.contents,senderFrame:{}},query)).resolves.toMatchObject({ok:false,error:{code:'FLOW_SENDER_REJECTED'}})
  for(const raw of [{...query,humanConfirmed:'gui'},{...query,receiptActorScope:'a'.repeat(64)},{...query,adoptionDigest:'b'.repeat(64)}])
    await expect(handler(f.event,raw)).resolves.toMatchObject({ok:false,error:{code:'AGENT_INPUT_INVALID'}})
  expect(preview).not.toHaveBeenCalled()
  await expect(handler(f.event,query)).resolves.toMatchObject({ok:true})
  expect(preview).toHaveBeenCalledExactlyOnceWith(query)
})

it('a queued manual check survives detach only once for the exact project/node/run, and never dispatches', () => {
  const f = fixture()
  const key = { projectId: 'p', nodeId: 'shape:target' }
  const runId = '00112233-4455-4677-8899-aabbccddeeff'
  const check = (phase: string, override = {}) => f.call(IPC.flowCommands.availability, { ...key, queuedRun: { runId, phase }, ...override })
  expect(check('reserve').ok).toBe(true)
  f.call(IPC.flowCommands.detach, { projectId: 'p' })
  expect(check('reserve', { nodeId: 'other' }).ok).toBe(false)
  expect(check('admit', { projectId: 'other' }).ok).toBe(false)
  expect(check('admit', { nodeId: 'other' }).ok).toBe(false)
  expect(f.call(IPC.flowCommands.availability, key).ok).toBe(false)
  expect(check('admit').ok).toBe(true)
  expect(check('admit').ok).toBe(false)
  expect(f.contents.send).not.toHaveBeenCalled()
})

it('a newly occupied node cannot use an old queue check after navigation', () => {
  const f = fixture()
  const key = { projectId: 'p', nodeId: 'shape:target' }
  const runId = '00112233-4455-4677-8899-aabbccddeeff'
  const check = (phase: string) => f.call(IPC.flowCommands.availability, { ...key, queuedRun: { runId, phase } })
  expect(check('reserve').ok).toBe(true)
  expect(f.call(IPC.flowCommands.prepare, f.command).ok).toBe(true)
  f.call(IPC.flowCommands.detach, { projectId: 'p' })
  expect(check('admit').error?.code).toBe('FLOW_NODE_OCCUPIED')
  expect(check('admit').error?.code).toBe('FLOW_LEASE_REJECTED')
  expect(f.contents.send).not.toHaveBeenCalled()
})

it.each(['release', 'did-navigate', 'render-process-gone', 'destroyed'])('cleans a queued manual receipt on %s', (why) => {
  const f = fixture()
  const runId = '00112233-4455-4677-8899-aabbccddeeff'
  const check = (phase: string) => f.call(IPC.flowCommands.availability, { projectId: 'p', nodeId: 'shape:target', queuedRun: { runId, phase } })
  expect(check('reserve').ok).toBe(true)
  f.call(IPC.flowCommands.detach, { projectId: 'p' })
  if (why === 'release') expect(check('release').ok).toBe(true)
  else f.contents.on.mock.calls.find(([event]) => event === why)![1]()
  expect(check('admit').error?.code).toBe('FLOW_LEASE_REJECTED')
  expect(f.contents.send).not.toHaveBeenCalled()
  expect(f.events.filter(event => event.event === 'command.operation.started')).toHaveLength(
    f.events.filter(event => event.event === 'command.operation.completed' || event.event === 'command.operation.failed').length)
})

it.each(['detach and reopen', 'replace active project and reopen', 'without leaving'])(
  'denies an admitted reservation for a deleted persisted target %s',
  (transition) => {
    const f = fixture()
    const key = { projectId: 'p', nodeId: 'shape:target' }
    const runId = '00112233-4455-4677-8899-aabbccddeeff'
    const check = (phase: string) =>
      f.call(IPC.flowCommands.availability, { ...key, queuedRun: { runId, phase } })
    expect(check('reserve').ok).toBe(true)
    if (transition === 'detach and reopen') {
      expect(f.call(IPC.flowCommands.detach, { projectId: 'p' }).ok).toBe(true)
    } else if (transition === 'replace active project and reopen') {
      state.file = { ...f.file, meta: { ...f.file.meta, id: 'other' }, nodes: [] }
      expect(f.call(IPC.flowCommands.attach, { projectId: 'other' }).ok).toBe(true)
      state.file = f.file
    }
    f.file.nodes = f.file.nodes.filter((node) => node.id !== key.nodeId)
    if (transition !== 'without leaving')
      expect(f.call(IPC.flowCommands.attach, { projectId: 'p' }).ok).toBe(true)
    expect(check('admit').error?.code).toBe('FLOW_NODE_MISSING')
    expect(check('admit').error?.code).toBe('FLOW_LEASE_REJECTED')
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_commands').get()).toEqual({ n: 0 })
    expect(f.contents.send).not.toHaveBeenCalled()
  }
)

it.each([
  ['same mount, still unsaved', false, false, true],
  ['reopened without saving', true, false, false],
  ['reopened after normal save', true, true, true]
] as const)(
  'preserves the ordinary new-node path: %s',
  (_description, leave, save, allowed) => {
    const f = fixture()
    const key = { projectId: 'p', nodeId: 'shape:new' }
    const runId = '00112233-4455-4677-8899-aabbccddeeff'
    const check = (phase: string) =>
      f.call(IPC.flowCommands.availability, { ...key, queuedRun: { runId, phase } })
    expect(check('reserve').ok).toBe(true)
    if (save) f.file.nodes.push({ ...f.file.nodes[1], id: key.nodeId })
    if (leave) {
      expect(f.call(IPC.flowCommands.detach, { projectId: 'p' }).ok).toBe(true)
      expect(f.call(IPC.flowCommands.attach, { projectId: 'p' }).ok).toBe(true)
    }
    if (allowed) expect(check('admit').ok).toBe(true)
    else expect(check('admit').error?.code).toBe('FLOW_NODE_MISSING')
    expect(check('admit').error?.code).toBe('FLOW_LEASE_REJECTED')
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_commands').get()).toEqual({ n: 0 })
    expect(f.contents.send).not.toHaveBeenCalled()
  }
)
