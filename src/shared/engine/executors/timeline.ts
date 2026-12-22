// 时间线节点执行器（M4 + 字幕烧录与自动拼装升级）
//
// 职责：校验/自动拼装时间线数据 → 预检本机 FFmpeg → 交给主进程合成（含透明 PNG 字幕烧录）
//       → 把成片登记为独立视频资产。
// 硬约束（NODE_CONTRACT_SPEC + node-invariants）：操作节点不得把运行产物写回自身
// mediaId/mediaPath，也不得静默改写用户手工编辑的 props.text；成片通过 emitArtifact 落盘。
import type { NodeExecutionContext, NodeExecutionResult } from '../executor-types'
import { capabilityFailure, unavailableLocalCapability } from '../preflight'
import { isMediaTransformCancelledEnvelope, runCancellableMedia } from '../media-cancel'
import { appendMediaResult, serializeMediaResultCollection } from '../values'
import { inputJson, inputMedia, iterationItemValue } from '../inputs'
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
  visibleTimelineDurationMs,
  type TimelineClip,
  type TimelineData,
  type TimelineSubtitleStyle
} from '@shared/timeline'
import { timelineSubtitleOffsets } from '@shared/timeline-playback'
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
      parsed?.subtitleStyle &&
      typeof parsed.subtitleStyle === 'object' &&
      !Array.isArray(parsed.subtitleStyle)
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

class TimelineInputError extends Error {}

/** 日志只写阶段与计数；历史宿主的诊断接收器抛错不能让已登记产物变成执行失败。 */
function trace(
  ctx: NodeExecutionContext,
  ...args: Parameters<NonNullable<NodeExecutionContext['trace']>>
): void {
  try {
    ctx.trace?.(...args)
  } catch {
    /* 诊断不能改变业务结果 */
  }
}

function extractValidSubtitles(ctx: NodeExecutionContext): VoiceSubtitlePayload[] {
  if (!(ctx.inputs instanceof Map)) return []
  const raw = inputJson(ctx.inputs, 'in-subtitle')
  const valid: VoiceSubtitlePayload[] = []
  for (const item of raw) {
    if (!validateNodeSchema({ id: 'voice.subtitle', version: 1 }, item).ok) {
      throw new TimelineInputError('上游字幕结构或时间范围无效，未合成不完整的视频')
    }
    valid.push(item as VoiceSubtitlePayload)
  }
  return valid
}

/** 校验整批字幕。任何一条失败都不得把此前的部分结果送往 FFmpeg。 */
function appendSubtitles(
  data: TimelineData,
  payloads: readonly VoiceSubtitlePayload[],
  trackId?: string
): TimelineData {
  const offsets = timelineSubtitleOffsets(
    payloads,
    data.clips.filter((clip) => clip.kind === 'audio')
  )
  let result = data
  for (const [index, sub] of payloads.entries()) {
    const added = addSubtitleClipsFromSchema(result, sub, { offsetMs: offsets[index], trackId })
    if (added.reason || added.addedCount !== sub.sentences.length) {
      throw new TimelineInputError(added.reason || '字幕未能完整导入，已停止合成')
    }
    result = added.data
    trackId = added.trackId
  }
  return result
}

/**
 * 自动拼装模式（Agent 自主出片 / 未手工铺轨时）：
 * 按连线顺序把上游 in-video + in-image 依次拼到轨道 1，in-audio 铺到轨道 2，in-subtitle 铺到轨道 3。
 */
