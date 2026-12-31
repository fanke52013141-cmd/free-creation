import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProviderValidationRequest } from '@free-creation/model-runtime'
import { validateQianwenCapability } from '../src/main/model-host/qianwen-validation'
import { emitDomainEvent } from '../src/main/diagnostics/ipc-domain-events'

vi.mock('../src/main/diagnostics/ipc-domain-events', () => ({
  emitDomainEvent: vi.fn()
}))

const BASE = 'https://cn-beijing.maas.qianwenaiapi.com/api/v1'
const CUSTOMIZATION = `${BASE}/services/audio/tts/customization`
const SPEECH_URL = `${BASE}/services/audio/tts/SpeechSynthesizer`
const AUDIO_URL = 'https://oss-cn-beijing.aliyuncs.com/signed-audio.mp3?Signature=abc'
const SECRET = 'sk-test-qianwen-secret-123456'

const AUDIO_BYTES = Buffer.alloc(2048, 7)
const PREVIEW_BASE64 = Buffer.alloc(512, 3).toString('base64')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function requestFor(operation: string, modelId: string, overrides: Partial<ProviderValidationRequest> = {}): ProviderValidationRequest {
  return {
    connection: {
      id: 'conn-qw',
      name: '千问北京',
      protocol: 'qianwen',
      baseUrl: BASE,
      enabled: true,
      createdAt: '',
      updatedAt: ''
    },
    model: {
      id: 'def-1',
      connectionId: 'conn-qw',
      name: modelId,
      modelId,
      enabled: true,
      capabilities: [{ operation, asynchronous: operation !== 'speech.synthesize', streaming: false, acceptedAssetKinds: [], producedAssetKinds: ['audio'], controls: {} }],
      validation: {},
      metadata: {}
    } as unknown as ProviderValidationRequest['model'],
    operation,
    secret: SECRET,
    ...overrides
  } as ProviderValidationRequest
}

