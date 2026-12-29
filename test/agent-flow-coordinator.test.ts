import { humanTaskExecutor } from '../src/shared/engine/executors/humanTask'
import { humanTaskContext } from '../src/shared/agent-flow/human-task-view'
import { commandInputMap } from '../src/shared/agent-flow/command-inputs'
import { HumanTaskInstanceSchema } from '../src/shared/agent-flow/node-contracts'
import { admitHumanTaskSubmission } from '../src/shared/agent-flow/human-task-submission'
import { readyAssignmentIds } from '../src/main/agent-flow/parallel-admission'
import { graphCanvasScopeHash } from '../src/main/agent-flow/graph-canvas-version'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'
import type { CanvasNode, ProjectFile } from '../src/shared/types'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { FlowCoordinatorHost } from '../src/main/agent-flow/coordinator-host'
import { CoordinationStore } from '../src/main/agent-flow/coordination-store'
import { FlowAgentDesktopHost } from '../src/main/agent-flow/desktop-host'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { PROCESSOR_PORTS } from '../src/shared/agent-flow/processor-contract'
import { computeInputFingerprint } from '../src/shared/engine/input-fingerprint'
import type { AgentModelPort } from '../src/main/agent-flow/runtime'
import type {
  AgentPublication,
  CoordinationContext,
  CoordinationDecision
} from '../src/shared/agent-flow/coordination'
import type { FlowAgentReply } from '../src/shared/agent-flow/desktop-tasks'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import type { DiagnosticsEventInput } from '../src/shared/observability'
import { FlowReviewHost } from '../src/main/agent-flow/review-host'
import { FlowReviewStore } from '../src/main/agent-flow/review-store'
import { projectSemanticRevision } from '../src/main/agent-flow/command-intent'
import { CoordinatorReviews, coordinationScopePayload } from '../src/main/agent-flow/coordinator-reviews'
import { FlowGraphSchema } from '../src/shared/agent-flow/flow-graph'
import { flowTargetPorts } from '../src/shared/agent-flow/video-adapter'
import { compileFlowGraph } from '../src/shared/agent-flow/flow-graph-compiler'

const dbs: Database.Database[] = []
afterEach(() => {
  vi.restoreAllMocks()
  dbs.splice(0).forEach((db) => { if (db.open) db.close() })
  setGatewayEventSink(null)
})
const input = {
  projectId: 'p',
  nodeId: 'main',
  requestId: 'flow-1',
  traceId: 'trace',
  spanId: 'span',
  action: 'start' as const
}
function fixture(
  options: {
    coordinate?: (ctx: CoordinationContext) => Promise<CoordinationDecision>
    specialistDecide?: AgentModelPort['decide']
    parallel?: boolean
    deliveryDuring?: (nodeId: string, taskId: string) => Promise<void>
    human?: boolean
    brokenState?: boolean
    publicationFails?: boolean
    publicationDuring?: () => Promise<void>
    review?: {
      manual?: boolean
      collaborative?: boolean
      stop?: boolean
      maxReworks?: number
      alwaysReject?: boolean
      technicalFailure?: boolean
      during?: () => Promise<void>
      reportOnly?: boolean
    }
    graph?: import('../src/shared/agent-flow/flow-graph').FlowGraph
    /** BL-11：额外第三个 agent 节点（子图循环验收）。 */
    thirdAgent?: boolean
    skipCommand?: (nodeId: string, taskId: string) => boolean
    restoreFrom?: string
    humanFailure?: boolean
  } = {}
) {
  const db = new Database(options.restoreFrom ?? ':memory:')
  dbs.push(db)
  migrateDatabase(db)
  if (!options.restoreFrom) db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run(
    'p',
    'isolated'
  )
  const shape = (id: string, type: string, text = '', config: object = {}) => ({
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
      w: 340,
      h: 260,
      exec: 'idle'
    },
    meta: {} as Record<string, unknown>
  })
  const cfg = (role: string, ids: string[]) => ({
    schemaVersion: 1,
    role,
    interactionMode: 'autonomous',
    modelDefinitionId: 'fixture',
    skills: [],
    tools: [{ id: role === 'coordinator' ? 'agent.dispatch' : 'node.execute', version: '1' }],
    allowedNodeIds: ids,
    maxSteps: 8,
    relations: [] as object[]
  })
  const mainConfig = {
    ...cfg(
      'coordinator',
      options.graph ? options.graph.nodes.map((graphNode) => graphNode.nodeId) : ['first', 'second']
    ),
    ...(options.parallel ? { maxParallelTasks: 2 } : {}),
    ...(options.graph ? { executionMode: 'graph', graph: options.graph } : {})
  }
  mainConfig.relations = [
    { relationId: 'state', kind: 'observes', sourceNodeId: 'main', targetNodeId: 'state' }
  ]
  const secondConfig = cfg('specialist', ['process-second'])
  if (options.human) secondConfig.interactionMode = 'collaborative'
  const events = [
    'flow.started',
    'agent.dispatched',
    'agent.completed',
    'human.wait',
    'human.continue',
    'flow.paused',
    'flow.completed'
  ]
  const stateConfig = {
    schemaVersion: 1,
    initialState: 'draft',
    states: ['draft', 'working', 'waiting', 'completed'],
    transitions: [
      { from: 'draft', event: 'flow.started', to: 'working' },
      ...events
        .filter((e) => e !== 'flow.started')
        .map((event) => ({
          from: 'working',
          event,
          to:
            event === 'flow.completed'
              ? 'completed'
              : ['human.wait', 'flow.paused'].includes(event)
                ? 'waiting'
                : 'working'
        })),
      { from: 'waiting', event: 'human.continue', to: 'working' }
    ].filter((t) => !options.brokenState || t.event !== 'agent.dispatched'),
    relations: []
  }
  const shapes = [
    shape('material', 'text', 'private-source'),
    shape('main', 'agent', '先分析再整理，只交付最后整理成果', mainConfig),
    shape('first', 'agent', '执行两次处理并检查真实回执', cfg('specialist', ['process-first'])),
    shape('second', 'agent', '整理分析成果，执行两次处理并检查', secondConfig),
    shape('process-first', 'processor', '', { operation: 'pass' }),
    shape('process-second', 'processor', '', { operation: 'pass' }),
    shape('state', 'state-machine', '', stateConfig)
  ]
  if (options.thirdAgent)
    shapes.push(shape('third', 'agent', '第三段循环体', cfg('specialist', ['process-second'])))
  if (options.review) {
    mainConfig.allowedNodeIds.push('review')
    mainConfig.tools.push({ id: 'review.execute', version: '1' })
    mainConfig.maxSteps = 24
    shapes.find((s) => s.id === 'main')!.props.config = JSON.stringify(mainConfig)
    if (!options.review.manual) {
      const first = shapes.find((s) => s.id === 'first')!
      const config = cfg('specialist', ['process-first', 'process-repair'])
      if (options.review.collaborative) config.interactionMode = 'collaborative'
      first.props.config = JSON.stringify(config)
      shapes.push(
        shape('process-repair', 'processor', '', {
          operation: 'template',
          template: '交付：{{value}}'
        })
      )
    }
    const owner = options.review.manual ? 'material' : 'first'
    shapes.push(
      shape('review', 'ai-review', '必须以交付：开头', {
        schemaVersion: 1,
        modelDefinitionId: 'fixture',
        rulesVersion: 'rules-1',
        rejectPolicy: options.review.stop ? 'stop' : 'rework',
        maxReworks: options.review.maxReworks ?? 1,
        responsibleNodeId: owner,
        subjectSources: [{ nodeId: owner, portId: 'out-text' }],
        gatedNodeIds: [options.review.manual ? 'first' : 'second'],
        relations: []
      })
    )
    stateConfig.transitions.push(
      ...['review.started', 'review.passed', 'review.rejected', 'rework.created'].map((event) => ({
        from: 'working',
        event,
        to: 'working'
      }))
    )
    shapes.find((s) => s.id === 'state')!.props.config = JSON.stringify(stateConfig)
  }
  const byId = Object.fromEntries(shapes.map((s) => [s.id, s]))
  const node = (s: (typeof shapes)[number]): CanvasNode => ({
    id: s.id,
    type: s.props.nodeType as CanvasNode['type'],
    contractVersion: 1,
    title: s.props.title,
    x: 0,
    y: 0,
    w: 340,
    h: 260,
    ports:
      s.props.nodeType === 'processor'
        ? [...PROCESSOR_PORTS.in, ...PROCESSOR_PORTS.out]
        : s.props.nodeType === 'agent' || s.props.nodeType === 'text'
          ? [
              {
                id: 'out-text',
                name: 'text',
                dir: 'out',
                type: 'text',
                cardinality: 'one',
                required: true
              }
            ]
          : [],
    params: { config: s.props.config },
    content: s.props.text ? { kind: 'text', text: s.props.text } : { kind: 'empty' },
    exec: { status: 'idle' },
    meta: { source: 'input', createdAt: 0 }
  })
  const edge = (from: string, fromPort: string, to: string, toPort: string) => ({
    id: `edge-${from}-${to}`,
    from: { nodeId: from, portId: fromPort },
    to: { nodeId: to, portId: toPort }
  })
  const file: ProjectFile = {
    version: 1,
    meta: { id: 'p', name: 'isolated', createdAt: 0, updatedAt: 0, graphVersion: 1 },
    nodes: shapes.map(node),
    edges: [
      edge('material', 'out-text', 'first', 'in-text'),
      edge('material', 'out-text', 'process-first', 'in-value'),
      edge('first', 'out-text', 'second', 'in-text'),
      edge('first', 'out-text', 'process-second', 'in-value')
    ],
    groups: [],
    tldrawSnapshot: { store: byId }
  }
  if (options.parallel) {
    file.edges = file.edges.map((edge) =>
      edge.from.nodeId === 'first'
        ? { ...edge, from: { nodeId: 'material', portId: 'out-text' } }
        : edge
    )
  }
  if (options.review) {
    file.edges.push(
      edge(options.review.manual ? 'material' : 'first', 'out-text', 'review', 'in-text')
    )
    if (!options.review.manual)
      file.edges.push(edge('material', 'out-text', 'process-repair', 'in-value'))
  }
  const files = new Map<string, ProjectFile>([['p', file]])
  const open = (id: string): ProjectFile | null => files.get(id) ?? null
  const assets = new FlowAssetStore(db, open),
    ledger = new FlowCommandLedger(db, open)
  let executions = 0,
    modelCalls = 0
  const deliveryErrors: string[] = []
  const host = new FlowAgentDesktopHost(
    db,
    open,
    {
      ledger,
      isActive: () => true,
      deliver: async (grant) => {
        executions++
        await options.deliveryDuring?.(grant.command.targetNodeId, grant.command.taskId)
        try {
          const c = grant.command,
            target = byId[c.targetNodeId],
            fixed = grant.inputs
          ledger.check({ projectId: c.projectId, commandId: c.commandId, leaseId: grant.leaseId })
          const isHuman = target.props.nodeType === 'human-task'
          const human = isHuman && !options.humanFailure
            ? await humanTaskExecutor({
                ...humanTaskContext(grant),
                projectId: c.projectId,
                node: { id: c.targetNodeId },
                shape: target,
                inputs: commandInputMap(grant),
                updateMeta: (patch: object) => Object.assign(target.meta, patch),
                updateResult: (value: string | null) => { target.meta.nodeResult = value }
              } as unknown as Parameters<typeof humanTaskExecutor>[0])
            : undefined
          const humanWaiting = human?.status === 'skipped' || options.skipCommand?.(c.targetNodeId, c.taskId) === true
          const humanFailed = isHuman && (options.humanFailure || human?.status === 'failed')
          target.meta.nodeRun = {
            runId: grant.runId,
            status: humanFailed ? 'failed' : humanWaiting ? 'skipped' : 'success',
            startedAt: 0,
            finishedAt: 1,
            commandId: c.commandId,
            commandLeaseId: grant.leaseId,
            nodeExecutionId: `execution-${executions}`,
            fixedInputs: c.inputs,
            inputs: Object.fromEntries(
              fixed.map((p) => [
                p.targetPortId,
                p.versions.map((v, i) => ({
                  nodeId: p.sources![i].nodeId,
                  portId: p.sources![i].portId,
                  assetId: v.ref.assetId,
                  versionId: v.ref.versionId
                }))
              ])
            ),
            inputFingerprint: computeInputFingerprint({
              contractVersion: 1,
              config: target.props.config,
              text: target.props.text,
              sources: fixed.flatMap((p) =>
                p.versions.map((v, i) => ({
                  portId: p.targetPortId,
                  nodeId: p.sources![i].nodeId,
                  sourcePortId: p.sources![i].portId,
                  value: v.value
                }))
              )
            }),
            outputPorts: [target.props.nodeType === 'human-task' ? 'out-text' : 'out-value']
          }
          if (!isHuman) {
            const source = fixed[0]?.versions[0]?.value ?? {
              kind: 'text' as const,
              text: target.props.text
            }
            target.meta.nodeResult = JSON.stringify(
              c.targetNodeId === 'process-repair' && 'text' in source
                ? { kind: 'text', text: `交付：${source.text}` }
                : source
            )
          }
          file.meta.graphVersion++
          ledger.commit({ projectId: c.projectId, commandId: c.commandId })
        } catch (error) {
          deliveryErrors.push(
            (error as { code?: string; phase?: string }).code +
              ':' +
              (error as { phase?: string }).phase
          )
          throw error
        }
      }
    },
    async () => ({
      decide: options.specialistDecide ?? (async (ctx) =>
        ctx.receipts.length < 2
          ? {
              kind: 'execute',
              targetNodeId: ctx.rework
                ? ctx.targets.find((target) => target.nodeId === 'process-repair')!.nodeId
                : ctx.targets[0].nodeId
            }
          : ctx.mode === 'collaborative' && !ctx.humanAccepted
            ? { kind: 'wait' }
            : { kind: 'finish', outputs: ctx.receipts.at(-1)!.outputRefs })
    })
  )
  const model: AgentModelPort = {
    decide: async () => {
      throw new Error('not a specialist')
    },
    coordinate: async (ctx) => {
      modelCalls++
      return options.coordinate
        ? options.coordinate(ctx)
        : ctx.available.length
          ? {
              kind: 'dispatch',
              nodeId: ctx.available[0].nodeId,
              inputs: ctx.available[0].inputs,
              goal: ctx.available[0].goal,
              completion: '至少两次真实执行并提交固定成果'
            }
          : { kind: 'finish', outputs: ctx.completed.at(-1)!.outputs }
    }
  }
  const publish = async (id: string, reply: FlowAgentReply) => {
    const s = byId[id]
    s.meta.agentTask = JSON.stringify(reply.task)
    s.meta.nodeRun = {
      inputs: {},
      runId: reply.task.taskId,
      startedAt: 0,
      finishedAt: 1,
      status: reply.task.state === 'completed' ? 'success' : 'skipped'
    }
    s.meta.nodeResult =
      reply.task.state === 'completed'
        ? JSON.stringify({
            schemaVersion: 1,
            taskId: reply.task.taskId,
            outputs: reply.outputs,
            refs: reply.refs
          })
        : null
    file.meta.graphVersion++
  }
  const publicationGrants: AgentPublication[] = []
  const coordinator = new FlowCoordinatorHost(
    db,
    open,
    () => true,
    host,
    async () => model,
    async (grant) => {
      publicationGrants.push(structuredClone(grant))
      if (options.publicationFails) throw new Error('unconfirmed')
      await options.publicationDuring?.()
      if (grant.kind === 'review') {
        ledger.assertNodeAvailable({
          projectId: grant.projectId,
          nodeId: grant.nodeId,
          controlledRequestId: grant.taskId
        })
        const decision = await reviews.run({
          projectId: grant.projectId,
          nodeId: grant.nodeId,
          requestId: grant.taskId,
          traceId: grant.traceId,
          spanId: grant.spanId
        })
        if (options.review?.reportOnly) throw new Error('saved report, no public projection')
        byId[grant.nodeId].meta.nodeRun = {
          status: 'success',
          runId: grant.taskId,
          startedAt: 0,
          finishedAt: 1,
          inputs: {}
        }
        byId[grant.nodeId].meta.nodeResult = JSON.stringify(decision)
        return
      }
      await publish(
        grant.nodeId,
        await host.run({
          ...input,
          nodeId: grant.nodeId,
          requestId: grant.taskId,
          expectedTaskId: grant.taskId
        })
      )
    },
    (projectId, nodeId, requestId) => reviews.cancel(projectId, nodeId, requestId)
  )
  const reviews = new FlowReviewHost(
    db,
    open,
    () => true,
    async () => ({
      decide: async () => {
        throw new Error('not used')
      },
      review: async (ctx) => {
        await options.review?.during?.()
        if (options.review?.technicalFailure) throw new Error('technical failure')
        const passed =
          !options.review?.alwaysReject &&
          ctx.subjects.every((value) => 'text' in value && value.text.startsWith('交付：'))
        return {
          passed,
          feedback: passed ? '满足标准' : '请补交付前缀',
          issues: passed ? [] : [{ subjectIndex: 0, feedback: '补交付前缀' }]
        }
      }
    })
  )
  host.setCoordinator(coordinator)
  return {
    db,
    file,
    files,
    byId,
    assets,
    ledger,
    host,
    coordinator,
    reviews,
    publish,
    deliveryErrors,
    publicationGrants,
    count: () => ({ executions, modelCalls })
  }
}

