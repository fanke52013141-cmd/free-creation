import { describe, expect, it, vi } from 'vitest'
import { speechExecutor } from '../src/shared/engine/executors/speech'
import { ttsExecutor } from '../src/shared/engine/executors/tts'
import { voiceDesignExecutor } from '../src/shared/engine/executors/voiceDesign'
import type { NodeExecutionContext, NodeShape } from '../src/shared/engine/executor-types'
import type { NodeValuePacket } from '../src/shared/engine/inputs'
import type { GatewayModelInfo, ProviderSummary } from '../src/shared/types'

const qwProvider: ProviderSummary = {
  id: 'conn-qw',
  name: '千问北京',
  specId: 'qianwen',
  baseURL: 'https://cn-beijing.maas.qianwenaiapi.com/api/v1',
  hasApiKey: true,
  models: [
    { id: 'qwen-audio-3.0-tts-flash', name: 'qwen-audio-3.0-tts-flash', modality: 'audio', operations: ['speech.synthesize', 'voice.clone'] },
    { id: 'cosyvoice-v3-plus', name: 'cosyvoice-v3-plus', modality: 'audio', operations: ['speech.synthesize', 'voice.clone', 'voice.design'] },
    { id: 'cosyvoice-v3.5-plus', name: 'cosyvoice-v3.5-plus', modality: 'audio', operations: ['speech.synthesize', 'voice.clone', 'voice.design'] },
    { id: 'cosyvoice-v2', name: 'cosyvoice-v2', modality: 'audio', operations: ['speech.synthesize', 'voice.clone'] },
    { id: 'qwen3-tts-flash', name: 'qwen3-tts-flash', modality: 'audio', operations: ['speech.synthesize'] }
  ] as GatewayModelInfo[]
}

const mmProvider: ProviderSummary = {
  id: 'conn-mm',
  name: 'MiniMax',
  specId: 'minimax',
  baseURL: 'https://api.minimaxi.com',
  hasApiKey: true,
  models: [
    { id: 'speech-2.8-turbo', name: 'speech-2.8-turbo', modality: 'audio', operations: ['speech.synthesize', 'voice.clone', 'voice.design'] }
  ] as GatewayModelInfo[]
}

function shapeFor(nodeType: string, config: Record<string, unknown>, text = ''): NodeShape {
  return {
    props: {
      nodeType,
      title: nodeType,
      config: JSON.stringify(config),
      text,
      mediaId: '',
      mediaPath: '',
      mediaMime: '',
      exec: 'idle',
      w: 340,
      h: 260
    }
  } as NodeShape
}

function voicePacket(profile: Record<string, unknown>): NodeValuePacket {
  return {
    type: 'json',
    value: { kind: 'json', data: profile },
    source: { nodeId: 'shape:src', portId: 'out-json', runId: 'run-1' },
    createdAt: 1
  } as unknown as NodeValuePacket
}

