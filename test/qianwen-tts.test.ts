import { describe, expect, it } from 'vitest'
import {
  QIANWEN_DEFAULT_BASE_URL,
  QIANWEN_DEFAULT_DESIGN_PREVIEW,
  QIANWEN_SINGAPORE_BASE_URL,
  buildQianwenCloneCreateBody,
  buildQianwenDeleteVoiceBody,
  buildQianwenDesignCreateBody,
  buildQianwenQueryVoiceBody,
  buildQianwenSpeechRequest,
  defaultQianwenVoice,
  isValidQianwenPrefix,
  makeQianwenPrefix,
  parseQianwenCreatedVoice,
  parseQianwenDesignResult,
  parseQianwenSpeechResult,
  parseQianwenVoiceStatus,
  qianwenApiRoot,
  qianwenCloneLanguageHintSupported,
  qianwenHasSystemVoice,
  qianwenKnownNonBeijingRegion,
  qianwenServiceUrl,
  qianwenSupportsClone,
  qianwenSupportsDesign,
  qianwenSupportsSpeech,
  qianwenTextLimit
} from '../src/shared/qianwen-tts'
import { SPEECH_TEXT_LIMITS, parseSpeechConfig, speechTextLimit } from '../src/shared/speech'
import { parseTtsConfig } from '../src/shared/tts'
import { parseVoiceDesignConfig, parseVoiceProfile } from '../src/shared/voice-design'
import { validateNodeSchema } from '../src/shared/node-schemas'

describe('千问协议地址与能力矩阵', () => {
  it('把用户可能填写的不同 Base URL 统一归一到 <origin>/api/v1', () => {
    expect(qianwenApiRoot('https://cn-beijing.maas.qianwenaiapi.com')).toBe('https://cn-beijing.maas.qianwenaiapi.com/api/v1')
    expect(qianwenApiRoot('https://cn-beijing.maas.qianwenaiapi.com/api/v1/')).toBe('https://cn-beijing.maas.qianwenaiapi.com/api/v1')
    expect(qianwenApiRoot('')).toBe(QIANWEN_DEFAULT_BASE_URL)
    expect(qianwenApiRoot(undefined)).toBe(QIANWEN_DEFAULT_BASE_URL)
    expect(
      qianwenServiceUrl(
        'https://ap-southeast-1.maas.qianwenaiapi.com/api/v1/services/audio/tts/SpeechSynthesizer',
        '/services/audio/tts/customization'
      )
    ).toBe('https://ap-southeast-1.maas.qianwenaiapi.com/api/v1/services/audio/tts/customization')
    expect(qianwenKnownNonBeijingRegion(QIANWEN_SINGAPORE_BASE_URL)).toBe(true)
    expect(qianwenKnownNonBeijingRegion(QIANWEN_DEFAULT_BASE_URL)).toBe(false)
  })

  it('型号矩阵严格对齐官方：实时/Omni 排除，设计仅限支持型号，复刻不含 Qwen3', () => {
    expect(qianwenSupportsSpeech('qwen-audio-3.0-tts-flash')).toBe(true)
    expect(qianwenSupportsSpeech('cosyvoice-v3.5-plus')).toBe(true)
    expect(qianwenSupportsSpeech('qwen3-tts-flash')).toBe(true)
    expect(qianwenSupportsSpeech('qwen3-tts-flash-realtime')).toBe(false)
    expect(qianwenSupportsSpeech('cosyvoice-v3-plus-live')).toBe(false)
    expect(qianwenSupportsSpeech('qwen3-omni-flash')).toBe(false)

    expect(qianwenSupportsClone('cosyvoice-v2')).toBe(true)
    expect(qianwenSupportsClone('qwen-audio-4-tts')).toBe(true)
    expect(qianwenSupportsClone('qwen3-tts-flash')).toBe(false)
    expect(qianwenSupportsClone('cosyvoice-v3.5-plus')).toBe(true)

    expect(qianwenSupportsDesign('cosyvoice-v3.5-flash')).toBe(true)
    expect(qianwenSupportsDesign('qwen-audio-3.1-tts-plus')).toBe(true)
    expect(qianwenSupportsDesign('cosyvoice-v2')).toBe(false)
    expect(qianwenSupportsDesign('qwen-audio-4-tts')).toBe(false)
    expect(qianwenSupportsDesign('qwen3-tts-flash')).toBe(false)
  })

  it('默认系统音色与官方音色表一致，cosyvoice-v3.5 明确无系统音色', () => {
    expect(defaultQianwenVoice('qwen-audio-4-tts')).toBe('longanlingxin_v4')
    expect(defaultQianwenVoice('qwen-audio-3.0-tts-flash')).toBe('longanfengyue')
    expect(defaultQianwenVoice('qwen-audio-3.0-tts-plus')).toBe('longanlingxin')
    expect(defaultQianwenVoice('cosyvoice-v3-plus')).toBe('longanyang')
    expect(defaultQianwenVoice('cosyvoice-v2')).toBe('longyingxiao')
    expect(defaultQianwenVoice('qwen3-tts-flash')).toBe('Cherry')
    expect(defaultQianwenVoice('cosyvoice-v3.5-plus')).toBe('')
    expect(qianwenHasSystemVoice('cosyvoice-v3.5-flash')).toBe(false)
    expect(qianwenTextLimit('qwen3-tts-flash')).toBe(600)
    expect(qianwenTextLimit('cosyvoice-v3-plus')).toBeNull()
  })

  it('前缀规则：1–10 位字母数字，自动前缀始终合法', () => {
    expect(isValidQianwenPrefix('a')).toBe(true)
    expect(isValidQianwenPrefix('Ab12')).toBe(true)
    expect(isValidQianwenPrefix('AbCdEf0123')).toBe(true)
    expect(isValidQianwenPrefix('')).toBe(false)
    expect(isValidQianwenPrefix('AbCdEf01234')).toBe(false)
    expect(isValidQianwenPrefix('音色前缀')).toBe(false)
    expect(isValidQianwenPrefix('a_b')).toBe(false)
    expect(isValidQianwenPrefix('a b')).toBe(false)
    expect(isValidQianwenPrefix(makeQianwenPrefix('cs', '0123456789abcdef'))).toBe(true)
  })
})

