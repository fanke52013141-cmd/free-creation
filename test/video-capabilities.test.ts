import { describe, expect, it } from 'vitest'
import {
  canonicalVideoModelId,
  cheapestResolution,
  isSeedanceGatewayProxy,
  normalizeVideoGenParams,
  resolveVideoMode,
  resolveVideoNodeMode,
  videoCapabilitiesFor,
  videoCapabilityIssues,
  videoInputHints,
  videoRatioIsDerivedByFrames
} from '@shared/video-capabilities'

describe('视频供应商能力描述', () => {
  it.each([
    ['happywan_prime', 2, 45],
    ['happywan', 2, 45],
    ['wan30_prime', 2, 30],
    ['wan30', 2, 30],
    ['hh11', 3, 15],
    ['seedance25', 4, 30],
    ['seedance25_flash', 4, 30]
  ] as const)('千问网页 %s 的时长刻度之间可逐秒选择', (modelId, min, max) => {
    const capabilities = videoCapabilitiesFor('qianwen-web', modelId)
    expect(capabilities.durations).toEqual(Array.from({ length: max - min + 1 }, (_, i) => min + i))
    expect(capabilities.durationTicks?.at(0)).toBe(min)
    expect(capabilities.durationTicks?.at(-1)).toBe(max)
    expect(normalizeVideoGenParams(capabilities, { duration: min + 1 }).duration).toBe(min + 1)
    expect(videoCapabilityIssues(capabilities, { mode: 'text', params: { duration: min + 1 } })).toEqual([])
    expect(videoCapabilityIssues(capabilities, { mode: 'text', params: { duration: max + 1 } })).not.toEqual([])
  })
  it('Vidu Q3/Q4 多参考开放 1–16 秒，默认最短；Q4 单首帧从 3 秒开始', () => {
    for (const model of ['3.2', '3.4']) {
      const caps = videoCapabilitiesFor('vidu', model)
      expect(caps.durations).toEqual(Array.from({ length: 16 }, (_, i) => i + 1))
      expect(normalizeVideoGenParams(caps, { duration: 1 }).duration).toBe(1)
    }
    const q4 = videoCapabilitiesFor('vidu', '3.4', { mode: 'first-frame' })
    expect(q4.durations).toEqual(Array.from({ length: 14 }, (_, i) => i + 3))
    expect(q4.defaultDuration).toBe(3)
  })

  it('统一模型标识并在模型切换后回退到已声明的安全配置', () => {
    expect(canonicalVideoModelId(' MiniMax_H3 ')).toBe('minimax-h3')
    const params = normalizeVideoGenParams(videoCapabilitiesFor('minimax', 'MiniMax_H3'), {
      ratio: '9:21',
      duration: 3,
      resolution: '1080p',
      generateAudio: true
    })
    expect(params).toEqual({ ratio: '16:9', duration: 4, resolution: '768P' })
  })

  it('默认时长与默认分辨率都取模型允许的最便宜一档', () => {
    const profiles: Array<[ReturnType<typeof videoCapabilitiesFor>, string]> = [
      [videoCapabilitiesFor('minimax', 'minimax-h3'), 'H3'],
      [videoCapabilitiesFor('minimax', 'minimax-h3-max'), 'H3-Max'],
      [videoCapabilitiesFor('seedance', 'seedance-2-0'), 'Seedance 2.0'],
      [videoCapabilitiesFor('seedance', 'seedance-2-0-fast'), 'Seedance 2.0-fast'],
      [videoCapabilitiesFor('seedance', 'seedance-2-0-mini'), 'Seedance 2.0-mini'],
      [videoCapabilitiesFor('seedance', 'seedance-2-5'), 'Seedance 2.5'],
      [videoCapabilitiesFor('openai', 'anything-else'), '兜底配置']
    ]
    for (const [caps, label] of profiles) {
      // 按秒计费：默认必须是该模型的最短时长，而不是数组里的某个中间值。
      expect(caps.defaultDuration, label).toBe(Math.min(...caps.durations))
      expect(caps.durations, label).toContain(caps.defaultDuration)
      expect(caps.ratios, label).toContain(caps.defaultRatio)
      expect(caps.resolutions, label).toContain(caps.defaultResolution)
      // 分辨率同样按档位计费：默认必须是最低档，且不能靠数组顺序猜。
      expect(caps.defaultResolution, label).toBe(cheapestResolution(caps.resolutions))
      expect(cheapestResolution([...caps.resolutions].reverse()), label).toBe(
        caps.defaultResolution
      )
    }
  })

  it('默认分辨率取最低档：Seedance 480p、H3-Max 480P，H3 没有更低档时停在 768P', () => {
    expect(videoCapabilitiesFor('seedance', 'seedance-2-0').defaultResolution).toBe('480p')
    expect(videoCapabilitiesFor('minimax', 'MiniMax-H3-Max').defaultResolution).toBe('480P')
    expect(videoCapabilitiesFor('minimax', 'MiniMax-H3').defaultResolution).toBe('768P')
    // 档位名各家写法不同：2K/4K 不能因为字面排在前面就被当成低档。
    expect(cheapestResolution(['2K', '768P'])).toBe('768P')
    expect(cheapestResolution(['4K', '1080p', '480P'])).toBe('480P')
    expect(cheapestResolution(['厂商新档', '720p'])).toBe('720p')
  })

  it('MiniMax H3 按协议暴露 4–15 秒、2K 和完整多模态参考能力', () => {
    const caps = videoCapabilitiesFor('minimax', 'minimax-h3')
    expect(caps.durations).toEqual(Array.from({ length: 12 }, (_, index) => index + 4))
    expect(caps.resolutions).toEqual(['768P', '2K'])
    expect(caps.supportsFirstLastFrames).toBe(true)
    expect(caps.maxReferenceImages).toBe(9)
    expect(caps.maxReferenceVideos).toBe(3)
    expect(caps.maxReferenceAudios).toBe(3)
    expect(caps.maxPromptChars).toBe(7000)
    expect(videoRatioIsDerivedByFrames('minimax', 'minimax-h3', true)).toBe(true)
    expect(videoRatioIsDerivedByFrames('minimax', 'minimax-h3', false)).toBe(false)
  })

  it('MiniMax H3-Max 只支持文生、首帧与首尾帧，且时长从 5 秒起', () => {
    const caps = videoCapabilitiesFor('minimax', 'minimax-h3-max')
    expect(caps.durations).toEqual(Array.from({ length: 11 }, (_, index) => index + 5))
    expect(caps.resolutions).toEqual(['480P', '768P'])
    expect(caps.modes).toEqual(['text', 'first-frame', 'first-last-frame'])
    expect(caps.maxReferenceImages).toBe(0)
    expect(caps.supportsReferenceVideo).toBe(false)
  })

  it('Seedance 2.0-fast 使用自适应默认比例并暴露多模态参考和同步音频', () => {
    const caps = videoCapabilitiesFor('seedance', 'seedance-2.0-fast')
    expect(caps.ratios[0]).toBe('adaptive')
    expect(caps.durations).toContain(15)
    expect(caps.resolutions).toEqual(['480p', '720p'])
    expect(caps.supportsReferenceImages).toBe(true)
    expect(caps.supportsReferenceVideo).toBe(true)
    expect(caps.supportsReferenceAudio).toBe(true)
    expect(caps.supportsGeneratedAudio).toBe(true)
  })

  it('提交前返回明确的模型参数和素材冲突', () => {
    const caps = videoCapabilitiesFor('minimax', 'minimax-h3')
    expect(
      videoCapabilityIssues(caps, {
        params: { ratio: '9:21', duration: 3, resolution: '1080p' },
        mode: 'reference',
        referenceImageCount: 10
      })
    ).toEqual([
      '当前模型不支持画幅 9:21',
      '当前模型不支持时长 3s',
      '当前模型不支持清晰度 1080p',
      '当前模型最多支持 9 张参考图'
    ])
  })

  it('已验证提示词上限在 UI、执行器和主进程校验中共享', () => {
    const caps = videoCapabilitiesFor('minimax', 'minimax-h3')
    expect(videoCapabilityIssues(caps, { prompt: 'a'.repeat(7001) })).toContain(
      '当前模型的提示词不能超过 7000 个字符'
    )
    expect(videoCapabilityIssues(caps, { prompt: 'a'.repeat(7000) })).not.toContain(
      '当前模型的提示词不能超过 7000 个字符'
    )
  })

  it('结构化声明参数能力：Seedance 与 H3 都不向接口声明未支持的种子参数', () => {
    expect(videoCapabilitiesFor('seedance', 'seedance-2.0').supportsSeed).toBe(false)
    expect(videoCapabilitiesFor('minimax', 'minimax-h3').supportsSeed).toBe(false)
    expect(videoCapabilitiesFor('openai', 'gpt-x').supportsSeed).toBe(false)
    expect(
      normalizeVideoGenParams(videoCapabilitiesFor('seedance', 'seedance-2.0'), { seed: 42 }).seed
    ).toBeUndefined()
    expect(
      normalizeVideoGenParams(videoCapabilitiesFor('minimax', 'minimax-h3'), { seed: 42 }).seed
    ).toBeUndefined()
    expect(
      videoCapabilityIssues(videoCapabilitiesFor('minimax', 'minimax-h3'), { params: { seed: 7 } })
    ).toContain('当前模型不支持种子参数')
  })

  it('兼容网关代理收窄能力：隐藏音频、水印与种子，基础参数保持不变', () => {
    const direct = videoCapabilitiesFor('seedance', 'seedance-2.0-fast')
    const proxy = videoCapabilitiesFor('seedance', 'seedance-2.0-fast', { gatewayProxy: true })
    expect(direct.supportsGeneratedAudio).toBe(true)
    expect(direct.supportsSeed).toBe(false)
    expect(proxy.supportsGeneratedAudio).toBe(false)
    expect(proxy.supportsSeed).toBe(false)
    expect(proxy.parameterTransport).toBe('gateway-compatibility')
    expect(direct.parameterTransport).toBe('structured')
    expect(proxy.ratios).toEqual(direct.ratios)
    expect(proxy.durations).toEqual(direct.durations)
    expect(proxy.resolutions).toEqual(direct.resolutions)
    // 网关代理不属于 minimax，能力不受上下文影响
    expect(
      videoCapabilitiesFor('minimax', 'minimax-h3', { gatewayProxy: true }).supportsFirstLastFrames
    ).toBe(true)
    const normalized = normalizeVideoGenParams(proxy, { seed: 42, generateAudio: true })
    expect(normalized.seed).toBeUndefined()
    expect(normalized.generateAudio).toBeUndefined()
  })

  it('isSeedanceGatewayProxy 识别 Ark 兼容网关地址', () => {
    expect(isSeedanceGatewayProxy('seedance', 'https://gw.example.com/gateway/ark/v3')).toBe(true)
    expect(isSeedanceGatewayProxy('seedance', 'https://ark.cn-beijing.volces.com/api/v3')).toBe(
      false
    )
    expect(isSeedanceGatewayProxy('minimax', 'https://gw.example.com/gateway/ark/')).toBe(false)
  })

  it('videoInputHints 按已选择模式生成提示，首尾帧与参考图不再混为同一种输入', () => {
    const h3 = videoCapabilitiesFor('minimax', 'minimax-h3')
    expect(videoInputHints(h3, {})).toEqual([])
    expect(videoInputHints(h3, { mode: 'first-frame', imageCount: 1 })).toEqual([
      '首帧模式：第 1 张图片作为首帧'
    ])
    expect(videoInputHints(h3, { mode: 'reference', imageCount: 2 })).toEqual(['已连接 2 张参考图'])
    const seedance = videoCapabilitiesFor('seedance', 'seedance-2.0')
    expect(videoInputHints(seedance, { mode: 'reference', imageCount: 3 })).toEqual([
      '已连接 3 张参考图'
    ])
    expect(videoInputHints(videoCapabilitiesFor('openai', 'gpt-x'), {})).toEqual([])
  })

  it('生成模式互斥：文生、首尾帧与多图参考不能隐式混用', () => {
    const h3 = videoCapabilitiesFor('minimax', 'minimax-h3')
    expect(videoCapabilityIssues(h3, { mode: 'text', imageCount: 1 })).toContain(
      '文生视频模式不能连接图片，请改用首帧、首尾帧或参考模式'
    )
    expect(
      videoCapabilityIssues(h3, {
        mode: 'first-frame',
        hasFirstFrame: true,
        imageCount: 1,
        referenceImageCount: 1
      })
    ).toContain('首尾帧模式与多模态参考不能混用')
    expect(
      videoCapabilityIssues(videoCapabilitiesFor('minimax', 'minimax-h3-max'), {
        mode: 'reference',
        referenceImageCount: 1
      })
    ).toContain('当前模型不支持此视频生成模式')
  })

  it('输入端口决定可选模式：连接图片后不再暴露文生视频，并优先多参模式', () => {
    const h3 = videoCapabilitiesFor('minimax', 'minimax-h3')
    expect(resolveVideoMode(h3, { imageCount: 1 })).toEqual({
      mode: 'reference',
      availableModes: ['reference', 'first-frame']
    })
    expect(resolveVideoMode(h3, { imageCount: 2, mode: 'first-frame' })).toEqual({
      mode: 'reference',
      availableModes: ['reference', 'first-last-frame']
    })

    const h3Max = videoCapabilitiesFor('minimax', 'minimax-h3-max')
    expect(resolveVideoMode(h3Max, { imageCount: 1 })).toEqual({
      mode: 'first-frame',
      availableModes: ['first-frame']
    })
    expect(resolveVideoMode(h3Max, { imageCount: 2 })).toEqual({
      mode: 'first-last-frame',
      availableModes: ['first-last-frame']
    })
  })

  it('含运动或音频参考时只允许模型明确支持的多参模式', () => {
    const h3 = videoCapabilitiesFor('minimax', 'minimax-h3')
    expect(resolveVideoMode(h3, { imageCount: 1, referenceAudioCount: 1 })).toEqual({
      mode: 'reference',
      availableModes: ['reference']
    })
    const h3Max = videoCapabilitiesFor('minimax', 'minimax-h3-max')
    expect(resolveVideoMode(h3Max, { referenceVideoCount: 1 })).toEqual({
      mode: undefined,
      availableModes: []
    })
  })

  it('Seedance 2.5 与 2.0 的时长、清晰度和参考上限各自独立', () => {
    const v25 = videoCapabilitiesFor('seedance', 'seedance-2.5')
    const v20 = videoCapabilitiesFor('seedance', 'seedance-2.0')
    expect(v25.durations.at(-1)).toBe(30)
    expect(v25.maxReferenceImages).toBe(30)
    expect(v25.maxReferenceVideos).toBe(10)
    expect(v20.resolutions).toContain('4k')
    expect(v20.durations.at(-1)).toBe(15)
  })
})

