// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { FlowAgentView } from '@shared/agent-flow/desktop-tasks'
import type { NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { AgentTaskControls } from '@renderer/nodes/specs/AgentTaskControls'

vi.mock('tldraw', () => ({ useEditor: () => ({}) }))
vi.mock('@renderer/canvas/NodePresentation', () => ({
  NodePrimaryButton: (props: {
    'data-agent-action'?: string
    disabled?: boolean
    onClick?: React.MouseEventHandler<HTMLButtonElement>
    children?: React.ReactNode
  }) => <button type="button" data-agent-action={props['data-agent-action']}
    disabled={props.disabled} onClick={props.onClick}>{props.children}</button>
}))
const scope = vi.hoisted(() => ({
  projectId: 'flow-proof',
  engine: undefined as 'queued' | 'running' | undefined
}))
vi.mock('@renderer/stores/app', () => ({ useAppStore: () => scope.projectId }))
vi.mock('@renderer/stores/flowFocus', () => ({ useFlowFocusStore: () => false }))
vi.mock('@renderer/stores/nodePanel', () => ({ useNodePanelStore: {} }))
vi.mock('@renderer/engine/resource-queue', () => ({ useResourceQueue: () => scope.engine }))
vi.mock('@renderer/engine/executor', () => ({ runNodeManually: vi.fn() }))
vi.mock('@renderer/canvas/flow-asset-actions', () => ({ ensureCanvasSaved: vi.fn() }))
vi.mock('@renderer/engine/agent-model-preflight', () => ({ preflightAgentDecisionModels: vi.fn() }))
vi.mock('@renderer/canvas/flow-pi-readiness', () => ({ declaredFlowPiIssues: vi.fn() }))

const done: FlowAgentView = {
  taskId: 'trusted-current',
  state: 'completed',
  waitKind: null,
  waitRevision: 0,
  children: [{ nodeId: 'child', taskId: 'child-task', state: 'completed' }],
  decisions: 2,
  tools: 1
}
const inspect = vi.fn()
const readWorkbench = vi.fn()
const controlDispatch = vi.fn()
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  scope.projectId = 'flow-proof'
  scope.engine = undefined
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  inspect.mockReset()
  readWorkbench.mockReset()
  controlDispatch.mockReset()
  vi.stubGlobal('api', { inspectFlowAgent: inspect, flowAgentCollaboration: readWorkbench, controlFlowDispatch: controlDispatch })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})
function badge() {
  const status = container.querySelector('[data-agent-phase]')
  return {
    phase: status?.getAttribute('data-agent-phase'),
    label: status?.querySelector('strong')?.textContent
  }
}
async function mount(role: 'specialist' | 'coordinator', task: FlowAgentView) {
  const shape = {
    type: 'node-card',
    id: 'shape:root',
    props: { nodeType: 'agent', config: JSON.stringify({ role }) },
    // An existing saved result must never become proof for a newer task.
    meta: { nodeResult: JSON.stringify({ schemaVersion: 1, taskId: 'old', outputs: {} }) }
  } as NodeCardShape
  inspect.mockResolvedValue({ ok: true, data: task })
  await act(async () => root.render(<AgentTaskControls shape={shape} />))
  expect(inspect).toHaveBeenCalledWith({ projectId: 'flow-proof', nodeId: 'shape:root' })
  expect(readWorkbench).not.toHaveBeenCalled()
}

it('describes coordinator completion as workflow completion, never as formal asset delivery', async () => {
  await mount('coordinator', done)
  expect(badge()).toEqual({ phase: 'finished', label: '流程已完成' })
})
it('does not infer coordinator completion from a role change and an old specialist projection', async () => {
  await mount('coordinator', { ...done, children: undefined })
  expect(badge()).toEqual({ phase: 'finished', label: '执行已结束' })
})
it('never upgrades a completed specialist without a delivery proof', async () => {
  await mount('specialist', { ...done, children: undefined })
  expect(badge()).toEqual({ phase: 'finished', label: '执行已结束' })
})
it.each([
  ['waiting', 'reconcile', 'external-unknown', '外部执行结果待核对'],
  ['blocked', null, 'blocked', '已停滞，待核对'],
  ['cancelled', null, 'cancelled', '已停止'],
  ['failed', null, 'failed', '执行失败']
] as const)('does not show a %s coordinator as complete', async (state, waitKind, phase, label) => {
  await mount('coordinator', { ...done, state, waitKind })
  expect(badge()).toEqual({ phase, label })
})

