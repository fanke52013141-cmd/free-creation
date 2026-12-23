import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderConfig } from '../src/shared/types'
import type { VideoSubmitInput } from '../src/shared/contracts'
import {
  ARK_SOURCE_MODELS,
  arkSourceSupported,
  sourceDurationIssue,
  sourceOperationIssue
} from '../src/shared/ark-video-source'
import {
  buildSeedanceRequestBody,
  cancelVideoTask,
  getVideoTask,
  submitVideoTask
} from '../src/main/gateway/video'
import { normalizeVideoGenParams, videoCapabilitiesFor } from '../src/shared/video-capabilities'

const fix = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  dir: '',
  probeMs: 5000,
  p: null as unknown as ProviderConfig
}))
vi.mock('../src/main/store/db', () => ({ getDb: () => fix.db, getDataDir: () => fix.dir }))
vi.mock('../src/main/gateway/providers.repo', () => ({ getProvider: () => fix.p }))
vi.mock('../src/main/media/video-transform', () => ({
  probeVideo: () => Promise.resolve({ durationMs: fix.probeMs })
}))
const base = 'https://ark.cn-beijing.volces.com/api/v3'
const signed = 'https://media.example/temporary-origin.mp4'
const bytes = Buffer.from('mock source video')
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex')
const path = 'projects/project/media/source.mp4'
const defaults = (patch: Partial<VideoSubmitInput> = {}): VideoSubmitInput => ({
  projectId: 'project',
  providerId: 'provider',
  nodeId: 'edit-node',
  modelId: ARK_SOURCE_MODELS[0],
  prompt: '把天空改成黄昏',
  mode: 'reference',
  referenceVideoMediaIds: ['source'],
  params: { sourceOperation: 'edit' },
  ...patch
})
const out = (v: unknown) =>
  new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } })
