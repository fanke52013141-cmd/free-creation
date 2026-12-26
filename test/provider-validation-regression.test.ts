import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { ModelRuntime } from '@free-creation/model-runtime'
import type { ModelOperation, Connection, Capability } from '@free-creation/model-contracts'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { HttpValidationAdapter } from '../src/main/model-host/http-validation-adapter'
import {
  getProvider,
  listProviders,
  listVerifiedProviders,
  bootstrapLegacyProvidersToCatalog
} from '../src/main/gateway/providers.repo'
import { resolveFeatureOptionDetailed } from '../src/shared/engine/models'
import { recipeGateway } from '../src/renderer/src/engine/recipeGateway'

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database }))
vi.mock('../src/main/store/db', () => ({ getDb: () => state.db }))

const capability = (operation: ModelOperation): Capability => ({
  operation,
  acceptedAssetKinds: [],
  producedAssetKinds: [],
  controls: {},
  streaming: false,
  asynchronous: false
})
const target = ['account', 'definition', 'text.generate'] as const
const saved = {
  id: 'account',
  name: 'account',
  baseUrl: 'https://configured.invalid',
  protocol: 'openai-compatible' as const,
  headers: { 'X-Catalog-Route': 'private-value' }
}
const definition = {
  id: 'definition',
  name: 'm',
  modelId: 'same-name',
  connectionId: saved.id,
  capabilities: [capability('text.generate')]
}

const host = () => new SqliteModelHost(state.db)
function runtime(instance: SqliteModelHost) {
  return new ModelRuntime({
    ports: {
      configuration: instance,
      validations: instance,
      tasks: instance,
      voices: instance,
      artifacts: instance,
      secrets: { readSecret: async () => null, readSecretForRequest: async () => 'fixture-only' }
    }
  })
}
beforeEach(() => {
  state.db = new Database(':memory:')
  migrateDatabase(state.db)
  host().saveConnection(saved)
  host().saveModel(definition)
})
afterEach(() => {
  vi.unstubAllGlobals()
  state.db.close()
})

it.each([
  ['text.generate', 'openai-compatible', '<html>maintenance</html>'],
  ['text.generate', 'openai-compatible', '{"choices":[{"message":{"content":"  "}}]}'],
  ['image.generate', 'toapis', '{"error":"failed","url":"https://invalid.test"}'],
  ['video.generate', 'minimax', '{}']
] as const)(
  'refuses a misleading successful HTTP response: %s %s %s',
  async (operation, protocol, response) => {
    host().saveConnection({ ...saved, protocol })
    host().saveModel({ ...definition, capabilities: [capability(operation)] })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(response)))
    const service = runtime(host())
    service.register(new HttpValidationAdapter())
    expect((await service.validateModel(saved.id, definition.id, operation)).status).toBe('failed')
    expect(await listVerifiedProviders()).toEqual([])
  }
)

it('requires the actual edit protocol, keeps generation separate and reports acceptance honestly', async () => {
  host().saveConnection({ ...saved, protocol: 'toapis' })
  host().saveModel({
    ...definition,
    capabilities: [capability('image.generate'), capability('image.edit')]
  })
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ url: 'https://file.invalid/ref.png' }))
    .mockResolvedValueOnce(Response.json({ id: 'task', status: 'queued' }))
  vi.stubGlobal('fetch', fetcher)
  const service = runtime(host())
  service.register(new HttpValidationAdapter())
  const finding = await service.validateModel(saved.id, definition.id, 'image.edit')
  expect(finding).toMatchObject({
    status: 'verified',
    message: expect.stringContaining('未验证最终产物')
  })
  expect(fetcher.mock.calls[0][0]).toBe(saved.baseUrl + '/uploads/images')
  expect(fetcher.mock.calls[0][1].body.get('file').type).toBe('image/png')
  expect(fetcher.mock.calls[1][0]).toBe(saved.baseUrl + '/images/generations')
  expect(JSON.parse(fetcher.mock.calls[1][1].body).reference_images).toEqual([
    'https://file.invalid/ref.png'
  ])
  const catalog = await listVerifiedProviders()
  expect(catalog[0].models[0].operations).toEqual(['image.edit'])
  expect(JSON.stringify(catalog)).not.toContain('private-value')
  expect((await getProvider('account'))?.headers).toEqual(saved.headers)
  await expect(
    service.resolveForExecution('account', 'definition', 'image.generate')
  ).rejects.toThrow()
})

