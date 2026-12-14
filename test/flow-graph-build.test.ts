import { graphCanvasVersion } from '../src/main/agent-flow/graph-canvas-version'
// P5 外部 FlowGraph 建图宿主：proposeGraph/previewGraph/discardGraph/listGraphPreviews。
// 复用 flow_builds（source=graph）+ committed/CAS；接收外部已生成图，不调模型、不写画布。
import { createHash } from 'node:crypto'
import { canonicalCompositeJson, type CompositeManifest } from '../src/shared/composite/manifest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { FlowBuilderHost } from '../src/main/agent-flow/builder-host'
import type { ProjectFile } from '../src/shared/types'
import type { AgentModelPort } from '../src/main/agent-flow/runtime'
import { FlowGraphSchema } from '../src/shared/agent-flow/flow-graph'
import { FlowGraphCompileError, canvasNodeId } from '../src/shared/agent-flow/flow-graph-compiler'
import { AgentNodeConfigSchema } from '../src/shared/agent-flow/node-contracts'
import { AgentRuntimeError } from '../src/shared/agent-flow/runtime-contracts'

const catalogOverrides = vi.hoisted(() => ({ versions: [] as unknown[] }))
vi.mock('../src/main/store/composite.repo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/store/composite.repo')>()
  return { ...actual, listAllCompositeVersions: () => catalogOverrides.versions }
})

const databases: Database.Database[] = []
afterEach(() => databases.splice(0).forEach((db) => db.close()))

const runnableAgent = (nodeId: string, allowedNodeIds = ['sink']) => ({
  nodeId,
  title: nodeId,
  participation: 'autonomous' as const,
  kind: 'agent' as const,
  goal: '完成某事',
  completion: '交付成果',
  modelDefinitionId: 'fixture',
  tools: [{ id: 'node.execute', version: '1' }],
  allowedNodeIds
})
const sinkNode = {
  nodeId: 'sink',
  title: 'sink',
  participation: 'autonomous' as const,
  kind: 'capability' as const,
  capability: 'text-pass@1',
  goal: '固化成果',
  completion: '输出固定文本'
}
const seqGraph = FlowGraphSchema.parse({
  schemaVersion: 1,
  graphId: 'g',
  name: '顺序',
  goal: '总目标',
  nodes: [runnableAgent('a'), runnableAgent('b'), sinkNode],
  edges: [
    { from: { nodeId: 'a', portId: 'out-text' }, to: { nodeId: 'b', portId: 'in-text' }, kind: 'data' },
    { from: { nodeId: 'b', portId: 'out-text' }, to: { nodeId: 'sink', portId: 'in-value' }, kind: 'data' }
  ],
  entry: 'a',
  exits: ['sink']
})
const cycleGraph = FlowGraphSchema.parse({
  schemaVersion: 1,
  graphId: 'g',
  name: '无界环',
  goal: '总目标',
  nodes: [
    { nodeId: 'a', title: 'a', participation: 'autonomous', kind: 'agent', goal: 'x', completion: 'x' },
    { nodeId: 'b', title: 'b', participation: 'autonomous', kind: 'agent', goal: 'x', completion: 'x' }
  ],
  edges: [
    { from: { nodeId: 'a', portId: 'out-text' }, to: { nodeId: 'b', portId: 'in-text' }, kind: 'data' },
    { from: { nodeId: 'b', portId: 'out-text' }, to: { nodeId: 'a', portId: 'in-text' }, kind: 'data' }
  ],
  entry: 'a',
  exits: ['b']
})

function fixture(existingIds: string[] = []) {
  const db = new Database(':memory:')
  databases.push(db)
  migrateDatabase(db)
  db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run('p', 'isolated')
  const store: Record<string, unknown> = {}
  for (const id of existingIds) {
    store[id] = { id, type: 'node-card', x: 0, y: 0, props: { nodeType: 'text', title: id, text: '', config: '{}' }, meta: {} }
  }
  const file: ProjectFile = {
    version: 1,
    meta: { id: 'p', name: 'test', createdAt: 0, updatedAt: 0, graphVersion: 0 },
    nodes: [],
    edges: [],
    groups: [],
    tldrawSnapshot: { store }
  }
  let modelCalls = 0
  const model: AgentModelPort = {
    decide: async () => {
      modelCalls++
      return { kind: 'wait' }
    }
  } as AgentModelPort
  const host = new FlowBuilderHost(db, () => file, () => true, async () => model)
  return { db, host, file, modelCalls: () => modelCalls }
}

