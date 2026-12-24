import { afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FLOW_AGENTS_OUTPUTS } from '../src/shared/agent-access/ops/flow-agents'
import { createHash } from 'node:crypto'
import { canonicalCompositeJson, type CompositeManifest } from '../src/shared/composite/manifest'
import { coordinationScopePayload } from '../src/main/agent-flow/coordinator-reviews'
import { canonicalFlowJson } from '../src/shared/agent-flow/semantic-revision'
import { FlowCoordinatorHost } from '../src/main/agent-flow/coordinator-host'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { FlowGraphSchema, type FlowGraph, type FlowNode } from '../src/shared/agent-flow/flow-graph'
import { assembleContextManifest, buildContextManifest } from '../src/shared/agent-flow/context-manifest'
import { CoordinationStore } from '../src/main/agent-flow/coordination-store'
import type { ProjectFile, CanvasNode, PortDecl } from '../src/shared/types'
import type { CoordinationRun } from '../src/main/agent-flow/coordination-store'
import type { FlowAgentRun } from '../src/shared/agent-flow/desktop-tasks'
import type { StageEntryFacts } from '../src/shared/agent-flow/stage-contracts'
import type { NodeExecuteCommand } from '../src/shared/agent-flow/commands'

const directories: string[] = []
const dbs: Database.Database[] = []
afterEach(() => {
  vi.restoreAllMocks()
  dbs.splice(0).forEach((db) => { if (db.open) db.close() })
  directories.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }))
})

