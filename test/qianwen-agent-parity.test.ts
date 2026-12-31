import { describe, expect, it } from 'vitest'
import {
  agentNodeConfigContract,
  agentNodeConfigIssue
} from '../src/shared/agent-access/node-config-fields'
import { resolveNodeParams } from '../src/shared/agent-flow/node-params'
import {
  speechFlowConfigValid,
  speechFlowInputsValid,
  ttsFlowConfigValid
} from '../src/shared/agent-flow/video-adapter'
import { MODEL_ADMIN_OPERATIONS } from '../src/shared/agent-access/ops/model-admin'
import { PROVIDER_NETWORK_OPERATIONS } from '../src/shared/agent-access/ops/provider-network'
import { ConnectionProtocolSchema } from '@free-creation/model-contracts'

describe('千问连接与模型验证外部契约（CLI / MCP 与 GUI 同一 Schema）', () => {
  it('ConnectionProtocolSchema 接受 qianwen 且不影响既有协议', () => {
    expect(ConnectionProtocolSchema.safeParse('qianwen').success).toBe(true)
    expect(ConnectionProtocolSchema.safeParse('minimax').success).toBe(true)
    expect(ConnectionProtocolSchema.safeParse('not-a-protocol').success).toBe(false)
  })

  it('model.connection.save 接受 qianwen 北京/新加坡地址；model.definition.save 接受三种语音 operation', () => {
    const conn = MODEL_ADMIN_OPERATIONS['model.connection.save'].input.safeParse({
      id: 'qw-beijing',
      name: '千问北京',
      protocol: 'qianwen',
      baseUrl: 'https://cn-beijing.maas.qianwenaiapi.com/api/v1',
      apiKey: 'sk-dummy'
    })
    expect(conn.success).toBe(true)

    for (const operation of ['speech.synthesize', 'voice.clone', 'voice.design'] as const) {
      const def = MODEL_ADMIN_OPERATIONS['model.definition.save'].input.safeParse({
        id: `def-${operation.replace(/\./g, '-')}`,
        connectionId: 'qw-beijing',
        name: 'cosyvoice-v3-plus',
        modelId: 'cosyvoice-v3-plus',
        capabilities: [
          {
            operation,
            asynchronous: operation !== 'speech.synthesize',
            streaming: false,
            acceptedAssetKinds: [],
            producedAssetKinds: ['audio'],
            controls: {}
          }
        ]
      })
      expect(def.success).toBe(true)
    }
  })

  it('model.validate 契约允许三种语音操作，并要求 confirmNetwork / confirmCost 确认字段', () => {
    const schema = PROVIDER_NETWORK_OPERATIONS['model.validate'].input
    for (const operation of ['speech.synthesize', 'voice.clone', 'voice.design']) {
      expect(schema.safeParse({ connectionId: 'qw-beijing', modelDefinitionId: 'def-1', operation, confirmNetwork: true, confirmCost: true }).success).toBe(true)
    }
  })
})