const toapisBase = 'https://api.toapis.cn/v1'
const toapisGemini = 'gemini-2.5-flash-image-preview'
const toapisVip = 'gpt-image-2-vip'
const imageTask = (status: string, id = 'fixture-image-task') => ({
  id, object: 'generation.task', status
})

it.each([
  [toapisGemini, 'openai-compatible', { metadata: { resolution: '1K' } }],
  [toapisVip, 'custom', { resolution: '1k', quality: 'low', response_format: 'url' }],
  [toapisVip, 'toapis', { resolution: '1k', quality: 'low', response_format: 'url' }]
] as const)('uses registered ToAPIS image task wire for %s via %s, verifies acceptance only', async (modelId, protocol, params) => {
  await host().saveConnection({ ...saved, baseUrl: toapisBase, protocol })
  host().saveModel({ ...definition, modelId, capabilities: [capability('image.generate')] })
  const wire = vi.fn().mockResolvedValueOnce(Response.json(imageTask('pending')))
  vi.stubGlobal('fetch', wire)
  const service = runtime(host())
  service.register(new HttpValidationAdapter())
  const result = await service.validateModel(saved.id, definition.id, 'image.generate')
  expect(result).toMatchObject({ status: 'verified', message: expect.stringContaining('未验证最终产物和下载') })
  expect(wire).toHaveBeenCalledOnce()
  const [url, init] = wire.mock.calls[0]
  expect(url).toBe(toapisBase + '/images/generations')
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-only')
  expect(init.redirect).toBe('error')
  expect(JSON.parse(init.body)).toEqual({
    model: modelId, prompt: 'A single blue dot on a white background.', n: 1, size: '1:1', ...params
  })
  expect((await listVerifiedProviders())[0].models[0].id).toBe(modelId)
  expect(JSON.stringify(result)).not.toContain('fixture-only')
})

it.each([
  [toapisGemini, 'image_urls'],
  [toapisVip, 'reference_images']
] as const)('legacy compatible target %s uses async edit upload + %s, not /images/edits', async (modelId, field) => {
  await host().saveConnection({ ...saved, baseUrl: toapisBase, protocol: 'openai-compatible' })
  host().saveModel({ ...definition, modelId, capabilities: [capability('image.edit')] })
  const ref = 'https://files.toapis.com/fixture-transparent.png'
  const wire = vi.fn().mockResolvedValueOnce(Response.json({ url: ref }))
    .mockResolvedValueOnce(Response.json(imageTask('queued')))
  vi.stubGlobal('fetch', wire)
  const service = runtime(host())
  service.register(new HttpValidationAdapter())
  const result = await service.validateModel(saved.id, definition.id, 'image.edit')
  expect(result).toMatchObject({ status: 'verified', message: expect.stringContaining('未验证最终产物') })
  expect(wire.mock.calls.map(call => call[0])).toEqual([
    toapisBase + '/uploads/images', toapisBase + '/images/generations'
  ])
  expect(wire.mock.calls[0][1].body.get('file').type).toBe('image/png')
  const body = JSON.parse(wire.mock.calls[1][1].body)
  expect(body[field]).toEqual([ref])
  expect(body).not.toHaveProperty(field === 'image_urls' ? 'reference_images' : 'image_urls')
  expect(body).not.toHaveProperty('mask')
})

