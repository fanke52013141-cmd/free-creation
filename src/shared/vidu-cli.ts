import type { VideoGenerationMode } from './types'
import {
  VIDU_DEFAULT_GIF_PRESET,
  VIDU_GIF_PRESETS,
  VIDU_IMAGE_MAX_PROMPT_CHARS,
  VIDU_IMAGE_MAX_REFERENCES,
  VIDU_HAPPYWAN,
  VIDU_Q2_PRO_MODEL,
  VIDU_Q3_MODEL,
  VIDU_Q4_MODEL,
  VIDU_WAN_3,
  isViduImage26,
  viduImageRawModel,
  viduModelLabel,
  viduVideoProfile
} from './vidu-models'

export {
  VIDU_Q3_MODEL,
  VIDU_Q4_MODEL,
  VIDU_RATIOS,
  VIDU_RESOLUTIONS,
  VIDU_VIDEO_MODELS as VIDU_MODELS
} from './vidu-models'

export const VIDU_BASE_URL = 'https://service.vidu.cn'

export class ViduCliError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'ViduCliError'
  }
}

export function validateViduBaseURL(value: string): string {
  const normalized = value.trim().replace(/\/+$/, '')
  if (![VIDU_BASE_URL, 'https://service.vidu.com'].includes(normalized))
    throw new ViduCliError(
      'INVALID_INPUT',
      'Vidu 地址必须为 https://service.vidu.cn 或 https://service.vidu.com'
    )
  return normalized
}

function invalid(message: string): never {
  throw new ViduCliError('INVALID_INPUT', message)
}

function checkedPrompt(raw: string, limit: number): string {
  const prompt = typeof raw === 'string' ? raw.trim() : ''
  if (!prompt || prompt.includes('\0')) invalid('请输入有效的 Vidu 提示词')
  if (Array.from(prompt).length > limit) invalid(`当前模型的提示词不能超过 ${limit} 个字符`)
  return prompt
}

function referenceArgs(kind: 'image' | 'audio' | 'video', paths: string[]): string[] {
  return paths.map((path) => {
    if (typeof path !== 'string' || !path.trim() || path.includes('\0'))
      invalid('Vidu 参考素材路径无效')
    // One argv entry per reference. No shell interpolation or comma splitting.
    return `--${kind}=${path}`
  })
}

export interface ViduImageArgs {
  modelId: string
  prompt: string
  resolution?: string
  ratio?: string
  referencePaths: string[]
  outputFormat?: 'png' | 'gif'
  gifPreset?: (typeof VIDU_GIF_PRESETS)[number]
}

export function buildViduImageArgs(input: ViduImageArgs): string[] {
  const raw = viduImageRawModel(input.modelId)
  if (!raw) throw new ViduCliError('VIDU_MODEL_UNSUPPORTED', '请选择 Vidu CLI 支持的图片模型')
  const prompt = checkedPrompt(input.prompt, VIDU_IMAGE_MAX_PROMPT_CHARS)
  if (input.referencePaths.length > VIDU_IMAGE_MAX_REFERENCES)
    invalid(`Vidu 生图最多支持 ${VIDU_IMAGE_MAX_REFERENCES} 张直接参考图`)

  // The image download pipeline validates raster bytes; never request active SVG.
  const format = input.outputFormat ?? 'png'
  const gif = format === 'gif'
  const image26 = isViduImage26(input.modelId)
  if (format !== 'png' && (!image26 || !gif)) invalid('当前 Vidu 模型不支持该图片输出格式')
  if (input.gifPreset !== undefined && (!gif || !VIDU_GIF_PRESETS.includes(input.gifPreset)))
    invalid('请选择 Image 2.6 支持的 GIF 档位')
  const resolution =
    input.resolution === undefined || input.resolution === '1k' ? '1080p' : input.resolution
  if (!['1080p', '2k', '4k'].includes(resolution)) invalid('Vidu 生图仅支持 1K（1080p）、2K、4K')
  const ratio = input.ratio ?? (gif ? '1:1' : 'auto')
  if (gif && (resolution !== '1080p' || ratio !== '1:1'))
    invalid('Image 2.6 GIF 要求 1:1 画幅和 1K（1080p）参数')
  if (ratio !== 'auto') {
    const [width, height] = ratio.split(':').map(Number)
    const value = width / height
    if (
      !/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(ratio) ||
      !Number.isFinite(value) ||
      value <= 0 ||
      (raw === '3.1' && (value < 0.1 || value > 10))
    )
      invalid('当前 Vidu 生图模型不支持该画幅')
  }
  return [
    'task',
    'submit',
    '--type',
    input.referencePaths.length ? 'reference2image' : 'text2image',
    '--model-version',
    raw,
    `--prompt=${prompt}`,
    '--resolution',
    resolution,
    '--aspect-ratio',
    ratio,
    '--schedule-mode',
    'normal',
    '--sample-count',
    '1',
    ...(image26 ? ['--output-format', format] : []),
    ...(gif ? ['--gif-preset', input.gifPreset ?? VIDU_DEFAULT_GIF_PRESET] : []),
    ...referenceArgs('image', input.referencePaths)
  ]
}

