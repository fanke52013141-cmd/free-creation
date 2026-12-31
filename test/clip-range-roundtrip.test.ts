import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { expect, it, vi } from 'vitest'
// Clip uses FFmpeg; the unrelated optional Silero model is not a prerequisite to clip media.
vi.mock('../src/main/media/vad-silero', () => ({
  sileroVadAvailable: async () => ({ available: false, message: 'not used' })
}))
import { videoClipExecutor } from '../src/shared/engine/executors/videoTransforms'
import { projectVideoClipOutputs } from '../src/shared/engine/deterministic-projections'
import type { NodeExecutionContext } from '../src/shared/engine/executor-types'
import {
  getMediaAbsPath,
  listMedia,
  saveBufferAsset,
  deleteMedia
} from '../src/main/store/media.repo'
import { createProject } from '../src/main/store/projects.repo'
import { closeDb } from '../src/main/store/db'
import {
  transformVideoClip,
  transformVideoAudio,
  probeMediaDurationMs
} from '../src/main/media/video-transform'
import { parseMediaResultCollection } from '../src/shared/engine/values'
it.skipIf(
  spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0
)(
  '截取现有节点：独立音频按输入顺序输出；越界第二段不留下第一段，来源项目受限',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-range-test-')),
      old = process.env.CANVAS_DATA_DIR
    process.env.CANVAS_DATA_DIR = dir
    try {
      const project = createProject('音频回归'),
        f = join(dir, 'tone.wav')
      execFileSync('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'sine=f=240:r=48000:d=2',
        '-threads',
        '1',
        f
      ])
      const asset = await saveBufferAsset(project.id, readFileSync(f), '.wav', '合成音'),
        arts: unknown[] = []
      const ranges = [
        { startMs: 900, endMs: 1500 },
        { startMs: 100, endMs: 300 }
      ]
      const shape = {
        props: {
          title: '截取',
          nodeType: 'video-clip',
          config: JSON.stringify({ version: 3, ranges })
        },
        meta: { nodeResult: '' }
      }
      const source = { kind: 'audio', mediaId: asset.id, mediaPath: asset.path, mime: asset.mime }
      const ctx = {
        node: { id: 'shape:cut', type: 'video-clip' },
        shape,
        projectId: project.id,
        runId: 'r1',
        signal: { cancelled: false },
        inputs: new Map([['in-audio', [{ type: 'audio', value: source }]]]),
        updateResult: (text: string) => {
          shape.meta.nodeResult = text
        },
        emitArtifact: (a: unknown) => arts.push(a),
        gateway: {
          clipVideo: async (input: Parameters<typeof transformVideoClip>[0]) => ({
            ok: true,
            data: await transformVideoClip(input)
          }),
          extractVideoAudio: async (input: Parameters<typeof transformVideoAudio>[0]) => ({
            ok: true,
            data: await transformVideoAudio(input)
          }),
          deleteMedia: async (id: string) => deleteMedia(id)
        }
      } as unknown as NodeExecutionContext
      expect(await videoClipExecutor(ctx)).toEqual({ status: 'done' })
      expect(arts).toHaveLength(2)
      const snapshot=shape.meta.nodeResult, older=JSON.parse(snapshot)
      older.results.unshift({...older.results[0],mediaId:'previous-iteration',clipRange:{...older.results[0].clipRange,batchId:'previous-iteration'}})
      shape.meta.nodeResult=JSON.stringify(older)
      const current=projectVideoClipOutputs(ctx.shape)['out-items'];expect(current).toMatchObject({kind:'json'})
      if(current?.kind!=='json'||!Array.isArray(current.data))throw Error('missing current range list')
      expect(current.data).toHaveLength(2)
      shape.meta.nodeResult=snapshot
      const res = parseMediaResultCollection(shape.meta.nodeResult)!.results
      expect(
        await Promise.all(res.map((r) => probeMediaDurationMs(getMediaAbsPath(r.mediaPath)!)))
      ).toEqual([600, 200])
      const out = projectVideoClipOutputs(ctx.shape)['out-items']
      expect(out).toMatchObject({
        kind: 'json',
        data: res.map((r, i) => ({ index: i + 1, kind: 'audio', mediaId: r.mediaId }))
      })
      const before = listMedia(project.id)
          .map((r) => r.id)
          .sort(),
        prior = shape.meta.nodeResult
      shape.props.config = JSON.stringify({
        version: 3,
        ranges: [ranges[0], { startMs: 1800, endMs: 3000 }]
      })
      expect(await videoClipExecutor(ctx)).toMatchObject({ status: 'failed' })
      expect(shape.meta.nodeResult).toBe(prior)
      expect(
        listMedia(project.id)
          .map((r) => r.id)
          .sort()
      ).toEqual(before)
      await expect(
        transformVideoAudio({
          projectId: createProject('其他').id,
          sourceMediaId: asset.id,
          sourceKind: 'audio',
          config: { version: 2, startMs: 0, endMs: 1000, format: 'wav', sampleRate: 48000 }
        })
      ).rejects.toThrow(/不属于/)
    } finally {
      closeDb()
      if (!old) delete process.env.CANVAS_DATA_DIR
      else process.env.CANVAS_DATA_DIR = old
      rmSync(dir, { force: true, recursive: true })
    }
  },
  120_000
)

