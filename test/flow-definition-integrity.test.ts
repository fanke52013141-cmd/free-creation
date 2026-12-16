import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import type { ProjectFile } from '../src/shared/types'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { FlowDefinitionStore } from '../src/main/agent-flow/definition-store'
import {
  definitionContent,
  graphDefinitionContent,
  type FlowDefinition,
  type FlowGraphDefinition
} from '../src/shared/agent-flow/flow-definition'
import { FlowGraphSchema } from '../src/shared/agent-flow/flow-graph'
import { canonicalFlowJson } from '../src/shared/agent-flow/semantic-revision'
import { buildCapabilityCatalog } from '../src/shared/agent-flow/capability-catalog'

const databases: Database.Database[] = []
afterEach(() => databases.splice(0).forEach((db) => db.close()))

const simpleGraph = FlowGraphSchema.parse({
  schemaVersion: 1,
  graphId: 'basic',
  name: '测试图',
  goal: '一个可固定的任务',
  nodes: [
    {
      nodeId: 'source',
      title: '任务',
      participation: 'autonomous',
      kind: 'agent',
      modelDefinitionId: 'fixture',
      allowedNodeIds: ['sink'],
      goal: '整理出稿',
      completion: '交付'
    },
    {
      nodeId: 'sink',
      title: '保存',
      participation: 'autonomous',
      kind: 'capability',
      capability: 'text-pass@1',
      goal: '保存原文',
      completion: '已固定'
    }
  ],
  edges: [
    { from: { nodeId: 'source', portId: 'out-text' }, to: { nodeId: 'sink', portId: 'in-value' } }
  ],
  entry: 'source',
  exits: ['sink']
})

function fixture() {
  const db = new Database(':memory:')
  databases.push(db)
  migrateDatabase(db)
  const projectId = 'definition-integrity'
  const file = {
    tldrawSnapshot: {
      store: {
        root: {
          props: {
            nodeType: 'agent',
            text: '旧固定顺序的目标',
            config: JSON.stringify({
              schemaVersion: 1,
              role: 'coordinator',
              interactionMode: 'autonomous',
              skills: [],
              tools: [{ id: 'agent.dispatch', version: '1' }],
              allowedNodeIds: ['stage'],
              maxSteps: 8,
              relations: [],
              executionMode: 'fixed-order',
              stages: [
                {
                  stageKey: 'stage',
                  nodeId: 'stage',
                  goal: '整理',
                  completion: '成稿',
                  method: { instructions: '先写结论' }
                }
              ]
            })
          }
        }
      }
    }
  } as unknown as ProjectFile
  const store = new FlowDefinitionStore(
    db,
    () => file,
    () => buildCapabilityCatalog()
  )
  const graph = (definitionId: string) =>
    store.publishGraph({ projectId, definitionId, name: '图模板', graph: simpleGraph })
  const fixed = (definitionId: string) =>
    store.publish({ projectId, definitionId, name: '固定顺序模板', coordinatorNodeId: 'root' })
  const insertLegacy = (definition: FlowDefinition | FlowGraphDefinition) => {
    const content =
      'graph' in definition ? graphDefinitionContent(definition) : definitionContent(definition)
    const historicalHash =
      'sha256:' + createHash('sha256').update(canonicalFlowJson(content)).digest('hex')
    db.prepare(
      `INSERT INTO flow_definitions
      (project_id, definition_id, version, body_json, content_hash, created_at)
      VALUES (?,?,?,?,?,?)`
    ).run(
      projectId,
      definition.definitionId,
      definition.version,
      JSON.stringify({ ...definition, contentHash: historicalHash }),
      historicalHash,
      definition.createdAt
    )
    return historicalHash
  }
  const setBody = (definitionId: string, version: number, raw: string) =>
    db
      .prepare(
        'UPDATE flow_definitions SET body_json=? WHERE project_id=? AND definition_id=? AND version=?'
      )
      .run(raw, projectId, definitionId, version)
  return { db, store, projectId, graph, fixed, insertLegacy, setBody }
}

