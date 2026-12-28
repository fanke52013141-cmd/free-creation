import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { createCanvas } from '@napi-rs/canvas'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ModelOperation } from '@free-creation/model-contracts'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { registerModelIpc } from '../src/main/ipc/models.ipc'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { createDesktopModelRuntime } from '../src/main/model-host/runtime'
import {
  bootstrapLegacyProvidersToCatalog, getCliProviderForProbe, getProvider, listProviders, listVerifiedProviders, saveProvider, resolveChatCatalogId
} from '../src/main/gateway/providers.repo'
import { runProviderNetworkOperation } from '../src/main/agent-access/provider-network-ops'
import { runModelAdminOperation } from '../src/main/agent-access/model-admin-ops'
import { runSettingsOperation } from '../src/main/agent-access/settings-ops'
import { IPC } from '../src/shared/contracts'
import { MODEL_ADMIN_OPERATIONS } from '../src/shared/agent-access/ops/model-admin'
import { PROVIDER_NETWORK_OUTPUTS } from '../src/shared/agent-access/ops/provider-network'
import { resolveFeatureOptionDetailed } from '../src/shared/engine/models'
import { buildImageArgs, buildVideoArgs, type DreaminaImageArgs, type DreaminaVideoArgs } from '../src/shared/dreamina-cli'
import { buildViduImageArgs, buildViduVideoArgs, type ViduImageArgs, type ViduVideoArgs, VIDU_BASE_URL } from '../src/shared/vidu-cli'
import { cliMediaCapabilities, cliMediaCatalog, cliMediaEntry, DREAMINA_CATALOG_ORIGIN, type CliMediaProtocol } from '../src/shared/cli-media-catalog'

const state = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  handlers: new Map<string, (_event: unknown, input: unknown) => unknown>(),
  account: 'a'.repeat(64),
  login: true,
  emptyResult: false,
  unsafeArtifactUrl: false,
  artifactResponse: undefined as (() => Promise<Response>) | undefined,
  commands: [] as string[][],
  files: [] as string[]
}))

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: (_event: unknown, input: unknown) => unknown) => state.handlers.set(name, handler) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (key: string) => Buffer.from(key),
    decryptString: (data: Buffer) => data.toString()
  }
}))
vi.mock('../src/main/store/db', () => ({ getDb: () => state.db }))
vi.mock('../src/main/gateway/vidu-cli', () => ({
  runViduJson: async (_config: unknown, command: string[]) => {
    expect(command).toEqual(['quota', 'credit'])
    return { credits: 0 }
  },
  submitViduWithPaths: async (_credentials: unknown, input: ViduVideoArgs) => {
    state.commands.push(buildViduVideoArgs(input))
    state.files.push(...input.imagePaths)
    return 'vidu-video'
  },
  submitViduImageWithPaths: async (_credentials: unknown, input: ViduImageArgs) => {
    state.commands.push(buildViduImageArgs(input))
    state.files.push(...input.referencePaths)
    return 'vidu-image'
  },
  pollVidu: async (_credentials: unknown, taskId: string, _signal: unknown, kind: string) => {
    expect(taskId).toBe('vidu-' + kind)
    return { status: 'succeeded', url: state.emptyResult ? undefined : state.unsafeArtifactUrl ? 'http://fixture.invalid/video' : fixtureUrl(kind) }
  }
}))
vi.mock('../src/main/gateway/dreamina-cli', () => ({
  probeDreamina: async () => ({ loggedIn: state.login, accountFingerprint: state.account, version: '1.4.22' }),
  assertDreaminaAccount: async () => {
    if (!state.login) throw Object.assign(new Error('not logged in'), { code: 'DREAMINA_AUTH_REQUIRED' })
    return state.account
  },
  generateImageWithDreamina: async (input: DreaminaImageArgs, _signal: unknown, accepted: (id: string) => void,
    _resume: unknown, _before: unknown, _rejected: unknown, account: string) => {
    expect(account).toBe(state.account)
    state.commands.push(buildImageArgs(input))
    state.files.push(...input.referencePaths)
    accepted('dreamina-image')
    return state.emptyResult ? '' : 'data:image/png;base64,iVBORw0KGgo='
  },
  submitDreaminaVideoWithPaths: async (input: DreaminaVideoArgs, _signal: unknown, account: string) => {
    expect(account).toBe(state.account)
    state.commands.push(buildVideoArgs(input))
    state.files.push(input.firstFramePath!)
    if (input.lastFramePath) state.files.push(input.lastFramePath)
    expect(readFileSync(input.firstFramePath!).subarray(0, 2)).toEqual(Buffer.from([255, 216]))
    return 'dreamina-video'
  },
  pollVideoWithDreamina: async (taskId: string, account: string) => {
    expect(account).toBe(state.account)
    expect(taskId).toBe('dreamina-video')
    return {
      status: 'succeeded', downloadTo: async (target: string) => {
        state.files.push(target)
        writeFileSync(target, state.emptyResult ? '' : 'mock validated video')
      }
    }
  }
}))