it.each([
  imageTask('failed'), imageTask('cancelled'), imageTask('unknown'), imageTask('completed'),
  imageTask('pending', 'bad/id'),
  { ...imageTask('pending'), data: [{ status: 'failed' }] },
  { ...imageTask('pending'), data: { status: 'unknown' } },
  { ...imageTask('pending'), data: { id: 'other-task' } },
  { ...imageTask('completed'), status_url: 'https://files.toapis.com/fixture.png' },
  { ...imageTask('completed'), input: { url: 'https://files.toapis.com/fixture.png' } }
])('rejects a terminal, ambiguous or missing-output task %j without another submission', async payload => {
  await host().saveConnection({ ...saved, baseUrl: toapisBase, protocol: 'openai-compatible' })
  host().saveModel({ ...definition, modelId: toapisGemini, capabilities: [capability('image.generate')] })
  const wire = vi.fn().mockResolvedValueOnce(Response.json(payload))
  vi.stubGlobal('fetch', wire)
  const service = runtime(host())
  service.register(new HttpValidationAdapter())
  expect((await service.validateModel(saved.id, definition.id, 'image.generate')).status).toBe('failed')
  expect(wire).toHaveBeenCalledOnce()
  expect(await listVerifiedProviders()).toEqual([])
})

it('does not route a lookalike custom origin to ToAPIS even if the model name matches', async () => {
  await host().saveConnection({ ...saved, baseUrl: 'https://api.toapis.cn.example/v1' })
  host().saveModel({ ...definition, modelId: toapisGemini, capabilities: [capability('image.generate')] })
  const wire = vi.fn().mockResolvedValueOnce(Response.json(imageTask('queued')))
  vi.stubGlobal('fetch', wire)
  const service = runtime(host())
  service.register(new HttpValidationAdapter())
  expect((await service.validateModel(saved.id, definition.id, 'image.generate')).status).toBe('failed')
  expect(wire).toHaveBeenCalledOnce()
  expect(JSON.parse(wire.mock.calls[0][1].body)).toEqual({
    model: toapisGemini, prompt: 'A single blue dot on a white background.', n: 1
  })
})

