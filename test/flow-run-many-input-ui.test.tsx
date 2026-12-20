// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { PortInputField } from '@renderer/canvas/PortInputField'

vi.mock('@renderer/nodes/registry', () => ({ portCompatible: () => true }))

it('多项文本的当前草稿随运行提交；再填一项不颠倒顺序', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('React', React)
  const rootEl = document.createElement('div')
  const root = createRoot(rootEl)
  const changed = vi.fn()
  try {
    await act(async () => root.render(<PortInputField projectId="p" value={null} onChange={changed}
      port={{ id: 'in-text', name: '文本', dir: 'in', type: 'text', cardinality: 'many', required: true, description: '文本输入' }} />))
    const field = rootEl.querySelector('textarea')!
    const add = Array.from(rootEl.querySelectorAll('button')).find((button) => button.textContent === '再填一项')!
    expect(add.disabled).toBe(true)
    const fill = async (text: string): Promise<void> => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text)
        field.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    await fill('第一项')
    expect(changed).toHaveBeenLastCalledWith({ kind: 'text', text: '第一项' }, 'ready')
    await act(async () => add.click())
    await fill('第二项')
    expect(changed).toHaveBeenLastCalledWith({ kind: 'ordered', values: [
      { kind: 'text', text: '第一项' }, { kind: 'text', text: '第二项' }
    ] }, 'ready')
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})
