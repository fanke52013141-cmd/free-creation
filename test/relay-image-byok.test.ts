// Real SQLite, native PNG decoding and file persistence, with an isolated IPC
// transport, test-only secure storage substitute and deterministic upstream.
// Never invokes the external provider. No product environment credential is read.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { IPC } from '../src/shared/contracts'
import { RELAY_IMAGE_BASE, RELAY_IMAGE_MODELS, relayImageCapability } from '../src/shared/relay-image'
import { matchesModelKey, modelsByModality, resolveFeatureOptionDetailed } from '../src/shared/engine/models'
import type { GatewayClient } from '../src/shared/engine/gateway-client'
import { closeDb, getDb } from '../src/main/store/db'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { createDesktopModelRuntime } from '../src/main/model-host/runtime'
import { registerModelIpc } from '../src/main/ipc/models.ipc'
import { registerGatewayIpc } from '../src/main/ipc/gateway.ipc'
import { getProvider, saveProvider, bootstrapLegacyProvidersToCatalog } from '../src/main/gateway/providers.repo'
import { setImageNetworkFetch } from '../src/main/gateway/image'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { createChatModel } from '../src/main/gateway/factory'
import { generateAudioToAsset } from '../src/main/gateway/audio'
import { resumePendingVideoTasks } from '../src/main/gateway/video'
import { runProviderOperation } from '../src/main/agent-access/providers-ops'
import { runProviderNetworkOperation } from '../src/main/agent-access/provider-network-ops'
import { probeProvider } from '../src/main/gateway/provider-check'
import { exportProviders } from '../src/main/gateway/provider-transfer'
import type { BrowserWindow } from 'electron'

const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  canEncrypt: true, decryptFails: false, storageBackend: 'gnome_libsecret',
  captured: [] as unknown[]
}))
// Only simulates the OS secret storage API. Real Windows DPAPI / macOS Keychain
// must additionally be exercised by native GUI QA, not inferred from this fixture.
vi.mock('electron', () => ({
  app: { getPath: () => '', getAppPath: () => '', isPackaged: false },
  ipcMain: { handle: (channel: string, fn: (...args: any[]) => any) => state.handlers.set(channel, fn) },
  safeStorage: {
    isEncryptionAvailable: () => state.canEncrypt,
    getSelectedStorageBackend: () => state.storageBackend,
    encryptString: (value: string) => Buffer.from(value).map(b => b ^ 0x53),
    decryptString: (value: Buffer) => {
      if (state.decryptFails) throw new Error('fixture decryption failed')
      return Buffer.from(value).map(b => b ^ 0x53).toString()
    }
  },
  dialog: {}, shell: {}, clipboard: {}, nativeImage: {}
}))
vi.mock('electron-log/main', () => ({ default: {
  info: (...args: unknown[]) => state.captured.push(...args),
  warn: (...args: unknown[]) => state.captured.push(...args),
  error: (...args: unknown[]) => state.captured.push(...args)
} }))
// Enables the historical provider-file export path for a meaningful negative test.
vi.mock('../src/shared/edition', async original => ({
  ...await original<typeof import('../src/shared/edition')>(), DISTRIBUTION_EDITION: true
}))
const key = 'fixture-relay-local-not-real-00001'
const envKey = 'fixture-relay-env-not-real-00002'
const body = { model:'gpt-image-2.6', prompt:'A simple fixture.', n:1, size:'1024x1024' }
const frame = {}
const event = { sender: { id:23, mainFrame:frame, isDestroyed:()=>false, once:vi.fn(), on:vi.fn() }, senderFrame:frame }
const owner = { isDestroyed:()=>false, webContents:event.sender } as unknown as BrowserWindow
let dir: string
let host: SqliteModelHost
let png: Buffer
let wire: ReturnType<typeof vi.fn>
async function ipc(channel: string, ...args: any[]) {
  return state.handlers.get(channel)!(event, ...args)
}
beforeEach(async () => {
  state.handlers.clear(); state.captured.length=0; state.canEncrypt=true; state.decryptFails=false
  state.storageBackend='gnome_libsecret'
  dir=await mkdtemp(join(tmpdir(),'relay-byok-'))
  vi.stubEnv('CANVAS_DATA_DIR',dir)
  vi.stubEnv('OPENAI_API_KEY','')
  vi.stubEnv('OPENAI_BASE_URL','')
  closeDb()
  host=new SqliteModelHost(getDb())
  registerModelIpc(host, createDesktopModelRuntime(host))
  registerGatewayIpc(owner, undefined, {deferVideoRecovery:true})
  png=createCanvas(1254,1254).toBuffer('image/png')
  wire=vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({data:[{b64_json:png.toString('base64')}]}))
  vi.stubGlobal('fetch',wire)
  setImageNetworkFetch(wire as typeof fetch)
  setGatewayEventSink(value=>state.captured.push(value))
})
afterEach(async () => {
  setImageNetworkFetch(undefined);setGatewayEventSink(null)
  vi.unstubAllEnvs();vi.unstubAllGlobals()
  closeDb()
  await rm(dir,{recursive:true,force:true})
})