export interface ViduVideoArgs {
  modelId: string
  mode: VideoGenerationMode
  prompt: string
  duration: number
  resolution: string
  ratio?: string
  imagePaths: string[]
  videoPaths?: string[]
  audioPaths?: string[]
  generateAudio?: boolean
}

const taskTypes: Record<VideoGenerationMode, string> = {
  text: 'text2video',
  'first-frame': 'img2video',
  'first-last-frame': 'headtailimg2video',
  reference: 'character2video'
}

export function buildViduVideoArgs(input: ViduVideoArgs): string[] {
  const { modelId, mode, imagePaths, videoPaths = [], audioPaths = [] } = input
  const profile = viduVideoProfile(modelId, mode)
  if (!profile) throw new ViduCliError('VIDU_MODEL_UNSUPPORTED', '请选择 Vidu CLI 支持的视频模型')
  const label = viduModelLabel(modelId)
  if (!profile.modes.includes(mode)) invalid(`${label} 不支持当前视频模式，请选择多参考或更换模型`)
  const prompt = checkedPrompt(input.prompt, profile.maxPromptChars ?? 5000)
  if (!profile.durations.includes(input.duration)) invalid(`${label} 不支持当前视频时长`)
  if (!profile.resolutions.includes(input.resolution)) invalid(`${label} 不支持当前清晰度`)
  if (input.ratio !== undefined && !profile.ratios.includes(input.ratio))
    invalid(`${label} 不支持当前画幅`)
  if (
    input.generateAudio !== undefined &&
    (!profile.supportsGeneratedAudio || typeof input.generateAudio !== 'boolean')
  )
    invalid(`${label} 不支持切换生成音频`)

  const images = imagePaths.length
  const videos = videoPaths.length
  const audios = audioPaths.length
  const total = images + videos + audios
  if (mode === 'reference') {
    if (!total) invalid(`${label} 多参考模式至少需要一份素材`)
    if (profile.requiresVisualReference && !images && !videos)
      invalid(`${label} 多参考模式至少需要一张图片或一段视频`)
    if (
      images > profile.maxReferenceImages ||
      videos > profile.maxReferenceVideos ||
      audios > profile.maxReferenceAudios ||
      total > (profile.maxReferenceTotal ?? Infinity)
    )
      invalid(
        `${label} 最多支持 ${profile.maxReferenceImages} 张图片、${profile.maxReferenceVideos} 段视频、${profile.maxReferenceAudios} 段音频，共 ${profile.maxReferenceTotal} 份素材`
      )
  } else {
    if (videos || audios) invalid('首尾帧、首帧和纯文本模式不能附带音视频参考')
    if (mode === 'first-last-frame' && images !== 2) invalid('Vidu 首尾帧需要按顺序连接 2 张图片')
    if (mode === 'first-frame' && images !== 1) invalid('Vidu 首帧生视频需要 1 张图片')
    if (mode === 'text' && images) invalid('Vidu 文生视频不能连接图片')
  }

  // Preserve existing Q3 requests. Only add a required single-frame variant
  // elsewhere: transition can affect billing even when the engine ignores it.
  const transition =
    modelId === VIDU_Q3_MODEL && mode !== 'text'
      ? 'pro'
      : mode === 'first-frame' && modelId === '3.1'
        ? 'pro'
        : mode === 'first-frame' && modelId === '3.0'
          ? 'stable'
          : undefined
  return [
    'task',
    'submit',
    '--type',
    taskTypes[mode],
    '--model-version',
    modelId,
    `--prompt=${prompt}`,
    '--duration',
    String(input.duration),
    '--resolution',
    input.resolution,
    ...(profile.frameRatioDerived ? [] : ['--aspect-ratio', input.ratio ?? profile.defaultRatio]),
    ...(transition ? ['--transition', transition] : []),
    ...(input.generateAudio === undefined ? [] : [`--with-audio=${input.generateAudio}`]),
    '--schedule-mode',
    'normal',
    '--sample-count',
    '1',
    '--codec',
    'h264',
    // Official task submit serializes prompt, then images, audio, video in this order.
    ...referenceArgs('image', imagePaths),
    ...referenceArgs('audio', audioPaths),
    ...referenceArgs('video', videoPaths)
  ]
}

