// 时间线节点执行器（M4 + 字幕烧录与自动拼装升级）
//
// 职责：校验/自动拼装时间线数据 → 预检本机 FFmpeg → 交给主进程合成（含透明 PNG 字幕烧录）
//       → 把成片登记为独立视频资产。
// 硬约束（NODE_CONTRACT_SPEC + node-invariants）：操作节点不得把运行产物写回自身
// mediaId/mediaPath，也不得静默改写用户手工编辑的 props.text；成片通过 emitArtifact 落盘。
import type { NodeExecutionContext, NodeExecutionResult } from '../executor-types'
import { capabilityFailure, unavailableLocalCapability } from '../preflight'
import { runCancellableMedia } from '../media-cancel'
import { appendMediaResult, serializeMediaResultCollection } from '../values'
import { inputJson, inputMedia } from '../inputs'
import {
  DEFAULT_SUBTITLE_STYLE,
  TIMELINE_LIMITS,
  addSubtitleClipsFromSchema,
  clipsOfTrack,
  createEmptyTimeline,
  effectiveSubtitleStyle,
  findTrack,
  formatTimecode,
  normalizeSubtitleStyle,
  parseTimeline,
  timelineDurationMs,
  type TimelineClip,
  type TimelineData,
  type TimelineSubtitleStyle
} from '@shared/timeline'
import type { VoiceSubtitlePayload } from '@shared/subtitle-segmenter'
import { validateNodeSchema } from '@shared/node-schemas'

/** 合成最长等待：超过即判失败，避免节点永久停在「执行中」。 */
const TIMELINE_COMPOSE_TIMEOUT_MS = 8 * 60 * 1000

/** 成片画布。默认 1080p；节点配置可覆盖（props.config 的 render 段）。 */
export const TIMELINE_DEFAULT_RENDER = { width: 1920, height: 1080 } as const

export interface TimelineRenderConfig {
  width: number
  height: number
  assembleMode: 'manual' | 'auto'
  subtitleStyle?: Partial<TimelineSubtitleStyle>
}

/** 从节点 props.config 读取渲染与拼装配置；坏数据一律回落默认值，不阻断运行。 */
export function readTimelineRenderConfig(config: string): TimelineRenderConfig {
  try {
    const parsed = JSON.parse(config || '{}') as {
      render?: { width?: unknown; height?: unknown }
      assembleMode?: unknown
      subtitleStyle?: unknown
    }
    const width = Number(parsed?.render?.width)
    const height = Number(parsed?.render?.height)
    // 只接受偶数且合理的画布尺寸：H.264 的 yuv420p 要求宽高为偶数。
    const normalize = (value: number, fallback: number): number => {
      if (!Number.isFinite(value) || value < 64 || value > 7680) return fallback
      return Math.round(value / 2) * 2
    }
    const assembleMode = parsed?.assembleMode === 'auto' ? 'auto' : 'manual'
    const subtitleStyle =
      parsed?.subtitleStyle && typeof parsed.subtitleStyle === 'object' && !Array.isArray(parsed.subtitleStyle)
        ? (parsed.subtitleStyle as Partial<TimelineSubtitleStyle>)
        : undefined
    return {
      width: normalize(width, TIMELINE_DEFAULT_RENDER.width),
      height: normalize(height, TIMELINE_DEFAULT_RENDER.height),
      assembleMode,
      ...(subtitleStyle ? { subtitleStyle } : {})
    }
  } catch {
    return { ...TIMELINE_DEFAULT_RENDER, assembleMode: 'manual' }
  }
}

interface ComposeClipPayload {
  kind: 'video' | 'image' | 'audio'
  mediaId: string
  startMs: number
  durationMs: number
  inMs: number
  sourceDurationMs: number
  volume: number
}

interface ComposeSubtitlePayload {
  startMs: number
  endMs: number
  text: string
  style: TimelineSubtitleStyle
}