describe('P5 flowGraph.propose（外部建图提案）', () => {
  it('keeps proposed nodes clear of existing cards and preserves the authorized preview', async () => {
    const f = fixture(['shape:existing'])
    const preview = await f.host.proposeGraph({ projectId: 'p', graph: seqGraph, requestId: 'occupied' })
    expect(preview.nodes.every(node => node.x >= 372 || node.y >= 332)).toBe(true)
    const authorized = await f.host.authorizeGraph({ projectId: 'p', buildId: preview.buildId })
    expect(authorized.nodes).toEqual(preview.nodes)
  })
  it('BL-05: rejects incompatible ports before saving a proposal', async () => {
    const f = fixture()
    const graph = {
      ...seqGraph,
      nodes: [
        seqGraph.nodes[0],
        { nodeId: 'b', title: 'b', participation: 'autonomous', kind: 'capability', capabilityRef: { kind: 'node', id: 'video', version: '7' }, goal: '生成视频', completion: '输出视频' }
      ],
      edges: [{ ...seqGraph.edges[0], to: { nodeId: 'b', portId: 'in-images' } }],
      exits: ['b']
    }
    await expect(f.host.proposeGraph({ projectId: 'p', graph, requestId: 'bad-port' }))
      .rejects.toThrow('PORT_TYPE_MISMATCH')
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_builds').get()).toEqual({ n: 0 })
    expect(f.modelCalls()).toBe(0)
  })
  it('BL-05: generated connected DAGs pass proposal and retain all data edges', async () => {
    const f = fixture()
    let seed = 5105
    const choose = (length: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed % length
    }
    for (let sample = 0; sample < 24; sample++) {
      const nodes = [
        ...Array.from({ length: 2 + choose(7) }, (_, index) =>
          runnableAgent(`n${index}`)
        ),
        sinkNode
      ]
      const edges = nodes.slice(1, -1).map((target, index) => ({
        from: { nodeId: nodes[choose(index + 1)].nodeId, portId: 'out-text' },
        to: { nodeId: target.nodeId, portId: 'in-text' },
        kind: 'data' as const
      }))
      edges.push({
        from: { nodeId: nodes[nodes.length - 2]!.nodeId, portId: 'out-text' },
        to: { nodeId: 'sink', portId: 'in-value' },
        kind: 'data' as const
      })
      const preview = await f.host.proposeGraph({
        projectId: 'p', requestId: `generated-${sample}`,
        graph: { ...seqGraph, nodes, edges, entry: nodes[0].nodeId, exits: ['sink'] }
      })
      expect(preview.state).toBe('preview')
      expect(preview.edges).toHaveLength(edges.length)
    }
    expect(f.modelCalls()).toBe(0)
  })
  it('合法图持久化预览：source=graph，锚点=coordinator，节点带布局，coordinator 走 graph 模式', async () => {
    const f = fixture()
    const preview = await f.host.proposeGraph({ projectId: 'p', graph: seqGraph, requestId: 'r1' })
    expect(preview.source).toBe('graph')
    expect(preview.state).toBe('preview')
    expect(preview.nodeId).toBe(preview.coordinatorNodeId)
    expect(preview.nodes.map((n) => n.id)).toEqual(expect.arrayContaining([canvasNodeId('a'), canvasNodeId('b'), preview.coordinatorNodeId, preview.stateNodeId]))
    for (const n of preview.nodes) {
      expect(Number.isFinite(n.x)).toBe(true)
      expect(Number.isFinite(n.y)).toBe(true)
    }
    const coord = preview.nodes.find((n) => n.id === preview.coordinatorNodeId)!
    expect(AgentNodeConfigSchema.parse(JSON.parse(coord.config)).executionMode).toBe('graph')
    const row = f.db.prepare('SELECT source FROM flow_builds WHERE project_id=? AND build_id=?').get('p', preview.buildId) as { source: string }
    expect(row.source).toBe('graph')
    // 不写画布、不调模型。
    expect(f.modelCalls()).toBe(0)
    expect(Object.keys(f.file.tldrawSnapshot.store)).toHaveLength(0)
  })

  it('rejects a structurally valid graph with missing runtime bindings before persistence', async () => {
    const f = fixture()
    const { modelDefinitionId: _model, ...unbound } = seqGraph.nodes[0] as Record<string, unknown>
    await expect(f.host.proposeGraph({
      projectId: 'p',
      requestId: 'unbound',
      graph: FlowGraphSchema.parse({ ...seqGraph, nodes: [unbound, ...seqGraph.nodes.slice(1)] })
    })).rejects.toMatchObject({
      errors: expect.arrayContaining([
        expect.objectContaining({ code: 'FLOW_AGENT_MODEL_REQUIRED', nodeId: 'a' })
      ])
    })
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_builds').get()).toEqual({ n: 0 })
  })

  it('同图同 requestId 幂等返回同 buildId（不重复持久化）', async () => {
    const f = fixture()
    const first = await f.host.proposeGraph({ projectId: 'p', graph: seqGraph, requestId: 'r1' })
    const replay = await f.host.proposeGraph({ projectId: 'p', graph: seqGraph, requestId: 'r1' })
    expect(replay.buildId).toBe(first.buildId)
    const count = f.db.prepare('SELECT COUNT(*) AS n FROM flow_builds WHERE project_id=?').get('p') as { n: number }
    expect(count.n).toBe(1)
  })

  it('同 requestId 仅允许同 graph/sourceGraph replay，变化时拒绝身份冲突', async () => {
    const f = fixture()
    const sourceGraph = { definitionId: 'template', version: 1, contentHash: 'sha256:one' }
    const first = await f.host.proposeGraph({ projectId: 'p', graph: seqGraph, requestId: 'r1', sourceGraph })
    const replay = await f.host.proposeGraph({ projectId: 'p', graph: seqGraph, requestId: 'r1', sourceGraph })
    expect(replay.buildId).toBe(first.buildId)
    await expect(f.host.proposeGraph({
      projectId: 'p', graph: { ...seqGraph, name: 'changed' }, requestId: 'r1', sourceGraph
    })).rejects.toMatchObject({ code: 'REQUEST_ID_CONFLICT' })
    await expect(f.host.proposeGraph({
      projectId: 'p', graph: seqGraph, requestId: 'r1',
      sourceGraph: { ...sourceGraph, version: 2 }
    })).rejects.toMatchObject({ code: 'REQUEST_ID_CONFLICT' })
  })

  it('非法图（无界环）抛 FlowGraphCompileError，不持久化', async () => {
    const f = fixture()
    await expect(f.host.proposeGraph({ projectId: 'p', graph: cycleGraph, requestId: 'r1' })).rejects.toBeInstanceOf(FlowGraphCompileError)
    const count = f.db.prepare('SELECT COUNT(*) AS n FROM flow_builds WHERE project_id=?').get('p') as { n: number }
    expect(count.n).toBe(0)
  })

  it('预览节点已存在于画布 → FLOW_BUILD_CONFLICT', async () => {
    const f = fixture([canvasNodeId('a')])
    await expect(f.host.proposeGraph({ projectId: 'p', graph: seqGraph, requestId: 'r1' })).rejects.toMatchObject({ code: 'FLOW_BUILD_CONFLICT' })
  })

  it('新建项目无 tldrawSnapshot 也能提案（空态语义修订，不抛 FLOW_SNAPSHOT_MISSING）', async () => {
    const db = new Database(':memory:')
    databases.push(db)
    migrateDatabase(db)
    db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run('p', 'isolated')
    // createProject 的产物不含 tldrawSnapshot。
    const file = { version: 1, meta: { id: 'p', name: 'test', createdAt: 0, updatedAt: 0, graphVersion: 0 }, nodes: [], edges: [], groups: [] } as unknown as ProjectFile
    const host = new FlowBuilderHost(db, () => file, () => true, async () => ({ decide: async () => ({ kind: 'wait' }) } as AgentModelPort))
    const preview = await host.proposeGraph({ projectId: 'p', graph: seqGraph, requestId: 'r1' })
    expect(preview.state).toBe('preview')
    expect(preview.semanticRevision).toMatch(/^sha256:/)
    // preview/discard 在无快照项目上也正常（committed 按空 store 判 false）。
    const read = await host.previewGraph({ projectId: 'p', buildId: preview.buildId })
    expect(read?.state).toBe('preview')
    const discarded = await host.discardGraph({ projectId: 'p', buildId: preview.buildId })
    expect(discarded.state).toBe('discarded')
  })
})