describe('C3.3 coordinator sequential handoff', () => {
  it('preserves scope order, external incoming edges and live manual overrides', () => {
    const { file } = fixture()
    const ids = ['second', 'first', 'second']
    const definition = { text: 'revised', content: { kind: 'text', text: 'revised' } }
    const review = {
      state: 'manual-wait' as const,
      responsibleNodeId: 'first',
      nodeId: 'review',
      requestId: 'wait',
      round: 1,
      manualDefinition: definition
    }
    const scope = coordinationScopePayload(file, ids, [review]) as {
      nodes: Array<{ id: string }>
      edges: unknown[]
    }
    expect(scope.nodes.map((node) => node.id)).toEqual(['first', 'second'])
    expect(scope.nodes[0]).toMatchObject(definition)
    expect(scope.edges).toEqual([file.edges[0], file.edges[2]].map(({ from, to }) => ({ from, to })))
    ids.splice(0, ids.length, 'second')
    expect(coordinationScopePayload(file, ids)).toEqual({
      nodes: [scope.nodes[1]],
      edges: [scope.edges[1]]
    })
    expect(coordinationScopePayload(file, [])).toEqual({ nodes: [], edges: [] })
  })
  it('does not advance a restored projection after a concurrent stop', async () => {
    let entered!: () => void, release!: () => void
    const ready = new Promise<void>((done) => {
      entered = done
    })
    const options: { publicationFails: boolean; publicationDuring?: () => Promise<void> } = {
      publicationFails: true
    }
    const f = fixture(options)
    await expect(f.host.run(input)).rejects.toThrow()
    const run = f.coordinator.store.latest('p', 'main')!
    options.publicationFails = false
    options.publicationDuring = async () => {
      entered()
      await new Promise<void>((done) => {
        release = done
      })
    }
    const restoring = f.host.run({
      ...input,
      action: 'restore',
      requestId: 'restore',
      eventId: 'restore',
      expectedTaskId: run.taskId,
      expectedWaitRevision: run.waitRevision
    })
    await ready
    f.host.stop({ projectId: 'p', nodeId: 'main' })
    release()
    expect((await restoring).task.state).toBe('cancelled')
    expect(f.count().executions).toBe(2)
  })
  it('restores a verified completion interrupted after its authoritative state event without a new model decision', async () => {
    const f = fixture()
    await f.host.run(input)
    const run = f.coordinator.store.latest('p', 'main')!
    // Simulate the durable final event preceding the final task state/projection write.
    run.state = 'running'
    f.coordinator.store.save(run)
    f.db.prepare('INSERT INTO flow_coordination_scope VALUES (?,?,?)').run('p', 'first', run.taskId)
    f.db
      .prepare('INSERT INTO flow_coordination_scope VALUES (?,?,?)')
      .run('p', 'second', run.taskId)
    f.coordinator.inspect({ projectId: 'p', nodeId: 'main' })
    const count = f.count()
    const completed = await f.host.run({
      ...input,
      action: 'reconcile',
      requestId: 'recover-complete',
      eventId: 'recover-complete',
      expectedTaskId: run.taskId,
      expectedWaitRevision: run.waitRevision
    })
    expect(completed.task.state).toBe('completed')
    expect(f.count()).toEqual(count)
    expect(f.db.prepare('SELECT count(*) AS count FROM flow_coordination_scope').get()).toEqual({
      count: 0
    })
  })
  it('recovers a saved review verdict and missing public projection without issuing another review', async () => {
    let calls = 0
    const options = {
      review: {
        reportOnly: true,
        during: async () => {
          calls++
        }
      }
    }
    const f = fixture(options)
    await expect(f.host.run(input)).rejects.toThrow()
    const run = f.coordinator.store.latest('p', 'main')!
    const query = {
      ...input,
      action: 'reconcile' as const,
      requestId: 'r',
      eventId: 'r',
      expectedTaskId: run.taskId,
      expectedWaitRevision: run.waitRevision
    }
    expect((await f.host.run(query)).task.recovery?.canRestore).toBe(true)
    expect(calls).toBe(1)
    options.review.reportOnly = false
    const restored = await f.host.run({ ...query, action: 'restore' })
    expect(restored.task.state).toBe('waiting')
    expect(calls).toBe(1)
    expect(f.coordinator.store.latest('p', 'main')!.reviews![0].state).toBe('rejected')
    expect(f.count().executions).toBe(2)
  })
  it('rejects a forged public output even when its task and asset identities match', async () => {
    const options = { publicationFails: true },
      f = fixture(options)
    await expect(f.host.run(input)).rejects.toThrow()
    const run = f.coordinator.store.latest('p', 'main')!,
      child = run.children[0]
    const completed = await f.host.run({
      ...input,
      nodeId: child.nodeId,
      requestId: child.taskId,
      expectedTaskId: child.taskId
    })
    await f.publish(child.nodeId, completed)
    const projected = JSON.parse(String(f.byId[child.nodeId].meta.nodeResult))
    projected.outputs['out-text'].text = 'forged'
    f.byId[child.nodeId].meta.nodeResult = JSON.stringify(projected)
    options.publicationFails = false
    await expect(
      f.host.run({
        ...input,
        action: 'restore',
        requestId: 'r',
        eventId: 'r',
        expectedTaskId: run.taskId,
        expectedWaitRevision: run.waitRevision
      })
    ).rejects.toMatchObject({ code: 'FLOW_PROJECTION_CONFLICT' })
    expect(f.count().executions).toBe(2)
  })
  it('restores only committed child projection, then waits for an explicit continue without extra tool/model decisions', async () => {
    const options = { publicationFails: true }
    const f = fixture(options)
    await expect(f.host.run(input)).rejects.toThrow()
    const run = f.coordinator.store.latest('p', 'main')!,
      count = f.count()
    options.publicationFails = false
    const recovered = await f.host.run({
      ...input,
      action: 'restore',
      requestId: 'restore',
      eventId: 'restore',
      expectedTaskId: run.taskId,
      expectedWaitRevision: run.waitRevision
    })
    expect(recovered.task.state).toBe('waiting')
    expect(f.count()).toEqual(count)
    const done = await f.host.run({
      ...input,
      action: 'continue', humanConfirmed: 'gui' as const,
      requestId: 'continue-restored',
      eventId: 'continue-restored',
      expectedTaskId: run.taskId,
      expectedWaitRevision: recovered.task.waitRevision
    })
    expect(done.task.state).toBe('completed')
    expect(f.count().executions).toBe(4)
  })
  it('reconciles a saved child publication after restart without another model or execution', async () => {
    const f = fixture({ publicationFails: true })
    await expect(f.host.run(input)).rejects.toThrow()
    const run = f.coordinator.store.latest('p', 'main')!
    const child = run.children[0]
    const reply = await f.host.run({
      ...input,
      nodeId: child.nodeId,
      requestId: child.taskId,
      expectedTaskId: child.taskId
    })
    await f.publish(child.nodeId, reply)
    const count = f.count()
    const recovered = await f.host.run({
      ...input,
      action: 'reconcile',
      requestId: 'recovery',
      eventId: 'recovery',
      expectedTaskId: run.taskId,
      expectedWaitRevision: run.waitRevision
    })
    expect(recovered.task.state).toBe('waiting')
    expect(recovered.task.children![0].state).toBe('completed')
    expect(f.count()).toEqual(count)
    expect(recovered.task.recovery?.reasons).toEqual([])
  })
  it('never repeats an interrupted model decision or calls models while facts are unknown', async () => {
    const f = fixture({
      coordinate: async () => {
        throw new Error('interrupted')
      }
    })
    await expect(f.host.run(input)).rejects.toThrow()
    const run = f.coordinator.store.latest('p', 'main')!,
      count = f.count()
    const recovered = await f.host.run({
      ...input,
      action: 'reconcile',
      requestId: 'recovery',
      eventId: 'recovery',
      expectedTaskId: run.taskId,
      expectedWaitRevision: run.waitRevision
    })
    expect(recovered.task.state).toBe('blocked')
    expect(recovered.task.recovery?.reasons).toContain('FLOW_MODEL_OUTCOME_UNKNOWN')
    expect(f.count()).toEqual(count)
    expect(() =>
      f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'process-first' })
    ).toThrow()
  })
  it('distinguishes committed assets missing projection from unknown execution facts', async () => {
    const f = fixture({ publicationFails: true })
    await expect(f.host.run(input)).rejects.toThrow()
    const run = f.coordinator.store.latest('p', 'main')!,
      count = f.count()
    const result = await f.host.run({
      ...input,
      action: 'reconcile',
      requestId: 'r',
      eventId: 'r',
      expectedTaskId: run.taskId,
      expectedWaitRevision: run.waitRevision
    })
    expect(result.task.recovery).toEqual({
      reasons: ['FLOW_ASSET_PROJECTION_MISSING'],
      canRestore: true
    })
    expect(result.task.state).toBe('blocked')
    expect(f.count()).toEqual(count)
  })
  it('keeps review and rework results when diagnostics cannot be written', async () => {
    const f = fixture({ review: {} })
    setGatewayEventSink({
      emit: () => {
        throw new Error('diagnostics unavailable')
      }
    })
    const done = await f.host.run(input)
    expect(done.task.state).toBe('completed')
    expect(f.count().executions).toBe(6)
  })
  it('counts automatic reviews and rework against the total control budget', async () => {
    const f = fixture({ review: {} })
    const config = JSON.parse(f.byId.main.props.config)
    config.maxSteps = 2
    f.byId.main.props.config = JSON.stringify(config)
    await expect(f.host.run(input)).rejects.toMatchObject({ code: 'AGENT_BUDGET_EXHAUSTED' })
    expect(f.count().executions).toBe(2)
    expect(f.coordinator.inspect({ projectId: 'p', nodeId: 'main' })?.state).toBe('failed')
  })
  it('does not stop an independent review while the controlled review is awaiting publication', async () => {
    const entered = deferred(),
      finish = deferred(),
      publishing = deferred(),
      release = deferred()
    const f = fixture({
      review: {
        manual: true,
        during: async () => {
          entered.resolve()
          await finish.promise
        }
      },
      publicationDuring: async () => {
        publishing.resolve()
        await release.promise
        throw new Error('publication cancelled')
      }
    })
    const independent = f.reviews.run({
      projectId: input.projectId,
      nodeId: 'review',
      requestId: 'independent',
      traceId: input.traceId,
      spanId: input.spanId
    })
    await Promise.race([entered.promise, independent])
    const coordinated = f.host.run(input)
    await Promise.race([publishing.promise, coordinated])
    const pending = f.coordinator.store.latest('p', 'main')!.reviews![0]
    expect(pending.state).toBe('pending')
    expect(pending.requestId).not.toBe('independent')
    expect(f.host.stop({ projectId: 'p', nodeId: 'main' })?.state).toBe('cancelled')
    finish.resolve()
    release.resolve()
    expect((await coordinated).task.state).toBe('cancelled')
    expect(await independent).toMatchObject({ passed: false })
    const store = new FlowReviewStore(f.db)
    expect(store.forRequest('p', 'independent')).not.toBeNull()
    expect(store.forRequest('p', pending.requestId)).toBeNull()
  })
  it('rejects the original review grant delivered after its coordinator released the scope', async () => {
    const publishing = deferred(),
      release = deferred()
    const model = vi.fn(async () => undefined)
    const f = fixture({
      review: { manual: true, during: model },
      publicationDuring: async () => {
        publishing.resolve()
        await release.promise
      }
    })
    const running = f.host.run(input)
    await Promise.race([publishing.promise, running])
    const grant = f.coordinator.store.latest('p', 'main')!.reviews![0]
    expect(grant.state).toBe('pending')
    expect(f.host.stop({ projectId: 'p', nodeId: 'main' })?.state).toBe('cancelled')
    expect(f.coordinator.store.owner('p', grant.nodeId)).toBeNull()
    release.resolve()
    expect((await running).task.state).toBe('cancelled')
    expect(model).not.toHaveBeenCalled()
    expect(new FlowReviewStore(f.db).forRequest('p', grant.requestId)).toBeNull()
  })
  it('stops an in-flight review without persisting its late verdict or dispatching downstream', async () => {
    let release!: () => void
    let entered!: () => void
    const ready = new Promise<void>((done) => {
      entered = done
    })
    const f = fixture({
      review: {
        during: async () => {
          entered()
          await new Promise<void>((done) => {
            release = done
          })
        }
      }
    })
    const running = f.host.run(input)
    await ready
    f.host.stop({ projectId: 'p', nodeId: 'main' })
    expect((await running).task.state).toBe('cancelled')
    release()
    await Promise.resolve()
    expect(new FlowReviewStore(f.db).latest('p', 'review')).toBeNull()
    expect(f.count().executions).toBe(2)
    expect((await f.host.run(input)).task.state).toBe('cancelled')
    expect(f.count().executions).toBe(2)
  })
  it('automatically reviews, creates an immutable bounded AI rework task and only then releases downstream', async () => {
    const f = fixture({ review: {} })
    const done = await f.host.run(input)
    expect(done.task.state).toBe('completed')
    expect(done.outputs['out-text']).toEqual({ kind: 'text', text: '交付：private-source' })
    const tasks = f.db
      .prepare(
        "SELECT snapshot_json FROM flow_agent_tasks WHERE agent_node_id='first' ORDER BY rowid"
      )
      .all() as Array<{ snapshot_json: string }>
    expect(tasks).toHaveLength(2)
    const [original, rework] = tasks.map((row) => JSON.parse(row.snapshot_json))
    expect(rework.parentTaskId).toBe(original.taskId)
    expect(rework.directInputs).toEqual(original.directInputs)
    expect(rework.targets).toEqual(original.targets)
    expect(rework.rework.feedback).toBe('请补交付前缀')
    expect(original.rework).toBeUndefined()
    expect(f.db.prepare('SELECT * FROM flow_reviews').all()).toHaveLength(2)
    expect(f.count().executions).toBe(6)
    await f.host.run(input)
    expect(f.count().executions).toBe(6)
  })
  it.each([
    { stop: true, code: 'FLOW_REVIEW_STOPPED' },
    { maxReworks: 0, code: 'FLOW_REVIEW_BUDGET_EXHAUSTED' },
    { alwaysReject: true, code: 'FLOW_REVIEW_BUDGET_EXHAUSTED' }
  ])(
    'blocks downstream for rejection strategy or exhausted rounds: %s',
    async ({ code, ...review }) => {
      const f = fixture({ review })
      await expect(f.host.run(input)).rejects.toMatchObject({ code })
      expect(f.coordinator.inspect(input)?.state).toBe('blocked')
      expect(f.byId['process-second'].meta.nodeRun).toBeUndefined()
    }
  )
  it('does not turn technical review failures into a quality verdict or dispatch downstream', async () => {
    const f = fixture({ review: { technicalFailure: true } })
    await expect(f.host.run(input)).rejects.toThrow()
    expect(f.db.prepare('SELECT * FROM flow_reviews').all()).toHaveLength(0)
    expect(f.byId['process-second'].meta.nodeRun).toBeUndefined()
    const cycle = f.coordinator.store.latest('p', 'main')!.reviews![0]
    expect(cycle.state).toBe('pending')
    expect(() =>
      f.ledger.assertNodeAvailable({
        projectId: 'p',
        nodeId: 'review',
        controlledRequestId: 'forged'
      })
    ).toThrow('FLOW_CONTROL_OCCUPIED')
  })
  it('requires an explicitly published manual version and rejects permission changes during a wait', async () => {
    const f = fixture({ review: { manual: true } })
    const waiting = await f.host.run(input)
    expect(waiting.task.state).toBe('waiting')
    expect(f.host.inspect({ projectId: 'p', nodeId: 'material' })?.reviewFeedback?.feedback).toBe(
      '请补交付前缀'
    )
    f.byId.material.props.text = '交付：private-source'
    const node = f.file.nodes.find((node) => node.id === 'material')!
    node.content = { kind: 'text', text: f.byId.material.props.text }
    const next = {
      ...input,
      action: 'continue' as const,
      requestId: 'manual-continue',
      expectedTaskId: waiting.task.taskId,
      expectedWaitRevision: waiting.task.waitRevision,
      eventId: 'manual-continue'
    }
    const stillWaiting = await f.host.run(next)
    expect(stillWaiting.task.state).toBe('waiting')
    const submitted = f.assets.submit({
      projectId: 'p',
      nodeId: 'material',
      portId: 'out-text',
      submissionId: 'explicit-manual',
      expectedGraphVersion: f.file.meta.graphVersion,
      traceId: 't',
      spanId: 's'
    })
    const done = await f.host.run({
      ...next,
      requestId: 'manual-published',
      eventId: 'manual-published',
      expectedWaitRevision: stillWaiting.task.waitRevision
    })
    expect(done.task.state).toBe('completed')
    expect(f.count().executions).toBe(4)
    expect(new FlowReviewStore(f.db).latest('p', 'review')!.decision.subjects).toEqual([
      submitted.ref
    ])
    expect(projectSemanticRevision(f.file)).toMatch(/^sha256:/)
  })
  it('restores a collaborative rework wait without dispatching until the responsible node explicitly starts', async () => {
    const f = fixture({ review: { collaborative: true } })
    // Initial collaborative task must complete its existing confirmation before quality review.
    let root = await f.host.run(input)
    const firstWait = f.host.inspect({ projectId: 'p', nodeId: 'first' })!
    await submitTestSelection(f.host,'first','first-confirm')
    await f.host.run({
      ...input,
      nodeId: 'first',
      action: 'continue', humanConfirmed: 'gui' as const,
      requestId: 'first-confirm',
      expectedTaskId: firstWait.taskId,
      expectedWaitRevision: firstWait.waitRevision,
      eventId: 'first-confirm'
    })
    root = await f.host.run({
      ...input,
      action: 'continue', humanConfirmed: 'gui' as const,
      requestId: 'root-resume',
      expectedTaskId: root.task.taskId,
      expectedWaitRevision: root.task.waitRevision,
      eventId: 'root-resume'
    })
    const prepared = f.host.inspect({ projectId: 'p', nodeId: 'first' })!
    expect(prepared.state).toBe('ready')
    expect(prepared.prepared).toBe(true)
    expect(prepared.reviewFeedback?.feedback).toBe('请补交付前缀')
    const before = f.count().executions
    const waitingAgain = await f.host.run({
      ...input,
      action: 'continue', humanConfirmed: 'gui' as const,
      requestId: 'still-wait',
      expectedTaskId: root.task.taskId,
      expectedWaitRevision: root.task.waitRevision,
      eventId: 'still-wait'
    })
    expect(waitingAgain.task.state).toBe('waiting')
    expect(f.count().executions).toBe(before)
    const revised = await f.host.run({
      ...input,
      nodeId: 'first',
      requestId: 'explicit-rework-start',
      expectedTaskId: prepared.taskId
    })
    expect(revised.task.state).toBe('waiting')
    await submitTestSelection(f.host,'first','explicit-rework')
    await f.host.run({
      ...input,
      nodeId: 'first',
      action: 'continue', humanConfirmed: 'gui' as const,
      requestId: 'explicit-rework-confirm',
      expectedTaskId: revised.task.taskId,
      expectedWaitRevision: revised.task.waitRevision,
      eventId: 'explicit-rework-confirm'
    })
    const done = await f.host.run({
      ...input,
      action: 'continue', humanConfirmed: 'gui' as const,
      requestId: 'finish-reviewed',
      expectedTaskId: root.task.taskId,
      expectedWaitRevision: waitingAgain.task.waitRevision,
      eventId: 'finish-reviewed'
    })
    expect(done.task.state).toBe('completed')
    expect(f.count().executions).toBe(6)
  })
  it('rejects configuration changes while allowing only explicit manual body revision', async () => {
    const f = fixture({ review: { manual: true } })
    const waiting = await f.host.run(input)
    f.byId.material.props.config = '{"unauthorized":true}'
    await expect(
      f.host.run({
        ...input,
        action: 'continue', humanConfirmed: 'gui' as const,
        requestId: 'bad-edit',
        eventId: 'bad-edit',
        expectedTaskId: waiting.task.taskId,
        expectedWaitRevision: waiting.task.waitRevision
      })
    ).rejects.toMatchObject({ code: 'FLOW_REVISION_CONFLICT' })
    expect(f.count().executions).toBe(0)
  })
  it('gives two isolated specialists minimum fixed inputs across autosave, publishes real handoff and completes only with receipts', async () => {
    const f = fixture({
        coordinate: async (ctx) => {
          autosave()
          return ctx.available.length
            ? {
                kind: 'dispatch',
                nodeId: ctx.available[0].nodeId,
                inputs: ctx.available[0].inputs,
                goal: ctx.available[0].goal,
                completion: 'two real executions'
              }
            : { kind: 'finish', outputs: ctx.completed.at(-1)!.outputs }
        }
      }),
      events: DiagnosticsEventInput[] = []
    const autosave = () => {
      f.file.meta.graphVersion++
    }
    setGatewayEventSink({
      emit: (event) => {
        if (event) events.push(event)
      }
    })
    const result = await f.host.run(input)
    expect(f.deliveryErrors).toEqual([])
    expect(result.task.state).toBe('completed')
    expect(result.task.children).toHaveLength(2)
    expect(result.outputs['out-text']).toEqual({ kind: 'text', text: 'private-source' })
    expect(f.count()).toEqual({ executions: 4, modelCalls: 3 })
    const snapshots = (
      f.db.prepare('SELECT snapshot_json FROM flow_agent_tasks ORDER BY rowid').all() as Array<{
        snapshot_json: string
      }>
    ).map((row) => JSON.parse(row.snapshot_json))
    expect(snapshots[0].taskId).not.toBe(snapshots[1].taskId)
    expect(snapshots[0].directInputs[0].sourceNodeId).toBe('material')
    expect(snapshots[1].directInputs[0].sourceNodeId).toBe('first')
    expect(snapshots.every((s) => s.coordinatorTaskId === input.requestId)).toBe(true)
    expect(f.coordinator.inspect({ projectId: 'p', nodeId: 'state' })?.phase).toBe('completed')
    expect(f.db.prepare('SELECT count(*) AS count FROM flow_coordination_scope').get()).toEqual({
      count: 0
    })
    expect((await f.host.run(input)).refs).toEqual(result.refs)
    expect(f.count().executions).toBe(4)
    expect(JSON.stringify(events)).not.toContain('private-source')
  })
  it.each([false, true])('only stops the exact child task referenced by the coordinator (stale=%s)', async (stale) => {
    const f = fixture({ human: true })
    expect((await f.host.run(input)).task.state).toBe('waiting')
    const run = f.coordinator.store.latest('p', 'main')!
    const child = run.children.find((item) => item.nodeId === 'second')!
    const address = { projectId: 'p', nodeId: child.nodeId }
    const actualId = child.taskId
    expect(f.host.inspect(address)).toMatchObject({ state: 'waiting', taskId: actualId })
    if (stale) {
      // A restored coordination snapshot can point to an earlier task on the same node.
      child.taskId = 'previous-child-task'
      f.coordinator.store.save(run)
    }
    expect(f.host.stop({ projectId: 'p', nodeId: 'main' })?.state).toBe('cancelled')
    expect(f.host.inspect(address)).toMatchObject({
      taskId: actualId,
      state: stale ? 'waiting' : 'cancelled'
    })
    expect(f.coordinator.store.owner('p', 'main')).toBeNull()
  })
  it('does not repeat completed specialists while a collaborative child waits for a human', async () => {
    const f = fixture({ human: true })
    const first = await f.host.run(input)
    expect(first.task.state).toBe('waiting')
    expect(f.count().executions).toBe(4)
    const child = first.task.children![1],
      waiting = f.host.inspect({ projectId: 'p', nodeId: child.nodeId })!
    await submitTestSelection(f.host,child.nodeId,'human-child')
    const resumed = await f.host.run({
      ...input,
      nodeId: child.nodeId,
      action: 'continue', humanConfirmed: 'gui' as const,
      eventId: 'human-child',
      expectedTaskId: child.taskId,
      expectedWaitRevision: waiting.waitRevision
    })
    await f.publish(child.nodeId, resumed)
    const continuation = {
      ...input,
      action: 'continue' as const, humanConfirmed: 'gui' as const,
      eventId: 'human-main',
      expectedTaskId: first.task.taskId,
      expectedWaitRevision: first.task.waitRevision
    }
    const accepted = f.host.run(continuation)
    await expect(f.host.run(continuation)).rejects.toMatchObject({ code: 'AGENT_TASK_BUSY' })
    await expect(f.host.run({ ...continuation, eventId: 'competing-event' }))
      .rejects.toMatchObject({ code: 'RESUME_CONFLICT' })
    const done = await accepted
    const {historicalReplay,...historical}=await f.host.run(continuation)
    expect(historicalReplay).toBe(true);expect(historical).toEqual(done)
    await expect(f.host.run({ ...continuation, expectedWaitRevision: first.task.waitRevision + 1 }))
      .rejects.toMatchObject({ code: 'RESUME_CONFLICT' })
    expect(done.task.state).toBe('completed')
    expect(f.count().executions).toBe(4)
  })
  it('rejects forged output, unready or foreign dispatch, and undeclared state transitions before execution', async () => {
    for (const options of [
      {
        coordinate: async (): Promise<CoordinationDecision> => ({
          kind: 'dispatch',
          nodeId: 'second',
          goal: 'fake',
          completion: 'fake',
          inputs: []
        })
      },
      {
        coordinate: async (): Promise<CoordinationDecision> => ({
          kind: 'finish',
          outputs: [
            { assetId: 'fake', versionId: 'fake', sourceNodeId: 'fake', sourcePortId: 'out-text' }
          ]
        })
      },
      { brokenState: true }
    ]) {
      const f = fixture(options)
      await expect(f.host.run(input)).rejects.toThrow()
      expect(f.count().executions).toBe(0)
      expect(f.coordinator.inspect({ projectId: 'p', nodeId: 'main' })?.state).toBe('blocked')
    }
  })
  it('COO-08 rejects a second coordinator whose authorized scope overlaps a waiting coordinator', async () => {
    const entered = deferred(),
      release = deferred()
    const f = fixture({
      coordinate: async () => {
        entered.resolve()
        await release.promise
        return { kind: 'wait' }
      }
    })
    const firstConfig = JSON.parse(f.byId.main.props.config)
    firstConfig.interactionMode = 'collaborative'
    f.byId.main.props.config = JSON.stringify(firstConfig)
    f.file.nodes.find((node) => node.id === 'main')!.params.config = f.byId.main.props.config
    const running = f.host.run(input)
    await entered.promise

    const mainShape = structuredClone(f.byId.main),
      stateShape = structuredClone(f.byId.state),
      mainConfig = JSON.parse(mainShape.props.config) as Record<string, unknown> & {
        allowedNodeIds: string[]
        relations: object[]
      }
    mainShape.id = 'main-overlap'
    mainShape.props.title = 'main-overlap'
    mainConfig.allowedNodeIds = ['first']
    mainConfig.relations = [
      {
        relationId: 'state-overlap',
        kind: 'observes',
        sourceNodeId: 'main-overlap',
        targetNodeId: 'state-overlap'
      }
    ]
    mainShape.props.config = JSON.stringify(mainConfig)
    stateShape.id = 'state-overlap'
    const shapes = (f.file.tldrawSnapshot as { store: Record<string, typeof mainShape> }).store
    shapes['main-overlap'] = mainShape
    shapes['state-overlap'] = stateShape

    const mainNode = structuredClone(f.file.nodes.find((node) => node.id === 'main')!),
      stateNode = structuredClone(f.file.nodes.find((node) => node.id === 'state')!)
    mainNode.id = 'main-overlap'
    mainNode.title = 'main-overlap'
    mainNode.params.config = mainShape.props.config
    stateNode.id = 'state-overlap'
    stateNode.title = 'state-overlap'
    f.file.nodes.push(mainNode, stateNode)

    const competing = new FlowCoordinatorHost(
      f.db,
      (projectId) => (projectId === 'p' ? f.file : null),
      () => true,
      f.host,
      async () => {
        throw new Error('OVERLAPPING_COORDINATOR_MODEL_SHOULD_NOT_START')
      },
      async () => {
        throw new Error('OVERLAPPING_COORDINATOR_PUBLICATION_SHOULD_NOT_START')
      }
    )
    let firstResult!: FlowAgentReply
    try {
      await expect(
        competing.run({
          ...input,
          nodeId: 'main-overlap',
          requestId: 'flow-overlap',
          traceId: 'overlap-trace'
        })
      ).rejects.toMatchObject({ code: 'FLOW_CONTROL_OCCUPIED' })
    } finally {
      release.resolve()
      firstResult = await running
    }
    expect(firstResult.task.state).toBe('waiting')
    await expect(
      competing.run({
        ...input,
        nodeId: 'main-overlap',
        requestId: 'flow-overlap-after-wait',
        eventId: 'overlap-after-wait',
        traceId: 'overlap-after-wait-trace'
      })
    ).rejects.toMatchObject({ code: 'FLOW_CONTROL_OCCUPIED' })
    expect(f.coordinator.inspect({ projectId: 'p', nodeId: 'main' })?.state).toBe('waiting')
    expect(f.coordinator.store.owner('p', 'first')).toBe('flow-1')
    expect(
      f.db.prepare('SELECT COUNT(*) AS n FROM flow_coordination_runs WHERE project_id=?').get('p')
    ).toEqual({ n: 1 })

    f.db
      .prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)')
      .run('other-project', 'isolated-other-project')

    const otherFile = structuredClone(f.file)
    otherFile.meta = { ...otherFile.meta, id: 'other-project', name: 'isolated-other-project' }
    f.files.set('other-project', otherFile)
    const otherShapes = (otherFile.tldrawSnapshot as { store: Record<string, typeof mainShape> })
      .store
    delete otherShapes.main.meta.agentTask
    delete otherShapes.main.meta.nodeRun
    delete otherShapes.main.meta.nodeResult
    const otherCoordinator = new FlowCoordinatorHost(
      f.db,
      (projectId) => (projectId === 'other-project' ? otherFile : null),
      () => true,
      f.host,
      async () => ({
        decide: async () => {
          throw new Error('OTHER_PROJECT_SPECIALIST_SHOULD_NOT_START')
        },
        coordinate: async () => ({ kind: 'wait' })
      }),
      async () => {
        throw new Error('OTHER_PROJECT_PUBLICATION_SHOULD_NOT_START')
      }
    )
    const otherProjectReply = await otherCoordinator.run({
      ...input,
      projectId: 'other-project',
      requestId: 'other-project-flow',
      traceId: 'other-project-trace',
      spanId: 'other-project-span'
    })

    expect(firstResult.task.state).toBe('waiting')
    expect(otherProjectReply.task.state).toBe('waiting')
    expect(f.coordinator.store.latest('p', 'main')?.state).toBe('waiting')
    expect(otherCoordinator.store.latest('other-project', 'main')?.state).toBe('waiting')
    expect(f.coordinator.store.owner('p', 'first')).toBe('flow-1')
    expect(otherCoordinator.store.owner('other-project', 'first')).toBe('other-project-flow')
    expect(
      f.db.prepare('SELECT COUNT(*) AS n FROM flow_coordination_runs WHERE node_id=?').get('main')
    ).toEqual({ n: 2 })
  })
  it.each([
    ['a specialist-owned processor', 'process-first'],
    ['a node outside the project', 'other-project-node']
  ])('COO-08 blocks dispatch to %s before creating a child command', async (_label, nodeId) => {
    const f = fixture({
      coordinate: async (): Promise<CoordinationDecision> => ({
        kind: 'dispatch',
        nodeId,
        goal: 'outside authorized coordinator scope',
        completion: 'must never run',
        inputs: []
      })
    })
    await expect(f.host.run(input)).rejects.toThrow()
    expect(f.coordinator.store.latest('p', 'main')?.state).toBe('blocked')
    expect(f.count().executions).toBe(0)
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_commands').get()).toEqual({ n: 0 })
  })
  it('CFG-05 never rebinds a deleted authorized node ID to a same-title replacement', async () => {
    const replacementId = 'replacement-first'
    const f = fixture({
      coordinate: async (): Promise<CoordinationDecision> => ({
        kind: 'dispatch',
        nodeId: replacementId,
        goal: 'must not inherit the deleted node permission',
        completion: 'must never run',
        inputs: []
      })
    })
    const snapshot = f.file.tldrawSnapshot as { store: Record<string, typeof f.byId.first> }
    const oldShape = snapshot.store.first
    const oldNode = f.file.nodes.find((node) => node.id === 'first')!
    delete snapshot.store.first
    f.file.nodes = f.file.nodes.filter((node) => node.id !== 'first')
    const replacementShape = structuredClone(oldShape)
    replacementShape.id = replacementId
    snapshot.store[replacementId] = replacementShape
    const replacementNode = structuredClone(oldNode)
    replacementNode.id = replacementId
    f.file.nodes.push(replacementNode)

    expect(replacementShape.props.title).toBe(oldShape.props.title)
    expect(JSON.parse(f.byId.main.props.config).allowedNodeIds).toContain('first')
    expect(JSON.parse(f.byId.main.props.config).allowedNodeIds).not.toContain(replacementId)
    await expect(f.host.run(input)).rejects.toMatchObject({
      code: 'FLOW_NODE_MISSING',
      phase: 'scope'
    })

    expect(f.coordinator.store.latest('p', 'main')).toBeNull()
    expect(f.count().executions).toBe(0)
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_commands').get()).toEqual({ n: 0 })
  })
  it('holds control occupancy, preserves publication failure facts, and never dispatches again after cancellation', async () => {
    const f = fixture({ publicationFails: true })
    await expect(f.host.run(input)).rejects.toThrow()
    expect(f.count().executions).toBe(2)
    expect(() =>
      f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'process-second' })
    ).toThrow('FLOW_CONTROL_OCCUPIED')
    await expect(
      f.host.run({ ...input, nodeId: 'second', requestId: 'manual-race' })
    ).rejects.toThrow('FLOW_CONTROL_OCCUPIED')
    f.host.stop({ projectId: 'p', nodeId: 'main' })
    expect(f.coordinator.inspect({ projectId: 'p', nodeId: 'main' })?.state).toBe('cancelled')
    expect((await f.host.run(input)).task.state).toBe('cancelled')
    expect(f.count().executions).toBe(2)
  })
  it('pauses dispatch after a current model call, then continues without replay or refunding the decision budget', async () => {
    let pause!: () => void
    const availableInputVersions: string[][] = []
    const f = fixture({
      coordinate: async (ctx) => {
        availableInputVersions.push(
          ctx.available.map((candidate) => candidate.inputs[0]?.versionId ?? '')
        )
        if (!ctx.completed.length) pause()
        return ctx.available.length
          ? {
              kind: 'dispatch',
              nodeId: ctx.available[0].nodeId,
              goal: 'process',
              completion: 'two calls',
              inputs: ctx.available[0].inputs
            }
          : { kind: 'finish', outputs: ctx.completed.at(-1)!.outputs }
      }
    })
    pause = () => {
      f.host.pause({ projectId: 'p', nodeId: 'main' })
      // Renderer continuation saves the waiting task metadata, advancing graphVersion while
      // leaving the locked coordination scope and its actual inputs unchanged.
      f.file.meta.graphVersion++
    }
    const waiting = await f.host.run(input)
    expect(waiting.task.state).toBe('waiting')
    expect(f.count().executions).toBe(0)
    expect(f.coordinator.store.overview('p', 'main')).toMatchObject({
      paused: true, canResumeDispatch: true, waitRevision: waiting.task.waitRevision
    })
    const receipt = {
      projectId: 'p', nodeId: 'main', action: 'unpause' as const,
      expectedTaskId: waiting.task.taskId, expectedState: 'waiting' as const,
      expectedWaitRevision: waiting.task.waitRevision
    }
    expect(() => f.host.controlDispatch({ ...receipt, expectedTaskId: 'old' }))
      .toThrow('RESUME_CONFLICT')
    expect(() => f.host.controlDispatch({ ...receipt, expectedWaitRevision: receipt.expectedWaitRevision + 1 }))
      .toThrow('RESUME_CONFLICT')
    expect(() => f.host.controlDispatch({ ...receipt, expectedState: 'running' }))
      .toThrow('RESUME_CONFLICT')
    expect(() => f.host.controlDispatch({ ...receipt, nodeId: 'state' })).toThrow()
    expect(f.count().executions).toBe(0)
    pause = () => {}
    const done = await f.host.run({
      ...input,
      action: 'continue', dispatchResume: true,
      eventId: 'pause-resume',
      expectedTaskId: waiting.task.taskId,
      expectedWaitRevision: waiting.task.waitRevision
    })
    expect(done.task).toMatchObject({ state: 'completed', paused: false })
    expect(done.task.decisions).toBe(4)
    expect(f.count().executions).toBe(4)
    expect(availableInputVersions[1]).toEqual(availableInputVersions[0])
  })


  it('unpauses the same active dispatch through stale in-memory checkpoints', async () => {
    const entered = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    const f = fixture({
      coordinate: async (ctx) => {
        entered.resolve()
        await proceed.promise
        return ctx.available.length
          ? { kind: 'dispatch', nodeId: ctx.available[0].nodeId, goal: 'process',
              completion: 'two calls', inputs: ctx.available[0].inputs }
          : { kind: 'finish', outputs: ctx.completed.at(-1)!.outputs }
      }
    })
    const completion = f.host.run(input)
    try {
      await entered.promise
      const run = f.coordinator.store.latest('p', 'main')!
      const request = {
        projectId: 'p', nodeId: 'main', expectedTaskId: run.taskId,
        expectedWaitRevision: run.waitRevision, expectedState: 'running' as const
      }
      expect(f.host.controlDispatch({ ...request, action: 'pause' })).toMatchObject({ paused: true })
      f.coordinator.store.save(run)
      expect(f.host.inspect(request)?.paused).toBe(true)
      expect(f.host.controlDispatch({ ...request, action: 'unpause' })).toMatchObject({ paused: false })
      f.coordinator.store.save(run)
      expect(f.host.inspect(request)?.paused).toBe(false)
    } finally { proceed.resolve() }
    expect((await completion).task.state).toBe('completed')
    expect(f.count().executions).toBe(4)
  })

  it('does not turn an existing human wait into dispatch-only continuation or approval', async () => {
    const f = fixture({ coordinate: async () => ({ kind: 'wait' }) })
    const conf = JSON.parse(f.byId.main.props.config)
    conf.interactionMode = 'collaborative'
    f.byId.main.props.config = JSON.stringify(conf)
    const waiting = (await f.host.run(input)).task
    expect(waiting.state).toBe('waiting')
    const scope = { projectId: 'p', nodeId: 'main', expectedTaskId: waiting.taskId,
      expectedWaitRevision: waiting.waitRevision }
    const control = { ...scope, expectedState: 'waiting' as const }
    expect(f.host.controlDispatch({ ...control, action: 'pause' })).toMatchObject({ paused: true })
    const revision = f.coordinator.store.latest('p', 'main')!.revision
    expect(f.coordinator.store.overview('p', 'main')).toMatchObject({ canResumeDispatch: false, paused: true })
    const request = { ...input, ...scope, action: 'continue', eventId: 'resume-without-decision',
      dispatchResume: true }
    await expect(f.host.run(request)).rejects.toThrow('FLOW_DISPATCH_REQUIRES_RECHECK')
    await expect(f.host.run({ ...request, humanConfirmed: 'gui' })).rejects.toThrow()
    expect(f.host.controlDispatch({ ...control, action: 'unpause' })).toMatchObject({ paused: false, state: 'waiting' })
    expect(f.coordinator.store.latest('p', 'main')).toMatchObject({ revision, waitRevision: waiting.waitRevision })
    expect(f.count().executions).toBe(0)
  })

})

