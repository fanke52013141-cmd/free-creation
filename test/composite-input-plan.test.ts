import { describe, expect, it } from 'vitest'
import type { CanvasEdge, CanvasNode, PortDecl } from '../src/shared/types'
import type { CompositeInput, CompositeManifest } from '../src/shared/composite/manifest'
import {
  analyzeCompositeInputCandidates,
  defineCompositeInputs,
  inputPlanGraphFromCanvas,
  type CompositeInputDecisions
} from '../src/shared/composite/input-plan'
import { validateCompositeManifest } from '../src/shared/composite/validate'
import { planCompositeInputBindings } from '../src/shared/composite/runtime'
import { buildCompositeManifestFromGraph } from '../src/renderer/src/composite/build-manifest'

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

function port(
  id: string,
  dir: 'in' | 'out',
  type: PortDecl['type'],
  patch: Partial<PortDecl> = {}
): PortDecl {
  return { id, name: id, dir, type, required: false, cardinality: 'one', description: id, ...patch }
}

function node(id: string, type: string, patch: Partial<CanvasNode> = {}): CanvasNode {
  return {
    id,
    type: type as CanvasNode['type'],
    contractVersion: 3,
    title: id,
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

function image(id: string, title = id, mediaId = `m-${id}`): CanvasNode {
  return node(id, 'image', {
    title,
    ports: [port('out-image', 'out', 'image', { name: '图片' })],
    content: { kind: 'media', mediaId },
    params: { mediaPath: `media/${mediaId}.png`, mediaMime: 'image/png' }
  })
}

function text(id: string, body: string, title = id): CanvasNode {
  return node(id, 'text', {
    title,
    ports: [
      port('in-text', 'in', 'text', { name: '文本' }),
      port('out-text', 'out', 'text', { name: '文本' })
    ],
    content: { kind: 'text', text: body }
  })
}

function gen(id: string, title = id): CanvasNode {
  return node(id, 'image-gen', {
    title,
    ports: [
      port('in-images', 'in', 'image', { name: '参考图', cardinality: 'many' }),
      port('in-prompt', 'in', 'text', { name: '提示词' }),
      port('out-image', 'out', 'image', { name: '生成图' })
    ],
    content: { kind: 'text', text: '生成这个人物的三视图' }
  })
}

function edge(id: string, from: string, fromPort: string, to: string, toPort: string): CanvasEdge {
  return { id, from: { nodeId: from, portId: fromPort }, to: { nodeId: to, portId: toPort } }
}

function build(
  nodes: CanvasNode[],
  edges: CanvasEdge[],
  selectedNodeIds: string[],
  decisions?: CompositeInputDecisions
): {
  plan: ReturnType<typeof defineCompositeInputs>
  built: ReturnType<typeof buildCompositeManifestFromGraph>
} {
  const graph = inputPlanGraphFromCanvas({ nodes, edges, selectedNodeIds })
  const plan = defineCompositeInputs(graph, decisions)
  const built = buildCompositeManifestFromGraph({
    capabilityId: 'cap',
    name: '节点流',
    version: '1.0',
    nodes,
    edges,
    selectedNodeIds,
    inputPlan: plan
  })
  return { plan, built }
}

// ---------------------------------------------------------------------------
// 场景 1：人物图 + 风格图 + 固定提示词 → 生图
// ---------------------------------------------------------------------------

describe('显式输入定义：常量在流内，变量在流外（NF-5.1，2026-11-30）', () => {
  it('场景 1：人物图剥离为唯一公开输入；风格图与固定提示词留在内部图，风格图保留完整 mediaRefs', () => {
    const nodes = [
      image('person', '人物'),
      image('style', '风格'),
      text('prompt', '固定提示词'),
      gen('gen', '生图')
    ]
    const edges = [
      edge('e1', 'person', 'out-image', 'gen', 'in-images'),
      edge('e2', 'style', 'out-image', 'gen', 'in-images'),
      edge('e3', 'prompt', 'out-text', 'gen', 'in-prompt')
    ]
    const { plan, built } = build(nodes, edges, ['person', 'style', 'prompt', 'gen'], {
      dispositions: { style: 'keep-fixed' }
    })
    expect(plan.peeledNodeIds).toEqual(['person'])
    // 非空文本源默认固定内置，风格图由用户切换为固定内置。
    expect(plan.keepFixedNodeIds).toEqual(['style', 'prompt'])
    expect(plan.inputs).toHaveLength(1)
    expect(plan.inputs[0]).toMatchObject({
      origin: 'peeled-source',
      type: 'image',
      required: true,
      cardinality: 'one',
      targets: [{ nodeId: 'gen', portId: 'in-images' }]
    })
    expect(plan.warnings).toEqual([])
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const { manifest } = built
    // 内部图只剩 [风格图, 固定提示词, 生图]，内部 ID 仍按选区原顺序分配。
    expect(manifest.graph.nodes.map((item) => [item.id, item.nodeType])).toEqual([
      ['n2', 'image'],
      ['n3', 'text'],
      ['n4', 'image-gen']
    ])
    expect(manifest.graph.nodes[0].mediaRefs).toEqual([
      { mediaId: 'm-style', mediaPath: 'media/m-style.png', mime: 'image/png' }
    ])
    expect(manifest.graph.edges).toHaveLength(2)
    expect(manifest.inputs).toHaveLength(1)
    expect(manifest.inputs[0]).toMatchObject({
      type: 'image',
      required: true,
      cardinality: 'one',
      targets: [{ nodeId: 'n4', portId: 'in-images' }]
    })
    expect(manifest.inputs[0].defaultValue).toBeUndefined()
    expect(manifest.outputs).toEqual([
      expect.objectContaining({ type: 'image', source: { nodeId: 'n4', portId: 'out-image' } })
    ])
    expect(manifest.dependencies?.map((item) => item.id).sort()).toEqual([
      'image',
      'image-gen',
      'text'
    ])
    expect(built.warnings).toEqual([])
  })

  it('场景 2：只框选生图（提示词写在正文）默认 0 输入可直接运行；勾选 in-images 后只多出图片输入', () => {
    const genNode = gen('gen', '生图')
    const byDefault = build([genNode], [], ['gen'])
    expect(byDefault.plan.inputs).toEqual([])
    expect(byDefault.built.ok).toBe(true)
    if (byDefault.built.ok) {
      expect(byDefault.built.manifest.inputs).toEqual([])
      expect(byDefault.built.manifest.outputs).toHaveLength(1)
    }
    const picked = build([genNode], [], ['gen'], { exposedPortKeys: ['gen:in-images'] })
    expect(picked.plan.inputs).toHaveLength(1)
    expect(picked.plan.inputs[0]).toMatchObject({
      origin: 'node-port',
      type: 'image',
      required: false,
      cardinality: 'many',
      targets: [{ nodeId: 'gen', portId: 'in-images' }]
    })
    expect(picked.built.ok).toBe(true)
    if (picked.built.ok) {
      expect(picked.built.manifest.inputs.map((input) => input.targets[0]?.portId)).toEqual([
        'in-images'
      ])
    }
  })

  it('场景 3：一个源节点广播到多个内部节点 → 剥离后仍是 1 个公开输入，targets 含全部目标', () => {
    const nodes = [image('person', '人物'), gen('gen1', '生图一'), gen('gen2', '生图二')]
    const edges = [
      edge('e1', 'person', 'out-image', 'gen1', 'in-images'),
      edge('e2', 'person', 'out-image', 'gen2', 'in-images')
    ]
    const { plan, built } = build(nodes, edges, ['person', 'gen1', 'gen2'])
    expect(plan.peeledNodeIds).toEqual(['person'])
    expect(plan.inputs).toHaveLength(1)
    expect(plan.inputs[0]).toMatchObject({
      cardinality: 'one',
      sourceCount: 1,
      targets: [
        { nodeId: 'gen1', portId: 'in-images' },
        { nodeId: 'gen2', portId: 'in-images' }
      ]
    })
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(built.manifest.inputs).toHaveLength(1)
      expect(built.manifest.inputs[0].targets).toEqual([
        { nodeId: 'n2', portId: 'in-images' },
        { nodeId: 'n3', portId: 'in-images' }
      ])
    }
  })

  it('场景 4：两张剥离源图连向同一个多值口 → 合并为 1 个多值公开输入，不触发 INPUT_DUPLICATE_TARGET', () => {
    const nodes = [image('a', '测试图A'), image('b', '测试图B'), gen('gen', '生图')]
    const edges = [
      edge('e1', 'a', 'out-image', 'gen', 'in-images'),
      edge('e2', 'b', 'out-image', 'gen', 'in-images')
    ]
    const { plan, built } = build(nodes, edges, ['a', 'b', 'gen'])
    expect(plan.peeledNodeIds).toEqual(['a', 'b'])
    expect(plan.inputs).toHaveLength(1)
    expect(plan.inputs[0]).toMatchObject({
      origin: 'peeled-source',
      type: 'image',
      cardinality: 'many',
      sourceCount: 2,
      label: '图片输入',
      targets: [{ nodeId: 'gen', portId: 'in-images' }]
    })
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(built.manifest.inputs).toHaveLength(1)
      expect(built.manifest.inputs[0].cardinality).toBe('many')
      expect(validateCompositeManifest(built.manifest)).toEqual({ ok: true, issues: [] })
    }
  })

  it('场景 5：边界保护——孤立图片卡不可剥离；file 异构出边禁止剥离；连向选区外的源不可剥离', () => {
    // 5a. 只框选一张没有任何连线的图片卡：不是可剥离源，保持固定内置。
    const lonely = image('lonely', '孤图')
    const lonelyPlan = defineCompositeInputs(
      inputPlanGraphFromCanvas({ nodes: [lonely], edges: [], selectedNodeIds: ['lonely'] })
    )
    expect(lonelyPlan.peeledNodeIds).toEqual([])
    expect(lonelyPlan.inputs).toEqual([])

    // 5b. file 同时连出 out-file 与 out-text：类型矛盾，禁止剥离。
    const file = node('doc', 'file', {
      ports: [port('out-file', 'out', 'file'), port('out-text', 'out', 'text')],
      content: { kind: 'media', mediaId: 'm-doc' },
      params: { mediaPath: 'media/doc.pdf', mediaMime: 'application/pdf' }
    })
    const proc = node('proc', 'json', {
      ports: [
        port('in-file', 'in', 'file'),
        port('in-text', 'in', 'text'),
        port('out-json', 'out', 'json')
      ]
    })
    const hetero = inputPlanGraphFromCanvas({
      nodes: [file, proc],
      edges: [
        edge('e1', 'doc', 'out-file', 'proc', 'in-file'),
        edge('e2', 'doc', 'out-text', 'proc', 'in-text')
      ],
      selectedNodeIds: ['doc', 'proc']
    })
    const heteroCandidate = analyzeCompositeInputCandidates(hetero).peelableSources[0]
    expect(heteroCandidate?.blockedReason).toContain('类型')
    expect(heteroCandidate?.defaultDisposition).toBe('keep-fixed')
    expect(defineCompositeInputs(hetero).peeledNodeIds).toEqual([])

    // 5c. 源节点还连着选区外的节点：剥离会让那条连线失去来源。
    const person = image('person', '人物')
    const genNode = gen('gen', '生图')
    const outside = gen('outside', '外面的生图')
    const leaking = inputPlanGraphFromCanvas({
      nodes: [person, genNode, outside],
      edges: [
        edge('e1', 'person', 'out-image', 'gen', 'in-images'),
        edge('e2', 'person', 'out-image', 'outside', 'in-images')
      ],
      selectedNodeIds: ['person', 'gen']
    })
    const leakingCandidate = analyzeCompositeInputCandidates(leaking).peelableSources[0]
    expect(leakingCandidate?.blockedReason).toContain('选区外')
  })

  it('场景 5d：单值口已被保留节点占用时，剥离源退回固定内置并告警', () => {
    const fixed = text('fixed', '固定提示词')
    const person = image('person', '人物')
    const proc = node('proc', 'text', {
      ports: [
        port('in-text', 'in', 'text'),
        port('in-image', 'in', 'image', { cardinality: 'one' }),
        port('out-text', 'out', 'text')
      ],
      content: { kind: 'text', text: '' }
    })
    const other = image('other', '另一张图')
    const nodes = [fixed, person, proc, other]
    const edges = [
      edge('e1', 'fixed', 'out-text', 'proc', 'in-text'),
      edge('e2', 'person', 'out-image', 'proc', 'in-image'),
      edge('e3', 'other', 'out-image', 'proc', 'in-image')
    ]
    // person 与 other 都连向单值口 in-image（测试上允许重复连线以构造冲突）；用户把 other 固定内置，
    // 则 person 的唯一目标被占用 → person 退回固定内置并告警。
    const graph = inputPlanGraphFromCanvas({
      nodes,
      edges,
      selectedNodeIds: nodes.map((n) => n.id)
    })
    const plan = defineCompositeInputs(graph, { dispositions: { other: 'keep-fixed' } })
    expect(plan.peeledNodeIds).toEqual([])
    expect(plan.keepFixedNodeIds.sort()).toEqual(['fixed', 'other', 'person'])
    expect(plan.warnings.some((item) => item.includes('已改为固定内置'))).toBe(true)
  })

  it('场景 6：validate 拒绝「单值口已有内部入边又被公开输入绑定」（PORT_CARDINALITY）；0 输入可通过', () => {
    const ports = [
      {
        id: 'in-text',
        name: '文本',
        dir: 'in' as const,
        type: 'text' as const,
        required: true,
        cardinality: 'one' as const
      },
      {
        id: 'out-text',
        name: '文本',
        dir: 'out' as const,
        type: 'text' as const,
        required: true,
        cardinality: 'one' as const
      }
    ]
    const base: CompositeManifest = {
      schemaVersion: 1,
      runtimeVersion: 2,
      capabilityId: 'cap',
      version: '1.0',
      name: '节点流',
      inputs: [],
      outputs: [
        {
          id: 'out',
          label: '结果',
          type: 'text',
          required: true,
          cardinality: 'one',
          source: { nodeId: 'n2', portId: 'out-text' }
        }
      ],
      graph: {
        nodes: [
          {
            id: 'n1',
            nodeType: 'text',
            contractVersion: 3,
            title: '甲',
            dx: 0,
            dy: 0,
            w: 340,
            h: 260,
            text: '正文',
            ports
          },
          {
            id: 'n2',
            nodeType: 'text',
            contractVersion: 3,
            title: '乙',
            dx: 380,
            dy: 0,
            w: 340,
            h: 260,
            ports
          }
        ],
        edges: [
          { from: { nodeId: 'n1', portId: 'out-text' }, to: { nodeId: 'n2', portId: 'in-text' } }
        ]
      },
      dependencies: [{ kind: 'node', id: 'text', contractVersion: 3 }]
    }
    // 0 输入：所有必填口已由内部连线或固定正文满足 → 通过。
    expect(validateCompositeManifest(base)).toEqual({ ok: true, issues: [] })
    const conflict: CompositeManifest = {
      ...base,
      inputs: [
        {
          id: 'extra',
          label: '额外',
          type: 'text',
          required: false,
          cardinality: 'one',
          targets: [{ nodeId: 'n2', portId: 'in-text' }]
        }
      ]
    }
    const result = validateCompositeManifest(conflict)
    expect(result.ok).toBe(false)
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'PORT_CARDINALITY', path: 'inputs[0]' })
      ])
    )
    // 多值口允许内部固定素材与公开输入合并。
    const manyPorts = ports.map((item) =>
      item.id === 'in-text' ? { ...item, cardinality: 'many' as const } : item
    )
    const merged: CompositeManifest = {
      ...conflict,
      graph: {
        nodes: [
          { ...base.graph.nodes[0], ports: manyPorts },
          { ...base.graph.nodes[1], ports: manyPorts }
        ],
        edges: base.graph.edges
      }
    }
    expect(validateCompositeManifest(merged)).toEqual({ ok: true, issues: [] })
  })

  it('场景 8：历史 v2 文本 defaultValue 与目标正文相同时不再注入虚拟上游（不翻倍）；不同正文仍注入', () => {
    const ports = [
      {
        id: 'in-text',
        name: '文本',
        dir: 'in' as const,
        type: 'text' as const,
        required: true,
        cardinality: 'one' as const
      },
      {
        id: 'out-text',
        name: '文本',
        dir: 'out' as const,
        type: 'text' as const,
        required: true,
        cardinality: 'one' as const
      }
    ]
    const manifest = (defaultValue: string): CompositeManifest => ({
      schemaVersion: 1,
      runtimeVersion: 2,
      capabilityId: 'cap',
      version: '1.0',
      name: '节点流',
      inputs: [
        {
          id: 'copy',
          label: '文案',
          type: 'text',
          required: true,
          cardinality: 'one',
          defaultValue,
          targets: [{ nodeId: 'n1', portId: 'in-text' }]
        }
      ],
      outputs: [
        {
          id: 'out',
          label: '结果',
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
            h: 260,
            text: '文案',
            ports
          }
        ],
        edges: []
      },
      dependencies: [{ kind: 'node', id: 'text', contractVersion: 3 }]
    })
    const same = planCompositeInputBindings(manifest('文案'), new Map())
    expect(same.bindings).toEqual([])
    expect(same.issues).toEqual([])
    const different = planCompositeInputBindings(manifest('另一段文案'), new Map())
    expect(different.bindings).toHaveLength(1)
    expect(different.bindings[0]).toMatchObject({
      inputId: 'copy',
      target: { nodeId: 'n1', portId: 'in-text' }
    })
  })

  it('跨界连线必公开且必填性继承目标端口；外部重复边只产生一个输入', () => {
    const prompt = {
      ...text('prompt', '', '人物要求'),
      ports: [port('in-text', 'in', 'text', { required: true }), port('out-text', 'out', 'text')]
    }
    const genNode = gen('gen', '生图')
    const outsideA = text('outside-a', 'A', '外部A')
    const outsideB = text('outside-b', 'B', '外部B')
    const nodes = [outsideA, outsideB, prompt, genNode]
    const edges = [
      edge('x1', 'outside-a', 'out-text', 'prompt', 'in-text'),
      edge('x2', 'outside-b', 'out-text', 'prompt', 'in-text'),
      edge('e1', 'prompt', 'out-text', 'gen', 'in-prompt')
    ]
    const { plan, built } = build(nodes, edges, ['prompt', 'gen'])
    // prompt 有图外入边 → 不是可剥离源；跨界连线到必填口 → 必公开。
    expect(plan.peeledNodeIds).toEqual([])
    expect(plan.inputs).toHaveLength(1)
    expect(plan.inputs[0]).toMatchObject({
      origin: 'external-edge',
      type: 'text',
      required: true,
      targets: [{ nodeId: 'prompt', portId: 'in-text' }]
    })
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(built.manifest.inputs).toHaveLength(1)
      expect(built.manifest.inputs[0]).toMatchObject({
        type: 'text',
        targets: [{ nodeId: 'n1', portId: 'in-text' }]
      })
    }
  })

  it('用户覆盖：名称、必填、基数（仅当目标为多值口）、文本默认值；媒体输入忽略默认值', () => {
    const nodes = [image('person', '人物'), gen('gen', '生图')]
    const edges = [edge('e1', 'person', 'out-image', 'gen', 'in-images')]
    const graph = inputPlanGraphFromCanvas({ nodes, edges, selectedNodeIds: ['person', 'gen'] })
    const plan = defineCompositeInputs(graph, {
      overrides: {
        'peel:gen:in-images': {
          label: '主角',
          required: false,
          cardinality: 'many',
          defaultValue: '不该出现'
        }
      }
    })
    expect(plan.inputs[0]).toMatchObject({ label: '主角', required: false, cardinality: 'many' })
    expect(plan.inputs[0].defaultValue).toBeUndefined()
    // 单值口上的输入不能切成多值。
    const proc = node('proc', 'text', {
      ports: [port('in-text', 'in', 'text'), port('out-text', 'out', 'text')],
      content: { kind: 'text', text: '' }
    })
    const single = defineCompositeInputs(
      inputPlanGraphFromCanvas({ nodes: [proc], edges: [], selectedNodeIds: ['proc'] }),
      {
        exposedPortKeys: ['proc:in-text'],
        overrides: { 'port:proc:in-text': { cardinality: 'many', defaultValue: '默认正文' } }
      }
    )
    expect(single.inputs[0]).toMatchObject({ cardinality: 'one', defaultValue: '默认正文' })
  })
})