describe('P5 flowGraph.preview / list / discard', () => {
  it('preview 读回最近预览；list 列出本项目 graph 预览', async () => {
    const f = fixture()
    const proposed = await f.host.proposeGraph({ projectId: 'p', graph: seqGraph, requestId: 'r1' })
    const read = await f.host.previewGraph({ projectId: 'p' })
    expect(read?.buildId).toBe(proposed.buildId)
    const byId = await f.host.previewGraph({ projectId: 'p', buildId: proposed.buildId })
    expect(byId?.buildId).toBe(proposed.buildId)
    const list = f.host.listGraphPreviews('p')
    expect(list.map((p) => p.buildId)).toEqual([proposed.buildId])
  })

  it('discard 置 discarded；重复 discard 幂等', async () => {
    const f = fixture()
    const proposed = await f.host.proposeGraph({ projectId: 'p', graph: seqGraph, requestId: 'r1' })
    const discarded = await f.host.discardGraph({ projectId: 'p', buildId: proposed.buildId })
    expect(discarded.state).toBe('discarded')
    const again = await f.host.discardGraph({ projectId: 'p', buildId: proposed.buildId })
    expect(again.state).toBe('discarded')
  })

  it('discard 不存在的 buildId → FLOW_BUILD_MISSING', async () => {
    const f = fixture()
    await expect(f.host.discardGraph({ projectId: 'p', buildId: 'graph-nope' })).rejects.toMatchObject({ code: 'FLOW_BUILD_MISSING' })
  })

  it('builder 预览与 graph 预览按 source 隔离（list 不混入 builder）', async () => {
    const f = fixture()
    await f.host.proposeGraph({ projectId: 'p', graph: seqGraph, requestId: 'r1' })
    f.db.prepare('INSERT INTO flow_builds(project_id,node_id,build_id,body_json,source) VALUES (?,?,?,?,?)').run('p', 'builder', 'build-x', '{}', 'builder')
    const list = f.host.listGraphPreviews('p')
    expect(list).toHaveLength(1)
    expect(list[0].source).toBe('graph')
  })
})

