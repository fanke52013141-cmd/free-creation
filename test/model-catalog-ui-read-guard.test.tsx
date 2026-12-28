// @vitest-environment jsdom
// Explicit reload/confirmation races with isolated renderer-facing IPC envelopes.
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ModelCatalogEditor } from '../src/renderer/src/gateway/ModelCatalogEditor'
import { useConfirmStore } from '../src/renderer/src/stores/confirm'

vi.mock('../src/renderer/src/gateway/DreaminaSessionControls', () => ({
  DreaminaSessionControls: () => null
}))
vi.mock('../src/renderer/src/components/AppSelect', () => ({
  AppSelect: (props: React.SelectHTMLAttributes<HTMLSelectElement>) => <select {...props} />
}))
const connection = {
  id: 'test-link', name: 'fixture', baseUrl: 'https://example.invalid',
  protocol: 'openai-compatible'
}
const model = {
  id: 'first', connectionId: connection.id, modelId: 'test-one', name: '指定模型',
  capabilities: [], validation: {}
}
const second = { ...model, id: 'second', modelId: 'test-two', name: '另一个模型' }
const success = <D,>(data: D) => ({ ok: true as const, data })
const failure = { ok: false as const, error: { code: 'FIXTURE', message: '本地只读失败' } }
const models = {
  listConnections: vi.fn(),
  listDefinitions: vi.fn(),
  deleteConnection: vi.fn(),
  deleteDefinitions: vi.fn(),
  saveDefinition: vi.fn(),
  validate: vi.fn()
}
const confirm = vi.fn()
const realConfirm = useConfirmStore.getState().confirm

describe('模型管理只允许在当前完成的读取代次里操作', () => {
  let root: Root
  let mount: HTMLElement
  const panel = () => document.querySelector('.gw-provider-catalog')!
  const button = (name: string) =>
    [...panel().querySelectorAll('button')].find((x) => x.textContent?.trim() === name)!
  const click = async (name: string) => await act(async () => button(name).click())
  const mountEditor = async (id = connection.id) => {
    await act(async () => root.render(<ModelCatalogEditor key={id} requestedConnection={id} onConnectionDeleted={() => {}} />))
  }
  const closeEditor = async () => {
    await act(async () => root.render(null))
  }
  beforeEach(async () => {
    vi.stubGlobal('React', React)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('api', { models, gateway: { listProviders: vi.fn().mockResolvedValue(success([])) } })
    useConfirmStore.setState({ confirm })
    models.listConnections.mockReset().mockResolvedValue(success([connection]))
    models.listDefinitions.mockReset().mockResolvedValue(success([model,second]))
    models.deleteConnection.mockReset().mockResolvedValue(failure)
    models.deleteDefinitions.mockReset().mockResolvedValue(failure)
    confirm.mockReset().mockResolvedValue(true)
    Element.prototype.scrollIntoView = vi.fn()
    Element.prototype.scrollTo = vi.fn()
    mount = document.createElement('div')
    document.body.append(mount)
    root = createRoot(mount)
    await mountEditor()
  })
  afterEach(() => {
    act(() => root.unmount())
    mount.remove()
    useConfirmStore.setState({ confirm: realConfirm })
    vi.unstubAllGlobals()
  })

  it('区分图片声明和单项验证，并以现有保存入口提交高级配置', async () => {
    const textModel = {
      ...model,
      capabilities: [{
        operation: 'text.generate', streaming: true, acceptedAssetKinds: ['image'],
        controls: { chat: { reasoningEfforts: ['medium'] } }
      }],
      chatValidation: { image: { status: 'verified' }, medium: { status: 'failed' } }
    }
    models.listDefinitions.mockResolvedValue(success([textModel]))
    models.saveDefinition.mockResolvedValue(success(textModel))
    models.validate.mockResolvedValue(success({ status: 'verified' }))
    await closeEditor()
    await mountEditor()
    expect(button('图片输入 · 已验证')).toBeTruthy()
    expect(button('思考 · 中 · 未通过')).toBeTruthy()
    await click('图片输入 · 已验证')
    expect(models.validate).toHaveBeenCalledWith({
      connectionId: connection.id, modelDefinitionId: model.id,
      operation: 'text.generate', chatCheck: 'image', allowCost: true
    })
    const edit = panel().querySelector<HTMLButtonElement>('button[aria-label="编辑模型 指定模型"]')!
    await act(async () => edit.click())
    const advanced = panel().querySelector<HTMLDetailsElement>('details.gw-model-advanced')!
    expect(advanced.open).toBe(false)
    await act(async () => advanced.querySelector('summary')!.click())
    expect(advanced.open).toBe(true)
    const preset = panel().querySelector<HTMLButtonElement>('button[aria-label="最大输出 Token 8K"]')!
    await act(async () => preset.click())
    await click('保存模型')
    expect(models.saveDefinition).toHaveBeenCalledWith(expect.objectContaining({
      capabilities: [expect.objectContaining({
        controls: { chat: expect.objectContaining({ maxOutputTokens: 8192, reasoningEfforts: ['medium'] }) }
      })]
    }))
  })

  it('部分列表读取失败不允许删除或保存；重读成功后仅删用户确认的连接', async () => {
    expect(button('删除供应商').disabled).toBe(false)
    models.saveDefinition.mockResolvedValue(success(model))
    models.listDefinitions.mockResolvedValue(failure)
    const edit = panel().querySelector<HTMLButtonElement>('button[aria-label="编辑模型 指定模型"]')!
    await act(async () => edit.click())
    await click('保存模型')
    expect(panel().textContent).toContain('上次的列表只供查看')
    expect(panel().querySelectorAll('.gw-provider-model')).toHaveLength(2)
    expect(button('删除供应商').disabled).toBe(true)
    expect(button('保存').disabled).toBe(true)
    await click('删除供应商')
    expect(models.deleteConnection).not.toHaveBeenCalled()
    models.listDefinitions.mockResolvedValue(success([model, second]))
    await click('重新读取')
    expect(button('删除供应商').disabled).toBe(false)
    await click('删除供应商')
    expect(models.deleteConnection).toHaveBeenCalledExactlyOnceWith({ connectionId: connection.id })
  })

  it('重开指定的新账号失败时不展示其他范围的模型，也不能发起保存', async () => {
    await closeEditor()
    models.listDefinitions.mockResolvedValue(failure)
    await mountEditor('another-link')
    expect(panel().querySelectorAll('.gw-provider-model')).toHaveLength(0)
    expect(panel().textContent).not.toContain('指定模型')
    expect(panel().textContent).not.toContain('上次的列表只供查看')
    expect(button('保存')).toBeUndefined()
    expect(models.deleteConnection).not.toHaveBeenCalled()
  })

  it('打开确认后关闭/重开代次，即使继续确认，也不会向旧目标发删除', async () => {
    let accept!: (ok: boolean) => void
    confirm.mockReturnValue(new Promise((resolve) => { accept = resolve }))
    await click('删除供应商')
    await closeEditor()
    await mountEditor()
    await act(async () => accept(true))
    expect(models.deleteConnection).not.toHaveBeenCalled()
  })

  it('单项确认列出模型名和模型 ID，取消不发送删除', async () => {
    confirm.mockResolvedValue(false)
    const ctrl = panel().querySelector<HTMLButtonElement>('button[aria-label="删除模型 指定模型"]')!
    await act(async () => ctrl.click())
    expect(confirm.mock.calls[0][0].title).toContain('指定模型')
    expect(confirm.mock.calls[0][0].message).toContain('test-one')
    expect(models.deleteDefinitions).not.toHaveBeenCalled()
  })
})
