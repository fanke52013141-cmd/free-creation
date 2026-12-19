// NF-5.1 显式输入定义的 GUI 接线门禁 + 编辑页「转为外部输入」闭环（2026-11-30 用户裁决）。
// 纯函数部分验证行为；源码级门禁防止 GUI 悄悄回到「自动推导、不可挑选」。
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CanvasEdge, CanvasNode, PortDecl } from '../src/shared/types'
import { compositeInputSchema, type CompositeManifest } from '../src/shared/composite/manifest'
import {
  analyzeCompositeInputCandidates,
  exposablePortsForGraph,
  inputDraftForPeeledSource,
  inputPlanGraphFromCanvas,
  remapInputPlanGraph,
  toCompositeInput,
  uniquePublicPortId,
  toPublicPortId
} from '../src/shared/composite/input-plan'
import { planSaveInputs } from '../src/renderer/src/composite/save-inputs'
import { buildCompositeManifestFromEditor } from '../src/renderer/src/composite/editor-manifest'
import { validateCompositeManifest } from '../src/shared/composite/validate'

const read = (path: string): string => readFileSync(resolve(process.cwd(), path), 'utf8')

// ---- fixtures（与 composite-input-plan.test.ts 同形） ----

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

function image(id: string, title = id): CanvasNode {
  return node(id, 'image', {
    title,
    ports: [port('out-image', 'out', 'image', { name: '图片' })],
    content: { kind: 'media', mediaId: `m-${id}` },
    params: { mediaPath: `media/m-${id}.png`, mediaMime: 'image/png' }
  })
}

function gen(id: string, title = id): CanvasNode {
  return node(id, 'image-gen', {
    title,
    ports: [
      port('in-images', 'in', 'image', { name: '参考图', cardinality: 'many' }),
      port('in-prompt', 'in', 'json', { name: '提示词包', schema: { id: 'prompt.bundle', version: 1 } }),
      port('out-image', 'out', 'image', { name: '生成图' })
    ],
    content: { kind: 'text', text: '生成这个人物的三视图' }
  })
}

function baseManifest(): CompositeManifest {
  return {
    schemaVersion: 1,
    runtimeVersion: 2,
    capabilityId: 'peel-demo',
    version: '1.0',
    name: '剥离演示',
    inputs: [],
    outputs: [
      {
        id: 'gen-out-image',
        label: '生成图',
        type: 'image',
        required: true,
        cardinality: 'one',
        source: { nodeId: 'n-gen', portId: 'out-image' }
      }
    ],
    graph: {
      nodes: [
        {
          id: 'n-gen',
          nodeType: 'image-gen',
          contractVersion: 3,
          title: '生图',
          dx: 0,
          dy: 0,
          w: 340,
          h: 260,
          ports: [
            port('in-images', 'in', 'image', { cardinality: 'many' }),
            port('in-prompt', 'in', 'text'),
            port('out-image', 'out', 'image')
          ]
        }
      ],
      edges: []
    },
    dependencies: [{ kind: 'node', id: 'image-gen', contractVersion: 3 }]
  }
}

