import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ModelRuntime } from '@free-creation/model-runtime'
import type { Capability, Connection, ModelOperation } from '@free-creation/model-contracts'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { HttpValidationAdapter } from '../src/main/model-host/http-validation-adapter'
import { getProvider, listVerifiedProviders } from '../src/main/gateway/providers.repo'
import { resolveFeatureOptionDetailed } from '../src/shared/engine/models'
import { buildSeedanceRequestBody, seedanceTasksUrl, buildMiniMaxH3RequestBody, minimaxApiUrl } from '../src/main/gateway/video'
import { buildVolcSpeechBody } from '../src/main/gateway/audio'
import { DEFAULT_SPEECH_CONFIG } from '../src/shared/speech'
import { isSeedanceGatewayProxy, normalizeVideoGenParams, videoCapabilitiesFor } from '../src/shared/video-capabilities'

const state=vi.hoisted(()=>({db:null as unknown as Database.Database}))
vi.mock('../src/main/store/db',()=>({getDb:()=>state.db}))
const fixtureSecret='fixture-not-a-real-secret'
const cap=(operation:ModelOperation):Capability=>({operation,acceptedAssetKinds:[],producedAssetKinds:[],controls:{},streaming:false,asynchronous:operation==='video.generate'})
const modelDefinitionId='definition', connectionId='c'
const wav=readFileSync(join(__dirname,'assets','speech-sample.wav'))
beforeEach(()=>{state.db=new Database(':memory:');migrateDatabase(state.db)})
afterEach(()=>{vi.unstubAllGlobals();state.db.close()})

