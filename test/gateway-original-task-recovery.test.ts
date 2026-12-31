import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ProviderConfig } from '../src/shared/types'

const fixture = vi.hoisted(() => ({
  provider: null as unknown as ProviderConfig
}))

vi.mock('../src/main/gateway/providers.repo', () => ({
  getProvider: async () => fixture.provider
}))

import { closeDb, getDb } from '../src/main/store/db'
import { createProject } from '../src/main/store/projects.repo'
import { getMediaAsset, readMediaBuffer } from '../src/main/store/media.repo'
import { generationConnectionDigest } from '../src/main/gateway/generation-receipts'
import { recoverToapisImageTask } from '../src/main/gateway/image'
import { recoverMiniMaxSpeechTask } from '../src/main/gateway/audio'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
const prevDataDir = process.env.CANVAS_DATA_DIR
let root: string
let projectId: string
const calls: Array<{ url: string; method: string }> = []

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-gateway-recovery-'))
  process.env.CANVAS_DATA_DIR = root
  projectId = createProject('原任务取回').id
  calls.length = 0
})

afterEach(() => {
  closeDb()
  vi.unstubAllGlobals()
  if (prevDataDir === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = prevDataDir
  rmSync(root, { recursive: true, force: true })
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

function stubFetch(handler: (url: string, method: string) => Response | undefined): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      calls.push({ url, method })
      const response = handler(url, method)
      if (!response) return new Response('not found', { status: 404 })
      return response
    })
  )
}

function seedTask(input: {
  id: string
  kind: string
  provider: ProviderConfig
  receipt: Record<string, unknown>
  status?: string
  output?: string | null
}): void {
  const now = Date.now()
  getDb()
    .prepare(
      `INSERT INTO tasks
        (id, provider_id, model_id, node_id, project_id, kind, status, input, output, error, attempts, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,NULL,0,?,?)`
    )
    .run(
      input.id,
      input.provider.id,
      'model-1',
      'node-1',
      projectId,
      input.kind,
      input.status ?? 'running',
      JSON.stringify({
        connection: generationConnectionDigest(input.provider),
        receipt: input.receipt
      }),
      input.output ?? null,
      now,
      now
    )
}