function makeCtx(options: {
  nodeType: string
  config: Record<string, unknown>
  text?: string
  inputs?: Record<string, readonly NodeValuePacket[]>
  providers?: ProviderSummary[]
  speechImpl?: (...args: unknown[]) => unknown
  ttsImpl?: (...args: unknown[]) => unknown
  designImpl?: (...args: unknown[]) => unknown
}): { ctx: NodeExecutionContext; calls: { speech: unknown[]; tts: unknown[]; design: unknown[] }; meta: Record<string, unknown>[] } {
  const calls = { speech: [] as unknown[], tts: [] as unknown[], design: [] as unknown[] }
  const meta: Record<string, unknown>[] = []
  const gateway = {
    speechGenerate: async (input: unknown) => {
      calls.speech.push(input)
      if (options.speechImpl) return options.speechImpl(input)
      return {
        ok: true,
        data: {
          asset: { id: 'm-audio', path: 'projects/p1/media/m-audio.mp3', mime: 'audio/mpeg', name: '语音.mp3' },
          voiceId: (input as { voiceId?: string }).voiceId || 'longanfengyue'
        }
      }
    },
    ttsGenerate: async (input: unknown) => {
      calls.tts.push(input)
      if (options.ttsImpl) return options.ttsImpl(input)
      return { ok: true, data: { voiceId: 'qw-clone-voice', targetModel: (input as { config: { modelId: string } }).config.modelId, voiceStatus: 'OK' } }
    },
    voiceDesign: async (input: unknown) => {
      calls.design.push(input)
      if (options.designImpl) return options.designImpl(input)
      return {
        ok: true,
        data: {
          asset: { id: 'm-preview', path: 'projects/p1/media/m-preview.wav', mime: 'audio/wav', name: '试听.wav' },
          voiceId: 'qw-design-voice',
          targetModel: (input as { config: { modelId: string } }).config.modelId,
          voiceStatus: 'OK'
        }
      }
    }
  }
  const ctx = {
    node: { id: 'shape:node', type: options.nodeType },
    shape: shapeFor(options.nodeType, options.config, options.text ?? ''),
    inputs: new Map(Object.entries(options.inputs ?? {})),
    projectId: 'p1',
    runId: 'run-1',
    providers: options.providers ?? [qwProvider, mmProvider],
    signal: { cancelled: false },
    gateway,
    updateProps: () => undefined,
    updateResult: () => undefined,
    updateMeta: (patch: Record<string, unknown>) => meta.push(patch)
  } as unknown as NodeExecutionContext
  return { ctx, calls, meta }
}

describe('speechExecutor 千问分支（GUI 与 Agent node.execute 共用）', () => {
  it('千问模型合成：透传 backend=qianwen 与默认系统音色可用，不产字幕', async () => {
    const { ctx, calls, meta } = makeCtx({
      nodeType: 'speech',
      text: '欢迎收听本期节目。',
      config: { backend: 'qianwen', providerId: 'conn-qw', modelId: 'qwen-audio-3.0-tts-flash', voiceId: '', qianwenVolume: 70 }
    })
    expect(await speechExecutor(ctx)).toEqual({ status: 'done' })
    expect(calls.speech).toHaveLength(1)
    const sent = calls.speech[0] as { providerId: string; modelId: string; config: { backend: string; qianwenVolume: number } }
    expect(sent.providerId).toBe('conn-qw')
    expect(sent.modelId).toBe('qwen-audio-3.0-tts-flash')
    expect(sent.config.backend).toBe('qianwen')
    expect(sent.config.qianwenVolume).toBe(70)
    expect(meta[0]).toEqual({ nodeExtra: undefined })
  })

  it('使用匹配的千问音色档案成功合成，并以连线 voice_id 为准', async () => {
    const { ctx, calls } = makeCtx({
      nodeType: 'speech',
      text: '用复刻声音朗读。',
      config: { backend: 'qianwen', providerId: 'conn-qw', modelId: 'cosyvoice-v3-plus', voiceId: '' },
      inputs: {
        'in-voice': [voicePacket({ voice_id: 'cloned_voice_01', provider: 'qianwen', provider_id: 'conn-qw', target_model: 'cosyvoice-v3-plus' })]
      }
    })
    expect(await speechExecutor(ctx)).toEqual({ status: 'done' })
    expect((calls.speech[0] as { voiceId: string }).voiceId).toBe('cloned_voice_01')
  })

  it('拒绝跨供应商 / 跨千问连接 / 跨目标模型的音色档案，且绝不发出合成请求', async () => {
    const crossProvider = makeCtx({
      nodeType: 'speech',
      text: '测试',
      config: { backend: 'qianwen', providerId: 'conn-qw', modelId: 'cosyvoice-v3-plus' },
      inputs: { 'in-voice': [voicePacket({ voice_id: 'mm_voice_123456', provider: 'minimax' })] }
    })
    const r1 = await speechExecutor(crossProvider.ctx)
    expect(r1.status).toBe('failed')
    expect(crossProvider.calls.speech).toHaveLength(0)

    const crossConn = makeCtx({
      nodeType: 'speech',
      text: '测试',
      config: { backend: 'qianwen', providerId: 'conn-qw', modelId: 'cosyvoice-v3-plus' },
      inputs: { 'in-voice': [voicePacket({ voice_id: 'v1', provider: 'qianwen', provider_id: 'conn-qw-other', target_model: 'cosyvoice-v3-plus' })] }
    })
    const r2 = await speechExecutor(crossConn.ctx)
    expect(r2.status).toBe('failed')
    expect(crossConn.calls.speech).toHaveLength(0)

    const crossModel = makeCtx({
      nodeType: 'speech',
      text: '测试',
      config: { backend: 'qianwen', providerId: 'conn-qw', modelId: 'cosyvoice-v3-plus' },
      inputs: { 'in-voice': [voicePacket({ voice_id: 'v1', provider: 'qianwen', provider_id: 'conn-qw', target_model: 'qwen-audio-3.0-tts-flash' })] }
    })
    const r3 = await speechExecutor(crossModel.ctx)
    expect(r3.status).toBe('failed')
    expect(r3.status === 'failed' && r3.reason).toContain('qwen-audio-3.0-tts-flash')
    expect(crossModel.calls.speech).toHaveLength(0)
  })

  it('MiniMax 节点收到千问音色档案时拒绝；千问 Qwen3 超 600 字拒绝；无系统音色未给音色拒绝', async () => {
    const toMm = makeCtx({
      nodeType: 'speech',
      text: '测试',
      config: { backend: 'minimax', providerId: 'conn-mm', modelId: 'speech-2.8-turbo' },
      inputs: { 'in-voice': [voicePacket({ voice_id: 'qw_12345', provider: 'qianwen', target_model: 'cosyvoice-v3-plus' })] }
    })
    expect((await speechExecutor(toMm.ctx)).status).toBe('failed')
    expect(toMm.calls.speech).toHaveLength(0)

    const tooLong = makeCtx({
      nodeType: 'speech',
      text: '字'.repeat(601),
      config: { backend: 'qianwen', providerId: 'conn-qw', modelId: 'qwen3-tts-flash', voiceId: '' }
    })
    const r = await speechExecutor(tooLong.ctx)
    expect(r.status).toBe('failed')
    expect(r.status === 'failed' && r.reason).toContain('600')
    expect(tooLong.calls.speech).toHaveLength(0)

    const noVoice = makeCtx({
      nodeType: 'speech',
      text: '你好',
      config: { backend: 'qianwen', providerId: 'conn-qw', modelId: 'cosyvoice-v3.5-plus', voiceId: '' }
    })
    const r2 = await speechExecutor(noVoice.ctx)
    expect(r2.status).toBe('failed')
    expect(noVoice.calls.speech).toHaveLength(0)
  })
})

