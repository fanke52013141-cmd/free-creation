// @vitest-environment jsdom
// Future full-scope red targets: actual initial host workflows, D4 adopted change, and
// positive selective-refresh expectations. No assertion is signed by a human; QA native adapter only.
import { assertRefreshExternalCollaboration } from './helpers/assert-refresh-external-collaboration'
import { beforeEach, expect, it, vi } from 'vitest'
import { prepareHumanTaskAction } from '../src/renderer/src/canvas/human-task-action'
import { useEditorStore } from '../src/renderer/src/stores/editor'
import { isCurrentHumanWait } from '../src/shared/agent-flow/human-task-ownership'
import Database from 'better-sqlite3'
import { join } from 'node:path'
import { FlowAgentDesktopHost } from '../src/main/agent-flow/desktop-host'
import { FlowCoordinatorHost } from '../src/main/agent-flow/coordinator-host'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { FlowGraphSchema, FlowNodeSchema, validateFlowGraph } from '../src/shared/agent-flow/flow-graph'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import { StageWorkspaceHost, stageWorkspaceFlagKey } from '../src/main/agent-flow/stage-workspace-host'
import { StageRevisionHost } from '../src/main/agent-flow/stage-revision-host'
import { FlowReviewStore } from '../src/main/agent-flow/review-store'
import type { RefreshAuthority, SelectiveRefreshResult } from '../src/main/agent-flow/selective-refresh-host-contract'
import { admitHumanTaskSubmission } from '../src/shared/agent-flow/human-task-submission'
import { HumanTaskInstanceSchema, type HumanTaskBinding } from '../src/shared/agent-flow/node-contracts'
import { pelicanGraph, QA_CARD, QA_BINDINGS } from './harness/agent-flow/stage-workspace/pelican-graph'
import { mount, projectId, shapeId, sendTool, useNodeFetchAbortSignals } from './helpers/agent-flow-minimum-input-fixture'

