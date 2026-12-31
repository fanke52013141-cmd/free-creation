// @vitest-environment jsdom
import * as React from 'react'
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import type {Editor} from 'tldraw'
import {expect,it,vi} from 'vitest'
import {useConfirmStore} from '@renderer/stores/confirm'
import {usePlanFeature} from '@renderer/canvas/use-plan-feature'
import {FlowOverviewPanel} from '@renderer/canvas/FlowOverviewPanel'

const state=vi.hoisted(()=>({readout:{} as Record<string,unknown>,start:vi.fn(),publish:vi.fn()}))
vi.mock('tldraw',()=>({createShapeId:(s:string)=>'shape:'+s}))
vi.mock('@renderer/canvas/flow-pi-readiness',()=>({declaredFlowPiIssues:()=>[]}))
vi.mock('@renderer/canvas/use-computed-value',()=>({useComputedValue:(_name:string,run:()=>unknown)=>run()}))
vi.mock('@renderer/canvas/flow-controls',()=>({useFlowCoordinator:()=>({coordinator:{nodeId:'shape:root',title:'主控'}}),useFlowDispatchBusy:()=>false,flowDispatchAction:()=>null}))
vi.mock('@renderer/canvas/flow-build-actions',()=>({publishFlowGraphFromCanvas:state.publish}))
vi.mock('@renderer/canvas/flow-method-actions',()=>({startSavedMethod:state.start}))
vi.mock('@renderer/canvas/use-flow-run-readout',()=>({useFlowRunReadout:()=>state.readout}))
it('D7: reachable saved-method choices use a version-bound dialog; dismissing does not run, publish or create a graph; stale/failed reads cannot run',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('React',React)
  let enabled=true
  vi.stubGlobal('api',{flowStageFeature:async()=>({ok:true,data:{enabled}})})
  const editor={getCurrentPageShapes:()=>[{id:'shape:root',type:'node-card',props:{nodeType:'agent',config:'{"role":"coordinator"}'}}]} as unknown as Editor
  const host=document.createElement('div'), root=createRoot(host)
  const draw=()=>act(async()=>root.render(<FlowOverviewPanel editor={editor} projectId="p" onClose={()=>{}}/>))
  const find=(text:string)=>[...host.querySelectorAll('button')].find(b=>b.textContent===text)
  try{
    state.readout={overview:null,canvasVersion:{buildId:'build',diverged:false},loaded:true,refreshFailed:false}
    await draw()
    await act(async()=>find('保存为我的流程')!.click())
    expect(useConfirmStore.getState().options?.title).toBe('保存为我的流程？')
    await act(async()=>useConfirmStore.getState().resolve(false))
    const pin={definitionId:'methodA',version:3,contentHash:'sha256:'+'2'.repeat(64)}
    state.readout={...state.readout,canvasVersion:{buildId:'build',diverged:false,sourceGraph:pin}}
    await draw()
    expect(host.textContent).toContain('我的流程 · v3')
    await act(async()=>find('换一份素材再做一次')!.click())
    expect(useConfirmStore.getState().options?.message).toContain('按 v3 开始独立运行')
    await act(async()=>useConfirmStore.getState().resolve(false))
    state.readout={...state.readout,refreshFailed:true}
    await draw()
    expect(find('换一份素材再做一次')?.disabled).toBe(true)
    state.readout={...state.readout,canvasVersion:{buildId:'build',diverged:true,sourceGraph:pin},refreshFailed:false}
    await draw()
    expect(find('换一份素材再做一次')).toBeUndefined()
    expect(state.start).not.toHaveBeenCalled()
    expect(state.publish).not.toHaveBeenCalled()
    enabled=false
    await act(async()=>{window.dispatchEvent(new Event('focus'))})
    expect(host.querySelector('summary')?.textContent).not.toBe('流程方法包')
  }finally{await act(async()=>root.unmount());vi.unstubAllGlobals()}
})

it('plan access stays closed across project changes, late replies and re-enabling observation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('React', React)
  const reads: Array<(enabled: boolean) => void> = []
  vi.stubGlobal('api', {
    flowStageFeature: () => new Promise(resolve => {
      reads.push(enabled => resolve({ ok: true, data: { enabled } }))
    })
  })
  const container = document.createElement('div')
  const root = createRoot(container)
  function Probe({ id, observe }: { id: string; observe: boolean }): React.JSX.Element {
    return <span>{String(usePlanFeature(id, observe))}</span>
  }
  const show = async (id: string, observe = true): Promise<void> => {
    await act(async () => { root.render(<Probe id={id} observe={observe} />) })
    expect(container.textContent).toBe('false')
  }
  try {
    await show('A')
    await act(async () => reads[0](true))
    expect(container.textContent).toBe('true')
    await show('B')
    await show('A')
    await act(async () => reads[1](true))
    expect(container.textContent).toBe('false')
    await act(async () => reads[2](true))
    expect(container.textContent).toBe('true')
    await show('A', false)
    await show('A')
    expect(reads).toHaveLength(4)
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})
