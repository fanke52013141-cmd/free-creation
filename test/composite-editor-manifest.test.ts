import { describe, expect, it } from 'vitest'
import type { CanvasEdge, CanvasNode } from '../src/shared/types'
import type { CompositeManifest } from '../src/shared/composite/manifest'
import {
  buildCompositeManifestFromEditor,
  resolveCompositeEditorManifestCache
} from '../src/renderer/src/composite/editor-manifest'

function port(id: string, dir: 'in' | 'out', type: 'text' = 'text') {
  return { id, name: id, dir, type, required: dir === 'in', cardinality: 'one' as const }
}

function node(id: string, title: string): CanvasNode {
  return {
    id,
    type: 'text',
    contractVersion: 3,
    title,
    x: 0,
    y: 0,
    w: 340,
    h: 300,
    ports: [port('in-text', 'in'), port('out-text', 'out')],
    params: {},
    content: { kind: 'text', text: title },
    exec: { status: 'idle' },
    meta: {}
  }
}

function manifest(): CompositeManifest {
  return {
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
          text: '正文',
          ports: [port('in-text', 'in'), port('out-text', 'out')]
        }
      ],
      edges: []
    },
    dependencies: [{ kind: 'node', id: 'text', contractVersion: 3 }]
  }
}

describe('节点流编辑画布 → manifest（输入显式定义，输出自动推导）', () => {
  it('稳定内部 ID 不按数组下标重排；公开输入沿用显式定义（不补推导、不注默认正文），输出按汇节点推导', () => {
    const nodes = [node('shape:a', '文案'), node('shape:b', '新增')]
    const edges: CanvasEdge[] = [
      {
        id: 'e1',
        from: { nodeId: 'shape:a', portId: 'out-text' },
        to: { nodeId: 'shape:b', portId: 'in-text' }
      }
    ]
    let index = 0
    const result = buildCompositeManifestFromEditor({
      manifest: manifest(),
      nodes,
      edges,
      internalIdByShapeId: new Map([['shape:a', 'n1']]),
      nextInternalId: () => `n-new-${index++}`
    })
    expect(result.issues).toEqual([])
    expect(result.notes).toEqual([])
    expect(result.manifest.graph.nodes.map((item) => item.id)).toEqual(['n1', 'n-new-0'])
    // 新加入的源文本节点是固定常量，不再被推导成第 2 个公开输入；既有输入不再被补默认正文。
    expect(result.manifest.inputs).toEqual([manifest().inputs[0]])
    expect(result.manifest.outputs).toHaveLength(2)
    expect(result.manifest.outputs.map((output) => output.source)).toEqual([
      { nodeId: 'n1', portId: 'out-text' },
      { nodeId: 'n-new-0', portId: 'out-text' }
    ])
    expect(result.manifest.graph.edges).toEqual([
      { from: { nodeId: 'n1', portId: 'out-text' }, to: { nodeId: 'n-new-0', portId: 'in-text' } }
    ])
  })

  it('删除目标节点后失效的公开输入被移除并给出提示；输出跟随新图推导', () => {
    const nodes = [node('shape:b', '其他')]
    const result = buildCompositeManifestFromEditor({
      manifest: manifest(),
      nodes,
      edges: [],
      internalIdByShapeId: new Map(),
      nextInternalId: () => 'n-new'
    })
    expect(result.manifest.inputs).toEqual([])
    expect(result.notes).toHaveLength(1)
    expect(result.notes[0]).toContain('copy')
    expect(result.manifest.outputs[0].source).toEqual({ nodeId: 'n-new', portId: 'out-text' })
  })

  it('explicitInputs 参数优先于 manifest.inputs（编辑页弹层的增删改立即生效）', () => {
    const base = manifest()
    const result = buildCompositeManifestFromEditor({
      manifest: base,
      nodes: [node('shape:a', '文案')],
      edges: [],
      internalIdByShapeId: new Map([['shape:a', 'n1']]),
      nextInternalId: () => 'n-new',
      explicitInputs: [
        {
          id: 'prompt',
          label: '提示词',
          type: 'text',
          required: false,
          cardinality: 'one',
          defaultValue: '你好',
          targets: [{ nodeId: 'n1', portId: 'in-text' }]
        }
      ]
    })
    expect(result.manifest.inputs).toEqual([
      expect.objectContaining({ id: 'prompt', required: false, defaultValue: '你好' })
    ])
  })

  it('保存保留一个公开输入广播到多个内部 targets', () => {
    const base = manifest()
    base.inputs = [
      {
        id: 'broadcast',
        label: '广播',
        type: 'text',
        required: true,
        cardinality: 'one',
        targets: [
          { nodeId: 'n1', portId: 'in-text' },
          { nodeId: 'n2', portId: 'in-text' }
        ]
      }
    ]
    base.outputs = [
      {
        id: 'result',
        label: '结果',
        type: 'text',
        required: true,
        cardinality: 'one',
        source: { nodeId: 'n2', portId: 'out-text' }
      }
    ]
    const result = buildCompositeManifestFromEditor({
      manifest: base,
      nodes: [node('shape:a', '甲'), node('shape:b', '乙')],
      edges: [],
      internalIdByShapeId: new Map([
        ['shape:a', 'n1'],
        ['shape:b', 'n2']
      ]),
      nextInternalId: () => 'n-new'
    })
    expect(result.manifest.inputs).toHaveLength(1)
    expect(result.manifest.inputs[0]).toMatchObject({
      id: 'broadcast',
      targets: [
        { nodeId: 'n1', portId: 'in-text' },
        { nodeId: 'n2', portId: 'in-text' }
      ]
    })
  })

  it('保存保留非源节点上的既有外部输入端口；单值口被内部连线占用后该映射按 NF-6.3 清理', () => {
    const base = manifest()
    base.inputs = [
      {
        id: 'source',
        label: '源',
        type: 'text',
        required: true,
        cardinality: 'one',
        targets: [{ nodeId: 'n1', portId: 'in-text' }]
      },
      {
        id: 'context',
        label: '上下文',
        type: 'text',
        required: false,
        cardinality: 'one',
        targets: [{ nodeId: 'n2', portId: 'in-text' }]
      }
    ]
    base.outputs = [
      {
        id: 'result',
        label: '结果',
        type: 'text',
        required: true,
        cardinality: 'one',
        source: { nodeId: 'n2', portId: 'out-text' }
      }
    ]
    const result = buildCompositeManifestFromEditor({
      manifest: base,
      nodes: [node('shape:a', '甲'), node('shape:b', '乙')],
      edges: [
        {
          id: 'e1',
          from: { nodeId: 'shape:a', portId: 'out-text' },
          to: { nodeId: 'shape:b', portId: 'in-text' }
        }
      ],
      internalIdByShapeId: new Map([
        ['shape:a', 'n1'],
        ['shape:b', 'n2']
      ]),
      nextInternalId: () => 'n-new'
    })
    // n2.in-text 是单值口且已有内部连线：公开输入 context 不能与它并存，保存时移除并提示。
    expect(result.manifest.inputs).toEqual([
      expect.objectContaining({ id: 'source', targets: [{ nodeId: 'n1', portId: 'in-text' }] })
    ])
    expect(result.notes).toEqual([expect.stringContaining('context')])

    // 多值口允许内部固定素材与公开输入合并：同一张图改成 many 口后 context 保留。
    const manyPort = { ...port('in-text', 'in'), cardinality: 'many' as const }
    const manyNodes = [
      node('shape:a', '甲'),
      { ...node('shape:b', '乙'), ports: [manyPort, port('out-text', 'out')] }
    ]
    const merged = buildCompositeManifestFromEditor({
      manifest: base,
      nodes: manyNodes,
      edges: [
        {
          id: 'e1',
          from: { nodeId: 'shape:a', portId: 'out-text' },
          to: { nodeId: 'shape:b', portId: 'in-text' }
        }
      ],
      internalIdByShapeId: new Map([
        ['shape:a', 'n1'],
        ['shape:b', 'n2']
      ]),
      nextInternalId: () => 'n-new'
    })
    expect(merged.manifest.inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'source', targets: [{ nodeId: 'n1', portId: 'in-text' }] }),
        expect.objectContaining({ id: 'context', targets: [{ nodeId: 'n2', portId: 'in-text' }] })
      ])
    )
  })

  it('编辑旧 runtimeVersion=1 内容后保存强制升级为 2', () => {
    const base = manifest()
    base.runtimeVersion = 1
    const result = buildCompositeManifestFromEditor({
      manifest: base,
      nodes: [node('shape:a', '文案')],
      edges: [],
      internalIdByShapeId: new Map([['shape:a', 'n1']]),
      nextInternalId: () => 'n-new'
    })
    expect(result.manifest.runtimeVersion).toBe(2)
  })

  it('ref 子流在编辑页铺图前解析并缓存固定版本 manifest', async () => {
    const base = manifest()
    base.graph.nodes = [
      {
        id: 'n1',
        nodeType: 'composite',
        contractVersion: 1,
        title: '子流',
        dx: 0,
        dy: 0,
        w: 340,
        h: 260,
        config: JSON.stringify({ ref: { capabilityId: 'inner', version: '1.0', contentHash: 'h' } })
      }
    ]
    const inner = manifest()
    inner.capabilityId = 'inner'
    inner.name = '内层'
    const cache = await resolveCompositeEditorManifestCache(base, async () => ({
      manifest: inner,
      contentHash: 'h'
    }))
    expect(cache.get('n1')).toEqual(inner)
    await expect(
      resolveCompositeEditorManifestCache(base, async () => ({
        manifest: inner,
        contentHash: 'other'
      }))
    ).rejects.toThrow('固定版本引用无法解析')
  })
})
