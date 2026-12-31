import Database from 'better-sqlite3'
import { writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { CanvasNode, ProjectFile } from '../src/shared/types'
import type { AgentFlowAssetRef } from '../src/shared/agent-flow/node-contracts'
import type { FlowAgentCollaboration } from '../src/shared/agent-flow/desktop-tasks'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { FlowAgentDesktopHost } from '../src/main/agent-flow/desktop-host'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { FlowCollaborationStore } from '../src/main/agent-flow/collaboration-store'
import { FlowTaskStore, agentThread } from '../src/main/agent-flow/task-store'
import { projectSemanticRevision } from '../src/main/agent-flow/command-intent'
import { buildHostedEffectiveInputPlan } from '../src/main/agent-flow/host-effective-input-plan'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import { flowTargetPorts } from '../src/shared/agent-flow/video-adapter'
import { canonicalFlowJson } from '../src/shared/agent-flow/semantic-revision'

const A = 'p2-project-alpha'
const B = 'p2-project-beta'
const AGENT = 'shape:qa-expert'
const COORDINATOR = 'shape:qa-coordinator'
const TOOL = 'shape:qa-private-tool'
const SOURCE = 'shape:qa-ancestor'
const SIBLING = 'shape:qa-sibling'
const DRAFT = TOOL
const GOAL = '核对同一个镜头 🎬'
const ASK = '请核对这句，保留换行和符号。\n原样 "引号" 🧪'
const ALLOWED_A = '许可的乖巧水豚 🫧\n可见引号"和反斜杠\\'
const ALLOWED_B = '只属于 Beta 的字段 🐧'
const DRAFT_SLICE = '当前可发送工作稿片段🎬，只有这一段'
const OLD_DRAFT = 'P2_PRIVATE_OLD_DRAFT'
const HIDDEN_DRAFT = 'P2_PRIVATE_DRAFT_OUTSIDE_SLICE'
const ROOT_PRIVATE = 'P2_PRIVATE_ANCESTOR_FIELD'
const TOOL_ONLY = 'P2_PRIVATE_TOOL_SLOT'
const SIBLING_PRIVATE = 'P2_PRIVATE_SIBLING'
const OLD_PARENT = 'P2_PRIVATE_OLD_PARENT_HISTORY'
const SIBLING_HISTORY = 'P2_PRIVATE_UNSELECTED_HISTORY'
const OTHER_HISTORY = 'P2_PRIVATE_CROSS_PROJECT_HISTORY'
const NON_DISCUSSION = 'P2_PRIVATE_CURRENT_APPROVAL_TEXT'
const HISTORY_TEXT = '喜欢使用水平视线 🧭'
const HISTORY_REPLY = '镜头节奏已经复核 🧪'
const excluded = [
  OLD_DRAFT,
  HIDDEN_DRAFT,
  ROOT_PRIVATE,
  TOOL_ONLY,
  SIBLING_PRIVATE,
  OLD_PARENT,
  SIBLING_HISTORY,
  OTHER_HISTORY,
  NON_DISCUSSION
]
const dbs: Database.Database[] = []
const servers: Server[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  for (const db of dbs.splice(0)) db.close()
  vi.restoreAllMocks()
})

const modelEdge = {
  id: 'qa-model-edge',
  from: { nodeId: SOURCE, portId: 'out-json' },
  to: { nodeId: AGENT, portId: 'in-json' }
}
const toolEdge = {
  id: 'qa-tool-edge',
  from: { nodeId: SOURCE, portId: 'out-json' },
  to: { nodeId: TOOL, portId: 'in-value' }
}
const expertConfig = {
  schemaVersion: 1,
  role: 'specialist',
  interactionMode: 'collaborative',
  modelDefinitionId: 'qa-sse',
  skills: [],
  tools: [{ id: 'node.execute', version: '1' }],
  allowedNodeIds: [TOOL],
  maxSteps: 6,
  relations: []
}
const draftBody = HIDDEN_DRAFT + '；' + DRAFT_SLICE + '；' + HIDDEN_DRAFT
function hiddenSource(value: string, wanted: number) {
  const data = { approved: { title: value }, private: ROOT_PRIVATE, toolMaterial: TOOL_ONLY }
  const wrapped = { kind: 'json', data } as const
  data.private += 'z'.repeat(wanted - Buffer.byteLength(canonicalFlowJson(wrapped)))
  expect(Buffer.byteLength(canonicalFlowJson(wrapped))).toBe(wanted)
  return data
}

