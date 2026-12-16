// @vitest-environment jsdom
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import graph from '../docs/canvas-agent-flow/examples/local-asr-timeline.json'
import { IPC, type AsrTranscribeInput, type TimelineComposeInput } from '../src/shared/contracts'
import { registerMediaIpc } from '../src/main/ipc/media.ipc'
import { probeMedia } from '../src/main/media/media-probe'
import { getMediaAbsPath, listMedia, saveBufferAsset } from '../src/main/store/media.repo'
import { admitHumanTaskSubmission } from '../src/shared/agent-flow/human-task-submission'
import { HumanTaskInstanceSchema } from '../src/shared/agent-flow/node-contracts'
import { FlowGraphSchema, validateFlowGraph } from '../src/shared/agent-flow/flow-graph'
import { mount, projectId, shapeId } from './helpers/agent-flow-minimum-input-fixture'

// Replace Electron transport and the recognizer only. Use the real media handlers,
// SQLite asset index, FFmpeg audio extraction, segmentation, subtitle burn and MP4 registration.
const fixture = vi.hoisted(() => ({
  db: null as Database.Database | null,
  handlers: new Map<string, (event: null, input?: unknown) => unknown>(),
  silent: false,
  chunks: [] as number[]
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: null, input?: unknown) => unknown) =>
      fixture.handlers.set(channel, handler)
  },
  app: { getPath: () => '', getAppPath: () => '' },
  dialog: {},
  clipboard: {},
  shell: {},
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../src/main/store/db', async (original) => ({
  ...(await original<typeof import('../src/main/store/db')>()),
  getDb: () => {
    if (!fixture.db) throw new Error('No isolated database')
    return fixture.db
  }
}))
vi.mock('../src/main/media/asr-sherpa', () => ({
  transcribeChunkWithSherpa: async (pcm: Float32Array) => {
    fixture.chunks.push(pcm.length)
    expect(pcm.some((sample) => Math.abs(sample) > 0.01)).toBe(true)
    if (fixture.silent) return []
    return [{ text: 'CAPTION', start_time: 100, end_time: 450 }]
  }
}))
const ready = ['ffmpeg', 'ffprobe'].every(
  (name) => spawnSync(name, ['-version'], { stdio: 'ignore' }).status === 0
)
const invoke = async (channel: string, input?: unknown) =>
  fixture.handlers.get(channel)!(null, input)
let root = ''
beforeAll(() => registerMediaIpc())
afterEach(() => {
  fixture.db = null
  fixture.chunks.length = 0
  fixture.silent = false
  vi.unstubAllEnvs()
  if (root) rmSync(root, { recursive: true, force: true })
  root = ''
})

it('requires a proven all-join for both the original video and its ASR subtitle', () => {
  const parsed = FlowGraphSchema.parse(graph)
  expect(validateFlowGraph(parsed)).toEqual({ ok: true })
  parsed.nodes.find((node) => node.nodeId === 'cut')!.joinPolicy = 'any'
  expect(validateFlowGraph(parsed)).toMatchObject({
    ok: false,
    errors: expect.arrayContaining([
      expect.objectContaining({ code: 'REQUIRED_SELECTOR_UNREACHABLE' })
    ])
  })
})

async function prepareMedia() {
  root = mkdtempSync(join(tmpdir(), 'af-local-media-graph-'))
  vi.stubEnv('CANVAS_DATA_DIR', root)
  const f = await mount(graph)
  fixture.db = f.db
  const source = join(root, 'source.mp4')
  execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=navy:s=320x180:r=30:d=0.6',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=16000:duration=0.6',
    '-c:v',
    'libx264',
    '-threads',
    '1',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    source
  ])
  const video = await saveBufferAsset(projectId, readFileSync(source), '.mp4', 'fixture')
  const asr: AsrTranscribeInput[] = []
  const renders: TimelineComposeInput[] = []
  Object.assign(window.api, {
    listMedia: (id: string) => invoke(IPC.media.list, id),
    getLocalMediaCapabilities: () => invoke(IPC.media.localCapabilities),
    probeMediaMetadata: (input: unknown) => invoke(IPC.media.probeMetadata, input),
    asrTranscribe: (input: AsrTranscribeInput) => {
      asr.push(input)
      if (input.config.backend !== 'local') throw new Error('No remote ASR in this test')
      return invoke(IPC.media.asrTranscribe, input)
    },
    composeTimeline: (input: TimelineComposeInput) => {
      renders.push(input)
      return invoke(IPC.media.timelineCompose, input)
    }
  })
  const opened = await f.start()
  expect(opened.task.state).toBe('waiting')
  expect(asr).toHaveLength(0)
  expect(renders).toHaveLength(0)
  const card = f.card(shapeId('footage'))
  const wait = HumanTaskInstanceSchema.parse(JSON.parse(String(card.meta.humanTask)))
  const admitted = admitHumanTaskSubmission(card, {
    submissionId: 'submit-video',
    expectedRevision: wait.revision,
    binding: wait.binding,
    value: { kind: 'video', mediaId: video.id }
  })
  if (!admitted.ok) throw new Error(admitted.code)
  card.meta.humanTaskPending = JSON.stringify(admitted.pending)
  return { f, video, asr, renders, advance: () => f.advance(opened.task) }
}

