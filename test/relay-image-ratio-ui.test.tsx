// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Editor } from 'tldraw'
import { ImageGenerateBody } from '@renderer/nodes/specs/bodies/image-gen'
import { useGatewayStore } from '@renderer/stores/gateway'
import { RELAY_IMAGE_BASE } from '@shared/relay-image'
import type { ProviderSummary } from '@shared/types'
import { buildFlowEditor } from './helpers/flowHarness'
import { registerAllNodeTypes } from './helpers/registerNodes'

const scope = vi.hoisted(() => ({ editor: undefined as Editor | undefined }))
vi.mock('tldraw', async (original) => ({
  ...(await original<typeof import('tldraw')>()),
  useEditor: () => scope.editor!
}))
// Exercise actual node state and option children with a native select.
// Packaged GUI acceptance separately exercises the Radix portal itself.
vi.mock('@renderer/components/AppSelect', () => ({
  AppSelect: ({ value, children, onChange, disabled, title, ...props }: any) =>
    <select aria-label={props['aria-label']} value={value} disabled={disabled}
      title={title} onChange={onChange}>{children}</select>
}))

const fixtureModel = { id: 'gpt-image-2.6', modality: 'image' as const, operations: ['image.generate' as const] }
let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', vi.fn(() => { throw Error('No live provider requests in UI QA') }))
  registerAllNodeTypes()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useGatewayStore.setState(useGatewayStore.getInitialState(), true)
  expect(fetch).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})

const ratioSelect = () => host.querySelector<HTMLSelectElement>('select[aria-label="图片画幅"]')!
function mount(baseURL: string, config: Record<string, unknown> = {}, providers?: ProviderSummary[]) {
  useGatewayStore.setState({
    loaded: true,
    providers: providers ?? [{ id: 'fixture', name: 'image fixture', specId: 'relay', baseURL, hasApiKey: true,
      createdAt: 0, models: [fixtureModel] }]
  })
  const graph = buildFlowEditor([{ id: 'image', nodeType: 'image-gen', text: 'Fixture prompt', config }])
  scope.editor = graph.editor
  const render = () => act(() => root.render(<ImageGenerateBody shape={graph.node('image')!} openPreview={() => {}} />))
  render()
  return { graph, render }
}

it('discloses conditional crop for both base options and preserves six persisted output ratios', () => {
  const { graph, render } = mount(RELAY_IMAGE_BASE)
  const choices = {
    '1:1': ['1:1（必要时裁剪）', '1024x1024'],
    '4:3': ['4:3（必要时裁剪）', '1536x1024'],
    '16:9': ['16:9（生成后裁剪）', '1536x1024'],
    '9:16': ['9:16（生成后裁剪）', '1024x1024'],
    '3:4': ['3:4（生成后裁剪）', '1024x1024'],
    '21:9': ['21:9（生成后裁剪）', '1536x1024']
  }
  const select = ratioSelect()
  expect(Object.fromEntries(Array.from(select.options).map(o => [o.value, o.textContent])))
    .toEqual(Object.fromEntries(Object.entries(choices).map(([ratio, [label]]) => [ratio, label])))
  expect(select.title).toContain('匹配时保留原图')
  expect(select.title).toContain('否则在本地居中裁剪')
  expect(select.title).toContain('不额外生成')
  expect(select.title).toContain('像素尺寸以实际结果为准')
  expect(select.title).not.toMatch(/1254|1448|1086/)

  // Choose each ratio through the real node onChange path, reopen from its persisted JSON.
  for (const ratio of ['16:9', '4:3', '9:16', '1:1', '21:9', '3:4'] as const) {
    act(() => {
      ratioSelect().value = ratio
      ratioSelect().dispatchEvent(new Event('change', { bubbles: true }))
    })
    const saved = JSON.parse(graph.node('image')!.props.config)
    expect(saved).toMatchObject({ aspectRatio: ratio, size: choices[ratio][1], modelKey: 'fixture::gpt-image-2.6', providerKey: 'fixture' })
    if (ratio === '1:1' || ratio === '4:3') expect(saved).not.toHaveProperty('localCropAspectRatio')
    else expect(saved.localCropAspectRatio).toBe(ratio)
    render()
    expect(ratioSelect().value).toBe(ratio)
  }
})

it('does not display the fixed endpoint crop policy for another compatible provider', () => {
  mount('https://different-fixture.invalid/v1')
  const select = ratioSelect()
  const labels = Array.from(select.options).map(o => o.textContent)
  expect(labels).toContain('16:9')
  expect(labels.join(' ')).not.toContain('裁剪')
  expect(select.title).not.toContain('裁剪')
})

it.each([
  ['gpt-image-2.6', 'legacy-Qu-fixture'],
  ['gpt-image-2.5', 'Qu-fixture']
] as const)('reopens old key %s even when only one sibling was verified', (modelId, expectedProvider) => {
  const legacy: ProviderSummary = { id: 'Qu-fixture', name: 'relay fixture', specId: 'relay',
    hasApiKey: true, baseURL: RELAY_IMAGE_BASE, createdAt: 0,
    models: [fixtureModel, { ...fixtureModel, id: 'gpt-image-2.5' }] }
  const catalog: ProviderSummary = { ...legacy, id: 'legacy-Qu-fixture', legacyProviderId: legacy.id,
    specId: 'image-relay-999', models: [fixtureModel] }
  const { graph, render } = mount(RELAY_IMAGE_BASE, {
    modelKey: legacy.id+'::'+modelId, providerKey: legacy.id, aspectRatio: '4:3', size: '1536x1024'
  }, [catalog, legacy])
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="选择供应商"]')?.value).toBe(expectedProvider)
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="图片模型"]')?.value).toBe(expectedProvider+'::'+modelId)
  expect(ratioSelect().value).toBe('4:3')
  expect(JSON.parse(graph.node('image')!.props.config).modelKey).toBe(legacy.id+'::'+modelId)
  act(() => {
    ratioSelect().value = '16:9'
    ratioSelect().dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(JSON.parse(graph.node('image')!.props.config)).toMatchObject({
    modelKey: expectedProvider+'::'+modelId, providerKey: expectedProvider, localCropAspectRatio: '16:9'
  })
  render()
  expect(ratioSelect().value).toBe('16:9')
})

it.each([
  ['gemini-2.5-flash-image-preview',['1k'],false],
  ['gpt-image-2-vip',['1k','2k','4k'],true]
] as const)('ToAPIs %s: actual node shows accurate controls and persists square intent + identity', (id, resolutions, transparent) => {
  const baseURL='https://api.toapis.cn/v1'
  const {graph, render} = mount(baseURL, {}, [{id:'customer-toapis',name:'Image supplier',specId:'relay',
    baseURL,hasApiKey:true,createdAt:0,models:[{id,modality:'image',operations:['image.generate']}]}])
  const resolution=host.querySelector<HTMLSelectElement>('select[aria-label="选择分辨率"]')!
  expect(Array.from(resolution.options, o=>o.value)).toEqual(resolutions)
  expect(resolution.value).toBe('1k')
  expect(!!host.querySelector('input[type="checkbox"]')).toBe(transparent)
  act(() => {
    ratioSelect().value = '1:1'
    ratioSelect().dispatchEvent(new Event('change',{bubbles:true}))
  })
  expect(JSON.parse(graph.node('image')!.props.config)).toMatchObject({
    size:'1:1',aspectRatio:'1:1',resolution:'1k',modelKey:'customer-toapis::'+id,providerKey:'customer-toapis'
  })
  render()
  expect(ratioSelect().value).toBe('1:1')
})
