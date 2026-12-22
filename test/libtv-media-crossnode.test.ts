// @vitest-environment jsdom
// Only provider transport, model registration, and the editor surface are test doubles.
// The workflow scheduler, node executors, Ark gateway, receipts, SQLite, file IO,
// video probes, FFmpeg clipping and image splitting are the production implementations.
import { expect, it, vi, beforeAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadImage } from '@napi-rs/canvas'
import { registerAllNodeTypes } from './helpers/registerNodes'
import {
  approveAllConfirms,
  bindSaveCoordinator,
  buildFlowEditor,
  installWindowApi,
  localCapabilitiesOk,
  modelCatalogApi,
  resetEnginePhase,
  runStateOf
} from './helpers/flowHarness'
import { runWorkflow } from '@renderer/engine/executor'
import type { ProviderConfig, ProviderSummary } from '../src/shared/types'
import type { VideoSubmitInput } from '../src/shared/contracts'
import { ARK_SOURCE_MODELS } from '../src/shared/ark-video-source'
import { createProject } from '../src/main/store/projects.repo'
import { closeDb, getDb } from '../src/main/store/db'
import {
  deleteMedia,
  getMediaAbsPath,
  listMedia,
  saveBufferAsset
} from '../src/main/store/media.repo'
import {
  transformVideoClip,
  transformVideoFrame,
  probeVideo
} from '../src/main/media/video-transform'
import { transformImageCrop, transformImageSplit } from '../src/main/media/image-transform'
import {
  getVideoTask,
  cancelVideoTask,
  submitVideoTask,
  finalizeVideo
} from '../src/main/gateway/video'
import {
  projectVideoClipOutputs,
  projectImageSplitOutputs
} from '../src/shared/engine/deterministic-projections'

vi.mock('../src/main/media/vad-silero', () => ({
  sileroVadAvailable: async () => ({ available: false, message: 'not used in this test' })
}))
const fixture = vi.hoisted(() => ({ provider: null as unknown as ProviderConfig }))
vi.mock('../src/main/gateway/providers.repo', () => ({ getProvider: () => fixture.provider }))
beforeAll(registerAllNodeTypes)
const hash = (x: Buffer | string) => createHash('sha256').update(x).digest('hex')
const ok = <T>(data: T) => ({ ok: true as const, data })
const wrap =
  <A, R>(f: (a: A) => Promise<R>) =>
  async (a: A) => {
    try {
      return ok(await f(a))
    } catch (e) {
      return { ok: false, error: { code: 'FAILED', message: String(e) } }
    }
  }
