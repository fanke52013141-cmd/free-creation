// @vitest-environment jsdom
import {it, expect, vi, beforeAll} from 'vitest'
import {webcrypto, randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {closeDb} from '../src/main/store/db'
import {createProject, saveProject} from '../src/main/store/projects.repo'
import {LocalAccessService} from '../src/main/agent-access/service'
import {DesktopAccessError} from '../src/main/agent-access/desktop'
import {reportExternalRun} from '../src/main/agent-access/runs'
import {runNodeManually} from '@renderer/engine/executor'
import {deriveGraph} from '@renderer/canvas/graph'
import {createCompositeRun,recordCompositeRunStep,recordCompositeStepOutput,finishCompositeRun,readCompositeReceipt} from '../src/main/store/composite-run.repo'
import {buildFlowEditor,fullModelCatalogApi,installWindowApi,stubProviders,resetEnginePhase,bindSaveCoordinator} from './helpers/flowHarness'
import {registerAllNodeTypes} from './helpers/registerNodes'
import type {CompositeManifest} from '@shared/composite/manifest'
import {getVerifiedCompositeVersion} from '../src/main/store/composite.repo'
import {publishCurrentRetryComposite} from './helpers/retryCompositePublication'
beforeAll(()=>{registerAllNodeTypes();bindSaveCoordinator()})
it.each(['ordinary','loop','composite','loop-composite'] as const)('only queries the existing operation after host ACK loss and rejects changed intent: %s',async which=>{
 const dir=mkdtempSync(join(tmpdir(),'v2-known-original-')),env=process.env.CANVAS_DATA_DIR
 closeDb();process.env.CANVAS_DATA_DIR=dir;vi.stubGlobal('crypto',webcrypto);resetEnginePhase()
 let starts=0,posts=0,launches=0
 const server=createServer((_,res)=>{++posts;res.end('{"ok":true}')});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r))
 const addr=server.address();if(!addr||typeof addr==='string')throw Error('not bound')
 const ls=new Set<(e:Record<string,unknown>)=>void>();const ok=<T>(data:T)=>Promise.resolve({ok:true,data})
 const api={...fullModelCatalogApi(),composite:{
 versionGet:({capabilityId,version}:{capabilityId:string;version:string})=>ok(getVerifiedCompositeVersion(capabilityId,version)),
 runStart:(x:Parameters<typeof createCompositeRun>[0])=>ok(createCompositeRun(x)),runStep:(x:Parameters<typeof recordCompositeRunStep>[0])=>ok(recordCompositeRunStep(x)),runStepOutput:(x:Parameters<typeof recordCompositeStepOutput>[0])=>ok(recordCompositeStepOutput(x)),
 runFinish:(x:Parameters<typeof finishCompositeRun>[0])=>ok(finishCompositeRun(x)),runGet:(x:Parameters<typeof readCompositeReceipt>[0])=>ok(readCompositeReceipt(x))},
 gateway:{onEvent:(f:(e:Record<string,unknown>)=>void)=>{ls.add(f);return()=>ls.delete(f)},chatCancel:async()=>ok(true),chatStart:async()=>{
   const taskId='local-'+ ++starts,reply=await fetch('http://127.0.0.1:'+addr.port,{method:'POST'}),text=await reply.text()
   for(const f of ls){f({kind:'chat-delta',taskId,text});f({kind:'chat-done',taskId})}
   return ok({taskId})}}}
 const restore=installWindowApi(api)
 try{
   const p=createProject('temporary'), cfg={mode:'json',modelKey:'stub-text::m-chat',system:'offline',jsonSchema:{id:'json.any',version:1},retry:{maxRetries:1,backoffMs:100}}
   const inner:CompositeManifest={schemaVersion:1,runtimeVersion:2,capabilityId:'v2-known',version:'1.0',name:'fixture',
    inputs:[{id:'json',type:'json',label:'fixture',cardinality:'one',required:true,targets:[{nodeId:'ai',portId:'in-json'}]}],
    outputs:[{id:'json',type:'json',label:'answer',required:true,cardinality:'one',source:{nodeId:'ai',portId:'out-json'}}],
    graph:{nodes:[{id:'ai',nodeType:'ai-process',contractVersion:1,title:'fixture',dx:0,dy:0,w:340,h:240,config:JSON.stringify(cfg)}],edges:[]}}
   const composite=which.includes('composite'),loop=which.includes('loop'),cid='shape:consumer',lid='shape:loop',sid='shape:src'
   const fixed=composite?await publishCurrentRetryComposite(inner):null
   const h=buildFlowEditor([{id:sid,nodeType:'structured',text:JSON.stringify([{id:'one'}]),config:{schema:{id:'list.items',version:1}}},
     ...(loop?[{id:lid,nodeType:'iterate',config:{runMode:'all'}}]:[]),
     {id:cid,nodeType:composite?'composite':'ai-process',config:fixed?{ref:fixed.ref}:cfg,meta:fixed?{compositeManifest:fixed.manifest}:{}}],
     [...(loop?[{from:sid,fromPort:'out-json',to:lid,toPort:'in-list'}]:[]),{from:loop?lid:sid,fromPort:loop?'out-item':'out-json',to:cid,toPort:'in-json'}])
   const file=saveProject({id:p.id,graph:deriveGraph(h.editor),tldrawSnapshot:{store:Object.fromEntries(h.shapes)}})!
   const id=(loop?lid:cid),bind=Date.now()+":"+randomUUID(),input={projectId:p.id,nodeIds:[id],expectedGraphVersion:file.graphVersion,mode:'single',confirmPaidRerun:true}
   let job:ReturnType<typeof runNodeManually>|undefined, original=''
   const service=()=>new LocalAccessService({instanceId:'fixture',appVersion:'fixture',exportDirectory:join(dir,'exports'),activeProjectId:()=>p.id,
     desktop:{probeWorkbench:async()=>true,ask:async()=>({authorized:false}),run:async req=>{
       launches++;original=String(req.taskId);reportExternalRun(original,'running')
       job=runNodeManually(h.editor,p.id,stubProviders(),h.node(id)!.id,undefined,undefined,undefined,{confirmPaidRerun:true})
       throw new DesktopAccessError('DESKTOP_TIMEOUT',true)
     }}})
   let s=service()
   const call=(operationId:string,input:unknown,idempotencyKey?:string)=>s.dispatch({apiVersion:1,operationVersion:1,operationId,input,requestId:randomUUID(),expectedDataStoreId:s.dataStoreId,...(idempotencyKey?{idempotencyKey}:{})})
   const denied=await call('node.execute',{...input,expectedGraphVersion:file.graphVersion+1},Date.now()+':'+randomUUID())
   expect(denied).toMatchObject({status:'failed',error:{code:'REVISION_CONFLICT'}})
   expect([launches,starts,posts]).toEqual([0,0,0])
   const first=await call('node.execute',input,bind)
   expect(first,JSON.stringify(first)).toMatchObject({status:'unknown',error:{taskId:original}})
   expect((await call('node.execute',input,bind)).error?.taskId).toBe(original)
   expect((await call('run.get',{projectId:p.id,taskId:original})).data).toMatchObject({state:'running'})
   const result=await job;expect(result,JSON.stringify(result)).toMatchObject({status:'done'})
   expect([launches,starts,posts]).toEqual([1,1,1])
   expect(reportExternalRun(original,'completed',{projectId:p.id})).toBeTruthy()
   closeDb();s=service()
   for(let i=0;i<2;i++){
     expect((await call('node.execute',input,bind)).error?.taskId).toBe(original)
     expect((await call('run.wait',{projectId:p.id,taskId:original,timeoutMs:1000})).data).toMatchObject({state:'completed'})
   }
   const changed=await call('node.execute',{...input,nodeIds:[sid]},bind);expect(changed).toMatchObject({status:'failed',error:{code:'IDEMPOTENCY_CONFLICT'}})
   expect([launches,starts,posts]).toEqual([1,1,1])
 }finally{restore();vi.unstubAllGlobals();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));closeDb();if(env===undefined)delete process.env.CANVAS_DATA_DIR;else process.env.CANVAS_DATA_DIR=env;rmSync(dir,{recursive:true,force:true})}
})
