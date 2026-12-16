// 轨道线全屏编辑器与时间轴共用的素材类型/拖拽协议。
// 单独成文件：编辑器组件文件只导出组件，避免 react-refresh 失效。
import { clipEndMs, clipsOfTrack, type TimelineClip, type TimelineData } from '@shared/timeline'

export interface TimelineEditorAsset {
  mediaId: string
  mediaPath: string
  name: string
  kind: 'video' | 'image' | 'audio'
  durationMs?: number
}

export const TIMELINE_ASSET_DRAG_TYPE = 'application/x-canvas-timeline-asset'

/** 把拖拽负载解析成素材；非法负载返回 null。 */
export function parseTimelineAssetPayload(raw: string): TimelineEditorAsset | null {
  try {
    const value = JSON.parse(raw) as Partial<TimelineEditorAsset>
    if (
      typeof value.mediaId !== 'string' ||
      typeof value.mediaPath !== 'string' ||
      typeof value.kind !== 'string' ||
      !['video', 'image', 'audio'].includes(value.kind)
    )
      return null
    return {
      mediaId: value.mediaId,
      mediaPath: value.mediaPath,
      name: typeof value.name === 'string' && value.name ? value.name : '素材',
      kind: value.kind as TimelineEditorAsset['kind'],
      durationMs: typeof value.durationMs === 'number' ? value.durationMs : undefined
    }
  } catch {
    return null
  }
}

/** 片段在某一时刻是否覆盖播放头（画面预览用）。 */
export function clipCovers(clip: { startMs: number; durationMs: number }, nowMs: number): boolean {
  return nowMs >= clip.startMs && nowMs < clip.startMs + clip.durationMs
}

/** 供测试使用的空数据守卫：全屏编辑器在项目未就绪时不应崩溃。 */
export function editorHasClips(data: TimelineData | null | undefined): boolean {
  return Boolean(data && data.clips.length > 0)
}

interface TimelinePreviewIndex {
  boundary(playheadMs: number): number
  frame(atMs: number): {
    visual: TimelineClip | null
    videoMuted: boolean
    audio: TimelineClip[]
    subtitles: TimelineClip[]
  }
}

/** 仅在可见片段的起止点切换画面、声音和字幕，不必每个动画帧重排所有轨道和重绘字幕。 */
export function timelinePreviewIndex(data: TimelineData): TimelinePreviewIndex {
  const layers = data.tracks
    .filter((track) => track.visible)
    .map((track) => ({ muted: track.muted, clips: clipsOfTrack(data, track.id) }))
  const boundaries = new Set<number>([0])
  for (const { clips } of layers) {
    for (const clip of clips) {
      boundaries.add(clip.startMs)
      boundaries.add(clipEndMs(clip))
    }
  }
  const times = [...boundaries].sort((a, b) => a - b)
  return {
    boundary(playheadMs: number): number {
      let lo = 0
      let hi = times.length
      while (lo + 1 < hi) {
        const mid = Math.floor((lo + hi) / 2)
        if (times[mid] <= playheadMs) lo = mid
        else hi = mid
      }
      return times[lo]
    },
    frame(atMs: number) {
      let visual: TimelineClip | null = null
      let videoMuted = false
      const audio: TimelineClip[] = []
      const subtitles: TimelineClip[] = []
      for (const { clips, muted } of layers) {
        for (const clip of clips) {
          if (clip.startMs > atMs) break
          if (!clipCovers(clip, atMs)) continue
          if (clip.kind === 'audio') {
            if (!muted && clip.mediaPath) audio.push(clip)
          } else if (clip.kind === 'subtitle') {
            if (clip.text?.trim()) subtitles.push(clip)
          } else {
            // 后轨优先；历史同轨重叠时按 clipsOfTrack 后项优先。上层静音不透出下层原声。
            visual = clip
            videoMuted = muted
          }
        }
      }
      return { visual, videoMuted, audio: audio.reverse(), subtitles }
    }
  }
}