describe('千问合成请求体构造', () => {
  it('SpeechSynthesizer 映射语速/音量/音调/采样率/指令/语种提示，不发 SSE 或字幕字段', () => {
    const req = buildQianwenSpeechRequest({
      baseUrl: QIANWEN_DEFAULT_BASE_URL,
      modelId: 'qwen-audio-3.0-tts-flash',
      text: '你好千问',
      voiceId: '',
      config: {
        format: 'mp3',
        speed: 1.25,
        qianwenVolume: 80,
        qianwenPitch: 1.2,
        qianwenSampleRate: 48000,
        qianwenLanguageHint: 'zh',
        qianwenInstruction: '用温柔的语气说',
        aigcWatermark: true,
        enableSubtitle: true
      } as never
    })
    expect(req.url).toBe('https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/audio/tts/SpeechSynthesizer')
    expect(req.method).toBe('POST')
    expect(req.voice).toBe('longanfengyue')
    const body = req.body as { model: string; input: Record<string, unknown> }
    expect(body.model).toBe('qwen-audio-3.0-tts-flash')
    expect(body.input).toMatchObject({
      text: '你好千问',
      voice: 'longanfengyue',
      format: 'mp3',
      sample_rate: 48000,
      volume: 80,
      rate: 1.25,
      pitch: 1.2,
      language_hints: ['zh'],
      instruction: '用温柔的语气说',
      enable_aigc_tag: true
    })
    expect('word_timestamp_enabled' in body.input).toBe(false)
    expect('X-DashScope-SSE' in body).toBe(false)
  })

  it('SpeechSynthesizer 默认值与边界：音量整数化、空指令不发、关闭水印不发 enable_aigc_tag', () => {
    const req = buildQianwenSpeechRequest({
      baseUrl: QIANWEN_DEFAULT_BASE_URL,
      modelId: 'cosyvoice-v3-plus',
      text: '测试',
      voiceId: '',
      config: { qianwenVolume: 66.6, speed: 1, qianwenInstruction: '   ', aigcWatermark: false }
    })
    const input = (req.body as { input: Record<string, unknown> }).input
    expect(input.volume).toBe(67)
    expect(input.sample_rate).toBe(24000)
    expect('instruction' in input).toBe(false)
    expect('enable_aigc_tag' in input).toBe(false)
    expect('language_hints' in input).toBe(false)
    expect(input.voice).toBe('longanyang')
  })

  it('Qwen3-TTS 只发 text/voice/language_type，不泄漏 SpeechSynthesizer 参数', () => {
    const req = buildQianwenSpeechRequest({
      baseUrl: QIANWEN_DEFAULT_BASE_URL,
      modelId: 'qwen3-tts-flash',
      text: 'Hello',
      voiceId: 'Cherry',
      config: {
        format: 'mp3',
        qianwenSampleRate: 48000,
        qianwenVolume: 90,
        speed: 1.5,
        qianwenPitch: 1.4,
        qianwenInstruction: 'cheerful',
        qianwenLanguageType: 'English'
      }
    })
    expect(req.url).toBe('https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation')
    const body = req.body as { model: string; input: Record<string, unknown> }
    expect(body.input).toEqual({ text: 'Hello', voice: 'Cherry', language_type: 'English' })

    const auto = buildQianwenSpeechRequest({
      baseUrl: QIANWEN_DEFAULT_BASE_URL,
      modelId: 'qwen3-tts-flash',
      text: 'a'.repeat(600),
      voiceId: '',
      config: { qianwenLanguageType: 'Auto' }
    })
    expect((auto.body as { input: Record<string, unknown> }).input).toEqual({ text: 'a'.repeat(600), voice: 'Cherry' })
    expect(() =>
      buildQianwenSpeechRequest({
        baseUrl: QIANWEN_DEFAULT_BASE_URL,
        modelId: 'qwen3-tts-flash',
        text: 'a'.repeat(601),
        voiceId: '',
        config: {}
      })
    ).toThrow(/600/)
  })

  it('cosyvoice-v3.5 无 voiceId 时拒绝构造，不拿空音色请求上游', () => {
    expect(() =>
      buildQianwenSpeechRequest({
        baseUrl: QIANWEN_DEFAULT_BASE_URL,
        modelId: 'cosyvoice-v3.5-plus',
        text: '你好',
        voiceId: '',
        config: {}
      })
    ).toThrow(/不支持系统音色/)
  })
})

