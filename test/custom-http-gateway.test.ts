import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ProviderConfig } from '../src/shared/types'
import type { ImageGenerateInput } from '../src/shared/contracts'
import type { DiagnosticsEventInput } from '../src/shared/observability'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from('enc:' + plain),
    decryptString: (buf: Buffer) => buf.toString().replace(/^enc:/, '')
  }
}))

const fixture = vi.hoisted(() => ({ provider: null as unknown as ProviderConfig }))

vi.mock('../src/main/gateway/factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/gateway/factory')>()
  return { ...actual, requireProvider: vi.fn(async () => fixture.provider) }
})

import { migrateDatabase } from '../src/main/store/db-migrations'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { createDesktopModelRuntime } from '../src/main/model-host/runtime'
import { closeDb } from '../src/main/store/db'
import { createProject } from '../src/main/store/projects.repo'
import { readMediaBuffer } from '../src/main/store/media.repo'
import { generateImageToAsset } from '../src/main/gateway/image'
import { getProvider } from '../src/main/gateway/providers.repo'
import { GatewayError } from '../src/main/gateway/gateway-error'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import {
  setCustomHttpTransportForTest,
  type CustomHttpTransportRequest,
  type CustomHttpTransportResponse
} from '../src/main/gateway/custom-http'
import { CUSTOM_HTTP_PROTOCOL, parseCustomHttpDeclaration, type CustomHttpDeclaration } from '../src/shared/custom-http'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAAvSURBVFiF7c4xAQAwDIAwNv+eWxl9ggHypqbD/uUcAAAAAAAAAAAAAAAAAACgagEw4wI+0ujnJgAAAABJRU5ErkJggg==',
  'base64'
)
const BASE = 'https://api.example.com'
const SECRET = 'sk-gateway-secret-556677'

const rawDeclaration = {
  protocol: CUSTOM_HTTP_PROTOCOL,
  mode: 'sync' as const,
  auth: { type: 'bearer' as const },
  request: {
    method: 'POST' as const,
    path: '/v1/images/generations',
    body: { model: '{{model}}', prompt: '{{prompt}}', size: '{{size}}' }
  },
  response: { image: { path: 'data[0].url', encoding: 'auto' as const } }
}
const asyncDeclaration = parseCustomHttpDeclaration({
  protocol: CUSTOM_HTTP_PROTOCOL,
  mode: 'async',
  auth: { type: 'bearer' },
  request: {
    method: 'POST',
    path: '/draw',
    body: { prompt: '{{prompt}}', model: '{{model}}' }
  },
  response: { taskId: 'id' },
  poll: {
    path: '/draw/{{taskId}}',
    intervalMs: 250,
    timeoutMs: 30_000,
    status: { path: 'status', done: ['done'], failed: ['failed'] },
    image: { path: 'url', encoding: 'auto' }
  }
})

const imageCapability = {
  operation: 'image.generate' as const,
  asynchronous: false,
  streaming: false,
  acceptedAssetKinds: [],
  producedAssetKinds: [],
  controls: {}
}

function json(value: unknown, status = 200): CustomHttpTransportResponse {
  return { status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(value)) }
}

function png(): CustomHttpTransportResponse {
  return { status: 200, headers: { 'content-type': 'image/png' }, body: PNG }
}

function transport(handler: (input: CustomHttpTransportRequest) => CustomHttpTransportResponse | Promise<CustomHttpTransportResponse>) {
  const requests: CustomHttpTransportRequest[] = []
  return {
    requests,
    transport: {
      request: async (input: CustomHttpTransportRequest) => {
        requests.push(input)
        return handler(input)
      }
    }
  }
}

const prevDataDir = process.env.CANVAS_DATA_DIR
let root: string
let hostDb: Database.Database
let host: SqliteModelHost

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-custom-http-'))
  process.env.CANVAS_DATA_DIR = root
  hostDb = new Database(':memory:')
  migrateDatabase(hostDb)
  host = new SqliteModelHost(hostDb)
})

