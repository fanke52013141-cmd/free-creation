import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb } from '../src/main/store/db'
import {
  getGenerationTimings,
  getImageGenerationTimings,
  recordGenerationTiming,
  recordImageGenerationTiming
} from '../src/main/store/workspace-state.repo'
import {
  recordChatImageTiming,
  recordVerifiedVideoTiming
} from '../src/main/gateway/generation-timing'
import { getVideoTask, submitVideoTask } from '../src/main/gateway/video'
import { materializeVideoAsset, recoverVideoAsset } from '../src/main/gateway/video-materialization'
import { createExecutionGateway } from '../src/renderer/src/engine/rendererGateway'
import { observeGeneration } from '../src/renderer/src/engine/generation-observer'
import { generationRoute, type GenerationRoute } from '@shared/generation-timing'
import type { MediaAsset } from '@shared/types'
import type {
  ImageEditInput,
  SpeechGenerateInput,
  TtsGenerateInput,
  VoiceDesignInput
} from '@shared/contracts'
import {
  estimateGenerationDuration,
  frozenGenerationEstimate,
  dispatchedGenerationEstimate,
  timingHistoryAt
} from '../src/renderer/src/canvas/generation-time-estimate'
import {
  estimateImageGenerationDuration,
  imageGenerationProgressPercent
} from '../src/renderer/src/canvas/image-generation-progress'
import { nodeExecutionProgressPercent } from '../src/renderer/src/canvas/node-execution-progress'

vi.mock('../src/renderer/src/canvas/flow-asset-actions', () => ({ ensureCanvasSaved: vi.fn() }))

vi.mock('../src/main/gateway/providers.repo', () => ({
  getProvider: (id: string) => ({
    id,
    name: 'timing',
    specId: 'seedance',
    apiKey: 'offline',
    models: [],
    createdAt: 0,
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3'
  })
}))

const now = 1_800_000_000_000
let directory: string
const workspace = {
  recordImageGenerationTiming: vi.fn(recordImageGenerationTiming),
  recordGenerationTiming: vi.fn(recordGenerationTiming)
}
function media(id: string, kind: 'audio' | 'image' = 'image'): MediaAsset {
  const ext = kind === 'audio' ? 'wav' : 'png'
  return {
    id,
    kind,
    path: 'private/' + id + '.' + ext,
    mime: kind + '/' + ext,
    sizeBytes: 4096,
    createdAt: Date.now()
  }
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  directory = mkdtempSync(join(tmpdir(), 'fc-eta-'))
  vi.stubEnv('CANVAS_DATA_DIR', directory)
  vi.stubGlobal('window', { api: { workspace } })
})
afterEach(() => {
  closeDb()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  rmSync(directory, { recursive: true, force: true })
})

