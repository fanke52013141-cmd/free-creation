import { createCanvas, loadImage } from '@napi-rs/canvas'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { RELAY_IMAGE_BASE, RELAY_IMAGE_MODELS } from '../src/shared/relay-image'
import { imageCapabilitiesForProvider, imageGenerationIssues, normalizeImageGenerationConfig } from '../src/shared/image-capabilities'
import { imageGenExecutor } from '../src/shared/engine/executors/imageGen'
import { generateImageToAsset, setImageNetworkFetch } from '../src/main/gateway/image'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import type { ProviderConfig } from '../src/shared/types'

// Real shared executor + native image decoder + production gateway. Only the
// final supplier transport and asset persistence are replaced. No live vendor
// network, customer credentials, or fabricated vendor capabilities.
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('electron', () => ({
  app: { isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false }
}))
const { lookup, save, read } = vi.hoisted(() => ({ lookup: vi.fn(), save: vi.fn(), read: vi.fn() }))
vi.mock('../src/main/gateway/providers.repo', () => ({ getProvider: lookup }))
vi.mock('../src/main/store/media.repo', () => ({ saveBufferAsset: save, readMediaBuffer: read }))

const prompt = 'An asymmetric geometric QA chart on a solid background'
const provider: ProviderConfig = {
  id: 'relay-aspect-qa',
  name: 'QA exact relay',
  specId: 'image-relay-999',
  baseURL: RELAY_IMAGE_BASE,
  apiKey: 'synthetic-fixture-no-real-credential',
  models: [],
  createdAt: 0
}

