import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { SecretVault, setActiveVault, type VaultDatabase } from '../src/main/security/keystore/vault'
import { createInMemorySoftwareAdapter } from '../src/main/security/license/device/software'
import { bootstrapLegacyProvidersToCatalog, getProvider, listProviders, listVerifiedProviders, saveProvider } from '../src/main/gateway/providers.repo'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { draftToConfig, probeProvider } from '../src/main/gateway/provider-check'
import { testProvider } from '../src/main/gateway/factory'

const state = vi.hoisted(() => ({ db: null as Database.Database | null }))
vi.mock('../src/main/store/db', () => ({ getDb: () => state.db }))

let db: Database.Database
let vault: SecretVault
let adapter: ReturnType<typeof createInMemorySoftwareAdapter>

const providerInput = {
  id: 'provider-1',
  name: 'origin provider',
  specId: 'relay' as const,
  baseURL: 'https://old.example/v1',
  models: [{ id: 'model-1', modality: 'text' as const }]
}

beforeEach(async () => {
  db = new Database(':memory:')
  state.db = db
  migrateDatabase(db)
  adapter = createInMemorySoftwareAdapter()
  await adapter.createDeviceKeys()
  vault = new SecretVault({ adapter, database: () => db as unknown as VaultDatabase })
  setActiveVault(vault)
})

afterEach(() => {
  setActiveVault(null)
  vi.unstubAllGlobals()
  state.db = null
  db.close()
})