function fixture(options: { dbPath?: string; optionalRetained?: boolean; secondTextPort?: boolean; adoption?: boolean; separateSource?: boolean; retainedOverBudget?: boolean; duplicateShortTextMarkdown?: boolean; delegatedReceipts?: boolean } = {}) {
  const db = new Database(options.dbPath ?? ':memory:')
  dbs.push(db)
  migrateDatabase(db)
  db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run('p', 'isolated')
  const text = options.duplicateShortTextMarkdown ? 'short' : 'x'.repeat(1200)
  const json = { payload: 'y'.repeat(options.retainedOverBudget ? 1300 : 400) }
  const putAsset = (portId: string, value: unknown, ordinal: number, nodeId = 'source') => {
    const body = JSON.stringify(value)
    db.prepare('INSERT INTO flow_asset_versions VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      `version-${nodeId}-${portId}`,
      `asset-${nodeId}-${portId}`,
      'p',
      nodeId,
      portId,
      ordinal,
      1,
      0,
      createHash('sha256').update(body).digest('hex'),
      body
    )
    return {
      assetId: `asset-${nodeId}-${portId}`,
      versionId: `version-${nodeId}-${portId}`,
      sourceNodeId: nodeId,
      sourcePortId: portId
    }
  }
  const retainedNodeId = options.separateSource ? 'aux' : 'source'
  const textRef = putAsset('out-text', { kind: 'text', text }, 1, options.delegatedReceipts ? 'underlying-processor' : 'source')
  const jsonRef = putAsset('out-json', { kind: 'json', data: json }, 2, options.delegatedReceipts ? 'aux-processor' : retainedNodeId)
  const bigRef = options.duplicateShortTextMarkdown
    ? putAsset('out-big', { kind: 'text', text: 'b'.repeat(1200) }, 3)
    : null
  const markdownRef = options.duplicateShortTextMarkdown
    ? putAsset('out-markdown', { kind: 'markdown', text }, 4)
    : null
  const retainedType = options.secondTextPort ? 'text' : options.duplicateShortTextMarkdown ? 'any' : 'json'
  const manifest = {
    schemaVersion: 1,
    runtimeVersion: 2,
    capabilityId: 'ctx-cap',
    version: '1.0',
    name: 'context fixture',
    inputs: [
      { id: 'text', label: '文本', type: 'text', required: true, cardinality: options.duplicateShortTextMarkdown ? 'many' : 'one', targets: [{ nodeId: 'n1', portId: 'in-text' }] },
      { id: 'voice', label: '保留', type: retainedType, required: true, cardinality: 'one', targets: [{ nodeId: 'n1', portId: 'in-json' }] }
    ],
    outputs: [{ id: 'result', label: '结果', type: 'text', required: true, cardinality: 'one', source: { nodeId: 'n1', portId: 'out-text' } }],
    graph: { nodes: [{ id: 'n1', nodeType: 'text', contractVersion: 3, title: 'n1', dx: 0, dy: 0, w: 340, h: 300 }], edges: [] }
  } as const
  const contentHash = createHash('sha256').update(canonicalCompositeJson(manifest as unknown as CompositeManifest)).digest('hex')
  db.prepare("INSERT INTO composite_capabilities (id,name,description,tags,latest_version,archived,created_at,updated_at) VALUES (?,?,?,'[]',?,0,0,0)")
    .run('ctx-cap', 'context fixture', '', '1.0')
  db.prepare('INSERT INTO composite_versions (capability_id,version,manifest,content_hash,published_at,published_by) VALUES (?,?,?,?,0,\'test\')')
    .run('ctx-cap', '1.0', JSON.stringify(manifest), contentHash)
  const ports: PortDecl[] = [
    { id: 'in-text', name: '文本', dir: 'in', type: 'text', required: true, cardinality: options.duplicateShortTextMarkdown ? 'many' : 'one' },
    { id: 'in-voice', name: '保留', dir: 'in', type: retainedType, required: true, cardinality: 'one' },
    { id: 'out-result', name: '结果', dir: 'out', type: 'text', required: true, cardinality: 'one' }
  ]
  const nodes: CanvasNode[] = [
    { id: 'main', type: 'agent', contractVersion: 1, title: 'main', x: 0, y: 0, w: 340, h: 300, ports: [], params: { config: '' }, content: { kind: 'empty' }, exec: { status: 'idle' }, meta: {} },
    { id: 'source', type: 'agent', contractVersion: 1, title: 'source', x: 0, y: 0, w: 340, h: 300, ports: [], params: { config: '' }, content: { kind: 'empty' }, exec: { status: 'idle' }, meta: {} },
    { id: 'cap', type: 'composite', contractVersion: 1, title: 'cap', x: 0, y: 0, w: 340, h: 300, ports, params: { config: JSON.stringify({ capabilityId: 'ctx-cap', version: '1.0', contentHash }) }, content: { kind: 'empty' }, exec: { status: 'idle' }, meta: {} },
    { id: 'sink', type: 'agent', contractVersion: 1, title: 'sink', x: 0, y: 0, w: 340, h: 300, ports: [{ id: 'in-text', name: '文本', dir: 'in', type: 'text', required: false, cardinality: 'one' }], params: { config: '' }, content: { kind: 'empty' }, exec: { status: 'idle' }, meta: {} }
  ]
  if (options.separateSource) {
    const source = nodes.find((node) => node.id === 'source')!
    nodes.push({ ...source, id: 'aux', title: 'aux' })
  }
  const cap: FlowNode = {
    nodeId: 'cap',
    title: 'cap',
    participation: 'autonomous',
    kind: 'capability',
    capabilityRef: { kind: 'composite', id: 'ctx-cap', version: '1.0' },
    ...(options.adoption ? { decider: 'human' as const } : {}),
    goal: 'cap',
    completion: 'cap',
    inputs: {
      budgetBytes: 1024,
      overflow: 'ask-human',
      selectors: options.duplicateShortTextMarkdown
        ? [{ sourceStageKey: 'source', path: 'text', required: true }]
        : [
            { sourceStageKey: 'source', path: 'text', required: true },
            { sourceStageKey: retainedNodeId, path: 'payload', required: !options.optionalRetained }
          ]
    }
  }
  const graph = FlowGraphSchema.parse({
    schemaVersion: 1,
    graphId: 'effective',
    name: 'effective',
    goal: 'effective',
    nodes: [
      { nodeId: 'source', title: 'source', participation: 'autonomous', kind: 'agent', goal: 'source', completion: 'source' },
      ...(options.separateSource ? [{ nodeId: 'aux', title: 'aux', participation: 'autonomous' as const, kind: 'agent' as const, goal: 'aux', completion: 'aux' }] : []),
      cap,
      { nodeId: 'sink', title: 'sink', participation: 'autonomous', kind: 'agent', goal: 'sink', completion: 'sink' }
    ],
    edges: [
      ...(options.duplicateShortTextMarkdown
        ? [{ from: { nodeId: 'source', portId: 'out-big' }, to: { nodeId: 'cap', portId: 'in-text' }, kind: 'data' as const }]
        : []),
      { from: { nodeId: 'source', portId: 'out-text' }, to: { nodeId: 'cap', portId: 'in-text' }, kind: 'data' },
      { from: { nodeId: retainedNodeId, portId: options.duplicateShortTextMarkdown ? 'out-markdown' : 'out-json' }, to: { nodeId: 'cap', portId: 'in-voice' }, kind: 'data' },
      { from: { nodeId: 'cap', portId: 'out-result' }, to: { nodeId: 'sink', portId: 'in-text' }, kind: 'data', ...(options.adoption ? { condition: [{ kind: 'human-decision' as const, stageKey: 'cap' }] } : {}) }
    ],
    entry: 'source',
    exits: ['sink']
  })
  const file: ProjectFile = {
    version: 1,
    meta: { id: 'p', name: 'isolated', createdAt: 0, updatedAt: 0, graphVersion: 1 },
    nodes,
    edges: graph.edges.map((edge, index) => ({ id: `edge-${index}`, from: edge.from, to: edge.to })),
    groups: [],
    tldrawSnapshot: {
      store: Object.fromEntries(nodes.map((node) => [
        node.id,
        {
          id: node.id,
          type: 'node-card',
          props: {
            nodeType: node.type,
            title: node.title,
            config: node.params.config,
            text: '',
            mediaId: '',
            mediaPath: '',
            mediaMime: '',
            exec: 'idle',
            w: 340,
            h: 300
          },
          meta: {}
        }
      ]))
    }
  }
  if (options.delegatedReceipts) {
    // Desktop specialists finish with the processor's committed refs, not aliases on their own cards.
    const rows = [
      { nodeId: 'source', ref: textRef, port: 'out-text', value: { kind: 'text', text } },
      { nodeId: 'aux', ref: jsonRef, port: 'out-json', value: { kind: 'json', data: json } }
    ]
    const snapshot = file.tldrawSnapshot as { store: Record<string, { meta: Record<string, unknown> }> }
    for (const { nodeId, ref, port, value } of rows) {
      const taskId = nodeId + '-task'
      db.prepare(`INSERT INTO flow_agent_tasks
        (thread,project_id,task_id,agent_node_id,snapshot_json,skills_json,state,output_refs_json)
        VALUES (?, 'p', ?, ?, '{}', '[]', 'completed', ?)`).run(nodeId, taskId, nodeId, JSON.stringify([ref]))
      snapshot.store[nodeId].meta = {
        nodeRun: { runId: taskId, status: 'success', startedAt: 1, inputs: {} },
        nodeResult: JSON.stringify({ schemaVersion: 1, taskId, outputs: { [port]: value } })
      }
    }
  }
  const config = {
    schemaVersion: 1,
    role: 'coordinator',
    interactionMode: 'autonomous',
    skills: [],
    tools: [{ id: 'agent.dispatch', version: '1' }],
    allowedNodeIds: ['source', ...(options.separateSource ? ['aux'] : []), 'cap', 'sink'],
    maxSteps: 8,
    executionMode: 'graph',
    graph,
    relations: []
  } as const
  const run: CoordinationRun = {
    projectId: 'p',
    nodeId: 'main',
    taskId: 'run',
    goal: 'run',
    config,
    stateNodeId: 'state',
    stateConfig: {
      schemaVersion: 1,
      initialState: 'draft',
      states: ['draft', 'working', 'waiting', 'completed'],
      transitions: [
        { from: 'working', event: 'agent.dispatched', to: 'working' },
        { from: 'working', event: 'agent.completed', to: 'working' },
        { from: 'working', event: 'human.wait', to: 'waiting' },
        { from: 'waiting', event: 'agent.completed', to: 'working' },
        { from: 'working', event: 'flow.completed', to: 'completed' }
      ],
      relations: []
    },
    scopeIds: nodes.map((node) => node.id),
    scopeRevision: createHash('sha256').update(canonicalFlowJson(coordinationScopePayload(file, nodes.map((node) => node.id)))).digest('hex'),
    childIds: ['source', ...(options.separateSource ? ['aux'] : []), 'cap', 'sink'],
    state: 'running',
    phase: 'working',
    revision: 0,
    waitRevision: 1,
    decisions: 0,
    paused: false,
    code: 'FLOW_CONTEXT_OVER_BUDGET',
    contextWaitStageKey: 'cap',
    contextWaitLimitBytes: 1024,
    traceId: 'trace',
    spanId: 'span',
    children: [
      { nodeId: 'source', taskId: 'source-task', goal: 'source', completion: 'source', inputs: [], state: 'completed', outputs: options.duplicateShortTextMarkdown ? [bigRef!, textRef, markdownRef!] : options.separateSource ? [textRef] : [textRef, jsonRef] },
      ...(options.separateSource ? [{ nodeId: 'aux', taskId: 'aux-task', goal: 'aux', completion: 'aux', inputs: [], state: 'completed', outputs: [jsonRef] }] : [])
    ],
    outputs: []
  }
  db.prepare('INSERT INTO flow_coordination_runs VALUES (?,?,?,?)').run('p', 'main', 'run', JSON.stringify(run))
  const commands: NodeExecuteCommand[] = []
  const specialists = {
    // The fixture models already accepted autonomous experts only; collaborator
    // adoption enforcement itself is tested through the real host separately.
    assertAdoptedAssignment: (input: { nodeId: string }, parentId: string, taskId: string) => {
      expect(parentId).toBe('run')
      expect(taskId).toBeTruthy()
      const stage = graph.nodes.find((node) => node.nodeId === input.nodeId)
      if (stage?.kind === 'agent') expect(stage.participation).toBe('autonomous')
    },
    humanDecision: () => false,
    deliveryHandoff: () => undefined,
    executeNodeCommand: vi.fn(async (command: NodeExecuteCommand) => {
      commands.push(command)
      return {
        commandId: command.commandId,
        projectId: command.projectId,
        taskId: command.taskId,
        targetNodeId: command.targetNodeId,
        state: 'committed',
        runId: 'command-run',
        inputs: command.inputs,
        outputRefs: [textRef]
      }
    })
  }
  const makeHost = (database: Database.Database): FlowCoordinatorHost => {
    const host = new FlowCoordinatorHost(
      database,
      (project) => project === 'p' ? file : null,
      (project) => project === 'p',
      specialists as never,
      async () => { throw new Error('no model') },
      async () => undefined
    )
    return host
  }
  const host = makeHost(db)
  const input = {
    projectId: 'p', nodeId: 'main', requestId: 'resume', traceId: 'trace', spanId: 'span',
    action: 'continue', eventId: 'resume', expectedTaskId: 'run', expectedWaitRevision: 1,
    humanConfirmed: 'gui', contextMaterial: 'short'
  } satisfies FlowAgentRun
  const dispatch = () => (host as unknown as {
    dispatchCapability: (
      run: CoordinationRun,
      input: FlowAgentRun,
      next: FlowNode,
      graph: FlowGraph,
      facts: StageEntryFacts,
      edgeState: () => 'satisfied',
      loopIterations: Record<string, number>,
      signal: AbortSignal
    ) => Promise<boolean>
  }).dispatchCapability(
    run,
    input,
    cap,
    graph,
    {
      deliveries: [
        { stageKey: 'source', nodeId: 'source', outputs: options.duplicateShortTextMarkdown ? [{ kind: 'text', text: 'b'.repeat(1200) }, { kind: 'text', text }, { kind: 'markdown', text }] : options.separateSource ? [{ kind: 'text', text }] : [{ kind: 'text', text }, { kind: 'json', data: json }], humanDecided: false },
        ...(options.separateSource ? [{ stageKey: 'aux', nodeId: 'aux', outputs: [{ kind: 'json', data: json }], humanDecided: false }] : [])
      ],
      reviews: []
    },
    () => 'satisfied',
    {},
    new AbortController().signal
  )
  return { db, file, host, makeHost, run, cap, graph, input, commands, dispatch, textRef }
}

