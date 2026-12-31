import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { createCanvas, GifEncoder } from '@napi-rs/canvas'
import { execFileSync, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { resolveFfmpegBinary, resolveFfprobeBinary } from '../src/main/media/ffmpeg-runner'
import { basename, join, resolve } from 'node:path'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { ProviderConfig } from '@shared/types'
import { generateImageToAsset } from '../src/main/gateway/image'
import { transformImageEdit } from '../src/main/media/image-edit'
import { assertImageOutput, verifiedImage } from '../src/main/gateway/image-protocol'
import {
  generateImageWithVidu,
  runViduJson,
  submitVideoWithVidu,
  pollVideoWithVidu
} from '../src/main/gateway/vidu-cli'
import {
  generateImageWithDreamina,
  submitVideoWithDreamina,
  pollVideoWithDreamina,
  probeDreamina
} from '../src/main/gateway/dreamina-cli'
import { controlVideoTask, downloadToTempFile, getVideoTask, submitVideoTask } from '../src/main/gateway/video'
import {
  freeConnectionMessage,
  draftToConfig,
  probeProvider
} from '../src/main/gateway/provider-check'
import { saveBufferAsset } from '../src/main/store/media.repo'
import { VIDU_GIF_PRESETS } from '@shared/vidu-models'
import { resolveNodeParams } from '@shared/agent-flow/node-params'
import { imageGenFlowInputsValid } from '@shared/agent-flow/video-adapter'

const f = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  dir: '',
  provider: null as unknown as ProviderConfig
}))
vi.mock('../src/main/store/db', () => ({
  getDb: () => f.db,
  getDataDir: () => f.dir
}))
vi.mock('../src/main/gateway/providers.repo', () => ({
  getProvider: () => f.provider,
  getCliProviderForProbe: () => f.provider
}))
vi.mock('../src/main/gateway/vidu-cli', () => ({
  generateImageWithVidu: vi.fn(),
  runViduJson: vi.fn(),
  submitVideoWithVidu: vi.fn(),
  pollVideoWithVidu: vi.fn(),
  viduMediaPath: vi.fn((id: string) => id + '.png')
}))
vi.mock('../src/main/gateway/dreamina-cli', () => ({
  generateImageWithDreamina: vi.fn(),
  submitVideoWithDreamina: vi.fn(),
  pollVideoWithDreamina: vi.fn(),
  probeDreamina: vi.fn()
}))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))
const toolsReady = [resolveFfmpegBinary(), resolveFfprobeBinary()].every(
  (binary) => spawnSync(binary, ['-version'], { windowsHide: true, timeout: 5000 }).status === 0
)
const viduImage = vi.mocked(generateImageWithVidu)
const dreamImage = vi.mocked(generateImageWithDreamina)
const base = {
  projectId: 'p',
  providerId: 'provider',
  prompt: 'private-prompt',
  modelId: 'vidu-image-3.2_image_2_6_fast',
  generation: { nodeId: 'image' }
}
const realFetch = globalThis.fetch.bind(globalThis)
const png = createCanvas(32, 32).toBuffer('image/png')
const pngUrl = 'data:image/png;base64,' + png.toString('base64')
const useDreamina = (): void => {
  f.provider = {
    ...f.provider,
    specId: 'dreamina',
    baseURL: 'https://jimeng.jianying.com',
    apiKey: '',
    dreaminaAccountFingerprint: 'private-account',
    models: [
      { id: '5.0Pro', modality: 'image', operations: ['image.generate', 'image.edit'] },
      { id: 'seedance2.5', modality: 'video', operations: ['video.generate'] }
    ]
  }
}
function gif(side: number, frames: number): Buffer {
  const encoder = new GifEncoder(side, side)
  const pixels = new Uint8Array(side * side * 4).fill(255)
  for (let i = 0; i < frames; i++) {
    for (let j = 0; j < pixels.length; j += 4) pixels[j] = i * 12
    encoder.addFrame(pixels, side, side, { delay: 100 })
  }
  return encoder.finish()
}

