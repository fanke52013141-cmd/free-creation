// 即梦 CLI 纯协议层：子命令组装与 stdout 归一化。
// 这一层不 import 主进程模块，所以可以在 node 环境直接测，不需要起子进程、不消耗额度。
import { describe, expect, it } from 'vitest'
import {
  buildImageArgs,
  buildVideoArgs,
  classifyDreaminaTask,
  classifyLoginCheck,
  DreaminaCliError,
  parseLoginMaterial
} from '@shared/dreamina-cli'

describe('buildImageArgs', () => {
  it('没有参考图时走 text2image', () => {
    const args = buildImageArgs({
      modelId: '5.0',
      prompt: 'a cat',
      ratio: '16:9',
      resolution: '2k',
      referencePaths: []
    })
    expect(args[0]).toBe('text2image')
    expect(args).toContain('--prompt=a cat')
    expect(args).toContain('--model_version=5.0')
    expect(args).toContain('--resolution_type=2k')
    expect(args).toContain('--ratio=16:9')
    // 不让 CLI 内部阻塞：外层自己轮询才能响应取消并记录 submit_id。
    expect(args).toContain('--poll=0')
    expect(args).toContain('--session=0')
    expect(args.some((arg) => arg.startsWith('--images='))).toBe(false)
  })

  it('有参考图时走 image2image，并按顺序重复 --images', () => {
    const args = buildImageArgs({
      modelId: '4.7',
      prompt: 'watercolor',
      resolution: '4k',
      referencePaths: ['C:\\media\\a.png', 'C:\\media\\b.png']
    })
    expect(args[0]).toBe('image2image')
    expect(args).toContain('--images=C:\\media\\a.png')
    expect(args).toContain('--images=C:\\media\\b.png')
    // 未指定画幅时不发送 --ratio，交给 CLI 默认值。
    expect(args.some((arg) => arg.startsWith('--ratio='))).toBe(false)
  })

  it('分辨率与单值节点输出数量明确传递，不静默编造', () => {
    const args = buildImageArgs({
      modelId: '5.0',
      prompt: 'x',
      resolution: '2k',
      referencePaths: []
    })
    expect(args).toContain('--resolution_type=2k')
    expect(args).toContain('--generate_num=1')
  })

  it('含逗号与双引号的图生图路径作为单个 CSV 项，不能被当成多张图', () => {
    const args = buildImageArgs({
      modelId: '5.0pro',
      prompt: 'x',
      resolution: '1.5k',
      referencePaths: ['/tmp/a,"b".png']
    })
    expect(args).toContain('--images="/tmp/a,""b"".png"')
    expect(args).toContain('--model_version=5.0Pro')
  })

  it('模型、画幅、清晰度和编辑能力逐一拒绝错误值', () => {
    const base = { modelId: '3.0', prompt: 'x', resolution: '1k', referencePaths: [] }
    for (const invalid of [
      { modelId: '3.2' },
      { resolution: '4k' },
      { ratio: 'auto' },
      { ratio: '16:9,9:16' },
      { resolution: '' },
      { prompt: ' ' },
      { referencePaths: ['x'] },
      { modelId: '4.6', resolution: '2k', referencePaths: Array(11).fill('x') }
    ])
      expect(() => buildImageArgs({ ...base, ...invalid })).toThrow(DreaminaCliError)
  })
})