function shape(id: string, type: CanvasNode['type'], text = '', config: object = {}) {
  return {
    id,
    type: 'node-card',
    props: {
      nodeType: type,
      title: id,
      config: JSON.stringify(config),
      text,
      mediaId: '',
      mediaPath: '',
      mediaMime: '',
      w: 320,
      h: 240,
      exec: 'idle'
    },
    meta: {} as Record<string, unknown>
  }
}

function project(id: string, privateBytes: number) {
  const draft = shape(DRAFT, 'processor', '', { operation: 'pass' })
  draft.meta.nodeRun = { status: 'success', runId: 'p2-old-result', startedAt: 1, inputs: {} }
  draft.meta.nodeResult = JSON.stringify({ kind: 'text', text: OLD_DRAFT + '-' + id })
  const shapes = [
    shape(
      SOURCE,
      'json',
      JSON.stringify(hiddenSource(id === A ? ALLOWED_A : ALLOWED_B, privateBytes))
    ),
    shape(SIBLING, 'json', JSON.stringify({ title: SIBLING_PRIVATE + '-' + id })),
    draft,
    shape(AGENT, 'agent', GOAL, expertConfig),
    shape(COORDINATOR, 'agent', 'qa parent', {
      ...expertConfig,
      role: 'coordinator',
      allowedNodeIds: [AGENT]
    })
  ]
  const nodes = shapes.map((item): CanvasNode => {
    const node: CanvasNode = {
      id: item.id,
      type: item.props.nodeType,
      contractVersion: item.props.nodeType === 'text' ? 3 : 1,
      title: item.props.title,
      x: 0,
      y: 0,
      w: 320,
      h: 240,
      ports: [],
      params: { config: item.props.config },
      content: item.props.text ? { kind: 'text', text: item.props.text } : { kind: 'empty' },
      exec: { status: 'idle' },
      meta: { source: 'input', createdAt: 0 }
    }
    node.ports =
      node.type === 'json'
        ? [
            {
              id: 'out-json',
              name: '结构化',
              dir: 'out',
              type: 'json',
              cardinality: 'one',
              required: true
            }
          ]
        : flowTargetPorts(node)
    return node
  })
  const file: ProjectFile = {
    version: 1,
    meta: { id, name: 'P2 QA', createdAt: 0, updatedAt: 0, graphVersion: 1 },
    nodes,
    edges: [modelEdge, toolEdge],
    groups: [],
    tldrawSnapshot: { store: Object.fromEntries(shapes.map((item) => [item.id, item])) }
  }
  const setDraft = (text: string) => {
    draft.meta.nodeRun = { status: 'success', runId: 'p2-current-result', startedAt: 2, inputs: {} }
    draft.meta.nodeResult = JSON.stringify({ kind: 'text', text })
    file.meta.graphVersion++
  }
  return { file, setDraft }
}

