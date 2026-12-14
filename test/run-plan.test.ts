// T07（F07）：运行计划纯函数测试。固化 A03/A04 的计划层判据：
// 全图/选区范围正确、生成请求数可预估、循环体不重复计数。
import { describe, expect, it } from 'vitest'
import type { CanvasNode } from '@shared/types'
import { deriveRunPlan, formatRunPlan } from '@renderer/engine/run-plan'

const node = (id: string, type: string, title = type): CanvasNode =>
  ({
    id,
    type,
    contractVersion: 1,
    title,
    x: 0,
    y: 0,
    w: 340,
    h: 260,
    ports: [],
    params: {},
    content: { kind: 'text', text: '' },
    exec: 'idle',
    meta: {}
  }) as CanvasNode

const graph = [
  node('text', 'text', '想法'),
  node('gen', 'image-gen', '生图'),
  node('edit', 'image-edit', 'P图'),
  node('iterate', 'iterate', '循环'),
  node('loopBody', 'image-gen', '循环体生图')
]

describe('deriveRunPlan', () => {
  it('全图计划包含全部非循环体节点并统计生成请求数', () => {
    const plan = deriveRunPlan(graph)
    expect(plan.willRun.map((e) => e.id)).toEqual(['text', 'gen', 'edit', 'iterate', 'loopBody'])
    expect(plan.willGenerate.map((e) => e.id)).toEqual(['gen', 'edit', 'loopBody'])
  })

  it('targets 限定范围：只包含目标及其闭包（由调用方求好）', () => {
    const plan = deriveRunPlan(graph, new Set(['text', 'gen']))
    expect(plan.willRun.map((e) => e.id)).toEqual(['text', 'gen'])
    expect(plan.willGenerate).toHaveLength(1)
  })

  it('formatRunPlan 文案区分是否涉及生成模型', () => {
    const plan = deriveRunPlan([node('t', 'text')])
    expect(formatRunPlan(plan)).toContain('不涉及需要调用生成模型的节点')
    const gen = deriveRunPlan(graph, new Set(['gen']))
    expect(formatRunPlan(gen)).toContain('1 个节点会调用生成模型')
  })
})

describe('formatRunPlan', () => {
  it('空计划（空画布）不会被确认弹窗调用，但文案仍可读', () => {
    expect(formatRunPlan({ willRun: [], willGenerate: [] })).toContain('0 个节点')
  })
})

import { compileIterationGraph } from '@renderer/engine/topology'

it('ENG-01 distinguishes local transformations from external generation, speech and transcription', () => {
  const nodes = [
    'ai-process',
    'chat',
    'tts',
    'voice-design',
    'speech',
    'asr-subtitle',
    'video',
    'json',
    'structured',
    'website',
    'processor',
    'image-crop',
    'video-depth'
  ].map((id) => node(id, id))
  nodes.push({ ...node('local', 'speech'), params: { config: '{"backend":"indextts"}' } })
  nodes.push({ ...node('cloud', 'asr-subtitle'), params: { config: '{"backend":"volc-flash"}' } })
  expect(deriveRunPlan(nodes).willGenerate.map((entry) => entry.id)).toEqual([
    'ai-process',
    'chat',
    'tts',
    'voice-design',
    'speech',
    'video',
    'cloud'
  ])
})

it('ENG-01 separates the scheduling list from paid body members, item limits and image counts', () => {
  const nodes = [node('list', 'structured'), node('loop', 'iterate'), node('gen', 'image-gen')]
  nodes[0].content = { kind: 'text', text: '[{}, {}, {}, {}]' }
  nodes[1].params = { config: '{"limit":2,"runMode":"resume"}' }
  nodes[2].params = { config: '{"count":3}' }
  const edges = [
    {
      id: 'input',
      from: { nodeId: 'list', portId: 'out-json' },
      to: { nodeId: 'loop', portId: 'in-list' }
    },
    {
      id: 'body',
      from: { nodeId: 'loop', portId: 'out-item' },
      to: { nodeId: 'gen', portId: 'in-images' }
    }
  ]
  const plan = deriveRunPlan(nodes, undefined, compileIterationGraph({ nodes, edges }))
  expect(plan.willRun.map((entry) => entry.id)).toEqual(['list', 'loop'])
  expect(plan.willGenerate).toMatchObject([
    { id: 'gen', loop: { id: 'loop', itemLimit: 2 }, imagesPerVisit: 3 }
  ])
  expect(formatRunPlan(plan)).toContain('每轮最多 2 项')
  expect(formatRunPlan(plan)).toContain('每次最多 3 张')
  expect(formatRunPlan(plan)).toContain('不重复提交')
})