describe('buildVideoArgs', () => {
  const base = { modelId: 'seedance2.0fast', prompt: 'a run', resolution: '720p' }

  it('文生视频', () => {
    const args = buildVideoArgs({ ...base, mode: 'text', ratio: '16:9', duration: 4 })
    expect(args[0]).toBe('text2video')
    expect(args).toContain('--video_resolution=720p')
    expect(args).toContain('--duration=4')
    expect(args).toContain('--ratio=16:9')
  })

  it('首帧视频', () => {
    const args = buildVideoArgs({
      ...base,
      mode: 'first-frame',
      firstFramePath: 'C:\\m\\first.png',
      ratio: '9:16'
    })
    expect(args[0]).toBe('image2video')
    expect(args).toContain('--image=C:\\m\\first.png')
    expect(args).toContain('--ratio=9:16')
  })

  it('首尾帧视频', () => {
    const args = buildVideoArgs({
      ...base,
      mode: 'first-last-frame',
      firstFramePath: 'C:\\m\\a.png',
      lastFramePath: 'C:\\m\\b.png'
    })
    expect(args[0]).toBe('frames2video')
    expect(args).toContain('--first=C:\\m\\a.png')
    expect(args).toContain('--last=C:\\m\\b.png')
  })

  it('参考生视频：图/视频/音频各自重复成独立 flag', () => {
    const args = buildVideoArgs({
      ...base,
      modelId: 'seedance2.5',
      resolution: '1080p',
      mode: 'reference',
      prompt: 'cinematic',
      referenceImagePaths: ['C:\\m\\i1.png', 'C:\\m\\i2.png'],
      referenceVideoPaths: ['C:\\m\\v1.mp4'],
      referenceAudioPaths: ['C:\\m\\a1.mp3']
    })
    expect(args[0]).toBe('multimodal2video')
    expect(args.filter((arg) => arg.startsWith('--image='))).toEqual([
      '--image=C:\\m\\i1.png',
      '--image=C:\\m\\i2.png'
    ])
    expect(args).toContain('--video=C:\\m\\v1.mp4')
    expect(args).toContain('--audio=C:\\m\\a1.mp3')
    expect(args).toContain('--prompt=cinematic')
  })

  it('seedance2.5 在首帧/首尾帧下拒绝 ratio，文生视频仍然发送', () => {
    const frames = buildVideoArgs({
      modelId: 'seedance2.5',
      prompt: 'p',
      resolution: '480p',
      mode: 'first-frame',
      firstFramePath: 'C:\\m\\f.png',
      ratio: '16:9'
    })
    expect(frames.some((arg) => arg.startsWith('--ratio='))).toBe(false)

    const text = buildVideoArgs({
      modelId: 'seedance2.5',
      prompt: 'p',
      resolution: '480p',
      mode: 'text',
      ratio: '16:9'
    })
    expect(text).toContain('--ratio=16:9')
  })

  it('缺少首帧时给明确的参数错误，而不是拼出半截命令', () => {
    expect(() => buildVideoArgs({ ...base, mode: 'first-frame' })).toThrow(DreaminaCliError)
    expect(() =>
      buildVideoArgs({ ...base, mode: 'first-last-frame', firstFramePath: 'C:\\m\\a.png' })
    ).toThrow(DreaminaCliError)
  })
})

describe('即梦双入口边界', () => {
  const base = { modelId: 'seedance2.0', prompt: 'p', resolution: '720p' }
  const reference = { ...base, mode: 'reference' as const, referenceImagePaths: ['a'] }
  const frames = {
    ...base,
    mode: 'first-last-frame' as const,
    firstFramePath: 'a',
    lastFramePath: 'b'
  }

  it('1.0fast 只允许单首帧；1.5pro 双帧跟首帧比例，均不能做多参考', () => {
    const fast = 'seedance1.0fast'
    const pro = 'seedance1.5pro'
    expect(
      buildVideoArgs({
        ...base,
        modelId: fast,
        mode: 'first-frame',
        firstFramePath: 'a',
        duration: 10
      })[0]
    ).toBe('image2video')
    expect(buildVideoArgs({ ...frames, modelId: pro, ratio: '9:16', duration: 12 })).not.toContain(
      '--ratio=9:16'
    )
    expect(() => buildVideoArgs({ ...frames, modelId: fast })).toThrow(DreaminaCliError)
    for (const modelId of [fast, pro]) {
      expect(() => buildVideoArgs({ ...reference, modelId })).toThrow(DreaminaCliError)
      expect(() => buildVideoArgs({ ...base, modelId, mode: 'text' })).toThrow(DreaminaCliError)
    }
  })

  it('六种 2.x 区分时长、精度、双帧比例与纯音频，均可多参考', () => {
    for (const modelId of [
      'seedance2.0',
      'seedance2.0fast',
      'seedance2.0_vip',
      'seedance2.0fast_vip',
      'seedance2.0mini',
      'seedance2.5'
    ]) {
      const is25 = modelId === 'seedance2.5'
      const firstLast = buildVideoArgs({ ...frames, modelId, ratio: '9:16' })
      expect(firstLast[0]).toBe('frames2video')
      expect(firstLast.includes('--ratio=9:16')).toBe(!is25)
      expect(buildVideoArgs({ ...reference, modelId, prompt: '' })[0]).toBe('multimodal2video')
      const audio = () =>
        buildVideoArgs({ ...base, modelId, mode: 'reference', referenceAudioPaths: ['a'] })
      if (is25) expect(audio()).toContain('--audio=a')
      else expect(audio).toThrow(DreaminaCliError)
      const max = is25 ? 30 : 15
      expect(buildVideoArgs({ ...reference, modelId, duration: max })).toContain(
        `--duration=${max}`
      )
      for (const duration of [3, 4.5, max + 1, NaN])
        expect(() => buildVideoArgs({ ...reference, modelId, duration })).toThrow(DreaminaCliError)
      const fourK = () => buildVideoArgs({ ...reference, modelId, resolution: '4k' })
      if (modelId === 'seedance2.0_vip') expect(fourK()).toContain('--video_resolution=4k')
      else expect(fourK).toThrow(DreaminaCliError)
    }
  })

  it('不接受空多参考、混用首尾帧、未知模型、未知画幅和越限的混合素材', () => {
    for (const invalid of [
      { modelId: 'seedance2.50' },
      { firstFramePath: 'x' },
      { ratio: 'adaptive' },
      { referenceImagePaths: [] },
      { referenceImagePaths: Array(10).fill('a') },
      { referenceVideoPaths: Array(4).fill('v') },
      { referenceAudioPaths: Array(4).fill('a') },
      {
        referenceImagePaths: Array(9).fill('a'),
        referenceVideoPaths: ['b', 'c'],
        referenceAudioPaths: ['d', 'e']
      }
    ])
      expect(() => buildVideoArgs({ ...reference, ...invalid })).toThrow(DreaminaCliError)
    const atLimit = buildVideoArgs({
      ...reference,
      modelId: 'seedance2.5',
      referenceImagePaths: Array(30).fill('a'),
      referenceVideoPaths: Array(10).fill('v'),
      referenceAudioPaths: Array(10).fill('s')
    })
    expect(atLimit.filter((a) => /^--(image|video|audio)=/.test(a))).toHaveLength(50)
    expect(() => buildVideoArgs({ ...frames, referenceImagePaths: ['x'] })).toThrow(
      DreaminaCliError
    )
  })
})