describe('BL-40 effective context inputs', () => {
  it('replaces only the material contribution when one source feeds two ports', async () => {
    const f = fixture()
    await f.dispatch()
    expect(f.commands).toHaveLength(1)
    const command = f.commands[0]
    expect(command.inputs).toHaveLength(1)
    expect(command.inputs[0]).toMatchObject({ targetPortId: 'in-voice' })
    expect(command.contextMaterial).toEqual({ targetPortId: 'in-text', text: 'short' })
    const child = f.run.children.find((item) => item.nodeId === 'cap')!
    expect(child.contextManifest?.entries).toMatchObject([
      { sourceStageKey: 'source', path: 'payload', value: 'y'.repeat(400) },
      { sourceStageKey: 'human:context', path: 'text', value: 'short' }
    ])
    expect(child.contextManifest?.budget).toMatchObject({ exceeded: false })
  })

  it('keeps a fixed contribution from a different shape in the same effective set', async () => {
    const f = fixture({ separateSource: true })
    await f.dispatch()
    expect(f.commands).toHaveLength(1)
    expect(f.commands[0].inputs[0].assets[0].sourceNodeId).toBe('aux')
    const child = f.run.children.find((item) => item.nodeId === 'cap')!
    expect(child.contextManifest?.entries).toMatchObject([
      { sourceStageKey: 'aux', path: 'payload' },
      { sourceStageKey: 'human:context', path: 'text', value: 'short' }
    ])
  })

  it('readmits an originally dropped optional contribution when material makes room', async () => {
    const f = fixture({ optionalRetained: true })
    await f.dispatch()
    expect(f.commands).toHaveLength(1)
    const child = f.run.children.find((item) => item.nodeId === 'cap')!
    expect(child.contextManifest?.entries).toMatchObject([
      { sourceStageKey: 'source', path: 'payload', required: false },
      { sourceStageKey: 'human:context', path: 'text', required: true }
    ])
    expect(child.contextManifest?.dropped).toEqual([])
    expect(child.contextManifest?.budget.exceeded).toBe(false)
  })

  it('fails before execution when the retained optional contribution no longer fits', async () => {
    const f = fixture({ optionalRetained: true })
    f.input.contextMaterial = 'z'.repeat(800)
    await expect(f.dispatch()).rejects.toMatchObject({ code: 'FLOW_CONTEXT_OVER_BUDGET' })
    expect(f.commands).toEqual([])
    expect(f.run.children.some((item) => item.nodeId === 'cap')).toBe(false)
  })

  it('rejects when the retained source is itself over budget before material', async () => {
    const f = fixture({ optionalRetained: true, retainedOverBudget: true })
    await expect(f.dispatch()).rejects.toMatchObject({ code: 'FLOW_CONTEXT_OVER_BUDGET' })
    expect(f.commands).toEqual([])
    expect(f.run.children.some((item) => item.nodeId === 'cap')).toBe(false)
  })

  it('keeps command inputs and deduplicated entries aligned for text and markdown', async () => {
    const f = fixture({ duplicateShortTextMarkdown: true })
    await f.dispatch()
    expect(f.commands).toHaveLength(1)
    const command = f.commands[0]
    expect(command.inputs).toHaveLength(1)
    expect(command.inputs[0]).toMatchObject({ targetPortId: 'in-voice' })
    expect(command.inputs[0].assets[0].sourcePortId).toBe('out-markdown')
    expect(command.contextMaterial).toEqual({ targetPortId: 'in-text', text: 'short' })
    const child = f.run.children.find((item) => item.nodeId === 'cap')!
    expect(child.contextManifest?.entries).toHaveLength(2)
    expect(child.contextManifest?.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceStageKey: 'source', path: 'text', kind: 'markdown', value: 'short' }),
      expect.objectContaining({ sourceStageKey: 'human:context', kind: 'text', value: 'short' })
    ]))
    expect(child.contextManifest?.dropped).toEqual([])
    expect(child.contextManifest?.budget.exceeded).toBe(false)
  })

  it('collects optional candidates above 1 MiB without a synthetic budget cap', () => {
    const large = 'o'.repeat(1048576 + 10)
    const manifest = buildContextManifest('cap', {
      selectors: [{ sourceStageKey: 'source', path: 'payload', required: false }],
      budgetBytes: 1024
    }, [{
      stageKey: 'source', nodeId: 'source', humanDecided: false,
      outputs: [{ kind: 'json', data: { payload: large } }]
    }], { includeAllCandidates: true })
    expect(manifest.entries).toHaveLength(1)
    expect(manifest.entries[0]).toMatchObject({ required: false, value: large })
    expect(manifest.dropped).toEqual([])
    expect(manifest.budget.limitBytes).toBe(1024)
    expect(manifest.budget.usedBytes).toBeGreaterThan(1048576)
  })

  it('deduplicates identical text and markdown contributions before budgeting', () => {
    const inputs = {
      selectors: [{ sourceStageKey: 'source', path: 'text', required: true }],
      budgetBytes: 1024
    }
    const text = buildContextManifest('cap', inputs, [
      { stageKey: 'source', nodeId: 'source', outputs: [{ kind: 'text', text: 'same' }], humanDecided: false }
    ])
    const markdown = buildContextManifest('cap', inputs, [
      { stageKey: 'source', nodeId: 'source', outputs: [{ kind: 'markdown', text: 'same' }], humanDecided: false }
    ])
    const manifest = assembleContextManifest('cap', 1024, [...text.entries, ...markdown.entries])
    expect(manifest.entries).toHaveLength(1)
    expect(manifest.budget).toMatchObject({ exceeded: false, usedBytes: manifest.entries[0].bytes })
    expect(manifest.dropped).toEqual([])
  })

  it('keeps required contributions from different sources even when their values are identical', () => {
    const manifest = buildContextManifest('cap', {
      selectors: [
        { sourceStageKey: 'source-a', path: 'text', required: true },
        { sourceStageKey: 'source-b', path: 'text', required: true }
      ],
      budgetBytes: 1024
    }, [
      { stageKey: 'source-a', nodeId: 'source-a', outputs: [{ kind: 'text', text: 'same' }], humanDecided: false },
      { stageKey: 'source-b', nodeId: 'source-b', outputs: [{ kind: 'text', text: 'same' }], humanDecided: false }
    ])
    expect(manifest.entries.map((entry) => entry.sourceStageKey)).toEqual(['source-a', 'source-b'])
  })

  it('selects only edges whose own output resolves the declared selector path', () => {
    const f = fixture()
    const internals = f.host as unknown as {
      graphFacts: (run: CoordinationRun) => StageEntryFacts
      selectedIncomingEdges: (
        run: CoordinationRun,
        node: import('../src/shared/agent-flow/flow-graph').FlowNode,
        graph: import('../src/shared/agent-flow/flow-graph').FlowGraph,
        facts: StageEntryFacts,
        edgeState: () => 'satisfied'
      ) => import('../src/shared/agent-flow/flow-graph').FlowGraph['edges']
    }
    const facts = internals.graphFacts(f.run)
    const textOnly = {
      ...f.cap,
      inputs: {
        budgetBytes: 1024,
        selectors: [{ sourceStageKey: 'source', path: 'text', required: true }]
      }
    }
    const payloadOnly = {
      ...f.cap,
      inputs: {
        budgetBytes: 1024,
        selectors: [{ sourceStageKey: 'source', path: 'payload', required: true }]
      }
    }
    expect(internals.selectedIncomingEdges(f.run, textOnly, f.graph, facts, () => 'satisfied')
      .map((edge) => edge.to.portId)).toEqual(['in-text'])
    expect(internals.selectedIncomingEdges(f.run, payloadOnly, f.graph, facts, () => 'satisfied')
      .map((edge) => edge.to.portId)).toEqual(['in-voice'])
  })

  it('rejects ambiguous text targets instead of silently choosing the first port', async () => {
    const f = fixture({ secondTextPort: true })
    await expect(f.dispatch()).rejects.toMatchObject({ code: 'FLOW_CONTEXT_MATERIAL_AMBIGUOUS' })
    expect(f.commands).toEqual([])
  })

  it('persists capability adoption and releases a human-decision downstream edge', async () => {
    const f = fixture({ adoption: true })
    await f.dispatch()
    const capability = f.run.children.find((child) => child.nodeId === 'cap')!
    expect(capability).toMatchObject({ state: 'waiting', adoptionPending: true })
    const coordination = new CoordinationStore(f.db)
    const waiting = coordination.overview('p', 'main')!
    expect(waiting).toMatchObject({ state: 'waiting', code: 'HUMAN_ADOPTION_REQUIRED' })
    expect(waiting.children.find((child) => child.nodeId === 'cap')).toMatchObject({
      state: 'waiting', taskId: capability.taskId, adoptionPending: true
    })
    expect(waiting.children.some((child) => child.nodeId === 'sink')).toBe(false)
    const internals = f.host as unknown as {
      graphStep: (run: CoordinationRun, input: FlowAgentRun, signal: AbortSignal) => Promise<boolean>
      dispatchRoutedAgent: (
        run: CoordinationRun,
        input: FlowAgentRun,
        next: FlowNode
      ) => Promise<boolean>
    }
    vi.spyOn(internals, 'dispatchRoutedAgent').mockImplementation(async (run, _input, next) => {
      run.children.push({
        nodeId: next.nodeId,
        taskId: 'sink-task',
        goal: next.goal,
        completion: next.completion,
        inputs: [],
        state: 'completed',
        outputs: [f.textRef]
      })
      return true
    })
    await expect(internals.graphStep(f.run, { ...f.input, humanConfirmed: false }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'HUMAN_CONFIRMATION_REQUIRED' })
    expect(f.run.children.some((child) => child.nodeId === 'sink')).toBe(false)
    const step = () => internals.graphStep(f.run, f.input, new AbortController().signal)
    await step()
    await step()
    expect(capability.humanDecided).toBe(true)
    expect(capability.adoptionPending).toBeUndefined()
    expect(f.run.state).toBe('completed')
    expect(f.run.stageDeliveries?.find((record) => record.nodeId === 'cap')).toMatchObject({
      humanDecided: true,
      stale: false
    })
    const facts = (f.host as unknown as {
      graphFacts: (run: CoordinationRun) => StageEntryFacts
    }).graphFacts(f.run)
    expect(facts.deliveries.find((delivery) => delivery.stageKey === 'cap')?.humanDecided).toBe(true)
    const persisted = new CoordinationStore(f.db).latest('p', 'main')!
    expect(persisted.children.find((child) => child.nodeId === 'cap')?.humanDecided).toBe(true)
    expect(coordination.overview('p', 'main')!.children.some((child) => child.adoptionPending)).toBe(false)
    expect(persisted.stageDeliveries?.find((record) => record.nodeId === 'cap')?.humanDecided).toBe(true)
  })
})

