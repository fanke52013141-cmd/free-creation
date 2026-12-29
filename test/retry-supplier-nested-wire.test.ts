// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { randomUUID, webcrypto } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCanvas } from '@napi-rs/canvas'
import { runNodeManually } from '@renderer/engine/executor'
import { generateImageToAsset } from '../src/main/gateway/image'
import { closeDb, getDb } from '../src/main/store/db'
import { createProject } from '../src/main/store/projects.repo'
import { listMedia } from '../src/main/store/media.repo'
import { registerAllNodeTypes } from './helpers/registerNodes'
import {
  buildFlowEditor,
  installWindowApi,
  modelCatalogApi,
  stubProviders,
  resetEnginePhase,
  bindSaveCoordinator
} from './helpers/flowHarness'
import type { NodeCardShape } from '@renderer/canvas/NodeCardShape'
import type { ImageGenerateInput } from '@shared/contracts'
const local = vi.hoisted(() => ({ url: '' }))
vi.mock('../src/main/gateway/providers.repo', () => ({
  getProvider: async (id: string) => {
    if (id !== 'nested-image-local') throw Error('unexpected provider')
    return {
      id,
      specId: 'toapis',
      name: 'synthetic receiver',
      baseURL: local.url,
      apiKey: 'fixture-only',
      models: []
    }
  }
}))
vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))
beforeAll(() => {
  registerAllNodeTypes()
  bindSaveCoordinator()
})

