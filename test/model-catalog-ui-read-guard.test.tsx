// @vitest-environment jsdom
// Explicit reload/confirmation races with isolated renderer-facing IPC envelopes.
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ModelCatalogPanel } from '../src/renderer/src/gateway/ModelCatalogPanel'
import { useConfirmStore } from '../src/renderer/src/stores/confirm'
import { useGatewayStore } from '../src/renderer/src/stores/gateway'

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
  deleteDefinitions: vi.fn()
}
const confirm = vi.fn()
const realConfirm = useConfirmStore.getState().confirm

describe('模型管理只允许在当前完成的读取代次里操作', () => {
  let root: Root
  let mount: HTMLElement
  const panel = () => document.querySelector('.gw-catalog-shell')!
  const button = (name: string) =>
    [...panel().querySelectorAll('button')].find((x) => x.textContent?.trim() === name)!
  const click = async (name: string) => await act(async () => button(name).click())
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
    await act(async () => {
      root.render(<ModelCatalogPanel />)
      useGatewayStore.getState().openCatalog()
    })
  })
  afterEach(() => {
    act(() => root.unmount())
    mount.remove()
    useGatewayStore.getState().closeCatalog()
    useConfirmStore.setState({ confirm: realConfirm })
    vi.unstubAllGlobals()
  })

  it('部分列表读取失败不允许删除或保存；重读成功后仅删用户确认的连接', async () => {
    expect(button('删除连接').disabled).toBe(false)
    await act(async () => useGatewayStore.getState().closeCatalog())
    models.listDefinitions.mockResolvedValue(failure)
    await act(async () => useGatewayStore.getState().openCatalog())
    expect(panel().textContent).toContain('上次的列表只供查看')
    expect(panel().querySelectorAll('.gw-model-card')).toHaveLength(2)
    expect(button('删除连接').disabled).toBe(true)
    expect(button('保存连接').disabled).toBe(true)
    await click('删除连接')
    expect(models.deleteConnection).not.toHaveBeenCalled()
    models.listDefinitions.mockResolvedValue(success([model, second]))
    await click('重新读取')
    expect(button('删除连接').disabled).toBe(false)
    await click('删除连接')
    expect(models.deleteConnection).toHaveBeenCalledExactlyOnceWith({ connectionId: connection.id })
  })

  it('重开指定的新账号失败时不展示其他范围的模型，也不能发起保存', async () => {
    await act(async () => useGatewayStore.getState().closeCatalog())
    models.listDefinitions.mockResolvedValue(failure)
    await act(async () => useGatewayStore.getState().openCatalogFor('another-link'))
    expect(panel().querySelectorAll('.gw-model-card')).toHaveLength(0)
    expect(panel().textContent).not.toContain('指定模型')
    expect(panel().textContent).not.toContain('上次的列表只供查看')
    expect(button('保存连接').disabled).toBe(true)
    expect(models.deleteConnection).not.toHaveBeenCalled()
  })

  it('打开确认后关闭/重开代次，即使继续确认，也不会向旧目标发删除', async () => {
    let accept!: (ok: boolean) => void
    confirm.mockReturnValue(new Promise((resolve) => { accept = resolve }))
    await click('删除连接')
    await act(async () => useGatewayStore.getState().closeCatalog())
    await act(async () => useGatewayStore.getState().openCatalog())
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
