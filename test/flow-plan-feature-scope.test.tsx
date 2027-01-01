// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { usePlanFeature } from '@renderer/canvas/use-plan-feature'

it('a closed project, reopened scope, or late feature reply cannot reveal the plan controls', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const pending: Array<{ id: string; finish: (enabled: boolean) => void }> = []
  vi.stubGlobal('api', { flowStageFeature: ({ projectId }: { projectId: string }) =>
    new Promise(resolve => pending.push({ id: projectId, finish: enabled => resolve({ ok: true, data: { enabled } }) })) })
  const container = document.createElement('div')
  const root = createRoot(container)
  function View({ id, observe }: { id: string; observe: boolean }): string {
    return usePlanFeature(id, observe) ? 'enabled' : 'disabled'
  }
  const draw = (id: string, observe = true) => act(async () => root.render(createElement(View, { id, observe })))
  try {
    await draw('')
    expect(container.textContent).toBe('disabled')
    expect(pending).toHaveLength(0)
    await draw('a')
    await act(async () => pending[0].finish(true))
    expect(container.textContent).toBe('enabled')
    await draw('b')
    expect(container.textContent).toBe('disabled')
    await draw('a')
    expect(container.textContent).toBe('disabled')
    expect(pending.map(x => x.id)).toEqual(['a', 'b', 'a'])
    await act(async () => pending[1].finish(true))
    expect(container.textContent).toBe('disabled')
    await act(async () => pending[2].finish(true))
    expect(container.textContent).toBe('enabled')
    await draw('a', false)
    await draw('a')
    expect(container.textContent).toBe('disabled')
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(pending.map(x => x.id)).toEqual(['a', 'b', 'a', 'a', 'a'])
    await act(async () => pending[4].finish(false))
    await act(async () => pending[3].finish(true))
    expect(container.textContent).toBe('disabled')
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})
