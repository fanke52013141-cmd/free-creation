// @vitest-environment jsdom
// Actual imported .canvasflow files, production tldraw editor, renderer runner, media IPC handlers,
// SQLite/project store and FFmpeg. Only Electron transport / optional inference are substituted.
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Editor, createTLStore, defaultBindingUtils, defaultTools, defaultShapeUtils } from 'tldraw'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { NodeCardUtil, type NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { repairTldrawSnapshot } from '@renderer/canvas/tldrawSnapshotRepair'
import { runWorkflow } from '@renderer/engine/executor'
import { getOfficialFlowTemplate } from '@shared/official-flows'
import { addNodeLibraryEntry } from '@renderer/canvas/node-library'
import { deriveGraph, createEdge } from '@renderer/canvas/graph'
import { installWindowApi, resetEnginePhase, runStateOf } from './helpers/flowHarness'
import { parseMediaResultCollection } from '@shared/engine/values'
import { closeDb } from '../src/main/store/db'
import { createProject, openProject, saveProject } from '../src/main/store/projects.repo'
import { getMediaAbsPath, importMedia } from '../src/main/store/media.repo'
import { importCanvasStructure } from '../src/main/store/canvas-structure-transfer'
import { IPC } from '@shared/contracts'
import { registerMediaIpc } from '../src/main/ipc/media.ipc'

type Handler = (event: object, ...args: unknown[]) => unknown
const fx = vi.hoisted(() => ({ handlers: new Map<string, Handler>(), pcmMs: [] as number[] }))
vi.mock('../src/main/security/license/business-ipc', () => ({
  ipcMain: { handle: (ch: string, f: Handler) => fx.handlers.set(ch, f) }
}))
vi.mock('../src/main/media/vad-silero', () => ({
  SILERO_VAD_FRAME_MS: 32,
  sileroVadAvailable: async () => ({ available: false, message: 'optional VAD not installed' })
}))
vi.mock('../src/main/media/asr-sherpa', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/media/asr-sherpa')>()),
  transcribeChunkWithSherpa: async (
    samples: Float32Array,
    opts: { language: string; chunkOffsetMs: number; chunkDurationMs: number }
  ) => {
    expect(opts.language).toBe('zh')
    expect(samples.length).toBeGreaterThan(24000)
    expect(samples.some((v) => Math.abs(v) > 0.01)).toBe(true)
    fx.pcmMs.push(opts.chunkDurationMs)
    return [{ text: '测试字幕', start_time: 300, end_time: 1100 }]
  }
}))
const dir = mkdtempSync(join(tmpdir(), 'fc-short-three-')),
  previous = process.env.CANVAS_DATA_DIR
let restoreApi = () => {}
function ff(args: string[]) {
  return execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args], {
    maxBuffer: 32 * 1024 * 1024
  })
}
function probe(path: string) {
  return JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], {
      encoding: 'utf8'
    })
  )
}
function frame(path: string, t: number, filter: string) {
  return ff([
    '-ss',
    String(t),
    '-i',
    path,
    '-vf',
    filter,
    '-frames:v',
    '1',
    '-threads',
    '1',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    '-'
  ])
}
function openEditor(snapshot?: unknown) {
  const shapeUtils = [
    ...defaultShapeUtils.filter((u) => u.type !== 'arrow'),
    CarrierArrowUtil,
    NodeCardUtil
  ]
  const editor = new Editor({
    store: createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils }),
    shapeUtils,
    bindingUtils: defaultBindingUtils,
    tools: defaultTools,
    initialState: 'select',
    getContainer: () => document.createElement('div')
  })
  if (snapshot)
    editor.store.loadStoreSnapshot(
      editor.store.migrateSnapshot(repairTldrawSnapshot(snapshot) as never)
    )
  return editor
}
function bindApi() {
  registerMediaIpc()
  const map: Record<string, string> = {
    getLocalMediaCapabilities: 'localCapabilities',
    extractVideoFrame: 'videoFrame',
    clipVideo: 'videoClip',
    extractVideoAudio: 'videoAudio',
    silenceTrim: 'silenceTrim',
    composeTimeline: 'timelineCompose',
    asrTranscribe: 'asrTranscribe',
    probeMediaMetadata: 'probeMetadata',
    listMedia: 'list',
    saveArtifactRecipe: 'saveRecipe'
  }
  const api: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
  for (const [name, key] of Object.entries(map)) {
    const f = fx.handlers.get(IPC.media[key as keyof typeof IPC.media])
    if (!f) throw Error('Missing IPC ' + key)
    api[name] = (...args: unknown[]) => Promise.resolve(f({}, ...args))
  }
  return installWindowApi(api)
}
beforeAll(() => {
  process.env.CANVAS_DATA_DIR = dir
  registerAllNodeTypes()
  restoreApi = bindApi()
  ff([
    '-f',
    'lavfi',
    '-i',
    'color=red:size=320x180:rate=25:duration=9',
    '-f',
    'lavfi',
    '-i',
    'aevalsrc=if(between(t\\,4\\,6)\\,0\\,0.25*sin(2*PI*440*t)):s=48000:d=9',
    '-vf',
    "drawbox=x=0:y=0:w=iw:h=ih:color=blue:t=fill:enable='gte(t,3.5)'",
    '-c:v',
    'libx264',
    '-threads',
    '1',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    join(dir, 'source.mp4')
  ])
  ff([
    '-f',
    'lavfi',
    '-i',
    'color=black:size=320x180:rate=25:duration=2',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=2:sample_rate=48000',
    '-c:v',
    'libx264',
    '-threads',
    '1',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    join(dir, 'asr.mp4')
  ])
}, 90000)
beforeEach(() => {
  resetEnginePhase()
  fx.pcmMs.length = 0
})
afterAll(() => {
  restoreApi()
  closeDb()
  if (previous) process.env.CANVAS_DATA_DIR = previous
  else delete process.env.CANVAS_DATA_DIR
  rmSync(dir, { recursive: true, force: true })
})
const templates = readdirSync(resolve('docs/examples/short-media-flows'))
  .filter((p) => p.endsWith('.canvasflow'))
  .sort()
