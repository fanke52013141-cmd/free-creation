// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppSelect } from '../src/renderer/src/components/AppSelect'

describe('AppSelect', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
    HTMLElement.prototype.scrollIntoView = vi.fn()
    HTMLElement.prototype.hasPointerCapture = vi.fn(() => false)
    HTMLElement.prototype.setPointerCapture = vi.fn()
    HTMLElement.prototype.releasePointerCapture = vi.fn()
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    document.body
      .querySelectorAll('[data-radix-popper-content-wrapper]')
      .forEach((node) => node.remove())
  })

  it('renders the options in a body portal and keeps empty option values selectable', async () => {
    const onChange = vi.fn()
    const select = createElement(
      AppSelect,
      { value: '', onChange },
      createElement('option', { value: '' }, '选择模型'),
      createElement('option', { value: 'model-a' }, '模型 A')
    ) as ReactElement

    await act(async () => root.render(select))
    const trigger = container.querySelector('button')
    expect(trigger).not.toBeNull()

    await act(async () => {
      trigger?.focus()
      trigger?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }))
    })

    const listbox = document.body.querySelector('[role="listbox"]')
    expect(listbox).not.toBeNull()
    expect(listbox ? container.contains(listbox) : false).toBe(false)
    expect(
      Array.from(listbox?.querySelectorAll('[role="option"]') ?? []).map((item) => item.textContent)
    ).toEqual(['选择模型', '模型 A'])

    await act(async () => {
      listbox?.querySelectorAll('[role="option"]')[1]?.dispatchEvent(
        new MouseEvent('click', { bubbles: true })
      )
    })

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ target: { value: 'model-a' }, currentTarget: { value: 'model-a' } })
    )
  })

  it('点击下拉外部立即关闭（画布与节点会拦截冒泡，必须用捕获阶段监听）', async () => {
    const select = createElement(
      AppSelect,
      {},
      createElement('option', { value: 'a' }, '选项 A'),
      createElement('option', { value: 'b' }, '选项 B')
    ) as ReactElement

    await act(async () => root.render(select))
    const trigger = container.querySelector('button')

    await act(async () => {
      trigger?.focus()
      trigger?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }))
    })
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull()

    // 模拟点击画布空白：pointerdown 的目标在触发器与下拉内容之外。
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    })
    expect(document.body.querySelector('[role="listbox"]')).toBeNull()
  })

  it('关闭态触发器只显示一行，title 提供完整文案（长模型名不再换行）', async () => {
    const longName = 'ToAPIS · gpt-image-2.6-sunburst-official'
    const select = createElement(
      AppSelect,
      { value: 'long' },
      createElement('option', { value: 'long' }, longName),
      createElement('option', { value: 'short' }, '短模型')
    ) as ReactElement

    await act(async () => root.render(select))
    const trigger = container.querySelector('button')
    expect(trigger?.getAttribute('title')).toBe(longName)
    expect(trigger?.querySelector('span')?.textContent).toBe(longName)
  })

  it.each(['next-control', 'removed-control', 'no-next-control'] as const)(
    'restores focus only when the closing select still owns it (%s)',
    async (scenario) => {
      // Radix defers the closing focus restoration. Freeze timers so the next
      // control can obtain focus before that callback, without any timing guess.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const checkbox = document.createElement('input')
      checkbox.type = 'checkbox'
      document.body.append(checkbox)
      try {
        const select = createElement(
          AppSelect,
          {},
          createElement('option', { value: 'a' }, '选项 A'),
          createElement('option', { value: 'b' }, '选项 B')
        ) as ReactElement
        await act(async () => root.render(select))
        const trigger = container.querySelector('button')
        await act(async () => {
          trigger?.focus()
          trigger?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }))
        })
        const option = document.body.querySelectorAll<HTMLElement>('[role="option"]')[1]
        expect(option).toBeDefined()
        await act(async () => {
          option.focus()
          option.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        })
        expect(document.body.querySelector('[role="listbox"]')).toBeNull()

        if (scenario !== 'no-next-control') {
          checkbox.focus()
          expect(document.activeElement).toBe(checkbox)
        }
        if (scenario === 'removed-control') checkbox.remove()
        await act(async () => vi.advanceTimersByTimeAsync(1))
        expect(document.activeElement).toBe(scenario === 'next-control' ? checkbox : trigger)
      } finally {
        checkbox.remove()
        vi.useRealTimers()
      }
    }
  )

  it('点击下拉内部不会关闭', async () => {
    const select = createElement(
      AppSelect,
      {},
      createElement('option', { value: 'a' }, '选项 A'),
      createElement('option', { value: 'b' }, '选项 B')
    ) as ReactElement

    await act(async () => root.render(select))
    const trigger = container.querySelector('button')

    await act(async () => {
      trigger?.focus()
      trigger?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }))
    })
    const listbox = document.body.querySelector('[role="listbox"]')
    expect(listbox).not.toBeNull()

    await act(async () => {
      listbox?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    })
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull()
  })
})
