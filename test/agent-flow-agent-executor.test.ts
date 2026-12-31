import { compileFlowGraph } from '../src/shared/agent-flow/flow-graph-compiler'
import {pelicanGraph} from './harness/agent-flow/stage-workspace/pelican-graph'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import { agentExecutor } from '../src/shared/engine/executors/agentFlow'
import { projectAgentOutputs } from '../src/shared/agent-flow/agent-outputs'
import type { NodeExecutionContext } from '../src/shared/engine/executor-types'
import type { FlowAgentReply } from '../src/shared/agent-flow/desktop-tasks'
vi.stubGlobal('crypto', webcrypto)
afterEach(() => vi.useRealTimers())
function context() {
  const updateResult = vi.fn(),
    updateMeta = vi.fn()
  const signal = { cancelled: false }
  const shape = {
    props: {
      config: JSON.stringify({
        schemaVersion: 1,
        role: 'specialist',
        interactionMode: 'collaborative',
        skills: [],
        tools: [{ id: 'node.execute', version: '1' }],
        allowedNodeIds: ['processor'],
        maxSteps: 12,
        relations: []
      })
    },
    meta: {}
  }
  const task = {
    taskId: 'task',
    state: 'waiting' as const,
    waitKind: 'human' as const,
    waitRevision: 1,
    decisions: 4,
    tools: 2
  }
  const runFlowAgent = vi.fn(async () => ({
    ok: true as const,
    data: { task, outputs: {}, refs: [] } as FlowAgentReply
  }))
  const stopFlowAgent = vi.fn(async () => ({
    ok: true as const,
    data: { ...task, state: 'cancelled' as const }
  }))
  const ctx = {
    shape,
    node: { id: 'agent' },
    projectId: 'project',
    runId: 'run',
    signal,
    updateResult,
    updateMeta,
    gateway: { runFlowAgent, stopFlowAgent }
  } as unknown as NodeExecutionContext
  return { ctx, signal, shape, updateResult, updateMeta, runFlowAgent, stopFlowAgent, task }
}
describe('Agent shares the registered node executor', () => {
  it('D2: historical replies never overwrite the current task or output', async () => {
    const f = context()
    f.shape.meta = { agentTask: JSON.stringify({ ...f.task, state: 'completed', taskId: 'current' }) }
    f.runFlowAgent.mockResolvedValueOnce({
      ok: true,
      data: {
        historicalReplay: true,
        task: { ...f.task, taskId: 'old', state: 'completed', waitKind: null },
        outputs: { 'out-text': { kind: 'text', text: 'historical' } },
        refs: []
      }
    })
    expect((await agentExecutor(f.ctx)).status).toBe('skipped')
    expect(f.updateResult).not.toHaveBeenCalled()
    expect(f.updateMeta).not.toHaveBeenCalled()
  })

  it('uses a fact-only reconcile for blocked and uncertain waits, with restoration only on an explicit action', async () => {
    for (const [state, waitKind, recoveryAction, expected] of [
      ['blocked', null, undefined, 'reconcile'],
      ['blocked', null, 'restore', 'restore'],
      ['waiting', 'reconcile', undefined, 'reconcile']
    ]) {
      const f = context()
      f.shape.meta = { agentTask: JSON.stringify({ ...f.task, state, waitKind, recoveryAction }) }
      await agentExecutor(f.ctx)
      expect(f.runFlowAgent.mock.calls[0][0]).toMatchObject({
        action: expected,
        expectedTaskId: f.task.taskId,
        expectedWaitRevision: f.task.waitRevision
      })
    }
  })
  it('persists human wait as task metadata without projecting a success or a business result', async () => {
    const f = context()
    expect((await agentExecutor(f.ctx)).status).toBe('skipped')
    expect(f.updateMeta).toHaveBeenCalledWith({ agentTask: JSON.stringify(f.task) })
    expect(f.updateResult).toHaveBeenCalledWith(null)
    expect(f.runFlowAgent.mock.calls[0][0]).toMatchObject({
      action: 'start',
      projectId: 'project',
      nodeId: 'agent'
    })
  })
  it('continues the existing wait through main and exposes only declared successful output ports', async () => {
    const f = context()
    f.shape.meta = { agentTask: JSON.stringify(f.task) }
    f.runFlowAgent.mockResolvedValue({
      ok: true,
      data: {
        task: { ...f.task, state: 'completed' },
        refs: [],
        outputs: { 'out-text': { kind: 'text', text: 'observed' } }
      }
    })
    expect(await agentExecutor(f.ctx)).toMatchObject({
      status: 'done',
      artifactOutputPorts: ['out-text']
    })
    expect(f.runFlowAgent.mock.calls[0][0]).toMatchObject({ action: 'continue', eventId: 'run' })
    const result = f.updateResult.mock.calls[0][0]
    expect(
      projectAgentOutputs({ meta: { nodeResult: result } } as NodeExecutionContext['shape'])
    ).toEqual({ 'out-text': { kind: 'text', text: 'observed' } })
    expect(
      projectAgentOutputs({ meta: { nodeResult: 'goal prose' } } as NodeExecutionContext['shape'])
    ).toEqual({})
  })
  it.each([false, true])('propagates scoped workflow cancellation once while its request is pending (continue=%s)', async (continuing) => {
    vi.useFakeTimers()
    const f = context()
    if (continuing) f.shape.meta = { agentTask: JSON.stringify(f.task) }
    let finish!: (reply: { ok: true; data: FlowAgentReply }) => void
    f.runFlowAgent.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const running = agentExecutor(f.ctx)
    f.signal.cancelled = true
    await vi.advanceTimersByTimeAsync(300)
    expect(f.stopFlowAgent).toHaveBeenCalledTimes(1)
    expect(f.stopFlowAgent).toHaveBeenCalledWith({
      projectId: 'project',
      nodeId: 'agent',
      expectedRequestId: 'run'
    })
    finish({ ok: true, data: { task: { ...f.task, state: 'cancelled' }, refs: [], outputs: {} } })
    expect((await running).status).toBe('skipped')
    expect(f.updateResult).toHaveBeenCalledWith(null)
  })
  it('rejects invalid config without invoking a model or interpreting its contents', async () => {
    const f = context()
    f.shape.props.config = 'private invalid config'
    expect(await agentExecutor(f.ctx)).toMatchObject({ status: 'failed', diagnosticPhase: 'input' })
    expect(f.runFlowAgent).not.toHaveBeenCalled()
  })
  it('explicit decision resume cannot turn into a new start if waiting metadata changed', async () => {
    for (const task of [undefined, { taskId: 'other', waitRevision: 1, state: 'waiting' },
      { taskId: 'task', waitRevision: 2, state: 'waiting' }, { taskId: 'task', waitRevision: 1, state: 'completed' }]) {
      const f = context()
      if (task) f.shape.meta = { agentTask: JSON.stringify(task) }
      f.ctx.expectedAgentResume = { taskId: 'task', waitRevision: 1 }
      expect(await agentExecutor(f.ctx)).toMatchObject({ status: 'failed', diagnosticPhase: 'input' })
      expect(f.runFlowAgent).not.toHaveBeenCalled()
      expect(f.updateResult).not.toHaveBeenCalled()
    }
  })
  it('explicit decision resume pins exact task and revision even if workflow shares the old run ID', async () => {
    const f = context()
    f.ctx.runId = f.task.taskId
    f.shape.meta = { agentTask: JSON.stringify(f.task) }
    f.ctx.expectedAgentResume = { taskId: f.task.taskId, waitRevision: f.task.waitRevision }
    await agentExecutor(f.ctx)
    expect(f.runFlowAgent.mock.calls[0][0]).toMatchObject({ action: 'continue',
      expectedTaskId: f.task.taskId, expectedWaitRevision: f.task.waitRevision })
  })
  it('projects guarded dispatch continuation through the normal executor without an adoption claim', async () => {
    const f = context()
    f.shape.meta = { agentTask: JSON.stringify({ ...f.task, paused: true }) }
    f.ctx.expectedAgentResume = { taskId: f.task.taskId, waitRevision: f.task.waitRevision, dispatchOnly: true }
    await agentExecutor(f.ctx)
    const request = f.runFlowAgent.mock.calls[0][0]
    expect(request).toMatchObject({ action: 'continue', dispatchResume: true, expectedTaskId: f.task.taskId,
      expectedWaitRevision: f.task.waitRevision })
    expect(request).not.toHaveProperty('humanConfirmed')
    expect(f.updateResult).toHaveBeenCalled()
  })
})

