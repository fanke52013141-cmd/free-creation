import type Database from 'better-sqlite3'
/** Local engineering evidence only. No renderer, human signoff, or network transport. */
import {checkInvalidDrafts} from './agent-flow-plan-invalid'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {getDb,closeDb} from '../../src/main/store/db'
import {suggestFlowPlan} from '../../src/main/agent-flow/flow-plan-service'
import {FlowBuilderHost} from '../../src/main/agent-flow/builder-host'
import {FlowPlanReply, type FlowPlanRequest} from '../../src/shared/agent-flow/flow-plan'
import {buildCapabilityCatalog} from '../../src/shared/agent-flow/capability-catalog'
import {SHORT_FILM_GOAL} from '../../src/shared/agent-flow/plan-recipe-intent'
import {validateNodeSchema} from '../../src/shared/node-schemas'
import type {ProjectFile} from '../../src/shared/types'

async function verify(): Promise<void>{
  process.env.CANVAS_DATA_DIR=mkdtempSync(join(tmpdir(),'fc-d6-control-'))
  const get=(): ReturnType<typeof getDb>=>getDb()
  get().prepare("INSERT INTO projects(id,name,created_at,updated_at) VALUES ('p','isolated',0,0)").run()
  const file:ProjectFile={version:1,meta:{id:'p',name:'isolated',createdAt:0,updatedAt:0,graphVersion:0}, nodes:[],edges:[],groups:[],tldrawSnapshot:{store:{}}}
  let requests=0, catalogReads=0
  const host=(): FlowBuilderHost=>new FlowBuilderHost(get(),()=>file,()=>true,async()=>{requests++;throw Error('no model transport allowed')})
  let builder=host()
  const req:FlowPlanRequest={projectId:'p',intentId:'one',requestId:'req1',expectedPlanRevision:0,goal:SHORT_FILM_GOAL,specialistModel:'qa-binding',processingModel:'qa-processing',inputSource:'human-at-run',maxSteps:40,maxActiveMs:600000,maxParallelTasks:3}
  const suggest=(actual:unknown, principal='isolated-actor'): Promise<FlowPlanReply>=>suggestFlowPlan(actual,principal,{builder,isActive:()=>true,bindings:async()=>{catalogReads++;return {
   specialistBindings:new Set(['qa-binding']),processingBindings:new Set(['qa::processing']),processingKey:'qa::processing',catalog:buildCapabilityCatalog()}}})
  const parsed=async(input:unknown,principal?:string): Promise<Extract<FlowPlanReply, { ok: true }>>=>{
    const r=FlowPlanReply.parse(await suggest(input,principal))
    if(!r.ok)throw Error(JSON.stringify(r))
    return r
  }
  const gate=(enabled:boolean): Database.RunResult=>get().prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run('stageWorkspaceV1:p',enabled?'true':'false')
  assert.equal(builder.planEnabled('p'),false)
  assert.deepEqual(await suggest(req),{ok:false,issues:[{code:'WORKSPACE_DISABLED'}]})
  assert.equal(catalogReads,0);assert.equal(builder.listGraphPreviews('p').length,0)
  // Another project may opt in without enabling this one.
  get().prepare('INSERT INTO settings(key,value)VALUES(?,?)').run('stageWorkspaceV1:foreign','true')
  assert.equal(builder.planEnabled('p'),false)
  gate(true)
  const first=await parsed(req),other=await parsed(req,'another-actor')
  assert.equal(first.stages.length,6);assert.equal(first.stages.find(s=>s.id==='role')?.waitsForHuman,true)
  assert.notEqual(first.buildId,other.buildId); assert.equal((await parsed(req)).buildId,first.buildId)
  assert.deepEqual(first.stages.find(s=>s.id==='board')?.inputs,['role:out-json.text','scene:out-value.text','prop:out-value.text'])
  assert.equal(first.stages.some(s=>/image|video/.test(s.output)),false)
  console.log('PASS: local intents resolve -> scoped real compiler -> two isolated persisted plans; repeat request stable')
  checkInvalidDrafts((await builder.previewGraph({projectId:'p',buildId:first.buildId}))!.graph,{catalog:buildCapabilityCatalog(),specialistBindings:new Set(['qa-binding']),processingBindings:new Set(['qa::processing']),maxSteps:40,maxParallelTasks:3,maxActiveMs:600000})
  const userText = {id:'shape:separate',type:'text',contractVersion:3,ports:[],params:{},content:{}}
  file.nodes=[userText] as typeof file.nodes
  file.tldrawSnapshot={store:{[userText.id]:{id:userText.id,type:'node-card',props:{nodeType:'text',title:'separate',text:'changed',config:'{}'}}}}
  await assert.rejects(()=>builder.authorizeGraph({projectId:'p',buildId:first.buildId}),/FLOW_REVISION_CONFLICT/)
  file.nodes=[];file.tldrawSnapshot={store:{}}
  console.log('PASS E27: independent saved canvas edit invalidates old proposal; no new shape added by proposal')
  const alter={...req,requestId:'req2',expectedPlanRevision:1,roleMode:'human' as const}
  const second=await parsed(alter)
  assert.deepEqual(second.stages.find(s=>s.id==='board')?.inputs,['role:out-text.text','scene:out-value.text','prop:out-value.text']);
  assert.equal(second.revision,2);assert.equal(second.stages.find(s=>s.id==='role')?.executor,'human')
  await assert.rejects(()=>builder.authorizeGraph({projectId:'p',buildId:first.buildId}),/FLOW_REVISION_CONFLICT/)
  assert.equal((await builder.authorizeGraph({projectId:'p',buildId:other.buildId})).state,'preview')
  await assert.rejects(()=>parsed({...alter,requestId:'req3'}),/FLOW_REVISION_CONFLICT/)
  await assert.rejects(()=>parsed({...alter,roleMode:'collaborative'}),/REQUEST_ID_CONFLICT/)
  console.log('PASS: edit changes executor, invalidates old confirmation, isolates another actor, rejects changed replay')
  const lease='one-render-click'
  builder.claimPlanApply('p',second.buildId,lease)
  await assert.rejects(()=>parsed({...alter,expectedPlanRevision:2,requestId:'req3'}),/FLOW_REVISION_CONFLICT/)
  await assert.rejects(()=>builder.discardGraph({projectId:'p',buildId:second.buildId}),/FLOW_REVISION_CONFLICT/)
  builder.releasePlanClaim(second.buildId,'different-click')
  assert.throws(()=>builder.claimPlanApply('p',second.buildId,'other-click'),/FLOW_REVISION_CONFLICT/)
  builder.releasePlanClaim(second.buildId,lease)
  assert.equal((await builder.discardGraph({projectId:'p',buildId:second.buildId})).state,'discarded')
  console.log('PASS: same-render duplicate confirmation, replacement, cancellation cannot race a claimed preview')
  closeDb();builder=host()
  await assert.rejects(()=>builder.authorizeGraph({projectId:'p',buildId:second.buildId}),/FLOW_REVISION_CONFLICT/)
  const replay=await parsed(alter);assert.equal(replay.state,'discarded')
  assert.equal((await builder.authorizeGraph({projectId:'p',buildId:other.buildId})).state,'preview')
  const third=await parsed({...alter,expectedPlanRevision:2,requestId:'req3'});const before=Date.now
  try{Date.now=()=>third.expiresAt;await assert.rejects(()=>builder.authorizeGraph({projectId:'p',buildId:third.buildId}),/FLOW_REVISION_CONFLICT/)}finally{Date.now=before}
  console.log('PASS: reopen retains discarded/replay state, independent authority; expired preview denied')
  const count=(): number=>builder.listGraphPreviews('p').length,n=count()
  for(const override of [{goal:SHORT_FILM_GOAL+'并发布'},{sourceFiles:['secret.txt']},{maxSteps:1},{specialistModel:'unknown'}]){
    const r=await suggest({...req,...override});assert.equal(r.ok,false)
  }
  assert.equal(count(),n);assert.equal(requests,0);assert.deepEqual(file.tldrawSnapshot,{store:{}})
  const natural=await parsed({...req,intentId:'paraphrase',goal:'只输出分镜摘要，不要生成视频。场景和道具自动处理，剧本与角色跟我讨论，做一支十秒短片。'.replace('剧本与角色','剧本和角色')})
  assert.deepEqual(natural.stages,first.stages)
  const outline={version:1 as const,name:'访谈提纲',steps:[{key:'review',title:'归纳三条观点',instruction:'根据明确提交的访谈文本整理三条观点',completion:'用户审核后才采用',mode:'ai-with-human-review' as const,input:'source'}]}
  const custom={...req,intentId:'custom',goal:'从我的采访素材归纳三条观点',outline}
  const customResult=await parsed(custom)
  assert.equal(customResult.stages.length,2);assert.equal(customResult.stages.at(-1)?.output,'out-json')
  assert.equal(customResult.stages.at(-1)?.decider,'human')
  const bads=[{...custom,sourceFiles:['private']},{...custom,outline:{...outline,steps:[{...outline.steps[0],input:'review'}]}},{...custom,outline:{...outline,steps:[{...outline.steps[0],mode:'publish-video'}]}}]
  for(const x of bads)assert.equal((await suggest(x)).ok,false)
  assert.equal(requests,0)
  console.log('PASS: reordered natural goal -> identical stages; novel bounded business outline -> verified two stages; extra files, cycles and unregistered actions blocked without calls')
  const existing=await builder.previewGraph({projectId:'p',buildId:customResult.buildId})
  assert(existing?.planRevision)
  const num=builder.listGraphPreviews('p').length, looked=catalogReads
  gate(false)
  assert.deepEqual(await suggest(custom),{ok:false,issues:[{code:'WORKSPACE_DISABLED'}]})
  assert.deepEqual(await suggest({...custom,intentId:'disabled-fresh'}),{ok:false,issues:[{code:'WORKSPACE_DISABLED'}]})
  assert.equal(catalogReads,looked);assert.equal(builder.listGraphPreviews('p').length,num)
  assert.equal((await builder.previewGraph({projectId:'p',buildId:customResult.buildId}))?.state,'preview')
  assert.throws(()=>builder.claimPlanApply('p',customResult.buildId,'disabled-lease'),/WORKSPACE_DISABLED/)
  await assert.rejects(()=>builder.authorizeGraph({projectId:'p',buildId:customResult.buildId}),/WORKSPACE_DISABLED/)
  // Bypass the suggestion wrapper entirely; direct main graph proposal has an independent gate.
  assert.throws(()=>builder.proposePlanGraph({projectId:'p',graph:existing.graph,intentId:'disabled-direct',principal:'actor',requestId:'disabled-direct',expectedRevision:0,digest:'test'}),/WORKSPACE_DISABLED/)
  assert.equal((await builder.discardGraph({projectId:'p',buildId:customResult.buildId})).state,'discarded')
  const legacy=await builder.proposeGraph({projectId:'p',graph:existing.graph,requestId:'ordinary-legacy-disabled'})
  assert.equal(legacy.planRevision,undefined)
  assert.equal((await builder.authorizeGraph({projectId:'p',buildId:legacy.buildId})).state,'preview')
  console.log('PASS R06: default-off/foreign flag/replay/fresh/direct/claim/authorize blocked; old preview readable/cancellable, ordinary graph authorize unaffected; 0 model calls')
  const schema={id:'flow.script-card',version:1},card={role:'甲',scene:'乙',prop:'丙'}
  assert.equal(validateNodeSchema(schema,{proposal:card}).ok,true)
  for(const value of [{proposal:{...card,prop:' '}},{proposal:{...card,secret:'no'}},{proposal:card,secret:'no'}])assert.equal(validateNodeSchema(schema,value).ok,false)
  console.log('PASS: unknown intent / hidden inputs / budget / foreign model denied; raw source-card fields confined; 0 model calls, empty canvas')
}
export async function runHostControls(): Promise<void>{try{await verify()}finally{closeDb()}}
if(process.argv.includes('--d6-host'))runHostControls().catch(e=>{console.error(e);process.exitCode=1})
