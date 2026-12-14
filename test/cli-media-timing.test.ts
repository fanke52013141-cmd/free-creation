import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCanvas, GifEncoder } from '@napi-rs/canvas'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cliMediaCatalog } from '@shared/cli-media-catalog'
import type { ImageEditInput, ImageGenerateInput, VideoSubmitInput } from '@shared/contracts'
import type { NodeExecutionContext } from '@shared/engine/executor-types'
import { imageGenExecutor } from '@shared/engine/executors/imageGen'
import { imageEditExecutor } from '@shared/engine/executors/imageEdit'
import type { GenerationRoute } from '@shared/generation-timing'
import type { MediaAsset, ProviderConfig, ProviderSummary } from '@shared/types'
import { generateImageToAsset } from '../src/main/gateway/image'
import { recordVerifiedVideoTiming } from '../src/main/gateway/generation-timing'
import { getVideoTask, submitVideoTask } from '../src/main/gateway/video'
import { materializeVideoAsset, recoverVideoAsset } from '../src/main/gateway/video-materialization'
import {
  generateImageWithVidu,
  pollVideoWithVidu,
  submitVideoWithVidu
} from '../src/main/gateway/vidu-cli'
import {
  generateImageWithDreamina,
  pollVideoWithDreamina,
  submitVideoWithDreamina
} from '../src/main/gateway/dreamina-cli'
import { resolveFfprobeBinary } from '../src/main/media/ffmpeg-runner'
import { transformImageEdit } from '../src/main/media/image-edit'
import { closeDb, getDb } from '../src/main/store/db'
import { saveBufferAsset } from '../src/main/store/media.repo'
import {
  getImageGenerationTimings,
  getGenerationTimings,
  recordGenerationTiming,
  recordImageGenerationTiming
} from '../src/main/store/workspace-state.repo'
import { dispatchedGenerationEstimate } from '../src/renderer/src/canvas/generation-time-estimate'
import { imageRoute } from '../src/renderer/src/engine/generation-observer'
import { createExecutionGateway } from '../src/renderer/src/engine/rendererGateway'

// Only IPC transport, account lookup and the outside supplier are replaced. Use the real
// executor, raster verification, task journal, project files, and on-disk SQLite settings.
const accounts = vi.hoisted(() => new Map<string, ProviderConfig>())
vi.mock('../src/renderer/src/canvas/flow-asset-actions', () => ({ ensureCanvasSaved: vi.fn() }))
vi.mock('../src/main/gateway/providers.repo', () => ({
  getProvider: (id: string) => accounts.get(id)
}))
vi.mock('../src/main/gateway/vidu-cli', () => ({
  generateImageWithVidu: vi.fn(),
  submitVideoWithVidu: vi.fn(),
  pollVideoWithVidu: vi.fn()
}))
vi.mock('../src/main/gateway/dreamina-cli', () => ({
  generateImageWithDreamina: vi.fn(),
  submitVideoWithDreamina: vi.fn(),
  pollVideoWithDreamina: vi.fn()
}))

const providers: ProviderSummary[] = (['vidu', 'dreamina'] as const).map((specId) => ({
  id: specId + '-conn',
  name: specId,
  specId,
  baseURL: specId === 'vidu' ? 'https://service.vidu.cn' : 'https://jimeng.jianying.com',
  createdAt: 1,
  hasApiKey: specId === 'vidu',
  models: cliMediaCatalog(specId === 'vidu' ? 'vidu-cli' : 'dreamina-cli')
}))
const vidu = 'vidu-image-3.2_image_2_6_fast'
const png = createCanvas(32, 32).toBuffer('image/png')
const pngURL = 'data:image/png;base64,' + png.toString('base64')
const movie = 'test/fixtures/agent-video.mp4'
const hasProbe =
  spawnSync(resolveFfprobeBinary(), ['-version'], { windowsHide: true, timeout: 5000 }).status === 0
