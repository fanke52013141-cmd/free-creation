// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  parseVideoFrameConfig,
  parseVideoClipConfig,
  parseVideoAudioConfig,
  parseVocalSeparationConfig,
  serializeVideoFrameConfig,
  serializeVideoClipConfig,
  serializeVideoAudioConfig,
  serializeVocalSeparationConfig
} from '@shared/video-transform'
import {
  videoAudioExecutor,
  videoClipExecutor,
  videoFrameExecutor
} from '@renderer/engine/executors/videoTransforms'
import {
  vocalSeparateExecutor,
  parseVocalSeparationResult
} from '@renderer/engine/executors/vocalSeparate'
import { parseMediaResultCollection } from '@renderer/nodes/nodeValues'
import type { NodeCardShape } from '@renderer/canvas/NodeCardShape'
import type { NodeExecutionContext } from '@renderer/engine/executor-types'
import type { GatewayClient } from '@shared/engine/gateway-client'

afterEach(() => vi.restoreAllMocks())

describe('视频处理配置 · v2', () => {
  it('取帧：损坏配置回退到安全默认值', () => {
    expect(parseVideoFrameConfig('not-json')).toEqual({
      version: 2,
      mode: 'first',
      timeMs: 0,
      format: 'png'
    })
  })

  it('取帧：序列化后可稳定解析', () => {
    const cfg = { version: 2, mode: 'custom' as const, timeMs: 1234, format: 'jpg' as const }
    expect(parseVideoFrameConfig(serializeVideoFrameConfig(cfg))).toEqual(cfg)
  })

  it('截取：损坏配置回退到安全默认值，区间至少 1ms', () => {
    expect(parseVideoClipConfig('{bad')).toEqual({
      version: 3,
      startMs: 0,
      endMs: 1000,
      keepVideo: true,
      keepAudio: true,
      includeAudio: true,
      quality: 'high',
      audioFormat: 'wav',
      audioSampleRate: 44100,
      extractVocals: false,
      vocalMode: 'quality'
    })
    // startMs > endMs 时自动纠正；无 version 的历史数据只产画面
    expect(parseVideoClipConfig(JSON.stringify({ startMs: 900, endMs: 100 }))).toEqual({
      version: 3,
      startMs: 900,
      endMs: 901,
      keepVideo: true,
      keepAudio: false,
      includeAudio: true,
      quality: 'high',
      audioFormat: 'wav',
      audioSampleRate: 44100,
      extractVocals: false,
      vocalMode: 'quality'
    })
    expect(
      parseVideoClipConfig(
        JSON.stringify({
          version: 3,
          keepVideo: false,
          keepAudio: true,
          startMs: 0,
          endMs: 1000
        })
      ).vocalMode
    ).toBe('quality')
  })

  it('截取：v2 历史配置只产画面，不新增音频输出', () => {
    expect(
      parseVideoClipConfig(
        JSON.stringify({ version: 2, startMs: 10, endMs: 20, includeAudio: true, quality: 'fast' })
      )
    ).toMatchObject({ version: 3, keepVideo: true, keepAudio: false })
  })

  it('截取：序列化后可稳定解析', () => {
    const cfg = {
      version: 3,
      startMs: 400,
      endMs: 2400,
      keepVideo: true,
      keepAudio: true,
      includeAudio: false,
      quality: 'fast' as const,
      audioFormat: 'm4a' as const,
      audioSampleRate: 48000 as const,
      extractVocals: true,
      vocalMode: 'fast' as const
    }
    expect(parseVideoClipConfig(serializeVideoClipConfig(cfg))).toEqual(cfg)
  })

  it('提音：损坏配置回退到安全默认值', () => {
    expect(parseVideoAudioConfig('not-json')).toEqual({
      version: 2,
      startMs: 0,
      endMs: 1000,
      format: 'wav',
      sampleRate: 44100
    })
  })

  it('提音：序列化后可稳定解析', () => {
    const cfg = {
      version: 2,
      startMs: 100,
      endMs: 5000,
      format: 'm4a' as const,
      sampleRate: 48000 as const
    }
    expect(parseVideoAudioConfig(serializeVideoAudioConfig(cfg))).toEqual(cfg)
  })

  it('人声分离：损坏配置回退到安全默认值', () => {
    expect(parseVocalSeparationConfig('not-json')).toEqual({
      version: 1,
      mode: 'fast',
      outputAccompaniment: true
    })
  })

  it('人声分离：序列化后可稳定解析', () => {
    const cfg = { version: 1, mode: 'quality' as const, outputAccompaniment: true }
    expect(parseVocalSeparationConfig(serializeVocalSeparationConfig(cfg))).toEqual(cfg)
  })
})

