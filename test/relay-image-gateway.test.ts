import { createCanvas } from '@napi-rs/canvas'
import Database from 'better-sqlite3'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { createDesktopModelRuntime } from '../src/main/model-host/runtime'
import { relayImageCapability } from '../src/shared/relay-image'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { RELAY_IMAGE_BASE, RELAY_IMAGE_MODELS } from '../src/shared/relay-image'
import { relayEnvSecret } from '../src/main/gateway/relay-image-env'
import { requestRelayPng } from '../src/main/gateway/relay-image'
import {
  imageCapabilitiesFor,
  imageGenerationIssues,
  normalizeImageGenerationConfig
} from '../src/shared/image-capabilities'
import { discoverConnectionModels } from '../src/main/model-host/discovery'
import { HttpValidationAdapter } from '../src/main/model-host/http-validation-adapter'
import {
  generateImageToAsset,
  generateImageEditToAsset,
  setImageNetworkFetch
} from '../src/main/gateway/image'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { createChatModel, requireProvider, testProvider } from '../src/main/gateway/factory'
import type { ProviderConfig } from '../src/shared/types'
import { imageGenExecutor } from '../src/shared/engine/executors/imageGen'

// This suite uses the actual DB and native PNG decoder, not a running Electron window.
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('electron', () => ({
  app: { isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false }
}))
const { lookup, save, read } = vi.hoisted(() => ({ lookup: vi.fn(), save: vi.fn(), read: vi.fn() }))
vi.mock('../src/main/gateway/providers.repo', () => ({ getProvider: lookup }))
vi.mock('../src/main/store/media.repo', () => ({ saveBufferAsset: save, readMediaBuffer: read }))
const key = 'synthetic-key-no-remote-123456'
const req = { model: 'gpt-image-2.6', prompt: 'a teapot', apiKey: key, size: '1024x1024' }
const provider: ProviderConfig = {
  id: 'relay999',
  name: 'test',
  specId: 'image-relay-999',
  baseURL: RELAY_IMAGE_BASE,
  apiKey: key,
  models: [],
  createdAt: 0
}
const nodeInput = {
  providerId: provider.id,
  projectId: 'p',
  modelId: req.model,
  prompt: req.prompt,
  size: req.size
}
let image: Buffer
beforeAll(() => {
  image = createCanvas(1254, 1254).toBuffer('image/png')
})
afterEach(() => {
  setImageNetworkFetch(undefined)
  setGatewayEventSink(null)
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})
const success = () =>
  Response.json({ data: [{ b64_json: image.toString('base64') }], usage: { output_tokens: 1650 } })