describe('P5.3 flowGraph.authorize / confirm（落画布 CAS 与核对）', () => {
  it('authorize 返回预览（CAS 一致）；未知 buildId → FLOW_BUILD_MISSING', async () => {
    const f = fixture()
    const proposed = await f.host.proposeGraph({ projectId: 'p', graph: seqGraph, requestId: 'r1' })
    const authorized = await f.host.authorizeGraph({ projectId: 'p', buildId: proposed.buildId })
    expect(authorized.buildId).toBe(proposed.buildId)
    expect(authorized.state).toBe('preview')
    await expect(f.host.authorizeGraph({ projectId: 'p', buildId: 'graph-nope' })).rejects.toMatchObject({ code: 'FLOW_BUILD_MISSING' })
  })

  it('画布未含预览节点时 confirm → FLOW_BUILD_UNCONFIRMED（不把回执当成功）', async () => {
    const f = fixture()
    const proposed = await f.host.proposeGraph({ projectId: 'p', graph: seqGraph, requestId: 'r1' })
    await expect(f.host.confirmGraph({ projectId: 'p', buildId: proposed.buildId })).rejects.toMatchObject({ code: 'FLOW_BUILD_UNCONFIRMED' })
  })

  it('画布已含预览节点（meta.flowBuildId 匹配）时 confirm → committed', async () => {
    const f = fixture()
    const proposed = await f.host.proposeGraph({ projectId: 'p', graph: seqGraph, requestId: 'r1' })
    // 模拟渲染器 commitFlowGraph 已落画布并保存：每个预览节点带 meta.flowBuildId + file.nodes 条目。
    const store = f.file.tldrawSnapshot.store as Record<string, unknown>
    for (const node of proposed.nodes) {
      store[node.id] = { id: node.id, type: 'node-card', props: { nodeType: node.type, config: node.config, text: node.text, title: node.title }, meta: { flowBuildId: proposed.buildId } }
    }
    f.file.nodes = proposed.nodes.map((node) => ({ id: node.id, type: node.type, contractVersion: node.contractVersion, ports: [], params: { config: node.config }, content: { kind: 'text', text: node.text } })) as ProjectFile['nodes']
    f.file.edges = proposed.edges.map((edge) => ({ from: edge.from, to: edge.to })) as ProjectFile['edges']
    const confirmed = await f.host.confirmGraph({ projectId: 'p', buildId: proposed.buildId })
    expect(confirmed.state).toBe('committed')
    expect(graphCanvasVersion(f.db, f.file, proposed.coordinatorNodeId)).toEqual({ buildId: proposed.buildId, diverged: false })
    // 幂等：再次 confirm 仍 committed。
    const again = await f.host.confirmGraph({ projectId: 'p', buildId: proposed.buildId })
    expect(again.state).toBe('committed')
    const coordinator = store[proposed.coordinatorNodeId] as { props: { text: string } }
    coordinator.props.text = 'Edited draft'
    await expect(f.host.confirmGraph({ projectId: 'p', buildId: proposed.buildId }))
      .rejects.toMatchObject({ code: 'FLOW_CANVAS_DIVERGED' })
    const exportPreview = f.host.exportGraphPreview({ projectId: 'p', buildId: proposed.buildId })
    expect(exportPreview.graph.goal).toBe('Edited draft')
    expect(exportPreview.graph.edges).toEqual(seqGraph.edges)
    expect(exportPreview.nodes.find((node) => node.id === proposed.coordinatorNodeId)?.text).toBe('Edited draft')
    expect(() => f.host.publishCanvasGraph({
      projectId: 'p', buildId: proposed.buildId, expectedRevision: exportPreview.semanticRevision
    })).toThrow('FLOW_CANVAS_DIVERGED')
    for (const node of exportPreview.nodes) {
      const shape = store[node.id] as { props: { config: string } }
      shape.props.config = node.config
    }
    const ready = f.host.exportGraphPreview({ projectId: 'p', buildId: proposed.buildId })
    const request = { projectId: 'p', buildId: proposed.buildId, expectedRevision: ready.semanticRevision }
    expect(() => f.host.publishCanvasGraph({ ...request, expectedRevision: 'stale' }))
      .toThrow('FLOW_REVISION_CONFLICT')
    const published = f.host.publishCanvasGraph(request)
    expect(published.sourceGraph).toMatchObject({ definitionId: seqGraph.graphId, version: 1 })
    expect(graphCanvasVersion(f.db, f.file, proposed.coordinatorNodeId)).toMatchObject({ diverged: false })
    expect(f.host.publishCanvasGraph(request).sourceGraph).toEqual(published.sourceGraph)
    expect(f.db.prepare('SELECT COUNT(*) AS count FROM flow_definitions WHERE project_id=?').get('p')).toEqual({ count: 1 })
    const first = store[proposed.nodes[1].id] as { props: { config: string } }
    first.props.config = JSON.stringify({ ...JSON.parse(first.props.config), modelDefinitionId: 'local-model' })
    const changedModel = f.host.exportGraphPreview({ projectId: 'p', buildId: proposed.buildId })
    expect(changedModel.graph.nodes.find((node) => node.nodeId === 'a')?.modelDefinitionId).toBe('local-model')
    expect(graphCanvasVersion(f.db, f.file, proposed.coordinatorNodeId)).toMatchObject({ buildId: proposed.buildId, diverged: true, sourceGraph: published.sourceGraph })
  })

  it('首次 confirm 发现额外受控入边 → FLOW_CANVAS_DIVERGED', async () => {
    const f = fixture()
    const proposed = await f.host.proposeGraph({ projectId: 'p', graph: seqGraph, requestId: 'extra-edge' })
    const store = f.file.tldrawSnapshot.store as Record<string, unknown>
    for (const node of proposed.nodes) {
      store[node.id] = {
        id: node.id,
        type: 'node-card',
        props: { nodeType: node.type, config: node.config, text: node.text, title: node.title },
        meta: { flowBuildId: proposed.buildId }
      }
    }
    f.file.nodes = proposed.nodes.map((node) => ({
      id: node.id,
      type: node.type,
      contractVersion: node.contractVersion,
      ports: [],
      params: { config: node.config },
      content: { kind: 'text', text: node.text }
    })) as ProjectFile['nodes']
    f.file.edges = proposed.edges.map((edge) => ({ from: edge.from, to: edge.to })) as ProjectFile['edges']
    f.file.edges.push({
      id: 'extra-inbound',
      from: { nodeId: 'external-source', portId: 'out-text' },
      to: { nodeId: canvasNodeId('sink'), portId: 'in-value' }
    } as ProjectFile['edges'][number])
    await expect(f.host.confirmGraph({ projectId: 'p', buildId: proposed.buildId }))
      .rejects.toMatchObject({ code: 'FLOW_CANVAS_DIVERGED' })
    await expect(f.host.previewGraph({ projectId: 'p', buildId: proposed.buildId }))
      .rejects.toMatchObject({ code: 'FLOW_CANVAS_DIVERGED' })
  })

  it('exports and republishes an upgraded composite by capabilityRef, never identity params', async () => {
    const f = fixture()
    const manifest = {
      schemaVersion: 1,
      runtimeVersion: 2,
      capabilityId: 'upgrade-cap',
      version: '1.0',
      name: '升级组合',
      inputs: [{ id: 'value', label: '文本', type: 'text', required: true, cardinality: 'one', targets: [{ nodeId: 'n1', portId: 'in-text' }] }],
      outputs: [{ id: 'result', label: '结果', type: 'text', required: true, cardinality: 'one', source: { nodeId: 'n1', portId: 'out-text' } }],
      graph: {
        nodes: [{ id: 'n1', nodeType: 'text', contractVersion: 3, title: '文本', text: 'v1', dx: 0, dy: 0, w: 340, h: 300 }],
        edges: []
      }
    } as const
    f.db.prepare("INSERT INTO composite_capabilities (id,name,description,tags,latest_version,archived,created_at,updated_at) VALUES (?,?,?,'[]',?,0,0,0)")
      .run('upgrade-cap', '升级组合', '', '1.1')
    const versions = (['1.0', '1.1'] as const).map((version, index) => {
      const snapshot: CompositeManifest = {
        ...manifest, version, inputs: [...manifest.inputs].map((port) => ({ ...port, targets: [...port.targets] })),
        outputs: [...manifest.outputs],
        graph: { edges: [], nodes: [{ ...manifest.graph.nodes[0], text: index === 0 ? 'v1' : 'v2' }] }
      }
      return {
        capabilityId: snapshot.capabilityId, version, manifest: snapshot,
        contentHash: createHash('sha256').update(canonicalCompositeJson(snapshot)).digest('hex'),
        publishedAt: 0
      }
    })
    for (const { version, manifest: snapshot, contentHash } of versions) {
      f.db.prepare(`INSERT INTO composite_versions
        (capability_id,version,manifest,content_hash,published_at,published_by) VALUES (?,?,?,?,0,'test')`)
        .run('upgrade-cap', version, JSON.stringify(snapshot), contentHash)
    }
    catalogOverrides.versions = versions
    const graph = FlowGraphSchema.parse({
      ...seqGraph,
      nodes: [...seqGraph.nodes.slice(0, 2), {
        ...sinkNode,
        capability: undefined,
        capabilityRef: { kind: 'composite', id: 'upgrade-cap', version: '1.0' }
      }]
    })
    const proposed = await f.host.proposeGraph({ projectId: 'p', graph, requestId: 'upgrade-export' })
    const store = f.file.tldrawSnapshot.store as Record<string, {
      id: string
      type: string
      x: number
      y: number
      meta?: Record<string, unknown>
      props: Record<string, unknown>
    }>
    for (const node of proposed.nodes) {
      store[node.id] = {
        id: node.id,
        type: 'node-card',
        x: node.x,
        y: node.y,
        props: {
          nodeType: node.type,
          title: node.title,
          text: node.text,
          config: node.config,
          w: node.w ?? 340,
          h: node.h ?? 260
        },
        meta: { flowBuildId: proposed.buildId }
      }
    }
    f.file.nodes = proposed.nodes.map((node) => ({
      id: node.id, type: node.type, contractVersion: node.contractVersion, title: node.title,
      x: node.x, y: node.y, w: node.w ?? 340, h: node.h ?? 260,
      ports: [], params: { config: node.config },
      content: node.text ? { kind: 'text', text: node.text } : { kind: 'empty' },
      exec: { status: 'idle' }
    }))
    f.file.edges = proposed.edges.map((edge, index) => ({ id: `edge-${index}`, from: edge.from, to: edge.to }))
    await f.host.confirmGraph({ projectId: 'p', buildId: proposed.buildId })
    const upgraded = store['shape:sink']
    // Key order intentionally differs from the compiler: committed compares
    // canonical business config, not incidental JSON serialization order.
    upgraded.props.config = JSON.stringify({
      version: '1.1', capabilityId: 'upgrade-cap', contentHash: versions[1].contentHash
    })
    const coordinator = store[proposed.coordinatorNodeId]
    const coordinatorConfig = JSON.parse(coordinator.props.config as string)
    coordinatorConfig.graph.nodes.find((node: { nodeId: string }) => node.nodeId === 'shape:sink').capabilityRef.version = '1.1'
    coordinator.props.config = JSON.stringify(coordinatorConfig)
    const exported = f.host.exportGraphPreview({ projectId: 'p', buildId: proposed.buildId })
    const sink = exported.graph.nodes.find((node) => node.nodeId === 'sink')!
    expect(sink.capabilityRef).toEqual({ kind: 'composite', id: 'upgrade-cap', version: '1.1' })
    expect(sink.params).toBeUndefined()
    const compiledSink = exported.nodes.find((node) => node.id === 'shape:sink')!
    expect(JSON.parse(upgraded.props.config)).toEqual(JSON.parse(compiledSink.config))
    expect(upgraded.props.text).toBe(compiledSink.text)
    for (const node of exported.nodes) {
      const shape = store[node.id]
      expect({
        flowBuildId: shape.meta?.flowBuildId,
        nodeType: shape.props.nodeType,
        config: JSON.parse(shape.props.config as string),
        text: shape.props.text,
        title: shape.props.title
      }).toEqual({
        flowBuildId: proposed.buildId,
        nodeType: node.type,
        config: JSON.parse(node.config),
        text: node.text,
        title: node.title
      })
    }
    const published = f.host.publishCanvasGraph({
      projectId: 'p', buildId: proposed.buildId, expectedRevision: exported.semanticRevision
    })
    expect(published.graph.nodes.find((node) => node.nodeId === 'sink')?.capabilityRef).toEqual({
      kind: 'composite', id: 'upgrade-cap', version: '1.1'
    })
    expect(published.sourceGraph?.version).toBe(1)
  })
})
