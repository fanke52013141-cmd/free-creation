import { describe, expect, it } from 'vitest'
import { deriveInputPortReadiness, deriveNodeReadiness } from '@renderer/canvas/node-readiness'
import type { PortDecl } from '@shared/types'

const requiredText: PortDecl = {
  id: 'in-text',
  name: '正文',
  dir: 'in',
  type: 'text',
  required: true,
  cardinality: 'one',
  description: '待处理正文。'
}

describe('节点就绪状态', () => {
  it('端口级状态区分缺失必填、可选未连和多输入连接数量', () => {
    const many = {
      ...requiredText,
      id: 'in-context',
      required: false,
      cardinality: 'many' as const
    }
    const states = deriveInputPortReadiness([requiredText, many], new Map([['in-context', 2]]))
    expect(states.get('in-text')).toMatchObject({ kind: 'missing', label: '缺少必填输入' })
    expect(states.get('in-context')).toMatchObject({ kind: 'connected', label: '2 条连接' })
  })
  it('必填端口未连接时明确说明缺失输入', () => {
    expect(
      deriveNodeReadiness({
        executionMode: 'auto',
        exec: 'idle',
        inputs: [requiredText],
        incomingCounts: new Map(),
        outputs: {}
      })
    ).toMatchObject({ kind: 'blocked', label: '缺少输入：正文' })
  })

  it('契约固定输入（节点流 defaultValue）未连线也可运行，与运行时必填口径一致', () => {
    const base = {
      executionMode: 'auto' as const,
      exec: 'idle',
      nodeType: 'composite',
      inputs: [requiredText],
      incomingCounts: new Map(),
      outputs: {}
    }
    expect(deriveNodeReadiness(base)).toMatchObject({ kind: 'blocked', reason: 'not-connected' })
    expect(
      deriveNodeReadiness({ ...base, fixedSatisfiedInputPorts: new Set(['in-text']) })
    ).toMatchObject({ kind: 'ready' })
    // 固定输入只豁免未连线的必填端口；其它必填缺口仍阻断。
    expect(
      deriveNodeReadiness({
        ...base,
        inputs: [requiredText, { ...requiredText, id: 'in-extra', name: '额外' }],
        fixedSatisfiedInputPorts: new Set(['in-text'])
      })
    ).toMatchObject({ kind: 'blocked', label: '缺少输入：额外' })
  })

  it('手动发布节点仅工程摘要时仍提示等待发布', () => {
    expect(
      deriveNodeReadiness({
        executionMode: 'manual-publish',
        exec: 'idle',
        inputs: [],
        incomingCounts: new Map(),
        outputs: { 'out-project': { kind: 'json', data: {} } }
      })
    ).toMatchObject({ kind: 'manual-publish', label: '等待发布' })
  })

  it('发布媒体后表示为可供下游使用', () => {
    expect(
      deriveNodeReadiness({
        executionMode: 'manual-publish',
        exec: 'success',
        inputs: [],
        incomingCounts: new Map(),
        outputs: {
          'out-frame': {
            kind: 'image',
            mediaId: 'frame',
            mediaPath: 'p/frame.png',
            mime: 'image/png'
          }
        }
      })
    ).toMatchObject({ kind: 'ready', label: '已发布' })
  })
})

