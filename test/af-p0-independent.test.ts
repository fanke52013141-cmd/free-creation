import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CanvasNode, ProjectFile } from '../src/shared/types'
import type { GatewayEvent } from '../src/shared/contracts'
import type { NodeExecutionContext } from '../src/shared/engine/executor-types'
import type { GatewayClient } from '../src/shared/engine/gateway-client'
import type { PiCapabilityBinding } from '../src/shared/pi-capabilities'
import type { NodeExecuteCommand } from '../src/shared/agent-flow/commands'
import { computeInputFingerprint } from '../src/shared/engine/input-fingerprint'
import { aiProcessExecutor } from '../src/shared/engine/executors/aiProcess'
import { FlowGraphSchema, validateFlowGraph } from '../src/shared/agent-flow/flow-graph'
import { flowAgentFailureMessage } from '../src/shared/agent-flow/failure-messages'
import { compileFlowGraph } from '../src/shared/agent-flow/flow-graph-compiler'
import { flowTargetContract, flowTargetPorts } from '../src/shared/agent-flow/video-adapter'
import { BUILTIN_CONTENT_SKILLS } from '../src/shared/skill-agent'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { PiCapabilityService } from '../src/main/pi-capabilities/service'
import { PiCapabilityStore } from '../src/main/pi-capabilities/store'
import { digest } from '../src/main/pi-capabilities/errors'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { FlowAgentDesktopHost } from '../src/main/agent-flow/desktop-host'
import { projectSemanticRevision } from '../src/main/agent-flow/command-intent'

const projectId = 'af-p0-qa'
const previewId = 'qa-preview'
const sourceId = 'shape:source'
const agentId = 'shape:expert'
const targetId = 'shape:process'
const scope = { projectId, nodeId: targetId, kind: 'ai-process' } as const
const deny = { code: 'FLOW_PI_CAPABILITY_FORBIDDEN', phase: 'ai-process-config' }
const featureKey = 'text.process'
const provider = 'qa-provider'
const modelId = 'qa-model'
const modelKey = provider + '::' + modelId
const jsonSchema = { id: 'storyboard.shots', version: 2 }
const flowJsonModel = { featureKey, expectedModelKey: modelKey, requestBudgetBytes: 8192 }
const pinned = { mode: 'json', featureKey, jsonSchema, flowJsonModel }
const storyboard = {
  shots: [
    { id: 'shot-1', sceneId: 'pond', action: '贴标', durationMs: 2000, assetIds: ['capybara'] }
  ],
  boards: [
    { id: 'board-1', layout: '2x2', orientation: 'landscape', slots: ['shot-1', null, null, null] }
  ]
}
const ordinary = { mode: 'text', featureKey }
const dbs: Array<Database.Database> = []
afterEach(() => {
  vi.unstubAllGlobals()
  for (const db of dbs.splice(0)) db.close()
})