beforeEach(useNodeFetchAbortSignals)
type Mode='human-task'|'collaborative'|'review'|'loop'
export function controlRefreshGraph(mode:Mode){
  const g=pelicanGraph()
  g.graphId='refresh-control-'+mode
  g.exits=[mode==='review'?'board-review':'board','scene','prop']
  g.nodes=g.nodes.filter(n=>n.nodeId!=='board')
  g.edges=g.edges.filter(e=>e.to.nodeId!=='board')
  const selector={sourceStageKey:'role',sourcePortId:'out-text',path:'text',as:'text',required:true}
  const edge=(from:string,port:string,to:string,target:string)=>({kind:'data' as const,from:{nodeId:from,portId:port},to:{nodeId:to,portId:target}})
  const base={nodeId:'board',title:'选定更新控制阶段',goal:'仅依据当前角色的固定成果',completion:'仅交付当前角色内容',participation:'autonomous'}
  if(mode==='human-task'){
    g.nodes.push(FlowNodeSchema.parse({...base,kind:'human-task',participation:'human',humanOutputType:'text',humanRole:'owner',
      scopedInputs:{budgetBytes:4096,selectors:[{...selector,consumer:{kind:'human',nodeId:'board',targetPortId:'in-text'}}]}}))
    g.edges.push(edge('role','out-text','board','in-text'))
  }else if(mode==='loop'){
    g.nodes.push(FlowNodeSchema.parse({...base,kind:'capability',capability:'text-pass@1',
      loop:{maxIterations:2,exitCondition:[{kind:'output-field',stageKey:'board',path:'text',op:'equals',value:'never-reached'}]},
      scopedInputs:{budgetBytes:4096,selectors:[{...selector,consumer:{kind:'tool',nodeId:'board',targetPortId:'in-value'}}]}}))
    g.edges.push(edge('role','out-text','board','in-value'))
  }else{
    g.nodes.push(FlowNodeSchema.parse({...base,kind:'agent',participation:mode==='collaborative'?'collaborative':'autonomous',
      modelDefinitionId:QA_BINDINGS.agent,allowedNodeIds:['board-tool'],tools:[{id:'node.execute',version:'1'}],
      ...(mode==='collaborative'?{decisions:{allowed:['approve','edit']},professional:{profile:'professional-v1',approval:'human',outputs:[{portId:'out-text',kind:'text',minCount:1,maxCount:1}]}}:
        {professional:{profile:'professional-v1',approval:'ai-review',outputs:[{portId:'out-text',kind:'text',minCount:1,maxCount:1}]}}),
      scopedInputs:{budgetBytes:4096,requestBudgetBytes:32768,selectors:[
        {...selector,consumer:{kind:'model'}},{...selector,consumer:{kind:'tool',nodeId:'board-tool',targetPortId:'in-value'}}]}}))
    g.nodes.push(FlowNodeSchema.parse({nodeId:'board-tool',title:'固定文字',kind:'capability',toolOf:'board',capability:'text-pass@1',
      goal:'只固定授权文字',completion:'只固定授权文字',participation:'autonomous'}))
    g.edges.push(edge('role','out-text','board','in-text'),edge('role','out-text','board-tool','in-value'))
    if(mode==='review'){
      g.nodes.push(FlowNodeSchema.parse({nodeId:'board-review',title:'独立审核',kind:'review',goal:'评审固定版本',completion:'核对固定成果',
        participation:'autonomous',modelDefinitionId:QA_BINDINGS.agent,review:{criteria:'须核对当前角色',rejectPolicy:'stop',maxReworks:1},
        scopedInputs:{budgetBytes:4096,requestBudgetBytes:32768,selectors:[{sourceStageKey:'board',sourcePortId:'out-text',path:'',required:true,consumer:{kind:'model'}}]}}))
      g.edges.push(edge('board','out-text','board-review','in-text'))
    }
  }
  return FlowGraphSchema.parse(g)
}
it.each(['human-task','collaborative','review','loop','human-open-loss','human-submit-loss','review-reject','review-revoke','review-wire-revoke','review-response-loss','review-rework-accept','review-rework-exhausted','review-rework-revoked','review-rework-prior-budget','review-rework-positive-cost','review-rework-lost'] as const)('D5 actual selected control %s must create a new scoped decision/round, never re-use old output',async label=>{
  const openLoss=label==='human-open-loss',submitLoss=label==='human-submit-loss'
  const mode:Mode=openLoss||submitLoss?'human-task':label.startsWith('review-')?'review':label as Mode
  const graph=controlRefreshGraph(mode)
  const rework=label.startsWith('review-rework-')
  if(rework)graph.nodes.find(n=>n.nodeId==='board-review')!.review!.rejectPolicy='rework'

  const validation=validateFlowGraph(graph);expect(validation.ok,JSON.stringify(validation)).toBe(true)
  let roleContent=QA_CARD.proposal.role,reviewCalls=0,revoked=false,wireStopped=false
  const sdkCalls:string[]=[],reworkPackets:Array<{round:number;feedback?:string}>=[]
  const f=await mount(graph,{
    scopedModel:(url,assets,taskId)=>{
      const t=createScopedAgentFetchTransport(boundary=>createOpenAICompatible({name:'control-fixture',baseURL:url,
        fetch:async(input,init)=>{
          // The SDK has finished serializing, the product had already granted the review,
          // and the actual localhost transport has not run. Revoke in exactly this interval.
          if(label==='review-wire-revoke'&&roleContent!==QA_CARD.proposal.role&&typeof init?.body==='string'&&
            JSON.parse(init.body).tools?.some((t:{function?:{name?:string}})=>t.function?.name==='review_assets')){
            revoked=true;wireStopped=true
          }
          return boundary(input,init)
        }}).chatModel('fixture'),fetch)
      return new AgentSdkModel(t.model,projectId,assets,{traceId:'control-fixture',taskId},undefined,t)
    },
    respond:(raw,res,i)=>{
      const frame=JSON.parse(raw)
      if(frame.tools?.some((t:{function?:{name?:string}})=>t.function?.name==='review_assets')){
        reviewCalls++;expect(raw).toContain(roleContent);expect(raw).not.toContain(QA_CARD.privateNote)
        if(roleContent!==QA_CARD.proposal.role)expect(raw).not.toContain(QA_CARD.proposal.role)
        const passed=label==='review-rework-prior-budget' ? reviewCalls===2 : !((label==='review-reject'||rework)&&reviewCalls===2 || label==='review-rework-exhausted'&&reviewCalls===3)
        return sendTool(res,'review_assets',{passed,feedback:passed?'合成固定稿审核通过':'新稿不符合要求，不能接受',issues:[]},i)
      }
      const packet=JSON.parse(frame.messages.find((m:{role:string})=>m.role==='user').content)
      if(packet.rework){
        expect(packet.rework).toEqual({round:1,feedback:'新稿不符合要求，不能接受'})
        expect(raw).not.toContain(QA_CARD.privateNote);reworkPackets.push(packet.rework)
      }
      const target=packet.targets[0].nodeId
      const stage=['role','scene','prop','board'].find(k=>target===shapeId(k+'-tool'))
      if(!stage)throw Error('UNEXPECTED_MODEL_TARGET')
      expect(raw).toContain(stage==='board'?roleContent:QA_CARD.proposal[stage as 'role'|'scene'|'prop'])
      expect(raw).not.toContain(QA_CARD.privateNote)
      sdkCalls.push(stage)
      const receipt=packet.receipts?.at(-1)
      return receipt?sendTool(res,'finish_task',{outputs:receipt.outputRefs},i):sendTool(res,'execute_node',{targetNodeId:target},i)
    }
  })
  const submitHuman=(nodeName:string,submissionId:string,value:{kind:'text';text:string}|{kind:'json';data:unknown})=>{
    const card=f.card(shapeId(nodeName)),inst=HumanTaskInstanceSchema.parse(JSON.parse(String(card.meta.humanTask)))
    const result=admitHumanTaskSubmission(card,{submissionId,expectedRevision:inst.revision,binding:inst.binding,value})
    if(!result.ok)throw Error(result.code)
    card.meta.humanTaskPending=JSON.stringify(result.pending)
    return inst
  }
  const submitGate=async(nodeName:string,id:string)=>{
    const identity={projectId,nodeId:shapeId(nodeName)},collab=f.host.collaboration(identity)!,gate=collab.task.humanGate!
    await f.host.cooperate({...identity,action:'submit',taskId:collab.task.taskId,waitRevision:collab.task.waitRevision,
      revision:collab.revision,eventId:id,gateId:gate.gateId,decision:'approve',text:'',selectedOutputs:[gate.proposalRefs[0]]})
    return gate
  }
  const first=await f.start();expect(first.task.state).toBe('waiting')
  submitHuman('script','control-script',{kind:'json',data:QA_CARD})
  const role=await f.advance(first.task);expect(role.task.state).toBe('waiting')
  await submitGate('role','control-initial-role')
  let finished=await f.advance(role.task),oldGateId:string|undefined,oldHumanTaskId:string|undefined,oldHumanBinding:HumanTaskBinding|undefined
  if(mode==='human-task'){
    expect(finished.task.state).toBe('waiting')
    const old=submitHuman('board','control-initial-board',{kind:'text',text:roleContent})
    oldHumanTaskId=old.binding?.taskId;oldHumanBinding=old.binding
    finished=await f.advance(finished.task)
  }else if(mode==='collaborative'){
    expect(finished.task.state).toBe('waiting')
    const old=await submitGate('board','control-initial-board')
    oldGateId=old.gateId;oldHumanTaskId=old.taskId
    finished=await f.advance(finished.task)
  }
  expect(finished.task.state).toBe('completed')
  const run=f.coordinator.store.latest(projectId,f.root)!
  const stage=(id:string)=>run.stageDeliveries!.findLast(d=>d.nodeId===shapeId(id)&&!d.stale)!
  const oldRole=stage('role').outputRefs[0],oldBoard=stage('board').outputRefs[0]
  const oldReview=run.reviews?.find(x=>x.nodeId===shapeId('board-review'))
  if(mode==='review')expect(oldReview?.state).toBe('passed')
  if(label==='review-rework-prior-budget')expect(oldReview?.round).toBe(1)
  if(mode==='loop')expect(run.children.filter(x=>x.nodeId===shapeId('board')&&x.state==='completed')).toHaveLength(2)
  const calls=sdkCalls.length,commands=f.observed.length,reviews=reviewCalls,priorRetryPackets=reworkPackets.length
  const p={id:'control-fixture-owner',source:'desktop' as const},reader=(id:string)=>id===projectId?f.file():null
  f.db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run(stageWorkspaceFlagKey(projectId),'true')
  const ws=new StageWorkspaceHost(f.db,{readProject:reader,readRevisionProject:reader,isActive:()=>true,
    authorize:x=>({principalId:x.id,readBody:true,write:true,canReadTurn:()=>true})})
  const revisionHost=new StageRevisionHost(f.db,{workspace:ws,coordinator:f.coordinator,readProject:reader,confirm:async()=>true})
  const target={projectId,coordinatorId:f.root,nodeId:shapeId('role'),stageKey:shapeId('role'),identity:{kind:'run' as const,runId:run.taskId}}
  const oldBranch=ws.open(target,p),draft='当前角色修订后固定正文。'
  const saved=ws.save({...target,branchId:oldBranch.branchId,expectedRevision:oldBranch.revision,operationId:'control-save',patch:{draft}},p)
  const revision={projectId,revisionId:'control-adopt'}
  expect(revisionHost.preview({...target,branchId:oldBranch.branchId,expectedRevision:saved.revision,baseVersionId:oldRole.versionId,operationId:revision.revisionId},p).state).toBe('previewed')
  expect(await revisionHost.apply(revision,p)).toMatchObject({state:'decision_saved'})
  expect((await revisionHost.recover(revision,p)).state).toBe('projected')
  expect(sdkCalls).toHaveLength(calls);expect(f.observed).toHaveLength(commands);expect(reviewCalls).toBe(reviews)
  const changed=f.coordinator.store.latest(projectId,f.root)!
  const newRole=changed.stageDeliveries!.find(d=>d.nodeId===shapeId('role')&&!d.stale)!.outputRefs[0]
  expect(newRole.versionId).not.toBe(oldRole.versionId)
  expect(f.assets.read(projectId,oldRole.versionId).ref).toEqual(oldRole)
  expect(f.assets.read(projectId,oldBoard.versionId).ref).toEqual(oldBoard)
  expect(changed.stageRefreshRequired).toContain(shapeId('board'))
  roleContent=draft
  const op={projectId,coordinatorId:f.root,runId:run.taskId,operationId:'control-refresh'}
  const selected=mode==='review'?'board-review':'board'
  const expiry=Date.now()+120000;let confirms=0,quoteChanged=false
  const authority:RefreshAuthority={readSavedProject:reader,
    authorize:(principal,_,scope,action)=>principal.id===p.id&&!(revoked&&action==='wave')&&scope.every(x=>x===shapeId('board')||mode==='review'&&x===shapeId('board-review'))?{stablePrincipalScope:p.id,authorizationRevision:'qa-control-epoch'}:null,
    quote:()=>({kind:'bounded',quoteId:quoteChanged?'qa-changed':'qa-local-no-charge',currency:'CNY',maxMinorUnits:label==='review-rework-positive-cost'?1:0,expiresAt:expiry}),
    confirm:async()=>{confirms++;return true}}
  // On the pre-expansion source this positive expectation exposes the real unsupported scope.
  const plan=f.coordinator.previewSelectiveRefresh({...op,selectedNodeIds:[shapeId(selected)]},p,authority).plan
  expect(plan.approvedCandidate).toEqual(mode==='review'?[shapeId('board'),shapeId('board-review')]:[shapeId('board')])
  const recoverLostHuman=async(wanted:'waiting'|'completed')=>{
    const current=f.coordinator.store.latest(projectId,f.root)!
    expect(current.stageRefresh?.state).toBe('recovery_required')
    expect(current.stageRefreshRequired).toEqual([shapeId('board')]);expect(current.outputs).toEqual([])
    expect(current.stageDeliveries?.find(d=>d.nodeId===shapeId('board'))?.stale).toBe(true)
    expect(f.assets.currentProjectionAvailable(projectId,shapeId('board'))).toBe(false)
    const last=f.observed.at(-1)!
    expect(last.receipt.state).toBe(wanted==='waiting'?'skipped':'committed')
    expect(f.observed).toHaveLength(commands+(wanted==='waiting'?1:2));expect(sdkCalls).toHaveLength(calls);expect(confirms).toBe(1)
    const saved=structuredClone(f.file()),dbPath=join(f.directory,'scoped-inputs.sqlite')
    const commandCount=Number(f.db.prepare('SELECT COUNT(*) FROM flow_commands').pluck().get())
    const assetCount=Number(f.db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())
    f.closeForRestart()
    const db=new Database(dbPath)
    try{
      db.pragma('foreign_keys=ON')
      const open=(id:string)=>id===projectId?saved:null
      const forbidden=async()=>{throw Error('RECOVERY_MUST_NOT_EXECUTE')}
      const host=new FlowAgentDesktopHost(db,open,{ledger:new FlowCommandLedger(db,open),isActive:()=>true,deliver:forbidden},forbidden)
      const co=new FlowCoordinatorHost(db,open,()=>true,host,forbidden,forbidden);host.setCoordinator(co)
      // Reopened receipt authority can read or settle known facts, never revive an expired/live grant.
      const readOnly:RefreshAuthority={...authority,readSavedProject:open,authorize:(who,r,ids,action)=>action==='wave'?null:authority.authorize(who,r,ids,action)}
      expect(co.inspectSelectiveRefresh(op,p,readOnly)?.state).toBe('recovery_required')
      for(const status of ['pending','unknown']){
        db.prepare('UPDATE flow_commands SET state=? WHERE project_id=? AND command_id=?').run(status,projectId,last.receipt.commandId)
        try{expect(()=>co.recoverSelectiveRefresh(op,p,readOnly)).toThrow('FLOW_COMMAND_OUTCOME_UNKNOWN')}
        finally{db.prepare('UPDATE flow_commands SET state=? WHERE project_id=? AND command_id=?').run(last.receipt.state,projectId,last.receipt.commandId)}
      }
      const card=(saved.tldrawSnapshot as {store:Record<string,{meta:Record<string,unknown>}>}).store[shapeId('board')]
      const key=wanted==='waiting'?'humanTaskView':'humanTask',previous=card.meta[key]
      card.meta[key]='{"forged":"not matching saved task"}'
      try{expect(()=>co.recoverSelectiveRefresh(op,p,readOnly)).toThrow('FLOW_REFRESH_RECOVERY_REQUIRED')}
      finally{card.meta[key]=previous}
      expect(co.store.latest(projectId,f.root)?.stageRefreshRequired).toEqual([shapeId('board')])
      const recovered=co.recoverSelectiveRefresh(op,p,readOnly)
      expect(recovered.state).toBe(wanted)
      expect(co.recoverSelectiveRefresh(op,p,readOnly)).toEqual(recovered)
      expect(co.inspectSelectiveRefresh(op,p,readOnly)).toEqual(recovered)
      if(wanted==='waiting'){
        expect(recovered.humanWait).toMatchObject({nodeId:shapeId('board'),taskId:last.receipt.taskId})
        await expect(co.resumeSelectiveRefresh({...op,...recovered.humanWait},p,readOnly)).rejects.toThrow('WORKSPACE_FORBIDDEN')
        expect(co.store.latest(projectId,f.root)?.outputs).toEqual([])
      }else{
        expect(await co.applySelectiveRefresh(op,p,readOnly)).toEqual(recovered)
        expect(co.store.latest(projectId,f.root)?.stageRefreshRequired).toBeUndefined()
        expect(co.store.latest(projectId,f.root)?.outputs).toEqual([
          ...last.receipt.outputRefs,...stage('scene').outputRefs,...stage('prop').outputRefs
        ])
        for(const id of ['scene','prop'])
          expect(co.store.latest(projectId,f.root)?.stageDeliveries?.find(d=>d.nodeId===shapeId(id))?.outputRefs).toEqual(stage(id).outputRefs)
        expect(co.store.latest(projectId,f.root)?.stageDeliveries?.find(d=>d.nodeId===shapeId('board'))?.humanDecided).toBe(true)
      }
      expect(Number(db.prepare('SELECT COUNT(*) FROM flow_commands').pluck().get())).toBe(commandCount)
      expect(Number(db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())).toBe(assetCount)
      expect(sdkCalls).toHaveLength(calls);expect(confirms).toBe(1)
    }finally{db.close()}
  }
  if(openLoss){
    const execute=f.host.executeNodeCommand.bind(f.host)
    const lost=vi.spyOn(f.host,'executeNodeCommand').mockImplementationOnce(async (...args)=>{
      const receipt=await execute(...args);expect(receipt.state).toBe('skipped');throw Error('qa-open-committed-response-lost')
    })
    try{await expect(f.coordinator.applySelectiveRefresh(op,p,authority)).rejects.toThrow('qa-open-committed-response-lost')}
    finally{lost.mockRestore()}
    await recoverLostHuman('waiting')
    return
  }
  if(rework){
    if(label==='review-rework-revoked'){
      const old=authority.authorize
      authority.authorize=(actor,ref,ids,action)=>action==='wave'&&reviewCalls>=2?null:old(actor,ref,ids,action)
    }
    if(label==='review-rework-lost'){
      const publish=f.coordinator['publish'].bind(f.coordinator)
      const spy=vi.spyOn(f.coordinator as unknown as {publish:typeof publish},'publish').mockImplementation(async(g,sig)=>{
        await publish(g,sig);if(g.kind==='review'&&reviewCalls===2)throw Error('qa-lost-rework-denial')
      })
      try{await expect(f.coordinator.applySelectiveRefresh(op,p,authority)).rejects.toThrow('qa-lost-rework-denial')}
      finally{spy.mockRestore()}
    }else if(label==='review-rework-accept'){
      const result=await f.coordinator.applySelectiveRefresh(op,p,authority)
      expect(result.state).toBe('completed')
      expect(result.completed.map(x=>x.nodeId)).toEqual([shapeId('board'),shapeId('board-review')])
      expect(f.coordinator.recoverSelectiveRefresh(op,p,authority)).toEqual(result)
      expect(await f.coordinator.applySelectiveRefresh(op,p,authority)).toEqual(result)
    }else await expect(f.coordinator.applySelectiveRefresh(op,p,authority)).rejects.toThrow(
      label==='review-rework-exhausted'||label==='review-rework-prior-budget'?'FLOW_REVIEW_BUDGET_EXHAUSTED':label==='review-rework-positive-cost'?'FLOW_REFRESH_COST_UNVERIFIED':/WORKSPACE_FORBIDDEN|FLOW_REFRESH_PREVIEW_CHANGED/)
    const after=f.coordinator.store.latest(projectId,f.root)!
    const issued=label==='review-rework-accept'||label==='review-rework-exhausted'
    expect(sdkCalls).toHaveLength(calls+(issued?4:2));expect(reviewCalls).toBe(reviews+(issued?2:1))
    expect(f.observed).toHaveLength(commands+(issued?2:1));expect(confirms).toBe(1)
    const newCommands=f.observed.slice(commands);expect(new Set(newCommands.map(c=>c.grant.command.taskId)).size).toBe(newCommands.length)
    for(const c of newCommands){expect(c.grant.command.targetNodeId).toBe(shapeId('board-tool'));expect(c.grant.inputs[0].versions[0].ref).toEqual(newRole)}
    const cycle=after.reviews!.find(c=>c.nodeId===shapeId('board-review'))!
    expect(cycle.round).toBe((oldReview?.round??0)+(issued?1:0))
    expect(reworkPackets).toHaveLength(priorRetryPackets+(issued?2:0))
    expect(after.reworkRound??0).toBe((changed.reworkRound??0)+1)
    expect(after.revisionOrdinal).toBe(changed.revisionOrdinal)
    if(label==='review-rework-accept'){
      expect(cycle.state).toBe('passed')
      expect(cycle.decision?.subjects).toEqual(newCommands[1].receipt.outputRefs)
      expect(newCommands[1].receipt.outputRefs).not.toEqual(newCommands[0].receipt.outputRefs)
      expect(after.stageDeliveries?.findLast(d=>d.nodeId===shapeId('board')&&!d.stale)?.outputRefs).toEqual(newCommands[1].receipt.outputRefs)
    }else{
      expect(after.outputs).toEqual([]);expect(after.stageRefreshRequired).toEqual(expect.arrayContaining([shapeId('board'),shapeId('board-review')]))
      expect(after.stageDeliveries?.some(d=>d.nodeId===shapeId('board')&&!d.stale)).toBe(false)
      for(let i=0;i<2;i++)expect(f.coordinator.recoverSelectiveRefresh(op,p,{...authority,authorize:(actor,q,ids,action)=>action==='wave'?null:authority.authorize(actor,q,ids,action)}).state).toBe('recovery_required')
    }
    expect(sdkCalls).toHaveLength(calls+(issued?4:2));expect(f.observed).toHaveLength(commands+(issued?2:1));expect(reviewCalls).toBe(reviews+(issued?2:1));expect(confirms).toBe(1)
    for(const key of ['scene','prop'])expect(after.stageDeliveries?.find(d=>d.nodeId===shapeId(key))?.outputRefs).toEqual(stage(key).outputRefs)
    return
  }
  if(label==='review-reject'||label==='review-revoke'||label==='review-wire-revoke'){
    if(label==='review-revoke'){
      const original=authority.authorize
      authority.authorize=(actor,q,ids,action)=>{
        const run=f.coordinator.store.latest(projectId,f.root)
        if(action==='wave'&&run?.stageRefresh&&run.reviews?.some(c=>c.state==='pending'))return null
        return original(actor,q,ids,action)
      }
    }
    await expect(f.coordinator.applySelectiveRefresh(op,p,authority)).rejects.toThrow(
      label==='review-reject'?'FLOW_REVIEW_STOPPED':'WORKSPACE_FORBIDDEN')
    if(label==='review-wire-revoke')expect(wireStopped).toBe(true)
    const held=f.coordinator.store.latest(projectId,f.root)!
    const pending=held.reviews!.find(r=>r.nodeId===shapeId('board-review'))!
    const published=new FlowReviewStore(f.db).forRequest(projectId,pending.requestId)
    if(label==='review-reject'){
      expect(pending.state).toBe('rejected');expect(published?.decision.passed).toBe(false)
      expect(published?.decision.subjects).not.toEqual([oldBoard])
    }else expect(published).toBeNull()
    expect(held.outputs).toEqual([])
    expect(held.stageRefreshRequired).toEqual(expect.arrayContaining([shapeId('board'),shapeId('board-review')]))
    expect(held.stageDeliveries!.filter(d=>d.nodeId===shapeId('board')&&!d.stale)).toHaveLength(0)
    expect(held.stageDeliveries!.filter(d=>d.nodeId===shapeId('board')&&d.stale)[0]?.outputRefs).toEqual([oldBoard])
    expect(f.assets.read(projectId,oldBoard.versionId).ref).toEqual(oldBoard)
    expect(reviewCalls).toBe(reviews+(label==='review-reject'?1:0))
    expect(sdkCalls).toHaveLength(calls+2);expect(f.observed).toHaveLength(commands+1)
    for(let i=0;i<2;i++)expect(f.coordinator.recoverSelectiveRefresh(op,p,authority).state).toBe('recovery_required')
    expect(reviewCalls).toBe(reviews+(label==='review-reject'?1:0))
    expect(sdkCalls).toHaveLength(calls+2);expect(f.observed).toHaveLength(commands+1);expect(confirms).toBe(1)
    return
  }
  let result:SelectiveRefreshResult
  if(label==='review-response-loss'){
    const publish=f.coordinator['publish'].bind(f.coordinator)
    const spy=vi.spyOn(f.coordinator as unknown as {publish:typeof publish},'publish').mockImplementation(async(g,sig)=>{
      await publish(g,sig);if(g.kind==='review')throw Error('qa-review-projected-response-lost')
    })
    try{await expect(f.coordinator.applySelectiveRefresh(op,p,authority)).rejects.toThrow('qa-review-projected-response-lost')}
    finally{spy.mockRestore()}
    const observer={...authority,authorize:(actor:Parameters<RefreshAuthority['authorize']>[0],q:Parameters<RefreshAuthority['authorize']>[1],ids:readonly string[],action:Parameters<RefreshAuthority['authorize']>[3])=>
      action==='wave'?null:authority.authorize(actor,q,ids,action)}
    result=f.coordinator.recoverSelectiveRefresh(op,p,observer)
    expect(f.coordinator.recoverSelectiveRefresh(op,p,observer)).toEqual(result)
    expect(sdkCalls).toHaveLength(calls+2);expect(reviewCalls).toBe(reviews+1);expect(confirms).toBe(1)
  }else result=await f.coordinator.applySelectiveRefresh(op,p,authority)
  if(mode==='human-task'||mode==='collaborative'){
    expect(result.state).toBe('waiting')
    const paused=f.coordinator.store.latest(projectId,f.root)!
    expect(paused.outputs).toEqual([])
    const child=paused.children.findLast(c=>c.nodeId===shapeId('board'))!
    expect(child.state).toBe('waiting');expect(child.taskId).not.toBe(oldHumanTaskId)
    expect(paused.stageDeliveries?.find(d=>d.nodeId===shapeId('board'))).toMatchObject({stale:true,outputRefs:[oldBoard]})
    let waitRevision:number
    if(mode==='human-task'){
      const wait=result.humanWait!
      expect(wait).toEqual({nodeId:child.nodeId,taskId:child.taskId,waitRevision:child.humanTaskWaitRevision})
      const shown=HumanTaskInstanceSchema.parse(JSON.parse(String(f.card(child.nodeId).meta.humanTask)))
      const ordinary=f.coordinator.store.overview(projectId,f.root,f.file())!
      expect(ordinary.selectiveRefreshHumanWait).toBeUndefined()
      expect(isCurrentHumanWait(ordinary,child.nodeId,shown.binding!)).toBe(false)
      const overview=f.coordinator.store.overview(projectId,f.root,f.file(),f.file())!
      expect(overview.paused).toBe(true);expect(overview.state).toBe('waiting')
      expect(overview.staleNodeIds).toContain(child.nodeId)
      expect(overview.selectiveRefreshHumanWait).toEqual({nodeId:child.nodeId,taskId:child.taskId,
        waitRevision:shown.binding!.waitRevision,inputPlanHash:shown.binding!.inputPlanHash})
      for(const change of [{nodeId:'foreign'},{taskId:'old'},{waitRevision:shown.binding!.waitRevision+1},{inputPlanHash:'sha256:'+'0'.repeat(64)}])
        expect(isCurrentHumanWait({...overview,selectiveRefreshHumanWait:{...overview.selectiveRefreshHumanWait!,...change}},child.nodeId,shown.binding!)).toBe(false)
      const tampered=structuredClone(f.file())
      const bad=(tampered.tldrawSnapshot as {store:Record<string,{meta:Record<string,unknown>}>}).store[child.nodeId]
      bad.meta.humanTaskView='{"forged":true}'
      expect(f.coordinator.store.overview(projectId,f.root,f.file(),tampered)?.selectiveRefreshHumanWait).toBeUndefined()
      Object.assign(window.api,{flowRunOverview:async(q:{projectId:string;nodeId:string})=>({
        ok:true,data:{projectId:q.projectId,overview:f.coordinator.store.overview(q.projectId,q.nodeId,f.file(),f.file())}
      })})
      const ui=await prepareHumanTaskAction({editor:useEditorStore.getState().editor!,projectId,
        ownerId:f.root,shapeId:f.card(child.nodeId).id,observed:shown,value:{kind:'text',text:draft}})
      // Actual saved C4 owner + current wait is legal even though generic graph execution is paused.
      expect(ui).toMatchObject({ok:true,kind:'pending'})
      expect(isCurrentHumanWait(overview,child.nodeId,shown.binding!)).toBe(true)
      const request={...op,...wait}
      const before={commands:f.observed.length,assets:Number(f.db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get()),sdk:sdkCalls.length,confirms}
      const assertInert=()=>{
        expect(f.observed).toHaveLength(before.commands);expect(sdkCalls).toHaveLength(before.sdk)
        expect(Number(f.db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())).toBe(before.assets)
        expect(confirms).toBe(before.confirms)
        expect(f.coordinator.store.latest(projectId,f.root)?.stageRefresh?.state).toBe('awaiting_human')
      }
      expect(f.coordinator.inspectSelectiveRefresh(op,p,authority)).toEqual(result)
      expect(f.coordinator.recoverSelectiveRefresh(op,p,authority)).toEqual(result)
      await expect(f.coordinator.resumeSelectiveRefresh(request,p,authority)).rejects.toThrow('HUMAN_TASK_REVISION_CONFLICT')
      await expect(f.coordinator.resumeSelectiveRefresh({...request,taskId:oldHumanTaskId},p,authority)).rejects.toThrow('HUMAN_TASK_REVISION_CONFLICT')
      await expect(f.coordinator.resumeSelectiveRefresh({...request,waitRevision:wait.waitRevision+1},p,authority)).rejects.toThrow('HUMAN_TASK_REVISION_CONFLICT')
      await expect(f.coordinator.resumeSelectiveRefresh({...request,humanConfirmed:true,body:'forge'},p,authority)).rejects.toThrow()
      await expect(f.coordinator.resumeSelectiveRefresh(request,{...p,id:'other-owner'},authority)).rejects.toThrow('WORKSPACE_FORBIDDEN')
      expect(admitHumanTaskSubmission(f.card(child.nodeId),{submissionId:'old-replay',
        expectedRevision:oldHumanBinding!.waitRevision,binding:oldHumanBinding,value:{kind:'text',text:'old'}})).toMatchObject({ok:false,code:'HUMAN_TASK_REVISION_CONFLICT'})
      assertInert()
      const pending=submitHuman('board','control-fresh-board',{kind:'text',text:draft})
      expect(pending.binding?.taskId).toBe(child.taskId)
      waitRevision=pending.binding!.waitRevision
      quoteChanged=true
      await expect(f.coordinator.resumeSelectiveRefresh(request,p,authority)).rejects.toThrow('FLOW_REFRESH_COST_UNVERIFIED')
      quoteChanged=false;revoked=true
      await expect(f.coordinator.resumeSelectiveRefresh(request,p,authority)).rejects.toThrow('WORKSPACE_FORBIDDEN')
      assertInert()
      revoked=false // QA authority control, not a stand-in for a real human authorization.
    }else{
      const current=f.host.collaboration({projectId,nodeId:shapeId('board')})!
      const gate=current.task.humanGate!
      expect(gate.gateId).not.toBe(oldGateId);expect(gate.taskId).toBe(child.taskId)
      const wait={...op,nodeId:child.nodeId,taskId:child.taskId,waitRevision:gate.waitRevision}
      const baseline={commands:f.observed.length,sdk:sdkCalls.length,confirms,assets:Number(f.db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())}
      const unchanged=()=>{
        expect(f.observed).toHaveLength(baseline.commands);expect(sdkCalls).toHaveLength(baseline.sdk);expect(confirms).toBe(baseline.confirms)
        expect(Number(f.db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())).toBe(baseline.assets)
        expect(f.coordinator.store.latest(projectId,f.root)?.stageRefresh?.state).toBe('awaiting_human')
        expect(f.assets.read(projectId,oldBoard.versionId).ref).toEqual(oldBoard)
      }
      await expect(f.coordinator.resumeSelectiveRefresh(wait,p,authority)).rejects.toThrow('HUMAN_TASK_REVISION_CONFLICT')
      await expect(f.coordinator.resumeSelectiveRefresh({...wait,taskId:oldHumanTaskId},p,authority)).rejects.toThrow('HUMAN_TASK_REVISION_CONFLICT')
      await expect(f.coordinator.resumeSelectiveRefresh({...wait,waitRevision:gate.waitRevision+1},p,authority)).rejects.toThrow('HUMAN_TASK_REVISION_CONFLICT')
      await expect(f.coordinator.resumeSelectiveRefresh({...wait,humanConfirmed:true},p,authority)).rejects.toThrow()
      await expect(f.coordinator.resumeSelectiveRefresh(wait,{...p,id:'different-owner'},authority)).rejects.toThrow('WORKSPACE_FORBIDDEN')
      const submit={projectId,nodeId:child.nodeId,action:'submit' as const,taskId:child.taskId,
        waitRevision:gate.waitRevision,revision:current.revision,gateId:gate.gateId,
        decision:'approve' as const,text:'',selectedOutputs:[gate.proposalRefs[0]]}
      await assertRefreshExternalCollaboration(f,{...submit,eventId:'qa-external-before-dialog'},shapeId('role'),oldGateId!)
      for(const gateId of [gate.gateId,oldGateId]){
        await expect(f.host.cooperate({input:{...submit,eventId:'qa-external-gate',gateId},origin:{kind:'external',clientId:'cli'}}))
          .rejects.toThrow('FLOW_REFRESH_SCOPE_CHANGED')
      }
      await expect(f.host.cooperate({...submit,eventId:'qa-stale-gate',gateId:oldGateId})).rejects.toThrow('RESUME_CONFLICT')
      await expect(f.host.cooperate({...submit,eventId:'qa-stale-version',selectedOutputs:[oldBoard]})).rejects.toThrow('AGENT_OUTPUT_UNVERIFIED')
      expect(gate.allowed).toEqual(['approve'])
      for(const decision of ['reject','edit'] as const){
        await expect(f.host.cooperate({...submit,eventId:'qa-unapproved-action-'+decision,decision,
          ...(decision==='edit'?{editedOutput:{kind:'text' as const,text:'不在获批范围的变更'}}:{})})).rejects.toThrow('HUMAN_DECISION_NOT_ALLOWED')
      }
      unchanged()
      await submitGate('board','control-fresh-board-gate')
      quoteChanged=true
      await expect(f.coordinator.resumeSelectiveRefresh(wait,p,authority)).rejects.toThrow('FLOW_REFRESH_COST_UNVERIFIED')
      quoteChanged=false;revoked=true
      await expect(f.coordinator.resumeSelectiveRefresh(wait,p,authority)).rejects.toThrow('WORKSPACE_FORBIDDEN')
      unchanged();revoked=false
      waitRevision=gate.waitRevision
    }
    const resumable=f.coordinator as unknown as {resumeSelectiveRefresh(raw:unknown,principal:typeof p,a:RefreshAuthority):Promise<SelectiveRefreshResult>}
    if(submitLoss){
      const execute=f.host.executeNodeCommand.bind(f.host)
      const lost=vi.spyOn(f.host,'executeNodeCommand').mockImplementationOnce(async (...args)=>{
        const receipt=await execute(...args);expect(receipt.state).toBe('committed');throw Error('qa-human-submit-committed-response-lost')
      })
      try{await expect(resumable.resumeSelectiveRefresh({...op,nodeId:child.nodeId,taskId:child.taskId,waitRevision},p,authority)).rejects.toThrow('qa-human-submit-committed-response-lost')}
      finally{lost.mockRestore()}
      await recoverLostHuman('completed')
      return
    }
    result=await resumable.resumeSelectiveRefresh({...op,nodeId:child.nodeId,taskId:child.taskId,waitRevision},p,authority)
    const exactResume={...op,nodeId:child.nodeId,taskId:child.taskId,waitRevision}
    const finalEffects={commands:f.observed.length,sdk:sdkCalls.length,confirms,assets:Number(f.db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())}
    for(let i=0;i<2;i++)expect(await resumable.resumeSelectiveRefresh(exactResume,p,authority)).toEqual(result)
    await expect(resumable.resumeSelectiveRefresh({...exactResume,taskId:'not-the-consumed-wait'},p,authority)).rejects.toThrow('HUMAN_TASK_REVISION_CONFLICT')
    await expect(resumable.resumeSelectiveRefresh(exactResume,{...p,id:'different-owner'},authority)).rejects.toThrow('WORKSPACE_FORBIDDEN')
    expect(f.observed).toHaveLength(finalEffects.commands);expect(sdkCalls).toHaveLength(finalEffects.sdk);expect(confirms).toBe(finalEffects.confirms)
    expect(Number(f.db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())).toBe(finalEffects.assets)
  }
  expect(result.state).toBe('completed')
  const final=f.coordinator.store.latest(projectId,f.root)!
  expect(final.state).toBe('completed')
  expect(final.stageRefreshRequired).toBeUndefined()
  const now=final.stageDeliveries!.findLast(d=>d.nodeId===shapeId('board')&&!d.stale)!.outputRefs[0]
  expect(now.versionId).not.toBe(oldBoard.versionId)
  expect(f.assets.read(projectId,now.versionId).value).toEqual({kind:'text',text:draft})
  if(mode==='human-task'){
    expect(f.observed).toHaveLength(commands+2);expect(sdkCalls).toHaveLength(calls);expect(confirms).toBe(1)
    const receipt=f.coordinator.inspectSelectiveRefresh(op,p,authority)
    expect(receipt).toEqual(result)
    expect(f.coordinator.recoverSelectiveRefresh(op,p,authority)).toEqual(result)
    expect(await f.coordinator.applySelectiveRefresh(op,p,authority)).toEqual(result)
    expect(f.observed).toHaveLength(commands+2);expect(sdkCalls).toHaveLength(calls);expect(confirms).toBe(1)
  }
  if(mode==='review'){
    const refreshed=final.reviews!.find(x=>x.nodeId===shapeId('board-review'))!
    expect(refreshed.requestId).not.toBe(oldReview!.requestId)
    expect(refreshed.state).toBe('passed');expect(refreshed.decision?.subjects).toEqual([now])
    expect(new FlowReviewStore(f.db).forRequest(projectId,oldReview!.requestId)?.decision.subjects).toEqual(oldReview!.decision?.subjects)
    expect(reviewCalls).toBe(reviews+1)
  }
  if(mode==='loop'){
    const fresh=final.children.filter(c=>c.nodeId===shapeId('board')&&c.state==='completed'&&!run.children.some(o=>o.taskId===c.taskId))
    expect(fresh).toHaveLength(2);expect(new Set(fresh.map(c=>c.taskId)).size).toBe(2)
    expect(f.observed).toHaveLength(commands+2);expect(sdkCalls).toHaveLength(calls)
  }
  for(const k of ['scene','prop'])expect(final.stageDeliveries!.find(d=>d.nodeId===shapeId(k))?.outputRefs).toEqual(stage(k).outputRefs)
},45000)
