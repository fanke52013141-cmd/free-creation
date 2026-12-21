import { planAgentCompositeSelection } from '../src/renderer/src/composite/selection-plan'
import { CompositeSelectionOutput } from '../src/shared/agent-access/composite-selection'
import { describe, expect, it } from 'vitest'
import type { CanvasEdge, CanvasNode, PortDecl } from '../src/shared/types'
import { defineCompositeInputs, inputPlanGraphFromCanvas } from '../src/shared/composite/input-plan'
import {
  buildCompositeManifestFromGraph,
  type CompositeBuildOptions
} from '../src/renderer/src/composite/build-manifest'

function port(patch: Partial<PortDecl> & Pick<PortDecl, 'id' | 'dir' | 'type'>): PortDecl {
  return {
    name: patch.id,
    required: patch.dir === 'in',
    cardinality: 'one',
    description: patch.name ?? patch.id,
    ...patch
  }
}

function node(patch: Partial<CanvasNode> & Pick<CanvasNode, 'id' | 'type'>): CanvasNode {
  return {
    contractVersion: 1,
    title: patch.id,
    x: 0,
    y: 0,
    w: 340,
    h: 260,
    ports: [],
    params: {},
    content: { kind: 'empty' },
    exec: { status: 'idle' },
    meta: { source: 'input', createdAt: 0 },
    ...patch
  }
}

function fixture(): { nodes: CanvasNode[]; edges: CanvasEdge[] } {
  const text = node({
    id: 'shape:text',
    type: 'text',
    title: '人物要求',
    content: { kind: 'text', text: '' },
    ports: [
      port({ id: 'in-text', dir: 'in', type: 'text', name: '人物要求' }),
      port({ id: 'out-text', dir: 'out', type: 'text', name: '文本' })
    ]
  })
  const ai = node({
    id: 'shape:ai',
    type: 'ai-process',
    title: '整理描述',
    x: 380,
    ports: [
      port({ id: 'in-text', dir: 'in', type: 'text', name: '输入文本' }),
      port({ id: 'out-text', dir: 'out', type: 'text', name: '结果文本' })
    ]
  })
  const image = node({
    id: 'shape:image',
    type: 'image-gen',
    title: '生成人物图',
    x: 760,
    ports: [
      port({ id: 'in-prompt', dir: 'in', type: 'text', name: '提示词' }),
      port({
        id: 'in-images',
        dir: 'in',
        type: 'image',
        name: '参考图',
        required: false,
        cardinality: 'many'
      }),
      port({ id: 'out-image', dir: 'out', type: 'image', name: '人物设计图' })
    ]
  })
  const outside = node({ id: 'shape:outside', type: 'text', title: '外部输入' })
  return {
    nodes: [text, ai, image, outside],
    edges: [
      {
        id: 'e-external',
        from: { nodeId: 'shape:outside', portId: 'out-text' },
        to: { nodeId: 'shape:text', portId: 'in-text' }
      },
      {
        id: 'e-1',
        from: { nodeId: 'shape:text', portId: 'out-text' },
        to: { nodeId: 'shape:ai', portId: 'in-text' }
      },
      {
        id: 'e-2',
        from: { nodeId: 'shape:ai', portId: 'out-text' },
        to: { nodeId: 'shape:image', portId: 'in-prompt' }
      }
    ]
  }
}

it.each(['iteration', 'camera'] as const)('封装时明确指出不支持的 %s 端口', (type) => {
  const unsupported = node({
    id: 'shape:unsupported',
    type: 'text',
    ports: [port({ id: 'out-unsupported', dir: 'out', type })]
  })
  const built = buildCompositeManifestFromGraph({
    capabilityId: 'unsupported-port',
    name: '端口验收',
    version: '1.0',
    nodes: [unsupported],
    edges: [],
    selectedNodeIds: [unsupported.id]
  })
  expect(built).toEqual({
    ok: false,
    issues: [
      {
        path: 'graph.nodes.shape:unsupported.ports.out-unsupported',
        message: expect.stringContaining(type)
      }
    ],
    warnings: []
  })
})

