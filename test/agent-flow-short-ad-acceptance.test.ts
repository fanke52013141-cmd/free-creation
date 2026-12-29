// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type Database from 'better-sqlite3'
import { setProjectQueueLimit, useResourceQueue } from '@renderer/engine/resource-queue'
import { createHash } from 'node:crypto'
import { FlowDefinitionStore } from '../src/main/agent-flow/definition-store'
import { professionalContractHash } from '../src/main/agent-flow/professional-skills'
import { FlowBuilderHost } from '../src/main/agent-flow/builder-host'
import { graphCanvasVersion } from '../src/main/agent-flow/graph-canvas-version'
import { FlowGraphSchema } from '../src/shared/agent-flow/flow-graph'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { startChat } from '../src/main/gateway/chat'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { FlowSkillStore, BUILTIN_FLOW_SKILLS } from '../src/main/agent-flow/skill-store'
import { canonicalFlowJson } from '../src/shared/agent-flow/semantic-revision'
import { scopedExitRefs } from '../src/main/agent-flow/scoped-exit-delivery'
import type { CoordinationRun } from '../src/main/agent-flow/coordination-store'
import { admitHumanTaskSubmission } from '../src/shared/agent-flow/human-task-submission'
import { readHumanTaskView } from '../src/shared/agent-flow/human-task-view'
import { HumanTaskInstanceSchema } from '../src/shared/agent-flow/node-contracts'
import type { ProviderSummary } from '../src/shared/types'
import type { GatewayEvent } from '../src/shared/contracts'

import type { ServerResponse } from 'node:http'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import type { FlowCommandReceipt } from '../src/shared/agent-flow/commands'
import {
  edge,
  field,
  manifest,
  mount,
  node,
  projectId,
  sendTool,
  shapeId,
  tool,
  useNodeFetchAbortSignals,
  writer
} from './helpers/agent-flow-minimum-input-fixture'

import {
  assetBriefs,
  assetStages,
  pinnedAssetMethod,
  professionalAd,
  type AssetStage
} from './helpers/agent-flow-p5-creative'

type AssetResolver = ConstructorParameters<typeof AgentSdkModel>[2]
function sdk(url: string, assets: AssetResolver, taskId: string) {
  const transport = createScopedAgentFetchTransport(
    (fetch) =>
      createOpenAICompatible({ name: 'fixture-local', baseURL: url, fetch }).chatModel('fixture'),
    fetch
  )
  return new AgentSdkModel(
    transport.model,
    projectId,
    assets,
    { traceId: 'short-ad', taskId },
    undefined,
    transport
  )
}

beforeEach(useNodeFetchAbortSignals)