let currentGateway: Record<string, unknown> = {}

function context(
  type: 'video-frame' | 'video-clip' | 'video-audio',
  sourceName?: string
): {
  ctx: NodeExecutionContext
  props: Record<string, unknown>
  result: { value: string | null }
  artifacts: unknown[]
} {
  const props: Record<string, unknown> = {}
  const result = { value: null as string | null }
  const artifacts: unknown[] = []
  const config =
    type === 'video-frame'
      ? JSON.stringify({ version: 2, mode: 'custom', timeMs: 1200, format: 'png' })
      : type === 'video-clip'
        ? JSON.stringify({
            version: 2,
            startMs: 500,
            endMs: 1700,
            includeAudio: true,
            quality: 'balanced'
          })
        : JSON.stringify({
            version: 2,
            startMs: 500,
            endMs: 1700,
            format: 'wav',
            sampleRate: 44100
          })
  const shape = {
    id: `shape:${type}`,
    type: 'node-card',
    x: 0,
    y: 0,
    rotation: 0,
    index: 'a1',
    isLocked: false,
    props: {
      w: 340,
      h: 260,
      nodeType: type,
      title: type,
      config,
      text: '',
      mediaId: '',
      mediaPath: '',
      mediaMime: '',
      exec: 'idle'
    },
    meta: {}
  } as unknown as NodeCardShape
  return {
    props,
    result,
    ctx: {
      node: {
        id: shape.id,
        type,
        contractVersion: 2,
        title: type,
        x: 0,
        y: 0,
        w: 340,
        h: 260,
        ports: [],
        params: {},
        content: { kind: 'empty' },
        exec: { status: 'idle' },
        meta: { source: 'derive', createdAt: 0 }
      },
      shape,
      inputs: new Map([
        [
          'in-video',
          [
            {
              type: 'video',
              value: {
                kind: 'video',
                mediaId: 'source-video',
                mediaPath: 'projects/project-a/media/source.mp4',
                mime: 'video/mp4',
                ...(sourceName ? { name: sourceName } : {})
              },
              schema: undefined,
              source: { nodeId: 'source-node', portId: 'out-video', runId: 'run-source' },
              createdAt: 0
            }
          ]
        ]
      ]),
      projectId: 'project-a',
      runId: 'run-video-transform',
      providers: [],
      signal: { cancelled: false },
      gateway: currentGateway as unknown as GatewayClient,
      updateProps: (next) => Object.assign(props, next),
      updateResult: (value) => {
        result.value = value
      },
      emitArtifact: (artifact) => artifacts.push(artifact)
    },
    artifacts
  }
}

