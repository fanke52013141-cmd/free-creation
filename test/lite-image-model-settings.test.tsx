// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProviderSettingsPanel } from '../src/renderer/src/gateway/ProviderSettingsPanel'
import { ModelCatalogEditor } from '../src/renderer/src/gateway/ModelCatalogEditor'
import { modelsByModality, useGatewayStore } from '../src/renderer/src/stores/gateway'
import { imageCapabilitiesFor } from '../src/shared/image-capabilities'
import type { ProviderSummary } from '../src/shared/types'
import type { Connection, ModelDefinition } from '@free-creation/model-contracts'
import { RELAY_IMAGE_BASE, RELAY_IMAGE_MODELS } from '../src/shared/relay-image'

// Exercise the actual form state, modal and save calls. The shared Select's
// option rendering is covered by native package QA; use a native select here.
const edition = vi.hoisted(() => ({ image: true }))
vi.mock('../src/shared/edition', async (original) => ({
  ...(await original<typeof import('../src/shared/edition')>()),
  get LITE_EDITION() { return edition.image },
  get LITE_IMAGE_EDITION() { return edition.image }
}))
vi.mock('../src/renderer/src/components/AppSelect', () => ({
  AppSelect: ({ value, children, onChange, disabled, className, ...props }: any) =>
    <select aria-label={props['aria-label']} value={value} className={className} onChange={onChange} disabled={disabled}>{children}</select>
}))
const ok = <T,>(data: T) => ({ ok: true, data })
let providers: ProviderSummary[] = []
let connections: Connection[] = []
let definitions: ModelDefinition[] = []
const api = {
  gateway: {
    listProviders: vi.fn(async () => ok(providers)),
    testProvider: vi.fn(async () => ok({ models: ['gpt-image-2.6'], message: 'synthetic list' })),
    saveProvider: vi.fn(async ({ apiKey, ...input }) => {
      const stored = { ...input, id: input.id || 'provider', hasApiKey: !!apiKey || providers.some(p => p.id === input.id && p.hasApiKey), createdAt: 1 } as ProviderSummary
      providers = [...providers.filter(p => p.id !== stored.id), stored]
      return ok(stored)
    })
  },
  models: {
    listConnections: vi.fn(async () => ok(connections)),
    listDefinitions: vi.fn(async () => ok(definitions)),
    listBindings: vi.fn(async () => ok([])),
    saveConnection: vi.fn(async ({ apiKey: _fixture, ...input }) => {
      const stored = { ...input, auth: {kind:'none'}, headers: {}, metadata: {}, createdAt: '', updatedAt: '' } as Connection
      connections = [...connections.filter(c => c.id !== stored.id), stored]
      return ok(stored)
    }),
    saveDefinition: vi.fn(async (input) => {
      const stored = { ...input, validation: {} } as ModelDefinition
      definitions = [...definitions, stored]
      return ok(stored)
    }),
    discover: vi.fn(),
    validate: vi.fn()
  }
}
let mount: HTMLDivElement
let root: ReturnType<typeof createRoot>
const button = (label:string): HTMLButtonElement => {
  const found=Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(b=>b.textContent?.trim()===label || b.getAttribute('aria-label')===label)
  expect(found,label).toBeDefined()
  return found!
}
const labelControl = (label:string): HTMLInputElement|HTMLSelectElement => {
  const found=Array.from(document.querySelectorAll('label')).find(l=>l.querySelector('span')?.textContent?.trim()===label)?.querySelector('input,select')
  expect(found,label).toBeDefined()
  return found as HTMLInputElement|HTMLSelectElement
}
async function click(label:string){await act(async()=>{button(label).click()})}
async function fill(input:HTMLInputElement|HTMLSelectElement,val:string){
  await act(async()=>{
    const proto=input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto,'value')!.set!.call(input,val)
    input.dispatchEvent(new Event(input instanceof HTMLSelectElement?'change':'input',{bubbles:true}))
  })
}
const modelCategory=()=>document.querySelector<HTMLSelectElement>('select[aria-label="模型类别（第 1 行）"]')!
const modelId=()=>document.querySelector<HTMLInputElement|HTMLSelectElement>('[aria-label="模型 ID（第 1 行）"]')!
beforeEach(()=>{
  edition.image=true
  providers=[];connections=[];definitions=[]
  vi.clearAllMocks()
  vi.stubGlobal('api',api)
  vi.stubGlobal('React',React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('fetch',vi.fn(()=>{throw Error('No live requests allowed')}))
  if(!HTMLElement.prototype.scrollTo)HTMLElement.prototype.scrollTo=vi.fn()
  if(!HTMLElement.prototype.scrollIntoView)HTMLElement.prototype.scrollIntoView=vi.fn()
  mount=document.createElement('div');document.body.append(mount);root=createRoot(mount)
})
afterEach(()=>{
  act(()=>root.unmount());mount.remove()
  useGatewayStore.setState(useGatewayStore.getInitialState(),true)
  expect(fetch).not.toHaveBeenCalled()
  expect(api.models.validate).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})
async function newProvider(label:string){
  await act(async()=>{useGatewayStore.getState().openSettings();root.render(<ProviderSettingsPanel/>)})
  await click('新建');await click(label)
}
describe('image model setup through actual forms',()=>{
  it.each([true,false])('manual generic relay image classification, Lite image=%s',async(isLite)=>{
    edition.image=isLite
    await newProvider('中转站 / 自定义')
    expect(Array.from(modelCategory().options).map(o=>o.value)).toEqual(['text','image'])
    expect(document.body.textContent).not.toContain('文生图，不需要文本模型')
    // The default image model stays an image on opening the draft.
    expect(modelCategory().value).toBe('image')
    await fill(labelControl('名称'),'offline image fixture')
    await fill(labelControl('Base URL'),'https://image-fixture.invalid/v1')
    await fill(labelControl('API Key'),'fixture-only')
    await fill(modelId(),'gpt-image-2.6')
    // Remove the unrelated text suggestion; explicitly select the image category.
    await click('删除模型 gpt-5.2')
    await fill(modelCategory(),'image')
    await click('保存')
    expect(api.gateway.saveProvider).toHaveBeenCalledWith(expect.objectContaining({
      baseURL:'https://image-fixture.invalid/v1',models:[expect.objectContaining({id:'gpt-image-2.6',modality:'image'})]
    }))
    expect(api.gateway.testProvider).not.toHaveBeenCalled()
    const opts=modelsByModality(useGatewayStore.getState().providers,'image').filter(({provider,model})=>imageCapabilitiesFor(provider.specId,model.id).ratios.length)
    expect(opts.map(o=>o.model.id)).toContain('gpt-image-2.6')
    expect(modelsByModality(useGatewayStore.getState().providers,'text')).toHaveLength(0)
  })
  it('ToAPIs preset exposes both requested models as images without contacting a provider', async () => {
    await newProvider('ToAPIS')
    expect(labelControl('Base URL').value).toBe('https://api.toapis.cn/v1')
    await fill(labelControl('API Key'),'fixture-only')
    await click('保存')
    const models = (api.gateway.saveProvider.mock.lastCall?.[0] as { models: Array<{id:string,modality:string}> }).models
    for (const id of ['gemini-2.5-flash-image-preview','gpt-image-2-vip'])
      expect(models).toContainEqual(expect.objectContaining({ id, modality:'image' }))
    expect(api.gateway.testProvider).not.toHaveBeenCalled()
  })
  it.each(['gemini-2.5-flash-image-preview','gpt-image-2-vip'])(
    'typing %s on the exact ToAPIs base classifies even a blank text-default row as image', async id => {
      await newProvider('中转站 / 自定义')
      await fill(labelControl('Base URL'),'https://api.toapis.cn/v1')
      await click('添加')
      await fill(document.querySelector('[aria-label="模型 ID（第 3 行）"]')!,id)
      expect((document.querySelector('[aria-label="模型类别（第 3 行）"]') as HTMLSelectElement).value).toBe('image')
    }
  )
  it('exact relay lists its five image IDs only and preserves typed key without text probing',async()=>{
    await newProvider('中转站 / 自定义')
    await fill(labelControl('Base URL'),RELAY_IMAGE_BASE)
    const id=modelId() as HTMLSelectElement
    expect(id.value).toBe('gpt-image-2.6')
    expect(Array.from(id.options).map(o=>o.value).filter(Boolean)).toEqual([...RELAY_IMAGE_MODELS])
    expect(modelCategory().value).toBe('image')
    expect(modelCategory().disabled).toBe(true)
    expect(document.body.textContent).not.toContain('测试并拉取模型')
    await fill(labelControl('API Key'),'fixture-only')
    await click('保存')
    expect(api.gateway.saveProvider).toHaveBeenCalledWith(expect.objectContaining({
      baseURL:RELAY_IMAGE_BASE,apiKey:'fixture-only',models:[{id:'gpt-image-2.6',modality:'image'}]
    }))
    expect(api.gateway.testProvider).not.toHaveBeenCalled()
  })
  it('a saved fixed-relay catalog projection remains readable without becoming a public template',async()=>{
    providers=[{id:'legacy-exact',name:'saved exact fixture',specId:'image-relay-999',baseURL:RELAY_IMAGE_BASE,hasApiKey:true,createdAt:1,models:[{id:'gpt-image-2.6',modality:'image'}]}]
    await act(async()=>{useGatewayStore.getState().openSettings();root.render(<ProviderSettingsPanel/>)})
    await click('新建')
    expect(Array.from(document.querySelectorAll('button')).map(b=>b.textContent?.trim())).not.toContain('文生图中转站（固定接口）')
    await click('返回')
    const saved=document.querySelector<HTMLButtonElement>('.gw-provider-list .gw-item')!
    await act(async()=>saved.click())
    const template=labelControl('厂商模板') as HTMLSelectElement
    expect(template.value).toBe('image-relay-999')
    expect(Array.from(template.options).find(o=>o.value==='image-relay-999')?.textContent).toContain('固定接口')
    expect(modelId().value).toBe('gpt-image-2.6')
    expect(modelCategory().value).toBe('image')
    expect((labelControl('API Key') as HTMLInputElement).value).toBe('')
    expect(api.gateway.testProvider).not.toHaveBeenCalled()
  })
  it.each([true,false])('a saved supplier opens only its own migrated validation editor; exact=%s',async(exact)=>{
    providers=[{id:'old-acct',name:'original',specId:'relay',baseURL:'https://fixture.invalid/v1',hasApiKey:true,createdAt:1,models:[{id:'gpt-image-2.6',modality:'image'}]}]
    connections=[{id:exact?'legacy-old-acct':'another',name:'local catalog',protocol:'openai-compatible',baseUrl:'https://fixture.invalid/v1',auth:{kind:'none'},headers:{},metadata:{},createdAt:'',updatedAt:''} as Connection]
    await act(async()=>{useGatewayStore.getState().openSettings();root.render(<ProviderSettingsPanel/>)})
    await act(async()=>document.querySelector<HTMLButtonElement>('.gw-provider-list .gw-item')!.click())
    expect(document.querySelector('.gw-provider-catalog')).toBeNull()
    await click('模型能力与验证')
    expect(api.models.listConnections).toHaveBeenCalledWith({legacyProviderId:'old-acct',modelId:'gpt-image-2.6'})
    if(exact){
      expect(document.querySelector('.gw-provider-catalog')).toBeTruthy()
      await click('返回供应商设置')
      expect(labelControl('名称').value).toBe('original')
    } else expect(document.querySelector('.gw-provider-catalog')).toBeNull()
    expect(api.gateway.testProvider).not.toHaveBeenCalled()
  })
  it('keeps one editable settings row and one verified canvas choice without dropping unverified siblings',async()=>{
    const raw: ProviderSummary={id:'original',name:'models',specId:'relay',baseURL:'https://unit.invalid/v1',hasApiKey:true,createdAt:1,models:[
      {id:'vision',modality:'text',chatSettings:{imageInput:true,audioInput:false,streaming:true,controls:{reasoningEfforts:[]}}},
      {id:'other',modality:'text'}]}
    providers=[{...raw,id:'legacy-original',legacyProviderId:'original',catalogManaged:true,models:[
      {id:'vision',modality:'text',operations:['text.generate'],verifiedImageInput:true}]},raw]
    await act(async()=>{useGatewayStore.getState().openSettings();root.render(<ProviderSettingsPanel/>);await useGatewayStore.getState().load(true)})
    expect(document.querySelectorAll('.gw-provider-list .gw-item')).toHaveLength(1)
    await act(async()=>document.querySelector<HTMLButtonElement>('.gw-provider-list .gw-item')!.click())
    expect(modelId().value).toBe('vision')
    const options=modelsByModality(useGatewayStore.getState().providers,'text')
    expect(options.map(o=>[o.provider.id,o.model.id])).toEqual([['legacy-original','vision'],['original','other']])
    expect(options[0].model.verifiedImageInput).toBe(true)
  })
  it('a text-only provider does not gain image options',async()=>{
    await newProvider('DeepSeek')
    expect(Array.from(modelCategory().options).map(o=>o.value)).toEqual(['text'])
  })
  it('catalog manual image ID saves a single image-generation capability',async()=>{
    connections=[{id:'generic',name:'generic',protocol:'openai-compatible',baseUrl:'https://image-fixture.invalid/v1',auth:{kind:'none'},headers:{},metadata:{},createdAt:'',updatedAt:''} as Connection]
    await act(async()=>{root.render(<ModelCatalogEditor requestedConnection="generic" onConnectionDeleted={()=>{}} />)})
    await click('＋ 添加')
    await fill(labelControl('模型 ID'),'gpt-image-2.6')
    expect((labelControl('模型分类') as HTMLSelectElement).value).toBe('image')
    await click('添加模型')
    const saved=api.models.saveDefinition.mock.calls[0][0]
    expect(saved.metadata.category).toBe('image')
    expect(saved.capabilities.map((c:{operation:string})=>c.operation)).toEqual(['image.generate'])
    expect(api.models.discover).not.toHaveBeenCalled()
  })
})
