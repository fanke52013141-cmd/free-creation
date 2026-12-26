import { expect, it } from 'vitest'
import { imageCapabilitiesForProvider, imageCapabilityIssues } from '@shared/image-capabilities'
import { isToapisImageRoute, TOAPIS_IMAGE_BASE, TOAPIS_GEMINI_FLASH_IMAGE as gemini, TOAPIS_GPT_IMAGE_VIP as vip } from '@shared/toapis-image'

it('binds generic image routing to the exact endpoint and model; no other account URL or protocol is promoted', () => {
  for (const id of [gemini, vip]) {
    for (const protocol of ['relay','openai-compatible','openai','custom'])
      expect(isToapisImageRoute(protocol,TOAPIS_IMAGE_BASE+'/',id)).toBe(true)
    for (const url of ['https://elsewhere.test/v1', 'https://api.toapis.cn.test/v1',
      'https://api.toapis.cn/v10', 'http://api.toapis.cn/v1','https://api.toapis.cn/v1?foo=bar'])
      expect(isToapisImageRoute('relay',url,id)).toBe(false)
    expect(isToapisImageRoute('openrouter',TOAPIS_IMAGE_BASE,id)).toBe(false)
    expect(isToapisImageRoute('relay',TOAPIS_IMAGE_BASE,id+'-other')).toBe(false)
  }
})
it('Gemini is one 1K tier, three references, no transparency or invented character cap; VIP keeps independent tiers',()=>{
  const provider={specId:'relay' as const,baseURL:TOAPIS_IMAGE_BASE}
  const caps=imageCapabilitiesForProvider(provider,gemini)
  expect(caps).toMatchObject({driver:'toapis-task',referenceMode:'upload-url',
    resolutions:['1k'],defaultResolution:'1k',supportsTransparentBackground:false,maxReferenceImages:3})
  expect(caps.maxPromptChars).toBeUndefined()
  expect(imageCapabilityIssues(caps,{referenceImageCount:4})).not.toEqual([])
  expect(imageCapabilityIssues(caps,{aspectRatio:'2:1'})).not.toEqual([])
  expect(imageCapabilityIssues(caps,{resolution:'2k'})).not.toEqual([])
  expect(imageCapabilityIssues(caps,{aspectRatio:'1:1',referenceImageCount:3,resolution:'1k'})).toEqual([])
  expect(imageCapabilitiesForProvider(provider,vip)).toMatchObject({
    driver:'toapis-task',defaultResolution:'1k',resolutions:['1k','2k','4k'], supportsTransparentBackground:true
  })
})