it.skipIf(!ready)(
  'does not silently export or publish either ASR port if no words were recognized',
  async () => {
    fixture.silent = true
    const { f, asr, renders, advance } = await prepareMedia()
    await expect(advance()).rejects.toMatchObject({ code: 'FLOW_EXECUTION_FAILED' })
    const blocked = f.coordinator.store.latest(projectId, f.root)!
    expect(blocked.state).toBe('blocked')
    expect(blocked.children.find((child) => child.nodeId === shapeId('asr'))).toMatchObject({
      state: 'blocked'
    })
    expect(blocked.children.some((child) => child.nodeId === shapeId('cut'))).toBe(false)
    expect(asr).toHaveLength(1)
    expect(fixture.chunks).toHaveLength(1)
    expect(f.requests).toHaveLength(0)
    expect(renders).toHaveLength(0)
    expect(f.assets.list(projectId, shapeId('asr'), 'out-text')).toEqual([])
    expect(f.assets.list(projectId, shapeId('asr'), 'out-subtitle')).toEqual([])
    expect(f.assets.list(projectId, shapeId('cut'), 'out-video')).toEqual([])
    expect(listMedia(projectId)).toHaveLength(1)
  },
  30000
)

it.skipIf(!ready)(
  'runs the typed human video → local ASR → timeline graph and checks the burned frames',
  async () => {
    const { f, video, asr, renders, advance } = await prepareMedia()
    const end = await advance()
    expect(end.task.state).toBe('completed')
    expect(f.requests).toHaveLength(0)
    expect(asr).toMatchObject([
      { kind: 'video', sourceMediaId: video.id, config: { backend: 'local' } }
    ])
    expect(fixture.chunks).toHaveLength(1)
    expect(fixture.chunks[0]).toBeGreaterThanOrEqual(9000)
    expect(renders).toMatchObject([
      { clips: [{ mediaId: video.id }], subtitles: [{ text: 'CAPTION', startMs: 100, endMs: 450 }] }
    ])
    const task = (id: string) =>
      f.observed.find(
        ({ grant, receipt }) =>
          grant.command.targetNodeId === shapeId(id) && receipt.state === 'committed'
      )!
    const original = task('footage').receipt.outputRefs[0]
    const recognized = task('asr')
    const [subtitles, transcript] = recognized.receipt.outputRefs
    expect(subtitles.sourcePortId).toBe('out-subtitle')
    expect(transcript.sourcePortId).toBe('out-text')
    expect(recognized.grant.command.inputs).toEqual([
      { targetPortId: 'in-video', assets: [original] }
    ])
    expect(f.assets.read(projectId, transcript.versionId).value).toEqual({
      kind: 'text',
      text: 'CAPTION'
    })
    const cut = task('cut')
    expect(cut.grant.command.inputs).toHaveLength(2)
    expect(cut.grant.command.inputs).toEqual(
      expect.arrayContaining([
        { targetPortId: 'in-video', assets: [original] },
        { targetPortId: 'in-subtitle', assets: [subtitles] }
      ])
    )
    expect(cut.receipt.outputRefs).toHaveLength(1)
    expect(end.refs).toEqual(cut.receipt.outputRefs)
    const children = f.coordinator.store.latest(projectId, f.root)!.children
    for (const id of ['asr', 'cut']) {
      const child = children.find((item) => item.nodeId === shapeId(id))!
      const accepted = child.professionalDelivery!.binding.subjects.map(({ ref }) => ref)
      expect(accepted).toHaveLength(task(id).receipt.outputRefs.length)
      expect(accepted).toEqual(expect.arrayContaining(task(id).receipt.outputRefs))
    }
    const output = f.assets.read(projectId, end.refs[0].versionId).value
    if (output.kind !== 'video') throw new Error('Expected a completed video')
    expect(output.mediaId).not.toBe(video.id)
    expect(listMedia(projectId)).toHaveLength(2)
    const path = getMediaAbsPath(output.mediaPath)!
    const probe = await probeMedia(path, 'primary')
    expect(probe).toMatchObject({
      ok: true,
      meta: { kind: 'video', width: 640, height: 360, durationMs: 600, hasAudio: true }
    })
    // Probe real pixels, not just the subtitle request. Navy has no bright pixels.
    for (const [time, visible] of [
      ['0.0', false],
      ['0.25', true],
      ['0.53', false]
    ] as const) {
      const frame = execFileSync('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        path,
        '-ss',
        time,
        '-frames:v',
        '1',
        '-threads',
        '1',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'gray',
        'pipe:1'
      ])
      expect(frame.length).toBe(640 * 360)
      const bright = frame.filter((value) => value > 180).length
      if (visible) expect(bright).toBeGreaterThan(30)
      else expect(bright).toBe(0)
    }
  },
  30000
)
