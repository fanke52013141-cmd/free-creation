// @vitest-environment jsdom
import {beforeAll, expect, it, vi} from 'vitest'
import {mkdtempSync, rmSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {webcrypto} from 'node:crypto'
import {runNodeManually,runWorkflowForNodes} from '@renderer/engine/executor'
import {useConfirmStore} from '@renderer/stores/confirm'
import {buildFlowEditor,fullModelCatalogApi,installWindowApi,stubProviders,resetEnginePhase,bindSaveCoordinator} from './helpers/flowHarness'
import {registerAllNodeTypes} from './helpers/registerNodes'
import {parseIterateResult} from '@shared/engine/executors/iterate'
beforeAll(()=>{registerAllNodeTypes();bindSaveCoordinator()})
it.each(['ordinary-unknown','ordinary-delta','loop-invalid','loop-unknown'] as const)('does not resubmit a paid item after saving and reopening the real graph executor: %s',async scenario=>{
 const dir=mkdtempSync(join(tmpdir(),'fc-v2-retry-graph-')),file=join(dir,'saved.json')
 const providers=stubProviders(), pid='fixture-retry', loop=scenario.startsWith('loop-')
 const config={mode:'json',modelKey:'stub-text::m-chat',system:'fixture',jsonSchema:{id:'json.any',version:1},retry:{maxRetries:1,backoffMs:50}}
 const list=[{id:'k',text:'synthetic fixture'}]
 const nodes=loop?[{id:'list',nodeType:'structured',text:JSON.stringify(list),config:{schema:{id:'list.items',version:1}}},
   {id:'loop',nodeType:'iterate',config:{runMode:'all',onFailure:'retry',maxRetries:2}},
   {id:'body',nodeType:'ai-process',config}]
 :[{id:'source',nodeType:'text',text:'synthetic fixture'},{id:'body',nodeType:'ai-process',config}]
 const edges=loop?[{from:'list',to:'loop',fromPort:'out-json',toPort:'in-list'},{from:'loop',to:'body',fromPort:'out-item',toPort:'in-json'}]
 :[{from:'source',to:'body',fromPort:'out-text',toPort:'in-text'}]
 const h=buildFlowEditor(nodes as Parameters<typeof buildFlowEditor>[0],edges)
 let starts=0,posts=0
 const server=createServer((_,res)=>{posts++;res.end('complete invalid JSON')})
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const addr=server.address();if(!addr||typeof addr==='string')throw Error('no bound port')
 const listeners=new Set<(e:Record<string,unknown>)=>void>()
 const unset=installWindowApi({...fullModelCatalogApi(),gateway:{onEvent:(f:(e:Record<string,unknown>)=>void)=>{listeners.add(f);return()=>listeners.delete(f)},chatCancel:async()=>({ok:true}),
   chatStart:async()=>{const taskId='fixture-'+ ++starts,reply=await fetch('http://127.0.0.1:'+addr.port,{method:'POST'}),text=await reply.text()
   if(scenario==='loop-invalid'){for(const f of listeners){f({kind:'chat-delta',taskId,text});f({kind:'chat-done',taskId})}}
   else if(scenario==='ordinary-delta'){
     for(const f of listeners){f({kind:'chat-done',taskId:'not-this-job'});f({kind:'chat-delta',taskId,text:'partial'});f({kind:'chat-error',taskId,error:'ECONNRESET'})}
   }else throw Error('lost acceptance acknowledgement')
   return {ok:true,data:{taskId}}}}})
 vi.stubGlobal('crypto',webcrypto);const confirm=vi.fn(async()=>false);const original=useConfirmStore.getState().confirm;useConfirmStore.setState({confirm});resetEnginePhase()
 try{
   const initial=await runNodeManually(h.editor,pid,providers,h.node(loop?'loop':'body')!.id,undefined,undefined,undefined,{confirmPaidRerun:true})
   const target=h.node(loop?'loop':'body')!
   expect({starts,posts,status:initial.status,reason:initial.reason},JSON.stringify({initial,extra:target.meta.nodeResult})).toMatchObject({starts:1,posts:1,status:'failed'})
   writeFileSync(file,JSON.stringify(target.meta))
   for(const mode of loop?['resume','failed','changed']:['manual','subgraph']){
     const next=buildFlowEditor(nodes as Parameters<typeof buildFlowEditor>[0],edges)
     const restored=next.node(loop?'loop':'body')!;Object.assign(restored.meta,JSON.parse(readFileSync(file,'utf8')))
     if(loop){
       const item=parseIterateResult(String(restored.meta.nodeResult),restored.meta.iterationCheckpoint)!.items[0]
       expect(item).toMatchObject(scenario==='loop-invalid'?{status:'failed',completedInvalid:true}:{status:'failed',remoteUnknown:true})
       restored.props.config=JSON.stringify({runMode:mode,onFailure:'retry',maxRetries:2})
     }
     if(mode==='subgraph')await runWorkflowForNodes(next.editor,pid,providers,[restored.id],{confirmPaidRerun:true})
     else await runNodeManually(next.editor,pid,providers,restored.id,undefined,undefined,undefined,{confirmPaidRerun:true})
     expect({starts,posts}).toEqual({starts:1,posts:1})
   }
   expect(confirm).not.toHaveBeenCalled()
 }finally{unset();vi.unstubAllGlobals();useConfirmStore.setState({confirm:original});server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));rmSync(dir,{recursive:true,force:true})}
})