describe('编辑页「转为外部输入」闭环（常量在流内，变量在流外）', () => {
  it('remapInputPlanGraph 把形状 ID 换成内部稳定 ID，连线两端同步', () => {
    const plan = inputPlanGraphFromCanvas({
      nodes: [image('shape:a'), gen('shape:b')],
      edges: [
        {
          id: 'e1',
          from: { nodeId: 'shape:a', portId: 'out-image' },
          to: { nodeId: 'shape:b', portId: 'in-images' }
        }
      ],
      selectedNodeIds: ['shape:a', 'shape:b']
    })
    const remapped = remapInputPlanGraph(plan, (id) => (id === 'shape:a' ? 'n-a' : 'n-b'))
    expect(remapped.nodes.map((item) => item.id)).toEqual(['n-a', 'n-b'])
    expect(remapped.edges).toEqual([
      { from: { nodeId: 'n-a', portId: 'out-image' }, to: { nodeId: 'n-b', portId: 'in-images' }, sequence: 0 }
    ])
  })

  it('toCompositeInput 去掉过程字段后能过 strict schema；编辑器用它替换被删的源卡', () => {
    const plan = inputPlanGraphFromCanvas({
      nodes: [image('shape:a', '人物'), gen('shape:b')],
      edges: [
        {
          id: 'e1',
          from: { nodeId: 'shape:a', portId: 'out-image' },
          to: { nodeId: 'shape:b', portId: 'in-images' }
        }
      ],
      selectedNodeIds: ['shape:a', 'shape:b']
    })
    const remapped = remapInputPlanGraph(plan, (id) => (id === 'shape:a' ? 'n-a' : 'n-gen'))
    const candidate = analyzeCompositeInputCandidates(remapped).peelableSources[0]
    expect(candidate?.nodeId).toBe('n-a')
    const draft = inputDraftForPeeledSource(candidate!, [])
    expect(draft).not.toBeNull()
    const input = toCompositeInput(draft!)
    expect('draftKey' in input).toBe(false)
    expect(compositeInputSchema.safeParse(input).success).toBe(true)
    expect(input.targets).toEqual([{ nodeId: 'n-gen', portId: 'in-images' }])

    // 编辑器：源卡已删，只剩生图节点；显式输入接管 in-images，发布校验通过。
    const result = buildCompositeManifestFromEditor({
      manifest: baseManifest(),
      nodes: [gen('shape:b')],
      edges: [],
      internalIdByShapeId: new Map([['shape:b', 'n-gen']]),
      nextInternalId: () => 'n-unused',
      explicitInputs: [input]
    })
    expect(result.issues).toEqual([])
    expect(result.notes).toEqual([])
    expect(result.manifest.inputs).toEqual([input])
    expect(validateCompositeManifest(result.manifest, { publication: true })).toEqual({ ok: true, issues: [] })
  })

  it('exposablePortsForGraph 列出未公开的可选端口；公开后不再重复列出', () => {
    const plan = inputPlanGraphFromCanvas({
      nodes: [gen('shape:b')],
      edges: [],
      selectedNodeIds: ['shape:b']
    })
    const candidates = exposablePortsForGraph(plan, [])
    expect(candidates.map((item) => item.key)).toEqual(['shape:b:in-images', 'shape:b:in-prompt'])
    const exposed = candidates.find((item) => item.portId === 'in-prompt')!
    const input = {
      id: uniquePublicPortId(toPublicPortId(`${exposed.nodeTitle}-${exposed.portName}`), new Set()),
      label: exposed.defaultLabel,
      type: exposed.type,
      required: exposed.required,
      cardinality: exposed.cardinality,
      targets: [{ nodeId: exposed.nodeId, portId: exposed.portId }]
    }
    expect(exposablePortsForGraph(plan, [input]).map((item) => item.key)).toEqual([
      'shape:b:in-images'
    ])
  })
})

describe('保存设置保留发布接口身份', () => {
  it('保留原输入 ID，显式关闭时只去掉选中的目标', () => {
    const graph = inputPlanGraphFromCanvas({
      nodes: [gen('n-a'), gen('n-b')],
      edges: [],
      selectedNodeIds: ['n-a', 'n-b']
    })
    const existing = [{
      id: 'reference',
      label: '旧参考图',
      type: 'image' as const,
      required: true,
      cardinality: 'many' as const,
      targets: ['n-a', 'n-b'].map((nodeId) => ({ nodeId, portId: 'in-images' }))
    }]
    const result = planSaveInputs(graph, {
      internalPortKeys: ['n-a:in-images'],
      exposedPortKeys: ['n-b:in-images'],
      overrides: { 'existing:reference': { label: '参考图' } }
    }, existing)
    expect(result.inputs).toEqual([{
      ...existing[0],
      label: '参考图',
      targets: [{ nodeId: 'n-b', portId: 'in-images' }]
    }])
    expect(existing[0].targets).toHaveLength(2)
  })
})

