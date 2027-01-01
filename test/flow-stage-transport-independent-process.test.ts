import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { LocalAccessService } from '../src/main/agent-access/service'
import { CoordinationStore, type CoordinationRun } from '../src/main/agent-flow/coordination-store'
import { coordinationScopePayload } from '../src/main/agent-flow/coordinator-reviews'
import { workspaceHash } from '../src/main/agent-flow/workspace-context'
import { FlowTaskStore } from '../src/main/agent-flow/task-store'
import { buildHostedEffectiveInputPlan } from '../src/main/agent-flow/host-effective-input-plan'
import { AgentNodeConfigSchema } from '../src/shared/agent-flow/node-contracts'
import * as network from '../src/main/gateway/glm-request'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { rethrowNativeListenFailure } from './helpers/native-ipc-diagnostic'
import { IPC } from '../src/shared/contracts'
import type { StageAction } from '../src/shared/agent-flow/workspace-transport'
import { stageWorkspaceFlagKey } from '../src/main/agent-flow/stage-workspace-host'
import { startLocalAccessServer, type LocalAccessServer } from '../src/main/agent-access/server'
import { publishStageTransportPort } from '../src/main/agent-access/stage-workspace-bridge'
import { createFlowRendererTrust } from '../src/main/agent-flow/flow-renderer-trust'
import { registerStageWorkspacesIpc } from '../src/main/ipc/stage-workspaces.ipc'
import { createProject, openProject, saveProject } from '../src/main/store/projects.repo'
import { closeDb, getDb, setSetting } from '../src/main/store/db'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'

const fx = vi.hoisted(() => ({
  handlers: new Map<string, (ev: IpcMainInvokeEvent, input: unknown) => Promise<any>>(),
  decisions: [] as number[],
  prompts: 0
}))
vi.mock('electron', () => ({
  app: { isPackaged: false },
  dialog: {
    showMessageBox: async () => {
      fx.prompts++
      return { response: fx.decisions.shift() ?? 0 }
    }
  },
  BrowserWindow: {},
  ipcMain: { handle: (n: string, h: any) => fx.handlers.set(n, h) }
}))
const origin = 'http://127.0.0.1:5173/'
const key = () => Date.now() + ':' + randomUUID()
const frame = { url: origin, detached: false, isDestroyed: () => false }
const contents = Object.assign(new EventEmitter(), {
  isDestroyed: () => false,
  mainFrame: frame,
  getURL: () => origin
})
const win = Object.assign(new EventEmitter(), {
  isDestroyed: () => false,
  isVisible: () => true,
  webContents: contents
})
const currentGui = (action: StageAction, input: unknown) =>
  fx.handlers.get(IPC.flowStage[action])!(
    { senderFrame: frame, sender: contents } as unknown as IpcMainInvokeEvent,
    input
  )
let dir = '',
  out = '',
  cliPath = '',
  projectId = '',
  server: LocalAccessServer | undefined