const protocols = ['dreamina-cli', 'vidu-cli'] as const
const fixtureUrl = (kind: string) => 'https://fixture.invalid/' + kind + '?sig=fixture-private-signature'
const validImage = createCanvas(32, 32).toBuffer('image/png')
const validVideo = readFileSync('test/fixtures/agent-video.mp4')
let host: SqliteModelHost
const connection = (protocol: CliMediaProtocol, id: string = protocol) => ({
  id, name: id, protocol, baseUrl: protocol === 'vidu-cli' ? VIDU_BASE_URL : DREAMINA_CATALOG_ORIGIN,
  ...(protocol === 'vidu-cli' ? { apiKey: 'fixture-token-only' } : {})
})
const definition = (protocol: CliMediaProtocol, modelId: string, connectionId: string = protocol) => ({
  id: connectionId + '-' + modelId, connectionId, modelId, name: modelId,
  capabilities: cliMediaCapabilities(cliMediaEntry(protocol, modelId)!)
})
function ipc(operation: string, input: unknown) {
  return state.handlers.get(operation)!(undefined, input)
}
beforeEach(() => {
  state.db = new Database(':memory:')
  migrateDatabase(state.db)
  state.commands = []
  state.files = []
  state.login = true
  state.emptyResult = false
  state.unsafeArtifactUrl = false
  state.artifactResponse = undefined
  state.account = 'a'.repeat(64)
  host = new SqliteModelHost(state.db)
  registerModelIpc(host, createDesktopModelRuntime(host))
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const kind = url === fixtureUrl('image') ? 'image' : url === fixtureUrl('video') ? 'video' : null
    if (!kind) throw new Error('network forbidden in offline fixture')
    expect(init.redirect).toBe('error')
    expect(init.method ?? 'GET').toBe('GET')
    const headers = new Headers(init.headers)
    for (const name of ['Authorization', 'Cookie', 'X-API-Key']) expect(headers.has(name)).toBe(false)
    if (state.artifactResponse) return state.artifactResponse()
    return new Response(new Uint8Array(kind === 'image' ? validImage : validVideo), {
      headers: { 'content-type': kind === 'image' ? 'image/png' : 'video/mp4' }
    })
  }))
})
afterEach(() => {
  state.db.close()
  for (const [url] of vi.mocked(fetch).mock.calls)
    expect([fixtureUrl('image'), fixtureUrl('video')]).toContain(url)
  vi.unstubAllGlobals()
})

