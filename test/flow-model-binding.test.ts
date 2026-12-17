import { describe, expect, it, vi } from 'vitest'
import { ConnectionSchema, ModelDefinitionSchema } from '@free-creation/model-contracts'
import {
  flowModelCapabilityMetadata,
  readFlowToolModelCredential,
  resolveFlowToolModelBinding
} from '../src/main/model-host/flow-model-binding'

function fixture() {
  const definition = ModelDefinitionSchema.parse({
    id: 'model-def',
    name: 'Model in picker',
    connectionId: 'provider',
    modelId: 'text-model',
    capabilities: [{ operation: 'text.generate', acceptedAssetKinds: ['image'] }],
    validation: { 'text.generate': { status: 'verified', message: 'private probe details' } },
    agentToolCallingValidation: { status: 'verified' }
  })
  const connection = ConnectionSchema.parse({
    id: 'provider',
    name: 'Provider',
    protocol: 'openai-compatible',
    baseUrl: 'https://example.invalid/v1',
    auth: { type: 'none' },
    headers: { 'x-local-config': 'private' }
  })
  const catalog = {
    getModel: vi.fn(async () => definition),
    getConnection: vi.fn(async () => connection),
    readSecretForRequest: vi.fn(async (): Promise<string | null> => 'not-a-real-key')
  }
  return { definition, connection, catalog }
}

describe('Flow read-only model capability projection and host binding', () => {
  it('keeps the existing picker shape without IDs of disabled models or private configuration', () => {
    const { definition, catalog } = fixture()
    expect(flowModelCapabilityMetadata([
      definition,
      { ...definition, id: 'disabled', enabled: false }
    ])).toEqual([{ id: definition.id, name: definition.name, imageInput: true, audioInput: false }])
    expect(catalog.readSecretForRequest).not.toHaveBeenCalled()
  })

  it('verifies the authorized definition again at dispatch and reads secrets only separately', async () => {
    const { definition, connection, catalog } = fixture()
    const binding = await resolveFlowToolModelBinding(catalog, definition.id, {}, 'preflight')
    expect(binding).not.toHaveProperty('secret')
    expect(catalog.readSecretForRequest).not.toHaveBeenCalled()
    await readFlowToolModelCredential(catalog, binding)
    expect(catalog.readSecretForRequest).toHaveBeenCalledTimes(1)
    expect(catalog.readSecretForRequest).toHaveBeenCalledWith(connection.id, connection.baseUrl)
    definition.agentToolCallingValidation = { status: 'unverified' }
    await expect(resolveFlowToolModelBinding(catalog, definition.id, {}, 'dispatch'))
      .rejects.toMatchObject({ code: 'AGENT_MODEL_TOOL_UNVERIFIED', phase: 'model-capability' })
    expect(catalog.readSecretForRequest).toHaveBeenCalledTimes(1)
  })

  it('rechecks the current origin on dispatch and does not reuse the credential from preflight', async () => {
    const { catalog, connection, definition } = fixture()
    const changed = { ...connection, baseUrl: 'https://new-origin.invalid/v1' }
    catalog.getConnection.mockResolvedValueOnce(connection).mockResolvedValueOnce(changed)
    catalog.readSecretForRequest.mockResolvedValueOnce('fixture-only').mockRejectedValueOnce(
      new Error('ORIGIN_CHANGED')
    )
    const first = await resolveFlowToolModelBinding(catalog, definition.id, {}, 'preflight')
    await expect(readFlowToolModelCredential(catalog, first)).resolves.toBe('fixture-only')
    const next = await resolveFlowToolModelBinding(catalog, definition.id, {}, 'dispatch')
    await expect(readFlowToolModelCredential(catalog, next)).rejects.toMatchObject({
      code: 'AGENT_MODEL_KEY_UNAVAILABLE', phase: 'credentials'
    })
    expect(catalog.readSecretForRequest.mock.calls).toEqual([
      [connection.id, connection.baseUrl],
      [changed.id, changed.baseUrl]
    ])
  })

  it('preserves the preflight and execution errors for unverified media evidence', async () => {
    const { definition, catalog } = fixture()
    await expect(resolveFlowToolModelBinding(catalog, definition.id, { audio: true }, 'preflight'))
      .rejects.toMatchObject({ code: 'AGENT_MODEL_UNAVAILABLE' })
    await expect(resolveFlowToolModelBinding(catalog, definition.id, { audio: true }, 'dispatch'))
      .rejects.toMatchObject({ code: 'FLOW_AUDIO_REVIEW_MODEL_UNVERIFIED' })
    expect(catalog.getConnection).not.toHaveBeenCalled()
  })

  it('does not widen the accepted protocol or use a key outside its existing bound origin', async () => {
    const { definition, connection, catalog } = fixture()
    catalog.getConnection.mockResolvedValueOnce({ ...connection, protocol: 'anthropic' })
    await expect(resolveFlowToolModelBinding(catalog, definition.id, {}, 'dispatch'))
      .rejects.toMatchObject({ code: 'AGENT_MODEL_PROTOCOL' })
    expect(catalog.readSecretForRequest).not.toHaveBeenCalled()
    const external = await resolveFlowToolModelBinding(catalog, definition.id, {}, 'preflight')
    catalog.readSecretForRequest.mockRejectedValue(new Error('origin mismatch'))
    await expect(readFlowToolModelCredential(catalog, external))
      .rejects.toMatchObject({ code: 'AGENT_MODEL_KEY_UNAVAILABLE', phase: 'credentials' })
    // Preserve the already-supported local development path without setting or leaking a key.
    connection.baseUrl = 'http://127.0.0.1:4321/v1'
    const local = await resolveFlowToolModelBinding(catalog, definition.id, {}, 'dispatch')
    await expect(readFlowToolModelCredential(catalog, local)).resolves.toBeNull()
  })
})