beforeEach(() => {
  f.dir = mkdtempSync(join(tmpdir(), 'fc-cli-contract-'))
  f.db = new Database(':memory:')
  f.db.exec(`CREATE TABLE tasks(
    id TEXT PRIMARY KEY, provider_id TEXT, model_id TEXT, node_id TEXT, project_id TEXT,
    kind TEXT, status TEXT, input TEXT, output TEXT, error TEXT,
    attempts INTEGER, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE media(id TEXT PRIMARY KEY, kind TEXT, mime TEXT, path TEXT, size_bytes INTEGER,
      created_at INTEGER, name TEXT);
    CREATE TABLE process_locks(resource TEXT PRIMARY KEY, token TEXT NOT NULL, pid INTEGER NOT NULL);`)
  f.provider = {
    id: 'provider',
    name: 'Test',
    specId: 'vidu',
    baseURL: 'https://service.vidu.cn',
    apiKey: 'private-token',
    createdAt: 0,
    models: [
      { id: base.modelId, modality: 'image', operations: ['image.generate', 'image.edit'] },
      { id: 'happywan', modality: 'video', operations: ['video.generate'] }
    ]
  }
  vi.resetAllMocks()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('Unexpected network request')
    })
  )
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  f.db.close()
  if (resolve(f.dir, '..') !== resolve(tmpdir()) || !basename(f.dir).startsWith('fc-cli-contract-'))
    throw new Error('Unexpected temporary directory')
  rmSync(f.dir, { recursive: true, force: true })
})

