import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { ProjectFile } from '../src/shared/types'
import { FlowGraphSchema, validateFlowGraph } from '../src/shared/agent-flow/flow-graph'
import { canvasNodeId, compileFlowGraph } from '../src/shared/agent-flow/flow-graph-compiler'
import {
  AgentNodeConfigSchema,
  StateMachineNodeConfigSchema
} from '../src/shared/agent-flow/node-contracts'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { CoordinationStore, type CoordinationRun } from '../src/main/agent-flow/coordination-store'
import { FlowReviewHost } from '../src/main/agent-flow/review-host'
import { FlowReviewStore } from '../src/main/agent-flow/review-store'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import { assertScopedReviewBindings } from '../src/main/agent-flow/scoped-review'
import { agentThread, FlowTaskStore } from '../src/main/agent-flow/task-store'
import { migrateDatabase } from '../src/main/store/db-migrations'

const dbs: Database.Database[] = []
const servers: Server[] = []
afterEach(async () => {
  dbs.splice(0).forEach((db) => db.close())
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        })
    )
  )
})

const owner = canvasNodeId('owner')
const reviewer = canvasNodeId('reviewer')
const carrier = canvasNodeId('carrier')
const req = {
  projectId: 'p',
  nodeId: reviewer,
  requestId: 'check-1',
  traceId: 'trace',
  spanId: 'span'
}
const secret = 'EXCLUDED-Brief-998'
const phrase = '画面出现橙色星标🎬'

function graphInput(kind: 'text' | 'json', requestBudgetBytes = 32768) {
  const base = { title: '创作', goal: '完成创作', completion: '形成稿件' }
  const port = 'out-' + kind
  const source = { sourceStageKey: 'brief', sourcePortId: 'out-json', required: true }
  const target = (nodeId: string, portId: string) => ({ nodeId, portId })
  return FlowGraphSchema.parse({
    schemaVersion: 1,
    inputProtocol: 'scoped-v2',
    graphId: 'bounded',
    name: '独立审核',
    goal: '核实完整成果',
    entry: 'brief',
    exits: ['reviewer'],
    nodes: [
      {
        ...base,
        nodeId: 'brief',
        kind: 'human-task',
        participation: 'human',
        humanOutputType: 'json',
        scopedInputs: { budgetBytes: 0, selectors: [] }
      },
      {
        ...base,
        nodeId: 'owner',
        kind: 'agent',
        participation: 'autonomous',
        modelDefinitionId: 'writer',
        allowedNodeIds: ['carrier'],
        scopedInputs: {
          budgetBytes: 1024,
          requestBudgetBytes: 65536,
          selectors: [
            {
              ...source,
              path: 'material',
              consumer: { kind: 'tool', nodeId: 'carrier', targetPortId: 'in-value' }
            }
          ]
        },
        professional: {
          profile: 'professional-v1',
          approval: 'ai-review',
          outputs: [
            {
              portId: port,
              kind,
              minCount: 1,
              maxCount: 1,
              ...(kind === 'json' ? { schemaRef: { id: 'json.any', version: 1 } } : {})
            }
          ]
        }
      },
      {
        ...base,
        nodeId: 'carrier',
        kind: 'capability',
        capability: 'text-pass@1',
        toolOf: 'owner',
        participation: 'autonomous'
      },
      {
        ...base,
        nodeId: 'reviewer',
        kind: 'review',
        participation: 'autonomous',
        modelDefinitionId: 'quality',
        review: { criteria: '校验星标', rejectPolicy: 'rework', maxReworks: 1 },
        scopedInputs: {
          budgetBytes: 1024,
          requestBudgetBytes,
          selectors: [
            {
              sourceStageKey: 'owner',
              sourcePortId: port,
              path: '',
              required: true,
              consumer: { kind: 'model' }
            }
          ]
        }
      }
    ],
    edges: [
      { from: target('brief', 'out-json'), to: target('owner', 'in-json') },
      { from: target('brief', 'out-json'), to: target('carrier', 'in-value') },
      { from: target('owner', port), to: target('reviewer', 'in-' + kind) }
    ]
  })
}

