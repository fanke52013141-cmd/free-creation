import { afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import type { ProjectFile } from '../src/shared/types'
import type { FlowGraph, FlowNode } from '../src/shared/agent-flow/flow-graph'
import { FlowGraphSchema, validateFlowGraph } from '../src/shared/agent-flow/flow-graph'
import {
  canvasNodeId,
  compileFlowGraph,
  type CompiledGraph
} from '../src/shared/agent-flow/flow-graph-compiler'
import { buildCapabilityCatalog } from '../src/shared/agent-flow/capability-catalog'
import { AgentNodeConfigSchema } from '../src/shared/agent-flow/node-contracts'
import { diffGraphDefinitions } from '../src/shared/agent-flow/flow-definition'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { FlowDefinitionStore } from '../src/main/agent-flow/definition-store'
import { FlowSkillStore } from '../src/main/agent-flow/skill-store'
import { FlowBuilderHost } from '../src/main/agent-flow/builder-host'
import { exportCanvasFlowGraph } from '../src/main/agent-flow/graph-canvas-export'
import { bindCoordinatorReviews } from '../src/main/agent-flow/coordinator-reviews'
import { runFlowAgentOperation } from '../src/main/agent-access/flow-agents-ops'
import type { ProfessionalStageContract } from '../src/shared/agent-flow/professional-contract'

const injected = vi.hoisted(() => ({ db: null as Database.Database | null }))
vi.mock('../src/main/store/db', async (original) => ({
  ...(await original<typeof import('../src/main/store/db')>()),
  getDb: () =>
    injected.db ??
    (() => {
      throw Error('unexpected database')
    })()
}))
vi.mock('../src/main/store/composite.repo', async (original) => ({
  ...(await original<typeof import('../src/main/store/composite.repo')>()),
  listAllCompositeVersions: () => []
}))

const dbs: Database.Database[] = []
afterEach(() => {
  dbs.splice(0).forEach((db) => db.close())
  injected.db = null
})

const catalog = buildCapabilityCatalog()
const tool = { id: 'node.execute', version: '1' }
const projected = (id: string, from = 'brief') => ({
  sourceStageKey: from,
  sourcePortId: 'out-text',
  path: 'text',
  required: true,
  consumer: { kind: 'tool' as const, nodeId: id, targetPortId: 'in-value' }
})
const edge = (
  from: string,
  to: string,
  inPort = 'in-text',
  outPort = 'out-text'
): FlowGraph['edges'][number] => ({
  from: { nodeId: from, portId: outPort },
  to: { nodeId: to, portId: inPort },
  kind: 'data'
})

const selectStage = (nodeId: string) => ({
  nodeId,
  title: nodeId,
  goal: '完成阶段',
  completion: '正式交付'
})
const textCap = {
  kind: 'capability' as const,
  participation: 'autonomous' as const,
  capability: 'text-pass@1'
}
const approved = (hash = 'sha256:' + 'a'.repeat(64)): ProfessionalStageContract => ({
  profile: 'professional-v1',
  method: {
    instructions: '先确定创作目标',
    skills: [{ id: 'planning', version: '1', contentHash: hash, load: 'required-core' }]
  },
  outputs: [{ portId: 'out-text', kind: 'text', minCount: 1, maxCount: 1 }],
  approval: 'human'
})

function scoped(professional = approved()): FlowGraph {
  return FlowGraphSchema.parse({
    schemaVersion: 1,
    inputProtocol: 'scoped-v2',
    graphId: 'creative',
    name: '定版创作',
    goal: '编排',
    entry: 'brief',
    exits: ['sink'],
    nodes: [
      {
        ...selectStage('brief'),
        kind: 'human-task',
        participation: 'human',
        scopedInputs: { budgetBytes: 0, selectors: [] }
      },
      {
        ...selectStage('author'),
        kind: 'agent',
        participation: 'collaborative',
        decisions: { allowed: ['approve', 'edit', 'reject'] },
        professional,
        tools: [tool],
        modelDefinitionId: 'fixture',
        allowedNodeIds: ['private-tool'],
        scopedInputs: {
          budgetBytes: 1024,
          requestBudgetBytes: 12288,
          selectors: [projected('private-tool')]
        }
      },
      { ...selectStage('private-tool'), ...textCap, toolOf: 'author' },
      {
        ...selectStage('sink'),
        ...textCap,
        scopedInputs: { budgetBytes: 1024, selectors: [projected('sink', 'author')] }
      }
    ],
    edges: [
      edge('brief', 'author'),
      edge('brief', 'private-tool', 'in-value'),
      edge('author', 'sink', 'in-value')
    ]
  })
}

const reviewNode = (nodeId: string, sources?: FlowNode['subjectSources']) => ({
  ...selectStage(nodeId),
  kind: 'review' as const,
  participation: 'autonomous' as const,
  modelDefinitionId: 'review-model',
  review: { criteria: '材料须完整', rejectPolicy: 'stop', maxReworks: 0 },
  ...(sources ? { subjectSources: sources } : {})
})
const legacyReview = (reviews: ReturnType<typeof reviewNode>[]): FlowGraph =>
  FlowGraphSchema.parse({
    schemaVersion: 1,
    graphId: 'legacy',
    name: '旧审核',
    goal: '审核',
    entry: 'author',
    exits: ['sink', ...reviews.map(({ nodeId }) => nodeId)],
    nodes: [
      {
        ...selectStage('author'),
        kind: 'agent',
        participation: 'autonomous',
        modelDefinitionId: 'producer',
        allowedNodeIds: ['sink']
      },
      { ...selectStage('sink'), ...textCap },
      ...reviews
    ],
    edges: [
      edge('author', 'sink', 'in-value'),
      ...reviews.map(({ nodeId }) => edge('author', nodeId))
    ]
  })

const file = (): ProjectFile => ({
  version: 1,
  meta: { id: 'p', name: '本地测', createdAt: 0, updatedAt: 0, graphVersion: 1 },
  nodes: [],
  edges: [],
  groups: [],
  tldrawSnapshot: { store: {} }
})
function canvas(compiled: CompiledGraph, buildId: string): ProjectFile {
  const project = file()
  project.nodes = compiled.nodes.map(({ id, type, contractVersion, config }) => ({
    id,
    type,
    contractVersion,
    params: { config }
  })) as ProjectFile['nodes']
  project.edges = compiled.edges.map((value, index) => ({ id: 'e-' + index, ...value }))
  project.tldrawSnapshot = {
    store: Object.fromEntries(
      compiled.nodes.map((node) => [
        node.id,
        {
          id: node.id,
          x: node.x,
          y: node.y,
          type: 'node-card',
          props: { nodeType: node.type, title: node.title, text: node.text, config: node.config },
          meta: { flowBuildId: buildId }
        }
      ])
    )
  }
  return project
}

function fixture() {
  const db = new Database(':memory:')
  dbs.push(db)
  migrateDatabase(db)
  injected.db = db
  db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run(
    'p',
    'test'
  )
  const project = file()
  const store = new FlowSkillStore(db)
  const add = (version: string) =>
    store.import({
      schemaVersion: 1,
      id: 'planning',
      version,
      name: '创作',
      description: '边界',
      instructions: '只使用已批准的材料',
      requiredTools: [tool],
      resources: {}
    })
  const host = new FlowBuilderHost(
    db,
    () => project,
    () => true,
    async () => {
      throw new Error('graph proposals cannot invoke a model')
    }
  )
  const defs = new FlowDefinitionStore(
    db,
    () => project,
    () => catalog
  )
  return { db, store, add, host, defs }
}

describe('opt-in professional graph and installation preflight', () => {
  it('keeps graph/scoped declarations and exact id/version in compiled specialist; does not put a Skill resource in the node', () => {
    const graph = scoped()
    expect(validateFlowGraph(graph)).toEqual({ ok: true })
    const compiled = compileFlowGraph(graph)
    const agent = JSON.parse(compiled.nodes.find(({ id }) => id === canvasNodeId('author'))!.config)
    const driver = JSON.parse(
      compiled.nodes.find(({ id }) => id === compiled.coordinatorNodeId)!.config
    )
    expect(agent.skills).toEqual([{ id: 'planning', version: '1' }])
    expect(agent).not.toHaveProperty('professional')
    expect(driver.graph.inputProtocol).toBe('scoped-v2')
    expect(
      driver.graph.nodes.find(({ nodeId }: FlowNode) => nodeId === canvasNodeId('author'))
        .professional
    ).toEqual(approved())
  })

  it('rejects undefined ports, cardinality/type mismatches, unregistered schema, and nonexistent adoption policy', () => {
    const variants: Array<[ProfessionalStageContract, string]> = [
      [
        { ...approved(), outputs: [{ ...approved().outputs[0], portId: 'out-unknown' }] },
        'PROFESSIONAL_OUTPUT_PORT_INVALID'
      ],
      [
        { ...approved(), outputs: [{ ...approved().outputs[0], maxCount: 2 }] },
        'PROFESSIONAL_OUTPUT_PORT_INVALID'
      ],
      [
        { ...approved(), outputs: [{ ...approved().outputs[0], kind: 'image' }] },
        'PROFESSIONAL_OUTPUT_PORT_INVALID'
      ],
      [
        {
          ...approved(),
          outputs: [
            {
              portId: 'out-json',
              kind: 'json',
              minCount: 1,
              maxCount: 1,
              schemaRef: { id: 'missing', version: 1 }
            }
          ]
        },
        'PROFESSIONAL_SCHEMA_UNKNOWN'
      ],
      [{ ...approved(), approval: 'ai-review' }, 'PROFESSIONAL_APPROVAL_UNSUPPORTED']
    ]
    for (const [contract, code] of variants) {
      expect(validateFlowGraph(scoped(contract))).toMatchObject({
        ok: false,
        errors: expect.arrayContaining([expect.objectContaining({ nodeId: 'author', code })])
      })
    }
  })

  it('preserves method in saved-canvas export/diff, and refuses silently editing the installed Skill binding', () => {
    const graph = scoped()
    const compiled = compileFlowGraph(graph)
    const preview = {
      ...compiled,
      source: 'graph' as const,
      projectId: 'p',
      buildId: 'b',
      state: 'committed' as const,
      semanticRevision: 'exact',
      graph
    }
    const file = canvas(compiled, 'b')
    const exported = exportCanvasFlowGraph(file, preview, catalog)
    expect(exported.graph.nodes.find(({ nodeId }) => nodeId === 'author')?.professional).toEqual(
      approved()
    )
    expect(
      diffGraphDefinitions(
        { name: 'v1', graph },
        { name: 'v1', graph: scoped(approved('sha256:' + 'b'.repeat(64))) }
      ).nodes
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ nodeId: 'author', fields: ['professional'] })
      ])
    )
    const store = file.tldrawSnapshot as { store: Record<string, { props: { config: string } }> }
    const author = store.store[canvasNodeId('author')]
    author.props.config = JSON.stringify({
      ...JSON.parse(author.props.config),
      skills: [{ id: 'planning', version: '2' }]
    })
    expect(() => exportCanvasFlowGraph(file, preview, catalog)).toThrow(
      /FLOW_CANVAS_EXPORT_UNSUPPORTED/
    )
  })

  it('consults actual installed Skill hash for publish/propose/authorize; never falls back to a newer version', async () => {
    const f = fixture()
    f.add('2')
    const request = { projectId: 'p', requestId: 'req', graph: scoped() }
    await expect(f.host.proposeGraph(request)).rejects.toMatchObject({ code: 'SKILL_MISSING' })
    expect(() => f.defs.publishGraph({ ...request, definitionId: 'd', name: '锁定' })).toThrow(
      /SKILL_MISSING/
    )
    const skill = f.add('1')
    await expect(f.host.proposeGraph(request)).rejects.toMatchObject({
      code: 'PROFESSIONAL_SKILL_MISMATCH'
    })
    const matching = { ...request, graph: scoped(approved(skill.contentHash)) }
    const d = f.defs.publishGraph({ ...matching, definitionId: 'd', name: '锁定' })
    expect(f.defs.getGraph('p', 'd', 1)?.graph).toEqual(d.graph)
    const proposal = await f.host.proposeGraph(matching)
    const context = {
      activeProjectId: () => 'p',
      diagnostics: { traceId: 'trace', spanId: 'span' }
    }
    expect(
      await runFlowAgentOperation('flowGraph.validate', { graph: matching.graph }, context)
    ).toMatchObject({ ok: true })
    f.store.setEnabled('planning', '1', false)
    await expect(
      f.host.authorizeGraph({ projectId: 'p', buildId: proposal.buildId })
    ).rejects.toMatchObject({ code: 'SKILL_DISABLED' })
    expect(
      await runFlowAgentOperation('flowGraph.validate', { graph: matching.graph }, context)
    ).toMatchObject({ ok: false, errors: [{ code: 'SKILL_DISABLED' }] })
    expect(
      await runFlowAgentOperation('flowGraph.compile', { graph: matching.graph }, context)
    ).toMatchObject({ ok: false, compiled: null, errors: [{ code: 'SKILL_DISABLED' }] })
    // Historical published definition is still inspectable even after the skill is disabled.
    expect(f.defs.getGraph('p', 'd', 1)?.graph).toEqual(d.graph)
  })
})

