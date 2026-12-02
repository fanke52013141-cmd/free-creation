// 语音转字幕节点（asr-subtitle@1）与轨道线自动拼装+字幕烧录执行器单测。
import { describe, expect, it, vi } from 'vitest'
import {
  asrSubtitleExecutor,
  parseAsrSubtitleConfig
} from '../src/shared/engine/executors/asrSubtitle'
import { timelineExecutor } from '../src/shared/engine/executors/timeline'
import { projectAsrSubtitleOutputs } from '../src/shared/engine/deterministic-projections'
import { buildVolcFlashHeaders } from '../src/main/media/asr-service'
import type { NodeExecutionContext, NodeShape } from '../src/shared/engine/executor-types'
import type { ContractInputMap, NodeValuePacket } from '../src/shared/engine/inputs'

function packet(value: NodeValuePacket['value'], portId = 'out'): NodeValuePacket {
  return {
    type: value.kind,
    value,
    source: { nodeId: 'up', portId, runId: 'r0' },
    createdAt: 0
  }
}

function makeCtx(overrides: {
  nodeType: string
  config?: string
  text?: string
  inputs?: ContractInputMap
  gateway?: Partial<NodeExecutionContext['gateway']>
}) {
  const shape: NodeShape = {
    props: {
      nodeType: overrides.nodeType,
      title: overrides.nodeType,
      config: overrides.config ?? '',
      text: overrides.text ?? '',
      mediaId: '',
      mediaPath: '',
      mediaMime: '',
      exec: 'idle',
      w: 340,
      h: 260
    },
    meta: { nodeRun: { runId: 'run-1', status: 'success' } }
  }
  const traces: string[] = []
  const artifacts: unknown[] = []
  const ctx: NodeExecutionContext = {
    node: {
      id: 'shape:test',
      type: overrides.nodeType,
      title: overrides.nodeType,
      contractVersion: overrides.nodeType === 'timeline' ? 2 : 1,
      x: 0,
      y: 0,
      w: 340,
      h: 260,
      ports: [],
      params: {},
      content: { kind: 'text', text: '' }
    },
    shape,
    inputs: overrides.inputs ?? new Map(),
    projectId: 'proj-1',
    runId: 'run-1',
    providers: [],
    signal: { cancelled: false, onCancel: () => () => undefined },
    trace: (_phase, _level, msg) => traces.push(msg),
    setDiagnosticTarget: vi.fn(),
    gateway: {
      listProviders: vi.fn().mockResolvedValue({ ok: true, data: [] }),
      getLocalMediaCapabilities: vi.fn().mockResolvedValue({
        ok: true,
        data: { ffmpeg: { available: true, message: 'ok' } }
      }),
      ...overrides.gateway
    } as unknown as NodeExecutionContext['gateway'],
    updateProps: vi.fn((patch) => Object.assign(shape.props, patch)),
    updateResult: vi.fn((res) => {
      shape.meta = { ...(shape.meta ?? {}), nodeResult: res ?? undefined }
    }),
    updateMeta: vi.fn((patch) => {
      shape.meta = { ...(shape.meta ?? {}), ...patch }
    }),
    emitArtifact: vi.fn((art) => artifacts.push(art))
  }
  return { ctx, shape, traces, artifacts }
}

