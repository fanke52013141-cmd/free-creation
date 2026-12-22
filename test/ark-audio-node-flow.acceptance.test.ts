// @vitest-environment jsdom
// Production workflow, speech gateway/admission and ASR (including real FFmpeg).
// Mocked boundaries: tldraw host, IPC transport, media index, credentials and network responses.
import { beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { SpeechGenerateInput, AsrTranscribeInput } from '@shared/contracts'
import type { ProviderSummary } from '@shared/types'
import { ARK_AUDIO_MODEL, parseSpeechConfig } from '@shared/speech'
import { projectSpeechOutputs } from '@shared/engine/deterministic-projections'
import { runNodeManually, runWorkflow } from '@renderer/engine/executor'
import { generateSpeechToAsset } from '../src/main/gateway/audio'
import { runAsrTranscribe } from '../src/main/media/asr-service'
import { registerAllNodeTypes } from './helpers/registerNodes'
import {
  approveAllConfirms,
  bindSaveCoordinator,
  buildFlowEditor,
  installWindowApi,
  localCapabilitiesOk,
  modelCatalogApi,
  resetEnginePhase,
  runStateOf,
  type FlowNodeInit,
  type FlowEdgeInit
} from './helpers/flowHarness'

const deps = vi.hoisted(() => ({
  row: vi.fn(),
  read: vi.fn(),
  save: vi.fn(),
  abs: vi.fn(),
  provider: vi.fn(),
  providers: vi.fn()
}))
vi.mock('../src/main/store/media.repo', () => ({
  getMediaAbsPath: deps.abs,
  readMediaBuffer: deps.read,
  saveBufferAsset: deps.save
}))
vi.mock('../src/main/store/db', () => ({ getDb: () => ({ prepare: () => ({ get: deps.row }) }) }))
vi.mock('../src/main/gateway/providers.repo', () => ({
  getProvider: deps.provider,
  listProviders: deps.providers
}))
vi.mock(
  '../src/main/gateway/factory',
  async () => await import('../src/main/gateway/gateway-error')
)
// Native offline models are not involved in Flash ASR; exercise the documented no-VAD fallback.
vi.mock('../src/main/media/vad-silero', () => ({
  SILERO_VAD_FRAME_MS: 32,
  sileroVadAvailable: async () => ({ available: false, message: 'fixture' }),
  detectSpeechProbabilities: () => {
    throw Error('unexpected VAD')
  }
}))
vi.mock('../src/main/media/asr-sherpa', () => ({
  transcribeChunkWithSherpa: () => {
    throw Error('unexpected offline ASR')
  }
}))
vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/no-bundled-vad-required' }
}))
const base = 'https://ark.cn-beijing.volces.com/api/v3'
const publicAsset = 'https://ark-output.tos-cn-beijing.volces.com/'
const openSpeech = 'https://openspeech.bytedance.com'
const provider: ProviderSummary = {
  id: 'ark',
  name: 'Ark',
  specId: 'volc-speech',
  baseURL: base,
  createdAt: 0,
  hasApiKey: true,
  models: [
    { id: ARK_AUDIO_MODEL, name: 'Ark', modality: 'audio', operations: ['speech.synthesize'] }
  ]
}
const cfg = (mode: 'speech' | 'sound-design') => ({
  backend: 'volc',
  modelId: ARK_AUDIO_MODEL,
  providerId: 'ark',
  arkMode: mode,
  enableSubtitle: false,
  voiceId: ''
})
const input = (text: string): SpeechGenerateInput => ({
  projectId: 'p',
  modelId: ARK_AUDIO_MODEL,
  providerId: 'ark',
  voiceId: '',
  text,
  config: parseSpeechConfig(JSON.stringify(cfg('sound-design')))
})
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const testIfFfmpeg = it.runIf(
  (() => {
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
      execFileSync('ffprobe', ['-version'], { stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  })()
)
let dir = '',
  wave: Buffer,
  seq = 0
const rows = new Map<string, { id: string; path: string; mime: string }>()
const undo: Array<() => void> = []
beforeAll(registerAllNodeTypes)
beforeEach(() => {
  resetEnginePhase()
  bindSaveCoordinator('p')
  undo.push(approveAllConfirms())
  dir = mkdtempSync(join(tmpdir(), 'fc-ark-flow-'))
  seq = 0
  rows.clear()
  // Non-silent mono PCM with a valid header, 2.5s at 44.1kHz.
  const n = 110250
  wave = Buffer.alloc(44 + 2 * n)
  wave.write('RIFF')
  wave.writeUInt32LE(wave.length - 8, 4)
  wave.write('WAVEfmt ', 8)
  wave.writeUInt32LE(16, 16)
  wave.writeUInt16LE(1, 20)
  wave.writeUInt16LE(1, 22)
  wave.writeUInt32LE(44100, 24)
  wave.writeUInt32LE(88200, 28)
  wave.writeUInt16LE(2, 32)
  wave.writeUInt16LE(16, 34)
  wave.write('data', 36)
  wave.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) wave.writeInt16LE(Math.round(1000 * Math.sin(i / 16)), 44 + 2 * i)
  deps.abs.mockImplementation((p) => join(dir, p))
  deps.row.mockImplementation((id) => rows.get(id))
  deps.read.mockImplementation(async (id) => ({ buf: readFileSync(join(dir, rows.get(id)!.path)) }))
  deps.save.mockImplementation(async (p, b, ext) => {
    const id = 'm' + ++seq,
      path = 'projects/' + p + '/media/' + id + ext
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), b)
    const row = { id, path, mime: 'audio/wav' }
    rows.set(id, row)
    return row
  })
  const asr = { ...provider, id: 'asr', name: 'OpenSpeech', baseURL: openSpeech }
  deps.providers.mockResolvedValue([provider, asr])
  deps.provider.mockImplementation(async (id) => ({
    ...(id === 'asr' ? asr : provider),
    apiKey: id === 'asr' ? 'test-asr' : 'test-ark'
  }))
})
afterEach(() => {
  while (undo.length) undo.pop()!()
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})
type WireBody = {
  model: string
  content: { type: string; text?: string; audio_url?: { url: string } }[]
}
function transport(post: (body: WireBody) => Promise<Response>, asr?: (audio: Buffer) => void) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (raw: string, init: RequestInit) => {
      if (raw === base + '/contents/generations') {
        expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-ark')
        return post(JSON.parse(String(init.body)))
      }
      if (raw === publicAsset + 'gen.wav') {
        expect(init.headers).toBeUndefined()
        return new Response(new Uint8Array(wave))
      }
      if (raw === openSpeech + '/api/v3/auc/bigmodel/recognize/flash') {
        const b = JSON.parse(String(init.body))
        const pcm = Buffer.from(b.audio.data, 'base64')
        asr?.(pcm)
        return Response.json({
          result: { utterances: [{ text: '溪水', start_time: 0, end_time: 1000 }] }
        })
      }
      throw Error('unexpected outgoing URL')
    })
  )
}
const artifact = () => Response.json({ content: { audios: [{ url: publicAsset + 'gen.wav' }] } })
function bridge() {
  undo.push(
    installWindowApi({
      ...modelCatalogApi({
        'speech.synthesize': {
          providerId: 'ark',
          modelId: ARK_AUDIO_MODEL,
          modelKey: 'ark::' + ARK_AUDIO_MODEL
        }
      }),
      getLocalMediaCapabilities: async () => localCapabilitiesOk(),
      gateway: {
        speechGenerate: async (i: SpeechGenerateInput) => {
          try {
            return { ok: true, data: await generateSpeechToAsset(i) }
          } catch (e) {
            return { ok: false, error: { code: 'TEST_WIRE', message: String(e) } }
          }
        }
      },
      asrTranscribe: async (i: AsrTranscribeInput) => {
        try {
          return {
            ok: true,
            data: await runAsrTranscribe(i, {
              sourcePath: join(dir, rows.get(i.sourceMediaId!)!.path)
            })
          }
        } catch (e) {
          return { ok: false, error: { code: 'TEST_ASR', message: String(e) } }
        }
      }
    })
  )
}
const nodes: FlowNodeInit[] = [
  { id: 'txt', nodeType: 'text', text: '细雨声，没有旁白。' },
  { id: 'sound', nodeType: 'speech', config: cfg('sound-design') },
  { id: 'speech', nodeType: 'speech', config: cfg('speech'), text: '溪水' },
  { id: 'asr', nodeType: 'asr-subtitle', config: { backend: 'volc-flash' } },
  { id: 'out', nodeType: 'text' }
]
const edges: FlowEdgeInit[] = [
  { from: 'txt', fromPort: 'out-text', to: 'sound', toPort: 'in-text' },
  { from: 'sound', fromPort: 'out-audio', to: 'speech', toPort: 'in-audio' },
  { from: 'speech', fromPort: 'out-audio', to: 'asr', toPort: 'in-audio' },
  { from: 'asr', fromPort: 'out-text', to: 'out', toPort: 'in-text' }
]
testIfFfmpeg(
  'text → sound design → referenced speech → actual FFmpeg/OpenSpeech adapter → text; restores media references from disk',
  async () => {
    const calls: WireBody[] = [],
      pcm: Buffer[] = []
    transport(
      async (b) => {
        calls.push(b)
        return artifact()
      },
      (bytes) => pcm.push(bytes)
    )
    bridge()
    const graph = buildFlowEditor(nodes, edges),
      outcome = await runWorkflow(graph.editor, 'p', [provider])
    const statuses = Object.fromEntries(nodes.map((n) => [n.id, runStateOf(graph.node(n.id))]))
    expect(outcome, JSON.stringify(statuses)).toBe('completed')
    expect(nodes.map((n) => statuses[n.id].run)).toEqual(nodes.map(() => 'success'))
    expect(calls).toHaveLength(2)
    expect(calls[0].content).toEqual([{ type: 'text', text: nodes[0].text }])
    expect(calls[1].content[0].text).toContain('@音频1')
    expect(calls[1].content[1].audio_url?.url).toEqual(
      'data:audio/wav;base64,' + wave.toString('base64')
    )
    expect(pcm).toHaveLength(1)
    expect(pcm[0].readUInt32LE(24)).toBe(16000)
    expect(statuses.out.result).toMatchObject({ text: '溪水' })
    const snapshot = nodes.map((n) => ({
      ...n,
      config: graph.node(n.id)!.props.config,
      meta: graph.node(n.id)!.meta
    }))
    const json = join(dir, 'canvas.json')
    writeFileSync(json, JSON.stringify({ nodes: snapshot, edges }))
    const restored = JSON.parse(readFileSync(json, 'utf8'))
    const reopened = buildFlowEditor(restored.nodes, restored.edges)
    expect(projectSpeechOutputs(reopened.node('speech')!)).toMatchObject({
      'out-audio': { mediaId: 'm2' }
    })
    expect(
      createHash('sha256')
        .update(readFileSync(join(dir, rows.get('m2')!.path)))
        .digest('hex')
    ).toBe(createHash('sha256').update(wave).digest('hex'))
    expect(runStateOf(reopened.node('out')).result).toMatchObject({ text: '溪水' })
    expect(calls).toHaveLength(2)
  },
  30000
)
it('isolates upstream error and retry, never dispatches downstream ASR after a failed generation', async () => {
  let tries = 0,
    asrHits = 0
  transport(
    async () =>
      ++tries === 1 ? new Response('temporarily unavailable', { status: 503 }) : artifact(),
    () => {
      asrHits++
    }
  )
  bridge()
  const g = buildFlowEditor(
    [
      { id: 's', nodeType: 'speech', text: '风声', config: cfg('sound-design') },
      { id: 'asr', nodeType: 'asr-subtitle', config: { backend: 'volc-flash' } }
    ],
    [{ from: 's', to: 'asr', fromPort: 'out-audio', toPort: 'in-audio' }]
  )
  expect(await runWorkflow(g.editor, 'p', [provider])).toBe('failed')
  expect(tries).toBe(1)
  expect(rows.size).toBe(0)
  expect(asrHits).toBe(0)
  expect((await runNodeManually(g.editor, 'p', [provider], g.node('s')!.id)).status).toBe('skipped')
  expect(tries).toBe(1) // unknown remote outcome: never retry silently
  expect(
    (
      await runNodeManually(
        g.editor,
        'p',
        [provider],
        g.node('s')!.id,
        undefined,
        undefined,
        undefined,
        { requestInputs: async () => [] }
      )
    ).status
  ).toBe('done')
  expect(tries).toBe(2)
  expect(rows.size).toBe(1)
}, 20000)
it('Ark gateway holds two slots; cancelling the queued fourth request never sends its text or creates media', async () => {
  let release!: () => void,
    active = 0,
    peak = 0
  const ready = new Promise<void>((r) => (release = r)),
    arrived: string[] = []
  transport(async (b) => {
    arrived.push(b.content[0].text!)
    peak = Math.max(peak, ++active)
    await ready
    active--
    return artifact()
  })
  const cancel = new AbortController()
  const runs = ['A', 'B', 'C', 'D'].map((text, i) =>
    generateSpeechToAsset(input(text), undefined, i === 3 ? cancel.signal : undefined)
  )
  const all = Promise.allSettled(runs)
  try {
    await vi.waitFor(() => expect(arrived).toEqual(['A', 'B']), { timeout: 3000 })
    cancel.abort()
    await delay(1)
  } finally {
    release()
  }
  const outcomes = await all
  expect(outcomes.map((x) => x.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'rejected'])
  expect(arrived).toEqual(['A', 'B', 'C'])
  expect(peak).toBe(2)
  expect(rows.size).toBe(3)
})

it('sound-design single-node entry measures Unicode code points at the 10,000-character contract', async () => {
  const posts: WireBody[] = []
  transport(async (body) => {
    posts.push(body)
    return artifact()
  })
  bridge()
  const text = '🌧'.repeat(10000)
  const g = buildFlowEditor([{ id: 's', nodeType: 'speech', text, config: cfg('sound-design') }])
  expect((await runNodeManually(g.editor, 'p', [provider], g.node('s')!.id)).status).toBe('done')
  expect(posts[0].content[0].text).toBe(text)
  g.node('s')!.props.text = text + 'a'
  expect((await runNodeManually(g.editor, 'p', [provider], g.node('s')!.id)).status).toBe('failed')
  expect(posts).toHaveLength(1)
  g.node('s')!.props.config = JSON.stringify(cfg('speech'))
  g.node('s')!.props.text = '水'.repeat(10000)
  expect((await runNodeManually(g.editor, 'p', [provider], g.node('s')!.id)).status).toBe('failed')
  expect(posts).toHaveLength(1) // prompt overflows when the reading instruction is added
}, 20000)