// Real loop scheduler, image executor, HTTP adapter, disk SQLite journal and media repository.
// Only IPC transport, catalog selection and the upstream service are replaced. These cases
// are for a queryable async image provider, NOT proof that streaming chat supports polling.
it.each(['matching', 'wrong-receipt', 'wrong-connection', 'no-ack'] as const)(
  'actual nested image supplier: one submit, disk reopen and original-only recovery (%s)',
  async (scenario) => {
    const dir = mkdtempSync(join(tmpdir(), 'v2-r07-image-wire-'))
    const old = process.env.CANVAS_DATA_DIR
    const wire: string[] = [],
      starts: ImageGenerateInput[] = []
    let supplierId = ''
    const png = createCanvas(8, 8).toBuffer('image/png')
    let ready = false
    closeDb()
    process.env.CANVAS_DATA_DIR = dir
    vi.stubGlobal('crypto', webcrypto)
    resetEnginePhase()
    const server = createServer((req, res) => {
      wire.push(req.method + ' ' + req.url)
      req.resume()
      res.setHeader('Content-Type', 'application/json')
      if (req.method === 'POST' && req.url === '/v1/images/generations') {
        supplierId = 'vendor-' + randomUUID()
        if (scenario === 'no-ack') {
          req.socket.destroy()
          return
        }
        res.end(JSON.stringify({ task_id: supplierId, status: 'queued' }))
        return
      }
      if (req.method === 'GET' && req.url === '/v1/images/generations/' + supplierId) {
        if (!ready) {
          res.statusCode = 503
          res.end('{"error":"not available"}')
          return
        }
        res.end(
          JSON.stringify({
            task_id: scenario === 'wrong-receipt' ? 'other-vendor-order' : supplierId,
            status: 'completed',
            data: [{ url: 'data:image/png;base64,' + png.toString('base64') }]
          })
        )
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
    let unset: undefined | (() => void)
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      const a = server.address()
      if (!a || typeof a === 'string') throw Error('no loopback')
      local.url = 'http://127.0.0.1:' + a.port + '/v1'
      const pid = createProject('isolated nested retrieval').id
      const binding = {
        providerId: 'nested-image-local',
        modelId: 'gpt-image-2-vip',
        modelKey: 'nested-image-local::gpt-image-2-vip'
      }
      const providers = stubProviders().map((v) =>
        v.id === 'stub-image'
          ? {
              ...v,
              id: binding.providerId,
              specId: 'toapis' as const,
              models: v.models.map((m) => ({ ...m, id: binding.modelId }))
            }
          : v
      )
      unset = installWindowApi({
        ...modelCatalogApi({ 'image.generate': binding }),
        gateway: {
          imageGenerate: async (input: ImageGenerateInput) => {
            starts.push(structuredClone(input))
            try {
              return { ok: true, data: await generateImageToAsset(input) }
            } catch (e) {
              const x = e as Error & { code: string }
              return { ok: false, error: { code: x.code, message: x.message } }
            }
          }
        }
      })
      const build = (resume = false, meta: NodeCardShape['meta'] = {}) =>
        buildFlowEditor(
          [
            {
              id: 'list',
              nodeType: 'structured',
              text: '[{"id":"alpha","scene":"one"}]',
              config: { schema: { id: 'list.items', version: 1 } }
            },
            {
              id: 'loop',
              nodeType: 'iterate',
              config: { runMode: resume ? 'resume' : 'all', onFailure: 'retry', maxRetries: 1 },
              meta
            },
            {
              id: 'prompt',
              nodeType: 'structured',
              text: '{"prompt":"{{input[0].scene}}"}',
              config: { schema: { id: 'prompt.bundle', version: 1 } }
            },
            { id: 'pic', nodeType: 'image-gen', text: 'An empty studio.' }
          ],
          [
            { from: 'list', fromPort: 'out-json', to: 'loop', toPort: 'in-list' },
            { from: 'loop', fromPort: 'out-item', to: 'prompt', toPort: 'in-context' },
            { from: 'prompt', fromPort: 'out-json', to: 'pic', toPort: 'in-prompt' }
          ]
        )
      const initial = build()
      const run = (h: ReturnType<typeof build>) =>
        runNodeManually(
          h.editor,
          pid,
          providers,
          h.node('loop')!.id,
          undefined,
          undefined,
          undefined,
          { confirmPaidRerun: true }
        )
      const first = await run(initial)
      expect(
        first.status,
        JSON.stringify({ first, wire, starts, meta: initial.node('loop')!.meta.nodeResult })
      ).toBe('failed')
      const get = 'GET /v1/images/generations/' + supplierId,
        post = 'POST /v1/images/generations'
      expect(
        wire,
        JSON.stringify({ first, starts, meta: initial.node('loop')!.meta.nodeResult })
      ).toEqual(scenario === 'no-ack' ? [post] : [post, get])
      const row = getDb()
        .prepare("SELECT id,status,input FROM tasks WHERE project_id=? AND kind='image.generate'")
        .get(pid) as { id: string; status: string; input: string }
      expect(row.status).toBe(scenario === 'no-ack' ? 'submitted' : 'running')
      expect(row.id).not.toBe(supplierId)
      expect(JSON.parse(row.input).receipt?.taskId).toBe(
        scenario === 'no-ack' ? undefined : supplierId
      )
      expect(listMedia(pid)).toHaveLength(0)
      const path = join(dir, 'original-loop-checkpoint.json')
      writeFileSync(path, JSON.stringify(initial.node('loop')!.meta))
      closeDb()
      resetEnginePhase()
      ready = true
      if (scenario === 'wrong-connection') local.url += '/changed'
      const again = build(true, JSON.parse(readFileSync(path, 'utf8')))
      const resumed = await run(again)
      expect(
        resumed.status,
        JSON.stringify({ resumed, wire, starts, meta: again.node('loop')!.meta.nodeResult })
      ).toBe(scenario === 'matching' ? 'done' : 'failed')
      expect(wire).toEqual(
        scenario === 'no-ack'
          ? [post]
          : scenario === 'wrong-connection'
            ? [post, get]
            : [post, get, get]
      )
      expect(starts.length).toBe(scenario === 'no-ack' ? 1 : 2)
      if (starts.length === 2) {
        expect(starts[1].generation).toMatchObject({
          recoveryOnly: true,
          nodeId: starts[0].generation!.nodeId,
          iteration: { itemId: starts[0].generation!.iteration!.itemId }
        })
        expect(starts[1].prompt).toBe(starts[0].prompt)
      }
      const assets = listMedia(pid)
      expect(assets).toHaveLength(scenario === 'matching' ? 1 : 0)
      if (assets.length) expect(readFileSync(join(dir, assets[0].path))).toEqual(png)
      closeDb()
      expect(listMedia(pid).map((x) => x.id)).toEqual(assets.map((x) => x.id))
      expect(getDb().pragma('integrity_check', { simple: true })).toBe('ok')
      if (process.env.FC_QA_RECEIPT_TRACE === '1')
        console.info(
          'R07_E1_RECEIPT',
          JSON.stringify({
            which: 'image-loop',
            scenario,
            wire,
            supplierOrder: supplierId,
            sqliteJournal: row.id,
            initialRow: row.status,
            posts: wire.filter((w) => w.startsWith('POST ')).length,
            durableDeliveries: assets.length
          })
        )
    } finally {
      unset?.()
      vi.unstubAllGlobals()
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
      closeDb()
      if (old === undefined) delete process.env.CANVAS_DATA_DIR
      else process.env.CANVAS_DATA_DIR = old
      rmSync(dir, { recursive: true, force: true })
    }
  },
  30000
)
