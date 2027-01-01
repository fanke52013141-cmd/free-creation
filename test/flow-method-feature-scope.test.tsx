// @vitest-environment jsdom
import * as React from 'react'
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import type {Editor} from 'tldraw'
import {expect,it,vi} from 'vitest'
import {FlowOverviewPanel} from '@renderer/canvas/FlowOverviewPanel'

const state=vi.hoisted(()=>({readout:{} as Record<string,unknown>,start:vi.fn(),publish:vi.fn()}))
vi.mock('tldraw',()=>({createShapeId:(s:string)=>'shape:'+s}))
vi.mock('@renderer/canvas/flow-pi-readiness',()=>({declaredFlowPiIssues:()=>[]}))
vi.mock('@renderer/canvas/use-computed-value',()=>({useComputedValue:(_name:string,run:()=>unknown)=>run()}))
vi.mock('@renderer/canvas/flow-controls',()=>({useFlowCoordinator:()=>({coordinator:{nodeId:'shape:root',title:'主控'}}),useFlowDispatchBusy:()=>false,flowDispatchAction:()=>null}))
vi.mock('@renderer/canvas/flow-build-actions',()=>({publishFlowGraphFromCanvas:state.publish}))
vi.mock('@renderer/canvas/flow-method-actions',()=>({startSavedMethod:state.start}))
vi.mock('@renderer/canvas/use-flow-run-readout',()=>({useFlowRunReadout:()=>state.readout}))
it.each(['closed','reopened','late reply'])('D7: %s cannot expose method transfer',async mode=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('React',React)
  const pending:Array<(enabled:boolean)=>void>=[]
  vi.stubGlobal('api',{flowStageFeature:()=>new Promise(resolve=>pending.push(enabled=>resolve({ok:true,data:{enabled}})))})
  const editor={getCurrentPageShapes:()=>[{id:'shape:root',type:'node-card',props:{nodeType:'agent',config:'{"role":"coordinator"}'}}]} as unknown as Editor
  const host=document.createElement('div'),root=createRoot(host)
  const draw=(projectId:string)=>act(async()=>root.render(<FlowOverviewPanel editor={editor} projectId={projectId} onClose={()=>{}}/>))
  const visible=()=>Array.from(host.querySelectorAll('summary')).some(s=>s.textContent==='流程方法包')
  const finish=(from:number,to:number,enabled:boolean)=>act(async()=>{for(const resolve of pending.slice(from,to))resolve(enabled)})
  try{
    state.readout={overview:null,canvasVersion:{buildId:'built',diverged:false},loaded:true,refreshFailed:false}
    if(mode==='closed'){
      await draw('')
      expect(visible(),'closed project must have no method controls').toBe(false)
      expect(pending,'closed project must not be queried').toHaveLength(0)
      return
    }
    await draw('p')
    const initial=pending.length
    expect(initial).toBeGreaterThan(0)
    await finish(0,initial,true)
    expect(visible()).toBe(true)
    if(mode==='reopened'){
      await draw('q');expect(visible()).toBe(false)
      await draw('p');expect(visible(),'reopened project must be checked afresh').toBe(false)
      return
    }
    await act(async()=>{window.dispatchEvent(new Event('focus'))})
    const older=pending.length
    await act(async()=>{window.dispatchEvent(new Event('focus'))})
    const newer=pending.length
    expect(newer).toBeGreaterThan(older)
    await finish(older,newer,false)
    expect(visible()).toBe(false)
    await finish(initial,older,true)
    expect(visible(),'latest disabled setting must win').toBe(false)
  }finally{await act(async()=>root.unmount());vi.unstubAllGlobals()}
})
