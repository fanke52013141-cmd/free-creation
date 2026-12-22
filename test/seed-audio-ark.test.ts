import { agentModelProfile, agentModelProfileInput, agentNodeConfigContract } from '../src/shared/agent-access/node-config-fields'
import { HttpValidationAdapter } from '../src/main/model-host/http-validation-adapter'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ARK_AUDIO_MODEL, DEFAULT_SPEECH_CONFIG, parseSpeechConfig } from '../src/shared/speech'
import {
  arkAudioEndpoint,
  arkArtifacts,
  parseArkSubtitle,
  readArkResult,
  buildArkAudioBody
} from '../src/main/gateway/seed-audio-ark'
import { generateSpeechToAsset } from '../src/main/gateway/audio'

const m = vi.hoisted(() => ({
  save: vi.fn(),
  row: vi.fn(),
  read: vi.fn(),
  duration: vi.fn(),
  provider: vi.fn()
}))
vi.mock('../src/main/store/media.repo', () => ({
  getMediaAbsPath: (s: string) => s,
  readMediaBuffer: m.read,
  saveBufferAsset: m.save
}))
vi.mock('../src/main/store/db', () => ({ getDb: () => ({ prepare: () => ({ get: m.row }) }) }))
vi.mock('../src/main/media/video-transform', () => ({ probeMediaDurationMs: m.duration }))
vi.mock('../src/main/gateway/providers.repo', () => ({ getProvider: m.provider }))
vi.mock(
  '../src/main/gateway/factory',
  async () => await import('../src/main/gateway/gateway-error')
)
vi.mock('../src/main/gateway/generation-admission', () => ({
  generationAdmission: { run: (_v: unknown, f: () => unknown) => f() }
}))
const base = 'https://ark.cn-beijing.volces.com/api/v3'
const audio = 'https://ark-acg-cn-beijing.tos-cn-beijing.volces.com/files/result.wav'
const sub = 'https://ark-acg-cn-beijing.tos-cn-beijing.volces.com/files/result.srt'
const cfg = () =>
  parseSpeechConfig(
    JSON.stringify({
      ...DEFAULT_SPEECH_CONFIG,
      backend: 'volc',
      modelId: ARK_AUDIO_MODEL,
      arkMode: 'sound-design'
    })
  )