const workspace = {
  recordImageGenerationTiming: vi.fn(recordImageGenerationTiming),
  recordGenerationTiming: vi.fn(recordGenerationTiming),
  getImageGenerationTimings: async () => ({ ok: true, data: getImageGenerationTimings() }),
  getGenerationTimings: async () => ({ ok: true, data: getGenerationTimings() })
}
const emitted: GenerationRoute[] = []
const gateway = createExecutionGateway(undefined, 'p', undefined, {
  providers,
  active: () => true,
  start: (route) => emitted.push(route)
})
let directory: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'fc-cli-eta-'))
  vi.stubEnv('CANVAS_DATA_DIR', directory)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(1800000000000)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('unexpected network')
    })
  )
  vi.stubGlobal('window', {
    api: {
      workspace,
      gateway: {
        imageGenerate: async (input: ImageGenerateInput) => ({
          ok: true,
          data: await generateImageToAsset(input)
        }),
        imageEdit: async (input: ImageEditInput) => ({
          ok: true,
          data: await transformImageEdit(input)
        }),
        videoSubmit: async (input: VideoSubmitInput) => ({
          ok: true,
          data: await submitVideoTask(() => {}, input)
        })
      }
    }
  })
  for (const provider of providers)
    accounts.set(provider.id, {
      ...provider,
      apiKey: 'private-key',
      ...(provider.specId === 'dreamina' ? { dreaminaAccountFingerprint: 'private-account' } : {})
    })
})
afterEach(() => {
  closeDb()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  for (const adapter of [
    submitVideoWithDreamina,
    submitVideoWithVidu,
    pollVideoWithDreamina,
    pollVideoWithVidu
  ])
    vi.mocked(adapter).mockReset()
  accounts.clear()
  emitted.length = 0
  rmSync(directory, { recursive: true, force: true })
})

function context(
  modelKey: string,
  config: Record<string, unknown>,
  source?: MediaAsset
): NodeExecutionContext {
  const type = source ? 'image-edit' : 'image-gen'
  return {
    node: { id: 'node', type },
    projectId: 'p',
    runId: 'run',
    providers,
    gateway,
    signal: { cancelled: false },
    updateResult: vi.fn(),
    shape: {
      props: {
        text: 'private-input',
        config: JSON.stringify({ modelKey, instruction: '修图', ...config })
      },
      meta: {}
    },
    inputs: source
      ? new Map([['in-image', [{ value: { kind: 'image', mediaId: source.id } }]]])
      : new Map()
  } as unknown as NodeExecutionContext
}

function animation(side: number, frames: number): string {
  const encoder = new GifEncoder(side, side)
  const pixels = new Uint8Array(side * side * 4).fill(255)
  for (let frame = 0; frame < frames; frame++) {
    pixels[0] = frame * 14
    encoder.addFrame(pixels, side, side, { delay: 100 })
  }
  return 'data:image/gif;base64,' + encoder.finish().toString('base64')
}

