import { createCanvas } from '@napi-rs/canvas'
import { expect, it, vi } from 'vitest'
import * as dl from '../src/main/gateway/relay-image-download'
import { requestRelayPng } from '../src/main/gateway/relay-image'
const image = createCanvas(1254, 1254).toBuffer('image/png')
const req = {
  model: 'gpt-image-2.6',
  prompt: 'one simple cup',
  size: '1024x1024',
  apiKey: 'fixture-only-provider-key'
}
it('decodes URL-only PNG through the dedicated downloader without repeating generation; prioritizes inline PNG', async () => {
  const dlSpy = vi.spyOn(dl, 'downloadRelayImage')
  try {
    const signedUrl = 'https://public-cdn.example.test/result?sig=fixture'
    const post = vi.fn(async () => Response.json({ data: [{ url: signedUrl }] }))
    dlSpy.mockResolvedValueOnce(image)
    await expect(requestRelayPng({ ...req, fetcher: post })).resolves.toEqual(image)
    expect(post).toHaveBeenCalledTimes(1)
    expect(dlSpy).toHaveBeenCalledTimes(1)
    dlSpy.mockResolvedValueOnce(createCanvas(16, 16).toBuffer('image/png'))
    await expect(requestRelayPng({ ...req, fetcher: post })).rejects.toThrow('尺寸')
    expect(post).toHaveBeenCalledTimes(2)
    await requestRelayPng({
      ...req,
      fetcher: async () =>
        Response.json({ data: [{ b64_json: image.toString('base64'), url: signedUrl }] })
    })
    await expect(
      requestRelayPng({
        ...req,
        fetcher: async () => Response.json({ data: [{ b64_json: 'badb64', url: signedUrl }] })
      })
    ).rejects.toThrow()
    expect(dlSpy).toHaveBeenCalledTimes(2)
    for (const empty of [null, '']) {
      dlSpy.mockResolvedValueOnce(image)
      await expect(
        requestRelayPng({
          ...req,
          fetcher: async () => Response.json({ data: [{ b64_json: empty, url: signedUrl }] })
        })
      ).resolves.toEqual(image)
    }
    expect(dlSpy).toHaveBeenCalledTimes(4)
  } finally {
    dlSpy.mockRestore()
  }
})

it.each([[1024,1024],[1536,1024],[1600,1200],[1080,1440]])(
  'accepts verified variable PNG %i×%i without resubmission', async (width,height)=>{
    const png=createCanvas(width,height).toBuffer('image/png')
    const post=vi.fn(async()=>Response.json({data:[{b64_json:png.toString('base64')}]}))
    await expect(requestRelayPng({...req,fetcher:post})).resolves.toEqual(png)
    expect(post).toHaveBeenCalledTimes(1)
  }
)

it.each([
  ['not PNG',Buffer.from('not an image'),'完整 PNG'],
  ['missing IEND',image.subarray(0,-12),'完整 PNG'],
  ['tiny placeholder',createCanvas(16,16).toBuffer('image/png'),'安全范围'],
  ['zero dimension',(()=>{const b=Buffer.from(image);b.writeUInt32BE(0,16);return b})(),'安全范围'],
  ['oversized edge',(()=>{const b=Buffer.from(image);b.writeUInt32BE(8193,16);return b})(),'安全范围'],
  ['oversized pixels',(()=>{const b=Buffer.from(image);b.writeUInt32BE(8192,16);b.writeUInt32BE(8192,20);return b})(),'安全范围'],
  ['invalid IHDR tag',(()=>{const b=Buffer.from(image);b.write('JUNK',12);return b})(),'完整 PNG']
] as const)('rejects %s responses without another POST',async (_name,buf,reason)=>{
  const post=vi.fn(async()=>Response.json({data:[{b64_json:buf.toString('base64')}]}))
  await expect(requestRelayPng({...req,fetcher:post})).rejects.toThrow(reason)
  expect(post).toHaveBeenCalledTimes(1)
})
