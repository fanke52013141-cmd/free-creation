// @vitest-environment jsdom
// Same native scenario and availability fault scheduler, through real on-disk
// SQLite and renderer command bridge. Synthetic image IPC/OS secret storage;
// the Windows test independently exercises real desktop transport.
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { ProviderSummary } from '../src/shared/types'
import { mount, projectId } from './helpers/agent-flow-minimum-input-fixture'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { roundGraph } from './harness/agent-flow/v2-extra-scenarios'
import { createRoundBindingFixture, readRoundCommands } from './harness/agent-flow/v2-round-binding'
const fixture = vi.hoisted(() => ({ root: '' }))
vi.mock('../src/main/store/db', async (original) => ({
  ...(await original<typeof import('../src/main/store/db')>()),
  getDataDir: () => fixture.root
}))
vi.mock('../src/main/gateway/keycrypto', async (original) => ({
  ...(await original<typeof import('../src/main/gateway/keycrypto')>()),
  encryptSecret: () => 'enc:isolated-local-test-only'
}))
const require = createRequire(import.meta.url)
const { extraFixture } = require('../scripts/foundation-v2/e6-native-extra-fixture.cjs')
const provider = {
  id: 'e6-local-image-fixture',
  name: 'local fixture',
  specId: 'custom',
  baseURL: 'http://127.0.0.1:1/v1',
  models: [
    { id: 'gpt-image-1', name: 'fixture image', modality: 'image', operations: ['image.generate'] }
  ]
} as unknown as ProviderSummary
it.each([false, true])(
  'E6 availability fault uses a verified first-round durable command, reverse=%s',
  async (reverse) => {
    const key = 'v2-round-skip' + (reverse ? '-reverse' : '') + '-gui',
      id = (part: string) => 'shape:' + key + '-' + part
    const f = await mount(roundGraph(key, reverse).graph, { providers: [provider] })
    fixture.root = f.directory
    const host = new SqliteModelHost(f.db)
    const binding = await createRoundBindingFixture(host, f.db, projectId, f.url)
    const service = extraFixture(f.directory)
    const source = f.card(id('a'))
    source.props.config = JSON.stringify({ operation: 'pass', valueType: 'string', fallback: key })
    const image = f.card(id('image'))
    image.props.text = key
    const path = 'projects/' + projectId + '/media/e6-output.png'
    let generated = 0
    Object.assign(window.api, {
      models: {
        resolveBinding: async () => {
          const real = await host.getBinding('image.generate')
          return real?.enabled
            ? {
                ok: true,
                data: {
                  providerId: real.target.connectionId,
                  modelId: real.target.modelId,
                  modelKey: real.target.connectionId + '::' + real.target.modelId
                }
              }
            : { ok: false, error: { code: 'NO_BINDING', message: 'fixture setting unavailable' } }
        }
      },
      gateway: {
        imageGenerate: async (input: { prompt: string; modelId: string; size: string }) => {
          expect(++generated).toBe(1)
          const response = service.image(
            { url: '/v1/images/generations', method: 'POST' },
            { prompt: input.prompt, model: input.modelId, size: input.size }
          )
          const png = Buffer.from(response.data[0].b64_json, 'base64')
          mkdirSync(dirname(join(f.directory, path)), { recursive: true })
          writeFileSync(join(f.directory, path), png, { flag: 'wx' })
          f.db
            .prepare(
              'INSERT INTO media(id,kind,mime,path,size_bytes,created_at) VALUES (?,?,?,?,?,0)'
            )
            .run('e6-image', 'image', 'image/png', path, png.length)
          return {
            ok: true,
            data: { id: 'e6-image', path, mime: 'image/png', name: 'synthetic image' }
          }
        }
      }
    })
    binding.arm(id('image'), reverse)
    try {
      const done = await f.start()
      const commands = readRoundCommands(f.db, projectId, id('image'))
      expect(binding.finish()).toBe(commands[0].command_id)
      expect(done.task.state).toBe('completed')
      expect(commands.map((c) => c.state)).toEqual(
        reverse ? ['committed', 'skipped'] : ['skipped', 'committed']
      )
      const saved = f.coordinator.store.latest(projectId, f.root)!
      const imageChildren = saved.children.filter((c) => c.nodeId === id('image'))
      expect(imageChildren.map((c) => [c.round, c.state])).toEqual(
        reverse
          ? [
              [1, 'completed'],
              [2, 'skipped']
            ]
          : [
              [1, 'skipped'],
              [2, 'completed']
            ]
      )
      const refs = JSON.parse(commands[reverse ? 0 : 1].receipt_json).outputRefs
      expect(JSON.parse(commands[reverse ? 1 : 0].receipt_json)).toMatchObject({
        code: 'FLOW_EXECUTION_SKIPPED',
        outputRefs: []
      })
      expect(f.assets.read(projectId, refs[0].versionId).value).toMatchObject({
        kind: 'image',
        contentSha256: createHash('sha256')
          .update(readFileSync(join(f.directory, path)))
          .digest('hex')
      })
      expect(done.refs).toEqual(
        reverse ? saved.children.find((c) => c.nodeId === id('active'))!.outputs : refs
      )
      expect(generated).toBe(1)
    } finally {
      binding.cleanup()
    }
  },
  20000
)