it('verifies an immediately completed exact ToAPIS response only after downloading decodable bytes without a key', async () => {
  await host().saveConnection({ ...saved, baseUrl: toapisBase })
  host().saveModel({ ...definition, modelId: toapisGemini, capabilities: [capability('image.generate')] })
  const url = 'https://files.toapis.com/fixture-generated.png'
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAAvSURBVFiF7c4xAQAwDIAwNv+eW16ZaCgAAABJRU5ErkJggg==', 'base64')
  // First verify that a completion URL alone does not pass if its bytes are invalid.
  const wire = vi.fn().mockResolvedValueOnce(Response.json({
    ...imageTask('completed'), result: { type: 'image', data: [{ url }] }
  })).mockResolvedValueOnce(new Response(png, { headers: { 'Content-Type': 'image/png' } }))
  vi.stubGlobal('fetch', wire)
  const service = runtime(host())
  service.register(new HttpValidationAdapter())
  expect((await service.validateModel(saved.id, definition.id, 'image.generate')).status).toBe('failed')
  expect(wire.mock.calls.map(call => call[0])).toEqual([toapisBase + '/images/generations', url])
  const init = wire.mock.calls[1][1]
  expect(init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' })
  expect(new Headers(init.headers).has('authorization')).toBe(false)
  const actualPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAAvSURBVFiF7c4xAQAwDIAwNv+eWxl9ggHypqbD/uUcAAAAAAAAAAAAAAAAAACgagEw4wI+0ujnJgAAAABJRU5ErkJggg==', 'base64')
  wire.mockResolvedValueOnce(Response.json({
    ...imageTask('completed'), result: { type: 'image', data: [{ url }] }
  })).mockResolvedValueOnce(new Response(actualPng, { headers: { 'Content-Type': 'image/png' } }))
  expect(await service.validateModel(saved.id, definition.id, 'image.generate')).toMatchObject({
    status: 'verified', message: expect.stringContaining('下载解码')
  })
  expect(wire).toHaveBeenCalledTimes(4)
})

it('preserves verified legacy ToAPIS image keys only for identical account and managed model definitions', async () => {
  const oldId = 'toapis-legacy-fixture', catalogId = 'legacy-' + oldId
  const models = [toapisGemini, toapisVip].map(id => ({ id, modality: 'image' }))
  const ref = 'plain:' + Buffer.from('synthetic-legacy-account-only').toString('base64')
  state.db.prepare('INSERT INTO providers VALUES (?,?,?,?,?,?,?)').run(
    oldId, 'ToAPIS legacy', 'relay', toapisBase, ref, JSON.stringify(models), 1
  )
  await host().saveConnection({ id: catalogId, name: 'ToAPIS legacy', baseUrl: toapisBase, protocol: 'openai-compatible' })
  state.db.prepare('UPDATE model_connections SET secret_ref=? WHERE id=?').run(ref, catalogId)
  await bootstrapLegacyProvidersToCatalog(host())
  const migrated = host().listModels(catalogId)
  expect(migrated).toHaveLength(2)
  expect(migrated.every(m => m.capabilities.some(c => c.operation === 'image.edit'))).toBe(true)
  const gemini = migrated.find(m => m.modelId === toapisGemini)!
  await host().saveValidation({ connectionId: catalogId, modelDefinitionId: gemini.id,
    operation: 'image.generate', status: 'verified', checkedAt: new Date().toISOString() })
  let rows = await listProviders()
  expect(rows.find(row => row.id === oldId)?.models).toMatchObject(models)
  expect(rows.find(row => row.id === catalogId)?.legacyProviderId).toBe(oldId)
  const resolve = (providers: typeof rows) => resolveFeatureOptionDetailed(
    {} as never, providers, 'image.generate', 'image.generate', oldId + '::' + toapisGemini
  )
  expect((await resolve(rows)).option?.provider.id).toBe(catalogId)
  expect((await getProvider(catalogId))?.apiKey).toBe('synthetic-legacy-account-only')
  // A changed tenant routing header must not silently redirect old project keys.
  state.db.prepare('UPDATE model_connections SET headers_json=? WHERE id=?')
    .run('{"X-Workspace":"other"}', catalogId)
  rows = await listProviders()
  expect(rows.find(row => row.id === catalogId)?.legacyProviderId).toBeUndefined()
  expect(rows.find(row => row.id === oldId)?.models).toHaveLength(2)
  expect((await resolve(rows)).option?.provider.id).toBe(oldId)
  // Different API keys likewise never establish the original identity.
  state.db.prepare('UPDATE model_connections SET headers_json=?,secret_ref=? WHERE id=?')
    .run('{}', 'plain:' + Buffer.from('synthetic-other-account-only').toString('base64'), catalogId)
  rows = await listProviders()
  expect(rows.find(row => row.id === catalogId)?.legacyProviderId).toBeUndefined()
  expect((await resolve(rows)).option?.provider.id).toBe(oldId)
  expect((await getProvider(catalogId))?.apiKey).toBe('synthetic-other-account-only')
  expect((await getProvider(oldId))?.apiKey).toBe('synthetic-legacy-account-only')
})

it('only verifies text from compatible routes and does not claim an audio test', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(glmProbeSse('same-name', 'OK', 'stop'))
  vi.stubGlobal('fetch', fetcher)
  const service = runtime(host())
  service.register(new HttpValidationAdapter())
  const result = await service.validateModel(...target)
  expect(result.status).toBe('verified')
  expect(result.message).not.toContain('音调')
  expect(fetcher.mock.calls[0][0]).toBe(saved.baseUrl + '/chat/completions')
  expect(new Headers(fetcher.mock.calls[0][1].headers).get('X-Catalog-Route')).toBe('private-value')
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({ stream: true, max_tokens: 512 })
  for (const protocol of ['google', 'anthropic'] as Connection['protocol'][]) {
    host().saveConnection({ ...saved, protocol })
    expect((await service.validateModel(...target)).status).toBe('unsupported')
  }
  expect(fetcher).toHaveBeenCalledOnce()
})

