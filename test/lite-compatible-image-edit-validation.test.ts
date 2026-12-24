// Native SQLite, local HTTP and the production OpenAI-compatible Images SDK.
// The only credential is a deliberately synthetic test token.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { IPC } from '../src/shared/contracts'
import { closeDb, getDb } from '../src/main/store/db'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { createDesktopModelRuntime } from '../src/main/model-host/runtime'
import { HttpValidationAdapter } from '../src/main/model-host/http-validation-adapter'
import { registerModelIpc } from '../src/main/ipc/models.ipc'
import { listVerifiedProviders } from '../src/main/gateway/providers.repo'
import { saveBufferAsset } from '../src/main/store/media.repo'
import { transformImageEdit } from '../src/main/media/image-edit'
import { DEFAULT_IMAGE_EDIT_CONFIG } from '../src/shared/image-edit'
import { RELAY_IMAGE_BASE } from '../src/shared/relay-image'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import type { DiagnosticsEventInput } from '../src/shared/observability'
import type { Connection, Capability } from '@free-creation/model-contracts'

const state = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => any>() }))
vi.mock('electron', () => ({
  app: { getPath: () => '', getAppPath: () => '', isPackaged: false },
  ipcMain: { handle: (channel: string, fn: (...args: any[]) => any) => state.handlers.set(channel, fn) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value: string) => Buffer.from(value).map(b => b ^ 0x53),
    decryptString: (value: Buffer) => Buffer.from(value).map(b => b ^ 0x53).toString()
  },
  dialog: {}, shell: {}, clipboard: {}, nativeImage: {}
}))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const testKey = 'fixture-local-image-edit-only'
const modelId = 'gpt-image-1'
const cap = (operation: 'image.generate' | 'image.edit'): Capability => ({
  operation, acceptedAssetKinds: operation === 'image.edit' ? ['image'] : [],
  producedAssetKinds: ['image'], controls: {}, streaming: false, asynchronous: false
})
const v = { connectionId: 'fixture-compatible', modelDefinitionId: 'edit-definition', operation: 'image.edit' }
const ipc = (channel: string, input: unknown) => state.handlers.get(channel)!({}, input)

let dir: string
let host: SqliteModelHost
let server: Server
let baseURL: string
let response: unknown
let code: number
let png: Buffer
const events: DiagnosticsEventInput[] = []
const modelEvents = () => events.filter(event => event.event.startsWith('model.request.'))
function assertDiagnostics(success: boolean) {
  const expected = success ? 'model.request.completed' : 'model.request.failed'
  const captured = modelEvents()
  expect(captured.map(event => event.event)).toEqual(['model.request.started', expected])
  expect(captured[0].requestId).toBeTruthy()
  expect(captured[1]).toMatchObject({
    requestId: captured[0].requestId, correlationMissing: true,
    status: success ? 'success' : 'failed', durationMs: expect.any(Number),
    attributes: { operation: 'image.edit' }
  })
  expect(captured[1].durationMs).toBeGreaterThanOrEqual(0)
  for (const event of captured) {
    expect(event.attributes).toEqual({ operation: 'image.edit' })
    expect(event.error).toBeUndefined()
  }
  const serialized = JSON.stringify(captured)
  for (const privateValue of [testKey, baseURL, png.toString('base64'), 'Change the red square to blue.'])
    expect(serialized).not.toContain(privateValue)
}
const wire: Array<{
  path: string; method?: string; authorization?: string; type?: string; body: Buffer;
}> = []

function solid(color: string) {
  const canvas = createCanvas(32, 32)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = color
  ctx.fillRect(0, 0, 32, 32)
  return canvas.toBuffer('image/png')
}