describe('agentNodeConfigIssue / node.config.set 千问参数门禁', () => {
  const eff = (obj: Record<string, unknown>): string => JSON.stringify(obj)

  it('tts backend=qianwen：按千问前缀规则校验 voiceId，跳过 MiniMax languageBoost 规则', () => {
    expect(
      agentNodeConfigIssue('tts', { voiceId: '中文前缀' }, eff({ backend: 'qianwen', voiceId: '中文前缀', modelId: 'cosyvoice-v3-plus' }))
    ).toContain('Qianwen')
    expect(
      agentNodeConfigIssue('tts', { voiceId: 'Ab123' }, eff({ backend: 'qianwen', voiceId: 'Ab123', modelId: 'cosyvoice-v3-plus', languageBoost: 'Chinese' }))
    ).toBeUndefined()
    expect(
      agentNodeConfigIssue('tts', { backend: 'qianwen', qianwenLanguageHint: 'zh', languageBoost: 'Chinese' }, eff({ backend: 'qianwen', languageBoost: 'Chinese' }))
    ).toBeUndefined()
    // MiniMax 旧规则保持不变
    expect(
      agentNodeConfigIssue('tts', { voiceId: '短' }, eff({ backend: 'minimax', voiceId: '短' }))
    ).toContain('MiniMax')
  })

  it('speech 千问专属参数进入 schema 并校验取值范围', () => {
    const contract = agentNodeConfigContract('speech')!
    const props = (contract.schema.properties as Record<string, Record<string, unknown>>) || {}
    for (const key of ['qianwenVolume', 'qianwenPitch', 'qianwenSampleRate', 'qianwenLanguageHint', 'qianwenLanguageType', 'qianwenInstruction']) {
      expect(props[key]).toBeTruthy()
    }
    expect((props.backend.enum as string[]).includes('qianwen')).toBe(true)
    expect(agentNodeConfigIssue('speech', { qianwenVolume: 80, qianwenPitch: 1.2, qianwenSampleRate: 48000 }, eff({ backend: 'qianwen' }))).toBeUndefined()
    expect(agentNodeConfigIssue('speech', { qianwenVolume: 500 }, eff({ backend: 'qianwen' }))).toBeTruthy()
    expect(agentNodeConfigIssue('speech', { qianwenSampleRate: 12345 }, eff({ backend: 'qianwen' }))).toBeTruthy()
  })

  it('voice-design 千问目标模型校验 15–200 字 previewText（含切模型未带 previewText 场景）与前缀', () => {
    const modelPatch = { modelId: 'cosyvoice-v3.5-plus' }
    expect(agentNodeConfigIssue('voice-design', modelPatch, eff({ providerId: 'qw-1', modelId: 'cosyvoice-v3.5-plus', previewText: '你好，很高兴认识你。' }))).toContain('15–200')
    expect(
      agentNodeConfigIssue(
        'voice-design',
        { modelId: 'cosyvoice-v3.5-plus', previewText: 'a'.repeat(20) },
        eff({ providerId: 'qw-1', modelId: 'cosyvoice-v3.5-plus', previewText: 'a'.repeat(20) })
      )
    ).toBeUndefined()
    expect(
      agentNodeConfigIssue(
        'voice-design',
        { voiceId: 'bad_id' },
        eff({ providerId: 'qw-1', modelId: 'cosyvoice-v3.5-plus', previewText: 'a'.repeat(20), voiceId: 'bad_id' })
      )
    ).toContain('前缀')
    // MiniMax 模型 previewText 8 字不受千问 15 字下限限制
    expect(
      agentNodeConfigIssue('voice-design', { previewText: '你好，很高兴认识你。' }, eff({ providerId: 'mm-1', modelId: 'speech-2.8-turbo', previewText: '你好，很高兴认识你。' }))
    ).toBeUndefined()
  })
})

describe('Agent Flow params 与准入校验兼容千问', () => {
  it('resolveNodeParams 支持 speech / tts backend=qianwen，拒绝未知 backend', () => {
    const speech = resolveNodeParams('speech', { backend: 'qianwen', modelKey: 'conn-qw::qwen-audio-3.0-tts-flash', voice: 'longanfengyue', qianwenVolume: 60 })
    expect(speech.ok).toBe(true)
    if (speech.ok) {
      expect(speech.params).toMatchObject({ backend: 'qianwen', providerId: 'conn-qw', modelId: 'qwen-audio-3.0-tts-flash', voiceId: 'longanfengyue', qianwenVolume: 60 })
    }
    const tts = resolveNodeParams('tts', { backend: 'qianwen', modelKey: 'conn-qw::cosyvoice-v3-plus', qianwenLanguageHint: 'zh' })
    expect(tts.ok).toBe(true)
    expect(resolveNodeParams('tts', { backend: 'volc' }).ok).toBe(false)
    expect(resolveNodeParams('speech', { backend: 'qwen' }).ok).toBe(false)
  })

  it('speechFlowConfigValid / ttsFlowConfigValid / speechFlowInputsValid 对千问的边界', () => {
    expect(speechFlowConfigValid({ backend: 'qianwen', modelId: 'qwen-audio-3.0-tts-flash' })).toBe(true)
    expect(speechFlowConfigValid({ backend: 'qianwen', referenceAudioId: 'local-ref' })).toBe(false)
    expect(ttsFlowConfigValid({ backend: 'qianwen', modelId: 'cosyvoice-v3.5-plus' })).toBe(true)
    expect(ttsFlowConfigValid({ backend: 'minimax', modelId: 'speech-2.8-turbo' })).toBe(true)

    const voiceProfile = {
      kind: 'json' as const,
      data: { voice_id: 'v1', provider: 'qianwen', target_model: 'cosyvoice-v3-plus' }
    }
    expect(
      speechFlowInputsValid({ backend: 'qianwen', modelId: 'cosyvoice-v3-plus' }, [{ targetPortId: 'in-voice', values: [voiceProfile as never] }])
    ).toBe(true)
  })
})