function glmProbeSse(modelId: string, content: string, finish: string | null): Response {
  const chunk = (delta: object, finish_reason: string | null) =>
    'data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: modelId,
      choices: [{ index: 0, delta, finish_reason }]
    }) + '\n\n'
  return new Response(
    chunk({ role: 'assistant', reasoning_content: 'fixture-private-reasoning' }, null) +
    (content ? chunk({ content }, null) : '') +
    (finish === null ? '' : chunk({}, finish)) + 'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } }
  )
}

it.each(['glm-5.3', 'glm-5.3-flash', 'GLM-5.3-FLASH', 'deepseek-v4-1-flash-1214-261214', 'custom-reasoning-model'])(
  'verifies compatible reasoning-model relay %s using one bounded substantive-text probe',
  async (modelId) => {
    // A prior live relay reply to the 1-token probe was HTTP 200, finish_reason
    // length, with only reasoning and no answer. Reproduce both branches here
    // without contacting a live service. A larger non-stream probe later
    // produced HTTP 503; the relay's normal streaming node calls worked.
    host().saveConnection({ ...saved, baseUrl: 'https://glm-relay.invalid/v1' })
    host().saveModel({ ...definition, modelId })
    const fetcher = vi.fn(async (_url: string, options: RequestInit) => {
      const body = JSON.parse(String(options.body))
      if (body.max_tokens === 1)
        return Response.json({
          choices: [{ message: { content: '', reasoning_content: 'fixture-private-reasoning' }, finish_reason: 'length' }]
        })
      if (!body.stream) return Response.json({ error: 'fixture 503' }, { status: 503 })
      return glmProbeSse(modelId, 'OK', 'stop')
    })
    vi.stubGlobal('fetch', fetcher)
    const service = runtime(host())
    service.register(new HttpValidationAdapter())
    const result = await service.validateModel(...target)
    expect(result.status).toBe('verified')
    expect(fetcher).toHaveBeenCalledOnce()
    const [url, options] = fetcher.mock.calls[0]
    expect(url).toBe('https://glm-relay.invalid/v1/chat/completions')
    expect(options).toMatchObject({ method: 'POST', redirect: 'manual' })
    const headers = new Headers(options.headers)
    expect(headers.get('authorization')).toBe('Bearer fixture-only')
    expect(headers.get('x-catalog-route')).toBe('private-value')
    expect(headers.get('content-type')).toBe('application/json')
    const body = JSON.parse(String(options.body))
    expect(body).toMatchObject({
      model: modelId,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
      max_tokens: 512,
      stream: true
    })
    expect(body).not.toHaveProperty('thinking')
    expect(body).not.toHaveProperty('reasoning_effort')
    expect(body).not.toHaveProperty('tools')
    const validation = await host().getValidation(...target)
    expect(validation?.status).toBe('verified')
    const catalog = await listVerifiedProviders()
    expect(catalog[0].models[0].id).toBe(modelId)
    expect(JSON.stringify({ result, validation, catalog })).not.toMatch(
      /fixture-only|private-value|fixture-private-reasoning/
    )
  }
)

const failedCompatibleProbeCases = [
  ['reasoning-only stop', () => glmProbeSse('test-model', '', 'stop')],
  ['reasoning-only length', () => glmProbeSse('test-model', '', 'length')],
  ['missing terminal finish', () => glmProbeSse('test-model', 'partial', null)],
  ['HTTP 503', () => Response.json({ error: 'fixture-only private-value' }, { status: 503 })]
] as const
it.each(['glm-5.3-flash','deepseek-v4-1-flash-1214-261214'].flatMap(modelId =>
  failedCompatibleProbeCases.map(([kind,response]) => [modelId, kind, response] as const)
))('does not certify or automatically resend failed compatible stream %s: %s', async (modelId, kind, response) => {
  host().saveModel({ ...definition, modelId })
  const fetcher = vi.fn().mockResolvedValueOnce(response())
  vi.stubGlobal('fetch', fetcher)
  const service = runtime(host())
  service.register(new HttpValidationAdapter())
  const result = await service.validateModel(...target)
  expect(result.status).toBe('failed')
  expect(fetcher).toHaveBeenCalledOnce()
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({ max_tokens: 512, stream: true })
  if (kind === 'HTTP 503') expect(result.message).toContain('503')
  expect(await listVerifiedProviders()).toEqual([])
  expect(JSON.stringify({ result, validation: await host().getValidation(...target) })).not.toMatch(
    /fixture-only|private-value|fixture-private-reasoning/
  )
})

