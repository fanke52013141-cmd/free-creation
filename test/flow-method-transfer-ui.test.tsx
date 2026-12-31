// @vitest-environment jsdom
import * as React from 'react'
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {expect,it,vi} from 'vitest'
import {FlowMethodTransfer} from '@renderer/canvas/FlowMethodTransfer'
import type {MethodPackage} from '../src/shared/agent-flow/method-contracts'
vi.mock('@renderer/canvas/flow-asset-actions',()=>({ensureCanvasSaved:vi.fn(async()=>{})}))
it('previews the exact export, requires local re-binding, only proposes; changing the project discards source data and input',async()=>{
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.stubGlobal('React',React)
 const rootElement=document.createElement('div');document.body.append(rootElement);const root=createRoot(rootElement)
 const pkg={format:'method-package-v1',schemaVersion:1,template:{nodes:[]},contentHash:'sha256:'+'a'.repeat(64),
   slots:[{id:'s0',field:'nodes.0.modelDefinitionId',kind:'model'}],capabilities:[]} as unknown as MethodPackage
 const exportFn=vi.fn(async()=>({ok:true,data:pkg})), inspect=vi.fn(async()=>({ok:true,data:{
   methodPackage:pkg,options:{agents:[{id:'target-only',label:'当前模型'}],processors:[],features:[],methods:[]}
 }})), propose=vi.fn(async()=>({ok:true,data:{projectId:'target',buildId:'preview'}}))
 const commit=vi.fn(()=>{throw Error('may not confirm')})
 vi.stubGlobal('api',{exportFlowMethod:exportFn,inspectFlowMethod:inspect,importFlowMethodPreview:propose,graphFlowAgent:commit})
 const buttons=()=>[...rootElement.querySelectorAll('button')]
 const button=(name:string)=>buttons().find(b=>b.textContent===name)!
 const file=()=>rootElement.querySelector<HTMLInputElement>('input[type=file]')!
 try{
   const draw=async(projectId:string)=>act(async()=>root.render(<FlowMethodTransfer key={projectId} projectId={projectId}
      pin={projectId==='source'?{definitionId:'source-v',version:3,contentHash:pkg.contentHash}:undefined}/>))
   await draw('source')
   await act(async()=>button('预览导出内容 · v3').click())
   expect(exportFn).toHaveBeenCalledWith({projectId:'source',definitionId:'source-v',version:3,contentHash:pkg.contentHash})
   expect(JSON.parse(rootElement.querySelector('textarea')!.value)).toEqual(pkg)
   expect(inspect).not.toHaveBeenCalled();expect(propose).not.toHaveBeenCalled()
   await draw('target');expect(rootElement.querySelector('textarea')).toBeNull()
   const selected=new File([JSON.stringify(pkg)],'method.json',{type:'application/json'})
   Object.defineProperty(selected,'text',{value:async()=>JSON.stringify(pkg)})
   Object.defineProperty(file(),'files',{value:[selected],configurable:true})
   await act(async()=>file().dispatchEvent(new Event('change',{bubbles:true})))
   expect(inspect).toHaveBeenCalledWith({projectId:'target',methodPackage:pkg})
   expect(button('生成建图预览').disabled).toBe(true)
   const model=rootElement.querySelector('select')!;expect(model.value).toBe('')
   await act(async()=>{model.value='target-only';model.dispatchEvent(new Event('change',{bubbles:true}))})
   expect(button('生成建图预览').disabled).toBe(false)
   await act(async()=>button('生成建图预览').click())
   expect(propose).toHaveBeenCalledTimes(1)
   expect(propose).toHaveBeenCalledWith({projectId:'target',requestId:expect.any(String),methodPackage:pkg,bindings:{s0:'target-only'}})
   expect(rootElement.textContent).toContain('尚未落画布');expect(commit).not.toHaveBeenCalled()
   expect(button('生成建图预览').closest('fieldset')!.disabled).toBe(true)
 }finally{await act(async()=>root.unmount());rootElement.remove();vi.unstubAllGlobals()}
})
