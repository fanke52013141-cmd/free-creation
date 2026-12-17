// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FlowPiSkillAuthorization } from '../src/renderer/src/capabilities/FlowPiSkillAuthorization'

type ReadResult =
  | { ok: true; data: { state: 'authorized' | 'authorization-required' } }
  | { ok: false; error: { message: string } }

function pendingRead(): { promise: Promise<ReadResult>; resolve: (result: ReadResult) => void } {
  let resolve!: (result: ReadResult) => void
  const promise = new Promise<ReadResult>((done) => { resolve = done })
  return { promise, resolve }
}

afterEach(() => vi.unstubAllGlobals())

describe('固定 Pi 内容授权主动读取', () => {
  it('does not read a collapsed panel and ignores a stale reply after switching nodes', async () => {
    vi.stubGlobal('React', React)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const old = pendingRead()
    const current = pendingRead()
    const inspect = vi.fn(({ nodeId }: { nodeId: string }) => nodeId === 'shape:older'
      ? old.promise : current.promise)
    vi.stubGlobal('api', { manageFlowPiSkillGrant: inspect })
    const wrapper = document.createElement('div')
    document.body.append(wrapper)
    const root = createRoot(wrapper)
    const render = (nodeId: string): React.JSX.Element => <FlowPiSkillAuthorization
      scope={{ projectId: 'demo', coordinatorNodeId: 'shape:flow', nodeId }}
      methodKey="pinned-method"
      frozen={false} />
    try {
      await act(async () => root.render(render('shape:older')))
      expect(inspect).not.toHaveBeenCalled()
      const details = wrapper.querySelector('details')!
      // Simulate a single native details toggle; avoid jsdom also queuing its own second event.
      Object.defineProperty(details, 'open', { configurable: true, value: true })
      await act(async () => details.dispatchEvent(new Event('toggle')))
      expect(inspect.mock.calls.map(([x]) => x.nodeId)).toEqual(['shape:older'])
      await act(async () => root.render(render('shape:current')))
      expect(inspect.mock.calls.map(([x]) => x.nodeId)).toEqual(['shape:older', 'shape:current'])
      await act(async () => current.resolve({ ok: false, error: { message: '当前授权无法读取' } }))
      expect(details.textContent).toContain('当前授权无法读取')
      await act(async () => old.resolve({ ok: true, data: { state: 'authorized' } }))
      expect(details.textContent).toContain('当前授权无法读取')
      expect(details.querySelector('[data-flow-pi-grant-state="authorized"]')).toBeNull()
      Object.defineProperty(details, 'open', { configurable: true, value: false })
      await act(async () => details.dispatchEvent(new Event('toggle')))
      expect(inspect).toHaveBeenCalledTimes(2)
    } finally {
      await act(async () => root.unmount())
      wrapper.remove()
    }
  })
})
