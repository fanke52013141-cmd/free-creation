import { describe, expect, it, vi } from 'vitest'
import { assertToapisReference, buildToapisImageBody, fetchToapisResult, toapisDeliveredUrl } from '../src/main/gateway/toapis-image-spec'
const gem = 'gemini-2.5-flash-image-preview'
const vip = 'gpt-image-2-vip'
const out = 'https://files.toapis.com/generated/out.png'
const ref = 'https://files.toapis.cn/uploads/ref.png'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAAvSURBVFiF7c4xAQAwDIAwNv+eWxl9ggHypqbD/uUcAAAAAAAAAAAAAAAAAACgagEw4wI+0ujnJgAAAABJRU5ErkJggg==', 'base64')
const request = {modelId: gem, prompt:'glass bottle',size:'1:1'}
describe('ToAPIs model-specific wire contract', () => {
  it('sends only Gemini fields, 1K metadata, numeric 1', () => {
    expect(buildToapisImageBody(request)).toEqual({model:gem,prompt:'glass bottle',size:'1:1',n:1,metadata:{resolution:'1K'}})
    expect(buildToapisImageBody({...request,referenceUrls:[ref]})).toMatchObject({image_urls:[ref]})
  })
  it('pins GPT-VIP to low quality and defaults to 1k', () => {
    expect(buildToapisImageBody({...request,modelId:vip})).toEqual({model:vip,prompt:'glass bottle',size:'1:1',n:1,quality:'low',response_format:'url',resolution:'1k'})
    expect(buildToapisImageBody({...request,modelId:vip,resolution:'4k',referenceUrls:[ref]})).toMatchObject({quality:'low',resolution:'4k',reference_images:[ref]})
  })
  it.each([{resolution:'4k'},{referenceUrls:Array(4).fill(ref)},{size:'1536x1024'},{background:'transparent'}])('rejects unsupported Gemini %j', opt => {
    expect(()=>buildToapisImageBody({...request,...opt})).toThrow()
  })
  it('rejects oversized Gemini reference before upload',()=> {
    expect(()=>assertToapisReference(gem,{buf:Buffer.alloc(20*1024*1024+1),mime:'image/png'})).toThrow(/20 MB/)
    expect(()=>assertToapisReference(gem,{buf:Buffer.from([1]),mime:'text/plain'})).toThrow()
  })
  it('reads only completed delivery fields and excludes inputs', () => {
    const task = {input:{url:ref}, url:ref, result:{data:[{url:ref},{url:out}]}}
    expect(toapisDeliveredUrl(task,new Set([ref]))).toBe(out)
    expect(toapisDeliveredUrl({url:ref, result:{data:[{url:'data:image/png;base64,AA=='}]}})).toBeNull()
  })
  it('uses credential-free verified download on the documented CDN', async () => {
    const f = vi.fn(async()=>new Response(png,{headers:{'Content-Type':'image/png'}}))
    const img = await fetchToapisResult(out,'fake-credential',new AbortController().signal,f)
    expect(img.buf.equals(png)).toBe(true)
    expect(f).toHaveBeenCalledWith(out,expect.objectContaining({method:'GET',credentials:'omit',redirect:'error'}))
    expect(f.mock.calls[0]).not.toHaveProperty('1.headers.authorization')
    expect(JSON.stringify(f.mock.calls)).not.toContain('fake-credential')
  })
  it('rejects an echoed secret in an otherwise trusted file URL before any GET', async () => {
    const f=vi.fn()
    await expect(fetchToapisResult(out+'?tag=fake-credential','fake-credential',new AbortController().signal,f)).rejects.toThrow()
    expect(f).not.toHaveBeenCalled()
  })
  it('does not accept a status wrapper / html as a generated image',async ()=>{
    const f=vi.fn(async()=>new Response('<html/>',{headers:{'Content-Type':'text/html'}}))
    await expect(fetchToapisResult(out,'fake-credential',new AbortController().signal,f)).rejects.toThrow()
  })
})

it.each([
  ['truncated IDAT',()=>png.subarray(0,100)],
  ['intact chunks without IEND',()=>png.subarray(0,-12)],
  ['CRC mismatch',()=>{const b=Buffer.from(png);b[70]^=1;return b}],
  ['trailing bytes',()=>Buffer.concat([png,Buffer.from([0])])],
  ['IEND with missing IDAT',()=>Buffer.concat([png.subarray(0,62),png.subarray(-12)])],
] as const)('rejects %s from a CDN that labels the response PNG',async(_label,bytes)=>{
  const f=vi.fn(async()=>new Response(new Uint8Array(bytes()),{headers:{'Content-Type':'image/png'}}))
  await expect(fetchToapisResult(out,'fake-credential',new AbortController().signal,f)).rejects.toThrow(/不完整|损坏/)
  expect(f).toHaveBeenCalledTimes(1)
})