describe('relay BYOK with actual persisted catalog and image gateway',()=>{
  it('keeps both old exact-relay siblings runnable across partial verification and no alias for a changed account',async()=>{
    const input={id:'Qu-fixture',name:'Picture connection',specId:'relay',baseURL:RELAY_IMAGE_BASE,apiKey:key,
      models:[{id:body.model,modality:'image'},{id:'gpt-image-2.5',modality:'image'}]} as const
    const saved=await ipc(IPC.gateway.saveProvider,input)
    expect(saved.ok).toBe(true)
    const oldId=saved.data.id, catalogId='legacy-'+oldId
    const model=host.listModels(catalogId).find(m=>m.modelId===body.model)!
    const validation={connectionId:catalogId,modelDefinitionId:model.id,operation:'image.generate',allowCost:true}
    expect((await ipc(IPC.models.validate,validation)).data?.status).toBe('verified')
    const settings=(await ipc(IPC.gateway.providers)).data
    const selected=async(id:string, providers=settings)=> (await resolveFeatureOptionDetailed(
      {} as GatewayClient,providers,'image.generate','image.generate',oldId+'::'+id)).option
    expect(settings.find((p:any)=>p.id===catalogId)?.legacyProviderId).toBe(oldId)
    // A partial editable legacy row must retain the complete model list, or the
    // next settings save could delete the verified sibling's definition.
    expect(settings.find((p:any)=>p.id===oldId)?.models.map((m:any)=>m.id).sort())
      .toEqual([body.model,'gpt-image-2.5'].sort())
    expect((await selected(body.model))?.provider.id).toBe(catalogId)
    expect((await selected('gpt-image-2.5'))?.provider.id).toBe(oldId)
    expect((await getProvider(catalogId))?.apiKey).toBe(key)
    // A deliberate catalog account change is not equivalent to the old account.
    const otherAccount='fixture-relay-other-account-00003'
    await host.saveConnection({...host.listConnections().find(c=>c.id===catalogId)!,apiKey:otherAccount})
    expect((await ipc(IPC.models.validate,validation)).data?.status).toBe('verified')
    const after=(await ipc(IPC.gateway.providers)).data
    expect(after.find((p:any)=>p.id===catalogId)?.legacyProviderId).toBeUndefined()
    expect(after.find((p:any)=>p.id===oldId)?.models.map((m:any)=>m.id).sort())
      .toEqual([body.model,'gpt-image-2.5'].sort())
    expect((await selected(body.model,after))?.provider.id).toBe(oldId)
    expect((await getProvider(oldId))?.apiKey).toBe(key)
    expect((await getProvider(catalogId))?.apiKey).toBe(otherAccount)
    expect(wire).toHaveBeenCalledTimes(2)
  })
  it.each(['manual-extra-model','legacy-id-collision'] as const)('does not prove a relay migration for %s',async scenario=>{
    const oldId='Qu-fixture', catalogId='legacy-'+oldId
    await saveProvider({id:oldId,name:'Picture connection',specId:'relay',baseURL:RELAY_IMAGE_BASE,apiKey:key,
      models:[{id:body.model,modality:'image'}]})
    const model=host.listModels(catalogId)[0]
    const validate=async(definitionId:string)=>ipc(IPC.models.validate,{
      connectionId:catalogId,modelDefinitionId:definitionId,operation:'image.generate',allowCost:true})
    expect((await validate(model.id)).data?.status).toBe('verified')
    expect((await ipc(IPC.gateway.executableProviders)).data[0].legacyProviderId).toBe(oldId)
    if(scenario==='manual-extra-model'){
      const added=host.saveModel({id:'manually-added-fixture',connectionId:catalogId,modelId:'gpt-image-2.5',
        name:'Extra model',capabilities:[relayImageCapability()]})
      expect((await validate(added.id)).data?.status).toBe('verified')
    }else{
      await host.saveConnection({id:oldId,name:'Different catalog connection',protocol:'openai-compatible',
        baseUrl:RELAY_IMAGE_BASE,apiKey:'fixture-unrelated-account-00004'})
      expect(await getProvider(oldId)).toBeNull()
    }
    const settings=(await ipc(IPC.gateway.providers)).data
    expect(settings.find((p:any)=>p.id===catalogId)?.legacyProviderId).toBeUndefined()
    if(scenario==='manual-extra-model'){
      expect(settings.find((p:any)=>p.id===oldId)?.models.map((m:any)=>m.id)).toEqual([body.model])
      const extraOld=(await resolveFeatureOptionDetailed({} as GatewayClient,settings,'image.generate','image.generate',oldId+'::gpt-image-2.5')).option
      expect(extraOld).toBeNull()
    }
  })
  it('legacy UI save → unverified image-only model → explicit validation → actual node-generation IPC; no account switching or egress',async()=>{
    const input={id:'chosen-relay',name:'Picture connection',specId:'relay',baseURL:RELAY_IMAGE_BASE,apiKey:key,
      models:[{id:body.model,modality:'image'}]} as const
    const saved=await ipc(IPC.gateway.saveProvider,input)
    expect(saved.ok, JSON.stringify(saved.error)).toBe(true)
    const id='legacy-'+saved.data.id
    const oldModelKey=saved.data.id+'::'+body.model
    expect(modelsByModality((await ipc(IPC.gateway.providers)).data,'image')
      .find(option=>matchesModelKey(option,oldModelKey))?.provider.id).toBe(saved.data.id)
    const model=host.listModels(id)[0]
    expect(model.capabilities).toEqual([relayImageCapability()])
    expect(model.validation?.['image.generate']).toBeUndefined()
    expect(wire).not.toHaveBeenCalled()
    const discovery=await ipc(IPC.models.discover,{connectionId:id})
    expect(discovery.data.map((x:{id:string})=>x.id)).toEqual([...RELAY_IMAGE_MODELS])
    expect(discovery.data.every((x:any)=>x.modality==='image')).toBe(true)
    const validation={connectionId:id,modelDefinitionId:model.id,operation:'image.generate'}
    expect((await ipc(IPC.models.validate,{...validation,allowCost:false})).ok).toBe(false)
    expect(wire).not.toHaveBeenCalled()

    // Test the old environment route simultaneously; explicit saved key wins.
    vi.stubEnv('OPENAI_API_KEY',envKey);vi.stubEnv('OPENAI_BASE_URL',RELAY_IMAGE_BASE)
    const validated=await ipc(IPC.models.validate,{...validation,allowCost:true})
    expect(validated.data?.status,JSON.stringify(validated)).toBe('verified')
    expect(wire).toHaveBeenCalledTimes(1)
    const listed=await ipc(IPC.gateway.executableProviders)
    expect(listed.data).toMatchObject([{id,specId:'image-relay-999',hasApiKey:true,models:[{id:body.model,modality:'image',operations:['image.generate']}]}])
    // An existing project created before verification already has the old key.
    // The real renderer summary and executor must both continue resolving it.
    const afterValidation=(await ipc(IPC.gateway.providers)).data
    const resolution=await resolveFeatureOptionDetailed({} as GatewayClient,afterValidation,'image.generate','image.generate',oldModelKey)
    expect((await getProvider(saved.data.id))?.apiKey).toBe(key)
    expect(modelsByModality(afterValidation,'image').find(option=>matchesModelKey(option,oldModelKey))?.provider.id).toBe(id)
    expect(resolution.option?.provider.id).toBe(id)
    expect(listed.data[0].legacyProviderId).toBe(saved.data.id)
    const props={projectId:'fixture-project',providerId:resolution.option!.provider.id,modelId:resolution.option!.model.id,prompt:body.prompt,size:body.size}
    const asset=await ipc(IPC.gateway.imageGenerate,props,'fixture-request-001')
    expect(asset.ok,JSON.stringify(asset.error)).toBe(true)
    expect(await readFile(join(dir,asset.data.path))).toEqual(png)
    expect(wire).toHaveBeenCalledTimes(2)
    for (const [url,init] of wire.mock.calls) {
      expect(url).toBe(RELAY_IMAGE_BASE+'/images/generations')
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer '+key)
      expect(init?.redirect).toBe('error')
      expect(Object.keys(JSON.parse(String(init?.body))).sort()).toEqual(['model','n','prompt','size'])
      expect(JSON.parse(String(init?.body))).toMatchObject({model:body.model,n:1,size:body.size})
    }
    expect(JSON.parse(String(wire.mock.calls[1][1]?.body))).toEqual(body)
    expect(JSON.stringify(saved.data)).not.toContain(key)
    expect(saved.data.apiKeyPreview).toBeUndefined()
    const settings=await ipc(IPC.gateway.providers)
    expect(settings.data).toHaveLength(1)
    expect(settings.data[0].apiKeyPreview).toBeUndefined()
    expect(JSON.stringify([listed,settings,host.listConnections(),host.listModels(),asset,state.captured])).not.toContain(key)
    expect(getDb().serialize().includes(Buffer.from(key))).toBe(false)
    const ref=getDb().prepare('SELECT secret_ref FROM model_connections WHERE id=?').get(id) as {secret_ref:string}
    expect(ref.secret_ref).toMatch(/^enc:/)
    for(const target of [RELAY_IMAGE_BASE+'/chat/completions', RELAY_IMAGE_BASE+'/models', 'https://somewhere.invalid/v1'])
      expect(await host.readSecretForRequest(id,target)).toBeNull()
    expect(await host.readSecretForRequest(id,RELAY_IMAGE_BASE)).toBe(key)
    await expect(host.saveConnection({...host.listConnections()[0],baseUrl:RELAY_IMAGE_BASE+'/elsewhere'})).rejects.toThrow('端点已变化')
    state.decryptFails=true
    expect(await host.readSecretForRequest(id,RELAY_IMAGE_BASE)).toBeNull()
    expect((await getProvider(id))?.apiKey).toBe('')
    state.decryptFails=false
    await expect(createChatModel(id,body.model)).rejects.toThrow('不支持对话')
    await expect(generateAudioToAsset({projectId:'fixture-project',providerId:id,modelId:'tts',text:'test'} as never)).rejects.toThrow('不支持语音')
    // An old pending video with no frozen receipt must not spend or forward
    // the newly configured relay's image credential on a video status endpoint.
    getDb().prepare(
      "INSERT INTO tasks(id,provider_id,model_id,node_id,project_id,kind,status,input,created_at,updated_at) VALUES (?,?,?,?,?,'video','running',?,0,0)"
    ).run('old-video',id,'old-model','shape:old','fixture-project',JSON.stringify({prompt:'old',upstreamTaskId:'old-receipt'}))
    await resumePendingVideoTasks(()=>{})
    expect((getDb().prepare('SELECT status FROM tasks WHERE id=?').get('old-video') as {status:string}).status).toBe('unknown')
    expect((await probeProvider({ ...input, specId:'minimax', apiKey:key, runItemId:'video-submit',allowCost:true } as never)).items).toEqual([])
    expect(await runProviderOperation('provider.exportableConnections',{})).toEqual({items:[]})
    expect(await runProviderOperation('provider.listExecutable',{})).toMatchObject({items:[{id}]})
    expect(await runProviderNetworkOperation('provider.testConnection',{providerId:id,confirmNetwork:true})).toMatchObject({
      providerId:id, reachable:false, modelCount:5
    })
    await expect(runProviderNetworkOperation('provider.testConnection',{providerId:id})).rejects.toMatchObject({code:'NETWORK_CONFIRM_REQUIRED'})
    const file=join(dir,'not-exported.canvasproviders')
    await expect(exportProviders(file,'test-fixture-password',[id])).rejects.toThrow('不支持配置文件导出')
    await expect(stat(file)).rejects.toMatchObject({code:'ENOENT'})
    expect(wire).toHaveBeenCalledTimes(2)
  })
  it.each([
    ['16:9', '1536x1024', 1448, 1086, 1440, 810],
    ['21:9', '1536x1024', 1448, 1086, 1442, 618],
    ['9:16', '1024x1024', 1254, 1254, 702, 1248],
    ['3:4', '1024x1024', 1254, 1254, 939, 1252],
    ['16:9', '1536x1024', 1536, 1024, 1536, 864],
    ['21:9', '1536x1024', 1600, 1200, 1596, 684],
    ['9:16', '1024x1024', 1024, 1024, 576, 1024],
    ['3:4', '1024x1024', 1080, 1440, 1080, 1440],
    ['1:1', '1024x1024', 1024, 768, 768, 768],
    ['4:3', '1536x1024', 1536, 1024, 1364, 1023]
  ] as const)('IPC %s output is an exact, unscaled center crop of one native response', async (
    ratio, size, sourceW, sourceH, outputW, outputH
  ) => {
    const saved = await ipc(IPC.gateway.saveProvider, {
      id: 'crop-fixture', name: 'Crop fixture', specId: 'relay',
      baseURL: RELAY_IMAGE_BASE, apiKey: key,
      models: [{ id: 'gpt-image-2.5', modality: 'image' }]
    })
    expect(saved.ok, JSON.stringify(saved.error)).toBe(true)
    // Non-periodic pixel coordinates distinguish actual cropping from resampling.
    const source = createCanvas(sourceW, sourceH)
    const sourceCtx = source.getContext('2d')
    const pattern = sourceCtx.createImageData(sourceW, sourceH)
    for (let y = 0; y < sourceH; y++) {
      for (let x = 0; x < sourceW; x++) {
        const i = (y * sourceW + x) * 4
        pattern.data[i] = x % 251
        pattern.data[i + 1] = y % 239
        pattern.data[i + 2] = (x + 7 * y) % 233
        pattern.data[i + 3] = 255
      }
    }
    sourceCtx.putImageData(pattern, 0, 0)
    png = source.toBuffer('image/png')
    const asset = await ipc(IPC.gateway.imageGenerate, {
      projectId: 'fixture-project', providerId: saved.data.id, modelId: 'gpt-image-2.5',
      prompt: body.prompt, size, ...((ratio === '1:1' || ratio === '4:3') ? {} : {localCropAspectRatio: ratio})
    }, 'crop-request-001')
    expect(asset.ok, JSON.stringify(asset.error)).toBe(true)
    expect(asset.data.mime).toBe('image/png')
    const image = await loadImage(await readFile(join(dir, asset.data.path)))
    expect([image.width, image.height]).toEqual([outputW, outputH])
    const result = createCanvas(outputW, outputH)
    const resultCtx = result.getContext('2d')
    resultCtx.imageSmoothingEnabled = false
    resultCtx.drawImage(image, 0, 0)
    const actual = resultCtx.getImageData(0, 0, outputW, outputH).data
    const x = Math.floor((sourceW - outputW) / 2)
    const y = Math.floor((sourceH - outputH) / 2)
    const expected = sourceCtx.getImageData(x, y, outputW, outputH).data
    expect(Buffer.from(actual).equals(Buffer.from(expected))).toBe(true)
    expect(wire).toHaveBeenCalledTimes(1)
    expect(wire.mock.calls[0][0]).toBe(RELAY_IMAGE_BASE+'/images/generations')
    expect(JSON.parse(String(wire.mock.calls[0][1]?.body))).toEqual({
      model: 'gpt-image-2.5', prompt: body.prompt, n: 1, size
    })
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM media").get()).toMatchObject({ n: 1 })
  })
  it('retains native landscape bytes and rejects forged crop requests before egress', async () => {
    const saved = await ipc(IPC.gateway.saveProvider, {
      id: 'crop-guard', name: 'Crop fixture', specId: 'relay',
      baseURL: RELAY_IMAGE_BASE, apiKey: key,
      models: [{ id: 'gpt-image-2.5', modality: 'image' }]
    })
    expect(saved.ok).toBe(true)
    const props = {
      projectId: 'fixture-project', providerId: saved.data.id, modelId: 'gpt-image-2.5',
      prompt: body.prompt, size: '1536x1024'
    }
    for (const bad of [
      { localCropAspectRatio: '1:1' },
      { localCropAspectRatio: '4:3' },
      { localCropAspectRatio: '9:16' },
      { localCropAspectRatio: '16:9', size: '2048x1024' },
      { localCropAspectRatio: '16:9', aspectRatio: '16:9' },
      { localCropAspectRatio: '16:9', referenceMediaId: 'fixture-reference' },
      { localCropAspectRatio: null }
    ]) {
      const asset = await ipc(IPC.gateway.imageGenerate, { ...props, ...bad }, 'crop-invalid-001')
      expect(asset.ok).toBe(false)
    }
    expect(wire).not.toHaveBeenCalled()
    const generic = await ipc(IPC.gateway.saveProvider, {
      id: 'generic-crop-guard', name: 'Generic fixture', specId: 'relay',
      baseURL: 'https://example.invalid/v1', apiKey: key,
      models: [{ id: 'gpt-image-2.5', modality: 'image' }]
    })
    expect(generic.ok, JSON.stringify(generic.error)).toBe(true)
    const other = await ipc(IPC.gateway.imageGenerate, {
      ...props, providerId: generic.data.id, localCropAspectRatio: '16:9'
    }, 'crop-generic-001')
    expect(other.ok).toBe(false)
    expect(other.error.message).toContain('本地画幅裁剪仅支持')
    expect(wire).not.toHaveBeenCalled()
    png = createCanvas(1448, 1086).toBuffer('image/png')
    const native = await ipc(IPC.gateway.imageGenerate, props, 'crop-native-001')
    expect(native.ok, JSON.stringify(native.error)).toBe(true)
    expect(await readFile(join(dir, native.data.path))).toEqual(png)
    expect(wire).toHaveBeenCalledTimes(1)
  })
  it('direct model catalog securely stores manual keys, rejects custom headers / wrong models / nonimage ops, preserves rename and fails closed',async()=>{
    const cn={id:'direct',name:'direct',protocol:'openai-compatible' as const,baseUrl:RELAY_IMAGE_BASE,apiKey:key}
    const saved=await host.saveConnection(cn)
    expect(JSON.stringify(saved)).not.toContain(key)
    await expect(host.saveConnection({...cn,headers:{Authorization:'override'}})).rejects.toThrow('不支持自定义头')
    await expect(host.saveConnection({...cn,protocol:'minimax'})).rejects.toThrow('固定')
    const model={id:'direct-image',connectionId:cn.id,name:'gpt-image-2.6',modelId:body.model,capabilities:[relayImageCapability()]}
    expect(()=>host.saveModel({...model,modelId:'not-listed'})).toThrow()
    expect(()=>host.saveModel({...model,capabilities:[{...relayImageCapability(),operation:'text.generate'}]})).toThrow()
    host.saveModel(model)
    await host.saveConnection({...cn,name:'renamed',apiKey:undefined})
    expect(await host.readSecretForRequest(cn.id,RELAY_IMAGE_BASE+'/images/generations')).toBe(key)
    state.canEncrypt=false
    await expect(host.saveConnection({...cn,apiKey:'new-fixture-key'})).rejects.toThrow('SECRET_ENCRYPTION_UNAVAILABLE')
    state.canEncrypt=true
    expect(await host.readSecretForRequest(cn.id,RELAY_IMAGE_BASE)).toBe(key)
    expect(wire).not.toHaveBeenCalled()
  })
  it('legacy malformed model is rejected before save; environment compatibility does not persist its credential',async()=>{
    vi.stubEnv('OPENAI_API_KEY',envKey);vi.stubEnv('OPENAI_BASE_URL',RELAY_IMAGE_BASE)
    const input={id:'env-fixture',name:'relay',specId:'relay' as const,baseURL:RELAY_IMAGE_BASE,models:[{id:body.model,modality:'image' as const}]}
    await expect(saveProvider({...input,models:[{id:body.model,modality:'text'}]})).rejects.toThrow('请选择图片模态')
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM providers').get()).toEqual({n:0})
    await saveProvider(input)
    await bootstrapLegacyProvidersToCatalog(host)
    expect(await host.readSecretForRequest('legacy-env-fixture',RELAY_IMAGE_BASE)).toBe(envKey)
    expect(getDb().prepare('SELECT secret_ref FROM model_connections WHERE id=?').get('legacy-env-fixture')).toEqual({secret_ref:null})
    expect(getDb().prepare('SELECT api_key_ref FROM providers WHERE id=?').get(input.id)).toEqual({api_key_ref:null})
    expect(getDb().serialize().includes(Buffer.from(envKey))).toBe(false)
    expect(wire).not.toHaveBeenCalled()
  })
})