function fixture() {
  const db = new Database(':memory:')
  dbs.push(db)
  migrateDatabase(db)
  db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run(
    projectId,
    'P0 QA'
  )
  const expertConfig = {
    schemaVersion: 1,
    role: 'specialist',
    interactionMode: 'collaborative',
    modelDefinitionId: 'qa-specialist',
    skills: [],
    tools: [{ id: 'node.execute', version: '1' }],
    allowedNodeIds: [targetId],
    maxSteps: 3,
    relations: []
  }
  const shape = (id: string, nodeType: CanvasNode['type'], text: string, config: unknown) => ({
    id,
    type: 'node-card',
    props: {
      nodeType,
      title: nodeType,
      text,
      config: JSON.stringify(config),
      mediaId: '',
      mediaPath: '',
      mediaMime: '',
      exec: 'idle',
      w: 320,
      h: 240
    },
    meta: {} as Record<string, unknown>
  })
  const source = shape(sourceId, 'text', '固定本地验收输入', {})
  const expert = shape(agentId, 'agent', '完成专家工作', expertConfig)
  const target = shape(targetId, 'ai-process', '', ordinary)
  const nodes = [source, expert, target].map((record): CanvasNode => {
    const node: CanvasNode = {
      id: record.id,
      type: record.props.nodeType,
      title: record.props.title,
      contractVersion: record === source ? 3 : 1,
      x: 0,
      y: 0,
      w: 320,
      h: 240,
      ports: [],
      params: { config: record.props.config },
      content: record.props.text ? { kind: 'text', text: record.props.text } : { kind: 'empty' },
      exec: { status: 'idle' },
      meta: { source: 'input', createdAt: 0 }
    }
    node.ports = flowTargetPorts(node)
    return node
  })
  const file: ProjectFile = {
    version: 1,
    meta: { id: projectId, name: 'P0 QA', createdAt: 0, updatedAt: 0, graphVersion: 1 },
    nodes,
    groups: [],
    edges: [
      {
        id: 'qa-data',
        from: { nodeId: sourceId, portId: 'out-text' },
        to: { nodeId: targetId, portId: 'in-text' }
      }
    ],
    tldrawSnapshot: {
      store: Object.fromEntries([source, expert, target].map((record) => [record.id, record]))
    }
  }
  const read = (id: string) => (id === projectId ? file : null)
  const ledger = new FlowCommandLedger(db, read)
  const assets = new FlowAssetStore(db, read)
  const asset = assets.submit({
    projectId,
    nodeId: sourceId,
    portId: 'out-text',
    submissionId: 'qa-source',
    expectedGraphVersion: 1,
    traceId: 'qa-trace',
    spanId: 'qa-span'
  })
  const model = vi.fn(async () => ({ decide: async () => ({ kind: 'wait' as const }) }))
  const deliver = vi.fn()
  const host = new FlowAgentDesktopHost(db, read, { ledger, isActive: () => true, deliver }, model)
  const command = (): NodeExecuteCommand => ({
    schemaVersion: 1,
    kind: 'node.execute',
    projectId,
    agentNodeId: agentId,
    targetNodeId: targetId,
    taskId: 'qa-task',
    commandId: 'qa-command',
    contractVersion: 1,
    expectedSemanticRevision: projectSemanticRevision(file),
    inputs: [{ targetPortId: 'in-text', assets: [asset.ref] }],
    traceId: 'qa-trace',
    spanId: 'qa-span'
  })
  const request = {
    projectId,
    nodeId: agentId,
    requestId: previewId,
    action: 'start' as const,
    traceId: 'qa-trace',
    spanId: 'qa-span'
  }
  const recordConfig = (raw: object, projection: object = raw): void => {
    target.props.config = JSON.stringify(raw)
    nodes[2].params.config = JSON.stringify(projection)
  }
  // Seed a harmless synthetic catalog entry without touching any MCP endpoint.
  const store = new PiCapabilityStore(db)
  const serverId = 'qa-counter'
  const descriptor = {
    name: 'fixture_receipt',
    description: 'Tests use descriptor only; never dispatched.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  }
  const tool = { ...descriptor, contentHash: digest(descriptor) }
  store.addServer(projectId, {
    serverId,
    name: 'P0 test fixture',
    transport: 'http',
    endpoint: 'https://p0-test.invalid/mcp',
    enabled: false,
    tools: []
  })
  store.changeServer(projectId, serverId, [tool])
  store.changeServer(projectId, serverId, true)
  const confirm = vi.fn(async () => true)
  const pi = new PiCapabilityService(db, { isActive: () => true, confirm })
  const fetch = vi.fn(() => {
    throw new Error('Network not allowed in the P0 test fixture')
  })
  vi.stubGlobal('fetch', fetch)
  async function grant(
    kind: 'tool' | 'auto-install',
    nodeScope: { projectId: string; nodeId: string; kind: 'chat' | 'ai-process' } = scope
  ): Promise<PiCapabilityBinding> {
    const binding: PiCapabilityBinding =
      kind === 'tool'
        ? { skills: [], tools: [{ serverId, name: tool.name, contentHash: tool.contentHash }] }
        : { skills: [], tools: [], autoInstall: true }
    await pi.dispatch({ ...nodeScope, action: 'grant', binding })
    expect(store.grant(nodeScope)?.binding).toEqual(binding)
    return binding
  }
  function counts() {
    return Object.fromEntries(
      [
        'flow_agent_tasks',
        'flow_commands',
        'flow_command_tasks',
        'flow_asset_submissions',
        'flow_asset_versions',
        'pi_tool_calls',
        'tasks'
      ].map((table) => [
        table,
        (db.prepare('SELECT COUNT(*) AS n FROM ' + table).get() as { n: number }).n
      ])
    )
  }
  return {
    db,
    nodes,
    target,
    ledger,
    model,
    deliver,
    host,
    command,
    request,
    recordConfig,
    confirm,
    fetch,
    pi,
    grant,
    store,
    counts,
    asset
  }
}

function testGraph(params: unknown) {
  return FlowGraphSchema.parse({
    schemaVersion: 1,
    graphId: 'qa-p0-compile',
    name: 'P0',
    goal: '合同保留',
    entry: 'brief',
    exits: ['produce'],
    nodes: [
      {
        nodeId: 'brief',
        title: 'brief',
        goal: '填写',
        completion: '完成',
        kind: 'human-task',
        participation: 'human'
      },
      {
        nodeId: 'produce',
        title: '分镜',
        goal: '打磨分镜',
        completion: '完成',
        kind: 'capability',
        participation: 'autonomous',
        capability: 'ai-process@1',
        params
      }
    ],
    edges: [
      {
        from: { nodeId: 'brief', portId: 'out-text' },
        to: { nodeId: 'produce', portId: 'in-text' }
      }
    ]
  })
}

function executeEntry(f: ReturnType<typeof fixture>) {
  const listeners = new Set<(event: GatewayEvent) => void>()
  const updateResult = vi.fn()
  const resolveModelFeature = vi.fn(async () => ({
    ok: true as const,
    data: {
      featureKey,
      providerId: provider,
      modelId,
      modelKey,
      operation: 'text.generate' as const
    }
  }))
  const chatStart = vi.fn<GatewayClient['chatStart']>(async (input) => {
    const requested = input.nodeAgent?.piCapabilities
    if (requested) {
      const handle = await f.pi.openNodeTools(
        { ...scope, runId: 'qa-model-run', signal: new AbortController().signal },
        requested
      )
      expect(handle.tools.length).toBeGreaterThan(0)
      await handle.close()
    }
    const taskId = 'qa-gateway-task'
    queueMicrotask(() => {
      for (const listener of listeners) {
        listener({
          taskId,
          kind: 'chat-delta',
          text: input.flowJsonModel ? JSON.stringify(storyboard) : '模拟结果'
        })
        listener({ taskId, kind: 'chat-done' })
      }
    })
    return { ok: true, data: { taskId } }
  })
  const context = {
    node: { id: targetId, type: 'ai-process' },
    shape: f.target,
    projectId,
    runId: 'qa-model-run',
    signal: { cancelled: false },
    updateResult,
    inputs: new Map([
      [
        'in-text',
        [
          {
            type: 'text',
            value: { kind: 'text', text: '仅本地验收输入' },
            source: { nodeId: sourceId, portId: 'out-text', runId: 'qa-source-run' },
            createdAt: 0
          }
        ]
      ]
    ]),
    providers: [
      {
        id: provider,
        name: 'P0 fixture',
        models: [
          { id: modelId, name: 'P0 fixture', modality: 'text', operations: ['text.generate'] }
        ]
      }
    ],
    gateway: {
      resolveModelFeature,
      chatStart,
      chatCancel: async () => ({ ok: true, data: true }),
      onEvent(listener: (event: GatewayEvent) => void) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }
    }
  } as unknown as NodeExecutionContext
  return { context, chatStart, resolveModelFeature, updateResult }
}