describe('classifyDreaminaTask', () => {
  it('success 只传达可下载状态，不转发签名预览地址', () => {
    const state = classifyDreaminaTask({
      submit_id: 'x',
      gen_status: 'success',
      result_json: { videos: [{ video_url: 'https://cdn/v.mp4' }], images: [] }
    })
    expect(state).toEqual({ status: 'succeeded' })
  })

  it('success 没有预览地址时仍可通过正式下载目录取回结果', () => {
    const state = classifyDreaminaTask({ gen_status: 'success', result_json: { videos: [] } })
    expect(state.status).toBe('succeeded')
  })

  it('fail 时带出 fail_reason', () => {
    const state = classifyDreaminaTask({ gen_status: 'fail', fail_reason: '额度不足' })
    expect(state).toEqual({ status: 'failed', error: '额度不足' })
  })

  it('querying 视为仍在运行', () => {
    expect(classifyDreaminaTask({ gen_status: 'querying' }).status).toBe('running')
    expect(classifyDreaminaTask({}).status).toBe('unknown')
    expect(classifyDreaminaTask({ status: 'success' }).status).toBe('unknown')
  })
})

describe('设备流登录材料解析', () => {
  it('解析 headless 输出的四项材料', () => {
    const stdout = [
      '请使用浏览器完成 OAuth Device Flow 登录。',
      'verification_uri: https://jimeng.jianying.com/ai-tool/cli-auth?x=1',
      'user_code: a588ed0999762a1b6948092f6bdb5868',
      'device_code: ad5c297caac5c2d511f63e8bd0255124',
      'poll_interval: 1s',
      'expires_at: 2026-10-21T20:24:12+08:00'
    ].join('\n')
    const material = parseLoginMaterial(stdout)
    expect(material.status).toBe('pending')
    expect(material.verificationUri).toContain('cli-auth')
    expect(material.userCode).toBe('a588ed0999762a1b6948092f6bdb5868')
    expect(material.deviceCode).toBe('ad5c297caac5c2d511f63e8bd0255124')
    expect(material.expiresAt).toBe('2026-10-21T20:24:12+08:00')
  })

  it('已有登录态时识别为 already，而不是让面板空等', () => {
    const material = parseLoginMaterial('已复用当前本地 OAuth 登录态。')
    expect(material.status).toBe('already')
  })

  it('空输出或无法识别时返回失败，不能假装 pending', () => {
    expect(parseLoginMaterial('').status).toBe('failed')
    expect(parseLoginMaterial('some unexpected text').status).toBe('failed')
  })
})

describe('checklogin 结论判定', () => {
  it('退出码 0 即成功', () => {
    expect(classifyLoginCheck('登录成功', 0).status).toBe('success')
  })

  it('真实过期文案判定为过期', () => {
    // 该文案取自本机实测：checklogin 传无效 device_code 时的 stderr。
    const state = classifyLoginCheck('登录已过期，请重新执行 dreamina login --headless', 1)
    expect(state.status).toBe('expired')
  })

  it('未知的非零退出按“仍在等待”处理，避免把未授权误判为失败', () => {
    expect(classifyLoginCheck('some transient output', 1).status).toBe('pending')
  })

  it('明确的无效/拒绝判定为失败', () => {
    expect(classifyLoginCheck('invalid_grant', 1).status).toBe('failed')
  })
})
