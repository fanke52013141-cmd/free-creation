import type { FocusEvent, KeyboardEvent } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { growthOffset } from '../src/renderer/src/canvas/reveal-node-growth'
import { blurNodeDraft, finishNodeDraft } from '../src/renderer/src/nodes/specs/bodies/node-draft'

describe('D07 只为当前编辑增高的节点预留可见操作区', () => {
  const view = { left: 0, right: 1024, top: 0, bottom: 650 }
  const node = { left: 342, right: 682, top: 197, bottom: 497 }
  const dock = { left: 175, right: 849, top: 590, bottom: 644 }

  it('增高到 480 时仅上移超出工具坞的距离及 8px 留白', () => {
    expect(growthOffset(node, view, [dock], 180)).toBe(95)
    expect(growthOffset(node, view, [{ ...dock, right: 300 }], 180)).toBe(35)
    expect(growthOffset(node, view, [dock], 50)).toBe(0)
  })

  it('不挪动视窗外的节点或正在缩小的节点，也不把卡片顶部推到屏幕外', () => {
    expect(growthOffset({ ...node, top: 700, bottom: 1000 }, view, [dock], 100)).toBe(0)
    expect(growthOffset({ ...node, left: 1030, right: 1370 }, view, [dock], 100)).toBe(0)
    expect(growthOffset(node, view, [dock], -1)).toBe(0)
    expect(growthOffset(node, view, [dock], 500)).toBe(189)
  })
})

describe('D12 文本、JSON、结构数据和代码的保存 / 取消', () => {
  function keyEvent(key: string, composing = false): KeyboardEvent<HTMLTextAreaElement> {
    return {
      key,
      currentTarget: Object.assign(new EventTarget(), { dataset: {} }),
      nativeEvent: { isComposing: composing },
      preventDefault: vi.fn(),
      stopPropagation: vi.fn()
    } as unknown as KeyboardEvent<HTMLTextAreaElement>
  }

  it('Esc 先标记取消再退出，同步失焦也不会写回旧闭包的草稿', () => {
    const event = keyEvent('Escape')
    const save = vi.fn()
    const cancel = vi.fn(() =>
      blurNodeDraft(event as unknown as FocusEvent<HTMLTextAreaElement>, save)
    )
    expect(finishNodeDraft(event, cancel, save)).toBe(true)
    expect(cancel).toHaveBeenCalledOnce()
    expect(save).not.toHaveBeenCalled()
    expect(event.stopPropagation).toHaveBeenCalledOnce()
  })

  it.each(['ctrlKey', 'metaKey'] as const)('%s + Enter 与随后的失焦只保存一次', (modifier) => {
    const event = keyEvent('Enter')
    Object.assign(event, { [modifier]: true })
    const save = vi.fn()
    const cancel = vi.fn()
    expect(finishNodeDraft(event, cancel, save)).toBe(true)
    blurNodeDraft(event as unknown as FocusEvent<HTMLTextAreaElement>, save)
    expect(save).toHaveBeenCalledOnce()
    expect(cancel).not.toHaveBeenCalled()
  })

  it('校验未通过且编辑器留在原处时，纠正输入后失焦仍提交', () => {
    const event = keyEvent('Enter')
    Object.assign(event, { ctrlKey: true })
    const validate = vi.fn()
    finishNodeDraft(event, vi.fn(), validate)
    expect(validate).toHaveBeenCalledOnce()
    event.currentTarget.dispatchEvent(new Event('input'))
    blurNodeDraft(event as unknown as FocusEvent<HTMLTextAreaElement>, validate)
    expect(validate).toHaveBeenCalledTimes(2)
  })

  it('输入法合成期间的 Esc 不关闭编辑器，普通换行不提前保存，失焦仍保存', () => {
    const composing = keyEvent('Escape', true)
    const ordinary = keyEvent('Enter')
    const save = vi.fn()
    const cancel = vi.fn()
    expect(finishNodeDraft(composing, cancel, save)).toBe(true)
    expect(composing.preventDefault).not.toHaveBeenCalled()
    expect(finishNodeDraft(ordinary, cancel, save)).toBe(false)
    expect(cancel).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    blurNodeDraft(ordinary as unknown as FocusEvent<HTMLTextAreaElement>, save)
    expect(save).toHaveBeenCalledOnce()
  })
})
