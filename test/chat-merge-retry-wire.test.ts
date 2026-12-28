import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCanvas } from '@napi-rs/canvas'
import { expect, it, vi } from 'vitest'
import { startChat } from '../src/main/gateway/chat'
import { configureGenerationAdmission } from '../src/main/gateway/generation-admission'
import { DEFAULT_PROJECT_CONCURRENCY } from '../src/shared/engine/generation-concurrency'
import { closeDb, getDb } from '../src/main/store/db'
import { createProject } from '../src/main/store/projects.repo'
import { saveBufferAsset } from '../src/main/store/media.repo'
import { resolveChatCatalogId, saveProvider } from '../src/main/gateway/providers.repo'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import type { ChatStartInput, GatewayEvent } from '../src/shared/contracts'

vi.mock('electron', () => ({
  app: { getAppPath: () => process.cwd() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (key: string) => Buffer.from(key),
    decryptString: (data: Buffer) => data.toString()
  }
}))

// Intentional local-only protocol substitute. Both the original and migrated
// provider rows, capability proofs, and PNG attachment are real disk storage.
it.each([false, true])('merged legacy vision and no hidden POST retry (Pi: %s)', async pi => {
  const dataDir = mkdtempSync(join(tmpdir(), 'chat-merge-wire-'))
  const previousDataDir = process.env.CANVAS_DATA_DIR
  closeDb()
  process.env.CANVAS_DATA_DIR = dataDir
  configureGenerationAdmission(() => DEFAULT_PROJECT_CONCURRENCY)
  const requests: { path: string, auth?: string, body: Record<string, unknown> }[] = []
  let status = 200
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    requests.push({
      path: req.url ?? '',
      auth: req.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString())
    })
    if (status !== 200) {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"fixture unavailable"}}')
      return
    }
    // The migrated catalog has streaming disabled and a 128-token cap.
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'local-original', object: 'chat.completion', created: 1, model: 'test-vision',
      choices: [{ index: 0, message: { role: 'assistant', content: '看到了' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }
    }))
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('fixture failed to bind')
    const endpoint = 'http://127.0.0.1:' + address.port + '/v1'
    const providerId = 'chat-source'
    const modelId = 'test-vision'
    await saveProvider({
      id: providerId, name: providerId, specId: 'relay', baseURL: endpoint,
      apiKey: 'fixture-key-only',
      models: [{
        id: modelId, name: modelId, modality: 'text',
        chatSettings: { imageInput: true, audioInput: false, streaming: false,
          controls: { reasoningEfforts: [], maxOutputTokens: 128 } }
      }]
    })
    const target = 'legacy-' + providerId
    const host = new SqliteModelHost(getDb())
    const [definition] = host.listModels(target)
    const now = new Date().toISOString()
    await host.saveValidation({
      connectionId: target, modelDefinitionId: definition.id, operation: 'chat:image',
      status: 'verified', checkedAt: now, verifiedAt: now
    })
    const project = createProject('fixture-only')
    const png = createCanvas(24, 32).toBuffer('image/png')
    const asset = await saveBufferAsset(project.id, png, '.png', 'fixture')
    const input: ChatStartInput = {
      projectId: project.id, providerId, modelId, maxTokens: 512,
      messages: [{ role: 'user', content: '图片是什么？', images: [{
        mediaId: asset.id, mediaPath: asset.path, name: asset.name, mime: 'image/png'
      }] }],
      ...(pi ? { nodeAgent: { kind: 'chat', nodeId: 'chat-node', sessionId: 'session',
        agent: { skills: [], maxSteps: 1 } } } : {})
    }
    closeDb()
    expect(await resolveChatCatalogId(providerId, modelId)).toBe(target)
    async function run(): Promise<GatewayEvent[]> {
      const events: GatewayEvent[] = []
      startChat(event => events.push(event), input)
      await vi.waitFor(() => expect(events.some(event =>
        event.kind === 'chat-done' || event.kind === 'chat-error')).toBe(true), { timeout: 12000 })
      return events
    }

    const ok = await run()
    expect(ok.at(-1)?.kind).toBe('chat-done')
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ path: '/v1/chat/completions', auth: 'Bearer fixture-key-only',
      body: { model: modelId, max_tokens: 128 } })
    expect(requests[0].body.stream).not.toBe(true)
    expect(JSON.stringify(requests[0].body)).toContain('data:image/png;base64,' + png.toString('base64'))

    for (const code of [429, 503]) {
      status = code
      const before = requests.length
      const failed = await run()
      expect(failed.at(-1)?.kind).toBe('chat-error')
      expect(failed.some(e => e.kind === 'chat-done')).toBe(false)
      expect(failed.filter(e => e.kind === 'chat-error').some(e =>
        e.kind === 'chat-error' && e.dispatchEvidence === 'local-not-sent')).toBe(false)
      expect(requests).toHaveLength(before + 1)
    }
    status = 200
    getDb().prepare('UPDATE model_connections SET headers_json = ? WHERE id = ?').run(
      '{"x-other-deployment":"1"}', target
    )
    expect(await resolveChatCatalogId(providerId, modelId)).toBe(providerId)
    expect((await run()).at(-1)?.kind).toBe('chat-error')
    expect(requests).toHaveLength(3)
    expect(getDb().pragma('integrity_check', { simple: true })).toBe('ok')
  } finally {
    configureGenerationAdmission(() => DEFAULT_PROJECT_CONCURRENCY)
    closeDb()
    if (previousDataDir === undefined) delete process.env.CANVAS_DATA_DIR
    else process.env.CANVAS_DATA_DIR = previousDataDir
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(dataDir, { recursive: true, force: true })
  }
}, 30000)