it('matches HTTP vision proof only to the migrated account with the same endpoint and secret', async () => {
  const id = 'vision-source'
  const modelId = 'glm-5.3-flash'
  const target = 'legacy-' + id
  const provider = {
    id, name: id, specId: 'relay', baseURL: 'https://example.invalid/v1', apiKey: 'fixture-only',
    models: [{ id: modelId, modality: 'text', chatSettings: {
      imageInput: true, audioInput: false, streaming: true, controls: { reasoningEfforts: [] }
    } }]
  } as const
  const input = { ...provider, models: [{ ...provider.models[0], chatSettings: {
    ...provider.models[0].chatSettings, controls: { reasoningEfforts: [] }
  } }] }
  await saveProvider(input)
  const [model] = host.listModels(target)
  expect(model.capabilities[0].acceptedAssetKinds).toContain('image')
  expect(await resolveChatCatalogId(id, modelId)).toBe(target)
  expect(await resolveChatCatalogId(id, 'another')).toBe(id)
  state.db.prepare('UPDATE model_connections SET headers_json = ? WHERE id = ?')
    .run(JSON.stringify({ 'x-route': 'other' }), target)
  expect(await resolveChatCatalogId(id, modelId)).toBe(id)
  state.db.prepare('UPDATE model_connections SET headers_json = ? WHERE id = ?').run('{}', target)
  state.db.prepare('UPDATE model_connections SET base_url = ? WHERE id = ?').run('https://other.invalid', target)
  expect(await resolveChatCatalogId(id, modelId)).toBe(id)
  state.db.prepare('UPDATE model_connections SET base_url = ?, secret_ref = NULL WHERE id = ?').run('https://example.invalid/v1', target)
  expect(await resolveChatCatalogId(id, modelId)).toBe(id)
  await bootstrapLegacyProvidersToCatalog(host)
  expect(await resolveChatCatalogId(id, modelId)).toBe(id)
  state.db.prepare('UPDATE model_connections SET base_url = ? WHERE id = ?').run('https://other.invalid/v1', target)
  const resave = { ...input, apiKey: undefined }
  await saveProvider(resave)
  expect(await host.readSecretForRequest(target, 'https://other.invalid/v1')).toBeNull()
  state.db.prepare('UPDATE model_connections SET base_url = ?, headers_json = ? WHERE id = ?')
    .run(provider.baseURL, JSON.stringify({ 'x-route': 'other' }), target)
  await saveProvider(resave)
  expect(await host.readSecretForRequest(target, provider.baseURL)).toBeNull()
  state.db.prepare('UPDATE model_connections SET headers_json = ? WHERE id = ?').run('{}', target)
  await saveProvider(resave)
  expect(await resolveChatCatalogId(id, modelId)).toBe(target)
  expect(host.listModels(target)[0].chatValidation?.image).toBeUndefined()
})