type Capture = {
  raw: string
  byteCount: number
  body: Record<string, unknown>
  user: Record<string, unknown>
}
const wireEvidence: Array<{
  caseName?: string
  requests: Capture[]
  rewrites: Array<{ after: number; before: number }>
  errors: string[]
  fixture?: { privateBytes: number; requestBudgetBytes: number; scoped: boolean }
}> = []
afterAll(() => {
  const out = process.env.CANVAS_QA_P2_WIRE_EVIDENCE
  if (out)
    writeFileSync(
      out,
      JSON.stringify(
        {
          revision: process.env.CANVAS_QA_REVISION,
          capture: 'synthetic loopback only',
          wireEvidence
        },
        null,
        2
      ) + '\n'
    )
})
async function provider() {
  const received: Capture[] = []
  const rewrites: Array<{ after: number; before: number }> = []
  const errors: string[] = []
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions')
        throw new Error('unexpected endpoint')
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const bytes = Buffer.concat(chunks)
      const raw = bytes.toString('utf8')
      const body = JSON.parse(raw) as { messages: Array<{ role: string; content: string }> }
      const userRaw = body.messages.find((message) => message.role === 'user')?.content
      if (!userRaw) throw new Error('missing structured request')
      received.push({ raw, byteCount: bytes.length, body, user: JSON.parse(userRaw) })
      const chunk = (delta: object, finish_reason: string | null) =>
        'data: ' +
        JSON.stringify({
          id: 'discussion-' + received.length,
          object: 'chat.completion.chunk',
          created: 1,
          model: 'qa-sse',
          choices: [{ index: 0, delta, finish_reason }]
        }) +
        '\n\n'
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        chunk({ role: 'assistant', content: '模拟只读讨论回答 🎬' }, null) +
          chunk({}, 'stop') +
          'data: [DONE]\n\n'
      )
    } catch (error) {
      errors.push(String(error))
      res.writeHead(400).end()
    }
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const baseURL = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
  const lastHop: typeof fetch = async (input, init) => {
    expect(String(input)).toBe(baseURL + '/chat/completions')
    return fetch(input, { ...init, redirect: 'error' })
  }
  const transport = createScopedAgentFetchTransport(
    (guarded) =>
      createOpenAICompatible({
        name: 'qa-p2-loopback',
        baseURL,
        fetch: async (input, init) => {
          if (typeof init?.body !== 'string') throw new Error('SDK must use settled JSON')
          const after = JSON.stringify({
            ...JSON.parse(init.body),
            vendorFixture: '发送前添加中英文和 emoji🌱'.repeat(13)
          })
          rewrites.push({ before: Buffer.byteLength(init.body), after: Buffer.byteLength(after) })
          return guarded(input, { ...init, body: after })
        }
      }).chatModel('qa-sse'),
    lastHop
  )
  const evidence = {
    caseName: expect.getState().currentTestName,
    requests: received,
    rewrites,
    errors
  }
  wireEvidence.push(evidence)
  return { transport, received, rewrites, errors, evidence }
}