describe('validateQianwenCapability', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    vi.mocked(emitDomainEvent).mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('非 qianwen 协议或越界操作/非支持型号/新加坡设计：提交前 unsupported 且零网络请求', async () => {
    expect((await validateQianwenCapability(requestFor('speech.synthesize', 'qwen-audio-3.0-tts-flash', {
      connection: { ...requestFor('speech.synthesize', 'x').connection, protocol: 'minimax' }
    }))).status).toBe('unsupported')

    expect((await validateQianwenCapability(requestFor('speech.synthesize', 'cosyvoice-v3-plus-live'))).status).toBe('unsupported')
    expect((await validateQianwenCapability(requestFor('voice.design', 'cosyvoice-v2'))).status).toBe('unsupported')
    expect((await validateQianwenCapability(requestFor('voice.design', 'qwen-audio-4-tts'))).status).toBe('unsupported')
    expect((await validateQianwenCapability(requestFor('voice.clone', 'qwen3-tts-flash'))).status).toBe('unsupported')
    expect((await validateQianwenCapability(requestFor('voice.design', 'cosyvoice-v3.5-plus', {
      connection: { ...requestFor('voice.design', 'x').connection, baseUrl: 'https://ap-southeast-1.maas.qianwenaiapi.com/api/v1' }
    }))).status).toBe('unsupported')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(emitDomainEvent).not.toHaveBeenCalled()
  })

  it('speech.synthesize 有系统音色：真实 POST 合成 + 无 Authorization 头下载 OSS 音频，产出一对域事件', async () => {
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url === SPEECH_URL) {
        expect(init.headers).toMatchObject({ Authorization: `Bearer ${SECRET}` })
        expect((init.headers as Record<string, string>)['X-DashScope-SSE']).toBeUndefined()
        expect(init.redirect).toBe('error')
        const body = JSON.parse(String(init.body)) as { model: string; input: Record<string, unknown> }
        expect(body.model).toBe('qwen-audio-3.0-tts-flash')
        expect(body.input.voice).toBe('longanfengyue')
        return jsonResponse({ output: { audio: { url: AUDIO_URL } } })
      }
      if (url === AUDIO_URL) {
        expect(init.method).toBe('GET')
        expect(init.headers).toBeUndefined()
        expect(init.redirect).toBe('error')
        return new Response(new Uint8Array(AUDIO_BYTES), { status: 200 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const finding = await validateQianwenCapability(requestFor('speech.synthesize', 'qwen-audio-3.0-tts-flash'))
    expect(finding.status).toBe('verified')
    expect(emitDomainEvent).toHaveBeenCalledTimes(2)
    expect(vi.mocked(emitDomainEvent).mock.calls[0]?.[0]).toBe('model.request.started')
    expect(vi.mocked(emitDomainEvent).mock.calls[1]?.[0]).toBe('model.request.completed')
  })

  it('speech.synthesize 对 Qwen3-TTS 命中 multimodal-generation 端点且 body 不带 volume/rate', async () => {
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.endsWith('/services/aigc/multimodal-generation/generation')) {
        const body = JSON.parse(String(init.body)) as { input: Record<string, unknown> }
        expect(body.input).toEqual({ text: expect.any(String), voice: 'Cherry' })
        return jsonResponse({ output: { audio: { data: AUDIO_BYTES.toString('base64') } } })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    const finding = await validateQianwenCapability(requestFor('speech.synthesize', 'qwen3-tts-flash'))
    expect(finding.status).toBe('verified')
  })

  it('speech.synthesize 对 cosyvoice-v3.5 无系统音色型号：临时设计音色 → 轮询 OK → 真实合成 → finally 自动 delete_voice', async () => {
    const calledActions: string[] = []
    let createdVoice = ''
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url === CUSTOMIZATION) {
        const body = JSON.parse(String(init.body)) as { input: { action: string; voice_id?: string; target_model?: string } }
        calledActions.push(body.input.action)
        if (body.input.action === 'create_voice') {
          expect(body.input.target_model).toBe('cosyvoice-v3.5-plus')
          return jsonResponse({ output: { voice_id: 'temp-design-voice-1', target_model: 'cosyvoice-v3.5-plus', preview_audio: { data: PREVIEW_BASE64 } } })
        }
        if (body.input.action === 'query_voice') {
          return jsonResponse({ output: { voice_id: 'temp-design-voice-1', status: 'OK' } })
        }
        if (body.input.action === 'delete_voice') {
          createdVoice = body.input.voice_id ?? ''
          return jsonResponse({ output: {} })
        }
      }
      if (url === SPEECH_URL) {
        const body = JSON.parse(String(init.body)) as { input: { voice: string } }
        expect(body.input.voice).toBe('temp-design-voice-1')
        return jsonResponse({ output: { audio: { data: AUDIO_BYTES.toString('base64') } } })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const finding = await validateQianwenCapability(requestFor('speech.synthesize', 'cosyvoice-v3.5-plus'))
    expect(finding.status).toBe('verified')
    expect(finding.message).toContain('临时验证音色已自动清理')
    expect(finding.message).toContain('无系统音色')
    expect(calledActions).toEqual(['create_voice', 'query_voice', 'delete_voice'])
    expect(createdVoice).toBe('temp-design-voice-1')
  })

  it('speech.synthesize 临时音色合成失败（HTTP 400）时也清理临时音色，且密钥脱敏', async () => {
    const actions: string[] = []
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url === CUSTOMIZATION) {
        const body = JSON.parse(String(init.body)) as { input: { action: string } }
        actions.push(body.input.action)
        if (body.input.action === 'create_voice')
          return jsonResponse({ output: { voice_id: 'temp-fail-voice', preview_audio: { data: PREVIEW_BASE64 } } })
        if (body.input.action === 'query_voice') return jsonResponse({ output: { status: 'OK' } })
        return jsonResponse({ output: {} })
      }
      if (url === SPEECH_URL) {
        return jsonResponse({ message: `invalid voice for key ${SECRET}` }, 400)
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    const finding = await validateQianwenCapability(requestFor('speech.synthesize', 'cosyvoice-v3.5-plus'))
    expect(finding.status).toBe('failed')
    expect(actions).toEqual(['create_voice', 'query_voice', 'delete_voice'])
    expect(finding.message).not.toContain(SECRET)
    expect(emitDomainEvent).toHaveBeenLastCalledWith('model.request.failed', expect.any(String), expect.objectContaining({ status: 'failed' }))
  })

  it('voice.design：真实创建并解码 Base64 试听音频，结束后 delete_voice 清理临时音色', async () => {
    const actions: string[] = []
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      expect(url).toBe(CUSTOMIZATION)
      const body = JSON.parse(String(init.body)) as { input: { action: string } }
      actions.push(body.input.action)
      if (body.input.action === 'create_voice') {
        return jsonResponse({
          output: {
            voice_id: 'vd-temp-1',
            target_model: 'cosyvoice-v3.5-flash',
            preview_audio: { data: PREVIEW_BASE64, format: 'wav' }
          }
        })
      }
      if (body.input.action === 'delete_voice') return jsonResponse({ output: {} })
      throw new Error(`Unexpected action: ${body.input.action}`)
    })
    const finding = await validateQianwenCapability(requestFor('voice.design', 'cosyvoice-v3.5-flash'))
    expect(finding.status).toBe('verified')
    expect(actions).toEqual(['create_voice', 'delete_voice'])
  })

  it('voice.design 清理临时音色失败时在回执中如实提示用户手动清理', async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { input: { action: string } }
      if (body.input.action === 'create_voice') {
        return jsonResponse({ output: { voice_id: 'vd-temp-2', preview_audio: { data: PREVIEW_BASE64 } } })
      }
      return jsonResponse({ message: 'server error' }, 500)
    })
    const finding = await validateQianwenCapability(requestFor('voice.design', 'cosyvoice-v3.5-plus'))
    expect(finding.status).toBe('verified')
    expect(finding.message).toContain('临时音色清理未成功')
  })

  it('voice.clone：样本合成 → 下载样本（无鉴权头）→ create_voice → 轮询 OK → 克隆音色合成 → 清理', async () => {
    vi.useFakeTimers()
    const sequence: string[] = []
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      if (url === SPEECH_URL) {
        const body = JSON.parse(String(init.body)) as { input: { voice: string } }
        sequence.push(`synth:${body.input.voice === 'longanfengyue' ? 'sample' : 'cloned'}`)
        return jsonResponse({ output: { audio: { url: AUDIO_URL } } })
      }
      if (url === AUDIO_URL) {
        sequence.push('download')
        expect(init.headers).toBeUndefined()
        return new Response(new Uint8Array(Buffer.alloc(8192, 9)), { status: 200 })
      }
      if (url === CUSTOMIZATION) {
        const body = JSON.parse(String(init.body)) as { model: string; input: { action: string; audio?: string } }
        sequence.push(body.input.action)
        if (body.input.action === 'create_voice') {
          expect(body.model).toBe('voice-enrollment')
          expect(body.input.audio?.startsWith('data:audio/mpeg;base64,')).toBe(true)
          return jsonResponse({ output: { voice_id: 'cloned-voice-x' } })
        }
        if (body.input.action === 'query_voice') return jsonResponse({ output: { status: 'OK' } })
        if (body.input.action === 'delete_voice') return jsonResponse({ output: {} })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const pending = validateQianwenCapability(requestFor('voice.clone', 'qwen-audio-3.0-tts-flash'))
    await vi.advanceTimersByTimeAsync(2100)
    const finding = await pending
    expect(finding.status).toBe('verified')
    expect(sequence).toEqual(['synth:sample', 'download', 'create_voice', 'query_voice', 'synth:cloned', 'download', 'delete_voice'])
    vi.useRealTimers()
  })

  it('beforeSubmit 抛出 PROVIDER_DRIFTED 时原样抛出，不伪装为验证 failed 也不发 failed 域事件', async () => {
    const beforeSubmit = vi.fn(async () => {
      throw Object.assign(new Error('config changed'), { code: 'PROVIDER_DRIFTED' })
    })
    await expect(
      validateQianwenCapability(requestFor('voice.design', 'cosyvoice-v3.5-plus', { beforeSubmit } as Partial<ProviderValidationRequest>))
    ).rejects.toMatchObject({ code: 'PROVIDER_DRIFTED' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(vi.mocked(emitDomainEvent).mock.calls.map((c) => c[0])).toEqual(['model.request.started'])
  })
})