/**
 * Match v0.2.47 src/commands/tasks.rs: HappyWan sums integer milliseconds;
 * other models round each clip individually. Audio and video never share the
 * same budget. Q2 Pro is checked here because the server may omit whole inputs.
 */
export function validateViduClipDurations(
  input: Pick<ViduVideoArgs, 'modelId' | 'duration' | 'imagePaths'>,
  kind: 'audio' | 'video',
  milliseconds: number[]
): void {
  if (!milliseconds.length) return
  const { modelId } = input
  const spec = viduVideoProfile(modelId, 'reference')
  if (!spec || milliseconds.some((ms) => !Number.isFinite(ms) || ms <= 0))
    invalid('Vidu 无法确认参考素材的时长')
  const raw = milliseconds.map((ms) => Math.round(ms))
  if (modelId === VIDU_Q2_PRO_MODEL) {
    const total = raw.reduce((a, b) => a + b, 0)
    if (input.imagePaths.length * 1000 + total > 12_000)
      invalid('Vidu Q2 Pro 的参考图片张数与参考视频总秒数之和不能超过 12')
    return
  }
  const seconds = raw.map((ms) => Math.round(ms / 1000))
  if (modelId === VIDU_Q4_MODEL) {
    if (seconds.some((s) => s < 1 || s > 16)) invalid('Vidu Q4 单段参考音频须为 1–16 秒')
    return
  }
  const clips = modelId === VIDU_HAPPYWAN ? raw : seconds
  const unit = modelId === VIDU_HAPPYWAN ? 1000 : 1
  const minimum =
    modelId === VIDU_WAN_3 && kind === 'audio' ? 0 : (spec.minReferenceDuration ?? 0) * unit
  const limit = (spec.maxReferenceDuration ?? 0) * unit
  const total = clips.reduce((a, b) => a + b, 0)
  if (clips.some((clip) => clip < minimum) || total > limit)
    invalid(viduModelLabel(modelId) + '：' + (spec.referenceBudgetNote ?? '请检查参考音视频时长'))
  if (modelId === VIDU_WAN_3 && kind === 'video' && total + input.duration > 30)
    invalid('Wan 3 参考视频总时长与输出时长之和不能超过 30 秒')
}

export function parseViduOutput(raw: string): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(raw.trim())
    if (data && typeof data === 'object' && !Array.isArray(data))
      return data as Record<string, unknown>
  } catch {
    /* Never return raw stdout: it may contain prompts, credentials or signed URLs. */
  }
  throw new ViduCliError(
    'VIDU_BAD_OUTPUT',
    'Vidu CLI 返回了无法解析的结果，请核对原任务，避免重复提交'
  )
}

export function classifyViduTask(data: Record<string, unknown>): {
  status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'
  url?: string
  error?: string
} {
  if (data.state === 'success') {
    const creations = Array.isArray(data.creations) ? data.creations : []
    const first = creations[0] as Record<string, unknown> | undefined
    for (const url of [first?.nomark_uri, first?.download_uri, first?.uri]) {
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) continue
      try {
        const target = new URL(url)
        if (target.hostname && !target.username && !target.password)
          return { status: 'succeeded', url }
      } catch {
        // A malformed preferred link should not hide another valid creation URL.
      }
    }
    return { status: 'unknown' }
  }
  if (data.state === 'failed')
    return { status: 'failed', error: 'Vidu 远端生成失败，请查看任务状态' }
  if (data.state === 'canceled' || data.state === 'cancelled') return { status: 'cancelled' }
  if (['created', 'queueing', 'queued', 'processing', 'running'].includes(String(data.state)))
    return { status: 'running' }
  // 文档之外的状态值（或暂时缺 state 的响应）按仍在运行处理：任务已在上游计费运行，
  // 误判成 unknown 会立刻终止轮询，远端成功后本地再也取不回结果（Vidu Q4 实测踩坑）。
  return { status: 'running' }
}