afterEach(() => {
  setCustomHttpTransportForTest(undefined)
  setGatewayEventSink(null)
  closeDb()
  hostDb.close()
  if (prevDataDir === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = prevDataDir
  rmSync(root, { recursive: true, force: true })
})

async function seedCustomHost(declaration: unknown = rawDeclaration): Promise<void> {
  await host.saveConnection({
    id: 'conn-custom',
    name: '自定义生图',
    protocol: 'custom-http',
    baseUrl: BASE,
    apiKey: SECRET,
    metadata: { customHttp: declaration }
  })
  host.saveModel({
    id: 'model-custom',
    connectionId: 'conn-custom',
    modelId: 'paint-v2',
    name: 'paint-v2',
    capabilities: [imageCapability]
  })
}

describe('custom-http model catalog host', () => {
  it('saves a strict declaration, validates through the real adapter, and only clears proof when the declaration changes', async () => {
    await seedCustomHost()
    const { transport: fake } = transport((input) =>
      input.url.includes('/v1/images/generations')
        ? json({ data: [{ url: 'https://cdn.example.com/probe.png' }] })
        : png()
    )
    setCustomHttpTransportForTest(fake)
    const runtime = createDesktopModelRuntime(host)
    const result = await runtime.validateModel('conn-custom', 'model-custom', 'image.generate')
    expect(result.status).toBe('verified')
    expect((await host.getModel('model-custom'))?.validation['image.generate']?.status).toBe('verified')

    // Same semantic declaration with different key order and no new API key: proof stays.
    const reordered = {
      response: rawDeclaration.response,
      request: rawDeclaration.request,
      auth: rawDeclaration.auth,
      mode: rawDeclaration.mode,
      protocol: rawDeclaration.protocol
    }
    await host.saveConnection({
      id: 'conn-custom',
      name: '自定义生图改名',
      protocol: 'custom-http',
      baseUrl: BASE,
      metadata: { customHttp: reordered }
    })
    expect((await host.getModel('model-custom'))?.validation['image.generate']?.status).toBe('verified')

    // Changing the mapping invalidates prior validation and feature bindings.
    await host.saveConnection({
      id: 'conn-custom',
      name: '自定义生图改名',
      protocol: 'custom-http',
      baseUrl: BASE,
      metadata: { customHttp: { ...rawDeclaration, request: { ...rawDeclaration.request, path: '/v2/images/generations' } } }
    })
    const afterChange = await host.getModel('model-custom')
    expect(afterChange?.validation['image.generate']).toBeUndefined()
  })

  it('projects a verified catalog connection into the gateway provider with its declaration and secret', async () => {
    createProject('目录投影')
    const catalogHost = new SqliteModelHost((await import('../src/main/store/db')).getDb())
    await catalogHost.saveConnection({
      id: 'conn-projected',
      name: '自定义目录',
      protocol: 'custom-http',
      baseUrl: BASE,
      apiKey: SECRET,
      metadata: { customHttp: rawDeclaration }
    })
    catalogHost.saveModel({
      id: 'model-projected',
      connectionId: 'conn-projected',
      modelId: 'paint-v2',
      name: 'paint-v2',
      capabilities: [imageCapability]
    })
    const { transport: fake } = transport((input) =>
      input.url.includes('/v1/images/generations')
        ? json({ data: [{ url: 'https://cdn.example.com/dir.png' }] })
        : png()
    )
    setCustomHttpTransportForTest(fake)
    const runtime = createDesktopModelRuntime(catalogHost)
    expect((await runtime.validateModel('conn-projected', 'model-projected', 'image.generate')).status).toBe('verified')
    const provider = await getProvider('conn-projected')
    expect(provider).not.toBeNull()
    expect(provider!.specId).toBe('custom-http')
    expect(provider!.apiKey).toBe(SECRET)
    expect(provider!.customHttp).toEqual(parseCustomHttpDeclaration(rawDeclaration))
    expect(provider!.models.map((item) => item.id)).toEqual(['paint-v2'])
  })

  it('rejects invalid declarations, insecure/private URLs and non-image capabilities with stable codes', async () => {
    await expect(
      host.saveConnection({
        id: 'bad-1',
        name: 'bad',
        protocol: 'custom-http',
        baseUrl: BASE,
        metadata: { customHttp: { ...rawDeclaration, script: 'console.log(1)' } }
      })
    ).rejects.toThrow(/UNSUPPORTED_PROTOCOL_FEATURE/)

    for (const badUrl of ['http://api.example.com', 'https://127.0.0.1', 'https://192.168.1.9', 'https://169.254.169.254']) {
      await expect(
        host.saveConnection({
          id: 'bad-url',
          name: 'bad',
          protocol: 'custom-http',
          baseUrl: badUrl,
          metadata: { customHttp: rawDeclaration }
        })
      ).rejects.toThrow(/UNSUPPORTED_PROTOCOL_FEATURE/)
    }

    await host.saveConnection({ id: 'plain', name: 'plain', protocol: 'openai-compatible', baseUrl: BASE })
    await expect(
      host.saveConnection({
        id: 'plain',
        name: 'plain',
        protocol: 'openai-compatible',
        baseUrl: BASE,
        metadata: { customHttp: rawDeclaration }
      })
    ).rejects.toThrow(/UNSUPPORTED_PROTOCOL_FEATURE/)

    await seedCustomHost()
    expect(() =>
      host.saveModel({
        id: 'model-edit',
        connectionId: 'conn-custom',
        modelId: 'paint-edit',
        name: 'paint-edit',
        capabilities: [
          imageCapability,
          { ...imageCapability, operation: 'image.edit', acceptedAssetKinds: ['image'] }
        ]
      })
    ).toThrow(/UNSUPPORTED_PROTOCOL_FEATURE/)
    expect(() =>
      host.saveModel({
        id: 'model-video',
        connectionId: 'conn-custom',
        modelId: 'video-1',
        name: 'video-1',
        capabilities: [{ ...imageCapability, operation: 'video.generate' }]
      })
    ).toThrow(/UNSUPPORTED_PROTOCOL_FEATURE/)
  })
})

describe('custom-http gateway integration', () => {
  function useProvider(declaration: CustomHttpDeclaration): void {
    fixture.provider = {
      id: 'conn-custom',
      name: '自定义生图',
      specId: 'custom-http',
      baseURL: BASE,
      apiKey: SECRET,
      customHttp: declaration,
      models: [],
      createdAt: 0
    }
  }

  function imageInput(projectId: string, nodeId?: string): ImageGenerateInput {
    return {
      projectId,
      providerId: 'conn-custom',
      modelId: 'paint-v2',
      prompt: 'future city poster',
      size: '1024x1024',
      aspectRatio: '1:1',
      ...(nodeId
        ? { generation: { nodeId, iteration: { loopId: 'loop-1', itemId: 'item-1', itemRunId: 'item-run-1' }, index: 0, count: 1 } }
        : {})
    }
  }

  it('persists a reported async task id, polls only the original task on retry, and produces a verified media asset', async () => {
    const projectId = createProject('自定义 HTTP 生图').id
    useProvider(asyncDeclaration)
    const events: DiagnosticsEventInput[] = []
    setGatewayEventSink({ emit: (event) => { if (event) events.push(event) } })

    // First attempt: submit succeeds (task id is recovered), polling returns 503 (outcome unknown but recoverable).
    const first = transport((input) =>
      input.method === 'POST' ? json({ id: 'task_async_77' }) : json({ error: 'busy' }, 503)
    )
    setCustomHttpTransportForTest(first.transport)
    await expect(generateImageToAsset(imageInput(projectId, 'node-async-1'))).rejects.toMatchObject({
      code: 'TASK_RECOVERABLE'
    })
    expect(first.requests.filter((item) => item.method === 'POST')).toHaveLength(1)

    // Retry with the same input + generation scope: only GET polling the original task, then result retrieval.
    const second = transport((input) => {
      if (input.method === 'POST') throw new Error('must not resubmit original task')
      if (input.url.endsWith('/draw/task_async_77')) return json({ status: 'done', url: 'https://cdn.example.com/final.png' })
      if (input.url === 'https://cdn.example.com/final.png') return png()
      throw new Error('unexpected url')
    })
    setCustomHttpTransportForTest(second.transport)
    const asset = await generateImageToAsset(imageInput(projectId, 'node-async-1'))
    expect(second.requests.filter((item) => item.method === 'POST')).toHaveLength(0)
    expect(second.requests.some((item) => item.method === 'GET' && item.url.endsWith('/draw/task_async_77'))).toBe(true)
    expect(asset.kind).toBe('image')
    expect(asset.mime).toBe('image/png')
    const stored = await readMediaBuffer(asset.id)
    expect(stored?.buf.equals(PNG)).toBe(true)
    expect(stored?.mime).toBe('image/png')

    const names = events.map((event) => event.event)
    expect(names).toEqual(expect.arrayContaining([
      'model.request.started',
      'model.request.accepted',
      'model.request.attempt_failed',
      'media.download_started',
      'media.download_completed',
      'media.persist_started',
      'media.persist_completed',
      'model.request.completed'
    ]))
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain(SECRET)
    expect(serialized).not.toContain('future city poster')
  })

  it('does not resubmit when the first submit times out and the outcome is unknown', async () => {
    const projectId = createProject('自定义 HTTP 未知结果').id
    useProvider(parseCustomHttpDeclaration(rawDeclaration))
    const first = transport(() => {
      throw new GatewayError('CUSTOM_HTTP_TIMEOUT', '自定义 HTTP 请求超时，结果未知')
    })
    setCustomHttpTransportForTest(first.transport)
    await expect(generateImageToAsset(imageInput(projectId, 'node-sync-unknown'))).rejects.toMatchObject({
      code: 'TASK_OUTCOME_UNKNOWN'
    })
    expect(first.requests).toHaveLength(1)

    const second = transport(() => {
      throw new Error('must not resubmit an unknown outcome')
    })
    setCustomHttpTransportForTest(second.transport)
    await expect(generateImageToAsset(imageInput(projectId, 'node-sync-unknown'))).rejects.toMatchObject({
      code: 'TASK_OUTCOME_UNKNOWN'
    })
    expect(second.requests).toHaveLength(0)
  })

  it('sync success stores the generated image and logs download/persist stages', async () => {
    const projectId = createProject('自定义 HTTP 同步生图').id
    useProvider(parseCustomHttpDeclaration(rawDeclaration))
    const { transport: fake, requests } = transport((input) =>
      input.url.includes('/v1/images/generations')
        ? json({ data: [{ url: 'https://cdn.example.com/sync.png' }] })
        : png()
    )
    setCustomHttpTransportForTest(fake)
    const asset = await generateImageToAsset(imageInput(projectId))
    expect(asset.mime).toBe('image/png')
    expect((await readMediaBuffer(asset.id))?.buf.equals(PNG)).toBe(true)
    expect(requests).toHaveLength(2)
    expect(JSON.parse(requests[0]!.body!.toString('utf8')).prompt).toBe('future city poster')
  })
})
