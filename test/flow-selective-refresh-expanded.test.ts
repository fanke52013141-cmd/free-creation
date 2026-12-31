// @vitest-environment jsdom
// Separate future-scope fixture. "agent" is expected to reproduce the current unsupported
// scope until the new authorized specialist effect boundary is implemented; do not sign it off.
import { beforeEach, expect, it } from 'vitest'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { FlowGraphSchema, FlowNodeSchema, validateFlowGraph } from '../src/shared/agent-flow/flow-graph'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import { StageWorkspaceHost, stageWorkspaceFlagKey } from '../src/main/agent-flow/stage-workspace-host'
import { StageRevisionHost } from '../src/main/agent-flow/stage-revision-host'
import type { RefreshAuthority } from '../src/main/agent-flow/selective-refresh-host-contract'
import { admitHumanTaskSubmission } from '../src/shared/agent-flow/human-task-submission'
import { HumanTaskInstanceSchema } from '../src/shared/agent-flow/node-contracts'
import { pelicanGraph, QA_CARD, QA_BINDINGS } from './harness/agent-flow/stage-workspace/pelican-graph'
import { mount, projectId, shapeId, sendTool, useNodeFetchAbortSignals } from './helpers/agent-flow-minimum-input-fixture'

beforeEach(useNodeFetchAbortSignals)
export function expandedRefreshGraph(kind:'processor'|'agent'){
  const graph=pelicanGraph()
  graph.graphId='pelican-refresh-'+kind
  graph.exits=['board','scene','prop']
  graph.nodes=graph.nodes.filter(n=>n.nodeId!=='board')
  graph.edges=graph.edges.filter(e=>e.to.nodeId!=='board')
  const roleSelector={sourceStageKey:'role',sourcePortId:'out-text',path:'text',as:'text' as const,required:true}
  const edge=(to:string,port:string)=>({kind:'data' as const,from:{nodeId:'role',portId:'out-text'},to:{nodeId:to,portId:port}})
  const common={nodeId:'board',title:'选定的角色后处理',goal:'仅使用当前正式角色文字。',completion:'仅交付当前角色的固定文字',participation:'autonomous' as const}
  if(kind==='processor'){
    graph.nodes.push(FlowNodeSchema.parse({...common,kind:'capability',capability:'text-pass@1',
      scopedInputs:{budgetBytes:4096,selectors:[{...roleSelector,consumer:{kind:'tool',nodeId:'board',targetPortId:'in-value'}}]}}))
    graph.edges.push(edge('board','in-value'))
  }else{
    graph.nodes.push(FlowNodeSchema.parse({...common,kind:'agent',modelDefinitionId:QA_BINDINGS.agent,
      allowedNodeIds:['board-tool'],tools:[{id:'node.execute',version:'1'}],
      scopedInputs:{budgetBytes:4096,requestBudgetBytes:32768,selectors:[
        {...roleSelector,consumer:{kind:'model'}},
        {...roleSelector,consumer:{kind:'tool',nodeId:'board-tool',targetPortId:'in-value'}}]}}))
    graph.nodes.push(FlowNodeSchema.parse({nodeId:'board-tool',title:'分镜私有文字工具',goal:'固化本次输入',completion:'只固化当前授权正文',
      participation:'autonomous',kind:'capability',capability:'text-pass@1',toolOf:'board'}))
    graph.edges.push(edge('board','in-text'),edge('board-tool','in-value'))
  }
  return FlowGraphSchema.parse(graph)
}