beforeEach(async () => {
  state.handlers.clear()
  wire.length = 0
  events.length = 0
  setGatewayEventSink({ emit: event => { if (event) events.push(event) } })
  dir = await mkdtemp(join(tmpdir(), 'compatible-image-edit-'))
  vi.stubEnv('CANVAS_DATA_DIR', dir)
  vi.stubEnv('OPENAI_API_KEY', '')
  vi.stubEnv('OPENAI_BASE_URL', '')
  closeDb()
  host = new SqliteModelHost(getDb())
  registerModelIpc(host, createDesktopModelRuntime(host))
  png = solid('blue')
  response = { data: [{ b64_json: png.toString('base64') }] }
  code = 200
  server = createServer(async (req, res) => {
    const parts: Buffer[] = []
    for await (const chunk of req) parts.push(Buffer.from(chunk))
    wire.push({
      path: req.url ?? '', method: req.method, authorization: req.headers.authorization,
      type: req.headers['content-type'], body: Buffer.concat(parts)
    })
    if (code === 302) {
      res.writeHead(302, { Location: '/credential-must-not-follow' })
      res.end()
      return
    }
    res.writeHead(code, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(response))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing local fixture address')
  baseURL = `http://127.0.0.1:${address.port}/v1`
})
afterEach(async () => {
  setGatewayEventSink(null)
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  if (server?.listening) {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  closeDb()
  await rm(dir, { recursive: true, force: true })
})

async function configure(protocol: Connection['protocol']) {
  const saved = await ipc(IPC.models.saveConnection, {
    id: v.connectionId, name: 'Local image editor', baseUrl: baseURL, protocol, apiKey: testKey
  })
  expect(saved.ok, JSON.stringify(saved)).toBe(true)
  expect(JSON.stringify(saved)).not.toContain(testKey)
  const result = await ipc(IPC.models.saveDefinition, {
    id: v.modelDefinitionId, connectionId: v.connectionId, name: modelId, modelId,
    capabilities: [cap('image.generate'), cap('image.edit')]
  })
  expect(result.ok, JSON.stringify(result)).toBe(true)
}

async function checkMultipart(call: typeof wire[number], prompt: string) {
  expect(call.path).toBe('/v1/images/edits')
  expect(call.method).toBe('POST')
  expect(call.authorization).toBe('Bearer ' + testKey)
  expect(call.type).toMatch(/^multipart\/form-data; boundary=/)
  const form = await new Response(new Uint8Array(call.body), {
    headers: { 'content-type': call.type! }
  }).formData()
  expect(form.get('model')).toBe(modelId)
  expect(form.get('n')).toBe('1')
  expect(form.get('size')).toBe('1024x1024')
  expect(form.get('prompt')).toBe(prompt)
  // P图 sends an original + annotation reference even with no annotations.
  expect(form.getAll('image[]')).toHaveLength(2)
  for (const file of form.getAll('image[]')) {
    expect(typeof file).not.toBe('string')
    if (typeof file === 'string') throw new Error('multipart image must be a binary file')
    expect(file.type).toBe('image/png')
    const image = await loadImage(Buffer.from(await file.arrayBuffer()))
    expect([image.width, image.height]).toEqual([32, 32])
  }
  expect(form.has('reference_images')).toBe(false)
  expect(form.has('response_format')).toBe(false)
  expect(form.has('file')).toBe(false)
  expect(form.has('mask')).toBe(false)
}

describe('OpenAI-compatible image edit validation and actual P图', () => {
  it.each(['openai', 'openai-compatible', 'custom'] as const)(
    'verifies %s using real multipart and native image decoding, then runs P图 on the same validated model',
    async protocol => {
      await configure(protocol)
      expect(wire).toHaveLength(0)
      expect((await ipc(IPC.models.validate, { ...v, allowCost: false })).ok).toBe(false)
      expect(wire).toHaveLength(0)
      expect(await listVerifiedProviders()).toEqual([])
      expect(modelEvents()).toEqual([])
      const validation = await ipc(IPC.models.validate, { ...v, allowCost: true })
      expect(validation.data?.status, JSON.stringify(validation)).toBe('verified')
      expect(validation.data.message).toContain('解码')
      assertDiagnostics(true)
      expect(wire).toHaveLength(1)
      await checkMultipart(wire[0], 'Change the red square to blue.')
      expect(await listVerifiedProviders()).toMatchObject([{
        id: v.connectionId, models: [{ id: modelId, operations: ['image.edit'] }]
      }])
      // The validation request is disposable and never writes a user's project.
      expect(getDb().prepare('SELECT COUNT(*) AS n FROM media').get()).toEqual({ n: 0 })
      const inputPng = solid('red')
      const source = await saveBufferAsset('test-project', inputPng, '.png', 'source')
      const prompt = 'Turn my red square blue.'
      const asset = await transformImageEdit({
        projectId: 'test-project', sourceMediaId: source.id, providerId: v.connectionId,
        modelId, prompt,
        config: { ...DEFAULT_IMAGE_EDIT_CONFIG, modelKey: `${v.connectionId}::${modelId}`,
          size: '1024x1024', instruction: prompt }
      })
      expect(wire).toHaveLength(2)
      await checkMultipart(wire[1], prompt)
      expect(asset.id).not.toBe(source.id)
      expect(await readFile(join(dir, source.path))).toEqual(inputPng)
      expect(await readFile(join(dir, asset.path))).toEqual(png)
      expect(JSON.stringify([validation, host.listConnections(), host.listModels()])).not.toContain(testKey)
      expect(getDb().serialize().includes(Buffer.from(testKey))).toBe(false)
    }
  )

  it.each(['no result', 'queued', 'business error', 'bad base64', 'nonimage', 'URL only', 'multiple results', 'redirect'])(
    'does not certify or retry a misleading receipt: %s', async scenario => {
      await configure('openai-compatible')
      const good = { b64_json: png.toString('base64') }
      switch (scenario) {
        case 'no result': response = { id: 'unproven' }; break
        case 'queued': response = { status: 'queued', data: [good] }; break
        case 'business error': response = { error: testKey, data: [good] }; break
        case 'bad base64': response = { data: [{ b64_json: '@@@' }] }; break
        case 'nonimage': response = { data: [{ b64_json: Buffer.from('not an image').toString('base64') }] }; break
        case 'URL only': response = { data: [{ url: baseURL + '/must-not-download.png' }] }; break
        case 'multiple results': response = { data: [good, good] }; break
        case 'redirect': code = 302; break
      }
      const validation = await ipc(IPC.models.validate, { ...v, allowCost: true })
      expect(validation.data?.status, JSON.stringify(validation)).toBe('failed')
      assertDiagnostics(false)
      expect(JSON.stringify(validation)).not.toContain(testKey)
      expect(await listVerifiedProviders()).toEqual([])
      expect(wire).toHaveLength(1)
      expect(wire[0].path).toBe('/v1/images/edits')
      expect(getDb().prepare('SELECT COUNT(*) AS n FROM media').get()).toEqual({ n: 0 })
    }
  )

  it('does not send an image edit request to the five-model 999 text-to-image endpoint or other unsupported protocols', async () => {
    const adapter = new HttpValidationAdapter()
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const model = {
      id: v.modelDefinitionId, connectionId: v.connectionId, modelId: 'gpt-image-2.6',
      capabilities: [cap('image.edit')]
    }
    for (const [baseUrl, protocol] of [[RELAY_IMAGE_BASE, 'openai-compatible'], [baseURL, 'minimax'], [baseURL, 'google']]) {
      const result = await adapter.validate({
        secret: testKey, operation: 'image.edit', model,
        connection: { id: v.connectionId, baseUrl, protocol, headers: {} }
      } as never)
      expect(result.status).toBe('unsupported')
    }
    expect(fetcher).not.toHaveBeenCalled()
    expect(modelEvents()).toEqual([])
  })
})