describe('ttsExecutor / cloneVoiceOption 千问分支', () => {
  it('千问后端只选支持 voice.clone 的千问模型，out-json 携带 provider_id 与 target_model', async () => {
    const { ctx, calls, meta } = makeCtx({
      nodeType: 'tts',
      config: { backend: 'qianwen', providerId: 'conn-qw', modelId: 'cosyvoice-v3.5-plus', voiceId: 'cs01', qianwenLanguageHint: 'zh' }
    })
    ctx.inputs = new Map([
      [
        'in-audio',
        [
          {
            type: 'audio',
            value: { kind: 'audio', mediaId: 'ref-audio-1', mediaPath: 'projects/p1/media/ref.mp3', mime: 'audio/mpeg' },
            source: { nodeId: 's', portId: 'out-audio', runId: 'r' },
            createdAt: 1
          } as unknown as NodeValuePacket
        ]
      ]
    ])
    expect(await ttsExecutor(ctx)).toEqual({ status: 'done' })
    expect(calls.tts).toHaveLength(1)
    const sent = calls.tts[0] as { referenceAudioId: string; config: { backend: string; modelId: string; languageBoost: string } }
    expect(sent.referenceAudioId).toBe('ref-audio-1')
    expect(sent.config.backend).toBe('qianwen')
    expect(sent.config.modelId).toBe('cosyvoice-v3.5-plus')
    expect(sent.config.languageBoost).toBe('')
    const outJson = JSON.parse(String(meta[0]?.nodeExtra))['out-json']
    expect(outJson).toMatchObject({
      voice_id: 'qw-clone-voice',
      provider: 'qianwen',
      provider_id: 'conn-qw',
      target_model: 'cosyvoice-v3.5-plus',
      status: 'OK'
    })
  })

  it('千问后端不会回退选到 MiniMax 模型；cosyvoice-v2 不支持设计的配置不会被误判', async () => {
    const onlyMm = makeCtx({
      nodeType: 'tts',
      providers: [mmProvider],
      config: { backend: 'qianwen', modelId: 'cosyvoice-v3-plus' }
    })
    const res = await ttsExecutor(onlyMm.ctx)
    // 有千问 backend 但无千问模型：缺参考音频时优先 input skipped；补上参考音频验证 capability skipped
    expect(res.status).toBe('skipped')
    onlyMm.ctx.inputs = new Map([
      [
        'in-audio',
        [
          {
            type: 'audio',
            value: { kind: 'audio', mediaId: 'r1', mediaPath: 'projects/p1/media/r1.mp3', mime: 'audio/mpeg' },
            source: { nodeId: 's', portId: 'out-audio', runId: 'r' },
            createdAt: 1
          } as unknown as NodeValuePacket
        ]
      ]
    ])
    expect(await ttsExecutor(onlyMm.ctx)).toEqual({
      status: 'skipped',
      reason: expect.stringContaining('千问'),
      diagnosticPhase: 'capability'
    })
    expect(onlyMm.calls.tts).toHaveLength(0)
  })
})