describe('本轮依赖的投递边界', () => {
  it.each([1, 2])('S10: 并发上限 %i 下，下游在新上游交付前不冻结历史版本', async (limit) => {
    const offered: string[][] = []
    const f = fixture({
      coordinate: async (ctx) => {
        offered.push(ctx.available.map((step) => step.nodeId))
        if (!ctx.available.length)
          return { kind: 'finish', outputs: ctx.completed.find((c) => c.nodeId === 'second')!.outputs }
        // 有多个候选时故意尝试反序分派；存在依赖时不能同时对模型可见。
        if (limit === 2 && ctx.available.length > 1) {
          const decision = await parallelDecision(ctx)
          if (decision.kind === 'dispatch-many') decision.assignments.reverse()
          return decision
        }
        const x = ctx.available[0]
        return { kind: 'dispatch', nodeId: x.nodeId, goal: x.goal, completion: '交付', inputs: x.inputs }
      }
    })
    const config = JSON.parse(f.byId.main.props.config)
    config.maxParallelTasks = limit
    f.byId.main.props.config = JSON.stringify(config)
    f.file.nodes.find((node) => node.id === 'main')!.params.config = f.byId.main.props.config
    expect((await f.host.run(input)).task.state).toBe('completed')
    f.byId.material.props.text = 'next-input'
    f.file.nodes.find((node) => node.id === 'material')!.content = { kind: 'text', text: 'next-input' }
    f.file.meta.graphVersion++
    offered.length = 0
    const current = await f.host.run({ ...input, requestId: 'flow-2' })
    expect(offered).toEqual([['first'], ['second'], []])
    expect(current.task.state).toBe('completed')
    for (const key of ['first', 'second']) {
      expect(String(f.byId[key].meta.nodeResult)).toContain('next-input')
    }
    expect(JSON.stringify(current.outputs)).toContain('next-input')
  })

  it('S10: 经处理器传递的依赖阻断候选；共享目标且无依赖的分支仍可交由队列排队', () => {
    const edges = [['write-a', 'middle'], ['middle', 'read-b']].map(([from, to]) => ({
      id: from, from: { nodeId: from, portId: 'out' }, to: { nodeId: to, portId: 'in' }
    }))
    const scopes = new Map([
      ['a', new Set(['a', 'write-a'])],
      ['b', new Set(['b', 'read-b'])],
      ['c', new Set(['c', 'write-a'])]
    ])
    expect(readyAssignmentIds({ edges }, scopes)).toEqual(['a', 'c'])
    scopes.delete('a')
    expect(readyAssignmentIds({ edges }, scopes)).toEqual(['c'])
    scopes.delete('c')
    expect(readyAssignmentIds({ edges }, scopes)).toEqual(['b'])
  })

  it('S19: 两个独立专业节点的提交身份与来源独立', async () => {
    const f = fixture({ parallel: true })
    const first = await f.host.run({ ...input, nodeId: 'first', requestId: 'flow-1-first' })
    const second = await f.host.run({ ...input, nodeId: 'second', requestId: 'flow-1-second' })
    expect([first.task.state, second.task.state]).toEqual(['completed', 'completed'])
    const before = f.count()
    const replay = await f.host.run({ ...input, nodeId: 'second', requestId: 'flow-1-second' })
    expect(replay.task.taskId).toEqual(second.task.taskId)
    expect(f.count()).toEqual(before)
  })
})

function parallelDecision(ctx: CoordinationContext): Promise<CoordinationDecision> {
  return Promise.resolve(
    ctx.available.length >= 2 && ctx.available.length <= (ctx.maxParallelTasks ?? 1)
      ? {
          kind: 'dispatch-many',
          assignments: ctx.available.map((item) => ({
            nodeId: item.nodeId,
            goal: item.goal,
            inputs: item.inputs,
            completion: '交付真实固定成果'
          }))
        }
      : { kind: 'finish', outputs: ctx.completed.at(-1)!.outputs }
  )
}

function extendParallelFixture(f: ReturnType<typeof fixture>, branchCount: number): void {
  const names = ['third', 'fourth'].slice(0, branchCount - 2)
  for (const name of names) {
    const targetId = `process-${name}`
    const agentShape = {
      ...structuredClone(f.byId.first),
      id: name,
      props: {
        ...f.byId.first.props,
        title: name,
        config: JSON.stringify({
          ...JSON.parse(f.byId.first.props.config),
          allowedNodeIds: [targetId]
        })
      },
      meta: {} as Record<string, unknown>
    }
    const targetShape = {
      ...structuredClone(f.byId['process-first']),
      id: targetId,
      props: { ...f.byId['process-first'].props, title: targetId },
      meta: {} as Record<string, unknown>
    }
    f.byId[name] = agentShape
    f.byId[targetId] = targetShape
    f.file.tldrawSnapshot.store[name] = agentShape
    f.file.tldrawSnapshot.store[targetId] = targetShape
    f.file.nodes.push(
      {
        ...structuredClone(f.file.nodes.find((node) => node.id === 'first')!),
        id: name,
        params: { config: agentShape.props.config }
      },
      {
        ...structuredClone(f.file.nodes.find((node) => node.id === 'process-first')!),
        id: targetId,
        params: { config: targetShape.props.config }
      }
    )
    f.file.edges.push(
      {
        id: `edge-material-${name}`,
        from: { nodeId: 'material', portId: 'out-text' },
        to: { nodeId: name, portId: 'in-text' }
      },
      {
        id: `edge-material-${targetId}`,
        from: { nodeId: 'material', portId: 'out-text' },
        to: { nodeId: targetId, portId: 'in-value' }
      }
    )
  }
  const config = JSON.parse(f.byId.main.props.config)
  config.allowedNodeIds = ['first', 'second', ...names]
  config.maxParallelTasks = branchCount
  f.byId.main.props.config = JSON.stringify(config)
  f.file.nodes.find((node) => node.id === 'main')!.params.config = f.byId.main.props.config
}
function addProcessorFixture(
  f: ReturnType<typeof fixture>,
  nodeId: string,
  config: object = { operation: 'pass' }
): void {
  const processorShape = {
    ...structuredClone(f.byId['process-first']),
    id: nodeId,
    props: { ...f.byId['process-first'].props, title: nodeId, config: JSON.stringify(config) },
    meta: {} as Record<string, unknown>
  }
  const processorNode = {
    ...structuredClone(f.file.nodes.find((node) => node.id === 'process-first')!),
    id: nodeId,
    title: nodeId,
    params: { config: processorShape.props.config }
  }
  f.byId[nodeId] = processorShape
  f.file.tldrawSnapshot.store[nodeId] = processorShape
  f.file.nodes.push(processorNode)
}

