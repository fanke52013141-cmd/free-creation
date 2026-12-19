// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeAll, afterAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { PortDecl } from '@shared/types'
import { WorkflowInputDialog } from '@renderer/canvas/WorkflowInputDialog'
import { WorkflowInputsDialog } from '@renderer/canvas/WorkflowInputsDialog'
import { usePendingInputs } from '@renderer/stores/workflowInput'
import { usePendingInput } from '@renderer/stores/workflowInput'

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
  act(() =>
    root.render(
      <>
        <WorkflowInputsDialog />
        <WorkflowInputDialog />
      </>
    )
  )
})
afterEach(() => {
  act(() => {
    usePendingInput.setState({ request: null })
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
        Array.from(document.querySelectorAll('button'))
          .find((b) => b.textContent === (i % 2 === 0 ? '清除选择' : '跳过此项'))!
          .click()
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
  it('可选首选素材：导入中不能被当作跳过；重选失败后可主动恢复 A', async () => {
    const done = mountPort({ required: false })
    await choose('A')
    expect(button().disabled).toBe(true)
    act(() => {
      submit()
    })
    expect(done).not.toHaveBeenCalled()
    await arrive('A')
    await choose('B')
    await arrive('B', false)
    const restore = [...document.querySelectorAll('button')].find(
      (b) => b.textContent === '使用上一个素材：A'
    )!
    act(() => {
      restore.click()
      submit()
    })
    expect(done.mock.calls).toEqual([[[{ nodeId, portId: basePort.id, value: med('A') }]]])
  })
  it('Native 素材选择也阻塞运行；取消系统选择器不会擅自清空先前成功的值', async () => {
    const done = mountPort({ type: 'audio', required: false })
    const pick = vi.fn<() => Promise<unknown>>()
    let answer: (r: unknown) => void = () => {}
    pick.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve
        })
    )
    vi.stubGlobal('api', { ...listAPI, pickMedia: pick })
    const pickBtn = () =>
      document.querySelector<HTMLButtonElement>('.workflow-input-fieldset button')!
    act(() => pickBtn().click())
    expect(button().disabled).toBe(true)
    await act(async () =>
      answer({
        ok: true,
        data: { assets: [{ id: 'tune', kind: 'audio', name: '配乐' }], errors: [] }
      })
    )
    act(() => pickBtn().click())
    act(() => {
      submit()
    })
    expect(done).not.toHaveBeenCalled()
    await act(async () => answer({ ok: true, data: { assets: [], errors: [] } }))
    act(() => {
      submit()
    })
    expect(done.mock.calls).toEqual([[[{ nodeId, portId: basePort.id, value: med('tune') }]]])
  })
  it('Native 重选失败后再次取消选择器，仍需显式恢复或跳过', async () => {
    const done = mountPort({ type: 'audio', required: false })
    const pick = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        data: { assets: [{ id: 'A', name: 'A', kind: 'audio' }], errors: [] }
      })
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, data: { assets: [], errors: [] } })
    vi.stubGlobal('api', { ...listAPI, pickMedia: pick })
    const open = async () => {
      await act(async () => {
        document.querySelector<HTMLButtonElement>('.workflow-input-fieldset button')!.click()
      })
    }
    await open()
    expect(button().disabled).toBe(false)
    await open()
    expect(button().disabled).toBe(true)
    await open()
    expect(button().disabled).toBe(true)
    act(() => {
      submit()
    })
    expect(done).not.toHaveBeenCalled()
  })
  it('可选文本切 JSON：无效草稿不允许跳过，空字符串 JSON 不等于省略', async () => {
    const done = mountPort({ type: 'any', required: false })
    setText('{')
    await setKind('JSON')
    expect(button().disabled).toBe(true)
    setText('""')
    expect(button().disabled).toBe(false)
    act(() => {
      submit()
    })
    expect(done.mock.calls[0][0][0].value).toEqual({ kind: 'json', data: '' })
  })
  it('单端口兜底表单：B在途不可提交旧A，双击只调用一次', async () => {
    const done = vi.fn()
    act(() =>
      usePendingInput.setState({
        request: {
          id: 'single',
          projectId: 'p',
          title: '图像',
          port: basePort,
          onCancel: () => () => {},
          finish: done
        }
      })
    )
    await choose('A')
    await arrive('A')
    await choose('B')
    act(() => {
      submit()
    })
    expect(done).not.toHaveBeenCalled()
    await arrive('B')
    act(() => {
      submit()
      submit()
    })
    expect(done.mock.calls).toEqual([[med('B')]])
  })
})