const toolsReady = ['ffmpeg', 'ffprobe'].every(
  (bin) => spawnSync(bin, ['-version'], { stdio: 'ignore' }).status === 0
)
function mediaclip(dir: string, name: string, src: string, extra: string[] = []) {
  const p = join(dir, name + '.mp4'),
    g = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        src,
        ...extra,
        '-threads',
        '1',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        p
      ],
      { encoding: 'utf8' }
    )
  expect(g.status, g.stderr).toBe(0)
  return readFileSync(p)
}
it.skipIf(!toolsReady)(
  'canvas run: owned original → Ark edit → extend → two ordered clips → frame → uneven grid → crop; bad provenance dispatches nothing',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-node-links-')),
      old = process.env.CANVAS_DATA_DIR
    process.env.CANVAS_DATA_DIR = dir
    const approved = approveAllConfirms()
    let undo: (() => void) | undefined
    try {
      const project = createProject('cross-node media contract').id
      bindSaveCoordinator(project)
      const source = mediaclip(dir, 'original', 'color=c=black:s=160x96:r=25:d=5')
      const edited = mediaclip(dir, 'edited', 'color=c=yellow:s=160x96:r=25:d=5')
      const extended = mediaclip(dir, 'extended', 'color=c=red:s=160x96:r=25:d=5', [
        '-vf',
        "drawbox=x=0:y=0:w=iw:h=ih:color=blue:t=fill:enable='gte(t,1)'"
      ])
      const provider: ProviderSummary = {
        id: 'ark-crossnode',
        specId: 'seedance',
        baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
        name: 'fixture',
        createdAt: 0,
        hasApiKey: true,
        models: [
          {
            id: ARK_SOURCE_MODELS[0],
            name: '2.6',
            modality: 'video',
            operations: ['video.generate']
          }
        ]
      }
      fixture.provider = { ...provider, apiKey: 'fixture-not-secret' }
      const columns =
        'id,provider_id,model_id,node_id,project_id,kind,status,input,output,created_at,updated_at'
      getDb()
        .prepare('INSERT INTO tasks (' + columns + ') VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(
          'local-original',
          provider.id,
          ARK_SOURCE_MODELS[0],
          'original',
          project,
          'video',
          'running',
          JSON.stringify({
            upstreamTaskId: 'remote-original',
            connection: { specId: 'seedance', baseURL: provider.baseURL },
            credentialHash: hash(fixture.provider.apiKey)
          }),
          null,
          Date.now(),
          Date.now()
        )
      await finalizeVideo(
        () => {},
        'local-original',
        project,
        (target) => writeFile(target, source),
        []
      )
      const first = getVideoTask('local-original')
      expect(first?.status).toBe('success')
      const asset = listMedia(project).find((v) => v.id === first?.mediaId)!
      const requests: { op: string; ref: string }[] = []
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET'
        const link = (id: string) => 'https://media.example/' + id
        const json = (body: unknown) =>
          new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
        if (url.startsWith(provider.baseURL + '/contents/generations/tasks/') && method === 'GET') {
          const id = url.split('/').at(-1)!
          expect(['remote-original', 'remote-edit', 'remote-extend']).toContain(id)
          return json({ id, status: 'succeeded', content: { video_url: link(id) } })
        }
        if (url === provider.baseURL + '/contents/generations/tasks' && method === 'POST') {
          const b = JSON.parse(String(init?.body)),
            op = b.omni_reference_task_type
          requests.push({
            op,
            ref: b.content.find((c: { type: string }) => c.type === 'video_url').video_url.url
          })
          expect(['edit', 'extend']).toContain(op)
          return json({ id: 'remote-' + op })
        }
        if (method === 'GET' && (url === link('remote-edit') || url === link('remote-extend')))
          return new Response(new Uint8Array(url === link('remote-edit') ? edited : extended), {
            headers: { 'Content-Type': 'video/mp4' }
          })
        throw Error('Unexpected mock request ' + method)
      })
      undo = installWindowApi({
        ...modelCatalogApi({
          'video.generate': {
            providerId: provider.id,
            modelId: ARK_SOURCE_MODELS[0],
            modelKey: provider.id + '::' + ARK_SOURCE_MODELS[0]
          }
        }),
        gateway: {
          videoSubmit: wrap((r: VideoSubmitInput) => submitVideoTask(() => {}, r)),
          videoTask: async (id: string) => ok(getVideoTask(id)),
          videoCancel: async (id: string) => ok(await cancelVideoTask(id))
        },
        getLocalMediaCapabilities: async () => localCapabilitiesOk(),
        deleteMedia,
        probeVideo: wrap(probeVideo),
        clipVideo: wrap(transformVideoClip),
        extractVideoFrame: wrap(transformVideoFrame),
        splitImageGrid: wrap(transformImageSplit),
        cropImage: wrap(transformImageCrop)
      })
      const assetNode = (id: string, media = asset) => ({
        id,
        nodeType: 'video-asset',
        mediaId: media.id,
        mediaPath: media.path,
        mediaMime: media.mime
      })
      const gen = (id: string, operation: 'edit' | 'extend') => ({
        id,
        nodeType: 'video',
        text: operation === 'edit' ? '修改背景' : '向后延长',
        config: {
          mode: 'reference',
          modelKey: provider.id + '::' + ARK_SOURCE_MODELS[0],
          params: { sourceOperation: operation, ...(operation === 'extend' ? { duration: 5 } : {}) }
        }
      })
      const { editor, node } = buildFlowEditor(
        [
          assetNode('source'),
          gen('edit', 'edit'),
          gen('extend', 'extend'),
          {
            id: 'clip',
            nodeType: 'video-clip',
            config: {
              version: 3,
              ranges: [
                { startMs: 1200, endMs: 1800 },
                { startMs: 120, endMs: 360 }
              ],
              quality: 'balanced',
              keepVideo: true,
              keepAudio: false
            }
          },
          {
            id: 'frame',
            nodeType: 'video-frame',
            config: { version: 2, mode: 'first', format: 'png' }
          },
          {
            id: 'split',
            nodeType: 'image-split',
            config: { rows: 1, columns: 2, xCuts: [0.25], scalePercent: 100 }
          },
          {
            id: 'crop',
            nodeType: 'image-crop',
            config: { mode: 'rect', rect: { x: 0, y: 0, width: 1, height: 1 } }
          },
          { id: 'clip-list', nodeType: 'json' },
          { id: 'tile-list', nodeType: 'json' }
        ],
        [
          { from: 'source', fromPort: 'out-video', to: 'edit', toPort: 'in-reference-video' },
          { from: 'edit', fromPort: 'out-video', to: 'extend', toPort: 'in-reference-video' },
          { from: 'extend', fromPort: 'out-video', to: 'clip', toPort: 'in-video' },
          { from: 'clip', fromPort: 'out-video', to: 'frame', toPort: 'in-video' },
          { from: 'frame', fromPort: 'out-image', to: 'split', toPort: 'in-image' },
          { from: 'split', fromPort: 'out-image', to: 'crop', toPort: 'in-image' },
          { from: 'clip', fromPort: 'out-items', to: 'clip-list', toPort: 'in-json' },
          { from: 'split', fromPort: 'out-images', to: 'tile-list', toPort: 'in-json' }
        ]
      )
      resetEnginePhase()
      const outcome = await runWorkflow(editor, project, [provider])
      const state = Object.fromEntries(
        [
          'source',
          'edit',
          'extend',
          'clip',
          'frame',
          'split',
          'crop',
          'clip-list',
          'tile-list'
        ].map((k) => {
          const n = runStateOf(node(k))
          return [k, [n.run, n.reason]]
        })
      )
      expect(outcome, JSON.stringify(state)).toBe('completed')
      expect(requests).toEqual([
        { op: 'edit', ref: 'https://media.example/remote-original' },
        { op: 'extend', ref: 'https://media.example/remote-edit' }
      ])
      for (const [k, v] of Object.entries(state)) expect(v[0], k + ':' + v[1]).toBe('success')
      const clipOut = projectVideoClipOutputs(node('clip'))['out-items']
      if (clipOut?.kind !== 'json' || !Array.isArray(clipOut.data))
        throw Error('ordered clip list missing')
      const ranges = clipOut.data as { mediaId: string; startMs: number; endMs: number }[]
      expect(ranges.map((v) => [v.startMs, v.endMs])).toEqual([
        [1200, 1800],
        [120, 360]
      ])
      expect(
        await Promise.all(
          ranges.map((r) =>
            probeVideo({ projectId: project, sourceMediaId: r.mediaId }).then((v) => v.durationMs)
          )
        )
      ).toEqual([600, 240])
      const split = projectImageSplitOutputs(node('split'))['out-images']
      if (split?.kind !== 'json' || !Array.isArray(split.data)) throw Error('tile list missing')
      expect(JSON.parse(node('clip-list').props.text)).toEqual(ranges)
      expect(JSON.parse(node('tile-list').props.text)).toEqual(split.data)
      const tiles = await Promise.all(
        (split.data as { mediaPath: string }[]).map((v) =>
          loadImage(readFileSync(getMediaAbsPath(v.mediaPath)!))
        )
      )
      expect(tiles.map((im) => [im.width, im.height])).toEqual([
        [40, 96],
        [120, 96]
      ])
      const saved = runStateOf(node('crop')).result as { results: { mediaPath: string }[] },
        crop = await loadImage(readFileSync(getMediaAbsPath(saved.results[0].mediaPath)!))
      expect([crop.width, crop.height]).toEqual([40, 96])
      expect(readFileSync(getMediaAbsPath(asset.path)!)).toEqual(source)
      const imported = await saveBufferAsset(project, source, '.mp4', 'unowned-import')
      const fail = buildFlowEditor(
        [
          assetNode('foreign', imported),
          gen('bad', 'edit'),
          { id: 'never', nodeType: 'video-frame' }
        ],
        [
          { from: 'foreign', fromPort: 'out-video', to: 'bad', toPort: 'in-reference-video' },
          { from: 'bad', fromPort: 'out-video', to: 'never', toPort: 'in-video' }
        ]
      )
      resetEnginePhase()
      const before = listMedia(project).length
      await runWorkflow(fail.editor, project, [provider])
      expect(runStateOf(fail.node('bad')).run).toBe('failed')
      expect(runStateOf(fail.node('never')).run).not.toBe('success')
      expect(requests).toHaveLength(2)
      expect(listMedia(project)).toHaveLength(before)
    } finally {
      undo?.()
      approved()
      closeDb()
      if (old === undefined) delete process.env.CANVAS_DATA_DIR
      else process.env.CANVAS_DATA_DIR = old
      vi.unstubAllGlobals()
      rmSync(dir, { recursive: true, force: true })
    }
  },
  150000
)
