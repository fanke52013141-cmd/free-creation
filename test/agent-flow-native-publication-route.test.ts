// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { runNodeManually } from '@renderer/engine/executor'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { bindSaveCoordinator, buildFlowEditor, installWindowApi, resetEnginePhase } from './helpers/flowHarness'
import type { AgentPublication } from '../src/shared/agent-flow/coordination'
import { freezePublicationInputs, matchPublicationInputs } from '../src/shared/agent-flow/publication-route'
import type { CanvasEdge } from '../src/shared/types'

beforeAll(registerAllNodeTypes)
beforeEach(() => { resetEnginePhase(); bindSaveCoordinator('p') })
const restore: Array<() => void> = []
afterEach(() => { while (restore.length) restore.pop()!(); vi.restoreAllMocks() })

function setup(withStale = false) {
  const task = { taskId: 'child-task', state:'completed', waitKind:null, waitRevision:0, decisions:1, tools:0 }
  const send = vi.fn().mockResolvedValue({ ok:true, data:{task,outputs:{},refs:[]} })
  restore.push(installWindowApi({runFlowAgent:send}))
  const graph = buildFlowEditor([
    {id:'shape:selected',nodeType:'text',text:'selected only'},
    withStale ? {id:'shape:absent',nodeType:'text',text:'PREVIOUS_ROUND_CANARY'} :
      {id:'shape:absent',nodeType:'processor',config:{operation:'pass'}},
    {id:'shape:receiver',nodeType:'agent',meta:{agentTask:JSON.stringify(task)},config:{
      schemaVersion:1,role:'specialist',interactionMode:'autonomous',modelDefinitionId:'fixture',
      skills:[],tools:[],allowedNodeIds:[],maxSteps:8,relations:[]
    }}
  ],[
    {id:'wire-live',from:'shape:selected',fromPort:'out-text',to:'shape:receiver',toPort:'in-text'},
    {id:'wire-dead',from:'shape:absent',fromPort:withStale?'out-text':'out-value',to:'shape:receiver',toPort:'in-text'}
  ])
  const receiver=graph.node('shape:receiver')!
  const selected:CanvasEdge={id:'wire-live',from:{nodeId:'shape:selected',portId:'out-text'},to:{nodeId:receiver.id,portId:'in-text'}}
  const run=(inputEdges?:CanvasEdge[]) => runNodeManually(graph.editor,'p',[],receiver.id,undefined,{
    projectId:'p',nodeId:receiver.id,taskId:task.taskId,semanticRevision:'fixture-revision',
    traceId:'fixture-trace',spanId:'fixture-span',...(inputEdges===undefined?{}:{inputEdges})
  } as AgentPublication)
  return { receiver, selected, send, run }
}
describe('publication of a previously dispatched specialist at a conditional join',()=>{
  it('freezes only receiver wires in scene order; rejects swapped wires and changed explicit order',()=>{
    const wire=(id:string, receiver:string, connectOrder?:number):CanvasEdge=>({id,from:{nodeId:id,portId:'out-text'},
      to:{nodeId:receiver,portId:'in-text'}, ...(connectOrder===undefined?{}:{connectOrder})})
    const a=wire('chosen-a','receiver'), b=wire('chosen-b','receiver',4), hidden=wire('unchosen','receiver'),
      tool=wire('tool-input','tool')
    const frozen=freezePublicationInputs([a,tool,hidden,b],'receiver',[tool.id,b.id,a.id])
    expect(frozen).toEqual([a,b])
    expect(matchPublicationInputs([a,tool,hidden,b],'receiver',frozen)).toBe(true)
    expect(matchPublicationInputs([b,tool,hidden,a],'receiver',frozen)).toBe(false)
    expect(matchPublicationInputs([a,{...b,connectOrder:9}],'receiver',frozen)).toBe(false)
    expect(matchPublicationInputs([{...a,from:{...a.from,nodeId:'other'}},b],'receiver',frozen)).toBe(false)
    expect(freezePublicationInputs([a,b],'receiver',[])).toEqual([])
  })
  it('uses only the admitted incoming edge to replay and publish the same completed task',async()=>{
    const f=setup(); const result=await f.run([f.selected])
    expect(result.status,result.reason).toBe('done')
    expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({requestId:'child-task',expectedTaskId:'child-task',action:'start'}))
    expect(f.receiver.meta.nodeRun).toMatchObject({status:'success',runId:'child-task'})
    expect(f.receiver.meta.nodeResult).toContain('child-task')
  })
  it('does not collect an existing output from the unselected branch or another round',async()=>{
    const f=setup(true)
    expect((await f.run([f.selected])).status).toBe('done')
    const persisted = JSON.stringify(f.receiver.meta.nodeRun)
    expect(persisted).not.toContain('PREVIOUS_ROUND_CANARY')
    expect(persisted).not.toContain('shape:absent')
    expect(persisted).toContain('shape:selected')
  })
  it('does not admit a missing producer merely because its wire is in the route',async()=>{
    const f=setup()
    const res=await f.run([{...f.selected,id:'wire-dead',from:{nodeId:'shape:absent',portId:'out-value'}}])
    expect(res.status).toBe('failed'); expect(res.reason).toContain('wire-dead')
    expect(f.send).not.toHaveBeenCalled()
  })
  it('retains strict missing-input behavior for older unscoped replay',async()=>{
    const f=setup(); expect((await f.run()).status).toBe('failed'); expect(f.send).not.toHaveBeenCalled()
  })
  it.each(['id','source-port','target-port','receiver','duplicate'] as const)('rejects drift in %s rather than using another edge',async kind=>{
    const f=setup(), e=structuredClone(f.selected)
    if(kind==='id')e.id='wire-missing'
    if(kind==='source-port')e.from.portId='out-value'
    if(kind==='target-port')e.to.portId='in-other'
    if(kind==='receiver')e.to.nodeId='shape:some-other-receiver'
    const res=await f.run(kind==='duplicate'?[e,e]:[e])
    expect(res.status).toBe('failed')
    expect(res.reason).toBe('FLOW_PUBLICATION_ROUTE_MISMATCH')
    expect(f.send).not.toHaveBeenCalled()
  })
})

