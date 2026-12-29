import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { createServer } from 'node:http'
import { createCanvas } from '@napi-rs/canvas'
import { generateImageToAsset, generateImageEditToAsset } from '../src/main/gateway/image'
import { boundedBytes, verifiedImage } from '../src/main/gateway/image-protocol'
import { generateSpeechToAsset } from '../src/main/gateway/audio'
import { buildVoiceCloneBody, uploadMiniMaxFile } from '../src/main/gateway/voice'
import { DEFAULT_TTS_CONFIG } from '../src/shared/tts'
import { DEFAULT_SPEECH_CONFIG } from '../src/shared/speech'
import type { MediaAsset, ProviderConfig } from '../src/shared/types'

const state = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  files: new Map<string, Partial<MediaAsset>>(),
  credential: 'private-credential',
  baseURL:'https://model.invalid'
}))
vi.mock('../src/main/store/db', () => ({ getDb: () => state.db }))
vi.mock('../src/main/store/media.repo', () => ({
  saveBufferAsset: async (project: string, buf: Buffer, ext: string) => {
    const id = 'output-' + state.files.size
    const asset = {
      id,
      path: 'projects/' + project + '/media/' + id + ext,
      sizeBytes: buf.length,
      mime: ext === '.png' ? 'image/png' : 'audio/mpeg'
    }
    state.files.set(id, asset)
    return asset
  },
  getMediaAsset: (id: string) => state.files.get(id)
}))
vi.mock('../src/main/gateway/providers.repo', () => ({
  getProvider: async (id: string) => ({
    id,
    specId: id,
    baseURL: state.baseURL,
    apiKey: state.credential,
    models: []
  })
}))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), error: vi.fn() } }))
vi.mock('../src/main/gateway/dreamina-cli', () => ({}))
vi.mock('../src/main/media/video-transform', () => ({}))
vi.mock('../src/main/media/media-probe', () => ({}))

const png = createCanvas(2, 2).toBuffer('image/png')
const image = {
  projectId: 'project',
  providerId: 'toapis',
  modelId: 'gpt-image-2-vip',
  prompt: 'private-prompt',
  generation: { nodeId: 'template' }
}
const ready = (id: string) =>
  Response.json({
    task_id: id,
    status: 'completed',
    data: [{ url: 'data:image/png;base64,' + png.toString('base64') }]
  })
const speech = {
  projectId: 'project',
  providerId: 'minimax',
  modelId: 'speech-2.8-hd',
  text: 'private-text',
  voiceId: '',
  config: DEFAULT_SPEECH_CONFIG,
  generation: { nodeId: 'speech' }
}