let client: Client | undefined
const restore = new Map<string, string | undefined>()
const seen: string[] = []
const target = () => ({
  projectId,
  coordinatorId: 'shape:c',
  nodeId: 'shape:s',
  stageKey: 'shape:s',
  identity: { kind: 'preparation', preparationId: 'qa-synthetic-only' }
})
function env(): Record<string, string> {
  // Never inherit provider credentials, unrelated client credentials, or user's database path.
  const keys = [
    'PATH',
    'Path',
    'SystemRoot',
    'windir',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LD_LIBRARY_PATH',
    'LANG',
    'NODE_PATH'
  ]
  return Object.fromEntries([
    ...keys.filter((k) => process.env[k]).map((k) => [k, process.env[k]!]),
    ['ELECTRON_RUN_AS_NODE', '1'],
    ['CANVAS_DATA_DIR', dir],
    ['HOME', dir],
    ['USERPROFILE', dir],
    ['APPDATA', dir]
  ])
}
function observe(entry: string, action: string, r: any) {
  expect(r.operationId).toBe('flowStage.' + action)
  // Only the fixed operation and result code survive in host-side QA logs, never the DTO or bearer.
  seen.push(entry + ':' + action + ':' + (r.error?.code ?? r.status))
  return r
}
async function cli(action: string, input: unknown, k?: string) {
  const result = await new Promise<any>((res, rej) => {
    const c = spawn(process.execPath, [cliPath, 'flowStage', action, '--data-dir', dir], {
      env: env(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const timer = setTimeout(() => {
      c.kill()
      rej(Error('CLI_TIMEOUT'))
    }, 30000)
    let data = ''
    c.stdout.on('data', (b) => {
      data += String(b)
    })
    c.stderr.resume()
    c.once('error', (e) => {
      clearTimeout(timer)
      rej(e)
    })
    c.once('close', (code) => {
      clearTimeout(timer)
      try {
        const v = JSON.parse(data)
        expect(code).toBe(v.status === 'completed' ? 0 : v.status === 'unknown' ? 3 : 2)
        res(v)
      } catch (e) {
        rej(e)
      }
    })
    c.stdin.end(JSON.stringify({ input, ...(k ? { idempotencyKey: k } : {}) }))
  })
  return observe('CLI-process', action, result)
}
async function mcp(action: string, input: unknown, k?: string, session = client!) {
  const result = await session.callTool({
    name: 'flowStage_' + action,
    arguments: { input, ...(k ? { idempotencyKey: k } : {}) }
  })
  const r = result.structuredContent!
  expect(r).toBeTruthy()
  expect(result.isError).toBe(r.status !== 'completed')
  return observe('MCP-stdio', action, r)
}
function buildCurrentCli() {
  if (cliPath) return
  const parent = resolve('qa/verification')
  mkdirSync(parent, { recursive: true })
  out = mkdtempSync(join(parent, 'cli-'))
  const build = spawnSync(process.execPath, ['scripts/build-test-cli.mjs', basename(out)], {
    encoding: 'utf8',
    timeout: 90000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    windowsHide: true
  })
  if (build.status !== 0)
    throw Error('STAGE_QA_FRESH_CLI_BUILD_FAILED: ' + String(build.stderr).slice(-900))
  cliPath = join(out, 'local-agent.js')
  expect(existsSync(cliPath)).toBe(true)
  console.info(
    'STAGE_QA_CLI_SHA256',
    createHash('sha256').update(readFileSync(cliPath)).digest('hex')
  )
}
afterAll(() => {
  if (out && basename(out).startsWith('cli-') && resolve(out, '..') === resolve('qa/verification'))
    rmSync(out, { recursive: true, force: true })
})
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fc-stage-wire-'))
  for (const [k, v] of Object.entries({ CANVAS_DATA_DIR: dir, ELECTRON_RENDERER_URL: origin })) {
    restore.set(k, process.env[k])
    process.env[k] = v
  }
  fx.handlers.clear()
  fx.decisions.length = 0
  fx.prompts = 0
  seen.length = 0
  setGatewayEventSink({ emit: () => undefined })
  projectId = createProject('private QA transport only').id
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
  const nodes = ['shape:c', 'shape:s'].map((id) => ({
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
    content: { kind: 'text' as const, text: '' },
    exec: { status: 'idle' as const },
    meta: { source: 'input' as const, createdAt: 1 }
  }))
  saveProject({
    id: projectId,
    graph: { nodes, edges: [], groups: [] },
    tldrawSnapshot: {
      store: Object.fromEntries(
        nodes.map(({ id }) => [
          id,
          {
            id,
            type: 'node-card',
            props: {
              nodeType: 'agent',
              config: JSON.stringify(
                id === 'shape:c'
                  ? cfg
                  : {
                      ...cfg,
                      role: 'specialist',
                      allowedNodeIds: ['shape:qa-local-tool'],
                      modelDefinitionId: 'wire-model'
                    }
              )
            }
          }
        ])
      )
    }
  })
  registerStageWorkspacesIpc(
    () => win as unknown as BrowserWindow,
    (id) => id === projectId, undefined, undefined, createFlowRendererTrust({kind:'development',url:origin})
  )
}, 60000)
async function connectClient() {
  client = await siblingClient()
}
async function siblingClient() {
  buildCurrentCli()
  const sibling = new Client({ name: 'independent-stage-qa', version: '1' }, { capabilities: {} })
  await sibling.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, 'mcp', 'serve', '--profile', 'full', '--data-dir', dir],
      env: env(),
      stderr: 'pipe'
    })
  )
  return sibling
}
afterEach(async () => {
  await client?.close()
  client = undefined
  server?.close()
  server = undefined
  vi.restoreAllMocks()
  publishStageTransportPort(undefined)
  closeDb()
  setGatewayEventSink(null)
  for (const [k, v] of restore) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  restore.clear()
  if (dir && basename(dir).startsWith('fc-stage-wire-') && resolve(dir, '..') === resolve(tmpdir()))
    rmSync(dir, { recursive: true, force: true })
  console.info('STAGE_WIRE_OBSERVATIONS', JSON.stringify(seen))
})
async function connectHost() {
  server = await startLocalAccessServer({
    dataDirectory: dir,
    appVersion: 'wire-qa',
    activeProjectId: () => projectId
  }).catch((err) => rethrowNativeListenFailure(err, dir))
}
describe('current-source CLI process and MCP stdio, genuine socket and SQLite; display/consent is synthetic, not real human approval', () => {
  it('publishes 14 stage tools; both real clients fail closed when no desktop server is running', async () => {
    await connectClient()
    const ops = [
      'feature',
      'list',
      'open',
      'get',
      'save',
      'fork',
      'archive',
      'context',
      'discuss',
      'discussionScope',
      'authorizeDiscussion',
      'revokeDiscussion',
      'requestAccess',
      'revokeAccess'
    ]
    const listed = (await client!.listTools()).tools
    const names = listed.map((t) => t.name)
    for (const op of ['requestAccess', 'authorizeDiscussion']) {
      const tool = listed.find((t) => t.name === 'flowStage_' + op)
      const business = tool?.inputSchema.properties?.input as {
        properties?: Record<string, unknown>
        additionalProperties?: boolean
      }
      expect(business.additionalProperties).toBe(false)
      expect(business.properties).not.toHaveProperty('humanConfirmed')
      expect(business.properties).not.toHaveProperty('approved')
    }
    for (const op of ops) expect(names).toContain('flowStage_' + op)
    for (const call of [cli, mcp])
      expect((await call('feature', { projectId })).error?.code).toBe('APP_NOT_RUNNING')
  }, 140000)
  async function branchChecks(cli: Caller, mcp: Caller) {
    for (const call of [cli, mcp])
      expect((await call('feature', { projectId })).data).toEqual({ enabled: false })
    expect((await mcp('open', target())).error?.code).toBe('WORKSPACE_DISABLED')
    setSetting(stageWorkspaceFlagKey(projectId), 'true')
    const opened = await currentGui('open', target())
    expect(opened.ok).toBe(true)
    const scope = { ...target(), branchId: opened.data.branchId }
    expect(
      (
        await currentGui('save', {
          ...scope,
          expectedRevision: 0,
          operationId: 'gui-seed',
          patch: {
            draft: 'DRAFT_WIRE_A',
            input: 'PRIVATE_WIRE_INPUT',
            note: 'PRIVATE_WIRE_NOTE'
          }
        })
      ).data.revision
    ).toBe(1)
    const q = { ...scope, expectedRevision: 1 }
    for (const call of [cli, mcp]) {
      expect((await call('get', scope)).data).toMatchObject({ draft: '', input: '', turns: [] })
      expect((await call('get', { ...scope, includeBody: true })).error?.code).toBe(
        'WORKSPACE_FORBIDDEN'
      )
      expect((await call('requestAccess', { ...q, access: 'edit' }, key())).error?.code).toBe(
        'WORKSPACE_ACCESS_DENIED'
      )
    }
    expect(fx.prompts).toBe(2)
    // Explicit fixture decision only; it is neither a user decision nor native GUI evidence.
    fx.decisions.push(1)
    const gKey = key()
    expect((await cli('requestAccess', { ...q, access: 'edit' }, gKey)).data.access).toBe('edit')
    expect((await cli('get', { ...scope, includeBody: true })).data).toMatchObject({
      draft: 'DRAFT_WIRE_A',
      input: '',
      turns: []
    })
    expect((await mcp('get', { ...scope, includeBody: true })).error?.code).toBe(
      'WORKSPACE_FORBIDDEN'
    )
    const k = key(),
      write = { ...q, patch: { draft: 'DRAFT_WIRE_B' } }
    for (let i = 0; i < 2; i++) expect((await cli('save', write, k)).data.revision).toBe(2)
    expect((await cli('save', write, key())).error?.code).toBe('WORKSPACE_REVISION_CONFLICT')
    expect((await currentGui('get', scope)).data).toMatchObject({
      revision: 2,
      draft: 'DRAFT_WIRE_B',
      input: 'PRIVATE_WIRE_INPUT'
    })
    const fork = await cli('fork', { ...scope, expectedRevision: 2, forkSeq: 0 }, key())
    expect(fork.status).toBe('completed')
    expect(
      (await cli('get', { ...scope, branchId: fork.data.branchId, includeBody: true })).error?.code
    ).toBe('WORKSPACE_FORBIDDEN')
    // Preparation-only branch cannot borrow any previous formal task's model route; no request can run.
    const intent = { ...scope, expectedRevision: 2, message: 'synthetic text' }
    expect((await cli('context', intent)).error?.code).toBe('AGENT_EFFECTIVE_INPUT_UNAVAILABLE')
    expect((await mcp('context', intent)).error?.code).toBe('WORKSPACE_FORBIDDEN')
    expect(
      (await currentGui('revokeAccess', { ...scope, expectedRevision: 2, operationId: key() })).ok
    ).toBe(true)
    expect((await cli('get', { ...scope, includeBody: true })).error?.code).toBe(
      'WORKSPACE_FORBIDDEN'
    )
    expect((await cli('save', write, k)).error?.code).toBe('WORKSPACE_FORBIDDEN')
    expect((await cli('requestAccess', { ...q, access: 'edit' }, gKey)).status).not.toBe(
      'completed'
    )
    expect(fx.prompts).toBe(3)
    fx.decisions.push(1)
    expect(
      (await cli('requestAccess', { ...scope, access: 'edit', expectedRevision: 2 }, key())).data
        ?.access
    ).toBe('edit')
    expect((await cli('save', write, k)).error?.code).toBe('WORKSPACE_FORBIDDEN')
    expect((await currentGui('get', scope)).data.revision).toBe(2)
    const receipts = JSON.stringify(
      getDb().prepare('SELECT receipt_json FROM local_agent_operations').all()
    )
    for (const needle of [
      'PRIVATE_WIRE_INPUT',
      'PRIVATE_WIRE_NOTE',
      'DRAFT_WIRE_A',
      'DRAFT_WIRE_B'
    ])
      expect(receipts).not.toContain(needle)
  }
  it('genuine socket: same desktop/CLI/MCP branch and disk, consent, CAS/replay and revoke', async () => {
    await connectClient()
    await connectHost()
    await branchChecks(cli, mcp)
  }, 180000)
  it('service layer control (NOT wire): two principals, disk, consent, CAS/replay and revoke', async () => {
    const [a, b] = local()
    await branchChecks(a, b)
  }, 30000)
  it('genuine socket: discussion preview/send/replay, scoped model consent and eventual revocation', async () => {
    await connectClient()
    await connectHost()
    // Deliberately identical advertised names in two independent stdio sessions. A scope belongs to
    // a connection, not the client label. CLI is cross-checked in the other genuine-socket case.
    const sibling = await siblingClient()
    try {
      await modelChecks(mcp, (op, input, k) => mcp(op, input, k, sibling))
    } finally {
      await sibling.close()
    }
  }, 180000)
  it('service layer control (NOT wire): production discussion, SQLite grant lifecycle and one SDK outbound call', async () => {
    const [a, b] = local()
    await modelChecks(b, a)
  }, 45000)
})
type Caller = (action: string, input: unknown, key?: string) => Promise<any>
function local(): [Caller, Caller] {
  const service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'qa-only',
    exportDirectory: join(dir, 'qa-exports'),
    activeProjectId: () => projectId
  })
  const make =
    (id: string, source: string): Caller =>
    async (action, input, k) =>
      observe(
        'SVC-' + source,
        action,
        await service.dispatch(
          {
            apiVersion: 1,
            operationVersion: 1,
            requestId: randomUUID(),
            expectedDataStoreId: service.dataStoreId,
            clientId: source,
            operationId: 'flowStage.' + action,
            input,
            ...(k ? { idempotencyKey: k } : {})
          },
          id
        )
      )
  return [make('a'.repeat(64), 'cli'), make('b'.repeat(64), 'mcp-1111111111111111')]
}
async function modelChecks(send: Caller, other: Caller) {
  // Test-only local recipient. Replaces ONLY the network call; the production SDK serialises and
  // streams data, the real catalog resolves the pin, and the production host persists the turn.
  const db = getDb(),
    p = openProject(projectId)!,
    base = 'http://127.0.0.1:18847/v1'
  const requests: string[] = []
  const fetch = vi.spyOn(network, 'providerNetworkFetch').mockImplementation(async (url, init) => {
    expect(String(url)).toBe(base + '/chat/completions')
    expect(init?.method?.toUpperCase()).toBe('POST')
    const q = JSON.parse(String(init?.body))
    expect(q.model).toBe('synthetic-upstream')
    expect(q.tools).toBeUndefined()
    requests.push(String(init?.body))
    const event = (delta: object, finish_reason: string | null) =>
      'data: ' +
      JSON.stringify({
        id: 'qa',
        model: q.model,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason }]
      }) +
      '\n\n'
    return new Response(
      event({ content: 'wire fixture answer' }, null) + event({}, 'stop') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } }
    )
  })
  db.prepare(
    'INSERT INTO model_connections(id,name,protocol,base_url,created_at,updated_at) VALUES(?,?,?,?,?,?)'
  ).run('wire-connection', 'Synthetic local endpoint', 'openai-compatible', base, 'qa', 'qa')
  db.prepare(
    'INSERT INTO model_definitions(id,connection_id,model_id,name,capabilities_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?)'
  ).run(
    'wire-model',
    'wire-connection',
    'synthetic-upstream',
    'Synthetic fixture',
    JSON.stringify([{ operation: 'text.generate', acceptedAssetKinds: [] }]),
    'qa',
    'qa'
  )
  db.prepare(
    `INSERT INTO agent_tool_calling_validations(connection_id,model_definition_id,status,checked_at,connection_revision,model_revision)
    SELECT c.id,m.id,'verified','qa-fixture',c.agent_tool_calling_revision,m.agent_tool_calling_revision FROM model_definitions m
    JOIN model_connections c ON c.id=m.connection_id WHERE m.id=?`
  ).run('wire-model')
  const cfg = AgentNodeConfigSchema.parse({
    schemaVersion: 1,
    role: 'coordinator',
    interactionMode: 'collaborative',
    skills: [],
    tools: [],
    allowedNodeIds: ['shape:s'],
    maxSteps: 4,
    relations: []
  })
  const revision = workspaceHash(coordinationScopePayload(p, ['shape:s']))
  const task = {
    projectId,
    runId: 'wire-run',
    taskId: 'wire-task',
    stageKey: 'shape:s',
    round: 1,
    definitionRevision: revision
  }
  const { hosted } = buildHostedEffectiveInputPlan({
    mode: 'fixed-order',
    scope: task,
    receiver: {
      kind: 'specialist',
      stageNodeId: 'shape:s',
      allowedToolNodeIds: ['shape:qa-local-tool'],
      ownedTools: [{ nodeId: 'shape:qa-local-tool', ownerNodeId: 'shape:s' }],
      businessNodeIds: ['shape:s']
    },
    canvasEdges: [],
    admittedEdgeIds: [],
    selectors: [],
    authorizedBindings: [],
    deliveries: [],
    slots: [],
    budgetBytes: 2048
  })
  new CoordinationStore(db).create(
    {
      projectId,
      nodeId: 'shape:c',
      taskId: task.runId,
      config: cfg,
      scopeIds: ['shape:s'],
      scopeRevision: revision.slice(7),
      revision: 1,
      children: [{ nodeId: 'shape:s', taskId: task.taskId, round: 1, effectiveInputPlan: hosted }]
    } as CoordinationRun,
    []
  )
  new FlowTaskStore(db).create(
    {
      runtimeVersion: 1,
      projectId,
      agentNodeId: 'shape:s',
      taskId: task.taskId,
      coordinatorTaskId: task.runId,
      semanticRevision: revision,
      config: {
        ...cfg,
        role: 'specialist',
        allowedNodeIds: ['shape:qa-local-tool'],
        modelDefinitionId: 'wire-model'
      },
      goal: 'Synthetic QA',
      effectiveInputPlan: hosted,
      scopedRequestBudgetBytes: 16384,
      targets: [{ nodeId: 'shape:qa-local-tool', contractVersion: 1, inputs: [] }],
      traceId: 'qa-trace',
      spanId: 'qa-span'
    },
    []
  )
  setSetting(stageWorkspaceFlagKey(projectId), 'true')
  const t = { ...target(), identity: { kind: 'run', runId: task.runId } }
  const r = await currentGui('open', t)
  expect(r.ok).toBe(true)
  const scope = { ...t, branchId: r.data.branchId }
  const formalState = () => ({
    commands: db
      .prepare('SELECT COUNT(*) FROM flow_commands WHERE project_id=?')
      .pluck()
      .get(projectId),
    assets: db
      .prepare('SELECT COUNT(*) FROM flow_asset_versions WHERE project_id=?')
      .pluck()
      .get(projectId),
    root: workspaceHash(new CoordinationStore(db).byTask(projectId, task.runId)),
    canvas: workspaceHash(openProject(projectId))
  })
  const before = formalState()
  const staged = await currentGui('save', {
    ...scope,
    operationId: 'setup-seed',
    expectedRevision: 0,
    patch: { draft: 'WIRE_REJECTED_DRAFT', note: 'WIRE_SECRET_NOTE', input: 'WIRE_UNSENT' }
  })
  expect(staged.data.revision).toBe(1)
  fx.decisions.push(1)
  expect(
    (await send('requestAccess', { ...scope, access: 'edit', expectedRevision: 1 }, key())).data
      ?.access
  ).toBe('edit')
  const intent = { ...scope, expectedRevision: 1, message: 'synthetic question' }
  const choice = {
    ...scope,
    expectedRevision: 1,
    materialIndexes: [],
    allowDraft: false,
    allowHistory: false
  }
  expect((await send('discussionScope', scope)).data?.grant).toBe(null)
  expect((await send('context', intent)).error?.code).toBe('FLOW_WORKSPACE_SEND_NOT_AUTHORIZED')
  expect((await send('authorizeDiscussion', choice, key())).error?.code).toBe(
    'WORKSPACE_GRANT_DECLINED'
  )
  expect(fetch).toHaveBeenCalledTimes(0)
  fx.decisions.push(1)
  const modelPermit = key()
  expect((await send('authorizeDiscussion', choice, modelPermit)).data?.grant).toMatchObject({
    allowDraft: false,
    allowHistory: false
  })
  expect((await other('context', intent)).error?.code).toBe('WORKSPACE_FORBIDDEN')
  const preview = await send('context', intent)
  expect(preview.data).toMatchObject({ state: 'ready', draftIncluded: false })
  expect(fetch).toHaveBeenCalledTimes(0)
  const q = { ...intent, previewId: preview.data.previewId, confirmCost: true },
    k = key()
  const first = await send('discuss', q, k)
  expect(first.data).toMatchObject({ state: 'complete', branchId: scope.branchId })
  expect((await send('discuss', q, k)).data).toEqual(first.data)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(requests[0]).toContain('synthetic question')
  for (const privateText of ['WIRE_SECRET_NOTE', 'WIRE_REJECTED_DRAFT', 'WIRE_UNSENT'])
    expect(requests[0]).not.toContain(privateText)
  const revisionNow = (await currentGui('get', scope)).data.revision
  expect(
    (
      await currentGui('revokeAccess', {
        ...scope,
        expectedRevision: revisionNow,
        operationId: key()
      })
    ).ok
  ).toBe(true)
  expect((await send('discuss', q, k)).error?.code).toBe('WORKSPACE_FORBIDDEN')
  fx.decisions.push(1)
  expect(
    (
      await send(
        'requestAccess',
        { ...scope, access: 'edit', expectedRevision: revisionNow },
        key()
      )
    ).data?.access
  ).toBe('edit')
  expect((await send('discussionScope', scope)).data?.grant).toBe(null)
  expect((await send('context', { ...intent, expectedRevision: revisionNow })).error?.code).toBe(
    'FLOW_WORKSPACE_SEND_NOT_AUTHORIZED'
  )
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(formalState()).toEqual(before)
  const final = (await currentGui('get', scope)).data
  expect(final.turns.filter((turn: { role: string }) => turn.role === 'assistant')).toHaveLength(1)
  console.info(
    'STAGE_DISCUSSION_COUNTS',
    JSON.stringify({
      outboundSyntheticCalls: requests.length,
      assistantTurns: 1,
      paidServiceCalls: 0,
      formalStateChanged: false
    })
  )
}