describe('CLI generation: public gateway, SQLite receipts, raster validation and real project files', () => {
  it.each(VIDU_GIF_PRESETS)(
    'validates and stores the actual GIF %s without flattening frames',
    async (preset) => {
      const [side, , frames] = preset.split(/[x_]/).map(Number)
      const bytes = gif(side, frames)
      viduImage.mockImplementationOnce(
        async (_p, args, _signal, accepted, _original, beforeSend) => {
          await beforeSend?.()
          await accepted?.('remote-1')
          expect(args).toMatchObject({ resolution: '1k', outputFormat: 'gif', gifPreset: preset })
          return 'data:image/gif;base64,' + bytes.toString('base64')
        }
      )
      const result = await generateImageToAsset({
        ...base,
        outputFormat: 'gif',
        gifPreset: preset,
        aspectRatio: '1:1'
      })
      expect(result).toMatchObject({
        kind: 'image',
        mime: 'image/gif',
        path: expect.stringMatching(/^projects\/p\/media\/[^/]+\.gif$/)
      })
      expect(readFileSync(join(f.dir, result.path)).equals(bytes)).toBe(true)
      expect(f.db.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({ n: 0 })
      const actual = await verifiedImage(bytes)
      expect(() =>
        assertImageOutput(actual, 'gif', preset === '640x640_16' ? '896x896_9' : '640x640_16')
      ).toThrow('GIF')
      expect(() =>
        assertImageOutput({ ...actual, buf: bytes.subarray(0, -1) }, 'gif', preset)
      ).toThrow('GIF')
    }
  )
  it('rejects a static preview and rechecks the accepted task without a second submission', async () => {
    let submissions = 0
    const requests: string[] = []
    viduImage.mockImplementation(async (_p, _args, _signal, accepted, original, beforeSend) => {
      if (!original) {
        await beforeSend?.()
        submissions++
        await accepted?.('task-original')
      }
      requests.push(original ?? 'new')
      return pngUrl
    })
    const input = { ...base, outputFormat: 'gif' as const, aspectRatio: '1:1' }
    for (let i = 0; i < 2; i++)
      await expect(generateImageToAsset(input)).rejects.toMatchObject({ code: 'TASK_RECOVERABLE' })
    expect(requests).toEqual(['new', 'task-original'])
    expect(submissions).toBe(1)
    expect(f.db.prepare('SELECT count(*) AS n FROM media').get()).toEqual({ n: 0 })
    f.provider.apiKey = 'changed-token'
    await expect(generateImageToAsset(input)).rejects.toMatchObject({ code: 'PROVIDER_DRIFTED' })
    expect(viduImage).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(f.db.prepare('SELECT input FROM tasks').all())).not.toContain('private-')
  })
  it.each(['vidu','dreamina'] as const)('original-only recovery never invokes a new %s submission',async(driver)=>{
    if(driver==='dreamina')useDreamina()
    const input=driver==='dreamina'?{...base,modelId:'5.0Pro'}:base
    const read={...input,generation:{...input.generation,recoveryOnly:true as const}}
    await expect(generateImageToAsset(read)).rejects.toMatchObject({code:'TASK_OUTCOME_UNKNOWN'})
    expect(viduImage).not.toHaveBeenCalled()
    expect(dreamImage).not.toHaveBeenCalled()
    let submits=0
    const invoke=async(accepted:(task:string)=>void|Promise<void>,original:string|undefined,beforeSend:()=>void|Promise<void>)=>{
      if(!original){
        await beforeSend()
        submits++
        await accepted('accepted-only')
        throw new Error('download unavailable')
      }
      expect(original).toBe('accepted-only')
      return pngUrl
    }
    viduImage.mockImplementation(async(_p,_args,_signal,accepted,original,beforeSend)=>invoke(accepted!,original,beforeSend!))
    dreamImage.mockImplementation(async(_args,_signal,accepted,original,beforeSend)=>invoke(accepted!,original,beforeSend!))
    await expect(generateImageToAsset(input)).rejects.toMatchObject({code:'TASK_RECOVERABLE'})
    expect((await generateImageToAsset(read)).generationRecovered).toBe(true)
    expect(submits).toBe(1)
    await expect(generateImageToAsset(read)).rejects.toMatchObject({code:'TASK_OUTCOME_UNKNOWN'})
    expect(viduImage.mock.calls.length+dreamImage.mock.calls.length).toBe(2)
  })
  it('two-image original-only recovery uses two POSTs total, exact disk SQLite reopen, and two real PNG files over loopback HTTP', async () => {
    const dbPath = join(f.dir, 'isolated-batch.db')
    await f.db.backup(dbPath)
    f.db.close()
    f.db = new Database(dbPath)
    const pngTwo = createCanvas(16, 16).toBuffer('image/png')
    const trace: string[] = []
    let posts = 0
    let resumed = false
    const server = createServer((req, res) => {
      const call = req.method + ' ' + req.url
      trace.push(call)
      res.setHeader('Content-Type', 'application/json')
      if (call === 'POST /v1/images/generations') {
        res.end(JSON.stringify({ task_id: 'original-' + ++posts, status: 'queued' }))
      } else if (call === 'GET /v1/images/generations/original-2' && !resumed) {
        res.statusCode = 503
        res.end('{}')
      } else if (/^GET \/v1\/images\/generations\/original-[12]$/.test(call)) {
        const first = call.endsWith('1')
        res.end(JSON.stringify({
          task_id: first ? 'original-1' : 'original-2', status: 'completed',
          data: [{ id: 'image-object', url: first ? pngUrl : 'data:image/png;base64,' + pngTwo.toString('base64') }]
        }))
      } else { res.statusCode = 400; res.end('{}') }
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('LOOPBACK_UNAVAILABLE')
      const origin = 'http://127.0.0.1:' + address.port
      vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
        if (new URL(url).origin !== origin) throw new Error('Non-fixture origin rejected')
        return realFetch(url, init)
      })
      f.provider = { ...f.provider, specId:'toapis', baseURL:origin + '/v1',
        models:[{id:'gpt-image-2-vip',modality:'image',operations:['image.generate']}] }
      const run = (index:number) => generateImageToAsset({
        ...base, modelId:'gpt-image-2-vip', generation:{
          nodeId:'batch-node', count:2, index, ...(resumed ? {recoveryOnly:true as const} : {}),
          iteration:{loopId:'fixture-loop',itemId:'one',itemRunId:resumed ? 'restored' : 'initial'}
        }
      })
      const first = await run(0)
      await expect(run(1)).rejects.toMatchObject({code:'TASK_RECOVERABLE'})
      const persisted = f.db.prepare('SELECT status FROM tasks ORDER BY id').all()
      expect(persisted).toEqual([{status:'success'},{status:'running'}])
      f.db.close()
      f.db = new Database(dbPath)
      expect(f.db.prepare('SELECT status FROM tasks ORDER BY id').all()).toEqual(persisted)
      resumed = true
      const cached = await run(0)
      expect(cached).toMatchObject({id:first.id, path:first.path, generationRecovered:true})
      const recovered = await run(1)
      expect(recovered.id).not.toBe(first.id)
      expect(recovered.generationRecovered).toBe(true)
      for (const [asset, bytes] of [[cached,png],[recovered,pngTwo]] as const) {
        expect(asset.path).toMatch(/^projects\/p\/media\/[^/]+\.png$/)
        const stored = readFileSync(join(f.dir,asset.path))
        expect(stored.equals(bytes)).toBe(true)
        expect((await verifiedImage(stored)).mime).toBe('image/png')
      }
      expect(f.db.prepare('SELECT count(*) AS n FROM media').get()).toEqual({n:2})
      expect(f.db.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({n:0})
      expect(trace).toEqual(['POST /v1/images/generations','GET /v1/images/generations/original-1',
        'POST /v1/images/generations','GET /v1/images/generations/original-2','GET /v1/images/generations/original-2'])
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }, 30_000)

  it('blocks unknown receipt replay; preflight does not insert a receipt', async () => {
    viduImage.mockImplementationOnce(
      async (_p, _args, _signal, _accepted, _original, beforeSend) => {
        await beforeSend?.()
        throw new Error('lost response')
      }
    )
    await expect(generateImageToAsset({ ...base, resolution: '1.5k' })).rejects.toThrow('分辨率')
    expect(viduImage).not.toHaveBeenCalled()
    for (let i = 0; i < 2; i++)
      await expect(generateImageToAsset(base)).rejects.toMatchObject({
        code: 'TASK_OUTCOME_UNKNOWN'
      })
    expect(viduImage).toHaveBeenCalledTimes(1)
  })
  it('retains reference order; never truncates excess images and requires both CLI operations', async () => {
    await expect(
      generateImageToAsset({
        ...base,
        referenceMediaIds: Array.from({ length: 20 }, (_, i) => String(i))
      })
    ).rejects.toThrow('19')
    f.provider.models[0].operations = ['image.generate']
    await expect(generateImageToAsset({ ...base, referenceMediaIds: ['A'] })).rejects.toThrow(
      'image.edit'
    )
    expect(viduImage).not.toHaveBeenCalled()
    f.provider.models[0].operations.push('image.edit')
    viduImage.mockImplementationOnce(async (_p, args, _signal, accepted, _original, beforeSend) => {
      expect(args.referencePaths).toEqual(['B.png', 'A.png'])
      await beforeSend?.()
      await accepted?.('remote-1')
      return pngUrl
    })
    const result = await generateImageToAsset({ ...base, referenceMediaIds: ['B', 'A'] })
    expect(result.mime).toBe('image/png')
  })
  it('does not spend after the authorization or origin changes during local preflight', async () => {
    viduImage.mockImplementationOnce(
      async (_p, _args, _signal, _accepted, _original, beforeSend) => {
        f.provider = { ...f.provider, baseURL: 'https://service.vidu.com' }
        await beforeSend?.()
        throw new Error('post must not run')
      }
    )
    await expect(generateImageToAsset(base)).rejects.toMatchObject({ code: 'PROVIDER_DRIFTED' })
    expect(f.db.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({ n: 0 })
  })
  it('never converts malformed edit output fields to a paid PNG/default GIF', async () => {
    const ref = await saveBufferAsset('p', png, '.png', 'reference')
    for (const fields of [
      { outputFormat: 'svg' },
      { gifPreset: '640x640_16' },
      { outputFormat: 'gif', gifPreset: 'incorrect' },
      { outputFormat: 'gif', aspectRatio: '16:9' },
      { outputFormat: 'gif', resolution: '2k' }
    ]) {
      await expect(
        transformImageEdit({
          ...base,
          sourceMediaId: ref.id,
          config: {
            size: 'auto',
            version: 1,
            modelKey: '',
            instruction: 'edit',
            annotations: [],
            ...fields
          }
        } as Parameters<typeof transformImageEdit>[0])
      ).rejects.toThrow(/格式|GIF/)
    }
    expect(viduImage).not.toHaveBeenCalled()
  })
  it('resumes original Dreamina account only and verifies a 1.5k edit with real reference files', async () => {
    useDreamina()
    const portrait = createCanvas(90, 160).toBuffer('image/png')
    const ref = await saveBufferAsset('p', portrait, '.png', 'reference')
    const paths: string[] = []
    dreamImage.mockImplementation(
      async (args, _signal, accepted, original, beforeSend, _rejected, identity) => {
        expect(identity).toBe('private-account')
        expect(args.resolution).toBe('1.5k')
        expect(args.ratio).toBe('9:16')
        if (!original) {
          expect(args.referencePaths).toHaveLength(2)
          for (const file of args.referencePaths) {
            expect(readFileSync(file).length).toBeGreaterThan(0)
            paths.push(file)
          }
          await beforeSend?.()
          accepted?.('accepted-edit')
          throw new Error('download unavailable')
        }
        expect(original).toBe('accepted-edit')
        expect(args.referencePaths).toEqual([])
        return pngUrl
      }
    )
    const request = {
      ...base,
      modelId: '5.0Pro',
      sourceMediaId: ref.id,
      config: {
        modelKey: 'provider::5.0Pro',
        version: 1 as const,
        size: 'auto',
        resolution: '1.5k' as const,
        instruction: 'edit',
        annotations: []
      }
    }
    await expect(transformImageEdit(request)).rejects.toMatchObject({ code: 'TASK_RECOVERABLE' })
    for (const path of paths) expect(() => readFileSync(path)).toThrow()
    f.provider.dreaminaAccountFingerprint = 'new-account'
    await expect(transformImageEdit(request)).rejects.toMatchObject({ code: 'PROVIDER_DRIFTED' })
    f.provider.dreaminaAccountFingerprint = 'private-account'
    const asset = await transformImageEdit(request)
    expect(asset.mime).toBe('image/png')
    expect(await verifiedImage(readFileSync(join(f.dir, asset.path)))).toMatchObject({ width: 32, height: 57 })
    expect(dreamImage).toHaveBeenCalledTimes(2)
  })
})

describe('CLI video receipt recovery and feature preflight', () => {
  it('does not accept an invalid model, a missing tail, or an explicit unsupported duration', async () => {
    useDreamina()
    const request = {
      projectId: 'p',
      providerId: 'provider',
      nodeId: 'video',
      prompt: 'move',
      modelId: 'seedance2.5'
    }
    for (const bad of [
      { ...request, mode: 'first-last-frame' as const, firstFrameMediaId: 'a' },
      { ...request, mode: 'text' as const, params: { duration: 31 } },
      { ...request, mode: 'text' as const, params: { duration: '4' } as never },
      { ...request, mode: 'text' as const, params: { unknown: true } as never },
      { ...request, mode: 'reference' as const, firstFrameMediaId: '' },
      { ...request, modelId: 'seedance2.5-fallback' },
      { ...request, mode: 'reference' as const, referenceImageMediaIds: ['A', 'A'] },
      {
        ...request,
        mode: 'reference' as const,
        referenceImageMediaIds: ['A'],
        firstFrameMediaId: 'a'
      },
      {
        ...request,
        mode: 'reference' as const,
        referenceImageMediaIds: ['A'],
        referenceVideoMediaIds: ['B'],
        lastFrameMediaId: 'z'
      }
    ])
      await expect(submitVideoTask(() => {}, bad)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(vi.mocked(submitVideoWithDreamina)).not.toHaveBeenCalled()
    expect(f.db.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({ n: 0 })
  })
  it('bounds Vidu downloads by declared and actual bytes without leaving partial files', async () => {
    const url = 'https://cdn.example.invalid/sample'
    const target = join(f.dir, 'sample.part')
    const fetchFile = () => downloadToTempFile(url, target, undefined, 'error', 4)
    for (const response of [
      new Response('12', { headers: { 'Content-Length': '5' } }),
      new Response(new Uint8Array(5)),
      new Response(new Uint8Array(5), { headers: { 'Content-Length': '1' } })
    ]) {
      vi.mocked(fetch).mockResolvedValueOnce(response)
      await expect(fetchFile()).rejects.toMatchObject({ code: 'DOWNLOAD_SIZE_LIMIT' })
      expect(() => readFileSync(target)).toThrow()
    }
    vi.mocked(fetch).mockResolvedValueOnce(new Response('html', { headers: { 'Content-Type': 'text/html' } }))
    await expect(fetchFile()).rejects.toMatchObject({ code: 'DOWNLOAD_MEDIA_TYPE' })
    expect(() => readFileSync(target)).toThrow()
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response('1234', { headers: { 'Content-Type': 'application/octet-stream' } })
    )
    expect(readFileSync(await fetchFile(), 'utf8')).toBe('1234')
    expect(vi.mocked(fetch).mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true)
  })
  it.skipIf(!toolsReady)(
    'rejects HTML, broken MP4 and audio-only bytes then imports the original Vidu movie once',
    async () => {
      f.provider.models.push({ id: '3.2', modality: 'video', operations: ['video.generate'] })
      const render = (asset: string, codec: string[]) => {
        const out = join(f.dir, codec[0] === '-c:v' ? 'valid.mp4' : 'audio.mp4')
        execFileSync(
          resolveFfmpegBinary(),
          ['-v', 'error', '-f', 'lavfi', '-i', asset, '-t', '0.5', '-threads', '1', ...codec, out],
          { timeout: 10000, windowsHide: true }
        )
        return readFileSync(out)
      }
      const mp4 = render('color=red:size=48x32:rate=10', ['-c:v', 'mpeg4'])
      const audio = render('sine=frequency=440', ['-c:a', 'aac'])
      vi.useFakeTimers()
      const submit = vi.mocked(submitVideoWithVidu)
      const poll = vi.mocked(pollVideoWithVidu)
      submit.mockImplementationOnce(async (_p, args, beforeSend) => {
        expect(args.params).toMatchObject({ resolution: '1080p', duration: 1 })
        await beforeSend?.()
        return 'original-vidu'
      })
      poll.mockResolvedValueOnce({ status: 'unknown' })
      const request = {
        projectId: 'p',
        providerId: 'provider',
        nodeId: 'q3',
        prompt: 'move',
        modelId: '3.2',
        mode: 'reference' as const
      }
      const { taskId } = await submitVideoTask(() => {}, request)
      await vi.advanceTimersByTimeAsync(10_010)
      vi.useRealTimers()
      expect(getVideoTask(taskId)?.status).toBe('unknown')
      const url = 'https://cdn.example.invalid/private-signed-video'
      poll.mockResolvedValue({ status: 'succeeded', url })
      const fakeDownload = (buf: Buffer) => {
        vi.mocked(fetch).mockResolvedValueOnce(
          new Response(new Uint8Array(buf), {
            status: 200,
            headers: { 'content-type': 'video/mp4' }
          })
        )
      }
      for (const invalid of [Buffer.from('<html>maintenance</html>'), mp4.subarray(0, 32), audio]) {
        fakeDownload(invalid)
        const failed = await controlVideoTask(taskId)
        expect(failed?.status).toBe('unknown')
        expect(failed?.mediaId).toBeFalsy()
        expect(f.db.prepare('SELECT count(*) AS n FROM media').get()).toEqual({ n: 0 })
        const row = f.db.prepare('SELECT input,output,error FROM tasks WHERE id=?').get(taskId)
        expect(JSON.stringify(row)).toContain('original-vidu')
        expect(JSON.stringify(row)).not.toContain(url)
      }
      fakeDownload(mp4)
      const [a, b] = await Promise.all([controlVideoTask(taskId), controlVideoTask(taskId)])
      expect(a?.status).toBe('success')
      expect(a?.mediaId).toBe(b?.mediaId)
      expect(readFileSync(join(f.dir, a!.mediaPath!))).toEqual(mp4)
      expect(submit).toHaveBeenCalledTimes(1)
      expect(poll).toHaveBeenCalledTimes(5)
      expect(fetch).toHaveBeenCalledTimes(4)
      expect(f.db.prepare('SELECT count(*) AS n FROM media').get()).toEqual({ n: 1 })
    },
    20000
  )
  it('reconciles an interrupted Dreamina receipt once, via the locked original download only', async () => {
    useDreamina()
    vi.useFakeTimers()
    const submit = vi.mocked(submitVideoWithDreamina)
    const poll = vi.mocked(pollVideoWithDreamina)
    submit.mockImplementationOnce(async (args, beforeSend, identity) => {
      expect(identity).toBe('private-account')
      expect(args.mode).toBe('text')
      await beforeSend?.()
      return 'original-video'
    })
    poll.mockResolvedValueOnce({ status: 'unknown' })
    const request = {
      projectId: 'p',
      providerId: 'provider',
      nodeId: 'video',
      prompt: 'move',
      modelId: 'seedance2.5',
      mode: 'reference' as const,
      params: { duration: 4, resolution: '480p' }
    }
    const { taskId } = await submitVideoTask(() => {}, request)
    await vi.advanceTimersByTimeAsync(10_010)
    vi.useRealTimers()
    expect(getVideoTask(taskId)?.status).toBe('unknown')
    f.provider.dreaminaAccountFingerprint = 'new-account'
    expect((await controlVideoTask(taskId))?.status).toBe('unknown')
    expect(poll).toHaveBeenCalledTimes(1)
    f.provider.dreaminaAccountFingerprint = 'private-account'
    const downloadTo = vi.fn(async (target: string) => writeFileSync(target, 'original-media-only'))
    poll.mockResolvedValueOnce({ status: 'succeeded', downloadTo })
    const [a, b] = await Promise.all([controlVideoTask(taskId), controlVideoTask(taskId)])
    expect(a?.status).toBe('success')
    expect(b?.mediaId).toBe(a?.mediaId)
    expect(readFileSync(join(f.dir, a!.mediaPath!), 'utf8')).toBe('original-media-only')
    expect(submit).toHaveBeenCalledTimes(1)
    expect(downloadTo).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('CLI free connection probes and external input parity', () => {
  it('only reads the saved Vidu token for its original endpoint, accepts zero credits without revealing them', async () => {
    const draft = { ...f.provider, apiKey: '' }
    await expect(
      draftToConfig({ ...draft, baseURL: 'https://service.vidu.com' })
    ).rejects.toMatchObject({ code: 'PROVIDER_NO_KEY' })
    vi.mocked(runViduJson).mockResolvedValueOnce({ credits: 0, private: 'sensitive' })
    const result = await probeProvider(draft)
    expect(result.summary).toContain('未生成')
    expect(JSON.stringify(result)).not.toContain('sensitive')
    expect(vi.mocked(runViduJson).mock.calls[0][1]).toEqual(['quota', 'credit'])
    vi.mocked(runViduJson).mockResolvedValueOnce({})
    await expect(freeConnectionMessage(f.provider)).rejects.toThrow('无法确认')
    expect(fetch).not.toHaveBeenCalled()
  })
  it('does not declare Dreamina connected when logged out or switched to a different account', async () => {
    useDreamina()
    const mock = vi.mocked(probeDreamina)
    mock.mockResolvedValueOnce({ version: '1.4.22', loggedIn: false, message: 'private' })
    await expect(freeConnectionMessage(f.provider)).rejects.toMatchObject({
      code: 'DREAMINA_AUTH_REQUIRED'
    })
    mock.mockResolvedValueOnce({
      version: '1.4.22',
      loggedIn: true,
      accountFingerprint: 'changed',
      message: 'private'
    })
    await expect(freeConnectionMessage(f.provider)).rejects.toMatchObject({
      code: 'PROVIDER_DRIFTED'
    })
    expect(fetch).not.toHaveBeenCalled()
  })
  it('admits bounded references and GIF fields in both image contracts and rejects unsupported combinations', () => {
    expect(resolveNodeParams('image-gen', { count: 9 }).ok).toBe(true)
    expect(resolveNodeParams('image-gen', { count: 10 }).ok).toBe(false)
    for (const type of ['image-gen', 'image-edit']) {
      expect(
        resolveNodeParams(type, { outputFormat: 'gif', gifPreset: '640x640_16' })
      ).toMatchObject({
        ok: true,
        params: {
          aspectRatio: '1:1',
          resolution: '1k',
          outputFormat: 'gif',
          gifPreset: '640x640_16'
        }
      })
      for (const bad of [
        { outputFormat: 'svg' },
        { outputFormat: 'gif', resolution: '4k' },
        { gifPreset: '640x640_16' }
      ])
        expect(resolveNodeParams(type, bad).ok).toBe(false)
    }
    const refs = (n: number) => [
      {
        targetPortId: 'in-images',
        values: Array.from({ length: n }, (_, i) => ({
          kind: 'image' as const,
          mediaId: String(i),
          mediaPath: 'img.png',
          mime: 'image/png',
          contentSha256: 'a'.repeat(64)
        }))
      }
    ]
    expect(imageGenFlowInputsValid(refs(19))).toBe(true)
    expect(imageGenFlowInputsValid(refs(20))).toBe(false)
  })
})