async function autoAssembleFromInputs(
  ctx: NodeExecutionContext,
  baseStyle: TimelineSubtitleStyle,
  frameRate: number
): Promise<TimelineData> {
  let data = createEmptyTimeline()
  data = { ...data, frameRate, subtitleStyle: baseStyle }
  const visualTrackId = data.tracks[0].id
  const audioTrackId = data.tracks[1].id
  const subtitleTrackId = data.tracks[2].id

  const videos = inputMedia(ctx.inputs, 'in-video', 'video')
  const lists = ctx.inputs.get('in-items') ?? []
  if (lists.length) {
    if (lists.length !== 1 || videos.length) throw new TimelineInputError('有序视频片段和单个视频输入只能选一种')
    const value = lists[0].value
    if (value.kind !== 'json' || !Array.isArray(value.data) || !value.data.length || value.data.length > 12)
      throw new TimelineInputError('有序视频片段需要 1–12 段视频')
    const assets = await ctx.gateway.listProjectMedia?.(ctx.projectId)
    if (!assets?.ok) throw new TimelineInputError('无法读取当前项目媒体库，未开始合成')
    for (const [i, row] of value.data.entries()) {
      if (!row || typeof row !== 'object' || Array.isArray(row) || row.index !== i + 1)
        throw new TimelineInputError('视频片段列表缺项或顺序不完整')
      const ref = iterationItemValue(row, 'video', { projectId: ctx.projectId, assets: assets.data })
      if (ref.kind !== 'video') throw new TimelineInputError('列表含非视频、已删除或不属于本项目的素材')
      videos.push(ref)
    }
  }
  const images = inputMedia(ctx.inputs, 'in-image', 'image')
  const audios = inputMedia(ctx.inputs, 'in-audio', 'audio')
  const subtitles = extractValidSubtitles(ctx)

  const clipCount =
    videos.length +
    images.length +
    audios.length +
    subtitles.reduce((sum, item) => sum + item.sentences.length, 0)
  if (clipCount > TIMELINE_LIMITS.maxClips)
    throw new TimelineInputError('自动拼装片段数超出时间线上限')
  const durations = new Map<string, number>()
  const probeDuration = async (mediaId: string, kind: 'video' | 'audio'): Promise<number> => {
    if (ctx.signal.cancelled) throw new TimelineInputError('已取消')
    const cached = durations.get(mediaId)
    if (cached !== undefined) return cached
    const response = await ctx.gateway.probeMediaMetadata?.({ projectId: ctx.projectId, mediaId })
    const duration = response?.ok ? Math.round(response.data.durationMs ?? 0) : 0
    if (
      !response?.ok ||
      response.data.kind !== kind ||
      !Number.isSafeInteger(duration) ||
      duration < TIMELINE_LIMITS.minClipMs
    ) {
      throw new TimelineInputError('自动拼装无法确认素材类型或时长，请检查源文件后再运行')
    }
    durations.set(mediaId, duration)
    return duration
  }

  let visualCursor = 0
  const clips: TimelineClip[] = []
  for (const video of videos) {
    const dur = await probeDuration(video.mediaId, 'video')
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
    const dur = await probeDuration(audio.mediaId, 'audio')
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

  return appendSubtitles({ ...data, clips }, subtitles, subtitleTrackId)
}

export async function timelineExecutor(ctx: NodeExecutionContext): Promise<NodeExecutionResult> {
  const render = readTimelineRenderConfig(String(ctx.shape.props.config ?? ''))
  const parsed = parseTimeline(ctx.shape.props.text)
  if (!parsed.ok) return { status: 'failed', reason: parsed.reason }

  if (ctx.inputs instanceof Map && ctx.inputs.get('in-items')?.length &&
      render.assembleMode === 'manual' && parsed.data.clips.length) {
    return { status: 'failed', reason: '已手工编排轨道；请明确切换到自动拼装后再使用片段列表', diagnosticPhase: 'input' }
  }
  const hasUpstreamVisual =
    ctx.inputs instanceof Map &&
    (Boolean(ctx.inputs.get('in-items')?.length) ||
      inputMedia(ctx.inputs, 'in-video', 'video').length > 0 ||
      inputMedia(ctx.inputs, 'in-image', 'image').length > 0)
  const shouldAutoAssemble =
    (render.assembleMode === 'auto' && hasUpstreamVisual) ||
    (parsed.data.clips.length === 0 && hasUpstreamVisual)

  const baseStyle = normalizeSubtitleStyle(
    parsed.data.subtitleStyle ?? render.subtitleStyle,
    DEFAULT_SUBTITLE_STYLE
  )
  let data: TimelineData = { ...parsed.data, subtitleStyle: baseStyle }
  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
  try {
    if (shouldAutoAssemble) {
      data = await autoAssembleFromInputs(ctx, baseStyle, parsed.data.frameRate)
    } else if (!data.clips.some((clip) => clip.kind === 'subtitle')) {
      // 仅在本次执行中投影上游字幕，不改变用户保存的 props.text。
      data = appendSubtitles(data, extractValidSubtitles(ctx))
    }
  } catch (error) {
    if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
    return {
      status: 'failed',
      reason: error instanceof TimelineInputError ? error.message : '时间线素材或字幕预检失败',
      diagnosticPhase: 'input'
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

  const totalDurationMs = visibleTimelineDurationMs(data)
  // 阶段日志只记形状与数量，不记素材路径、文件名或字幕正文（LOGGING_SPEC）。
  trace(
    ctx,
    'input',
    'info',
    `时间线就绪（${shouldAutoAssemble ? '自动拼装' : '手工轨道'}）：${data.tracks.length} 轨 / ${
      videoClips.length + audioClips.length
    } 媒体片段 / ${subtitleClips.length} 字幕 / ${totalDurationMs}ms`
  )
  trace(
    ctx,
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
    // 超时必须与「停止」走同一取消链。不能把 Promise.race 包在 IPC 内层：
    // 那样迟到成功的原始信封会丢失，既杀不了子进程，也无法补偿已经登记的资产。
    const executionId = ctx.executionId || globalThis.crypto.randomUUID()
    let timedOut = false
    const signal = {
      get cancelled() {
        return timedOut || ctx.signal.cancelled
      },
      onCancel(listener: () => void) {
        const off = ctx.signal.onCancel?.(listener)
        const timer = setTimeout(() => {
          timedOut = true
          listener()
        }, TIMELINE_COMPOSE_TIMEOUT_MS)
        return () => {
          clearTimeout(timer)
          off?.()
        }
      }
    }
    const outcome = await runCancellableMedia(
      { signal, executionId, projectId: ctx.projectId, node: ctx.node, gateway: ctx.gateway },
      () =>
        compose({
          projectId: ctx.projectId,
          nodeId: ctx.node.id,
          executionId,
          width: render.width,
          height: render.height,
          frameRate: data.frameRate,
          clips: videoClips,
          audioClips,
          ...(subtitleClips.length > 0 ? { subtitles: subtitleClips } : {})
        }),
      (envelope) => {
        if (!envelope?.ok) return
        void ctx.gateway.deleteMedia?.(envelope.data.id).catch(() => {
          trace(ctx, 'execution', 'error', '时间线迟到资产清理未完成')
        })
      }
    )
    if (outcome.cancelled) {
      if (timedOut && !ctx.signal.cancelled) {
        return {
          status: 'failed',
          reason: '合成超时：已请求停止本次媒体作业',
          diagnosticPhase: 'execution'
        }
      }
      return { status: 'skipped', reason: '已取消' }
    }
    const result = outcome.value
    if (isMediaTransformCancelledEnvelope(result)) return { status: 'skipped', reason: '已取消' }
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
    trace(ctx, 'result', 'info', `成片已落盘：${asset.id}`)
    return { status: 'done' }
  } catch {
    return { status: 'failed', reason: '时间线合成或产物登记失败', diagnosticPhase: 'execution' }
  }
}