describe('GUI 接线门禁（NF-5.1：显式确认，不再是自动推导黑盒）', () => {
  const saveDialog = read('src/renderer/src/canvas/WorkflowSaveDialog.tsx')
  const editor = read('src/renderer/src/composite/CompositeCanvasEditor.tsx')
  const impact = read('src/renderer/src/composite/CompositePublishImpact.tsx')
  const boundary = read('src/shared/composite/boundary.ts')
  const validate = read('src/shared/composite/validate.ts')
  const settings = read('src/renderer/src/composite/CompositeSaveSettings.tsx')
  const saveCss = read('src/renderer/src/canvas/workflow-save-inputs.css')
  const inputsDialog = read('src/renderer/src/canvas/WorkflowInputsDialog.tsx')
  const portField = read('src/renderer/src/canvas/PortInputField.tsx')

  it('首次封装在同一操作里校验、保存草稿并发布', () => {
    expect(saveDialog).toContain('<CompositeSaveSettings')
    expect(saveDialog).toContain('onClick={() => void saveComposite()}')
    const submit = read('src/renderer/src/composite/first-save.ts')
    expect(saveDialog).toContain('await commitFirstComposite(window.api.composite, edited')
    expect(submit.indexOf('await api.validate')).toBeLessThan(submit.indexOf('await api.draftSave'))
    expect(submit.indexOf('await api.draftSave')).toBeLessThan(submit.indexOf('await api.publish'))
    expect(saveDialog).not.toContain('保存并去编辑接口')
    for (const label of ['输入', '输出', '其他']) expect(settings).toContain(`<h3>${label}</h3>`)
    expect(settings).not.toContain('<details')
    expect(saveDialog).toContain('<h3>版本与标识</h3>')
    expect(settings).toContain('type="radio"')
    expect(settings).not.toContain('添加公开输入')
    expect(saveCss).toContain('.wf-save-columns')
  })

  it('已有节点流在保存配置中选择来源和策略，落盘后才从编辑器移除源卡', () => {
    expect(editor).toContain('data-testid="nf-save-open"')
    expect(editor).toContain('ariaLabel="保存节点流"')
    expect(editor).toContain('explicitInputs: inputs')
    expect(editor.indexOf('if (!saved.ok)')).toBeLessThan(editor.indexOf('editor.deleteShapes(built.peeledShapes)'))
    expect(settings).toContain('aria-label="默认值"')
  })

  it('同页说明版本影响，输入和产出摘要优先展示', () => {
    expect(impact).toContain('已有实例继续使用各自的版本')
    expect(impact).toContain('新增必填项')
    expect(editor.indexOf('<CompositeSaveSettings')).toBeLessThan(editor.indexOf('<CompositePublishImpact'))
    expect(editor).not.toContain('confirmPublish')
  })

  it('推导层不再特判文本源节点；校验层拦住单值口同时被内部线与公开输入占用', () => {
    expect(boundary).not.toContain("node.nodeType === 'text'")
    expect(boundary).not.toContain('defaultValue: node.text')
    expect(validate).toContain('已有内部连线，不能同时绑定公开输入')
  })

  it('保存弹窗正文复用公共隐藏滚动条样式', () => {
    expect(saveDialog).toContain('bodyClassName="scrollbar-hidden"')
    expect(editor).toContain('bodyClassName="scrollbar-hidden"')
  })

  it('补充运行输入弹窗：无顶部提示句、无底部红字；原生文件控件换成按钮外观', () => {
    expect(inputsDialog).not.toContain('workflow-inputs-hint')
    expect(inputsDialog).not.toContain('还需填写')
    expect(inputsDialog).toContain('还有 ${missingRequired.length} 项必填未填写')
    expect(portField).toContain('className="workflow-input-file-native"')
    expect(portField).toContain('workflow-input-file-btn')
  })
})
