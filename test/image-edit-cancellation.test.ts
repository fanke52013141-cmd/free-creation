// Real local P图 preprocessing, SQLite receipt state and media files.
// All supplier transports are substitutes; no fee-bearing requests run.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { createCanvas } from '@napi-rs/canvas'
import { mkdtempSync, readdirSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderConfig } from '@shared/types'
import { generateImage } from 'ai'
import { generateImageWithVidu } from '../src/main/gateway/vidu-cli'
import { generateImageWithDreamina } from '../src/main/gateway/dreamina-cli'
import { generateImageEditToAsset, setImageNetworkFetch } from '../src/main/gateway/image'
import { transformImageEdit } from '../src/main/media/image-edit'
import { saveBufferAsset } from '../src/main/store/media.repo'
import { DEFAULT_IMAGE_EDIT_CONFIG } from '../src/shared/image-edit'

const f = vi.hoisted(() => ({
  db: null as unknown as Database.Database, dir: '', provider: null as unknown as ProviderConfig
}))
vi.mock('../src/main/store/db', () => ({ getDb: () => f.db, getDataDir: () => f.dir }))
vi.mock('../src/main/gateway/providers.repo', () => ({ getProvider: () => f.provider }))
vi.mock('../src/main/gateway/vidu-cli', () => ({ generateImageWithVidu: vi.fn(), viduMediaPath: vi.fn() }))
vi.mock('../src/main/gateway/dreamina-cli', () => ({ generateImageWithDreamina: vi.fn(), dreaminaMediaPath: vi.fn() }))
vi.mock('ai', () => ({ generateImage: vi.fn() }))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const sdk = vi.mocked(generateImage)
const vidu = vi.mocked(generateImageWithVidu)
const dreamina = vi.mocked(generateImageWithDreamina)
const png = createCanvas(32, 32).toBuffer('image/png')
const pngUrl = 'data:image/png;base64,' + png.toString('base64')
const baseUrl = 'https://fixture.invalid/v1'
const imageResult = { images: [{ uint8Array: new Uint8Array(png), mediaType: 'image/png' }] }
let sourceId: string
const mediaCount = () => f.db.prepare('SELECT count(*) AS n FROM media').get()
const receipts = () => f.db.prepare('SELECT status,input FROM tasks').all() as Array<{ status: string; input: string }>
const onlySource = () => {
  expect(mediaCount()).toEqual({ n: 1 })
  expect(readdirSync(join(f.dir, 'projects/p/media'))).toHaveLength(1)
}
const request = (modelId = f.provider.models[0].id) => ({
  projectId: 'p', generation: { nodeId: 'edit-node' }, sourceMediaId: sourceId,
  providerId: 'p1', modelId, prompt: 'edit the fixture',
  config: { ...DEFAULT_IMAGE_EDIT_CONFIG, modelKey: 'p1::' + modelId, size: 'auto', instruction: 'edit' }
})
const configure = (specId: ProviderConfig['specId'], modelId: string) => {
  f.provider = { id: 'p1', name: 'fixture', specId, baseURL: baseUrl,
    apiKey: 'fixture-only', createdAt: 0,
    models: [{ id: modelId, modality: 'image', operations: ['image.edit'] }] }
  if (specId === 'dreamina') {
    f.provider.baseURL = 'https://jimeng.jianying.com'
    f.provider.apiKey = ''
    f.provider.dreaminaAccountFingerprint = 'fixture-account'
  }
  if (specId === 'vidu') f.provider.baseURL = 'https://service.vidu.cn'
}

beforeEach(async () => {
  vi.resetAllMocks()
  f.dir = mkdtempSync(join(tmpdir(), 'image-edit-cancel-'))
  f.db = new Database(':memory:')
  f.db.exec(`CREATE TABLE tasks(
    id TEXT PRIMARY KEY, provider_id TEXT, model_id TEXT, node_id TEXT, project_id TEXT,
    kind TEXT, status TEXT, input TEXT, output TEXT, error TEXT,
    attempts INTEGER, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE media(id TEXT PRIMARY KEY, kind TEXT, mime TEXT, path TEXT, size_bytes INTEGER,
      created_at INTEGER, name TEXT);`)
  configure('relay', 'gpt-image-1')
  sourceId = (await saveBufferAsset('p', png, '.png', 'source')).id
  const forbid = vi.fn(async () => { throw new Error('No unplanned network requests') })
  vi.stubGlobal('fetch', forbid)
  setImageNetworkFetch(forbid)
})
afterEach(() => {
  setImageNetworkFetch(undefined)
  vi.unstubAllGlobals()
  f.db.close()
  rmSync(f.dir, { recursive: true, force: true })
})