async function fixture(
  options: { privateBytes?: number; requestBudgetBytes?: number; scoped?: boolean } = {}
) {
  const { privateBytes = 10240, requestBudgetBytes = 32768, scoped = true } = options
  const sdk = await provider()
  wireEvidence.at(-1)!.fixture = { privateBytes, requestBudgetBytes, scoped }
  const db = new Database(':memory:')
  dbs.push(db)
  migrateDatabase(db)
  const projects = new Map([A, B].map((id) => [id, project(id, privateBytes)]))
  for (const id of [A, B])
    db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run(id, id)
  const read = (id: string) => projects.get(id)?.file ?? null
  const assets = new FlowAssetStore(db, read)
  const ledger = new FlowCommandLedger(db, read)
  const tasks = new FlowTaskStore(db)
  const history = new FlowCollaborationStore(db)
  const deliver = vi.fn(async () => {
    throw new Error('A discussion cannot execute a flow command')
  })
  const factory = vi.fn(
    async (snapshot: { projectId: string; taskId: string }) =>
      new AgentSdkModel(
        sdk.transport.model,
        snapshot.projectId,
        assets,
        { projectId: snapshot.projectId, taskId: snapshot.taskId, traceId: 'p2-loopback' },
        undefined,
        sdk.transport
      )
  )
  const host = new FlowAgentDesktopHost(
    db,
    read,
    { ledger, isActive: (id) => projects.has(id), deliver },
    factory
  )
  const pin = (id: string, nodeId: string, portId: string, tag: string) =>
    assets.submit({
      projectId: id,
      nodeId,
      portId,
      submissionId: tag,
      expectedGraphVersion: projects.get(id)!.file.meta.graphVersion,
      traceId: 'p2-trace',
      spanId: 'p2-span'
    })
  function seedProject(id: string) {
    const state = projects.get(id)!
    const source = pin(id, SOURCE, 'out-json', 'p2-source')
    const sibling = pin(id, SIBLING, 'out-json', 'p2-sibling')
    const oldDraft = pin(id, DRAFT, 'out-value', 'p2-old-draft')
    state.setDraft(draftBody)
    const currentDraft = pin(id, DRAFT, 'out-value', 'p2-current-draft')
    const definitionRevision = projectSemanticRevision(state.file)
    const taskId = 'p2-current-task'
    const runId = 'p2-current-run'
    const oldTaskId = 'p2-old-task'
    const oldRunId = 'p2-old-run'
    const scope = { projectId: id, runId, taskId, stageKey: AGENT, round: 2, definitionRevision }
    const selectors = [
      {
        sourceStageKey: SOURCE,
        sourcePortId: 'out-json',
        path: 'approved.title',
        as: 'text' as const,
        required: true,
        consumer: { kind: 'model' as const }
      },
      {
        sourceStageKey: SOURCE,
        sourcePortId: 'out-json',
        path: 'toolMaterial',
        as: 'text' as const,
        required: true,
        consumer: { kind: 'tool' as const, nodeId: TOOL, targetPortId: 'in-value' }
      }
    ]
    const { hosted } = buildHostedEffectiveInputPlan({
      mode: 'graph',
      scope,
      receiver: {
        kind: 'specialist',
        stageNodeId: AGENT,
        allowedToolNodeIds: [TOOL],
        ownedTools: [{ nodeId: TOOL, ownerNodeId: AGENT }],
        businessNodeIds: [SOURCE, SIBLING, AGENT]
      },
      canvasEdges: state.file.edges,
      admittedEdgeIds: [modelEdge.id, toolEdge.id],
      selectors,
      authorizedBindings: selectors.map((selector, ordinal) => ({
        ...selector,
        sourceNodeId: SOURCE,
        targetNodeId: ordinal === 0 ? AGENT : TOOL,
        targetPortId: ordinal === 0 ? 'in-json' : 'in-value',
        edgeId: ordinal === 0 ? modelEdge.id : toolEdge.id,
        deliveryId: 'p2-accepted-source',
        sourceRound: 1,
        ref: source.ref
      })),
      deliveries: [
        {
          projectId: id,
          runId,
          round: 1,
          sourceStageKey: SOURCE,
          sourceNodeId: SOURCE,
          sourcePortId: 'out-json',
          deliveryId: 'p2-accepted-source',
          ref: source.ref,
          value: source.value
        }
      ],
      slots: selectors.map(({ consumer }) => ({
        consumer,
        required: true,
        cardinality: 'one',
        kinds: ['text']
      })),
      budgetBytes: 4096
    })
    const config = {
      ...expertConfig,
      executionMode: 'graph',
      graph: {
        schemaVersion: 1,
        inputProtocol: scoped ? 'scoped-v2' : undefined,
        nodes: [{ nodeId: AGENT, kind: 'agent' }],
        edges: state.file.edges
      }
    }
    const staged = (run: string, task: string, state: string) =>
      db
        .prepare(
          'INSERT INTO flow_coordination_runs (project_id,node_id,task_id,body_json) VALUES (?,?,?,?)'
        )
        .run(
          id,
          COORDINATOR,
          run,
          JSON.stringify({
            projectId: id,
            nodeId: COORDINATOR,
            taskId: run,
            state,
            config,
            scopeRevision: definitionRevision,
            children: [{ nodeId: AGENT, taskId: task, state: 'waiting', round: 2 }]
          })
        )
    staged(oldRunId, oldTaskId, 'cancelled')
    staged(runId, taskId, 'running')
    db.prepare('INSERT INTO flow_coordination_scope VALUES (?,?,?)').run(id, AGENT, runId)
    const common = {
      runtimeVersion: 1,
      projectId: id,
      agentNodeId: AGENT,
      semanticRevision: definitionRevision,
      config: expertConfig,
      goal: GOAL,
      directInputs: [source.ref],
      targets: [
        {
          nodeId: TOOL,
          contractVersion: 1,
          inputs: [{ targetPortId: 'in-value', assets: [source.ref] }]
        }
      ],
      traceId: 'p2-trace',
      spanId: 'p2-span'
    }
    const old = tasks.create({ ...common, taskId: oldTaskId, coordinatorTaskId: oldRunId }, [])
    const oldThread = agentThread(old.snapshot)
    tasks.setState(oldThread, 'running')
    tasks.wait(oldThread, 'human')
    history.append(oldThread, {
      projectId: id,
      nodeId: AGENT,
      taskId: oldTaskId,
      waitRevision: 1,
      revision: 0,
      eventId: 'p2-old-owner-event',
      action: 'note',
      text: OLD_PARENT
    })
    tasks.setState(oldThread, 'cancelled')
    const current = tasks.create(
      {
        ...common,
        taskId,
        coordinatorTaskId: runId,
        parentTaskId: oldTaskId,
        ...(scoped
          ? { effectiveInputPlan: hosted, scopedRequestBudgetBytes: requestBudgetBytes }
          : {})
      },
      []
    )
    const thread = agentThread(current.snapshot)
    // Redeliver an already-committed command fact from a restored data root;
    // FlowAssetStore has fixed and verified both actual artifact versions above.
    db.prepare('INSERT INTO flow_command_tasks VALUES (?,?,?,?)').run(taskId, id, AGENT, 6)
    for (const [ordinal, ref] of [oldDraft.ref, currentDraft.ref].entries()) {
      const commandId = 'p2-restored-command-' + ordinal
      const receipt = {
        commandId,
        projectId: id,
        taskId,
        targetNodeId: TOOL,
        state: 'committed',
        runId: 'p2-finished-run-' + ordinal,
        inputs: [],
        outputRefs: [ref],
        ...(scoped ? { effectiveInputPlanHash: hosted.hash } : {})
      }
      db.prepare(
        'INSERT INTO flow_commands (project_id, command_id, signature, command_json, target_node_id, task_id, lease_id, owner_session, run_id, state, receipt_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'
      ).run(
        id,
        commandId,
        'qa-old-signature',
        '{}',
        TOOL,
        taskId,
        'qa-old-lease',
        'qa-old-session',
        receipt.runId,
        'committed',
        JSON.stringify(receipt),
        ordinal
      )
    }
    tasks.setState(thread, 'running')
    const gate = tasks.openHumanGate(thread, {
      purpose: 'adoption',
      candidates: [oldDraft.ref, currentDraft.ref],
      proposalRefs: [currentDraft.ref],
      allowed: ['approve', 'edit', 'reject']
    })
    const sameTask = { projectId: id, nodeId: AGENT, taskId, waitRevision: gate.waitRevision }
    history.append(
      thread,
      {
        ...sameTask,
        revision: 0,
        eventId: id === A ? 'p2-selected-event' : 'p2-other-project-event',
        action: 'discuss',
        text: id === A ? HISTORY_TEXT : OTHER_HISTORY
      },
      { reply: id === A ? HISTORY_REPLY : OTHER_HISTORY }
    )
    history.append(thread, {
      ...sameTask,
      revision: 1,
      eventId: 'p2-unselected-event',
      action: 'note',
      text: SIBLING_HISTORY
    })
    const identity = { projectId: id, nodeId: AGENT }
    const view = () => {
      const result = host.collaboration(identity)
      if (!result) throw new Error('fixture must be the current assigned specialist')
      return result
    }
    const input = (eventId: string): FlowAgentCollaboration => ({
      ...sameTask,
      revision: view().revision,
      eventId,
      action: 'discuss',
      text: ASK
    })
    return {
      view,
      input,
      currentDraft,
      oldDraft,
      sibling,
      source,
      identity,
      thread,
      gate,
      taskId,
      runId,
      oldTaskId,
      hosted
    }
  }
  const a = seedProject(A)
  const b = seedProject(B)
  const rows = () =>
    Object.fromEntries(
      [
        'flow_commands',
        'flow_command_tasks',
        'flow_asset_versions',
        'flow_asset_submissions',
        'flow_agent_responses',
        'flow_agent_tool_calls',
        'pi_tool_calls'
      ].map((key) => [key, db.prepare('SELECT * FROM ' + key).all()])
    )
  return { ...sdk, a, b, db, host, assets, factory, deliver, rows }
}

