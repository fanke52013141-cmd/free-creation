// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { runNodeManually, runWorkflow } from '@renderer/engine/executor'
import { readNodeRunRecord } from '@renderer/engine/runRecord'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { approveAllConfirms, bindSaveCoordinator, buildFlowEditor, installWindowApi, resetEnginePhase } from './helpers/flowHarness'

beforeAll(registerAllNodeTypes)
const restore: Array<() => void> = []
beforeEach(() => { resetEnginePhase(); bindSaveCoordinator('p'); restore.push(approveAllConfirms()) })
afterEach(() => { while (restore.length) restore.pop()!(); vi.restoreAllMocks() })
function fixture() {
  const project = buildFlowEditor([{ id: 'agent', nodeType: 'agent', config: {
    schemaVersion: 1, role: 'specialist', interactionMode: 'collaborative', modelDefinitionId: 'fixture',
    skills: [], tools: [], allowedNodeIds: [], maxSteps: 8, relations: []
  } }])
  return {
    ...project,
    run: () => runNodeManually(project.editor, 'p', [], project.node('agent')!.id),
    record: () => readNodeRunRecord(project.node('agent')!.meta.nodeRun)
  }
}
const reply = (state: string, waitKind: string | null, waitRevision: number) => ({
  ok: true, data: { task: { taskId: 'same-task', state, waitKind, waitRevision, decisions: 1, tools: 1 }, outputs: {}, refs: [] }
})

it.each([
  ['waiting','human','continue'], ['waiting','reconcile','reconcile'], ['blocked',null,'reconcile']
])('uses the host receipt to %s / %s without starting the task again', async (state, kind, action) => {
  const send = vi.fn().mockResolvedValueOnce(reply(state!, kind, 4)).mockResolvedValueOnce(reply('completed', null, 4))
  restore.push(installWindowApi({ runFlowAgent: send }))
  const f = fixture()
  const first = await f.run()
  expect(first.status).toBe(state === 'blocked' ? 'failed' : 'skipped')
  expect(f.record()?.status).not.toBe('success')
  expect(f.node('agent')!.meta.nodeResult).toBeFalsy()
  expect((await f.run()).status).toBe('done')
  expect(send).toHaveBeenCalledTimes(2)
  expect(send.mock.calls.map(([x]) => x.action)).toEqual(['start', action])
  expect(send.mock.calls[1][0]).toMatchObject({ expectedTaskId: 'same-task', expectedWaitRevision: 4 })
  if (action === 'reconcile') expect(send.mock.calls[1][0]).not.toHaveProperty('humanConfirmed')
})

it('does not replay if IPC disappeared after sending, even if an older real wait remains on the card', async () => {
  const send = vi.fn().mockRejectedValue(new Error('transport lost'))
  restore.push(installWindowApi({ runFlowAgent: send }))
  const f = fixture()
  f.node('agent')!.meta.agentTask = JSON.stringify(reply('waiting','human',1).data.task)
  expect((await f.run()).status).toBe('failed')
  expect(f.record()?.requiresResultCheck).toBe(true)
  expect((await f.run()).status).toBe('skipped')
  expect(await runWorkflow(f.editor, 'p', [])).toBe('failed')
  expect(send).toHaveBeenCalledTimes(1)
})

it('does not accept an old wait revision as permission to continue a later human decision', async () => {
  const send = vi.fn().mockResolvedValueOnce(reply('waiting','human',7))
  restore.push(installWindowApi({ runFlowAgent: send }))
  const f = fixture()
  expect((await f.run()).status).toBe('skipped')
  const stale = await runNodeManually(f.editor, 'p', [], f.node('agent')!.id, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { taskId:'same-task', waitRevision:6 })
  expect(stale.status).toBe('failed')
  expect(send).toHaveBeenCalledTimes(1)
})