describe.each(protocols)('%s GUI and external catalog share capability gates', (protocol) => {
  it('discovers 17 unique entries, with no login, paid generation or implied proof', async () => {
    state.login = false
    const payload = MODEL_ADMIN_OPERATIONS['model.connection.save'].input.parse(connection(protocol))
    const saved = await runModelAdminOperation('model.connection.save', payload)
    expect(JSON.stringify(saved)).not.toContain('fixture-token-only')
    const gui = await ipc(IPC.models.discover, { connectionId: protocol }) as { ok: boolean; data: unknown[] }
    const remote = PROVIDER_NETWORK_OUTPUTS['model.discover'].parse(
      await runProviderNetworkOperation('model.discover', { connectionId: protocol, confirmNetwork: true })
    )
    expect(gui.ok).toBe(true)
    expect(gui.data).toEqual(remote.models)
    expect(new Set(remote.models.map((item) => item.id)).size).toBe(17)
    expect(remote.models.filter((x) => x.modality === 'image')).toHaveLength(protocol === 'vidu-cli' ? 8 : 9)
    expect(remote.models.filter((x) => x.modality === 'video')).toHaveLength(protocol === 'vidu-cli' ? 9 : 8)
    expect(await listVerifiedProviders()).toEqual([])
    expect(await getProvider(protocol)).toBeNull()
    expect(await getCliProviderForProbe(protocol)).toMatchObject({ models: [] })
    expect(state.commands).toHaveLength(0)
  })
  it('uses the read-only identity probe without changing validation', async () => {
    await host.saveConnection(connection(protocol))
    const input = { providerId: protocol, confirmNetwork: true }
    await expect(runProviderNetworkOperation('provider.testConnection', input)).resolves.toMatchObject({ reachable: true, modelCount: 0 })
    if (protocol === 'dreamina-cli') {
      state.login = false
      await expect(runProviderNetworkOperation('provider.testConnection', input)).resolves.toMatchObject({ reachable: false })
    }
    expect(await listVerifiedProviders()).toEqual([])
    expect(state.commands).toHaveLength(0)
  })
  it('refuses confirmation omissions and malformed successful outputs', async () => {
    const model = definition(protocol, cliMediaCatalog(protocol)[0].id)
    await host.saveConnection(connection(protocol))
    host.saveModel(model)
    const args = { connectionId: protocol, modelDefinitionId: model.id, operation: 'image.generate' }
    await expect(ipc(IPC.models.validate, args)).resolves.toMatchObject({ ok: false })
    await expect(runProviderNetworkOperation('model.validate', { ...args, confirmNetwork: true })).rejects.toThrow()
    await expect(runProviderNetworkOperation('model.validate', { ...args, confirmCost: true })).rejects.toThrow()
    expect(state.commands).toHaveLength(0)
    state.emptyResult = true
    await expect(ipc(IPC.models.validate, { ...args, allowCost: true })).resolves.toMatchObject({ ok: true, data: { status: 'failed' } })
    expect(state.commands).toHaveLength(1)
    expect(await listVerifiedProviders()).toEqual([])
  })
  for (const entry of cliMediaCatalog(protocol)) {
    it.each(entry.operations)(entry.id + ' validates exactly %s with profile-legal CLI arguments', async (operation: ModelOperation) => {
      await expect(ipc(IPC.models.saveConnection, connection(protocol))).resolves.toMatchObject({ ok: true })
      const model = definition(protocol, entry.id)
      const result = ipc(IPC.models.saveDefinition, model)
      expect(result).toMatchObject({ ok: true })
      expect(await listVerifiedProviders()).toEqual([])
      const validation = await runProviderNetworkOperation('model.validate', {
        connectionId: protocol, modelDefinitionId: model.id, operation, confirmCost: true, confirmNetwork: true
      })
      expect(validation).toMatchObject({ status: 'verified', operation })
      expect(state.commands).toHaveLength(1)
      expect(state.files.every((file) => !existsSync(file))).toBe(true)
      const providers = await listVerifiedProviders()
      expect(providers).toMatchObject([{ id: protocol, specId: entry.specId, models: [
        { id: entry.id, modality: entry.modality, operations: [operation] }
      ] }])
      expect(JSON.stringify(providers)).not.toContain(state.account)
      expect(JSON.stringify(providers)).not.toContain('fixture-token-only')
      const modelKey = protocol + '::' + entry.id
      const resolved = await resolveFeatureOptionDetailed({} as never, providers, 'fixture', operation, modelKey)
      expect(resolved.option?.key).toBe(modelKey)
      await expect(runSettingsOperation('model.binding.resolve', { modelKey, featureKey: 'fixture', operation }))
        .resolves.toMatchObject({ providerId: protocol, modelId: entry.id })
      if (entry.operations.length > 1) {
        const other = operation === 'image.edit' ? 'image.generate' : 'image.edit'
        expect((await resolveFeatureOptionDetailed({} as never, providers, 'fixture', other, modelKey)).option).toBeNull()
      }
    })
  }
})
it('prevents variant/operation collisions and keeps same raw Vidu ID separate', async () => {
  await host.saveConnection(connection('vidu-cli'))
  const image = definition('vidu-cli', 'vidu-image-3.1')
  const video = definition('vidu-cli', '3.1')
  host.saveModel(image)
  host.saveModel(video)
  expect(host.listModels()).toHaveLength(2)
  expect(() => host.saveModel({ ...video, capabilities: image.capabilities })).toThrow()
  await expect(host.saveConnection({ ...connection('vidu-cli'), baseUrl: 'https://example.invalid' })).rejects.toThrow()
  await expect(host.saveConnection({ ...connection('dreamina-cli'), apiKey: 'wrong' })).rejects.toThrow()
  await expect(host.saveConnection({ ...connection('dreamina-cli'), metadata: { adapterId: 'http' } })).rejects.toThrow()
})
it('never binds a shifted OAuth identity or trusts a supplied fingerprint', async () => {
  const input = connection('dreamina-cli')
  await host.saveConnection({ ...input, metadata: { dreaminaAccountFingerprint: 'b'.repeat(64) } })
  const image = host.saveModel(definition('dreamina-cli', '5.0Pro'))
  const runtime = createDesktopModelRuntime(host)
  expect((await runtime.validateModel(input.id, image.id, 'image.generate')).status).toBe('verified')
  expect(await getProvider(input.id)).toMatchObject({ dreaminaAccountFingerprint: state.account })
  expect(JSON.stringify(host.listConnections())).not.toContain(state.account)
  state.account = 'b'.repeat(64)
  await host.saveConnection({ ...input, name: 'renamed', metadata: { dreaminaAccountFingerprint: state.account } })
  expect((await runtime.validateModel(input.id, image.id, 'image.edit')).status).toBe('failed')
  expect(state.commands).toHaveLength(1)
  expect((await getProvider(input.id))?.dreaminaAccountFingerprint).toBe('a'.repeat(64))
})
it('migrates keyless OAuth, retains independent additions on restart and maps only the matching legacy key', async () => {
  const input = { id: 'old', name: 'legacy', specId: 'dreamina' as const, baseURL: '',
    models: [{ id: '3.1', modality: 'text' as const }] }
  await saveProvider(input)
  const [legacy] = host.listModels('legacy-old')
  expect(legacy.capabilities.map(({ operation }) => operation)).toEqual(['image.generate'])
  expect(() => host.saveModel({ ...legacy, capabilities: definition('dreamina-cli', '5.0').capabilities })).toThrow()
  const extra = definition('dreamina-cli', 'seedance2.5', 'legacy-old')
  host.saveModel(extra)
  const runtime = createDesktopModelRuntime(host)
  expect((await runtime.validateModel('legacy-old', legacy.id, 'image.generate')).status).toBe('verified')
  const providers = await listVerifiedProviders()
  expect(providers[0].legacyProviderId).toBe('old')
  await bootstrapLegacyProvidersToCatalog(host)
  expect(host.listModels('legacy-old')).toHaveLength(2)
  expect((await listVerifiedProviders())[0].models[0].operations).toEqual(['image.generate'])
  expect((await resolveFeatureOptionDetailed({} as never, providers, 'fixture', 'image.generate', 'old::3.1')).option?.provider.id).toBe('legacy-old')
  expect((await resolveFeatureOptionDetailed({} as never, providers, 'fixture', 'image.generate', 'unrelated::3.1')).option).toBeNull()
  await expect(runSettingsOperation('model.binding.resolve', { modelKey: 'old::3.1', featureKey: 'fixture', operation: 'image.generate' }))
    .resolves.toMatchObject({ providerId: 'legacy-old' })
})