describe('original supplier task recovery (GET only)', () => {
  it('fetches an existing ToAPIS image by its original task id without submitting a new task', async () => {
    const provider: ProviderConfig = {
      id: 'p-toapis',
      name: 'ToAPIS',
      specId: 'toapis',
      baseURL: 'https://toapis.example/v1',
      apiKey: 'secret-toapis',
      headers: {},
      models: [],
      createdAt: 0
    }
    fixture.provider = provider
    seedTask({
      id: 'gw-image',
      kind: 'image.generate',
      provider,
      receipt: { taskId: 'remote-image-1', referenceHashes: [] }
    })
    stubFetch((url) => {
      if (url === 'https://toapis.example/v1/images/generations/remote-image-1') {
        return jsonResponse({
          id: 'remote-image-1',
          task_id: 'remote-image-1',
          status: 'completed',
          data: [{ url: 'https://files.example/result.png' }]
        })
      }
      if (url === 'https://files.example/result.png') {
        return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })
      }
      return undefined
    })

    const result = await recoverToapisImageTask('gw-image', projectId)
    expect(result).toMatchObject({ status: 'succeeded' })
    if (result.status !== 'succeeded') throw new Error('expected recovered image')
    expect(getMediaAsset(result.mediaId)).toBeTruthy()
    expect((await readMediaBuffer(result.mediaId)).buf).toEqual(PNG)
    expect(calls).toEqual([
      {
        url: 'https://toapis.example/v1/images/generations/remote-image-1',
        method: 'GET'
      },
      { url: 'https://files.example/result.png', method: 'GET' }
    ])
    expect(calls.every((call) => call.method === 'GET')).toBe(true)
    const row = getDb()
      .prepare('SELECT status,output FROM tasks WHERE id=?')
      .get('gw-image') as { status: string; output: string }
    expect(row.status).toBe('success')
    expect(JSON.parse(row.output)).toEqual({ mediaId: result.mediaId })

    // A second recovery reuses the committed local media and performs no network call.
    const second = await recoverToapisImageTask('gw-image', projectId)
    expect(second).toEqual({ status: 'succeeded', mediaId: result.mediaId })
    expect(calls).toHaveLength(2)
  })

  it('keeps a queued ToAPIS image pending and rejects id mismatches or connection drift', async () => {
    const provider: ProviderConfig = {
      id: 'p-toapis',
      name: 'ToAPIS',
      specId: 'toapis',
      baseURL: 'https://toapis.example/v1',
      apiKey: 'secret-toapis',
      headers: {},
      models: [],
      createdAt: 0
    }
    fixture.provider = provider
    seedTask({
      id: 'gw-image-pending',
      kind: 'image.generate',
      provider,
      receipt: { taskId: 'remote-image-2', referenceHashes: [] }
    })
    stubFetch((url) => {
      if (url.endsWith('/images/generations/remote-image-2'))
        return jsonResponse({ id: 'remote-image-2', task_id: 'remote-image-2', status: 'running' })
      return undefined
    })
    expect(await recoverToapisImageTask('gw-image-pending', projectId)).toEqual({
      status: 'pending'
    })
    expect(calls.every((call) => call.method === 'GET')).toBe(true)
    expect(
      (getDb().prepare('SELECT status FROM tasks WHERE id=?').get('gw-image-pending') as {
        status: string
      }).status
    ).toBe('running')

    seedTask({
      id: 'gw-image-mismatch',
      kind: 'image.generate',
      provider,
      receipt: { taskId: 'remote-image-3', referenceHashes: [] }
    })
    stubFetch((url) => {
      if (url.endsWith('/images/generations/remote-image-3'))
        return jsonResponse({
          id: 'remote-other',
          task_id: 'remote-other',
          status: 'completed',
          data: [{ url: 'https://files.example/should-not-download.png' }]
        })
      return undefined
    })
    expect(await recoverToapisImageTask('gw-image-mismatch', projectId)).toEqual({
      status: 'blocked',
      errorCode: 'PROVIDER_TASK_MISMATCH'
    })
    expect(calls.some((call) => call.url.includes('should-not-download'))).toBe(false)

    fixture.provider = { ...provider, apiKey: 'rotated-secret' }
    calls.length = 0
    expect(await recoverToapisImageTask('gw-image-pending', projectId)).toEqual({
      status: 'blocked',
      errorCode: 'PROVIDER_DRIFTED'
    })
    expect(calls).toEqual([])
  })

  it('recovers MiniMax speech by querying the original async task and downloading its file', async () => {
    const provider: ProviderConfig = {
      id: 'p-minimax',
      name: 'MiniMax',
      specId: 'minimax',
      baseURL: 'https://minimax.example',
      apiKey: 'secret-minimax',
      headers: {},
      models: [],
      createdAt: 0
    }
    fixture.provider = provider
    seedTask({
      id: 'gw-speech',
      kind: 'speech.synthesize',
      provider,
      receipt: { taskId: 'task-abc', audioFormat: 'mp3' }
    })
    const audioBytes = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 7)])
    stubFetch((url) => {
      if (url === 'https://minimax.example/v1/query/t2a_async_query_v2?task_id=task-abc') {
        return jsonResponse({
          base_resp: { status_code: 0, status_msg: 'success' },
          task_id: 'task-abc',
          status: 'Success',
          file_id: 'file-123'
        })
      }
      if (url === 'https://minimax.example/v1/files/retrieve?file_id=file-123') {
        return jsonResponse({
          base_resp: { status_code: 0, status_msg: 'success' },
          file_id: 'file-123',
          file: { file_id: 'file-123', download_url: 'https://files.example/voice.mp3' }
        })
      }
      if (url === 'https://files.example/voice.mp3') {
        return new Response(audioBytes, { status: 200, headers: { 'content-type': 'audio/mpeg' } })
      }
      return undefined
    })

    const result = await recoverMiniMaxSpeechTask('gw-speech', projectId)
    expect(result).toMatchObject({ status: 'succeeded' })
    if (result.status !== 'succeeded') throw new Error('expected recovered speech')
    expect((await readMediaBuffer(result.mediaId)).buf).toEqual(audioBytes)
    expect(calls).toEqual([
      {
        url: 'https://minimax.example/v1/query/t2a_async_query_v2?task_id=task-abc',
        method: 'GET'
      },
      { url: 'https://minimax.example/v1/files/retrieve?file_id=file-123', method: 'GET' },
      { url: 'https://files.example/voice.mp3', method: 'GET' }
    ])
    expect(calls.every((call) => call.method === 'GET')).toBe(true)
    expect(
      (getDb().prepare('SELECT status FROM tasks WHERE id=?').get('gw-speech') as {
        status: string
      }).status
    ).toBe('success')
  })

  it('supports a MiniMax receipt that already holds a fileId and leaves unfinished tasks pending', async () => {
    const provider: ProviderConfig = {
      id: 'p-minimax',
      name: 'MiniMax',
      specId: 'minimax',
      baseURL: 'https://minimax.example',
      apiKey: 'secret-minimax',
      headers: {},
      models: [],
      createdAt: 0
    }
    fixture.provider = provider
    seedTask({
      id: 'gw-file-only',
      kind: 'speech.synthesize',
      provider,
      receipt: { fileId: 'file-999', audioFormat: 'wav' }
    })
    const wav = Buffer.from('RIFFxxxxWAVEfmt ')
    stubFetch((url) => {
      if (url === 'https://minimax.example/v1/files/retrieve?file_id=file-999') {
        return jsonResponse({
          base_resp: { status_code: 0 },
          file_id: 'file-999',
          file: { file_id: 'file-999', download_url: 'https://files.example/voice.wav' }
        })
      }
      if (url === 'https://files.example/voice.wav') {
        return new Response(wav, { status: 200, headers: { 'content-type': 'audio/wav' } })
      }
      return undefined
    })
    const result = await recoverMiniMaxSpeechTask('gw-file-only', projectId)
    expect(result).toMatchObject({ status: 'succeeded' })
    if (result.status !== 'succeeded') throw new Error('expected recovered fileId')
    expect(getMediaAsset(result.mediaId)?.mime).toBe('audio/wav')
    expect(calls.some((call) => call.url.includes('t2a_async_query'))).toBe(false)

    seedTask({
      id: 'gw-speech-waiting',
      kind: 'speech.synthesize',
      provider,
      receipt: { taskId: 'task-waiting', audioFormat: 'mp3' }
    })
    stubFetch((url) => {
      if (url === 'https://minimax.example/v1/query/t2a_async_query_v2?task_id=task-waiting') {
        return jsonResponse({
          base_resp: { status_code: 0 },
          task_id: 'task-waiting',
          status: 'Queueing'
        })
      }
      return undefined
    })
    expect(await recoverMiniMaxSpeechTask('gw-speech-waiting', projectId)).toEqual({
      status: 'pending'
    })
    expect(
      (getDb().prepare('SELECT status FROM tasks WHERE id=?').get('gw-speech-waiting') as {
        status: string
      }).status
    ).toBe('running')
  })
})
