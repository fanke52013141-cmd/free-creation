// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ModelCatalogEditor } from '../src/renderer/src/gateway/ModelCatalogEditor'
import { useGatewayStore } from '../src/renderer/src/stores/gateway'
const edition=vi.hoisted(()=>({image:false}))
vi.mock('../src/shared/edition',async original=>({...await original<typeof import('../src/shared/edition')>(),LITE_EDITION:true,get LITE_IMAGE_EDITION(){return edition.image}}))
vi.mock('../src/renderer/src/components/AppSelect',()=>({AppSelect:(props:React.SelectHTMLAttributes<HTMLSelectElement>)=><select {...props}/>}))
const connection={id:'seed',name:'fixture',protocol:'seedance',baseUrl:'https://ark.example.invalid/api/v3'}
const ok=<T,>(data:T)=>({ok:true,data})
const saved=vi.fn(async input=>ok({...input,validation:{}}))
const models={listConnections:vi.fn(async()=>ok([connection])), listDefinitions:vi.fn(async()=>ok([])),listBindings:vi.fn(async()=>ok([])),saveDefinition:saved}
let container:HTMLElement, root:ReturnType<typeof createRoot>
const control=(label:string)=>[...document.querySelectorAll('label')].find(l=>l.querySelector('span')?.textContent===label)?.querySelector('input,select') as HTMLInputElement|HTMLSelectElement
beforeEach(()=>{
  edition.image=false;vi.clearAllMocks();vi.stubGlobal('React',React);vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('api',{models,gateway:{listProviders:vi.fn(async()=>ok([]))}})
  HTMLElement.prototype.scrollIntoView=vi.fn(); HTMLElement.prototype.scrollTo=vi.fn()
  container=document.createElement('div');document.body.append(container);root=createRoot(container)
})
afterEach(()=>{
  act(()=>root.unmount());container.remove();useGatewayStore.setState(useGatewayStore.getInitialState(),true);vi.unstubAllGlobals()
})
it('Seedance explicitly writes only video.generate even with an opaque model endpoint ID',async()=>{
  await act(async()=>{root.render(<ModelCatalogEditor requestedConnection={connection.id} onConnectionDeleted={()=>{}} />)})
  expect((control('厂商模板') as HTMLSelectElement).value).toBe('seedance')
  await act(async()=>[...document.querySelectorAll('button')].find(b=>b.textContent?.trim()==='＋ 添加')!.click())
  const category=control('模型分类') as HTMLSelectElement
  expect([...category.options].map(o=>o.value)).toEqual(['video'])
  expect(category.value).toBe('video')
  expect(document.body.textContent).toContain('声明能力：视频生成')
  const input=control('模型 ID') as HTMLInputElement
  await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'ep-opaque-fixture');input.dispatchEvent(new Event('input',{bubbles:true}))})
  const add=[...document.querySelectorAll('button')].find(b=>b.textContent==='添加模型')!
  await act(async()=>add.click())
  expect(saved).toHaveBeenCalledWith(expect.objectContaining({modelId:'ep-opaque-fixture',metadata:{category:'video'},capabilities:[expect.objectContaining({operation:'video.generate'})]}))
})
it('Lite Image deliberately does not offer the media protocol',async()=>{
  edition.image=true
  await act(async()=>{root.render(<ModelCatalogEditor requestedConnection={connection.id} onConnectionDeleted={()=>{}} />)})
  expect([...(control('厂商模板') as HTMLSelectElement).options].map(o=>o.value)).not.toContain('seedance')
})
