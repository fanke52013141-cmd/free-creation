import { describe, expect, it } from 'vitest'
import {
  buildViduImageArgs,
  buildViduVideoArgs,
  classifyViduTask,
  parseViduOutput,
  validateViduClipDurations,
  ViduCliError
} from '@shared/vidu-cli'
import { videoCapabilitiesFor, videoCapabilityIssues } from '@shared/video-capabilities'

describe('Vidu CLI task contract', () => {
  it('Q4 reference video sends image references and supports 1–16 second durations', () => {
    const args = buildViduVideoArgs({
      modelId: '3.4',
      mode: 'reference',
      prompt: 'move',
      duration: 16,
      resolution: '540p',
      ratio: '1:1',
      imagePaths: ['start.png']
    })
    expect(args[args.indexOf('--type') + 1]).toBe('character2video')
    expect(args).toContain('--image=start.png')
    expect(args).toContain('--duration')
    // 2026-11-09 用户报障：Q4 传 transition 会被 CLI 拒绝
    // （"Q4 should not include transition"，client_error，任务不会创建）。
    expect(args).not.toContain('--transition')
  })

  it('Q3 first frame uses img2video, one ordered image and required transition', () => {
    const args = buildViduVideoArgs({
      modelId: '3.2',
      mode: 'first-frame',
      prompt: 'move',
      duration: 4,
      resolution: '1080p',
      imagePaths: ['first.png']
    })
    expect(args[args.indexOf('--type') + 1]).toBe('img2video')
    expect(args).toContain('--image=first.png')
    expect(args).toContain('--transition')
    expect(args).not.toContain('--aspect-ratio')
  })

  it('Q3 text to video has no images and keeps the requested aspect ratio', () => {
    const args = buildViduVideoArgs({
      modelId: '3.2',
      mode: 'text',
      prompt: 'a cat',
      duration: 8,
      resolution: '1080p',
      ratio: '9:16',
      imagePaths: []
    })
    expect(args[args.indexOf('--type') + 1]).toBe('text2video')
    expect(args).toContain('--aspect-ratio')
    expect(args).not.toContain('--transition')
    expect(args.some((arg) => arg.startsWith('--image='))).toBe(false)
  })

  it('Q3 first/last frame uses ordered images, Q3 model and required transition', () => {
    const args = buildViduVideoArgs({
      modelId: '3.2',
      mode: 'first-last-frame',
      prompt: 'move',
      duration: 1,
      resolution: '1080p',
      imagePaths: ['first.png', 'last.png']
    })
    expect(args[args.indexOf('--type') + 1]).toBe('headtailimg2video')
    expect(args.indexOf('--image=first.png')).toBeLessThan(args.indexOf('--image=last.png'))
    expect(args).toContain('--transition')
    expect(args).toContain('pro')
    expect(args).not.toContain('--aspect-ratio')
  })

  it('rejects mode/model substitution and invalid resolutions, duration, and reference counts', () => {
    expect(() =>
      buildViduVideoArgs({
        modelId: '3.4',
        mode: 'first-last-frame',
        prompt: 'move',
        duration: 1,
        resolution: '1080p',
        imagePaths: ['a', 'b']
      })
    ).toThrow(ViduCliError)
    expect(() =>
      buildViduVideoArgs({
        modelId: '3.2',
        mode: 'first-last-frame',
        prompt: 'move',
        duration: 17,
        resolution: '1080p',
        imagePaths: ['a', 'b']
      })
    ).toThrow(ViduCliError)
    expect(() =>
      buildViduVideoArgs({
        modelId: '3.2',
        mode: 'first-last-frame',
        prompt: 'move',
        duration: 1,
        resolution: '540p',
        imagePaths: ['a', 'b']
      })
    ).toThrow(ViduCliError)
    expect(() =>
      buildViduVideoArgs({
        modelId: '3.4',
        mode: 'reference',
        prompt: 'move',
        duration: 1,
        resolution: '540p',
        imagePaths: []
      })
    ).toThrow(ViduCliError)
    expect(() =>
      buildViduVideoArgs({
        modelId: '3.2',
        mode: 'first-frame',
        prompt: 'move',
        duration: 1,
        resolution: '1080p',
        imagePaths: ['a', 'b']
      })
    ).toThrow(ViduCliError)
    expect(() =>
      buildViduVideoArgs({
        modelId: '3.2',
        mode: 'text',
        prompt: 'move',
        duration: 1,
        resolution: '1080p',
        imagePaths: ['a']
      })
    ).toThrow(ViduCliError)
  })

  it('maps Q4 to reference/single frame (never two frames) and preserves all four Q3 operations', () => {
    expect(videoCapabilitiesFor('vidu', '3.4').modes).toEqual(['first-frame', 'reference'])
    expect(videoCapabilitiesFor('vidu', '3.4').resolutions).toEqual([
      '540p',
      '720p',
      '1080p',
      '2k',
      '4k'
    ])
    expect(videoCapabilitiesFor('vidu', '3.2').modes).toEqual([
      'text',
      'first-frame',
      'first-last-frame',
      'reference'
    ])
    expect(videoCapabilitiesFor('vidu', '3.2').resolutions).toEqual(['1080p'])
    const issues = videoCapabilityIssues(videoCapabilitiesFor('vidu', '3.2'), {
      mode: 'first-last-frame',
      hasFirstFrame: true,
      hasLastFrame: true,
      imageCount: 2,
      params: { duration: 16, resolution: '1080p' }
    })
    expect(issues).toEqual([])
  })

  it('parses terminal state without logging raw upstream prompt or URLs on malformed output', () => {
    expect(classifyViduTask({ state: 'processing' }).status).toBe('running')
    expect(
      classifyViduTask({
        state: 'success',
        creations: [{ nomark_uri: 'https://cdn.invalid/result.mp4' }]
      })
    ).toEqual({ status: 'succeeded', url: 'https://cdn.invalid/result.mp4' })
    expect(classifyViduTask({ state: 'failed', err_msg: 'private prompt' })).toEqual({
      status: 'failed',
      error: 'Vidu 远端生成失败，请查看任务状态'
    })
    expect(() => parseViduOutput('private prompt and signed url')).toThrow('无法解析')
  })

  it('treats unrecognized or missing in-flight states as still running, never terminal unknown', () => {
    // Vidu Q4 实测：任务刚提交时 state 可能是文档之外的值甚至缺省；
    // 误判成 unknown 会终止轮询，远端成功后本地取不回结果。
    expect(classifyViduTask({ state: 'generating' }).status).toBe('running')
    expect(classifyViduTask({}).status).toBe('running')
    expect(classifyViduTask({ task_id: 'x', ok: true }).status).toBe('running')
  })
})