function submitCurrentHuman(
  f: ReturnType<typeof fixture>,
  nodeId: string,
  submissionId: string,
  text: string
): void {
  const target = f.byId[nodeId]
  const instance = HumanTaskInstanceSchema.parse(JSON.parse(String(target.meta.humanTask)))
  expect(instance.binding).toBeDefined()
  const result = admitHumanTaskSubmission(target, {
    submissionId, expectedRevision: instance.revision, binding: instance.binding,
    value: { kind: 'text', text }
  })
  if (!result.ok) throw new Error(result.code)
  target.meta.humanTaskPending = JSON.stringify(result.pending)
}

function addHumanTaskFixture(
  f: ReturnType<typeof fixture>,
  nodeId: string,
  sourceNodeId: string,
  sourcePortId = 'out-text'
): void {
  const humanShape = {
    ...structuredClone(f.byId.material),
    id: nodeId,
    props: {
      ...f.byId.material.props,
      nodeType: 'human-task',
      title: nodeId,
      text: '提交人工成果',
      config: JSON.stringify({ schemaVersion: 1, outputType: 'text', instructions: '提交人工成果' })
    },
    meta: {} as Record<string, unknown>
  }
  const humanNode = {
    ...structuredClone(f.file.nodes.find((node) => node.id === 'material')!),
    id: nodeId,
    type: 'human-task' as const,
    title: nodeId,
    params: { config: humanShape.props.config },
    content: { kind: 'text' as const, text: '提交人工成果' },
    ports: []
  }
  humanNode.ports = flowTargetPorts(humanNode)
  f.byId[nodeId] = humanShape
  f.file.tldrawSnapshot.store[nodeId] = humanShape
  f.file.nodes.push(humanNode)
  f.file.edges.push({
    id: `edge-${sourceNodeId}-${nodeId}`,
    from: { nodeId: sourceNodeId, portId: sourcePortId },
    to: { nodeId, portId: 'in-text' }
  })
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
describe('bounded parallel coordination', () => {
  it('PAR-02 rejects a one-assignment dispatch-many batch before starting any child', async () => {
    let reduced = false
    const f = fixture({
      parallel: true,
      coordinate: async (ctx) => {
        const decision = await parallelDecision(ctx)
        if (decision.kind === 'dispatch-many' && !reduced) {
          reduced = true
          return { ...decision, assignments: decision.assignments.slice(0, 1) }
        }
        return decision
      }
    })

    await expect(f.host.run(input)).rejects.toThrow(/Too small/)
    expect(f.coordinator.store.latest('p', 'main')!.children).toHaveLength(0)
    expect(f.count().executions).toBe(0)
  })

  it('saves both intents before effects and actually overlaps independent tasks', async () => {
    const both = deferred(),
      entered = new Set<string>()
    const f = fixture({
      parallel: true,
      coordinate: parallelDecision,
      deliveryDuring: async (id) => {
        const run = f.coordinator.store.latest('p', 'main')!
        expect(run.children).toHaveLength(2)
        expect(run.children.every((child) => child.inputs.length > 0 && child.taskId)).toBe(true)
        entered.add(id)
        if (entered.size === 2) both.resolve()
        await both.promise
      }
    })
    const reply = await f.host.run(input)
    expect(reply.task.state).toBe('completed')
    expect(reply.task.children?.map((child) => child.state)).toEqual(['completed', 'completed'])
    expect(f.count()).toEqual({ executions: 4, modelCalls: 2 })
    expect(f.coordinator.store.latest('p', 'main')!.controlSteps).toBe(1)
  })
  it('runs four independent branches together under the bounded cap', async () => {
    const both = deferred(),
      entered = new Set<string>()
    const f = fixture({
      parallel: true,
      coordinate: parallelDecision,
      deliveryDuring: async (id) => {
        const run = f.coordinator.store.latest('p', 'main')!
        expect(run.children).toHaveLength(4)
        entered.add(id)
        if (entered.size === 4) both.resolve()
        await both.promise
      }
    })
    extendParallelFixture(f, 4)
    const reply = await f.host.run(input)
    expect(reply.task.state).toBe('completed')
    expect(reply.task.children?.map((child) => child.state)).toEqual([
      'completed',
      'completed',
      'completed',
      'completed'
    ])
    expect(entered).toEqual(
      new Set(['process-first', 'process-second', 'process-third', 'process-fourth'])
    )
    expect(f.count()).toEqual({ executions: 8, modelCalls: 2 })
    expect(f.coordinator.store.latest('p', 'main')!.controlSteps).toBe(3)
  })
  it.each([2, 3, 4])('runs %i independent branches in bounded waves without rejection', async (branchCount) => {
    let active = 0,
      maxActive = 0
    const f = fixture({
      parallel: true,
      coordinate: async (ctx) =>
        ctx.available.length >= 2
          ? {
              kind: 'dispatch-many',
              assignments: ctx.available.map((item) => ({
                nodeId: item.nodeId,
                goal: item.goal,
                inputs: item.inputs,
                completion: '交付真实固定成果'
              }))
            }
          : { kind: 'finish', outputs: ctx.completed.at(-1)!.outputs },
      deliveryDuring: async () => {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 5))
        active--
      }
    })
    extendParallelFixture(f, branchCount)
    const config = JSON.parse(f.byId.main.props.config)
    config.maxParallelTasks = 2
    f.byId.main.props.config = JSON.stringify(config)
    f.file.nodes.find((node) => node.id === 'main')!.params.config = f.byId.main.props.config
    const reply = await f.host.run(input)
    expect(reply.task.state).toBe('completed')
    expect(reply.task.children).toHaveLength(branchCount)
    expect(reply.task.children?.every((child) => child.state === 'completed')).toBe(true)
    expect(maxActive).toBeLessThanOrEqual(2)
    expect(f.count().executions).toBe(branchCount * 2)
  })

  it('PAR-02 rejects a five-assignment batch above the four-task cap before any child is reserved', async () => {
    const f = fixture({
      parallel: true,
      coordinate: async (ctx) => {
        const decision = await parallelDecision(ctx)
        if (decision.kind !== 'dispatch-many') throw new Error('missing batch')
        return {
          ...decision,
          assignments: [...decision.assignments, { ...decision.assignments[0]!, nodeId: 'fifth' }]
        }
      }
    })
    extendParallelFixture(f, 4)

    await expect(f.host.run(input)).rejects.toThrow(/Too big/)
    expect(f.count().executions).toBe(0)
    expect(f.coordinator.store.latest('p', 'main')!.children).toHaveLength(0)
  })

  it.each(['disabled', 'duplicate', 'invalid-input', 'budget'] as const)(
    'rejects the entire %s batch without starting any child',
    async (kind) => {
      const f = fixture({
        parallel: true,
        coordinate: async (ctx) => {
          const decision = await parallelDecision(ctx)
          if (decision.kind !== 'dispatch-many') throw new Error('missing batch')
          if (kind === 'duplicate') decision.assignments[1] = decision.assignments[0]
          if (kind === 'invalid-input')
            decision.assignments[1].inputs = [
              { ...decision.assignments[1].inputs[0], versionId: 'forged' }
            ]
          return decision
        }
      })
      const cfg = JSON.parse(f.byId.main.props.config)
      if (kind === 'disabled') delete cfg.maxParallelTasks
      if (kind === 'budget') cfg.maxSteps = 1
      f.byId.main.props.config = JSON.stringify(cfg)
      f.file.nodes.find((node) => node.id === 'main')!.params.config = f.byId.main.props.config
      await expect(f.host.run(input)).rejects.toThrow()
      expect(f.count().executions).toBe(0)
      const rejected = f.coordinator.store.latest('p', 'main')!
      expect(rejected.children).toHaveLength(0)
      expect(rejected.decisions).toBe(1)
    }
  )
  it('queues shared target assignments in dispatch order and releases the next branch only at terminal', async () => {
    const entered = deferred(),
      release = deferred(),
      order: string[] = []
    const f = fixture({
      parallel: true,
      coordinate: parallelDecision,
      deliveryDuring: async (_nodeId, taskId) => {
        const run = f.coordinator.store.latest('p', 'main')!
        if (taskId === run.children[0]?.taskId) {
          order.push('first-start')
          entered.resolve()
          await release.promise
          order.push('first-terminal')
        } else if (taskId === run.children[1]?.taskId) order.push('second-start')
      }
    })
    const secondConfig = JSON.parse(f.byId.second.props.config)
    secondConfig.allowedNodeIds = ['process-first']
    f.byId.second.props.config = JSON.stringify(secondConfig)
    f.file.nodes.find((node) => node.id === 'second')!.params.config = f.byId.second.props.config

    const pending = f.host.run(input)
    await entered.promise
    await new Promise((done) => setTimeout(done, 20))
    expect(order).not.toContain('second-start')
    release.resolve()

    const reply = await pending
    expect(reply.task.state).toBe('completed')
    expect(reply.task.children?.map((child) => child.state)).toEqual(['completed', 'completed'])
    expect(order.indexOf('first-terminal')).toBeLessThan(order.indexOf('second-start'))
  })
  it('restores a shared target queue after a waiting child and continues only after that child completes', async () => {
    const f = fixture({ parallel: true, human: true, coordinate: parallelDecision })
    const sharedTargetConfig = JSON.parse(f.byId.second.props.config)
    sharedTargetConfig.allowedNodeIds = ['process-first']
    sharedTargetConfig.interactionMode = 'autonomous'
    f.byId.second.props.config = JSON.stringify(sharedTargetConfig)
    f.file.nodes.find((node) => node.id === 'second')!.params.config = f.byId.second.props.config
    const firstConfig = JSON.parse(f.byId.first.props.config)
    firstConfig.interactionMode = 'collaborative'
    f.byId.first.props.config = JSON.stringify(firstConfig)
    f.file.nodes.find((node) => node.id === 'first')!.params.config = f.byId.first.props.config

    const waiting = await f.host.run(input)
    expect(waiting.task.state).toBe('waiting')
    expect(waiting.task.children?.map((child) => child.state)).toEqual(['waiting', 'queued'])
    expect(waiting.task).toMatchObject({ waitReason: 'human', waitKind: 'human' })
    expect(f.count().executions).toBe(2)
    const reconciled = await f.coordinator.run({
      ...input,
      action: 'reconcile',
      eventId: 'shared-queue-reconcile',
      expectedTaskId: waiting.task.taskId,
      expectedWaitRevision: waiting.task.waitRevision
    })
    expect(reconciled.task.state).toBe('waiting')
    expect(reconciled.task.children?.map((child) => child.state)).toEqual(['waiting', 'queued'])

    const child = f.host.inspect({ projectId: 'p', nodeId: 'first' })!
    await submitTestSelection(f.host,'first','queue-continue')
    const completed = await f.host.run({
      ...input,
      nodeId: 'first',
      action: 'continue', humanConfirmed: 'gui' as const,
      requestId: 'shared-queue-child-continue',
      eventId: 'shared-queue-child-continue',
      expectedTaskId: child.taskId,
      expectedWaitRevision: child.waitRevision
    })
    expect(completed.task.state).toBe('completed')
    const resumed = await f.host.run({
      ...input,
      action: 'continue', humanConfirmed: 'gui' as const,
      requestId: 'shared-queue-root-continue',
      eventId: 'shared-queue-root-continue',
      expectedTaskId: waiting.task.taskId,
      expectedWaitRevision: reconciled.task.waitRevision
    })
    expect(resumed.task.state).toBe('completed')
    expect(resumed.task.children?.map((item) => item.state)).toEqual(['completed', 'completed'])
    expect(f.count().executions).toBe(4)
  })
  it('PER-03 drains four shared-target branches without starvation across repeated bounded waves', async () => {
    let activeDeliveries = 0,
      maxActiveDeliveries = 0
    const deliveryOrder: string[] = []
    const firstDeliveryOrder: string[] = []
    const firstDeliveryAt = new Map<string, number>()
    const waitSamples: Array<{ wave: number; nodeId: string; taskId: string; waitMs: number }> = []
    const childTaskIdsByWave: string[][] = []
    let waveStartedAt = 0
    const f = fixture({
      parallel: true,
      human: true,
      coordinate: parallelDecision,
      deliveryDuring: async (targetNodeId, taskId) => {
        if (targetNodeId !== 'process-first') throw new Error('unexpected target')
        activeDeliveries++
        maxActiveDeliveries = Math.max(maxActiveDeliveries, activeDeliveries)
        deliveryOrder.push(taskId)
        if (!firstDeliveryAt.has(taskId)) {
          firstDeliveryAt.set(taskId, performance.now())
          firstDeliveryOrder.push(taskId)
        }
        await new Promise((resolve) => setTimeout(resolve, 1))
        activeDeliveries--
      }
    })
    extendParallelFixture(f, 4)
    for (const nodeId of ['second', 'third', 'fourth']) {
      const config = JSON.parse(f.byId[nodeId].props.config)
      config.allowedNodeIds = ['process-first']
      config.interactionMode = 'autonomous'
      f.byId[nodeId].props.config = JSON.stringify(config)
      f.file.nodes.find((node) => node.id === nodeId)!.params.config = config
    }
    const firstConfig = JSON.parse(f.byId.first.props.config)
    firstConfig.interactionMode = 'collaborative'
    f.byId.first.props.config = JSON.stringify(firstConfig)
    f.file.nodes.find((node) => node.id === 'first')!.params.config = firstConfig

    const waveTaskIds: string[] = []
    for (let wave = 0; wave < 4; wave++) {
      const startedAt = Date.now()
      waveStartedAt = performance.now()
      const waiting = await f.host.run({
        ...input,
        requestId: `per03-wave-${wave}-start`,
        traceId: `per03-wave-${wave}-start-trace`,
        spanId: `per03-wave-${wave}-start-span`
      })
      expect(waiting.task.state).toBe('waiting')
      expect(waiting.task.children?.map((child) => child.state)).toEqual([
        'waiting',
        'queued',
        'queued',
        'queued'
      ])
      expect(waiting.task.children?.map((child) => child.nodeId)).toEqual([
        'first',
        'second',
        'third',
        'fourth'
      ])
      childTaskIdsByWave.push((waiting.task.children ?? []).map((child) => child.taskId))
      waveTaskIds.push(waiting.task.taskId)

      const reconciled = await f.coordinator.run({
        ...input,
        action: 'reconcile',
        requestId: `per03-wave-${wave}-reconcile`,
        eventId: `per03-wave-${wave}-reconcile`,
        expectedTaskId: waiting.task.taskId,
        expectedWaitRevision: waiting.task.waitRevision
      })
      expect(reconciled.task.children?.map((child) => child.state)).toEqual([
        'waiting',
        'queued',
        'queued',
        'queued'
      ])

      const child = f.host.inspect({ projectId: 'p', nodeId: 'first' })!
      await submitTestSelection(f.host,'first','per03-child-'+wave)
      const childDone = await f.host.run({
        ...input,
        nodeId: 'first',
        action: 'continue', humanConfirmed: 'gui' as const,
        requestId: `per03-wave-${wave}-child-continue`,
        eventId: `per03-wave-${wave}-child-continue`,
        expectedTaskId: child.taskId,
        expectedWaitRevision: child.waitRevision
      })
      expect(childDone.task.state).toBe('completed')

      const completed = await f.host.run({
        ...input,
        action: 'continue', humanConfirmed: 'gui' as const,
        requestId: `per03-wave-${wave}-root-continue`,
        eventId: `per03-wave-${wave}-root-continue`,
        expectedTaskId: waiting.task.taskId,
        expectedWaitRevision: reconciled.task.waitRevision
      })
      expect(completed.task.state).toBe('completed')
      expect(completed.task.children?.map((child) => child.state)).toEqual([
        'completed',
        'completed',
        'completed',
        'completed'
      ])
      for (const child of waiting.task.children ?? []) {
        const firstDelivery = firstDeliveryAt.get(child.taskId)
        expect(firstDelivery, `missing first delivery for ${child.nodeId}`).toBeDefined()
        waitSamples.push({
          wave,
          nodeId: child.nodeId,
          taskId: child.taskId,
          waitMs: Math.max(0, firstDelivery! - waveStartedAt)
        })
      }
      expect(f.count().executions).toBe((wave + 1) * 8)
      expect(Date.now() - startedAt).toBeLessThan(10000)
      expect(activeDeliveries).toBe(0)
      expect(() =>
        f.ledger.assertNodeAvailable({ projectId: 'p', nodeId: 'process-first' })
      ).not.toThrow()
    }
    expect(new Set(waveTaskIds).size).toBe(4)
    expect(deliveryOrder).toHaveLength(32)
    expect(firstDeliveryOrder).toEqual(childTaskIdsByWave.flat())
    expect(maxActiveDeliveries).toBe(1)
    expect(f.deliveryErrors).toEqual([])

    const orderedWaits = waitSamples.map((sample) => sample.waitMs).sort((a, b) => a - b)
    const percentile = (fraction: number): number =>
      orderedWaits[Math.max(0, Math.ceil(orderedWaits.length * fraction) - 1)] ?? 0
    const distribution = {
      sampleCount: waitSamples.length,
      minMs: orderedWaits[0] ?? 0,
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      maxMs: orderedWaits.at(-1) ?? 0,
      samples: waitSamples
    }
    expect(distribution.sampleCount).toBe(16)
    expect(Number.isFinite(distribution.p95Ms)).toBe(true)
    if (process.env.CANVAS_PER03_WAIT_REPORT) {
      await writeFile(process.env.CANVAS_PER03_WAIT_REPORT, JSON.stringify(distribution, null, 2))
    }
  })
  it('preserves a successful sibling when the other branch fails', async () => {
    const f = fixture({ parallel: true, coordinate: parallelDecision })
    const original = f.host.runAssignment.bind(f.host)
    vi.spyOn(f.host, 'runAssignment').mockImplementation((request, ...args) =>
      request.nodeId === 'second'
        ? Promise.reject(new Error('isolated failure'))
        : original(request, ...args)
    )
    await expect(f.host.run(input)).rejects.toThrow('isolated failure')
    const run = f.coordinator.store.latest('p', 'main')!
    expect(run.state).toBe('blocked')
    expect(run.children.map((child) => child.state)).toEqual(['completed', 'blocked'])
    expect(run.children[0].outputs).toHaveLength(1)
    expect(f.byId.first.meta.nodeResult).toBeTruthy()
  })
  it('reconciles a completed parallel sibling beside an unconfirmed child without replaying either branch', async () => {
    const f = fixture({ parallel: true, coordinate: parallelDecision })
    const original = f.host.runAssignment.bind(f.host)
    vi.spyOn(f.host, 'runAssignment').mockImplementation((request, ...args) =>
      request.nodeId === 'second'
        ? Promise.reject(new Error('worker exited before its checkpoint was confirmed'))
        : original(request, ...args)
    )
    await expect(f.host.run(input)).rejects.toThrow(
      'worker exited before its checkpoint was confirmed'
    )
    const run = f.coordinator.store.latest('p', 'main')!
    expect(run.state).toBe('blocked')
    expect(run.children.map((child) => child.state)).toEqual(['completed', 'blocked'])
    expect(f.byId.first.meta.nodeResult).toBeTruthy()
    expect(f.byId.second.meta.nodeResult).toBeUndefined()
    const before = f.count()
    const reconciled = await f.host.run({
      ...input,
      action: 'reconcile',
      requestId: 'reconcile-mixed-parallel-facts',
      eventId: 'reconcile-mixed-parallel-facts',
      expectedTaskId: run.taskId,
      expectedWaitRevision: run.waitRevision
    })
    expect(reconciled.task.state).toBe('blocked')
    expect(reconciled.task.children?.map((child) => child.state)).toEqual(['completed', 'blocked'])
    expect(reconciled.task.recovery).toEqual({
      reasons: ['FLOW_TASK_CHECKPOINT_UNCONFIRMED'],
      canRestore: false
    })
    expect(f.byId.first.meta.nodeResult).toBeTruthy()
    expect(f.byId.second.meta.nodeResult).toBeUndefined()
    expect(f.count()).toEqual(before)
  })
  it('stops both in-flight branches and ignores late replies', async () => {
    const both = deferred(),
      release = deferred(),
      entered = new Set<string>()
    const f = fixture({
      parallel: true,
      coordinate: parallelDecision,
      deliveryDuring: async (id) => {
        entered.add(id)
        if (entered.size === 2) both.resolve()
        await release.promise
      }
    })
    const running = f.host.run(input)
    await both.promise
    const stopped = f.host.stop({ projectId: 'p', nodeId: 'main' })!
    expect(stopped.state).toBe('cancelled')
    expect(stopped.children?.every((child) => child.state === 'cancelled')).toBe(true)
    release.resolve()
    expect((await running).task.state).toBe('cancelled')
    expect(f.byId.first.meta.nodeResult).toBeUndefined()
    expect(f.byId.second.meta.nodeResult).toBeUndefined()
    expect(f.count().modelCalls).toBe(1)
    const saved = f.coordinator.store.latest('p', 'main')!
    const replay = await f.host.run({
      ...input,
      action: 'reconcile',
      eventId: 'reconcile-stop',
      expectedTaskId: saved.taskId,
      expectedWaitRevision: saved.waitRevision
    })
    expect(replay.task.state).toBe('cancelled')
    expect(f.count().modelCalls).toBe(1)
  })
  it('emits one cancelled terminal event when stop races an in-flight abort', async () => {
    const entered = deferred(),
      release = deferred(),
      events: DiagnosticsEventInput[] = []
    const f = fixture({
      parallel: true,
      coordinate: parallelDecision,
      deliveryDuring: async () => {
        entered.resolve()
        await release.promise
      }
    })
    setGatewayEventSink({
      emit: (event) => {
        if (event) events.push(event)
      }
    })
    const running = f.host.run(input)
    await entered.promise
    const stopped = f.host.stop({ projectId: 'p', nodeId: 'main' })!
    expect(stopped.state).toBe('cancelled')
    release.resolve()
    expect((await running).task.state).toBe('cancelled')
    const terminals = events.filter((event) =>
      ['agent.coordination.cancelled', 'agent.coordination.completed', 'agent.coordination.failed'].includes(event.event)
    )
    expect(terminals.map((event) => event.event)).toEqual(['agent.coordination.cancelled'])
    expect(terminals[0]?.status).toBe('cancelled')
  })

  it.each([false, true])(
    'collects a completed sibling while another child waits (review wait: %s)',
    async (reviewWait) => {
      const f = fixture({ parallel: true, human: true, coordinate: parallelDecision })
      // Both branches deliberately wait so completion can arrive in reverse order.
      const config = JSON.parse(f.byId.first.props.config)
      config.interactionMode = 'collaborative'
      f.byId.first.props.config = JSON.stringify(config)
      f.file.nodes.find((node) => node.id === 'first')!.params.config = f.byId.first.props.config
      const waiting = await f.host.run(input)
      expect(waiting.task.state).toBe('waiting')
      const child = f.host.inspect({ projectId: 'p', nodeId: 'second' })!
      await submitTestSelection(f.host,'second','second-continue')
      await f.host.run({
        ...input,
        nodeId: 'second',
        action: 'continue', humanConfirmed: 'gui' as const,
        requestId: 'second-continue',
        eventId: 'second-continue',
        expectedTaskId: child.taskId,
        expectedWaitRevision: child.waitRevision
      })
      if (reviewWait) vi.spyOn(CoordinatorReviews.prototype, 'step').mockResolvedValue('wait')
      const resumed = await f.host.run({
        ...input,
        action: 'continue', humanConfirmed: 'gui' as const,
        requestId: 'main-continue',
        eventId: 'main-continue',
        expectedTaskId: waiting.task.taskId,
        expectedWaitRevision: waiting.task.waitRevision
      })
      expect(resumed.task.state).toBe('waiting')
      expect(resumed.task.children?.map((child) => child.state)).toEqual(['waiting', 'completed'])
      expect(f.byId.second.meta.nodeResult).toBeTruthy()
      expect(f.count()).toEqual({ executions: 4, modelCalls: 1 })
    }
  )
})

