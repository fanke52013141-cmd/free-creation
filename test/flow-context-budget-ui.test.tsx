// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Editor } from 'tldraw'
import { expect, it, vi } from 'vitest'
import { FlowOverviewPanel } from '@renderer/canvas/FlowOverviewPanel'

const { submit } = vi.hoisted(() => ({ submit: vi.fn(async () => ({ ok: true })) }))
vi.mock('tldraw', () => ({ createShapeId: (id: string) => 'shape:' + id }))
vi.mock('@renderer/canvas/flow-build-actions', () => ({}))
vi.mock('@renderer/canvas/flow-pi-readiness', () => ({ declaredFlowPiIssues: () => [] }))
vi.mock('@renderer/canvas/use-computed-value', () => ({ useComputedValue: (_name: string, get: () => unknown) => get() }))
vi.mock('@renderer/canvas/flow-controls', () => ({
  useFlowCoordinator: () => ({ coordinator: { nodeId: 'main', title: '主控' } }),
  useFlowDispatchBusy: () => false, flowDispatchAction: () => null, continueObservedFlow: submit
}))
vi.mock('@renderer/canvas/use-flow-run-readout', () => ({ useFlowRunReadout: () => ({
  overview: { projectId: 'p', nodeId: 'main', taskId: 'run', state: 'waiting', phase: 'waiting', revision: 7,
    waitRevision: 3, goal: '改短', paused: false, code: 'FLOW_CONTEXT_OVER_BUDGET', children: [], reviews: [], staleNodeIds: [], events: [],
    contextMaterialWait: { stageKey: 'cap', limitBytes: 1024, retainedBytes: 402, waitRevision: 3 } },
  refreshFailed: false, loaded: true
}) }))

it('counts retained bytes, UTF-8 and JSON escaping; disables +1, admits exact budget with the observed wait', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('React', React)
  const editor = { getCurrentPageShapes: () => [
    { id: 'main', type: 'node-card', props: { nodeType: 'agent', config: '{"role":"coordinator"}' } }
  ] } as unknown as Editor
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(async () => root.render(<FlowOverviewPanel editor={editor} projectId="p" onClose={() => {}} />))
    const field = host.querySelector('textarea')!
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent === '提交材料并继续')!
    const budget = host.querySelector('#flow-material-budget')!
    const fill = async (text: string): Promise<void> => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text)
        field.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    expect(button.disabled).toBe(true)
    await fill('a'.repeat(800))
    expect(budget.textContent).toContain('1204 / 1024')
    expect(budget.textContent).toContain('其他输入 402 字节')
    expect(button.disabled).toBe(true)
    const unicode = '中🦊"\n\\字'
    // Use Node's independent Buffer encoder, not the helper under test.
    const exact = unicode + 'a'.repeat(622 - Buffer.byteLength(JSON.stringify(unicode), 'utf8'))
    await fill(exact + 'a')
    expect(budget.textContent).toContain('1025 / 1024')
    await act(async () => button.click())
    expect(submit).not.toHaveBeenCalled()
    await fill(exact)
    expect(budget.textContent).toContain('1024 / 1024')
    expect(button.disabled).toBe(false)
    await act(async () => button.click())
    expect(submit).toHaveBeenCalledTimes(1)
    expect(submit.mock.calls[0]).toEqual([editor, 'p', 'main', expect.objectContaining({ waitRevision: 3 }),
      expect.any(Function), { material: exact, materialWaitRevision: 3 }])
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})