describe('external completed root receipt goes through normal node output handling',()=>{
  it('stores a successful original-id run record without calling start, resume or the model',async()=>{
    const f=setup()
    const task={taskId:'receipt-root',state:'completed' as const,waitKind:null,waitRevision:2,decisions:1,tools:0}
    const graph=buildFlowEditor([{id:f.receiver.id,nodeType:'agent',config:f.receiver.props.config}])
    const rootFixture=graph.node(f.receiver.id)!
    const result=await runNodeManually(graph.editor,'p',[],f.receiver.id,undefined,{
      kind:'external-root-receipt',projectId:'p',nodeId:f.receiver.id,taskId:task.taskId,
      traceId:'fixture-trace',spanId:'fixture-span',semanticRevision:'fixture-revision',receipt:{task,refs:[],outputs:{}}
    })
    expect(result.status,result.reason).toBe('done')
    expect(rootFixture.meta.nodeRun).toMatchObject({runId:task.taskId,status:'success'})
    expect(JSON.parse(String(rootFixture.meta.nodeResult))).toEqual({schemaVersion:1,taskId:task.taskId,refs:[],outputs:{}})
    expect(f.send).not.toHaveBeenCalled()
  })
})

describe('external root receipt is materialization, not a fresh model run', () => {
  function receiptFixture(catalog: 'available' | 'removed') {
    const f = setup()
    const task = {
      taskId: 'receipt-root',
      state: 'completed' as const,
      waitKind: null,
      waitRevision: 2,
      decisions: 1,
      tools: 0
    }
    const graph = buildFlowEditor([
      { id: f.receiver.id, nodeType: 'agent', config: f.receiver.props.config }
    ])
    // The real editor selects the newly placed immutable output card.
    Object.assign(graph.editor, { select: vi.fn() })
    const ref = {
      assetId: 'a',
      versionId: 'v1',
      sourceNodeId: 'shape:source',
      sourcePortId: 'out-text'
    }
    const value = { kind: 'text' as const, text: 'already committed' }
    const readAsset = vi.fn(async () => ({
      ok: true,
      data: { projectId: 'p', ref, value, ordinal: 1 }
    }))
    const run = vi.fn(() => {
      throw Error('unexpected model/host dispatch')
    })
    const list = vi.fn(async () => ({
      ok: true,
      data:
        catalog === 'available'
          ? [
              {
                id: 'fixture',
                enabled: true,
                capabilities: [{ operation: 'text.generate' }],
                connectionId: 'c',
                agentToolCallingValidation: { status: 'verified' }
              }
            ]
          : []
    }))
    restore.push(
      installWindowApi({
        runFlowAgent: run,
        readFlowAsset: readAsset,
        models: {
          listDefinitions: list,
          listConnections: async () => ({
            ok: true,
            data: [{ id: 'c', enabled: true, protocol: 'openai-compatible' }]
          })
        }
      })
    )
    const publication = {
      kind: 'external-root-receipt' as const,
      projectId: 'p',
      nodeId: f.receiver.id,
      taskId: task.taskId,
      traceId: 'fixture-trace',
      spanId: 'fixture-span',
      semanticRevision: 'unchanged',
      receipt: { task, refs: [ref], outputs: { 'out-text': value } }
    }
    const apply = () =>
      runNodeManually(graph.editor, 'p', [], f.receiver.id, undefined, publication)
    return {
      graph,
      root: graph.node(f.receiver.id)!,
      publication,
      readAsset,
      run,
      list,
      apply,
      ref,
      value
    }
  }
  it.each(['available', 'removed'] as const)(
    'restores a verified output with the model %s',
    async (catalog) => {
      const f = receiptFixture(catalog)
      const result = await f.apply()
      expect(result.status, result.reason).toBe('done')
      expect(f.root.meta.nodeRun).toMatchObject({ runId: f.publication.taskId, status: 'success' })
      expect(JSON.parse(String(f.root.meta.nodeResult))).toMatchObject({
        refs: [f.ref],
        outputs: { 'out-text': f.value }
      })
      expect(
        f.graph.editor.getCurrentPageShapes().filter((s) => s.meta.agentAssetVersionId === 'v1')
      ).toHaveLength(1)
      expect(f.readAsset).toHaveBeenCalledWith({ projectId: 'p', versionId: 'v1' })
      expect(f.list).not.toHaveBeenCalled()
      expect(f.run).not.toHaveBeenCalled()
    }
  )
  it('still blocks a new manual run when the model has been removed', async () => {
    const f = receiptFixture('removed')
    const result = await runNodeManually(f.graph.editor, 'p', [], f.root.id)
    expect(result).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('所选文本模型不可用')
    })
    expect(f.list).toHaveBeenCalledOnce()
    expect(f.run).not.toHaveBeenCalled()
    expect(f.root.meta.nodeResult).toBeUndefined()
  })
  it('rejects a nonterminal or historical receipt before modifying the card', async () => {
    for (const change of [{ task: { state: 'waiting' } }, { historicalReplay: true }] as const) {
      const f = receiptFixture('removed')
      Object.assign(
        f.publication.receipt,
        'task' in change ? { task: { ...f.publication.receipt.task, ...change.task } } : change
      )
      expect(await f.apply()).toMatchObject({
        status: 'failed',
        reason: 'FLOW_PUBLICATION_ROUTE_MISMATCH'
      })
      expect(f.root.meta.nodeRun).toBeUndefined()
      expect(f.readAsset).not.toHaveBeenCalled()
      expect(f.run).not.toHaveBeenCalled()
    }
  })
  it('still verifies the actual persisted fixed asset version before claiming success', async () => {
    const f = receiptFixture('removed')
    f.readAsset.mockResolvedValue({
      ok: true,
      data: { projectId: 'other-project', ref: f.ref, value: f.value, ordinal: 1 }
    })
    expect((await f.apply()).status).toBe('failed')
    expect(f.root.meta.nodeRun).toMatchObject({ status: 'failed' })
    expect(
      f.graph.editor.getCurrentPageShapes().filter((s) => s.meta.agentAssetVersionId === 'v1')
    ).toHaveLength(0)
    expect(f.run).not.toHaveBeenCalled()
  })
})
