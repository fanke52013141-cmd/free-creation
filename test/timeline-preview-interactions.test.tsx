// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createEmptyTimeline, type TimelineClip, type TimelineData } from '@shared/timeline'
import { TimelineEditorStage } from '../src/renderer/src/nodes/specs/bodies/timeline-editor'
import { timelinePreviewIndex } from '../src/renderer/src/nodes/specs/bodies/timeline-editor-shared'
import {
  timelineDropTarget,
  timelineTimeMs
} from '../src/renderer/src/nodes/specs/bodies/timeline-interaction'

function makeTimeline(): TimelineData {
  const timeline = createEmptyTimeline()
  const [visual, music, voice] = timeline.tracks
  const video: TimelineClip = {
    id: 'video', trackId: visual.id, kind: 'video', name: 'video',
    mediaId: 'v', mediaPath: 'v.webm', startMs: 0, durationMs: 5000,
    sourceDurationMs: 6000, inMs: 500, volume: 0.5
  }
  timeline.clips = [
    video,
    {
      ...video, id: 'music', trackId: music.id, kind: 'audio', mediaId: 'a',
      mediaPath: 'a.wav', volume: 0.25, durationMs: 2000
    },
    {
      ...video, id: 'voice', trackId: voice.id, kind: 'audio', mediaId: 'b',
      mediaPath: 'b.wav', volume: 1, durationMs: 1000
    }
  ]
  return timeline
}

describe('轨道线在画布中的坐标', () => {
  it.each([0.5, 1, 1.5])('画布缩放 %s 时，80 逻辑像素始终对应 2 秒', (scale) => {
    const lane = document.createElement('div')
    Object.defineProperty(lane, 'offsetWidth', { value: 400 })
    lane.getBoundingClientRect = () => new DOMRect(-36, 0, 400 * scale, 50)
    expect(timelineTimeMs(lane, 80 * scale - 36, 40)).toBe(2000)
    expect(timelineTimeMs(lane, -50, 40)).toBe(0)
  })

  it('释放在其他卡片或轨道外不能落轨', () => {
    const scope = document.createElement('div')
    const lane = document.createElement('div')
    lane.dataset.timelineLane = 'track'
    lane.dataset.timelinePps = '40'
    const original = document.elementFromPoint
    try {
      document.elementFromPoint = () => lane
      expect(timelineDropTarget(scope, 80, 16)).toBeNull()
      scope.append(lane)
      expect(timelineDropTarget(scope, 80, 16)).toEqual({ trackId: 'track', startMs: 2000 })
      document.elementFromPoint = () => null
      expect(timelineDropTarget(scope, 80, 16)).toBeNull()
    } finally {
      document.elementFromPoint = original
    }
  })
})

describe('轨道线预览时间索引', () => {
  it('同轨历史素材取后项，跨轨取上层，遮挡结束时恢复底层；静音不透出底层', () => {
    const data = makeTimeline()
    const base = data.clips[0]
    data.clips.push(
      { ...base, id: 'legacy', kind: 'image', startMs: 250, durationMs: 2000 },
      { ...base, id: 'cover', trackId: data.tracks[2].id, startMs: 1000, durationMs: 1000 }
    )
    data.tracks[2].muted = true
    const index = timelinePreviewIndex(data)
    const at = (ms: number) => index.frame(index.boundary(ms))
    expect(at(0).visual?.id).toBe('video')
    expect(at(250).visual?.id).toBe('legacy')
    expect(at(1000).visual?.id).toBe('cover')
    expect(at(1999).videoMuted).toBe(true)
    expect(at(2000).visual?.id).toBe('legacy')
    expect(at(2250).visual?.id).toBe('video')
    expect(at(5000).visual).toBeNull()
  })

  it('字幕按轨道层序全部呈现；相同画面区间、隐藏轨不制造刷新', () => {
    const data = makeTimeline()
    data.tracks[2].visible = false
    for (const track of data.tracks) {
      data.clips.push({
        ...data.clips[0], id: 'sub-' + track.id, trackId: track.id, kind: 'subtitle',
        text: track.id, startMs: 10, durationMs: 1500
      })
    }
    const index = timelinePreviewIndex(data)
    expect(index.frame(10).subtitles.map((s) => s.text)).toEqual(data.tracks.slice(0, 2).map((t) => t.id))
    expect(index.boundary(1450)).toBe(10)
    expect(index.frame(1510).subtitles).toHaveLength(0)
  })
})

describe('全屏播放器的媒体实例', () => {
  let host: HTMLElement
  let root: Root
  let paused: Set<HTMLMediaElement>
  beforeEach(() => {
    vi.stubGlobal('React', React)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4)
    paused = new Set()
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      paused.add(this)
    })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const noop = (): void => undefined
  const render = async (data: TimelineData, playheadMs = 0): Promise<void> => {
    await act(async () => {
      root.render(
        <TimelineEditorStage
          projectId="test"
          data={data}
          playheadMs={playheadMs}
          resolution="1920×1080"
          references={[]}
          mediaTitles={{}}
          exporting={false}
          filter="all"
          onSeek={noop}
          onExport={noop}
          onClose={noop}
          onFilterChange={noop}
          onImportLocal={noop}
          onImportCanvas={noop}
          onAddAssets={noop}
        />
      )
    })
  }

  it('视频原声和两个独立声音同时载入，各用片段音量乘总音量，静音和隐藏立即生效', async () => {
    const data = makeTimeline()
    await render(data)
    expect(host.querySelector('video')?.volume).toBeCloseTo(0.4)
    expect([...host.querySelectorAll('audio')].map((audio) => audio.volume)).toEqual([0.8, 0.2])
    const muted = makeTimeline()
    muted.tracks[0].muted = true
    muted.tracks[1].visible = false
    muted.clips[2].volume = 0
    await render(muted)
    expect(host.querySelector('video')?.muted).toBe(true)
    expect(host.querySelectorAll('audio')).toHaveLength(1)
    expect(host.querySelector('audio')?.muted).toBe(true)
  })

  it('暂停时短跳准确定位到 inMs + 播放头；越过裁剪尾端必须主动暂停旧 audio', async () => {
    const data = makeTimeline()
    await render(data)
    const voice = host.querySelector('audio')!
    expect(voice.currentTime).toBeCloseTo(0.5)
    await render(data, 125)
    expect(voice.currentTime).toBeCloseTo(0.625)
    expect(host.querySelector('video')?.currentTime).toBeCloseTo(0.625)
    paused.clear()
    await render(data, 1000)
    expect(voice.isConnected).toBe(false)
    expect(paused.has(voice)).toBe(true)
    expect(host.querySelectorAll('audio')).toHaveLength(1)
  })
})
