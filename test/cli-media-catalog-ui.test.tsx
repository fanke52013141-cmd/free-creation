// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ModelCatalogEditor } from '../src/renderer/src/gateway/ModelCatalogEditor'
import { ProviderSettingsPanel } from '../src/renderer/src/gateway/ProviderSettingsPanel'
import { useGatewayStore } from '../src/renderer/src/stores/gateway'
import { useConfirmStore } from '../src/renderer/src/stores/confirm'
import { useToastStore } from '../src/renderer/src/stores/toast'
import { cliMediaCatalog, DREAMINA_CATALOG_ORIGIN, type CliMediaProtocol } from '../src/shared/cli-media-catalog'
import { VIDU_BASE_URL } from '../src/shared/vidu-cli'
import type { ModelDefinition } from '@free-creation/model-contracts'

const connections = [
  { id: 'a', name: 'Vidu account', protocol: 'vidu-cli' as const, baseUrl: VIDU_BASE_URL },
  { id: 'b', name: 'Dreamina account', protocol: 'dreamina-cli' as const, baseUrl: DREAMINA_CATALOG_ORIGIN }
]
let definitions: ModelDefinition[]
let root: ReturnType<typeof createRoot>
let mount: HTMLDivElement
const ok = <T,>(data: T) => ({ ok: true, data })
const api = {
  gateway: {
    testProvider: vi.fn(async () => ok({ models: [] as string[], message: '已连接，仅检查登录' })),
    listProviders: vi.fn(async () => ok([
      { id: 'old', specId: 'dreamina', name: 'draft', models: [{ id: '5.0', modality: 'image' }] },
      { id: 'legacy-old', legacyProviderId: 'old', specId: 'dreamina', name: 'verified',
        models: [{ id: '5.0', modality: 'image', operations: ['image.generate'] }] }
    ])),
    saveProvider: vi.fn(async (input) => ok(input)),
    dreaminaLoginStart: vi.fn(async () => ok({ status: 'already', message: '已登录' }))
  },
  models: {
    listConnections: vi.fn(async () => ok(connections)),
    listDefinitions: vi.fn(async () => ok(definitions)),
    listBindings: vi.fn(async () => ok([])),
    discover: vi.fn(async ({ connectionId }) => ok(cliMediaCatalog(
      connections.find((c) => c.id === connectionId)!.protocol as CliMediaProtocol
    ))),
    saveDefinition: vi.fn(async (input: ModelDefinition) => {
      const model = { ...input, validation: {} }
      definitions = [...definitions, model]
      return ok(model)
    }),
    validate: vi.fn(async ({ modelDefinitionId, operation }) => {
      definitions = definitions.map((model) => model.id !== modelDefinitionId ? model :
        { ...model, validation: { ...model.validation, [operation]: { status: 'verified' } } })
      return ok({ status: 'verified' })
    })
  }
}

beforeEach(() => {
  definitions = []
  vi.stubGlobal('api', api)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('offline test') }))
  Element.prototype.scrollIntoView = vi.fn()
  mount = document.createElement('div')
  document.body.append(mount)
  root = createRoot(mount)
})

afterEach(() => {
  act(() => root.unmount())
  mount.remove()
  useGatewayStore.setState(useGatewayStore.getInitialState(), true)
  useConfirmStore.setState(useConfirmStore.getInitialState(), true)
  useToastStore.getState().clear()
  expect(fetch).not.toHaveBeenCalled()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})
function button(label: string): HTMLButtonElement {
  const match = Array.from(document.querySelectorAll('button')).find((item) =>
    item.textContent?.trim() === label || item.getAttribute('aria-label') === label
  )
  expect(match, label).toBeDefined()
  return match!
}
async function click(target: string | HTMLElement) {
  await act(async () => { (typeof target === 'string' ? button(target) : target).click() })
}

async function openEditor(connectionId: string): Promise<void> {
  await act(async () => root.render(
    <ModelCatalogEditor key={connectionId} requestedConnection={connectionId} onConnectionDeleted={() => {}} />
  ))
}

