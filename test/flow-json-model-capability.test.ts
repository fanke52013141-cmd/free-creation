import { afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import type { DiagnosticsEventInput } from '../src/shared/observability'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { startChat } from '../src/main/gateway/chat'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { aiProcessExecutor } from '../src/shared/engine/executors/aiProcess'
import type { NodeExecutionContext } from '../src/shared/engine/executor-types'
import type { GatewayClient } from '../src/shared/engine/gateway-client'
import type { GatewayEvent } from '../src/shared/contracts'
import {
  buildCapabilityCatalog,
  capabilityCatalogDto
} from '../src/shared/agent-flow/capability-catalog'
import {
  FlowGraphSchema,
  projectFlowGraphErrors,
  validateFlowGraph
} from '../src/shared/agent-flow/flow-graph'
import { compileFlowGraph } from '../src/shared/agent-flow/flow-graph-compiler'

const mock = vi.hoisted(() => ({ db: null as Database.Database | null }))
vi.mock('../src/main/store/db', async (original) => ({
  ...(await original<typeof import('../src/main/store/db')>()),
  getDb: () =>
    mock.db ??
    (() => {
      throw Error('unexpected database')
    })()
}))
const dbs: Database.Database[] = []
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  setGatewayEventSink(null)
  dbs.splice(0).forEach((db) => db.close())
  mock.db = null
})