describe('Vidu v0.2.47 model-specific constraints', () => {
  const image = {
    modelId: 'vidu-image-3.2_image_2_6_pro',
    prompt: '参考',
    referencePaths: ['one.jpg']
  }
  const option = (args: string[], flag: string): string | undefined =>
    args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined

  it('keeps the 3.1 image/video binding distinct and never truncates direct image references', () => {
    const input = {
      ...image,
      modelId: 'vidu-image-3.1',
      referencePaths: Array.from({ length: 19 }, (_, i) => 'image ' + i + '.png')
    }
    const args = buildViduImageArgs(input)
    expect(option(args, '--model-version')).toBe('3.1')
    expect(option(args, '--type')).toBe('reference2image')
    expect(args.filter((arg) => arg.startsWith('--image='))).toEqual(
      input.referencePaths.map((path) => '--image=' + path)
    )
    expect(() => buildViduImageArgs({ ...input, modelId: '3.1' })).toThrow(ViduCliError)
    expect(() =>
      buildViduImageArgs({ ...input, referencePaths: [...input.referencePaths, '20.jpg'] })
    ).toThrow('19')
    for (const ratio of ['10:1', '1:10', 'auto'])
      expect(() => buildViduImageArgs({ ...input, ratio })).not.toThrow()
    for (const ratio of ['11:1', '1:11', '1:0', 'adaptive'])
      expect(() => buildViduImageArgs({ ...input, ratio })).toThrow()
  })

  it.each(['896x896_9', '640x640_16'] as const)(
    'emits one valid square GIF request (%s)',
    (gifPreset) => {
      const args = buildViduImageArgs({ ...image, outputFormat: 'gif', gifPreset })
      expect(option(args, '--output-format')).toBe('gif')
      expect(option(args, '--gif-preset')).toBe(gifPreset)
      expect(option(args, '--aspect-ratio')).toBe('1:1')
      expect(option(args, '--resolution')).toBe('1080p')
      expect(option(args, '--sample-count')).toBe('1')
      expect(args).not.toContain('--duration')
    }
  )

  it('defaults to PNG, rejects incompatible output roles and never silently substitutes a GIF preset', () => {
    expect(option(buildViduImageArgs(image), '--output-format')).toBe('png')
    const gif = { ...image, outputFormat: 'gif' as const }
    expect(option(buildViduImageArgs(gif), '--gif-preset')).toBe('896x896_9')
    expect(() => buildViduImageArgs({ ...gif, resolution: '2k' })).toThrow('1:1')
    expect(() => buildViduImageArgs({ ...gif, ratio: '16:9' })).toThrow('1:1')
    expect(() => buildViduImageArgs({ ...gif, modelId: 'vidu-image-3.2_image_2_5_fast' })).toThrow()
    expect(() => buildViduImageArgs({ ...image, gifPreset: '640x640_16' })).toThrow()
    expect(() => buildViduImageArgs({ ...gif, gifPreset: '896x896_16' as never })).toThrow()
    expect(() => buildViduImageArgs({ ...image, outputFormat: 'svg' as never })).toThrow()
  })

  it('counts Unicode scalars instead of UTF-16 units; passes dangerous-looking text as one argv item', () => {
    const prompt = '🍁'.repeat(5000)
    expect(buildViduImageArgs({ ...image, prompt })).toContain('--prompt=' + prompt)
    expect(() => buildViduImageArgs({ ...image, prompt: prompt + 'a' })).toThrow('5000')
    const literal = '--video=elsewhere; $(echo fake)'
    const args = buildViduImageArgs({ ...image, prompt: literal })
    expect(args).toContain('--prompt=' + literal)
    expect(args.some((arg) => arg.startsWith('--video='))).toBe(false)
  })

  it('sends false for optional generated audio but never conflates this field with reference audio', () => {
    const input = {
      modelId: '3.2_a',
      mode: 'reference' as const,
      duration: -1,
      resolution: '480p',
      prompt: 'sound',
      imagePaths: ['first.png'],
      audioPaths: ['voice.wav'],
      generateAudio: false
    }
    const args = buildViduVideoArgs(input)
    expect(args).toContain('--with-audio=false')
    expect(args).toContain('--audio=voice.wav')
    expect(option(args, '--duration')).toBe('-1')
    expect(() => buildViduVideoArgs({ ...input, modelId: 'happywan', duration: 5 })).toThrow('音频')
    for (const modelId of ['3.2_a', 'viduq3.1-drama-std'])
      expect(() => buildViduVideoArgs({ ...input, modelId, duration: 5, imagePaths: [] })).toThrow(
        '图片或'
      )
  })

  it('keeps explicit Q4 single-frame duration separate from multi-reference, with no synthetic tail', () => {
    const single = {
      modelId: '3.4',
      mode: 'first-frame' as const,
      prompt: 'move',
      imagePaths: ['frame.jpg'],
      duration: 3,
      resolution: '720p'
    }
    expect(option(buildViduVideoArgs(single), '--type')).toBe('img2video')
    expect(() => buildViduVideoArgs({ ...single, duration: 2 })).toThrow('时长')
    expect(() => buildViduVideoArgs({ ...single, duration: 1, mode: 'reference' })).not.toThrow()
    expect(() =>
      buildViduVideoArgs({ ...single, mode: 'first-last-frame', imagePaths: ['1', '2'] })
    ).toThrow('不支持')
  })

  it.each([
    ['3.2_a', 'audio', [1499], false],
    ['3.2_a', 'audio', [1500, 13499], true],
    ['3.2_a', 'video', [7500, 7500], false],
    ['3.2_a', 'video', [7499, 7499], true],
    ['viduq3.1-drama-std', 'audio', [3499], false],
    ['viduq3.1-drama-std', 'audio', [3500, 26000], true],
    ['viduq3.1-drama-std', 'video', [15000, 16000], false],
    ['3.4', 'audio', [16499, 16499, 16499], true],
    ['3.4', 'audio', [16500], false],
    ['happywan', 'video', [1999], false],
    ['happywan', 'video', [2000, 43000], true],
    ['happywan', 'audio', [2000, 43001], false],
    ['happywan', 'audio', [0], false],
    ['viduq2-drama-std', 'video', [10000], true],
    ['viduq2-drama-std', 'video', [11000], false],
    ['viduq2-drama-std', 'audio', [200], true],
    ['viduq2-drama-std', 'audio', [9000, 7000], false],
    ['3.1_pro', 'video', [10000], true],
    ['3.1_pro', 'video', [10001], false]
  ] as const)('applies the %s %s duration budget at boundary %#', (modelId, kind, ms, ok) => {
    const check = () =>
      validateViduClipDurations({ modelId, duration: 20, imagePaths: ['a', 'b'] }, kind, [...ms])
    if (ok) expect(check).not.toThrow()
    else expect(check).toThrow(ViduCliError)
  })

  it('does not accept malformed links or URLs with credentials, even in preferred output fields', () => {
    const data = {
      state: 'success',
      creations: [
        {
          nomark_uri: 'https://',
          download_uri: 'https://name:key@cdn.invalid/1',
          uri: 'https://cdn.invalid/safe'
        }
      ]
    }
    expect(classifyViduTask(data)).toEqual({ status: 'succeeded', url: 'https://cdn.invalid/safe' })
  })
})