// T06（F06）：正文必需节点的配置预检——空正文不再显示「可运行」。
describe('deriveNodeReadiness · 配置预检（T06）', () => {
  const base = (nodeType: string, text: string) => ({
    executionMode: 'auto' as const,
    exec: 'idle',
    nodeType,
    text,
    inputs: [],
    incomingCounts: new Map(),
    outputs: {}
  })

  it('生图无提示词时显示待补充而非可运行，并给出结构化原因', () => {
    const r = deriveNodeReadiness(base('image-gen', ''))
    expect(r.kind).toBe('blocked')
    expect(r).toMatchObject({
      label: '待补充：提示词',
      reason: 'config-missing'
    })
  })

  it('生图提示词填写后回到可运行', () => {
    expect(deriveNodeReadiness(base('image-gen', '蓝色立方体')).kind).toBe('ready')
  })

  it('正文必需清单：speech/text 与 image-gen 行为一致', () => {
    for (const nodeType of ['speech', 'text']) {
      expect(deriveNodeReadiness(base(nodeType, '  ')).label).toContain('待补充')
      expect(deriveNodeReadiness(base(nodeType, '内容')).kind).toBe('ready')
    }
  })

  it('AI 处理的任务说明和旧正文不等于用户输入；区分未连线与上游尚未产出', () => {
    const node = base('ai-process', '旧正文不应冒充输入')
    expect(deriveNodeReadiness(node)).toMatchObject({
      kind: 'blocked',
      reason: 'not-connected',
      label: '待补充：文本、JSON 或图片输入'
    })
    for (const port of ['in-text', 'in-json']) {
      const wired = { ...node, incomingCounts: new Map([[port, 1]]) }
      expect(deriveNodeReadiness({ ...wired, availableInputCounts: new Map() })).toMatchObject({
        kind: 'blocked',
        reason: 'upstream-empty'
      })
      expect(
        deriveNodeReadiness({ ...wired, availableInputCounts: new Map([[port, 1]]) }).kind
      ).toBe('ready')
      expect(deriveNodeReadiness({ ...node, fixedSatisfiedInputPorts: new Set([port]) }).kind).toBe(
        'ready'
      )
    }
    expect(
      deriveNodeReadiness({ ...node, availableInputCounts: new Map([['in-prompt', 1]]) }).kind
    ).toBe('blocked')
  })

  it('非正文必需节点（chat）空正文仍是可运行', () => {
    expect(deriveNodeReadiness(base('chat', '')).kind).toBe('ready')
  })

  it('未传 nodeType 时保持旧行为（可运行），兼容既有调用方', () => {
    const { nodeType: _nodeType, text: _text, ...legacy } = base('image-gen', '')
    expect(deriveNodeReadiness(legacy).kind).toBe('ready')
  })
})

it('distinguishes connected empty upstream and absent model, and accepts connected prompt text', () => {
  const base = {
    executionMode: 'auto' as const,
    exec: 'idle',
    nodeType: 'image-gen',
    text: '',
    inputs: [requiredText],
    incomingCounts: new Map([['in-text', 1]]),
    outputs: {}
  }
  expect(deriveNodeReadiness({ ...base, availableInputCounts: new Map() })).toMatchObject({
    reason: 'upstream-empty'
  })
  expect(
    deriveNodeReadiness({ ...base, availableInputCounts: new Map([['in-text', 1]]) })
  ).toMatchObject({ kind: 'ready' })
  expect(deriveNodeReadiness({ ...base, modelAvailable: false })).toMatchObject({
    reason: 'model-unavailable'
  })
})

it('AI 处理只有 JSON 输入也可运行；声音调整恰好一种媒体', () => {
  const base = {
    executionMode: 'auto' as const,
    exec: 'idle',
    text: '',
    outputs: {},
    inputs: [] as PortDecl[],
    incomingCounts: new Map<string, number>()
  }
  expect(
    deriveNodeReadiness({
      ...base,
      nodeType: 'ai-process',
      availableInputCounts: new Map([['in-json', 1]])
    }).kind
  ).toBe('ready')
  const ports: PortDecl[] = ['audio', 'video'].map((type) => ({
    id: `in-${type}`,
    name: type,
    type: type as 'audio' | 'video',
    dir: 'in',
    cardinality: 'one',
    required: false,
    exclusiveGroup: 'media'
  }))
  expect(deriveNodeReadiness({ ...base, nodeType: 'sound-adjust', inputs: ports }).kind).toBe(
    'blocked'
  )
  expect(
    deriveNodeReadiness({
      ...base,
      inputs: ports,
      incomingCounts: new Map([
        ['in-audio', 1],
        ['in-video', 1]
      ])
    }).kind
  ).toBe('blocked')
  expect(
    deriveNodeReadiness({
      ...base,
      inputs: ports,
      incomingCounts: new Map([['in-audio', 1]]),
      availableInputCounts: new Map([['in-audio', 1]])
    }).kind
  ).toBe('ready')
})

it('去气口：必填音频输入缺失时阻塞，接上可用音频后放行', () => {
  const base = {
    executionMode: 'auto' as const,
    exec: 'idle',
    text: '',
    outputs: {},
    inputs: [
      {
        id: 'in-audio',
        name: '源音频',
        type: 'audio' as const,
        dir: 'in' as const,
        cardinality: 'one' as const,
        required: true
      }
    ],
    incomingCounts: new Map<string, number>()
  }
  expect(deriveNodeReadiness({ ...base, nodeType: 'silence-trim' }).kind).toBe('blocked')
  expect(
    deriveNodeReadiness({
      ...base,
      nodeType: 'silence-trim',
      incomingCounts: new Map([['in-audio', 1]]),
      availableInputCounts: new Map([['in-audio', 1]])
    }).kind
  ).toBe('ready')
})