describe('千问音色复刻与设计请求体', () => {
  it('复刻：voice-enrollment + create_voice；v2 与 4-tts 自动省略 language_hints', () => {
    const supported = buildQianwenCloneCreateBody({
      targetModel: 'cosyvoice-v3-plus',
      audioDataUri: 'data:audio/wav;base64,AAAA',
      prefix: 'myVoice1',
      languageHint: 'zh'
    }) as { model: string; input: Record<string, unknown> }
    expect(supported.model).toBe('voice-enrollment')
    expect(supported.input).toEqual({
      action: 'create_voice',
      target_model: 'cosyvoice-v3-plus',
      prefix: 'myVoice1',
      audio: 'data:audio/wav;base64,AAAA',
      language_hints: ['zh']
    })

    for (const model of ['cosyvoice-v2', 'qwen-audio-4-tts']) {
      expect(qianwenCloneLanguageHintSupported(model)).toBe(false)
      const body = buildQianwenCloneCreateBody({
        targetModel: model,
        audioDataUri: 'data:audio/mpeg;base64,AAAA',
        languageHint: 'zh'
      }) as { input: Record<string, unknown> }
      expect('language_hints' in body.input).toBe(false)
    }

    expect(() =>
      buildQianwenCloneCreateBody({ targetModel: 'qwen3-tts-flash', audioDataUri: 'data:audio/wav;base64,AAAA' })
    ).toThrow(/不支持/)
    expect(() =>
      buildQianwenCloneCreateBody({
        targetModel: 'cosyvoice-v3-plus',
        audioDataUri: 'data:audio/wav;base64,AAAA',
        prefix: '中文前缀'
      })
    ).toThrow(/1～10/)
  })

  it('设计：parameters 位于顶层且 response_format=wav；preview_text 15–200 边界精确', () => {
    const ok15 = buildQianwenDesignCreateBody({
      targetModel: 'cosyvoice-v3.5-plus',
      voicePrompt: '清亮女声',
      previewText: 'a'.repeat(15),
      prefix: 'vd001',
      languageHint: 'en',
      sampleRate: 44100
    }) as Record<string, unknown>
    expect(ok15.parameters).toEqual({ sample_rate: 44100, response_format: 'wav' })
    expect((ok15.input as Record<string, unknown>).language_hints).toEqual(['en'])
    expect(ok15.input).not.toHaveProperty('parameters')

    expect(() =>
      buildQianwenDesignCreateBody({ targetModel: 'cosyvoice-v3.5-plus', voicePrompt: '女声', previewText: 'a'.repeat(14) })
    ).toThrow(/15～200/)
    expect(() =>
      buildQianwenDesignCreateBody({ targetModel: 'cosyvoice-v3.5-plus', voicePrompt: '女声', previewText: 'a'.repeat(201) })
    ).toThrow(/15～200/)
    expect(
      buildQianwenDesignCreateBody({ targetModel: 'cosyvoice-v3.5-plus', voicePrompt: '女声', previewText: 'a'.repeat(200) })
    ).toBeTruthy()
    expect(() =>
      buildQianwenDesignCreateBody({ targetModel: 'cosyvoice-v3.5-plus', voicePrompt: '女'.repeat(501), previewText: 'a'.repeat(20) })
    ).toThrow(/500/)
    expect(() =>
      buildQianwenDesignCreateBody({ targetModel: 'cosyvoice-v2', voicePrompt: '女声', previewText: 'a'.repeat(20) })
    ).toThrow(/不支持/)
  })

  it('query/delete 与响应解析', () => {
    expect(buildQianwenQueryVoiceBody('qw-v1')).toEqual({
      model: 'voice-enrollment',
      input: { action: 'query_voice', voice_id: 'qw-v1' }
    })
    expect(buildQianwenDeleteVoiceBody('qw-v1')).toEqual({
      model: 'voice-enrollment',
      input: { action: 'delete_voice', voice_id: 'qw-v1' }
    })
    expect(parseQianwenSpeechResult({ output: { audio: { url: 'https://oss.example.com/a.wav', data: 'YmE=' } } })).toMatchObject({
      audioUrl: 'https://oss.example.com/a.wav',
      audioBase64: 'YmE='
    })
    expect(parseQianwenCreatedVoice({ output: { voice_id: 'v1', target_model: 'cosyvoice-v3-plus' } })).toEqual({
      voiceId: 'v1',
      targetModel: 'cosyvoice-v3-plus'
    })
    expect(
      parseQianwenDesignResult({
        output: { voice_id: 'v2', target_model: 'cosyvoice-v3.5-plus', preview_audio: { data: 'd2F2' } }
      })
    ).toMatchObject({ voiceId: 'v2', previewBase64: 'd2F2' })
    expect(parseQianwenVoiceStatus({ output: { voice_id: 'v2', status: 'DEPLOYING' } }).status).toBe('DEPLOYING')
  })
})

