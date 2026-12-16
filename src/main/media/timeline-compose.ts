// 主进程：多素材时间线合成（M4）。
//
// 职责边界：本模块只做「时间线片段 → 一条 MP4」，不解析项目快照、不落库、不接 IPC。
// 调用方（节点执行器）负责把时间线节点解析成 clips/audioClips，并决定产物如何记账。
//
// 轨道层级先切为互斥可见区间，按绝对帧号拼接纯画面，独立混合原音与音轨，
// 字幕按同一时间基叠加，最终通过 FFprobe 校验产物后才交付。
// 其它约定：
// - 中间产物只落在 os.tmpdir() 下的唯一目录，成功失败都在 finally 清理。
// - 子进程统一走 ./ffmpeg-runner（进度 / 取消登记复用公共执行件），本模块不自己 spawn。
// - 阶段之间检查 isMediaCancelled() 提前退出；停止工作流时主进程 kill 子进程。
// - 任何失败都翻译成返回值，绝不向调用方抛错；ENOENT 单独标记 missingTool。
// - 禁止 console 输出：诊断走调用方 trace / 诊断 IPC（本模块只返回结构化 reason）。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { isMediaCancelled } from './cancellation'
import {
  FFMPEG_MISSING_HINT,
  FFPROBE_MISSING_HINT,
  resolveFfprobeBinary,
  runFfmpeg,
  runProcess
} from './ffmpeg-runner'
import {
  drawSubtitleOnCanvas,
  sliceSubtitleIntervals,
  type SubtitleCanvas2D,
  type TimedSubtitleItem
} from '../../shared/subtitle-layout'
import { timelineVisualSpans } from '../../shared/timeline-playback'
import { probeMedia, type MediaProbeMeta } from './media-probe'
import { renderTimelineAudio } from './timeline-audio'
import { ensureCanvasFontsRegistered } from './font-registry'

export interface TimelineComposeClip {
  kind: 'video' | 'image' | 'audio'
  /** 绝对路径 */
  sourcePath: string
  /** 时间线上的起点（毫秒） */
  startMs: number
  /** 在时间线上的长度（毫秒） */
  durationMs: number
  /** 源素材内起点（毫秒），视频/音频裁剪用；图片忽略 */
  inMs?: number
  /** 源素材总时长，用于把 inMs+durationMs 夹到源尾 */
  sourceDurationMs?: number
  /** 0..1，缺省 1 */
  volume?: number
}

export interface TimelineComposeInput {
  outputPath: string
  width: number
  height: number
  frameRate: number
  /** 可见画面轨由底至顶，同轨按时间升序 */
  clips: TimelineComposeClip[]
  /** 音频轨，各自按 startMs 对齐混入 */
  audioClips?: TimelineComposeClip[]
  /** 字幕列表：经 @napi-rs/canvas 渲染透明 PNG 后单流 overlay 烧录到成片。 */
  subtitles?: TimedSubtitleItem[]
  /** 已保存的编辑器时间线不能在素材变化后悄悄缩短。纯合成调用仍支持按源尾夹取。 */
  requireSourceRange?: boolean
  /** 片段级进度：stage 变化 + done/total + 0..1 */
  onProgress?: (p: {
    stage: 'prepare' | 'render' | 'mux'
    done: number
    total: number
    ratio: number | null
  }) => void
}

export type TimelineComposeResult =
  | { ok: true; outputPath: string; durationMs: number }
  | { ok: false; reason: string; missingTool: boolean }

const CANCELLED_REASON = '时间线合成已停止'
class TimelineRenderError extends Error {}

interface ResolvedClip extends TimelineComposeClip {
  inMs: number
  volume: number
  hasAudio: boolean
}

interface RenderOptions {
  width: number
  height: number
  frameRate: number
}

type ComposeProgress = Parameters<NonNullable<TimelineComposeInput['onProgress']>>[0]

function throwIfCancelled(): void {
  if (isMediaCancelled()) throw new Error(CANCELLED_REASON)
}