it('H06 card rerun cannot approve candidates with a generic marker',async()=>{
  const f=context()
  f.shape.meta={agentTask:JSON.stringify({...f.task,code:'HUMAN_ADOPTION_REQUIRED'})}
  expect(await agentExecutor(f.ctx)).toMatchObject({status:'failed',diagnosticPhase:'input'})
  f.ctx.expectedAgentResume={taskId:f.task.taskId,waitRevision:f.task.waitRevision}
  expect(await agentExecutor(f.ctx)).toMatchObject({status:'failed',diagnosticPhase:'input'})
  expect(f.runFlowAgent).not.toHaveBeenCalled()
  f.ctx.expectedAgentResume={...f.ctx.expectedAgentResume,adoptionDigest:'a'.repeat(64),adoptionEventId:'reviewed-fixture'}
  await agentExecutor(f.ctx)
  expect(f.runFlowAgent.mock.calls[0][0]).toMatchObject({eventId:'reviewed-fixture',adoptionDigest:'a'.repeat(64)})
})


it('D7: selected method executes through the ordinary node gateway as a fresh, pinned start, never a continue, even at a human wait',async()=>{
  const f=context(),compiled=compileFlowGraph(pelicanGraph())
  const node=compiled.nodes.find(n=>n.id===compiled.coordinatorNodeId)!
  f.ctx.node.id=node.id
  f.shape.props.config=node.config
  f.ctx.expectedMethodStart={definitionId:'d7-method',version:1,contentHash:'sha256:'+'1'.repeat(64),coordinatorNodeId:node.id}
  const dispatcher=f.runFlowAgent
  f.shape.meta={agentTask:JSON.stringify({...f.task,state:'completed'})}
  await agentExecutor(f.ctx)
  expect(dispatcher).toHaveBeenCalledTimes(1)
  expect(dispatcher.mock.calls[0][0]).toMatchObject({projectId:'project',nodeId:node.id,action:'start',methodVersion:f.ctx.expectedMethodStart})
  expect(dispatcher.mock.calls[0][0]).not.toHaveProperty('humanConfirmed')
  f.shape.meta={agentTask:JSON.stringify(f.task)}
  expect(await agentExecutor(f.ctx)).toMatchObject({status:'failed',diagnosticPhase:'input'})
  expect(dispatcher).toHaveBeenCalledTimes(1)
  f.shape.meta={}
  f.ctx.expectedMethodStart={...f.ctx.expectedMethodStart,coordinatorNodeId:'other'}
  expect(await agentExecutor(f.ctx)).toMatchObject({status:'failed',diagnosticPhase:'input'})
  expect(dispatcher).toHaveBeenCalledTimes(1)
})
