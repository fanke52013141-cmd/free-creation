// 即梦 CLI 的纯协议层：子命令组装与 stdout 结果归一化。
//
// 刻意不依赖进程、文件、数据库或 Electron，因此：
//   1. main 侧只有一份实现（gateway/dreamina-cli.ts 负责 spawn 与落盘）；
//   2. 参数组装可以被单测直接覆盖，不需要真的起子进程、也不消耗额度。

import {
  DREAMINA_IMAGE_RATIOS,
  DREAMINA_VIDEO_RATIOS,
  dreaminaImageProfile,
  dreaminaVideoProfile,
  dreaminaUnsupportedModelMessage
} from './dreamina-models'

export class DreaminaCliError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'DreaminaCliError'
    this.code = code
  }
}

export interface DreaminaImageArgs {
  modelId: string
  prompt: string
  ratio?: string
  /** CLI 该参数必填；调用方必须给出能力表里的合法档位。 */
  resolution: string
  /** 已解析成本地绝对路径的参考图；空数组表示文生图。 */
  referencePaths: string[]
}

export interface DreaminaVideoArgs {
  modelId: string
  mode: 'text' | 'first-frame' | 'first-last-frame' | 'reference'
  prompt: string
  resolution: string
  ratio?: string
  duration?: number
  firstFramePath?: string
  lastFramePath?: string
  referenceImagePaths?: string[]
  referenceVideoPaths?: string[]
  referenceAudioPaths?: string[]
}

/** 不传递 image_url / video_url：这些是预览地址，不能替代正式产物。 */
export interface DreaminaTaskState {
  status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'
  error?: string
  estimatedSeconds?: number
}

function invalid(message: string): never {
  throw new DreaminaCliError('INVALID_INPUT', message)
}

function requirePrompt(prompt: string, optional = false): void {
  if (typeof prompt !== 'string' || prompt.includes('\0') || (!optional && !prompt.trim()))
    invalid('请填写有效的即梦提示词')
}

function requirePath(path: string): void {
  if (typeof path !== 'string' || !path.trim() || /[\0\r\n]/.test(path))
    invalid('即梦引用的本地媒体文件路径无效')
}

function validateSelection(value: string, allowed: readonly string[], label: string): void {
  if (!allowed.includes(value)) invalid(`即梦当前模型的${label}仅支持 ${allowed.join(' / ')}`)
}