const original = () => out({ id: 'origin-1', status: 'succeeded', content: { video_url: signed } })
function seed() {
  mkdirSync(join(fix.dir, 'projects/project/media'), { recursive: true })
  writeFileSync(join(fix.dir, path), bytes)
  fix.db
    .prepare('INSERT INTO media VALUES (?,?,?,?,?,?,?)')
    .run('source', path, 'video', 'video/mp4', bytes.length, 0, 'source')
  fix.db
    .prepare(
      'INSERT INTO tasks (id,provider_id,model_id,node_id,project_id,kind,status,input,output,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
    )
    .run(
      'local-origin',
      'provider',
      'previous-model',
      'origin-node',
      'project',
      'video',
      'success',
      JSON.stringify({
        upstreamTaskId: 'origin-1',
        connection: { specId: 'seedance', baseURL: base },
        credentialHash: hash('test-only')
      }),
      JSON.stringify({
        mediaId: 'source',
        videoMaterialization: { phase: 'committed', digest: hash(bytes), size: bytes.length }
      }),
      Date.now(),
      Date.now()
    )
}
beforeEach(() => {
  fix.dir = mkdtempSync(join(tmpdir(), 'fc-ark-source-'))
  fix.db = new Database(':memory:')
  fix.probeMs = 5000
  fix.p = {
    id: 'provider',
    specId: 'seedance',
    baseURL: base,
    name: 'fixture',
    apiKey: 'test-only',
    models: [],
    createdAt: 0
  }
  fix.db
    .exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY,provider_id TEXT,model_id TEXT,node_id TEXT,project_id TEXT,kind TEXT,status TEXT,input TEXT,output TEXT,error TEXT,created_at INTEGER,updated_at INTEGER,attempts INTEGER DEFAULT 0);
    CREATE TABLE media (id TEXT PRIMARY KEY,path TEXT,kind TEXT,mime TEXT,size_bytes INTEGER,created_at INTEGER,name TEXT);
    CREATE TABLE process_locks(resource TEXT PRIMARY KEY,token TEXT NOT NULL,pid INTEGER NOT NULL);`)
})
afterEach(() => {
  vi.unstubAllGlobals()
  fix.db.close()
  rmSync(fix.dir, { recursive: true, force: true })
})
describe('scoped official Ark original edit and extension', () => {
  it.each(ARK_SOURCE_MODELS)(
    'sends both original operations through the exact official model %s',
    async (modelId) => {
      seed()
      const fetch = vi.fn(original)
      vi.stubGlobal('fetch', fetch)
      for (const sourceOperation of ['edit', 'extend'] as const) {
        const params = normalizeVideoGenParams(videoCapabilitiesFor('seedance', modelId), {
          sourceOperation,
          ...(sourceOperation === 'extend' ? { duration: 6 } : {})
        })
        const body = await buildSeedanceRequestBody(fix.p, defaults({ modelId, params }))
        expect(body).toMatchObject({
          model: modelId,
          omni_reference_task_type: sourceOperation,
          ratio: 'adaptive',
          duration: sourceOperation === 'edit' ? -1 : 6,
          content: [
            { type: 'text' },
            { type: 'video_url', role: 'reference_video', video_url: { url: signed } }
          ]
        })
      }
      expect(fetch.mock.calls).toHaveLength(2)
      expect(fetch.mock.calls[0]?.[0]).toBe(base + '/contents/generations/tasks/origin-1')
      expect(readFileSync(join(fix.dir, path))).toEqual(bytes)
      expect(fix.db.prepare('SELECT count(*) AS n FROM media').get()).toEqual({ n: 1 })
    }
  )
  it.each([
    ['vidu', base, 'happywan'],
    ['dreamina', base, 'seedance2.5'],
    ['qianwen-web', base, 'happywan'],
    ['seedance', 'https://proxy.example/gateway/ark/v3', ARK_SOURCE_MODELS[0]],
    ['seedance', base, 'doubao-seedance-2-5-260901'],
    ['seedance', base, 'doubao-seedance-2-6-flash']
  ])('refuses unsupported %s/%s/%s', async (spec, baseURL, modelId) => {
    expect(arkSourceSupported(spec, baseURL, modelId)).toBe(false)
    let requests = 0
    vi.stubGlobal('fetch', () => {
      requests++
      throw new Error()
    })
    await expect(
      buildSeedanceRequestBody(
        { ...fix.p, specId: spec as ProviderConfig['specId'], baseURL },
        defaults({ modelId })
      )
    ).rejects.toThrow(/未接入/)
    expect(requests).toBe(0)
  })
  it('does not turn ordinary reference or first-last frames into an edit', async () => {
    const resolve = async (id: string) => 'data:image/test,' + id
    const a = await buildSeedanceRequestBody(fix.p, defaults({ params: { duration: 5 } }), resolve)
    const b = await buildSeedanceRequestBody(
      fix.p,
      defaults({
        params: {},
        mode: 'first-last-frame',
        firstFrameMediaId: 'first',
        lastFrameMediaId: 'last',
        referenceVideoMediaIds: []
      }),
      resolve
    )
    expect(a.omni_reference_task_type).toBeUndefined()
    expect(b.omni_reference_task_type).toBeUndefined()
    expect(b.content).toMatchObject([
      { type: 'text' },
      { role: 'first_frame' },
      { role: 'last_frame' }
    ])
  })
  it('rejects invalid operation, two sources, wrong mode, and conflicting explicit params', () => {
    const get = (
      op: unknown,
      count: number,
      mode: string,
      params?: { ratio?: string; duration?: number }
    ) => sourceOperationIssue('seedance', base, ARK_SOURCE_MODELS[0], op, mode, count, params)
    for (const issue of [
      get('cut', 1, 'reference'),
      get('edit', 2, 'reference'),
      get('edit', 1, 'text'),
      get('edit', 1, 'reference', { ratio: '16:9' }),
      get('edit', 1, 'reference', { duration: 5 }),
      get('extend', 1, 'reference', { duration: -1 }),
      get('extend', 1, 'reference', { duration: 31 })
    ])
      expect(issue).toBeTruthy()
    expect(sourceDurationIssue('edit', 3999)).toBeTruthy()
    expect(sourceDurationIssue('edit', 4000)).toBeUndefined()
    expect(sourceDurationIssue('extend', 1999)).toBeTruthy()
    expect(sourceDurationIssue('extend', 2000)).toBeUndefined()
    expect(sourceDurationIssue('edit', 30000)).toBeUndefined()
    expect(sourceDurationIssue('extend', 30001)).toBeTruthy()
  })
  it.each(['foreign-project', 'changed-credentials', 'imported', 'expired', 'mutated', 'short'])(
    'blocks unusable %s input before any supplier request',
    async (reason) => {
      seed()
      if (reason === 'foreign-project') fix.db.exec("UPDATE tasks SET project_id='elsewhere'")
      if (reason === 'changed-credentials') fix.p.apiKey = 'rotated-test-key'
      if (reason === 'imported') fix.db.exec('DELETE FROM tasks')
      if (reason === 'expired') fix.db.exec('UPDATE tasks SET created_at=0')
      if (reason === 'mutated') writeFileSync(join(fix.dir, path), Buffer.alloc(bytes.length, 42))
      if (reason === 'short') fix.probeMs = 2000
      const fetch = vi.fn()
      vi.stubGlobal('fetch', fetch)
      await expect(buildSeedanceRequestBody(fix.p, defaults())).rejects.toThrow()
      expect(fetch).not.toHaveBeenCalled()
    }
  )
  it('creates and retrieves a new edit result without overwriting or persisting the source URL', async () => {
    seed()
    const calls: string[] = []
    const delivery = 'https://media.example/edited.mp4'
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      calls.push(method + ' ' + url)
      if (url.endsWith('/origin-1') && method === 'GET') return original()
      if (url.endsWith('/contents/generations/tasks') && method === 'POST') {
        const body = JSON.parse(String(init?.body))
        expect(body.omni_reference_task_type).toBe('edit')
        expect(body.content).toContainEqual({
          type: 'video_url',
          role: 'reference_video',
          video_url: { url: signed }
        })
        return out({ id: 'edited-1' })
      }
      if (url.endsWith('/edited-1') && method === 'GET')
        return out({ id: 'edited-1', status: 'succeeded', content: { video_url: delivery } })
      if (url === delivery)
        return new Response(Buffer.from('mock edited bytes'), {
          headers: { 'Content-Type': 'video/mp4' }
        })
      throw new Error('Unexpected mock request')
    })
    const { taskId } = await submitVideoTask(() => {}, defaults())
    await vi.waitFor(() => expect(getVideoTask(taskId)?.status).toBe('success'), {
      timeout: 40000,
      interval: 100
    })
    const result = fix.db.prepare('SELECT input,output FROM tasks WHERE id=?').get(taskId) as {
      input: string
      output: string
    }
    const receipt = JSON.parse(result.output)
    expect(receipt.mediaId).not.toBe('source')
    expect(receipt.videoMaterialization.phase).toBe('committed')
    expect(result.input + result.output).not.toContain(signed)
    expect(fix.db.prepare('SELECT count(*) AS n FROM media').get()).toEqual({ n: 2 })
    expect(readFileSync(join(fix.dir, path))).toEqual(bytes)
    expect(calls.filter((x) => x.startsWith('POST'))).toHaveLength(1)
  }, 55000)
  it('cancel while loading the original never posts a new provider task', async () => {
    seed()
    let release!: () => void
    let entered!: () => void
    const reached = new Promise<void>((r) => {
      entered = r
    })
    const held = new Promise<void>((r) => {
      release = r
    })
    const calls: string[] = []
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      calls.push(init?.method ?? 'GET')
      entered()
      await held
      return original()
    })
    const { taskId } = await submitVideoTask(() => {}, defaults())
    try {
      await reached
      expect(await cancelVideoTask(taskId)).toBe(true)
    } finally {
      release()
    }
    await vi.waitFor(() => expect(getVideoTask(taskId)?.status).toBe('cancelled'))
    expect(calls).toEqual(['GET'])
    expect(readFileSync(join(fix.dir, path))).toEqual(bytes)
  }, 12000)
})