describe('legacy graph review binding matches real host', () => {
  it('keeps a correctly bound review runnable in compiler and host', () => {
    const compiled = compileFlowGraph(legacyReview([reviewNode('review')]))
    expect(compiled.runnable).toBe(true)
    const file = canvas(compiled, 'b')
    expect(
      bindCoordinatorReviews(
        file,
        [canvasNodeId('review')],
        [canvasNodeId('author')],
        new Set(compiled.nodes.map(({ id }) => id)),
        'task'
      )
    ).toHaveLength(1)
  })

  it.each([
    [reviewNode('review', [{ nodeId: 'sink', portId: 'out-text' }])],
    [reviewNode('review'), reviewNode('also-review')]
  ])(
    'fails before execution for mismatched source node/port or repeated reviewer owner',
    (...param) => {
      const reviews = param.flat() as ReturnType<typeof reviewNode>[]
      const compiled = compileFlowGraph(legacyReview(reviews))
      expect(compiled.runnable).toBe(false)
      expect(compiled.runtimeErrors).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'FLOW_REVIEW_BINDING_REQUIRED' })])
      )
      const file = canvas(compiled, 'b')
      expect(() =>
        bindCoordinatorReviews(
          file,
          reviews.map(({ nodeId }) => canvasNodeId(nodeId)),
          [canvasNodeId('author')],
          new Set(compiled.nodes.map(({ id }) => id)),
          'task'
        )
      ).toThrow(/FLOW_REWORK_SCOPE_INVALID/)
    }
  )
})

