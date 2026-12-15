// 预览、字幕识别与合成共享的时间规则。轨道由底到顶，片段区间均为左闭右开。
import type { TimelineComposeClipInput } from './contracts'
import type { VoiceSubtitlePayload } from './subtitle-segmenter'
import { clipsOfTrack, type TimelineData } from './timeline'

type Interval = { startMs: number; durationMs: number }

/** 只在片段起止点切换最上层画面；恢复被遮挡的视频时，源内入点也必须向后移动。 */
export function timelineVisualSpans<T extends Interval & { kind: string; inMs?: number }>(
  clips: readonly T[]
): T[] {
  const changes = new Map<number, number[]>()
  const mark = (time: number, index: number): void => {
    const list = changes.get(time)
    if (list) list.push(index)
    else changes.set(time, [index])
  }
  clips.forEach((clip, index) => {
    if (clip.durationMs <= 0) return
    mark(clip.startMs, index)
    mark(clip.startMs + clip.durationMs, index)
  })
  const times = [...changes.keys()].sort((a, b) => a - b)
  const active = new Set<number>()
  const spans: T[] = []
  let previous = -1
  for (let i = 0; i + 1 < times.length; i++) {
    const startMs = times[i]
    for (const index of changes.get(startMs)!) {
      if (clips[index].startMs === startMs) active.add(index)
      else active.delete(index)
    }
    const top = active.size ? Math.max(...active) : -1
    const durationMs = times[i + 1] - startMs
    if (top !== -1 && top === previous) {
      spans[spans.length - 1].durationMs += durationMs
    } else if (top !== -1) {
      const clip = clips[top]
      spans.push({
        ...clip,
        startMs,
        durationMs,
        inMs: clip.kind === 'image' ? 0 : (clip.inMs ?? 0) + startMs - clip.startMs
      })
    }
    previous = top
  }
  return spans
}

/** 与播放器相同：全部独立音轨 + 当前最上层可见视频原声，静音画面仍然遮挡底层。 */
export function timelineAsrClips(data: TimelineData): TimelineComposeClipInput[] {
  const visual: TimelineComposeClipInput[] = []
  const audio: TimelineComposeClipInput[] = []
  for (const track of data.tracks) {
    if (!track.visible) continue
    for (const clip of clipsOfTrack(data, track.id)) {
      if (clip.kind === 'subtitle') continue
      const input: TimelineComposeClipInput = {
        kind: clip.kind,
        mediaId: clip.mediaId,
        startMs: clip.startMs,
        durationMs: clip.durationMs,
        inMs: clip.inMs,
        sourceDurationMs: clip.sourceDurationMs,
        volume: track.muted ? 0 : clip.volume
      }
      if (clip.kind === 'audio') audio.push(input)
      else visual.push(input)
    }
  }
  return [...audio, ...timelineVisualSpans(visual)]
    .filter((clip) => clip.kind !== 'image' && clip.volume !== 0 && clip.mediaId)
    .sort((a, b) => a.startMs - b.startMs)
}

/** 一组旁白对应一组字幕时保留尾部静音和片段间隙；混音或数量不匹配时不猜测对应关系。 */
export function timelineSubtitleOffsets(
  payloads: readonly VoiceSubtitlePayload[],
  audioClips: readonly Interval[]
): number[] {
  const audio = [...audioClips].sort((a, b) => a.startMs - b.startMs)
  if (
    audio.length === payloads.length &&
    audio.every(
      (clip, index) =>
        index === 0 || clip.startMs >= audio[index - 1].startMs + audio[index - 1].durationMs
    )
  ) {
    return audio.map((clip) => clip.startMs)
  }
  let offset = 0
  return payloads.map((payload) => {
    const start = offset
    offset += payload.sentences.reduce((max, line) => Math.max(max, line.end_time), 0)
    return start
  })
}
