// 旧快照迁移与默认值测试（路线图 R2 / 契约规范 §9 P6）
//
// 覆盖两类回归保护：
// 1. needsNodeSizeMigration 历史尺寸识别——旧项目打开时节点尺寸自动规范化的依据；
// 2. 各节点 defaultSize 不被悄悄改动（统一 340×300 规范的稳定性）。
// 这些是「旧项目可以打开、保存并再次打开」这条完成标准的纯函数保障。
import { describe, it, expect, beforeAll } from 'vitest'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { needsNodeSizeMigration, getNodeType, allNodeTypes } from '@renderer/nodes/registry'
import { NODE_UI, TIMELINE_UI } from '@renderer/canvas/node-ui-tokens'
import type { NodeTypeId } from '@shared/types'

beforeAll(() => {
  registerAllNodeTypes()
})

describe('needsNodeSizeMigration · 历史尺寸真值表', () => {
  // 历史上发布过的默认尺寸（误把画布坐标当缩略图、规范化前、统一前）
  const legacyCases: Array<[string, number, number]> = [
    // 误把画布坐标当缩略图（超大）
    ['text', 520, 300],
    ['image', 2880, 480],
    ['image-gen', 340, 240],
    ['video', 2880, 480],
    ['audio', 2520, 240],
    ['chat', 2520, 340],
    ['script', 3240, 640],
    ['processor', 2520, 260],
    ['json', 2520, 400],
    ['code', 2880, 440],
    ['storyboard', 3420, 640],
    // 规范化前宽度不一致
    ['text', 320, 190],
    ['image', 320, 240],
    ['video', 320, 240],
    ['audio', 320, 180],
    ['chat', 320, 210],
    ['script', 400, 320],
    ['processor', 360, 210],
    ['code', 360, 260],
    ['storyboard', 420, 320],
    // 统一 340×260 规范之前
    ['text', 340, 200],
    ['image', 340, 240],
    ['video', 340, 240],
    ['audio', 340, 190],
    ['chat', 340, 220],
    ['script', 340, 300],
    ['processor', 340, 210],
    ['json', 340, 230],
    ['code', 340, 260],
    ['storyboard', 340, 300]
  ]

  it.each(legacyCases)('历史默认尺寸 %s %dx%d 应触发迁移', (type, w, h) => {
    expect(needsNodeSizeMigration(type, w, h)).toBe(type !== 'storyboard')
  })

  it('用户手动调整的尺寸不触发迁移', () => {
    expect(needsNodeSizeMigration('text', 500, 400)).toBe(false)
    expect(needsNodeSizeMigration('image', 250, 200)).toBe(false)
    expect(needsNodeSizeMigration('json', 400, 300)).toBe(false)
  })

  it('明显异常的尺寸兜底迁移（宽>900 或 高>1300）', () => {
    expect(needsNodeSizeMigration('text', 1200, 260)).toBe(true)
    expect(needsNodeSizeMigration('text', 340, 1400)).toBe(true)
  })

  it('fitHeight 内容自适应拉高过的尺寸是合法状态，不触发迁移', () => {
    // 节点高度自适应上限为 MAX_AUTO_NODE_HEIGHT(1200)：拆分 9/16 格等大内容
    // 会把节点拉高到此范围内。重开项目时不得把这些高度误重置回 260。
    expect(needsNodeSizeMigration('text', 340, 800)).toBe(false)
    expect(needsNodeSizeMigration('image-split', 340, 1200)).toBe(false)
  })
})

describe('节点默认尺寸稳定性（统一 340×300 规范，2026-11-20 标题校准）', () => {
  it('standard 节点的 defaultSize 保持 340×300（NODE_UI.height.default）', () => {
    for (const spec of allNodeTypes()) {
      // sizePolicy 为 content/free 的节点在各自令牌里声明尺寸（分镜板 / 时间线），
      // 统一规范只约束 standard 节点。
      if ((spec.sizePolicy ?? 'standard') !== 'standard') continue
      expect(spec.defaultSize, `${spec.type} 默认尺寸异常`).toEqual({
        w: NODE_UI.width,
        h: NODE_UI.height.default
      })
    }
  })

  it('content/free 节点声明自己的默认尺寸，且不被旧尺寸迁移重置', () => {
    const policyNodes = allNodeTypes().filter(
      (spec) => (spec.sizePolicy ?? 'standard') !== 'standard'
    )
    expect(policyNodes.length, '应至少有一个非 standard 尺寸节点').toBeGreaterThan(0)
    for (const spec of policyNodes) {
      expect(spec.defaultSize.w, `${spec.type} 默认宽`).toBeGreaterThan(0)
      expect(spec.defaultSize.h, `${spec.type} 默认高`).toBeGreaterThan(0)
      expect(
        needsNodeSizeMigration(spec.type, spec.defaultSize.w, spec.defaultSize.h),
        `${spec.type} 默认尺寸不应被判为历史异常`
      ).toBe(false)
      expect(needsNodeSizeMigration(spec.type, 5000, 10000), `${spec.type} 允许任意宽高`).toBe(
        false
      )
    }
    const timeline = getNodeType('timeline')
    expect(timeline?.sizePolicy).toBe('free')
    expect(timeline?.defaultSize).toEqual({ w: TIMELINE_UI.width, h: TIMELINE_UI.height })
  })

  it('script（兼容节点）也保持统一默认尺寸', () => {
    const spec = getNodeType('script')
    expect(spec?.defaultSize).toEqual({ w: NODE_UI.width, h: NODE_UI.height.default })
  })
})

describe('契约版本稳定性（防破坏性变化漏升版本）', () => {
  const types: NodeTypeId[] = [
    'text',
    'image',
    'image-crop',
    'image-split',
    'image-gen',
    'image-edit',
    'video',
    'video-asset',
    'video-frame',
    'video-clip',
    'video-audio',
    'vocal-separate',
    'audio',
    'file',
    'speech',
    'tts',
    'voice-design',
    'chat',
    'processor',
    'json',
    'structured',
    'code',
    'storyboard',
    'script',
    'ai-process',
    'iterate'
  ]

  it('退役导演台不再注册，即便通过类型 ID 直查', () => {
    expect(getNodeType('director')).toBeUndefined()
  })

  it.each(types)('节点 %s 的契约版本与已发布契约一致', (type) => {
    const spec = getNodeType(type)
    const v7Types: NodeTypeId[] = ['video']
    // v6：视频/音频源互斥；多区间生成有序片段 out-items。
    const v6Types: NodeTypeId[] = ['video-clip']
    const v4Types: NodeTypeId[] = ['vocal-separate', 'video-frame', 'video-audio', 'speech', 'tts']
    // speech 4：供应商决定参考输入端口（MiniMax 音色档案或火山参考音频）；
    // tts 4：语音克隆只登记音色档案，不再合成音频；
    // image-split 3：label 由「拆图」统一为「拆分」，与调色板可见文字同源。
    const v3Types: NodeTypeId[] = [
      'code',
      'audio',
      'image',
      'image-gen',
      'text',
      'image-split'
    ]
    // file 2：out-text 从"只有纯文本"扩到 Word / Excel / PPT 正文（导入时由主进程抽取）。
    const v2Types: NodeTypeId[] = ['iterate', 'image-crop', 'image-edit', 'video-asset', 'file']
    expect(spec?.contractVersion).toBe(
      v7Types.includes(type)
        ? 7
        : v6Types.includes(type)
          ? 6
          : v4Types.includes(type)
            ? 4
            : v3Types.includes(type)
              ? 3
              : v2Types.includes(type)
                ? 2
                : 1
    )
  })
})
