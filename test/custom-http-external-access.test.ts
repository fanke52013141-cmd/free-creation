import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { closeDb, getDataDir, getDb } from '../src/main/store/db'
import { LocalAccessService } from '../src/main/agent-access/service'
import { SecretVault, setActiveVault, type VaultDatabase } from '../src/main/security/keystore/vault'
import { createInMemorySoftwareAdapter } from '../src/main/security/license/device/software'

const SECRET = 'sk-external-custom-http-443322'
const declaration = {
  protocol: 'custom-http@1',
  mode: 'sync',
  auth: { type: 'bearer' },
  request: {
    method: 'POST',
    path: '/v1/images/generations',
    body: { model: '{{model}}', prompt: '{{prompt}}', size: '{{size}}' }
  },
  response: { image: { path: 'data[0].url', encoding: 'auto' } }
}

let directory: string
let service: LocalAccessService
const originalDirectory = process.env.CANVAS_DATA_DIR
const key = () => `${Date.now()}:${randomUUID()}`

function call(operationId: string, input: unknown = {}, idempotencyKey?: string) {
  return service.dispatch({
    apiVersion: 1,
    operationVersion: 1,
    operationId,
    input,
    requestId: randomUUID(),
    expectedDataStoreId: service.dataStoreId,
    ...(idempotencyKey ? { idempotencyKey } : {})
  })
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'canvas-custom-http-access-'))
  process.env.CANVAS_DATA_DIR = directory
  service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(getDataDir(), 'agent-exports'),
    activeProjectId: () => null
  })
  const adapter = createInMemorySoftwareAdapter()
  await adapter.createDeviceKeys()
  setActiveVault(new SecretVault({ adapter, database: () => getDb() as unknown as VaultDatabase }))
})

afterEach(() => {
  setActiveVault(null)
  closeDb()
  if (originalDirectory === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = originalDirectory
  rmSync(directory, { recursive: true, force: true })
})

describe('custom-http external operations', () => {
  it('validates declarations and imports cURL offline without returning secrets', async () => {
    const valid = await call('model.customHttp.validateConfig', { declaration })
    expect(valid.status === 'completed').toBe(true)
    if (valid.status === 'completed') {
      expect(valid.data).toMatchObject({ valid: true, protocol: 'custom-http@1', mode: 'sync', issues: [] })
    }

    const invalid = await call('model.customHttp.validateConfig', {
      declaration: { ...declaration, websocket: true }
    })
    expect(invalid.status === 'completed').toBe(true)
    if (invalid.status === 'completed') {
      expect(invalid.data).toMatchObject({ valid: false })
      expect((invalid.data as { issues: Array<{ code: string }> }).issues[0]!.code).toBe('UNSUPPORTED_PROTOCOL_FEATURE')
    }

    const imported = await call('model.customHttp.importCurl', {
      curl: `curl -X POST https://api.vendor.test/draw -H 'Authorization: Bearer ${SECRET}' -H 'Content-Type: application/json' -d '{"prompt":"cat","model":"m1"}'`
    })
    expect(imported.status === 'completed').toBe(true)
    if (imported.status === 'completed') {
      expect(imported.data).toMatchObject({ secretDetected: true, baseUrl: 'https://api.vendor.test' })
      expect(JSON.stringify(imported.data)).not.toContain(SECRET)
    }

    const unsupported = await call('model.customHttp.importCurl', {
      curl: `curl -X POST https://api.vendor.test/draw -F 'image=@a.png'`
    })
    expect(unsupported.status === 'completed').toBe(false)
    if (unsupported.status !== 'completed') expect(unsupported.error.code).toBe('UNSUPPORTED_PROTOCOL_FEATURE')

    const malformed = await call('model.customHttp.importCurl', { curl: 'curl -X POST https://api.vendor.test/draw -d nope' })
    expect(malformed.status === 'completed').toBe(false)
    if (malformed.status !== 'completed') expect(malformed.error.code).toBe('INVALID_CURL')
  })

  it('saves a custom-http connection/model through shared catalog ops and invalidates only on mapping change', async () => {
    const bad = await call('model.connection.save', {
      id: 'conn-ext',
      name: '自定义 HTTP',
      protocol: 'custom-http',
      baseUrl: 'https://api.example.com',
      metadata: { customHttp: { ...declaration, script: 'run()' } }
    }, key())
    expect(bad.status === 'completed').toBe(false)
    if (bad.status !== 'completed') expect(bad.error.code).toBe('UNSUPPORTED_PROTOCOL_FEATURE')

    const saved = await call('model.connection.save', {
      id: 'conn-ext',
      name: '自定义 HTTP',
      protocol: 'custom-http',
      baseUrl: 'https://api.example.com',
      apiKey: SECRET,
      metadata: { customHttp: declaration }
    }, key())
    expect(saved.status === 'completed').toBe(true)
    if (saved.status === 'completed') {
      expect(saved.data).toMatchObject({ protocol: 'custom-http', invalidatedBindings: false })
      expect(JSON.stringify(saved.data)).not.toContain(SECRET)
    }

    const badModel = await call('model.definition.save', {
      id: 'def-bad',
      connectionId: 'conn-ext',
      modelId: 'paint-edit',
      name: 'paint-edit',
      capabilities: [{ operation: 'image.edit', asynchronous: false, streaming: false, acceptedAssetKinds: ['image'], producedAssetKinds: [], controls: {} }]
    }, key())
    expect(badModel.status === 'completed').toBe(false)
    if (badModel.status !== 'completed') expect(badModel.error.code).toBe('UNSUPPORTED_PROTOCOL_FEATURE')

    const model = await call('model.definition.save', {
      id: 'def-ext',
      connectionId: 'conn-ext',
      modelId: 'paint-v2',
      name: 'paint-v2',
      capabilities: [{ operation: 'image.generate', asynchronous: false, streaming: false, acceptedAssetKinds: [], producedAssetKinds: [], controls: {} }]
    }, key())
    expect(model.status === 'completed').toBe(true)

    const resaved = await call('model.connection.save', {
      id: 'conn-ext',
      name: '自定义 HTTP 改名',
      protocol: 'custom-http',
      baseUrl: 'https://api.example.com',
      metadata: { customHttp: { ...declaration, request: { ...declaration.request, path: '/v2/images/generations' } } }
    }, key())
    expect(resaved.status === 'completed').toBe(true)
    if (resaved.status === 'completed') expect(resaved.data).toMatchObject({ invalidatedBindings: true })

    // Real validation still requires both explicit confirmations and never runs implicitly.
    const unconfirmed = await call('model.validate', {
      connectionId: 'conn-ext',
      modelDefinitionId: 'def-ext',
      operation: 'image.generate'
    }, key())
    expect(unconfirmed.status === 'completed').toBe(false)
    if (unconfirmed.status !== 'completed') expect(unconfirmed.error.code).toBe('NETWORK_CONFIRM_REQUIRED')
  })
})
