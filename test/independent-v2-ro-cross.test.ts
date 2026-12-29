// @vitest-environment jsdom
// Real card executor and connected consumer, local event fixture only; no network/provider.
import { beforeAll, expect, it, vi } from 'vitest'
import { runNodeManually } from '@renderer/engine/executor'
import { projectNodeVisibility } from '@renderer/nodes/nodeValues'
import { buildFlowEditor, fullModelCatalogApi, installWindowApi, stubProviders } from './helpers/flowHarness'
import { registerAllNodeTypes } from './helpers/registerNodes'
beforeAll(registerAllNodeTypes)
it.each([false,true])('R x O acknowledged disconnect (partial=%s) cannot redispatch, republish old output, or wake paid downstream',async partial=>{
  const h=buildFlowEditor([
    {id:'shape:text',nodeType:'text',text:'source'},
    {id:'shape:ai',nodeType:'ai-process',config:{mode:'text',modelKey:'stub-text::m-chat',retry:{maxRetries:2,backoffMs:500}},
      meta:{nodeRun:{runId:'previous',status:'success',startedAt:1,inputs:{}},nodeResult:JSON.stringify({kind:'text',text:'previous output'})}},
    {id:'shape:sink',nodeType:'image-gen',text:'local fallback must not dispatch',config:{modelKey:'stub-image::m-image'}}
  ],[{from:'shape:text',to:'shape:ai',fromPort:'out-text',toPort:'in-text'},{from:'shape:ai',to:'shape:sink',fromPort:'out-text',toPort:'in-text'}])
  type Listener=(event:Record<string,unknown>)=>void
  const listeners=new Set<Listener>(),generation=vi.fn(),count=h.shapes.size
  const start=vi.fn(async()=>{
    const taskId='acknowledged-test-job'
    setTimeout(()=>{for(const listener of [...listeners]){
      if(partial)listener({kind:'chat-delta',taskId,text:'unfinished response'})
      listener({kind:'chat-error',taskId,error:'connection reset ECONNRESET',...(partial?{dispatchEvidence:'local-not-sent'}:{})})
    }},0)
    return {ok:true,data:{taskId}}
  })
  const restore=installWindowApi({...fullModelCatalogApi(),gateway:{chatStart:start,chatCancel:vi.fn(),imageGenerate:generation,onEvent:(cb:Listener)=>{listeners.add(cb);return ()=>listeners.delete(cb)}}})
  try{
    const opts=stubProviders(),node=h.node('shape:ai')!
    expect(projectNodeVisibility(node).outputs['out-text']).toEqual({kind:'text',text:'previous output'})
    const res=await runNodeManually(h.editor,'fixture',opts,node.id)
    expect(res.status).toBe('failed');expect(start).toHaveBeenCalledTimes(1)
    expect(projectNodeVisibility(node)).toMatchObject({kind:'blocked',outputs:{}})
    expect((await runNodeManually(h.editor,'fixture',opts,'shape:sink')).status).toBe('failed')
    expect(generation).not.toHaveBeenCalled();expect(start).toHaveBeenCalledTimes(1);expect(h.shapes.size).toBe(count);expect(listeners.size).toBe(0)
  }finally{restore()}
})