describe('三节点配置与音色档案解析兼容千问', () => {
  it('parseSpeechConfig 千问独立参数域不受 MiniMax 上限截断，字数上限按模型区分', () => {
    const cfg = parseSpeechConfig(
      JSON.stringify({
        backend: 'qianwen',
        providerId: 'p-qw',
        modelId: 'qwen-audio-3.0-tts-flash',
        voiceId: '',
        format: 'wav',
        speed: 1.3,
        volume: 1,
        pitch: 0,
        qianwenVolume: 85,
        qianwenPitch: 1.8,
        qianwenSampleRate: 48000,
        qianwenLanguageHint: 'zh',
        qianwenLanguageType: 'Auto',
        qianwenInstruction: '  沉稳  '
      })
    )
    expect(cfg.backend).toBe('qianwen')
    expect(cfg.qianwenVolume).toBe(85)
    expect(cfg.qianwenPitch).toBe(1.8)
    expect(cfg.qianwenSampleRate).toBe(48000)
    expect(cfg.qianwenInstruction).toBe('沉稳')
    expect(cfg.enableSubtitle).toBe(false)
    // MiniMax 原有域不变
    expect(speechTextLimit('minimax', 'speech-2.8-turbo')).toBe(SPEECH_TEXT_LIMITS.minimax)
    expect(speechTextLimit('qianwen', 'qwen3-tts-flash')).toBe(600)
    expect(speechTextLimit('qianwen', 'qwen-audio-3.0-tts-flash')).toBe(SPEECH_TEXT_LIMITS.qianwen)
  })

  it('parseTtsConfig / parseVoiceDesignConfig / voice.profile@1 保留千问溯源字段', () => {
    const tts = parseTtsConfig(
      JSON.stringify({
        backend: 'qianwen',
        providerId: 'p-qw',
        modelId: 'cosyvoice-v3.5-plus',
        qianwenLanguageHint: 'zh',
        languageBoost: 'Chinese'
      })
    )
    expect(tts.backend).toBe('qianwen')
    expect(tts.qianwenLanguageHint).toBe('zh')
    expect(tts.languageBoost).toBe('')

    const vd = parseVoiceDesignConfig(
      JSON.stringify({ providerId: 'p-qw', modelId: 'cosyvoice-v3.5-plus', qianwenLanguageHint: 'zh', previewText: 'a'.repeat(20) })
    )
    expect(vd.qianwenLanguageHint).toBe('zh')
    expect(parseVoiceDesignConfig(JSON.stringify({ qianwenLanguageHint: 'ja' })).qianwenLanguageHint).toBe('')

    const profile = parseVoiceProfile({
      voice_id: 'qw_voice_1',
      provider: 'qianwen',
      provider_id: 'conn-1',
      target_model: 'cosyvoice-v3.5-plus',
      status: 'OK'
    })
    expect(profile).toMatchObject({ voice_id: 'qw_voice_1', provider_id: 'conn-1', target_model: 'cosyvoice-v3.5-plus', status: 'OK' })
    expect(validateNodeSchema({ id: 'voice.profile', version: 1 }, profile).ok).toBe(true)
  })

  it('默认试听文本常量自身满足千问 15–200 字约束', () => {
    expect(QIANWEN_DEFAULT_DESIGN_PREVIEW.length).toBeGreaterThanOrEqual(15)
    expect(QIANWEN_DEFAULT_DESIGN_PREVIEW.length).toBeLessThanOrEqual(200)
  })
})