describe('P图 abort propagates without claiming a remote order was revoked', () => {
  it.each(['late bytes', 'late URL', 'transport rejection'])('SDK: %s after local cancel never persists or retries', async mode => {
    const controller = new AbortController()
    let signalReached = false
    sdk.mockImplementationOnce(async (input) => {
      expect(input.maxRetries).toBe(0)
      controller.abort(new Error('fixture stopped local wait'))
      signalReached = input.abortSignal?.aborted === true
      if (mode === 'late URL') throw Object.assign(new Error('Invalid JSON response'), {
        statusCode: 200, responseBody: JSON.stringify({ data: [{ url: 'https://fixture.invalid/late.png' }] })
      })
      if (mode === 'transport rejection') throw new Error('network response interrupted')
      return imageResult as never
    })
    await expect(transformImageEdit(request(), controller.signal)).rejects.toThrow('fixture stopped local wait')
    expect(signalReached).toBe(true)
    expect(sdk).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
    onlySource()
  })

  it.each([
    ['vidu', 'vidu-image-3.2_image_2_6_fast'],
    ['dreamina', '5.0Pro']
  ] as const)('%s: accepted order survives abort and explicit rerun only retrieves original', async (spec, modelId) => {
    configure(spec, modelId)
    const controller = new AbortController()
    let submissions = 0, signalReached = false
    const submitOrRetrieve = async (
      signal?: AbortSignal, accepted?: (taskId: string) => void | Promise<void>, original?: string,
      beforeSend?: () => void | Promise<void>
    ) => {
      if (original) {
        expect(original).toBe('fixture-original')
        return pngUrl
      }
      await beforeSend?.()
      submissions++
      await accepted?.('fixture-original')
      controller.abort(new Error('fixture stopped local wait'))
      signalReached = signal?.aborted === true
      return pngUrl // simulate a late CLI reply that ignored cancellation
    }
    if (spec === 'vidu') vidu.mockImplementation(async (_p, _args, signal, accepted, original, beforeSend) =>
      submitOrRetrieve(signal, accepted, original, beforeSend))
    else dreamina.mockImplementation(async (_args, signal, accepted, original, beforeSend) =>
      submitOrRetrieve(signal, accepted, original, beforeSend))
    await expect(transformImageEdit(request(), controller.signal)).rejects.toMatchObject({ code: 'TASK_RECOVERABLE' })
    expect(signalReached).toBe(true)
    expect(submissions).toBe(1)
    onlySource()
    expect(receipts()).toMatchObject([{ status: 'running', input: expect.stringContaining('fixture-original') }])
    expect(await transformImageEdit(request())).toMatchObject({ kind: 'image', generationRecovered: true })
    expect(submissions).toBe(1)
    expect(mediaCount()).toEqual({ n: 2 })
    expect(receipts()).toEqual([])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('TOAPIs: cancellation after first reference upload stops further uploads and paid POST', async () => {
    configure('toapis', 'gpt-image-2')
    const controller = new AbortController()
    let reached = false
    const transport = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(baseUrl + '/uploads/images')
      controller.abort(new Error('fixture stopped local wait'))
      reached = init?.signal?.aborted === true
      return Response.json({ url: 'https://fixture.invalid/reference.png' })
    })
    setImageNetworkFetch(transport as typeof fetch)
    await expect(transformImageEdit(request(), controller.signal)).rejects.toThrow('fixture stopped local wait')
    expect(reached).toBe(true)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(receipts()).toEqual([])
    onlySource()
  })

  it('TOAPIs: a download transport returning late bytes after cancellation cannot persist them', async () => {
    configure('toapis', 'gpt-image-2')
    const controller = new AbortController()
    let reached = false
    const transport = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url === baseUrl + '/uploads/images')
        return Response.json({ url: 'https://fixture.invalid/reference.png' })
      if (url === baseUrl + '/images/generations')
        return Response.json({ id: 'fixture-download', status: 'completed', data: [{ url: 'https://fixture.invalid/late.png' }] })
      if (url === 'https://fixture.invalid/late.png') {
        controller.abort(new Error('fixture stopped local wait'))
        reached = init?.signal?.aborted === true
        return new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } })
      }
      throw new Error('unexpected request')
    })
    setImageNetworkFetch(transport as typeof fetch)
    await expect(transformImageEdit(request(), controller.signal)).rejects.toMatchObject({ code: 'TASK_RECOVERABLE' })
    expect(reached).toBe(true)
    expect(transport).toHaveBeenCalledTimes(4)
    onlySource()
    expect(receipts()).toMatchObject([{ status: 'running', input: expect.stringContaining('fixture-download') }])
  })

  it('TOAPIs: cancellation upon accepted receipt does not poll or persist; exact rerun only retrieves receipt', async () => {
    configure('toapis', 'gpt-image-2')
    const controller = new AbortController()
    let submitted = 0, uploads = 0, polls = 0, reached = false
    const transport = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url === baseUrl + '/uploads/images') {
        return Response.json({ url: 'https://fixture.invalid/ref-' + ++uploads + '.png' })
      }
      if (url === baseUrl + '/images/generations') {
        submitted++
        controller.abort(new Error('fixture stopped local wait'))
        reached = init?.signal?.aborted === true
        return Response.json({ id: 'fixture-original', status: 'queued' })
      }
      if (url === baseUrl + '/images/generations/fixture-original') {
        polls++
        return Response.json({ id: 'fixture-original', status: 'completed', data: [{ url: pngUrl }] })
      }
      throw new Error('unexpected request')
    })
    setImageNetworkFetch(transport as typeof fetch)
    await expect(transformImageEdit(request(), controller.signal)).rejects.toMatchObject({ code: 'TASK_RECOVERABLE' })
    expect(reached).toBe(true)
    expect([uploads, submitted, polls]).toEqual([2, 1, 0])
    onlySource()
    expect(receipts()).toMatchObject([{ status: 'running', input: expect.stringContaining('fixture-original') }])
    const result = await transformImageEdit(request())
    expect(result.generationRecovered).toBe(true)
    expect([uploads, submitted, polls]).toEqual([2, 1, 1])
    expect(readFileSync(join(f.dir, result.path))).toEqual(png)
    expect(mediaCount()).toEqual({ n: 2 })
    expect(receipts()).toEqual([])
  })
})