describe('legacy provider origin-bound secrets', () => {
  it('loads settings from vault metadata without unwrapping HTTP provider keys', async () => {
    const host = new SqliteModelHost(db)
    for (const id of ['a', 'b', 'c']) {
      const modelDefinitionId = `model-${id}`
      await host.saveConnection({ id, name: id, protocol: 'openai-compatible', baseUrl: 'https://models.invalid', apiKey: 'fixture-key-' + id })
      host.saveModel({ id: modelDefinitionId, connectionId: id, modelId: 'test-model', name: 'Test', capabilities: [{
        operation: 'text.generate', asynchronous: false, streaming: false,
        acceptedAssetKinds: [], producedAssetKinds: [], controls: {}
      }] })
      await host.saveValidation({ connectionId: id, modelDefinitionId, operation: 'text.generate', status: 'verified', checkedAt: new Date().toISOString() })
    }
    vault.clearMemo()
    const unwrap = vi.spyOn(adapter, 'unwrap')
    try {
      const settings = await listProviders({ metadataOnly: true })
      expect(settings).toHaveLength(3)
      expect(settings.every((provider) => provider.hasApiKey && provider.models.length === 1)).toBe(true)
      expect(JSON.stringify(settings)).not.toContain('fixture-key')
      expect(unwrap).not.toHaveBeenCalled()

      expect((await getProvider('b'))?.apiKey).toBe('fixture-key-b')
      expect(unwrap).toHaveBeenCalledOnce()
      vault.clearMemo()
      unwrap.mockClear()
      await listProviders()
      expect(unwrap).toHaveBeenCalledTimes(3)
    } finally {
      unwrap.mockRestore()
    }
  })
  it('keeps an explicitly updated MiniMax catalog credential across legacy bootstrap and rejects duplicate compatibility saves', async () => {
    const input = {
      id: 'speech-account', name: 'MiniMax', specId: 'minimax' as const,
      baseURL: 'https://api.minimaxi.com',
      models: [{ id: 'speech-2.8-turbo', modality: 'audio' as const }]
    }
    await saveProvider({ ...input, apiKey: 'old-fixture-key' })
    const host = new SqliteModelHost(db)
    const connectionId = `legacy-${input.id}`
    await host.saveConnection({ id: connectionId, name: 'MiniMax updated', protocol: 'minimax', baseUrl: input.baseURL, apiKey: 'new-fixture-key' })
    const model = host.listModels(connectionId)[0]
    await host.saveValidation({ connectionId, modelDefinitionId: model.id, operation: 'speech.synthesize', status: 'verified', checkedAt: new Date().toISOString() })
    await bootstrapLegacyProvidersToCatalog(new SqliteModelHost(db))
    expect((await getProvider(connectionId))?.apiKey).toBe('new-fixture-key')
    expect(await listVerifiedProviders()).toEqual([expect.objectContaining({ id: connectionId, name: 'MiniMax updated' })])
    await expect(saveProvider({ ...input, id: connectionId, apiKey: 'duplicate-fixture-key' })).rejects.toThrow('模型目录管理')
    expect(db.prepare('SELECT id FROM providers ORDER BY id').all()).toEqual([{ id: input.id }])
    expect(host.listConnections()).toHaveLength(1)
    // An explicit edit of the original legacy source remains supported and invalidates the old proof.
    await saveProvider({ ...input, apiKey: 'explicit-legacy-fixture-key' })
    expect(await host.readSecretForRequest(connectionId, input.baseURL)).toBe('explicit-legacy-fixture-key')
    expect(await listVerifiedProviders()).toEqual([])
  })

  it('rejects an origin change without a new key and keeps the old provider binding', async () => {
    await saveProvider({ ...providerInput, apiKey: 'sk-old-origin' })

    await expect(saveProvider({
      ...providerInput,
      baseURL: 'https://attacker.example/v1'
    })).rejects.toThrow(/必须重新输入 API Key/)

    const row = db.prepare('SELECT base_url, api_key_ref FROM providers WHERE id = ?')
      .get(providerInput.id) as { base_url: string; api_key_ref: string }
    expect(row.base_url).toBe(providerInput.baseURL)
    expect(row.api_key_ref).toContain('vault:provider:')
    expect((await getProvider(providerInput.id))?.apiKey).toBe('sk-old-origin')
    expect((await getProvider(providerInput.id, 'https://attacker.example/v1'))?.apiKey).toBe('')
  })

  it('keeps the key for ordinary same-origin updates', async () => {
    await saveProvider({ ...providerInput, apiKey: 'sk-old-origin' })
    await saveProvider({
      ...providerInput,
      name: 'renamed',
      baseURL: 'https://old.example/v2'
    })

    expect((await getProvider(providerInput.id))?.apiKey).toBe('sk-old-origin')
    expect((await getProvider(providerInput.id, 'https://old.example/v2'))?.apiKey).toBe('sk-old-origin')
  })

  it('binds legacy enc/plain refs to the persisted provider origin', async () => {
    const legacySecret = `plain:${Buffer.from('sk-legacy', 'utf8').toString('base64')}`
    db.prepare(`INSERT INTO providers (id, name, spec_id, base_url, api_key_ref, models, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      providerInput.id,
      providerInput.name,
      providerInput.specId,
      providerInput.baseURL,
      legacySecret,
      JSON.stringify(providerInput.models),
      Date.now()
    )

    expect((await getProvider(providerInput.id))?.apiKey).toBe('sk-legacy')
    expect((await getProvider(providerInput.id, 'https://attacker.example/v1'))?.apiKey).toBe('')
  })

  it('rejects an origin change for a legacy ref without a new key', async () => {
    const legacySecret = `plain:${Buffer.from('sk-legacy', 'utf8').toString('base64')}`
    db.prepare(`INSERT INTO providers (id, name, spec_id, base_url, api_key_ref, models, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      providerInput.id,
      providerInput.name,
      providerInput.specId,
      providerInput.baseURL,
      legacySecret,
      JSON.stringify(providerInput.models),
      Date.now()
    )

    await expect(saveProvider({
      ...providerInput,
      baseURL: 'https://attacker.example/v1'
    })).rejects.toThrow(/必须重新输入 API Key/)
    const row = db.prepare('SELECT base_url, api_key_ref FROM providers WHERE id = ?')
      .get(providerInput.id) as { base_url: string; api_key_ref: string }
    expect(row.base_url).toBe(providerInput.baseURL)
    expect(row.api_key_ref).toBe(legacySecret)
  })

  it('does not let an unsaved draft probe pair a new origin with the saved key', async () => {
    await saveProvider({ ...providerInput, apiKey: 'sk-old-origin' })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const draft = {
      ...providerInput,
      baseURL: 'https://attacker.example/v1'
    }

    await expect(draftToConfig(draft)).rejects.toMatchObject({ code: 'PROVIDER_NO_KEY' })
    await expect(probeProvider(draft)).rejects.toMatchObject({ code: 'PROVIDER_NO_KEY' })
    await expect(testProvider(draft)).rejects.toMatchObject({ code: 'PROVIDER_NO_KEY' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('allows a same-origin draft test to reuse the bound key', async () => {
    await saveProvider({ ...providerInput, apiKey: 'sk-old-origin' })
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'model-1' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(testProvider({
      ...providerInput,
      baseURL: 'https://old.example/v2'
    })).resolves.toMatchObject({ models: ['model-1'] })
    expect(fetchMock).toHaveBeenCalledWith('https://old.example/v2/models', expect.objectContaining({
      headers: { Authorization: 'Bearer sk-old-origin' }
    }))
  })
})
