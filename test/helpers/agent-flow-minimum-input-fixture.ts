import { afterEach, beforeAll, expect, vi } from 'vitest'
import Database from 'better-sqlite3'
import { createServer, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { webcrypto } from 'node:crypto'
import { transferableAbortController } from 'node:util'
import type { Editor, TLShapeId } from 'tldraw'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { ProjectFile, ProviderSummary } from '../../src/shared/types'
import type { FlowAssetValue } from '../../src/shared/agent-flow/assets'
import type { FlowPiSkillTaskPin } from '../../src/shared/agent-flow/flow-pi-skill'
import type { FlowCommandGrant, FlowCommandReceipt } from '../../src/shared/agent-flow/commands'
import type { FlowAgentReply } from '../../src/shared/agent-flow/desktop-tasks'
import { FlowGraphSchema, validateFlowGraph } from '../../src/shared/agent-flow/flow-graph'
import { compileFlowGraph } from '../../src/shared/agent-flow/flow-graph-compiler'
import { admitHumanTaskSubmission } from '../../src/shared/agent-flow/human-task-submission'
import { FlowAssetStore } from '../../src/main/agent-flow/asset-store'
import { FlowCommandLedger } from '../../src/main/agent-flow/command-ledger'
import { FlowReviewHost } from '../../src/main/agent-flow/review-host'
import { FlowCoordinatorHost } from '../../src/main/agent-flow/coordinator-host'
import { FlowAgentDesktopHost } from '../../src/main/agent-flow/desktop-host'
import { AgentSdkModel } from '../../src/main/agent-flow/runtime-model'
import { migrateDatabase } from '../../src/main/store/db-migrations'
import { canonicalFlowJson,semanticProjectPayload } from '../../src/shared/agent-flow/semantic-revision'
import { deriveGraph } from '@renderer/canvas/graph'
import type { NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { runPreparedFlowNodeCommand,publishFlowAgent } from '@renderer/engine/flow-command-bridge'
import type { AgentPublication } from '../../src/shared/agent-flow/coordination'
import { readNodeRunRecord } from '@renderer/engine/runRecord'
import { useAppStore } from '@renderer/stores/app'
import { useEditorStore } from '@renderer/stores/editor'
import { ensureCanvasSaved } from '@renderer/canvas/flow-asset-actions'
import { registerAllNodeTypes } from './registerNodes'

/**
 * Independent business acceptance: real SQLite, host, command ledger, actual renderer
 * command bridge and executors, and SDK over loopback HTTP. The Editor backing store
 * and window.api native delivery are fixtures; no GUI/browser, paid provider or real data.
 */
vi.mock('@renderer/canvas/flow-asset-actions', async (original) => ({
  ...(await original<typeof import('@renderer/canvas/flow-asset-actions')>()),
  ensureCanvasSaved: vi.fn()
}))
beforeAll(() => registerAllNodeTypes())
const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  useEditorStore.getState().setEditor(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// Opt in only when a jsdom suite dispatches real Node fetch requests. Undici needs
// Node's own AbortSignal brand. The fixture cleanup restores both globals.
export function useNodeFetchAbortSignals(): void {
  const native = transferableAbortController()
  vi.stubGlobal('AbortController', native.constructor)
  vi.stubGlobal('AbortSignal', native.signal.constructor)
}

const projectId = 'qa-minimal-context'
const allowed = 'AUTHORIZED_鲜明场景_🧪_A"B\n下一行'
const hidden = 'EXCLUDED_SYNTHETIC_RAW_BODY_' + '噪'.repeat(1024)
const sourceBody = { kind: 'json', data: { evidence: allowed, private: hidden } } as const
const writer = 'qa-writer'
const agent = 'qa-expert'
const internal = 'qa-internal'
const sink = 'qa-sink'
const shapeId = (nodeId: string) => ('shape:' + nodeId) as TLShapeId
const envelope = <D>(data: D) => ({ ok: true as const, data })
type SelectorBinding = {
  sourceStageKey: string
  sourcePortId: string
  path: string
  consumer: { kind: 'model' } | { kind: 'tool'; nodeId: string; targetPortId: string }
  required: boolean
  as: 'text'
}
const field = (
  sourceStageKey: string,
  sourcePortId: string,
  path: string,
  consumer: SelectorBinding['consumer']
): SelectorBinding => ({
  sourceStageKey,
  sourcePortId,
  path,
  consumer,
  required: true,
  as: 'text'
})
const tool = (nodeId: string): SelectorBinding['consumer'] => ({
  kind: 'tool',
  nodeId,
  targetPortId: 'in-value'
})
const manifest = (selectors: SelectorBinding[]) => ({
  selectors,
  budgetBytes: 2048,
  requestBudgetBytes: 32768
})
const edge = (from: string, port: string, to: string, targetPort: string) => ({
  kind: 'data',
  from: { nodeId: from, portId: port },
  to: { nodeId: to, portId: targetPort }
})
const node = (id: string, kind: string, body: object = {}) => ({
  nodeId: id,
  title: id,
  kind,
  goal: 'Use only the authorized field for ' + id,
  completion: 'Write only what was granted',
  participation: kind === 'human-task' ? 'human' : 'autonomous',
  ...body
})
function scopedGraph(
  options: { missingToolEdge?: boolean; wrongOwner?: boolean; fieldName?: string } = {}
) {
  const pick = options.fieldName ?? 'evidence'
  return {
    schemaVersion: 1,
    inputProtocol: 'scoped-v2',
    graphId: 'qa-min-input',
    name: 'Scoped workflow',
    goal: 'Synthetic minimum input validation',
    entry: writer,
    exits: [sink],
    nodes: [
      node(writer, 'human-task', { humanOutputType: 'json', scopedInputs: manifest([]) }),
      node(agent, 'agent', {
        modelDefinitionId: 'fixture-local',
        allowedNodeIds: [internal],
        scopedInputs: manifest([
          field(writer, 'out-json', pick, { kind: 'model' }),
          field(writer, 'out-json', pick, tool(internal))
        ])
      }),
      node(internal, 'capability', {
        capability: 'text-pass@1',
        toolOf: options.wrongOwner ? sink : agent
      }),
      node(sink, 'capability', {
        capability: 'text-pass@1',
        scopedInputs: manifest([field(agent, 'out-text', 'text', tool(sink))])
      })
    ],
    edges: [
      edge(writer, 'out-json', agent, 'in-json'),
      ...(!options.missingToolEdge ? [edge(writer, 'out-json', internal, 'in-value')] : []),
      edge(agent, 'out-text', sink, 'in-value')
    ]
  }
}
function legacyGraph(options: { selector?: string; replacement?: boolean } = {}) {
  const selectors = options.selector
    ? [{ sourceStageKey: writer, path: options.selector, required: true }]
    : undefined
  return {
    schemaVersion: 1,
    graphId: 'qa-legacy-input',
    name: 'Legacy v1 workflow',
    goal: 'Compatibility synthetic',
    entry: writer,
    exits: [sink],
    nodes: [
      node(writer, 'human-task', { humanOutputType: 'json' }),
      node(sink, 'capability', {
        capability: 'text-pass@1',
        ...(selectors
          ? {
              inputs: {
                selectors,
                budgetBytes: 1024,
                ...(options.replacement ? { overflow: 'ask-human' } : {})
              }
            }
          : {})
      })
    ],
    edges: [edge(writer, 'out-json', sink, 'in-value')]
  }
}

type Frame = { raw: string; payload: Record<string, unknown>; userRaw: string }
export function sendTool(response: ServerResponse, name: string, args: object, index: number) {
  const frame = (delta: object, finish_reason: string | null) =>
    'data: ' +
    JSON.stringify({
      id: 'fixture-' + index,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture',
      choices: [{ index: 0, delta, finish_reason }]
    }) +
    '\n\n'
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  response.end(
    frame(
      {
        tool_calls: [
          {
            index: 0,
            id: 'tool-' + index,
            type: 'function',
            function: { name, arguments: JSON.stringify(args) }
          }
        ]
      },
      null
    ) +
      frame({}, 'tool_calls') +
      'data: [DONE]\n\n'
  )
}
type ReviewScript = Array<{
  passed: boolean
  feedback: string
  issues?: Array<{ subjectIndex: number; feedback: string }>
}>
type Responder = (body: string, response: ServerResponse, index: number) => Promise<void> | void
async function localModel(options: {
  target: string
  reviews?: ReviewScript
  respond?: Responder
}) {
  let requestCount = 0
  let reviewIndex = 0
  const requests: Frame[] = []
  const server = createServer(async (req, res) => {
    try {
      const ordinal = ++requestCount
      if (
        req.method !== 'POST' ||
        req.url !== '/v1/chat/completions' ||
        ordinal > (options.respond ? 120 : 12)
      )
        throw new Error('Synthetic test provider received an unexpected request')
      const buffers: Buffer[] = []
      let bytes = 0
      for await (const chunk of req) {
        const data = Buffer.from(chunk)
        bytes += data.length
        if (bytes > 512 * 1024) throw new Error('Synthetic capture budget exceeded')
        buffers.push(data)
      }
      const raw = Buffer.concat(buffers).toString('utf8')
      if (options.respond) return await options.respond(raw, res, ordinal)
      const decoded = JSON.parse(raw) as { messages: Array<{ role: string; content: string }> }
      const userRaw = decoded.messages.find((msg) => msg.role === 'user')?.content
      if (!userRaw) throw new Error('Missing fixture decision prompt')
      if (
        options.reviews &&
        (decoded as { tools?: Array<{ function?: { name?: string } }> }).tools?.some(
          (tool) => tool.function?.name === 'review_assets'
        )
      ) {
        const decision = options.reviews[reviewIndex++]
        if (!decision) throw new Error('Unexpected extra review')
        requests.push({ raw, userRaw, payload: { review: true } })
        sendTool(res, 'review_assets', { issues: [], ...decision }, requests.length)
        return
      }
      const payload = JSON.parse(userRaw)
      requests.push({ raw, userRaw, payload })
      const receipt = (payload.receipts as FlowCommandReceipt[] | undefined)?.at(-1)
      if (receipt) sendTool(res, 'finish_task', { outputs: receipt.outputRefs }, requests.length)
      else sendTool(res, 'execute_node', { targetNodeId: options.target }, requests.length)
    } catch {
      res.writeHead(400)
      res.end('{}')
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(
    () =>
      new Promise<void>((done) => {
        server.closeAllConnections()
        server.close(() => done())
      })
  )
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No isolated loopback address')
  return { requests, url: 'http://127.0.0.1:' + address.port + '/v1' }
}
type MakeScopedModel = (
  url: string,
  assets: FlowAssetStore,
  taskId: string,
  dispatch?: { pin: FlowPiSkillTaskPin; assertCurrent?: () => void }
) => Promise<AgentSdkModel> | AgentSdkModel

async function mount(
  raw: unknown,
  opts: {
    target?: string
    scopedModel?: MakeScopedModel
    reviews?: ReviewScript
    respond?: Responder
    providers?: ProviderSummary[]
    resumeDirectory?: string
    /** Test-only controlled race immediately before production revision projection. */
    beforeRevisionProjection?: (shape:NodeCardShape,grant:AgentPublication)=>void
    /** D0: construct through the real renderer+host, then run the very same persisted project/SQLite. */
    buildPersistedProject?: (db:Database.Database,directory:string) => Promise<ProjectFile>
  } = {}
) {
  const graph = FlowGraphSchema.parse(raw)
  const validation = validateFlowGraph(graph)
  expect(validation.ok, validation.ok ? undefined : JSON.stringify(validation.errors)).toBe(true)
  const compiled = compileFlowGraph(graph)
  expect(compiled.runnable).toBe(true)
  vi.stubGlobal('crypto', webcrypto)
  const directory = opts.resumeDirectory ?? mkdtempSync(join(tmpdir(), 'af-scope-qa-'))
  if (
    dirname(resolve(directory)) !== resolve(tmpdir()) ||
    !basename(directory).startsWith('af-scope-qa-')
  )
    throw new Error('Invalid isolated fixture path')
  const db = new Database(join(directory, 'scoped-inputs.sqlite'))
  cleanup.push(() => {
    if (db.open) db.close()
    if (!opts.resumeDirectory) rmSync(directory, { force: true, recursive: true })
  })
  db.pragma('foreign_keys=ON')
  migrateDatabase(db)
  if(opts.buildPersistedProject && opts.resumeDirectory) throw Error('Cannot combine new build with replay')
  const savedCards=join(directory,'qa-saved-card-state.json')
  const loaded=opts.resumeDirectory?JSON.parse(readFileSync(savedCards,'utf8')) as {
    version:number;cards:NodeCardShape[];materializedFile?:ProjectFile
  }:undefined
  // A D0 materialized canvas has true tldraw arrow/binding IDs and shape order. Rehydrate
  // those exact persisted records; recompiling would assign synthetic QA arrow IDs and
  // change its scope revision. Compiled-only fixtures keep their earlier reopen path.
  const built=loaded?.materializedFile ?? await opts.buildPersistedProject?.(db,directory)
  if(built && built.meta.id!==projectId) throw Error('Unexpected isolated project identity')
  if (!opts.resumeDirectory && !built)
    db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run(
      projectId,
      'Independent scope fixture'
    )
  const cards = new Map<TLShapeId, NodeCardShape>()
  const arrows = new Map<
    string,
    { id: string; type: 'arrow'; index: string; meta: { fromPort: string; toPort: string } }
  >()
  const bindings = new Map<string, Array<{ props: { terminal: 'start' | 'end' }; toId: string }>>()
  if (!built) for (const n of compiled.nodes) {
    cards.set(n.id as TLShapeId, {
      id: n.id as TLShapeId,
      type: 'node-card',
      typeName: 'shape',
      parentId: 'page:qa' as NodeCardShape['parentId'],
      opacity: 1,
      x: n.x,
      y: n.y,
      rotation: 0,
      index: 'a1' as never,
      isLocked: false,
      props: {
        nodeType: n.type,
        title: n.title,
        config: n.config,
        text: n.text,
        mediaId: '',
        mediaPath: '',
        mediaMime: '',
        exec: 'idle',
        w: 340,
        h: 260
      },
      meta: {}
    })
  }
  if (!built) for (const [i, connection] of compiled.edges.entries()) {
    const id = 'shape:qa-edge-' + i
    arrows.set(id, {
      id,
      type: 'arrow',
      index: 'a2',
      meta: { fromPort: connection.from.portId, toPort: connection.to.portId }
    })
    bindings.set(id, [
      { props: { terminal: 'start' }, toId: connection.from.nodeId },
      { props: { terminal: 'end' }, toId: connection.to.nodeId }
    ])
  }
  // Never synthesize a second graph on this path; hydrate actual tldraw records, including
  // the real edge identifiers, exact port bindings, layout and builder metadata.
  const rest:Record<string,unknown>={}
  if (built) {
    const snapshot=built.tldrawSnapshot as {store:Record<string,Record<string,unknown>>}
    for(const [id,raw] of Object.entries(snapshot.store)){
      const row=structuredClone(raw)
      if(row.typeName==='shape' && row.type==='node-card')cards.set(id as TLShapeId,row as unknown as NodeCardShape)
      else if(row.typeName==='shape' && row.type==='arrow')arrows.set(id,row as unknown as NonNullable<ReturnType<typeof arrows.get>>)
      else {
        rest[id]=row
        if(row.typeName==='binding' && row.type==='arrow'){
          const arrow=String(row.fromId), entries=bindings.get(arrow)??[]
          entries.push(row as unknown as (typeof entries)[number]); bindings.set(arrow,entries)
        }
      }
    }
    expect([...cards.keys()].sort()).toEqual(compiled.nodes.map(n=>n.id).sort())
    expect(arrows.size).toBe(built.edges.length)
    expect([...bindings.values()].every(pair=>pair.length===2)).toBe(true)
  }
  const card = (id: string) => cards.get(id as TLShapeId)!
  const editor = {
    getCurrentPageShapes: () => [...cards.values(), ...arrows.values()],
    getShape: (id: string) => cards.get(id as TLShapeId) ?? arrows.get(id),
    getBindingsFromShape: (id: string) => bindings.get(id) ?? [],
    updateShape: (patch: { id: string; props?: object; meta?: object }) => {
      const current = card(patch.id)
      if (!current) return
      if (patch.props) Object.assign(current.props, patch.props)
      if (patch.meta) Object.assign(current.meta, patch.meta)
    },
    markHistoryStoppingPoint: () => {},
    store: {
      getStoreSnapshot: () => ({
        store: { ...rest, ...Object.fromEntries([...cards.entries(), ...arrows.entries()]) }
      })
    }
  } as unknown as Editor
  const meta = {
    id: projectId,
    name: built?.meta.name ?? 'Independent scope fixture',
    graphVersion: built?.meta.graphVersion ?? 1,
    createdAt: 0,
    updatedAt: 0
  }
  // Simulate a runtime restart: close SQLite, discard all host/editor objects, and
  // load persisted state. Keep the original exact ordered identity assertion as well
  // as the independently checked set and graph integrity.
  if(loaded){
    expect(new Set(loaded.cards.map(({id})=>id)).size).toBe(loaded.cards.length)
    expect(loaded.cards.map(({ id }) => id)).toEqual([...cards.keys()])
    expect(loaded.cards.map(({id})=>id).sort()).toEqual(compiled.nodes.map(n=>n.id).sort())
    if(loaded.materializedFile)expect(loaded.materializedFile.meta.graphVersion).toBe(loaded.version)
    meta.graphVersion=loaded.version
    for(const entry of loaded.cards)cards.set(entry.id,entry)
  }
  const closeForRestart = () => {
    writeFileSync(
      savedCards,
      JSON.stringify({version:meta.graphVersion,cards:[...cards.values()],...(built?{materializedFile:file()}: {})})
    )
    db.close()
    useEditorStore.getState().setEditor(null)
    return directory
  }
  const file = (): ProjectFile => ({
    version: 1,
    meta,
    ...deriveGraph(editor),
    tldrawSnapshot: editor.store.getStoreSnapshot('document')
  })
  if(loaded?.materializedFile){
    expect(file().tldrawSnapshot).toEqual(loaded.materializedFile.tldrawSnapshot)
    // deriveCanvasNode creates a new *projection* meta.createdAt on every call (Date.now),
    // not a persisted card property or semantic input. Verify that documented volatile
    // field separately, and compare every other field in its canonical persisted form.
    const actual=file(),expected=loaded.materializedFile
    const fixed=(nodes:ProjectFile['nodes'])=>nodes.map(n=>{
      const {createdAt,...meta}=n.meta
      expect(Number.isFinite(createdAt)).toBe(true)
      return {...n,meta}
    })
    expect(canonicalFlowJson(fixed(actual.nodes))).toBe(canonicalFlowJson(fixed(expected.nodes)))
    expect(actual.edges).toEqual(expected.edges)
    expect(canonicalFlowJson(semanticProjectPayload(actual))).toBe(canonicalFlowJson(semanticProjectPayload(expected)))
  }
  const open = (id: string) => (id === projectId ? file() : null)
  vi.mocked(ensureCanvasSaved).mockImplementation(async () => {
    meta.graphVersion++
  })
  useAppStore.getState().openProject(meta)
  useEditorStore.getState().setEditor(editor)
  const assets = new FlowAssetStore(db, open)
  const ledger = new FlowCommandLedger(db, open)
  const invoke = <D>(fn: () => D) => {
    try {
      return envelope(fn())
    } catch (error) {
      const code = (error as { code?: string }).code ?? 'FIXTURE_COMMAND_ERROR'
      return { ok: false as const, error: { code, message: code } }
    }
  }
  vi.stubGlobal('api', {
    openProject: async (id: string) => envelope(open(id)),
    lookupFlowCommand: async (input: Parameters<FlowCommandLedger['lookup']>[0]) =>
      invoke(() => ledger.lookup(input)),
    checkFlowCommand: async (input: Parameters<FlowCommandLedger['check']>[0]) =>
      invoke(() => {
        ledger.check(input)
        return null
      }),
    commitFlowCommand: async (input: Parameters<FlowCommandLedger['commit']>[0]) =>
      invoke(() => ledger.commit(input)),
    abortUnstartedFlowCommand: async (input: Parameters<FlowCommandLedger['abortUnstarted']>[0]) =>
      invoke(() => ledger.abortUnstarted(input)),
    markFlowCommandUnknown: async (input: Parameters<FlowCommandLedger['unknown']>[0]) =>
      invoke(() => ledger.unknown(input))
  })
  const observed: Array<{
    grant: FlowCommandGrant
    receipt: FlowCommandReceipt
    rendererRun: ReturnType<typeof readNodeRunRecord>
  }> = []
  const http = await localModel({
    target: opts.target ?? shapeId(internal),
    reviews: opts.reviews,
    respond: opts.respond
  })
  const root = compiled.coordinatorNodeId
  const request = {
    projectId,
    nodeId: root,
    requestId: 'scope-qa-1',
    traceId: 'scope-trace',
    spanId: 'scope-span',
    action: 'start' as const
  }
  const host = new FlowAgentDesktopHost(
    db,
    open,
    {
      ledger,
      isActive: () => true,
      deliver: async (grant) => {
        // Calls the actual renderer bridge, which rechecks scope and lease and invokes
        // the normal renderer node executor. Only the bridge's IPC transport is replaced.
        const receipt = await runPreparedFlowNodeCommand(
          editor,
          projectId,
          opts.providers ?? [],
          grant
        )
        observed.push({
          grant,
          receipt,
          rendererRun: readNodeRunRecord(card(grant.command.targetNodeId).meta.nodeRun)
        })
      }
    },
    async (snapshot, _signal, assertPiSkillDispatch) => {
      if (opts.scopedModel)
        return opts.scopedModel(
          http.url,
          assets,
          snapshot.taskId,
          snapshot.piSkillTaskPin
            ? { pin: snapshot.piSkillTaskPin, assertCurrent: assertPiSkillDispatch }
            : undefined
        )
      const model = createOpenAICompatible({ name: 'fixture-local', baseURL: http.url }).chatModel(
        'fixture'
      )
      return new AgentSdkModel(model, projectId, assets, {
        traceId: 'scope-http',
        taskId: snapshot.taskId
      })
    }
  )
  const publish = (id: string, reply: FlowAgentReply) => {
    const target = card(id)
    target.meta.agentTask = JSON.stringify(reply.task)
    target.meta.nodeRun = {
      inputs: {},
      runId: reply.task.taskId,
      startedAt: 0,
      finishedAt: 1,
      status: reply.task.state === 'completed' ? 'success' : 'skipped'
    } as never
    target.meta.nodeResult =
      reply.task.state === 'completed'
        ? JSON.stringify({
            schemaVersion: 1,
            taskId: reply.task.taskId,
            outputs: reply.outputs,
            refs: reply.refs
          })
        : null
    meta.graphVersion++
  }
  const coordinator = new FlowCoordinatorHost(
    db,
    open,
    () => true,
    host,
    async () => {
      throw new Error('Declarative graph invoked coordinator model')
    },
    async (grant) => {
      if(grant.stageRevision){
        Object.assign(window.api,{inspectFlowAgent:async(q:{projectId:string;nodeId:string})=>invoke(()=>host.inspect(q))})
        opts.beforeRevisionProjection?.(card(grant.nodeId),grant)
        await publishFlowAgent(editor,grant)
        return
      }
      if (grant.kind === 'review' && opts.scopedModel && (opts.reviews || opts.respond)) {
        const model = opts.scopedModel
        const reviewer = new FlowReviewHost(
          db,
          open,
          () => true,
          async (identity) => model(http.url, assets, identity.taskId)
        )
        const decision = await reviewer.run({
          projectId,
          nodeId: grant.nodeId,
          traceId: grant.traceId,
          spanId: grant.spanId,
          requestId: grant.taskId
        })
        const target = card(grant.nodeId)
        target.meta.nodeRun = {
          inputs: {},
          runId: grant.taskId,
          startedAt: 0,
          finishedAt: 1,
          status: 'success'
        } as never
        target.meta.nodeResult = JSON.stringify(decision)
        meta.graphVersion++
        return
      }
      publish(
        grant.nodeId,
        await host.run({
          ...request,
          nodeId: grant.nodeId,
          requestId: grant.taskId,
          expectedTaskId: grant.taskId
        })
      )
    }
  )
  host.setCoordinator(coordinator)
  const start = (requestId = request.requestId) => host.run({ ...request, requestId })
  const advance = (view: FlowAgentReply['task'], options: { contextMaterial?: string } = {}) =>
    host.run({
      ...request,
      requestId: 'resume-' + view.waitRevision,
      eventId: 'resume-' + view.waitRevision,
      action: 'continue',
      expectedTaskId: view.taskId,
      expectedWaitRevision: view.waitRevision,
      humanConfirmed: 'gui',
      ...(view.code==='HUMAN_ADOPTION_REQUIRED'?{adoptionDigest:coordinator.previewAdoption({
        projectId,nodeId:root,expectedTaskId:view.taskId,expectedWaitRevision:view.waitRevision
      }).digest}:{}),
      ...options
    })
  const submit = async (
    value: Extract<FlowAssetValue, { kind: 'json' }> = sourceBody,
    requestId = request.requestId
  ) => {
    const first = await start(requestId)
    expect(first.task.state).toBe('waiting')
    const shape = card(shapeId(writer))
    const observed = JSON.parse(String(shape.meta.humanTask))
    const result = admitHumanTaskSubmission(shape, {
      submissionId: requestId === request.requestId ? 'qa-writer-1' : 'qa-writer-' + requestId,
      expectedRevision: observed.revision,
      ...(observed.binding ? { binding: observed.binding } : {}),
      value
    })
    if (!result.ok) throw new Error(result.code)
    shape.meta.humanTaskPending = JSON.stringify(result.pending)
    meta.graphVersion++
    return advance(first.task)
  }
  return {
    db,
    root,
    host,
    coordinator,
    submit,
    start,
    advance,
    card,
    ledger,
    assets,
    observed,
    directory,
    file,
    closeForRestart,
    url: http.url,
    requests: http.requests
  }
}

export {
  edge,
  field,
  manifest,
  node,
  tool,
  writer,
  agent,
  allowed,
  hidden,
  internal,
  legacyGraph,
  localModel,
  mount,
  projectId,
  scopedGraph,
  shapeId,
  sink,
  sourceBody
}
