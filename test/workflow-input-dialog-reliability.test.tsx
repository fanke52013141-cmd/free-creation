// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeAll, afterAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { PortDecl } from '@shared/types'
import { WorkflowInputsSchema } from '@shared/agent-access/run-ops'
import { WorkflowInputsDialog } from '@renderer/canvas/WorkflowInputsDialog'
import { usePendingInputs } from '@renderer/stores/workflowInput'
import { expandFormInput } from '@renderer/engine/workflow-inputs'

const nodeId = 'shape:flow'
const basePort: PortDecl = {
  id: 'in-ref',
  name: '参考图',
  type: 'image',
  required: true,
  cardinality: 'one',
  dir: 'in',
  description: ''
}
const med = (mediaId: string) => ({ kind: 'media' as const, mediaId })
let host: HTMLDivElement, root: ReturnType<typeof createRoot>
let pending: Map<string, (r: unknown) => void>
let submitImport: ReturnType<typeof vi.fn>
const refresh = vi.hoisted(() => vi.fn(() => Promise.resolve()))
vi.mock('@renderer/stores/media', () => ({ useMediaStore: { getState: () => ({ refresh }) } }))
const listAPI: Pick<typeof window.api, 'importMediaBuffer'> = {
  importMediaBuffer: (args) => submitImport(args)
}
const button = () =>
  document.querySelector<HTMLButtonElement>('button[form="workflow-inputs-form"]')!