describe('scoped graph parallelism as a versioned template budget', () => {
  const driver = ({
    nodes,
    coordinatorNodeId
  }: Pick<CompiledGraph, 'nodes' | 'coordinatorNodeId'>) =>
    JSON.parse(nodes.find(({ id }) => id === coordinatorNodeId)!.config)

  it('publishes an edited scoped canvas cap and reapplies the saved definition on two fresh builds', async () => {
    const f = fixture()
    const graph = scoped(approved(f.add('1').contentHash))
    const record = { projectId: 'p', definitionId: 'pipeline', name: '复用' }
    const prior = f.defs.publishGraph({ ...record, graph })
    const compiled = compileFlowGraph(graph)
    const preview = await f.host.proposeGraph({ projectId: 'p', requestId: 'one', graph })
    expect(driver(preview)).not.toHaveProperty('maxParallelTasks')
    const file = canvas(compiled, preview.buildId)
    const store = file.tldrawSnapshot as { store: Record<string, { props: { config: string } }> }
    const root = store.store[compiled.coordinatorNodeId]!.props
    root.config = JSON.stringify({ ...driver(preview), maxParallelTasks: 3 })
    const exported = exportCanvasFlowGraph(file, preview, catalog)
    expect(exported.graph.budgets.maxParallelTasks).toBe(3)
    const version = f.defs.publishGraph({ ...record, graph: exported.graph })
    expect(version.contentHash).not.toBe(prior.contentHash)
    expect(f.defs.diffGraph('p', 'pipeline', 1, 2).budgetsChanged).toBe(true)
    expect(f.defs.getGraph('p', 'pipeline', 1)).toEqual(prior)
    for (const requestId of ['two', 'three']) {
      const { graph, definitionId, version, contentHash } = f.defs.getGraph('p', 'pipeline', 2)!
      const proposal = await f.host.proposeGraph({
        projectId: 'p',
        requestId,
        graph,
        sourceGraph: { definitionId, version, contentHash }
      })
      const saved = await f.host.authorizeGraph({ projectId: 'p', buildId: proposal.buildId })
      expect(driver(saved)).toMatchObject({
        maxParallelTasks: 3,
        graph: { budgets: { maxParallelTasks: 3 } }
      })
      const copy = canvas(compileFlowGraph(graph), saved.buildId)
      expect(exportCanvasFlowGraph(copy, saved, catalog).graph.budgets).toEqual(graph.budgets)
      const author = saved.nodes.find(({ id }) => id === canvasNodeId('author'))!
      expect(JSON.parse(author.config)).not.toHaveProperty('maxParallelTasks')
    }
  })

  it('preserves legacy serialization, rejects legacy opt-in, and rejects invalid scoped limits', () => {
    const legacy = legacyReview([reviewNode('check')])
    expect(legacy.budgets).not.toHaveProperty('maxParallelTasks')
    expect(driver(compileFlowGraph(legacy))).not.toHaveProperty('maxParallelTasks')
    legacy.budgets.maxParallelTasks = 3
    expect(FlowGraphSchema.safeParse(legacy).success).toBe(false)
    expect(() => compileFlowGraph(legacy)).toThrow(/FLOW_SCOPED_INPUT_INVALID/)
    const graph = scoped()
    for (const cap of [0, 1.1, 5]) {
      graph.budgets.maxParallelTasks = cap
      expect(FlowGraphSchema.safeParse(graph).success).toBe(false)
      expect(() => compileFlowGraph(graph)).toThrow(/FLOW_SCOPED_INPUT_INVALID/)
    }
    for (const cap of [1, 4]) {
      graph.budgets.maxParallelTasks = cap
      const coordinator = driver(compileFlowGraph(graph))
      expect(coordinator.maxParallelTasks).toBe(cap)
      expect(AgentNodeConfigSchema.safeParse({ ...coordinator, maxParallelTasks: 2 }).success).toBe(
        false
      )
      delete coordinator.maxParallelTasks
      expect(AgentNodeConfigSchema.safeParse(coordinator).success).toBe(false)
    }
  })
})
