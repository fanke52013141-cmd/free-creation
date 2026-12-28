import { afterEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { FlowAgentDesktopHost } from '../src/main/agent-flow/desktop-host'
import { FlowCoordinatorHost } from '../src/main/agent-flow/coordinator-host'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { GENERATED_NODE_CONTRACTS } from '../src/shared/agent-access/generated/node-contracts.generated'
import { FlowGraphSchema } from '../src/shared/agent-flow/flow-graph'
import { deriveFlowPhaseStateMachine } from '../src/shared/agent-flow/flow-graph-compiler'
import { computeInputFingerprint } from '../src/shared/engine/input-fingerprint'
import { processorExecutor } from '../src/shared/engine/executors/processor'
import type { NodeExecutionContext } from '../src/shared/engine/executor-types'
import type { AgentModelPort } from '../src/main/agent-flow/runtime'
import type { AgentFlowAssetRefSchema } from '../src/shared/agent-flow/node-contracts'
import type { FlowAgentReply, FlowAgentView } from '../src/shared/agent-flow/desktop-tasks'
import type { CanvasNode, ProjectFile } from '../src/shared/types'
import type { z } from 'zod'

/**
 * Host acceptance, not an Electron window or paid provider test. Production
 * coordinator, specialist, actual SQLite on disk, processor and ledger; only
 * the transport/renderer persistence callback and model are deterministic fixtures.
 */
const dbRoots: Array<{ path: string; db: Database.Database }> = []
afterEach(() => {
  for (const { path, db } of dbRoots.splice(0)) {
    db.close()
    if (dirname(resolve(path)) !== resolve(tmpdir()) || !basename(path).startsWith('flow-gate-qa-'))
      throw new Error('Unsafe fixture cleanup')
    rmSync(path, { recursive: true, force: true })
  }
})

type Ref = z.infer<typeof AgentFlowAssetRefSchema>
type Mode = 'graph' | 'fixed-order' | 'model' | 'standalone'
type Decision = 'approve' | 'edit' | 'reject' | 'respond'
type Gate = {
  gateId: string
  taskId: string
  waitRevision: number
  allowed: Decision[]
  candidates: Ref[]
  proposalRefs: Ref[]
  purpose: 'adoption' | 'discussion'
}

const draft = { kind: 'text', text: 'fixture-model-draft-V1' } as const
const edited = { kind: 'text', text: 'fixture-human-final-V2' } as const
const source = 'shape:qa-seed'
const root = 'shape:qa-root'
const expert = 'shape:qa-expert'
const output = 'shape:qa-draft'
const downstream = 'shape:qa-consume'
const processed = 'shape:qa-downstream-transform'
const machine = 'shape:qa-state'
const ctl = (nodeId: string) => ({ projectId: 'qa-project', nodeId })

function fixture(
  mode: Mode,
  options: {
    autonomous?: boolean
    humanRole?: string
    voluntaryWait?: boolean
    blockModel?: Promise<void>
    allowed?: Decision[]
  } = {}
) {
  const path = mkdtempSync(join(tmpdir(), 'flow-gate-qa-'))
  let db = new Database(join(path, 'isolated.sqlite'))
  dbRoots.push({ path, db })
  // Match the host's on-disk WAL journal while preserving the fixture's prior FULL durability.
  // Keep the 15s test limit and real adoption assertions; avoid extra rollback-journal flushes.
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = FULL')
  db.pragma('foreign_keys=ON')
  migrateDatabase(db)
  db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run(
    'qa-project',
    'synthetic'
  )
  const members = [expert, downstream]
  const allowed = options.allowed ?? ['approve', 'edit', 'reject', 'respond']
  const interaction = options.autonomous ? 'autonomous' : 'collaborative'
  const node = (id: string, nodeType: CanvasNode['type'], config: unknown = {}, text = '') => ({
    id,
    type: 'node-card',
    props: {
      nodeType,
      config: JSON.stringify(config),
      text,
      title: id,
      exec: 'idle',
      mediaId: '',
      mediaPath: '',
      mediaMime: '',
      w: 340,
      h: 260
    },
    meta: {} as Record<string, unknown>
  })
  const specialist = (target: string, interactionMode: 'autonomous' | 'collaborative') => ({
    schemaVersion: 1,
    role: 'specialist',
    interactionMode,
    modelDefinitionId: 'fixture',
    skills: [],
    tools: [{ id: 'node.execute', version: '1' }],
    allowedNodeIds: [target],
    maxSteps: 12,
    ...(options.humanRole && interactionMode === 'collaborative' ? { humanRole: options.humanRole } : {}),
    relations: []
  })
  const graph = FlowGraphSchema.parse({
    schemaVersion: 1,
    graphId: 'qa-graph',
    name: 'Synthetic human gate',
    goal: 'Edit or confirm then deliver',
    entry: expert,
    exits: [downstream],
    ...(options.humanRole ? { roles: [{ roleId: options.humanRole, name: '编写者' }, { roleId: 'reviewer', name: '审核者' }] } : {}),
    nodes: [
      {
        nodeId: expert,
        kind: 'agent',
        title: 'Expert',
        participation: interaction,
        ...(options.humanRole ? { humanRole: options.humanRole } : {}),
        goal: 'Prepare a draft',
        completion: 'Make a fixed deliverable',
        ...(!options.autonomous ? { decisions: { allowed } } : {})
      },
      {
        nodeId: downstream,
        kind: 'agent',
        title: 'Consumer',
        participation: 'autonomous',
        goal: 'Transform the adopted input',
        completion: 'Output a downstream asset'
      }
    ],
    edges: [
      {
        kind: 'data',
        from: { nodeId: expert, portId: 'out-text' },
        to: { nodeId: downstream, portId: 'in-text' }
      }
    ]
  })
  const shapes = [
    node(source, 'text', {}, draft.text),
    node(
      expert,
      'agent',
      specialist(output, interaction),
      'Prepare a draft once then request finish'
    ),
    node(output, 'processor', { operation: 'pass' }),
    node(
      downstream,
      'agent',
      specialist(processed, 'autonomous'),
      'Use the exact adopted version and transform'
    ),
    node(processed, 'processor', { operation: 'template', template: 'downstream:{{value}}' }),
    node(machine, 'state-machine', {
      schemaVersion: 1,
      initialState: 'idle',
      ...deriveFlowPhaseStateMachine(),
      relations: []
    }),
    node(
      root,
      'agent',
      {
        ...specialist(output, 'autonomous'),
        role: 'coordinator',
        maxSteps: 24,
        allowedNodeIds: members,
        tools: [{ id: 'agent.dispatch', version: '1' }],
        relations: [
          {
            relationId: 'observe-gate',
            kind: 'observes',
            sourceNodeId: root,
            targetNodeId: machine
          }
        ],
        ...(mode === 'graph' ? { executionMode: 'graph', graph } : {}),
        ...(mode === 'fixed-order'
          ? {
              executionMode: 'fixed-order',
              stages: members.map((id, i) => ({
                stageKey: 'stage-' + i,
                nodeId: id,
                goal: 'Stage ' + i,
                completion: 'Produce a real output',
                requireHumanDecision: i === 0 && !options.autonomous
              }))
            }
          : {}),
        ...(mode === 'model' ? { executionMode: 'model' } : {})
      },
      'Process a draft first and then transform the adopted result'
    )
  ]
  const byId = Object.fromEntries(shapes.map((shape) => [shape.id, shape]))
  const pairs = [
    [source, expert, 'in-text'],
    [source, output, 'in-value'],
    [expert, downstream, 'in-text'],
    [expert, processed, 'in-value']
  ] as const
  const file: ProjectFile = {
    version: 1,
    meta: { id: 'qa-project', name: 'synthetic', graphVersion: 1, createdAt: 0, updatedAt: 0 },
    groups: [],
    tldrawSnapshot: { store: byId },
    edges: pairs.map(([from, to, port], i) => ({
      id: 'gate-edge-' + i,
      from: { nodeId: from, portId: 'out-text' },
      to: { nodeId: to, portId: port }
    })),
    nodes: shapes.map((shape): CanvasNode => {
      const contract = GENERATED_NODE_CONTRACTS.find(
        (entry) => entry.typeId === shape.props.nodeType
      )!
      return {
        id: shape.id,
        type: shape.props.nodeType,
        contractVersion: 1,
        title: shape.props.title,
        x: 0,
        y: 0,
        w: 340,
        h: 260,
        params: { config: shape.props.config },
        content: shape.props.text ? { kind: 'text', text: shape.props.text } : { kind: 'empty' },
        ports: [...contract.ports.in, ...contract.ports.out] as CanvasNode['ports'],
        exec: { status: 'idle' },
        meta: { source: 'input', createdAt: 0 }
      }
    })
  }
  const openProject = (id: string) => (file.meta.id === id ? file : null)
  let ledger = new FlowCommandLedger(db, openProject)
  let assets = new FlowAssetStore(db, openProject)
  const coupled: Array<{ nodeId: string; refs: Ref[]; inputValues: unknown[] }> = []
  let finishBeforeHuman = 0
  let modelEntered!: () => void
  const entered = new Promise<void>((done) => {
    modelEntered = done
  })
  const makeHost = () => new FlowAgentDesktopHost(
    db,
    openProject,
    {
      ledger,
      isActive: () => true,
      deliver: async (grant) => {
        const { command, inputs: fixed } = grant
        const target = byId[command.targetNodeId]
        ledger.check({
          projectId: command.projectId,
          commandId: command.commandId,
          leaseId: grant.leaseId
        })
        coupled.push({
          nodeId: target.id,
          refs: command.inputs.flatMap((binding) => binding.assets),
          inputValues: fixed.flatMap((binding) => binding.versions.map((version) => version.value))
        })
        const context = {
          shape: target,
          node: file.nodes.find((item) => item.id === target.id),
          runId: grant.runId,
          inputs: new Map(
            fixed.map((binding) => [
              binding.targetPortId,
              binding.versions.map((version) => ({ value: version.value }))
            ])
          ),
          updateResult: (value: string) => {
            target.meta.nodeResult = value
          }
        } as unknown as NodeExecutionContext
        const result = processorExecutor(context)
        if (result.status !== 'done')
          throw new Error('Expected real processor completion: ' + result.status)
        target.meta.nodeRun = {
          runId: grant.runId,
          status: 'success',
          startedAt: 0,
          finishedAt: 1,
          commandId: command.commandId,
          commandLeaseId: grant.leaseId,
          nodeExecutionId: 'exec-' + coupled.length,
          fixedInputs: command.inputs,
          inputs: Object.fromEntries(
            fixed.map((binding) => [
              binding.targetPortId,
              binding.versions.map((version, index) => ({
                nodeId: binding.sources![index].nodeId,
                portId: binding.sources![index].portId,
                assetId: version.ref.assetId,
                versionId: version.ref.versionId
              }))
            ])
          ),
          inputFingerprint: computeInputFingerprint({
            contractVersion: 1,
            config: target.props.config,
            text: target.props.text,
            sources: fixed.flatMap((binding) =>
              binding.versions.map((version, index) => ({
                portId: binding.targetPortId,
                nodeId: binding.sources![index].nodeId,
                sourcePortId: binding.sources![index].portId,
                value: version.value
              }))
            )
          }),
          outputPorts: ['out-value']
        }
        file.meta.graphVersion++
        ledger.commit({ projectId: command.projectId, commandId: command.commandId })
      }
    },
    async () => ({
      decide: async (ctx) => {
        // Deliberately adversarial to the workflow, not an exploit: the fixture
        // asks to finish without waiting even though it has a real, typed draft.
        if (!ctx.receipts.length) {
          if (ctx.mode === 'collaborative') {
            modelEntered()
            await options.blockModel
          }
          return { kind: 'execute', targetNodeId: ctx.targets[0].nodeId }
        }
        if (ctx.mode === 'collaborative' && !ctx.humanAccepted) {
          if (options.voluntaryWait) return { kind: 'wait' }
          finishBeforeHuman++
        }
        return { kind: 'finish', outputs: ctx.receipts.at(-1)!.outputRefs }
      }
    })
  )
  let host=makeHost()
  const coordinatorModel: AgentModelPort = {
    decide: async () => {
      throw new Error('Fixture coordinator must not act as a specialist')
    },
    coordinate: async (ctx) => {
      const next = ctx.available[0]
      return next
        ? {
            kind: 'dispatch',
            nodeId: next.nodeId,
            inputs: next.inputs,
            goal: next.goal,
            completion: 'Produce a fixed asset'
          }
        : { kind: 'finish', outputs: ctx.completed.at(-1)!.outputs }
    }
  }
  const publish = (id: string, reply: FlowAgentReply): void => {
    if(reply.historicalReplay)return
    const item = byId[id]
    item.meta.agentTask = JSON.stringify(reply.task)
    item.meta.nodeRun = {
      inputs: {},
      runId: reply.task.taskId,
      startedAt: 0,
      finishedAt: 1,
      status: reply.task.state === 'completed' ? 'success' : 'skipped'
    }
    item.meta.nodeResult =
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
  const makeCoordinator=()=>new FlowCoordinatorHost(
    db,
    openProject,
    () => true,
    host,
    async () => coordinatorModel,
    async (grant) => {
      publish(
        grant.nodeId,
        await host.run({
          ...ctl(grant.nodeId),
          requestId: grant.taskId,
          expectedTaskId: grant.taskId,
          action: 'start',
          traceId: 'qa-trace',
          spanId: 'qa-dispatch'
        })
      )
    }
  )
  let coordinator=makeCoordinator()
  host.setCoordinator(coordinator)
  const read = (nodeId: string) => host.collaboration(ctl(nodeId))
  const start = async (requestId = 'qa-run-1') => {
    const target = mode === 'standalone' ? expert : root
    const reply = await host.run({
      ...ctl(target),
      requestId,
      action: 'start',
      traceId: 'qa-trace',
      spanId: 'qa-start'
    })
    publish(target, reply)
    return reply
  }
  const advance = async (
    id: string,
    eventId: string,
    observed: FlowAgentView,
    waitRevision = observed.waitRevision
  ) => {
    const reply = await host.run({
      ...ctl(id),
      requestId: eventId,
      eventId,
      action: 'continue',
      traceId: 'qa-trace',
      spanId: 'qa-continue',
      expectedTaskId: observed.taskId,
      expectedWaitRevision: waitRevision,
      humanConfirmed: 'gui'
    })
    publish(id, reply)
    return reply
  }
  const current = () => {
    const data = read(expert)
    if (!data) throw new Error('Missing actual collaboration state')
    return data
  }
  const send = (
    view: ReturnType<typeof current>,
    eventId: string,
    fields: Record<string, unknown>
  ) =>
    host.cooperate({
      ...ctl(expert),
      taskId: view.task.taskId,
      waitRevision: view.task.waitRevision,
      revision: view.revision,
      eventId,
      action: 'submit',
      text: 'Synthetic decision',
      ...fields
    })
  const readGate = (view: ReturnType<typeof current>) =>
    (view.task as FlowAgentView & { humanGate?: Gate }).humanGate
  const downstreamCommands = () => coupled.filter((entry) => entry.nodeId === processed)
  const durableCounts = () =>
    [
      'flow_agent_collaboration',
      'flow_asset_versions',
      'flow_commands',
      'flow_agent_responses',
      'flow_coordination_events'
    ].map((table) => (db.prepare('SELECT COUNT(*) AS n FROM ' + table).get() as { n: number }).n)
  const savedEdit = (
    nodeId: string,
    change: { text?: string; config?: Record<string, unknown> }
  ): (() => void) => {
    const card = byId[nodeId]
    const node = file.nodes.find((item) => item.id === nodeId)!
    const oldText = card.props.text
    const oldConfig = card.props.config
    const { content, params } = node
    if (change.text !== undefined) {
      card.props.text = change.text
      node.content = { kind: 'text', text: change.text }
    }
    if (change.config) {
      card.props.config = JSON.stringify({ ...JSON.parse(oldConfig), ...change.config })
      node.params = { ...params, config: card.props.config }
    }
    file.meta.graphVersion++
    return () => {
      card.props.text = oldText
      card.props.config = oldConfig
      node.content = content
      node.params = params
      file.meta.graphVersion++
    }
  }
  const restart=():void=>{
    // Re-open both saved canvas bytes and the actual durable event database.
    const pathToCanvas=join(path,'canvas.json')
    writeFileSync(pathToCanvas,JSON.stringify(file))
    const persisted=JSON.parse(readFileSync(pathToCanvas,'utf8')) as ProjectFile
    Object.assign(file,persisted)
    Object.assign(byId,(persisted.tldrawSnapshot as {store: typeof byId}).store)
    file.tldrawSnapshot={store:byId}
    const entry=dbRoots.find(record=>record.db===db)!
    db.close()
    db=new Database(join(path,'isolated.sqlite'))
    entry.db=db
    db.pragma('journal_mode=WAL');db.pragma('synchronous=FULL');db.pragma('foreign_keys=ON')
    assets=new FlowAssetStore(db,openProject);ledger=new FlowCommandLedger(db,openProject)
    host=makeHost();coordinator=makeCoordinator();host.setCoordinator(coordinator)
  }
  return {
    restart,
    overview: () => coordinator.store.overview(file.meta.id,root,file),
    assets,
    byId,
    coordinator,
    entered,
    start,
    advance,
    current,
    send,
    readGate,
    downstreamCommands,
    durableCounts,
    savedEdit,
    attempts: () => finishBeforeHuman
  }
}

describe('Agent Flow P0 mandatory human adoption, independent production-host acceptance', () => {
  it.each(['graph', 'fixed-order', 'model', 'standalone'] as const)(
    '%s: a real model finish with fixed draft cannot stand in for a human decision',
    async (mode) => {
      const f = fixture(mode)
      const started = await f.start()
      const view = f.current()
      expect(f.attempts()).toBeGreaterThan(0) // Prove a model actually attempted it.
      expect.soft(view.task.state).toBe('waiting')
      expect.soft(view.task.waitKind).toBe('human')
      expect.soft(f.downstreamCommands()).toEqual([])
      expect.soft(started.outputs).toEqual({})
      expect.soft(f.byId[expert].meta.nodeResult ?? null).toBeNull()
      const gate = f.readGate(view)
      expect(gate).toMatchObject({
        gateId: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        taskId: view.task.taskId,
        waitRevision: view.task.waitRevision,
        purpose: 'adoption',
        allowed: expect.arrayContaining(['approve'])
      })
      expect(gate?.proposalRefs.length).toBeGreaterThan(0)
      const realDraft = gate!.proposalRefs[0]
      expect(f.assets.read('qa-project', realDraft.versionId).value).toEqual(draft)
      const unchanged = f.durableCounts()
      const resume = await f.advance(expert, 'qa-unconfirmed', view.task).catch(() => null)
      expect(resume?.task.state ?? 'waiting').toBe('waiting')
      expect(f.durableCounts()).toEqual(unchanged)
      await expect(
        f.advance(expert, 'qa-wrong-revision', view.task, view.task.waitRevision + 1)
      ).rejects.toBeDefined()
      expect(f.downstreamCommands()).toEqual([])
      await f.send(f.current(), 'qa-approved', {
        gateId: gate!.gateId,
        decision: 'approve',
        selectedOutputs: [realDraft]
      })
      if (mode === 'standalone') {
        const now = f.current()
        const accepted =
          now.task.state === 'completed'
            ? null
            : await f.advance(expert, 'qa-current-resume', now.task)
        expect(accepted?.task.state ?? now.task.state).toBe('completed')
      } else {
        // GUI intentionally forbids manual execution of a coordinator-owned specialist.
        // Prove that the root observes and consumes the persisted decision itself.
        const end = await f.advance(root, 'qa-coordinator-resume', started.task)
        expect(f.current().task.state).toBe('completed')
        expect(end.task.state).toBe('completed')
        expect(f.downstreamCommands()).toHaveLength(1)
        expect(f.downstreamCommands()[0].inputValues).toEqual([draft])
        expect(end.outputs['out-text']).toEqual({ kind: 'text', text: 'downstream:' + draft.text })
      }
    }
  )

  it('graph: direct edited workbench body is durable V2, while V1 remains immutable and V2 reaches real downstream', async () => {
    const f = fixture('graph', { voluntaryWait: true })
    const started = await f.start()
    const view = f.current()
    expect(view.task.state).toBe('waiting')
    const gate = f.readGate(view)
    const v1 = gate?.proposalRefs[0] ?? view.candidates.at(-1)
    expect(v1).toBeDefined()
    expect(f.assets.read('qa-project', v1!.versionId).value).toEqual(draft)
    const before = f.durableCounts()
    expect(gate, 'a visible draft needs a bound current adoption gate').toBeDefined()
    const edit = {
      gateId: gate!.gateId,
      decision: 'edit',
      editedOutput: edited,
      selectedOutputs: [v1!]
    }
    await expect(
      f.send(view, 'qa-wrong-gate', { ...edit, gateId: 'sha256:' + '0'.repeat(64) })
    ).rejects.toBeDefined()
    await expect(
      f.send(view, 'qa-missing-source', { ...edit, selectedOutputs: [] })
    ).rejects.toBeDefined()
    await expect(
      f.send(view, 'qa-old-revision', { ...edit, waitRevision: view.task.waitRevision + 1 })
    ).rejects.toBeDefined()
    await expect(
      f.send(view, 'qa-wrong-source', {
        ...edit,
        selectedOutputs: [{ ...v1!, sourceNodeId: downstream }]
      })
    ).rejects.toBeDefined()
    expect(f.durableCounts()).toEqual(before)
    await f.send(view, 'qa-edit', edit)
    const persisted = f.assets.list('qa-project', expert, 'out-text')
    expect(persisted).toHaveLength(1)
    const adoptedV2 = persisted[0].ref
    expect(f.assets.read('qa-project', adoptedV2.versionId).value).toEqual(edited)
    const checkpoint = f.durableCounts()
    await f.send(view, 'qa-edit', edit)
    await expect(
      f.send(view, 'qa-edit', { ...edit, editedOutput: { ...edited, text: 'Conflicting replay' } })
    ).rejects.toBeDefined()
    await expect(f.send(f.current(), 'qa-second-decision', edit)).rejects.toBeDefined()
    expect(f.durableCounts()).toEqual(checkpoint)
    const end = await f.advance(root, 'qa-edit-root', started.task)
    expect(f.current().task.state).toBe('completed')
    expect(end.task.state).toBe('completed')
    expect(end.outputs['out-text']).toEqual({ kind: 'text', text: 'downstream:' + edited.text })
    expect(f.downstreamCommands()).toHaveLength(1)
    const path = f.downstreamCommands()[0]
    expect(path.inputValues).toEqual([edited])
    expect(path.refs).toHaveLength(1)
    // The selected downstream binding proves version routing, rather than just a UI memo.
    const v2 = path.refs[0]
    expect(v2).toEqual(adoptedV2)
    expect(v2.versionId).not.toBe(v1!.versionId)
    expect(f.assets.read('qa-project', v2.versionId).value).toEqual(edited)
    expect(f.assets.read('qa-project', v1!.versionId).value).toEqual(draft)
    expect(() => f.assets.read('other-project', v2.versionId)).toThrow()
    const next = await f.start('qa-fresh-round')
    expect(next.task.taskId).not.toBe(started.task.taskId)
    const nextView = f.current()
    expect(nextView.task.taskId).not.toBe(view.task.taskId)
    expect(nextView.task.state).toBe('waiting')
    expect(f.readGate(nextView)?.gateId).not.toBe(gate!.gateId)
    const replayCounts = f.durableCounts()
    await expect(f.send(view, 'qa-new-event-old-gate', edit)).rejects.toBeDefined()
    expect(f.durableCounts()).toEqual(replayCounts)
    expect(f.downstreamCommands()).toHaveLength(1)
  })

  it('does not adopt a draft or advance its old wait after changing saved workbench settings', async () => {
    const f = fixture('graph', { voluntaryWait: true })
    const started = await f.start()
    const view = f.current()
    expect(view.task.state).toBe('waiting')
    const gate = f.readGate(view)!
    const v1 = gate.proposalRefs[0] ?? gate.candidates.at(-1)!
    const selection = {
      gateId: gate.gateId,
      decision: 'edit',
      editedOutput: edited,
      selectedOutputs: [v1]
    }
    const before = f.durableCounts()
    const changes = [
      { nodeId: expert, change: { text: 'New stage objective' } },
      { nodeId: expert, change: { config: { modelDefinitionId: 'replacement-model' } } },
      {
        nodeId: expert,
        change: { config: { skills: [{ id: 'material-analysis', version: '1' }] } }
      },
      { nodeId: expert, change: { config: { role: 'coordinator' } } },
      { nodeId: expert, change: { config: { allowedNodeIds: [] } } },
      { nodeId: output, change: { config: { operation: 'template', template: 'New: {{value}}' } } }
    ]
    for (const [index, { nodeId, change }] of changes.entries()) {
      const restore = f.savedEdit(nodeId, change)
      try {
        await expect(f.send(view, 'changed-stage-submit-' + index, selection))
          .rejects.toMatchObject({ code: 'FLOW_REVISION_CONFLICT' })
        await expect(f.advance(root, 'changed-stage-continue-' + index, started.task))
          .rejects.toMatchObject({ code: 'FLOW_REVISION_CONFLICT' })
        expect(f.durableCounts()).toEqual(before)
        expect(f.downstreamCommands()).toHaveLength(0)
        expect(f.assets.read('qa-project', v1.versionId).value).toEqual(draft)
      } finally {
        restore()
      }
    }
    await f.send(view, 'adopt-unchanged-stage', selection)
    const afterAdoption = f.durableCounts()
    const [v2] = f.assets.list('qa-project', expert, 'out-text')
    expect(f.assets.read('qa-project', v2.ref.versionId).value).toEqual(edited)
    const restore = f.savedEdit(expert, { config: { modelDefinitionId: 'later-model' } })
    try {
      await expect(f.advance(root, 'cannot-spend-old-adoption', started.task))
        .rejects.toMatchObject({ code: 'FLOW_REVISION_CONFLICT' })
      expect(f.durableCounts()).toEqual(afterAdoption)
      expect(f.downstreamCommands()).toHaveLength(0)
    } finally {
      restore()
    }
    await expect(f.advance(root, 'stale-wait', started.task, started.task.waitRevision + 1))
      .rejects.toMatchObject({ code: 'RESUME_CONFLICT' })
    expect(f.durableCounts()).toEqual(afterAdoption)
    const ended = await f.advance(root, 'consume-current-adoption', started.task)
    expect(ended.task.state).toBe('completed')
    expect(f.downstreamCommands()).toHaveLength(1)
    expect(f.downstreamCommands()[0].refs).toEqual([v2.ref])
    const complete = f.durableCounts()
    const replay = await f.advance(root, 'consume-current-adoption', started.task)
    expect(replay.refs).toEqual(ended.refs)
    expect(f.durableCounts()).toEqual(complete)
    expect(f.assets.read('qa-project', v1.versionId).value).toEqual(draft)
  })

  it('fences a model decision after an in-flight settings change before any command starts', async () => {
    let unblock!: () => void
    const f = fixture('standalone', {
      blockModel: new Promise<void>((done) => {
        unblock = done
      })
    })
    const pending = f.start()
    await f.entered
    const before = f.durableCounts()
    const restore = f.savedEdit(expert, { config: { modelDefinitionId: 'different-model' } })
    try {
      unblock()
      const result = await pending
      expect(result.task).toMatchObject({ state: 'blocked', code: 'FLOW_REVISION_CONFLICT' })
      expect(f.durableCounts()).toEqual(before)
      expect(f.downstreamCommands()).toHaveLength(0)
    } finally {
      restore()
    }
  })

  it('blocks an actual pre-submission before the first model readiness edge and leaves no durable trace', async () => {
    let unblock!: () => void
    const f = fixture('standalone', {
      blockModel: new Promise<void>((done) => {
        unblock = done
      })
    })
    const starting = f.start()
    try {
      await f.entered
      const view = f.current()
      const baseline = f.durableCounts()
      expect(view.task.state).not.toBe('waiting')
      await expect(f.send(view, 'qa-pre-submit', { accepted: true })).rejects.toBeDefined()
      expect(f.durableCounts()).toEqual(baseline)
    } finally {
      unblock()
      await starting
    }
  })

  it('pure AI: proceeds on the same graph and actual fixed output without any artificial human wait', async () => {
    const f = fixture('graph', { autonomous: true })
    const result = await f.start()
    expect(result.task.state).toBe('completed')
    expect(result.outputs['out-text']).toEqual({ kind: 'text', text: 'downstream:' + draft.text })
    expect(f.downstreamCommands()).toHaveLength(1)
    expect(f.durableCounts()[0]).toBe(0)
  })

  it('respond-only gate never treats written feedback as consent', async () => {
    const f = fixture('graph', { allowed: ['respond'] })
    await f.start()
    const first = f.current()
    const gate = f.readGate(first)
    expect(gate?.allowed).toEqual(['respond'])
    const before = f.durableCounts()
    await expect(
      f.send(first, 'qa-invalid-respond-approval', {
        gateId: gate!.gateId,
        decision: 'approve'
      })
    ).rejects.toBeDefined()
    expect(f.durableCounts()).toEqual(before)
    await f.send(first, 'qa-respond', { gateId: gate!.gateId, decision: 'respond' })
    const same = f.current()
    if (same.task.state === 'waiting')
      await f.advance(expert, 'qa-respond-next', same.task).catch(() => null)
    const result = f.current()
    expect(result.task.state).not.toBe('completed')
    expect(f.byId[expert].meta.nodeResult ?? null).toBeNull()
    expect(f.downstreamCommands()).toEqual([])
    if (result.task.state === 'waiting') {
      expect(result.task.waitRevision).toBeGreaterThan(first.task.waitRevision)
      expect(f.readGate(result)?.gateId).not.toBe(gate!.gateId)
    }
  })

  it('approve is denied on a reject-only adoption gate, and rejecting never starts downstream', async () => {
    const f = fixture('graph', { allowed: ['reject'], voluntaryWait: true })
    await f.start()
    const view = f.current()
    const gate = f.readGate(view)
    expect(gate?.allowed).toEqual(['reject'])
    const before = f.durableCounts()
    await expect(
      f.send(view, 'qa-unauthorized-approval', { gateId: gate!.gateId, decision: 'approve' })
    ).rejects.toBeDefined()
    expect(f.durableCounts()).toEqual(before)
    await f.send(view, 'qa-reject', { gateId: gate!.gateId, decision: 'reject' })
    expect(f.downstreamCommands()).toEqual([])
    const fresh = f.current()
    if (fresh.task.state === 'waiting')
      await f.advance(expert, 'qa-reject-child', fresh.task).catch(() => null)
    expect(f.current().task.state).not.toBe('completed')
    expect(f.downstreamCommands()).toEqual([])
  })
})

it('H07 durable formal synthetic decision survives SQLite close/reopen and is consumed once',async()=>{
  const f=fixture('graph')
  const started=await f.start()
  const current=f.current(),gate=f.readGate(current)!
  expect(gate.proposalRefs).toHaveLength(1)
  await f.send(current,'fixture-h07-submit',{gateId:gate.gateId,decision:'approve',selectedOutputs:gate.proposalRefs})
  expect(f.current().task.humanDecisionPending?.state).toBe('pending-resume')
  const before=f.durableCounts()
  expect(f.downstreamCommands()).toHaveLength(0)
  f.restart()
  expect(f.durableCounts()).toEqual(before)
  expect(f.current().task.humanDecisionPending?.gateId).toBe(gate.gateId)
  const end=await f.advance(root,'fixture-h07-resume',started.task)
  expect(end.task.state).toBe('completed')
  expect(f.downstreamCommands()).toHaveLength(1)
  expect(f.downstreamCommands()[0].inputValues).toEqual([draft])
  const after=f.durableCounts()
  expect(await f.advance(root,'fixture-h07-resume',started.task)).toEqual({...end,historicalReplay:true})
  expect(f.durableCounts()).toEqual(after)
})

// F10 host boundary: a role is assignment metadata, not a role chosen by a UI
// view filter. The companion native overview harness covers the filter surface;
// this local test covers actual recorded decision identity, not a real person.
it('F10 fixed node humanRole determines the durable synthetic decision actor after canvas and SQLite reopen', async () => {
  const f = fixture('graph', { humanRole: 'writer' })
  const started = await f.start('f10-role-run')
  expect(started.task.state).toBe('waiting')
  const first = f.current()
  const gate = f.readGate(first)!
  expect(gate).toMatchObject({ roleId: 'writer', taskId: first.task.taskId })
  const view = f.overview()!
  expect(view.graph?.roles).toEqual([{ roleId: 'writer', name: '编写者' }, { roleId: 'reviewer', name: '审核者' }])
  expect(view.graph?.nodes.find(n=>n.nodeId === expert)?.humanRole).toBe('writer')
  const counts = f.durableCounts()
  // The presentation can select any role, but an injected view-role field is not
  // an admissible collaboration payload and must not forge a historical actor.
  const decision = { gateId: gate.gateId, decision: 'approve', selectedOutputs: gate.proposalRefs }
  await expect(f.send(first,'f10-role-spoof',{ ...decision, roleId: 'reviewer' })).rejects.toBeDefined()
  expect(f.durableCounts()).toEqual(counts)
  await f.send(first,'f10-role-decision',decision)
  expect(f.current().messages.find(m=>m.eventId==='f10-role-decision')?.actor)
    .toEqual({ kind: 'user', roleId: 'writer' })
  const after = f.durableCounts()
  f.restart()
  expect(f.durableCounts()).toEqual(after)
  const saved = f.current()
  expect(f.readGate(saved)).toMatchObject({ roleId: 'writer', gateId: gate.gateId })
  expect(saved.messages.find(m=>m.eventId==='f10-role-decision')?.actor)
    .toEqual({ kind: 'user', roleId:'writer' })
  const done=await f.advance(root,'f10-role-resume',started.task)
  expect(done.task.state).toBe('completed')
  expect(f.current().messages.find(m=>m.eventId==='f10-role-decision')?.actor)
    .toEqual({ kind:'user', roleId:'writer' })
  expect(f.downstreamCommands()).toHaveLength(1)
})
