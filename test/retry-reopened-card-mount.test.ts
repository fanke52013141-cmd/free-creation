// @vitest-environment jsdom
// The old renderer object can still be reachable during a confirmed old request.
// Keep the original alive, replace the live editor, and exercise the real executor + HTTP receiver.
import {beforeAll, expect, it, vi} from 'vitest'
import {createServer} from 'node:http'
import {webcrypto} from 'node:crypto'
import {runNodeManually} from '@renderer/engine/executor'
import {useAppStore} from '@renderer/stores/app'
import {useEditorStore} from '@renderer/stores/editor'
import {useConfirmStore} from '@renderer/stores/confirm'
import {guiWorkflowInputOptions} from '@renderer/stores/workflowInput'
import {buildFlowEditor,fullModelCatalogApi,installWindowApi,stubProviders,resetEnginePhase,bindSaveCoordinator} from './helpers/flowHarness'
import {registerAllNodeTypes} from './helpers/registerNodes'
beforeAll(()=>{registerAllNodeTypes();bindSaveCoordinator()})

it.each([false,true])('requires the same mounted live editor for an uncertain request retry (reopened=%s)',async reopened=>{
  const pid='v2-original-card-mount',project={id:pid,name:'fixture',createdAt:1,updatedAt:1,graphVersion:1}
  const nodes=[
    {id:'source',nodeType:'text',text:'fixture'},
    {id:'target',nodeType:'ai-process',config:{mode:'json',modelKey:'stub-text::m-chat',system:'fixture',
      jsonSchema:{id:'json.any',version:1},retry:{maxRetries:0,backoffMs:50}}}
  ]
  const edges=[{from:'source',fromPort:'out-text',to:'target',toPort:'in-text'}]
  const old=buildFlowEditor(nodes,edges)
  useAppStore.getState().openProject(project)
  useEditorStore.getState().setEditor(old.editor,pid)
  vi.stubGlobal('crypto',webcrypto);resetEnginePhase()
  let posts=0,starts=0
  const server=createServer((_,res)=>{posts++;res.end('{"from":"new"}')})
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  const address=server.address()
  if(!address||typeof address==='string')throw Error('receiver not bound')
  const listeners=new Set<(event:Record<string,unknown>)=>void>()
  const un=installWindowApi({...fullModelCatalogApi(),gateway:{
    onEvent:(fn:(e:Record<string,unknown>)=>void)=>{listeners.add(fn);return()=>listeners.delete(fn)},
    chatCancel:async()=>({ok:true}),
    chatStart:async()=>{
      const taskId='fixture-mount-'+ ++starts
      const response=await fetch('http://127.0.0.1:'+address.port,{method:'POST'})
      const text=await response.text()
      if(starts===1) throw Error('original acceptance acknowledgement was lost')
      for(const f of listeners){f({kind:'chat-delta',taskId,text});f({kind:'chat-done',taskId})}
      return {ok:true,data:{taskId}}
    }
  }})
  const opts={...guiWorkflowInputOptions,confirmPaidRerun:true}
  let prompts=0
  const off=useConfirmStore.subscribe(({options})=>{
    if(options?.title!=='核对原任务后再运行')return
    prompts++
    queueMicrotask(()=>{
      if(reopened){
        const live=buildFlowEditor(nodes,edges)
        Object.assign(live.node('target')!.meta,old.node('target')!.meta)
        useAppStore.getState().setHome()
        useEditorStore.getState().setEditor(null)
        useAppStore.getState().openProject(project)
        useEditorStore.getState().setEditor(live.editor,pid)
      }
      if(useConfirmStore.getState().options===options)useConfirmStore.getState().resolve(true)
    })
  })
  try{
    const n=old.node('target')!
    const first=await runNodeManually(old.editor,pid,stubProviders(),n.id,undefined,undefined,undefined,opts)
    expect(first.status).toBe('failed')
    expect(n.meta.nodeRun).toMatchObject({requiresResultCheck:true})
    expect({posts,starts}).toEqual({posts:1,starts:1})
    const result=await runNodeManually(old.editor,pid,stubProviders(),n.id,undefined,undefined,undefined,opts)
    expect(prompts).toBe(1)
    expect({posts,starts,result},JSON.stringify({posts,starts,result})).toMatchObject(reopened
      ?{posts:1,starts:1,result:{status:'skipped'}}
      :{posts:2,starts:2,result:{status:'done'}})
  }finally{
    off();un();vi.unstubAllGlobals();useConfirmStore.getState().resolve(false)
    useEditorStore.getState().setEditor(null);useAppStore.getState().setHome()
    server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))
  }
})