it.each([
  ['a', 'Image 2.6 Fast', 'vidu-image-3.2_image_2_6_fast', 'image', '图片生成', 'image.generate'],
  ['a', 'HappyWan', 'happywan', 'video', '视频生成', 'video.generate'],
  ['b', '即梦 5.0Pro', '5.0Pro', 'image', '图片编辑', 'image.edit'],
  ['b', 'Seedance 2.5', 'seedance2.5', 'video', '视频生成', 'video.generate']
])('catalog %s → %s: choose, save, cancel, then verify precisely one operation', async (
  connectionId, name, modelId, category, label, operation
) => {
  await openEditor(connectionId)
  expect(document.querySelector('input[type=password]') !== null).toBe(connectionId === 'a')
  if (connectionId === 'b') {
    await click('登录即梦')
    expect(api.gateway.dreaminaLoginStart).toHaveBeenCalledTimes(1)
  }
  await click('检测本机 CLI')
  expect(api.gateway.testProvider).toHaveBeenCalledWith(expect.objectContaining({ id: connectionId }))
  expect(document.body.textContent).toContain('仅检测连接，不验证生成能力')
  await click('查看支持清单')
  const rows = Array.from(document.querySelectorAll<HTMLButtonElement>('.gw-discovered-row'))
  expect(rows).toHaveLength(17)
  await click(rows.find((item) => item.textContent?.includes(name))!)
  await click('添加模型')
  expect(api.models.saveDefinition).toHaveBeenCalledWith(expect.objectContaining({
    connectionId, modelId, name, metadata: { category }
  }))
  expect(api.models.validate).not.toHaveBeenCalled()
  expect(useGatewayStore.getState().providers.map((p) => p.id)).toEqual(['legacy-old'])
  const verify = '验证 ' + name + ' ' + label
  await click(verify)
  expect(useConfirmStore.getState().options?.message).toContain('可能扣费')
  await act(async () => useConfirmStore.getState().resolve(false))
  expect(api.models.validate).not.toHaveBeenCalled()
  await click(verify)
  await act(async () => useConfirmStore.getState().resolve(true))
  expect(api.models.validate).toHaveBeenCalledTimes(1)
  expect(api.models.validate).toHaveBeenCalledWith(expect.objectContaining({ allowCost: true, operation, connectionId }))
  expect(button(verify).textContent).toContain('已验证')
  if (category === 'image') {
    expect(button('验证 ' + name + (label === '图片编辑' ? ' 图片生成' : ' 图片编辑')).textContent).toContain('待验证')
  }
})
it('switching accounts clears discovery, status and the old model draft', async () => {
  await openEditor('a')
  await click('查看支持清单')
  await click(document.querySelector<HTMLButtonElement>('.gw-discovered-row')!)
  await click('检测本机 CLI')
  const scroller = document.querySelector<HTMLElement>('.gw-provider-catalog')!
  scroller.scrollTop = 240
  await openEditor('b')
  expect(document.querySelector<HTMLElement>('.gw-provider-catalog')?.scrollTop).toBe(0)
  expect(document.querySelector('.gw-discovered-row')).toBeNull()
  expect(document.body.textContent).not.toContain('已连接，仅检查登录')
  expect(document.querySelector('input[type=password]')).toBeNull()
  expect(document.querySelector('.gw-model-fields')).toBeNull()
})
it('verified legacy provider opens the inline model editor scoped to that account, never a shadow writer', async () => {
  const legacy = { ...connections[1], id: 'legacy-old', name: '已验证的旧账号' }
  api.models.listConnections.mockResolvedValueOnce(ok([...connections, legacy]))
  const scopedList = api.models.listDefinitions
  await act(async () => {
    useGatewayStore.getState().openSettings()
    root.render(<ProviderSettingsPanel />)
  })
  const verified = Array.from(document.querySelectorAll<HTMLButtonElement>('.gw-item'))
    .find((item) => item.textContent?.includes('verified'))
  await click(verified!)
  expect(useGatewayStore.getState()).toMatchObject({ settingsOpen: true })
  const editor = document.querySelector<HTMLElement>('.gw-provider-catalog')!
  expect(editor).not.toBeNull()
  expect(scopedList).toHaveBeenCalledWith(legacy.id)
  expect(editor.querySelector<HTMLInputElement>('input')?.value).toBe(legacy.name)
  expect(editor.querySelector('input[type=password]')).toBeNull()
  // Even the probe is addressed to this account, and never saves a legacy shadow.
  await click(button('检测本机 CLI'))
  expect(api.gateway.testProvider).toHaveBeenCalledWith(expect.objectContaining({ id: legacy.id, specId: 'dreamina' }))
  expect(api.gateway.saveProvider).not.toHaveBeenCalled()
})


