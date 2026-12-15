// 只捕获 Electron handler 注册。项目目录、SQLite、素材索引、FFmpeg 和取消作用域均真实。
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { IPC } from '../src/shared/contracts'
import { cancelMediaJobs, mediaScopeKey } from '../src/main/media/cancellation'
import { closeDb, getDb } from '../src/main/store/db'
import { listMedia, saveBufferAsset, saveFileAsset } from '../src/main/store/media.repo'
import { registerMediaIpc } from '../src/main/ipc/media.ipc'

const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  duringSave: false
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, fn: (...args: any[]) => any) => fixture.handlers.set(name, fn)
  },
  dialog: {},
  clipboard: {},
  shell: {},
  app: { getPath: () => '', getAppPath: () => '' }
}))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../src/main/store/media.repo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/store/media.repo')>()
  return {
    ...actual,
    saveFileAsset: async (...args: Parameters<typeof actual.saveFileAsset>) => {
      const asset = await actual.saveFileAsset(...args)
      if (fixture.duringSave) cancelMediaJobs(mediaScopeKey('audit', 'node', 'stopped'))
      return asset
    }
  }
})

const ready = ['ffmpeg', 'ffprobe'].every(
  (tool) => spawnSync(tool, ['-version'], { stdio: 'ignore' }).status === 0
)
let dir = ''
const invoke = (channel: string, args: unknown) => fixture.handlers.get(channel)!(null, args)
const projectId = 'audit'
const input = {
  projectId,
  nodeId: 'node',
  executionId: 'job',
  width: 160,
  height: 120,
  frameRate: 30,
  clips: [{ kind: 'image', mediaId: '', startMs: 0, durationMs: 500 }]
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'timeline-ipc-'))
  vi.stubEnv('CANVAS_DATA_DIR', dir)
  closeDb()
  registerMediaIpc()
})

afterAll(async () => {
  closeDb()
  vi.unstubAllEnvs()
  if (dir) await rm(dir, { recursive: true, force: true })
})

it('索引提交失败时，已搬运到项目目录的新文件与数据库都不留下孤立产物', async () => {
  const file = join(dir, 'output.mp4')
  await writeFile(file, 'fixture')
  getDb().exec(`CREATE TEMP TRIGGER fail_timeline BEFORE INSERT ON media
    WHEN NEW.kind = 'video' BEGIN SELECT RAISE(FAIL, 'synthetic-db-failure'); END`)
  try {
    await expect(saveFileAsset('dbfail', file, '.mp4', 'test')).rejects.toThrow(
      'synthetic-db-failure'
    )
    expect(listMedia('dbfail')).toHaveLength(0)
    expect(await readdir(join(dir, 'projects', 'dbfail', 'media'))).toEqual([])
  } finally {
    getDb().exec('DROP TRIGGER fail_timeline')
  }
})

it('形态错误的片段、音轨、字幕和超出画布范围的请求在合成前拒绝', async () => {
  const clip = { ...input.clips[0], mediaId: 'm1' }
  const bad = [
    { frameRate: NaN },
    { width: 161 },
    { height: 8000 },
    { executionId: '' },
    { audioClips: {} },
    { clips: [{ ...clip, durationMs: -1 }] },
    { clips: [{ ...clip, startMs: Infinity }] },
    { clips: [{ ...clip, volume: 2 }] },
    { audioClips: [clip] },
    { clips: Array(1501).fill(clip) },
    { subtitles: [{ text: 'T', startMs: 2, endMs: 1 }] }
  ]
  for (const override of bad) {
    const result = await invoke(IPC.media.timelineCompose, { ...input, clips: [clip], ...override })
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  }
  expect(listMedia(projectId)).toHaveLength(0)
})

describe.skipIf(!ready)('真实项目素材边界', () => {
  beforeAll(async () => {
    const image = execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=160x120',
      '-frames:v',
      '1',
      '-threads',
      '1',
      '-c:v',
      'png',
      '-f',
      'image2pipe',
      '-'
    ])
    input.clips[0].mediaId = (await saveBufferAsset(projectId, image, '.png', 'audit-img')).id
  })
  it('拒绝跨项目、素材种类不一致的合成、探测及识别；不触发远程识别', async () => {
    const clip = input.clips[0]
    const foreign = { ...input, projectId: 'other' }
    for (const args of [foreign, { ...input, clips: [{ ...clip, kind: 'video' }] }]) {
      const result = await invoke(IPC.media.timelineCompose, args)
      expect(result).toMatchObject({ ok: false, error: { code: 'TIMELINE_COMPOSE_FAILED' } })
      expect(result.error.message).not.toContain(dir)
    }
    expect(
      (await invoke(IPC.media.probeMetadata, { projectId: 'other', mediaId: clip.mediaId })).ok
    ).toBe(false)
    const asr = await invoke(IPC.media.asrTranscribe, {
      ...foreign,
      timelineAudioClips: [{ ...clip, kind: 'video' }],
      config: { backend: 'local' }
    })
    expect(asr.ok).toBe(false)
    expect(asr.error.message).toMatch(/当前项目/)
    expect(listMedia('other')).toEqual([])
    expect(listMedia(projectId).map((item) => item.kind)).toEqual(['image'])
  })
  it('停止恰好发生在文件登记后，只补偿本次产物；同项目同节点另一次不受影响', async () => {
    fixture.duringSave = true
    try {
      const [stopped, live] = await Promise.all([
        invoke(IPC.media.timelineCompose, { ...input, executionId: 'stopped' }),
        invoke(IPC.media.timelineCompose, input)
      ])
      expect(stopped).toMatchObject({ ok: false, error: { code: 'MEDIA_TRANSFORM_CANCELLED' } })
      expect(live).toMatchObject({ ok: true, data: { kind: 'video' } })
      expect(
        listMedia(projectId)
          .map((item) => item.id)
          .sort()
      ).toEqual([input.clips[0].mediaId, live.data.id].sort())
      expect(await readdir(join(dir, 'projects', projectId, 'media'))).toHaveLength(2)
    } finally {
      fixture.duringSave = false
    }
  }, 60_000)
})