const submit = () =>
  document
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
function mountPort(overrides: Partial<PortDecl> = {}) {
  const finish = vi.fn(),
    port = { ...basePort, ...overrides }
  act(() =>
    usePendingInputs.setState({
      request: {
        id: crypto.randomUUID(),
        projectId: 'project',
        gaps: [{ nodeId, title: '节点流', port }],
        onCancel: () => () => {},
        finish
      }
    })
  )
  return finish
}
async function choose(...files: Array<string | { name: string; size: number }>) {
  const input = document.querySelector<HTMLInputElement>('input[type=file]')!
  const fake = files.map((f) => {
    const name = typeof f === 'string' ? f : f.name
    const file = new File([name], name, { type: 'image/png' })
    Object.defineProperties(file, {
      arrayBuffer: { value: async () => new Uint8Array([1]).buffer },
      ...(typeof f === 'string' ? {} : { size: { value: f.size } })
    })
    return file
  })
  await act(async () => {
    Object.defineProperty(input, 'files', { configurable: true, value: fake })
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
}
async function arrive(name: string, ok = true) {
  expect(pending.has(name)).toBe(true)
  await act(async () => {
    pending.get(name)!(ok ? { ok: true, data: { id: name, kind: 'image' } } : { ok: false })
    pending.delete(name)
  })
}
function setText(value: string) {
  const el = document.querySelector('textarea')!
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function setKind(label: string) {
  const trigger = document.querySelector<HTMLButtonElement>('[aria-label="输入类型"]')!
  await act(async () => {
    trigger.focus()
    trigger.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }))
  })
  const option = [...document.querySelectorAll('[role=option]')].find(
    (e) => e.textContent === label
  )!
  await act(async () => {
    option.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}
const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
beforeAll(() => {
  // jsdom has no layout/scrolling. Radix focuses real options; only scroll is a no-op.
  if (!originalScroll)
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: () => {}
    })
})
afterAll(() => {
  if (!originalScroll) Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
})
beforeEach(() => {
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  pending = new Map()
  submitImport = vi.fn((args) => new Promise((resolve) => pending.set(args.name, resolve)))
  vi.stubGlobal('api', listAPI)
  act(() => root.render(<WorkflowInputsDialog />))
})
afterEach(() => {
  act(() => {
    usePendingInputs.setState({ request: null })
    root.unmount()
  })
  host.remove()
  vi.unstubAllGlobals()
})
describe('真实运行表单的素材交接', () => {
  it('20轮：A→慢B→快C，B不可覆盖C；待导入强制提交和双击均不重发', async () => {
    for (let i = 0; i < 20; i++) {
      const done = mountPort(),
        a = 'a' + i,
        b = 'b' + i,
        c = 'c' + i
      await choose(a)
      await arrive(a)
      expect(button().disabled).toBe(false)
      await choose(b)
      expect(button().disabled).toBe(true)
      act(() => {
        submit()
      })
      expect(done).not.toHaveBeenCalled()
      await choose(c)
      await arrive(c)
      await arrive(b)
      act(() => {
        submit()
        submit()
      })
      expect(done).toHaveBeenCalledTimes(1)
      expect(done.mock.calls[0][0]).toEqual([{ nodeId, portId: basePort.id, value: med(c) }])
    }
  })
  it('20轮：导入失败或超过200MB，不允许必填/可选端口偷偷用旧图', async () => {
    for (let i = 0; i < 20; i++) {
      const done = mountPort({ required: i % 2 === 0 }),
        a = 'valid' + i,
        b = 'broken' + i
      await choose(a)
      await arrive(a)
      expect(button().disabled).toBe(false)
      await choose(b)
      await arrive(b, false)
      expect(button().disabled).toBe(true)
      act(() => {
        submit()
      })
      expect(done).not.toHaveBeenCalled()
      await choose({ name: 'huge', size: 200 * 1024 * 1024 + 1 })
      expect(pending.has('huge')).toBe(false)
      expect(button().disabled).toBe(true)
      act(() => {
        submit()
      })
      expect(done).not.toHaveBeenCalled()
      act(() => {
        document.querySelector<HTMLButtonElement>('button[aria-label="移除 huge"]')!.click()
      })
      expect(button().disabled).toBe(i % 2 === 0)
      if (i % 2) {
        act(() => {
          submit()
        })
        expect(done).toHaveBeenCalledWith([])
      }
    }
  })
  it('20轮：取消重开，旧请求迟到只属于旧槽位，不污染新弹窗', async () => {
    for (let i = 0; i < 20; i++) {
      const old = mountPort(),
        name = 'old' + i
      await choose(name)
      act(() => {
        ;[...document.querySelectorAll('button')].find((b) => b.textContent === '取消运行')!.click()
      })
      expect(old.mock.calls).toEqual([[null]])
      const fresh = mountPort(),
        other = 'new' + i
      await choose(other)
      await arrive(other)
      await arrive(name)
      act(() => {
        submit()
      })
      expect(fresh).toHaveBeenCalledWith([{ nodeId, portId: basePort.id, value: med(other) }])
    }
  })
  it('真实多图控件按选择顺序提交，允许追加、移除和调整，不按回执顺序或文件名排序', async () => {
    const many = { ...basePort, cardinality: 'many' as const },
      done = mountPort(many)
    expect(document.querySelector<HTMLInputElement>('input[type=file]')!.multiple).toBe(true)
    await choose('人物', '风格')
    await arrive('风格')
    expect(button().disabled).toBe(true)
    await arrive('人物')
    await choose('风格2')
    await arrive('风格2')
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="移除 风格"]')!.click())
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="上移 风格2"]')!.click())
    act(() => {
      submit()
    })
    const [entry] = done.mock.calls[0][0]
    expect(expandFormInput(many, entry.value)).toEqual([med('风格2'), med('人物')])
    expect(() => expandFormInput(basePort, entry.value)).toThrow()
    // Internal projection only: public node.execute continues to reject any new transport shape.
    expect(WorkflowInputsSchema.safeParse([entry]).success).toBe(false)
    expect(WorkflowInputsSchema.safeParse([{ ...entry, value: med('人物') }]).success).toBe(true)
  })
  it('文字切JSON即解析，非法可选JSON也不能被当作省略，空字符串JSON与省略不同', async () => {
    let done = mountPort({ type: 'any', required: false })
    setText('{"镜头":3}')
    await setKind('JSON')
    expect(button().disabled).toBe(false)
    act(() => {
      submit()
    })
    expect(done.mock.calls[0][0][0].value).toEqual({ kind: 'json', data: { 镜头: 3 } })
    done = mountPort({ type: 'any', required: false })
    setText('{')
    await setKind('JSON')
    expect(button().disabled).toBe(true)
    act(() => {
      submit()
    })
    expect(done).not.toHaveBeenCalled()
    setText('""')
    expect(button().disabled).toBe(false)
    act(() => {
      submit()
    })
    expect(done.mock.calls[0][0][0].value).toEqual({ kind: 'json', data: '' })
  })
  it('any/many混合输入：输入另一个类型时，之前的图片与在途的项目仍属于原先位置', async () => {
    const done = mountPort({ type: 'any', cardinality: 'many' })
    await setKind('图片')
    await choose('image-first')
    await setKind('文本')
    setText('caption')
    expect(button().disabled).toBe(true)
    await arrive('image-first')
    expect(button().disabled).toBe(false)
    act(() => {
      submit()
    })
    expect(done.mock.calls[0][0][0].value).toEqual({
      kind: 'ordered',
      values: [med('image-first'), { kind: 'text', text: 'caption' }]
    })
  })
})
