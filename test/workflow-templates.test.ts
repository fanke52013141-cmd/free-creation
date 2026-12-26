// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from 'vitest'
import type { Editor, TLShapeId } from 'tldraw'
import type { CanvasNode } from '@shared/types'
import { initialConfigString } from '@renderer/canvas/initial-node-config'
import { getOfficialFlowTemplate, isOfficialFlowId, listOfficialFlowTemplates } from '@shared/official-flows'
import type { CompositeManifest } from '@shared/composite/manifest'
import type { NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { BUILTIN_TEMPLATES } from './fixtures/workflow-builtin-fixtures'
import { getNodePorts, getNodeType, portCompatible } from '@renderer/nodes/registry'
import { nodeSchemasCompatible } from '@shared/node-schemas'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { deriveGraph } from '@renderer/canvas/graph'
import {
  addNodeLibraryEntry,
  expandCompositeManifestToCanvas,
  unmarkedTemplateEdges,
  reviewLegacyTemplate,
  openReviewedTemplateEditor
} from '@renderer/canvas/node-library'
import { useConfirmStore } from '@renderer/stores/confirm'
import { useAppStore } from '@renderer/stores/app'
import { useMediaStore } from '@renderer/stores/media'
import {
  extractTemplateFromSelection,
  templateNodeProps,
  templatePayloadFromGraph,
  type SavePayload,
  type TemplateEdge,
  type TemplateNode,
  type WorkflowTemplate
} from '@renderer/stores/workflow'

beforeAll(registerAllNodeTypes)

function shapeFor(node: (typeof BUILTIN_TEMPLATES)[number]['nodes'][number]): NodeCardShape {
  return {
    id: `shape:${node.type}` as never,
    type: 'node-card',
    x: 0,
    y: 0,
    rotation: 0,
    index: 'a1' as never,
    isLocked: false,
    props: {
      w: 340,
      h: 260,
      nodeType: node.type,
      title: node.title ?? node.type,
      config: node.config ?? '',
      text: node.text ?? '',
      mediaId: '',
      mediaPath: '',
      mediaMime: '',
      exec: 'idle'
    },
    meta: {}
  }
}

describe('P2/P3 内置创作模板', () => {
  it.each(['角色→场景→分镜', '结构化分镜→分镜单', '提示词包→生图', 'P图→后续创作', '分镜→批量生图'])(
    '%s 的每条连线均为真实契约连接',
    (name) => {
      const template = BUILTIN_TEMPLATES.find((item) => item.name === name)!
      expect(template).toBeDefined()
      for (const edge of template.edges) {
        const fromNode = template.nodes[edge.from]!
        const toNode = template.nodes[edge.to]!
        const fromSpec = getNodeType(fromNode.type)!
        const toSpec = getNodeType(toNode.type)!
        const fromPort = getNodePorts(fromSpec, shapeFor(fromNode)).out.find(
          (port) => port.id === edge.fromPort
        )
        const toPort = getNodePorts(toSpec, shapeFor(toNode)).in.find(
          (port) => port.id === edge.toPort
        )
        expect(fromPort, `${name} 缺少源端口 ${edge.fromPort}`).toBeDefined()
        expect(toPort, `${name} 缺少目标端口 ${edge.toPort}`).toBeDefined()
        expect(portCompatible(fromPort!.type, toPort!.type)).toBe(true)
        if (fromPort!.type === 'json' && toPort!.type === 'json') {
          expect(nodeSchemasCompatible(fromPort!.schema, toPort!.schema)).toBe(true)
        }
      }
    }
  )

  it('分镜→批量生图以 out-item 明确圈定循环体，结果列表不混入循环控制', () => {
    const template = BUILTIN_TEMPLATES.find((item) => item.name === '分镜→批量生图')!
    const iterateIndex = template.nodes.findIndex((node) => node.type === 'iterate')
    const itemEdges = template.edges.filter((edge) => edge.from === iterateIndex)
    expect(itemEdges).toEqual([
      { from: iterateIndex, to: iterateIndex + 1, fromPort: 'out-item', toPort: 'in-context' }
    ])
    expect(template.nodes[iterateIndex]?.config).toContain('"runMode":"resume"')
  })

  it('P图后续创作从同一张修改结果分支到三个正式图片输入', () => {
    const template = BUILTIN_TEMPLATES.find((item) => item.name === 'P图→后续创作')!
    expect(template.nodes.map((node) => node.type)).toEqual([
      'image',
      'image-edit',
      'image-crop',
      'image-gen',
      'video'
    ])
    expect(template.edges).toEqual([
      { from: 0, to: 1, fromPort: 'out-image', toPort: 'in-image' },
      { from: 1, to: 2, fromPort: 'out-image', toPort: 'in-image' },
      { from: 1, to: 3, fromPort: 'out-image', toPort: 'in-images' },
      { from: 1, to: 4, fromPort: 'out-image', toPort: 'in-images' }
    ])
  })
})

describe('工作流模板配置保存', () => {
  it('单个节点也可以保存到节点库并恢复固定配置', () => {
    const node = shapeFor({
      type: 'website',
      title: '网址节点',
      config: JSON.stringify({ name: '官方主页', url: 'https://example.com' }),
      dx: 0,
      dy: 0
    })
    const payload = extractTemplateFromSelection([node], [])
    expect(payload.nodes).toHaveLength(1)
    expect(templateNodeProps(payload.nodes[0]!)).toMatchObject({
      nodeType: 'website',
      config: JSON.stringify({ name: '官方主页', url: 'https://example.com' })
    })
    expect(payload.edges).toEqual([])
  })

  it('保存选中节点时保留 config，套用后可恢复动态端口和 Schema', () => {
    const node = shapeFor({
      type: 'code',
      title: '代码',
      config: JSON.stringify({
        source: 'return input',
        outputName: 'result',
        outputType: 'object',
        params: [{ name: 'scene', type: 'string' }]
      }),
      dx: 0,
      dy: 0
    })
    const payload = extractTemplateFromSelection([node], [])
    const savedNode = payload.nodes[0]!
    expect(savedNode.config).toContain('result')
    expect(savedNode.config).toContain('scene')
    const restored = {
      ...node,
      props: { ...node.props, ...templateNodeProps(savedNode) }
    }
    expect(
      getNodePorts(getNodeType('code')!, restored).out.some((port) => port.name === 'result')
    ).toBe(true)
  })

  it('模板不会保存或重放项目媒体，即使旧记录含有媒体字段', () => {
    const legacyTemplateNode = {
      nodeType: 'image',
      title: '旧图片入口',
      dx: 0,
      dy: 0,
      w: 340,
      h: 220,
      mediaId: 'old-project-media',
      mediaPath: 'projects/old/media/reference.png',
      mediaMime: 'image/png'
    }
    expect(templateNodeProps(legacyTemplateNode)).toMatchObject({
      nodeType: 'image',
      mediaId: '',
      mediaPath: '',
      mediaMime: ''
    })
  })
})

// ── 节点库条目 ↔ 全屏编辑页（2026-11-23 用户裁决：节点流的编辑都用专门页面，不在主画布上铺开改） ──

/** 记录型伪 editor：只实现「条目铺开 → 建线 → 读回内部图」用到的最小 API（做法同 edge-same-source-replace）。 */
function recordingEditor(): Editor {
  const shapes: Record<string, unknown>[] = []
  const bindings = new Map<TLShapeId, { props: { terminal: 'start' | 'end' }; toId: TLShapeId }[]>()
  const editor = {
    getViewportPageBounds: () => ({
      minX: 0,
      minY: 0,
      maxX: 1280,
      maxY: 720,
      width: 1280,
      height: 720,
      center: { x: 640, y: 360 }
    }),
    getShape: (id: TLShapeId) => shapes.find((shape) => shape.id === id),
    getCurrentPageShapes: () => shapes,
    getBindingsFromShape: (id: TLShapeId) => bindings.get(id) ?? [],
    getShapePageBounds: (id: TLShapeId) => {
      const shape = editor.getShape(id) as { x: number; y: number } | undefined
      return shape ? { x: shape.x, y: shape.y, maxX: shape.x + 340, height: 260 } : null
    },
    createShape: (input: Record<string, unknown>) => {
      shapes.push(input)
    },
    createBinding: (input: {
      fromId: TLShapeId
      toId: TLShapeId
      props: { terminal: 'start' | 'end' }
    }) => {
      const list = bindings.get(input.fromId) ?? []
      list.push({ props: input.props, toId: input.toId })
      bindings.set(input.fromId, list)
    },
    deleteShapes: (ids: TLShapeId[]) => {
      for (const id of ids) {
        const index = shapes.findIndex((shape) => shape.id === id)
        if (index >= 0) shapes.splice(index, 1)
        bindings.delete(id)
      }
    },
    run: (fn: () => void) => fn(),
    select: () => undefined
  }
  return editor as unknown as Editor
}

function entryOf(nodes: TemplateNode[], edges: TemplateEdge[]): WorkflowTemplate {
  return { id: 'entry-1', name: '教授', createdAt: 0, nodeCount: nodes.length, nodes, edges }
}

function sizeOf(nodeType: string): { w: number; h: number } {
  const spec = getNodeType(nodeType)
  if (!spec) throw new Error(`未知节点类型 ${nodeType}`)
  return { w: spec.defaultSize.w, h: spec.defaultSize.h }
}

/** 同内置模板「提示词包→生图」：提示词包(out-json) → 生图(in-prompt)，是真实契约连接。 */
function promptToImageGen(): TemplateNode[] {
  return [
    {
      nodeType: 'structured',
      title: '提示词包',
      dx: -200,
      dy: 0,
      ...sizeOf('structured'),
      text: JSON.stringify({ prompt: '电影感雨夜街头', style: '35mm 胶片', aspectRatio: '16:9' }),
      config: JSON.stringify({ schema: { id: 'prompt.bundle', version: 1 } })
    },
    {
      nodeType: 'image-gen',
      title: '生图',
      dx: 200,
      dy: 0,
      ...sizeOf('image-gen'),
      text: '',
      config: ''
    }
  ]
}

/** 条目铺进编辑页再保存回来的负载——编辑页的载入与保存走的正是这两个函数。 */
function roundTrip(template: WorkflowTemplate): { payload: SavePayload; skippedEdges: number } {
  const editor = recordingEditor()
  const { skippedEdges } = addNodeLibraryEntry(editor, template, false)
  return { payload: templatePayloadFromGraph(deriveGraph(editor)), skippedEdges }
}

/** 中心归一化有 1e-15 级浮点误差，按 1e-6 取整后比较。 */
function rounded(payload: SavePayload): SavePayload {
  const round = (value: number) => Math.round(value * 1e6) / 1e6
  return {
    nodes: payload.nodes.map((node) => ({ ...node, dx: round(node.dx), dy: round(node.dy) })),
    edges: payload.edges
  }
}

function canvasNode(
  id: string,
  type: CanvasNode['type'],
  patch: Partial<CanvasNode> = {}
): CanvasNode {
  return {
    id,
    type,
    contractVersion: 1,
    title: type,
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

describe('节点库条目 ↔ 全屏编辑页', () => {
  it('条目铺进编辑页再保存：节点、配置、正文与连线原样回来', () => {
    const nodes = promptToImageGen()
    const edges: TemplateEdge[] = [{ fromIdx: 0, toIdx: 1, fromPort: 'out-json', toPort: 'in-prompt' }]
    const first = roundTrip(entryOf(nodes, edges))
    expect(first.skippedEdges).toBe(0)
    expect(rounded(first.payload)).toEqual(rounded({ nodes, edges }))
    // 再进出一次结果不变：反复编辑不会让条目漂移。
    const second = roundTrip(entryOf(first.payload.nodes, first.payload.edges))
    expect(rounded(second.payload)).toEqual(rounded(first.payload))
  })

  it('老条目仍支持一端明确、另一端唯一的推断', () => {
    const first = roundTrip(entryOf(promptToImageGen(), [{ fromIdx: 0, toIdx: 1, fromPort: 'out-json' }]))
    expect(first.skippedEdges).toBe(0)
    expect(first.payload.edges).toEqual([
      { fromIdx: 0, toIdx: 1, fromPort: 'out-json', toPort: 'in-prompt' }
    ])
  })

  it('编辑条目不铺开画布：新模板直接进入，旧模板取消不打开、同意只打开一次', async () => {
    const modern = entryOf(promptToImageGen(), [{ fromIdx: 0, toIdx: 1, fromPort: 'out-json', toPort: 'in-prompt' }])
    const legacy = entryOf(promptToImageGen(), [{ fromIdx: 0, toIdx: 1 }])
    const opened: WorkflowTemplate[] = []
    const open = (entry: WorkflowTemplate): void => { opened.push(entry) }
    await openReviewedTemplateEditor(modern, open)
    expect(opened).toEqual([modern])
    expect(useConfirmStore.getState().options).toBeNull()
    for (const accept of [false, true]) {
      const done = openReviewedTemplateEditor(legacy, open)
      expect(useConfirmStore.getState().options?.title).toBe('核对旧模板连线')
      expect(opened).toEqual([modern])
      useConfirmStore.getState().resolve(accept)
      await done
      expect(opened).toEqual(accept ? [modern, legacy] : [modern])
    }
  })

  it('双端口未知的老箭头先在预览明确列出，取消或继续都不会凭空建边', async () => {
    const entry = entryOf(promptToImageGen(), [{ fromIdx: 0, toIdx: 1 }])
    expect(unmarkedTemplateEdges(entry)).toEqual(['#1  提示词包 → 生图'])
    for (const accept of [false, true]) {
      const ready = reviewLegacyTemplate(entry)
      expect(useConfirmStore.getState().options?.message).toContain('提示词包 → 生图')
      useConfirmStore.getState().resolve(accept)
      expect(await ready).toBe(accept)
    }
    const { skippedEdges, payload } = roundTrip(entry)
    expect(skippedEdges).toBe(1)
    expect(payload.edges).toEqual([])
    expect(entry.edges).toHaveLength(1)
  })

  it('保存回条目时不携带项目媒体，位置以整组中心为原点，悬空连线不写', () => {
    const payload = templatePayloadFromGraph({
      nodes: [
        canvasNode('shape:a', 'text', {
          x: 1000,
          y: 300,
          content: { kind: 'text', text: '正文' },
          params: { config: '{"k":1}' }
        }),
        canvasNode('shape:b', 'image', {
          x: 1400,
          y: 500,
          content: { kind: 'media', mediaId: 'media-1' },
          params: { mediaPath: 'projects/p/media/a.png', mediaMime: 'image/png' }
        }),
        canvasNode('shape:c', 'text', { x: 0, y: 100 })
      ],
      edges: [
        { id: 'shape:e1', from: { nodeId: 'shape:a', portId: 'out-text' }, to: { nodeId: 'shape:b', portId: '' } },
        { id: 'shape:e2', from: { nodeId: 'shape:a', portId: 'out-text' }, to: { nodeId: 'shape:gone', portId: 'in-text' } }
      ]
    })
    expect(
      payload.nodes.map((node) => [node.nodeType, node.dx, node.dy, node.text, node.config])
    ).toEqual([
      ['text', 200, 0, '正文', '{"k":1}'],
      ['image', 600, 200, '', ''],
      ['text', -800, -200, '', '']
    ])
    expect(payload.nodes[1]).not.toHaveProperty('mediaId')
    expect(payload.edges).toEqual([{ fromIdx: 0, toIdx: 1, fromPort: 'out-text' }])
    expect(templatePayloadFromGraph({ nodes: [], edges: [] })).toEqual({ nodes: [], edges: [] })
  })
})

describe('GUI 套用含轨道线的旧模板', () => {
  it('对失效、过期的素材目录整批拒绝；项目匹配才补路径，不修改原条目', () => {
    const editor = recordingEditor()
    const asset = {
      id: 'img',
      kind: 'image' as const,
      path: 'projects/local/media/img.png',
      mime: 'image/png',
      sizeBytes: 12,
      createdAt: 0
    }
    const raw = JSON.stringify({
      tracks: [{ id: 't' }],
      clips: [
        { id: 'c', kind: 'image', trackId: 't', mediaId: asset.id, mediaPath: '', durationMs: 1000 }
      ]
    })
    const template = entryOf(
      [
        ...promptToImageGen(),
        {
          nodeType: 'timeline',
          title: '轨道',
          dx: 0,
          dy: 0,
          ...sizeOf('timeline'),
          text: raw,
          config: ''
        }
      ],
      []
    )
    const oldApp = useAppStore.getState()
    const oldMedia = useMediaStore.getState()
    try {
      useAppStore.setState({
        currentProject: { id: 'local', name: '本地', createdAt: 1, updatedAt: 1, graphVersion: 0 }
      })
      for (const state of [
        { projectId: 'elsewhere', assets: [asset], loaded: true, loadFailed: false },
        { projectId: 'local', assets: [asset], loaded: true, loadFailed: true },
        { projectId: 'local', assets: [], loaded: true, loadFailed: false }
      ]) {
        useMediaStore.setState(state)
        expect(addNodeLibraryEntry(editor, template, false).error).toContain('素材')
        expect(editor.getCurrentPageShapes()).toHaveLength(0)
      }
      useMediaStore.setState({
        projectId: 'local',
        assets: [asset],
        loaded: true,
        loadFailed: false
      })
      const added = addNodeLibraryEntry(editor, template, false)
      expect(added.error).toBeUndefined()
      expect(added.nodeIds).toHaveLength(3)
      expect(editor.getShape<NodeCardShape>(added.nodeIds[2])!.props.text).toContain(asset.path)
      expect(template.nodes[2].text).toBe(raw)
    } finally {
      useAppStore.setState(oldApp)
      useMediaStore.setState(oldMedia)
    }
  })
})

describe('官方模板：与用户保存的节点流走同一插入及读回入口', () => {
  const definitions = listOfficialFlowTemplates()
  it('退役的导演台不能由内置模板或历史夹具重新插入', () => {
    expect(getNodeType('director')).toBeUndefined()
    expect(definitions.flatMap(entry => entry.nodes).some(node => node.nodeType === 'director')).toBe(false)
    expect(BUILTIN_TEMPLATES.flatMap(entry => entry.nodes).some(node => node.type === 'director')).toBe(false)
  })
  it('首批 11 个独立版本可发现，副本修改不会污染目录或下次插入', () => {
    expect(definitions).toHaveLength(11)
    expect(new Set(definitions.map(flow => flow.id)).size).toBe(11)
    expect(new Set(definitions.map(flow => flow.name)).size).toBe(11)
    expect(getOfficialFlowTemplate('personal-test')).toBeUndefined()
    for (const entry of definitions) {
      expect(entry.id).toMatch(/^official-[a-z0-9-]+-v1$/)
      expect(isOfficialFlowId(entry.id)).toBe(true)
      const copy = getOfficialFlowTemplate(entry.id)!
      copy.nodes[0]!.title = '独立副本'
      copy.edges[0]!.toIdx = -1
      expect(getOfficialFlowTemplate(entry.id)).toEqual(entry)
    }
  })

  it.each(definitions)('$name：没有跳过任何端口；所有节点与已存连接拓扑完整', (entry) => {
    const { payload, skippedEdges } = roundTrip(entry)
    expect(skippedEdges).toBe(0)
    expect(payload.nodes.map(n => [n.nodeType, n.title])).toEqual(entry.nodes.map(n => [n.nodeType, n.title]))
    const topology = (edges: TemplateEdge[]) => edges.map(e => [e.fromIdx, e.toIdx, e.fromPort, e.toPort].join(':')).sort()
    expect(topology(payload.edges)).toEqual(topology(entry.edges))
    expect(new Set(topology(payload.edges)).size).toBe(entry.edges.length)
    for (const [index, node] of entry.nodes.entries()) {
      const agentConfig = initialConfigString(getNodeType(node.nodeType)!, node.config ? JSON.parse(node.config) : undefined, [])
      expect(payload.nodes[index]!.config).toEqual(agentConfig)
      expect(templateNodeProps(node)).toMatchObject({ mediaId: '', mediaMime: '', mediaPath: '' })
    }
  })
})

describe('已发布节点流铺开', () => {
  it('复制固定内部节点、媒体与连接，并保留发布条目本身', () => {
    const [source, target] = promptToImageGen()
    const sourceSpec = getNodeType(source.nodeType)!
    const targetSpec = getNodeType(target.nodeType)!
    const manifest: CompositeManifest = {
      schemaVersion: 1,
      runtimeVersion: 2,
      capabilityId: 'expandable-flow',
      version: '1.0',
      name: '可铺开节点流',
      inputs: [],
      outputs: [{
        id: 'image', label: '图片', type: 'image', required: true, cardinality: 'one',
        source: { nodeId: 'image', portId: 'out-image' }
      }],
      graph: {
        nodes: [
          {
            id: 'prompt', nodeType: source.nodeType, contractVersion: sourceSpec.contractVersion,
            title: source.title, dx: 0, dy: 0, w: source.w, h: source.h, text: source.text,
            config: source.config, mediaRefs: [{ mediaId: 'fixed-image', mediaPath: 'ignored', mime: 'image/png' }]
          },
          {
            id: 'image', nodeType: target.nodeType, contractVersion: targetSpec.contractVersion,
            title: target.title, dx: 420, dy: 0, w: target.w, h: target.h, text: target.text, config: target.config
          }
        ],
        edges: [{ from: { nodeId: 'prompt', portId: 'out-json' }, to: { nodeId: 'image', portId: 'in-prompt' } }]
      },
      dependencies: [
        { kind: 'node', id: source.nodeType, contractVersion: sourceSpec.contractVersion },
        { kind: 'node', id: target.nodeType, contractVersion: targetSpec.contractVersion }
      ]
    }
    const editor = recordingEditor()
    const expanded = expandCompositeManifestToCanvas(
      editor,
      manifest,
      new Map(),
      false,
      undefined,
      new Map([['fixed-image', { mediaId: 'fixed-image', mediaPath: 'projects/current/fixed.png', mediaMime: 'image/png' }]])
    )
    expect(expanded).toMatchObject({ ok: true })
    if (!expanded.ok) return
    expect(expanded.nodeIds).toHaveLength(2)
    expect(editor.getShape<NodeCardShape>(expanded.nodeIds[0])!.props).toMatchObject({ mediaId: 'fixed-image', mediaMime: 'image/png' })
    expect(deriveGraph(editor).edges).toMatchObject([{ from: { portId: 'out-json' }, to: { portId: 'in-prompt' } }])
  })

  it('does not alter the canvas if the fixed contract cannot be restored', () => {
    const editor = recordingEditor()
    const result = expandCompositeManifestToCanvas(editor, {
      schemaVersion: 1, capabilityId: 'missing', version: '1.0', name: '失效流', inputs: [],
      outputs: [{ id: 'value', label: '值', type: 'text', required: true, cardinality: 'one', source: { nodeId: 'gone', portId: 'out' } }],
      graph: { nodes: [{ id: 'gone', nodeType: 'retired-node', contractVersion: 1, title: '失效', dx: 0, dy: 0, w: 200, h: 200 }], edges: [] }
    }, new Map(), false)
    expect(result).toMatchObject({ ok: false })
    expect(editor.getCurrentPageShapes()).toEqual([])
  })
})