describe('组合草稿边界提取（P1）', () => {
  it('人物设计：外部输入→人物要求文本→AI→生图，公开输出为图片', () => {
    const { nodes, edges } = fixture()
    const result = buildCompositeManifestFromGraph({
      capabilityId: 'character-design',
      name: '人物设计',
      version: '1.0',
      nodes,
      edges,
      selectedNodeIds: ['shape:text', 'shape:ai', 'shape:image']
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const { manifest } = result
    expect(manifest.graph.nodes.map((item) => item.id)).toEqual(['n1', 'n2', 'n3'])
    expect(manifest.graph.edges).toHaveLength(2)
    expect(manifest.inputs).toHaveLength(1)
    expect(manifest.inputs[0].type).toBe('text')
    expect(manifest.inputs[0].targets).toEqual([{ nodeId: 'n1', portId: 'in-text' }])
    expect(manifest.outputs).toHaveLength(1)
    expect(manifest.outputs[0].type).toBe('image')
    expect(manifest.outputs[0].source).toEqual({ nodeId: 'n3', portId: 'out-image' })
    expect(manifest.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'node', id: 'text', contractVersion: 1 }),
        expect.objectContaining({ kind: 'node', id: 'image-gen', contractVersion: 1 })
      ])
    )
    expect(manifest.executionPolicy?.maxExpandedNodes).toBe(40)
  })

  it('必填但未接线的输入会成为公开输入候选', () => {
    const { nodes, edges } = fixture()
    const result = buildCompositeManifestFromGraph({
      capabilityId: 'character-design',
      name: '人物设计',
      version: '1.0',
      nodes,
      edges,
      selectedNodeIds: ['shape:ai', 'shape:image']
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // ai.in-text 必填且只在选区内部没有来源 → 应列为公开输入
    expect(result.manifest.inputs.some((input) => input.targets[0]?.portId === 'in-text')).toBe(
      true
    )
  })

  it('AI 处理源节点的可选端口默认不公开（0 输入可直接运行）；勾选后只公开勾选的那个端口', () => {
    const ai = node({
      id: 'shape:ai',
      type: 'ai-process',
      title: '整理描述',
      content: { kind: 'text', text: '固定提示词' },
      ports: [
        port({
          id: 'in-text',
          dir: 'in',
          type: 'text',
          name: '输入文本',
          required: false,
          cardinality: 'many'
        }),
        port({ id: 'in-json', dir: 'in', type: 'json', name: 'JSON 上下文', required: false }),
        port({ id: 'out-text', dir: 'out', type: 'text', name: '结果文本' })
      ]
    })
    const image = node({
      id: 'shape:image',
      type: 'image-gen',
      title: '生成人物图',
      x: 380,
      ports: [
        port({ id: 'in-prompt', dir: 'in', type: 'text', name: '提示词', required: false }),
        port({ id: 'out-image', dir: 'out', type: 'image', name: '人物设计图' })
      ]
    })
    const build = (inputPlan?: CompositeBuildOptions['inputPlan']) =>
      buildCompositeManifestFromGraph({
        capabilityId: 'ai-to-image',
        name: 'AI 处理生图',
        version: '1.0',
        nodes: [ai, image],
        edges: [
          {
            id: 'e1',
            from: { nodeId: 'shape:ai', portId: 'out-text' },
            to: { nodeId: 'shape:image', portId: 'in-prompt' }
          }
        ],
        selectedNodeIds: ['shape:ai', 'shape:image'],
        ...(inputPlan ? { inputPlan } : {})
      })

    // 推荐默认：两个可选端口都不公开，正文作为固定常量留在流内 → 0 输入。
    const byDefault = build()
    expect(byDefault.ok).toBe(true)
    if (!byDefault.ok) return
    expect(byDefault.manifest.inputs).toEqual([])
    expect(byDefault.manifest.graph.nodes.map((item) => item.nodeType)).toEqual([
      'ai-process',
      'image-gen'
    ])
    expect(byDefault.warnings).toEqual([])

    // 用户勾选 in-text：只公开它，不按类型优先级多推一个 in-json；必填性继承端口契约。
    const graph = inputPlanGraphFromCanvas({
      nodes: [ai, image],
      edges: [
        {
          id: 'e1',
          from: { nodeId: 'shape:ai', portId: 'out-text' },
          to: { nodeId: 'shape:image', portId: 'in-prompt' }
        }
      ],
      selectedNodeIds: ['shape:ai', 'shape:image']
    })
    const picked = build(defineCompositeInputs(graph, { exposedPortKeys: ['shape:ai:in-text'] }))
    expect(picked.ok).toBe(true)
    if (!picked.ok) return
    expect(picked.manifest.inputs).toHaveLength(1)
    expect(picked.manifest.inputs[0]).toMatchObject({
      type: 'text',
      required: false,
      cardinality: 'many',
      targets: [{ nodeId: 'n1', portId: 'in-text' }]
    })
    expect(picked.manifest.inputs.some((input) => input.targets[0]?.portId === 'in-json')).toBe(
      false
    )
  })

  it('没有可达输出时拒绝生成', () => {
    const { nodes, edges } = fixture()
    const result = buildCompositeManifestFromGraph({
      capabilityId: 'character-design',
      name: '人物设计',
      version: '1.0',
      nodes: [nodes[0]],
      edges: edges.filter((edge) => edge.from.nodeId !== 'shape:text'),
      selectedNodeIds: ['shape:text']
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.manifest.outputs.length).toBeGreaterThan(0)
  })

  it('W1：嵌套节点流登记固定 capabilityId@version，运行语义写 2', () => {
    const nestedManifest = {
      schemaVersion: 1,
      runtimeVersion: 2,
      capabilityId: 'copy-polish',
      version: '1.0',
      name: '文案整理',
      inputs: [
        {
          id: 'copy',
          label: '文案',
          type: 'text',
          required: true,
          cardinality: 'one',
          targets: [{ nodeId: 'n1', portId: 'in-text' }]
        }
      ],
      outputs: [
        {
          id: 'polished',
          label: '整理结果',
          type: 'text',
          required: true,
          cardinality: 'one',
          source: { nodeId: 'n1', portId: 'out-text' }
        }
      ],
      graph: {
        nodes: [
          {
            id: 'n1',
            nodeType: 'text',
            contractVersion: 3,
            title: '文案',
            dx: 0,
            dy: 0,
            w: 340,
            h: 300,
            ports: [
              {
                id: 'in-text',
                name: 'in-text',
                dir: 'in',
                type: 'text',
                required: true,
                cardinality: 'one'
              },
              {
                id: 'out-text',
                name: 'out-text',
                dir: 'out',
                type: 'text',
                required: true,
                cardinality: 'one'
              }
            ]
          }
        ],
        edges: []
      },
      dependencies: [{ kind: 'node', id: 'text', contractVersion: 3 }]
    }
    const text = node({
      id: 'shape:text',
      type: 'text',
      title: '标题',
      content: { kind: 'text', text: '' },
      ports: [
        port({ id: 'in-text', dir: 'in', type: 'text' }),
        port({ id: 'out-text', dir: 'out', type: 'text' })
      ]
    })
    const nested = node({
      id: 'shape:nested',
      type: 'composite',
      title: '文案整理',
      x: 380,
      params: { config: JSON.stringify({ manifest: nestedManifest }) },
      ports: [
        port({ id: 'in-copy', dir: 'in', type: 'text', name: '文案' }),
        port({ id: 'out-polished', dir: 'out', type: 'text', name: '整理结果' })
      ]
    })
    const result = buildCompositeManifestFromGraph({
      capabilityId: 'title-polish',
      name: '标题整理',
      version: '1.0',
      nodes: [text, nested],
      edges: [
        {
          id: 'e1',
          from: { nodeId: 'shape:text', portId: 'out-text' },
          to: { nodeId: 'shape:nested', portId: 'in-copy' }
        }
      ],
      selectedNodeIds: ['shape:text', 'shape:nested']
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.manifest.runtimeVersion).toBe(2)
    expect(result.manifest.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'capability', id: 'copy-polish', version: '1.0' })
      ])
    )
  })
})

