// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FlowAgentView } from '@shared/agent-flow/desktop-tasks'
import {
  currentFlowAgentInspection,
  subscribeFlowAgentInspection
} from '@renderer/canvas/flow-agent-inspection'

const subscriptions: (() => void)[] = []
const track = (project: string, node: string, fn = vi.fn()): void => {
  subscriptions.push(subscribeFlowAgentInspection(project, node, fn))
}
const put = (task: FlowAgentView): void => {
  window.dispatchEvent(new CustomEvent('canvas-agent-task-updated', {
    detail: { projectId: 'p', nodeId: 'owner', task }
  }))
}
const running: FlowAgentView = {
  state: 'running', taskId: 'A', waitKind: null, waitRevision: 0,
  children: [], decisions: 0, tools: 0
}
const completed: FlowAgentView = { ...running, state: 'completed' }
const flush = async (): Promise<void> => {
  for (let n = 0; n < 4; n++) await Promise.resolve()
}

afterEach(() => {
  subscriptions.splice(0).forEach((off) => off())
  vi.unstubAllGlobals()
})

describe('shared Flow owner inspection', () => {
  it('coalesces all children, settings and the owner card into one read per owner', async () => {
    const inspect = vi.fn().mockResolvedValue({ ok: true, data: running })
    vi.stubGlobal('api', { inspectFlowAgent: inspect })
    for (let n = 0; n < 20; n++) track('p', 'owner')
    expect(currentFlowAgentInspection('p', 'owner').status).toBe('checking')
    await flush()
    expect(inspect).toHaveBeenCalledTimes(1)
    expect(currentFlowAgentInspection('p', 'owner')).toEqual({ status: 'available', task: running })
    // A duplicate node id in a different project must not reuse a previous project's ownership.
    track('other', 'owner')
    await flush()
    expect(inspect.mock.calls).toEqual([
      [{ projectId: 'p', nodeId: 'owner' }],
      [{ projectId: 'other', nodeId: 'owner' }]
    ])
  })

  it('holds an active owner until its latest authoritative terminal read', async () => {
    const inspect = vi.fn().mockResolvedValueOnce({ ok: true, data: running })
    const delayed = Promise.withResolvers<{ ok: true; data: FlowAgentView }>()
    inspect.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce({ ok: true, data: running })
      .mockRejectedValueOnce(new Error('read unavailable')).mockResolvedValueOnce({ ok: true, data: completed })
    vi.stubGlobal('api', { inspectFlowAgent: inspect })
    track('p', 'owner')
    await flush()
    put(completed)
    expect(currentFlowAgentInspection('p', 'owner').task?.state).toBe('running')
    put(running)
    delayed.resolve({ ok: true, data: completed })
    await flush()
    expect(currentFlowAgentInspection('p', 'owner').task?.state).toBe('running')
    put(completed)
    await flush()
    expect(currentFlowAgentInspection('p', 'owner')).toMatchObject({
      status: 'unavailable', task: { state: 'running' }
    })
    put(completed)
    await flush()
    expect(currentFlowAgentInspection('p', 'owner')).toEqual({ status: 'available', task: completed })
  })
})