async function exerciseExpanded(kind:'processor'|'agent',fault:'none'|'revoke'|'repeat-tool'='none'){
  const graph=expandedRefreshGraph(kind)
  const validation=validateFlowGraph(graph)
  expect(validation.ok,JSON.stringify(validation)).toBe(true)
  let expectedRole=QA_CARD.proposal.role
  let duringRefresh=false,denyWave=false
  const calls:string[]=[]
  const f=await mount(graph,{
    scopedModel:(url,assets,taskId)=>{
      const transport=createScopedAgentFetchTransport(fetch=>createOpenAICompatible({name:'fixture-expanded',baseURL:url,fetch}).chatModel('fixture'),fetch)
      return new AgentSdkModel(transport.model,projectId,assets,{traceId:'fixture-expanded',taskId},undefined,transport)
    },
    respond:(raw,res,i)=>{
      const frame=JSON.parse(raw)
      const packet=JSON.parse(frame.messages.find((m:{role:string})=>m.role==='user').content)
      const target=packet.targets[0].nodeId
      const stage=['role','scene','prop','board'].find(k=>target===shapeId(k+'-tool'))
      if(!stage)throw Error('UNEXPECTED_MODEL_TARGET')
      const value=stage==='board'?expectedRole:QA_CARD.proposal[stage as 'role'|'scene'|'prop']
      expect(raw).toContain(value)
      expect(raw).not.toContain(QA_CARD.privateNote)
      calls.push(stage)
      const receipt=packet.receipts?.at(-1)
      if(stage==='board'&&duringRefresh&&fault==='revoke'&&!receipt)denyWave=true
      if(stage==='board'&&duringRefresh&&fault==='repeat-tool'&&receipt)
        return sendTool(res,'execute_node',{targetNodeId:target},i)
      return receipt?sendTool(res,'finish_task',{outputs:receipt.outputRefs},i):sendTool(res,'execute_node',{targetNodeId:target},i)
    }
  })
  const waiting=await f.start();expect(waiting.task.state).toBe('waiting')
  const c=f.card(shapeId('script')),h=HumanTaskInstanceSchema.parse(JSON.parse(String(c.meta.humanTask)))
  const admit=admitHumanTaskSubmission(c,{submissionId:'expanded-initial-script',expectedRevision:h.revision,binding:h.binding,value:{kind:'json',data:QA_CARD}})
  if(!admit.ok)throw Error(admit.code)
  c.meta.humanTaskPending=JSON.stringify(admit.pending)
  const roleWait=await f.advance(waiting.task);expect(roleWait.task.state).toBe('waiting')
  const identity={projectId,nodeId:shapeId('role')},collab=f.host.collaboration(identity)!,gate=collab.task.humanGate!
  await f.host.cooperate({...identity,action:'submit',taskId:collab.task.taskId,waitRevision:collab.task.waitRevision,
    revision:collab.revision,eventId:'expanded-initial-role',gateId:gate.gateId,decision:'approve',text:'',
    selectedOutputs:[gate.proposalRefs[0]]})
  expect((await f.advance(roleWait.task)).task.state).toBe('completed')
  const run=f.coordinator.store.latest(projectId,f.root)!
  const delivery=(key:string)=>run.stageDeliveries!.find(d=>d.nodeId===shapeId(key)&&!d.stale)!
  const oldRole=delivery('role').outputRefs[0],oldBoard=delivery('board').outputRefs[0]
  expect(f.assets.read(projectId,oldBoard.versionId).value).toEqual({kind:'text',text:expectedRole})
  const requests=calls.length,commands=f.observed.length
  const p={source:'desktop' as const,id:'expanded-fixture'},reader=(id:string)=>id===projectId?f.file():null
  f.db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run(stageWorkspaceFlagKey(projectId),'true')
  const workspace=new StageWorkspaceHost(f.db,{readProject:reader,isActive:()=>true,
    authorize:x=>({principalId:x.id,readBody:true,write:true,canReadTurn:()=>true})})
  const adoption=new StageRevisionHost(f.db,{workspace,coordinator:f.coordinator,readProject:reader,confirm:async()=>true})
  const target={projectId,coordinatorId:f.root,nodeId:shapeId('role'),stageKey:shapeId('role'),identity:{kind:'run' as const,runId:run.taskId}}
  const branch=workspace.open(target,p),draft='新角色独立固定正文。'
  const saved=workspace.save({...target,branchId:branch.branchId,expectedRevision:branch.revision,operationId:'expanded-save',patch:{draft}},p)
  const revision={projectId,revisionId:'expanded-adopt'}
  expect(adoption.preview({...target,branchId:branch.branchId,expectedRevision:saved.revision,baseVersionId:oldRole.versionId,operationId:revision.revisionId},p).state).toBe('previewed')
  expect(await adoption.apply(revision,p)).toMatchObject({state:'decision_saved'})
  expect((await adoption.recover(revision,p)).state).toBe('projected')
  expect(calls).toHaveLength(requests);expect(f.observed).toHaveLength(commands)
  const staged=f.coordinator.store.latest(projectId,f.root)!
  expect(staged.stageRefreshRequired).toEqual([shapeId('board')])
  const newRole=staged.stageDeliveries!.find(d=>d.nodeId===shapeId('role')&&!d.stale)!.outputRefs[0]
  expect(newRole.versionId).not.toBe(oldRole.versionId)
  expect(f.assets.read(projectId,newRole.versionId).value).toEqual({kind:'text',text:draft})
  expect(f.assets.currentProjectionAvailable(projectId,shapeId('board'))).toBe(false)
  if(kind==='agent'){
    expect(f.assets.currentProjectionAvailable(projectId,shapeId('board-tool'))).toBe(false)
    expect(f.assets.readSavedOutputs(f.file(),shapeId('board-tool'))).toEqual({})
    expect(()=>f.assets.previewSubmission({
      projectId,nodeId:shapeId('board-tool'),portId:'out-value',expectedGraphVersion:f.file().meta.graphVersion,
      submissionId:'old-private-preview',traceId:'qa-stale-tool',spanId:'qa-stale-tool'
    })).toThrow('ASSET_OUTPUT_UNAVAILABLE')
    expect(f.assets.read(projectId,oldBoard.versionId).ref).toEqual(oldBoard)
  }
  let confirmations=0
  const expiry=Date.now()+120000
  const authority:RefreshAuthority={
    readSavedProject:reader,
    authorize:(principal,_,ids,action)=>principal.id===p.id&&ids.every(id=>id===shapeId('board'))&&!(action==='wave'&&denyWave)?{stablePrincipalScope:'fixture-expanded-owner',authorizationRevision:'fixture-no-charge'}:null,
    quote:()=>({kind:'bounded',quoteId:'isolated-fixture-zero',currency:'CNY',maxMinorUnits:0,expiresAt:expiry}),
    confirm:async q=>{confirmations++;expect(q.scope.approvedCandidate).toEqual([shapeId('board')]);return true}
  }
  const operation={projectId,coordinatorId:f.root,runId:run.taskId,operationId:'expanded-refresh'}
  expectedRole=draft
  duringRefresh=true
  // The agent variant is a genuine missing-support red on the current narrow implementation.
  expect(f.coordinator.previewSelectiveRefresh({...operation,selectedNodeIds:[shapeId('board')]},p,authority).plan.approvedCandidate)
    .toEqual([shapeId('board')])
  if(fault!=='none'){
    await expect(f.coordinator.applySelectiveRefresh(operation,p,authority))
      .rejects.toThrow(fault==='revoke'?'WORKSPACE_FORBIDDEN':'FLOW_REFRESH_RECOVERY_REQUIRED')
    const pending=f.coordinator.store.latest(projectId,f.root)!
    expect(pending.stageRefresh?.state).toBe('recovery_required')
    expect(pending.outputs).toEqual([])
    expect(pending.stageRefreshRequired).toEqual([shapeId('board')])
    expect(pending.stageDeliveries!.find(d=>d.nodeId===shapeId('board'))).toMatchObject({stale:true,outputRefs:[oldBoard]})
    expect(f.assets.currentProjectionAvailable(projectId,shapeId('board-tool'))).toBe(false)
    expect(f.observed).toHaveLength(commands+(fault==='repeat-tool'?1:0))
    expect(calls).toHaveLength(requests+(fault==='repeat-tool'?2:1))
    expect(confirmations).toBe(1)
    await expect(f.coordinator.applySelectiveRefresh(operation,p,authority)).rejects.toThrow('FLOW_REFRESH_RECOVERY_REQUIRED')
    expect(confirmations).toBe(1)
    expect(f.observed).toHaveLength(commands+(fault==='repeat-tool'?1:0))
    return
  }
  const result=await f.coordinator.applySelectiveRefresh(operation,p,authority)
  expect(result.state).toBe('completed');expect(confirmations).toBe(1)
  expect(f.observed).toHaveLength(commands+1)
  const observed=f.observed.at(-1)!
  expect(observed.grant.command.targetNodeId).toBe(shapeId(kind==='processor'?'board':'board-tool'))
  expect(observed.grant.inputs[0].versions[0].ref).toEqual(newRole)
  expect(f.assets.read(projectId,result.completed[0].outputRefs[0].versionId).value).toEqual({kind:'text',text:draft})
  expect(calls).toHaveLength(requests+(kind==='agent'?2:0))
  const final=f.coordinator.store.latest(projectId,f.root)!
  expect(final.state).toBe('completed')
  expect(final.reworkHistory?.find(d=>d.nodeId===shapeId('board'))?.outputRefs).toEqual([oldBoard])
  for(const k of ['scene','prop']) expect(final.stageDeliveries?.find(d=>d.nodeId===shapeId(k))?.outputRefs).toEqual(delivery(k).outputRefs)
}
it.each(['processor','agent'] as const)('D5 expanded real scope %s uses only current fixed role after separate adoption and refresh',kind=>exerciseExpanded(kind),45000)
it.each(['revoke','repeat-tool'] as const)('D5 actual agent per-effect guard: %s leaves old delivery stale and never sends another tool',fault=>exerciseExpanded('agent',fault),45000)