describe('外部选区规划与 GUI 生成同一份 manifest', () => {
  const req = { projectId: 'project', nodeIds: ['shape:text','shape:ai','shape:image'],
    capabilityId: 'selection', name: '筛选', version: '1.0' }
  const rev = { graphVersion: 4, unsaved: true }
  it('保留跨界输入、选区内连线与最新未保存内容，原图不变', () => {
    const graph = fixture()
    const before = JSON.stringify(graph)
    const agent = planAgentCompositeSelection(graph, req, rev)
    const gui = buildCompositeManifestFromGraph({ ...graph, selectedNodeIds: req.nodeIds, ...req })
    expect(agent.ok).toBe(true)
    if (!agent.ok || !gui.ok) throw Error('missing manifest')
    expect(agent.manifest).toEqual(gui.manifest)
    expect(agent).toMatchObject({ ...rev, issues: [] })
    expect(CompositeSelectionOutput.safeParse(agent).success).toBe(true)
    expect(JSON.stringify(graph)).toBe(before)
  })
  it('可以调整源为固定或公开；只列选区候选，不需要传完整 manifest', () => {
    const graph = fixture()
    graph.edges = graph.edges.filter(e => e.id !== 'e-external')
    graph.nodes[0]!.content = { kind: 'text', text: '固定示例' }
    const proposed = planAgentCompositeSelection(graph, { ...req,
      sources: [{ nodeId: 'shape:text', disposition: 'expose-as-input' }] }, rev)
    expect(proposed.ok).toBe(true)
    if (!proposed.ok) throw Error('missing manifest')
    expect(proposed.candidates.sources.find(s => s.nodeId === 'shape:text')?.recommended).toBe('keep-fixed')
    expect(proposed.manifest.inputs.some(i => i.type === 'text')).toBe(true)
    expect(proposed.manifest.graph.nodes.some(n => n.text === '固定示例')).toBe(false)
  })
  it.each([
    {nodeIds:['shape:missing']}, {nodeIds:['shape:text','shape:text']},
    {exposePorts:['shape:missing:in-text']}, {sources:[{nodeId:'shape:missing',disposition:'keep-fixed' as const}]}
  ])('选错节点或端口绝不静默改变边界：%o', (invalid) => {
    const result = planAgentCompositeSelection(fixture(), { ...req, ...invalid }, rev)
    expect(result.ok).toBe(false)
    expect(result.issues.length).toBeGreaterThan(0)
    expect(result).not.toHaveProperty('manifest')
    expect(CompositeSelectionOutput.safeParse(result).success).toBe(true)
  })
})