describe('视频处理执行器', () => {
  it.each([
    ['video-frame', videoFrameExecutor, 'extractVideoFrame', 'frame-1', 'image/png'],
    ['video-clip', videoClipExecutor, 'clipVideo', 'clip-1', 'video/mp4'],
    ['video-audio', videoAudioExecutor, 'extractVideoAudio', 'audio-1', 'audio/wav']
  ] as const)(
    '%s 只使用 in-video 的真实资产并记录新结果',
    async (type, executor, apiName, id, mime) => {
      const api = {
        extractVideoFrame: vi.fn(),
        clipVideo: vi.fn(),
        extractVideoAudio: vi.fn()
      }
      api[apiName].mockResolvedValue({
        ok: true,
        data: { id, path: `projects/project-a/media/${id}`, mime, name: id }
      })
      currentGateway = api
      const item = context(type)

      await expect(executor(item.ctx)).resolves.toEqual({ status: 'done' })
      expect(api[apiName]).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: 'project-a', sourceMediaId: 'source-video' })
      )
      expect(item.props).toEqual({})
      expect(item.artifacts).toContainEqual(expect.objectContaining({ mediaId: id, mime }))
      expect(parseMediaResultCollection(item.result.value ?? '')?.results[0]).toMatchObject({
        mediaId: id,
        runId: 'run-video-transform'
      })
    }
  )

  // §16.24：产物标题与来源摘要写「源视频名 + 动作」，内部 mediaId 与 mode 枚举都不进文案。
  it.each([
    ['video-frame', videoFrameExecutor, 'extractVideoFrame', '（帧）发布会录像'],
    ['video-clip', videoClipExecutor, 'clipVideo', '（截）发布会录像'],
    ['video-audio', videoAudioExecutor, 'extractVideoAudio', '（音）发布会录像']
  ] as const)(
    '%s 的产物标题用源视频名，不沿用主进程给的固定资产名',
    async (type, executor, apiName, title) => {
      const api = {
        extractVideoFrame: vi.fn(),
        clipVideo: vi.fn(),
        extractVideoAudio: vi.fn()
      }
      api[apiName].mockResolvedValue({
        ok: true,
        data: {
          id: 'produced-1',
          path: 'projects/project-a/media/produced-1',
          mime: 'video/mp4',
          name: '提取音频'
        }
      })
      currentGateway = api
      const item = context(type, '发布会录像')
      await executor(item.ctx)
      expect(item.artifacts[0]).toMatchObject({ title })
      const serialized = JSON.stringify({ title: item.artifacts[0].title, result: item.result.value })
      expect(serialized).not.toContain('source-video')
      expect(serialized).not.toContain('mode=')
    }
  )

  it('视频截取 v3：一次运行同时物化画面与音频两条产物', async () => {
    const api = {
      clipVideo: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          id: 'clip-1',
          path: 'projects/project-a/media/clip-1',
          mime: 'video/mp4',
          name: 'clip-1'
        }
      }),
      extractVideoAudio: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          id: 'audio-1',
          path: 'projects/project-a/media/audio-1',
          mime: 'audio/wav',
          name: 'audio-1'
        }
      })
    }
    currentGateway = api
    const item = context('video-clip')
    item.ctx.shape.props.config = JSON.stringify({
      version: 3,
      startMs: 500,
      endMs: 1700,
      keepVideo: true,
      keepAudio: true,
      includeAudio: true,
      quality: 'balanced',
      audioFormat: 'm4a',
      audioSampleRate: 48000
    })

    await expect(videoClipExecutor(item.ctx)).resolves.toEqual({ status: 'done' })
    expect(item.artifacts).toContainEqual(
      expect.objectContaining({ kind: 'video', portId: 'out-video', mediaId: 'clip-1' })
    )
    expect(item.artifacts).toContainEqual(
      expect.objectContaining({ kind: 'audio', portId: 'out-audio', mediaId: 'audio-1' })
    )
    const results = parseMediaResultCollection(item.result.value ?? '')?.results ?? []
    expect(results.map((entry) => entry.mediaId)).toEqual(['clip-1', 'audio-1'])
    // 音频分支沿用同一份起止时间，并把格式/采样率透传给 IPC
    expect(api.extractVideoAudio.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        config: { version: 2, startMs: 500, endMs: 1700, format: 'm4a', sampleRate: 48000 }
      })
    )
  })

  it('视频截取：只保留音频时不调用画面重编码', async () => {
    const api = {
      clipVideo: vi.fn(),
      extractVideoAudio: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          id: 'audio-1',
          path: 'projects/project-a/media/audio-1',
          mime: 'audio/wav',
          name: 'audio-1'
        }
      })
    }
    currentGateway = api
    const item = context('video-clip')
    item.ctx.shape.props.config = JSON.stringify({
      version: 3,
      startMs: 500,
      endMs: 1700,
      keepVideo: false,
      keepAudio: true,
      includeAudio: true,
      quality: 'balanced',
      audioFormat: 'wav',
      audioSampleRate: 44100
    })

    await expect(videoClipExecutor(item.ctx)).resolves.toEqual({ status: 'done' })
    expect(api.clipVideo).not.toHaveBeenCalled()
    expect(item.artifacts).toEqual([
      expect.objectContaining({ kind: 'audio', portId: 'out-audio' })
    ])
  })

  it('视频操作内提取人声：单个视频截取节点完成处理并清理中间音频', async () => {
    const api = {
      clipVideo: vi.fn(),
      extractVideoAudio: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          id: 'intermediate-audio',
          path: 'projects/project-a/media/intermediate-audio.wav',
          mime: 'audio/wav',
          name: 'intermediate-audio'
        }
      }),
      separateVocals: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          vocals: {
            id: 'final-vocals',
            path: 'projects/project-a/media/final-vocals.wav',
            mime: 'audio/wav',
            name: 'final-vocals'
          }
        }
      }),
      deleteMedia: vi.fn().mockResolvedValue({ ok: true, data: true })
    }
    currentGateway = api
    const item = context('video-clip', '发布会录像')
    item.ctx.shape.props.config = JSON.stringify({
      version: 3,
      startMs: 500,
      endMs: 1700,
      keepVideo: false,
      keepAudio: true,
      includeAudio: true,
      quality: 'balanced',
      audioFormat: 'wav',
      audioSampleRate: 44100,
      extractVocals: true,
      vocalMode: 'quality'
    })

    await expect(videoClipExecutor(item.ctx)).resolves.toEqual({ status: 'done' })
    expect(api.separateVocals).toHaveBeenCalledWith({
      projectId: 'project-a',
      sourceMediaId: 'intermediate-audio',
      nodeId: item.ctx.node.id,
      config: { version: 1, mode: 'quality', outputAccompaniment: false }
    })
    expect(api.deleteMedia).toHaveBeenCalledWith('intermediate-audio')
    expect(item.artifacts).toEqual([
      expect.objectContaining({
        kind: 'audio',
        portId: 'out-audio',
        mediaId: 'final-vocals',
        title: '（人声）发布会录像'
      })
    ])
  })

  it('视频截取：画面与音频都不保留时执行前失败', async () => {
    const api = { clipVideo: vi.fn(), extractVideoAudio: vi.fn() }
    currentGateway = api
    const item = context('video-clip')
    item.ctx.shape.props.config = JSON.stringify({
      version: 3,
      startMs: 500,
      endMs: 1700,
      keepVideo: false,
      keepAudio: false,
      includeAudio: true,
      quality: 'balanced',
      audioFormat: 'wav',
      audioSampleRate: 44100
    })

    await expect(videoClipExecutor(item.ctx)).resolves.toEqual({
      status: 'failed',
      reason: '请至少选择保留画面或音频'
    })
    expect(api.clipVideo).not.toHaveBeenCalled()
    expect(api.extractVideoAudio).not.toHaveBeenCalled()
  })

  it('没有真实视频连线时明确跳过', async () => {
    const item = context('video-frame')
    item.ctx.inputs = new Map()
    await expect(videoFrameExecutor(item.ctx)).resolves.toEqual({
      status: 'skipped',
      reason: '请连接一段视频到"源视频"输入'
    })
  })

  it('提音执行器透传 v2 配置（format + sampleRate）给 IPC', async () => {
    const api = { extractVideoAudio: vi.fn() }
    api.extractVideoAudio.mockResolvedValue({
      ok: true,
      data: {
        id: 'audio-1',
        path: 'projects/project-a/media/audio-1',
        mime: 'audio/wav',
        name: 'audio-1'
      }
    })
    currentGateway = api
    const item = context('video-audio')
    item.ctx.shape.props.config = JSON.stringify({
      version: 2,
      startMs: 500,
      endMs: 1700,
      format: 'm4a',
      sampleRate: 48000
    })
    await videoAudioExecutor(item.ctx)
    const callArg = api.extractVideoAudio.mock.calls[0][0] as {
      config: { format?: string; sampleRate?: number }
    }
    expect(callArg.config.format).toBe('m4a')
    expect(callArg.config.sampleRate).toBe(48000)
  })

  it('FFmpeg 不可用时在执行前失败，并且不调用媒体转换 IPC', async () => {
    const api = {
      extractVideoFrame: vi.fn(),
      getLocalMediaCapabilities: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          ffmpeg: { available: false, message: '请安装 FFmpeg' },
          ffprobe: { available: false, message: '请安装 FFprobe' },
          audioSeparator: { available: false, message: '未安装分离器' }
        }
      })
    }
    currentGateway = api
    const item = context('video-frame')

    await expect(videoFrameExecutor(item.ctx)).resolves.toEqual({
      status: 'failed',
      reason: 'FFmpeg能力不可用：请安装 FFmpeg'
    })
    expect(api.extractVideoFrame).not.toHaveBeenCalled()
  })

  it('取尾帧还会检查 FFprobe 能力', async () => {
    const api = {
      extractVideoFrame: vi.fn(),
      getLocalMediaCapabilities: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          ffmpeg: { available: true, message: '已就绪' },
          ffprobe: { available: false, message: '请安装 FFprobe' },
          audioSeparator: { available: true, message: '已就绪' }
        }
      })
    }
    currentGateway = api
    const item = context('video-frame')
    item.ctx.shape.props.config = JSON.stringify({
      version: 2,
      mode: 'last',
      timeMs: 0,
      format: 'png'
    })

    await expect(videoFrameExecutor(item.ctx)).resolves.toEqual({
      status: 'failed',
      reason: 'FFprobe能力不可用：请安装 FFprobe'
    })
    expect(api.extractVideoFrame).not.toHaveBeenCalled()
  })
})

