import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TimelineComposeInput } from '../src/shared/contracts'
import type { NodeExecutionContext } from '../src/shared/engine/executor-types'
import type { ContractInputMap, NodeValuePacket } from '../src/shared/engine/inputs'
import { timelineExecutor } from '../src/shared/engine/executors/timeline'
import {
  createEmptyTimeline,
  formatTimecode,
  serializeTimeline,
  visibleTimelineDurationMs,
  type TimelineData,
  type TimelineClip
} from '../src/shared/timeline'
import {
  timelineAsrClips,
  timelineSubtitleOffsets,
  timelineVisualSpans
} from '../src/shared/timeline-playback'

const asset = (id: string) => ({
  ok: true as const,
  data: { id, path: `projects/P/media/${id}.mp4`, mime: 'video/mp4' }
})

function timeline(): TimelineData {
  const data = createEmptyTimeline()
  const clip = (
    mediaId: string,
    trackIndex: number,
    kind: TimelineClip['kind'],
    startMs: number,
    durationMs: number
  ): TimelineClip => ({
    id: mediaId,
    kind,
    startMs,
    durationMs,
    mediaId,
    name: mediaId,
    trackId: data.tracks[trackIndex].id,
    mediaPath: `projects/P/media/${mediaId}.mp4`,
    volume: 0.4,
    inMs: kind === 'video' ? 300 : 0,
    sourceDurationMs: kind === 'image' ? 0 : 30_000
  })
  data.frameRate = 24
  data.tracks[1].muted = true
  data.tracks[2].visible = false
  data.clips = [
    clip('v', 0, 'video', 0, 3000),
    clip('overlay', 1, 'video', 1000, 1200),
    clip('muted', 1, 'audio', 3000, 500),
    clip('hidden', 2, 'image', 0, 30_000)
  ]
  return data
}

