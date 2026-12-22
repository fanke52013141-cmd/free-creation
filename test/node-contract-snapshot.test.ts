// 节点契约快照测试（路线图 R2 / 契约规范 P0-P3）
// @vitest-environment jsdom
//
// 这是 R2 的核心门禁：把每个已注册节点的端口契约固化为快照。任何端口 ID、类型、
// 必填性、数量或 Schema 的破坏性变化都必须在这里被捕获——这正是 R2 的完成标准
// 「破坏端口 ID 而不提升契约版本时测试失败」。
import { describe, it, expect, beforeAll } from 'vitest'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { allNodeTypes, getNodePorts, getNodeType } from '@renderer/nodes/registry'
import type { NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { ACTIVE_NODE_TYPE_IDS, type NodeTypeId, type PortDecl } from '@shared/types'

beforeAll(() => {
  registerAllNodeTypes()
})

/** 把端口契约投影成可快照、可断言的纯数据结构（剥离 Body 等非契约字段）。 */
function snapshotPorts(ports: PortDecl[]): Array<Record<string, unknown>> {
  return ports
    .map((p) => ({
      id: p.id,
      dir: p.dir,
      type: p.type,
      required: p.required,
      cardinality: p.cardinality,
      ...(p.schema ? { schema: `${p.schema.id}@${p.schema.version}` } : {})
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

describe('全部标准节点都已注册', () => {
  const expected: readonly NodeTypeId[] = ACTIVE_NODE_TYPE_IDS.filter(
    (type) => type !== 'vocal-separate'
  )

  it.each(expected)('节点 %s 可通过 allNodeTypes 暴露（可创建）', (type) => {
    expect(allNodeTypes().some((s) => s.type === type)).toBe(true)
  })

  it('script 节点仍保留兼容但不可新建（creatable=false）', () => {
    const spec = getNodeType('script')
    expect(spec).toBeDefined()
    expect(spec?.creatable).toBe(false)
    expect(allNodeTypes().some((s) => s.type === 'script')).toBe(false)
  })

  it('人声分离保留给视频操作流程，但不再从声音创作入口单独新建', () => {
    const spec = getNodeType('vocal-separate')
    expect(spec).toBeDefined()
    expect(spec?.creatable).toBe(false)
    expect(allNodeTypes().some((item) => item.type === 'vocal-separate')).toBe(false)
  })

  it('退役的 group / compose 节点不在注册表中', () => {
    expect(getNodeType('group')).toBeUndefined()
    expect(getNodeType('compose')).toBeUndefined()
  })
})

describe('端口契约快照 · 每个端口 ID 稳定且符合命名规范', () => {
  beforeAll(() => registerAllNodeTypes())

  const types = [...ACTIVE_NODE_TYPE_IDS, 'script'] as NodeTypeId[]

  it.each(types)('节点 %s 的端口 ID 命名合规', (type) => {
    const spec = getNodeType(type)
    expect(spec).toBeDefined()
    for (const port of [...spec!.ports.in, ...spec!.ports.out]) {
      expect(port.id).toMatch(new RegExp(`^${port.dir}-[a-z0-9]+(-[a-z0-9]+)*$`))
    }
  })

  it.each(types)('节点 %s 无重复端口 ID', (type) => {
    const spec = getNodeType(type)
    const ids = [...spec!.ports.in, ...spec!.ports.out].map((p) => p.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it.each(types)('节点 %s 的契约版本为正整数', (type) => {
    const spec = getNodeType(type)
    expect(spec!.contractVersion).toBeGreaterThanOrEqual(1)
    expect(Number.isInteger(spec!.contractVersion)).toBe(true)
  })

  it.each(types)('节点 %s 每个 JSON 端口都声明了已注册 Schema', (type) => {
    const spec = getNodeType(type)
    for (const port of [...spec!.ports.in, ...spec!.ports.out]) {
      if (port.type === 'json' || port.type === 'camera') {
        expect(port.schema, `${port.id} 缺少 schema`).toBeDefined()
      } else {
        expect(port.schema, `${port.id} 非 JSON/camera 端口不应有 schema`).toBeUndefined()
      }
    }
  })
})

describe('关键端口契约快照（防回归）', () => {
  beforeAll(() => registerAllNodeTypes())

  it('文本节点：in-text(many) → out-text', () => {
    const spec = getNodeType('text')!
    expect(snapshotPorts(spec.ports.in)).toEqual([
      { id: 'in-text', dir: 'in', type: 'text', required: false, cardinality: 'many' }
    ])
    expect(snapshotPorts(spec.ports.out)).toEqual([
      { id: 'out-text', dir: 'out', type: 'text', required: true, cardinality: 'one' }
    ])
  })

  it('网址节点：固定配置 → website.link@1 JSON 输出，并提供右侧设置', () => {
    const spec = getNodeType('website')!
    expect(spec.contractVersion).toBe(1)
    expect(spec.ports.in).toEqual([])
    expect(snapshotPorts(spec.ports.out)).toEqual([
      {
        id: 'out-website',
        dir: 'out',
        type: 'json',
        required: true,
        cardinality: 'one',
        schema: 'website.link@1'
      }
    ])
    expect(spec.outputSource).toBe('document')
    expect(spec.SettingsPanel).toBeTypeOf('function')
  })

  it('生图节点：in-images(many) + in-text(many) → out-image', () => {
    const spec = getNodeType('image-gen')!
    const ins = snapshotPorts(spec.ports.in)
    expect(ins.find((p) => p.id === 'in-images')).toEqual({
      id: 'in-images',
      dir: 'in',
      type: 'image',
      required: false,
      cardinality: 'many'
    })
    expect(ins.find((p) => p.id === 'in-text')?.cardinality).toBe('many')
    expect(snapshotPorts(spec.ports.out)[0].type).toBe('image')
  })

  it('图片裁剪节点：必填原图 → 新的裁剪图', () => {
    const spec = getNodeType('image-crop')!
    expect(snapshotPorts(spec.ports.in)).toEqual([
      { id: 'in-image', dir: 'in', type: 'image', required: true, cardinality: 'one' }
    ])
    expect(snapshotPorts(spec.ports.out)).toEqual([
      { id: 'out-image', dir: 'out', type: 'image', required: true, cardinality: 'one' }
    ])
    expect(spec.SettingsPanel).toBeTypeOf('function')
  })

  it('图片拆分节点：原图 → 当前图片 + 可批处理图片集合', () => {
    const spec = getNodeType('image-split')!
    expect(snapshotPorts(spec.ports.in)).toEqual([
      { id: 'in-image', dir: 'in', type: 'image', required: true, cardinality: 'one' }
    ])
    expect(snapshotPorts(spec.ports.out)).toEqual([
      { id: 'out-image', dir: 'out', type: 'image', required: true, cardinality: 'one' },
      {
        id: 'out-images',
        dir: 'out',
        type: 'json',
        required: true,
        cardinality: 'one',
        schema: 'list.items@1'
      }
    ])
    expect(spec.SettingsPanel).toBeTypeOf('function')
  })

  it('图片修改节点：原图 + 修改说明 → 新图片', () => {
    const spec = getNodeType('image-edit')!
    expect(snapshotPorts(spec.ports.in)).toEqual([
      { id: 'in-image', dir: 'in', type: 'image', required: true, cardinality: 'one' },
      { id: 'in-text', dir: 'in', type: 'text', required: false, cardinality: 'many' }
    ])
    expect(snapshotPorts(spec.ports.out)).toEqual([
      { id: 'out-image', dir: 'out', type: 'image', required: true, cardinality: 'one' }
    ])
    expect(spec.SettingsPanel).toBeTypeOf('function')
  })

  it('视频取帧与历史提音节点只接受真实视频，分别输出图片和音频', () => {
    const expected = [
      ['video-frame', 'out-image', 'image'],
      ['video-audio', 'out-audio', 'audio']
    ] as const
    for (const [type, outputId, outputType] of expected) {
      const spec = getNodeType(type)!
      expect(snapshotPorts(spec.ports.in)).toEqual([
        { id: 'in-video', dir: 'in', type: 'video', required: true, cardinality: 'one' }
      ])
      expect(snapshotPorts(spec.ports.out)).toContainEqual({
        id: outputId,
        dir: 'out',
        type: outputType,
        required: true,
        cardinality: 'one'
      })
      expect(spec.SettingsPanel).toBeTypeOf('function')
    }
  })

  it('音视频截取 v6 只允许同组音频/视频二选一，输出可选媒体及有序片段列表', () => {
    const spec = getNodeType('video-clip')!
    expect(spec.contractVersion).toBe(6)
    expect(snapshotPorts(spec.ports.in)).toEqual([
      { id: 'in-audio', dir: 'in', type: 'audio', required: false, cardinality: 'one' },
      { id: 'in-video', dir: 'in', type: 'video', required: false, cardinality: 'one' }
    ])
    for (const port of spec.ports.in) expect(port.exclusiveGroup).toBe('source-media')
    expect(snapshotPorts(spec.ports.out)).toEqual([
      { id: 'out-audio', dir: 'out', type: 'audio', required: false, cardinality: 'one' },
      { id: 'out-items', dir: 'out', type: 'json', required: false, cardinality: 'one', schema: 'list.items@1' },
      { id: 'out-video', dir: 'out', type: 'video', required: false, cardinality: 'one' }
    ])
    expect(spec.SettingsPanel).toBeTypeOf('function')
    // 截音频不能再从面板新建，但历史节点仍完整注册
    expect(getNodeType('video-audio')?.creatable).toBe(false)
    expect(allNodeTypes().some((item) => item.type === 'video-audio')).toBe(false)
  })

  it('JSON 节点端口带 storyboard-independent 的 json.any Schema', () => {
    const spec = getNodeType('json')!
    const jsonOut = spec.ports.out.find((p) => p.id === 'out-json')!
    expect(jsonOut.schema).toEqual({ id: 'json.any', version: 1 })
  })

  it('结构数据节点：上下文/文本 → 实例所选 Schema 的 JSON 输出', () => {
    const spec = getNodeType('structured')!
    expect(spec.contractVersion).toBe(1)
    expect(spec.ports.in.find((port) => port.id === 'in-context')?.schema).toEqual({
      id: 'json.any',
      version: 1
    })
    expect(spec.ports.out.find((port) => port.id === 'out-json')?.schema).toEqual({
      id: 'json.any',
      version: 1
    })
    const shape = {
      id: 'shape:structured' as never,
      type: 'node-card',
      x: 0,
      y: 0,
      rotation: 0,
      index: 'a1' as never,
      isLocked: false,
      props: {
        w: 340,
        h: 260,
        nodeType: 'structured',
        title: '角色设定',
        config: JSON.stringify({ schema: { id: 'character.profile', version: 1 } }),
        text: '',
        mediaId: '',
        mediaPath: '',
        mediaMime: '',
        exec: 'idle'
      },
      meta: {}
    } as NodeCardShape
    expect(getNodePorts(spec, shape).out[0]?.schema).toEqual({
      id: 'character.profile',
      version: 1
    })
  })

  it('分镜数据与逐镜任务列表有独立、不可互换的 JSON 端口', () => {
    const spec = getNodeType('storyboard')!
    expect(spec.ports.in.find((p) => p.id === 'in-json')?.schema).toEqual({ id: 'storyboard.shots', version: 1 })
    expect(snapshotPorts(spec.ports.out)).toEqual([
      { id: 'out-items', dir: 'out', type: 'json', required: false, cardinality: 'one', schema: 'list.items@1' },
      { id: 'out-json', dir: 'out', type: 'json', required: true, cardinality: 'one', schema: 'storyboard.shots@1' },
      { id: 'out-text', dir: 'out', type: 'text', required: false, cardinality: 'one' }
    ])
  })

  it('生图节点只保留一个 many 图片输入，按连线顺序接收有序参考图', () => {
    const spec = getNodeType('image-gen')!
    expect(spec.contractVersion).toBe(3)
    const imageInputs = spec.ports.in.filter((port) => port.type === 'image')
    expect(imageInputs).toHaveLength(1)
    expect(imageInputs[0]).toMatchObject({
      id: 'in-images',
      type: 'image',
      cardinality: 'many'
    })
  })

  it('语音克隆节点：参考语音(one) → 音色档案', () => {
    const spec = getNodeType('tts')!
    expect(spec.contractVersion).toBe(4)
    expect(snapshotPorts(spec.ports.in)).toEqual([
      { id: 'in-audio', dir: 'in', type: 'audio', required: false, cardinality: 'one' }
    ])
    expect(snapshotPorts(spec.ports.out)).toEqual([
      {
        id: 'out-json',
        dir: 'out',
        type: 'json',
        required: true,
        cardinality: 'one',
        schema: 'voice.profile@1'
      }
    ])
  })

  it('音色设计节点：音色描述 → 试听音频 + 音色档案', () => {
    const spec = getNodeType('voice-design')!
    expect(spec.contractVersion).toBe(1)
    expect(snapshotPorts(spec.ports.in)).toEqual([
      { id: 'in-text', dir: 'in', type: 'text', required: false, cardinality: 'many' }
    ])
    expect(snapshotPorts(spec.ports.out)).toEqual([
      { id: 'out-audio', dir: 'out', type: 'audio', required: true, cardinality: 'one' },
      {
        id: 'out-json',
        dir: 'out',
        type: 'json',
        required: true,
        cardinality: 'one',
        schema: 'voice.profile@1'
      }
    ])
  })

  it('配音节点端口随供应商变化：MiniMax 音色档案 / 火山参考音频与字幕', () => {
    const spec = getNodeType('speech')!
    expect(spec.contractVersion).toBe(4)

    const shapeFor = (backend: string): NodeCardShape =>
      ({
        id: 'shape:speech' as never,
        type: 'node-card',
        x: 0,
        y: 0,
        rotation: 0,
        index: 'a1' as never,
        isLocked: false,
        props: {
          w: 340,
          h: 260,
          nodeType: 'speech',
          title: '配音',
          config: JSON.stringify({ backend }),
          text: '',
          mediaId: '',
          mediaPath: '',
          mediaMime: '',
          exec: 'idle'
        },
        meta: {}
      }) as NodeCardShape

    // MiniMax（默认）：朗读文本 + 音色档案 → 音频
    expect(
      getNodePorts(spec, shapeFor('minimax'))
        .in.map((p) => p.id)
        .sort()
    ).toEqual(['in-text', 'in-voice'])
    expect(getNodePorts(spec, shapeFor('minimax')).out.map((p) => p.id)).toEqual(['out-audio'])

    // 火山 1.0：参考音频输入与字幕输出；speaker 在节点参数中填写。
    expect(
      getNodePorts(spec, shapeFor('volc'))
        .in.map((p) => p.id)
        .sort()
    ).toEqual(['in-audio', 'in-text'])
    expect(
      getNodePorts(spec, shapeFor('volc'))
        .out.map((p) => p.id)
        .sort()
    ).toEqual(['out-audio', 'out-subtitle'])

    // IndexTTS 2.5（本地引擎，2026-11-20 规范审查补登记）：参考音频克隆 → 音频。
    expect(
      getNodePorts(spec, shapeFor('indextts'))
        .in.map((p) => p.id)
        .sort()
    ).toEqual(['in-audio', 'in-text'])
    expect(getNodePorts(spec, shapeFor('indextts')).out.map((p) => p.id)).toEqual(['out-audio'])
  })

  it('图片/音频资产都是纯源节点，配音与语音克隆各有独立契约', () => {
    expect(getNodeType('image')!.contractVersion).toBe(3)
    expect(snapshotPorts(getNodeType('image')!.ports.in)).toEqual([])
    expect(getNodeType('audio')!.contractVersion).toBe(3)
    expect(snapshotPorts(getNodeType('audio')!.ports.in)).toEqual([])
    expect(snapshotPorts(getNodeType('audio')!.ports.out)).toEqual([
      { id: 'out-audio', dir: 'out', type: 'audio', required: true, cardinality: 'one' }
    ])
    expect(getNodeType('speech')!.contractVersion).toBe(4)
    expect(snapshotPorts(getNodeType('tts')!.ports.in)).toEqual([
      { id: 'in-audio', dir: 'in', type: 'audio', required: false, cardinality: 'one' }
    ])
  })

  it('对话节点优先输出 TXT 并兼容 Markdown', () => {
    const spec = getNodeType('chat')!
    expect(spec.ports.out[1].type).toBe('markdown')
    expect(spec.ports.out[0].id).toBe('out-text')
    expect(spec.ports.out[0].type).toBe('text')
  })

  it('代码节点以默认 out-output 作为静态契约，实例可解析为命名输出端口', () => {
    const spec = getNodeType('code')!
    expect(spec.contractVersion).toBe(3)
    expect(snapshotPorts(spec.ports.out)).toEqual([
      { id: 'out-output', dir: 'out', type: 'any', required: true, cardinality: 'one' }
    ])
  })

  it('处理节点使用 any 类型端口（仅通用处理类允许）', () => {
    const spec = getNodeType('processor')!
    expect(spec.ports.in[0].type).toBe('any')
    expect(spec.ports.out[0].type).toBe('any')
  })

  it('AI 处理节点：in-text(many) + in-json(one) → out-text/out-markdown/out-json(均可选)', () => {
    const spec = getNodeType('ai-process')!
    // 输入
    const inText = spec.ports.in.find((p) => p.id === 'in-text')!
    expect(inText.type).toBe('text')
    expect(inText.cardinality).toBe('many')
    const inJson = spec.ports.in.find((p) => p.id === 'in-json')!
    expect(inJson.type).toBe('json')
    expect(inJson.schema).toEqual({ id: 'json.any', version: 1 })
    // 输出：三个互斥输出均非必填
    for (const port of spec.ports.out) {
      expect(port.required).toBe(false)
    }
    const ids = spec.ports.out.map((p) => p.id).sort()
    expect(ids).toEqual(['out-json', 'out-markdown', 'out-text'])
  })

  it('迭代节点：in-list(list.items@1) → out-item(iteration 临时项) + out-items(list.items@1)', () => {
    const spec = getNodeType('iterate')!
    const inList = spec.ports.in.find((p) => p.id === 'in-list')!
    expect(inList.type).toBe('json')
    expect(inList.schema).toEqual({ id: 'list.items', version: 1 })
    // 与 NODE_COMPLIANCE_MATRIX 的「必填」一致：没接列表时运行按钮要置灰并说明缺什么。
    expect(inList.required).toBe(true)
    const outItems = spec.ports.out.find((p) => p.id === 'out-items')!
    expect(outItems.type).toBe('json')
    expect(outItems.schema).toEqual({ id: 'list.items', version: 1 })
    const outItem = spec.ports.out.find((p) => p.id === 'out-item')!
    expect(outItem.type).toBe('iteration')
    expect(outItem.schema).toBeUndefined()
    expect(outItem.required).toBe(false)
  })



  it('视频节点只保留一个 image many 输入，避免并列的同色图片端口', () => {
    const spec = getNodeType('video')!
    const imageInputs = spec.ports.in.filter((port) => port.type === 'image')
    expect(spec.contractVersion).toBe(7)
    expect(imageInputs).toHaveLength(1)
    expect(imageInputs[0]).toMatchObject({ id: 'in-images', cardinality: 'many' })
  })

  it('视频资产节点可直接新建，用于上传本地视频素材', () => {
    const spec = getNodeType('video-asset')!
    expect(spec.creatable).not.toBe(false)
    expect(spec.ports.in).toEqual([])
    expect(snapshotPorts(spec.ports.out)).toEqual([
      { id: 'out-video', dir: 'out', type: 'video', required: true, cardinality: 'one' }
    ])
    expect(allNodeTypes().some((item) => item.type === 'video-asset')).toBe(true)
  })

  it('同类端口只允许分镜文档/逐镜输出，以及轨道字幕/有序片段这两对明确协议', () => {
    for (const spec of allNodeTypes()) {
      const inputTypes = spec.ports.in.map((port) =>
        spec.type === 'timeline' && port.id === 'in-items' && port.type === 'json' &&
        port.schema?.id === 'list.items' && port.schema.version === 1 ? 'ordered-timeline-clips' : port.type
      )
      const outputTypes = spec.ports.out.map((port) =>
        spec.type === 'storyboard' && port.id === 'out-items' && port.type === 'json' &&
        port.schema?.id === 'list.items' && port.schema.version === 1
          ? 'storyboard-shot-tasks'
          : port.type
      )
      expect(new Set(inputTypes).size, `${spec.type} 存在重复输入类型`).toBe(inputTypes.length)
      expect(new Set(outputTypes).size, `${spec.type} 存在重复输出类型`).toBe(outputTypes.length)
    }
  })
})