describe('asr-subtitle@1 执行器与投影', () => {
  it('解析配置支持 local 与 volc-flash 双后端，坏数据安全回落', () => {
    expect(parseAsrSubtitleConfig('').backend).toBe('local')
    expect(parseAsrSubtitleConfig('{"backend":"volc-flash","language":"zh","maxCharsPerLine":14}')).toEqual({
      backend: 'volc-flash',
      language: 'zh',
      maxCharsPerLine: 14,
      maxDurationMs: 4500
    })
  })

  it('同时连接 in-audio 与 in-video 时明确失败', async () => {
    const inputs: ContractInputMap = new Map([
      ['in-audio', [packet({ kind: 'audio', mediaId: 'a1', mediaPath: 'a.mp3', mime: 'audio/mpeg' })]],
      ['in-video', [packet({ kind: 'video', mediaId: 'v1', mediaPath: 'v.mp4', mime: 'video/mp4' })]]
    ])
    const { ctx } = makeCtx({ nodeType: 'asr-subtitle', inputs })
    const res = await asrSubtitleExecutor(ctx)
    expect(res.status).toBe('failed')
    expect(res.reason).toContain('只能连接一种')
  })

  it('成功识别后投影 out-subtitle (voice.subtitle@1) 与 out-text，且 trace 不泄露正文', async () => {
    const secretText = '这是一句绝不能出现在诊断日志里的敏感台词'
    const asrTranscribe = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        subtitle: {
          text: secretText,
          sentences: [{ text: secretText, start_time: 100, end_time: 1500 }]
        },
        text: secretText,
        backend: 'volc-flash',
        chunkCount: 1,
        durationMs: 2000
      }
    })
    const inputs: ContractInputMap = new Map([
      ['in-video', [packet({ kind: 'video', mediaId: 'v1', mediaPath: 'v.mp4', mime: 'video/mp4' })]]
    ])
    const { ctx, shape, traces } = makeCtx({
      nodeType: 'asr-subtitle',
      config: JSON.stringify({ backend: 'volc-flash', language: 'zh' }),
      inputs,
      gateway: { asrTranscribe }
    })
    const res = await asrSubtitleExecutor(ctx)
    expect(res.status).toBe('done')
    expect(asrTranscribe).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceMediaId: 'v1',
        kind: 'video',
        config: expect.objectContaining({ backend: 'volc-flash', language: 'zh' })
      })
    )
    const projected = projectAsrSubtitleOutputs(shape)
    expect(projected['out-subtitle']?.kind).toBe('json')
    expect(projected['out-text']).toEqual({ kind: 'text', text: secretText })
    // 脱敏断言：所有 trace 均不得包含识别出的字幕正文
    expect(traces.join('\n')).not.toContain(secretText)
  })

  it('buildVolcFlashHeaders 兼容单 Key 与 appId:accessKey 两种凭据格式', () => {
    const pair = buildVolcFlashHeaders('app123:secret456')
    expect(pair['X-Api-App-Key']).toBe('app123')
    expect(pair['X-Api-Access-Key']).toBe('secret456')
    expect(pair['X-Api-Resource-Id']).toBe('volc.bigasr.auc_turbo')

    const single = buildVolcFlashHeaders('single-key-789')
    expect(single['X-Api-Key']).toBe('single-key-789')
    expect(single['X-Api-Access-Key']).toBe('single-key-789')
  })
})

describe('timeline@2 自动拼装与字幕烧录', () => {
  it('Agent 自主拼装模式：自动按序拼接两段视频并烧录上游 in-subtitle，且不改写 props.text', async () => {
    const composeTimeline = vi.fn().mockResolvedValue({
      ok: true,
      data: { id: 'm-out', path: 'projects/out.mp4', mime: 'video/mp4', kind: 'video', name: 'out.mp4' }
    })
    const probeMediaMetadata = vi.fn().mockResolvedValue({
      ok: true,
      data: { kind: 'video', durationMs: 3000, width: 1920, height: 1080, fps: 30, hasAudio: true, sampleRate: 48000, channels: 2 }
    })
    const inputs: ContractInputMap = new Map([
      [
        'in-video',
        [
          packet({ kind: 'video', mediaId: 'v1', mediaPath: 'v1.mp4', mime: 'video/mp4' }),
          packet({ kind: 'video', mediaId: 'v2', mediaPath: 'v2.mp4', mime: 'video/mp4' })
        ]
      ],
      [
        'in-subtitle',
        [
          packet({
            kind: 'json',
            data: {
              text: '第一句\n第二句',
              sentences: [
                { text: '第一句', start_time: 200, end_time: 2000 },
                { text: '第二句', start_time: 3200, end_time: 5200 }
              ]
            }
          })
        ]
      ]
    ])
    const { ctx, shape, artifacts } = makeCtx({
      nodeType: 'timeline',
      config: JSON.stringify({ assembleMode: 'auto', subtitleStyle: { fontSize: 56 } }),
      inputs,
      gateway: { composeTimeline, probeMediaMetadata }
    })
    const res = await timelineExecutor(ctx)
    expect(res.status).toBe('done')
    expect(composeTimeline).toHaveBeenCalledTimes(1)
    const call = composeTimeline.mock.calls[0][0]
    expect(call.clips).toHaveLength(2)
    expect(call.clips[0]).toMatchObject({ mediaId: 'v1', startMs: 0, durationMs: 3000 })
    expect(call.clips[1]).toMatchObject({ mediaId: 'v2', startMs: 3000, durationMs: 3000 })
    expect(call.subtitles).toHaveLength(2)
    expect(call.subtitles[0]).toMatchObject({ text: '第一句', startMs: 200, endMs: 2000 })
    expect(call.subtitles[0].style.fontSize).toBe(56)
    expect(artifacts).toHaveLength(1)
    // 不改写用户 props.text
    expect(shape.props.text).toBe('')
  })
})