function fixture(kind: 'text' | 'json' = 'text', limit?: number) {
  const graph = graphInput(kind, limit)
  expect(validateFlowGraph(graph)).toEqual({ ok: true })
  const compiled = compileFlowGraph(graph)
  expect(compiled.runnable).toBe(true)
  const db = new Database(':memory:')
  dbs.push(db)
  migrateDatabase(db)
  db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?, ?, 0, 0)').run(
    req.projectId,
    'test'
  )
  const store = Object.fromEntries(
    compiled.nodes.map((node) => [
      node.id,
      {
        id: node.id,
        type: 'node-card',
        props: { nodeType: node.type, title: node.title, text: node.text, config: node.config },
        meta: {} as Record<string, unknown>
      }
    ])
  )
  const { coordinatorNodeId, stateNodeId } = compiled
  const config = AgentNodeConfigSchema.parse(JSON.parse(store[coordinatorNodeId]!.props.config))
  const file = {
    version: 1,
    meta: { id: req.projectId, name: '验证', graphVersion: 1, createdAt: 0, updatedAt: 0 },
    nodes: compiled.nodes.map(({ id, type, contractVersion }) => ({
      id,
      type,
      contractVersion,
      ports:
        id === owner
          ? [{ id: 'out-' + kind, dir: 'out', type: kind, required: true, cardinality: 'one' }]
          : []
    })),
    edges: compiled.edges.map((edge, index) => ({ id: 'e-' + index, ...edge })),
    groups: [],
    tldrawSnapshot: { store }
  } as unknown as ProjectFile
  const open = () => file
  const assets = new FlowAssetStore(db, open)
  const value = kind === 'text' ? { kind, text: phrase } : { kind, data: { scene: phrase } }
  store[carrier]!.meta = {
    nodeRun: { status: 'success', runId: 'processor-1', startedAt: 0, inputs: {} },
    nodeResult: JSON.stringify(value)
  }
  const fixed = (submissionId: string) =>
    assets.submit({
      projectId: req.projectId,
      traceId: req.traceId,
      spanId: req.spanId,
      nodeId: carrier,
      portId: 'out-value',
      expectedGraphVersion: 1,
      submissionId
    })
  const version = fixed('asset-1')
  const twin = fixed('same-bytes-not-delivered')
  const refs = [version.ref]
  const writer = store[owner]!
  writer.meta = {
    nodeRun: { status: 'success', runId: 'writer-1', startedAt: 0, inputs: {} },
    nodeResult: JSON.stringify({
      schemaVersion: 1,
      taskId: 'writer-1',
      refs,
      outputs: { ['out-' + kind]: value }
    })
  }
  const runs = new CoordinationStore(db)
  const run: CoordinationRun = {
    projectId: req.projectId,
    taskId: 'run-1',
    nodeId: coordinatorNodeId,
    config,
    stateNodeId,
    stateConfig: StateMachineNodeConfigSchema.parse(JSON.parse(store[stateNodeId]!.props.config)),
    scopeIds: compiled.nodes.map((node) => node.id),
    scopeRevision: 'b'.repeat(64),
    goal: secret,
    childIds: [owner],
    phase: 'running',
    state: 'running',
    revision: 0,
    decisions: 0,
    waitRevision: 0,
    paused: false,
    traceId: req.traceId,
    spanId: req.spanId,
    children: [
      {
        nodeId: owner,
        taskId: 'writer-1',
        goal: secret,
        completion: secret,
        inputs: [],
        outputs: refs,
        state: 'completed',
        handoffNote: secret
      }
    ],
    reviews: [
      {
        nodeId: reviewer,
        requestId: req.requestId,
        responsibleNodeId: owner,
        state: 'pending',
        round: 0
      }
    ],
    outputs: []
  }
  const tasks = new FlowTaskStore(db)
  const { snapshot } = tasks.create(
    {
      runtimeVersion: 1,
      projectId: req.projectId,
      agentNodeId: owner,
      taskId: 'writer-1',
      coordinatorTaskId: run.taskId,
      semanticRevision: 'sha256:' + 'b'.repeat(64),
      goal: secret,
      config: JSON.parse(writer.props.config),
      targets: [{ nodeId: carrier, contractVersion: 1, inputs: [] }],
      traceId: req.traceId,
      spanId: req.spanId
    },
    []
  )
  tasks.setState(agentThread(snapshot), 'running')
  tasks.setState(agentThread(snapshot), 'completed', undefined, refs)
  runs.create(run, run.scopeIds)
  const records = new FlowReviewStore(db)
  const host = (resolve: ConstructorParameters<typeof FlowReviewHost>[3]) =>
    new FlowReviewHost(db, open, () => true, resolve)
  return { file, assets, version, runs, run, records, host, store, writer, twin }
}

