import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Connection, ModelDefinition } from '@free-creation/model-contracts'
import { HttpValidationAdapter } from '../src/main/model-host/http-validation-adapter'
import { SqliteModelHost, type ModelHostDatabase } from '../src/main/model-host/sqlite-model-host'

vi.mock('../src/main/gateway/keycrypto', () => ({
  encryptSecret: (value: string) => value,
  decryptSecret: (value: string) => value
}))

const capability = (imageInput: boolean, audioInput = false) => ({
  operation: 'text.generate' as const,
  asynchronous: false,
  streaming: true,
  acceptedAssetKinds: [
    ...(imageInput ? ['image' as const] : []),
    ...(audioInput ? ['audio' as const] : [])
  ],
  producedAssetKinds: [],
  controls: {}
})

function model(imageInput: boolean, audioInput = false): ModelDefinition {
  return {
    id: 'model-1',
    name: 'test',
    connectionId: 'connection-1',
    modelId: 'test-model',
    capabilities: [capability(imageInput, audioInput)],
    validation: {},
    enabled: true,
    metadata: {}
  }
}

function connection(protocol: Connection['protocol'] = 'openai-compatible'): Connection {
  return {
    id: 'connection-1',
    name: 'test',
    protocol,
    baseUrl: 'https://example.test/v1',
    auth: { type: 'none' },
    headers: {},
    enabled: true,
    metadata: {}
  }
}

afterEach(() => vi.unstubAllGlobals())

function textProbeSse(content: string, finishReason: string | null = 'stop'): Response {
  const chunk = (delta: object, finish_reason: string | null) =>
    'data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1,
      model: 'test-model', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
  return new Response(
    chunk({ role: 'assistant', reasoning_content: 'fixture-hidden-thinking' }, null) +
    (content ? chunk({ content }, null) : '') +
    (finishReason === null ? '' : chunk({}, finishReason)) + 'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } }
  )
}

function visionRequest(protocol: Connection['protocol'] = 'openai-compatible') {
  return {
    connection: { ...connection(protocol), headers: { 'X-Catalog-Probe-Route': 'fixture-private-route' } },
    model: model(true), operation: 'text.generate' as const,
    target: { connectionId: 'connection-1', modelId: 'test-model', operation: 'text.generate' as const },
    secret: 'test-secret'
  }
}