const input = () => ({
  projectId: 'p',
  providerId: 'v',
  text: '夜雨落在铁皮上，无人声。',
  modelId: ARK_AUDIO_MODEL,
  voiceId: '',
  config: cfg()
})
const wav = Buffer.alloc(64)
wav.write('RIFF')
wav.write('WAVE', 8)
let dir = ''
beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'fc-ark-audio-'))
  m.provider.mockResolvedValue({ id: 'v', specId: 'volc-speech', baseURL: base, apiKey: 'fake' })
  m.read.mockResolvedValue({ buf: Buffer.from('fake wav fixture') })
  m.row.mockReturnValue({ path: 'projects/p/media/ref.wav' })
  m.duration.mockResolvedValue(2500)
  m.save.mockImplementation(async (_p: string, bytes: Buffer) => {
    const path = join(dir, 'out.wav')
    writeFileSync(path, bytes)
    return { id: 'out', path, mime: 'audio/wav' }
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})
describe('Seed Audio 1.5 standalone audio through the speech gateway', () => {
  it('uses the configured Ark endpoint, sends raw sound design text and durably transfers WAV + subtitles', async () => {
    const posts: Record<string, unknown>[] = []
    const downloads: RequestInit[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (url === base + '/contents/generations') {
          expect(init.headers).toMatchObject({ Authorization: 'Bearer fake' })
          posts.push(JSON.parse(String(init.body)))
          return Response.json({
            content: { audios: [{ url: audio }], subtitles: [{ format: 'srt', url: sub }] }
          })
        }
        downloads.push(init)
        return url === audio
          ? new Response(wav)
          : new Response('1\n00:00:00,100 --> 00:00:01,250\n雨。')
      })
    )
    const result = await generateSpeechToAsset({
      ...input(),
      config: { ...cfg(), enableSubtitle: true },
      referenceAudioIds: ['f']
    })
    expect(posts[0]).toMatchObject({
      model: ARK_AUDIO_MODEL,
      output_format: 'wav',
      audio_config: { sample_rate: 44100 },
      content: [
        { type: 'text', text: input().text },
        {
          type: 'audio_url',
          role: 'reference_audio',
          audio_url: {
            url: 'data:audio/wav;base64,' + Buffer.from('fake wav fixture').toString('base64')
          }
        }
      ]
    })
    expect(readFileSync(result.asset.path)).toEqual(wav)
    expect(result.subtitle?.sentences).toEqual([{ start_time: 100, end_time: 1250, text: '雨。' }])
    expect(downloads.every((x) => x.headers === undefined && x.redirect === 'error')).toBe(true)
  })
  it('six references are ordered, speaker consumes a slot; seventh never dispatches', async () => {
    const six = Array.from({ length: 6 }, (_, i) => 'u' + i)
    const speech = { ...cfg(), arkMode: 'speech' as const }
    const req = buildArkAudioBody('新台词', speech, '', six)
    expect(req.content.slice(1).map((c) => ('audio_url' in c ? c.audio_url.url : ''))).toEqual(six)
    expect(req.content[0]).toMatchObject({ text: expect.stringContaining('@音频6') })
    expect(() => buildArkAudioBody('新台词', speech, 'vv', six)).toThrow('最多 6')
    const f = vi.fn()
    vi.stubGlobal('fetch', f)
    await expect(
      generateSpeechToAsset({ ...input(), referenceAudioIds: [...six, 'last'] })
    ).rejects.toThrow()
    expect(f).not.toHaveBeenCalled()
  })
  it.each([0, 1999, 30001])(
    'blocks wrong/unknown reference duration %s before requesting',
    async (ms) => {
      m.duration.mockResolvedValue(ms)
      const f = vi.fn()
      vi.stubGlobal('fetch', f)
      await expect(
        generateSpeechToAsset({ ...input(), referenceAudioIds: ['a'] })
      ).rejects.toThrow()
      expect(f).not.toHaveBeenCalled()
    }
  )
  it.each(['projects/other/media/x.wav', 'projects/p/media/x.pcm'])(
    'rejects missing rights or format: %s',
    async (path) => {
      m.row.mockReturnValue({ path })
      const f = vi.fn()
      vi.stubGlobal('fetch', f)
      await expect(
        generateSpeechToAsset({ ...input(), referenceAudioIds: ['a'] })
      ).rejects.toThrow()
      expect(f).not.toHaveBeenCalled()
    }
  )
  it('rejects 15MiB+1 before request', async () => {
    m.read.mockResolvedValue({ buf: Buffer.alloc(15 * 1024 * 1024 + 1) })
    const f = vi.fn()
    vi.stubGlobal('fetch', f)
    await expect(generateSpeechToAsset({ ...input(), referenceAudioIds: ['a'] })).rejects.toThrow(
      '15 MB'
    )
    expect(f).not.toHaveBeenCalled()
  })
  it('keeps legacy endpoint and defaults distinct; prevents credential rerouting', () => {
    expect(parseArkSubtitle('')).toBeUndefined()
    expect(arkAudioEndpoint(base)).toBe(base + '/contents/generations')
    expect(() => arkAudioEndpoint('https://openspeech.bytedance.com')).toThrow()
    expect(
      parseSpeechConfig(JSON.stringify({ backend: 'volc', modelId: 'seed-audio-1.0' })).sampleRate
    ).toBe(40000)
    expect(cfg().sampleRate).toBe(44100)
  })
  it('never accepts task-id-only results, external download URLs or malformed subtitle timing', () => {
    expect(() => arkArtifacts({ id: 'not-a-completed-audio' })).toThrow()
    expect(() =>
      arkArtifacts({ content: { audios: [{ url: 'https://not-volces.example/out.wav' }] } })
    ).toThrow()
    expect(() => parseArkSubtitle('1\n00:00:03,000 --> 00:00:02,000\nx')).toThrow()
  })
  it('rejects oversized streaming artifacts with no lengths', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(12)))
    )
    await expect(readArkResult(audio, 10)).rejects.toThrow()
  })
})

it('advertises only measured adapter fields in the offline agent contract', async () => {
  const context = agentModelProfileInput.parse({
    provider: 'volc-speech',
    modelId: ARK_AUDIO_MODEL
  })
  expect(agentModelProfile('speech', context)).toMatchObject({
    source: 'offline-adapter-rules',
    availableOptions: { maxReferencesIncludingSpeaker: 6, supportsWaveformContinuation: false }
  })
  expect(agentModelProfile('speech', { ...context, modelId: 'made-up' })).toBeUndefined()
  expect(agentNodeConfigContract('speech')?.schema).toHaveProperty('properties.arkMode')
})

vi.mock('electron', () => ({ app: { isPackaged: false } }))

it('validates the configured model with the Ark protocol, never certifying a task-id-only response', async () => {
  const adapter = new HttpValidationAdapter()
  const req = {
    connection: { id: 'v', name: 'v', baseUrl: base, protocol: 'volcengine' as const, headers: {} },
    model: { id: 'm', name: 'm', modelId: ARK_AUDIO_MODEL, connectionId: 'v', capabilities: [] },
    target: { connectionId: 'v', modelId: 'm', operation: 'speech.synthesize' as const },
    operation: 'speech.synthesize' as const,
    secret: 'fixture-only'
  }
  let ok = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe(base + '/contents/generations')
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-only')
      expect(JSON.parse(String(init.body))).toMatchObject({
        model: ARK_AUDIO_MODEL,
        output_format: 'wav'
      })
      return Response.json(ok ? { content: { audios: [{ url: audio }] } } : { id: 'opaque' })
    })
  )
  expect((await adapter.validate(req)).status).toBe('failed')
  ok = true
  expect((await adapter.validate(req)).status).toBe('verified')
})
