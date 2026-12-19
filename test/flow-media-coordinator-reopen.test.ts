// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { FlowAgentRun, FlowAgentView } from '../src/shared/agent-flow/desktop-tasks'
import { runNodeManually } from '@renderer/engine/executor'
import { useConfirmStore } from '@renderer/stores/confirm'
import { guiWorkflowInputOptions } from '@renderer/stores/workflowInput'
import {
  bindSaveCoordinator,
  buildFlowEditor,
  installWindowApi,
  resetEnginePhase
} from './helpers/flowHarness'
import { registerAllNodeTypes } from './helpers/registerNodes'

const config = {
  schemaVersion: 1,
  role: 'coordinator',
  interactionMode: 'autonomous',
  modelDefinitionId: 'fixture',
  skills: [],
  tools: [{ id: 'agent.dispatch', version: '1' }],
  allowedNodeIds: ['video-a', 'video-b'],
  maxSteps: 8,
  maxParallelTasks: 2,
  relations: []
}
const waiting: FlowAgentView = {
  taskId: 'original-root',
  state: 'waiting',
  waitKind: 'reconcile',
  waitReason: 'active-child',
  waitRevision: 3,
  decisions: 2,
  tools: 1,
  children: [
    { nodeId: 'video-a', taskId: 'original-a', state: 'completed' },
    { nodeId: 'video-b', taskId: 'original-b', state: 'waiting' }
  ]
}
const root = (meta?: Record<string, unknown>) =>
  buildFlowEditor([{ id: 'root', nodeType: 'agent', text: '汇合两个视频任务', config, meta }])
let uninstall: (() => void) | undefined
beforeAll(registerAllNodeTypes)
beforeEach(() => {
  resetEnginePhase()
  bindSaveCoordinator('p')
})
afterEach(() => {
  uninstall?.()
  uninstall = undefined
})

it('reopens a saved coordinator wait and joins its original media branches through the card executor', async () => {
  const send = vi.fn(async (request: FlowAgentRun) => {
    const task: FlowAgentView =
      request.action === 'start'
        ? waiting
        : {
            ...waiting,
            state: 'completed',
            waitKind: null,
            children: waiting.children!.map((c) => ({ ...c, state: 'completed' }))
          }
    return { ok: true, data: { task, outputs: {}, refs: [] } }
  })
  uninstall = installWindowApi({ runFlowAgent: send })
  const first = root()
  const initial = await runNodeManually(first.editor, 'p', [], first.node('root')!.id)
  expect(initial).toMatchObject({ status: 'skipped', waiting: true })
  expect(send.mock.calls[0][0].action).toBe('start')
  // Lose all renderer identities; reopen only what a saved canvas actually carries.
  const saved = JSON.parse(JSON.stringify(first.node('root')!.meta))
  expect(JSON.parse(saved.agentTask)).toMatchObject({ taskId: waiting.taskId, waitRevision: 3 })
  const reopened = root(saved)
  const result = await runNodeManually(reopened.editor, 'p', [], reopened.node('root')!.id)
  expect(result.status).toBe('done')
  expect(send.mock.calls.map(([r]) => r.action)).toEqual(['start', 'continue'])
  expect(send.mock.calls[1][0]).toMatchObject({
    expectedTaskId: 'original-root',
    expectedWaitRevision: 3
  })
  expect(
    JSON.parse(String(reopened.node('root')!.meta.agentTask)).children.map(
      (c: { taskId: string }) => c.taskId
    )
  ).toEqual(['original-a', 'original-b'])
})

it('does not trust old waiting metadata to replay a later request whose receipt was lost', async () => {
  const send = vi.fn(async () => {
    throw new Error('fixture: response channel closed')
  })
  uninstall = installWindowApi({ runFlowAgent: send })
  const first = root({ agentTask: JSON.stringify(waiting) })
  await runNodeManually(first.editor, 'p', [], first.node('root')!.id)
  const saved = JSON.parse(JSON.stringify(first.node('root')!.meta))
  expect(saved.nodeRun).toMatchObject({ status: 'failed', requiresResultCheck: true })
  expect(JSON.parse(saved.agentTask).taskId).toBe('original-root')
  const reopened = root(saved)
  const result = await runNodeManually(reopened.editor, 'p', [], reopened.node('root')!.id)
  expect(result.status).toBe('skipped')
  expect(send).toHaveBeenCalledTimes(1)
})

it('keeps legacy PR12 records recoverable only after an explicit card confirmation', async () => {
  const send = vi.fn(async (_request: FlowAgentRun) => ({
    ok: true,
    data: { task: { ...waiting, state: 'completed', waitKind: null }, outputs: {}, refs: [] }
  }))
  uninstall = installWindowApi({ runFlowAgent: send })
  const reopened = root({
    agentTask: JSON.stringify(waiting),
    nodeRun: {
      runId: 'old-run',
      nodeExecutionId: 'old-call',
      startedAt: 1,
      finishedAt: 2,
      inputs: {},
      status: 'skipped',
      waitingForInput: true,
      requiresResultCheck: true
    }
  })
  const clickRunCard = () =>
    runNodeManually(
      reopened.editor,
      'p',
      [],
      reopened.node('root')!.id,
      undefined,
      undefined,
      undefined,
      guiWorkflowInputOptions
    )
  const cancel = clickRunCard()
  await vi.waitFor(() =>
    expect(useConfirmStore.getState().options?.title).toBe('核对原任务后再运行')
  )
  expect(send).not.toHaveBeenCalled()
  useConfirmStore.getState().resolve(false)
  expect((await cancel).status).toBe('skipped')
  expect(send).not.toHaveBeenCalled()
  const approve = clickRunCard()
  await vi.waitFor(() =>
    expect(useConfirmStore.getState().options?.title).toBe('核对原任务后再运行')
  )
  useConfirmStore.getState().resolve(true)
  expect((await approve).status).toBe('done')
  expect(
    send.mock.calls.map(([r]) => [r.action, r.expectedTaskId, r.expectedWaitRevision])
  ).toEqual([['continue', 'original-root', 3]])
})