async function endpoint() {
  const bodies: string[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    bodies.push(Buffer.concat(chunks).toString('utf8'))
    const message = (delta: object, finish_reason: string | null) =>
      'data: ' +
      JSON.stringify({
        id: 'review',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'local',
        choices: [{ index: 0, delta, finish_reason }]
      }) +
      '\n\n'
    const fn = {
      name: 'review_assets',
      arguments: JSON.stringify({ passed: true, feedback: '核验完成', issues: [] })
    }
    response.setHeader('Content-Type', 'text/event-stream')
    response.end(
      message({ tool_calls: [{ index: 0, id: 'call', type: 'function', function: fn }] }, null) +
        message({}, 'tool_calls') +
        'data: [DONE]\n\n'
    )
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const baseURL = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
  const transport = createScopedAgentFetchTransport(
    (guarded) =>
      createOpenAICompatible({
        name: 'local',
        baseURL,
        fetch: (url, init) =>
          guarded(url, {
            ...init,
            body: JSON.stringify({ ...JSON.parse(String(init?.body)), vendor: 'x'.repeat(130) })
          })
      }).chatModel('local'),
    fetch
  )
  const sdk = (assets: FlowAssetStore, paired = true) =>
    new AgentSdkModel(
      transport.model,
      req.projectId,
      assets,
      { traceId: req.traceId, taskId: req.requestId },
      undefined,
      paired ? transport : undefined
    )
  return { bodies, sdk }
}

describe('bounded review: compiled graph → SQLite → actual SDK → loopback HTTP', () => {
  it.each(['text', 'json'] as const)(
    'uses only the authorized intact %s version and replays only this request',
    async (kind) => {
      const f = fixture(kind)
      const { sdk, bodies } = await endpoint()
      const host = f.host(async () => sdk(f.assets))
      const answer = await host.run(req)
      expect(answer.subjects).toEqual([f.version.ref])
      expect(answer.subjects[0]?.sourceNodeId).toBe(carrier)
      expect(await host.run(req)).toEqual(answer)
      expect(f.assets.list(req.projectId, owner, 'out-' + kind)).toHaveLength(0)
      const record = f.records.forRequest(req.projectId, req.requestId)!
      expect(record.scopedInputPlan?.receipt.entries).toMatchObject([
        { deliveryId: 'writer-1', ref: f.version.ref, path: '' }
      ])
      expect(record.scopedInputPlan?.receipt.scope).toMatchObject({
        runId: f.run.taskId,
        taskId: req.requestId,
        stageKey: reviewer,
        round: 1
      })
      expect(JSON.stringify(record.scopedInputPlan)).not.toContain(phrase)
      expect(bodies).toHaveLength(1)
      expect(bodies[0]).toContain(phrase)
      expect(bodies[0]).not.toContain(secret)
      expect(bodies[0]).not.toContain(f.version.ref.versionId)
      f.run.reviews![0]!.requestId = 'check-2'
      f.runs.save(f.run)
      await expect(host.run(req)).rejects.toMatchObject({ code: 'FLOW_CONTROL_OCCUPIED' })
      const next = await host.run({ ...req, requestId: 'check-2' })
      expect(next.reviewId).not.toBe(answer.reviewId)
      expect(bodies).toHaveLength(2)
    }
  )

  it('measures final vendor-rewritten bytes: exact limit passes; one byte less or unpaired transport emits no request', async () => {
    const { sdk, bodies } = await endpoint()
    const run = (limit: number, paired = true) => {
      const f = fixture('text', limit)
      return f.host(async () => sdk(f.assets, paired)).run(req)
    }
    await run(32768)
    const bytes = Buffer.byteLength(bodies[0]!)
    await expect(run(bytes - 1)).rejects.toMatchObject({ code: 'AGENT_CONTEXT_TOO_LARGE' })
    await expect(run(bytes, false)).rejects.toMatchObject({
      code: 'AGENT_SCOPED_TRANSPORT_REQUIRED'
    })
    expect(bodies).toHaveLength(1)
    await expect(run(bytes)).resolves.toMatchObject({ passed: true })
    expect(bodies).toHaveLength(2)
    expect(Buffer.byteLength(bodies[1]!)).toBe(bytes)
  })

  it.each([
    'released',
    'bad-revision',
    'different-task',
    'same-value-mismatched-version',
    'stale-coordinator',
    'pinned-override',
    'multiple-versions',
    'stale-projection',
    'no-input-budget'
  ] as const)('blocks %s before resolving a model', async (problem) => {
    const f = fixture()
    if (problem === 'released') f.runs.release(f.run)
    if (problem === 'bad-revision') f.store[reviewer]!.props.text += '扩权'
    if (problem === 'different-task') f.run.children[0]!.taskId = 'replacement'
    if (problem === 'same-value-mismatched-version') {
      expect(f.twin.value).toEqual(f.version.value)
      expect(f.twin.ref.versionId).not.toBe(f.version.ref.versionId)
      f.run.children[0]!.outputs = [f.twin.ref]
      f.writer.meta.nodeResult = JSON.stringify({
        ...JSON.parse(String(f.writer.meta.nodeResult)),
        refs: [f.twin.ref]
      })
    }
    if (problem === 'stale-coordinator') {
      const root = f.store[f.run.nodeId]!
      root.props.config = JSON.stringify({ ...JSON.parse(root.props.config), maxSteps: 1 })
    }
    if (problem === 'pinned-override')
      f.writer.meta.pinnedOutput = JSON.stringify({
        'out-text': { kind: 'text', text: 'override' }
      })
    if (problem === 'multiple-versions') f.run.children[0]!.outputs.push(f.version.ref)
    if (problem === 'stale-projection')
      f.writer.meta.nodeResult = JSON.stringify({ taskId: 'writer-1', refs: [], outputs: {} })
    if (problem === 'no-input-budget') {
      f.run.config.graph!.nodes.find((n) => n.nodeId === reviewer)!.scopedInputs!.budgetBytes = 1
      f.store[f.run.nodeId]!.props.config = JSON.stringify(f.run.config)
    }
    if (problem !== 'released') f.runs.save(f.run)
    const model = vi.fn(async () => {
      throw Error('must not resolve')
    })
    await expect(f.host(model).run(req)).rejects.toMatchObject({ code: expect.any(String) })
    expect(model).not.toHaveBeenCalled()
    expect(f.records.latest(req.projectId, reviewer)).toBeNull()
  })

  it('fails closed if the canvas is changed while selecting the SDK model', async () => {
    const f = fixture()
    const { sdk, bodies } = await endpoint()
    const host = f.host(async () => {
      f.store[reviewer]!.props.text = '其他审核内容'
      return sdk(f.assets)
    })
    await expect(host.run(req)).rejects.toMatchObject({ code: 'FLOW_REVISION_CONFLICT' })
    expect(bodies).toHaveLength(0)
  })

  it('does not save a result after the authoritative source changed in flight', async () => {
    const f = fixture()
    const host = f.host(async () => ({
      decide: async () => {
        throw Error('not used')
      },
      review: async () => {
        f.run.children[0]!.taskId = 'new-task'
        f.runs.save(f.run)
        return { passed: true, feedback: 'ok', issues: [] }
      }
    }))
    await expect(host.run(req)).rejects.toMatchObject({ code: 'FLOW_INPUT_DELIVERY_NOT_PROJECTED' })
    expect(f.records.latest(req.projectId, reviewer)).toBeNull()
  })
})

describe('review and professional graph admission', () => {
  it('requires exactly one full, required model selector and no implicit subject or conditional route', () => {
    const graph = graphInput('json')
    const stage = graph.nodes.find((node) => node.kind === 'review')!
    const selector = stage.scopedInputs!.selectors[0]!
    const edge = graph.edges.find((item) => item.to.nodeId === stage.nodeId)!
    for (const patch of [
      { path: 'one' },
      { required: false },
      { as: 'text' },
      { sourcePortId: 'out-text' }
    ]) {
      stage.scopedInputs!.selectors = [{ ...selector, ...patch } as typeof selector]
      expect(FlowGraphSchema.safeParse(graph).success).toBe(false)
    }
    stage.scopedInputs!.selectors = [selector]
    edge.otherwise = true
    expect(FlowGraphSchema.safeParse(graph).success).toBe(false)
    delete edge.otherwise
    stage.subjectSources = [{ nodeId: 'brief', portId: 'out-json' }]
    expect(FlowGraphSchema.safeParse(graph).success).toBe(false)
    const f = fixture()
    f.file.edges.push({ ...f.file.edges.at(-1)!, id: 'extra' })
    expect(() => assertScopedReviewBindings(f.file, f.run.config.graph!)).toThrow()
  })

  it('rejects rework requests which would broadcast feedback to multiple tools', () => {
    const graph = graphInput('text')
    const stage = graph.nodes.find((node) => node.kind === 'agent')!
    const carrier = graph.nodes.find((node) => node.toolOf)!
    graph.nodes.push({ ...carrier, nodeId: 'private-2' })
    stage.allowedNodeIds!.push('private-2')
    expect(FlowGraphSchema.safeParse(graph).success).toBe(false)
    graph.nodes.find((node) => node.kind === 'review')!.review!.rejectPolicy = 'stop'
    expect(FlowGraphSchema.safeParse(graph).success).toBe(true)
  })

  it.each(['agent', 'review'] as const)(
    'preflights the final SDK request ceiling for %s',
    (kind) => {
      const graph = graphInput('json')
      const stage = graph.nodes.find((node) => node.kind === kind)!
      stage.scopedInputs!.requestBudgetBytes = 262144
      expect(validateFlowGraph(graph)).toEqual({ ok: true })
      stage.scopedInputs!.requestBudgetBytes++
      expect(validateFlowGraph(graph)).toMatchObject({
        ok: false,
        errors: expect.arrayContaining([
          expect.objectContaining({ code: 'FLOW_SCOPED_INPUT_INVALID', nodeId: stage.nodeId })
        ])
      })
    }
  )

  it('requires exactly one declared and required storyboardFacts JSON model projection', () => {
    const graph = graphInput('json')
    const stage = graph.nodes.find((node) => node.kind === 'agent')!
    const output = stage.professional!.outputs[0]!
    output.schemaRef = { id: 'storyboard.shots', version: 2 }
    output.ruleRefs = [{ id: 'storyboard.matches-brief', version: 1 }]
    const invalid = () =>
      expect(validateFlowGraph(graph)).toMatchObject({
        ok: false,
        errors: expect.arrayContaining([
          expect.objectContaining({ code: 'PROFESSIONAL_CONTRACT_INVALID' })
        ])
      })
    invalid()
    const fact = {
      sourceStageKey: 'brief',
      sourcePortId: 'out-json',
      path: 'storyboardFacts',
      as: 'json' as const,
      required: true,
      consumer: { kind: 'model' as const }
    }
    stage.scopedInputs!.selectors.push(fact)
    expect(validateFlowGraph(graph)).toEqual({ ok: true })
    fact.required = false
    invalid()
    fact.required = true
    const tool = stage.scopedInputs!.selectors[0]!
    tool.path = 'storyboardFacts'
    invalid()
    tool.as = 'json'
    expect(validateFlowGraph(graph)).toEqual({ ok: true })
    tool.sourcePortId = 'out-other'
    invalid()
  })
})