const connectionId = 'catalog-ok'
const modelId = 'fixture-text'
const featureKey = 'text.process'
const baseUrl = 'https://fixture.invalid/v1'
const declared = { id: 'storyboard.shots', version: 2 }
const artifact = {
  shots: [
    {
      id: 'shot-1',
      sceneId: 'pond',
      action: '水豚贴标签',
      durationMs: 2000,
      assetIds: ['capybara']
    }
  ],
  boards: [
    { id: 'board-1', layout: '2x2', orientation: 'landscape', slots: ['shot-1', null, null, null] }
  ]
}
const pin = {
  featureKey,
  expectedModelKey: `${connectionId}::${modelId}`,
  requestBudgetBytes: 8192
}
const parameters = { ...pin, jsonSchema: declared, mode: 'json', maxTokens: 1024 }
function graph(params: unknown) {
  return FlowGraphSchema.parse({
    schemaVersion: 1,
    graphId: 'creative',
    name: '创作',
    goal: '产生结构化成果',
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
        ...(params ? { params } : {})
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

function sse(value: unknown): Response {
  const event = (delta: unknown, finish_reason: string | null) =>
    'data: ' +
    JSON.stringify({
      id: 'generated',
      object: 'chat.completion.chunk',
      created: 1,
      model: modelId,
      choices: [{ index: 0, delta, finish_reason }]
    }) +
    '\n\n'
  return new Response(
    event({ role: 'assistant', content: JSON.stringify(value) }, null) +
      event({}, 'stop') +
      'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } }
  )
}

function fixture() {
  const db = new Database(':memory:')
  dbs.push(db)
  mock.db = db
  migrateDatabase(db)
  db.prepare(
    `INSERT INTO model_connections
    (id,name,protocol,base_url,created_at,updated_at) VALUES (?,?,?,?,0,0)`
  ).run(connectionId, '本地合成模型', 'openai-compatible', baseUrl)
  for (const upstream of [modelId, 'different-model']) {
    db.prepare(
      `INSERT INTO model_definitions
      (id,connection_id,model_id,name,capabilities_json,created_at,updated_at)
      VALUES (?,?,?,?,?,0,0)`
    ).run(upstream, connectionId, upstream, upstream, '[{"operation":"text.generate"}]')
    db.prepare(
      `INSERT INTO model_validations
      (connection_id,model_definition_id,operation,status,checked_at)
      VALUES (?,?,'text.generate','verified','known-good')`
    ).run(connectionId, upstream)
  }
  db.prepare(
    `INSERT INTO model_feature_bindings
    (feature_key,connection_id,model_definition_id,operation,updated_at)
    VALUES (?,?,?,'text.generate','known-good')`
  ).run(featureKey, connectionId, modelId)
  vi.spyOn(SqliteModelHost.prototype, 'readSecretForRequest').mockImplementation(async (id, url) =>
    id === connectionId && url === baseUrl ? 'synthetic-only-never-network' : null
  )
  const captured: Array<{ url: string; body: string; redirect?: RequestRedirect }> = []
  const diagnostics: DiagnosticsEventInput[] = []
  setGatewayEventSink({
    emit: (event) => {
      if (event) diagnostics.push(event)
    }
  })
  let vendorOutput: unknown = artifact
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    captured.push({ url: String(input), body: String(init?.body), redirect: init?.redirect })
    return sse(vendorOutput)
  })
  return {
    db,
    captured,
    diagnostics,
    vendor: (data: unknown) => {
      vendorOutput = data
    }
  }
}

async function execute(params = parameters) {
  const compiled = compileFlowGraph(graph(params))
  const node = compiled.nodes.find(({ type }) => type === 'ai-process')!
  const events = new Set<(event: GatewayEvent) => void>()
  const chat = vi.fn<GatewayClient['chatStart']>(async (input) => ({
    ok: true,
    data: {
      taskId: startChat((event) => {
        for (const listener of events) listener(event)
      }, input)
    }
  }))
  let result: unknown = null
  const context = {
    node: { id: node.id, type: 'ai-process' },
    shape: {
      id: node.id,
      props: { config: node.config, text: node.text, nodeType: node.type },
      meta: {}
    },
    inputs: new Map([
      [
        'in-text',
        [
          {
            type: 'text',
            value: { kind: 'text', text: '仅已批准简报' },
            source: { nodeId: 'brief', portId: 'out-text', runId: 'r' },
            createdAt: 0
          }
        ]
      ]
    ]),
    projectId: 'p',
    signal: { cancelled: false },
    executionEnvelope: {
      schemaVersion: 1,
      methodInstructions: '固定专业方法',
      humanFeedback: '已确认修改'
    },
    providers: [
      {
        id: connectionId,
        name: 'fixture',
        models: [{ id: modelId, name: 'fixture', modality: 'text', operations: ['text.generate'] }]
      }
    ],
    gateway: {
      chatStart: chat,
      chatCancel: async () => ({ ok: true, data: true }),
      onEvent: (listener: (event: GatewayEvent) => void) => {
        events.add(listener)
        return () => {
          events.delete(listener)
        }
      },
      // Renderer observed this choice; Main must recheck it independently on egress.
      resolveModelFeature: async () => ({
        ok: true,
        data: {
          featureKey,
          providerId: connectionId,
          modelId,
          modelKey: pin.expectedModelKey,
          operation: 'text.generate'
        }
      })
    },
    updateResult: (encoded: string) => {
      result = JSON.parse(encoded)
    }
  } as unknown as NodeExecutionContext
  const outcome = await aiProcessExecutor(context)
  return { outcome, result, chat }
}

describe('graph-only fixed JSON generation capability', () => {
  it('only advertises out-json with explicit schema/feature/model/budget; rejects hidden fallback fields and absent params', () => {
    const dto = capabilityCatalogDto(buildCapabilityCatalog()).find(
      ({ capabilityRef }) => capabilityRef.id === 'ai-process'
    )
    expect(dto).toMatchObject({
      agentSchedulable: true,
      requiresParams: true,
      schemaParameter: 'jsonSchema'
    })
    expect(dto?.outputs.map(({ portId }) => portId)).toEqual(['out-json'])
    expect(dto).not.toHaveProperty('plan')
    expect(validateFlowGraph(graph(parameters))).toEqual({ ok: true })
    expect(validateFlowGraph(graph({ ...parameters, maxTokens: 500_000 }))).toEqual({ ok: true })
    for (const illegal of [
      undefined,
      { ...parameters, mode: 'text' },
      { ...parameters, modelKey: pin.expectedModelKey },
      { ...parameters, piCapabilities: { skills: [], tools: [], autoInstall: true } },
      { ...parameters, jsonSchema: { id: 'fake', version: 1 } },
      { ...parameters, expectedModelKey: 'unbound' },
      { ...parameters, requestBudgetBytes: 0 }
    ]) {
      const validation = validateFlowGraph(graph(illegal))
      expect(validation).toMatchObject({
        ok: false,
        errors: [expect.objectContaining({ nodeId: 'produce' })]
      })
      if (!validation.ok) {
        expect(projectFlowGraphErrors(validation.errors)).toEqual([
          expect.objectContaining({
            nodeId: 'produce',
            reasonCode: 'FLOW_JSON_MODEL_POLICY_INVALID'
          })
        ])
      }
    }
    const node = compileFlowGraph(graph(parameters)).nodes.find(
      (entry) => entry.type === 'ai-process'
    )!
    expect(JSON.parse(node.config)).toMatchObject({
      mode: 'json',
      jsonSchema: declared,
      flowJsonModel: pin
    })
  })

  it('uses the native executor and real SDK JSON body over a paired, measured synthetic HTTP boundary', async () => {
    const f = fixture()
    const result = await execute()
    expect(result.outcome.status).toBe('done')
    expect(result.result).toEqual({ kind: 'json', data: artifact })
    expect(result.chat).toHaveBeenCalledTimes(1)
    expect(f.captured).toHaveLength(1)
    expect(f.captured[0]).toMatchObject({ url: baseUrl + '/chat/completions', redirect: 'manual' })
    const body = JSON.parse(f.captured[0].body)
    expect(body.model).toBe(modelId)
    expect(body.messages.map(({ content }: { content: string }) => content).join('\n')).toContain(
      '固定专业方法'
    )
    expect(f.captured[0].body).toContain('仅已批准简报')
    expect(f.captured[0].body).not.toContain('synthetic-only-never-network')
    expect(f.diagnostics).toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({
          requestBytes: Buffer.byteLength(f.captured[0].body),
          requestLimitBytes: pin.requestBudgetBytes
        })
      })
    )
  })

  it('rejects oversized SDK requests before transport and never executes a fallback', async () => {
    const f = fixture()
    const result = await execute({ ...parameters, requestBudgetBytes: 128 })
    expect(result.outcome).toMatchObject({
      status: 'failed',
      reason: expect.stringMatching(/AGENT_CONTEXT_TOO_LARGE/)
    })
    expect(f.captured).toEqual([])
    expect(result.chat).toHaveBeenCalledTimes(1)
    expect(result.result).toBeNull()
  })

  it('rechecks remapped or unverified model bindings in the privileged process before transport', async () => {
    const f = fixture()
    f.db.prepare("UPDATE model_feature_bindings SET model_definition_id='different-model'").run()
    expect((await execute()).outcome).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('不一致')
    })
    expect(f.captured).toHaveLength(0)
    f.db.prepare('UPDATE model_feature_bindings SET model_definition_id=?').run(modelId)
    f.db.prepare("UPDATE model_validations SET status='failed'").run()
    expect((await execute()).outcome).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('未验证')
    })
    expect(f.captured).toHaveLength(0)
  })

  it('does not mark an invalid native storyboard result committed or retry it', async () => {
    const f = fixture()
    f.vendor({ shots: [], boards: [] })
    const result = await execute()
    expect(result.outcome).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('storyboard.shots@2')
    })
    expect(result.result).toBeNull()
    expect(f.captured).toHaveLength(1)
  })
})