it('race with a CLI or MCP validation is shown as in progress, not a failure', async () => {
  await openEditor('a')
  await click('查看支持清单')
  const model = Array.from(document.querySelectorAll<HTMLButtonElement>('.gw-discovered-row'))
    .find((item) => item.textContent?.includes('HappyWan'))!
  await click(model)
  await click('添加模型')
  const message = '该模型的此项能力正在验证，未重复提交'
  api.models.validate.mockImplementationOnce(async () => {
    definitions = definitions.map((item) => ({ ...item, validation: { 'video.generate': { status: 'validating', message } } }))
    return ok({ status: 'validating', message })
  })
  await click('验证 HappyWan 视频生成')
  await act(async () => useConfirmStore.getState().resolve(true))
  expect(button('验证 HappyWan 视频生成').textContent).toContain('验证中')
  expect(useToastStore.getState().msg).toBe(message)
})


it('uses the MiniMax model grid for native Qianwen voice presets without text controls', async () => {
  await act(async () => {
    useGatewayStore.getState().openSettings()
    root.render(<ProviderSettingsPanel />)
  })
  await click('新建')
  await click('千问 AI 平台（语音）')
  const rows = document.querySelectorAll('.gw-main .gw-model-row')
  expect(rows.length).toBeGreaterThan(0)
  for (const row of rows) {
    expect(row.querySelector('input')?.value).toMatch(/^qwen-|^cosyvoice/)
    expect(row.textContent).toContain('音频')
  }
  expect(document.querySelector('.gw-main')?.textContent).not.toContain('高级')
  await click('添加')
  const last = document.querySelectorAll('.gw-main .gw-model-row')
  expect(last).toHaveLength(rows.length + 1)
  expect(last[last.length - 1].textContent).toContain('音频')
})

it('the model picker owns its backdrop and returns focus without closing provider settings', async () => {
  const provider = {
    id: 'catalog-picker-test',
    specId: 'dreamina',
    name: '测试目录',
    baseURL: DREAMINA_CATALOG_ORIGIN,
    models: [{ id: '5.0', modality: 'image' }]
  }
  api.gateway.listProviders.mockResolvedValueOnce(ok([provider]))
  api.gateway.testProvider.mockResolvedValueOnce(ok({
    models: ['seedance2.5'], message: '已读取模拟模型'
  }))
  await act(async () => {
    useGatewayStore.getState().openSettings()
    root.render(<ProviderSettingsPanel />)
  })
  await click(document.querySelector<HTMLButtonElement>('.gw-provider-list .gw-item')!)
  const settings = document.querySelector<HTMLElement>('.gw-provider-shell')!
  const trigger = button('检测本机 CLI')
  trigger.focus()
  await click(trigger)
  const picker = document.querySelector<HTMLElement>('.gw-model-picker-dialog')!
  expect(picker).not.toBeNull()
  const pickerBackdrop = picker.parentElement!
  const settingsBackdrop = settings.parentElement!
  expect(pickerBackdrop).not.toBe(settingsBackdrop)
  const leaked = vi.fn()
  window.addEventListener('pointerdown', leaked)
  const tapSurface = async (element: HTMLElement): Promise<void> => {
    await act(async () => {
      element.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      element.click()
    })
  }
  try {
    // Clicking the child body is not equivalent to clicking the backdrop.
    await tapSurface(picker.querySelector<HTMLInputElement>('input')!)
    expect(picker.isConnected).toBe(true)
    expect(settings.isConnected).toBe(true)
    await tapSurface(pickerBackdrop)
    expect(picker.isConnected).toBe(false)
    expect(settings.isConnected).toBe(true)
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger))

    // The parent obeys the same rule, independently of its former child.
    await tapSurface(settings)
    expect(settings.isConnected).toBe(true)
    await tapSurface(settingsBackdrop)
    expect(settings.isConnected).toBe(false)
    expect(useGatewayStore.getState().settingsOpen).toBe(false)
    expect(leaked).not.toHaveBeenCalled()
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    expect(leaked).toHaveBeenCalledTimes(1)
  } finally {
    window.removeEventListener('pointerdown', leaked)
  }
  expect(api.gateway.saveProvider).not.toHaveBeenCalled()
  expect(api.models.validate).not.toHaveBeenCalled()
})
