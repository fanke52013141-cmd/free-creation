// @vitest-environment jsdom
import {beforeAll,it,expect,vi} from 'vitest'
import {webcrypto} from 'node:crypto'
import {createServer} from 'node:http'
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {runCompositeIsolated} from '@renderer/composite/run-composite'
import {runNodeManually} from '@renderer/engine/executor'
import type {CompositeManifest} from '@shared/composite/manifest'
import {closeDb,getDb} from '../src/main/store/db'
import {createCompositeRun,recordCompositeRunStep,recordCompositeStepOutput,finishCompositeRun,getCompositeRun,readCompositeReceipt} from '../src/main/store/composite-run.repo'
import {parseIterateResult} from '@shared/engine/executors/iterate'
import {fullModelCatalogApi,installWindowApi,buildFlowEditor,stubProviders,resetEnginePhase,bindSaveCoordinator} from './helpers/flowHarness'
import {registerAllNodeTypes} from './helpers/registerNodes'
import {getVerifiedCompositeVersion} from '../src/main/store/composite.repo'
import {publishCurrentRetryComposite} from './helpers/retryCompositePublication'
beforeAll(()=>{registerAllNodeTypes();bindSaveCoordinator()})
const template:CompositeManifest={schemaVersion:1,runtimeVersion:2,capabilityId:'v2-retry-composite',version:'1.0',name:'isolated composition',
 inputs:[{id:'item',type:'json',label:'fixture',required:true,cardinality:'one',targets:[{nodeId:'ai',portId:'in-json'}]}],
 outputs:[{id:'out',type:'json',label:'result',required:true,cardinality:'one',source:{nodeId:'ai',portId:'out-json'}}],
 graph:{nodes:[{id:'ai',nodeType:'ai-process',contractVersion:1,title:'fixture converter',dx:0,dy:0,w:300,h:230,
 config:JSON.stringify({modelKey:'stub-text::m-chat',mode:'json',jsonSchema:{id:'json.any',version:1},system:'offline',retry:{maxRetries:1,backoffMs:100}})}],edges:[]}}