describe('text model with image input', () => {
  it('probes streaming, JSON and individual thinking levels without sending media', async () => {
    const requests: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, options: RequestInit) => {
      const body = JSON.parse(String(options.body))
      requests.push(body)
      if (body.stream) return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' }
      })
      return Response.json({ choices: [{ message: { content: body.response_format ? '{"ok":true}' : 'ok' } }] })
    }))
    const adapter = new HttpValidationAdapter()
    const definition = model(true, true)
    definition.capabilities[0].controls.chat = {
      reasoningEfforts: ['medium'], structuredOutput: true, maxOutputTokens: 128
    }
    const request = {
      connection: connection(), model: definition, operation: 'text.generate' as const,
      target: { connectionId: definition.connectionId, modelId: definition.modelId, operation: 'text.generate' as const },
      secret: 'fixture'
    }
    for (const chatCheck of ['streaming', 'structured', 'medium'] as const)
      expect(await adapter.validate({ ...request, chatCheck })).toMatchObject({ status: 'verified' })
    expect(requests[0]).toMatchObject({ stream: true })
    expect(requests[1]).toMatchObject({ response_format: { type: 'json_object' } })
    expect(requests[2]).toMatchObject({ reasoning_effort: 'medium', max_tokens: 128, stream: false })
    expect(JSON.stringify(requests)).not.toMatch(/image_url|input_audio/)
    expect(await adapter.validate({ ...request, chatCheck: 'high' })).toMatchObject({ status: 'unsupported' })
    expect(requests).toHaveLength(3)
  })

  it('requires real GLM text and keeps thinking probes within a small explicit budget', async () => {
    const bodies: Record<string, unknown>[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit) => {
        bodies.push(JSON.parse(String(options.body)))
        const chunk = (delta: object, finish_reason: string | null) =>
          'data: ' + JSON.stringify({
            id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'glm-5.3',
            choices: [{ index: 0, delta, finish_reason }]
          }) + '\n\n'
        return new Response(
          chunk({ role: 'assistant', reasoning_content: 'private-reasoning' }, null) +
          (bodies.length === 1 ? '' : chunk({ content: 'OK' }, null)) +
          chunk({}, bodies.length === 1 ? 'length' : 'stop') + 'data: [DONE]\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
        )
      })
    )
    const adapter = new HttpValidationAdapter()
    const request = {
      connection: { ...connection(), baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
      model: { ...model(false), modelId: 'glm-5.3' },
      operation: 'text.generate' as const,
      target: {
        connectionId: 'connection-1',
        modelId: 'glm-5.3',
        operation: 'text.generate' as const
      },
      secret: 'test-secret'
    }
    expect((await adapter.validate(request)).status).toBe('failed')
    expect((await adapter.validate(request)).status).toBe('verified')
    expect(bodies[0]).toMatchObject({
      max_tokens: 512,
      stream: true,
      thinking: { type: 'enabled' },
      reasoning_effort: 'low'
    })
  })
  it('sends an image probe and requires the correct visual answer', async () => {
    const requests: Record<string, unknown>[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit) => {
        requests.push(JSON.parse(String(options.body)) as Record<string, unknown>)
        return textProbeSse(requests.length === 1 ? 'blue' : 'red')
      })
    )
    const adapter = new HttpValidationAdapter()
    const request = {
      connection: connection(),
      model: model(true),
      operation: 'text.generate' as const,
      target: {
        connectionId: 'connection-1',
        modelId: 'test-model',
        operation: 'text.generate' as const
      },
      secret: 'test-secret'
    }
    expect((await adapter.validate(request)).status).toBe('failed')
    expect((await adapter.validate(request)).status).toBe('verified')
    const content = (
      requests[0].messages as Array<{
        content: Array<{ type: string; image_url?: { url: string } }>
      }>
    )[0].content
    expect(content.find((part) => part.type === 'image_url')?.image_url?.url).toMatch(
      /^data:image\/png;base64,/
    )
    expect(requests).toHaveLength(2)
    expect(requests[0]).toMatchObject({ stream: true, max_tokens: 512 })
  })

  it.each(['openai', 'openai-compatible', 'openrouter', 'custom'] as const)(
    'validates the exact configured %s streaming vision endpoint and original credential',
    async (protocol) => {
      const fetcher = vi.fn(async (_url: string, options: RequestInit) => {
        const body = JSON.parse(String(options.body))
        // Reproduce a model that accepts the native SDK stream but rejects a raw non-stream probe.
        if (!body.stream) return Response.json({ error: 'fixture rejects nonstream' }, { status: 503 })
        return textProbeSse('Red.')
      })
      vi.stubGlobal('fetch', fetcher)
      const result = await new HttpValidationAdapter().validate(visionRequest(protocol))
      expect(result.status).toBe('verified')
      expect(fetcher).toHaveBeenCalledOnce()
      const [url, options] = fetcher.mock.calls[0]
      expect(url).toBe('https://example.test/v1/chat/completions')
      expect(options.redirect).toBe('manual')
      const headers = new Headers(options.headers)
      expect(headers.get('authorization')).toBe('Bearer test-secret')
      expect(headers.get('x-catalog-probe-route')).toBe('fixture-private-route')
      const body = JSON.parse(String(options.body))
      expect(body).toMatchObject({ model: 'test-model', stream: true, max_tokens: 512 })
      expect(body.messages).toHaveLength(1)
      expect(body.messages[0].content.map((part: { type: string }) => part.type)).toEqual(['text', 'image_url'])
      expect(body.messages[0].content[1].image_url.url).toMatch(/^data:image\/png;base64,/)
      expect(JSON.stringify(result)).not.toMatch(/test-secret|fixture-private-route|fixture-hidden-thinking|base64/)
    }
  )

  it.each(['not red', 'I cannot see the image; it might be red', '不是红色', 'red or blue', 'blue', '']) (
    'does not certify misleading or empty visual answer %j', async (answer) => {
      const fetcher = vi.fn(async (_url: string, options: RequestInit) =>
        JSON.parse(String(options.body)).stream ? textProbeSse(answer)
          : Response.json({ choices: [{ message: { content: answer } }] }))
      vi.stubGlobal('fetch', fetcher)
      expect((await new HttpValidationAdapter().validate(visionRequest())).status).toBe('failed')
      expect(fetcher).toHaveBeenCalledOnce()
    }
  )

  it.each([
    ['HTTP 400', () => Response.json({ error: 'test-secret private upstream' }, { status: 400 })],
    ['redirect', () => new Response('', { status: 302, headers: { location: 'https://foreign.invalid/' } })],
    ['truncated', () => textProbeSse('red', 'length')],
    ['no terminal finish', () => textProbeSse('red', null)],
    ['reasoning only', () => textProbeSse('')],
    ['non-stream response', () => Response.json({ choices: [{ message: { content: 'red' } }] })]
  ] as const)('does not certify or retry bad vision transport: %s', async (_kind, response) => {
    const fetcher = vi.fn(async () => response())
    vi.stubGlobal('fetch', fetcher)
    const result = await new HttpValidationAdapter().validate(visionRequest())
    expect(result.status).toBe('failed')
    expect(fetcher).toHaveBeenCalledOnce()
    expect(JSON.stringify(result)).not.toMatch(/test-secret|private upstream|foreign\.invalid|fixture-hidden-thinking/)
  })

  it('sends a WAV tone and requires an audio-grounded answer before verification', async () => {
    const requests: Record<string, unknown>[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit) => {
        requests.push(JSON.parse(String(options.body)) as Record<string, unknown>)
        return textProbeSse(requests.length === 1 ? 'I cannot hear a tone' : 'tone')
      })
    )
    const adapter = new HttpValidationAdapter()
    const request = {
      connection: connection(),
      model: model(false, true),
      operation: 'text.generate' as const,
      target: {
        connectionId: 'connection-1',
        modelId: 'test-model',
        operation: 'text.generate' as const
      },
      secret: 'test-secret'
    }
    expect((await adapter.validate(request)).status).toBe('failed')
    expect((await adapter.validate(request)).status).toBe('verified')
    const content = (
      requests[0].messages as Array<{
        content: Array<{ type: string; input_audio?: { data: string; format: string } }>
      }>
    )[0].content
    const audio = content.find((part) => part.type === 'input_audio')?.input_audio
    expect(requests[0]).toMatchObject({ stream: true, max_tokens: 512 })
    expect(audio?.format).toBe('wav')
    expect(Buffer.from(audio?.data ?? '', 'base64').toString('ascii', 0, 4)).toBe('RIFF')
    expect(JSON.stringify(requests)).not.toContain('test-secret')
  })

  it('requires a single probe to correctly handle both declared image and audio inputs', async () => {
    let request: Record<string, unknown> | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit) => {
        request = JSON.parse(String(options.body)) as Record<string, unknown>
        return textProbeSse('red tone')
      })
    )
    const result = await new HttpValidationAdapter().validate({
      connection: connection(),
      model: model(true, true),
      operation: 'text.generate',
      target: {
        connectionId: 'connection-1',
        modelId: 'test-model',
        operation: 'text.generate'
      },
      secret: 'test-secret'
    })
    expect(result.status).toBe('verified')
    const content = (
      request!.messages as Array<{ content: Array<{ type: string }> }>
    )[0].content
    expect(content.map((part) => part.type)).toEqual(['text', 'image_url', 'input_audio'])
    expect(request).toMatchObject({ stream: true, max_tokens: 512 })
  })

  it.each((['minimax', 'volcengine', 'seedance', 'toapis', 'google', 'anthropic', 'vidu-cli', 'dreamina-cli'] as const).flatMap(protocol =>
    ([[true, false], [false, true], [true, true]] as const).map(([vision, audio]) => [protocol, vision, audio] as const)
  ))('refuses media declarations on native/unsupported protocol %s (image %s, audio %s) before any request', async (protocol, vision, audio) => {
    const fetcher = vi.fn(async () => textProbeSse('red tone'))
    vi.stubGlobal('fetch', fetcher)
    const request = visionRequest(protocol)
    // Even a previously special-cased reasoning model must not escape the protocol guard.
    request.model = { ...model(vision, audio), modelId: 'glm-5.3' }
    const result = await new HttpValidationAdapter().validate(request)
    expect(result.status).toBe('unsupported')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('invalidates old verification and binding when image input is enabled', () => {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec(`CREATE TABLE model_connections (id TEXT PRIMARY KEY, name TEXT, protocol TEXT, base_url TEXT, secret_ref TEXT, headers_json TEXT, metadata_json TEXT, enabled INTEGER, created_at TEXT, updated_at TEXT, agent_tool_calling_revision INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE model_definitions (id TEXT PRIMARY KEY, connection_id TEXT, model_id TEXT, name TEXT, capabilities_json TEXT, metadata_json TEXT, enabled INTEGER, created_at TEXT, updated_at TEXT, agent_tool_calling_revision INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE model_validations (connection_id TEXT, model_definition_id TEXT, operation TEXT, status TEXT, checked_at TEXT, verified_at TEXT, message TEXT, PRIMARY KEY (connection_id, model_definition_id, operation));
        CREATE TABLE agent_tool_calling_validations (connection_id TEXT, model_definition_id TEXT, status TEXT, message TEXT, checked_at TEXT, verified_at TEXT, connection_revision INTEGER NOT NULL, model_revision INTEGER NOT NULL, PRIMARY KEY (connection_id, model_definition_id));
        CREATE TABLE model_feature_bindings (feature_key TEXT PRIMARY KEY, connection_id TEXT, model_definition_id TEXT, operation TEXT);`)
      const host = new SqliteModelHost(db as unknown as ModelHostDatabase)
      host.saveConnection({
        id: 'connection-1',
        name: 'test',
        protocol: 'openai-compatible',
        baseUrl: 'https://example.test/v1',
        apiKey: 'test-secret'
      })
      host.saveModel({
        id: 'model-1',
        connectionId: 'connection-1',
        modelId: 'test-model',
        name: 'test',
        capabilities: [capability(false)]
      })
      db.prepare(
        "INSERT INTO model_validations (connection_id, model_definition_id, operation, status) VALUES ('connection-1', 'model-1', 'text.generate', 'verified')"
      ).run()
      db.prepare(
        "INSERT INTO model_feature_bindings VALUES ('text.process', 'connection-1', 'model-1', 'text.generate')"
      ).run()
      expect(host.listModels('connection-1')[0].validation['text.generate']?.status).toBe(
        'verified'
      )
      const updated = host.saveModel({
        id: 'model-1',
        connectionId: 'connection-1',
        modelId: 'test-model',
        name: 'test',
        capabilities: [capability(true, true)]
      })
      expect(updated.capabilities[0].acceptedAssetKinds).toEqual(['image', 'audio'])
      expect(db.prepare('SELECT * FROM model_validations').all()).toHaveLength(0)
      expect(db.prepare('SELECT * FROM model_feature_bindings').all()).toHaveLength(0)
      db.prepare(
        "INSERT INTO model_validations (connection_id, model_definition_id, operation, status) VALUES ('connection-1', 'model-1', 'text.generate', 'verified')"
      ).run()
      host.saveConnection({
        id: 'connection-1',
        name: 'renamed',
        protocol: 'openai-compatible',
        baseUrl: 'https://example.test/v1'
      })
      expect(host.listModels('connection-1')[0].validation['text.generate']?.status).toBe(
        'verified'
      )
      host.saveConnection({
        id: 'connection-1',
        name: 'renamed',
        protocol: 'openai-compatible',
        baseUrl: 'https://other.test/v1',
        apiKey: 'test-secret-2'
      })
      expect(host.listModels('connection-1')[0].validation['text.generate']).toBeUndefined()
    } finally {
      db.close()
    }
  })

  it('persists Agent tool-call proof across host reload and invalidates it on relevant configuration changes', () => {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec(`CREATE TABLE model_connections (id TEXT PRIMARY KEY, name TEXT, protocol TEXT, base_url TEXT, secret_ref TEXT, headers_json TEXT, metadata_json TEXT, enabled INTEGER, created_at TEXT, updated_at TEXT, agent_tool_calling_revision INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE model_definitions (id TEXT PRIMARY KEY, connection_id TEXT, model_id TEXT, name TEXT, capabilities_json TEXT, metadata_json TEXT, enabled INTEGER, created_at TEXT, updated_at TEXT, agent_tool_calling_revision INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE model_validations (connection_id TEXT, model_definition_id TEXT, operation TEXT, status TEXT, checked_at TEXT, verified_at TEXT, message TEXT, PRIMARY KEY (connection_id, model_definition_id, operation));
        CREATE TABLE agent_tool_calling_validations (connection_id TEXT, model_definition_id TEXT, status TEXT, message TEXT, checked_at TEXT, verified_at TEXT, connection_revision INTEGER NOT NULL, model_revision INTEGER NOT NULL, PRIMARY KEY (connection_id, model_definition_id));
        CREATE TABLE model_feature_bindings (feature_key TEXT PRIMARY KEY, connection_id TEXT, model_definition_id TEXT, operation TEXT);`)
      const host = new SqliteModelHost(db as unknown as ModelHostDatabase)
      host.saveConnection({
        id: 'connection-1',
        name: 'test',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:5200/v1'
      })
      host.saveModel({
        id: 'model-1',
        connectionId: 'connection-1',
        modelId: 'test-model',
        name: 'test',
        capabilities: [capability(false)]
      })
      const revisions = host.getAgentToolCallingRevisions('connection-1', 'model-1')!
      const snapshot = {
        status: 'verified' as const,
        message: 'synthetic validation',
        checkedAt: '2026-10-18T00:00:00.000Z',
        verifiedAt: '2026-10-18T00:00:00.000Z'
      }
      host.saveAgentToolCallingValidation({
        connectionId: 'connection-1',
        modelDefinitionId: 'model-1',
        snapshot,
        expectedConnectionRevision: revisions.connectionRevision,
        expectedModelRevision: revisions.modelRevision
      })
      expect(new SqliteModelHost(db as unknown as ModelHostDatabase).listModels()[0].agentToolCallingValidation).toMatchObject({ status: 'verified' })

      host.saveConnection({
        id: 'connection-1',
        name: 'test',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:5300/v1',
        apiKey: 'test-secret-2'
      })
      expect(host.listModels()[0].agentToolCallingValidation?.status).toBe('unverified')
      expect(() => host.saveAgentToolCallingValidation({
        connectionId: 'connection-1',
        modelDefinitionId: 'model-1',
        snapshot,
        expectedConnectionRevision: revisions.connectionRevision,
        expectedModelRevision: revisions.modelRevision
      })).toThrow('模型或连接在验证期间发生更改，请重新验证')

      const current = host.getAgentToolCallingRevisions('connection-1', 'model-1')!
      host.saveAgentToolCallingValidation({
        connectionId: 'connection-1',
        modelDefinitionId: 'model-1',
        snapshot,
        expectedConnectionRevision: current.connectionRevision,
        expectedModelRevision: current.modelRevision
      })
      const changed = host.saveModel({
        id: 'model-1',
        connectionId: 'connection-1',
        modelId: 'test-model',
        name: 'test',
        capabilities: [capability(true)]
      })
      expect(changed.agentToolCallingValidation?.status).toBe('unverified')
      expect(db.prepare('SELECT * FROM agent_tool_calling_validations').all()).toHaveLength(0)
    } finally {
      db.close()
    }
  })
})