it.each([
  'newer failure',
  'endpoint',
  'credential',
  'capability',
  'delete/recreate',
  'disabled'
] as const)('discards delayed proof across SQLite host instances after %s', async (mode) => {
  const first = runtime(host())
  let release!: () => void
  let signal!: () => void
  const started = new Promise<void>((resolve) => {
    signal = resolve
  })
  first.register({
    id: 'http',
    supports: () => true,
    async validate() {
      signal()
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return { status: 'verified', message: 'old' }
    }
  })
  const delayed = first.validateModel(...target)
  await started
  const next = runtime(host())
  next.register({
    id: 'http',
    supports: () => true,
    validate: async () => ({ status: 'failed', message: 'new' })
  })
  switch (mode) {
    case 'newer failure':
      await next.validateModel(...target)
      break
    case 'endpoint':
      host().saveConnection({ ...saved, baseUrl: 'https://new.invalid' })
      break
    case 'credential':
      state.db.exec(
        'UPDATE model_connections SET agent_tool_calling_revision=agent_tool_calling_revision+1'
      )
      break
    case 'capability':
      host().saveModel({ ...definition, capabilities: [capability('image.generate')] })
      break
    case 'disabled':
      host().saveModel({ ...definition, enabled: false })
      break
    case 'delete/recreate':
      host().deleteModel(definition.id)
      host().saveModel(definition)
  }
  release()
  expect((await delayed).status).toBe('failed')
  const final = await host().getValidation(...target)
  expect(final?.status).not.toBe('verified')
  if (mode === 'newer failure') expect(final?.message).toBe('new')
  await expect(next.resolveForExecution(...target)).rejects.toThrow()
  expect(await listVerifiedProviders()).toEqual([])
})

it('does not replace a missing explicit selection with another account, even with a valid default', async () => {
  await host().saveValidation({
    connectionId: saved.id,
    modelDefinitionId: definition.id,
    operation: 'text.generate',
    status: 'verified',
    checkedAt: new Date().toISOString()
  })
  state.db
    .prepare('INSERT INTO providers VALUES (?,?,?,?,?,?,?)')
    .run(
      'legacy',
      'other',
      'relay',
      'https://other.invalid',
      null,
      JSON.stringify([{ id: definition.modelId, modality: 'text' }]),
      1
    )
  const providers = await listProviders()
  expect(providers.map((provider) => provider.id)).toContain('legacy')
  const resolveModelFeature = vi
    .fn()
    .mockResolvedValue({ ok: true, data: { providerId: 'account', modelId: definition.modelId } })
  const resolve = (key?: string) =>
    resolveFeatureOptionDetailed(
      { resolveModelFeature } as never,
      providers,
      'text.process',
      'text.generate',
      key
    )
  expect((await resolve('legacy::same-name')).option?.provider.id).toBe('legacy')
  expect((await resolve('removed::same-name')).option).toBeNull()
  expect(resolveModelFeature).not.toHaveBeenCalled()
  expect((await resolve()).option?.provider.id).toBe('account')
})