it.each(['direct-invalid','direct-unknown','direct-valid','loop-invalid','loop-unknown','loop-valid','direct-unproven-ports'] as const)('runs through SQL-backed composite and checks original receipt without repurchasing: %s',async variant=>{
 const loop=variant.startsWith('loop-'),kind=variant.split('-')[1]
 const unproven=variant==='direct-unproven-ports'
 const dir=mkdtempSync(join(tmpdir(),'v2-comp-retry-')),env=process.env.CANVAS_DATA_DIR
 closeDb();process.env.CANVAS_DATA_DIR=dir;vi.stubGlobal('crypto',webcrypto)
 const server=createServer((_,res)=>{++posts;res.end(kind==='valid'?'{"valid":true}':'bad')})
 let posts=0,starts=0;const grants:string[]=[],listeners=new Set<(e:Record<string,unknown>)=>void>()
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r))
 const addr=server.address();if(!addr||typeof addr==='string')throw Error('not bound')
 const ok=<T>(data:T)=>Promise.resolve({ok:true,data})
 const api={...fullModelCatalogApi(),composite:{
 versionGet:({capabilityId,version}:{capabilityId:string;version:string})=>ok(getVerifiedCompositeVersion(capabilityId,version)),
 runStart:(x:Parameters<typeof createCompositeRun>[0])=>{const r=createCompositeRun(x);grants.push(x.id);return ok(r)},
 runStep:(x:Parameters<typeof recordCompositeRunStep>[0])=>ok(recordCompositeRunStep(x)),runStepOutput:(x:Parameters<typeof recordCompositeStepOutput>[0])=>ok(recordCompositeStepOutput(x)),
 runFinish:(x:Parameters<typeof finishCompositeRun>[0])=>ok(finishCompositeRun(x)),runGet:(x:Parameters<typeof readCompositeReceipt>[0])=>ok(readCompositeReceipt(x))},
 gateway:{onEvent:(f:(e:Record<string,unknown>)=>void)=>{listeners.add(f);return()=>listeners.delete(f)},chatCancel:async()=>({ok:true}),
 chatStart:async()=>{const taskId='provider-'+ ++starts,rep=await fetch('http://127.0.0.1:'+addr.port,{method:'POST'}),text=await rep.text()
 if(kind==='unknown')throw Error('lost acknowledgement')
 for(const f of listeners){f({kind:'chat-delta',taskId,text});f({kind:'chat-done',taskId})}return {ok:true,data:{taskId}}}}}
 const unset=installWindowApi(api);resetEnginePhase()
 try{
   // The omitted-port case intentionally keeps the old, unproven inline
   // fixture. Never publish or fabricate proof for it.
   const fixed=unproven?null:await publishCurrentRetryComposite(template)
   const manifest=fixed?.manifest??template
   expect(Boolean(manifest.graph.nodes[0]!.ports)).toBe(!unproven)
   if(unproven)expect(getVerifiedCompositeVersion(manifest.capabilityId,manifest.version)).toBe(null)
   const source={id:'physical-id',note:'fixture'}
   const editor=(meta={},runMode='all')=>buildFlowEditor([
     {id:'list',nodeType:'structured',text:JSON.stringify([source]),config:{schema:{id:'list.items',version:1}}},
     {id:'loop',nodeType:'iterate',meta,config:{runMode,onFailure:'retry',maxRetries:1}},
     {id:'comp',nodeType:'composite',config:fixed?{ref:fixed.ref}:{manifest},meta:{compositeManifest:manifest}}],[
     {from:'list',to:'loop',fromPort:'out-json',toPort:'in-list'},{from:'loop',to:'comp',fromPort:'out-item',toPort:'in-item'}])
   const h=editor()
   const result=loop?await runNodeManually(h.editor,'fixture',stubProviders(),h.node('loop')!.id,undefined,undefined,undefined,{confirmPaidRerun:true}):
     await runCompositeIsolated(h.editor,'fixture',stubProviders(),{manifest,headless:true,
     inputs:new Map([['in-item',[{type:'json',value:{kind:'json',data:source},source:{nodeId:'source',portId:'out-json',runId:'original'},createdAt:1}]]])})
   if(unproven){
     expect(result).toMatchObject({status:'failed',failure:{code:'STORAGE_INCONSISTENT',phase:'input'},stepCount:0})
     expect({starts,posts,grants:grants.length}).toEqual({starts:0,posts:0,grants:1})
     const refused=getCompositeRun(grants[0])!
     expect(refused.run.status).toBe('failed')
     expect(refused.run.outputValues??null).toBe(null)
     expect(refused.steps).toHaveLength(0)
     closeDb()
     expect(getCompositeRun(grants[0])!.run.id).toBe(refused.run.id)
     expect(getVerifiedCompositeVersion(manifest.capabilityId,manifest.version)).toBe(null)
     expect(getDb().pragma('integrity_check',{simple:true})).toBe('ok')
     return
   }
   expect({kind,status:result.status,reason:result.reason,starts,posts,grants},JSON.stringify({result,extra:h.node('loop')?.meta?.nodeResult})).toMatchObject({status:kind==='valid'?'done':'failed',starts:1,posts:1})
   expect(grants).toHaveLength(1)
   const ledger=getCompositeRun(grants[0])!
   expect(ledger.run.status).toBe(kind==='valid'?'completed':'failed')
   if(kind!=='valid')expect(ledger.run.outputValues ?? null).toBe(null)
   closeDb()
   for(let n=0;n<2;n++)expect(getCompositeRun(grants[0])!.run.id).toBe(ledger.run.id)
   if(loop){
     const path=join(dir,'loop.json');writeFileSync(path,JSON.stringify(h.node('loop')!.meta))
     for(const mode of ['resume','failed','changed']){
       const meta=JSON.parse(readFileSync(path,'utf8'))
       const item=parseIterateResult(String(meta.nodeResult),meta.iterationCheckpoint)!.items[0]
       if(kind==='invalid')expect(item).toMatchObject({completedInvalid:true,status:'failed'})
       if(kind==='unknown')expect(item).toMatchObject({remoteUnknown:true,status:'failed'})
       const reopened=editor(meta,mode)
       await runNodeManually(reopened.editor,'fixture',stubProviders(),reopened.node('loop')!.id,undefined,undefined,undefined,{confirmPaidRerun:true})
     }
   }
   expect({starts,posts,grants:grants.length}).toEqual({starts:1,posts:1,grants:1})
   expect(getDb().pragma('integrity_check',{simple:true})).toBe('ok')
 }finally{unset();vi.unstubAllGlobals();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));closeDb();if(env===undefined)delete process.env.CANVAS_DATA_DIR;else process.env.CANVAS_DATA_DIR=env;rmSync(dir,{recursive:true,force:true})}
})