describe('Vidu accepted artifacts must be downloadable and valid media', () => {
  const cases = [
    { label: 'HTTP 200 maintenance page', kind: 'image', response: () =>
      new Response('<html>maintenance-body-must-not-leak</html>', { headers: { 'content-type': 'text/html' } }) },
    { label: 'expired CDN URL', kind: 'video', response: () => new Response('expired', { status: 403 }) },
    { label: 'truncated PNG', kind: 'image', response: () =>
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), { headers: { 'content-type': 'image/png' } }) },
    { label: 'non-decodable MP4', kind: 'video', response: () =>
      new Response(new Uint8Array(Buffer.from('00000018667479706d70343200000000', 'hex')), { headers: { 'content-type': 'video/mp4' } }) },
    { label: 'wrong media content', kind: 'video', response: () =>
      new Response(new Uint8Array(validImage), { headers: { 'content-type': 'video/mp4' } }) },
    { label: 'oversized image body', kind: 'image', response: () =>
      new Response(new Uint8Array(validImage), { headers: { 'content-type': 'image/png', 'content-length': '70000000' } }) }
  ] as const

  for (const { label, kind, response } of cases) {
    it('does not verify ' + label + ' and preserves the original task without re-submitting', async () => {
      await host.saveConnection(connection('vidu-cli'))
      const model = host.saveModel(definition('vidu-cli', kind === 'image' ? 'vidu-image-3.2_image_2_6_fast' : '3.2'))
      const operation = kind === 'image' ? 'image.generate' : 'video.generate'
      const taskId = 'vidu-' + kind
      state.artifactResponse = async () => {
        const pending = await host.getValidation('vidu-cli', model.id, operation)
        expect(pending).toMatchObject({ status: 'validating', message: expect.stringContaining(taskId) })
        return response()
      }

      const result = await runProviderNetworkOperation('model.validate', {
        connectionId: 'vidu-cli', modelDefinitionId: model.id, operation,
        confirmCost: true, confirmNetwork: true
      })
      expect(result).toMatchObject({ status: 'failed', message: expect.stringContaining('原任务 ' + taskId) })
      expect(await host.getValidation('vidu-cli', model.id, operation)).toMatchObject({
        status: 'failed', message: expect.stringContaining(taskId)
      })
      expect(JSON.stringify(result)).not.toMatch(/fixture-private-signature|maintenance-body-must-not-leak/)
      expect(await listVerifiedProviders()).toEqual([])
      expect(state.commands).toHaveLength(1)
      expect(fetch).toHaveBeenCalledTimes(1)
    })
  }

  it('rejects a valid downloaded MP4 when the real FFprobe binary is unavailable, keeping the original task', async () => {
    const missingProbe = mkdtempSync(join(tmpdir(), 'fc-missing-probe-'))
    vi.stubEnv('CANVAS_STUDIO_FFPROBE_PATH', join(missingProbe, 'missing-ffprobe' + (process.platform === 'win32' ? '.exe' : '')))
    try {
      await host.saveConnection(connection('vidu-cli'))
      const model = host.saveModel(definition('vidu-cli', '3.2'))
      state.artifactResponse = async () => {
        expect(await host.getValidation('vidu-cli', model.id, 'video.generate')).toMatchObject({
          status: 'validating', message: expect.stringContaining('vidu-video')
        })
        return new Response(new Uint8Array(validVideo), { headers: { 'content-type': 'video/mp4' } })
      }
      const result = await runProviderNetworkOperation('model.validate', {
        connectionId: 'vidu-cli', modelDefinitionId: model.id, operation: 'video.generate',
        confirmCost: true, confirmNetwork: true
      })
      expect(result).toMatchObject({ status: 'failed', message: expect.stringContaining('原任务 vidu-video') })
      expect(await host.getValidation('vidu-cli', model.id, 'video.generate')).toMatchObject({
        status: 'failed', message: expect.stringContaining('vidu-video')
      })
      expect(JSON.stringify(result)).not.toMatch(/fixture-private-signature|fc-missing-probe-/)
      expect(await listVerifiedProviders()).toEqual([])
      expect(state.commands).toHaveLength(1)
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllEnvs()
      rmSync(missingProbe, { recursive: true, force: true })
    }
  })

  it('rejects an unsafe result address without performing a download or a second submission', async () => {
    const target = connection('vidu-cli')
    await host.saveConnection(target)
    const model = host.saveModel(definition('vidu-cli', '3.2'))
    state.unsafeArtifactUrl = true
    await expect(ipc(IPC.models.validate, {
      connectionId: target.id, modelDefinitionId: model.id, operation: 'video.generate', allowCost: true
    })).resolves.toMatchObject({ ok: true, data: { status: 'failed', message: expect.stringContaining('vidu-video') } })
    expect(fetch).not.toHaveBeenCalled()
    expect(state.commands).toHaveLength(1)
  })
})