it('stopping a parallel join preserves a sibling that already completed authoritatively', async () => {
  const firstDone = deferred(),
    release = deferred(),
    secondEntered = deferred()
  const f = fixture({ parallel: true, coordinate: parallelDecision })
  const original = f.host.runAssignment.bind(f.host)
  vi.spyOn(f.host, 'runAssignment').mockImplementation(async (request, ...args) => {
    if (request.nodeId === 'second') {
      secondEntered.resolve()
      await release.promise
    }
    const reply = await original(request, ...args)
    if (request.nodeId === 'first') firstDone.resolve()
    return reply
  })
  const pending = f.host.run(input)
  await Promise.all([firstDone.promise, secondEntered.promise])
  const stopped = f.host.stop({ projectId: 'p', nodeId: 'main' })!
  expect(stopped.children?.map((child) => child.state)).toEqual(['completed', 'cancelled'])
  expect(f.coordinator.store.latest('p', 'main')!.children[0].outputs).toHaveLength(1)
  release.resolve()
  expect((await pending).task.state).toBe('cancelled')
  expect(f.count().executions).toBe(2)
  expect(f.byId.first.meta.nodeResult).toBeUndefined()
})
it('restores both completed parallel projections without running another tool or decision', async () => {
  const options = { parallel: true, coordinate: parallelDecision, publicationFails: true }
  const f = fixture(options)
  await expect(f.host.run(input)).rejects.toThrow()
  const run = f.coordinator.store.latest('p', 'main')!
  expect(run.children.map((child) => child.state)).toEqual(['completed', 'completed'])
  const before = f.count()
  options.publicationFails = false
  const restored = await f.host.run({
    ...input,
    action: 'restore',
    requestId: 'restore-both',
    eventId: 'restore-both',
    expectedTaskId: run.taskId,
    expectedWaitRevision: run.waitRevision
  })
  expect(restored.task.state).toBe('waiting')
  expect(f.byId.first.meta.nodeResult).toBeTruthy()
  expect(f.byId.second.meta.nodeResult).toBeTruthy()
  expect(f.count()).toEqual(before)
  const completed = await f.host.run({
    ...input,
    action: 'continue', humanConfirmed: 'gui' as const,
    requestId: 'join-restored',
    eventId: 'join-restored',
    expectedTaskId: run.taskId,
    expectedWaitRevision: restored.task.waitRevision
  })
  expect(completed.task.state).toBe('completed')
  expect(f.count().executions).toBe(4)
})