/** 不向执行器暴露 FFmpeg stderr、路径或素材正文。中间产物无论成功失败均清理。 */
export async function composeTimeline(input: TimelineComposeInput): Promise<TimelineComposeResult> {
  let tempDir: string | null = null
  try {
    throwIfCancelled()
    tempDir = await mkdtemp(join(tmpdir(), 'canvas-studio-timeline-'))
    return await composeInTempDir(input, tempDir)
  } catch (error) {
    if (isMediaCancelled()) return { ok: false, missingTool: false, reason: CANCELLED_REASON }
    const message = error instanceof Error ? error.message : ''
    if (message === FFPROBE_MISSING_HINT || message === FFMPEG_MISSING_HINT) {
      return { ok: false, missingTool: true, reason: FFMPEG_MISSING_HINT }
    }
    const reason =
      error instanceof TimelineRenderError
        ? error.message
        : '时间线合成失败，请检查源素材能否解码及输出位置是否可写'
    return { ok: false, missingTool: false, reason }
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function composeInTempDir(
  input: TimelineComposeInput,
  tempDir: string
): Promise<TimelineComposeResult> {
  const outputPath = input.outputPath?.trim()
  if (!outputPath) throw new TimelineRenderError('缺少时间线输出路径')
  const { width, height, frameRate } = input
  if (![width, height].every((v) => Number.isInteger(v) && v >= 2 && v <= 7680 && v % 2 === 0)) {
    throw new TimelineRenderError('时间线画布尺寸无效，请检查宽高')
  }
  if (!Number.isInteger(frameRate) || frameRate < 1 || frameRate > 60) {
    throw new TimelineRenderError('时间线帧率无效，请设置为 1–60 的整数')
  }
  if (!input.clips?.length) throw new TimelineRenderError('时间线上没有画面片段，无法生成视频')
  const options: RenderOptions = { width, height, frameRate }
  const metadata = new Map<string, MediaProbeMeta>()
  const visuals = await resolveClips(input.clips, metadata, 'visual')
  const audio = await resolveClips(input.audioClips ?? [], metadata, 'audio')
  if (
    input.requireSourceRange &&
    (visuals.some((clip, i) => clip.durationMs !== input.clips[i].durationMs) ||
      audio.some((clip, i) => clip.durationMs !== input.audioClips?.[i].durationMs))
  ) {
    throw new TimelineRenderError('素材实际长度不足，无法还原时间线，请重新读取素材并调整片段尾部')
  }
  const subtitles = input.subtitles ?? []
  // 原始数组顺序是层级，不可先按起点排序。所有音轨（含静音）和可见字幕均计入尾部。
  const durationMs = Math.max(
    ...visuals.map(endMs),
    ...audio.map(endMs),
    ...subtitles.map((item) => item.endMs)
  )
  if (!Number.isSafeInteger(durationMs * 48) || durationMs <= 0) {
    throw new TimelineRenderError('时间线时长无效')
  }
  const spans = timelineVisualSpans(visuals)
  const manifest: string[] = []
  let cursorFrame = 0
  const append = async (clip: ResolvedClip | null, untilMs: number): Promise<void> => {
    // 以 t=n/fps 采样左闭右开区间。绝对时间取整后做差，不累计片段舍入误差。
    const target = frameAtOrAfter(untilMs, frameRate)
    if (target <= cursorFrame) return
    const segment = join(tempDir, `visual-${manifest.length}.mp4`)
    await renderSegment(clip, cursorFrame, target - cursorFrame, options, segment)
    // concat 的时间基是微秒。用相邻绝对时间的差消除容器毫秒舍入和累积漂移。
    const micros =
      Math.round((target * 1e6) / frameRate) - Math.round((cursorFrame * 1e6) / frameRate)
    manifest.push(concatEntry(segment), `duration ${(micros / 1e6).toFixed(6)}`)
    cursorFrame = target
  }
  for (const [index, span] of spans.entries()) {
    throwIfCancelled()
    await append(null, span.startMs)
    await append(span, endMs(span))
    emitProgress(input, {
      stage: 'prepare',
      done: index + 1,
      total: spans.length,
      ratio: (index + 1) / spans.length
    })
  }
  await append(null, durationMs)
  const listPath = join(tempDir, 'visuals.txt')
  await writeFile(listPath, `${manifest.join('\n')}\n`, 'utf8')
  throwIfCancelled()
  emitProgress(input, { stage: 'mux', done: 0, total: 1, ratio: 0 })
  const soundPath = join(tempDir, 'audio.m4a')
  const audible = [...spans, ...audio].filter((clip) => clip.hasAudio && clip.volume > 0)
  await renderTimelineAudio(audible, durationMs, tempDir, soundPath, 'stereo')
  throwIfCancelled()
  const subtitlePath = subtitles.length
    ? await prepareSubtitleOverlayConcat(subtitles, durationMs, width, height, frameRate, tempDir)
    : null
  const concatInput = (path: string): string[] => ['-f', 'concat', '-safe', '0', '-i', path]
  const args = [...concatInput(listPath), '-i', soundPath]
  if (subtitlePath) {
    args.push(
      ...concatInput(subtitlePath),
      '-filter_complex',
      '[0:v:0][2:v:0]overlay=eof_action=pass[vout]',
      '-map',
      '[vout]',
      ...videoCodecArgs(frameRate)
    )
  } else {
    args.push('-map', '0:v:0', '-c:v', 'copy')
  }
  args.push('-map', '1:a:0', '-c:a', 'copy', '-movflags', '+faststart', '-y', outputPath)
  await mkdir(dirname(outputPath), { recursive: true })
  throwIfCancelled()
  await runFfmpeg(args, {
    totalMs: durationMs,
    onProgress: ({ ratio }) =>
      emitProgress(input, {
        stage: 'mux',
        done: 0,
        total: 1,
        ratio: ratio === null ? null : 0.4 + ratio * 0.59
      })
  })
  throwIfCancelled()
  const actualDurationMs = await verifyOutput(outputPath, options, cursorFrame, durationMs)
  emitProgress(input, { stage: 'mux', done: 1, total: 1, ratio: 1 })
  return { ok: true, outputPath, durationMs: actualDurationMs }
}

function endMs(clip: TimelineComposeClip): number {
  return clip.startMs + clip.durationMs
}

function frameAtOrAfter(ms: number, frameRate: number): number {
  return Math.ceil((ms * frameRate) / 1000)
}

/** 素材级缓存只在本次合成内有效，避免切分后重复探测。不相信旧缓存超过文件真实末尾的部分。 */
async function resolveClips(
  clips: readonly TimelineComposeClip[],
  metadata: Map<string, MediaProbeMeta>,
  role: 'visual' | 'audio'
): Promise<ResolvedClip[]> {
  const resolved: ResolvedClip[] = []
  for (const [index, clip] of clips.entries()) {
    throwIfCancelled()
    const inMs = clip.kind === 'image' ? 0 : (clip.inMs ?? 0)
    const label = `第 ${index + 1} 个${role === 'visual' ? '画面' : '音频'}片段`
    if (
      !clip.sourcePath?.trim() ||
      clip.durationMs <= 0 ||
      ![clip.startMs, clip.durationMs, inMs, clip.sourceDurationMs ?? 0].every(
        (value) => Number.isSafeInteger(value) && value >= 0
      ) ||
      (clip.volume !== undefined &&
        (!Number.isFinite(clip.volume) || clip.volume < 0 || clip.volume > 1))
    )
      throw new TimelineRenderError(`${label}的来源、时间或音量无效`)
    let info = metadata.get(clip.sourcePath)
    if (!info) {
      const probe = await probeMedia(clip.sourcePath, 'primary')
      if (!probe.ok) {
        if (probe.missingTool) throw new Error(FFPROBE_MISSING_HINT)
        throw new TimelineRenderError(`${label}无法读取，请检查源素材是否丢失或损坏`)
      }
      info = probe.meta
      metadata.set(clip.sourcePath, info)
    }
    if (
      clip.kind !== info.kind ||
      (role === 'visual' && clip.kind === 'audio') ||
      (role === 'audio' && !info.hasAudio)
    ) {
      throw new TimelineRenderError(`${label}的类型与实际素材不符或缺少所需的媒体流`)
    }
    const sourceMs = Math.min(clip.sourceDurationMs || Infinity, info.durationMs ?? Infinity)
    const durationMs =
      clip.kind === 'image' ? clip.durationMs : Math.min(clip.durationMs, sourceMs - inMs)
    if (durationMs <= 0) throw new TimelineRenderError(`${label}的起点已超出源素材时长，请调整入点`)
    resolved.push({ ...clip, inMs, durationMs, volume: clip.volume ?? 1, hasAudio: info.hasAudio })
  }
  return resolved
}

function videoCodecArgs(frameRate: number): string[] {
  return [
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '18',
    '-pix_fmt',
    'yuv420p',
    '-bf',
    '0',
    '-r',
    String(frameRate),
    '-video_track_timescale',
    String(frameRate * 1000)
  ]
}

/** 中间片段纯视频，不再把每段的 AAC priming、B 帧重排序延迟串进时间轴。 */
async function renderSegment(
  clip: ResolvedClip | null,
  startFrame: number,
  frames: number,
  { width, height, frameRate }: RenderOptions,
  path: string
): Promise<void> {
  throwIfCancelled()
  const args: string[] = []
  const filters: string[] = []
  if (!clip) {
    args.push('-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=${frameRate}`)
  } else if (clip.kind === 'image') {
    // GIF 用自身帧时长，gif 解复用器不接受 image2 的 -loop / -framerate 参数。
    if (extname(clip.sourcePath).toLowerCase() === '.gif') {
      args.push('-stream_loop', '-1', '-i', clip.sourcePath)
      filters.push(`fps=fps=${frameRate}:start_time=0:round=up`)
    } else {
      args.push('-loop', '1', '-framerate', String(frameRate), '-i', clip.sourcePath)
    }
  } else {
    // 保留入点前的一小段，fps 取目标采样点上最后一帧而不是提前跳到下一帧。
    const sourceTime = (clip.inMs - clip.startMs) / 1000 + startFrame / frameRate
    const seek = Math.max(0, sourceTime - 1)
    args.push('-ss', seek.toFixed(6), '-i', clip.sourcePath)
    filters.push(
      'tpad=stop_mode=clone:stop_duration=1',
      `setpts=PTS-${(sourceTime - seek).toFixed(9)}/TB`,
      `fps=fps=${frameRate}:start_time=0:round=up`
    )
  }
  if (clip) {
    filters.push(
      `scale=w='max(2,trunc(min(${width},${height}*dar)/2)*2)':h='max(2,trunc(min(${height},${width}/dar)/2)*2)'`,
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`
    )
  }
  filters.push('setsar=1', 'format=yuv420p')
  args.push(
    '-map',
    '0:V:0',
    '-an',
    '-vf',
    filters.join(','),
    '-frames:v',
    String(frames),
    ...videoCodecArgs(frameRate),
    '-y',
    path
  )
  await runFfmpeg(args, { totalMs: (frames * 1000) / frameRate })
}

/** 成片必须真有目标尺寸/帧数/帧率/音频且起始于零，不把有文件、但丢帧或静态尾巴的产物登记成功。 */
async function verifyOutput(
  outputPath: string,
  target: RenderOptions,
  frameCount: number,
  durationMs: number
): Promise<number> {
  const stdout = await runProcess(
    resolveFfprobeBinary(),
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration:stream=codec_type,width,height,avg_frame_rate,nb_frames,start_time,duration',
      '-of',
      'json',
      outputPath
    ],
    FFPROBE_MISSING_HINT,
    { captureStdout: true, timeoutMs: 30_000 }
  )
  const info = JSON.parse(stdout) as {
    format?: { duration?: string }
    streams?: Array<Record<string, string | number>>
  }
  const video = info.streams?.find((stream) => stream.codec_type === 'video')
  const audio = info.streams?.find((stream) => stream.codec_type === 'audio')
  const [num, den] = String(video?.avg_frame_rate).split('/').map(Number)
  const actual = Math.round(Number(info.format?.duration) * 1000)
  if (
    !video ||
    !audio ||
    video.width !== target.width ||
    video.height !== target.height ||
    Number(video.nb_frames) !== frameCount ||
    num / den !== target.frameRate ||
    Number(video.start_time) !== 0 ||
    Number(audio.start_time) !== 0 ||
    !(Math.abs(Number(audio.duration) * 1000 - durationMs) <= 22) ||
    !(Math.abs(actual - durationMs) <= Math.ceil(1000 / target.frameRate))
  ) {
    throw new TimelineRenderError(
      '成片画面、帧率或音频时长与时间线不一致，已停止登记，请检查源素材'
    )
  }
  return actual
}

/** concat 清单使用绝对路径；单引号需按 demuxer 语法转义。 */
function concatEntry(path: string): string {
  return `file '${path.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`
}

function emitProgress(input: TimelineComposeInput, progress: ComposeProgress): void {
  try {
    input.onProgress?.(progress)
  } catch {
    // 进度订阅方异常不能改变合成结果（与「日志失败不改变业务结果」同一原则）。
  }
}

/**
 * 将字幕列表渲染为透明 PNG 序列，并生成 FFmpeg concat demuxer 清单。
 * 单流叠加避免多条字幕撑爆命令行长度与 filter_complex 复杂度，且像素级对齐预览。
 */
async function prepareSubtitleOverlayConcat(
  subtitles: readonly TimedSubtitleItem[],
  totalDurationMs: number,
  width: number,
  height: number,
  frameRate: number,
  tempDir: string
): Promise<string | null> {
  const slices = sliceSubtitleIntervals(subtitles, totalDurationMs)
  if (slices.length === 0 || slices.every((s) => s.items.length === 0)) return null

  await ensureCanvasFontsRegistered()
  const { createCanvas } = await import('@napi-rs/canvas')
  const subsDir = join(tempDir, 'subs')
  await mkdir(subsDir, { recursive: true })

  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d') as unknown as SubtitleCanvas2D & {
    clearRect(x: number, y: number, w: number, h: number): void
  }

  // 全透明空白帧：所有无字幕区间共用这一张图
  ctx.clearRect(0, 0, width, height)
  const blankPath = join(subsDir, 'blank.png')
  await writeFile(blankPath, canvas.toBuffer('image/png'))

  const lines: string[] = []
  let lastPath = blankPath
  let frameIdx = 0

  for (const slice of slices) {
    if (isMediaCancelled()) throw new Error(CANCELLED_REASON)
    // 静态 PNG 缺省时间基为 25fps，会提前出现或晚消失，必须使用与主画面相同的帧网格。
    const first = frameAtOrAfter(slice.startMs, frameRate)
    const until = frameAtOrAfter(slice.endMs, frameRate)
    if (until === first) continue
    const micros = Math.round((until * 1e6) / frameRate) - Math.round((first * 1e6) / frameRate)
    let filePath = blankPath
    if (slice.items.length > 0) {
      ctx.clearRect(0, 0, width, height)
      for (const item of slice.items) {
        drawSubtitleOnCanvas(ctx, item.text, item.style, width, height)
      }
      filePath = join(subsDir, `sub-${String(frameIdx++).padStart(4, '0')}.png`)
      await writeFile(filePath, canvas.toBuffer('image/png'))
    }
    lines.push(concatEntry(filePath))
    lines.push(`option framerate ${frameRate}`)
    lines.push(`duration ${(micros / 1e6).toFixed(6)}`)
    lastPath = filePath
  }
  // FFmpeg concat demuxer 惯例：末尾重复最后一条 file 以确保其 duration 生效。
  lines.push(concatEntry(lastPath), `option framerate ${frameRate}`)

  const concatPath = join(subsDir, 'subs.txt')
  await writeFile(concatPath, `${lines.join('\n')}\n`, 'utf8')
  return concatPath
}
