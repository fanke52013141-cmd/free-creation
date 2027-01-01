/** Native loopback CLI and MCP (two real subprocesses) + direct host reference, NOT a GUI acceptance test. */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {startLocalAccessServer} from '../../src/main/agent-access/server'
import {LocalAccessService} from '../../src/main/agent-access/service'
import {publishFlowAgentAccessPort,type FlowAgentAccessPort} from '../../src/main/agent-access/flow-bridge'
import {createFlowPlanHost} from '../../src/main/agent-flow/flow-plan-host'
import {FlowBuilderHost} from '../../src/main/agent-flow/builder-host'
import {SqliteModelHost} from '../../src/main/model-host/sqlite-model-host'
import {getDb,closeDb} from '../../src/main/store/db'
import {createProject,openProject} from '../../src/main/store/projects.repo'
import {SHORT_FILM_GOAL} from '../../src/shared/agent-flow/plan-recipe-intent'
import {FlowPlanReply} from '../../src/shared/agent-flow/flow-plan'
import type {FlowPlanRequest} from '../../src/shared/agent-flow/flow-plan'

async function verify(): Promise<void>{
  const dir=mkdtempSync(join(tmpdir(),'fc-d6-transport-'))
  process.env.CANVAS_DATA_DIR=dir
  const db=getDb(), meta=createProject('synthetic D6',undefined,'d6-project'), id=meta.id
  db.prepare('INSERT INTO settings(key,value)VALUES(?,?)').run('stageWorkspaceV1:'+id,'true')
    db.prepare('INSERT INTO model_connections(id,name,protocol,base_url,created_at,updated_at) VALUES (?,?,?,?,0,0)').run('qa-local','offline','openai-compatible','http://127.0.0.1:1')
  db.prepare('INSERT INTO model_definitions(id,connection_id,model_id,name,capabilities_json,created_at,updated_at) VALUES (?,?,?,?,?,0,0)').run('qa-def','qa-local','qa-simulated','isolated','[{"operation":"text.generate"}]')
  db.prepare("INSERT INTO model_validations(connection_id,model_definition_id,operation,status,checked_at) VALUES (?,?,'text.generate','verified','synthetic')").run('qa-local','qa-def')
  db.prepare("INSERT INTO model_feature_bindings(feature_key,connection_id,model_definition_id,operation,updated_at) VALUES (?,?,?,'text.generate','synthetic')").run('text.process','qa-local','qa-def')
  const catalog=new SqliteModelHost(db)
  const rev=catalog.getAgentToolCallingRevisions('qa-local','qa-def')!
  catalog.saveAgentToolCallingValidation({connectionId:'qa-local',modelDefinitionId:'qa-def',expectedConnectionRevision:rev.connectionRevision,expectedModelRevision:rev.modelRevision,snapshot:{status:'verified',checkedAt:'synthetic'}})
  let requests=0
  const builder=new FlowBuilderHost(db,openProject,p=>p===id,async()=>{requests++;throw Error('network prohibited')})
  const suggestPlan=createFlowPlanHost(builder,catalog,p=>p===id)
  publishFlowAgentAccessPort({suggestPlan,previewGraph:builder.previewGraph.bind(builder),listGraphPreviews:builder.listGraphPreviews.bind(builder),discardGraph:builder.discardGraph.bind(builder)} as FlowAgentAccessPort)

  const mcp=new Client({name:'d6-wire',version:'1'},{capabilities:{}})
  const cli=resolve(process.argv[2]!)
  const nonce=(): string=>Date.now()+':'+randomUUID()
  let wireCalls=0
  const parse=(v:unknown): Extract<FlowPlanReply, { ok: true }>=>{
    const out=FlowPlanReply.parse(v);if(!out.ok)throw Error(JSON.stringify(out));return out
  }
  const req:FlowPlanRequest={projectId:id,intentId:'same-task',requestId:'r1',expectedPlanRevision:0,goal:SHORT_FILM_GOAL,inputSource:'human-at-run',specialistModel:'qa-def',processingModel:'qa-def',maxActiveMs:600000,maxSteps:40,maxParallelTasks:3}
  const reference=parse(await suggestPlan(req,'desktop-control'))
  const revised={...req,requestId:'r2',expectedPlanRevision:1,roleMode:'human' as const}
  const revisedReference=parse(await suggestPlan(revised,'desktop-control'))
  assert.equal(reference.stages.length,6);assert.equal(revisedReference.revision,2)
  assert.equal(requests,0)
  console.log('PASS: real SQLite model catalog+production tool validation and project bind, two direct host proposals, zero requests')
  // Exercises the real public service receipt branch without needing a Unix/Windows socket.
  // LocalAccessService is the production receiver used by both native subprocess transports.
  const service=new LocalAccessService({instanceId:randomUUID(),appVersion:'d6-fixture',exportDirectory:join(dir,'exports'),activeProjectId:()=>id})
  const cachedRequest={...req,intentId:'cache-feature-toggle',requestId:'read-receipt'}
  const cachedKey=nonce()
  const publicSuggest=(input:FlowPlanRequest,key:string): ReturnType<LocalAccessService['dispatch']>=>service.dispatch({apiVersion:1,requestId:randomUUID(),operationId:'flowPlan.suggest',operationVersion:1,expectedDataStoreId:service.dataStoreId,clientId:'cli',input,idempotencyKey:key},'fixture-session-actor')
  const granted=await publicSuggest(cachedRequest,cachedKey)
  assert.equal(granted.status,'completed',JSON.stringify(granted))
  assert.equal(parse(granted.data).state,'preview')
  db.prepare('UPDATE settings SET value=? WHERE key=?').run('false','stageWorkspaceV1:'+id)
  const count=builder.listGraphPreviews(id).length
  for(const blocked of [await publicSuggest(cachedRequest,cachedKey),await publicSuggest({...cachedRequest,intentId:'new-while-disabled'},nonce())]){
    assert.equal(blocked.status,'failed');assert.equal(blocked.error?.code,'WORKSPACE_DISABLED',JSON.stringify(blocked))
  }
  assert.equal(builder.listGraphPreviews(id).length,count);assert.equal(requests,0)
  db.prepare('UPDATE settings SET value=? WHERE key=?').run('true','stageWorkspaceV1:'+id)
  assert.equal(parse((await publicSuggest(cachedRequest,cachedKey)).data).buildId,parse(granted.data).buildId)
  console.log('PASS R06: real LocalAccessService saved-idempotency receipt cannot bypass project off; fresh intent rejected; no plan writes or model calls')
  if(process.argv.includes('--catalog-only')){closeDb();return}
  const local=await startLocalAccessServer({dataDirectory:dir,appVersion:'d6-isolated',activeProjectId:()=>id})
  const send=async(surface:'CLI'|'MCP',input:FlowPlanRequest,key=nonce()): Promise<Extract<FlowPlanReply, { ok: true }>>=>{
    const envelope={input,idempotencyKey:key}
    let response
    if(surface==='CLI'){
      const file=join(dir,randomUUID()+'.json');writeFileSync(file,JSON.stringify(envelope))
      try{const result=await promisify(execFile)(process.execPath,[cli,'flowPlan','suggest','--data-dir',dir,'--input-file',file],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},timeout:30000});response=JSON.parse(result.stdout)}catch(e){const v=e as {stdout?:string};if(v.stdout)throw Error('CLI '+v.stdout);throw e}
    }else{
      const got=await mcp.callTool({name:'flowPlan_suggest',arguments:envelope});response=got.structuredContent
    }
    wireCalls++
    assert.equal(response?.status,'completed',JSON.stringify(response));return parse(response.data)
  }
  try{
    await mcp.connect(new StdioClientTransport({command:process.execPath,args:[cli,'mcp','serve','--stdio','--profile','full','--data-dir',dir],env:{ELECTRON_RUN_AS_NODE:'1'},stderr:'pipe'}))
    const ids=new Set([reference.buildId])
    for (const surface of ['CLI','MCP'] as const){
      const key=nonce(),one=await send(surface,req,key)
      assert.deepEqual(one.stages,reference.stages);ids.add(one.buildId)
      const two=await send(surface,revised);assert.deepEqual(two.stages,revisedReference.stages)
      assert.equal(two.revision,2);assert.notEqual(one.buildId,two.buildId)
      const replay=await send(surface,req,key);assert.equal(replay.state,'discarded');assert.equal(replay.buildId,one.buildId)
      console.log('PASS: '+surface+' actual independent process, authenticated operation, normalized '+one.stages.length+' stages, edits, replay observes discarded')
    }
    assert.equal(ids.size,3);assert.equal(requests,0);assert.equal(openProject(id)?.nodes.length,0);assert.equal(wireCalls,6)
    console.log('PASS: three independent scope IDs (direct control + two transports); six wire calls; zero model and zero materialization')
  }finally{await mcp.close();local.close();closeDb()}
}
verify().catch(e=>{console.error(e);process.exitCode=1})