describe('actual generation routes / SQLite timing', () => {
  it('persists parallel per-request images, isolates accounts and tiers, and deduplicates replay', async () => {
    const routes: GenerationRoute[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const api = {
      workspace,
      gateway: {
        imageGenerate: async (input: { providerId: string; resolution: string }) => {
          await gate
          return { ok: true, data: media(input.providerId + '-' + input.resolution) }
        }
      }
    }
    vi.stubGlobal('window', { api })
    const gateway = createExecutionGateway(undefined, 'private-project', undefined, {
      active: () => true,
      start: (route) => routes.push(route)
    })
    const request = {
      projectId: 'private-project',
      modelId: 'same-model',
      generation: { nodeId: 'node', index: 0, count: 3 },
      prompt: 'private-prompt'
    }
    const pending = Promise.all(
      [
        ['account-a', '2k'],
        ['account-b', '2k'],
        ['account-a', '4k']
      ].map(([providerId, resolution]) =>
        gateway.imageGenerate({ ...request, providerId, resolution })
      )
    )
    // All three requests are active for the same 1200 ms, not 400 ms each.
    expect(routes).toHaveLength(3)
    expect(routes.every((route) => route.features.imageCount === 3)).toBe(true)
    vi.setSystemTime(now + 1200)
    release()
    const responses = await pending
    expect(responses.every((reply) => reply.ok)).toBe(true)
    const [a] = responses
    await vi.waitFor(() => expect(getImageGenerationTimings()).toHaveLength(3))
    if (!a.ok) throw new Error('fixture did not return an image')
    recordChatImageTiming({ ...request, providerId: 'account-a', resolution: '2k' }, a.data, now)
    closeDb()
    const rows = getImageGenerationTimings()
    expect(rows).toHaveLength(3)
    expect(
      rows.map((row) => [row.providerKey, row.resolution, row.imageCount, row.durationMs]).sort()
    ).toEqual([
      ['account-a', '2k', 1, 1200],
      ['account-a', '4k', 1, 1200],
      ['account-b', '2k', 1, 1200]
    ])
    expect(JSON.stringify(rows)).not.toMatch(/private-|account-a-2k|\.png/)
    expect(getGenerationTimings()).toHaveLength(0)
  })

  it('keeps long model and punctuation-leading provider IDs separate without unsafe keys', () => {
    const long = 'm'.repeat(100)
    for (const [index, account] of ['_fast', '-fast', '渠道'].entries()) {
      for (const suffix of ['A', 'B']) {
        const { modelKey, providerKey } = generationRoute('image-gen', account, long + suffix)
        recordImageGenerationTiming({
          runId: 'timing-' + index + suffix,
          modelKey,
          providerKey,
          durationMs: 1500,
          recordedAt: now
        })
      }
    }
    const rows = getImageGenerationTimings()
    expect(new Set(rows.map((row) => row.providerKey)).size).toBe(3)
    expect(new Set(rows.map((row) => row.modelKey)).size).toBe(6)
    expect(JSON.stringify(rows)).not.toContain('渠道')
  })

  it('tracks the resolved speech, local synthesis, clone, design and edit as different operations', async () => {
    const emitted: GenerationRoute[] = []
    const result = (build: () => unknown) => {
      vi.setSystemTime(Date.now() + 5000)
      return Promise.resolve({ ok: true, data: build() })
    }
    vi.stubGlobal('window', {
      api: {
        workspace,
        gateway: {
          speechGenerate: () => result(() => ({ asset: media('speech', 'audio') })),
          voiceDesign: () =>
            result(() => ({ voiceId: 'private-voice', asset: media('preview', 'audio') })),
          imageEdit: () => result(() => media('edit')),
          videoSubmit: () => result(() => ({ taskId: 'video' }))
        },
        ttsGenerate: () => result(() => ({ voiceId: 'private-voice' })),
        indexttsSynthesize: () => result(() => media('index', 'audio'))
      }
    })
    const gateway = createExecutionGateway(undefined, 'p', undefined, {
      active: () => true,
      start: (r) => emitted.push(r),
      sourceDurationSec: 20
    })
    const base = { providerId: 'resolved', modelId: 'model', projectId: 'p' }
    await gateway.speechGenerate({
      ...base,
      text: '甲 乙 🐈',
      config: { backend: 'volc' }
    } as SpeechGenerateInput)
    await gateway.indexttsSynthesize!({
      projectId: 'p',
      nodeId: 'node',
      referenceAudioId: 'private-ref',
      text: '甲乙丙丁'
    })
    await gateway.voiceDesign({
      ...base,
      prompt: 'abc',
      config: { ...base, previewText: 'de' }
    } as VoiceDesignInput)
    await gateway.ttsGenerate({
      projectId: 'p',
      referenceAudioId: 'private-ref',
      config: { ...base, promptText: 'abc' }
    } as TtsGenerateInput)
    await gateway.imageEdit({
      ...base,
      sourceMediaId: 'pic',
      prompt: 'abc',
      config: { resolution: '4k' }
    } as ImageEditInput)
    await gateway.videoSubmit({
      ...base,
      nodeId: 'node',
      prompt: 'movie',
      params: { duration: 5, resolution: '720p' }
    })
    await vi.waitFor(() => expect(getGenerationTimings()).toHaveLength(5))
    expect(emitted).toHaveLength(6)
    const rows = getGenerationTimings()
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: 'speech',
          modelKey: 'resolved::model',
          mode: 'volc',
          textUnits: 3
        }),
        expect.objectContaining({
          operation: 'speech',
          modelKey: 'local::indextts-2.5',
          mode: 'indextts',
          textUnits: 4
        }),
        expect.objectContaining({
          operation: 'voice-design',
          modelKey: 'resolved::model',
          textUnits: 5
        }),
        expect.objectContaining({ operation: 'tts', sourceDurationSec: 20, textUnits: 3 }),
        expect.objectContaining({ operation: 'image-edit', resolution: '4k' })
      ])
    )
    expect(JSON.stringify(rows)).not.toMatch(/private-|\.wav|甲乙/)
    expect(rows.every((row) => row.durationMs === 5000)).toBe(true)
  })

  it('never samples an unaccepted, cancelled, missing, stale, or receipt-only result', async () => {
    for (const scenario of ['error', 'aborted', 'empty', 'stale', 'receipt', 'thrown']) {
      const old = media('old')
      const pending = observeGeneration(
        { active: () => scenario !== 'aborted' },
        'p',
        () => generationRoute('image-gen', 'a', 'm'),
        async () => {
          vi.setSystemTime(Date.now() + 20_000)
          if (scenario === 'error')
            return { ok: false as const, error: { code: 'FAILED', message: 'failed' } }
          if (scenario === 'thrown') throw new Error('gateway failed')
          return {
            ok: true as const,
            data:
              scenario === 'stale'
                ? { ...old, createdAt: old.createdAt - 1 }
                : {
                    ...media('new'),
                    sizeBytes: scenario === 'empty' ? 0 : 1000,
                    generationRecovered: scenario === 'receipt'
                  }
          }
        }
      )
      if (scenario === 'thrown') await expect(pending).rejects.toThrow('gateway failed')
      else await pending
    }
    expect(workspace.recordImageGenerationTiming).not.toHaveBeenCalled()
    expect(workspace.recordGenerationTiming).not.toHaveBeenCalled()
  })

  it('owns one timing at the actual video submit → poll → materialize → success path', async () => {
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(now)
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return Response.json({ id: 'original' })
      if (String(url) === 'https://fixture.invalid/video.mp4')
        return new Response(Uint8Array.from(readFileSync('test/fixtures/agent-video.mp4')), {
          headers: { 'content-type': 'video/mp4' }
        })
      return Response.json({
        id: 'original',
        status: 'succeeded',
        content: { video_url: 'https://fixture.invalid/video.mp4' }
      })
    })
    vi.stubGlobal('fetch', fetcher)
    const send = vi.fn()
    const { taskId } = await submitVideoTask(send, {
      nodeId: 'local-node',
      projectId: 'project',
      providerId: 'fixture',
      modelId: 'doubao-seedance-1-5-pro-251215',
      prompt: 'private-fixture',
      mode: 'text',
      params: { duration: 5, resolution: '720p' }
    })
    await vi.advanceTimersByTimeAsync(9_900)
    expect(getGenerationTimings()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(200)
    await vi.waitFor(() => expect(getVideoTask(taskId)?.status).toBe('success'), { timeout: 3000 })
    expect(fetcher.mock.calls.map((c) => c[1]?.method ?? 'GET')).toEqual(['POST', 'GET', 'GET'])
    const rows = getGenerationTimings()
    expect(rows).toEqual([
      expect.objectContaining({
        operation: 'video',
        mode: 'text',
        providerKey: 'fixture',
        modelKey: 'fixture::doubao-seedance-1-5-pro-251215',
        resolution: '720p',
        targetDurationSec: 5
      })
    ])
    expect(rows[0].durationMs).toBeGreaterThanOrEqual(10000)
    expect(rows[0].durationMs).toBeLessThan(15000)
    expect(JSON.stringify(rows)).not.toMatch(/private-fixture|https:|local-node|offline/)
  })

  it('recovers a committed video once, using stamped duration rather than offline time', async () => {
    for (const id of ['original', 'unknown', 'cancelled', 'failed']) {
      const state = {
        mode: 'reference',
        prompt: 'private-prompt',
        params: { duration: 5, resolution: '720p' }
      }
      getDb()
        .prepare(
          "INSERT INTO tasks (id,provider_id,model_id,node_id,project_id,kind,status,input,created_at,updated_at) VALUES (?,'supplier','video','node','p','video','running',?,?,?)"
        )
        .run(id, JSON.stringify(state), now, now)
      vi.setSystemTime(now + 12_000)
      const asset = await materializeVideoAsset(
        id,
        'p',
        async (target) => {
          await copyFile('test/fixtures/agent-video.mp4', target)
        },
        () => false,
        id === 'unknown' ? undefined : now
      )
      recordVerifiedVideoTiming(id, asset)
      expect(getGenerationTimings()).toHaveLength(id === 'original' ? 0 : 1)
      const status = id === 'failed' ? 'failed' : 'success'
      getDb()
        .prepare('UPDATE tasks SET status=?,input=? WHERE id=?')
        .run(status, JSON.stringify({ ...state, cancelRequested: id === 'cancelled' }), id)
      closeDb()
      vi.setSystemTime(now + 24 * 3600_000)
      if (id === 'cancelled') {
        recordVerifiedVideoTiming(id, asset)
        continue
      }
      const retrieved = await recoverVideoAsset(id, 'p')
      if (!retrieved) throw new Error('missing fixture')
      recordVerifiedVideoTiming(id, retrieved)
      recordVerifiedVideoTiming(id, retrieved)
    }
    expect(getGenerationTimings()).toEqual([
      expect.objectContaining({
        operation: 'video',
        providerKey: 'supplier',
        modelKey: 'supplier::video',
        mode: 'reference',
        resolution: '720p',
        targetDurationSec: 5,
        durationMs: 12000,
        recordedAt: now + 12000
      })
    ])
  })

  it('stores no more than twenty per precise tier; rejects untrusted fields and invalid batch sizes', () => {
    const sample = { providerKey: 'a', modelKey: 'a::m', durationMs: 4000, recordedAt: now }
    for (const resolution of ['2k', '4k']) {
      for (let i = 0; i < 23; i++) {
        const runId = 'img-' + resolution + '-' + i
        recordImageGenerationTiming({ ...sample, resolution, runId })
        recordGenerationTiming({ ...sample, resolution, operation: 'image-edit', sampleId: runId })
      }
    }
    expect(getImageGenerationTimings()).toHaveLength(40)
    expect(getGenerationTimings()).toHaveLength(40)
    expect(() =>
      recordImageGenerationTiming({ ...sample, runId: 'x', resolution: 'private-content' })
    ).toThrow()
    expect(() => recordImageGenerationTiming({ ...sample, runId: 'x', imageCount: 1.5 })).toThrow()
  })
})