describe('migrated Vidu connection credentials', () => {
  const operation = 'video.generate'
  const providerInput = (id: string, apiKey: string) => ({
    id, apiKey, name: id, specId: 'vidu' as const, baseURL: VIDU_BASE_URL,
    models: [{ id: '3.2', modality: 'video' as const }]
  })

  it('keeps the catalog Token, new proof and bound account across SQLite reopen', async () => {
    const legacy = providerInput('old-vidu', 'legacy-only-token')
    const id = 'legacy-' + legacy.id
    await saveProvider(legacy)
    const [model] = host.listModels(id)
    const runtime = createDesktopModelRuntime(host)
    expect((await runtime.validateModel(id, model.id, operation)).status).toBe('verified')
    host.saveBinding({ connectionId: id, modelDefinitionId: model.id, operation, featureKey: 'fixture' })

    const endpoint = 'https://service.vidu.com'
    const apiKey = 'new-catalog-only-token'
    await expect(ipc(IPC.models.saveConnection, { ...connection('vidu-cli', id), baseUrl: endpoint, apiKey }))
      .resolves.toMatchObject({ ok: true })
    expect(await host.getValidation(id, model.id, operation)).toBeNull()
    expect(await host.getBinding('fixture')).toBeNull()
    expect((await runtime.validateModel(id, model.id, operation)).status).toBe('verified')
    host.saveBinding({ connectionId: id, modelDefinitionId: model.id, operation, featureKey: 'fixture' })
    const proof = await host.getValidation(id, model.id, operation)

    const lastDb = state.db
    state.db = new Database(lastDb.serialize())
    lastDb.close()
    const restarted = new SqliteModelHost(state.db)
    await bootstrapLegacyProvidersToCatalog(restarted)
    // Neither another row's explicit Token save nor a rename in the old
    // compatibility screen should revive this row's retired credentials.
    await saveProvider(providerInput('different-vidu', 'unrelated-token'))
    await saveProvider({ ...legacy, name: 'old label edited', apiKey: undefined })

    expect(await getProvider(id)).toMatchObject({ id, baseURL: endpoint, apiKey })
    expect((await getProvider(legacy.id))?.apiKey).toBe(legacy.apiKey)
    expect((await listVerifiedProviders()).find((p) => p.id === id)?.legacyProviderId).toBeUndefined()
    expect(await restarted.getValidation(id, model.id, operation)).toEqual(proof)
    expect(await restarted.getBinding('fixture')).toMatchObject({ target: { connectionId: id } })
    expect(state.commands).toHaveLength(2)
  })

  it('updates only the same migrated Vidu connection on an explicit old-settings Token save', async () => {
    const legacy = providerInput('old-vidu', 'legacy-only-token')
    const peer = providerInput('other-vidu', 'unrelated-token')
    for (const input of [legacy, peer]) await saveProvider(input)
    const id = 'legacy-' + legacy.id
    const peerId = 'legacy-' + peer.id
    const [model] = host.listModels(id)
    const [peerModel] = host.listModels(peerId)
    const apiKey = 'catalog-replacement-token'
    await host.saveConnection({ ...connection('vidu-cli', id), apiKey })
    const runtime = createDesktopModelRuntime(host)
    for (const current of [model, peerModel]) {
      expect((await runtime.validateModel(current.connectionId, current.id, operation)).status).toBe('verified')
      host.saveBinding({ connectionId: current.connectionId, modelDefinitionId: current.id, operation, featureKey: current.id })
    }
    const peerProof = await host.getValidation(peerId, peerModel.id, operation)
    // A different endpoint requires rebinding even if the user enters the
    // same literal Token as the directory had on the previous origin.
    const baseURL = 'https://service.vidu.com'
    await saveProvider({ ...legacy, apiKey, baseURL })
    expect(await getCliProviderForProbe(id)).toMatchObject({ apiKey, baseURL })
    expect(await getProvider(id)).toBeNull()
    expect(await host.getValidation(id, model.id, operation)).toBeNull()
    expect(await host.getBinding(model.id)).toBeNull()
    expect(await getProvider(peerId)).toMatchObject({ apiKey: peer.apiKey, baseURL: peer.baseURL })
    expect(await host.getValidation(peerId, peerModel.id, operation)).toEqual(peerProof)
    expect(await host.getBinding(peerModel.id)).toMatchObject({ target: { connectionId: peerId } })
    expect(state.commands).toHaveLength(2)
    // The unchanged user-visible key resolves only after a new proof for that
    // explicit account + endpoint.
    expect((await runtime.validateModel(id, model.id, operation)).status).toBe('verified')
    expect((await getProvider(id))?.legacyProviderId).toBe(legacy.id)
  })
})