describe('O4-P3 graph mode execution（声明式图路由，mock 模型）', () => {
  const graphNode = (nodeId: string) => ({
    nodeId,
    title: nodeId,
    participation: 'autonomous' as const,
    kind: 'agent' as const,
    goal: '处理并交付',
    completion: '交付固定成果'
  })
  const seqGraph = FlowGraphSchema.parse({
    schemaVersion: 1,
    graphId: 'g',
    name: '顺序图',
    goal: '先处理再整理',
    nodes: [graphNode('first'), graphNode('second')],
    edges: [
      { from: { nodeId: 'first', portId: 'out-text' }, to: { nodeId: 'second', portId: 'in-text' }, kind: 'data' }
    ],
    entry: 'first',
    exits: ['second']
  })

  const humanPair = (budgets: Record<string, unknown> = {}) => {
    const graph = FlowGraphSchema.parse({
      ...seqGraph,
      nodes: [
        {
          nodeId: 'human',
          title: 'human',
          participation: 'human',
          kind: 'human-task',
          goal: '人工写作',
          completion: '提交文本',
          humanOutputType: 'text'
        },
        {
          nodeId: 'process-first',
          title: '输出',
          participation: 'autonomous',
          kind: 'capability',
          goal: '传递文本',
          completion: '输出文本',
          capability: 'text-pass@1'
        }
      ],
      edges: [
        {
          from: { nodeId: 'human', portId: 'out-text' },
          to: { nodeId: 'process-first', portId: 'in-value' }
        }
      ],
      entry: 'human',
      exits: ['process-first'],
      budgets: { maxSteps: 2, ...budgets }
    })
    const f = fixture({ graph })
    addHumanTaskFixture(f, 'human', 'material')
    f.file.edges = [{ id: 'human-to-exit', ...graph.edges[0] }]
    const config = JSON.stringify({ ...JSON.parse(f.byId.main.props.config), maxSteps: 2 })
    f.byId.main.props.config = config
    f.file.nodes.find((node) => node.id === 'main')!.params.config = config
    const resume = (task: FlowAgentReply['task'], id: string, submit = true) => {
      if (submit) submitCurrentHuman(f, 'human', 'submit-' + id, '已确认')
      return f.host.run({
        ...input,
        action: 'continue',
        requestId: id,
        eventId: id,
        expectedTaskId: task.taskId,
        expectedWaitRevision: task.waitRevision,
        humanConfirmed: 'gui'
      })
    }
    return { ...f, resume }
  }

  it('D2: opening a human step, polling and submitting share one claim', async () => {
    const f = humanPair()
    let { task } = await f.host.run(input)
    expect(task.state).toBe('waiting')
    const atOpen = f.count()
    const saved=f.coordinator.store.latest('p','main')
    const events=()=>f.db.prepare('SELECT count(*) n FROM flow_coordination_events').get()
    const beforeEvents=events()
    for (let i = 0; i < 4; i++) {
      const again = await f.resume(task, 'poll-' + i, false)
      expect(again.task.state).toBe('waiting')
      expect(again.task.decisions).toBe(1)
      expect(f.count()).toEqual(atOpen)
      expect(events()).toEqual(beforeEvents);expect(f.coordinator.store.latest('p','main')).toEqual(saved)
      task = again.task
    }
    const done = await f.resume(task, 'accepted')
    expect(done.task).toMatchObject({ state: 'completed', decisions: 2 })
    expect(f.count().executions).toBe(3)
    expect(
      f.db
        .prepare(
          "SELECT COUNT(*) n FROM flow_commands WHERE target_node_id='human' AND state='committed'"
        )
        .get()
    ).toEqual({ n: 1 })
  })

  it('D2: preflight expired rework again at commit without changing the delivered run', async () => {
    const f = fixture({ graph: seqGraph })
    await f.host.run(input)
    const run = f.coordinator.store.latest('p', 'main')!
    expect(f.coordinator.previewStageRework(input, 'second')?.canRework).toBe(true)
    vi.spyOn(Date, 'now').mockReturnValue(run.deadlineAt! + 1000)
    expect
      .soft(f.coordinator.previewStageRework(input, 'second'))
      .toMatchObject({ canRework: false, blockedReason: 'AGENT_BUDGET_EXHAUSTED' })
    expect.soft(() => f.coordinator.reworkStage(input, 'second')).toThrow('AGENT_BUDGET_EXHAUSTED')
    expect(f.coordinator.store.latest('p', 'main')).toEqual(run)
    expect(f.coordinator.store.owner('p', 'main')).toBeNull()
  })

  it.each(['legacy', 'active', 'capped'])('D2: +601s pure human wait: %s', async (mode) => {
    const f = humanPair(
      mode === 'legacy'
        ? {}
        : { timePolicy: 'active-only-v1', ...(mode === 'capped' ? { maxWallMs: 600_000 } : {}) }
    )
    const { task } = await f.host.run(input)
    const stored = f.coordinator.store.latest('p', 'main')!
    vi.spyOn(Date, 'now').mockReturnValue(stored.startedAt! + 601_000)
    const result = f.resume(task, 'after-wait')
    if (mode === 'active') {
      expect(stored.executionClock?.running).toBe(false)
      expect((await result).task.state).toBe('completed')
      const completed = f.coordinator.store.latest('p', 'main')!
      expect(completed.executionClock?.usedMs).toBeLessThan(600_000)
      expect(completed.executionClock?.running).toBe(false)
    } else {
      await expect(result).rejects.toMatchObject({ code: 'AGENT_BUDGET_EXHAUSTED' })
      expect(f.count().executions).toBe(1)
    }
  })
  it('D2: two overlapping branches use one shared execution interval', async () => {
    const duration = 10_000
    let current = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => current)
    const gate = deferred()
    const entered = new Set<string>()
    const graph = FlowGraphSchema.parse({
      ...seqGraph,
      nodes: [
        {
          nodeId: 'human',
          title: '人工',
          kind: 'human-task',
          participation: 'human',
          goal: '准备文本',
          completion: '交付',
          humanOutputType: 'text'
        },
        ...seqGraph.nodes
      ],
      edges: ['first', 'second'].map((nodeId) => ({
        from: { nodeId: 'human', portId: 'out-text' },
        to: { nodeId, portId: 'in-text' }
      })),
      entry: 'human',
      exits: ['first', 'second'],
      budgets: { timePolicy: 'active-only-v1' }
    })
    const f = fixture({
      graph,
      parallel: true,
      deliveryDuring: async (id) => {
        if (id === 'human') return
        if (!entered.has(id)) {
          entered.add(id)
          if (entered.size === 2) {
            current += duration
            gate.resolve()
          }
          await gate.promise
        }
      }
    })
    addHumanTaskFixture(f, 'human', 'material')
    f.file.edges = f.file.edges.filter((row) => !['first', 'second'].includes(row.to.nodeId))
    f.file.edges.push(
      ...graph.edges.map((edge, index) => ({
        id: 'edge-human-' + index,
        from: edge.from,
        to: edge.to
      }))
    )
    const wait = await f.host.run(input)
    expect(wait.task.state).toBe('waiting')
    submitCurrentHuman(f, 'human', 'parallel-seed', '分享输入')
    current += 601_000
    const done = await f.host.run({
      ...input,
      action: 'continue',
      requestId: 'overlap',
      eventId: 'overlap',
      expectedTaskId: wait.task.taskId,
      expectedWaitRevision: wait.task.waitRevision,
      humanConfirmed: 'gui'
    })
    expect(done.task.state).toBe('completed')
    expect(entered).toEqual(new Set(['process-first', 'process-second']))
    expect(f.coordinator.store.latest('p', 'main')!.executionClock).toMatchObject({
      usedMs: duration,
      running: false
    })
  })

  it('D2: +601s active work may not launch a second specialist', async () => {
    let current = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => current)
    const graph = FlowGraphSchema.parse({ ...seqGraph, budgets: { timePolicy: 'active-only-v1' } })
    const f = fixture({ graph })
    const actual = f.host.runAssignment.bind(f.host)
    const launched: string[] = []
    vi.spyOn(f.host, 'runAssignment').mockImplementation(async (request, ...rest) => {
      launched.push(request.nodeId)
      const reply = await actual(request, ...rest)
      current += 601_000
      return reply
    })
    await expect(f.host.run(input)).rejects.toMatchObject({ code: 'AGENT_BUDGET_EXHAUSTED' })
    expect(launched).toEqual(['first'])
    expect(f.coordinator.store.latest('p', 'main')).toMatchObject({
      state: 'failed',
      executionClock: { usedMs: 600_000, running: false }
    })
  })

  it('D2: legacy budget keys are unchanged and explicit wall bounds require the new policy', () => {
    expect(seqGraph.budgets).toEqual({ maxSteps: 12, maxActiveMs: 600000, maxLoopIterations: 8 })
    expect(FlowGraphSchema.safeParse({ ...seqGraph, budgets: { maxWallMs: 1 } }).success).toBe(false)
    const graph = FlowGraphSchema.parse({
      ...seqGraph, budgets: { timePolicy: 'active-only-v1', maxWallMs: 86_400_000 }
    })
    const compiled = compileFlowGraph(graph)
    const coordinator = compiled.nodes.find((node) => node.id === compiled.coordinatorNodeId)!
    expect(JSON.parse(coordinator.config).graph.budgets).toEqual(graph.budgets)
  })

  it('D2: reopening saved waiting and unclosed intervals does not renew the active budget', async () => {
    const f = humanPair({ timePolicy: 'active-only-v1' })
    const at = Date.now()
    const time = vi.spyOn(Date, 'now').mockReturnValue(at)
    await f.host.run(input)
    const reopen = (source: Database.Database) => {
      const db = new Database(source.serialize())
      dbs.push(db)
      return { db, store: new CoordinationStore(db) }
    }
    const resumed = reopen(f.db)
    const waiting = resumed.store.latest('p', 'main')!
    expect(waiting.executionClock).toMatchObject({ running: false, usedMs: 0 })
    time.mockReturnValue(at + 601_000)
    waiting.state = 'running'
    resumed.store.save(waiting)
    expect(waiting.deadlineAt).toBe(at + 1_201_000)
    const recovered = reopen(resumed.db)
    time.mockReturnValue(at + 1_202_000)
    const interrupted = recovered.store.latest('p', 'main')!
    interrupted.state = 'blocked'
    recovered.store.save(interrupted)
    expect(interrupted.executionClock).toMatchObject({ running: false, usedMs: 600_000 })
  })

  it('D2: a historical start cannot replace the active owner or expose the last specialist', async () => {
    const f = fixture({ graph: seqGraph })
    const first = await f.host.run(input)
    expect(first.task.state).toBe('completed')
    const secondId = 'second-run'
    const entered = deferred(),
      release = deferred()
    const actual = f.host.runAssignment.bind(f.host)
    vi.spyOn(f.host, 'runAssignment').mockImplementation(async (request, ...rest) => {
      if (request.nodeId === 'first') {
        entered.resolve()
        await release.promise
      }
      return actual(request, ...rest)
    })
    const second = f.host.run({ ...input, requestId: secondId })
    try {
      await entered.promise
      const expert = { projectId: 'p', nodeId: 'second' }
      expect.soft(f.host.inspect(expert)).toBeNull()
      expect.soft(f.host.collaboration(expert)).toBeNull()
      const oldTask = first.task.children!.find((item) => item.nodeId === expert.nodeId)!
      await expect(
        f.host.cooperate({
          ...expert,
          taskId: oldTask.taskId,
          action: 'note',
          revision: 0,
          waitRevision: 0,
          eventId: 'late-note',
          text: '不得写入前一轮'
        })
      ).rejects.toMatchObject({ code: 'RESUME_CONFLICT' })
      const before = f.count()
      const replay = await f.host.run({ ...input, traceId: 'retry' })
      expect(replay).toMatchObject({ historicalReplay: true, task: first.task, refs: first.refs })
      await expect(f.host.run({ ...input, routedInputEdgeIds: ['changed'] })).rejects.toMatchObject(
        { code: 'REQUEST_ID_CONFLICT' }
      )
      expect(f.count()).toEqual(before)
      expect(f.coordinator.store.owner('p', 'main')).toBe(secondId)
      expect(f.coordinator.store.latest('p', 'main')?.taskId).toBe(secondId)
    } finally {
      release.resolve()
      expect((await second).task.state).toBe('completed')
    }
    expect(await f.host.run(input)).toMatchObject({ historicalReplay: true, refs: first.refs })
    expect(f.coordinator.store.latest('p', 'main')?.taskId).toBe(secondId)
  })

  it('D2: resume identity is the event and intent, not a new trace or transport request', async () => {
    const f = humanPair()
    const { task } = await f.host.run(input)
    const accepted = await f.resume(task, 'apply')
    const replay = {
      ...input,
      action: 'continue' as const,
      requestId: 'transport-2',
      traceId: 'retry',
      eventId: 'apply',
      expectedTaskId: task.taskId,
      expectedWaitRevision: task.waitRevision,
      humanConfirmed: 'gui' as const
    }
    const {historicalReplay,...original}=await f.host.run(replay)
    expect(historicalReplay).toBe(true);expect(original).toEqual(accepted)
    await expect(f.host.run({ ...replay, contextMaterial: 'changed' })).rejects.toMatchObject({
      code: 'RESUME_CONFLICT'
    })
    await expect(f.host.run({ ...replay, routedInputEdgeIds: ['changed'] })).rejects.toMatchObject({
      code: 'RESUME_CONFLICT'
    })
    const current = await f.host.run({ ...input, requestId: 'next' })
    expect(current.task.state).toBe('waiting')
    const measurements = f.count()
    expect(await f.host.run(replay)).toMatchObject({ ...accepted, historicalReplay: true })
    await expect(f.host.run({ ...replay, eventId: 'never-seen' })).rejects.toMatchObject({
      code: 'RESUME_CONFLICT'
    })
    expect(f.count()).toEqual(measurements)
    expect(f.coordinator.store.owner('p', 'main')).toBe('next')
  })

  it('D2: damaged timing cannot replace a terminal state or keep its scope occupied', async () => {
    const f = humanPair({ timePolicy: 'active-only-v1' })
    const { task } = await f.host.run(input)
    f.db
      .prepare(
        "UPDATE flow_coordination_runs SET body_json=json_set(body_json,'$.executionClock.usedMs',-1) WHERE project_id=? AND task_id=?"
      )
      .run('p', task.taskId)
    await expect(f.resume(task, 'invalid-clock')).rejects.toMatchObject({
      code: 'AGENT_BUDGET_EXHAUSTED'
    })
    expect(f.coordinator.store.latest('p', 'main')).toMatchObject({
      state: 'failed',
      code: 'AGENT_BUDGET_EXHAUSTED'
    })
    expect(f.coordinator.store.owner('p', 'main')).toBeNull()
    expect(f.count().executions).toBe(1)
  })

  it('compiles explicit Agent bindings and runs the compiled specialist configs', async () => {
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'compiled-run',
      name: '编译运行',
      goal: '验证 compile→run',
      nodes: [
        {
          nodeId: 'process-first', title: 'process-first', participation: 'autonomous',
          kind: 'capability', capability: 'text-pass@1', goal: '准备材料', completion: '输出'
        },
        {
          ...graphNode('first'),
          modelDefinitionId: 'fixture',
          tools: [{ id: 'node.execute', version: '1' }],
          allowedNodeIds: ['process-first']
        },
        {
          ...graphNode('second'),
          modelDefinitionId: 'fixture',
          tools: [{ id: 'node.execute', version: '1' }],
          allowedNodeIds: ['process-first']
        },
        {
          nodeId: 'process-second', title: 'process-second', participation: 'autonomous',
          kind: 'capability', capability: 'text-pass@1', goal: '固化成果', completion: '输出'
        }
      ],
      edges: [
        {
          from: { nodeId: 'process-first', portId: 'out-value' },
          to: { nodeId: 'first', portId: 'in-text' },
          kind: 'data'
        },
        {
          from: { nodeId: 'first', portId: 'out-text' },
          to: { nodeId: 'second', portId: 'in-text' },
          kind: 'data'
        },
        {
          from: { nodeId: 'second', portId: 'out-text' },
          to: { nodeId: 'process-second', portId: 'in-value' },
          kind: 'data'
        }
      ],
      entry: 'process-first',
      exits: ['process-second']
    })
    const compiled = compileFlowGraph(graph)
    expect(compiled.runnable).toBe(true)
    const f = fixture({ graph })
    f.file.edges = [
      { id: 'edge-material-process', from: { nodeId: 'material', portId: 'out-text' }, to: { nodeId: 'process-first', portId: 'in-value' } },
      { id: 'edge-process-first', from: { nodeId: 'process-first', portId: 'out-value' }, to: { nodeId: 'first', portId: 'in-text' } },
      { id: 'edge-first-second', from: { nodeId: 'first', portId: 'out-text' }, to: { nodeId: 'second', portId: 'in-text' } },
      { id: 'edge-second-process', from: { nodeId: 'second', portId: 'out-text' }, to: { nodeId: 'process-second', portId: 'in-value' } }
    ]
    for (const [semanticId, shapeId] of [['first', 'first'], ['second', 'second']] as const) {
      const parsed = JSON.parse(compiled.nodes.find((node) => node.id === `shape:${semanticId}`)!.config)
      parsed.allowedNodeIds = parsed.allowedNodeIds.map((id: string) => id.replace(/^shape:/, ''))
      const config = JSON.stringify(parsed)
      f.byId[shapeId].props.config = config
      f.file.nodes.find((node) => node.id === shapeId)!.params.config = config
    }
    const done = await f.host.run(input)
    expect(done.task.state).toBe('completed')
    expect(f.count().modelCalls).toBe(0)
    expect(f.count().executions).toBe(6)
  })

  it('propagates one absolute graph deadline into each specialist task budget', async () => {
    const entered = deferred(),
      release = deferred()
    const graph = FlowGraphSchema.parse({
      ...seqGraph,
      budgets: { maxSteps: 12, maxActiveMs: 5000, maxLoopIterations: 8 }
    })
    const f = fixture({
      graph,
      deliveryDuring: async () => {
        entered.resolve()
        await release.promise
      }
    })
    const running = f.host.run(input)
    await entered.promise
    const run = f.coordinator.store.latest('p', 'main')!
    expect(run.deadlineAt! - run.startedAt!).toBe(5000)
    const row = f.db.prepare(
      "SELECT snapshot_json FROM flow_agent_tasks WHERE project_id='p' AND agent_node_id='first'"
    ).get() as { snapshot_json: string }
    const child = JSON.parse(row.snapshot_json) as { maxActiveMs: number }
    expect(child.maxActiveMs).toBeGreaterThan(0)
    expect(child.maxActiveMs).toBeLessThanOrEqual(5000)
    release.resolve()
    expect((await running).task.state).toBe('completed')
  })

  it('顺序图路由端到端完成，且不调用主控决策模型', async () => {
    const f = fixture({ graph: seqGraph })
    const preview = {
      state: 'committed', nodes: [{ id: 'main' }, { id: 'first' }, { id: 'second' }]
    } as import('../src/shared/agent-flow/flow-graph-compiler').FlowGraphPreview
    const committedScopeHash = graphCanvasScopeHash(f.file, preview)
    f.byId.main.meta.flowBuildId = 'version-test'
    f.db.prepare('INSERT INTO flow_builds (project_id,node_id,build_id,body_json,source) VALUES (?,?,?,?,?)')
      .run('p', 'main', 'version-test', JSON.stringify({ ...preview, committedScopeHash }), 'graph')
    const original = f.byId.first.props.text
    f.byId.first.props.text = 'changed draft'
    await expect(f.host.run(input)).rejects.toMatchObject({ code: 'FLOW_CANVAS_DIVERGED' })
    expect(f.count().executions).toBe(0)
    expect(f.coordinator.store.latest('p', 'main')).toBeNull()
    f.byId.first.props.text = original
    const done = await f.host.run(input)
    expect(done.task.state).toBe('completed')
    expect(f.count().modelCalls).toBe(0)
    expect(f.count().executions).toBe(4)
    expect(f.byId.first.meta.nodeResult).toBeTruthy()
    expect(f.byId.second.meta.nodeResult).toBeTruthy()
  })

  it('图模式协调器在人工采纳后重新分派等待中的 Agent 子节点', async () => {
    const f = fixture({ graph: seqGraph, human: true })
    const waiting = await f.host.run(input)
    expect(waiting.task.state).toBe('waiting')
    const child = waiting.task.children!.find((item) => item.nodeId === 'second')!
    const childWait = f.host.inspect({ projectId: 'p', nodeId: 'second' })!
    expect(childWait.state).toBe('waiting')
    const view = f.host.collaboration({ projectId: 'p', nodeId: 'second' })!
    const confirmed = await f.host.cooperate({
      projectId: 'p',
      nodeId: 'second',
      taskId: child.taskId,
      waitRevision: childWait.waitRevision,
      revision: view.revision,
      eventId: 'graph-child-submit',
      action: 'submit',
      text: 'accept',
      accepted: true
    })
    expect(confirmed.task.humanDecisionPending).toEqual({
      gateId: childWait.humanGate?.gateId,
      taskId: childWait.taskId,
      waitRevision: childWait.waitRevision,
      action: 'approve',
      state: 'pending-resume',
      coordinatorNodeId: 'main',
      coordinatorTaskId: waiting.task.taskId
    })
    const done = await f.host.run({
      ...input,
      action: 'continue' as const,
      humanConfirmed: 'gui' as const,
      eventId: 'graph-main-human',
      expectedTaskId: waiting.task.taskId,
      expectedWaitRevision: waiting.task.waitRevision
    })
    expect(done.task.state).toBe('completed')
    expect(f.count().executions).toBe(4)
    expect(f.byId.second.meta.nodeResult).toBeTruthy()
  })

  it.each(['first', 'second'])('BL-05: accepts generated graph with third node connected to %s', async (parent) => {
    const graph = FlowGraphSchema.parse({
      ...seqGraph,
      nodes: [...seqGraph.nodes, graphNode('third')],
      edges: [...seqGraph.edges, {
        from: { nodeId: parent, portId: 'out-text' },
        to: { nodeId: 'third', portId: 'in-text' }
      }],
      exits: parent === 'first' ? ['second', 'third'] : ['third']
    })
    const f = fixture({ graph, thirdAgent: true, parallel: true })
    expect((await f.host.run(input)).task.state).toBe('completed')
    expect(f.count().modelCalls).toBe(0)
    expect(f.count().executions).toBe(6)
  })

  it('blocks rework while an affected child task is still active', async () => {
    const f = fixture({ graph: seqGraph })
    await f.host.run(input)
    const run = f.coordinator.store.latest('p', 'main')!
    run.children.find((child) => child.nodeId === 'second')!.state = 'waiting'
    f.coordinator.store.save(run)
    const impact = f.coordinator.previewStageRework({ projectId: 'p', nodeId: 'main' }, 'second')
    expect(impact?.activeChildCount).toBe(1)
    expect(impact?.canRework).toBe(false)
    expect(impact?.blockedReason).toBe('FLOW_STAGE_REWORK_ACTIVE_CHILD')
  })

  it('从图中间返工时保留独立分支，旧交付留在历史', async () => {
    const graph = FlowGraphSchema.parse({
      ...seqGraph,
      nodes: [...seqGraph.nodes, graphNode('third')],
      edges: [...seqGraph.edges, {
        from: { nodeId: 'first', portId: 'out-text' },
        to: { nodeId: 'third', portId: 'in-text' }
      }],
      exits: ['second', 'third']
    })
    const f = fixture({ graph, thirdAgent: true, parallel: true })
    expect((await f.host.run(input)).task.state).toBe('completed')
    const identity = { projectId: 'p', nodeId: 'main' }
    const original = f.coordinator.store.latest('p', 'main')!
    const impact = f.coordinator.previewStageRework(identity, 'second')
    expect(impact?.willRerunStages.map((item) => item.nodeId)).toEqual(['second'])
    expect(impact?.keptDeliveries).toBe(2)
    const pending = f.coordinator.reworkStage(identity, 'second')
    expect(pending.state).toBe('waiting')
    const result = await f.host.run({
      ...input,
      action: 'continue',
      requestId: 'graph-rework',
      eventId: 'graph-rework-continue',
      expectedTaskId: pending.taskId,
      expectedWaitRevision: pending.waitRevision
    })
    expect(result.task.state).toBe('completed')
    const completed = f.coordinator.store.latest('p', 'main')!
    for (const id of ['first', 'third']) {
      expect(completed.children.find((child) => child.nodeId === id))
        .toEqual(original.children.find((child) => child.nodeId === id))
    }
    expect(completed.reworkHistory?.map(({ nodeId, stale }) => ({ nodeId, stale })))
      .toEqual([{ nodeId: 'second', stale: true }])
  })

  it('图模式拒绝 state-machine 图节点（状态机由协调器派生，不作可分派图节点）', async () => {
    const badGraph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'g',
      name: '含状态机节点',
      goal: 'x',
      nodes: [
        graphNode('first'),
        { nodeId: 'second', title: 'second', participation: 'autonomous', kind: 'state-machine', goal: 'x', completion: 'x' }
      ],
      edges: [
        { from: { nodeId: 'first', portId: 'out-text' }, to: { nodeId: 'second', portId: 'in-text' }, kind: 'data' }
      ],
      entry: 'first',
      exits: ['second']
    })
    const f = fixture({ graph: badGraph })
    await expect(f.host.run(input)).rejects.toMatchObject({ code: 'FLOW_GRAPH_NODE_KIND_UNSUPPORTED' })
  })

  it('循环节点达 maxIterations 强制退出并完成（迭代各自独立任务）', async () => {
    const loopGraph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'g',
      name: '循环图',
      goal: '重复整理直到达标或达上限',
      nodes: [
        graphNode('first'),
        {
          ...graphNode('second'),
          loop: {
            maxIterations: 2,
            exitCondition: [
              { kind: 'output-field', stageKey: 'second', path: 'text', op: 'equals', value: 'done' }
            ]
          }
        }
      ],
      edges: [
        { from: { nodeId: 'first', portId: 'out-text' }, to: { nodeId: 'second', portId: 'in-text' }, kind: 'data' }
      ],
      entry: 'first',
      exits: ['second']
    })
    const f = fixture({ graph: loopGraph })
    const done = await f.host.run(input)
    expect(done.task.state).toBe('completed')
    expect(f.count().modelCalls).toBe(0)
    // first 一次任务（2 次执行）+ second 两轮迭代（各 2 次执行）= 6
    expect(f.count().executions).toBe(6)
    const run = f.coordinator.store.latest('p', 'main')!
    expect(run.loopIterations?.second).toBe(2)
  })

  it('BL-11 子图循环：三节点 body 跑满上限后退出，每轮独立 taskId', async () => {
    const subgraphLoop = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'g',
      name: '子图循环',
      goal: '三节点循环体跑满两轮',
      nodes: [
        {
          nodeId: 'first',
          title: 'first',
          participation: 'autonomous',
          kind: 'agent',
          goal: '处理并交付',
          completion: '交付固定成果',
          loop: {
            body: ['first', 'second', 'third'],
            maxIterations: 2,
            exitCondition: [
              {
                kind: 'output-field',
                stageKey: 'third',
                path: 'text',
                op: 'equals',
                value: '__never__'
              }
            ]
          }
        },
        {
          nodeId: 'second',
          title: 'second',
          participation: 'autonomous',
          kind: 'agent',
          goal: '第二段',
          completion: '交付第二段'
        },
        {
          nodeId: 'third',
          title: 'third',
          participation: 'autonomous',
          kind: 'agent',
          goal: '第三段',
          completion: '交付第三段'
        }
      ],
      edges: [
        { from: { nodeId: 'first', portId: 'out-text' }, to: { nodeId: 'second', portId: 'in-text' }, kind: 'data' },
        { from: { nodeId: 'second', portId: 'out-text' }, to: { nodeId: 'third', portId: 'in-text' }, kind: 'data' },
        { from: { nodeId: 'third', portId: 'out-text' }, to: { nodeId: 'first', portId: 'in-text' }, kind: 'data' }
      ],
      entry: 'first',
      exits: ['third']
    })
    const f = fixture({ graph: subgraphLoop, thirdAgent: true })
    const done = await f.host.run(input)
    expect(done.task.state).toBe('completed')
    expect(f.count().modelCalls).toBe(0)
    const run = f.coordinator.store.latest('p', 'main')!
    expect(run.loopIterations?.first).toBe(2)
    const secondRound = run.children.filter((child) => child.nodeId === 'second')
    const thirdRound = run.children.filter((child) => child.nodeId === 'third')
    expect(secondRound.map((child) => child.round)).toEqual([1, 2])
    expect(thirdRound.map((child) => child.round)).toEqual([1, 2])
    // 每轮使用独立 taskId（不与上一轮历史复用）。
    const taskIds = run.children.map((child) => child.taskId)
    expect(new Set(taskIds).size).toBe(taskIds.length)
  })
  it('capability v1 循环按轮次生成新 taskId 并执行真实命令', async () => {
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'capability-v1-loop',
      name: '能力单节点循环',
      goal: '验证能力节点两轮独立执行',
      nodes: [{
        nodeId: 'process-first', title: 'process-first', participation: 'autonomous',
        kind: 'capability', capability: 'text-pass@1', goal: '处理', completion: '输出',
        loop: {
          maxIterations: 2,
          exitCondition: [{ kind: 'output-field', stageKey: 'process-first', path: 'text', op: 'equals', value: '__never__' }]
        }
      }],
      edges: [],
      entry: 'process-first',
      exits: ['process-first']
    })
    const f = fixture({ graph })
    const done = await f.host.run(input)
    expect(done.task.state).toBe('completed')
    const run = f.coordinator.store.latest('p', 'main')!
    expect(run.loopIterations?.['process-first']).toBe(2)
    expect(run.children.map((child) => child.round)).toEqual([1, 2])
    expect(new Set(run.children.map((child) => child.taskId)).size).toBe(2)
    expect(f.count().executions).toBe(2)
  })

  it('human-task v1 循环每轮等待独立提交并生成新 taskId', async () => {
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'human-v1-loop',
      name: '人工单节点循环',
      goal: '验证人工节点两轮独立提交',
      nodes: [{
        nodeId: 'human', title: 'human', participation: 'human', kind: 'human-task',
        humanOutputType: 'text', goal: '提交人工成果', completion: '输出人工文本',
        loop: {
          maxIterations: 2,
          exitCondition: [{ kind: 'output-field', stageKey: 'human', path: 'text', op: 'equals', value: '__never__' }]
        }
      }],
      edges: [],
      entry: 'human',
      exits: ['human']
    })
    const f = fixture({ graph })
    addHumanTaskFixture(f, 'human', 'material')
    let waiting = await f.host.run(input)
    expect(waiting.task.state).toBe('waiting')
    expect(f.coordinator.store.latest('p', 'main')!.loopIterations?.human).toBe(1)
    for (const round of [1, 2]) {
      submitCurrentHuman(f, 'human', `human-loop-${round}`, `人工第 ${round} 轮`)
      waiting = await f.host.run({
        ...input,
        action: 'continue',
        requestId: `human-loop-continue-${round}`,
        eventId: `human-loop-event-${round}`,
        expectedTaskId: waiting.task.taskId,
        expectedWaitRevision: waiting.task.waitRevision,
        humanConfirmed: 'gui'
      })
      expect(waiting.task.state).toBe(round === 1 ? 'waiting' : 'completed')
    }
    const run = f.coordinator.store.latest('p', 'main')!
    expect(run.loopIterations?.human).toBe(2)
    expect(run.children.map((child) => child.round)).toEqual([1, 2])
    expect(new Set(run.children.map((child) => child.taskId)).size).toBe(2)
    expect(f.count().executions).toBe(4)
  })

  it('capability 作为 v2 循环载体时每轮使用独立任务并正常落定', async () => {
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'capability-v2-carrier',
      name: '能力子图循环载体',
      goal: '验证能力载体两轮独立执行',
      nodes: [{
        nodeId: 'process-first', title: 'process-first', participation: 'autonomous',
        kind: 'capability', capability: 'text-pass@1', goal: '处理', completion: '输出',
        loop: {
          body: ['process-first'],
          maxIterations: 2,
          exitCondition: [{ kind: 'output-field', stageKey: 'process-first', path: 'text', op: 'equals', value: '__never__' }]
        }
      }],
      edges: [{ from: { nodeId: 'process-first', portId: 'out-value' }, to: { nodeId: 'process-first', portId: 'in-value' }, kind: 'data' }],
      entry: 'process-first',
      exits: ['process-first']
    })
    const f = fixture({ graph })
    const done = await f.host.run(input)
    expect(done.task.state).toBe('completed')
    const run = f.coordinator.store.latest('p', 'main')!
    expect(run.loopIterations?.['process-first']).toBe(2)
    expect(run.children.map((child) => child.round)).toEqual([1, 2])
    expect(new Set(run.children.map((child) => child.taskId)).size).toBe(2)
    expect(f.count().executions).toBe(2)
  })

  // Compiles legal contracts and drives the real isolated coordinator and ledger.
  // Only local deterministic command fixture and model are supplied, never real approvals.
  function mountRoutingGraph(graph: ReturnType<typeof FlowGraphSchema.parse>, firstValue: string,
    options: { skipCommand?: (id: string, taskId: string) => boolean; specialistDecide?: AgentModelPort['decide']; publicationFails?: boolean } = {}) {
    const compiled = compileFlowGraph(graph)
    expect(compiled.runtimeErrors, JSON.stringify(compiled.runtimeErrors)).toEqual([])
    const f = fixture({graph, ...options})
    for (const n of graph.nodes) {
      if (n.kind === 'agent') continue
      const compiledNode = compiled.nodes.find(c => c.id === `shape:${n.nodeId}`)!
      if (!f.byId[n.nodeId]) addProcessorFixture(f,n.nodeId)
      const target = f.file.nodes.find(x => x.id === n.nodeId)!
      target.type = compiledNode.type as CanvasNode['type']
      target.contractVersion = compiledNode.contractVersion
      target.params.config = compiledNode.config
      target.ports = flowTargetPorts(target)
      Object.assign(f.byId[n.nodeId].props,{nodeType: compiledNode.type, config: compiledNode.config,
        text: n.nodeId === graph.entry ? firstValue : compiledNode.text})
    }
    f.file.edges = graph.edges.map((e,i) => ({id: `edge-${i}`,from:e.from,to:e.to}))
    return f
  }

  async function afterColdReopen(f: ReturnType<typeof fixture>, graph: ReturnType<typeof FlowGraphSchema.parse>,
    audit: (reopened: ReturnType<typeof fixture>) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(),'flow-v2-restart-'))
    try {
      const path = join(dir,'isolated.sqlite')
      await f.db.backup(path)
      await writeFile(join(dir,'canvas.json'),JSON.stringify(f.file))
      f.db.close()
      const reopened=fixture({graph,restoreFrom:path})
      const serialized=JSON.parse(await readFile(join(dir,'canvas.json'),'utf8'))
      Object.assign(reopened.file,serialized)
      Object.assign(reopened.byId,serialized.tldrawSnapshot.store)
      reopened.file.tldrawSnapshot={...serialized.tldrawSnapshot,store:reopened.byId}
      try {await audit(reopened)} finally {reopened.db.close()}
    } finally {await rm(dir,{recursive:true,force:true})}
  }

  function publicationXorGraph() {
    const ids = ['process-first', 'b', 'c']
    const edge = (from: string, to: string) => ({kind:'data', from:{nodeId:from,portId:'out-value'},
      to:{nodeId:to,portId:to==='first'?'in-text':'in-value'}})
    return FlowGraphSchema.parse({ schemaVersion:1,graphId:'f01-xor', name:'XOR',goal:'choose one',
      nodes:[...ids.map(nodeId=>({nodeId, title:nodeId,kind:'capability',capability:'text-pass@1',
        participation:'autonomous', goal:'pass value',completion:'one result'})), {...graphNode('first'),modelDefinitionId:'fixture',allowedNodeIds:['process-first']}],
      entry:'process-first', exits:['first'], edges:[{...edge('process-first','b'),condition:[{kind:'output-field',stageKey:'process-first',
        path:'text',op:'equals',value:'left'}]}, {...edge('process-first','c'),otherwise:true},
        edge('b','first'),edge('c','first')]})
  }
  it.each(['left', 'right'])('F01/F02 XOR converges on the same optional port exactly once: %s', async (choice) => {
    const graph=publicationXorGraph()
    const f = mountRoutingGraph(graph, choice)
    const dispatch = vi.spyOn(f.host,'executeNodeCommand')
    const agentJobs = vi.spyOn(f.host,'runAssignment')
    const result = await f.host.run(input)
    expect(result.task.state).toBe('completed')
    expect(dispatch.mock.calls.map(([c])=>c.targetNodeId)).toEqual(['process-first', choice==='left'?'b':'c'])
    expect(agentJobs.mock.calls.map(([r])=>r.nodeId)).toEqual(['first'])
    const saved = new CoordinationStore(f.db).byTask('p',result.task.taskId)!
    expect(saved.skippedNodeIds).toEqual([choice === 'left'?'c':'b'])
    expect(saved.outputs).toEqual(saved.children.find(child => child.nodeId==='first')!.outputs)
  })

  it('restores the frozen XOR receiver route after a real database close/reopen and a lost publication',async()=>{
    const graph=publicationXorGraph()
    const f=mountRoutingGraph(graph,'left',{publicationFails:true})
    await expect(f.host.run(input)).rejects.toThrow()
    const broken=f.coordinator.store.latest('p','main')!
    const edge=f.file.edges.find(e=>e.from.nodeId==='b'&&e.to.nodeId==='first')!
    const original=f.publicationGrants.at(-1)!
    expect(original).toMatchObject({nodeId:'first',inputEdges:[edge]})
    await afterColdReopen(f,graph,async reopened=>{
      const child=reopened.coordinator.store.byTask('p',broken.taskId)!.children.find(c=>c.nodeId==='first')!
      expect(child.taskId).toBe(original.taskId)
      expect(child.publicationInputEdges).toEqual([edge])
      const before=reopened.count()
      const recovery=await reopened.host.run({...input,action:'restore',requestId:'restore-route',
        eventId:'restore-route',expectedTaskId:broken.taskId,expectedWaitRevision:broken.waitRevision})
      expect(recovery.task.state).toBe('waiting')
      expect(reopened.publicationGrants).toHaveLength(1)
      expect(reopened.publicationGrants[0]).toMatchObject({taskId:original.taskId,nodeId:'first',inputEdges:[edge]})
      expect(reopened.count()).toEqual(before)
    })
  })

  it('F05 rejects ambiguous conditional exits after two actual committed specialist outputs and dispatches neither branch', async () => {
    const atomic = (id: string) => ({ nodeId: id, title: id, kind: 'capability', participation:'autonomous',
      capability:'text-pass@1', goal:'fixture', completion:'one result' })
    const edge = (id: string, match: string) => ({kind:'data',from:{nodeId:'first',portId:'out-text'},
      to:{nodeId:id,portId:'in-value'},condition:[{kind:'output-field',stageKey:'first',path:'text',op:'equals',value:match}]})
    const graph = FlowGraphSchema.parse({schemaVersion:1,graphId:'f05-actual-ambiguity',name:'two outputs',goal:'no guess',
      nodes:[{...graphNode('first'),modelDefinitionId:'fixture',allowedNodeIds:['b','c']},atomic('b'),atomic('c')],
      entry:'first',exits:['b','c'],edges:[edge('b','left'),edge('c','right')]})
    const f = mountRoutingGraph(graph,'unused',{specialistDecide:async(ctx) => ctx.receipts.length < 2
      ? {kind:'execute',targetNodeId:['b','c'][ctx.receipts.length]}
      : {kind:'finish',outputs:ctx.receipts.flatMap(receipt=>receipt.outputRefs)} })
    const first=f.byId.first
    const firstCfg={...JSON.parse(first.props.config),allowedNodeIds:['b','c']}
    first.props.config=JSON.stringify(firstCfg)
    f.file.nodes.find(n=>n.id==='first')!.params.config=first.props.config
    for(const [id,value] of [['b','left'],['c','right']]) {
      f.byId[id].props.text=value
      f.file.nodes.find(n=>n.id===id)!.content={kind:'text',text:value}
    }
    const assignments=vi.spyOn(f.host,'runAssignment')
    const graphCapabilityDispatch = vi.spyOn(f.host,'executeNodeCommand')
    await expect(f.host.run(input)).rejects.toMatchObject({ code:'FLOW_BRANCH_AMBIGUOUS' })
    const saved=f.coordinator.store.latest('p','main')!
    expect(saved.children.map(c=>c.nodeId)).toEqual(['first'])
    expect(saved.children[0].outputs.map(r=>f.assets.read('p',r.versionId).value)).toEqual([
      {kind:'text',text:'left'},{kind:'text',text:'right'}])
    expect(assignments).toHaveBeenCalledTimes(1)
    expect(graphCapabilityDispatch).not.toHaveBeenCalled()
    expect(f.db.prepare('SELECT target_node_id, state FROM flow_commands ORDER BY rowid')
      .all()).toEqual([{target_node_id:'b',state:'committed'},{target_node_id:'c',state:'committed'}])
  })

  it('F04 verified execution skip allows an optional input without fabricating an asset', async () => {
    const graph = FlowGraphSchema.parse({schemaVersion:1,graphId:'optional-receipt', name:'optional',goal:'skip',
      nodes:['a','d'].map(nodeId=>({nodeId, title:nodeId,kind:'capability',capability:'text-pass@1',
        participation:'autonomous', goal:'pass',completion:'one result'})),
      entry:'a',exits:['d'],edges:[{kind:'data',from:{nodeId:'a',portId:'out-value'},to:{nodeId:'d',portId:'in-value'}}]})
    const f=mountRoutingGraph(graph,'unused',{skipCommand: id=>id==='a'})
    const dispatch=vi.spyOn(f.host,'executeNodeCommand')
    const done=await f.host.run(input)
    expect(done.task.state).toBe('completed')
    expect(dispatch.mock.calls.map(([c])=>[c.targetNodeId,c.inputs])).toEqual([['a',[]],['d',[]]])
    const saved=f.coordinator.store.latest('p','main')!
    expect(saved.children.map(c=>[c.nodeId,c.state])).toEqual([['a','skipped'],['d','completed']])
    expect(saved.children[0].outputs).toEqual([])
  })

  it.each([false, true])('F04 production admission: unselected image branch never dispatches through optional port, reversed=%s', async (reverse) => {
    const cap = (nodeId: string, capability: string) => ({
      nodeId, title: nodeId, participation: 'autonomous', kind: 'capability', capability,
      goal: 'fixed fixture', completion: 'one result'
    })
    const nodes = [cap('a', 'text-pass@1'), cap('b', 'image-gen@3'), cap('c', 'image-edit@2'),
      cap('d', 'text-pass@1'), cap('e', 'text-pass@1')]
    const edge = (from: string, out: string, to: string, port: string) => ({
      kind: 'data', from: {nodeId: from, portId: out}, to: {nodeId: to, portId: port}
    })
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1, graphId: 'f04-required-optional', name: 'F04', goal: 'route right',
      entry: 'a', exits: ['d','e'], nodes: reverse ? nodes.reverse() : nodes,
      edges: [
        {...edge('a','out-value','b','in-text'),condition: [
          {kind: 'output-field', stageKey: 'a', path: 'text', op: 'equals', value: 'left'}]},
        {...edge('a','out-value','e','in-value'),otherwise:true},
        edge('b','out-image','c','in-image'),edge('c','out-image','d','in-value')
      ]
    })
    const f = mountRoutingGraph(graph, 'right')
    const dispatch = vi.spyOn(f.host, 'executeNodeCommand')
    const done = await f.host.run(input)
    expect(done.task.state).toBe('completed')
    expect(dispatch.mock.calls.map(([c])=>c.targetNodeId)).toEqual(['a','e'])
    const snapshot = new CoordinationStore(f.db).byTask('p', done.task.taskId)!
    expect(snapshot.skippedNodeIds?.slice().sort()).toEqual(['b','c','d'])
    expect(snapshot.children.map(c=>c.nodeId)).toEqual(['a','e'])
    await afterColdReopen(f,graph,async restarted=>{
      const replay = await restarted.host.run({...input, action:'reconcile', requestId:'f04-readback',
        eventId:'f04-readback',expectedTaskId:done.task.taskId,expectedWaitRevision:done.task.waitRevision})
      expect(replay.task.state).toBe('completed')
      expect(replay.refs).toEqual(done.refs)
      expect(restarted.count()).toEqual({executions:0,modelCalls:0})
    })
    expect(dispatch).toHaveBeenCalledTimes(2)
  })

  it('F05 route facts retain an outer valid review but exclude old-version approval after a loop advances', async () => {
    const graph=FlowGraphSchema.parse({
      schemaVersion:1,graphId:'review-facts',name:'audit',goal:'two rounds',
      entry:'process-first',exits:['process-first'],edges:[],
      nodes:[{nodeId:'process-first',title:'processor',kind:'capability',participation:'autonomous',
        capability:'text-pass@1',goal:'pass',completion:'one result',
        loop:{maxIterations:2,exitCondition:[{kind:'output-field',stageKey:'process-first',path:'text',op:'equals',value:'never'}]}}]
    })
    const f=fixture({graph})
    await f.host.run(input)
    const run=f.coordinator.store.latest('p','main')!
    const [r1,r2]=run.children
    expect(r1.outputs[0].versionId).not.toBe(r2.outputs[0].versionId)
    const verdict = (nodeId:string,owner:string,subjects:typeof r1.outputs) => ({
      nodeId,requestId:nodeId,state:'passed' as const,round:0,responsibleNodeId:owner,
      decision:{schemaVersion:1 as const, reviewId:nodeId,cycleId:nodeId,reviewNodeId:nodeId,
        reviewRevision:'sha256:'+'4'.repeat(64),rulesVersion:'1',subjects,passed:true,
        feedback:'isolated routing fixture',evidenceScope:'complete-text-json' as const,issues:[]}
    })
    run.reviews=[verdict('prior-review','process-first',r1.outputs),
      verdict('current-review','process-first',r2.outputs),verdict('outer-review','material',r1.outputs)]
    const current=f.coordinator['graphFacts'](run,{bodies:new Map(),loopIterations:{'process-first':2}})
    expect(current.reviews.map(r=>r.nodeId)).toEqual(['current-review','outer-review'])
    expect(current.deliveries.map(d=>d.nodeId)).toEqual(['process-first','current-review','outer-review'])
    expect(f.count().executions).toBe(2)
  })

  it('F05 legacy exit never publishes a previous round when the current exit execution skipped', async () => {
    const node=(nodeId:string)=>({nodeId,title:nodeId,kind:'capability',capability:'text-pass@1',participation:'autonomous',goal:'pass',completion:'one result'})
    const edge=(from:string,to:string)=>({kind:'data',from:{nodeId:from,portId:'out-value'},to:{nodeId:to,portId:'in-value'}})
    const graph=FlowGraphSchema.parse({schemaVersion:1,graphId:'alternating-exit',name:'alternate',goal:'current only',
      entry:'a',exits:['prior','active'],nodes:[node('a'),node('active'),{...node('prior'),loop:{maxIterations:2,
        exitCondition:[{kind:'output-field',stageKey:'prior',path:'text',op:'equals',value:'never'}]}}],
      edges:[edge('a','active'),edge('a','prior')]})
    let rounds=0
    const f=mountRoutingGraph(graph,'selected',{skipCommand:id=>id==='prior' && ++rounds===2})
    const done=await f.host.run(input)
    expect(done.task.state).toBe('completed')
    const saved=f.coordinator.store.latest('p','main')!
    expect(saved.children.map(c=>[c.nodeId,c.state])).toEqual([['a','completed'],['active','completed'],['prior','completed'],['prior','skipped']])
    expect(done.refs).toEqual(saved.children[1].outputs)
    expect(done.refs).not.toEqual(saved.children[2].outputs)
    saved.outputs = saved.children[2].outputs
    f.coordinator.store.save(saved)
    await afterColdReopen(f,graph,async restarted=>{
      await expect(restarted.host.run({...input,action:'reconcile',requestId:'previous-round',
        eventId:'previous-round',expectedTaskId:done.task.taskId,expectedWaitRevision:done.task.waitRevision}))
        .rejects.toMatchObject({code:'AGENT_OUTPUT_UNVERIFIED'})
      expect(restarted.count()).toEqual({executions:0,modelCalls:0})
    })
  })

  it('F05 verified first-round execution skip does not poison second-round dispatch or completion', async () => {
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1, graphId:'f05-rounds',name:'F05',goal:'two rounds',
      nodes:[{nodeId:'process-first', title:'pass', participation:'autonomous',kind:'capability',
        capability:'text-pass@1',goal:'pass',completion:'one output',
        loop:{body:['process-first'],maxIterations:2,exitCondition:[{kind:'output-field',
          stageKey:'process-first',path:'text',op:'equals',value:'__never__'}]}}],
      edges:[{from:{nodeId:'process-first',portId:'out-value'},to:{nodeId:'process-first',portId:'in-value'},kind:'data'}],
      entry:'process-first',exits:['process-first']
    })
    let calls=0
    const f = fixture({graph, skipCommand: id => id === 'process-first' && ++calls === 1})
    const done=await f.host.run(input)
    expect(done.task.state).toBe('completed')
    const saved = new CoordinationStore(f.db).byTask('p',done.task.taskId)!
    expect(saved.children.map(c=>[c.round,c.state])).toEqual([[1,'skipped'],[2,'completed']])
    expect(new Set(saved.children.map(c=>c.taskId)).size).toBe(2)
    expect(done.refs).toEqual(saved.children[1].outputs)
    expect(done.refs.length).toBeGreaterThan(0)
    expect(f.db.prepare('SELECT state FROM flow_commands WHERE project_id=? AND task_id=?').get(
      'p', saved.children[0].taskId)).toMatchObject({state:'skipped'})
    saved.state='blocked'
    f.coordinator.store.reoccupy(saved,saved.scopeIds)
    f.coordinator.store.save(saved)
    await afterColdReopen(f,graph,async restarted=>{
      const reconciled=await restarted.host.run({...input,action:'restore',requestId:'f05-readback',
        eventId:'f05-readback',expectedTaskId:done.task.taskId,expectedWaitRevision:done.task.waitRevision})
      expect(reconciled.task.state).toBe('completed')
      expect(reconciled.refs).toEqual(done.refs)
      expect(restarted.count()).toEqual({executions:0,modelCalls:0})
    })
    expect(calls).toBe(2)
  })

  it('graph 出口落定但仍有未完成子节点时拒绝提前完成', async () => {
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'live-dead-end',
      name: '活跃死分支',
      goal: '出口完成不得忽略未完成子节点',
      nodes: [graphNode('first'), graphNode('second'), graphNode('third')],
      edges: [
        { from: { nodeId: 'first', portId: 'out-text' }, to: { nodeId: 'second', portId: 'in-text' }, kind: 'data' },
        { from: { nodeId: 'second', portId: 'out-text' }, to: { nodeId: 'third', portId: 'in-text' }, kind: 'data' }
      ],
      entry: 'first',
      exits: ['second']
    })
    const f = fixture({ graph, thirdAgent: true })
    f.file.edges.push({
      id: 'edge-second-third',
      from: { nodeId: 'second', portId: 'out-text' },
      to: { nodeId: 'third', portId: 'in-text' }
    })
    await expect(f.host.run(input)).rejects.toMatchObject({ code: 'AGENT_OUTPUT_UNVERIFIED' })
    const run = f.coordinator.store.latest('p', 'main')!
    expect(run.state).toBe('blocked')
    expect(run.children.some((child) => child.nodeId === 'third')).toBe(false)
  })

  it('human-task 同端口 many 输入合并为一条命令输入', async () => {
    const capabilityNode = (nodeId: string) => ({
      nodeId,
      title: nodeId,
      participation: 'autonomous' as const,
      kind: 'capability' as const,
      capability: 'text-pass@1',
      goal: '处理',
      completion: '输出'
    })
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'human-many-input',
      name: '人工多输入',
      goal: '同端口多来源合并',
      nodes: [
        capabilityNode('process-first'),
        capabilityNode('process-second'),
        {
          nodeId: 'human', title: 'human', participation: 'human', kind: 'human-task',
          humanOutputType: 'text', goal: '提交', completion: '输出'
        }
      ],
      edges: [
        { from: { nodeId: 'process-first', portId: 'out-value' }, to: { nodeId: 'process-second', portId: 'in-value' }, kind: 'data' },
        { from: { nodeId: 'process-first', portId: 'out-value' }, to: { nodeId: 'human', portId: 'in-text' }, kind: 'data' },
        { from: { nodeId: 'process-second', portId: 'out-value' }, to: { nodeId: 'human', portId: 'in-text' }, kind: 'data' }
      ],
      entry: 'process-first',
      exits: ['human']
    })
    const f = fixture({ graph })
    addHumanTaskFixture(f, 'human', 'process-first')
    f.file.edges = f.file.edges.filter((edge) => edge.to.nodeId !== 'human')
    f.file.edges.push(
      {
        id: 'edge-process-first-second',
        from: { nodeId: 'process-first', portId: 'out-value' },
        to: { nodeId: 'process-second', portId: 'in-value' }
      },
      {
        id: 'edge-process-first-human',
        from: { nodeId: 'process-first', portId: 'out-value' },
        to: { nodeId: 'human', portId: 'in-text' }
      },
      {
        id: 'edge-process-second-human',
        from: { nodeId: 'process-second', portId: 'out-value' },
        to: { nodeId: 'human', portId: 'in-text' }
      }
    )
    const execute = vi.spyOn(f.host, 'executeNodeCommand')
    const waiting = await f.host.run(input)
    expect(waiting.task.state).toBe('waiting')
    const command = execute.mock.calls
      .map(([value]) => value)
      .find((value) => value.targetNodeId === 'human')
    expect(command?.inputs).toHaveLength(1)
    expect(command?.inputs[0]?.assets).toHaveLength(2)
  })

  it('循环 body 的条件跳过出口视为落定并推进下一轮', async () => {
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'loop-skipped-exit',
      name: '循环跳过出口',
      goal: 'skipped exit 也应结束当前轮',
      nodes: [
        {
          ...graphNode('first'),
          loop: {
            body: ['first', 'second', 'third'],
            maxIterations: 2,
            exitCondition: [{ kind: 'output-field', stageKey: 'first', path: 'text', op: 'equals', value: '__never__' }]
          }
        },
        graphNode('second'),
        graphNode('third')
      ],
      edges: [
        { from: { nodeId: 'first', portId: 'out-text' }, to: { nodeId: 'second', portId: 'in-text' }, kind: 'data' },
        {
          from: { nodeId: 'first', portId: 'out-text' },
          to: { nodeId: 'third', portId: 'in-text' },
          kind: 'data',
          condition: [{ kind: 'output-field', stageKey: 'first', path: 'text', op: 'equals', value: '__never__' }]
        }
      ],
      entry: 'first',
      exits: ['second', 'third']
    })
    const f = fixture({ graph, thirdAgent: true })
    f.file.edges.push({
      id: 'edge-first-third',
      from: { nodeId: 'first', portId: 'out-text' },
      to: { nodeId: 'third', portId: 'in-text' }
    })
    const done = await f.host.run(input)
    expect(done.task.state).toBe('completed')
    const run = f.coordinator.store.latest('p', 'main')!
    expect(run.loopIterations?.first).toBe(2)
    expect(run.children.filter((child) => child.nodeId === 'second').map((child) => child.round))
      .toEqual([1, 2])
    expect(run.children.some((child) => child.nodeId === 'third')).toBe(false)
    expect(run.skippedNodeIds).toContain('third')
  })

  it('deadline abort 明确落为 AGENT_BUDGET_EXHAUSTED 并释放占用', async () => {
    const entered = deferred(),
      release = deferred()
    const f = fixture({
      graph: seqGraph,
      deliveryDuring: async () => {
        entered.resolve()
        await release.promise
      }
    })
    const running = f.host.run(input)
    await entered.promise
    const taskId = f.coordinator.store.latest('p', 'main')!.taskId
    const controller = (f.coordinator as unknown as {
      active: Map<string, AbortController>
    }).active.get(JSON.stringify(['p', taskId]))!
    controller.abort(new Error('deadline'))
    release.resolve()
    const result = await running
    expect(result.task.state).toBe('failed')
    expect(result.task.code).toBe('AGENT_BUDGET_EXHAUSTED')
    expect(f.coordinator.store.owner('p', 'main')).toBeNull()
  })

  it('stop 子步骤抛异常仍释放范围占用并保留 cancelled 终态', async () => {
    const entered = deferred(),
      release = deferred()
    const f = fixture({
      graph: seqGraph,
      deliveryDuring: async () => {
        entered.resolve()
        await release.promise
      }
    })
    const running = f.host.run(input)
    await entered.promise
    vi.spyOn(f.host, 'stop').mockImplementation(() => {
      throw new Error('stop failed')
    })
    expect(() => f.coordinator.stop({ projectId: 'p', nodeId: 'main' })).toThrow('stop failed')
    expect(f.coordinator.store.owner('p', 'main')).toBeNull()
    expect(f.coordinator.store.latest('p', 'main')!.state).toBe('cancelled')
    release.resolve()
    await running.catch(() => undefined)
  })

  it.each([
    ['private-source', 'process-second', 'process-no'],
    ['other', 'process-no', 'process-second']
  ] as const)('capability XOR routes %s without consuming the dead branch', async (value, selected, skipped) => {
    const capabilityNode = (nodeId: string) => ({
      nodeId,
      title: nodeId,
      participation: 'autonomous' as const,
      kind: 'capability' as const,
      capability: 'text-pass@1',
      goal: '处理并交付',
      completion: '输出固定文本'
    })
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'capability-xor',
      name: '能力分支',
      goal: '只执行选中分支',
      nodes: [capabilityNode('process-first'), capabilityNode('process-second'), capabilityNode('process-no')],
      edges: [
        {
          from: { nodeId: 'process-first', portId: 'out-value' },
          to: { nodeId: 'process-second', portId: 'in-value' },
          kind: 'data',
          condition: [{ kind: 'output-field', stageKey: 'process-first', path: 'text', op: 'equals', value: value === 'private-source' ? 'private-source' : 'never' }]
        },
        {
          from: { nodeId: 'process-first', portId: 'out-value' },
          to: { nodeId: 'process-no', portId: 'in-value' },
          kind: 'data',
          otherwise: true
        }
      ],
      entry: 'process-first',
      exits: ['process-second', 'process-no']
    })
    const f = fixture({ graph })
    addProcessorFixture(f, 'process-no')
    f.byId['process-first'].props.text = 'private-source'
    f.file.edges = f.file.edges.filter((edge) => edge.to.nodeId !== 'process-second')
    f.file.edges.push(
      { id: 'edge-source-yes', from: { nodeId: 'process-first', portId: 'out-value' }, to: { nodeId: 'process-second', portId: 'in-value' } },
      { id: 'edge-source-no', from: { nodeId: 'process-first', portId: 'out-value' }, to: { nodeId: 'process-no', portId: 'in-value' } }
    )
    const done = await f.host.run(input)
    expect(done.task.state).toBe('completed')
    const run = f.coordinator.store.latest('p', 'main')!
    expect(run.children.map((child) => child.nodeId)).toEqual(['process-first', selected])
    expect(run.children.every((child) => child.state === 'completed')).toBe(true)
    expect(run.skippedNodeIds).toContain(skipped)
    expect(f.count().executions).toBe(2)
    const recovered = await f.host.run({
      ...input,
      action: 'reconcile',
      requestId: `recover-${value}`,
      eventId: `recover-${value}`,
      expectedTaskId: done.task.taskId,
      expectedWaitRevision: done.task.waitRevision
    })
    expect(recovered.task.state).toBe('completed')
  })

  it.each([
    ['private-source', 'second', 'third'],
    ['other', 'third', 'second']
  ] as const)('agent XOR routes %s and does not bind dead inbound edges', async (value, selected, skipped) => {
    const graphNode = (nodeId: string) => ({
      nodeId,
      title: nodeId,
      participation: 'autonomous' as const,
      kind: 'agent' as const,
      goal: '处理并交付',
      completion: '交付固定成果'
    })
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'agent-xor',
      name: 'Agent 分支',
      goal: '只执行选中 Agent',
      nodes: [graphNode('first'), graphNode('second'), graphNode('third')],
      edges: [
        {
          from: { nodeId: 'first', portId: 'out-text' },
          to: { nodeId: 'second', portId: 'in-text' },
          kind: 'data',
          condition: [{ kind: 'output-field', stageKey: 'first', path: 'text', op: 'equals', value: value === 'private-source' ? 'private-source' : 'never' }]
        },
        {
          from: { nodeId: 'first', portId: 'out-text' },
          to: { nodeId: 'third', portId: 'in-text' },
          kind: 'data',
          otherwise: true
        }
      ],
      entry: 'first',
      exits: ['second', 'third']
    })
    const f = fixture({ graph, thirdAgent: true })
    f.file.edges.push({
      id: 'edge-first-third',
      from: { nodeId: 'first', portId: 'out-text' },
      to: { nodeId: 'third', portId: 'in-text' }
    })
    const done = await f.host.run(input)
    expect(done.task.state).toBe('completed')
    const run = f.coordinator.store.latest('p', 'main')!
    expect(run.children.map((child) => child.nodeId)).toEqual(['first', selected])
    expect(run.skippedNodeIds).toContain(skipped)
    expect(f.count().executions).toBe(4)
  })

  it.each([
    ['private-source', 'human-yes', 'human-no'],
    ['other', 'human-no', 'human-yes']
  ] as const)('human-task XOR waits only for the selected branch (%s)', async (value, selected, skipped) => {
    const capabilityNode = {
      nodeId: 'process-first',
      title: 'process-first',
      participation: 'autonomous' as const,
      kind: 'capability' as const,
      capability: 'text-pass@1',
      goal: '准备人工材料',
      completion: '输出固定文本'
    }
    const humanNode = (nodeId: string) => ({
      nodeId,
      title: nodeId,
      participation: 'human' as const,
      kind: 'human-task' as const,
      humanOutputType: 'text' as const,
      goal: '提交人工成果',
      completion: '输出人工文本'
    })
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'human-xor',
      name: '人工分支',
      goal: '只等待选中的人工任务',
      nodes: [capabilityNode, humanNode('human-yes'), humanNode('human-no')],
      edges: [
        {
          from: { nodeId: 'process-first', portId: 'out-value' },
          to: { nodeId: 'human-yes', portId: 'in-text' },
          kind: 'data',
          condition: [{ kind: 'output-field', stageKey: 'process-first', path: 'text', op: 'equals', value: value === 'private-source' ? 'private-source' : 'never' }]
        },
        {
          from: { nodeId: 'process-first', portId: 'out-value' },
          to: { nodeId: 'human-no', portId: 'in-text' },
          kind: 'data',
          otherwise: true
        }
      ],
      entry: 'process-first',
      exits: ['human-yes', 'human-no']
    })
    const f = fixture({ graph })
    addHumanTaskFixture(f, 'human-yes', 'process-first', 'out-value')
    addHumanTaskFixture(f, 'human-no', 'process-first', 'out-value')
    f.byId['process-first'].props.text = 'private-source'
    const waiting = await f.host.run(input)
    expect(waiting.task.state).toBe('waiting')
    expect(f.coordinator.store.latest('p', 'main')!.skippedNodeIds).toContain(skipped)
    expect(f.byId[skipped].meta.nodeRun).toBeUndefined()
    submitCurrentHuman(f, selected, `submit-${selected}`, '人工交付')
    const done = await f.host.run({
      ...input,
      action: 'continue',
      requestId: `continue-${selected}`,
      eventId: `continue-${selected}`,
      expectedTaskId: waiting.task.taskId,
      expectedWaitRevision: waiting.task.waitRevision,
      humanConfirmed: 'gui'
    })
    expect(done.task.state).toBe('completed')
    expect(f.byId[skipped].meta.nodeRun).toBeUndefined()
  })

  it('stops an in-flight capability without calling the specialist host or committing late output', async () => {
    const entered = deferred(),
      release = deferred()
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'stop-capability',
      name: '停止能力节点',
      goal: '验证停止',
      nodes: [{
        nodeId: 'process-first', title: 'process-first', participation: 'autonomous',
        kind: 'capability', capability: 'text-pass@1', goal: '处理', completion: '输出'
      }],
      edges: [],
      entry: 'process-first',
      exits: ['process-first']
    })
    const f = fixture({
      graph,
      deliveryDuring: async () => {
        entered.resolve()
        await release.promise
      }
    })
    const inspectSpy = vi.spyOn(f.host, 'inspect')
    const stopSpy = vi.spyOn(f.host, 'stop')
    const running = f.host.run(input)
    await entered.promise
    const stopped = f.host.stop({ projectId: 'p', nodeId: 'main' })!
    expect(stopped.state).toBe('cancelled')
    expect(stopped.children?.map((child) => child.state)).toEqual(['cancelled'])
    release.resolve()
    expect((await running).task.state).toBe('cancelled')
    expect(inspectSpy).not.toHaveBeenCalled()
    expect(stopSpy).toHaveBeenCalledTimes(1)
    const receipt = f.db.prepare('SELECT state FROM flow_commands').get() as { state: string }
    expect(['unknown', 'skipped']).toContain(receipt.state)
    expect(f.byId['process-first'].meta.nodeResult).toBeUndefined()
  })

  it('stops a waiting human-task without calling the specialist host', async () => {
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'stop-human',
      name: '停止人工节点',
      goal: '验证停止',
      nodes: [{
        nodeId: 'human', title: 'human', participation: 'human', kind: 'human-task',
        humanOutputType: 'text', goal: '提交', completion: '输出'
      }],
      edges: [],
      entry: 'human',
      exits: ['human']
    })
    const f = fixture({ graph })
    addHumanTaskFixture(f, 'human', 'material')
    const inspectSpy = vi.spyOn(f.host, 'inspect')
    const stopSpy = vi.spyOn(f.host, 'stop')
    const waiting = await f.host.run(input)
    expect(waiting.task.state).toBe('waiting')
    const stopped = f.host.stop({ projectId: 'p', nodeId: 'main' })!
    expect(stopped.state).toBe('cancelled')
    expect(stopped.children?.map((child) => child.state)).toEqual(['cancelled'])
    expect(inspectSpy).not.toHaveBeenCalled()
    expect(stopSpy).toHaveBeenCalledTimes(1)
  })

  it('recovers a committed capability after session loss without replaying it', async () => {
    const second = deferred()
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'capability-session-loss',
      name: '能力恢复',
      goal: '核对已提交能力而不重放',
      nodes: [
        { nodeId: 'process-first', title: 'process-first', participation: 'autonomous', kind: 'capability', capability: 'text-pass@1', goal: '先交付', completion: '输出' },
        { nodeId: 'process-second', title: 'process-second', participation: 'autonomous', kind: 'capability', capability: 'text-pass@1', goal: '后交付', completion: '输出' }
      ],
      edges: [{ from: { nodeId: 'process-first', portId: 'out-value' }, to: { nodeId: 'process-second', portId: 'in-value' }, kind: 'data' }],
      entry: 'process-first', exits: ['process-second']
    })
    const f = fixture({
      graph,
      deliveryDuring: async (target) => {
        if (target === 'process-second') await second.promise
      }
    })
    f.file.edges.push({
      id: 'edge-process-first-second',
      from: { nodeId: 'process-first', portId: 'out-value' },
      to: { nodeId: 'process-second', portId: 'in-value' }
    })
    const running = f.host.run(input)
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((f.coordinator.store.latest('p', 'main')?.children.length ?? 0) >= 2) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    const run = f.coordinator.store.latest('p', 'main')!
    expect(run.children[0].state).toBe('completed')
    expect(run.children[0].outputs.length).toBeGreaterThan(0)
    ;(f.coordinator as unknown as { active: Map<string, AbortController> }).active.clear()
    const recovered = await f.host.run({
      ...input, action: 'reconcile', requestId: 'recover-capability',
      eventId: 'recover-capability', expectedTaskId: run.taskId,
      expectedWaitRevision: run.waitRevision
    })
    expect(recovered.task.state).toBe('waiting')
    second.resolve()
    expect((await running).task.state).toBe('completed')
    expect(f.coordinator.store.latest('p', 'main')!.state).toBe('completed')
    expect(f.count().executions).toBe(2)
  })

  it('maps a failed human-task receipt to failed instead of human waiting', async () => {
    const graph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'failed-human',
      name: '人工失败',
      goal: '验证失败映射',
      nodes: [{
        nodeId: 'human', title: 'human', participation: 'human', kind: 'human-task',
        humanOutputType: 'text', goal: '提交', completion: '输出'
      }],
      edges: [],
      entry: 'human',
      exits: ['human']
    })
    const options = { graph, humanFailure: true }
    const f = fixture(options)
    addHumanTaskFixture(f, 'human', 'material')
    await expect(f.host.run(input)).rejects.toMatchObject({ code: 'FLOW_EXECUTION_FAILED' })
    const run = f.coordinator.store.latest('p', 'main')!
    expect(run.state).toBe('blocked')
    expect(run.children.map((child) => child.state)).toEqual(['failed'])
    const impact = f.coordinator.previewStageRework({ projectId: 'p', nodeId: 'main' }, 'human')
    expect(impact?.activeChildCount).toBe(0)
    expect(impact?.canRework).toBe(true)
    f.coordinator.reworkStage({ projectId: 'p', nodeId: 'main' }, 'human')
    options.humanFailure = false
    f.byId.human.meta.humanTaskPending = JSON.stringify({
      submissionId: 'replacement-after-media-loss', expectedRevision: 1,
      value: { kind: 'text', text: 'replacement' }
    })
    const recovered = f.coordinator.store.latest('p', 'main')!
    const reopened = await f.host.run({
      ...input, action: 'continue', requestId: 'replace-human-failure',
      eventId: 'replace-human-failure', expectedTaskId: recovered.taskId,
      expectedWaitRevision: recovered.waitRevision
    })
    expect(reopened.task.state).toBe('waiting')
    expect(f.byId.human.meta.humanTaskDraft).toContain('replacement')
    submitCurrentHuman(f, 'human', 'confirmed-after-media-loss', 'replacement')
    const completed = await f.host.run({
      ...input, action: 'continue', requestId: 'confirm-human-replacement',
      eventId: 'confirm-human-replacement', expectedTaskId: recovered.taskId,
      expectedWaitRevision: reopened.task.waitRevision, humanConfirmed: 'gui'
    })
    expect(completed.task.state).toBe('completed')
    expect(completed.refs.length).toBeGreaterThan(0)
  })

  it('BL-03：分支条件不成立导致全部出口被跳过 → FLOW_STALLED（不再报成等待人工）', async () => {
    const stallGraph = FlowGraphSchema.parse({
      schemaVersion: 1,
      graphId: 'g',
      name: '停滞图',
      goal: '条件永不成立',
      nodes: [graphNode('first'), graphNode('second')],
      edges: [
        {
          from: { nodeId: 'first', portId: 'out-text' },
          to: { nodeId: 'second', portId: 'in-text' },
          condition: [{ kind: 'output-field', stageKey: 'first', path: 'text', op: 'equals', value: '__never__' }]
        }
      ],
      entry: 'first',
      exits: ['second']
    })
    const f = fixture({ graph: stallGraph })
    await expect(f.host.run(input)).rejects.toMatchObject({ code: 'FLOW_STALLED' })
    const run = f.coordinator.store.latest('p', 'main')!
    expect(run.state).toBe('blocked')
    expect(run.code).toBe('FLOW_STALLED')
    expect(run.children.map((child) => child.nodeId)).toEqual(['first'])
  })
})

