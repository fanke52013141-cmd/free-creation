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
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: bodies.length === 1 ? '' : 'OK',
                  reasoning_content: 'private-reasoning'
                }
              }
            ]
          }),
          { status: 200 }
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
      max_tokens: 256,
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
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: requests.length === 1 ? 'blue' : 'red' } }]
          }),
          { status: 200 }
        )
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
  })

  it('sends a WAV tone and requires an audio-grounded answer before verification', async () => {
    const requests: Record<string, unknown>[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit) => {
        requests.push(JSON.parse(String(options.body)) as Record<string, unknown>)
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: requests.length === 1 ? 'silence' : 'tone' } }]
          }),
          { status: 200 }
        )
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
        return new Response(JSON.stringify({ choices: [{ message: { content: 'red tone' } }] }), {
          status: 200
        })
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
