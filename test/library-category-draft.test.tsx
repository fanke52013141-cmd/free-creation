// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LIBRARY_NODE_ADAPTERS, type LibraryCategory } from '../src/shared/library/blueprint'
import { LibraryCategoryEditor } from '../src/renderer/src/library/LibraryCategoryEditor'
import { ConfirmDialog } from '../src/renderer/src/components/ConfirmDialog'
import { useConfirmStore } from '../src/renderer/src/stores/confirm'

const close = vi.fn(), saved = vi.fn(), save = vi.fn()
const tick = () => new Promise<void>(r => setTimeout(r, 4))
let root: Root
const editor = () => document.querySelector<HTMLElement>('[aria-label="资源分类编辑器"]')!
const confirm = () => document.querySelector<HTMLElement>('.modal-shell-overlay--confirm [role="dialog"]')
const slot = () => Array.from(editor().querySelectorAll<HTMLInputElement>('input[data-slot-label]'))
const name = () => editor().querySelector<HTMLInputElement>('input[aria-label="分类名称"]')!
const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
async function fill(input: HTMLInputElement, value: string) {
  await act(async () => { input.focus(); inputSetter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })
}
async function click(scope: HTMLElement, label: string) {
  const button = Array.from(scope.querySelectorAll('button')).find(el => el.textContent?.trim() === label || el.getAttribute('aria-label') === label)
  expect(button).toBeTruthy()
  await act(async () => { button!.focus(); button!.click() })
}
async function escape() {
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
}
async function open(initial?: LibraryCategory) {
  await act(async () => root.render(<><LibraryCategoryEditor initial={initial} onClose={close} onSaved={saved}/><ConfirmDialog/></>))
  await act(async () => { await tick() })
}
beforeEach(() => {
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('api', { saveLibraryCategory: save })
  vi.stubGlobal('CSS', { ...globalThis.CSS, escape: (id: string) => id })
  vi.stubGlobal('ResizeObserver', class { observe = vi.fn(); disconnect = vi.fn(); unobserve = vi.fn() })
  if (!HTMLElement.prototype.scrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => {} })
  close.mockReset(); saved.mockReset(); save.mockReset()
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(async () => {
  await act(async () => root.unmount())
  useConfirmStore.setState({ options: null, resolver: null, queue: [] })
  document.body.innerHTML = ''
  vi.restoreAllMocks(); vi.unstubAllGlobals()
})
describe('library category dismiss contract', () => {
  it.each(['Escape', 'backdrop', '关闭', '取消'])('%s preserves name + slots until explicit discard', async route => {
    await open(); await fill(name(), '素材整理·角色'); await click(editor(), '添加节点槽位')
    await fill(slot()[1], '衣着细节')
    if (route === 'Escape') await escape()
    else if (route === 'backdrop') await act(async () => { editor().parentElement!.click() })
    else await click(editor(), route)
    expect(close).not.toHaveBeenCalled(); expect(confirm()).not.toBeNull()
    await act(async () => { await tick() })
    expect(document.activeElement?.textContent).toBe('继续编辑')
    await escape()
    expect(confirm()).toBeNull(); expect(editor().contains(document.activeElement)).toBe(true)
    expect(name().value).toBe('素材整理·角色'); expect(slot().map(s => s.value)).toEqual(['图片','衣着细节'])
    await click(editor(), '取消'); await click(confirm()!, '放弃修改')
    expect(close).toHaveBeenCalledTimes(1); expect(save).not.toHaveBeenCalled()
  })
  it('an untouched or fully reverted new category closes directly', async () => {
    await open(); await escape()
    expect(close).toHaveBeenCalledTimes(1)
    await fill(name(), '临时'); await fill(name(), '')
    await click(editor(), '添加节点槽位'); await click(editor(), '移除节点 2')
    await escape()
    expect(close).toHaveBeenCalledTimes(2); expect(confirm()).toBeNull(); expect(save).not.toHaveBeenCalled()
  })
  it('editing an existing category keeps a failed save retryable without altering its base revision', async () => {
    const category: LibraryCategory = { id: 'custom', version: 5, name: '人物', description: '', presentation: 'gallery', blueprint: {
      protocolVersion: 1, layout: 'grid', slots: [{ id: 's', nodeType: 'image', contractVersion: LIBRARY_NODE_ADAPTERS.image.contractVersion, label: '正面', multiple: true, required: false, titleTemplate: '{slot} {index}' }]
    } }
    await open(category); await fill(slot()[0], '侧面')
    save.mockResolvedValueOnce({ ok: false, error: { message: '保存失败，请重试' } })
    await click(editor(), '保存分类')
    expect(editor().getAttribute('role')).toBe('dialog')
    expect(editor().querySelector('[role=alert]')?.textContent).toContain('保存失败')
    expect(slot()[0].value).toBe('侧面'); expect(saved).not.toHaveBeenCalled()
    await escape(); await click(confirm()!, '继续编辑')
    save.mockResolvedValueOnce({ ok: true, data: category })
    await click(editor(), '保存分类')
    expect(saved).toHaveBeenCalledTimes(1); expect(save).toHaveBeenCalledTimes(2)
    expect(save.mock.calls.map(([req]) => [req.baseVersion, req.category.blueprint.slots[0].label])).toEqual([[5,'侧面'],[5,'侧面']])
  })
})