beforeEach(() => {
  vi.useFakeTimers()
  state.db = new Database(':memory:')
  state.db.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY,provider_id TEXT,model_id TEXT,node_id TEXT,project_id TEXT,kind TEXT,
    status TEXT,input TEXT,output TEXT,attempts INTEGER,created_at INTEGER,updated_at INTEGER
  )`)
  state.files.clear()
  state.credential = 'private-credential'
  state.baseURL='https://model.invalid'
})
afterEach(() => {
  state.db.close()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function settle<T>(pending: Promise<T>): Promise<T> {
  // Attach rejection handling immediately, including failures racing the poll timer.
  void pending.catch(() => {})
  await vi.advanceTimersByTimeAsync(2600)
  return pending
}

describe('receipt recovery with the real gateway and SQLite', () => {
  it('resumes a 3-image batch after a restart without submitting the completed or accepted items again', async () => {
    let posts = 0
    let disconnected = true
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push(url)
        if (init.method === 'POST')
          return Response.json({
            task_id: 'remote-' + ++posts,
            status: 'queued',
            status_url: 'https://model.invalid/status'
          })
        const id = url.split('/').pop()!
        if (id === 'remote-2' && disconnected) return new Response('{}', { status: 503 })
        return ready(id)
      })
    )
    const run = (index: number, runId: string) =>
      settle(
        generateImageToAsset({
          ...image,
          generation: { nodeId: 'template', count: 3, index },
          diagnostics: { runId }
        })
      )
    const first = await run(0, 'a')
    await expect(run(1, 'a')).rejects.toThrow('503')
    const snapshot = state.db.serialize()
    expect(JSON.stringify(state.db.prepare('SELECT * FROM tasks').all())).not.toMatch(
      /private-|https:/
    )
    state.db.close()
    state.db = new Database(snapshot)
    state.credential = 'changed'
    await expect(run(1, 'b')).rejects.toThrow('原供应商')
    state.credential = 'private-credential'
    disconnected = false
    expect(await run(0, 'b')).toEqual(first)
    // Re-fetching the accepted original has no trustworthy new generation duration.
    expect((await run(1, 'b')).generationRecovered).toBe(true)
    expect((await run(2, 'b')).generationRecovered).toBeUndefined()
    expect(posts).toBe(3)
    expect(state.files.size).toBe(3)
    expect(calls.some((url) => url.includes('/status'))).toBe(false)
    expect(state.db.prepare('SELECT id FROM tasks').all()).toHaveLength(0)
    await run(0, 'new-intent')
    expect(posts).toBe(4)
  })

  it('does not replay an uncertain POST without a receipt or merge identical prompts across loop items', async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error('connection lost'))
    vi.stubGlobal('fetch', fetcher)
    const request = (item: string) =>
      generateImageToAsset({
        ...image,
        generation: {
          nodeId: 'template',
          iteration: { loopId: 'loop', itemId: item, itemRunId: 'r-' + item }
        }
      })
    await expect(request('a')).rejects.toThrow()
    await expect(request('a')).rejects.toThrow('未重复提交')
    await expect(request('b')).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(state.files.size).toBe(0)
  })

  it('retries only the original edit GET after a wrong receipt; no repeated reference upload', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ url: 'https://input.invalid/private' }))
      .mockResolvedValueOnce(Response.json({ id: 'original', status: 'queued' }))
      .mockResolvedValueOnce(ready('wrong'))
      .mockResolvedValueOnce(ready('original'))
    vi.stubGlobal('fetch', fetcher)
    const run = () =>
      settle(
        generateImageEditToAsset(
          {
            ...image,
            sourceMediaId: 'source',
            config: {} as never
          },
          [png]
        )
      )
    await expect(run()).rejects.toThrow('不一致')
    expect(state.files.size).toBe(0)
    expect(JSON.stringify(state.db.prepare('SELECT input FROM tasks').all())).not.toContain(
      'input.invalid'
    )
    await run()
    expect(fetcher.mock.calls.map((call) => call[1].method ?? 'GET')).toEqual([
      'POST',
      'POST',
      'GET',
      'GET'
    ])
    expect(state.files.size).toBe(1)
  })

  it('only queries the same receipt after a business-error envelope or reordering a stable loop item', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: 'ordered', status: 'queued' }))
      .mockResolvedValueOnce(Response.json({ success: false, error: 'auth' }))
      .mockResolvedValueOnce(ready('ordered'))
    vi.stubGlobal('fetch', fetcher)
    const run = (itemRunId: string) =>
      settle(
        generateImageToAsset({
          ...image,
          generation: {
            nodeId: 'template',
            iteration: { loopId: 'loop', itemId: 'stable-item', itemRunId }
          }
        })
      )
    await expect(run('a:item:0')).rejects.toMatchObject({ code: 'TASK_RECOVERABLE' })
    await run('b:item:4')
    expect(fetcher.mock.calls.map((call) => call[1].method ?? 'GET')).toEqual([
      'POST',
      'GET',
      'GET'
    ])
    expect(state.files.size).toBe(1)
  })

  it('never accepts a failed/cancelled task with an echoed URL as a new image', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: 'pending', status: 'queued' }))
      .mockResolvedValueOnce(
        Response.json({ id: 'pending', status: 'cancelled', url: 'https://bad.invalid' })
      )
    vi.stubGlobal('fetch', fetcher)
    await expect(settle(generateImageToAsset(image))).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(state.files.size).toBe(0)
  })

  it('rejects control pages, malformed data and mismatched types and cancels large downloads', async () => {
    await expect(verifiedImage(Buffer.from('{}'), 'image/png')).rejects.toThrow()
    await expect(verifiedImage(Buffer.from('<html>'))).rejects.toThrow()
    await expect(verifiedImage(Buffer.alloc(0))).rejects.toThrow()
    await expect(verifiedImage(png.subarray(0, 24))).rejects.toThrow()
    await expect(verifiedImage(png, 'image/jpeg')).rejects.toThrow()
    await expect(verifiedImage(png, 'application/octet-stream')).resolves.toMatchObject({
      ext: '.png'
    })
    const cancel = vi.fn()
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(5))
      },
      cancel
    })
    await expect(boundedBytes(new Response(stream), 4)).rejects.toThrow('上限')
    expect(cancel).toHaveBeenCalledOnce()
  })

  it.each([1004, 1002])(
    'releases a MiniMax speech submission explicitly rejected by its HTTP 200 auth envelope (%s)',
    async (statusCode) => {
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ base_resp: { status_code: statusCode, status_msg: 'invalid api key' } })
        )
        .mockResolvedValueOnce(Response.json({ task_id: 'speech-task' }))
        .mockResolvedValueOnce(
          Response.json({ task_id: 'speech-task', status: 'Success', file_id: 'speech-file' })
        )
        .mockResolvedValueOnce(
          Response.json({ file: { file_id: 'speech-file', download_url: 'https://audio.invalid' } })
        )
        .mockResolvedValueOnce(new Response('ID3mock'))
      vi.stubGlobal('fetch', fetcher)
      await expect(generateSpeechToAsset(speech)).rejects.toMatchObject({
        code: 'GENERATION_REJECTED'
      })
      expect(state.db.prepare('SELECT id FROM tasks').all()).toHaveLength(0)
      expect(fetcher).toHaveBeenCalledTimes(1)
      await generateSpeechToAsset(speech)
      expect(fetcher.mock.calls.filter((call) => call[1]?.method === 'POST')).toHaveLength(2)
      expect(state.files.size).toBe(1)
    }
  )

  it('validates MiniMax speech parameters before reserving a remote submission', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    await expect(
      generateSpeechToAsset({ ...speech, modelId: 'unsupported-model' })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(fetcher).not.toHaveBeenCalled()
    expect(state.db.prepare('SELECT id FROM tasks').all()).toHaveLength(0)
  })

  it.each([
    { base_resp: { status_code: 1004 }, task_id: 'possibly-accepted' },
    { base_resp: { status_code: 1000, status_msg: 'unknown error' } }
  ])(
    'retains the speech submission when rejection does not prove non-acceptance',
    async (payload) => {
      const fetcher = vi.fn().mockResolvedValueOnce(Response.json(payload))
      vi.stubGlobal('fetch', fetcher)
      await expect(generateSpeechToAsset(speech)).rejects.toMatchObject({
        code: 'TASK_OUTCOME_UNKNOWN'
      })
      await expect(generateSpeechToAsset(speech)).rejects.toMatchObject({
        code: 'TASK_OUTCOME_UNKNOWN'
      })
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(state.db.prepare('SELECT id FROM tasks').all()).toHaveLength(1)
    }
  )

  it('releases only the selected legacy speech receipt after a human decision, without submitting again', async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error('connection lost'))
    vi.stubGlobal('fetch', fetcher)
    const other = { ...speech, generation: { nodeId: 'other-speech' } }
    await expect(generateSpeechToAsset(speech)).rejects.toMatchObject({ code: 'TASK_OUTCOME_UNKNOWN' })
    await expect(generateSpeechToAsset(other)).rejects.toMatchObject({ code: 'TASK_OUTCOME_UNKNOWN' })
    const denied = vi.fn(async () => false)
    await expect(generateSpeechToAsset(speech, denied)).rejects.toMatchObject({ code: 'TASK_OUTCOME_UNKNOWN' })
    expect(denied).toHaveBeenCalledOnce()
    expect(state.db.prepare('SELECT id FROM tasks').all()).toHaveLength(2)
    const approved = vi.fn(async () => true)
    await expect(generateSpeechToAsset(speech, approved)).rejects.toMatchObject({ code: 'GENERATION_REJECTED' })
    expect(approved).toHaveBeenCalledOnce()
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(state.db.prepare('SELECT node_id FROM tasks').all()).toEqual([{ node_id: 'other-speech' }])
    await expect(generateSpeechToAsset(speech)).rejects.toMatchObject({ code: 'TASK_OUTCOME_UNKNOWN' })
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('keeps adjacent large integer IDs exact, checks both task and file receipts, and never reposts speech', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response('{"task_id":9007199254740993}'))
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(
        new Response('{"task_id":9007199254740992,"status":"Success","file_id":"wrong"}')
      )
      .mockResolvedValueOnce(
        new Response('{"task_id":9007199254740993,"status":"Success","file_id":9007199254740995}')
      )
      .mockResolvedValueOnce(
        Response.json({ file: { file_id: 'wrong', download_url: 'https://wrong.invalid' } })
      )
      .mockResolvedValueOnce(
        new Response('{"task_id":9007199254740993,"status":"Success","file_id":9007199254740995}')
      )
      .mockResolvedValueOnce(
        Response.json({
          file: { file_id: '9007199254740995', download_url: 'https://audio.invalid' }
        })
      )
      .mockResolvedValueOnce(new Response('ID3mock'))
    vi.stubGlobal('fetch', fetcher)
    await expect(generateSpeechToAsset(speech)).rejects.toThrow()
    await expect(generateSpeechToAsset(speech)).rejects.toThrow('不一致')
    await expect(generateSpeechToAsset(speech)).rejects.toThrow('不一致')
    expect(state.files.size).toBe(0)
    await generateSpeechToAsset(speech)
    expect(fetcher.mock.calls.filter((c) => c[1].method === 'POST')).toHaveLength(1)
    expect(fetcher.mock.calls[1][0]).toContain('task_id=9007199254740993')
    expect(fetcher.mock.calls[4][0]).toContain('file_id=9007199254740995')
    expect(state.files.size).toBe(1)
  })

  it('writes the exact MiniMax numeric file ID on the voice-clone wire', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(new Response('{"file":{"file_id":9007199254740993}}'))
    )
    const fileId = await uploadMiniMaxFile(
      { baseURL: 'https://fake.invalid', apiKey: 'test' } as ProviderConfig,
      'voice_clone',
      { fileName: 'test.wav', mime: 'audio/wav', buf: Buffer.from('sample') }
    )
    expect(fileId).toBe('9007199254740993')
    const body = buildVoiceCloneBody(fileId, 'voice', DEFAULT_TTS_CONFIG)
    expect(JSON.stringify(body)).toContain('"file_id":9007199254740993')
  })
})

describe('explicit original-only image receipt recovery', () => {
  it('requires the exact persisted request, denies missing/mismatched/unknown rows and recovers by original GET only after reopen', async () => {
    let posts = 0
    let gets = 0
    let readyNow = false
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        posts++
        return Response.json({ task_id: 'original-recovery', status: 'queued' })
      }
      gets++
      expect(url).toContain('/images/generations/original-recovery')
      return readyNow ? ready('original-recovery') : new Response('{}', { status: 503 })
    }))
    const scope = { nodeId: 'template', iteration:{ loopId:'loop',itemId:'shot-a',itemRunId:'first' } }
    const request = { ...image, generation:scope }
    const read = { ...request, generation: { ...scope, recoveryOnly:true as const, iteration:{ ...scope.iteration,itemRunId:'second' } } }
    await expect(generateImageToAsset(read)).rejects.toMatchObject({ code:'TASK_OUTCOME_UNKNOWN' })
    expect(posts).toBe(0)
    await expect(settle(generateImageToAsset(request))).rejects.toMatchObject({ code:'TASK_RECOVERABLE' })
    expect(posts).toBe(1)
    const snapshot = state.db.serialize()
    state.db.close(); state.db = new Database(snapshot)
    const initialGets = gets
    const mismatched = [
      { ...read, prompt:'different prompt' },
      { ...read, projectId:'other-project' },
      { ...read, modelId:'gpt-image-2-official' },
      { ...read, generation:{ ...read.generation,nodeId:'other-node' } },
      { ...read, generation:{ ...read.generation,iteration:{ ...scope.iteration,itemId:'shot-b' } } },
      { ...read, generation:{ ...read.generation,count:2,index:1 } },
      { ...read, providerId:'not-toapis' }
    ]
    for (const entry of mismatched) await expect(generateImageToAsset(entry)).rejects.toThrow()
    state.credential='changed-connection'
    await expect(generateImageToAsset(read)).rejects.toMatchObject({code:'PROVIDER_DRIFTED'})
    expect(posts).toBe(1); expect(gets).toBe(initialGets)
    state.credential='private-credential'
    readyNow=true
    const recovered = await settle(generateImageToAsset(read))
    expect(recovered.generationRecovered).toBe(true)
    expect(posts).toBe(1)
    expect(gets).toBe(initialGets + 1)
    expect(state.files.size).toBe(1)
    await expect(generateImageToAsset(read)).rejects.toMatchObject({code:'TASK_OUTCOME_UNKNOWN'})
    expect(posts).toBe(1)
  })
  it('reads the completed first image and queries only the original second image after SQLite reopen', async () => {
    const calls: string[] = []
    let posts = 0
    let resumed = false
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const method = init.method ?? 'GET'
      calls.push(method+' '+new URL(url).pathname)
      if (method === 'POST') return Response.json({task_id:'batch-'+ ++posts,status:'queued'})
      const task = url.split('/').at(-1)!
      return task === 'batch-2' && !resumed ? new Response('{}',{status:503}) : ready(task)
    }))
    const run = (index:number) => settle(generateImageToAsset({...image,generation:{
      nodeId:'template',count:2,index,...(resumed ? {recoveryOnly:true as const} : {}),
      iteration:{loopId:'loop',itemId:'a',itemRunId:resumed ? 'two' : 'one'}
    }}))
    const first = await run(0)
    await expect(run(1)).rejects.toMatchObject({code:'TASK_RECOVERABLE'})
    const snapshot=state.db.serialize()
    state.db.close()
    state.db = new Database(snapshot)
    resumed = true
    expect(await run(0)).toMatchObject({id:first.id,generationRecovered:true})
    expect(await run(1)).toMatchObject({id:'output-1',generationRecovered:true})
    expect(calls).toEqual(['POST /images/generations','GET /images/generations/batch-1',
      'POST /images/generations','GET /images/generations/batch-2','GET /images/generations/batch-2'])
    expect(state.files.size).toBe(2)
    expect(state.db.prepare('SELECT * FROM tasks').all()).toHaveLength(0)
  })

  it.each(['task_id','taskId'] as const)('rejects a mismatched explicit %s nested inside a result array, keeps original receipt and accepts ordinary image ID', async (key) => {
    const data = 'data:image/png;base64,' + png.toString('base64')
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({task_id:'original',status:'queued'}))
      .mockResolvedValueOnce(Response.json({task_id:'original',status:'completed',
        data:[{id:'image-id',[key]:'another-original',url:data}]}))
      .mockResolvedValueOnce(Response.json({task_id:'original',status:'completed',data:[{id:'ordinary-image-id',url:data}]}))
    vi.stubGlobal('fetch',fetcher)
    await expect(settle(generateImageToAsset(image))).rejects.toMatchObject({code:'TASK_RECOVERABLE',message:expect.stringContaining('不一致')})
    expect(state.files.size).toBe(0)
    expect(state.db.prepare('SELECT status FROM tasks').all()).toEqual([{status:'running'}])
    const read={...image,generation:{...image.generation,recoveryOnly:true as const}}
    expect(await settle(generateImageToAsset(read))).toMatchObject({id:'output-0',generationRecovered:true})
    expect(fetcher.mock.calls.map(([u,i])=>[i.method ?? 'GET',new URL(u).pathname])).toEqual([
      ['POST','/images/generations'],['GET','/images/generations/original'],['GET','/images/generations/original']])
    expect(state.files.size).toBe(1)
  })

  it('rejects a mismatched explicit task ID in a terminal submission; recovery queries the original order only', async () => {
    const data = 'data:image/png;base64,'+png.toString('base64')
    const fetcher=vi.fn()
      .mockResolvedValueOnce(Response.json({task_id:'original-post',status:'completed',
        result:{images:[{taskId:'foreign',image_url:{url:data}}]}}))
      .mockResolvedValueOnce(ready('original-post'))
    vi.stubGlobal('fetch',fetcher)
    await expect(settle(generateImageToAsset(image))).rejects.toMatchObject({code:'TASK_RECOVERABLE'})
    expect(state.files.size).toBe(0)
    await expect(settle(generateImageToAsset({...image,generation:{...image.generation,recoveryOnly:true}})))
      .resolves.toMatchObject({id:'output-0',generationRecovered:true})
    expect(fetcher.mock.calls.map(([u,i])=>[i.method ?? 'GET',new URL(u).pathname])).toEqual([
      ['POST','/images/generations'],['GET','/images/generations/original-post']])
  })

  it.each(['provider_id','model_id','project_id','node_id','kind'] as const)('ordinary or recovery call rejects same receipt ID with corrupt %s before any request',async(column)=>{
    const fetcher=vi.fn().mockResolvedValueOnce(Response.json({task_id:'ordinary-id',status:'queued'}))
      .mockResolvedValueOnce(new Response('{}',{status:503}))
    vi.stubGlobal('fetch',fetcher)
    await expect(settle(generateImageToAsset(image))).rejects.toMatchObject({code:'TASK_RECOVERABLE'})
    expect(fetcher).toHaveBeenCalledTimes(2)
    state.db.prepare('UPDATE tasks SET '+column+'=?').run('wrong-owner')
    await expect(generateImageToAsset(image)).rejects.toMatchObject({code:'TASK_OUTCOME_UNKNOWN'})
    await expect(generateImageToAsset({...image,generation:{...image.generation,recoveryOnly:true}})).rejects.toMatchObject({code:'TASK_OUTCOME_UNKNOWN'})
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(state.files.size).toBe(0)
    expect(state.db.prepare('SELECT id FROM tasks').all()).toHaveLength(1)
  })
  it('never sends a second POST after a lost acknowledgement, or falls back to sync generation', async () => {
    const fetcher=vi.fn().mockRejectedValue(new Error('acknowledgement lost'))
    vi.stubGlobal('fetch',fetcher)
    await expect(generateImageToAsset(image)).rejects.toMatchObject({code:'TASK_OUTCOME_UNKNOWN'})
    const read = { ...image,generation:{...image.generation,recoveryOnly:true as const} }
    await expect(generateImageToAsset(read)).rejects.toMatchObject({code:'TASK_OUTCOME_UNKNOWN'})
    await expect(generateImageToAsset({...read,providerId:'openrouter'})).rejects.toMatchObject({code:'TASK_OUTCOME_UNKNOWN'})
    await expect(generateImageEditToAsset({...read,sourceMediaId:'source',config:{} as never},[png])).rejects.toMatchObject({code:'TASK_OUTCOME_UNKNOWN'})
    await expect(generateSpeechToAsset({...speech,generation:{ ...speech.generation,recoveryOnly:true }})).rejects.toMatchObject({code:'TASK_OUTCOME_UNKNOWN'})
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(state.files.size).toBe(0)
  })
  it('actual loopback HTTP: restart then original GET; failed remote task does not authorize another POST or imply a refund',async()=>{
    vi.useRealTimers()
    const methods:string[]=[]
    let failed=false
    const server=createServer((req,res)=>{
      methods.push(req.method+' '+req.url)
      res.setHeader('Content-Type','application/json')
      if(req.method==='POST')res.end(JSON.stringify({task_id:'one-original',status:'queued'}))
      else if(!failed){res.statusCode=503;res.end('{}')}
      else res.end(JSON.stringify({task_id:'one-original',status:'failed'}))
    })
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
    try {
      const address=server.address()
      if(!address || typeof address==='string')throw new Error('LOOPBACK_UNAVAILABLE')
      state.baseURL='http://127.0.0.1:'+address.port+'/v1'
      await expect(generateImageToAsset(image)).rejects.toMatchObject({code:'TASK_RECOVERABLE'})
      const snapshot=state.db.serialize();state.db.close();state.db=new Database(snapshot)
      failed=true
      const input={...image,generation:{...image.generation,recoveryOnly:true as const}}
      await expect(generateImageToAsset(input)).rejects.toMatchObject({code:'GENERATION_REJECTED'})
      await expect(generateImageToAsset(input)).rejects.toMatchObject({code:'TASK_OUTCOME_UNKNOWN'})
      expect(methods).toEqual(['POST /v1/images/generations','GET /v1/images/generations/one-original','GET /v1/images/generations/one-original'])
      expect(state.files.size).toBe(0)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve=>server.close(()=>resolve()))
    }
  })
})