describe('CLI model dispatch and measured generation timing', () => {
  it('uses the exact image defaults for all 17 catalog models, not their display name or aspect ratio', () => {
    const profiles = providers.flatMap((provider) =>
      provider.models
        .filter((m) => m.modality === 'image')
        .map((m) => {
          const route = imageRoute(
            { providerId: provider.id, modelId: m.id, projectId: 'p', prompt: 'test', size: '1:1' },
            providers
          )
          const expected =
            provider.specId === 'vidu' || ['3.0', '3.1'].includes(m.id)
              ? '1k'
              : m.id === '5.0Pro'
                ? '1.5k'
                : '2k'
          expect(route).toMatchObject({
            providerKey: provider.id,
            modelKey: provider.id + '::' + m.id,
            features: { resolution: expected }
          })
          return route.modelKey
        })
    )
    expect(new Set(profiles).size).toBe(17)
  })

  it('keeps PNG, both verified GIF presets, editing and Dreamina in distinct, reusable SQLite buckets', async () => {
    const animated = [animation(896, 9), animation(640, 16)]
    vi.mocked(generateImageWithVidu).mockImplementation(
      async (_provider, input, _sig, accepted, _original, beforeSend) => {
        expect(input.resolution).toBe('1k')
        await beforeSend?.()
        await accepted?.('original')
        const edit = input.referencePaths.length > 0
        const gif = input.outputFormat === 'gif'
        const small = input.gifPreset === '640x640_16'
        vi.setSystemTime(Date.now() + (edit ? 7000 : gif ? (small ? 4000 : 9000) : 2000))
        return gif ? animated[Number(small)] : pngURL
      }
    )
    vi.mocked(generateImageWithDreamina).mockImplementation(
      async (input, _sig, accepted, _original, beforeSend, _rejected, account) => {
        expect(account).toBe('private-account')
        expect(input.resolution).toBe('1.5k')
        await beforeSend?.()
        await accepted?.('other')
        vi.setSystemTime(Date.now() + 3000)
        return pngURL
      }
    )
    const key = 'vidu-conn::' + vidu
    for (const settings of [
      {},
      { outputFormat: 'gif' },
      { outputFormat: 'gif', gifPreset: '640x640_16' }
    ]) {
      expect(await imageGenExecutor(context(key, settings))).toEqual({ status: 'done' })
    }
    const source = await saveBufferAsset('p', png, '.png', 'reference')
    expect(
      await imageEditExecutor(
        context(key, { outputFormat: 'gif', gifPreset: '640x640_16' }, source)
      )
    ).toEqual({ status: 'done' })
    expect(await imageGenExecutor(context('dreamina-conn::5.0Pro', {}))).toEqual({ status: 'done' })
    await vi.waitFor(() => expect(workspace.recordImageGenerationTiming).toHaveBeenCalledTimes(4))
    await vi.waitFor(() => expect(workspace.recordGenerationTiming).toHaveBeenCalledTimes(1))
    closeDb()
    expect(getImageGenerationTimings()).toHaveLength(4)
    expect(getGenerationTimings()).toMatchObject([
      { operation: 'image-edit', resolution: 'gif:640x640_16', durationMs: 7000 }
    ])
    expect(emitted.map((r) => r.features.resolution)).toEqual([
      '1k',
      'gif:896x896_9',
      'gif:640x640_16',
      'gif:640x640_16',
      '1.5k'
    ])
    const averages = await Promise.all(
      emitted.map((r) => dispatchedGenerationEstimate({}, 'new', r, Date.now()))
    )
    expect(averages).toEqual([2000, 9000, 4000, 7000, 3000])
    expect(vi.mocked(generateImageWithVidu).mock.calls[1][1].gifPreset).toBe('896x896_9')
    expect(JSON.stringify(getImageGenerationTimings())).not.toMatch(/private-|original|projects\//)
    expect(() =>
      recordImageGenerationTiming({
        ...getImageGenerationTimings()[0],
        resolution: 'gif:640x640_9'
      })
    ).toThrow()
    expect(fetch).not.toHaveBeenCalled()
  }, 20000)

  it('does not time a rejected format, a preview, or a subsequent successful original-only Dreamina download', async () => {
    const request = {
      projectId: 'p',
      providerId: 'dreamina-conn',
      modelId: '5.0Pro',
      prompt: 'fixture',
      generation: { nodeId: 'render' }
    }
    const submit = vi.fn()
    vi.mocked(generateImageWithDreamina).mockImplementation(
      async (_input, _sig, accepted, original, beforeSend) => {
        vi.setSystemTime(Date.now() + 10000)
        if (original) {
          expect(original).toBe('recover-only')
          return pngURL
        }
        await beforeSend?.()
        submit()
        await accepted?.('recover-only')
        return 'data:image/png;base64,AAAA'
      }
    )
    await expect(gateway.imageGenerate({ ...request, outputFormat: 'gif' })).rejects.toThrow()
    expect(generateImageWithDreamina).not.toHaveBeenCalled()
    await expect(gateway.imageGenerate(request)).rejects.toMatchObject({ code: 'TASK_RECOVERABLE' })
    const restored = await gateway.imageGenerate(request)
    expect(restored).toMatchObject({
      ok: true,
      data: { mime: 'image/png', generationRecovered: true }
    })
    expect(submit).toHaveBeenCalledTimes(1)
    expect(getImageGenerationTimings()).toEqual([])
    expect(workspace.recordImageGenerationTiming).not.toHaveBeenCalled()
  })

  for (const [providerId, modelId, resolution, duration] of [
    ['dreamina-conn', 'seedance2.5', '480p', 4],
    ['vidu-conn', '3.2', '1080p', 1]
  ] as const) {
    it.skipIf(providerId === 'vidu-conn' && !hasProbe)(
      'preserves the original ' + providerId + ' request but times the CLI defaults exactly once',
      async () => {
        vi.useRealTimers()
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
        const request: VideoSubmitInput = {
          projectId: 'p',
          nodeId: 'node',
          providerId,
          modelId,
          mode: 'reference',
          prompt: 'private-text',
          iteration: { loopId: 'loop', itemId: 'item', itemRunId: 'stable' }
        }
        const sent = vi.fn()
        vi.mocked(submitVideoWithDreamina).mockImplementationOnce(async (input, check, account) => {
          expect(account).toBe('private-account')
          await check?.()
          sent(input)
          return 'same-upstream-id'
        })
        vi.mocked(pollVideoWithDreamina).mockResolvedValueOnce({
          status: 'succeeded',
          downloadTo: (target) => copyFile(movie, target)
        })
        vi.mocked(submitVideoWithVidu).mockImplementationOnce(async (_p, input, check) => {
          await check?.()
          sent(input)
          return 'same-upstream-id'
        })
        vi.mocked(pollVideoWithVidu).mockResolvedValueOnce({
          status: 'succeeded',
          url: 'https://fixture.invalid/asset.mp4'
        })
        vi.mocked(fetch).mockResolvedValueOnce(
          new Response(Uint8Array.from(readFileSync(movie)), {
            headers: { 'content-type': 'video/mp4' }
          })
        )
        const reply = await gateway.videoSubmit(request)
        if (!reply.ok) throw new Error('missing task')
        const { taskId } = reply.data
        await vi.advanceTimersByTimeAsync(10010)
        await vi.waitFor(() => expect(getVideoTask(taskId)?.status).toBe('success'), {
          timeout: 5000
        })
        expect(sent).toHaveBeenCalledTimes(1)
        expect(getGenerationTimings()).toHaveLength(1)
        expect(sent.mock.calls[0][0]).toMatchObject({
          mode: 'text',
          params: { resolution, duration }
        })
        const row = getDb().prepare('SELECT input, output FROM tasks WHERE id=?').get(taskId) as {
          input: string
          output: string
        }
        expect(JSON.parse(row.input)).not.toHaveProperty('params')
        expect(JSON.parse(row.output).videoMaterialization.timing).toMatchObject({
          resolution,
          targetDurationSec: duration
        })
        expect(await gateway.videoSubmit(request)).toEqual(reply)
        expect(sent).toHaveBeenCalledTimes(1)
        expect(workspace.recordGenerationTiming).not.toHaveBeenCalled()
        closeDb()
        const recovered = await recoverVideoAsset(taskId, 'p')
        if (!recovered) throw new Error('mock movie missing')
        recordVerifiedVideoTiming(taskId, recovered)
        expect(getGenerationTimings()).toMatchObject([
          {
            modelKey: providerId + '::' + modelId,
            mode: 'text',
            resolution,
            targetDurationSec: duration
          }
        ])
        expect(JSON.stringify(getGenerationTimings())).not.toMatch(/private-|upstream|loop|fixture/)
      },
      15000
    )
  }

  it('keeps missing historical defaults unknown even if a current CLI model can supply them', async () => {
    const startedAt = Date.now()
    const input = { prompt: 'move', mode: 'text', connection: { specId: 'dreamina' } }
    getDb()
      .prepare(
        "INSERT INTO tasks (id,provider_id,model_id,node_id,project_id,kind,status,input,created_at,updated_at) VALUES ('old','dreamina-conn','seedance2.5','node','p','video','running',?,?,?)"
      )
      .run(JSON.stringify(input), startedAt, startedAt)
    vi.setSystemTime(startedAt + 12000)
    const asset = await materializeVideoAsset(
      'old',
      'p',
      (target) => copyFile(movie, target),
      () => false,
      startedAt
    )
    getDb().prepare("UPDATE tasks SET status='success' WHERE id='old'").run()
    recordVerifiedVideoTiming('old', asset)
    const rows = getGenerationTimings()
    expect(rows).toHaveLength(1)
    expect(rows[0]).not.toHaveProperty('resolution')
    expect(rows[0]).not.toHaveProperty('targetDurationSec')
  })
})