describe('P0 independently verifies real admission, exact binding and compatibility', () => {
  it.each(['tool', 'auto-install'] as const)(
    '%s: permitted standalone, never enters controlled host or ledger',
    async (kind) => {
      const f = fixture()
      const binding = await f.grant(kind)
      f.recordConfig({ ...ordinary, piCapabilities: binding })
      const stored = f.target.props.config
      const approvalCount = f.confirm.mock.calls.length
      // The same saved configuration and genuine grant do run if the user runs the node standalone.
      const run = executeEntry(f)
      expect(await aiProcessExecutor(run.context)).toMatchObject({ status: 'done' })
      expect(run.chatStart).toHaveBeenCalledOnce()
      expect(run.chatStart.mock.calls[0][0].nodeAgent?.piCapabilities).toEqual(binding)
      const before = f.counts()
      expect(() => f.host.describeAssignment(f.request)).toThrow(expect.objectContaining(deny))
      await expect(f.host.run(f.request)).rejects.toMatchObject(deny)
      for (const principal of ['internal', 'external'] as const) {
        expect(() => f.ledger.prepare(f.command(), principal)).toThrow(
          expect.objectContaining(deny)
        )
      }
      expect(f.counts()).toEqual(before)
      expect(f.model).not.toHaveBeenCalled()
      expect(f.deliver).not.toHaveBeenCalled()
      expect(f.fetch).not.toHaveBeenCalled()
      expect(f.confirm).toHaveBeenCalledTimes(approvalCount)
      expect(f.target.props.config).toBe(stored)
      expect(f.store.grant(scope)?.binding).toEqual(binding)
    }
  )

  it('authoritative saved node config wins even if the derived graph still shows ordinary settings', async () => {
    const f = fixture()
    const binding = await f.grant('tool')
    f.recordConfig({ ...ordinary, piCapabilities: binding }, ordinary)
    const before = f.counts()
    expect(() => f.host.describeAssignment(f.request)).toThrow(expect.objectContaining(deny))
    expect(() => f.ledger.prepare(f.command())).toThrow(expect.objectContaining(deny))
    expect(f.counts()).toEqual(before)
    expect(f.model).not.toHaveBeenCalled()
    expect(f.deliver).not.toHaveBeenCalled()
    expect(f.fetch).not.toHaveBeenCalled()
  })

  it('rechecks an ordinary lease after edited configuration without admitting execution', async () => {
    const f = fixture()
    const prepared = f.ledger.prepare(f.command())
    if (prepared.state !== 'ready') throw new Error('fixture must produce a genuine legacy lease')
    const lease = {
      projectId,
      commandId: prepared.grant.command.commandId,
      leaseId: prepared.grant.leaseId
    }
    expect(f.ledger.pendingPhase(lease)).toBe('admission')
    const binding = await f.grant('auto-install')
    f.recordConfig({ ...ordinary, piCapabilities: binding })
    expect(() => f.ledger.check(lease)).toThrow(
      expect.objectContaining({ code: 'FLOW_REVISION_CONFLICT' })
    )
    expect(f.ledger.pendingPhase(lease)).toBe('admission')
    expect(f.db.prepare('SELECT admitted, ever_admitted FROM flow_commands').all()).toEqual([
      { admitted: 0, ever_admitted: 0 }
    ])
    expect(f.model).not.toHaveBeenCalled()
    expect(f.deliver).not.toHaveBeenCalled()
    expect(f.fetch).not.toHaveBeenCalled()
  })

  it.each([
    ordinary,
    { ...ordinary, agent: { skills: [BUILTIN_CONTENT_SKILLS[0]] } },
    { ...ordinary, piCapabilities: { skills: [], tools: [], autoInstall: false } }
  ])('preserves the existing regular/embedded Skill/empty selection flow command %#', (config) => {
    const f = fixture()
    f.recordConfig(config)
    expect(f.host.describeAssignment(f.request).targets).toHaveLength(1)
    const prepared = f.ledger.prepare(f.command())
    if (prepared.state !== 'ready') throw new Error('legacy legal config must still prepare')
    f.ledger.check({
      projectId,
      commandId: prepared.grant.command.commandId,
      leaseId: prepared.grant.leaseId
    })
    expect(f.db.prepare('SELECT admitted, ever_admitted FROM flow_commands').all()).toEqual([
      { admitted: 1, ever_admitted: 1 }
    ])
    expect(f.model).not.toHaveBeenCalled()
    expect(f.fetch).not.toHaveBeenCalled()
  })

  it('rejects controlled Chat before model or ledger while the same standalone scope keeps its grant', async () => {
    const f = fixture()
    const chatScope = { projectId, nodeId: targetId, kind: 'chat' } as const
    const binding = await f.grant('tool', chatScope)
    f.target.props.nodeType = 'chat'
    f.nodes[2].type = 'chat'
    f.recordConfig({ piCapabilities: binding })
    expect(flowTargetContract(f.nodes[2])).toBeNull()
    const before = f.counts()
    expect(() => f.host.describeAssignment(f.request)).toThrow(
      expect.objectContaining({
        code: 'FLOW_CHAT_TARGET_UNSUPPORTED'
      })
    )
    await expect(f.host.run(f.request)).rejects.toMatchObject({
      code: 'FLOW_CHAT_TARGET_UNSUPPORTED'
    })
    expect(() => f.ledger.prepare(f.command())).toThrow(
      expect.objectContaining({
        code: 'FLOW_CHAT_TARGET_UNSUPPORTED'
      })
    )
    const standalone = await f.pi.openNodeTools(
      {
        ...chatScope,
        runId: 'qa-standalone-chat',
        signal: new AbortController().signal
      },
      binding
    )
    expect(standalone.tools).toHaveLength(1)
    await standalone.close()
    expect(f.counts()).toEqual(before)
    expect(f.fetch).not.toHaveBeenCalled()
    expect(f.model).not.toHaveBeenCalled()
    expect(f.deliver).not.toHaveBeenCalled()
    expect(f.store.grant(chatScope)?.binding).toEqual(binding)
    expect(flowAgentFailureMessage('FLOW_CHAT_TARGET_UNSUPPORTED')).toMatch(/AI 对话.*Agent Flow/)
    expect(flowAgentFailureMessage('FLOW_PI_CAPABILITY_FORBIDDEN')).toMatch(/受控|Agent Flow/)
  })

  it('replays a prior verified and committed AI-processing receipt without rerunning after new Pi selection', async () => {
    const f = fixture()
    const command = f.command()
    const prepared = f.ledger.prepare(command)
    if (prepared.state !== 'ready') throw new Error('ordinary node must prepare')
    const grant = prepared.grant
    const key = { projectId, commandId: command.commandId }
    f.ledger.check({ ...key, leaseId: grant.leaseId })
    f.target.meta.nodeRun = {
      runId: grant.runId,
      status: 'success',
      startedAt: 0,
      finishedAt: 1,
      commandId: command.commandId,
      commandLeaseId: grant.leaseId,
      nodeExecutionId: 'qa-execution',
      fixedInputs: command.inputs,
      inputs: {
        'in-text': [
          {
            nodeId: sourceId,
            portId: 'out-text',
            assetId: f.asset.ref.assetId,
            versionId: f.asset.ref.versionId
          }
        ]
      },
      outputPorts: ['out-text'],
      inputFingerprint: computeInputFingerprint({
        contractVersion: 1,
        config: f.target.props.config,
        text: f.target.props.text,
        sources: [
          { portId: 'in-text', nodeId: sourceId, sourcePortId: 'out-text', value: f.asset.value }
        ]
      })
    }
    f.target.meta.nodeResult = JSON.stringify({ kind: 'text', text: '历史已提交结果' })
    const original = f.ledger.commit(key)
    expect(original).toMatchObject({
      state: 'committed',
      runId: grant.runId,
      outputRefs: [expect.any(Object)]
    })
    const binding = await f.grant('tool')
    f.recordConfig({ ...ordinary, piCapabilities: binding })
    const counts = f.counts()
    expect(f.ledger.prepare(command)).toEqual({
      state: 'committed',
      receipt: JSON.parse(JSON.stringify(original))
    })
    expect(f.ledger.commit(key)).toEqual(JSON.parse(JSON.stringify(original)))
    expect(f.counts()).toEqual(counts)
    expect(f.model).not.toHaveBeenCalled()
    expect(f.fetch).not.toHaveBeenCalled()
  })

  it('compiles only the fixed JSON catalog contract and preserves its one-call execution', async () => {
    const f = fixture()
    const binding = await f.grant('tool')
    const raw = { mode: 'json', jsonSchema, ...flowJsonModel }
    const good = testGraph(raw)
    const bad = testGraph({ ...raw, piCapabilities: binding })
    expect(validateFlowGraph(good)).toEqual({ ok: true })
    expect(validateFlowGraph(bad)).toMatchObject({
      ok: false,
      errors: [
        expect.objectContaining({
          nodeId: 'produce',
          code: expect.stringMatching(/^CAPABILITY_PARAMS_/),
          reasonCode: 'FLOW_JSON_MODEL_POLICY_INVALID'
        })
      ]
    })
    expect(() => compileFlowGraph(bad)).toThrow()
    const config = compileFlowGraph(good).nodes.find((node) => node.type === 'ai-process')!.config
    expect(JSON.parse(config)).toMatchObject(pinned)
    f.recordConfig(JSON.parse(config))
    expect(flowTargetContract(f.nodes[2])?.output).toBe('out-json')
    const prepared = f.ledger.prepare(f.command())
    if (prepared.state !== 'ready') throw new Error('fixed JSON lease must still prepare')
    const run = executeEntry(f)
    run.context.flowCommand = prepared.grant
    expect(await aiProcessExecutor(run.context)).toMatchObject({ status: 'done' })
    expect(run.chatStart).toHaveBeenCalledOnce()
    expect(run.chatStart.mock.calls[0][0].nodeAgent).toBeUndefined()
    expect(run.chatStart.mock.calls[0][0].flowJsonModel).toEqual(flowJsonModel)
    expect(run.updateResult).toHaveBeenCalledWith(
      JSON.stringify({ kind: 'json', data: storyboard })
    )
    expect(f.fetch).not.toHaveBeenCalled()
  })

  it('fails closed before execution for a fixed JSON card with a real binding', async () => {
    const f = fixture()
    const binding = await f.grant('auto-install')
    f.recordConfig({ ...pinned, piCapabilities: binding })
    const run = executeEntry(f)
    expect(await aiProcessExecutor(run.context)).toMatchObject({
      status: 'failed',
      reason: 'FLOW_JSON_MODEL_POLICY_INVALID'
    })
    expect(run.resolveModelFeature).not.toHaveBeenCalled()
    expect(run.chatStart).not.toHaveBeenCalled()
    expect(run.updateResult).not.toHaveBeenCalled()
    expect(f.fetch).not.toHaveBeenCalled()
  })
})
