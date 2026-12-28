// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from 'vitest'
import { webcrypto, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { projectSemanticRevision } from '../src/main/agent-flow/command-intent'
import { deriveGraph } from '@renderer/canvas/graph'
import { runFlowNodeCommand, reconcileFlowNodeCommand } from '@renderer/engine/flow-command-bridge'
import { ensureCanvasSaved } from '@renderer/canvas/flow-asset-actions'
import { useAppStore } from '@renderer/stores/app'
import { useEditorStore } from '@renderer/stores/editor'
import { buildFlowEditor, fullModelCatalogApi, installWindowApi, stubProviders } from './helpers/flowHarness'
import { registerAllNodeTypes } from './helpers/registerNodes'
import type { ProjectFile } from '../src/shared/types'
import type { NodeExecuteCommand } from '../src/shared/agent-flow/commands'
vi.mock('@renderer/canvas/flow-asset-actions', async original=>({...await original<typeof import('@renderer/canvas/flow-asset-actions')>(),ensureCanvasSaved:vi.fn()}))
import {startChat,cancelChat} from '../src/main/gateway/chat'
import {closeDb} from '../src/main/store/db'
import type {ChatStartInput,GatewayEvent} from '../src/shared/contracts'
const receiver=vi.hoisted(()=>({baseURL:''}))
vi.mock('electron',()=>({app:{getAppPath:()=>process.cwd()}}))
vi.mock('../src/main/gateway/providers.repo',()=>({getProvider:async(id:string)=>{
 if(id!=='stub-text')throw Error('unexpected fixture provider')
 return {id,specId:'openai',baseURL:receiver.baseURL,apiKey:'fixture-only',name:'loopback',models:[]}
}}))
beforeAll(()=>registerAllNodeTypes())

it.each(['lost-ack','invalid','valid','host-ack-lost','diagnostic-refused','admission-refused'] as const)('persists the original bridge receipt through real SQL reopen: %s', async scenario=>{
  const dir=mkdtempSync(join(tmpdir(),'fc-v2-retry-command-')),sqlite=join(dir,'only-fixture.sqlite')
  const path=join(dir,'fixture.json'),meta={id:'project-v2-retry',name:'ephemeral',createdAt:0,updatedAt:0,graphVersion:1}
  const aid='shape:agent',sid='shape:source',tid='shape:ai'
  const h=buildFlowEditor([{id:aid,nodeType:'agent',config:{schemaVersion:1,role:'specialist',interactionMode:'autonomous',skills:[],tools:[],allowedNodeIds:[tid],maxSteps:3,relations:[]}},
    {id:sid,nodeType:'text',text:'isolated synthetic input'},
    {id:tid,nodeType:'ai-process',config:{mode:'json',modelKey:'stub-text::m-chat',system:'offline',jsonSchema:{id:'json.any',version:1},retry:{maxRetries:1,backoffMs:100}}}],
    [{from:sid,fromPort:'out-text',to:tid,toPort:'in-text'}])
  const snapshot=()=>({store:Object.fromEntries(h.shapes)})
  Object.assign(h.editor,{store:{getStoreSnapshot:snapshot}})
  const save=()=>{writeFileSync(path,JSON.stringify({version:1,meta,...deriveGraph(h.editor),tldrawSnapshot:snapshot()}))}
  save()
  const read=(id:string)=> id===meta.id?JSON.parse(readFileSync(path,'utf8')) as ProjectFile:null
  let db=new Database(sqlite); migrateDatabase(db)
  db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES(?,?,0,0)').run(meta.id,'isolated')
  const vec=new FlowAssetStore(db,read).submit({projectId:meta.id,nodeId:sid,portId:'out-text',submissionId:'fixture-asset',expectedGraphVersion:1,traceId:'trace-a',spanId:'span-a'})
  let ledger=new FlowCommandLedger(db,read)
  const command:NodeExecuteCommand={schemaVersion:1,kind:'node.execute',projectId:meta.id,commandId:'original-command',taskId:'original-task',
    agentNodeId:aid,targetNodeId:tid,contractVersion:1,expectedSemanticRevision:projectSemanticRevision(read(meta.id)!),inputs:[{targetPortId:'in-text',assets:[vec.ref]}],traceId:'trace-a',spanId:'span-a'}
  if(scenario==='admission-refused')db.exec(`CREATE TRIGGER refuse_paid BEFORE UPDATE OF admitted ON flow_commands
    WHEN NEW.admitted=1 BEGIN SELECT RAISE(ABORT,'fixture refused durable admission'); END`)
  db.exec(`CREATE TABLE fixture_terminal_audit (terminal TEXT);
    CREATE TRIGGER trace_terminal AFTER UPDATE OF state ON flow_commands WHEN NEW.state IN ('failed','committed','cancelled','skipped') AND NEW.state != OLD.state
    BEGIN INSERT INTO fixture_terminal_audit VALUES(NEW.state); END`)
  let posts=0,starts=0,diagnosticWrites=0
  let proof='',vendor=''
  const localIds:string[]=[],paths:string[]=[]
  const server=createServer((req,res)=>{ posts++;paths.push(req.method+' '+req.url)
    if(scenario==='host-ack-lost') {
      if(req.method!=='POST'||req.url!=='/v1/chat/completions'){res.writeHead(404);res.end();return}
      vendor='upstream-'+randomUUID();proof='delivery-'+randomUUID()
      const events=[{content:JSON.stringify({proof})},{}].map((delta,i)=>'data: '+JSON.stringify({
        id:vendor,object:'chat.completion.chunk',created:1,model:'m-chat',
        choices:[{index:0,delta,finish_reason:i?'stop':null}]})+'\n\n')
      res.writeHead(200,{'content-type':'text/event-stream'});res.end(events.join('')+'data: [DONE]\n\n');return
    }res.end(scenario==='invalid'?'bad':JSON.stringify({id:'ok'}))
  })
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r))
  const addr=server.address();if(!addr||typeof addr==='string')throw Error('Missing loopback address')
  if(scenario==='host-ack-lost'){
    closeDb();vi.stubEnv('CANVAS_DATA_DIR',join(dir,'main-gateway'))
    receiver.baseURL='http://127.0.0.1:'+addr.port+'/v1'
  }
  const listeners=new Set<(e:Record<string,unknown>)=>void>()
  const call=<T>(op:()=>T)=>{try{return {ok:true,data:op()}} catch(e){return {ok:false,error:{code:String((e as Error).message),message:String(e)}}}}
  const api={
    ...(scenario==='diagnostic-refused'?{reportNodeRunEvent:async()=>{diagnosticWrites++;throw Error('offline diagnostic write rejected')}}:{}),
    ...fullModelCatalogApi(),openProject:(id:string)=>Promise.resolve(call(()=>read(id))),
    prepareFlowCommand:(x:NodeExecuteCommand)=>Promise.resolve(call(()=>ledger.prepare(x))),
    checkFlowCommand:(x:Parameters<typeof ledger.check>[0])=>Promise.resolve(call(()=>ledger.check(x))),
    commitFlowCommand:(x:Parameters<typeof ledger.commit>[0])=>Promise.resolve(call(()=>ledger.commit(x))),
    markFlowCommandUnknown:(x:Parameters<typeof ledger.unknown>[0])=>Promise.resolve(call(()=>ledger.unknown(x))),
    lookupFlowCommand:(x:{projectId:string;commandId:string})=>Promise.resolve(call(()=>ledger.lookup(x))),
    abortUnstartedFlowCommand:(x:Parameters<typeof ledger.abortUnstarted>[0])=>Promise.resolve(call(()=>ledger.abortUnstarted(x))),
    gateway:{onEvent:(f:(e:Record<string,unknown>)=>void)=>{listeners.add(f);return()=>listeners.delete(f)},chatCancel:async(id:string)=>({ok:true,data:cancelChat(id)}),
      chatStart:async(input:ChatStartInput)=>{
        if(scenario==='host-ack-lost'){
          starts++;const taskId=startChat((event:GatewayEvent)=>{for(const f of listeners)f(event)},input)
          localIds.push(taskId);return {ok:true,data:{taskId}}
        }
        const taskId='test-transport-'+ ++starts;const reply=await fetch('http://127.0.0.1:'+addr.port,{method:'POST'});const text=await reply.text()
        if(scenario==='lost-ack')throw Error('transport failed after acceptance')
        for(const f of listeners){f({kind:'chat-delta',taskId,text});f({kind:'chat-done',taskId})}
        return {ok:true,data:{taskId}}}}}
  const unset=installWindowApi(api);vi.stubGlobal('crypto',webcrypto);vi.mocked(ensureCanvasSaved).mockImplementation(async()=>{save()})
  useAppStore.getState().openProject(meta);useEditorStore.getState().setEditor(h.editor)
  try{
    const expected=scenario==='lost-ack'?'unknown':scenario==='invalid'?'failed':'committed'
    let first:Awaited<ReturnType<typeof runFlowNodeCommand>>
    if(scenario==='host-ack-lost'){
      // The caller never gets the result. The paid operation and original SQL command complete;
      // only lookup(original) across a new DB handle is allowed to recover the original delivery.
      await expect(runFlowNodeCommand(h.editor,meta.id,stubProviders(),command).then(()=>{throw Error('test-only outer transport lost reply')})).rejects.toThrow('lost reply')
      db.close();db=new Database(sqlite);ledger=new FlowCommandLedger(db,read)
      first=await reconcileFlowNodeCommand({projectId:meta.id,commandId:command.commandId})
    }else first=await runFlowNodeCommand(h.editor,meta.id,stubProviders(),command)
    if(scenario==='admission-refused'){
      expect([starts,posts]).toEqual([0,0]);expect(first.outputRefs).toEqual([]);expect(first.state).not.toBe('committed')
      expect((db.prepare('SELECT admitted FROM flow_commands').get() as {admitted:number}).admitted).toBe(0)
      expect((db.prepare('SELECT COUNT(*) n FROM fixture_terminal_audit').get() as {n:number}).n).toBeLessThanOrEqual(1)
      return
    }
    if(scenario==='diagnostic-refused')expect(diagnosticWrites).toBeGreaterThan(0)
    expect({starts,posts,receipt:first.state,code:first.code,record:h.node(tid)?.meta.nodeRun}).toMatchObject({starts:1,posts:1,receipt:expected})
    expect(first.outputRefs.length).toBe(expected==='committed'?1:0)
    db.close();db=new Database(sqlite);ledger=new FlowCommandLedger(db,read)
    for(let n=0;n<2;n++){
      const receipt=await reconcileFlowNodeCommand({projectId:meta.id,commandId:command.commandId})
      expect(receipt).toMatchObject({runId:first.runId,state:expected})
      expect(ledger.prepare(command).state).toBe(expected)
    }
    expect(()=>ledger.prepare({...command,taskId:'different-intent'})).toThrow('FLOW_COMMAND_CONFLICT')
    expect((db.prepare('SELECT COUNT(*) n FROM fixture_terminal_audit').get() as {n:number}).n).toBe(scenario==='lost-ack'?0:1)
    if(scenario==='lost-ack')expect(()=>ledger.prepare({...command,commandId:'another-command'})).toThrow('FLOW_NODE_OCCUPIED')
    expect({starts,posts}).toEqual({starts:1,posts:1})
    if(scenario==='host-ack-lost'){
      expect(new Set([vendor,command.commandId,command.taskId,first.runId,...localIds]).size).toBe(5)
      expect(paths).toEqual(['POST /v1/chat/completions'])
      expect(JSON.stringify(read(meta.id)?.tldrawSnapshot)).toContain(proof)
      expect(ledger.lookup({projectId:meta.id,commandId:command.commandId}).outputRefs).toEqual(first.outputRefs)
      const delivered=new FlowAssetStore(db,read).read(meta.id,first.outputRefs[0]!.versionId)
      expect(delivered.value).toMatchObject({kind:'json',data:{proof}})
      if(process.env.FC_QA_RECEIPT_TRACE==='1')console.info('R07_E1_RECEIPT',JSON.stringify({which:'controlled',providerResponseId:vendor,localGatewayTask:localIds[0],originalCommand:command.commandId,runId:first.runId,paths,posts,starts,durableOutputRef:delivered.ref.versionId,postReopenMatchingProof:proof}))
    }
  }finally{unset();vi.unstubAllGlobals();db.close();if(scenario==='host-ack-lost'){closeDb();vi.unstubAllEnvs()}server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));rmSync(dir,{recursive:true,force:true})}
})
