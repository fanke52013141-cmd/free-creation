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
  listVerifiedProviders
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

it('only verifies text from compatible routes and does not claim an audio test', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'OK' } }] }))
  vi.stubGlobal('fetch', fetcher)
  const service = runtime(host())
  service.register(new HttpValidationAdapter())
  const result = await service.validateModel(...target)
  expect(result.status).toBe('verified')
  expect(result.message).not.toContain('音调')
  expect(fetcher.mock.calls[0][0]).toBe(saved.baseUrl + '/chat/completions')
  expect(fetcher.mock.calls[0][1].headers['X-Catalog-Route']).toBe('private-value')
  expect(JSON.parse(fetcher.mock.calls[0][1].body).max_tokens).toBe(1)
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

it.each(['glm-5.3', 'glm-5.3-flash', 'GLM-5.3-FLASH'])(
  'verifies reasoning-model relay %s using one bounded substantive-text probe',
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

it.each([
  ['reasoning-only stop', () => glmProbeSse('glm-5.3-flash', '', 'stop')],
  ['reasoning-only length', () => glmProbeSse('glm-5.3-flash', '', 'length')],
  ['missing terminal finish', () => glmProbeSse('glm-5.3-flash', 'partial', null)],
  ['HTTP 503', () => Response.json({ error: 'fixture-only private-value' }, { status: 503 })]
] as const)('does not certify or automatically resend failed GLM stream: %s', async (kind, response) => {
  host().saveModel({ ...definition, modelId: 'glm-5.3-flash' })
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
