// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { runWorkflow, runWorkflowForNodes, runNodeManually } from '@renderer/engine/executor'
import { issueSummary, useEngineStore } from '@renderer/engine/store'
import { readNodeRunRecord } from '@renderer/engine/runRecord'
import { getNodeType } from '@renderer/nodes/registry'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { approveAllConfirms, buildFlowEditor, fullModelCatalogApi, installWindowApi, resetEnginePhase, stubProviders } from './helpers/flowHarness'

const restore: (() => void)[] = []
beforeAll(registerAllNodeTypes)
beforeEach(() => { resetEnginePhase(); restore.push(approveAllConfirms()) })
afterEach(() => { vi.restoreAllMocks(); while (restore.length) restore.pop()!() })
it.each(['whole', 'selected'])('%s: one failed + two blocked, independent success, fresh run after repair', async (scope) => {
  const { editor, node } = buildFlowEditor([
    { id: 'A', nodeType: 'json', text: '{bad' },
    { id: 'B', nodeType: 'processor', config: { operation: 'pass' } },
    { id: 'C', nodeType: 'processor', config: { operation: 'pass' } },
    { id: 'D', nodeType: 'text', text: 'independent' }
  ], [
    { from: 'A', to: 'B', fromPort: 'out-json', toPort: 'in-value' },
    { from: 'B', to: 'C', fromPort: 'out-value', toPort: 'in-value' }
  ])
  const exec = vi.spyOn(getNodeType('processor')!, 'executor')
  const run = () => scope === 'whole' ? runWorkflow(editor, 'p', []) : runWorkflowForNodes(editor, 'p', [], ['C','D'] as never)
  expect(await run()).toBe('failed')
  const state = useEngineStore.getState()
  expect([state.done,state.total,issueSummary(state.errors)]).toEqual([1,4,'1 失败 · 2 受阻'])
  expect(exec).not.toHaveBeenCalled()
  const record = (id: string) => readNodeRunRecord(node(id)!.meta.nodeRun)!
  expect([record('B').rootCauseIds,record('C').rootCauseIds]).toEqual([['A'],['A']])
  expect(record('D').status).toBe('success')
  const first = record('A').runId
  node('A')!.props.text = '{"fixed":true}'
  expect(await run()).toBe('completed')
  expect(record('C').runId).not.toBe(first)
  expect(record('C').rootCauseIds).toBeUndefined()
  expect(useEngineStore.getState().done).toBe(4)
})
it.each(['whole', 'selected'])('%s: waiting is not counted completed and later branches are not dispatched', async (scope) => {
  const { editor, node } = buildFlowEditor(['A','B'].map((id) => ({id, nodeType:'text', text:id})))
  const exec = vi.spyOn(getNodeType('text')!, 'executor').mockResolvedValueOnce({status:'skipped', waiting:true})
  const outcome = scope === 'whole' ? await runWorkflow(editor,'p',[]) : await runWorkflowForNodes(editor,'p',[],['A','B'] as never)
  expect(outcome).toBe('waiting')
  expect(useEngineStore.getState()).toMatchObject({done:0,total:2,lastWait:{nodeId:'A'}})
  expect(exec).toHaveBeenCalledTimes(1)
  expect(node('B')?.meta.nodeRun).toBeUndefined()
  expect(readNodeRunRecord(node('A')?.meta.nodeRun)?.waitingForInput).toBe(true)
})
it.each([['TASK_OUTCOME_UNKNOWN',true], ['GENERATION_REJECTED',false]] as const)(
  'image submit %s: preserve receipt check and do not automatically submit the unknown task twice', async (code,unknown) => {
  const send = vi.fn(async () => ({ok:false, error:{code,message:'fixture'}}))
  restore.push(installWindowApi({gateway:{imageGenerate:send},...fullModelCatalogApi()}))
  const { editor, node } = buildFlowEditor([{id:'pic',nodeType:'image-gen',text:'local fixture'}])
  expect(await runWorkflow(editor,'p',stubProviders())).toBe('failed')
  expect(send).toHaveBeenCalledTimes(1)
  expect(Boolean(readNodeRunRecord(node('pic')?.meta.nodeRun)?.requiresResultCheck)).toBe(unknown)
  if (unknown) {
    const first = readNodeRunRecord(node('pic')?.meta.nodeRun)!.runId
    expect(issueSummary(useEngineStore.getState().errors)).toBe('1 待核对')
    expect(await runWorkflowForNodes(editor,'p',stubProviders(),['pic'] as never)).toBe('failed')
    expect(await runNodeManually(editor,'p',stubProviders(),node('pic')!.id)).toMatchObject({status:'skipped'})
    expect(send).toHaveBeenCalledTimes(1)
    expect(readNodeRunRecord(node('pic')?.meta.nodeRun)?.runId).toBe(first)
  } else {
    await runWorkflowForNodes(editor,'p',stubProviders(),['pic'] as never)
    expect(send).toHaveBeenCalledTimes(2)
  }
})