describe('人声分离执行器', () => {
  it('高质量人声分离未安装分离器时在执行前失败', async () => {
    const api = {
      separateVocals: vi.fn(),
      getLocalMediaCapabilities: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          ffmpeg: { available: true, message: '已就绪' },
          ffprobe: { available: true, message: '已就绪' },
          audioSeparator: { available: false, message: '未安装 BS-RoFormer 分离器' }
        }
      })
    }
    currentGateway = api
    const item = context('video-audio')
    item.ctx.node.type = 'vocal-separate'
    item.ctx.shape.props.nodeType = 'vocal-separate'
    item.ctx.shape.props.config = JSON.stringify({
      version: 1,
      mode: 'quality',
      outputAccompaniment: true
    })
    item.ctx.inputs = new Map([
      [
        'in-audio',
        [
          {
            type: 'audio',
            value: {
              kind: 'audio',
              mediaId: 'source-audio',
              mediaPath: 'projects/project-a/media/source.wav',
              mime: 'audio/wav'
            },
            source: { nodeId: 'source', portId: 'out-audio' },
            createdAt: 0
          }
        ]
      ]
    ])

    await expect(vocalSeparateExecutor(item.ctx)).resolves.toEqual({
      status: 'failed',
      reason: '人声分离工具能力不可用：未安装 BS-RoFormer 分离器'
    })
    expect(api.separateVocals).not.toHaveBeenCalled()
  })

  it('没有工作流 runId 的手动执行不伪造来源 ID，仍能保存真实人声结果', async () => {
    const api = {
      separateVocals: vi.fn().mockResolvedValue({
        ok: true,
        data: {
          vocals: { id: 'vocal-1', path: 'projects/project-a/media/vocal-1.wav', mime: 'audio/wav' }
        }
      })
    }
    currentGateway = api
    const item = context('video-audio')
    item.ctx.node.type = 'vocal-separate'
    item.ctx.shape.props.nodeType = 'vocal-separate'
    item.ctx.shape.props.config = JSON.stringify({
      version: 1,
      mode: 'fast',
      outputAccompaniment: false
    })
    item.ctx.inputs = new Map([
      [
        'in-audio',
        [
          {
            type: 'audio',
            value: {
              kind: 'audio',
              mediaId: 'source-audio',
              mediaPath: 'projects/project-a/media/source.wav',
              mime: 'audio/wav'
            },
            source: { nodeId: 'source', portId: 'out-audio' },
            createdAt: 0
          }
        ]
      ]
    ])
    item.ctx.runId = undefined

    await expect(vocalSeparateExecutor(item.ctx)).resolves.toEqual({ status: 'done' })
    expect(parseVocalSeparationResult(item.result.value ?? '')?.runId).toBeUndefined()
  })
})