describe('human context budget admission through the public coordinator', () => {
  async function waiting(options: Parameters<typeof fixture>[0] = {}) {
    const f = fixture({ adoption: true, ...options })
    f.run.stateConfig.transitions.push({ from: 'waiting', event: 'human.continue', to: 'working' })
    // Establish the wait using the production capability path, rather than hand-writing its budget.
    f.input.contextMaterial = ''
    await f.dispatch()
    const store = new CoordinationStore(f.db)
    const initial = store.latest('p', 'main')!
    expect(initial).toMatchObject({ state: 'waiting', code: 'FLOW_CONTEXT_OVER_BUDGET' })
    return { ...f, store, initial, resume: { ...f.input, expectedWaitRevision: initial.waitRevision } }
  }

  it.each([false, true])('keeps the entire wait and its single-use receipt untouched (optional retained=%s)', async (optionalRetained) => {
    const f = await waiting({ optionalRetained })
    const overview = f.store.overview('p', 'main')!
    const baseline = JSON.stringify(overview)
    expect(overview.contextMaterialWait).toEqual({ stageKey: 'cap', waitRevision: f.initial.waitRevision,
      limitBytes: 1024, retainedBytes: 402 })
    const wire = FLOW_AGENTS_OUTPUTS['flowRun.overview'].parse({ projectId: 'p', overview })
    expect(wire.overview?.contextMaterialWait).toEqual(overview.contextMaterialWait)
    expect(baseline).not.toContain('y'.repeat(400))
    for (const material of ['a'.repeat(800), '乐'.repeat(1080), 'a'.repeat(621)]) {
      await expect(f.host.run({ ...f.resume, contextMaterial: material }))
        .rejects.toMatchObject({ code: 'FLOW_CONTEXT_OVER_BUDGET' })
      expect(f.store.latest('p', 'main')).toEqual(f.initial)
      expect(JSON.stringify(f.store.overview('p', 'main'))).toBe(baseline)
      expect(f.commands).toHaveLength(0)
    }
    const exact = { ...f.resume, contextMaterial: 'a'.repeat(620) } // 622 + 402 = 1024
    expect((await f.host.run(exact)).task).toMatchObject({ state: 'waiting', code: 'HUMAN_ADOPTION_REQUIRED' })
    const adopted = f.store.overview('p', 'main')!
    expect(FLOW_AGENTS_OUTPUTS['flowRun.overview'].parse({ projectId: 'p', overview: adopted })
      .overview?.children.find((item) => item.nodeId === 'cap')?.adoptionPending).toBe(true)
    expect((await f.host.run(exact)).task.code).toBe('HUMAN_ADOPTION_REQUIRED')
    expect(f.commands).toHaveLength(1)
    expect(f.commands[0].inputs[0].assets[0].versionId).toBe('version-source-out-json')
    expect(f.store.latest('p', 'main')!.children.find((child) => child.nodeId === 'cap')!
      .contextManifest!.budget.usedBytes).toBe(1024)
    await expect(f.host.run({ ...exact, contextMaterial: 'changed' })).rejects.toMatchObject({ code: 'RESUME_CONFLICT' })
    expect(f.commands).toHaveLength(1)
  })

  it('resumes after a layout-only save when completed specialists returned their processors’ immutable refs', async () => {
    const f = await waiting({ separateSource: true, delegatedReceipts: true })
    expect(f.store.overview('p', 'main')!.contextMaterialWait?.retainedBytes).toBe(402)
    const receipts = () => f.db.prepare('SELECT COUNT(*) AS n FROM flow_asset_submissions').get()
    expect(receipts()).toEqual({ n: 0 })
    await expect(f.host.run({ ...f.resume, contextMaterial: 'z'.repeat(800) })).rejects.toMatchObject({ code: 'FLOW_CONTEXT_OVER_BUDGET' })
    expect(receipts()).toEqual({ n: 0 })
    expect(f.store.latest('p', 'main')).toEqual(f.initial)
    f.file.meta.graphVersion++ // A layout save does not change semantic revision.
    await expect(f.host.run({ ...f.resume, contextMaterial: 'short' }))
      .resolves.toMatchObject({ task: { state: 'waiting', code: 'HUMAN_ADOPTION_REQUIRED' } })
    expect(f.commands).toHaveLength(1)
    expect(f.commands[0].contextMaterial).toEqual({ targetPortId: 'in-text', text: 'short' })
    expect(f.commands[0].inputs).toMatchObject([{ targetPortId: 'in-voice', assets: [{ sourceNodeId: 'aux', sourcePortId: 'out-json' }] }])
    const child = f.store.latest('p', 'main')!.children.find((item) => item.nodeId === 'cap')!
    expect(child.contextManifest?.entries).toMatchObject([{ value: 'y'.repeat(400) }, { value: 'short' }])
    expect(receipts()).toEqual({ n: 1 })
  })

  it('reopens the same SQLite wait, rejects stale or unconfirmed resumes, and admits one corrected command', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'flow-material-reopen-'))
    directories.push(dir)
    const dbPath = join(dir, 'run.db')
    const f = await waiting({ dbPath })
    const over = { ...f.resume, contextMaterial: 'z'.repeat(800) }
    await expect(f.host.run(over)).rejects.toMatchObject({ code: 'FLOW_CONTEXT_OVER_BUDGET' })
    f.db.close()
    const reopenedDb = new Database(dbPath)
    dbs.push(reopenedDb)
    const reopened = f.makeHost(reopenedDb)
    expect(new CoordinationStore(reopenedDb).latest('p', 'main')).toEqual(f.initial)
    const repaired = { ...f.resume, contextMaterial: 'short' }
    await expect(reopened.run({ ...repaired, humanConfirmed: undefined }))
      .rejects.toMatchObject({ name: 'ZodError' }) // wire schema rejects unconfirmed material
    await expect(reopened.run({ ...repaired, humanConfirmed: undefined, contextMaterial: undefined }))
      .rejects.toMatchObject({ code: 'HUMAN_CONFIRMATION_REQUIRED' })
    await expect(reopened.run({ ...repaired, projectId: 'another-project' }))
      .rejects.toMatchObject({ code: 'FLOW_PROJECT_INACTIVE' })
    await expect(reopened.run({ ...repaired, expectedTaskId: 'another-run' }))
      .rejects.toMatchObject({ code: 'RESUME_CONFLICT' })
    await expect(reopened.run({ ...repaired, expectedWaitRevision: f.initial.waitRevision + 1 }))
      .rejects.toMatchObject({ code: 'RESUME_CONFLICT' })
    expect(f.commands).toHaveLength(0)
    expect((await reopened.run(repaired)).task.code).toBe('HUMAN_ADOPTION_REQUIRED')
    expect(f.commands).toHaveLength(1)
  })

  it('rejects a changed canvas semantic revision even with an otherwise valid correction', async () => {
    const f = await waiting()
    f.file.nodes.find((node) => node.id === 'source')!.params.config = 'changed since the preview'
    await expect(f.host.run({ ...f.resume, contextMaterial: 'short' })).rejects.toMatchObject({ code: 'FLOW_REVISION_CONFLICT' })
    expect(f.store.latest('p', 'main')).toEqual(f.initial)
    expect(f.commands).toHaveLength(0)
  })

  it('does not reopen a stopped wait', async () => {
    const f = await waiting()
    await expect(f.host.run({ ...f.resume, contextMaterial: 'x'.repeat(800) }))
      .rejects.toMatchObject({ code: 'FLOW_CONTEXT_OVER_BUDGET' })
    const repaired = { ...f.resume, contextMaterial: '新材料' }
    expect(f.host.stop({ projectId: 'p', nodeId: 'main' })?.state).toBe('cancelled')
    await expect(f.host.run(repaired)).rejects.toMatchObject({ code: 'RESUME_CONFLICT' })
    expect(f.commands).toHaveLength(0)
  })

  it('rejects a too-large edit even for a previously saved wait without reservation counts', async () => {
    const f = await waiting()
    const prior = { ...f.initial }
    delete prior.contextWaitRetainedBytes
    f.store.save(prior)
    await expect(f.host.run({ ...f.resume, contextMaterial: 'a'.repeat(800) }))
      .rejects.toMatchObject({ code: 'FLOW_CONTEXT_OVER_BUDGET' })
    expect(f.store.latest('p', 'main')).toEqual(prior)
    expect(f.commands).toHaveLength(0)
    expect((await f.host.run({ ...f.resume, contextMaterial: '湿地与麋鹿。' })).task.code).toBe('HUMAN_ADOPTION_REQUIRED')
    expect(f.commands).toHaveLength(1)
  })
})