interface ChosenContext {
  protocol: 'scoped-v2'
  planHash: string
  definitionRevision: string
  round: number
  draft?: { ref: AgentFlowAssetRef; digest: string; slice?: { start: number; end: number } }
  eventIds?: string[]
}
function readyScope(tenant: Awaited<ReturnType<typeof fixture>>['a']) {
  const view = tenant.view()
  const ctx = view.discussionContext
  if (ctx?.state !== 'ready') throw new Error('expected a ready scoped discussion')
  return { ctx, view }
}
function selection(tenant: Awaited<ReturnType<typeof fixture>>['a']): ChosenContext {
  const { ctx } = readyScope(tenant)
  return {
    protocol: 'scoped-v2',
    planHash: ctx.planHash,
    definitionRevision: ctx.definitionRevision,
    round: ctx.round
  }
}
function exactBase(allowed: string) {
  return {
    goal: GOAL,
    message: ASK,
    inputs: [
      {
        sourceStageKey: SOURCE,
        sourcePortId: 'out-json',
        path: 'approved.title',
        value: { kind: 'text', text: allowed }
      }
    ]
  }
}
function independentBoundary(capture: Capture) {
  expect(capture.body).not.toHaveProperty('tools')
  expect(capture.body).not.toHaveProperty('tool_choice')
  for (const secret of [...excluded, 'p2-current-run', 'p2-current-task', 'p2-trace'])
    expect(capture.raw).not.toContain(secret)
}

