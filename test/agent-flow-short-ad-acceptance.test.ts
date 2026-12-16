// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { FlowDefinitionStore } from '../src/main/agent-flow/definition-store'
import { FlowBuilderHost } from '../src/main/agent-flow/builder-host'
import { graphCanvasVersion } from '../src/main/agent-flow/graph-canvas-version'
import { FlowGraphSchema } from '../src/shared/agent-flow/flow-graph'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { startChat } from '../src/main/gateway/chat'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { BUILTIN_FLOW_SKILLS } from '../src/main/agent-flow/skill-store'
import { canonicalFlowJson } from '../src/shared/agent-flow/semantic-revision'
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
  writer
} from './helpers/agent-flow-minimum-input-fixture'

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
      imageGenerate: async ({ prompt }: { prompt: string }) => saveBoard(f, prompt),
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
function saveBoard(f: Mounted, prompt: string) {
  const board = prompt.match(/APPROVED_PANEL_([12])/)?.[1]
  if (!board) throw Error('missing panel marker')
  const ids = Array.from(prompt.matchAll(/shot-(\d+)/g), (m) => Number(m[1]))
  if (ids.length === 0 || ids.length > 4 || ids.some((i) => !colors[i - 1]))
    throw Error('invalid 2x2 storyboard')
  const canvas = createCanvas(3840, 2160)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#000000'
  ctx.fillRect(0, 0, 3840, 2160)
  ids.forEach((id, i) => {
    ctx.fillStyle = colors[id - 1]
    ctx.fillRect((i % 2) * 1920, Math.floor(i / 2) * 1080, 1920, 1080)
  })
  const bytes = canvas.toBuffer('image/png')
  const id = 'offline-board-' + board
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

async function verifyBoards(f: Mounted, p: ReturnType<typeof fixtureProvider>) {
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
    for (const item of Object.values(assets)) expect(sent).toContain(item)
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
      const color = colors[4 * (i - 1) + cell] ?? '#000000'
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