it('publishes all wire modes with only the two user-facing groups and mode-bound limits', () => {
  const controls = (protocol: CliMediaProtocol, id: string) => definition(protocol, id).capabilities[0].controls
  const q4 = controls('vidu-cli', '3.4')
  expect(q4).toMatchObject({
    modes: ['first-frame', 'reference'], nodeModes: ['reference', 'first-last-frame'],
    zeroReferenceText: false, supportsSingleFirstFrame: true, framePolicy: 'only-first',
    perMode: { 'first-frame': { defaultDuration: 3, frameRatioDerived: true }, reference: { defaultDuration: 1 } }
  })
  expect(controls('dreamina-cli', 'seedance2.5')).toMatchObject({
    modes: ['text', 'first-frame', 'first-last-frame', 'reference'],
    nodeModes: ['reference', 'first-last-frame'], zeroReferenceText: true, framePolicy: 'optional',
    agentFlowPinnedMaxBytes: 20 * 1024 * 1024
  })
  expect(controls('dreamina-cli', 'seedance1.0fast')).toMatchObject({
    modes: ['first-frame'], nodeModes: ['first-last-frame'], framePolicy: 'only-first'
  })
  expect(controls('vidu-cli', 'happywan')).toMatchObject({ nodeModes: ['reference'], framePolicy: 'unsupported' })
})
it('retains paid proof and the feature binding when enriching a pre-profile Vidu 3.2 video', async () => {
  await host.saveConnection(connection('vidu-cli'))
  const old = host.saveModel(definition('vidu-cli', '3.2'))
  const operation = 'video.generate'
  const runtime = createDesktopModelRuntime(host)
  await runtime.validateModel('vidu-cli', old.id, operation)
  const binding = { connectionId: 'vidu-cli', modelDefinitionId: old.id, operation, featureKey: 'fixture' } as const
  host.saveBinding(binding)
  state.db.prepare('UPDATE model_definitions SET capabilities_json=? WHERE id=?').run(
    JSON.stringify([{ operation, controls: {}, streaming: false, asynchronous: true, acceptedAssetKinds: [], producedAssetKinds: [] }]),
    old.id
  )
  host.saveModel({ ...old, name: 'new display name' })
  expect((await host.getValidation('vidu-cli', old.id, operation))?.status).toBe('verified')
  expect((await host.getBinding('fixture'))?.modelDefinitionId).toBe(old.id)
  expect(state.commands).toHaveLength(1)
  await expect(ipc(IPC.models.resolveBinding, { featureKey: 'fixture', operation })).resolves.toMatchObject({
    ok: true, data: { providerId: 'vidu-cli', modelId: '3.2' }
  })
})
it('keeps partial legacy drafts editable without deleting a verified sibling', async () => {
  const input = { id: 'old', name: 'old', specId: 'dreamina' as const, baseURL: '',
    models: ['3.1', '5.0'].map((id) => ({ id, modality: 'image' as const })) }
  await saveProvider(input)
  const model = host.listModels('legacy-old').find((item) => item.modelId === '3.1')!
  await createDesktopModelRuntime(host).validateModel('legacy-old', model.id, 'image.generate')
  const draft = (await listProviders()).find((item) => item.id === 'old')!
  expect(draft.models).toHaveLength(2)
  await saveProvider({ ...input, models: draft.models })
  expect((await getProvider('legacy-old'))?.models[0].id).toBe('3.1')
})