it.skipIf(
  spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0
)(
  '中途起剪的视频按指定顺序输出，逐帧检查源画面和精确帧数',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-range-frames-')),
      old = process.env.CANVAS_DATA_DIR
    process.env.CANVAS_DATA_DIR = dir
    try {
      const project = createProject('视频回归'),
        file = join(dir, 'red-blue.mp4')
      execFileSync('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=red:s=96x64:r=25:d=2',
        '-vf',
        "drawbox=x=0:y=0:w=iw:h=ih:color=blue:t=fill:enable='gte(t,1)'",
        '-threads',
        '1',
        '-c:v',
        'libx264',
        file
      ])
      const a = await saveBufferAsset(project.id, readFileSync(file), '.mp4', '测试红蓝')
      const shape = {
        props: {
          nodeType: 'video-clip',
          config: JSON.stringify({
            version: 3,
            ranges: [
              { startMs: 1000, endMs: 1400 },
              { startMs: 120, endMs: 360 }
            ],
            quality: 'balanced',
            keepVideo: true,
            keepAudio: false
          })
        },
        meta: { nodeResult: '' }
      }
      const ctx = {
        projectId: project.id,
        node: { id: 'shape:clip' },
        shape,
        runId: 'video-r1',
        signal: { cancelled: false },
        inputs: new Map([
          [
            'in-video',
            [
              {
                type: 'video',
                value: { kind: 'video', mediaId: a.id, mediaPath: a.path, mime: a.mime }
              }
            ]
          ]
        ]),
        gateway: {
          clipVideo: async (x: Parameters<typeof transformVideoClip>[0]) => ({
            ok: true,
            data: await transformVideoClip(x)
          }),
          deleteMedia: async (id: string) => deleteMedia(id)
        },
        updateResult: (s: string) => {
          shape.meta.nodeResult = s
        }
      } as unknown as NodeExecutionContext
      expect(await videoClipExecutor(ctx)).toEqual({ status: 'done' })
      const results = parseMediaResultCollection(shape.meta.nodeResult)!.results
      expect(results).toHaveLength(2)
      const sequences = results.map((r) => {
        const pixels = execFileSync('ffmpeg', [
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          getMediaAbsPath(r.mediaPath)!,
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
        const colors: string[] = []
        for (let i = 0; i < pixels.length; i += 3)
          colors.push(
            pixels[i] > 150 && pixels[i + 2] < 60
              ? 'R'
              : pixels[i + 2] > 150 && pixels[i] < 60
                ? 'B'
                : '?'
          )
        return colors.join('')
      })
      expect(sequences).toEqual(['B'.repeat(10), 'R'.repeat(6)])
    } finally {
      closeDb()
      if (!old) delete process.env.CANVAS_DATA_DIR
      else process.env.CANVAS_DATA_DIR = old
      rmSync(dir, { force: true, recursive: true })
    }
  },
  120_000
)

it('N01 explicit run B cannot expose audio, video, or a list from earlier A; a complete current batch is the adjacent positive',()=>{
  const item=(runId:string,index:number,total:number,kind='video')=>({mediaId:runId+'-'+index,mediaPath:runId+'/'+index,mime:kind+'/mp4',runId,createdAt:index,clipRange:{batchId:'batch-'+runId,index,total,startMs:0,endMs:50}})
  const project=(results:ReturnType<typeof item>[])=>projectVideoClipOutputs({props:{nodeType:'video-clip',title:'range'},meta:{nodeRun:{runId:'B',status:'success',inputs:{},startedAt:2},nodeResult:JSON.stringify({kind:'media-source',version:1,results})}} as never)
  const a=[item('A',1,2,'audio'),item('A',2,2)]
  const first=item('B',1,2),second=item('B',2,2)
  expect(project(a)).toEqual({})
  const current=project([...a,first,second])
  expect(current['out-audio']).toBeUndefined()
  expect(current['out-video']).toMatchObject({mediaId:'B-2'})
  expect(current['out-items']).toMatchObject({kind:'json',data:[{mediaId:'B-1'},{mediaId:'B-2'}]})
  for(const damaged of [[first],[{...first,clipRange:{...first.clipRange,total:3}},second],[first,{...second,mediaId:first.mediaId}]]){
    expect(project([...a,...damaged])['out-items']).toBeUndefined()
  }
})
