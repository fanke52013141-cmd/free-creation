// 即梦（Dreamina）能力表与可用模型白名单测试。
//
// 两条不变量：
//   1. 分辨率必须可选，且默认停在最便宜档（成本由用户主动加档才增加）；
//   2. CLI 帮助之外的型号必须能力全空 + 执行期被拒，
//      不能因为老配置里还留着就"看起来能跑"。
import { describe, expect, it } from 'vitest'
import { PROVIDER_SPECS } from '@shared/types'
import {
  cheapestImageResolution,
  imageCapabilitiesFor,
  normalizeImageGenerationConfig
} from '@shared/image-capabilities'
import {
  normalizeVideoGenParams,
  videoCapabilitiesFor,
  videoCapabilityIssues,
  videoRatioIsDerivedByFrames
} from '@shared/video-capabilities'
import {
  DREAMINA_IMAGE_MODELS,
  DREAMINA_VIDEO_MODELS,
  dreaminaUnsupportedModelMessage,
  isDreaminaImageModel,
  isDreaminaModelSupported,
  isDreaminaVideoModel
} from '@shared/dreamina-models'

describe('即梦图片能力表', () => {
  it('5.0 只提供 2k/4k，并默认停在最便宜的 2k', () => {
    const caps = imageCapabilitiesFor('dreamina', '5.0')
    expect(caps.driver).toBe('dreamina-cli')
    expect(caps.referenceMode).toBe('local-path')
    expect(caps.resolutions).toEqual(['2k', '4k'])
    expect(caps.defaultResolution).toBe('2k')
    expect(caps.maxReferenceImages).toBe(10)
    expect(caps.ratios).not.toContain('auto')
    expect(caps.ratios).toHaveLength(8)
  })

  it('5.0Pro 多了 1.5k 档，并默认停在 1.5k', () => {
    const caps = imageCapabilitiesFor('dreamina', '5.0Pro')
    expect(caps.resolutions).toEqual(['1.5k', '2k', '4k'])
    expect(caps.defaultResolution).toBe('1.5k')
  })

  it('归一化会给即梦补上默认分辨率（CLI 该参数必填）', () => {
    expect(
      normalizeImageGenerationConfig({}, imageCapabilitiesFor('dreamina', '5.0')).resolution
    ).toBe('2k')
    expect(
      normalizeImageGenerationConfig({}, imageCapabilitiesFor('dreamina', '5.0Pro')).resolution
    ).toBe('1.5k')
  })

  it('不改变既有供应商行为：ToAPIS 未选分辨率时仍然不发送', () => {
    const config = normalizeImageGenerationConfig({}, imageCapabilitiesFor('toapis'))
    expect(config.resolution).toBeUndefined()
  })

  it('最便宜档按成本顺序取，不依赖数组书写顺序', () => {
    expect(cheapestImageResolution(['4k', '2k', '1k'])).toBe('1k')
    expect(cheapestImageResolution(['4k', '2k'])).toBe('2k')
    expect(cheapestImageResolution(['1.5k', '4k'])).toBe('1.5k')
  })

  it('3.0 / 3.1 只支持文生图；4.x 支持编辑且可选 2k 或 4k', () => {
    for (const model of ['3.0', '3.1']) {
      const caps = imageCapabilitiesFor('dreamina', model)
      expect(caps.resolutions).toEqual(['1k', '2k'])
      expect(caps.maxReferenceImages).toBe(0)
      expect(caps.supportsReferenceImages).toBe(false)
      expect(caps.defaultResolution).toBe('1k')
    }
    for (const model of ['4.0', '4.1', '4.5', '4.6', '4.7']) {
      const caps = imageCapabilitiesFor('dreamina', model)
      expect(caps.resolutions).toEqual(['2k', '4k'])
      expect(caps.maxReferenceImages).toBe(10)
      expect(caps.supportsReferenceImages).toBe(true)
      expect(caps.defaultResolution).toBe('2k')
    }
  })

  it('未知型号不暴露可提交能力', () => {
    for (const model of ['3.2', '4.2', '5.0ProPlus', 'image2.6']) {
      const caps = imageCapabilitiesFor('dreamina', model)
      expect(caps.resolutions).toEqual([])
      expect(caps.ratios).toEqual([])
      expect(caps.maxReferenceImages).toBe(0)
      expect(caps.defaultResolution).toBeUndefined()
    }
  })
})