function toComposePayload(clip: TimelineClip, muted: boolean): ComposeClipPayload {
  return {
    kind: clip.kind === 'subtitle' ? 'video' : clip.kind,
    mediaId: clip.mediaId,
    startMs: clip.startMs,
    durationMs: clip.durationMs,
    inMs: clip.inMs,
    sourceDurationMs: clip.sourceDurationMs,
    volume: muted ? 0 : clip.volume
  }
}

function extractValidSubtitles(ctx: NodeExecutionContext): VoiceSubtitlePayload[] {
  if (!(ctx.inputs instanceof Map)) return []
  const raw = inputJson(ctx.inputs, 'in-subtitle')
  const valid: VoiceSubtitlePayload[] = []
  for (const item of raw) {
    if (validateNodeSchema({ id: 'voice.subtitle', version: 1 }, item).ok) {
      valid.push(item as VoiceSubtitlePayload)
    }
  }
  return valid
}

/**
 * 自动拼装模式（Agent 自主出片 / 未手工铺轨时）：
 * 按连线顺序把上游 in-video + in-image 依次拼到轨道 1，in-audio 铺到轨道 2，in-subtitle 铺到轨道 3。
 */
async function autoAssembleFromInputs(
  ctx: NodeExecutionContext,
  baseStyle: TimelineSubtitleStyle
): Promise<TimelineData> {
  let data = createEmptyTimeline()
  data = { ...data, subtitleStyle: baseStyle }
  const visualTrackId = data.tracks[0].id
  const audioTrackId = data.tracks[1].id
  const subtitleTrackId = data.tracks[2].id

  const videos = inputMedia(ctx.inputs, 'in-video', 'video')
  const images = inputMedia(ctx.inputs, 'in-image', 'image')
  const audios = inputMedia(ctx.inputs, 'in-audio', 'audio')
  const subtitles = extractValidSubtitles(ctx)

  const probeDuration = async (mediaId: string, fallbackMs: number): Promise<number> => {
    if (!ctx.gateway.probeMediaMetadata) return fallbackMs
    try {
      const res = await ctx.gateway.probeMediaMetadata({ projectId: ctx.projectId, mediaId })
      if (res.ok && res.data.durationMs && res.data.durationMs > 0) {
        return Math.round(res.data.durationMs)
      }
    } catch {
      // 探测失败回落默认时长
    }
    return fallbackMs
  }

  let visualCursor = 0
  const clips: TimelineClip[] = []
  for (const video of videos) {
    const dur = await probeDuration(video.mediaId, 5000)
    clips.push({
      id: `auto-v-${clips.length + 1}`,
      trackId: visualTrackId,
      kind: 'video',
      mediaId: video.mediaId,
      mediaPath: video.mediaPath,
      name: video.name || '视频',
      startMs: visualCursor,
      durationMs: dur,
      inMs: 0,
      sourceDurationMs: dur,
      volume: 1
    })
    visualCursor += dur
  }
  for (const image of images) {
    const dur = TIMELINE_LIMITS.defaultImageClipMs
    clips.push({
      id: `auto-i-${clips.length + 1}`,
      trackId: visualTrackId,
      kind: 'image',
      mediaId: image.mediaId,
      mediaPath: image.mediaPath,
      name: image.name || '图片',
      startMs: visualCursor,
      durationMs: dur,
      inMs: 0,
      sourceDurationMs: 0,
      volume: 1
    })
    visualCursor += dur
  }

  let audioCursor = 0
  for (const audio of audios) {
    const dur = await probeDuration(audio.mediaId, 5000)
    clips.push({
      id: `auto-a-${clips.length + 1}`,
      trackId: audioTrackId,
      kind: 'audio',
      mediaId: audio.mediaId,
      mediaPath: audio.mediaPath,
      name: audio.name || '音频',
      startMs: audioCursor,
      durationMs: dur,
      inMs: 0,
      sourceDurationMs: dur,
      volume: 1
    })
    audioCursor += dur
  }

  data = { ...data, clips }
  let subtitleOffset = 0
  for (const sub of subtitles) {
    const res = addSubtitleClipsFromSchema(data, sub, {
      trackId: subtitleTrackId,
      offsetMs: subtitleOffset
    })
    data = res.data
    const maxEnd = sub.sentences.reduce((m, s) => Math.max(m, s.end_time), 0)
    if (maxEnd > 0) subtitleOffset += maxEnd
  }
  return data
}