describe('CLI 两个视频能力组', () => {
  it('历史 text 的自动接图只保留给原先已支持此行为的非 CLI 节点', () => {
    const legacy = { mode: 'text' as const, imageCount: 1 }
    expect(resolveVideoNodeMode(videoCapabilitiesFor('minimax', 'MiniMax-H3'), legacy).mode).toBe(
      'reference'
    )
    expect(
      resolveVideoNodeMode(videoCapabilitiesFor('minimax', 'MiniMax-H3-Max'), legacy).mode
    ).toBe('first-frame')
    expect(
      resolveVideoNodeMode(videoCapabilitiesFor('seedance', 'seedance-2-5'), legacy).mode
    ).toBe('reference')
    expect(resolveVideoNodeMode(videoCapabilitiesFor('vidu', '3.2'), legacy).issue).toBeTruthy()
    expect(
      resolveVideoNodeMode(videoCapabilitiesFor('dreamina', 'seedance2.5'), legacy).issue
    ).toBeTruthy()
  })
  it('双帧与单首图是显式协议，断线不切换投递目标', () => {
    const caps = videoCapabilitiesFor('dreamina', 'seedance2.5')
    expect(resolveVideoNodeMode(caps, { mode: 'first-last-frame', imageCount: 1 })).toMatchObject({
      nodeMode: 'first-last-frame',
      availableNodeModes: ['reference', 'first-last-frame'],
      issue: expect.stringContaining('2 张图片')
    })
    expect(resolveVideoNodeMode(caps, { mode: 'first-frame', imageCount: 1 })).toMatchObject({
      nodeMode: 'first-last-frame',
      mode: 'first-frame'
    })
    expect(resolveVideoNodeMode(caps, { mode: 'first-frame', imageCount: 2 }).issue).toContain(
      '尾帧'
    )
    expect(
      resolveVideoNodeMode(caps, {
        mode: 'first-last-frame',
        imageCount: 2,
        referenceAudioCount: 1
      }).issue
    ).toContain('不能混用')
  })
  it('多参考零素材只能走明确允许的文生；未知模型不回退', () => {
    expect(
      resolveVideoNodeMode(videoCapabilitiesFor('vidu', '3.2'), { mode: 'reference' }).mode
    ).toBe('text')
    for (const id of ['3.4', 'happywan', 'unknown']) {
      const state = resolveVideoNodeMode(videoCapabilitiesFor('vidu', id), { mode: 'reference' })
      expect(state.issue).toBeTruthy()
      expect(state.mode).not.toBe('text')
    }
    expect(videoCapabilitiesFor('dreamina', 'seedance2.5-fake').modes).toEqual([])
  })
  it('按 Unicode 码点计数，拒绝错误档位、超总额和不支持的音频开关', () => {
    const happy = videoCapabilitiesFor('vidu', 'happywan')
    const raw = { mode: 'reference' as const, referenceAudioCount: 1 }
    expect(videoCapabilityIssues(happy, { ...raw, prompt: '🎨'.repeat(15000) })).toEqual([])
    expect(videoCapabilityIssues(happy, { ...raw, prompt: '🎨'.repeat(15001) })).toHaveLength(1)
    expect(
      videoCapabilityIssues(happy, { ...raw, params: { duration: 46, generateAudio: false } })
    ).toHaveLength(2)
    expect(
      videoCapabilityIssues(videoCapabilitiesFor('dreamina', 'seedance2.0'), {
        ...raw,
        referenceImageCount: 9,
        referenceVideoCount: 3
      }).join('')
    ).toContain('12')
  })
})