it.each([false, true])(
  'A-02: stale success/error never changes a replacement task (error=%s)',
  async (throws) => {
    const enter1 = deferred(),
      release1 = deferred()
    const enter2 = deferred(),
      release2 = deferred()
    let calls = 0
    const f = fixture({
      coordinate: async (ctx) => {
        calls++
        if (calls === 1) {
          enter1.resolve()
          await release1.promise
          if (throws) throw new Error('late response')
        } else if (calls === 2) {
          enter2.resolve()
          await release2.promise
        }
        return ctx.available.length
          ? {
              kind: 'dispatch',
              nodeId: ctx.available[0].nodeId,
              goal: 'process',
              completion: 'done',
              inputs: ctx.available[0].inputs
            }
          : { kind: 'finish', outputs: ctx.completed.at(-1)!.outputs }
      }
    })
    const first = f.host.run(input)
    await enter1.promise
    const stopped = f.host.stop({ projectId: input.projectId, nodeId: input.nodeId })
    expect(stopped?.state).toBe('cancelled')
    const second = f.host
      .run({ ...input, requestId: 'replacement' })
      .catch((e) => ({ error: e.code ?? e.message }))
    await enter2.promise
    expect(f.host.stop({ projectId: 'p', nodeId: 'main', expectedRequestId: input.requestId })).toBeNull()
    const before = f.coordinator.store.latest('p', 'main')!
    release1.resolve()
    const old = await first.catch((e) => ({
      task: { taskId: 'error:' + e.message, state: e.code }
    }))
    const after = f.coordinator.store.latest('p', 'main')!
    const owner = f.coordinator.store.owner('p', 'main')
    release2.resolve()
    const newResult = await second
    expect(old.task).toMatchObject({ taskId: stopped!.taskId, state: 'cancelled' })
    expect(before.state).toBe('running')
    expect(after).toMatchObject({ taskId: 'replacement', state: 'running' })
    expect(owner).toBe('replacement')
    expect(newResult).toMatchObject({ task: { taskId: 'replacement', state: 'completed' } })
    expect(f.coordinator.store.owner('p', 'main')).toBeNull()
  }
)
it('scopes an automatic stop to the current invocation of the same continued task', async () => {
  const entered = deferred(),
    release = deferred()
  let calls = 0
  const f = fixture({
    coordinate: async () => {
      if (++calls === 3) {
        entered.resolve()
        await release.promise
      }
      return { kind: 'wait' }
    }
  })
  const config = JSON.parse(f.byId.main.props.config)
  config.interactionMode = 'collaborative'
  f.byId.main.props.config = JSON.stringify(config)
  f.file.nodes.find((node) => node.id === 'main')!.params.config = f.byId.main.props.config
  const first = (await f.host.run(input)).task
  expect(first.state).toBe('waiting')
  const next = (task: typeof first, requestId: string) =>
    f.host.run({
      ...input,
      action: 'continue',
      humanConfirmed: 'gui',
      requestId,
      eventId: requestId,
      expectedTaskId: task.taskId,
      expectedWaitRevision: task.waitRevision
    })
  const second = (await next(first, 'continue-a')).task
  expect(second.state).toBe('waiting')
  expect(second.taskId).toBe(first.taskId)
  const current = next(second, 'continue-b')
  await entered.promise
  const address = { projectId: input.projectId, nodeId: input.nodeId }
  try {
    expect(f.host.stop({ ...address, expectedRequestId: 'continue-a' })).toBeNull()
    expect(f.host.inspect(address)).toMatchObject({ taskId: first.taskId, state: 'running' })
    expect(f.host.stop({ ...address, expectedRequestId: 'continue-b' })?.state).toBe('cancelled')
  } finally {
    release.resolve()
  }
  expect((await current).task.state).toBe('cancelled')
})
it.each([0, 1])(
  'A-03: expired resume releases persistent scope and active owner (+%i ms)',
  async (offset) => {
    const f = fixture({ human: true })
    const first = await f.host.run(input)
    expect(first.task.state).toBe('waiting')
    const q = {
      ...input,
      action: 'continue' as const,
      humanConfirmed: 'gui' as const,
      eventId: 'resume-after-expiry',
      expectedTaskId: first.task.taskId,
      expectedWaitRevision: first.task.waitRevision
    }
    const fixed = f.coordinator.store.latest('p', 'main')!
    const now = vi.spyOn(Date, 'now').mockReturnValue(fixed.deadlineAt! + offset)
    const one = await f.host.run(q).catch((e) => e.code)
    const two = await f.host.run(q).catch((e) => e.code)
    const after = f.coordinator.store.latest('p', 'main')!
    now.mockRestore()
    const owner = f.coordinator.store.owner('p', 'main')
    expect(one).toBe('AGENT_BUDGET_EXHAUSTED')
    expect(two).toBe('RESUME_CONFLICT')
    expect(after.state).toBe('failed')
    expect(after.code).toBe('AGENT_BUDGET_EXHAUSTED')
    expect(owner).toBeNull()
    expect((f.coordinator as unknown as { active: Map<string, AbortController> }).active.size).toBe(
      0
    )
  }
)
it('A-18: refill both spare slots while the first branch is pending and match the live view', async () => {
  const release = deferred(),
    entered = deferred()
  const started: string[] = []
  let activeCount = 0,
    peak = 0
  const f = fixture({
    parallel: true,
    coordinate: async (ctx) =>
      ctx.available.length >= 2
        ? {
            kind: 'dispatch-many',
            assignments: ctx.available.map((item) => ({
              nodeId: item.nodeId,
              goal: item.goal,
              inputs: item.inputs,
              completion: '完成'
            }))
          }
        : { kind: 'finish', outputs: ctx.completed.at(-1)!.outputs },
    deliveryDuring: async (nodeId) => {
      if (!started.includes(nodeId)) started.push(nodeId)
      peak = Math.max(peak, ++activeCount)
      if (nodeId === 'process-first') {
        entered.resolve()
        await release.promise
      }
      activeCount--
    }
  })
  extendParallelFixture(f, 4)
  const cfg = JSON.parse(f.byId.main.props.config)
  cfg.maxParallelTasks = 2
  f.byId.main.props.config = JSON.stringify(cfg)
  f.file.nodes.find((n) => n.id === 'main')!.params.config = f.byId.main.props.config
  const run = f.host.run(input)
  await entered.promise
  const inspect = () =>
    f.db
      .prepare(
        "SELECT agent_node_id,state FROM flow_agent_tasks WHERE project_id='p' ORDER BY rowid"
      )
      .all() as { agent_node_id: string; state: string }[]
  for (
    let i = 0;
    i < 250 && !inspect().some((n) => n.agent_node_id === 'second' && n.state === 'completed');
    i++
  )
    await new Promise((r) => setTimeout(r, 10))
  await vi.waitFor(() => expect(started).toHaveLength(4))
  const childStates = inspect(),
    startedBefore = [...started]
  const parent = f.coordinator.store.latest('p', 'main')!.children.map((c) => [c.nodeId, c.state])
  const overview = f.coordinator.store
    .overview('p', 'main')!
    .children.map((c) => [c.nodeId, c.state])
  const inspectLive = f.coordinator
    .inspect({ projectId: 'p', nodeId: 'main' })
    ?.children?.map((c) => [c.nodeId, c.state])
  release.resolve()
  const result = await run
  expect(childStates).toContainEqual({ agent_node_id: 'second', state: 'completed' })
  expect(startedBefore).toHaveLength(4)
  expect(peak).toBe(2)
  expect(overview).toEqual(inspectLive)
  expect(parent[1][1]).toBe('completed')
  expect(result.task.state).toBe('completed')
})

/** Synthetic test-only formal human-gate selection. Never used by native E4. */
async function submitTestSelection(host:FlowAgentDesktopHost,nodeId:string,tag:string):Promise<void> {
  const query={projectId:'p',nodeId}
  const task=host.inspect(query)!
  const view=host.collaboration(query)!
  const gate=task.humanGate
  expect(gate).toBeTruthy()
  await host.cooperate({...query,taskId:task.taskId,waitRevision:task.waitRevision,revision:view.revision,
    eventId:'test-selection-'+tag,action:'submit',decision:'approve',gateId:gate!.gateId,
    selectedOutputs:gate!.proposalRefs,text:''})
}