it('does not promote a completion hint while inspection is pending or superseded', async () => {
  const blocked = { ...done, state: 'blocked' as const }
  await mount('coordinator', blocked)
  const delayed = Promise.withResolvers<{ ok: true; data: FlowAgentView }>()
  inspect.mockReturnValueOnce(delayed.promise)
  const notify = (task: FlowAgentView) =>
    window.dispatchEvent(
      new CustomEvent('canvas-agent-task-updated', {
        detail: { projectId: 'flow-proof', nodeId: 'shape:root', task }
      })
    )
  await act(async () => {
    notify(done)
  })
  expect(badge().label).not.toBe('流程已完成')
  await act(async () => {
    notify(blocked)
  })
  await act(async () => {
    delayed.resolve({ ok: true, data: done })
  })
  expect(badge()).toEqual({ phase: 'blocked', label: '已停滞，待核对' })
  expect(inspect).toHaveBeenCalledTimes(3)
  expect(readWorkbench).not.toHaveBeenCalled()
})

it.each([
  ['project', 'other-project', 'shape:root'],
  ['node', 'flow-proof', 'shape:other']
] as const)(
  'discards an old %s completion and clears the prior badge before new inspection',
  async (_, projectId, nodeId) => {
    const oldPoll = Promise.withResolvers<{ ok: true; data: FlowAgentView }>()
    const newPoll = Promise.withResolvers<{ ok: true; data: FlowAgentView }>()
    await mount('coordinator', done)
    expect(badge().label).toBe('流程已完成')
    inspect.mockReturnValueOnce(oldPoll.promise).mockReturnValueOnce(newPoll.promise)
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('canvas-agent-task-updated', {
          detail: { projectId: 'flow-proof', nodeId: 'shape:root', task: done }
        })
      )
    })
    scope.projectId = projectId
    const shape = {
      type: 'node-card',
      id: nodeId,
      props: { nodeType: 'agent', config: JSON.stringify({ role: 'coordinator' }) },
      meta: {}
    } as NodeCardShape
    await act(async () => root.render(<AgentTaskControls shape={shape} />))
    expect(inspect).toHaveBeenLastCalledWith({ projectId, nodeId })
    expect(badge().label).toBeUndefined()
    await act(async () => {
      newPoll.resolve({ ok: true, data: { ...done, taskId: 'new', state: 'blocked' } })
    })
    expect(badge().phase).toBe('blocked')
    await act(async () => {
      oldPoll.resolve({ ok: true, data: done })
    })
    expect(badge()).toEqual({ phase: 'blocked', label: '已停滞，待核对' })
    expect(inspect).toHaveBeenCalledTimes(3)
    expect(readWorkbench).not.toHaveBeenCalled()
  }
)


it('shows distinct pause/stop after host admission, then an explicit continuation without approval', async () => {
  const shape = {
    type: 'node-card',
    id: 'shape:root',
    props: { nodeType: 'agent', config: JSON.stringify({ role: 'coordinator' }) },
    meta: {}
  } as NodeCardShape
  const render = () => act(async () => root.render(<AgentTaskControls shape={shape} />))
  const button = (action: string) =>
    container.querySelector<HTMLButtonElement>(`button[data-agent-action="${action}"]`)
  const running: FlowAgentView = {
    ...done, state: 'running', waitRevision: 3, paused: false, children: []
  }
  scope.engine = 'queued'
  inspect.mockResolvedValue({ ok: true, data: null })
  await render()
  expect(button('stop')?.textContent).toBe('停止任务')
  expect(button('pause')).toBeNull()
  expect(inspect).toHaveBeenCalledTimes(1)
  expect(controlDispatch).not.toHaveBeenCalled()

  scope.engine = 'running'
  inspect.mockResolvedValue({ ok: true, data: running })
  await render()
  const pause = button('pause')
  expect(pause?.textContent).toBe('暂停派发')
  expect(pause?.disabled).toBe(false)
  expect(button('stop')?.disabled).toBe(false)
  expect(pause).not.toBe(button('stop'))

  const pauseReceipt = { ...running, paused: true }
  inspect.mockResolvedValue({ ok: true, data: pauseReceipt })
  controlDispatch.mockResolvedValue({ ok: true, data: pauseReceipt })
  await act(async () => pause?.click())
  expect(controlDispatch).toHaveBeenCalledExactlyOnceWith({
    action: 'pause', projectId: 'flow-proof', nodeId: 'shape:root',
    expectedTaskId: running.taskId, expectedState: 'running', expectedWaitRevision: 3
  })

  inspect.mockResolvedValue({ ok: true, data: { ...pauseReceipt, state: 'waiting', waitReason: 'paused' } })
  scope.engine = undefined
  await act(async () => {
    root.render(<AgentTaskControls shape={shape} />)
    window.dispatchEvent(new Event('canvas-agent-task-updated'))
  })
  expect(button('primary')?.textContent).toBe('继续执行')
  expect(button('stop')?.textContent).toBe('停止任务')
  expect(button('primary')).not.toBe(button('stop'))
  expect(container.textContent).not.toContain('确认并继续')
  expect(controlDispatch).toHaveBeenCalledTimes(1)
})