describe('P2 independent scoped discussions: real host, SDK, SQLite and loopback HTTP', () => {
  it('default uses only current authorized model fields; two concurrent projects submit different exact payloads', async () => {
    const f = await fixture()
    const before = f.rows()
    const [a, b] = await Promise.all([
      f.host.cooperate(f.a.input('p2-default-a')),
      f.host.cooperate(f.b.input('p2-default-b'))
    ])
    expect(f.received).toHaveLength(2)
    expect(f.errors).toEqual([])
    expect(f.received.map(({ user }) => user)).toEqual(
      expect.arrayContaining([exactBase(ALLOWED_A), exactBase(ALLOWED_B)])
    )
    for (const wire of f.received) {
      independentBoundary(wire)
      expect(wire.user).not.toHaveProperty('workingDraft')
      expect(wire.user).not.toHaveProperty('selectedDiscussion')
      expect(wire.raw.includes(ALLOWED_A.split('\n')[0]) && wire.raw.includes(ALLOWED_B)).toBe(
        false
      )
    }
    for (const view of [a, b]) {
      expect(view.task.state).toBe('waiting')
      expect(view.task.humanDecisionPending).toBeUndefined()
      expect(view.messages.at(-1)?.reply).toContain('模拟只读讨论回答')
    }
    expect(f.rows()).toEqual(before)
    expect(f.deliver).not.toHaveBeenCalled()
  })

  it('discloses only the explicit exact candidate slice and the explicit current-task event, never the whole set', async () => {
    const f = await fixture()
    const { ctx } = readyScope(f.a)
    expect(ctx.draft?.ref).toEqual(f.a.currentDraft.ref)
    expect(ctx.events.map((event) => event.eventId)).toContain('p2-selected-event')
    expect(ctx.events.map((event) => event.eventId)).not.toContain('p2-old-owner-event')
    expect(ctx.events.map((event) => event.eventId)).not.toContain('p2-human-submit-event')
    const start = draftBody.indexOf(DRAFT_SLICE)
    const chosen = {
      ...selection(f.a),
      draft: {
        ref: ctx.draft!.ref,
        digest: ctx.draft!.digest,
        slice: { start, end: start + DRAFT_SLICE.length }
      },
      eventIds: ['p2-selected-event']
    }
    const request = { ...f.a.input('p2-choose-one'), discussionSelection: chosen }
    const before = f.rows()
    const view = await f.host.cooperate(request)
    expect(f.received).toHaveLength(1)
    expect(f.received[0].user).toEqual({
      ...exactBase(ALLOWED_A),
      workingDraft: DRAFT_SLICE,
      selectedDiscussion: [{ kind: 'discuss', text: HISTORY_TEXT, reply: HISTORY_REPLY }]
    })
    independentBoundary(f.received[0])
    for (const internal of [
      ctx.draft!.digest,
      ctx.planHash,
      ctx.definitionRevision,
      ctx.draft!.ref.assetId,
      ctx.draft!.ref.versionId,
      'p2-selected-event',
      'p2-old-owner-event'
    ])
      expect(f.received[0].raw).not.toContain(internal)
    expect(view.task.humanGate?.gateId).toBe(f.a.gate.gateId)
    expect(await f.host.cooperate(request)).toEqual(view)
    await expect(
      f.host.cooperate({
        ...request,
        discussionSelection: { ...chosen, eventIds: [] }
      })
    ).rejects.toMatchObject({ code: 'COLLABORATION_INTENT_CONFLICT' })
    expect(f.received).toHaveLength(1)
    expect(f.rows()).toEqual(before)
    expect(f.deliver).not.toHaveBeenCalled()
  })

  it('10KiB to 1MiB unselected source fields do not change final business payload, UTF-8 bytes, or serialized wire', async () => {
    const little = await fixture({ privateBytes: 10240 })
    const large = await fixture({ privateBytes: 1024 * 1024 })
    await little.host.cooperate(little.a.input('p2-equivalence'))
    await large.host.cooperate(large.a.input('p2-equivalence'))
    expect(little.received).toHaveLength(1)
    expect(large.received).toHaveLength(1)
    const [a, b] = [little.received[0], large.received[0]]
    expect(a.user).toEqual(exactBase(ALLOWED_A))
    expect(b.user).toEqual(a.user)
    expect(b.byteCount).toBe(a.byteCount)
    expect(b.raw).toBe(a.raw)
    expect(b.byteCount).toBeLessThan(8192)
    independentBoundary(a)
    independentBoundary(b)
  })

  it('rejects stale plan, foreign run/project, wrong revision, foreign history and stale/foreign candidate before starting any model', async () => {
    const f = await fixture()
    const { ctx } = readyScope(f.a)
    const before = f.rows()
    const chosen = selection(f.a)
    const rejected = expect.objectContaining({ code: 'FLOW_DISCUSSION_SELECTION_STALE' })
    for (const [ordinal, invalid] of [
      { ...chosen, planHash: 'sha256:' + 'f'.repeat(64) },
      { ...chosen, round: chosen.round - 1 },
      { ...chosen, definitionRevision: 'sha256:' + 'b'.repeat(64) },
      selection(f.b),
      { ...chosen, eventIds: ['p2-other-project-event'] },
      { ...chosen, eventIds: ['p2-old-owner-event'] },
      { ...chosen, eventIds: ['p2-human-submit-event'] },
      { ...chosen, draft: { ref: f.a.oldDraft.ref, digest: ctx.draft!.digest } },
      { ...chosen, draft: { ref: f.b.currentDraft.ref, digest: ctx.draft!.digest } },
      { ...chosen, draft: { ref: f.a.sibling.ref, digest: ctx.draft!.digest } }
    ].entries()) {
      await expect(
        f.host.cooperate({ ...f.a.input('p2-stale-' + ordinal), discussionSelection: invalid })
      ).rejects.toThrow(rejected)
    }
    const old = { ...f.a.input('p2-old-thread'), taskId: f.a.oldTaskId, revision: 1 }
    await expect(f.host.cooperate(old)).rejects.toMatchObject({ code: 'RESUME_CONFLICT' })
    const stale = { ...f.a.input('p2-invalid-wait'), waitRevision: f.a.gate.waitRevision + 1 }
    await expect(f.host.cooperate(stale)).rejects.toMatchObject({ code: 'RESUME_CONFLICT' })
    expect(f.factory).not.toHaveBeenCalled()
    expect(f.rewrites).toHaveLength(0)
    expect(f.received).toHaveLength(0)
    expect(f.rows()).toEqual(before)
  })

  it('rejects UTF-16 surrogate splitting, stops approval-shaped discussion, and keeps the recorded wait intact', async () => {
    const f = await fixture()
    const { ctx } = readyScope(f.a)
    const emoji = draftBody.indexOf('🎬')
    const request = f.a.input('p2-surrogate')
    const before = f.rows()
    await expect(
      f.host.cooperate({
        ...request,
        discussionSelection: {
          ...selection(f.a),
          draft: {
            ref: ctx.draft!.ref,
            digest: ctx.draft!.digest,
            slice: { start: emoji + 1, end: emoji + 2 }
          }
        }
      })
    ).rejects.toMatchObject({ code: 'FLOW_DISCUSSION_SLICE_INVALID' })
    await expect(
      f.host.cooperate({
        ...request,
        eventId: 'p2-cannot-approve',
        gateId: f.a.gate.gateId,
        decision: 'approve'
      })
    ).rejects.toThrow()
    expect(f.received).toHaveLength(0)
    expect(f.factory).not.toHaveBeenCalled()
    expect(f.rows()).toEqual(before)
    expect(f.a.view().task.humanGate?.gateId).toBe(f.a.gate.gateId)
    expect(f.a.view().task.humanDecisionPending).toBeUndefined()
  })

  it('measures the actual rewritten request at N−1/N/N+1 with multibyte payload, and never sends the denied request', async () => {
    const seed = await fixture()
    await seed.host.cooperate(seed.a.input('p2-wire-size'))
    const first = seed.received[0]
    const N = first.byteCount
    expect(first.raw).toContain('🧪')
    expect(N).toBeGreaterThan(first.raw.length)
    expect(seed.rewrites[0]).toEqual({ before: expect.any(Number), after: N })
    expect(seed.rewrites[0].before).toBeLessThan(N - 1)
    for (const [offset, expectedRequests] of [
      [-1, 0],
      [0, 1],
      [1, 1]
    ] as const) {
      const trial = await fixture({ requestBudgetBytes: N + offset })
      const before = trial.rows()
      const run = trial.host.cooperate(trial.a.input('p2-wire-size'))
      if (expectedRequests === 0) {
        await expect(run).rejects.toMatchObject({ code: 'AGENT_CONTEXT_TOO_LARGE' })
        expect(trial.a.view().revision).toBe(2)
      } else {
        await run
        expect(trial.received[0].raw).toBe(first.raw)
      }
      expect(trial.rewrites).toHaveLength(1)
      expect(trial.rewrites[0].after).toBe(N)
      expect(trial.received).toHaveLength(expectedRequests)
      expect(trial.rows()).toEqual(before)
    }
  })

  it('leaves old unscoped collaboration working with its previous current-task history and draft behavior', async () => {
    const f = await fixture({ scoped: false })
    expect(f.a.view().discussionContext).toBeUndefined()
    const before = f.rows()
    await f.host.cooperate(f.a.input('p2-legacy'))
    expect(f.received).toHaveLength(1)
    expect(f.received[0].user).toMatchObject({
      goal: GOAL,
      message: ASK,
      workingDraft: draftBody,
      history: [{ text: HISTORY_TEXT, reply: HISTORY_REPLY }, { text: SIBLING_HISTORY }]
    })
    expect(f.received[0].body).not.toHaveProperty('tools')
    expect(f.received[0].raw).not.toContain(OLD_PARENT)
    expect(f.rows()).toEqual(before)
    expect(f.deliver).not.toHaveBeenCalled()
  })
})