function context(data: TimelineData, executionId?: string) {
  const compose = vi.fn(async (_: TimelineComposeInput) => asset('valid'))
  const cancel = vi.fn(async () => ({ ok: true }))
  const remove = vi.fn(async () => ({ ok: true, data: true }))
  const emit = vi.fn()
  const update = vi.fn()
  const trace = vi.fn()
  const listeners = new Set<() => void>()
  const signal = {
    cancelled: false,
    onCancel: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
  const stop = () => {
    signal.cancelled = true
    for (const listener of listeners) listener()
  }
  const ctx = {
    node: { id: 'N' },
    executionId,
    shape: { props: { text: serializeTimeline(data), config: '' }, meta: {} },
    inputs: new Map(),
    projectId: 'P',
    runId: 'run',
    signal,
    gateway: { composeTimeline: compose, cancelMediaTransforms: cancel, deleteMedia: remove },
    emitArtifact: emit,
    updateResult: update,
    trace
  } as unknown as NodeExecutionContext
  return { ctx, compose, cancel, remove, emit, update, trace, stop, listeners }
}

function packet(value: NodeValuePacket['value']): NodeValuePacket {
  return {
    type: value.kind,
    value,
    source: { nodeId: 'A', portId: 'out', runId: 'r' },
    createdAt: 0
  }
}

function subtitle(text: string, end = 500) {
  return { text, sentences: [{ text, start_time: 0, end_time: end }] }
}

function inputs(): ContractInputMap {
  return new Map([
    ['in-image', [packet({ kind: 'image', mediaId: 'i', mediaPath: 'i.png', mime: 'image/png' })]],
    [
      'in-audio',
      ['a', 'b'].map((mediaId) =>
        packet({ kind: 'audio', mediaId, mediaPath: mediaId + '.wav', mime: 'audio/wav' })
      )
    ],
    [
      'in-subtitle',
      ['line-one', 'line-two'].map((text) => packet({ kind: 'json', data: subtitle(text) }))
    ]
  ])
}

afterEach(() => vi.useRealTimers())

describe('合成执行器生命周期与投影', () => {
  it('超时只取消当前 executionId，回收迟到资产，不覆盖同节点另一轮内容', async () => {
    vi.useFakeTimers()
    const a = context(timeline(), 'old')
    const b = context(timeline(), 'new')
    const pending = new Map<string, (reply: ReturnType<typeof asset>) => void>()
    const compose = vi.fn(
      (input: TimelineComposeInput) =>
        new Promise<ReturnType<typeof asset>>((resolve) => pending.set(input.executionId!, resolve))
    )
    a.compose.mockImplementation(compose)
    b.ctx.gateway = a.ctx.gateway
    const first = timelineExecutor(a.ctx)
    await vi.advanceTimersByTimeAsync(60_000)
    const next = timelineExecutor(b.ctx)
    await vi.advanceTimersByTimeAsync(7 * 60_000)
    expect(await first).toMatchObject({ status: 'failed', reason: expect.stringContaining('超时') })
    expect(a.cancel).toHaveBeenCalledTimes(1)
    expect(a.cancel).toHaveBeenCalledWith({ projectId: 'P', nodeId: 'N', executionId: 'old' })
    pending.get('new')!(asset('new-file'))
    expect((await next).status).toBe('done')
    pending.get('old')!(asset('old-file'))
    await vi.runAllTimersAsync()
    expect(a.remove).toHaveBeenCalledTimes(1)
    expect(a.remove).toHaveBeenCalledWith('old-file')
    expect(b.emit).toHaveBeenCalledWith(expect.objectContaining({ mediaId: 'new-file' }))
    expect(a.emit).not.toHaveBeenCalled()
    expect(a.update).not.toHaveBeenCalled()
    expect([a.listeners.size, b.listeners.size, vi.getTimerCount()]).toEqual([0, 0, 0])
  })

  it('旧宿主无 executionId 也分配独立作用域；主动停止不会八分钟后再次取消', async () => {
    vi.useFakeTimers()
    const h = context(timeline())
    let finish!: (result: ReturnType<typeof asset>) => void
    h.compose.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const first = timelineExecutor(h.ctx)
    await vi.advanceTimersByTimeAsync(20)
    const key = h.compose.mock.calls[0][0].executionId
    expect(key).toBeTruthy()
    h.stop()
    expect((await first).status).toBe('skipped')
    finish(asset('after-stop'))
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(h.cancel).toHaveBeenCalledTimes(1)
    expect(h.cancel).toHaveBeenCalledWith({ projectId: 'P', nodeId: 'N', executionId: key })
    expect(h.remove).toHaveBeenCalledWith('after-stop')
    expect(h.update).not.toHaveBeenCalled()
  })

  it('隐藏轨不导出也不延长，静音影响原音而不改变画面及总时长；ASR 分段与导出相同', async () => {
    const data = timeline()
    const h = context(data)
    const end = visibleTimelineDurationMs(data)
    expect(end).toBe(3500)
    expect((await timelineExecutor(h.ctx)).status).toBe('done')
    const call = h.compose.mock.calls[0][0]
    expect(call.clips.map((clip) => [clip.mediaId, clip.volume])).toEqual([
      ['v', 0.4],
      ['overlay', 0]
    ])
    expect(call.audioClips).toMatchObject([{ mediaId: 'muted', volume: 0 }])
    expect(h.emit).toHaveBeenCalledWith(
      expect.objectContaining({ title: `（合成）时间线 ${formatTimecode(end)}` })
    )
    expect(timelineAsrClips(data)).toMatchObject([
      { mediaId: 'v', startMs: 0, durationMs: 1000, inMs: 300 },
      { mediaId: 'v', startMs: 2200, durationMs: 800, inMs: 2500 }
    ])
    expect(timelineAsrClips(data)).toEqual(
      timelineVisualSpans(call.clips).filter((clip) => clip.volume)
    )
    expect(JSON.stringify(h.trace.mock.calls)).not.toContain('projects/')
  })

  it('自动拼装保留帧率、旁白停顿与缺省样式；手工导入使用相同样式回落', async () => {
    const empty = { ...createEmptyTimeline(), frameRate: 24 }
    const h = context(empty)
    h.ctx.inputs = inputs()
    h.ctx.shape.props.config = JSON.stringify({ subtitleStyle: { fontSize: 72 } })
    h.ctx.gateway.probeMediaMetadata = vi
      .fn()
      .mockResolvedValue({ ok: true, data: { kind: 'audio', durationMs: 2000 } })
    expect((await timelineExecutor(h.ctx)).status).toBe('done')
    const call = h.compose.mock.calls[0][0]
    expect(call.frameRate).toBe(24)
    expect(call.subtitles).toMatchObject([
      { startMs: 0, endMs: 500, style: { fontSize: 72 } },
      { startMs: 2000, endMs: 2500, style: { fontSize: 72 } }
    ])
    expect(JSON.stringify(h.trace.mock.calls)).not.toContain('line-one')
    const manual = context(timeline())
    manual.ctx.shape.props.config = h.ctx.shape.props.config
    manual.ctx.inputs = new Map([['in-subtitle', inputs().get('in-subtitle')!]])
    expect((await timelineExecutor(manual.ctx)).status).toBe('done')
    expect(manual.compose.mock.calls[0][0].subtitles?.[0].style.fontSize).toBe(72)
    expect(
      timelineSubtitleOffsets(
        [subtitle('a'), subtitle('b')],
        [
          { startMs: 0, durationMs: 3000 },
          { startMs: 2000, durationMs: 4000 }
        ]
      )
    ).toEqual([0, 500])
  })

  it('上游字幕整批失败、探测失败，不得静默出片或写入结果', async () => {
    for (const mode of ['manual', 'auto', 'probe']) {
      const h = context(mode === 'manual' ? timeline() : createEmptyTimeline())
      const invalid = new Map(inputs())
      if (mode !== 'probe') {
        invalid.set('in-subtitle', [
          packet({ kind: 'json', data: subtitle('first') }),
          packet({ kind: 'json', data: subtitle('bad', -10) })
        ])
      }
      h.ctx.inputs = invalid
      h.ctx.gateway.probeMediaMetadata = vi.fn().mockResolvedValue({
        ok: mode !== 'probe',
        data: { kind: 'audio', durationMs: 2000 }
      })
      expect((await timelineExecutor(h.ctx)).status).toBe('failed')
      expect(h.compose).not.toHaveBeenCalled()
      expect(h.update).not.toHaveBeenCalled()
    }
  })

  it('诊断接收器抛错不使成片被报告为失败', async () => {
    const h = context(timeline())
    h.trace.mockImplementation(() => {
      throw new Error('offline')
    })
    expect((await timelineExecutor(h.ctx)).status).toBe('done')
    expect(h.emit).toHaveBeenCalledTimes(1)
  })

  it('1500 段纯时间表按层切分，不改变原输入；不是 1500 段真实编码基准', () => {
    const base = { kind: 'video', startMs: 0, inMs: 100, durationMs: 300_000 }
    const clips = [
      base,
      ...Array.from({ length: 1499 }, (_, i) => ({
        kind: 'image',
        startMs: 100 + i * 200,
        durationMs: 100,
        inMs: 0
      }))
    ]
    const spans = timelineVisualSpans(clips)
    expect(spans).toHaveLength(2999)
    expect(spans.reduce((sum, clip) => sum + clip.durationMs, 0)).toBe(300_000)
    expect(spans.at(-1)).toMatchObject({ kind: 'video', startMs: 299800, inMs: 299900 })
    expect(base.durationMs).toBe(300_000)
  })
})
