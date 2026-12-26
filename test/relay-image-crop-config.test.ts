import { describe, expect, it } from 'vitest'
import {
  imageCapabilitiesForProvider,
  imageGenerationAspectSelection,
  imageGenerationIssues,
  normalizeImageGenerationConfig,
  normalizeSelectedImageGenerationConfig
} from '@shared/image-capabilities'
import {
  RELAY_IMAGE_BASE, RELAY_IMAGE_CROP_SIZES, RELAY_IMAGE_MODELS,
  isRelayImageCropAspectRatio
} from '@shared/relay-image'

const exactProvider = { specId: 'relay' as const, baseURL: RELAY_IMAGE_BASE }
const caps = imageCapabilitiesForProvider(exactProvider, 'gpt-image-2.5')
const generic = imageCapabilitiesForProvider({ ...exactProvider, baseURL: 'https://example.invalid/v1' }, 'gpt-image-2.5')
const context = { referenceImageCount: 0 }
const native = { '1:1': '1024x1024', '4:3': '1536x1024' } as const

describe('文生图中转站：基础请求尺寸与六种本地适配画幅', () => {
  it.each(RELAY_IMAGE_MODELS)('模型 %s 提供 6 种画幅，仅请求已验证的 2 个尺寸', model => {
    const actual = imageCapabilitiesForProvider(exactProvider, model)
    expect(actual.ratios).toEqual(['1:1', '4:3', '16:9', '9:16', '3:4', '21:9'])
    expect(new Set(actual.sizeOptions.map(s => s.value))).toEqual(new Set(['1024x1024', '1536x1024']))
    expect(Object.fromEntries(actual.sizeOptions.map(s => [s.ratio, s.label]))).toEqual({
      '1:1': '1:1（必要时裁剪）', '4:3': '4:3（必要时裁剪）',
      '16:9': '16:9（生成后裁剪）', '9:16': '9:16（生成后裁剪）',
      '3:4': '3:4（生成后裁剪）', '21:9': '21:9（生成后裁剪）'
    })
    expect(actual.forwardsAspectRatio).toBe(false)
    expect(actual.maxReferenceImages).toBe(0)
  })
  it('空配置仍选择方图；两个基础请求尺寸的存量记录无需显式扩展画幅裁剪标记', () => {
    for (const input of [{}, { aspectRatio: 'auto' as const, size: 'auto' }]) {
      const result = normalizeImageGenerationConfig(input, caps)
      expect(result).toMatchObject({ aspectRatio: '1:1', size: '1024x1024' })
      expect(result).not.toHaveProperty('localCropAspectRatio')
      expect(imageGenerationIssues(caps, input, context)).toEqual([])
    }
    for (const [aspectRatio, size] of Object.entries(native)) {
      const result = normalizeImageGenerationConfig({ aspectRatio: 'auto', size }, caps)
      expect(result).toMatchObject({ aspectRatio, size })
      expect(result).not.toHaveProperty('localCropAspectRatio')
      expect(imageGenerationIssues(caps, { aspectRatio: 'auto', size }, context)).toEqual([])
    }
  })
  it.each(Object.entries(RELAY_IMAGE_CROP_SIZES))('明确选 %s → %s 持久化目标，重读不改画幅', (ratio, size) => {
    if (!isRelayImageCropAspectRatio(ratio)) throw Error('unknown crop')
    const selected = imageGenerationAspectSelection(caps, ratio)
    expect(selected).toEqual({ aspectRatio: ratio, size, localCropAspectRatio: ratio })
    const write = normalizeImageGenerationConfig({ ...selected, count: 2, modelKey: 'p::gpt-image-2.5' }, caps)
    expect(write).toMatchObject({ aspectRatio: ratio, size, localCropAspectRatio: ratio, count: 2 })
    const reopened = JSON.parse(JSON.stringify(write))
    expect(imageGenerationIssues(caps, reopened, context)).toEqual([])
    expect(normalizeImageGenerationConfig(reopened, caps)).toEqual(write)
    // A different model's normalization does not borrow this local crop marker.
    const changed = normalizeImageGenerationConfig(write, generic)
    expect(changed).not.toHaveProperty('localCropAspectRatio')
    expect(imageGenerationIssues(generic, write, context)).toMatchObject([expect.stringContaining('本地裁剪')])
    // An explicitly selected native ratio clears the crop choice.
    const nativeChoice = normalizeImageGenerationConfig({ ...write, ...imageGenerationAspectSelection(caps, '1:1') }, caps)
    expect(nativeChoice).toMatchObject({ aspectRatio: '1:1', size: '1024x1024' })
    expect(nativeChoice).not.toHaveProperty('localCropAspectRatio')
  })
  it.each([
    { aspectRatio: '16:9', size: 'auto' },
    { aspectRatio: '16:9', size: '1536x1024' },
    { aspectRatio: '9:16', size: '1024x1024' },
    { aspectRatio: '3:4', size: '1024x1024' },
    { aspectRatio: '21:9', size: '1536x1024' },
    { size: '16:9' },
    { aspectRatio: '16:9', size: '1024x1024', localCropAspectRatio: '16:9' },
    { aspectRatio: '16:9', size: '1536x1024', localCropAspectRatio: '21:9' },
    { aspectRatio: '4:3', size: '1536x1024', localCropAspectRatio: '16:9' },
    { aspectRatio: '1:1', size: '1024x1024', localCropAspectRatio: null },
    { aspectRatio: '1:1', size: '1536x1024' },
    { aspectRatio: '3:2', size: '1536x1024' }
  ])('过去或外部导入的不明确配置不应擅自裁剪/计费：%j', raw => {
    expect(imageGenerationIssues(caps, raw, context)).not.toEqual([])
  })
  it('唯一默认可见模型：加载不写身份，首次明确改变画幅固定当前实际模型', () => {
    const raw = {}
    const viewed = normalizeImageGenerationConfig(raw, caps)
    expect(raw).toEqual({})
    expect(viewed.modelKey).toBe('')
    expect(viewed).not.toHaveProperty('providerKey')
    const actualModel = { modelKey: 'actual-connection::gpt-image-2.5', providerKey: 'actual-connection' }
    for (const ratio of ['4:3', '16:9', '1:1'] as const) {
      const choice = imageGenerationAspectSelection(caps, ratio)
      // The ratio control, not the model dropdown, initiates this edit.
      const saved = normalizeSelectedImageGenerationConfig({ ...viewed, ...choice }, caps, actualModel)
      expect(saved).toMatchObject({ ...actualModel, aspectRatio: ratio, size: choice.size })
      expect(saved.localCropAspectRatio).toBe(choice.localCropAspectRatio)
      const persisted = JSON.parse(JSON.stringify(saved))
      expect(imageGenerationIssues(caps, persisted, context)).toEqual([])
      expect(normalizeImageGenerationConfig(persisted, caps)).toEqual(saved)
    }
  })
  it('明确改变数量也绑定可见模型，且当前解析身份优于旧或空配置', () => {
    const expected = { modelKey: 'active::gpt-image-2.5', providerKey: 'active' }
    const saved = normalizeSelectedImageGenerationConfig({
      ...normalizeImageGenerationConfig({}, caps),
      modelKey: 'stale::other', providerKey: 'stale', count: 2
    }, caps, expected)
    expect(saved).toMatchObject({ ...expected, aspectRatio: '1:1', size: '1024x1024', count: 2 })
    expect(saved).not.toHaveProperty('localCropAspectRatio')
  })
  it('普通 OpenAI 兼容中转站保持此前原生参数逻辑，不使用本地裁剪', () => {
    expect(generic.forwardsAspectRatio).toBe(true)
    const choice = imageGenerationAspectSelection(generic, '16:9')
    expect(choice).toEqual({ aspectRatio: '16:9', size: 'auto', localCropAspectRatio: undefined })
    expect(imageGenerationIssues(generic, choice, context)).toEqual([])
  })
  it('显式裁剪不得绕过参考图、独立尺寸档或输出格式限制', () => {
    const choice = imageGenerationAspectSelection(caps, '16:9')
    expect(imageGenerationIssues(caps, choice, { referenceImageCount: 1 })).not.toEqual([])
    expect(imageGenerationIssues(caps, { ...choice, requireReference: true }, { referenceImageCount: 0, prompt: 'a' })).not.toEqual([])
    expect(imageGenerationIssues(caps, { ...choice, resolution: '2k' }, context)).not.toEqual([])
    expect(imageGenerationIssues(caps, { ...choice, outputFormat: 'gif' }, context)).not.toEqual([])
  })
})
