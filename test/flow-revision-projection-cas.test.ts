import { describe,expect,it } from 'vitest'
import { prepareRevisionProjection,revisionProjectionMatches,type StageRevisionProjection } from '../src/shared/agent-flow/stage-revision-projection'
import type { FlowAgentView } from '../src/shared/agent-flow/desktop-tasks'
const ref=(versionId:string)=>({versionId,assetId:'asset',sourceNodeId:'shape:role-tool',sourcePortId:'out-text'})
const proof:StageRevisionProjection={revisionId:'r1',oldTaskId:'old',oldRefs:[ref('v1')],oldOutputs:{'out-text':{kind:'text',text:'V1'}},newRefs:[ref('v2')],newOutputs:{'out-text':{kind:'text',text:'V2'}}}
const task:FlowAgentView={taskId:'new',state:'completed',waitKind:null,waitRevision:1,decisions:0,tools:0}
function marker(taskId:string,refs:typeof proof.oldRefs,outputs:typeof proof.oldOutputs){return {agentTask:JSON.stringify({...task,taskId}),nodeRun:{status:'success',runId:taskId,startedAt:1,inputs:{}},nodeResult:JSON.stringify({schemaVersion:1,taskId,refs,outputs})}}
describe('D4 synchronous exact projection CAS',()=>{
  it('updates only exact old, and idempotently acknowledges exact new',()=>{
    const base=marker('old',proof.oldRefs,proof.oldOutputs),r=prepareRevisionProjection(base,task,proof)
    expect(r.state).toBe('apply')
    if(r.state!=='apply')return
    expect(revisionProjectionMatches({...base,...r.patch},'new',proof.newRefs,proof.newOutputs)).toBe(true)
    expect(r.patch.nodeRun).toMatchObject({startedAt:expect.any(Number),finishedAt:expect.any(Number)})
    const run=r.patch.nodeRun as {startedAt:number;finishedAt:number}
    expect(run.finishedAt).toBe(run.startedAt)
    expect(prepareRevisionProjection({...base,...r.patch},task,proof)).toEqual({state:'already'})
  })
  it('rejects an independent edit even if prior task/ref are unchanged',()=>{
    const meta=marker('old',proof.oldRefs,{'out-text':{kind:'text',text:'independent edit'}})
    expect(prepareRevisionProjection(meta,task,proof)).toEqual({state:'conflict'})
  })
  it('rejects forged new same-task same-ref output and unsuccessful node run',()=>{
    const fake=marker('new',proof.newRefs,proof.oldOutputs)
    const invalid=marker('old',proof.oldRefs,proof.oldOutputs);invalid.nodeRun.status='running'
    expect(prepareRevisionProjection(fake,task,proof)).toEqual({state:'conflict'})
    expect(prepareRevisionProjection(invalid,task,proof)).toEqual({state:'conflict'})
  })
})