describe('voiceDesignExecutor 千问分支与预检', () => {
  it('千问设计成功输出带 target_model 的音色档案与试听音频', async () => {
    const { ctx, calls, meta } = makeCtx({
      nodeType: 'voice-design',
      text: '温柔知性的女声旁白',
      config: { providerId: 'conn-qw', modelId: 'cosyvoice-v3.5-plus', previewText: 'a'.repeat(20), voiceId: 'vd01', qianwenLanguageHint: 'zh' }
    })
    expect(await voiceDesignExecutor(ctx)).toEqual({ status: 'done' })
    expect(calls.design).toHaveLength(1)
    const sent = calls.design[0] as { providerId: string; prompt: string; config: { modelId: string } }
    expect(sent.providerId).toBe('conn-qw')
    expect(sent.prompt).toBe('温柔知性的女声旁白')
    expect(sent.config.modelId).toBe('cosyvoice-v3.5-plus')
    const outJson = JSON.parse(String(meta[0]?.nodeExtra))['out-json']
    expect(outJson).toMatchObject({
      voice_id: 'qw-design-voice',
      provider: 'qianwen',
      provider_id: 'conn-qw',
      target_model: 'cosyvoice-v3.5-plus',
      status: 'OK'
    })
  })

  it.each([
    ['不支持设计的模型', { providerId: 'conn-qw', modelId: 'cosyvoice-v2', previewText: 'a'.repeat(20) }, 'text ok'],
    ['试听文本过短（默认 8 字场景）', { providerId: 'conn-qw', modelId: 'cosyvoice-v3.5-plus', previewText: '你好，很高兴认识你。' }, 'text ok'],
    ['前缀不合法', { providerId: 'conn-qw', modelId: 'cosyvoice-v3.5-plus', previewText: 'a'.repeat(20), voiceId: 'bad_id' }, 'text ok'],
    ['描述超过 500 字', { providerId: 'conn-qw', modelId: 'cosyvoice-v3.5-plus', previewText: 'a'.repeat(20) }, '字'.repeat(501)]
  ])('千问设计前置预检：%s → failed 且零网络调用', async (_label, config, text) => {
    const spyDesign = vi.fn()
    const { ctx, calls } = makeCtx({ nodeType: 'voice-design', config, text, designImpl: spyDesign })
    const result = await voiceDesignExecutor(ctx)
    expect(result.status).toBe('failed')
    expect(calls.design).toHaveLength(0)
    expect(spyDesign).not.toHaveBeenCalled()
  })
})