describe('generation ETA / frozen progress', () => {
  it('uses exact tiers and accounts; only unknown history can seed a new tier', () => {
    const base = { providerKey: 'a', modelKey: 'a::m', recordedAt: now }
    const samples = [
      { ...base, runId: 'unknown', durationMs: 25000 },
      { ...base, runId: 'two', resolution: '2k', durationMs: 10000 },
      { ...base, runId: 'two-b', resolution: '2k', durationMs: 20000 },
      { ...base, runId: 'four', resolution: '4k', durationMs: 50000 },
      { ...base, runId: 'batch', imageCount: 3, resolution: '2k', durationMs: 22000 }
    ]
    expect(estimateImageGenerationDuration(samples, 'a', 'a::m', 3, '2k')).toBe(45000)
    expect(estimateImageGenerationDuration(samples, 'a', 'a::m', 3, '2k', 'batch')).toBe(22000)
    expect(estimateImageGenerationDuration(samples, 'a', 'a::m', 3, '2k', 'parallel')).toBe(15000)
    expect(estimateImageGenerationDuration(samples, 'a', 'a::m', 1, '4k')).toBe(50000)
    expect(estimateImageGenerationDuration(samples, 'a', 'a::m', 1, '1.5k')).toBe(25000)
    expect(estimateImageGenerationDuration(samples, 'b', 'b::m', 1, '2k')).toBe(60000)
  })

  it('matches exact video and P-image parameters; scales audio from actual input length', () => {
    const base = { providerKey: 'a', modelKey: 'a::m', recordedAt: now }
    const samples = [
      {
        ...base,
        sampleId: 'speech',
        operation: 'speech',
        mode: 'volc',
        textUnits: 100,
        durationMs: 20000
      },
      {
        ...base,
        sampleId: 'speech-2',
        operation: 'speech',
        mode: 'volc',
        textUnits: 200,
        durationMs: 32000
      },
      {
        ...base,
        sampleId: 'speech-3',
        operation: 'speech',
        mode: 'indextts',
        textUnits: 50,
        durationMs: 70000
      },
      {
        ...base,
        sampleId: 'video',
        operation: 'video',
        mode: 'reference',
        targetDurationSec: 5,
        resolution: '720p',
        durationMs: 40000
      },
      {
        ...base,
        sampleId: 'other',
        operation: 'video',
        mode: 'first-frame',
        targetDurationSec: 5,
        resolution: '720p',
        durationMs: 85000
      },
      { ...base, sampleId: 'edit', operation: 'image-edit', resolution: '2k', durationMs: 8000 },
      { ...base, sampleId: 'edit-4', operation: 'image-edit', resolution: '4k', durationMs: 25000 }
    ]
    expect(
      estimateGenerationDuration(
        'speech',
        { mode: 'volc', textUnits: 150 },
        'a',
        'a::m',
        samples,
        45000
      )
    ).toBe(26000)
    expect(
      estimateGenerationDuration(
        'video',
        { mode: 'reference', targetDurationSec: 5, resolution: '720p' },
        'a',
        'a::m',
        samples,
        120000
      )
    ).toBe(40000)
    expect(
      estimateGenerationDuration('image-edit', { resolution: '4k' }, 'a', 'a::m', samples, 45000)
    ).toBe(25000)
    expect(
      estimateGenerationDuration('image-edit', { resolution: '4k' }, 'b', 'b::m', samples, 45000)
    ).toBe(45000)
  })

  it('uses only this model for a bound dispatch and does not treat new unknown-tier images as a known tier', async () => {
    const base = { providerKey: 'a', modelKey: 'a::m', durationMs: 7500, recordedAt: now }
    const rows = [
      { ...base, runId: 'current-default', imageCount: 1 },
      { ...base, runId: 'v1-sibling', modelKey: 'a::sibling' }
    ]
    vi.stubGlobal('window', {
      api: { workspace: { getImageGenerationTimings: async () => ({ ok: true, data: rows }) } }
    })
    const editor = {}
    expect(
      await dispatchedGenerationEstimate(
        editor,
        'unknown',
        generationRoute('image-gen', 'a', 'n'),
        now
      )
    ).toBe(60000)
    expect(
      await dispatchedGenerationEstimate(
        editor,
        'new-tier',
        generationRoute('image-gen', 'a', 'm', { resolution: '2k' }),
        now
      )
    ).toBe(60000)
    expect(
      await dispatchedGenerationEstimate(
        editor,
        'actual-default',
        generationRoute('image-gen', 'a', 'm'),
        now
      )
    ).toBe(7500)
    expect(
      await dispatchedGenerationEstimate(
        editor,
        'same-v1',
        generationRoute('image-gen', 'a', 'sibling', { resolution: '4k' }),
        now
      )
    ).toBe(7500)
  })

  it('excludes completions after dispatch and falls back after 1200 ms even if timing IPC hangs', async () => {
    const history = await timingHistoryAt(
      async () => ({ ok: true, data: [{ recordedAt: now - 1 }, { recordedAt: now + 1 }] }),
      now
    )
    expect(history).toEqual([{ recordedAt: now - 1 }])
    vi.useRealTimers()
    vi.useFakeTimers()
    const getImageGenerationTimings = vi.fn(() => new Promise(() => {}))
    vi.stubGlobal('window', { api: { workspace: { getImageGenerationTimings } } })
    const editor = {}
    const input = generationRoute('image-gen', 'a', 'm', { imageCount: 2, resolution: '2k' })
    const pending = dispatchedGenerationEstimate(editor, 'stuck', input, now)
    await vi.advanceTimersByTimeAsync(1200)
    expect(await pending).toBe(120000)
    expect(await dispatchedGenerationEstimate(editor, 'stuck', input, now)).toBe(120000)
    expect(getImageGenerationTimings).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('freezes even across remounts and never reaches 100 before a true terminal event', async () => {
    const editor = {}
    const fetch = vi.fn().mockResolvedValueOnce(20000).mockResolvedValueOnce(80000)
    expect(await frozenGenerationEstimate(editor, 'run1', fetch)).toBe(20000)
    expect(await frozenGenerationEstimate(editor, 'run1', fetch)).toBe(20000)
    expect(await frozenGenerationEstimate(editor, 'run2', fetch)).toBe(80000)
    expect(fetch).toHaveBeenCalledTimes(2)
    for (const progress of [imageGenerationProgressPercent, nodeExecutionProgressPercent]) {
      expect(
        [0, 5000, 10000, 15000, 20000, 90000].map((elapsed) => progress(elapsed, 20000))
      ).toEqual([0, 25, 50, 75, 99, 99])
      expect(progress(600, 1200)).toBe(50)
      expect(progress(100, 60000)).toBe(0)
    }
  })
})