export async function timelineExecutor(ctx: NodeExecutionContext): Promise<NodeExecutionResult> {
  const render = readTimelineRenderConfig(String(ctx.shape.props.config ?? ''))
  const parsed = parseTimeline(ctx.shape.props.text)
  if (!parsed.ok) return { status: 'failed', reason: parsed.reason }

  const hasUpstreamVisual =
    ctx.inputs instanceof Map &&
    (inputMedia(ctx.inputs, 'in-video', 'video').length > 0 ||
      inputMedia(ctx.inputs, 'in-image', 'image').length > 0)
  const shouldAutoAssemble =
    (render.assembleMode === 'auto' && hasUpstreamVisual) ||
    (parsed.data.clips.length === 0 && hasUpstreamVisual)

  const baseStyle = normalizeSubtitleStyle(
    render.subtitleStyle ?? parsed.data.subtitleStyle,
    DEFAULT_SUBTITLE_STYLE
  )

  let data: TimelineData = shouldAutoAssemble
    ? await autoAssembleFromInputs(ctx, baseStyle)
    : parsed.data

  // 手工模式若未在轨道放字幕但连入了 in-subtitle，也在本次运行中叠加字幕（不改写 props.text）。
  if (!shouldAutoAssemble && !data.clips.some((c) => c.kind === 'subtitle')) {
    const upstreamSubtitles = extractValidSubtitles(ctx)
    if (upstreamSubtitles.length > 0) {
      let offset = 0
      for (const sub of upstreamSubtitles) {
        const res = addSubtitleClipsFromSchema(data, sub, { offsetMs: offset })
        data = res.data
        const maxEnd = sub.sentences.reduce((m, s) => Math.max(m, s.end_time), 0)
        if (maxEnd > 0) offset += maxEnd
      }
    }
  }

  if (data.clips.length === 0) {
    return { status: 'skipped', reason: '时间线还没有片段，请先添加素材或连接上游视频/图片' }
  }
  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
  const capabilityReason = await unavailableLocalCapability(ctx.gateway, 'ffmpeg')
  if (capabilityReason) {
    return { status: 'failed', reason: capabilityFailure('ffmpeg', capabilityReason) }
  }
  const compose = ctx.gateway.composeTimeline
  if (!compose) {
    return { status: 'failed', reason: '当前运行环境不支持时间线合成（缺少本地媒体通道）' }
  }

  // 轨道是通用的：画面/音频/字幕由片段自己的 kind 决定去向，不由轨道类型决定。
  const videoClips: ComposeClipPayload[] = []
  const audioClips: ComposeClipPayload[] = []
  const subtitleClips: ComposeSubtitlePayload[] = []
  for (const track of data.tracks) {
    if (!track.visible) continue
    const muted = track.muted
    for (const clip of clipsOfTrack(data, track.id)) {
      if (clip.kind === 'subtitle') {
        const text = (clip.text ?? '').trim()
        if (!text) continue
        subtitleClips.push({
          startMs: clip.startMs,
          endMs: clip.startMs + clip.durationMs,
          text,
          style: effectiveSubtitleStyle(data, clip)
        })
        continue
      }
      if (!clip.mediaId) continue
      const payload = toComposePayload(clip, muted)
      if (clip.kind === 'audio') audioClips.push(payload)
      else videoClips.push(payload)
    }
  }
  const hasVisual = videoClips.some((clip) => clip.kind === 'video' || clip.kind === 'image')
  if (!hasVisual) return { status: 'skipped', reason: '视频轨还没有画面片段，无法合成' }

  const totalDurationMs = timelineDurationMs(data)
  // 阶段日志只记形状与数量，不记素材路径、文件名或字幕正文（LOGGING_SPEC）。
  ctx.trace?.(
    'input',
    'info',
    `时间线就绪（${shouldAutoAssemble ? '自动拼装' : '手工轨道'}）：${data.tracks.length} 轨 / ${
      videoClips.length + audioClips.length
    } 媒体片段 / ${subtitleClips.length} 字幕 / ${totalDurationMs}ms`
  )
  ctx.trace?.(
    'execution',
    'info',
    `开始合成：${render.width}x${render.height}@${data.frameRate}fps${
      subtitleClips.length > 0 ? ` · 烧录 ${subtitleClips.length} 条字幕` : ''
    }`
  )
  const firstTrackName = findTrack(data, data.tracks[0]?.id ?? '')?.name ?? ''
  const prompt = `时间线合成 · ${formatTimecode(totalDurationMs)} · ${data.tracks.length} 轨 · ${
    videoClips.length + audioClips.length
  } 片段${subtitleClips.length > 0 ? ` · ${subtitleClips.length} 字幕` : ''}${
    firstTrackName ? ` · 起始轨 ${firstTrackName}` : ''
  }`

  try {
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    const composeWithTimeout = async (): Promise<Awaited<ReturnType<typeof compose>>> => {
      try {
        return await Promise.race([
          compose({
            projectId: ctx.projectId,
            nodeId: ctx.node.id,
            ...(ctx.executionId ? { executionId: ctx.executionId } : {}),
            width: render.width,
            height: render.height,
            frameRate: data.frameRate,
            clips: videoClips,
            audioClips,
            ...(subtitleClips.length > 0 ? { subtitles: subtitleClips } : {})
          }),
          new Promise<never>((_, reject) => {
            timeoutTimer = setTimeout(
              () => reject(new Error('合成超时：ffmpeg 长时间无进展，本次运行已终止')),
              TIMELINE_COMPOSE_TIMEOUT_MS
            )
          })
        ])
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer)
      }
    }
    const outcome = await runCancellableMedia(ctx, composeWithTimeout, (envelope) => {
      if (envelope?.ok) void ctx.gateway.deleteMedia?.(envelope.data.id).catch(() => undefined)
    })
    if (outcome.cancelled) return { status: 'skipped', reason: '已取消' }
    const result = outcome.value
    if (!result.ok) {
      return { status: 'failed', reason: result.error.message, diagnosticPhase: 'execution' }
    }
    const asset = result.data
    const previous = typeof ctx.shape.meta?.nodeResult === 'string' ? ctx.shape.meta.nodeResult : ''
    const collection = appendMediaResult(
      previous,
      {
        mediaId: asset.id,
        mediaPath: asset.path,
        mime: asset.mime || 'video/mp4'
      },
      {
        nodeId: ctx.node.id,
        modelKey: 'local:ffmpeg-timeline',
        prompt,
        runId: ctx.runId
      }
    )
    ctx.updateResult(serializeMediaResultCollection(collection))
    if (shouldAutoAssemble) {
      ctx.updateMeta?.({
        nodeExtra: JSON.stringify({ assembledTimeline: data })
      })
    }
    ctx.emitArtifact?.({
      kind: 'video',
      mediaId: asset.id,
      mediaPath: asset.path,
      mime: asset.mime || 'video/mp4',
      portId: 'out-video',
      title: `（合成）时间线 ${formatTimecode(totalDurationMs)}`
    })
    ctx.trace?.('result', 'info', `成片已落盘：${asset.id}`)
    return { status: 'done' }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { status: 'failed', reason: reason || '时间线合成失败', diagnosticPhase: 'execution' }
  }
}