describe('pinned text-only relay', () => {
  it('fixed offline discovery and explicit source restriction; cannot spend on text discovery', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const host = {
      getConnection: async () => ({
        id: 'c',
        protocol: 'openai-compatible',
        baseUrl: RELAY_IMAGE_BASE
      })
    }
    const rows = await discoverConnectionModels(host as never, 'c')
    expect(rows.map((x) => x.id)).toEqual(RELAY_IMAGE_MODELS)
    expect(
      rows.every(
        (x) =>
          x.capabilities?.[0]?.operation === 'image.generate' &&
          x.capabilities[0].acceptedAssetKinds.length === 0
      )
    ).toBe(true)
    await expect(
      testProvider({ id: 'c', baseURL: RELAY_IMAGE_BASE } as never)
    ).resolves.toMatchObject({ models: RELAY_IMAGE_MODELS })
    lookup.mockResolvedValue(provider)
    await expect(createChatModel('c', 'gpt-image-2.6')).rejects.toThrow('不支持对话')
    const rejected = await new HttpValidationAdapter().validate({
      operation: 'text.generate',
      model: { modelId: 'x' },
      connection: { baseUrl: RELAY_IMAGE_BASE }
    } as never)
    expect(rejected.status).toBe('unsupported')
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(imageCapabilitiesFor('relay', req.model).supportsReferenceImages).toBe(true)
    const caps = imageCapabilitiesFor('image-relay-999', req.model)
    expect(caps.supportsReferenceImages).toBe(false)
    expect(caps.maxReferenceImages).toBe(0)
    expect(imageGenerationIssues(caps, {}, { referenceImageCount: 1 }).length).toBeGreaterThan(0)
    expect(normalizeImageGenerationConfig({ size: '1536x1024' }, caps)).toMatchObject({
      size: '1536x1024',
      aspectRatio: '4:3'
    })
    for (const v of [
      { size: '1024x1536' },
      { size: '2048x2048' },
      { aspectRatio: '9:16' },
      { seed: 42 }
    ])
      expect(imageGenerationIssues(caps, v, { referenceImageCount: 0 }).length).toBeGreaterThan(0)
  })
  // A real settings summary can retain the editable generic preset while
  // the main process recognizes this exact endpoint. Exercise the full
  // renderer/shared executor -> main gateway -> injected fetch contract.
  const fromCard = (
    modelId: string,
    config: Record<string, unknown>,
    inputs = new Map(),
    baseURL = RELAY_IMAGE_BASE
  ) => {
    const imageGenerate = vi.fn(async (input: Parameters<typeof generateImageToAsset>[0]) => ({
      ok: true,
      data: await generateImageToAsset(input)
    }))
    const ctx = {
      projectId: 'p',
      node: { id: 'image-node', type: 'image-gen' },
      runId: 'relay-qa',
      shape: { props: { text: req.prompt, config: JSON.stringify({
        modelKey: provider.id + '::' + modelId, ...config
      }) }, meta: {} },
      providers: [{
        id: provider.id, name: '中转站 / 自定义', specId: 'relay',
        baseURL, hasApiKey: true, createdAt: 0, models: [{ id: modelId, modality: 'image' }]
      }],
      inputs, signal: { cancelled: false }, updateResult: vi.fn(), emitArtifact: vi.fn(),
      gateway: { imageGenerate }
    }
    return {
      ctx, imageGenerate,
      execute: () => imageGenExecutor(ctx as unknown as Parameters<typeof imageGenExecutor>[0])
    }
  }
  it.each(RELAY_IMAGE_MODELS.flatMap(model => [
    { model, config: {}, size: '1024x1024', w: 1254, h: 1254 },
    { model, config: { aspectRatio: '1:1', size: '1024x1024' }, size: '1024x1024', w: 1254, h: 1254 },
    { model, config: { aspectRatio: '4:3', size: '1536x1024' }, size: '1536x1024', w: 1448, h: 1086 },
    { model, config: { aspectRatio: 'auto', size: '1536x1024' }, size: '1536x1024', w: 1448, h: 1086 }
  ]))('legacy custom relay card → executor → pinned gateway: $model $size $config', async ({model, config, size, w, h}) => {
    lookup.mockResolvedValue(provider)
    const noExternal = vi.fn(() => { throw Error('unexpected external transport') })
    vi.stubGlobal('fetch', noExternal)
    const png = createCanvas(w, h).toBuffer('image/png')
    save.mockResolvedValue({ id: 'result', path: 'media/result.png', mime: 'image/png' })
    const spy = vi.fn(async (_url: unknown, _init?: RequestInit) =>
      Response.json({ data: [{ b64_json: png.toString('base64') }] }))
    setImageNetworkFetch(spy)
    const { execute, ctx, imageGenerate } = fromCard(model, config)
    expect(await execute()).toEqual({ status: 'done' })
    expect(imageGenerate).toHaveBeenCalledTimes(1)
    expect(imageGenerate.mock.calls[0][0]).not.toHaveProperty('aspectRatio')
    expect(spy).toHaveBeenCalledTimes(1)
    const [url, init] = spy.mock.calls[0]
    expect(url).toBe(RELAY_IMAGE_BASE + '/images/generations')
    expect(JSON.parse(String(init?.body))).toEqual({ model, prompt: req.prompt, n: 1, size })
    expect(save).toHaveBeenCalledWith('p', png, '.png', '文生图')
    expect(ctx.emitArtifact).toHaveBeenCalledTimes(1)
    expect(noExternal).not.toHaveBeenCalled()
  })
  it.each([
    { config: { aspectRatio: '16:9', size: 'auto' }, ref: false },
    { config: { size: '2048x2048' }, ref: false },
    { config: { size: '1024x1024', aspectRatio: '4:3' }, ref: false },
    { config: { resolution: '2k' }, ref: false },
    { config: { seed: 1 }, ref: false },
    { config: { requireReference: true }, ref: false },
    { config: {}, ref: true }
  ])('reject actual card before submission (%j)', async ({ config, ref }) => {
    const wire = vi.fn()
    setImageNetworkFetch(wire)
    const packets = ref ? new Map([['in-images', [{ value: {
      kind: 'image', mediaId: 'ref-1', mediaPath: 'media/r.png', mime: 'image/png'
    } }]]]) : new Map()
    const { execute, imageGenerate, ctx } = fromCard('gpt-image-2.5', config, packets)
    expect(await execute()).toMatchObject({ status: 'failed' })
    expect(imageGenerate).not.toHaveBeenCalled()
    expect(wire).not.toHaveBeenCalled()
    expect(ctx.emitArtifact).not.toHaveBeenCalled()
  })
  it('keeps the same image model on other origins generic', async () => {
    const { execute, imageGenerate } = fromCard('gpt-image-2.5', { aspectRatio: '16:9' },
      new Map(), 'https://other.example.invalid/v1')
    imageGenerate.mockResolvedValue({ ok: true, data: {
      id: 'm', path: 'media/m.png', mime: 'image/png'
    } as Awaited<ReturnType<typeof generateImageToAsset>> })
    expect(await execute()).toEqual({ status: 'done' })
    expect(imageGenerate).toHaveBeenCalledWith(expect.objectContaining({ aspectRatio: '16:9' }))
  })
  it('scopes environment credentials to the intentionally enabled endpoint', async () => {
    vi.stubEnv('OPENAI_API_KEY', key)
    vi.stubEnv('OPENAI_BASE_URL', 'https://api.openai.com/v1')
    expect(relayEnvSecret(RELAY_IMAGE_BASE, RELAY_IMAGE_BASE)).toBeUndefined()
    vi.stubEnv('OPENAI_BASE_URL', RELAY_IMAGE_BASE)
    expect(relayEnvSecret(RELAY_IMAGE_BASE, RELAY_IMAGE_BASE + '/images/generations')).toBe(key)
    expect(relayEnvSecret(RELAY_IMAGE_BASE, 'https://other.example/v1')).toBeUndefined()
    expect(relayEnvSecret(RELAY_IMAGE_BASE, RELAY_IMAGE_BASE + '/chat/completions')).toBeUndefined()
    lookup.mockResolvedValue({ ...provider, apiKey: '' })
    await expect(requireProvider('c')).rejects.toThrow('OPENAI_API_KEY')
  })
  it('runs the main image entry, retries disconnect twice, saves decoded PNG; logs omit secrets and prompt', async () => {
    lookup.mockResolvedValue(provider)
    save.mockResolvedValue({ id: 'media1' })
    const spy = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error(key), { code: 'ECONNRESET' }))
      .mockRejectedValueOnce(Object.assign(new Error(key), { code: 'EPIPE' }))
      .mockImplementation(async () => success())
    const events: unknown[] = []
    setGatewayEventSink((x) => {
      events.push(x)
    })
    setImageNetworkFetch(spy)
    await expect(generateImageToAsset(nodeInput)).resolves.toMatchObject({ id: 'media1' })
    expect(spy).toHaveBeenCalledTimes(3)
    const [url, init] = spy.mock.calls[0]
    expect(url).toBe(RELAY_IMAGE_BASE + '/images/generations')
    expect(JSON.parse(init.body)).toEqual({
      model: req.model,
      prompt: req.prompt,
      n: 1,
      size: req.size
    })
    expect(init.redirect).toBe('error')
    expect(save).toHaveBeenCalledWith('p', image, '.png', '文生图')
    expect(JSON.stringify(events)).not.toContain(key)
    expect(JSON.stringify(events)).not.toContain(req.prompt)
  })
  it('stops wrong models, missing reference support and invalid sizes before dispatch', async () => {
    lookup.mockResolvedValue(provider)
    const spy = vi.fn()
    setImageNetworkFetch(spy)
    for (const extra of [
      { modelId: 'made-up' },
      { size: '2048x2048' },
      { referenceMediaIds: ['ref1'] },
      { background: 'transparent' }
    ])
      await expect(generateImageToAsset({ ...nodeInput, ...extra } as never)).rejects.toThrow()
    await expect(
      generateImageEditToAsset({ ...nodeInput, sourceMediaId: 'ref', config: {} } as never, [image])
    ).rejects.toThrow('不提供图片编辑')
    expect(spy).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })
  it('rejects credential-bearing URLs, invalid PNG, and HTTP error without retries, raw values, or files', async () => {
    for (const response of [
      Response.json({ data: [{ url: 'https://not-followed.invalid/' + key }] }),
      Response.json({ data: [{ b64_json: 'badQ' }] }),
      new Response(key, { status: 429 })
    ]) {
      const spy = vi.fn(async () => response)
      const error = await requestRelayPng({ ...req, fetcher: spy }).catch((e) => String(e))
      expect(typeof error).toBe('string')
      expect(error).not.toContain(key)
      expect(spy).toHaveBeenCalledTimes(1)
    }
  })
  it('persists only a verified text-to-image catalog entry, never the credential, in real SQLite', async () => {
    const db = new Database(':memory:')
    try {
      migrateDatabase(db)
      const host = new SqliteModelHost(db)
      const cn = {
        id: 'c-999',
        name: 'Fixture connection',
        protocol: 'openai-compatible' as const,
        baseUrl: RELAY_IMAGE_BASE
      }
      vi.stubEnv('OPENAI_API_KEY', key)
      vi.stubEnv('OPENAI_BASE_URL', RELAY_IMAGE_BASE)
      await expect(host.saveConnection({ ...cn, apiKey: key })).rejects.toThrow('SECRET_ENCRYPTION_UNAVAILABLE')
      await host.saveConnection(cn)
      const model = {
        id: 'm-999',
        name: 'Fixture model',
        connectionId: cn.id,
        modelId: 'gpt-image-2.6',
        capabilities: [relayImageCapability()]
      }
      expect(() =>
        host.saveModel({
          ...model,
          capabilities: [{ ...relayImageCapability(), operation: 'image.edit' }]
        })
      ).toThrow()
      host.saveModel(model)
      const spy = vi.fn(async () => success())
      vi.stubGlobal('fetch', spy)
      const runtime = createDesktopModelRuntime(host)
      const result = await runtime.validateModel(cn.id, model.id, 'image.generate')
      expect(result.status, result.message).toBe('verified')
      expect(spy).toHaveBeenCalledTimes(1)
      const record = await host.getValidation(cn.id, model.id, 'image.generate')
      expect(record?.status).toBe('verified')
      expect(db.serialize().includes(Buffer.from(key))).toBe(false)
    } finally {
      db.close()
    }
  })
  it('six jobs share two upstream slots, independent of their source provider IDs', async () => {
    let active = 0,
      max = 0
    const fetcher = vi.fn(async () => {
      max = Math.max(max, ++active)
      await new Promise((r) => setTimeout(r, 10))
      active--
      return success()
    })
    const results = await Promise.all(
      Array.from({ length: 6 }, () => requestRelayPng({ ...req, fetcher }))
    )
    expect(results).toHaveLength(6)
    expect(max).toBe(2)
  })
})
