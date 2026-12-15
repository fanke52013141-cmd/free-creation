// 媒体 IPC 不能信任来自渲染进程的绝对路径、项目归属或未经校验的数值。
import type { TimelineComposeClipInput, TimelineComposeInput } from '../../shared/contracts'
import { TIMELINE_LIMITS } from '../../shared/timeline'
import type { MediaKind } from '../../shared/types'
import type { TimelineComposeClip } from '../media/timeline-compose'
import { getMediaAbsPath, getMediaAsset } from '../store/media.repo'

function projectKey(id: string): boolean {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id)
}

export function projectMediaPath(
  projectId: string,
  mediaId: string,
  kinds?: readonly MediaKind[]
): string | null {
  if (!projectKey(projectId) || typeof mediaId !== 'string' || !mediaId.trim()) return null
  const asset = getMediaAsset(mediaId)
  if (!asset || (kinds && !kinds.includes(asset.kind))) return null
  const prefix = `projects/${projectId}/media/`
  if (!asset.path.startsWith(prefix)) return null
  const file = asset.path.slice(prefix.length)
  if (!file || file === '.' || file === '..' || /[\\/]/.test(file)) return null
  return getMediaAbsPath(asset.path)
}

// 微秒换算、帧数和 48kHz 样本数都必须在安全整数范围内。
function validTime(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && Number.isSafeInteger(value * 1000)
}

function validClip(clip: TimelineComposeClipInput, kinds: readonly MediaKind[]): boolean {
  return (
    Boolean(clip) &&
    typeof clip.mediaId === 'string' &&
    Boolean(clip.mediaId.trim()) &&
    kinds.includes(clip.kind) &&
    validTime(clip.startMs) &&
    validTime(clip.durationMs) &&
    clip.durationMs > 0 &&
    validTime(clip.startMs + clip.durationMs) &&
    (clip.inMs === undefined || validTime(clip.inMs)) &&
    (clip.sourceDurationMs === undefined || validTime(clip.sourceDurationMs)) &&
    (clip.volume === undefined ||
      (Number.isFinite(clip.volume) && clip.volume >= 0 && clip.volume <= 1))
  )
}

export function validTimelineInput(input: TimelineComposeInput): boolean {
  const audio = input?.audioClips ?? []
  const subtitles = input?.subtitles ?? []
  return (
    projectKey(input?.projectId) &&
    typeof input?.nodeId === 'string' &&
    !!input.nodeId.trim() &&
    (input.executionId === undefined ||
      (typeof input.executionId === 'string' && !!input.executionId.trim())) &&
    [input.width, input.height].every(
      (v) => Number.isInteger(v) && v >= 64 && v <= 7680 && v % 2 === 0
    ) &&
    Number.isInteger(input.frameRate) &&
    input.frameRate >= TIMELINE_LIMITS.minFrameRate &&
    input.frameRate <= TIMELINE_LIMITS.maxFrameRate &&
    Array.isArray(input.clips) &&
    input.clips.length > 0 &&
    Array.isArray(audio) &&
    Array.isArray(subtitles) &&
    input.clips.length + audio.length + subtitles.length <= TIMELINE_LIMITS.maxClips &&
    input.clips.every((clip) => validClip(clip, ['image', 'video'])) &&
    audio.every((clip) => validClip(clip, ['audio'])) &&
    subtitles.every(
      (sub) =>
        sub &&
        validTime(sub.startMs) &&
        validTime(sub.endMs) &&
        sub.endMs > sub.startMs &&
        typeof sub.text === 'string'
    )
  )
}

export function validTimelineAsrClips(clips: TimelineComposeClipInput[]): boolean {
  // 每段可见画面切分后最多引入两个边界，不能套用未切分前的 1500 条上限。
  return (
    Array.isArray(clips) &&
    clips.length > 0 &&
    clips.length <= 2 * TIMELINE_LIMITS.maxClips &&
    clips.every((clip) => validClip(clip, ['video', 'audio']))
  )
}

export function resolveTimelineClips(
  projectId: string,
  clips: readonly TimelineComposeClipInput[]
): TimelineComposeClip[] {
  return clips.map((clip) => {
    const sourcePath = projectMediaPath(projectId, clip.mediaId, [clip.kind])
    if (!sourcePath) throw new Error('时间线素材不在当前项目、类型不符或已删除，请重新关联')
    return {
      kind: clip.kind,
      sourcePath,
      startMs: clip.startMs,
      durationMs: clip.durationMs,
      inMs: clip.inMs,
      sourceDurationMs: clip.sourceDurationMs,
      volume: clip.volume
    }
  })
}