const rows = [
  { ratio: '1:1', size: '1024x1024', source: [1254, 1254], out: [1254, 1254] },
  { ratio: '4:3', size: '1536x1024', source: [1448, 1086], out: [1448, 1086] },
  { ratio: '16:9', size: '1536x1024', source: [1448, 1086], out: [1440, 810], crop: '16:9' },
  { ratio: '9:16', size: '1024x1024', source: [1254, 1254], out: [702, 1248], crop: '9:16' },
  { ratio: '3:4', size: '1024x1024', source: [1254, 1254], out: [939, 1252], crop: '3:4' },
  { ratio: '21:9', size: '1536x1024', source: [1448, 1086], out: [1442, 618], crop: '21:9' }
] as const
type Chart = { png: Buffer; pixels: Uint8ClampedArray; width: number; height: number }
const charts = new Map<string, Chart>()
function chart(w: number, h: number): Chart {
  const canvas = createCanvas(w, h)
  const ctx = canvas.getContext('2d')
  const pixels = ctx.createImageData(w, h)
  // Asymmetric, coordinate-bearing source pixels detect stretch, resize, flip,
  // wrong anchor, accidental crop, and a substituted thumbnail. Alpha is opaque
  // so image-decoder premultiplied-alpha differences cannot obscure equality.
  for (let y=0;y<h;y++) for (let x=0;x<w;x++) {
    const k = (y*w+x)*4
    pixels.data[k]=x%251
    pixels.data[k+1]=y%253
    pixels.data[k+2]=(x+y*3)%249
    pixels.data[k+3]=255
  }
  ctx.putImageData(pixels, 0, 0)
  return { png: canvas.toBuffer('image/png'), pixels:pixels.data, width:w, height:h }
}
beforeAll(() => {
  for(const row of rows) if(!charts.has(row.size))
    charts.set(row.size, chart(row.source[0],row.source[1]))
})
afterEach(() => {
  setImageNetworkFetch(undefined)
  setGatewayEventSink(null)
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function card(model: string, config: Record<string, unknown>, baseURL = RELAY_IMAGE_BASE, inputs = new Map()) {
  const imageGenerate = vi.fn(async (input: Parameters<typeof generateImageToAsset>[0]) => ({
    ok: true as const,
    data: await generateImageToAsset(input)
  }))
  const ctx = {
    projectId: 'aspect-qa', node: { id: 'image-node', type: 'image-gen' }, runId: 'ratio-test',
    shape: { props: { text: prompt, config: JSON.stringify({ modelKey: provider.id+'::'+model, ...config }) }, meta: {} },
    providers: [{ id: provider.id, name: provider.name, specId: 'relay',
      baseURL, hasApiKey: true, createdAt: 0, models: [{ id: model, modality: 'image' }] }],
    inputs, signal: { cancelled: false }, updateResult: vi.fn(), emitArtifact: vi.fn(),
    gateway: { imageGenerate }
  }
  return { imageGenerate, ctx, run: () => imageGenExecutor(ctx as unknown as Parameters<typeof imageGenExecutor>[0]) }
}
function fixture(source: Chart) {
  lookup.mockResolvedValue(provider)
  save.mockResolvedValue({ id: 'ratio-result', path: 'media/ratio.png', mime: 'image/png' })
  const noRemote = vi.fn(() => { throw new Error('unexpected real transport') })
  vi.stubGlobal('fetch', noRemote)
  const wire = vi.fn(async (_url: unknown, _init?: RequestInit) =>
    Response.json({ data: [{ b64_json: source.png.toString('base64') }], usage: { output_tokens: 1650 } }))
  setImageNetworkFetch(wire)
  return { wire, noRemote }
}

function sourceCrop(source: Chart, w: number, h: number): Buffer {
  const x = Math.floor((source.width-w)/2), y = Math.floor((source.height-h)/2)
  const sourceBytes = Buffer.from(source.pixels.buffer, source.pixels.byteOffset, source.pixels.byteLength)
  const out = Buffer.alloc(w*h*4)
  for(let row=0;row<h;row++){
    const start=((y+row)*source.width+x)*4
    sourceBytes.copy(out,row*w*4,start,start+w*4)
  }
  return out
}

describe('exact relay six retained aspect ratios', () => {
  it('offers precisely the six common aspect ratios on every supported model',()=>{
    for(const model of RELAY_IMAGE_MODELS){
      const caps=imageCapabilitiesForProvider({specId:'relay',baseURL:RELAY_IMAGE_BASE},model)
      expect([...caps.ratios].sort()).toEqual(rows.map(row=>row.ratio).sort())
      expect(caps.supportsReferenceImages).toBe(false)
      expect(caps.forwardsAspectRatio).toBe(false)
    }
  })

  it.each(RELAY_IMAGE_MODELS.flatMap(model=>rows.map(row=>({...row,model}))))(
    '$model $ratio: single native upstream PNG, exact centered output, no crop field on network',
    async row=>{
      const source=charts.get(row.size)!
      const {wire,noRemote}=fixture(source)
      const config={aspectRatio:row.ratio,size:row.size,...('crop' in row?{localCropAspectRatio:row.crop}:{})}
      const {run,imageGenerate,ctx}=card(row.model,config)
      expect(await run()).toEqual({status:'done'})
      expect(imageGenerate).toHaveBeenCalledTimes(1)
      expect(imageGenerate.mock.calls[0][0]).not.toHaveProperty('aspectRatio')
      if('crop' in row)expect(imageGenerate.mock.calls[0][0]).toHaveProperty('localCropAspectRatio',row.crop)
      else expect(imageGenerate.mock.calls[0][0]).not.toHaveProperty('localCropAspectRatio')
      expect(wire).toHaveBeenCalledTimes(1)
      const [url,init]=wire.mock.calls[0]
      expect(url).toEqual(RELAY_IMAGE_BASE+'/images/generations')
      expect(JSON.parse(String(init?.body))).toEqual({model:row.model,prompt,n:1,size:row.size})
      expect(noRemote).not.toHaveBeenCalled()
      expect(save).toHaveBeenCalledTimes(1)
      expect(ctx.emitArtifact).toHaveBeenCalledTimes(1)
      const bytes=save.mock.calls[0][1] as Buffer
      expect(save.mock.calls[0][0]).toBe('aspect-qa')
      expect(save.mock.calls[0][2]).toBe('.png')
      if(!('crop' in row)){
        expect(bytes.equals(source.png)).toBe(true)
      }else{
        const [w,h]=row.out
        const bitmap=await loadImage(bytes)
        expect([bitmap.width,bitmap.height]).toEqual([w,h])
        const [a,b]=row.ratio.split(':').map(Number)
        expect(w*b).toBe(h*a)
        const canvas=createCanvas(w,h), ctx=canvas.getContext('2d')
        ctx.drawImage(bitmap,0,0)
        const pixels=ctx.getImageData(0,0,w,h).data
        expect(Buffer.from(pixels).equals(sourceCrop(source,w,h))).toBe(true)
      }
    }
  )


  // The upstream's historical pixel sizes were observations, not a contract.
  // Exercise independently sized true PNGs, including both formerly 'native'
  // ratios with a mismatch, without a second submission or resizing.
  it.each([
    {ratio:'1:1',size:'1024x1024',source:[1024,768],out:[768,768]},
    {ratio:'4:3',size:'1536x1024',source:[1536,1024],out:[1364,1023]},
    {ratio:'16:9',size:'1536x1024',source:[1536,1024],out:[1536,864],crop:'16:9'},
    {ratio:'16:9',size:'1536x1024',source:[1600,1200],out:[1600,900],crop:'16:9'},
    {ratio:'21:9',size:'1536x1024',source:[1536,1024],out:[1533,657],crop:'21:9'},
    {ratio:'21:9',size:'1536x1024',source:[1600,1200],out:[1596,684],crop:'21:9'},
    {ratio:'9:16',size:'1024x1024',source:[1024,1024],out:[576,1024],crop:'9:16'},
    {ratio:'3:4',size:'1024x1024',source:[1080,1440],out:[1080,1440],crop:'3:4'},
    {ratio:'1:1',size:'1024x1024',source:[1024,1024],out:[1024,1024]},
    {ratio:'4:3',size:'1536x1024',source:[1600,1200],out:[1600,1200]}
  ])('2.6 $ratio from variable upstream $source produces $out using one request', async row=>{
    const source=chart(row.source[0],row.source[1])
    const {wire,noRemote}=fixture(source)
    const config={aspectRatio:row.ratio,size:row.size,...(row.crop?{localCropAspectRatio:row.crop}:{})}
    const {run,imageGenerate,ctx}=card('gpt-image-2.6',config)
    expect(await run()).toEqual({status:'done'})
    expect(imageGenerate).toHaveBeenCalledTimes(1)
    expect(wire).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(wire.mock.calls[0][1]?.body))).toEqual({
      model:'gpt-image-2.6',prompt,n:1,size:row.size
    })
    expect(noRemote).not.toHaveBeenCalled()
    expect(save).toHaveBeenCalledTimes(1)
    expect(ctx.emitArtifact).toHaveBeenCalledTimes(1)
    const bytes=save.mock.calls[0][1] as Buffer
    const bitmap=await loadImage(bytes)
    const [w,h]=row.out
    expect([bitmap.width,bitmap.height]).toEqual([w,h])
    if(w===source.width&&h===source.height) expect(bytes.equals(source.png)).toBe(true)
    else {
      const canvas=createCanvas(w,h), ctx=canvas.getContext('2d')
      ctx.drawImage(bitmap,0,0)
      expect(Buffer.from(ctx.getImageData(0,0,w,h).data).equals(sourceCrop(source,w,h))).toBe(true)
    }
  })

  it.each([
    [{},'1024x1024','1:1'],[{aspectRatio:'auto',size:'1024x1024'},'1024x1024','1:1'],
    [{aspectRatio:'auto',size:'1536x1024'},'1536x1024','4:3'],
    [{size:'1536x1024'},'1536x1024','4:3'],[{aspectRatio:'4:3',size:'auto'},'1536x1024','4:3']
  ] as const)('legacy native/automatic config %j remains the original billing source', async (config,size,ratio)=>{
    const caps=imageCapabilitiesForProvider({specId:'relay',baseURL:RELAY_IMAGE_BASE},'gpt-image-2.5')
    expect(imageGenerationIssues(caps,config,{referenceImageCount:0})).toEqual([])
    expect(normalizeImageGenerationConfig(config,caps)).toMatchObject({aspectRatio:ratio,size})
    const source=charts.get(size)!
    const {wire}=fixture(source)
    const {run,imageGenerate}=card('gpt-image-2.5',config)
    expect(await run()).toEqual({status:'done'})
    expect(imageGenerate.mock.calls[0][0]).not.toHaveProperty('localCropAspectRatio')
    expect(wire).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(wire.mock.calls[0][1]?.body)).size).toBe(size)
    expect((save.mock.calls[0][1] as Buffer).equals(source.png)).toBe(true)
  })

  it.each([
    {aspectRatio:'16:9',size:'auto'},
    {aspectRatio:'9:16',size:'auto'},
    {aspectRatio:'3:4',size:'auto'},
    {aspectRatio:'21:9',size:'auto'},
    {aspectRatio:'16:9',size:'1536x1024'}, // no explicit crop intent
    {aspectRatio:'16:9',size:'1024x1024',localCropAspectRatio:'16:9'}, // wrong source
    {aspectRatio:'16:9',size:'1536x1024',localCropAspectRatio:'21:9'}, // wrong target
    {aspectRatio:'4:3',size:'1536x1024',localCropAspectRatio:'21:9'},
    {aspectRatio:'1:1',size:'2048x2048'},
    {aspectRatio:'16:9',size:'1536x1024',localCropAspectRatio:'16:9',requireReference:true}
  ])('reject unconfirmed or incompatible persisted crop config %j before charge',async config=>{
    const {wire,noRemote}=fixture(charts.get('1024x1024')!)
    const {run,ctx,imageGenerate}=card('gpt-image-2.5',config)
    expect(await run()).toMatchObject({status:'failed'})
    expect(imageGenerate).not.toHaveBeenCalled()
    expect(wire).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(ctx.emitArtifact).not.toHaveBeenCalled()
    expect(noRemote).not.toHaveBeenCalled()
  })

  it('never treats reference-dependent crop as valid text-to-image',async()=>{
    const {wire}=fixture(charts.get('1536x1024')!)
    const inputs=new Map([['in-images',[{value:{kind:'image',mediaId:'ref1',mediaPath:'media/ref.png',mime:'image/png'}}]]])
    const {run,imageGenerate,ctx}=card('gpt-image-2.5',{aspectRatio:'16:9',size:'1536x1024',localCropAspectRatio:'16:9'},RELAY_IMAGE_BASE,inputs)
    expect(await run()).toMatchObject({status:'failed'})
    expect(imageGenerate).not.toHaveBeenCalled()
    expect(wire).not.toHaveBeenCalled()
    expect(ctx.emitArtifact).not.toHaveBeenCalled()
  })

  it('ordinary compatible provider retains true ratio forwarding and does not inherit exact crop policy',async()=>{
    const {wire,noRemote}=fixture(charts.get('1024x1024')!)
    const origin='https://unrelated.example.invalid/v1'
    const {run,imageGenerate}=card('gpt-image-2.5',{aspectRatio:'16:9',size:'auto'},origin)
    imageGenerate.mockResolvedValue({ok:true,data:{id:'generic',path:'media/generic.png',mime:'image/png'} as Awaited<ReturnType<typeof generateImageToAsset>>})
    expect(await run()).toEqual({status:'done'})
    expect(imageGenerate.mock.calls[0][0]).toHaveProperty('aspectRatio','16:9')
    expect(imageGenerate.mock.calls[0][0]).not.toHaveProperty('localCropAspectRatio')
    const stale=card('gpt-image-2.5',{aspectRatio:'16:9',size:'1536x1024',localCropAspectRatio:'16:9'},origin)
    expect(await stale.run()).toMatchObject({status:'failed'})
    expect(stale.imageGenerate).not.toHaveBeenCalled()
    expect(wire).not.toHaveBeenCalled()
    expect(noRemote).not.toHaveBeenCalled()
  })
})