function importTemplate(index: number) {
  const path = resolve('docs/examples/short-media-flows', templates[index])
  const meta = importCanvasStructure(path),
    file = openProject(meta.id)!
  expect(file.nodes).toHaveLength(3)
  const ed = openEditor(file.tldrawSnapshot),
    graph = deriveGraph(ed)
  const unpack = (edges: typeof graph.edges) =>
    edges.map((v) => [v.from.nodeId, v.from.portId, v.to.nodeId, v.to.portId].join(':')).sort()
  expect(unpack(graph.edges)).toEqual(unpack(file.edges))
  expect(graph.edges).toHaveLength(index === 2 ? 3 : 2)
  return { id: meta.id, ed, file, ids: file.nodes.map((n) => n.id as never) }
}
const mediaDefaults = [
  'official-video-clip-cover-v1',
  'official-speech-trim-v1',
  'official-burn-subtitles-v1'
]
function insertOfficialTemplate(index: number) {
  const entry = getOfficialFlowTemplate(mediaDefaults[index])
  if (!entry) throw Error('Missing official media flow: ' + mediaDefaults[index])
  const { id } = createProject('隔离验收：' + entry.name)
  const ed = openEditor()
  const inserted = addNodeLibraryEntry(ed, entry)
  expect(inserted.error).toBeUndefined()
  expect(inserted.nodeIds).toHaveLength(3)
  expect(inserted.skippedEdges).toBe(0)
  expect(deriveGraph(ed).edges).toHaveLength(index === 2 ? 3 : 2)
  return { id, ed, ids: inserted.nodeIds as never[] }
}
async function attach(id: string, ed: Editor, sourceNode: never, src: string) {
  const input = await importMedia(id, join(dir, src))
  if (!input.ok) throw Error(input.reason)
  const asset = input.asset
  ed.updateShape({
    id: sourceNode,
    type: 'node-card',
    props: { mediaId: asset.id, mediaPath: asset.path, mediaMime: asset.mime }
  })
}
function status(ed: Editor, id: never) {
  return runStateOf(ed.getShape<NodeCardShape>(id))
}
function output(ed: Editor, id: never) {
  const out = parseMediaResultCollection(
    ed.getShape<NodeCardShape>(id)?.meta.nodeResult ?? ''
  )?.results.at(-1)
  if (!out) throw Error(JSON.stringify(status(ed, id)))
  return out
}
function persistCloseRead(id: string, ed: Editor, nodeId: never, mediaId: string) {
  const snapshot = ed.store.getStoreSnapshot('document'),
    graph = deriveGraph(ed)
  expect(saveProject({ id, tldrawSnapshot: snapshot, graph })).toBeTruthy()
  ed.dispose()
  closeDb()
  const reopened = openProject(id)!
  const fresh = openEditor(reopened.tldrawSnapshot)
  try {
    expect(output(fresh, nodeId).mediaId).toBe(mediaId)
    expect(deriveGraph(fresh).edges.length).toBe(graph.edges.length)
  } finally {
    fresh.dispose()
  }
}
it.each([
  { path: 'import', i: 0 },
  { path: 'import', i: 1 },
  { path: 'import', i: 2 },
  { path: 'official', i: 0 },
  { path: 'official', i: 1 },
  { path: 'official', i: 2 }
])(
  'asset→$path short flow #$i→artifact→reopen',
  async ({ path: entryPath, i }) => {
    const { id, ed, ids } = entryPath === 'import' ? importTemplate(i) : insertOfficialTemplate(i)
    await attach(id, ed, ids[0], i === 2 ? 'asr.mp4' : 'source.mp4')
    const result = await runWorkflow(ed, id, [])
    expect(result, JSON.stringify(ids.map((n) => status(ed, n)))).toBe('completed')
    for (const nid of ids) expect(status(ed, nid).run).toBe('success')
    const out = output(ed, ids[2]),
      path = getMediaAbsPath(out.mediaPath)!
    const proof = probe(path)
    if (i === 0) {
      expect(proof.streams[0]).toMatchObject({ codec_name: 'png', width: 320, height: 180 })
      const blue = frame(path, 0, 'scale=1:1')
      expect(blue[2]).toBeGreaterThan(180)
      expect(blue[0]).toBeLessThan(30)
      expect(+probe(getMediaAbsPath(output(ed, ids[1]).mediaPath)!).format.duration).toBe(3)
    }
    if (i === 1) {
      expect(proof.streams[0].codec_type).toBe('audio')
      const cut = probe(getMediaAbsPath(output(ed, ids[1]).mediaPath)!).format.duration
      expect(+cut).toBe(6)
      expect(+proof.format.duration).toBeGreaterThan(3.75)
      expect(+proof.format.duration).toBeLessThan(5)
    }
    if (i === 2) {
      expect(fx.pcmMs).toEqual([expect.closeTo(2000, -2)])
      expect(proof.streams[0]).toMatchObject({ width: 1920, height: 1080 })
      const count = (t: number) => {
        const pixels = frame(path, t, 'crop=iw:ih/2:0:ih/2,scale=480:135')
        return pixels.filter((v, k) => k % 3 === 0 && v > 120).length
      }
      expect(count(0.7)).toBeGreaterThan(20)
      expect(count(0.1)).toBe(0)
      expect(count(1.7)).toBe(0)
    }
    console.log(
      'VERIFIED_FLOW',
      templates[i],
      JSON.stringify({
        mime: out.mime,
        width: proof.streams[0].width,
        height: proof.streams[0].height,
        duration: proof.format.duration,
        asrModelMock: i === 2
      })
    )
    persistCloseRead(id, ed, ids[2], out.mediaId)
  },
  160000
)
it('video-clip.out-items directly populates timeline in declared nonchronological order, then survives reopen', async () => {
  const { id, ed, ids } = importTemplate(0)
  await attach(id, ed, ids[0], 'source.mp4')
  ed.deleteShape(ids[2])
  ed.updateShape({
    id: ids[1],
    type: 'node-card',
    props: {
      config: JSON.stringify({
        version: 3,
        ranges: [
          { startMs: 4000, endMs: 4400 },
          { startMs: 1000, endMs: 1200 }
        ],
        keepVideo: true,
        keepAudio: false,
        quality: 'balanced',
        includeAudio: false
      })
    }
  })
  const tl = 'shape:short-qa-timeline' as never
  ed.createShape({
    id: tl,
    type: 'node-card',
    x: 1080,
    y: 0,
    props: {
      nodeType: 'timeline',
      title: '顺序合成',
      config: '{"assembleMode":"auto","render":{"width":320,"height":180}}'
    }
  })
  expect(
    createEdge(ed, { shapeId: ids[1], portId: 'out-items' }, { shapeId: tl, portId: 'in-items' })
  ).toBe(true)
  const result = await runWorkflow(ed, id, [])
  expect(result, JSON.stringify([status(ed, ids[1]), status(ed, tl)])).toBe('completed')
  const out = output(ed, tl),
    path = getMediaAbsPath(out.mediaPath)!,
    b = ff([
      '-i',
      path,
      '-vf',
      'scale=1:1',
      '-fps_mode',
      'passthrough',
      '-threads',
      '1',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      '-'
    ])
  let colors = ''
  for (let i = 0; i < b.length; i += 3) colors += b[i] > 180 ? 'R' : b[i + 2] > 180 ? 'B' : '?'
  expect(colors).toBe('B'.repeat(12) + 'R'.repeat(6))
  console.log('VERIFIED_ORDER', colors)
  persistCloseRead(id, ed, tl, out.mediaId)
}, 160000)