/** --images 是 pflag 的 StringSlice（CSV），与多参考的 StringArray 不同。 */
function imagePathArg(path: string): string {
  requirePath(path)
  return /[,"]/.test(path) ? '"' + path.replace(/"/g, '""') + '"' : path
}

/** 现有画布一次提交只对应一张图；不要代用户扩张为 CLI 的 1–10 张批量生成。 */
export function buildImageArgs(req: DreaminaImageArgs): string[] {
  const model = dreaminaImageProfile(req.modelId)
  if (!model) invalid(dreaminaUnsupportedModelMessage(req.modelId))
  requirePrompt(req.prompt)
  validateSelection(req.resolution, model.resolutions, '清晰度')
  if (req.ratio !== undefined) validateSelection(req.ratio, DREAMINA_IMAGE_RATIOS, '画幅')
  if (req.referencePaths.length > model.maxReferenceImages)
    invalid(model.maxReferenceImages === 0 ? '即梦此模型只支持文生图' : '即梦最多支持 10 张参考图')
  const args = [
    req.referencePaths.length ? 'image2image' : 'text2image',
    `--prompt=${req.prompt}`,
    `--model_version=${model.id}`,
    `--resolution_type=${req.resolution}`,
    '--generate_num=1',
    '--session=0',
    '--poll=0'
  ]
  if (req.ratio) args.push(`--ratio=${req.ratio}`)
  for (const path of req.referencePaths) args.push(`--images=${imagePathArg(path)}`)
  return args
}

/** 新入口为多参考和首尾帧；保留历史文生视频和单首帧请求，不能静默丢弃任一输入。 */
export function buildVideoArgs(args: DreaminaVideoArgs): string[] {
  const model = dreaminaVideoProfile(args.modelId)
  if (!model) invalid(dreaminaUnsupportedModelMessage(args.modelId))
  requirePrompt(args.prompt, args.mode === 'reference')
  validateSelection(args.resolution, model.resolutions, '清晰度')
  if (args.ratio !== undefined) validateSelection(args.ratio, DREAMINA_VIDEO_RATIOS, '画幅')
  if (
    args.duration !== undefined &&
    (!Number.isInteger(args.duration) ||
      args.duration < model.minDuration ||
      args.duration > model.maxDuration)
  )
    invalid(`即梦当前模型的视频时长应为 ${model.minDuration}–${model.maxDuration} 整秒`)
  const images = args.referenceImagePaths ?? []
  const videos = args.referenceVideoPaths ?? []
  const audios = args.referenceAudioPaths ?? []
  const total = images.length + videos.length + audios.length
  const framesMode = args.mode === 'first-frame' || args.mode === 'first-last-frame'
  if (args.mode !== 'reference' && total) invalid('参考素材只能用于即梦多参考模式')
  if (!framesMode && (args.firstFramePath || args.lastFramePath))
    invalid('请勿混用即梦首尾帧和其他模式')
  const common = [
    `--model_version=${model.id}`,
    `--video_resolution=${args.resolution}`,
    '--session=0',
    '--poll=0'
  ]
  let command: string[]
  switch (args.mode) {
    case 'text':
      if (!model.supportsText) invalid('即梦此视频模型需要首帧图片')
      command = ['text2video', `--prompt=${args.prompt}`, ...common]
      break
    case 'first-frame':
      if (!args.firstFramePath || args.lastFramePath) invalid('单首帧模式只接受一张首帧图片')
      requirePath(args.firstFramePath)
      command = [
        'image2video',
        `--image=${args.firstFramePath}`,
        `--prompt=${args.prompt}`,
        ...common
      ]
      break
    case 'first-last-frame':
      if (!model.supportsFirstLastFrames) invalid('即梦此视频模型只支持单张首帧图片')
      if (!args.firstFramePath || !args.lastFramePath) invalid('首尾帧模式需要首帧与尾帧两张图片')
      requirePath(args.firstFramePath)
      requirePath(args.lastFramePath)
      command = [
        'frames2video',
        `--first=${args.firstFramePath}`,
        `--last=${args.lastFramePath}`,
        `--prompt=${args.prompt}`,
        ...common
      ]
      break
    case 'reference': {
      if (!model.supportsReference) invalid('即梦此视频模型不支持多参考')
      if (!total) invalid('即梦多参考至少需要一份素材')
      if (model.requiresVisual && !images.length && !videos.length)
        invalid('即梦此视频模型至少需要 1 张图片或 1 段视频')
      if (
        images.length > model.maxReferenceImages ||
        videos.length > model.maxReferenceVideos ||
        audios.length > model.maxReferenceAudios ||
        total > model.maxReferenceTotal
      )
        invalid(
          `即梦此模型至多使用 ${model.maxReferenceImages} 张图、${model.maxReferenceVideos} 段视频、${model.maxReferenceAudios} 段音频，合计不超过 ${model.maxReferenceTotal} 份`
        )
      command = ['multimodal2video']
      for (const [flag, paths] of [
        ['image', images],
        ['video', videos],
        ['audio', audios]
      ] as const) {
        for (const path of paths) {
          requirePath(path)
          command.push(`--${flag}=${path}`)
        }
      }
      if (args.prompt) command.push(`--prompt=${args.prompt}`)
      command.push(...common)
      break
    }
    default:
      invalid('即梦不支持该视频生成模式')
  }
  // 2.5 禁止显式 --ratio；1.x 只允许与首帧一致。均交给 CLI 从首帧推断。
  if (!(framesMode && model.frameRatioDerived) && args.ratio) command.push(`--ratio=${args.ratio}`)
  if (args.duration !== undefined) command.push(`--duration=${args.duration}`)
  return command
}

/** 只白名单映射可公开的原因；fail_reason 可能回显 URL、素材路径、命令或凭据。 */
export function dreaminaFailureMessage(reason: unknown): string {
  if (typeof reason !== 'string') return '即梦生成失败，请在即梦端查看任务详情'
  if (/AigcComplianceConfirmationRequired/.test(reason))
    return '该模型首次使用需要先在即梦网页端完成授权'
  if (/ExceedConcurrencyLimit|并发上限/.test(reason)) return '即梦并发已达上限，请等待其他任务结束'
  if (/额度不足|积分不足|insufficient.credit/i.test(reason)) return '额度不足'
  if (/审核|违禁|内容违规/.test(reason)) return '即梦内容审核未通过'
  return '即梦生成失败，请在即梦端查看任务详情'
}

/**
 * gen_status=success 仅代表可用 query_result --download_dir 提取正式产物。
 * JSON 内可以没有预览 URL；未匹配的通用 status / 业务错误不应误判上游终态。
 */
export function classifyDreaminaTask(data: Record<string, unknown>): DreaminaTaskState {
  const status = String(data.gen_status ?? '')
    .trim()
    .toLowerCase()
  if (status === 'success') return { status: 'succeeded' }
  if (status === 'fail' || status === 'failed')
    return { status: 'failed', error: dreaminaFailureMessage(data.fail_reason ?? data.error) }
  if (status === 'cancelled' || status === 'canceled') return { status: 'cancelled' }
  if (['querying', 'running', 'queued', 'pending'].includes(status)) {
    const estimate = data.estimated_remaining_seconds
    return typeof estimate === 'number' && Number.isFinite(estimate) && estimate > 0
      ? { status: 'running', estimatedSeconds: estimate }
      : { status: 'running' }
  }
  return { status: 'unknown' }
}

// ── OAuth 设备流登录 ────────────────────────────────────────────────

export interface DreaminaLoginMaterialResult {
  status: 'already' | 'pending' | 'failed'
  verificationUri?: string
  userCode?: string
  deviceCode?: string
  expiresAt?: string
  message: string
}

/**
 * 解析 `dreamina login --headless` 的文本输出。
 *
 * 已登录时 CLI 不打印设备流材料，只说"已复用当前本地 OAuth 登录态"——这种情况必须
 * 单独识别，否则面板会白等一轮轮询。
 */
export function parseLoginMaterial(raw: string): DreaminaLoginMaterialResult {
  const text = raw.trim()
  if (!text) return { status: 'failed', message: '即梦 CLI 未返回登录材料' }
  const readField = (key: string): string | undefined => {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed.toLowerCase().startsWith(`${key}:`)) continue
      const value = trimmed.slice(trimmed.indexOf(':') + 1).trim()
      if (value) return value
    }
    return undefined
  }
  const deviceCode = readField('device_code')
  const verificationUri = readField('verification_uri')
  const userCode = readField('user_code')
  const expiresAt = readField('expires_at')
  if (deviceCode && (verificationUri || userCode)) {
    return {
      status: 'pending',
      ...(verificationUri ? { verificationUri } : {}),
      ...(userCode ? { userCode } : {}),
      deviceCode,
      ...(expiresAt ? { expiresAt } : {}),
      message: '请在浏览器中完成授权'
    }
  }
  // 没有设备码但提示已复用登录态：视为已登录，不需要用户再授权。
  if (/已复用当前本地\s*OAuth|已登录/i.test(text))
    return { status: 'already', message: '本机已有有效登录态' }
  return { status: 'failed', message: '无法识别即梦授权结果' }
}

/**
 * 解析 `dreamina login checklogin --poll=0` 的结论。
 *
 * 授权未完成时的措辞未在 CLI 文档里固定，因此未知非零退出按"仍在等待"处理，
 * 由面板按 expires_at 兜底停止；只有已知的终态错误（过期、无效）才立即结束轮询。
 */
export function classifyLoginCheck(
  raw: string,
  exitCode: number | null
): { status: 'pending' | 'success' | 'expired' | 'failed'; message: string } {
  const text = raw.trim()
  if (exitCode === 0) return { status: 'success', message: '登录成功' }
  if (/已过期|过期|expired/i.test(text))
    return { status: 'expired', message: '授权已过期，请重新点击「登录即梦」' }
  if (/无效|失败|错误|invalid|denied|拒绝/i.test(text))
    return { status: 'failed', message: '登录检查失败' }
  if (/尚未授权|等待授权|未完成授权|authorization_pending|slow_down/i.test(text))
    return { status: 'pending', message: '浏览器中尚未完成授权' }
  return { status: 'pending', message: '等待浏览器授权' }
}
