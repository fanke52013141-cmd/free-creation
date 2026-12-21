// F2 graph.patch 权威宿主规划器测试：整批校验的拒绝矩阵与原子应用计划。
// 使用真实节点注册表；编辑器用最小模拟（只实现规划阶段读取的方法与 apply 记录）。
// @vitest-environment jsdom
import { describe, expect, it, beforeAll } from 'vitest'
import type { Editor, TLShapeId } from 'tldraw'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { planGraphPatch } from '@renderer/canvas/graph-patch'

beforeAll(() => {
  registerAllNodeTypes()
})

interface MockShape {
  id: string
  type: string
  x: number
  y: number
  index: string
  meta?: Record<string, unknown>
  props: Record<string, unknown>
}

function mockEditor(shapes: MockShape[]): Editor {
  const created: any[] = []
  const updated: any[] = []
  const deleted: string[] = []
  const editor = {
    getCurrentPageShapes: () => shapes,
    getBindingsFromShape: (shapeId: TLShapeId, _type: string) =>
      arrowBindings.get(String(shapeId)) ?? [],
    getShape: (shapeId: TLShapeId) => shapes.find((s) => s.id === String(shapeId)),
    createShape: (input: any) => {
      created.push(input)
      shapes.push(input as MockShape)
    },
    updateShape: (input: any) => updated.push(input),
    deleteShapes: (ids: TLShapeId[]) => {
      for (const id of ids) deleted.push(String(id))
    },
    bringToFront: () => {},
    sendToBack: () => {},
    run: (fn: () => void) => fn(),
    __created: created,
    __updated: updated,
    __deleted: deleted
  }
  return editor as unknown as Editor
}

const arrowBindings = new Map<string, { from: string; to: string }>()

function card(id: string, nodeType: string, config = '', text = ''): MockShape {
  return {
    id: `shape:${id}`,
    type: 'node-card',
    x: 0,
    y: 0,
    index: 'a1',
    props: {
      w: 340,
      h: 260,
      nodeType,
      title: id,
      config,
      text,
      mediaId: '',
      mediaPath: '',
      mediaMime: '',
      exec: 'idle'
    }
  }
}

function arrow(
  id: string,
  from: string,
  to: string,
  fromPort: string,
  toPort: string
): MockShape {
  return {
    id: `shape:${id}`,
    type: 'arrow',
    x: 0,
    y: 0,
    index: 'a2',
    meta: { fromPort, toPort },
    props: {}
  }
}

function editorWith(
  shapes: MockShape[],
  bindings: Array<[string, { from: string; to: string }]>
): Editor {
  arrowBindings.clear()
  for (const [id, value] of bindings)
    arrowBindings.set(`shape:${id}`, [
      { props: { terminal: 'start' }, toId: `shape:${value.from}` },
      { props: { terminal: 'end' }, toId: `shape:${value.to}` }
    ])
  return mockEditor(shapes)
}