it('cancels an in-flight Node fetch from the mixed jsdom fixture without dropping its reason', async () => {
  const server = createServer((_req, res) => { res.once('error', () => {}) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('expected loopback fixture')
    const arrived = once(server, 'request')
    const controller = new AbortController()
    const reason = new Error('stop local preview')
    const request = fetch('http://127.0.0.1:' + address.port, { signal: controller.signal })
    const [req] = await Promise.race([arrived, request.then(() => { throw Error('unexpected reply') })])
    const closed = once(req.socket, 'close')
    controller.abort(reason)
    await expect(request).rejects.toBe(reason)
    await closed
  } finally {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
})

const branches = ['actor', 'set', 'prop'] as const
const assets = { actor: '演员_A_水豚', set: '场景_B_月台', prop: '道具_C_橙星标签' }
const poison = 'PRIVATE_CANARY_DO_NOT_SEND'
function assetBranches(source: string) {
  return {
    nodes: branches.flatMap((stage) => [
      node(stage, 'agent', {
        modelDefinitionId: 'fixture-local',
        allowedNodeIds: [stage + '-tool'],
        scopedInputs: manifest([
          field(source, 'out-json', stage, { kind: 'model' }),
          field(source, 'out-json', stage, tool(stage + '-tool'))
        ])
      }),
      node(stage + '-tool', 'capability', { capability: 'text-pass@1', toolOf: stage })
    ]),
    edges: branches.flatMap((stage) => [
      edge(source, 'out-json', stage, 'in-json'),
      edge(source, 'out-json', stage + '-tool', 'in-value')
    ])
  }
}
function assetGraph(capacity = 3) {
  const fork = assetBranches(writer)
  return {
    schemaVersion: 1,
    inputProtocol: 'scoped-v2',
    graphId: 'ad-qa',
    budgets: { maxParallelTasks: capacity },
    name: '照常贴标',
    goal: '验证受控三路分支',
    entry: writer,
    exits: [...branches],
    nodes: [
      node(writer, 'human-task', { humanOutputType: 'json', scopedInputs: manifest([]) }),
      ...fork.nodes
    ],
    edges: fork.edges
  }
}

type SpecialistFrame = {
  targets: { nodeId: string }[]
  fixedInputs: { path: string; value: unknown; ref: unknown }[]
  receipts: FlowCommandReceipt[]
}
function fixtureProvider(capacity: number, negative?: string) {
  const vendor: string[] = []
  const initialDrafts: string[] = []
  const prompts: string[] = []
  const audit: string[] = []
  const requests: Array<{ raw: string; payload: SpecialistFrame; target: string }> = []
  const errors: string[] = []
  const pending: Array<() => void> = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let peak = 0
  const release = () => {
    clearTimeout(timer)
    for (const reply of pending.splice(0).reverse()) reply()
  }
  function respond(raw: string, res: ServerResponse, index: number) {
    const decoded = JSON.parse(raw) as {
      model: string
      messages: Array<{ role: string; content: string }>
      tools?: Array<{ function: { name: string } }>
    }
    if (decoded.model === modelId) {
      const user = decoded.messages.find((m) => m.role === 'user')!.content
      if (user.includes(idea)) {
        initialDrafts.push(raw)
        return sendJSON(res, { prompt: v1, style: 'DRAFT_ONLY_EXTRA' }, index)
      }
      if (user.includes('APPROVED_PANEL_')) {
        prompts.push(raw)
        const panel = JSON.parse(user.split('上下文 JSON：\n').at(-1)!) as {
          label: string
          shots: Array<{ id: string; action: string }>
        }
        return sendJSON(
          res,
          {
            prompt: panel.label + ' ' + panel.shots.map((s) => s.id + ':' + s.action).join('；'),
            style: '平面剪纸'
          },
          index
        )
      }
      vendor.push(raw)
      if (negative === 'actor-rework') {
        return sendJSON(
          res,
          {
            id: 'character',
            name: '水豚',
            description: user.includes('将红围巾改为绿围巾') ? '角色戴绿围巾' : '角色戴红围巾'
          },
          index
        )
      }
      const result = storyboard(user.includes(feedback) ? 2 : 1)
      if (negative === 'duration') result.shots[4].durationMs = 1900
      if (negative === 'missing-asset') result.shots[3].assetIds = ['not-approved']
      if (negative === 'duplicate') result.shots[4].id = result.shots[1].id
      if (negative === 'false-panel') result.boards[1].slots[1] = 'shot-1'
      return sendJSON(res, result, index)
    }
    if (decoded.tools?.some((t) => t.function.name === 'review_assets')) {
      audit.push(raw)
      return sendTool(
        res,
        'review_assets',
        audit.length === 1
          ? {
              passed: false,
              feedback: negative === 'actor-rework' ? '只需修角色' : '修订第三镜',
              issues: [
                {
                  subjectIndex: 0,
                  feedback: negative === 'actor-rework' ? '将红围巾改为绿围巾' : feedback
                }
              ]
            }
          : { passed: true, feedback: '合格', issues: [] },
        index
      )
    }
    const payload = JSON.parse(
      decoded.messages.find((m) => m.role === 'user')!.content
    ) as SpecialistFrame
    const target = payload.targets[0].nodeId
    requests.push({ raw, payload, target })
    const receipt = payload.receipts.at(-1)
    if (receipt) return sendTool(res, 'finish_task', { outputs: receipt.outputRefs }, index)
    const proceed = () => sendTool(res, 'execute_node', { targetNodeId: target }, index)
    if (!branches.some((stage) => target === shapeId(stage + '-tool'))) return proceed()
    if (
      negative === 'actor-rework' &&
      requests.filter((entry) => entry.target === target).length > 1
    )
      return proceed()
    // Do not infer overlap from elapsed time. The in-flight HTTP requests must meet here.
    if (!pending.length)
      timer = setTimeout(() => {
        errors.push('missing concurrent specialist')
        release()
      }, 2500)
    pending.push(proceed)
    peak = Math.max(peak, pending.length)
    if (pending.length === capacity) release()
  }
  return {
    respond,
    requests,
    errors,
    vendor,
    initialDrafts,
    prompts,
    audit,
    get peak() {
      return peak
    }
  }
}
type Mounted = Awaited<ReturnType<typeof mount>>
function expectCapacity(f: Mounted, capacity: number) {
  const config = JSON.parse(f.card(f.root).props.config)
  expect(config.maxParallelTasks).toBe(capacity)
  expect(config.graph.budgets.maxParallelTasks).toBe(capacity)
}
function checkAssetIsolation(f: Mounted, p: ReturnType<typeof fixtureProvider>, capacity: number) {
  expect(p.errors).toEqual([])
  expect(p.peak).toBe(capacity)
  for (const stage of branches) {
    const id = shapeId(stage + '-tool')
    const sent = p.requests.filter((r) => r.target === id)
    expect(sent).toHaveLength(2)
    for (const r of sent) {
      expect(r.payload.fixedInputs).toMatchObject([
        { path: stage, value: { kind: 'text', text: assets[stage] } }
      ])
      expect(r.raw).not.toContain(poison)
      for (const other of branches) if (other !== stage) expect(r.raw).not.toContain(assets[other])
    }
    const executed = f.observed.filter((o) => o.grant.command.targetNodeId === id)
    expect(executed).toHaveLength(1)
    const [{ grant, receipt, rendererRun }] = executed
    expect(receipt.state).toBe('committed')
    expect(rendererRun?.status).toBe('success')
    expect(grant.command.agentNodeId).toBe(shapeId(stage))
    expect(JSON.stringify(grant)).not.toContain(poison)
    expect(grant.inputs).toMatchObject([
      { versions: [{ value: { kind: 'text', text: assets[stage] } }] }
    ])
    expect(f.assets.read(projectId, receipt.outputRefs[0].versionId).value).toEqual({
      kind: 'text',
      text: assets[stage]
    })
  }
}
describe('Agent Flow: independent short-ad acceptance', () => {
  it.each([3, 1])(
    'physically dispatches and isolates character/set/prop specialists at capacity %i',
    async (capacity) => {
      const provider = fixtureProvider(capacity)
      const f = await mount(assetGraph(capacity), { scopedModel: sdk, respond: provider.respond })
      expectCapacity(f, capacity)
      const end = await f.submit({ kind: 'json', data: { ...assets, private: poison } })
      expect(
        end.task,
        JSON.stringify({ end, peak: provider.peak, errors: provider.errors })
      ).toMatchObject({ state: 'completed' })
      checkAssetIsolation(f, provider, capacity)
    }
  )
})

const injected = vi.hoisted(() => ({ db: null as Database.Database | null, directory: '' }))
vi.mock('../src/main/store/db', async (original) => ({
  ...(await original<typeof import('../src/main/store/db')>()),
  getDataDir: () => injected.directory,
  getDb: () => {
    if (!injected.db) throw Error('missing controlled DB')
    return injected.db
  }
}))
afterEach(() => {
  injected.db = null
  injected.directory = ''
})

const connectionId = 'ad-synthetic'
const modelId = 'fixture-text'
const featureKey = 'text.process'
const modelKey = connectionId + '::' + modelId
const providers: ProviderSummary[] = [
  {
    id: connectionId,
    name: '离线工场',
    specId: 'relay',
    baseURL: 'http://127.0.0.1',
    createdAt: 1,
    hasApiKey: true,
    models: [
      { id: modelId, modality: 'text', operations: ['text.generate'] },
      { id: 'fixture-image', modality: 'image', operations: ['image.generate'] }
    ]
  }
]
function connectGateway(f: Mounted) {
  const db = f.db
  injected.db = db
  injected.directory = f.directory
  db.prepare(
    'INSERT INTO model_connections(id,name,protocol,base_url,created_at,updated_at) VALUES (?,?,?,?,0,0)'
  ).run(connectionId, '本地合成模型', 'openai-compatible', f.url)
  db.prepare(
    'INSERT INTO model_definitions(id,connection_id,model_id,name,capabilities_json,created_at,updated_at) VALUES (?,?,?,?,?,0,0)'
  ).run(modelId, connectionId, modelId, modelId, '[{"operation":"text.generate"}]')
  db.prepare(
    "INSERT INTO model_validations(connection_id,model_definition_id,operation,status,checked_at) VALUES (?,?,'text.generate','verified','known-good')"
  ).run(connectionId, modelId)
  db.prepare(
    "INSERT INTO model_feature_bindings(feature_key,connection_id,model_definition_id,operation,updated_at) VALUES (?,?,?,'text.generate','known-good')"
  ).run(featureKey, connectionId, modelId)
  vi.spyOn(SqliteModelHost.prototype, 'readSecretForRequest').mockImplementation(async (id, url) =>
    id === connectionId && url === f.url ? 'local-fixture-only' : null
  )
  bindAdRenderer(f)
}
function bindAdRenderer(
  f: Mounted,
  render: (host: Mounted, prompt: string) => ReturnType<typeof saveBoard> = saveBoard
) {
  injected.db = f.db
  injected.directory = f.directory
  const events = new Set<(event: GatewayEvent) => void>()
  Object.assign(window.api, {
    models: {
      resolveBinding: async ({ operation }: { operation: string }) =>
        operation === 'image.generate'
          ? {
              ok: true,
              data: {
                featureKey: 'image.generate',
                providerId: connectionId,
                modelId: 'fixture-image',
                modelKey: connectionId + '::fixture-image',
                operation
              }
            }
          : {
              ok: true,
              data: {
                featureKey,
                providerId: connectionId,
                modelId,
                modelKey,
                operation: 'text.generate'
              }
            }
    },
    gateway: {
      imageGenerate: async ({ prompt }: { prompt: string }) => render(f, prompt),
      chatStart: async (input: Parameters<typeof startChat>[1]) => ({
        ok: true,
        data: {
          taskId: startChat((event) => {
            for (const listener of events) listener(event)
          }, input)
        }
      }),
      chatCancel: async () => ({ ok: true, data: true }),
      onEvent: (listener: (event: GatewayEvent) => void) => {
        events.add(listener)
        return () => events.delete(listener)
      }
    }
  })
}
const idea = '月台上水豚给动物贴标，鹈鹕前来捣乱'
const script = 'screenplay'
const director = 'director'
const editor = 'art-direction'
const boardTool = 'board-tool'
const v1 = '蓝星_草稿：替每只路过的动物盖章'
const v2 = '橙星_定稿：把标签贴回鹈鹕嘴上，照常贴标'
const feedback = '第三镜改成嘴部特写'
const facts = {
  targetDurationMs: 10000,
  allowedSceneIds: ['platform'],
  allowedAssetIds: ['capybara', 'pelican', 'orange-star']
}
function storyboard(round: number) {
  const beats = [
    '水豚拿起橙星',
    '鹈鹕张嘴',
    round === 1 ? '决定照常贴标' : '嘴部特写，照常贴标',
    '鹈鹕合嘴',
    '橙星落在嘴上'
  ]
  return {
    shots: beats.map((action, i) => ({
      id: 'shot-' + (i + 1),
      sceneId: 'platform',
      durationMs: 2000,
      assetIds: facts.allowedAssetIds,
      action
    })),
    boards: [
      {
        id: 'board-1',
        layout: '2x2',
        orientation: 'landscape',
        slots: ['shot-1', 'shot-2', 'shot-3', 'shot-4']
      },
      {
        id: 'board-2',
        layout: '2x2',
        orientation: 'landscape',
        slots: ['shot-5', null, null, null]
      }
    ]
  }
}
function sendJSON(res: ServerResponse, data: unknown, index: number) {
  const event = (delta: object, finish_reason: string | null) =>
    'data: ' +
    JSON.stringify({
      id: 'ad-' + index,
      object: 'chat.completion.chunk',
      created: 1,
      model: modelId,
      choices: [{ index: 0, delta, finish_reason }]
    }) +
    '\n\n'
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(
    event({ role: 'assistant', content: JSON.stringify(data) }, null) +
      event({}, 'stop') +
      'data: [DONE]\n\n'
  )
}
const schemaRef = { id: 'storyboard.shots', version: 2 }
const method = '方法卡：只根据已采用的剧本，每个动作一个镜头'
const skill = BUILTIN_FLOW_SKILLS.find((s) => s.id === 'json-organize')!
const contentHash = 'sha256:' + createHash('sha256').update(canonicalFlowJson(skill)).digest('hex')
const boardContract = {
  profile: 'professional-v1',
  method: {
    instructions: method,
    skills: [{ id: skill.id, version: skill.version, contentHash, load: 'required-core' }]
  },
  outputs: [
    {
      portId: 'out-json',
      kind: 'json',
      minCount: 1,
      maxCount: 1,
      schemaRef,
      ruleRefs: [{ id: 'storyboard.matches-brief', version: 1 }]
    }
  ]
}
function project(
  options: { review?: boolean; human?: boolean; image?: boolean; generateDraft?: boolean } = {}
) {
  const scriptSource = options.generateDraft ? 'draft-script' : writer
  const draftPath = options.generateDraft ? 'prompt' : 'pitch'
  const fork = assetBranches(editor)
  const model = { kind: 'model' } as const
  const writerTool = 'script-tool'
  const stage = (selectors: object[]) => ({
    budgetBytes: 16384,
    requestBudgetBytes: 65536,
    selectors
  })
  const factsGrant = {
    sourceStageKey: writer,
    sourcePortId: 'out-json',
    path: 'storyboardFacts',
    required: true,
    as: 'json'
  }
  const storyGrant = {
    sourceStageKey: director,
    sourcePortId: 'out-json',
    required: true,
    path: ''
  }
  return {
    ...assetGraph(),
    budgets: {
      maxSteps: 40,
      maxParallelTasks: 3,
      maxActiveMs: 600000,
      timePolicy: 'active-only-v1'
    },
    exits: options.image
      ? ['art1', 'art2']
      : options.human
        ? [...branches]
        : [options.review ? 'audit' : director],
    nodes: [
      node(writer, 'human-task', { humanOutputType: 'json', scopedInputs: manifest([]) }),
      ...(options.generateDraft
        ? [
            node(scriptSource, 'capability', {
              capability: 'ai-process@1',
              goal: '将用户创意扩写成冲突明确的短剧本，正文写入 prompt。',
              params: {
                featureKey,
                expectedModelKey: modelKey,
                requestBudgetBytes: 12288,
                jsonSchema: { id: 'prompt.bundle', version: 1 },
                mode: 'json',
                maxTokens: 512
              },
              scopedInputs: stage([
                {
                  sourceStageKey: writer,
                  sourcePortId: 'out-json',
                  path: 'pitch',
                  as: 'json',
                  required: true,
                  consumer: { kind: 'tool', nodeId: scriptSource, targetPortId: 'in-json' }
                }
              ])
            })
          ]
        : []),
      node(script, 'agent', {
        participation: 'collaborative',
        decisions: { allowed: ['approve', 'edit', 'reject'] },
        modelDefinitionId: 'fixture-local',
        allowedNodeIds: [writerTool],
        scopedInputs: stage([
          field(scriptSource, 'out-json', draftPath, model),
          field(scriptSource, 'out-json', draftPath, tool(writerTool))
        ]),
        professional: {
          profile: 'professional-v1',
          outputs: [{ portId: 'out-text', kind: 'text', minCount: 1, maxCount: 1 }],
          approval: 'human'
        }
      }),
      node(writerTool, 'capability', { capability: 'text-pass@1', toolOf: script }),
      node(director, 'agent', {
        joinPolicy: 'all',
        modelDefinitionId: 'fixture-local',
        allowedNodeIds: [boardTool],
        tools: [{ id: 'node.execute', version: '1' }],
        professional: { ...boardContract, ...(options.review ? { approval: 'ai-review' } : {}) },
        scopedInputs: stage([
          { ...field(script, 'out-text', 'text', model), required: true },
          { ...factsGrant, consumer: model },
          {
            ...field(script, 'out-text', 'text', {
              kind: 'tool',
              nodeId: boardTool,
              targetPortId: 'in-text'
            }),
            required: true
          },
          { ...factsGrant, consumer: { kind: 'tool', nodeId: boardTool, targetPortId: 'in-json' } }
        ])
      }),
      node(boardTool, 'capability', {
        capability: 'ai-process@1',
        toolOf: director,
        params: {
          featureKey,
          expectedModelKey: modelKey,
          requestBudgetBytes: 12288,
          jsonSchema: schemaRef,
          mode: 'json',
          maxTokens: 1024
        }
      }),
      ...(options.review
        ? [
            node('audit', 'review', {
              modelDefinitionId: 'reviewer',
              gatedNodeIds: [editor],
              review: { criteria: '核实第三镜动作是否明确', rejectPolicy: 'rework', maxReworks: 1 },
              scopedInputs: stage([{ ...storyGrant, consumer: model }])
            })
          ]
        : []),
      ...(options.human
        ? [
            node(editor, 'human-task', {
              humanOutputType: 'json',
              scopedInputs: stage([
                {
                  ...storyGrant,
                  path: 'shots',
                  as: 'json',
                  consumer: { kind: 'human', nodeId: editor, targetPortId: 'in-json' }
                }
              ])
            }),
            ...fork.nodes,
            ...(options.image ? boardTargets().nodes : [])
          ]
        : [])
    ],
    edges: [
      ...(options.generateDraft ? [edge(writer, 'out-json', scriptSource, 'in-json')] : []),
      edge(scriptSource, 'out-json', script, 'in-json'),
      edge(scriptSource, 'out-json', writerTool, 'in-value'),
      edge(script, 'out-text', director, 'in-text'),
      edge(writer, 'out-json', director, 'in-json'),
      edge(script, 'out-text', boardTool, 'in-text'),
      edge(writer, 'out-json', boardTool, 'in-json'),
      ...(options.review ? [edge(director, 'out-json', 'audit', 'in-json')] : []),
      ...(options.human
        ? [
            edge(director, 'out-json', editor, 'in-json'),
            ...fork.edges,
            ...(options.image ? boardTargets().edges : [])
          ]
        : [])
    ]
  }
}
async function published(f: Mounted, raw: unknown) {
  injected.db = f.db
  let installed = false
  const open = () => {
    const file = f.file()
    return installed ? file : { ...file, nodes: [], edges: [], tldrawSnapshot: { store: {} } }
  }
  const graph = FlowGraphSchema.parse(raw)
  const defs = new FlowDefinitionStore(f.db, open)
  const d = defs.publishGraph({ projectId, graph, name: '照常贴标', definitionId: graph.graphId })
  const sourceGraph = {
    definitionId: d.definitionId,
    version: d.version,
    contentHash: d.contentHash
  }
  const builder = new FlowBuilderHost(
    f.db,
    open,
    () => true,
    async () => {
      throw Error('unexpected builder model')
    }
  )
  const proposal = { projectId, graph: d.graph, requestId: 'approve-short-ad', sourceGraph }
  const preview = await builder.proposeGraph(proposal)
  expect((await builder.proposeGraph(proposal)).buildId).toBe(preview.buildId)
  const key = { projectId, buildId: preview.buildId }
  expect((await builder.authorizeGraph(key)).state).toBe('preview')
  await expect(builder.confirmGraph(key)).rejects.toMatchObject({ code: 'FLOW_BUILD_UNCONFIRMED' })
  // The editor transport is a fixture. Both sides of the confirmation are the actual host.
  for (const n of preview.nodes) f.card(n.id).meta.flowBuildId = preview.buildId
  installed = true
  expect((await builder.confirmGraph(key)).state).toBe('committed')
  expect(graphCanvasVersion(f.db, f.file(), f.root)).toMatchObject({ sourceGraph, diverged: false })
  return sourceGraph
}
const failures = {
  duration: 'STORYBOARD_DURATION_MISMATCH',
  'missing-asset': 'STORYBOARD_UNDECLARED_REFERENCE',
  duplicate: 'STORYBOARD_DUPLICATE_ID',
  'false-panel': 'STORYBOARD_GRID_MISMATCH'
} as const
type Scenario = NonNullable<Parameters<typeof project>[0]> & {
  restart?: boolean
  published?: boolean
  negative?: keyof typeof failures
}
async function adopt(options: Scenario = {}) {
  const p = fixtureProvider(3, options.negative)
  let f = await mount(project(options), {
    scopedModel: sdk,
    respond: p.respond,
    providers
  })
  const sourceGraph = options.published ? await published(f, project(options)) : undefined
  expectCapacity(f, 3)
  if (options.generateDraft) connectGateway(f)
  const waiting = await f.submit({
    kind: 'json',
    data: { pitch: options.generateDraft ? idea : v1, storyboardFacts: facts, private: poison }
  })
  expect(waiting.task, JSON.stringify(waiting.task)).toMatchObject({ state: 'waiting' })
  const identity = { projectId, nodeId: shapeId(script) }
  if (options.restart) {
    const before = f.host.collaboration(identity)!
    const resumeDirectory = f.closeForRestart()
    const clock = Date.now.bind(Date)
    vi.spyOn(Date, 'now').mockImplementation(() => clock() + 601000)
    expect(f.db.open).toBe(false)
    f = await mount(project(options), {
      scopedModel: sdk,
      respond: p.respond,
      providers,
      resumeDirectory
    })
    expect(f.host.collaboration(identity)?.task.humanGate).toEqual(before.task.humanGate)
  }
  if (sourceGraph)
    expect(graphCanvasVersion(f.db, f.file(), f.root)).toMatchObject({
      sourceGraph,
      diverged: false
    })
  if (!options.generateDraft) connectGateway(f)
  const view = f.host.collaboration(identity)!
  const gate = view.task.humanGate!
  expect(gate).toBeDefined()
  expect(p.vendor).toHaveLength(0)
  expect(p.requests).toHaveLength(2)
  const ref = gate.proposalRefs[0]
  expect(f.assets.read(projectId, ref.versionId).value).toEqual({ kind: 'text', text: v1 })
  await f.host.cooperate({
    ...identity,
    taskId: view.task.taskId,
    waitRevision: view.task.waitRevision,
    revision: view.revision,
    eventId: 'orange-star',
    action: 'submit',
    text: '采用橙星',
    gateId: gate.gateId,
    decision: 'edit',
    editedOutput: { kind: 'text', text: v2 },
    selectedOutputs: [ref]
  })
  const adopted = f.assets.list(projectId, shapeId(script), 'out-text')
  expect(adopted).toHaveLength(1)
  expect(f.assets.read(projectId, adopted[0].ref.versionId).value).toEqual({
    kind: 'text',
    text: v2
  })
  return { f, p, waiting, ref, v2ref: adopted[0].ref, sourceGraph }
}
async function begin(options: Scenario = {}) {
  const stage = await adopt(options)
  const end = await stage.f.advance(stage.waiting.task)
  expect(stage.f.assets.read(projectId, stage.ref.versionId).value).toEqual({
    kind: 'text',
    text: v1
  })
  return { ...stage, end }
}
it('passes only the human-adopted text to the fixed storyboard generator', async () => {
  const { f, p, end, v2ref } = await begin()
  expect(
    end.task,
    JSON.stringify({
      end,
      requests: p.requests.map((r) => r.target),
      vendor: p.vendor.length,
      grants: f.observed.map((r) => [r.grant.command.targetNodeId, r.receipt.state])
    })
  ).toMatchObject({ state: 'completed' })
  expect(p.vendor).toHaveLength(1)
  const called = f.observed.filter((r) => r.grant.command.targetNodeId === shapeId(boardTool))
  expect(called).toHaveLength(1)
  expect(
    called[0].grant.inputs.flatMap((input) => input.versions).map((v) => v.ref)
  ).toContainEqual(v2ref)
  expect(p.vendor[0]).toContain(method)
  expect(p.vendor[0]).toContain(skill.instructions)
  expect(p.vendor[0]).toContain('targetDurationMs')
  expect(p.vendor[0]).toContain('10000')
  expect(p.vendor[0]).toContain(v2)
  expect(p.vendor[0]).not.toContain(v1)
  expect(p.vendor[0]).not.toContain(poison)
  expect(end.outputs['out-json']).toEqual({ kind: 'json', data: storyboard(1) })
})

async function deliverArt(
  f: Mounted,
  waiting: Awaited<ReturnType<Mounted['submit']>>,
  round: number
) {
  const card = f.card(shapeId(editor))
  const instance = HumanTaskInstanceSchema.parse(JSON.parse(String(card.meta.humanTask)))
  expect(instance.binding).toMatchObject({
    runId: waiting.task.taskId,
    taskId: instance.scope,
    waitRevision: instance.revision
  })
  const view = readHumanTaskView(card.meta.humanTaskView, instance)
  expect(view.map((e) => e.value)).toEqual([{ kind: 'json', data: storyboard(round).shots }])
  expect(JSON.stringify(view)).not.toContain('board-1')
  if (view[0].value.kind !== 'json' || !Array.isArray(view[0].value.data))
    throw Error('invalid shot handoff')
  const approvedShots = view[0].value.data
  const admitted = admitHumanTaskSubmission(card, {
    submissionId: 'art-1',
    expectedRevision: instance.revision,
    binding: instance.binding!,
    value: {
      kind: 'json',
      data: {
        ...assets,
        private: poison,
        panel1: { label: 'APPROVED_PANEL_1', shots: approvedShots.slice(0, 4) },
        panel2: { label: 'APPROVED_PANEL_2', shots: approvedShots.slice(4) }
      }
    }
  })
  if (!admitted.ok) throw Error(admitted.code)
  card.meta.humanTaskPending = JSON.stringify(admitted.pending)
  return f.advance(waiting.task)
}
it('presents only the five shots to the human art lead before the isolated three-way fork', async () => {
  const { f, p, end } = await begin({ human: true })
  expect(end.task, JSON.stringify(end.task)).toMatchObject({ state: 'waiting' })
  expect(p.vendor).toHaveLength(1)
  expect(p.peak).toBe(0)
  const done = await deliverArt(f, end, 1)
  expect(done.task, JSON.stringify(done.task)).toMatchObject({ state: 'completed' })
  checkAssetIsolation(f, p, 3)
})
it('reworks only the rejected professional shot list; human sees only the second approved artifact', async () => {
  const { f, p, end, v2ref } = await begin({ human: true, review: true })
  expect(
    end.task,
    JSON.stringify({
      task: end.task,
      verdicts: p.audit.length,
      gen: p.vendor.length,
      req: p.requests.map((r) => r.target)
    })
  ).toMatchObject({ state: 'waiting' })
  expect(p.peak).toBe(0)
  expect(p.vendor).toHaveLength(2)
  expect(p.audit).toHaveLength(2)
  expect(p.audit[0]).toContain('决定照常贴标')
  expect(p.audit[1]).toContain('嘴部特写，照常贴标')
  expect(p.vendor[1]).toContain(feedback)
  expect(p.vendor[1]).not.toContain('决定照常贴标')
  for (const sent of [...p.vendor, ...p.audit]) {
    expect(sent).not.toContain(poison)
    expect(sent).not.toContain(v1)
  }
  const calls = f.observed.filter((o) => o.grant.command.targetNodeId === shapeId(boardTool))
  expect(calls).toHaveLength(2)
  expect(calls[0].receipt.outputRefs[0].versionId).not.toEqual(
    calls[1].receipt.outputRefs[0].versionId
  )
  for (const call of calls)
    expect(call.grant.inputs.flatMap((i) => i.versions.map((v) => v.ref))).toContainEqual(v2ref)
  const done = await deliverArt(f, end, 2)
  expect(done.task, JSON.stringify(done.task)).toMatchObject({ state: 'completed' })
  checkAssetIsolation(f, p, 3)
})

function boardTargets() {
  return {
    nodes: [1, 2].flatMap((i) => {
      const prompt = 'prompt' + i,
        image = 'art' + i
      return [
        node(prompt, 'capability', {
          capability: 'ai-process@1',
          goal: '根据单板镜头与角色、场景、道具输出一份分镜板提示词。',
          joinPolicy: 'all',
          params: {
            featureKey,
            expectedModelKey: modelKey,
            requestBudgetBytes: 12288,
            jsonSchema: { id: 'prompt.bundle', version: 1 },
            mode: 'json',
            maxTokens: 1024
          },
          scopedInputs: {
            budgetBytes: 16384,
            selectors: [
              ...branches.map((stage) =>
                field(stage, 'out-text', 'text', {
                  kind: 'tool',
                  nodeId: prompt,
                  targetPortId: 'in-text'
                })
              ),
              {
                sourceStageKey: editor,
                sourcePortId: 'out-json',
                path: 'panel' + i,
                as: 'json',
                consumer: { kind: 'tool', nodeId: prompt, targetPortId: 'in-json' },
                required: true
              }
            ]
          }
        }),
        node(image, 'capability', {
          capability: 'image-gen@3',
          goal: '横向 2x2 参考板，其余槽位留黑。',
          scopedInputs: {
            budgetBytes: 16384,
            selectors: [
              {
                sourceStageKey: prompt,
                sourcePortId: 'out-json',
                path: '',
                as: 'native',
                consumer: { kind: 'tool', nodeId: image, targetPortId: 'in-prompt' },
                required: true
              }
            ]
          }
        })
      ]
    }),
    edges: [1, 2].flatMap((i) => [
      ...branches.map((stage) => edge(stage, 'out-text', 'prompt' + i, 'in-text')),
      edge(editor, 'out-json', 'prompt' + i, 'in-json'),
      edge('prompt' + i, 'out-json', 'art' + i, 'in-prompt')
    ])
  }
}

/** No model call: a deterministic local provider draws coloured shot IDs into actual PNGs. */
const colors = ['#e56224', '#534eb4', '#7b4853', '#51abdd', '#dda453']
function saveBoard(f: Mounted, prompt: string, palette = colors, prefix = 'offline-board-') {
  const board = prompt.match(/APPROVED_PANEL_([12])/)?.[1]
  if (!board) throw Error('missing panel marker')
  const ids = Array.from(prompt.matchAll(/shot-(\d+)/g), (m) => Number(m[1]))
  if (ids.length === 0 || ids.length > 4 || ids.some((i) => !palette[i - 1]))
    throw Error('invalid 2x2 storyboard')
  const canvas = createCanvas(3840, 2160)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#000000'
  ctx.fillRect(0, 0, 3840, 2160)
  ids.forEach((id, i) => {
    ctx.fillStyle = palette[id - 1]
    ctx.fillRect((i % 2) * 1920, Math.floor(i / 2) * 1080, 1920, 1080)
  })
  const bytes = canvas.toBuffer('image/png')
  const id = prefix + board
  const media = 'projects/' + projectId + '/media'
  const path = media + '/' + id + '.png'
  mkdirSync(join(f.directory, media), { recursive: true })
  writeFileSync(join(f.directory, path), bytes)
  f.db
    .prepare('INSERT INTO media(id,kind,mime,path,size_bytes,created_at) VALUES (?,?,?,?,?,0)')
    .run(id, 'image', 'image/png', path, bytes.length)
  return {
    ok: true,
    data: {
      kind: 'image',
      id,
      path,
      mime: 'image/png',
      sizeBytes: bytes.length,
      name: 'sample-' + board
    }
  }
}

async function verifyBoards(
  f: Mounted,
  p: { prompts: string[] },
  selected = assets,
  palette = colors
) {
  expect(p.prompts).toHaveLength(2)
  const panelCalls = f.observed.filter(
    (o) =>
      o.grant.command.targetNodeId === shapeId('art1') ||
      o.grant.command.targetNodeId === shapeId('art2')
  )
  expect(panelCalls).toHaveLength(2)
  for (const i of [1, 2]) {
    const sent = p.prompts.find((m) => m.includes('APPROVED_PANEL_' + i))!
    expect(sent).not.toContain(poison)
    for (const item of Object.values(selected)) expect(sent).toContain(item)
    expect(sent).not.toContain('shot-' + (i === 1 ? 5 : 1))
    const call = panelCalls.find((o) => o.grant.command.targetNodeId === shapeId('art' + i))!
    expect(call.receipt.state).toBe('committed')
    const version = f.assets.read(projectId, call.receipt.outputRefs[0].versionId).value
    if (version.kind !== 'image') throw Error('expected fixed image')
    const bytes = readFileSync(join(f.directory, version.mediaPath))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(version.contentSha256)
    const png = await loadImage(bytes)
    expect([png.width, png.height]).toEqual([3840, 2160])
    const context = createCanvas(3840, 2160).getContext('2d')
    context.drawImage(png, 0, 0)
    for (let cell = 0; cell < 4; cell++) {
      const color = palette[4 * (i - 1) + cell] ?? '#000000'
      const expected = Array.from(Buffer.from(color.slice(1) + 'ff', 'hex'))
      const left = (cell % 2) * 1920,
        top = Math.floor(cell / 2) * 1080
      for (const [x, y] of [
        [0, 0],
        [960, 540],
        [1919, 1079]
      ])
        expect([...context.getImageData(left + x, top + y, 1, 1).data]).toEqual(expected)
    }
  }
}
it('joins only approved material, issues two prompt bundles and fixes actual 4K 4+1 image references', async () => {
  const { f, p, end, sourceGraph } = await begin({
    human: true,
    image: true,
    review: true,
    published: true,
    restart: true
  })
  expectCapacity(f, 3)
  expect(sourceGraph?.version).toBe(1)
  expect(end.task).toMatchObject({ state: 'waiting' })
  expect(p.audit).toHaveLength(2)
  expect(p.vendor).toHaveLength(2)
  const done = await deliverArt(f, end, 2)
  expect(
    done.task,
    JSON.stringify({
      task: done.task,
      calls: f.observed.map((r) => [r.grant.command.targetNodeId, r.receipt.state]),
      prompts: p.prompts.length
    })
  ).toMatchObject({ state: 'completed' })
  checkAssetIsolation(f, p, 3)
  expect(p.prompts.some((raw) => raw.includes('嘴部特写，照常贴标'))).toBe(true)
  expect(p.prompts.some((raw) => raw.includes('决定照常贴标'))).toBe(false)
  await verifyBoards(f, p)
  const ids = f.observed
    .filter((x) =>
      [shapeId('art1'), shapeId('art2')].includes(
        x.grant.command.targetNodeId as ReturnType<typeof shapeId>
      )
    )
    .flatMap((x) => x.receipt.outputRefs)
  expect(graphCanvasVersion(f.db, f.file(), f.root)).toMatchObject({ sourceGraph, diverged: false })
  expect(done.refs).toEqual(ids)
}, 20000)
it('restores a published flow at an exact human gate and reuses it without replaying old commands', async () => {
  const { f, p, end, sourceGraph } = await begin({ published: true, restart: true })
  expect(end.task).toMatchObject({ state: 'completed' })
  expect(sourceGraph).toMatchObject({ version: 1 })
  const identity = { projectId, nodeId: shapeId(script) }
  const b = await f.start('scope-qa-B')
  expect(b.task).toMatchObject({ state: 'waiting' })
  expect(b.task.taskId).not.toBe(end.task.taskId)
  const counts = () => [p.requests.length, p.vendor.length, f.observed.length]
  const before = counts()
  const replay = await f.start()
  expect(replay.historicalReplay).toBe(true)
  expect(replay.task.taskId).toBe(end.task.taskId)
  expect(counts()).toEqual(before)
  expect(JSON.stringify(f.host.collaboration(identity) ?? {})).not.toContain(v2)
  const alternate = '绿叶标记_无声收件处'
  const input = await f.submit(
    { kind: 'json', data: { pitch: alternate, storyboardFacts: facts, private: poison } },
    'scope-qa-B'
  )
  const current = f.host.collaboration(identity)!
  const gate = current.task.humanGate!
  expect(gate).toBeDefined()
  expect(JSON.stringify(current)).not.toContain(v2)
  expect(f.assets.read(projectId, gate.proposalRefs[0].versionId).value).toEqual({
    kind: 'text',
    text: alternate
  })
  await f.host.cooperate({
    ...identity,
    taskId: current.task.taskId,
    waitRevision: current.task.waitRevision,
    revision: current.revision,
    eventId: 'reuse-green',
    action: 'submit',
    decision: 'approve',
    gateId: gate.gateId,
    text: '批准绿叶',
    selectedOutputs: gate.proposalRefs
  })
  const finished = await f.advance(input.task)
  expect(finished.task).toMatchObject({ state: 'completed', taskId: b.task.taskId })
  expect(p.vendor).toHaveLength(2)
  expect(p.vendor[1]).toContain(alternate)
  expect(p.vendor[1]).not.toContain(v2)
  expect(p.vendor[1]).not.toContain(poison)
  expect(graphCanvasVersion(f.db, f.file(), f.root)).toMatchObject({ sourceGraph, diverged: false })
  expect(
    new FlowDefinitionStore(f.db, f.file).getGraph(projectId, 'ad-qa', 1)?.contentHash
  ).toEqual(sourceGraph?.contentHash)
}, 20000)
it.each(Object.keys(failures) as (keyof typeof failures)[])(
  'rejects a %s defect before model review, human delivery, media, or a parallel fanout',
  async (negative) => {
    const { f, p, waiting } = await adopt({ human: true, review: true, image: true, negative })
    await expect(f.advance(waiting.task)).rejects.toMatchObject({ code: failures[negative] })
    expect(f.coordinator.store.byTask(projectId, waiting.task.taskId)).toMatchObject({
      state: 'blocked',
      code: failures[negative]
    })
    expect(p.vendor).toHaveLength(1)
    expect(p.audit).toHaveLength(0)
    expect(p.prompts).toHaveLength(0)
    expect(p.peak).toBe(0)
    expect(f.card(shapeId(editor)).meta.humanTask).toBeUndefined()
    expect(f.db.prepare('SELECT count(*) AS count FROM media').get()).toEqual({ count: 0 })
  }
)

it('repairs a rejected character only; committed set and prop siblings each execute once', async () => {
  const graph = assetGraph()
  const p = fixtureProvider(3, 'actor-rework')
  const schema = { id: 'character.profile', version: 1 }
  const receiver = { kind: 'tool' as const, nodeId: 'actor-tool', targetPortId: 'in-json' }
  Object.assign(
    graph.nodes.find((n) => n.nodeId === 'actor')!,
    {
      professional: {
        profile: 'professional-v1',
        approval: 'ai-review',
        outputs: [{ portId: 'out-json', kind: 'json', minCount: 1, maxCount: 1, schemaRef: schema }]
      },
      scopedInputs: {
        budgetBytes: 8192,
        requestBudgetBytes: 65536,
        selectors: [
          field(writer, 'out-json', 'actor', { kind: 'model' }),
          { ...field(writer, 'out-json', 'actor', receiver), as: 'json' }
        ]
      }
    }
  )
  Object.assign(
    graph.nodes.find((n) => n.nodeId === 'actor-tool')!,
    {
      capability: 'ai-process@1',
      params: {
        featureKey,
        expectedModelKey: modelKey,
        requestBudgetBytes: 12288,
        jsonSchema: schema,
        mode: 'json',
        maxTokens: 512
      }
    }
  )
  graph.edges.find((e) => e.to.nodeId === 'actor-tool')!.to.portId = 'in-json'
  const data = {
    ...graph,
    exits: ['actor-audit', 'set', 'prop'],
    nodes: [
      ...graph.nodes,
      node('actor-audit', 'review', {
        modelDefinitionId: 'reviewer',
        review: { criteria: '角色着装是否符合标准', rejectPolicy: 'rework', maxReworks: 1 },
        scopedInputs: {
          budgetBytes: 8192,
          requestBudgetBytes: 65536,
          selectors: [
            {
              sourceStageKey: 'actor',
              sourcePortId: 'out-json',
              path: '',
              consumer: { kind: 'model' },
              required: true
            }
          ]
        }
      })
    ],
    edges: [...graph.edges, edge('actor', 'out-json', 'actor-audit', 'in-json')]
  }
  const f = await mount(data, { scopedModel: sdk, respond: p.respond, providers })
  expectCapacity(f, 3)
  connectGateway(f)
  const done = await f.submit({ kind: 'json', data: { ...assets, private: poison } })
  expect(done.task, JSON.stringify(done.task)).toMatchObject({ state: 'completed' })
  expect(p.peak).toBe(3)
  expect(p.errors).toEqual([])
  expect(p.vendor).toHaveLength(2)
  expect(p.audit).toHaveLength(2)
  expect(p.audit[0]).toContain('角色戴红围巾')
  expect(p.audit[1]).toContain('角色戴绿围巾')
  expect(p.vendor[1]).toContain('将红围巾改为绿围巾')
  for (const body of [...p.vendor, ...p.audit])
    for (const hidden of [poison, assets.set, assets.prop]) expect(body).not.toContain(hidden)
  const stage = (name: string) =>
    f.observed.filter((o) => o.grant.command.targetNodeId === shapeId(name + '-tool'))
  expect(branches.map((s) => stage(s).length)).toEqual([2, 1, 1])
  const rejected = stage('actor')[0].receipt.outputRefs[0]
  const approved = stage('actor')[1].receipt.outputRefs[0]
  expect(done.refs).not.toContainEqual(rejected)
  expect(done.refs).toContainEqual(approved)
  expect(done.refs).toEqual([
    approved,
    ...stage('set')[0].receipt.outputRefs,
    ...stage('prop')[0].receipt.outputRefs
  ])

  const saved = f.coordinator.store.byTask(projectId, done.task.taskId)!
  const currentActor = (run: CoordinationRun) =>
    run.children.find((child) => child.nodeId === shapeId('actor'))!
  const currentReview = (run: CoordinationRun) =>
    run.reviews!.find((review) => review.nodeId === shapeId('actor-audit'))!
  const actor = currentActor(saved)
  const reviewed = currentReview(saved)
  expect(actor.round ?? 1).toBe(1)
  expect(actor.effectiveInputPlan?.receipt.scope).toMatchObject({ round: 2, taskId: actor.taskId })
  expect(reviewed).toMatchObject({
    round: 1, reworkTaskId: actor.taskId, state: 'passed',
    decision: { reviewRevision: 1, subjects: [approved], passed: true }
  })
  expect(reviewed.originalInputs).toEqual([rejected])
  expect(actor.professionalDelivery?.evidenceId).toBe(reviewed.decision?.reviewId)
  expect(scopedExitRefs(saved)).toEqual(done.refs)
  // Reproduce crossed review/graph rounds using isolated copies of the actual
  // terminal facts, not a different caller-side mock graph.
  const badReceipts: Array<(copy: CoordinationRun) => void> = [
    (copy) => { currentActor(copy).effectiveInputPlan!.receipt.scope.round = 1 },
    (copy) => { currentActor(copy).round = 2 },
    (copy) => { currentReview(copy).reworkTaskId = 'old-task' },
    (copy) => { delete currentReview(copy).reworkTaskId },
    (copy) => { currentReview(copy).decision!.reviewRevision = 0 },
    (copy) => { currentReview(copy).decision!.subjects = [rejected] },
    (copy) => { currentReview(copy).state = 'rejected' }
  ]
  for (const mutate of badReceipts) {
    const copy = structuredClone(saved)
    mutate(copy)
    expect(() => scopedExitRefs(copy)).toThrowError('AGENT_OUTPUT_UNVERIFIED')
  }
  const count = () => [p.vendor.length, p.audit.length, p.requests.length, f.observed.length]
  const beforeReplay = count()
  const replay = await f.start()
  expect(replay.task.taskId).toBe(done.task.taskId)
  expect(replay.refs).toEqual(done.refs)
  expect(count()).toEqual(beforeReplay)
  expect(branches.map((s) => stage(s).length)).toEqual([2, 1, 1])
  const directory = f.closeForRestart()
  const reopened = await mount(data, {
    scopedModel: sdk, respond: p.respond, providers, resumeDirectory: directory
  })
  const coldReplay = await reopened.start()
  expect(coldReplay.task.taskId).toBe(done.task.taskId)
  expect(coldReplay.task.state).toBe('completed')
  expect(coldReplay.refs).toEqual(done.refs)
  expect(reopened.observed).toHaveLength(0)
  expect(reopened.requests).toHaveLength(0)
  expect(count()).toEqual(beforeReplay)
}, 20000)

it('turns an idea into a typed draft through the real JSON gateway, then sends only the adopted revision onward', async () => {
  const { p, f, end } = await begin({ generateDraft: true })
  expect(end.task.state).toBe('completed')
  expect(p.initialDrafts).toHaveLength(1)
  expect(p.initialDrafts[0]).toContain(idea)
  for (const denied of [v1, v2, poison, 'targetDurationMs'])
    expect(p.initialDrafts[0]).not.toContain(denied)
  const draft = f.observed.find(
    ({ grant }) => grant.command.targetNodeId === shapeId('draft-script')
  )!
  expect(draft.receipt.state).toBe('committed')
  expect(f.assets.read(projectId, draft.receipt.outputRefs[0].versionId).value).toEqual({
    kind: 'json',
    data: { prompt: v1, style: 'DRAFT_ONLY_EXTRA' }
  })
  expect(p.requests[0].raw).toContain(v1)
  expect(p.requests.every(({ raw }) => !raw.includes('DRAFT_ONLY_EXTRA'))).toBe(true)
  expect(p.vendor).toHaveLength(1)
  expect(p.vendor[0]).toContain(v2)
  for (const denied of [idea, v1, poison, 'DRAFT_ONLY_EXTRA'])
    expect(p.vendor[0]).not.toContain(denied)
  expect(end.outputs['out-json']).toEqual({ kind: 'json', data: storyboard(1) })
})

// The second case deliberately changes the reference registry, script, board pixels and approval IDs.
// An SDK call made with the first run's data cannot satisfy this fixture by replay.
function alternateStoryboard(round: number) {
  const alt = storyboard(round)
  alt.shots = alt.shots.map((shot, i) => ({
    ...shot,
    action: [
      '河狸铺开绿叶',
      '水獭抢信封',
      round === 1 ? '藏起信件' : '绿叶特写，藏好信件',
      '水獭摊手',
      '绿叶滑进信箱'
    ][i],
    sceneId: 'harbor',
    assetIds: ['beaver', 'otter', 'green-leaf']
  }))
  return alt
}
const twoBriefs = [
  { tag: 'sun', idea, v1, v2, feedback, facts, assets, storyboard, colors, style: '剪纸平涂' },
  {
    tag: 'lake',
    idea: '港口河狸用一片绿叶给水獭送信',
    v1: '青色_初稿：信件寄给所有朋友',
    v2: '绿色_人选：把信件藏进压平的叶脉，滑到对岸的信箱里',
    feedback: '第三镜改成叶脉藏信特写',
    facts: {
      targetDurationMs: 10000,
      allowedSceneIds: ['harbor'],
      allowedAssetIds: ['beaver', 'otter', 'green-leaf']
    },
    assets: { actor: '演员_D_河狸', set: '场景_E_码头', prop: '道具_F_绿叶信封' },
    storyboard: alternateStoryboard,
    colors: ['#913cf7', '#005934', '#3fabb1', '#94ca68', '#40a952'],
    style: '木刻套色'
  }
]
type Brief = (typeof twoBriefs)[number]

function p5Provider(brief: Brief, projectLimit = 2) {
  // Both runs use the same model connection. Raising the project limit never raises its HTTP cap.
  const connectionLimit = 2
  const gatewayPhases: Array<{ taskId: string; phase: 'queued' | 'admitted' }> = []
  let sawLimitedQueue = false
  function observeSlots() {
    const tasks = useResourceQueue
      .getState()
      .tasks.filter((task) =>
        assetStages.some((stage) => task.ownerNodeId === shapeId(stage + '-tool'))
      )
    if (tasks.length !== 3) return
    if (
      tasks.filter((task) => task.status === 'running').length === projectLimit &&
      tasks.filter((task) => task.status === 'queued').length === 3 - projectLimit
    ) {
      sawLimitedQueue = true
      releaseWhenObserved()
    }
  }
  function observeGateway(event: GatewayEvent) {
    if (event.kind !== 'chat-queue') return
    gatewayPhases.push({ taskId: event.taskId, phase: event.phase })
    releaseWhenObserved()
  }
  function releaseWhenObserved() {
    // At project cap 3 wait for the real gateway's third-request queue event, not a third HTTP call.
    if (
      pending.length === connectionLimit && sawLimitedQueue &&
      (projectLimit === connectionLimit || gatewayPhases.some((event) => event.phase === 'queued'))
    ) release()
  }
  const specialist = fixtureProvider(3)
  const wire: string[] = [],
    drafts: string[] = [],
    vendor: string[] = [],
    reviews: string[] = [],
    prompts: string[] = []
  const generated = new Map<AssetStage, string[]>()
  const captions = {
    actor: '造型定稿_' + brief.assets.actor,
    set: '景深定稿_' + brief.assets.set,
    prop: '符号定稿_' + brief.assets.prop
  }
  // Distinguish real parallel HTTP dispatch of the three JSON jobs from parallel decision-making.
  const pending: Array<() => void> = []
  let peak = 0
  let releaseTimer: ReturnType<typeof setTimeout> | undefined
  const errors: string[] = []
  function release() {
    clearTimeout(releaseTimer)
    for (const send of pending.splice(0).reverse()) send()
  }
  function respond(raw: string, response: ServerResponse, index: number) {
    wire.push(raw)
    const decoded = JSON.parse(raw) as {
      model: string
      messages: Array<{ role: string; content: string }>
      tools?: Array<{ function: { name: string } }>
    }
    if (decoded.tools?.some((entry) => entry.function.name === 'review_assets')) {
      reviews.push(raw)
      return sendTool(
        response,
        'review_assets',
        reviews.length === 1
          ? {
              passed: false,
              feedback: '修订第三镜',
              issues: [{ subjectIndex: 0, feedback: brief.feedback }]
            }
          : { passed: true, feedback: '合格', issues: [] },
        index
      )
    }
    if (decoded.model !== modelId) return specialist.respond(raw, response, index)
    const input = decoded.messages.find((entry) => entry.role === 'user')!.content
    if (input.includes(brief.idea)) {
      drafts.push(raw)
      return sendJSON(response, { prompt: brief.v1, style: 'DRAFT_ONLY_EXTRA' }, index)
    }
    if (input.includes('APPROVED_PANEL_')) {
      prompts.push(raw)
      const panel = JSON.parse(input.split('上下文 JSON：\n').at(-1)!) as {
        label: string
        shots: Array<{ id: string; action: string }>
        style: string
      }
      const projected = Object.values(captions).filter((caption) => input.includes(caption))
      return sendJSON(
        response,
        {
          prompt: [
            panel.label,
            ...projected,
            ...panel.shots.map((s) => s.id + ':' + s.action)
          ].join('；'),
          style: panel.style
        },
        index
      )
    }
    if (input.includes(brief.v2)) {
      vendor.push(raw)
      return sendJSON(response, brief.storyboard(input.includes(brief.feedback) ? 2 : 1), index)
    }
    const stage = assetStages.find((id) => input.includes(brief.assets[id]))
    if (!stage) {
      errors.push('unexpected provider request')
      response.writeHead(400)
      response.end('{}')
      return
    }
    generated.set(stage, [...(generated.get(stage) ?? []), raw])
    const output =
      stage === 'prop'
        ? { prompt: captions[stage], negativePrompt: 'UNSELECTED_PROP_DETAILS' }
        : { id: stage, name: 'UNSELECTED_' + stage + '_DETAILS', description: captions[stage] }
    if (generated.size > connectionLimit) {
      if (pending.length) errors.push('third same-connection request arrived before a slot was freed')
      return sendJSON(response, output, index)
    }
    if (!pending.length)
      releaseTimer = setTimeout(() => {
        errors.push('asset carriers did not actually overlap')
        release()
      }, 5000)
    pending.push(() => sendJSON(response, output, index))
    peak = Math.max(peak, pending.length)
    releaseWhenObserved()
  }
  return {
    respond,
    wire,
    projectLimit,
    gatewayPhases,
    observeGateway,
    observeSlots,
    get sawLimitedQueue() {
      return sawLimitedQueue
    },
    specialist,
    drafts,
    vendor,
    reviews,
    generated,
    prompts,
    captions,
    errors,
    get peak() {
      return peak
    }
  }
}
type P5Provider = ReturnType<typeof p5Provider>
function validateP5Wire(p: P5Provider, brief: Brief, other: Brief) {
  expect(p.errors).toEqual([])
  expect(p.specialist.errors).toEqual([])
  expect(p.sawLimitedQueue).toBe(true)
  expect([p.specialist.peak, p.peak]).toEqual([3, 2])
  // At 2 the renderer queued the third node; at 3 the same connection queued then admitted it.
  expect(p.gatewayPhases.map((event) => event.phase)).toEqual(
    p.projectLimit === 2 ? [] : ['queued', 'admitted']
  )
  if (p.projectLimit === 3) expect(p.gatewayPhases[1].taskId).toBe(p.gatewayPhases[0].taskId)
  expect(p.drafts).toHaveLength(1)
  expect(p.drafts[0]).toContain(brief.idea)
  expect(p.drafts[0]).not.toContain('targetDurationMs')
  const author = p.specialist.requests.filter(({ target }) => target === shapeId('script-tool'))
  expect(author).toHaveLength(2)
  for (const { raw } of author) {
    expect(raw).toContain(brief.v1)
    expect(raw).not.toContain(brief.idea)
    expect(raw).not.toContain('targetDurationMs')
  }
  expect(p.vendor).toHaveLength(2)
  expect(p.reviews).toHaveLength(2)
  expect(p.vendor[0]).not.toContain(brief.feedback)
  expect(p.vendor[1]).toContain(brief.feedback)
  expect(p.reviews[0]).toContain(brief.storyboard(1).shots[2].action)
  expect(p.reviews[1]).toContain(brief.storyboard(2).shots[2].action)
  for (const sent of p.vendor) {
    for (const included of [
      brief.v2,
      skill.instructions,
      method,
      '10000',
      ...brief.facts.allowedAssetIds
    ])
      expect(sent).toContain(included)
    for (const denied of [brief.v1, brief.idea, brief.storyboard(1).shots[2].action])
      expect(sent).not.toContain(denied)
  }
  for (const stage of assetStages) {
    const selected = p.specialist.requests.filter(
      ({ target }) => target === shapeId(stage + '-tool')
    )
    expect(selected).toHaveLength(2)
    expect(p.generated.get(stage)).toHaveLength(1)
    for (const sent of [...selected.map(({ raw }) => raw), ...p.generated.get(stage)!]) {
      expect(sent).toContain(brief.assets[stage])
      expect(sent).toContain(assetBriefs[stage][2])
      for (const sibling of assetStages.filter((key) => key !== stage)) {
        expect(sent).not.toContain(brief.assets[sibling])
        expect(sent).not.toContain(assetBriefs[sibling][2])
      }
      for (const denied of [
        brief.v1,
        brief.v2,
        brief.idea,
        brief.feedback,
        'APPROVED_PANEL_',
        'shot-1'
      ])
        expect(sent).not.toContain(denied)
    }
  }
  expect(p.prompts).toHaveLength(2)
  for (const sent of p.prompts) {
    const first = sent.includes('APPROVED_PANEL_1_' + brief.tag)
    expect(sent.includes('APPROVED_PANEL_2_' + brief.tag)).toBe(!first)
    for (const [i, shot] of brief.storyboard(2).shots.entries()) {
      expect(sent.includes(shot.id)).toBe(first ? i < 4 : i === 4)
      expect(sent.includes(shot.action)).toBe(first ? i < 4 : i === 4)
    }
    expect(sent).toContain(brief.style)
    expect(sent).not.toContain('UNSELECTED_')
    expect(sent).not.toContain(brief.v1)
    expect(sent).not.toContain(brief.storyboard(1).shots[2].action)
  }
  for (const sent of p.wire)
    for (const denied of [
      poison,
      'DRAFT_ONLY_EXTRA',
      'UNSELECTED_ASSET_SKILL_RESOURCE',
      other.idea,
      other.v1,
      other.v2,
      other.feedback,
      ...Object.values(other.assets),
      ...other.facts.allowedAssetIds,
      other.storyboard(2).shots[2].action
    ])
      expect(sent).not.toContain(denied)
}

type P5Gate = NonNullable<ReturnType<Mounted['host']['collaboration']>>
type P5Submission = Parameters<typeof admitHumanTaskSubmission>[1]
type P5Reply = Awaited<ReturnType<Mounted['start']>>
type P5Run = {
  view: P5Gate
  art: P5Submission
  result: P5Reply
  requestId: string
  commands: Set<string>
  versions: Set<string>
  digests: string[]
}

it('P5 reuses a single published production graph twice through draft, restart, edit, rework, 3 typed designs, 4+1 boards and final human adoption', async () => {
  const graph = professionalAd(
    project({ generateDraft: true, review: true, human: true, image: true }),
    modelKey,
    featureKey
  )
  let p = p5Provider(twoBriefs[0])
  const options = {
    providers,
    scopedModel: sdk,
    respond: (raw: string, res: ServerResponse, index: number) => p.respond(raw, res, index)
  }
  let f = await mount(graph, options)
  for (const stage of assetStages) {
    const { body, ref } = pinnedAssetMethod(stage)
    expect(new FlowSkillStore(f.db).import(body).contentHash).toEqual(ref.contentHash)
  }
  const sourceGraph = await published(f, graph)
  expect(sourceGraph.version).toBe(1)
  const identity = { projectId, nodeId: shapeId(script) }
  connectGateway(f)
  let previous: P5Run | undefined
  for (const [i, brief] of twoBriefs.entries()) {
    p = p5Provider(brief, i === 0 ? 2 : 3)
    const requestId = 'creative-' + brief.tag
    const startIndex = f.observed.length
    const first = await f.start(requestId)
    expect(first.task.state).toBe('waiting')
    if (previous) {
      expect(first.task.taskId).not.toBe(previous.result.task.taskId)
      const count = f.observed.length
      const replay = await f.start(previous.requestId)
      expect(replay.historicalReplay).toBe(true)
      expect(replay.refs).toEqual(previous.result.refs)
      expect(f.observed).toHaveLength(count)
      expect(p.wire).toHaveLength(0)
    }
    const entered = await f.submit(
      {
        kind: 'json',
        data: {
          pitch: brief.idea,
          storyboardFacts: brief.facts,
          private: poison + 'x'.repeat(i ? 128 * 1024 : 100)
        }
      },
      requestId
    )
    expect(entered.task).toMatchObject({ state: 'waiting', taskId: first.task.taskId })
    const before = f.host.collaboration(identity)!
    const countBeforeRestart = p.wire.length
    const initial = f.observed.slice(startIndex)
    const drafts = initial.filter((o) => o.grant.command.targetNodeId === shapeId('draft-script'))
    expect(drafts).toHaveLength(1)
    expect(p.vendor).toHaveLength(0)
    expect(p.drafts).toHaveLength(1)
    const directory = f.closeForRestart()
    expect(f.db.open).toBe(false)
    f = await mount(graph, { ...options, resumeDirectory: directory })
    // The loopback service survives the host restart. No rewrite of credentials or model bindings.
    const imageRequests: string[] = []
    bindAdRenderer(f, (current, prompt) => {
      imageRequests.push(prompt)
      return saveBoard(current, prompt, brief.colors, 'offline-' + brief.tag + '-')
    })
    const view = f.host.collaboration(identity)!
    const gate = view.task.humanGate!
    expect(view.task.humanGate).toEqual(before.task.humanGate)
    expect(view.task.taskId).toBe(before.task.taskId)
    expect(p.wire).toHaveLength(countBeforeRestart)
    expect(gate.proposalRefs).toHaveLength(1)
    const proposal = gate.proposalRefs[0]
    const proposalRuns = initial.filter(
      (o) => o.grant.command.targetNodeId === shapeId('script-tool')
    )
    expect(proposalRuns).toHaveLength(1)
    expect(proposalRuns[0].receipt.outputRefs).toEqual([proposal])
    expect(f.assets.read(projectId, proposal.versionId).value).toEqual({
      kind: 'text',
      text: brief.v1
    })
    const approval = {
      ...identity,
      taskId: view.task.taskId,
      waitRevision: view.task.waitRevision,
      revision: view.revision,
      eventId: 'p5-' + brief.tag,
      action: 'submit' as const,
      decision: 'edit' as const,
      text: '采用人工改稿',
      gateId: gate.gateId,
      selectedOutputs: [proposal],
      editedOutput: { kind: 'text' as const, text: brief.v2 }
    }
    if (previous) {
      const old = previous.view.task.humanGate!
      expect(old.gateId).not.toEqual(gate.gateId)
      await expect(
        f.host.cooperate({ ...approval, eventId: 'stale-gate', gateId: old.gateId })
      ).rejects.toMatchObject({ code: 'RESUME_CONFLICT' })
      await expect(
        f.host.cooperate({ ...approval, eventId: 'stale-asset', selectedOutputs: old.proposalRefs })
      ).rejects.toMatchObject({ code: 'AGENT_OUTPUT_UNVERIFIED' })
      expect(f.host.collaboration(identity)!.revision).toBe(view.revision)
      expect(p.wire).toHaveLength(countBeforeRestart)
    }
    await f.host.cooperate(approval)
    await f.host.cooperate(approval)
    expect(p.vendor).toHaveLength(0)
    const waiting = await f.advance(entered.task)
    expect(waiting.task).toMatchObject({ state: 'waiting' })
    expect(p.vendor).toHaveLength(2)
    expect(p.reviews).toHaveLength(2)
    expect(p.generated.size).toBe(0)
    const calls = (id: string) =>
      f.observed.filter((o) => o.grant.command.targetNodeId === shapeId(id))
    const generated = calls(boardTool)
    expect(generated).toHaveLength(2)
    const accepted = generated[0].grant.inputs
      .flatMap((input) => input.versions)
      .find((v) => v.ref.sourceNodeId === identity.nodeId)!.ref
    expect(f.assets.read(projectId, accepted.versionId).value).toEqual({
      kind: 'text',
      text: brief.v2
    })
    expect(f.assets.read(projectId, proposal.versionId).value).toEqual({
      kind: 'text',
      text: brief.v1
    })
    for (const result of generated)
      expect(
        result.grant.inputs.flatMap((input) => input.versions.map((v) => v.ref))
      ).toContainEqual(accepted)
    expect(accepted.versionId).not.toBe(proposal.versionId)
    const rejectedBoard = generated[0].receipt.outputRefs[0]
    const approvedBoard = generated[1].receipt.outputRefs[0]
    expect(rejectedBoard.versionId).not.toBe(approvedBoard.versionId)
    expect(f.assets.read(projectId, rejectedBoard.versionId).value).toEqual({
      kind: 'json',
      data: brief.storyboard(1)
    })
    expect(f.assets.read(projectId, approvedBoard.versionId).value).toEqual({
      kind: 'json',
      data: brief.storyboard(2)
    })
    const card = f.card(shapeId(editor))
    const instance = HumanTaskInstanceSchema.parse(JSON.parse(String(card.meta.humanTask)))
    expect(instance.binding!.runId).toBe(first.task.taskId)
    const visible = readHumanTaskView(card.meta.humanTaskView, instance)
    expect(visible.map((e) => e.value)).toEqual([{ kind: 'json', data: brief.storyboard(2).shots }])
    const shots = (visible[0].value as { kind: 'json'; data: unknown[] }).data
    if (previous)
      expect(admitHumanTaskSubmission(card, previous.art)).toMatchObject({
        ok: false,
        code: 'HUMAN_TASK_REVISION_CONFLICT'
      })
    const art = admitHumanTaskSubmission(card, {
      binding: instance.binding!,
      expectedRevision: instance.revision,
      submissionId: 'art-' + brief.tag,
      value: {
        kind: 'json',
        data: {
          ...brief.assets,
          private: poison,
          panel1: {
            label: 'APPROVED_PANEL_1_' + brief.tag,
            style: brief.style,
            shots: shots.slice(0, 4)
          },
          panel2: {
            label: 'APPROVED_PANEL_2_' + brief.tag,
            style: brief.style,
            shots: shots.slice(4)
          }
        }
      }
    })
    if (!art.ok) throw Error(art.code)
    card.meta.humanTaskPending = JSON.stringify(art.pending)
    const originalLimits = useResourceQueue.getState().projectLimits
    const stop = useResourceQueue.subscribe(p.observeSlots)
    const stopGateway = window.api.gateway.onEvent(p.observeGateway)
    let result: P5Reply
    try {
      setProjectQueueLimit(projectId, p.projectLimit)
      result = await f.advance(waiting.task)
    } finally {
      stopGateway()
      stop()
      useResourceQueue.setState({ projectLimits: originalLimits })
    }
    expect(useResourceQueue.getState().tasks).toHaveLength(0)
    const adopted = new Set<string>()
    let firstAdoption: Parameters<typeof f.host.run>[0]|undefined
    let firstReturned:P5Reply|undefined
    for (let n = 0; n < 2; n++) {
      const state = f.coordinator.store.byTask(projectId, first.task.taskId)!
      expect(state).toMatchObject({ state: 'waiting', code: 'HUMAN_ADOPTION_REQUIRED' })
      const pending = state.children.filter((child) => child.adoptionPending)
      expect(pending).toHaveLength(1)
      expect(adopted.has(pending[0].nodeId)).toBe(false)
      adopted.add(pending[0].nodeId)
      expect(result.task.state).toBe('waiting')
      expect(result.refs).toHaveLength(0)
      expect(pending[0].outputs).toHaveLength(1)
      const image = f.assets.read(projectId, pending[0].outputs[0].versionId).value
      expect(image.kind).toBe('image')
      if(n===0){
        firstAdoption={projectId,nodeId:f.root,action:'continue',requestId:'history-transport',
          traceId:'history-trace',spanId:'history-span',eventId:'resume-'+result.task.waitRevision,
          expectedTaskId:result.task.taskId,expectedWaitRevision:result.task.waitRevision}
      }
      result = await f.advance(result.task)
      if(n===0)firstReturned=result
      const before=f.coordinator.store.byTask(projectId,first.task.taskId)
      const ledgerCount=()=>f.db.prepare('SELECT count(*) n FROM flow_commands').get()
      const count=ledgerCount()
      const replay=await f.host.run(firstAdoption)
      expect(replay).toEqual({...firstReturned,historicalReplay:true})
      expect(f.coordinator.store.byTask(projectId,first.task.taskId)).toEqual(before)
      expect(ledgerCount()).toEqual(count)
    }
    expect(adopted).toEqual(new Set([shapeId('art1'), shapeId('art2')]))
    expect(result.task).toMatchObject({ state: 'completed', taskId: first.task.taskId })
    const expected = [1, 2].map((n) => calls('art' + n)[0].receipt.outputRefs[0])
    expect(result.refs).toEqual(expected)
    expect(f.coordinator.store.byTask(projectId, first.task.taskId)!.outputs).toEqual(expected)
    const pinned = f.coordinator.store.byTask(projectId, first.task.taskId)!
    const approvedScript = pinned.children.find(
      (c) => c.nodeId === shapeId(script)
    )!.professionalDelivery
    const storyboardDelivery = pinned.children.find(
      (c) => c.nodeId === shapeId(director)
    )!.professionalDelivery
    expect(approvedScript).toMatchObject({
      evidenceId: approval.eventId,
      binding: {
        runId: first.task.taskId,
        definitionHash: sourceGraph.contentHash,
        subjects: [{ portId: 'out-text', ref: accepted }]
      }
    })
    expect(storyboardDelivery?.evidenceId).toBeTruthy()
    expect(storyboardDelivery?.binding).toMatchObject({
      runId: first.task.taskId,
      definitionHash: sourceGraph.contentHash,
      subjects: [{ portId: 'out-json', ref: approvedBoard }]
    })
    for (const stage of assetStages) {
      const carrier = calls(stage + '-tool')
      expect(carrier).toHaveLength(1)
      const child = pinned.children.find((c) => c.nodeId === shapeId(stage))!
      const contract = pinned.config.graph!.nodes.find(
        (n) => n.nodeId === child.nodeId
      )!.professional!
      expect(contract.method?.skills).toEqual([pinnedAssetMethod(stage).ref])
      expect(child.professionalDelivery?.binding).toMatchObject({
        projectId,
        stageNodeId: child.nodeId,
        definitionHash: sourceGraph.contentHash,
        contractHash: professionalContractHash(contract),
        runId: first.task.taskId,
        taskId: child.taskId,
        subjects: [{ portId: 'out-json', ref: carrier[0].receipt.outputRefs[0] }]
      })
      expect(carrier[0].grant.command.envelope?.methodInstructions).toBe(assetBriefs[stage][2])
      expect(calls(stage + '-caption')[0].grant.inputs[0].versions[0].ref).toEqual(
        carrier[0].receipt.outputRefs[0]
      )
      for (const n of [1, 2])
        expect(
          calls('prompt' + n)[0].grant.inputs.flatMap((v) => v.versions.map((k) => k.ref))
        ).toContainEqual(calls(stage + '-caption')[0].receipt.outputRefs[0])
    }
    expect(imageRequests).toHaveLength(2)
    for (const prompt of imageRequests)
      for (const caption of Object.values(p.captions)) expect(prompt).toContain(caption)
    validateP5Wire(p, brief, twoBriefs[1 - i])
    await verifyBoards(f, p, p.captions, brief.colors)
    const digests = result.refs.map((ref) => {
      const image = f.assets.read(projectId, ref.versionId).value
      if (image.kind !== 'image') throw Error('invalid final image')
      return image.contentSha256
    })
    // A host restart swaps the observer. Include *all* grants from both lifetimes;
    // the adopted script is a new human asset, not a renderer command's output.
    const allCommands = [...initial, ...f.observed]
    const commands = new Set(allCommands.map((o) => o.receipt.commandId))
    expect(commands.size).toBe(allCommands.length)
    const versions = new Set([
      accepted.versionId,
      ...allCommands.flatMap((o) => o.receipt.outputRefs.map((ref) => ref.versionId))
    ])
    for (const ref of [proposal, accepted, rejectedBoard, approvedBoard, ...result.refs])
      expect(versions.has(ref.versionId)).toBe(true)
    const artInputs = calls(editor).flatMap(({ grant }) =>
      grant.inputs.flatMap((input) => input.versions.map((v) => v.ref))
    )
    expect(artInputs).toContainEqual(approvedBoard)
    expect(artInputs).not.toContainEqual(rejectedBoard)
    if (previous) {
      expect(new Set([...previous.digests, ...digests]).size).toBe(4)
      for (const id of commands) expect(previous.commands.has(id)).toBe(false)
      for (const id of versions) expect(previous.versions.has(id)).toBe(false)
      for (const { grant } of allCommands)
        for (const version of grant.inputs.flatMap((input) => input.versions))
          expect(previous.versions.has(version.ref.versionId)).toBe(false)
      for (const [k, ref] of previous.result.refs.entries()) {
        const old = f.assets.read(projectId, ref.versionId).value
        if (old.kind !== 'image') throw Error('old final image disappeared')
        expect(
          createHash('sha256')
            .update(readFileSync(join(f.directory, old.mediaPath)))
            .digest('hex')
        ).toBe(previous.digests[k])
      }
    }
    const effectCount = [p.wire.length, f.observed.length, imageRequests.length]
    expect((await f.start(requestId)).refs).toEqual(expected)
    expect([p.wire.length, f.observed.length, imageRequests.length]).toEqual(effectCount)
    expect(graphCanvasVersion(f.db, f.file(), f.root)).toMatchObject({
      sourceGraph,
      diverged: false
    })
    expect(
      new FlowDefinitionStore(f.db, f.file).getGraph(projectId, graph.graphId, 1)?.contentHash
    ).toBe(sourceGraph.contentHash)
    previous = { view, art: art.pending, result, requestId, commands, versions, digests }
  }
}, 45000)