async function setup(protocol:Connection['protocol'],baseUrl:string,modelId:string,operation:ModelOperation) {
  const host=new SqliteModelHost(state.db)
  await host.saveConnection({id:connectionId,name:'fixture',protocol,baseUrl})
  host.saveModel({id:modelDefinitionId,connectionId,modelId,name:modelId,capabilities:[cap(operation)]})
  const service=new ModelRuntime({ports:{configuration:host,validations:host,tasks:host,voices:host,artifacts:host,
    secrets:{readSecret:async()=>fixtureSecret,readSecretForRequest:async()=>fixtureSecret}}})
  service.register(new HttpValidationAdapter())
  return service
}
describe('Lite Media catalog validation reuses the actual production protocol',()=>{
  it.each(['https://ark.example.invalid/api/v3','https://proxy.example.invalid/gateway/ark/v3'])('Seedance %s accepts only production task receipts and projects correct provider',async baseURL=>{
    const modelId='doubao-seedance-2-6-261215'
    const service=await setup('seedance',baseURL,modelId,'video.generate')
    const mock=vi.fn().mockResolvedValueOnce(Response.json({id:'fixture-task',status:'queued'}))
    vi.stubGlobal('fetch',mock)
    const v=await service.validateModel(connectionId,modelDefinitionId,'video.generate')
    expect(v).toMatchObject({status:'verified',message:expect.stringContaining('未验证最终产物')})
    const p=await getProvider(connectionId)
    expect(p).toMatchObject({specId:'seedance',baseURL,models:[{id:modelId,modality:'video',operations:['video.generate']}]})
    const params=normalizeVideoGenParams(videoCapabilitiesFor('seedance',modelId,{gatewayProxy:isSeedanceGatewayProxy('seedance',baseURL),mode:'text'}),{generateAudio:false})
    const req=await buildSeedanceRequestBody(p!,{projectId:'fixture',nodeId:'fixture',providerId:connectionId,modelId,mode:'text',prompt:'A stationary plain blue screen.',params})
    expect(mock).toHaveBeenCalledTimes(1)
    expect(mock.mock.calls[0][0]).toBe(seedanceTasksUrl(p!))
    expect(mock.mock.calls[0][1]).toMatchObject({method:'POST',headers:{Authorization:'Bearer '+fixtureSecret},redirect:'error'})
    expect(JSON.parse(mock.mock.calls[0][1].body)).toEqual(req)
    const list=await listVerifiedProviders()
    const match=await resolveFeatureOptionDetailed({} as never,list,'video.generate','video.generate',connectionId+'::'+modelId)
    expect(match.option?.provider.specId).toBe('seedance')
    expect(match.option?.model.id).toBe(modelId)
  })
  it.each([{}, {task_id:'not-a-real-Ark-id'}, {id:'t',status:'failed'}])('rejects a non-Seedance task receipt',async response=>{
    const service=await setup('seedance','https://ark.example.invalid/api/v3','ep-fixture','video.generate')
    vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(Response.json(response)))
    expect((await service.validateModel(connectionId,modelDefinitionId,'video.generate')).status).toBe('failed')
    expect(await listVerifiedProviders()).toHaveLength(0)
  })
  it.each([['MiniMax-H3','https://minimax.example.invalid'],['MiniMax-H3-Max','https://minimax.example.invalid/api/v2/']])('MiniMax native validation %s reuses actual H3 request',async(modelId,baseURL)=>{
    const service=await setup('minimax',baseURL,modelId,'video.generate')
    const mock=vi.fn().mockResolvedValueOnce(Response.json({task_id:'fixture-task',status:'queued',base_resp:{status_code:0}}))
    vi.stubGlobal('fetch',mock)
    expect((await service.validateModel(connectionId,modelDefinitionId,'video.generate')).status).toBe('verified')
    const p=await getProvider(connectionId)
    expect(p?.specId).toBe('minimax')
    const params=normalizeVideoGenParams(videoCapabilitiesFor('minimax',modelId,{mode:'text'}),{generateAudio:false})
    const expected=await buildMiniMaxH3RequestBody({projectId:'fixture',nodeId:'fixture',providerId:connectionId,modelId,mode:'text',prompt:'A stationary plain blue screen.',params})
    expect(mock).toHaveBeenCalledTimes(1)
    expect(mock.mock.calls[0][0]).toBe(minimaxApiUrl(p!,'/v2/video_generation'))
    expect(mock.mock.calls[0][0]).not.toContain('/v2/v2')
    expect(JSON.parse(mock.mock.calls[0][1].body)).toEqual(expected)
  })
  it('does not guess Seedance from arbitrary model IDs on a generic protocol, nor permit text on Seedance',async()=>{
    for(const [protocol,operation] of [['openai-compatible','video.generate'],['seedance','text.generate']] as const) {
      const service=await setup(protocol,'https://proxy.example.invalid/v1','doubao-seedance-2-6-261215',operation)
      const mock=vi.fn();vi.stubGlobal('fetch',mock)
      expect((await service.validateModel(connectionId,modelDefinitionId,operation)).status).toBe('unsupported')
      expect(mock).not.toHaveBeenCalled()
    }
  })
  it('Volc 1.0 uses native auth, text_prompt and audio_config; validates actual returned WAV',async()=>{
    const modelId='seed-audio-1.0',base='https://tts.example.invalid'
    const service=await setup('volcengine',base,modelId,'speech.synthesize')
    const mock=vi.fn().mockResolvedValueOnce(Response.json({code:0,audio:wav.toString('base64')}))
    vi.stubGlobal('fetch',mock)
    expect((await service.validateModel(connectionId,modelDefinitionId,'speech.synthesize')).status).toBe('verified')
    expect(mock.mock.calls[0][0]).toBe(base+'/api/v3/tts/create')
    expect(mock.mock.calls[0][1].headers).toMatchObject({'X-Api-Key':fixtureSecret,'X-Api-Request-Id':expect.stringMatching(/^[a-f0-9-]{36}$/)})
    expect(JSON.parse(mock.mock.calls[0][1].body)).toEqual(buildVolcSpeechBody({modelId,text:'验证',voiceId:''},{...DEFAULT_SPEECH_CONFIG,backend:'volc',modelId,format:'wav'}))
    const match=await resolveFeatureOptionDetailed({} as never,await listVerifiedProviders(),'speech.synthesize','speech.synthesize',connectionId+'::'+modelId)
    expect(match.option?.provider.specId).toBe('volc-speech')
  })
  it.each([{task_id:'fake'},{code:0,audio:'bm90IGF1ZGlv'}, {code:100,audio:wav.toString('base64')},{code:0,audio:wav.subarray(0,44).toString('base64')}])('Volc 1.0 fails on missing/invalid/audio error receipt',async response=>{
    const service=await setup('volcengine','https://tts.example.invalid','seed-audio-1.0','speech.synthesize')
    vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(Response.json(response)))
    expect((await service.validateModel(connectionId,modelDefinitionId,'speech.synthesize')).status).toBe('failed')
    expect(await listVerifiedProviders()).toHaveLength(0)
  })
})