describe('Flow definition lists and exact-version integrity', () => {
  it('lists each kind without parsing the other even when both exist', () => {
    const f = fixture()
    f.graph('g')
    f.fixed('f')
    f.graph('g')
    expect(f.store.list(f.projectId).map((d) => [d.definitionId, d.version])).toEqual([['f', 1]])
    expect(f.store.listGraph(f.projectId).map((d) => [d.definitionId, d.version])).toEqual([
      ['g', 2]
    ])
    expect(f.store.get(f.projectId, 'g', 1)).toBeNull()
    expect(f.store.getGraph(f.projectId, 'f', 1)).toBeNull()
    expect(f.store.getGraph(f.projectId, 'g', 1)?.version).toBe(1)
  })

  it('selects latest within each kind, and exact old versions, in both orders for a historical shared ID', () => {
    const f = fixture()
    const graph = f.graph('shared')
    const fixed = f.fixed('fixed-source')
    f.insertLegacy({ ...fixed, definitionId: 'shared', version: 2 })
    expect(f.store.getGraph(f.projectId, 'shared')?.version).toBe(1)
    expect(f.store.listGraph(f.projectId).map((d) => d.version)).toEqual([1])
    expect(f.store.get(f.projectId, 'shared')?.version).toBe(2)
    f.insertLegacy({ ...graph, version: 3 })
    expect(f.store.get(f.projectId, 'shared')?.version).toBe(2)
    expect(f.store.list(f.projectId).find((d) => d.definitionId === 'shared')?.version).toBe(2)
    expect(f.store.getGraph(f.projectId, 'shared', 2)).toBeNull()
    expect(f.store.get(f.projectId, 'shared', 3)).toBeNull()
    expect(f.store.getGraph(f.projectId, 'shared', 1)?.contentHash).toBe(graph.contentHash)
    // No mutation or reuse of an ambiguous ID; publish a new ID to migrate.
    expect(() => f.fixed('shared')).toThrow(/FLOW_DEFINITION_KIND_CONFLICT/)
    expect(() => f.graph('shared')).toThrow(/FLOW_DEFINITION_KIND_CONFLICT/)
  })

  it('prevents new cross-kind collisions both ways and leaves correct-kind version numbering intact', () => {
    const f = fixture()
    f.graph('g')
    f.fixed('f')
    expect(() => f.fixed('g')).toThrow(/FLOW_DEFINITION_KIND_CONFLICT/)
    expect(() => f.graph('f')).toThrow(/FLOW_DEFINITION_KIND_CONFLICT/)
    expect(f.graph('g').version).toBe(2)
    expect(f.fixed('f').version).toBe(2)
  })

  it('uses its historical canonical content hash, not raw JSON key order', () => {
    const f = fixture()
    const fixed = f.fixed('f')
    const graph = f.graph('g')
    f.setBody(
      'f',
      1,
      JSON.stringify(
        {
          ...fixed,
          stages: fixed.stages.map(({ stageKey, ...fields }) => ({ ...fields, stageKey }))
        },
        null,
        2
      )
    )
    const { name, ...remainingGraph } = graph.graph
    f.setBody('g', 1, JSON.stringify({ ...graph, graph: { ...remainingGraph, name } }, null, 2))
    expect(f.store.get(f.projectId, 'f', 1)?.contentHash).toBe(fixed.contentHash)
    expect(f.store.getGraph(f.projectId, 'g', 1)?.contentHash).toBe(graph.contentHash)
  })

  it('rejects corrupted fixed and graph definitions rather than falling back to an earlier version', () => {
    const f = fixture()
    const fixed1 = f.fixed('f')
    const fixed2 = f.fixed('f')
    const graph1 = f.graph('g')
    const graph2 = f.graph('g')
    f.graph('unrelated')
    f.setBody('f', 2, JSON.stringify({ ...fixed2, coordinatorGoal: '内容被替换' }))
    f.setBody('g', 2, JSON.stringify({ ...graph2, graph: { ...graph2.graph, goal: '内容被替换' } }))
    expect(() => f.store.get(f.projectId, 'f')).toThrow(/FLOW_DEFINITION_INTEGRITY_MISMATCH/)
    expect(() => f.store.getGraph(f.projectId, 'g', 2)).toThrow(
      /FLOW_DEFINITION_INTEGRITY_MISMATCH/
    )
    expect(() => f.store.diffGraph(f.projectId, 'g', 1, 2)).toThrow(
      /FLOW_DEFINITION_INTEGRITY_MISMATCH/
    )
    expect(f.store.get(f.projectId, 'f', 1)?.contentHash).toBe(fixed1.contentHash)
    expect(f.store.getGraph(f.projectId, 'g', 1)?.contentHash).toBe(graph1.contentHash)
    expect(f.store.list(f.projectId)).toEqual([])
    expect(f.store.listGraph(f.projectId).map((d) => d.definitionId)).toEqual(['unrelated'])
  })

  it('rejects raw malformed JSON at the latest version without promoting a prior version', () => {
    const f = fixture()
    f.graph('g')
    f.graph('g')
    f.setBody('g', 2, '{')
    expect(() => f.store.getGraph(f.projectId, 'g')).toThrow(/FLOW_DEFINITION_INTEGRITY_MISMATCH/)
    expect(f.store.listGraph(f.projectId)).toEqual([])
    expect(f.store.getGraph(f.projectId, 'g', 1)?.version).toBe(1)
  })

  it('does not classify a corrupted version as another kind and select an older version', () => {
    const f = fixture()
    f.graph('g')
    const latest = f.graph('g')
    const { graph: _discarded, ...metadata } = latest
    f.setBody('g', 2, JSON.stringify({ ...metadata, coordinatorGoal: '伪装固定顺序', stages: [] }))
    expect(() => f.store.getGraph(f.projectId, 'g')).toThrow(/FLOW_DEFINITION_INTEGRITY_MISMATCH/)
    expect(f.store.getGraph(f.projectId, 'g', 1)?.version).toBe(1)
    expect(f.store.listGraph(f.projectId)).toEqual([])
  })

  it('does not trust a matching body hash alone or detached row identity', () => {
    const f = fixture()
    const graph = f.graph('g')
    f.setBody('g', 1, JSON.stringify({ ...graph, definitionId: 'other' }))
    expect(() => f.store.getGraph(f.projectId, 'g', 1)).toThrow(
      /FLOW_DEFINITION_INTEGRITY_MISMATCH/
    )
    f.setBody('g', 1, JSON.stringify(graph))
    f.db
      .prepare('UPDATE flow_definitions SET content_hash=? WHERE project_id=? AND definition_id=?')
      .run('sha256:' + 'a'.repeat(64), f.projectId, 'g')
    expect(() => f.store.getGraph(f.projectId, 'g', 1)).toThrow(
      /FLOW_DEFINITION_INTEGRITY_MISMATCH/
    )
  })

  it('preserves an obsolete control-edge template while explicitly refusing to load it for current runtimes', () => {
    const f = fixture()
    const first = f.graph('old')
    const obsolete = {
      ...first,
      version: 2,
      graph: { ...first.graph, edges: [{ ...first.graph.edges[0], kind: 'control' }] }
    } as unknown as FlowGraphDefinition
    const historicalHash = f.insertLegacy(obsolete)
    expect(() => f.store.getGraph(f.projectId, 'old', 2)).toThrow(
      /FLOW_DEFINITION_SCHEMA_UNSUPPORTED/
    )
    expect(f.store.listGraph(f.projectId)).toEqual([])
    const raw = f.db
      .prepare(
        'SELECT body_json, content_hash FROM flow_definitions WHERE project_id=? AND definition_id=? AND version=?'
      )
      .get(f.projectId, 'old', 2) as { body_json: string; content_hash: string }
    expect(raw.content_hash).toBe(historicalHash)
    expect(JSON.parse(raw.body_json).graph.edges[0].kind).toBe('control')
    expect(f.store.getGraph(f.projectId, 'old', 1)?.version).toBe(1)
  })
})
