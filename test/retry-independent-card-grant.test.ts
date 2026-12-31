// @vitest-environment jsdom
import {it,beforeAll,expect,vi} from 'vitest'
import {createServer} from 'node:http'
import {webcrypto} from 'node:crypto'
import {runNodeManually,runWorkflowForNodes} from '@renderer/engine/executor'
import {useAppStore} from '@renderer/stores/app'
import * as generation from '@renderer/engine/background-image-runs'
import {useEditorStore} from '@renderer/stores/editor'
import {useConfirmStore} from '@renderer/stores/confirm'
import {guiWorkflowInputOptions} from '@renderer/stores/workflowInput'
import {buildFlowEditor,modelCatalogApi,fullModelCatalogApi,installWindowApi,stubProviders,resetEnginePhase,bindSaveCoordinator} from './helpers/flowHarness'
import {registerAllNodeTypes} from './helpers/registerNodes'
beforeAll(()=>{registerAllNodeTypes();bindSaveCoordinator()})
it.each(['allow','decline','zero','unknown','workflow','configuration-changed','admission-denied','detached-before-confirm','detached-during-confirm'] as const)('limits the extra-purchase prompt to the actual interactive single card: %s',async scenario=>{
  const pid='v2-local-card-only';vi.stubGlobal('crypto',webcrypto);resetEnginePhase()
  useAppStore.getState().openProject({id:pid,name:'temporary',createdAt:1,updatedAt:1,graphVersion:1})
  const cfg={mode:'json',modelKey:scenario==='admission-denied'?'':'stub-text::m-chat',system:'fixture',jsonSchema:{id:'json.any',version:1},retry:{maxRetries:scenario==='zero'?0:1,backoffMs:100}}
  const h=buildFlowEditor([{id:'source',nodeType:'text',text:'test fixture'},{id:'target',nodeType:'ai-process',config:cfg}],[{from:'source',fromPort:'out-text',to:'target',toPort:'in-text'}])
  const detachmentScenario=scenario==='detached-before-confirm'||scenario==='detached-during-confirm'
  let detached=false
  // A real renderer's tracked run once detached keeps its original shadow editor even
  // if the same project is opened again. Stub only this editor mount lifecycle; the
  // actual execution, extra-purchase confirmation and loopback HTTP remain in use.
  const tracked=detachmentScenario?vi.spyOn(generation,'trackBackgroundGenerationRun').mockImplementation(editor=>({
    editor, ownsNode:()=>true, isDetached:()=>detached, ready:()=>{}, finish:async()=>undefined
  })):undefined
  if(detachmentScenario) useEditorStore.getState().setEditor(h.editor,pid)
  const leaveAndReopen=()=>{
    detached=true
    useAppStore.getState().setHome()
    useAppStore.getState().openProject({id:pid,name:'temporary',createdAt:1,updatedAt:1,graphVersion:1})
  }
  let starts=0,posts=0;const prompts:string[]=[];const ls=new Set<(event:Record<string,unknown>)=>void>()
  const server=createServer((_,r)=>{posts++;r.end(posts===1?'invalid':'{"from":"new"}')})
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const addr=server.address();if(!addr||typeof addr==='string')throw Error('receiver not bound')
  const ok=<T>(data:T)=>Promise.resolve({ok:true,data})
  const api=fullModelCatalogApi()
  const un=installWindowApi({...api,...(scenario==='admission-denied'?modelCatalogApi({}):{}),gateway:{
    onEvent:(f:(e:Record<string,unknown>)=>void)=>{ls.add(f);return()=>ls.delete(f)},chatCancel:async()=>ok(true),
    chatStart:async()=>{const id='local-'+ ++starts,reply=await fetch('http://127.0.0.1:'+addr.port,{method:'POST'}),text=await reply.text()
     if(scenario==='detached-before-confirm'&&starts===1)leaveAndReopen()
     for(const f of ls){f({taskId:id,kind:'chat-delta',text});if(scenario==='unknown')f({taskId:id,kind:'chat-error',error:'ECONNRESET'});else f({taskId:id,kind:'chat-done'})}return ok({taskId:id})}}})
  // Solely for this local simulated job. Resolve the real, visible confirm store only AFTER it opens.
  const off=useConfirmStore.subscribe(({options})=>{
    if(!options)return
    prompts.push(options.title)
    queueMicrotask(()=>{
      if(options.title==='重新生成这一次？'&&scenario==='configuration-changed')h.node('target')!.props.config=JSON.stringify({...cfg,system:'different scope'})
      if(options.title==='重新生成这一次？'&&scenario==='detached-during-confirm') leaveAndReopen()
      if(useConfirmStore.getState().options===options)
        useConfirmStore.getState().resolve(options.title==='重新生成这一次？'?scenario==='allow'||scenario==='configuration-changed'||scenario==='detached-during-confirm'||scenario==='detached-before-confirm':true)
    })
  })
  try{
    const shape=h.node('target')!,opts={...guiWorkflowInputOptions,confirmPaidRerun:true}
    const result=scenario==='workflow'?await runWorkflowForNodes(h.editor,pid,stubProviders(),[shape.id],opts):await runNodeManually(h.editor,pid,stubProviders(),shape.id,undefined,undefined,undefined,opts)
    const expected=scenario==='allow'?2:scenario==='admission-denied'?0:1
    expect({starts,posts,prompts,result},JSON.stringify({starts,posts,prompts,result})).toMatchObject({starts:expected,posts:expected})
    expect(prompts.filter(s=>s==='重新生成这一次？')).toHaveLength(['allow','decline','configuration-changed','detached-during-confirm'].includes(scenario)?1:0)
    if(scenario==='allow'){expect(result).toMatchObject({status:'done'});expect(JSON.parse(String(shape.meta.nodeResult))).toEqual({kind:'json',data:{from:'new'}})}
    else expect(shape.meta.nodeResult||'').toBe('')
  }finally{tracked?.mockRestore();if(detachmentScenario)useEditorStore.getState().setEditor(null);off();un();vi.unstubAllGlobals();useConfirmStore.getState().resolve(false);server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()))}
})