describe('ToAPIs P图真实参考图格式契约', () => {
  it.each([
    ['gemini-2.5-flash-image-preview', 'image/jpeg', '.jpg'],
    ['gemini-2.5-flash-image-preview', 'image/webp', '.webp'],
    ['gpt-image-2-vip', 'image/jpeg', '.jpg'],
    ['gpt-image-2-vip', 'image/webp', '.webp']
  ] as const)('%s 保留原始 %s 字节、正确 MIME 与独立 PNG 标注', async (model, mime, ext) => {
    configure('toapis', model)
    f.provider.baseURL = 'https://api.toapis.cn/v1'
    const original = createCanvas(32, 32).toBuffer(mime)
    const src = await saveBufferAsset('p', original, ext, '真实参考图')
    sourceId = src.id
    const urls = ['https://files.toapis.com/source-1', 'https://files.toapis.com/source-2']
    const output = 'https://files.toapis.com/output.png'
    const captured: { type: string; bytes: Buffer }[] = []
    let submitted = 0
    const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      if (url === f.provider.baseURL + '/uploads/images') {
        const file = (init?.body as FormData).get('file') as Blob
        captured.push({ type: file.type, bytes: Buffer.from(await file.arrayBuffer()) })
        return Response.json({ url: urls[captured.length - 1] })
      }
      if (url === f.provider.baseURL + '/images/generations') {
        submitted++
        const payload = JSON.parse(String(init?.body))
        expect(payload).toMatchObject(model === 'gpt-image-2-vip'
          ? { model, resolution: '1k', quality: 'low', reference_images: urls }
          : { model, metadata: { resolution: '1K' }, image_urls: urls })
        return Response.json({ id: 'fixture-mime-order', status: 'completed', result: { data: [{ url: output }] } })
      }
      if (url === output) {
        expect(headers.get('authorization')).toBeNull()
        return new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } })
      }
      throw new Error('unexpected fixture route')
    })
    setImageNetworkFetch(transport as typeof fetch)
    const result = await transformImageEdit(request())
    expect(captured).toHaveLength(2)
    expect(captured[0]).toEqual({ type: mime, bytes: original })
    expect(captured[1].type).toBe('image/png')
    expect(captured[1].bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(submitted).toBe(1)
    expect(transport).toHaveBeenCalledTimes(4)
    expect(readFileSync(join(f.dir, src.path))).toEqual(original)
    expect(readFileSync(join(f.dir, result.path))).toEqual(png)
    expect(result.id).not.toBe(src.id)
  })
})

it.each(['gemini-2.5-flash-image-preview', 'gpt-image-2-vip'])(
  '%s 验证所有参考图片格式后才上传第一张',
  async model => {
    configure('toapis', model)
    f.provider.baseURL = 'https://api.toapis.cn/v1'
    const reject = vi.fn(async () => { throw new Error('unexpected upload') })
    setImageNetworkFetch(reject as typeof fetch)
    await expect(generateImageEditToAsset(request(), [png, Buffer.from('unknown fixture bytes')]))
      .rejects.toThrow('无法识别参考图片格式')
    expect(reject).not.toHaveBeenCalled()
    onlySource()
    expect(receipts()).toEqual([])
  }
)