describe('即梦视频能力表', () => {
  it('seedance2.5：480p 起、4–30 秒、允许纯音频参考', () => {
    const caps = videoCapabilitiesFor('dreamina', 'seedance2.5')
    expect(caps.resolutions).toEqual(['480p', '720p', '1080p'])
    expect(caps.defaultResolution).toBe('480p')
    expect(Math.min(...caps.durations)).toBe(4)
    expect(Math.max(...caps.durations)).toBe(30)
    expect(caps.defaultDuration).toBe(4)
    expect(caps.requiresVisualReference).toBe(false)
  })

  it('seedance2.0_vip 有 4k，但默认停在最便宜的 720p', () => {
    const caps = videoCapabilitiesFor('dreamina', 'seedance2.0_vip')
    expect(caps.resolutions).toEqual(['720p', '1080p', '4k'])
    expect(caps.defaultResolution).toBe('720p')
  })

  it('2.0fast_vip 与 2.0mini 只开放 720p，但四种模式都在', () => {
    for (const model of ['seedance2.0fast_vip', 'seedance2.0mini']) {
      const caps = videoCapabilitiesFor('dreamina', model)
      expect(caps.resolutions).toEqual(['720p'])
      expect(caps.defaultResolution).toBe('720p')
      expect(caps.modes).toEqual(['text', 'first-frame', 'first-last-frame', 'reference'])
    }
  })

  it('2.5 在首帧/首尾帧下不发送 ratio，其他型号仍然发送', () => {
    expect(videoRatioIsDerivedByFrames('dreamina', 'seedance2.5', true)).toBe(true)
    expect(videoRatioIsDerivedByFrames('dreamina', 'seedance2.0_vip', true)).toBe(false)
    expect(videoRatioIsDerivedByFrames('dreamina', 'seedance2.5', false)).toBe(false)
  })

  it('2.0 家族参考模式禁止纯音频，2.5 允许', () => {
    const audioOnly = {
      mode: 'reference' as const,
      imageCount: 0,
      referenceImageCount: 0,
      referenceVideoCount: 0,
      referenceAudioCount: 1
    }
    const caps20 = videoCapabilitiesFor('dreamina', 'seedance2.0_vip')
    const issues20 = videoCapabilityIssues(caps20, {
      ...audioOnly,
      params: normalizeVideoGenParams(caps20)
    })
    expect(issues20.join()).toContain('至少需要 1 张图片或 1 段视频')

    const caps25 = videoCapabilitiesFor('dreamina', 'seedance2.5')
    const issues25 = videoCapabilityIssues(caps25, {
      ...audioOnly,
      params: normalizeVideoGenParams(caps25)
    })
    expect(issues25.join()).not.toContain('至少需要 1 张图片或 1 段视频')
  })

  it('时长与清晰度默认值永远取最便宜的一档', () => {
    const caps = videoCapabilitiesFor('dreamina', 'seedance2.0_vip')
    const params = normalizeVideoGenParams(caps, {})
    expect(params.resolution).toBe('720p')
    expect(params.duration).toBe(4)
    expect(params.ratio).toBe('16:9')
  })

  it('首帧和双帧按真实 CLI 能力开放，不为 1.x 虚构多参考', () => {
    for (const model of ['seedance1.0fast', 'seedance1.5pro']) {
      const caps = videoCapabilitiesFor('dreamina', model)
      const fast = model === 'seedance1.0fast'
      expect(caps.modes).toEqual(fast ? ['first-frame'] : ['first-frame', 'first-last-frame'])
      expect(caps.resolutions).toEqual(['720p'])
      expect(caps.maxReferenceImages).toBe(0)
      expect(caps.maxReferenceVideos).toBe(0)
      expect(caps.maxReferenceAudios).toBe(0)
      expect(caps.defaultDuration).toBe(5)
      expect(Math.max(...caps.durations)).toBe(fast ? 10 : 12)
      expect(videoRatioIsDerivedByFrames('dreamina', model, true)).toBe(true)
    }
  })

  it('未知型号不可运行，不能回落到费用不同的默认模型', () => {
    for (const model of ['seedance2.5vip', 'seedance2.5abc', 'seedance1.0', 'Happywan']) {
      const caps = videoCapabilitiesFor('dreamina', model)
      expect(caps.modes).toEqual([])
      expect(caps.maxReferenceImages).toBe(0)
      expect(isDreaminaVideoModel(model)).toBe(false)
    }
  })
})

describe('CLI 目录与能力表同源', () => {
  it('严格区分型号、大小写变体与不受支持的型号', () => {
    expect(isDreaminaImageModel('5.0pro')).toBe(true)
    expect(isDreaminaVideoModel('Seedance2.0FAST_VIP')).toBe(true)
    for (const id of DREAMINA_IMAGE_MODELS) {
      expect(isDreaminaImageModel(id)).toBe(true)
      expect(isDreaminaVideoModel(id)).toBe(false)
    }
    for (const id of DREAMINA_VIDEO_MODELS) {
      expect(isDreaminaVideoModel(id)).toBe(true)
      expect(isDreaminaImageModel(id)).toBe(false)
    }
    for (const model of ['5.0-', '3.01', 'seedance2.0fast_bad', ''])
      expect(isDreaminaModelSupported(model)).toBe(false)
    const message = dreaminaUnsupportedModelMessage('unknown')
    expect(message).toContain('不支持')
    expect(message).toContain('seedance2.5')
    expect(message).toContain('5.0Pro')
  })

  it('新建即梦实例预置九款图片、八款视频，保留原有默认首项', () => {
    const suggestions = PROVIDER_SPECS.find((spec) => spec.id === 'dreamina')?.suggestions ?? []
    expect(DREAMINA_IMAGE_MODELS).toEqual([
      '5.0',
      '5.0Pro',
      '4.7',
      '4.6',
      '4.5',
      '4.1',
      '4.0',
      '3.1',
      '3.0'
    ])
    expect(DREAMINA_VIDEO_MODELS).toEqual([
      'seedance2.5',
      'seedance2.0_vip',
      'seedance2.0fast_vip',
      'seedance2.0mini',
      'seedance2.0',
      'seedance2.0fast',
      'seedance1.5pro',
      'seedance1.0fast'
    ])
    expect(suggestions).toEqual([...DREAMINA_IMAGE_MODELS, ...DREAMINA_VIDEO_MODELS])
  })
})