describe('graph.patch 规划器校验矩阵', () => {
  it('rejects invalid changed configuration before any canvas mutation, including updates to its own new node', () => {
    const editor = mockEditor([])
    const result = planGraphPatch(editor, [
      { action: 'node.create', ref: 'split', nodeType: 'image-split', x: 10, y: 10, config: { rows: 4, columns: 4 } },
      { action: 'node.update', nodeId: 'split', config: { columns: 17 } }
    ], [])
    expect(result).toMatchObject({ ok: false, issue: { index: 1, code: 'CONFIG_INVALID', detail: expect.stringContaining('64') } })
    expect(editor.getCurrentPageShapes()).toHaveLength(0)
    expect(planGraphPatch(editor, [{ action: 'node.create', nodeType: 'ai-process', x: 0, y: 0, config: { temperature: 'warm' } }], []))
      .toMatchObject({ ok: false, issue: { index: 0, code: 'CONFIG_INVALID', detail: expect.stringContaining('temperature') } })
  })
  it('创建文本节点并合并配置，返回可映射的 created 计划', () => {
    const editor = mockEditor([])
    const result = planGraphPatch(
      editor,
      [
        {
          action: 'node.create',
          ref: 'a',
          nodeType: 'text',
          x: 10,
          y: 20,
          title: '外部',
          config: { keep: 1 }
        }
      ],
      []
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan.created).toHaveLength(1)
    expect(result.plan.created[0].ref).toBe('a')
    expect(result.plan.counts.nodeCreated).toBe(1)
    result.plan.apply(editor)
    const created = (editor as any).__created as any[]
    expect(created).toHaveLength(1)
    expect(created[0].props.nodeType).toBe('text')
    expect(created[0].props.title).toBe('外部')
    expect(JSON.parse(created[0].props.config)).toEqual({ keep: 1 })
  })

  it('文本→处理节点的连线合法；文本→JSON 输入按类型拒绝', () => {
    const ok = planGraphPatch(
      editorWith([card('a', 'text'), card('b', 'processor')], []),
      [
        {
          action: 'edge.create',
          from: { nodeId: 'shape:a', portId: 'out-text' },
          to: { nodeId: 'shape:b', portId: 'in-value' }
        }
      ],
      []
    )
    expect(ok).toMatchObject({ ok: true, plan: { counts: { edgeCreated: 1 } } })

    const bad = planGraphPatch(
      editorWith([card('a', 'text'), card('b', 'json')], []),
      [
        {
          action: 'edge.create',
          from: { nodeId: 'shape:a', portId: 'out-text' },
          to: { nodeId: 'shape:b', portId: 'in-json' }
        }
      ],
      []
    )
    expect(bad).toMatchObject({ ok: false, issue: { index: 0, code: 'EDGE_INCOMPATIBLE' } })
  })

  it('单值输入端口已被占用时拒绝第二条连线，重复连线拒绝', () => {
    const occupied = planGraphPatch(
      editorWith(
        [
          card('s1', 'image'),
          card('s2', 'image'),
          card('crop', 'image-crop'),
          arrow('e0', 'shape:s1', 'shape:crop', 'out-image', 'in-image')
        ],
        [['e0', { from: 's1', to: 'crop' }]]
      ),
      [
        {
          action: 'edge.create',
          from: { nodeId: 'shape:s2', portId: 'out-image' },
          to: { nodeId: 'shape:crop', portId: 'in-image' }
        }
      ],
      []
    )
    expect(occupied).toMatchObject({ ok: false, issue: { index: 0, code: 'EDGE_OCCUPIED' } })

    const dup = planGraphPatch(
      editorWith(
        [card('a', 'text'), card('b', 'text'), arrow('e0', 'shape:a', 'shape:b', 'out-text', 'in-text')],
        [['e0', { from: 'a', to: 'b' }]]
      ),
      [
        {
          action: 'edge.create',
          from: { nodeId: 'shape:a', portId: 'out-text' },
          to: { nodeId: 'shape:b', portId: 'in-text' }
        }
      ],
      []
    )
    expect(dup).toMatchObject({ ok: false, issue: { index: 0, code: 'EDGE_DUPLICATE' } })
  })

  it('批次成环整批拒绝，不留下半张图', () => {
    const cyclic = planGraphPatch(
      editorWith([card('a', 'text'), card('b', 'text')], []),
      [
        {
          action: 'edge.create',
          from: { nodeId: 'shape:a', portId: 'out-text' },
          to: { nodeId: 'shape:b', portId: 'in-text' }
        },
        {
          action: 'edge.create',
          from: { nodeId: 'shape:b', portId: 'out-text' },
          to: { nodeId: 'shape:a', portId: 'in-text' }
        }
      ],
      []
    )
    expect(cyclic).toMatchObject({ ok: false, issue: { code: 'EDGE_CYCLE' } })
  })

  it('同批 ref 先建后连；未知引用在宿主侧拒绝', () => {
    const ok = planGraphPatch(
      editorWith([card('up', 'text')], []),
      [
        { action: 'node.create', ref: 'down', nodeType: 'text', x: 0, y: 0 },
        {
          action: 'edge.create',
          from: { nodeId: 'shape:up', portId: 'out-text' },
          to: { nodeId: 'down', portId: 'in-text' }
        }
      ],
      []
    )
    expect(ok).toMatchObject({ ok: true, plan: { counts: { nodeCreated: 1, edgeCreated: 1 } } })

    const unknown = planGraphPatch(
      editorWith([], []),
      [
        {
          action: 'edge.create',
          from: { nodeId: 'ghost', portId: 'out-text' },
          to: { nodeId: 'shape:x', portId: 'in-text' }
        }
      ],
      []
    )
    expect(unknown).toMatchObject({ ok: false, issue: { index: 0, code: 'NODE_NOT_FOUND' } })
  })

  it('删除节点级联移除连线；不存在的目标拒绝', () => {
    const editor = editorWith(
      [card('a', 'text'), card('b', 'text'), arrow('e0', 'shape:a', 'shape:b', 'out-text', 'in-text')],
      [['e0', { from: 'a', to: 'b' }]]
    )
    const plan = planGraphPatch(editor, [{ action: 'node.delete', nodeId: 'shape:a' }], [])
    expect(plan).toMatchObject({ ok: true, plan: { counts: { nodeDeleted: 1 } } })
    if (plan.ok) plan.plan.apply(editor)
    expect((editor as any).__deleted as string[]).toEqual(['shape:a'])

    const missing = planGraphPatch(
      editorWith([], []),
      [{ action: 'node.delete', nodeId: 'shape:zz' }],
      []
    )
    expect(missing).toMatchObject({ ok: false, issue: { index: 0, code: 'NODE_NOT_FOUND' } })
  })

  it('更新配置使连线引用的动态端口消失时整批拒绝', () => {
    const config = JSON.stringify({ params: [], outputs: [{ name: 'result', type: 'string' }] })
    const editor = editorWith(
      [card('c', 'code', config), card('t', 'text'), arrow('e0', 'shape:c', 'shape:t', 'out-result', 'in-text')],
      [['e0', { from: 'c', to: 't' }]]
    )
    const result = planGraphPatch(
      editor,
      [
        {
          action: 'node.update',
          nodeId: 'shape:c',
          config: { outputs: [{ name: 'other', type: 'string' }] }
        }
      ],
      []
    )
    // 移除 result 输出字段会让既有连线悬空 → 必须拒绝而不是静默删边
    expect(result).toMatchObject({ ok: false, issue: { code: 'EDGE_PORT_INVALID' } })
  })

  it('未登记节点类型、超大配置与无效操作在规划前拒绝', () => {
    const notActive = planGraphPatch(
      editorWith([], []),
      [{ action: 'node.create', nodeType: 'script' as never, x: 0, y: 0 }],
      []
    )
    expect(notActive).toMatchObject({ ok: false, issue: { code: 'INVALID_INPUT' } })

    const big = planGraphPatch(
      editorWith([], []),
      [
        {
          action: 'node.create',
          nodeType: 'text',
          x: 0,
          y: 0,
          config: { blob: 'x'.repeat(70_000) }
        }
      ],
      []
    )
    expect(big).toMatchObject({ ok: false, issue: { code: 'CONFIG_TOO_LARGE' } })

    const malformed = planGraphPatch(editorWith([], []), [{ action: 'node.frobnicate' } as never], [])
    expect(malformed).toMatchObject({ ok: false, issue: { code: 'INVALID_INPUT' } })
  })

  it('W1：composite 只允许带固定 manifest 快照插入，不能无配置创建', () => {
    const withoutManifest = planGraphPatch(
      editorWith([], []),
      [{ action: 'node.create', nodeType: 'composite', x: 0, y: 0 }],
      []
    )
    expect(withoutManifest).toMatchObject({ ok: false, issue: { code: 'NODE_TYPE_INVALID' } })

    const compositeEditor = mockEditor([])
    const withManifest = planGraphPatch(
      compositeEditor,
      [
        {
          action: 'node.create',
          nodeType: 'composite',
          x: 0,
          y: 0,
          config: { manifest: { capabilityId: 'copy-polish', version: '1.0' } }
        }
      ],
      []
    )
    expect(withManifest.ok).toBe(true)
    if (!withManifest.ok) return
    withManifest.plan.apply(compositeEditor)
    expect((compositeEditor as any).__created[0].props.nodeType).toBe('composite')
  })

  it('W3：composite 固定版本引用插入——config 只存引用，快照进 meta，未解析拒绝', () => {
    const manifest = {
      schemaVersion: 1,
      runtimeVersion: 2,
      capabilityId: 'copy-polish',
      version: '1.0',
      name: '文案整理',
      inputs: [
        { id: 'copy', label: '文案', type: 'text', required: true, cardinality: 'one', targets: [{ nodeId: 'n1', portId: 'in-text' }] }
      ],
      outputs: [
        { id: 'polished', label: '结果', type: 'text', required: true, cardinality: 'one', source: { nodeId: 'n1', portId: 'out-text' } }
      ],
      graph: { nodes: [], edges: [] },
      dependencies: []
    }
    const contentHash = 'a'.repeat(64)
    const op = {
      action: 'node.create',
      nodeType: 'composite',
      x: 0,
      y: 0,
      config: { capabilityId: 'copy-polish', version: '1.0' }
    }
    const unresolved = planGraphPatch(mockEditor([]), [op], [])
    expect(unresolved).toMatchObject({ ok: false, issue: { code: 'COMPOSITE_REF_NOT_RESOLVED' } })

    const editor = mockEditor([])
    const planned = planGraphPatch(editor, [op], [], undefined, {
      'index:0': { manifest: manifest as never, contentHash }
    })
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    planned.plan.apply(editor)
    const created = (editor as any).__created[0]
    expect(JSON.parse(created.props.config)).toEqual({
      capabilityId: 'copy-polish',
      version: '1.0',
      contentHash
    })
    expect(created.meta.compositeManifest).toEqual(manifest)
    // 引用形态 config 很小，不受 64KiB 上限约束（快照在 meta）。
    expect(created.props.config.length).toBeLessThan(512)
  })

  it('C1 回归：引用形态实例的公开端口可被 edge.create 连接（meta 快照参与端口解析）', () => {
    const manifest = {
      schemaVersion: 1,
      runtimeVersion: 2,
      capabilityId: 'copy-polish',
      version: '1.0',
      name: '文案整理',
      inputs: [
        { id: 'copy', label: '文案', type: 'text', required: true, cardinality: 'one', targets: [{ nodeId: 'n1', portId: 'in-text' }] }
      ],
      outputs: [
        { id: 'polished', label: '结果', type: 'text', required: true, cardinality: 'one', source: { nodeId: 'n1', portId: 'out-text' } }
      ],
      graph: { nodes: [], edges: [] },
      dependencies: []
    }
    const instance = {
      ...card('inst', 'composite', JSON.stringify({ capabilityId: 'copy-polish', version: '1.0', contentHash: 'a'.repeat(64) })),
      meta: { compositeManifest: manifest }
    }
    const source = card('src', 'text', '', '上游正文')
    const planned = planGraphPatch(
      mockEditor([instance, source]),
      [{ action: 'edge.create', from: { nodeId: 'shape:src', portId: 'out-text' }, to: { nodeId: 'shape:inst', portId: 'in-copy' } }],
      []
    )
    expect(planned.ok).toBe(true)
  })

  it('W3：引用升级 node.update 替换实例绑定，并按新端口校验现有连线', () => {
    const oldManifest = {
      schemaVersion: 1,
      runtimeVersion: 2,
      capabilityId: 'copy-polish',
      version: '1.0',
      name: '文案整理',
      inputs: [{ id: 'copy', label: '文案', type: 'text', required: true, cardinality: 'one', targets: [{ nodeId: 'n1', portId: 'in-text' }] }],
      outputs: [{ id: 'polished', label: '结果', type: 'text', required: true, cardinality: 'one', source: { nodeId: 'n1', portId: 'out-text' } }],
      graph: { nodes: [], edges: [] },
      dependencies: []
    }
    const nextManifest = { ...oldManifest, version: '2.0' }
    const contentHash = 'b'.repeat(64)
    const instance = card('inst', 'composite', JSON.stringify({ manifest: oldManifest }))
    const source = card('src', 'text', '', '上游正文')
    const edge = arrow('e1', 'src', 'inst', 'out-text', 'in-copy')
    const bindings: Array<[string, { from: string; to: string }]> = [['e1', { from: 'src', to: 'inst' }]]

    // 兼容升级：端口保留 → 通过，config 变引用、meta 换新快照。
    const okEditor = editorWith([instance, source, edge], bindings)
    const okPlan = planGraphPatch(
      okEditor,
      [{ action: 'node.update', nodeId: 'shape:inst', config: { capabilityId: 'copy-polish', version: '2.0' } }],
      [],
      undefined,
      { 'node:shape:inst': { manifest: nextManifest as never, contentHash } }
    )
    expect(okPlan.ok).toBe(true)
    if (okPlan.ok) {
      okPlan.plan.apply(okEditor)
      const updates = (okEditor as any).__updated as Array<Record<string, any>>
      const configUpdate = updates.find((u) => u.props?.config)
      expect(JSON.parse(configUpdate.props.config)).toEqual({
        capabilityId: 'copy-polish',
        version: '2.0',
        contentHash
      })
      const metaUpdate = updates.find((u) => u.meta?.compositeManifest)
      expect(metaUpdate.meta.compositeManifest.version).toBe('2.0')
    }

    // 不兼容升级：删除已连接输入端口 → EDGE_PORT_INVALID，整批拒绝。
    const breakingManifest = { ...nextManifest, inputs: [] }
    const badEditor = editorWith([instance, source, edge], bindings)
    const badPlan = planGraphPatch(
      badEditor,
      [{ action: 'node.update', nodeId: 'shape:inst', config: { capabilityId: 'copy-polish', version: '2.0' } }],
      [],
      undefined,
      { 'node:shape:inst': { manifest: breakingManifest as never, contentHash } }
    )
    expect(badPlan).toMatchObject({ ok: false, issue: { code: 'EDGE_PORT_INVALID' } })
  })

  it('代码节点非法 outputType 在计划阶段显式拒绝（不再静默隐藏端口）', () => {
    const bad = planGraphPatch(
      mockEditor([]),
      [
        {
          action: 'node.create',
          nodeType: 'code',
          x: 0,
          y: 0,
          config: { source: 'return input.json[0].shots', outputType: 'json' }
        }
      ],
      []
    )
    expect(bad).toMatchObject({ ok: false, issue: { code: 'CONFIG_INVALID' } })
    if (!bad.ok) expect(bad.issue.detail).toContain('类型无效')

    const ok = planGraphPatch(
      mockEditor([]),
      [
        {
          action: 'node.create',
          nodeType: 'code',
          x: 0,
          y: 0,
          config: { source: 'return input.json[0].shots', outputType: 'array' }
        }
      ],
      []
    )
    expect(ok.ok).toBe(true)
  })

  it('代码节点 update 把合法类型改非法时同样拒绝', () => {
    const editor = editorWith([card('c', 'code', JSON.stringify({ source: 'return 1', outputType: 'number' }))], [])
    const bad = planGraphPatch(
      editor,
      [{ action: 'node.update', nodeId: 'shape:c', config: { outputType: 'json' } }],
      []
    )
    expect(bad).toMatchObject({ ok: false, issue: { code: 'CONFIG_INVALID' } })
  })
})