it('refuses malformed or failed bindings even when another compatible model is available', async () => {
  const providers = [
    { id: 'fallback', name: 'fallback', models: [{ id: 'paid', modality: 'audio' }] }
  ]
  const resolveModelFeature = vi.fn()
  const resolve = () =>
    resolveFeatureOptionDetailed(
      { resolveModelFeature } as never,
      providers as never,
      'speech.synthesize',
      'speech.synthesize'
    )
  for (const reply of [undefined, { ok: false }, { ok: true }, { ok: true, data: {} }]) {
    resolveModelFeature.mockResolvedValueOnce(reply)
    expect(await resolve()).toMatchObject({
      option: null,
      reason: expect.stringContaining('解析失败')
    })
  }
  resolveModelFeature.mockResolvedValueOnce({
    ok: false,
    error: { code: 'MODEL_CONFIGURATION_ERROR', message: '该功能尚未绑定已启用模型' }
  })
  expect(await resolve()).toEqual({
    option: null,
    reason: '能力绑定解析失败：MODEL_CONFIGURATION_ERROR: 该功能尚未绑定已启用模型'
  })
})

it('matches account, modality and operation together when one model supports multiple modalities', async () => {
  const providers = [
    {
      id: 'account',
      name: 'relay',
      models: [
        { id: 'same', modality: 'text', operations: ['text.generate'] },
        { id: 'same', modality: 'image', operations: ['image.edit'] },
        { id: 'no-ops', modality: 'audio' }
      ]
    }
  ]
  const resolveModelFeature = vi
    .fn()
    .mockResolvedValue({ ok: true, data: { providerId: 'account', modelId: 'same' } })
  const resolve = (key?: string) =>
    resolveFeatureOptionDetailed(
      { resolveModelFeature } as never,
      providers as never,
      'image.edit',
      'image.edit',
      key
    )
  expect((await resolve('account::same')).option?.model.modality).toBe('image')
  expect((await resolve('account::no-ops')).option).toBeNull()
  expect(resolveModelFeature).not.toHaveBeenCalled()
  expect((await resolve()).option?.model.modality).toBe('image')
})

it('records actual merged video prompts and ordered references without secrets', () => {
  const captured: Array<{ prompt: string; paramsJson: string }> = []
  const gateway = recipeGateway({ videoSubmit: vi.fn() } as never, (request) =>
    captured.push(request)
  )
  for (const prompt of ['left', 'right']) {
    void gateway.videoSubmit({
      nodeId: 'same',
      modelId: 'video',
      providerId: 'p',
      projectId: 'pr',
      prompt,
      referenceImageMediaIds: prompt === 'left' ? ['a', 'b'] : ['b', 'a'],
      apiKey: 'private-key'
    } as never)
  }
  expect(captured.map((item) => item.prompt)).toEqual(['left', 'right'])
  expect(captured.map((item) => JSON.parse(item.paramsJson).referenceImageMediaIds)).toEqual([
    ['a', 'b'],
    ['b', 'a']
  ])
  expect(JSON.stringify(captured)).not.toContain('private-key')
})

it('projects verified image input only for that account, after a real eligible catalog validation', async () => {
  const checkedAt = new Date().toISOString()
  const pass = async (id: string, modelDefinitionId: string) => host().saveValidation({
    connectionId: id, modelDefinitionId, operation: 'text.generate', status: 'verified', checkedAt
  })
  const second = { ...saved, id: 'other-vision' }
  host().saveConnection(second)
  host().saveModel({ ...definition, id:'other-definition', connectionId:second.id,
    capabilities:[{ ...capability('text.generate'), acceptedAssetKinds:['image'] }] })
  await pass(saved.id, definition.id)
  const models = async () => new Map((await listVerifiedProviders()).map(p => [p.id, p.models[0]]))
  expect((await models()).get(saved.id)?.verifiedImageInput).toBeUndefined() // plain text has a pass
  expect((await models()).has(second.id)).toBe(false) // declared but no pass
  await pass(second.id, 'other-definition')
  expect((await models()).get(second.id)?.verifiedImageInput).toBe(true)
  expect((await models()).get(saved.id)?.verifiedImageInput).toBeUndefined()
  host().saveModel({ ...definition, id:'other-definition', connectionId:second.id,
    capabilities:[capability('text.generate')] })
  expect((await models()).has(second.id)).toBe(false) // capability change invalidates old proof
  await pass(second.id, 'other-definition')
  expect((await models()).get(second.id)?.verifiedImageInput).toBeUndefined()
})
