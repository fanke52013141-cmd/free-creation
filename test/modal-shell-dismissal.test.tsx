// @vitest-environment jsdom
import * as React from 'react'
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ModalShell } from '@renderer/components/ModalShell'

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})
function mounted() {
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog).toBeTruthy()
  return { dialog, overlay: dialog.parentElement! }
}
function pointer(target: HTMLElement, type: string): boolean {
  return target.dispatchEvent(
    new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, detail: 1 })
  )
}
function tap(target: HTMLElement): void {
  pointer(target, 'pointerdown')
  pointer(target, 'pointerup')
  pointer(target, 'click')
}
function escape(target: HTMLElement): void {
  target.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  )
}

describe('公共弹窗的实际遮罩手势', () => {
  it('内容保持可点击，指针不串到画布，直接点击遮罩只关闭一次', () => {
    const content = vi.fn()
    const close = vi.fn()
    const underlying = vi.fn()
    window.addEventListener('pointerdown', underlying)
    window.addEventListener('click', underlying)
    try {
      act(() =>
        root.render(
          <ModalShell title="工作台" onClose={close}>
            <button onClick={content}>内部操作</button>
          </ModalShell>
        )
      )
      const { dialog, overlay } = mounted()
      const button = dialog.querySelectorAll('button')[1]
      act(() => tap(button))
      expect(content).toHaveBeenCalledTimes(1)
      expect(close).not.toHaveBeenCalled()
      act(() => tap(overlay))
      expect(close).toHaveBeenCalledTimes(1)
      expect(underlying).not.toHaveBeenCalled()
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      expect(underlying).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('pointerdown', underlying)
      window.removeEventListener('click', underlying)
    }
  })

  it('从正文拖到遮罩、指针取消都不是直接点击，随后的正常遮罩单击正常关闭', () => {
    const close = vi.fn()
    act(() =>
      root.render(
        <ModalShell title="工作台" onClose={close}>
          <button onPointerDown={(event) => event.stopPropagation()}>拖动标注</button>
        </ModalShell>
      )
    )
    const { dialog, overlay } = mounted()
    const button = dialog.querySelectorAll('button')[1]
    act(() => {
      pointer(button, 'pointerdown')
      pointer(overlay, 'pointerup')
      pointer(overlay, 'click')
    })
    expect(close).not.toHaveBeenCalled()
    act(() => {
      pointer(overlay, 'pointerdown')
      pointer(overlay, 'pointercancel')
      pointer(overlay, 'pointerup')
      pointer(overlay, 'click')
    })
    expect(close).not.toHaveBeenCalled()
    act(() => tap(overlay))
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('忙碌时遮罩、Esc 和关闭钮均不能关闭；禁用遮罩时关闭钮仍可用', () => {
    const close = vi.fn()
    const render = (closeDisabled: boolean, closeOnOverlay: boolean) =>
      act(() =>
        root.render(
          <ModalShell
            title="工作台"
            onClose={close}
            closeDisabled={closeDisabled}
            closeOnOverlay={closeOnOverlay}
          >
            <input aria-label="内容" />
          </ModalShell>
        )
      )
    render(true, true)
    const { dialog, overlay } = mounted()
    const closeButton = dialog.querySelector('button')!
    act(() => {
      tap(overlay)
      closeButton.click()
      escape(dialog)
    })
    expect(closeButton.disabled).toBe(true)
    expect(close).not.toHaveBeenCalled()
    render(false, false)
    act(() => tap(overlay))
    expect(closeButton.disabled).toBe(false)
    expect(close).not.toHaveBeenCalled()
    act(() => closeButton.click())
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('子确认窗优先接管背景与 Esc；退出后焦点归还母窗入口', async () => {
    function Nested() {
      const [child, setChild] = useState(false)
      const [parent, setParent] = useState(true)
      return parent ? (
        <ModalShell title="工作台" onClose={() => setParent(false)}>
          <button id="open-confirm" onClick={() => setChild(true)}>
            打开确认
          </button>
          {child && (
            <ModalShell title="确认" layer="confirm" onClose={() => setChild(false)}>
              保留草稿
            </ModalShell>
          )}
        </ModalShell>
      ) : null
    }
    act(() => root.render(<Nested />))
    const { dialog, overlay } = mounted()
    await vi.waitFor(() => expect(document.activeElement).toBe(dialog))
    const trigger = dialog.querySelector<HTMLButtonElement>('#open-confirm')!
    trigger.focus()
    act(() => trigger.click())
    const confirm = document.querySelector<HTMLElement>(
      '.modal-shell-overlay--confirm [role="dialog"]'
    )!
    await vi.waitFor(() => expect(document.activeElement).toBe(confirm))
    act(() => {
      tap(overlay)
      dialog.querySelector('button')!.click()
    })
    expect(dialog.isConnected).toBe(true)
    expect(confirm.isConnected).toBe(true)
    act(() => escape(confirm))
    expect(confirm.isConnected).toBe(false)
    expect(dialog.isConnected).toBe(true)
    expect(document.activeElement).toBe(trigger)
    act(() => tap(overlay))
    expect(dialog.isConnected).toBe(false)
  })
})
