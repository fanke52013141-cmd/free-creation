import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PublishImpactShortcut } from '@renderer/composite/CompositePublishImpact'
import type { CompositeManifest } from '@shared/composite/manifest'

const input = (id: string, required: boolean): CompositeManifest['inputs'][number] => ({
  id, label: id, type: 'text', required, cardinality: 'one', targets: [{ nodeId: 'n', portId: 'in-text' }]
})
const previous: CompositeManifest = {
  schemaVersion: 1, capabilityId: 'audit', version: '1.0', name: '合并文本',
  inputs: [input('optional', false), input('old', true)],
  outputs: [{ id: 'text', label: '文本', type: 'text', required: true, cardinality: 'one', source: { nodeId: 'n', portId: 'out-text' } }],
  graph: { nodes: [{ id: 'n', title: '文本', nodeType: 'text', contractVersion: 1, dx: 0, dy: 0, w: 320, h: 200 }], edges: [] }
}

describe('发布按钮旁的升级影响', () => {
  beforeEach(() => vi.stubGlobal('React', React))
  afterEach(() => vi.unstubAllGlobals())
  it('分别统计新增必填、由可选改必填，以及移除项；首屏显示候选版本', () => {
    const next = { ...previous, version: '2.0', inputs: [input('optional', true), input('new', true)] }
    const html = renderToStaticMarkup(<PublishImpactShortcut previous={previous} next={next} />)
    expect(html).toContain('v2.0 · 新增必填 2 项 · 其他影响 1 项')
    expect(html).toContain('查看 3 项升级影响')
  })
  it('仅新增可选项时不额外警告', () => {
    const next = { ...previous, version: '2.0', inputs: [...previous.inputs, input('new', false)] }
    expect(renderToStaticMarkup(<PublishImpactShortcut previous={previous} next={next} />)).toBe('')
  })
})
