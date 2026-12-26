import {
  isRelayImageBase,
  isRelayImageCropAspectRatio,
  isRelayImageModel,
  RELAY_IMAGE_CROP_SIZES,
  type RelayImageCropAspectRatio
} from './relay-image'
import type { ProviderSpecId, ProviderSummary } from './types'
import { isToapisImageRoute, TOAPIS_GEMINI_FLASH_IMAGE, TOAPIS_GPT_IMAGE_VIP } from './toapis-image'
import { parseRetryConfig } from './engine/retry'
import { DREAMINA_IMAGE_RATIOS, dreaminaImageProfile } from './dreamina-models'
import {
  isViduImageModel,
  viduImageFormats,
  VIDU_IMAGE_MAX_PROMPT_CHARS,
  VIDU_IMAGE_MAX_REFERENCES,
  VIDU_DEFAULT_GIF_PRESET,
  VIDU_GIF_PRESETS
} from './vidu-models'

export type ImageOutputFormat = 'png' | 'gif'
export type ImageGifPreset = (typeof VIDU_GIF_PRESETS)[number]

/** 图片生成的稳定配置；比例是用户意图，尺寸是当前模型的实际落点。 */
export type ImageResolution = '1k' | '1.5k' | '2k' | '4k'

export const ALL_IMAGE_ASPECT_RATIOS = [
  'auto',
  '1:1',
  '3:2',
  '2:3',
  '4:3',
  '3:4',
  '5:4',
  '4:5',
  '16:9',
  '9:16',
  '2:1',
  '1:2',
  '21:9',
  '9:21'
] as const

export type ImageAspectRatio = (typeof ALL_IMAGE_ASPECT_RATIOS)[number]

/** 生图节点对 ToAPIS 图像模型暴露的常用画幅及优先顺序。 */
export const IMAGE_GENERATION_ASPECT_RATIOS: readonly ImageAspectRatio[] = [
  '16:9',
  '9:16',
  '1:1',
  '21:9',
  '4:3',
  '3:4'
]

/** 读回存量配置时的取值域判定：P 图的比例不再有第二份清单，所以只能按这份全集校验。 */
export function isImageAspectRatio(value: unknown): value is ImageAspectRatio {
  return typeof value === 'string' && (ALL_IMAGE_ASPECT_RATIOS as readonly string[]).includes(value)
}

/** 网关提交驱动：OpenAI Images 兼容 / TOAPIS 异步任务 / OpenRouter chat 生图 / 即梦或 Vidu 本机 CLI。 */
export type ImageGatewayDriver =
  'relay-text-images' | 'openai-images' | 'toapis-task' | 'openrouter-chat' | 'dreamina-cli' | 'vidu-cli'

/** 参考图提交方式：二进制内联 / 先上传供应商换 URL / chat 消息内联 data URL / 本机文件路径。 */
export type ImageReferenceMode = 'binary' | 'upload-url' | 'chat-inline' | 'local-path'

export interface ImageSizeOption {
  value: string
  label: string
  ratio: ImageAspectRatio
}

export interface ImageCapabilities {
  ratios: ImageAspectRatio[]
  outputFormats?: ImageOutputFormat[]
  gifPresets?: ImageGifPreset[]
  sizeOptions: ImageSizeOption[]
  supportsSeed: boolean
  supportsReferenceImages: boolean
  maxReferenceImages: number
  /** 供应商是否已确认接受独立 aspectRatio 参数；否则仅按已知尺寸映射。 */
  forwardsAspectRatio: boolean
  /** 分辨率档位；空数组表示供应商不支持：UI 隐藏且请求不携带。 */
  resolutions: ImageResolution[]
  /**
   * 缺省档位。只由"该参数为必填"的供应商（即梦 CLI 的 --resolution_type）声明；
   * 其余供应商留空以保持历史行为——用户没选就不发送，避免改变既有默认出图档位。
   */
  defaultResolution?: ImageResolution
  /** OpenAI Images SDK 驱动固定携带 quality: 'low'；ToAPIS VIP 由任务驱动按模型显式发送 low。 */
  supportsQuality: boolean
  /** 供应商是否接受 background: 'transparent'；关闭时 UI 隐藏且请求不携带该字段。 */
  supportsTransparentBackground: boolean
  /** 文档化的提示词字符上限；未文档化时留空，不做臆测性拦截。 */
  maxPromptChars?: number
  /**
   * 同步生图（OpenAI Images 驱动）等待完整响应的上限，毫秒。
   * 未声明时沿用网关默认 4 分钟；中转站兼容驱动放宽到 10 分钟——
   * GPT Image 级模型经中转排队常见 5-8 分钟，4 分钟硬顶会中止供应商仍在
   * 生成（可能已计费）的请求，导致「等待超过 4 分钟」假失败。
   */
  syncWaitTimeoutMs?: number
  driver: ImageGatewayDriver
  referenceMode: ImageReferenceMode
}

export interface ImageGenerationConfig {
  /** Reference-dependent templates must not degrade to paid text-only generation. */
  requireReference?: boolean
  featureKey?: string
  modelKey: string
  /** 选中的供应商实例 id；缺省时由 modelKey 反推，再回退默认供应商（ToAPIS 优先）。 */
  providerKey?: string
  size: string
  aspectRatio: ImageAspectRatio
  /** Explicit choice: use the native request size then crop locally to this output ratio. */
  localCropAspectRatio?: RelayImageCropAspectRatio
  outputFormat?: ImageOutputFormat
  gifPreset?: ImageGifPreset
  /** 分辨率是用户意图；当前供应商不支持时仅不发送，配置保留以便切回。 */
  resolution?: ImageResolution
  /** 透明背景开关；供应商不支持时仅在网关不发送，配置保留以便切回。 */
  background?: 'transparent'
  /** 旧项目配置兼容字段；生图 UI 不再暴露，也不会发送给供应商。 */
  seed?: number
  /** 本次生成的独立图片数量。执行器逐张产出，避免假定所有供应商都支持 n 参数。 */
  count: number
  /** 供应商波动自动重试（W1）；执行器读取，归一化时原样保留。 */
  retry?: { maxRetries: number; backoffMs: number }
}

/** ToAPIS 等既有供应商支持的档位。1.5k 是即梦 5.0Pro 独有的档，不能外溢到它们。 */
const IMAGE_RESOLUTIONS: ImageResolution[] = ['1k', '2k', '4k']

/** 全量档位：仅用于配置校验与成本排序，不代表任何供应商的支持范围。 */
const ALL_IMAGE_RESOLUTIONS: ImageResolution[] = ['1k', '1.5k', '2k', '4k']

/** 分辨率按成本从低到高。默认值只按这个顺序取，不依赖各能力表数组的书写顺序。 */
const IMAGE_RESOLUTION_COST_ORDER: ImageResolution[] = ALL_IMAGE_RESOLUTIONS

/** 该供应商支持范围内最便宜的一档；用户不主动加档就不会增加成本。 */
export function cheapestImageResolution(
  resolutions: ImageResolution[]
): ImageResolution | undefined {
  const rank = (value: ImageResolution): number => {
    const index = IMAGE_RESOLUTION_COST_ORDER.indexOf(value)
    return index === -1 ? IMAGE_RESOLUTION_COST_ORDER.length : index
  }
  return [...resolutions].sort((a, b) => rank(a) - rank(b))[0]
}
const DEFAULT_IMAGE_ASPECT_RATIOS: ImageAspectRatio[] = ['16:9', '3:2', '1:1']

/** TOAPIS gpt-image-2 官方支持的 13 种画幅比例（size 直接提交比例串）。 */
const TOAPIS_RATIOS: ImageAspectRatio[] = [
  '1:1',
  '3:2',
  '2:3',
  '4:3',
  '3:4',
  '5:4',
  '4:5',
  '16:9',
  '9:16',
  '2:1',
  '1:2',
  '21:9',
  '9:21'
]

const AUTO_SIZE_OPTION: ImageSizeOption = { value: 'auto', label: '默认尺寸', ratio: 'auto' }

/**
 * ToAPIS：OpenAI 形态的异步任务端点；size 为比例串，参考图必须先上传换 URL。
 * 提交字段以官方 gpt-image-2 文档为准且是封闭集合：model / prompt(≤32000) / size(比例串) /
 * resolution(1k|2k|4k) / background / n / response_format / reference_images(≤6, 仅 URL)。
 * quality 只存在于 gpt-image-2-vip 与 gpt-image-2-official 两个模型，普通 gpt-image-2 不发送。
 */
const TOAPIS_CAPABILITIES: ImageCapabilities = {
  ratios: ['auto', ...TOAPIS_RATIOS],
  sizeOptions: [
    AUTO_SIZE_OPTION,
    ...TOAPIS_RATIOS.map((ratio) => ({ value: ratio, label: ratio, ratio }))
  ],
  supportsSeed: false,
  supportsReferenceImages: true,
  maxReferenceImages: 6,
  forwardsAspectRatio: false,
  resolutions: IMAGE_RESOLUTIONS,
  supportsQuality: false,
  supportsTransparentBackground: true,
  maxPromptChars: 32000,
  driver: 'toapis-task',
  referenceMode: 'upload-url'
}

// Nano Banana's preview endpoint does not have GPT's resolution, transparency or
// reference-count contract. Do not offer controls the provider cannot honor.
const TOAPIS_GEMINI_RATIOS: ImageAspectRatio[] = [
  '1:1', '3:2', '2:3', '4:3', '3:4', '5:4', '4:5', '16:9', '9:16', '21:9'
]
const TOAPIS_GEMINI_CAPABILITIES: ImageCapabilities = {
  ...TOAPIS_CAPABILITIES,
  ratios: TOAPIS_GEMINI_RATIOS,
  sizeOptions: TOAPIS_GEMINI_RATIOS.map(ratio => ({ value: ratio, label: ratio, ratio })),
  maxReferenceImages: 3,
  resolutions: ['1k'],
  defaultResolution: '1k',
  supportsTransparentBackground: false,
  // The documented limit is tokens, not characters. Don't pretend we can count them.
  maxPromptChars: undefined
}
const TOAPIS_VIP_CAPABILITIES: ImageCapabilities = {
  ...TOAPIS_CAPABILITIES,
  defaultResolution: '1k'
}

/** ChatGPT/OpenAI 官方 images 端点：固定像素尺寸，无 1k/2k/4k 档，质量固定 low。 */
const OPENAI_IMAGE_CAPABILITIES: ImageCapabilities = {
  ratios: ['auto', '1:1', '3:2', '2:3'],
  sizeOptions: [
    AUTO_SIZE_OPTION,
    { value: '1024x1024', label: '1024 × 1024', ratio: '1:1' },
    { value: '1536x1024', label: '1536 × 1024', ratio: '3:2' },
    { value: '1024x1536', label: '1024 × 1536', ratio: '2:3' }
  ],
  supportsSeed: false,
  supportsReferenceImages: true,
  maxReferenceImages: 4,
  forwardsAspectRatio: false,
  resolutions: [],
  supportsQuality: true,
  supportsTransparentBackground: false,
  driver: 'openai-images',
  referenceMode: 'binary'
}

/** OpenRouter 生图走 chat-completions；尺寸类参数待上游验证后再开放（能力表驱动）。 */
const OPENROUTER_IMAGE_CAPABILITIES: ImageCapabilities = {
  ratios: ['auto'],
  sizeOptions: [AUTO_SIZE_OPTION],
  supportsSeed: false,
  supportsReferenceImages: true,
  maxReferenceImages: 4,
  forwardsAspectRatio: false,
  resolutions: [],
  supportsQuality: false,
  supportsTransparentBackground: false,
  driver: 'openrouter-chat',
  referenceMode: 'chat-inline'
}

const SAFE_OPENAI_COMPAT_CAPABILITIES: ImageCapabilities = {
  // 画幅是用户意图；尺寸仍允许交给供应商默认值，避免伪造某个模型的像素能力。
  ratios: ['auto', '1:1', '16:9', '9:16', '4:3', '3:4', '21:9'],
  sizeOptions: [
    AUTO_SIZE_OPTION,
    { value: '1024x1024', label: '1024 × 1024', ratio: '1:1' },
    { value: 'auto', label: '自动尺寸（16:9）', ratio: '16:9' },
    { value: 'auto', label: '自动尺寸（9:16）', ratio: '9:16' },
    { value: 'auto', label: '自动尺寸（4:3）', ratio: '4:3' },
    { value: 'auto', label: '自动尺寸（3:4）', ratio: '3:4' },
    { value: 'auto', label: '自动尺寸（21:9）', ratio: '21:9' }
  ],
  supportsSeed: false,
  supportsReferenceImages: true,
  maxReferenceImages: 4,
  // 由兼容网关透传用户选择；不支持该字段的供应商会回退到默认尺寸。
  forwardsAspectRatio: true,
  resolutions: [],
  supportsQuality: false,
  supportsTransparentBackground: false,
  // 中转站慢模型（GPT Image 2.6 等）经排队常见 5-8 分钟，放宽同步等待上限，
  // 避免 4 分钟硬顶中止供应商仍在生成（可能已计费）的请求。
  syncWaitTimeoutMs: 10 * 60_000,
  driver: 'openai-images',
  referenceMode: 'binary'
}

/** Provider-specific local CLI profiles. Missing IDs never fall back to OpenAI. */
function cliImageCapabilities(
  driver: 'dreamina-cli' | 'vidu-cli',
  ratios: ImageAspectRatio[],
  resolutions: ImageResolution[],
  maxReferenceImages: number
): ImageCapabilities {
  return {
    ratios,
    sizeOptions: ratios.map((ratio) =>
      ratio === 'auto' ? AUTO_SIZE_OPTION : { value: ratio, label: ratio, ratio }
    ),
    supportsSeed: false,
    supportsReferenceImages: maxReferenceImages > 0,
    maxReferenceImages,
    forwardsAspectRatio: true,
    resolutions,
    defaultResolution: cheapestImageResolution(resolutions),
    supportsQuality: false,
    supportsTransparentBackground: false,
    driver,
    referenceMode: 'local-path'
  }
}

export interface ImageCapabilityContext {
  hasReferences?: boolean
  outputFormat?: ImageOutputFormat
}

/** The same provider + immutable model ID drives the node, external API and gateway. */
export function imageCapabilitiesFor(
  specId: ProviderSpecId,
  modelId = '',
  context: ImageCapabilityContext = {}
): ImageCapabilities {
  switch (specId) {
    case 'image-relay-999':
      return {
        ...OPENAI_IMAGE_CAPABILITIES, supportsReferenceImages: false, maxReferenceImages: 0,
        supportsQuality: false, syncWaitTimeoutMs: 360_000, driver: 'relay-text-images',
        ratios: isRelayImageModel(modelId) ? ['1:1', '4:3', '16:9', '9:16', '3:4', '21:9'] : [],
        sizeOptions: [
          { value: '1024x1024', label: '1:1（必要时裁剪）', ratio: '1:1' },
          { value: '1536x1024', label: '4:3（必要时裁剪）', ratio: '4:3' },
          ...Object.entries(RELAY_IMAGE_CROP_SIZES).map(([ratio, value]) => ({
            value,
            ratio: ratio as RelayImageCropAspectRatio,
            label: ratio + '（生成后裁剪）'
          }))
        ]
      }
    case 'toapis':
      if (modelId === TOAPIS_GEMINI_FLASH_IMAGE) return TOAPIS_GEMINI_CAPABILITIES
      if (modelId === TOAPIS_GPT_IMAGE_VIP) return TOAPIS_VIP_CAPABILITIES
      return TOAPIS_CAPABILITIES
    case 'openai':
      return OPENAI_IMAGE_CAPABILITIES
    case 'openrouter':
      return OPENROUTER_IMAGE_CAPABILITIES
    case 'dreamina': {
      const profile = dreaminaImageProfile(modelId)
      return profile
        ? cliImageCapabilities(
            'dreamina-cli',
            [...DREAMINA_IMAGE_RATIOS],
            [...profile.resolutions],
            profile.maxReferenceImages
          )
        : cliImageCapabilities('dreamina-cli', [], [], 0)
    }
    case 'vidu': {
      if (!isViduImageModel(modelId)) return cliImageCapabilities('vidu-cli', [], [], 0)
      const outputFormats = viduImageFormats(modelId)
      const gif = context.outputFormat === 'gif' && outputFormats.includes('gif')
      return {
        ...cliImageCapabilities(
          'vidu-cli',
          gif ? ['1:1'] : [...ALL_IMAGE_ASPECT_RATIOS],
          gif ? ['1k'] : [...IMAGE_RESOLUTIONS],
          VIDU_IMAGE_MAX_REFERENCES
        ),
        maxPromptChars: VIDU_IMAGE_MAX_PROMPT_CHARS,
        outputFormats,
        ...(outputFormats.includes('gif') ? { gifPresets: [...VIDU_GIF_PRESETS] } : {})
      }
    }
    default:
      return SAFE_OPENAI_COMPAT_CAPABILITIES
  }
}

/** Resolve the actual connection, not only its editable protocol preset.
 *  Legacy/custom relay settings summaries retain their original specId.
 *  The exact endpoint's restricted contract must be identical in UI, executor and gateway.
 */
export function imageCapabilitiesForProvider(
  provider: Pick<ProviderSummary, 'specId' | 'baseURL'>,
  modelId = '',
  context: ImageCapabilityContext = {}
): ImageCapabilities {
  return imageCapabilitiesFor(
    isRelayImageBase(provider.baseURL) ? 'image-relay-999'
      : isToapisImageRoute(provider.specId, provider.baseURL, modelId) ? 'toapis' : provider.specId,
    modelId,
    context
  )
}

export interface ImageCapabilityRequest {
  prompt?: string
  resolution?: string
  aspectRatio?: string
  referenceImageCount?: number
  outputFormat?: string
  gifPreset?: string
}

/** Validate the requested intent before applying model defaults or sending any media. */
export function imageCapabilityIssues(
  caps: ImageCapabilities,
  request: ImageCapabilityRequest
): string[] {
  const issues: string[] = []
  const count = request.referenceImageCount ?? 0
  if (!caps.ratios.length) return ['当前图片模型不可用，请重新选择']
  if (caps.maxPromptChars && Array.from(request.prompt?.trim() ?? '').length > caps.maxPromptChars)
    issues.push(`当前图片模型的提示词不能超过 ${caps.maxPromptChars} 个字符`)
  if (count > caps.maxReferenceImages)
    issues.push(
      caps.maxReferenceImages
        ? `当前图片模型最多支持 ${caps.maxReferenceImages} 张参考图，已连接 ${count} 张`
        : '当前图片模型只支持文生图，请移除参考图或切换模型'
    )
  if (
    request.outputFormat !== undefined &&
    !caps.outputFormats?.some((f) => f === request.outputFormat)
  )
    issues.push('当前图片模型不支持所选输出格式')
  if (
    request.gifPreset !== undefined &&
    (request.outputFormat !== 'gif' || !caps.gifPresets?.some((p) => p === request.gifPreset))
  )
    issues.push('动图规格仅适用于支持的 GIF 格式，请核对输出格式和规格')
  if (
    request.outputFormat === 'gif' &&
    ((request.resolution !== undefined && request.resolution !== '1k') ||
      (request.aspectRatio !== undefined && request.aspectRatio !== '1:1'))
  )
    issues.push('GIF 仅支持 1:1 画幅和 1k 档位，请核对所选参数')
  if (request.resolution !== undefined && !caps.resolutions.some((v) => v === request.resolution))
    issues.push('当前图片模型不支持所选分辨率')
  if (request.aspectRatio !== undefined && !caps.ratios.some((v) => v === request.aspectRatio))
    issues.push('当前图片模型不支持所选画幅')
  return issues
}

/**
 * Read unnormalized node settings: a malformed value must not quietly become a
 * provider default. Both manual and externally scheduled runs use this preflight.
 */
export function imageGenerationIssues(
  caps: ImageCapabilities,
  raw: Partial<ImageGenerationConfig> | Record<string, unknown>,
  context: { prompt?: string; referenceImageCount: number; operations?: readonly string[] }
): string[] {
  if (raw.requireReference !== undefined && typeof raw.requireReference !== 'boolean')
    return ['参考图必需标记无效，请检查生图节点配置']
  // A call without prompt checks only configuration, not the materialized inputs.
  if (raw.requireReference === true && context.prompt !== undefined && context.referenceImageCount < 1)
    return ['此生成需要参考图，请先连接并导入图片；未提交生图请求']
  if (caps.driver === 'relay-text-images') {
    if (!caps.ratios.length) return ['此接口没有所选图片模型']
    if (context.referenceImageCount) return ['此接口仅支持文生图，请选择支持参考图的生图模型']
    if (raw.size !== undefined && raw.size !== 'auto' && !caps.sizeOptions.some(s => s.value === raw.size) && !caps.ratios.some(r => r === raw.size))
      return ['此接口只支持 1024×1024 或 1536×1024，不支持 2048 尺寸']
    if (raw.aspectRatio !== undefined && raw.aspectRatio !== 'auto' && !caps.ratios.some(r => r === raw.aspectRatio))
      return ['此接口仅支持 1:1、4:3（必要时裁剪），或明确选择生成后裁剪的常用画幅']
    if (isRelayImageCropAspectRatio(raw.aspectRatio) || isRelayImageCropAspectRatio(raw.size) ||
        raw.localCropAspectRatio !== undefined) {
      // A stored legacy wide/portrait ratio is not consent to crop. Require the
      // exact user-selected target and its native generation size before spending.
      if (!isRelayImageCropAspectRatio(raw.aspectRatio) || raw.localCropAspectRatio !== raw.aspectRatio)
        return ['此画幅需要生成后裁剪，请重新选择画幅确认']
      if (raw.size !== RELAY_IMAGE_CROP_SIZES[raw.aspectRatio])
        return ['本地裁剪画幅与请求尺寸不一致，请重新选择画幅']
    } else {
      // Entries for the two base request sizes intentionally precede cropped aliases.
      const sizeRatio = caps.sizeOptions.find(s => s.value === raw.size)?.ratio ??
        (caps.ratios.some(r => r === raw.size) ? raw.size : undefined)
      if (sizeRatio && raw.aspectRatio && raw.aspectRatio !== 'auto' && raw.aspectRatio !== sizeRatio)
        return ['图片画幅和尺寸不一致，请重新选择画幅']
    }
    if (raw.background || raw.seed !== undefined || raw.resolution) return ['此接口不接受独立的背景、种子或分辨率参数']
    if (raw.outputFormat || raw.gifPreset) return ['此接口固定返回 PNG']
  } else if (raw.localCropAspectRatio !== undefined) {
    return ['本地裁剪仅支持文生图中转站，请重新选择模型或画幅']
  }
  const cli = caps.referenceMode === 'local-path'
  if (!cli && raw.outputFormat === undefined && raw.gifPreset === undefined) return []
  const ratio = raw.aspectRatio ?? (isImageAspectRatio(raw.size) ? raw.size : undefined)
  const issues = imageCapabilityIssues(caps, {
    prompt: context.prompt,
    resolution: raw.resolution as string | undefined,
    aspectRatio: (ratio === 'auto' && caps.driver === 'dreamina-cli' ? undefined : ratio) as
      string | undefined,
    referenceImageCount: context.referenceImageCount,
    outputFormat: raw.outputFormat as string | undefined,
    gifPreset: raw.gifPreset as string | undefined
  })
  if (cli) {
    if (
      context.referenceImageCount &&
      context.operations &&
      !context.operations.includes('image.edit')
    )
      issues.push('此模型尚未验证参考图生成（image.edit），请先在模型设置验证或移除参考图')
    if (
      raw.count !== undefined &&
      (typeof raw.count !== 'number' ||
        !Number.isInteger(raw.count) ||
        raw.count < 1 ||
        raw.count > 9)
    )
      issues.push('生图数量必须为 1 到 9 的整数')
    if (raw.background !== undefined) issues.push('此 CLI 不支持指定透明背景')
    if (raw.seed !== undefined) issues.push('此 CLI 不支持指定种子参数')
    if (
      raw.size !== undefined &&
      !isImageAspectRatio(raw.size) &&
      !['1024x1024', '1536x1024', '1024x1536'].includes(String(raw.size))
    )
      issues.push('当前图片模型不支持所选尺寸')
    if (
      raw.aspectRatio &&
      raw.aspectRatio !== 'auto' &&
      isImageAspectRatio(raw.size) &&
      raw.size !== 'auto' &&
      raw.size !== raw.aspectRatio
    )
      issues.push('图片画幅和尺寸参数不一致')
  }
  return issues
}

export function sizesForImageAspectRatio(
  capabilities: ImageCapabilities,
  ratio: ImageAspectRatio
): ImageSizeOption[] {
  return capabilities.sizeOptions.filter((item) => item.ratio === ratio)
}

/**
 * Only an explicit ratio selection may record local crop intent. Merely
 * normalizing an old config must not re-interpret an unsupported saved ratio.
 */
export function imageGenerationAspectSelection(
  capabilities: ImageCapabilities,
  ratio: ImageAspectRatio
): Pick<ImageGenerationConfig, 'aspectRatio' | 'size' | 'localCropAspectRatio'> {
  return {
    aspectRatio: ratio,
    size: sizesForImageAspectRatio(capabilities, ratio)[0]?.value ?? 'auto',
    localCropAspectRatio:
      capabilities.driver === 'relay-text-images' && isRelayImageCropAspectRatio(ratio)
        ? ratio
        : undefined
  }
}

export function imageAspectRatioForSize(
  capabilities: ImageCapabilities,
  size: string
): ImageAspectRatio {
  return capabilities.sizeOptions.find((item) => item.value === size)?.ratio ?? 'auto'
}

function defaultImageAspectRatio(capabilities: ImageCapabilities): ImageAspectRatio {
  const ratios = imageGenerationRatios(capabilities)
  // Never default to a locally cropped output: the default remains native.
  if (capabilities.driver === 'relay-text-images' && ratios.includes('1:1')) return '1:1'
  return DEFAULT_IMAGE_ASPECT_RATIOS.find((ratio) => ratios.includes(ratio)) ?? ratios[0] ?? 'auto'
}

export function imageGenerationRatios(capabilities: ImageCapabilities): ImageAspectRatio[] {
  if (capabilities.driver === 'toapis-task') {
    return capabilities.ratios.filter((ratio) => IMAGE_GENERATION_ASPECT_RATIOS.includes(ratio))
  }
  return capabilities.ratios
}

/**
 * P 图遮罩是否随请求发送。TOAPIS 的 /images/generations 提交字段是封闭集合，里面没有
 * mask，因此那条通道上遮罩既不发、也不许在界面上出现（NODE_UI_SPEC §16.15）。
 */
export function imageEditSendsMask(capabilities: ImageCapabilities): boolean {
  return capabilities.driver !== 'toapis-task' && capabilities.referenceMode !== 'local-path'
}

/** P 图画幅的落点：TOAPIS 把比例串写进 size，兼容网关写进 aspectRatio，其余驱动不接收。 */
export function imageEditSendsAspectRatio(capabilities: ImageCapabilities): boolean {
  return capabilities.driver === 'toapis-task' || capabilities.forwardsAspectRatio
}

/**
 * Explicit node parameter edits pin the model shown by the picker. A default
 * picker choice can be visible even when a new node has no stored identity,
 * since selecting the single already-active item dispatches no change event.
 * Use this only on user actions, not when rendering/loading a node.
 */
export function normalizeSelectedImageGenerationConfig(
  input: Partial<ImageGenerationConfig>,
  capabilities: ImageCapabilities,
  selection: { modelKey: string; providerKey: string }
): ImageGenerationConfig {
  return normalizeImageGenerationConfig({ ...input, ...selection }, capabilities)
}

/** 将旧 size-only 配置和模型切换后的无效值收敛为能力表中的合法组合。 */
export function normalizeImageGenerationConfig(
  input: Partial<ImageGenerationConfig>,
  capabilities: ImageCapabilities
): ImageGenerationConfig {
  const ratios = imageGenerationRatios(capabilities)
  // 旧版本使用固定像素尺寸；将它们平滑迁移到等比画幅意图。
  const legacySizeRatio: Record<string, ImageAspectRatio> = {
    '1536x1024': capabilities.driver === 'relay-text-images' ? '4:3' : '16:9',
    '1024x1536': '9:16'
  }
  const rawInputRatio = input.aspectRatio as string | undefined
  // 3:2/2:3 曾被收敛为 16:9/9:16；若当前生图控件不提供该比例则迁移到对应常用比例。
  const legacyInputRatio =
    rawInputRatio === '3:2' && !ratios.includes('3:2')
      ? '16:9'
      : rawInputRatio === '2:3' && !ratios.includes('2:3')
        ? '9:16'
        : input.aspectRatio
  const legacyRatio =
    capabilities.driver === 'relay-text-images' && isImageAspectRatio(input.size) && ratios.includes(input.size)
      ? input.size
      : legacySizeRatio[input.size ?? ''] ?? imageAspectRatioForSize(capabilities, input.size ?? '')
  const preferredRatio = capabilities.driver === 'relay-text-images' && legacyInputRatio === 'auto'
    ? legacyRatio : legacyInputRatio ?? legacyRatio
  const requestedRatio =
    preferredRatio === 'auto' &&
    ratios.some((ratio) => ratio !== 'auto') &&
    !(capabilities.driver === 'vidu-cli' && (input.aspectRatio === 'auto' || input.size === 'auto'))
      ? defaultImageAspectRatio(capabilities)
      : ratios.includes(preferredRatio)
        ? preferredRatio
        : defaultImageAspectRatio(capabilities)
  const sizeOptions = sizesForImageAspectRatio(capabilities, requestedRatio)
  const requestedSize = sizeOptions.some((item) => item.value === input.size)
    ? input.size!
    : (sizeOptions[0]?.value ?? capabilities.sizeOptions[0]?.value ?? 'auto')
  // 分辨率与供应商无关，跨供应商保留用户意图；发送与否由能力表决定。
  // defaultResolution 只由"该参数必填"的供应商（即梦 CLI）声明：其余供应商保持历史
  // 行为（用户没选就不发送），不改变既有项目重跑时的默认出图档位。
  const resolution =
    (capabilities.referenceMode === 'local-path'
      ? capabilities.resolutions
      : ALL_IMAGE_RESOLUTIONS
    ).find((item) => item === input.resolution) ?? capabilities.defaultResolution
  const rawCount = typeof input.count === 'number' ? input.count : Number(input.count)
  const count = Number.isFinite(rawCount) ? Math.max(1, Math.min(9, Math.trunc(rawCount))) : 1
  return {
    ...(typeof input.featureKey === 'string' && input.featureKey.trim()
      ? { featureKey: input.featureKey.trim() }
      : {}),
    modelKey: typeof input.modelKey === 'string' ? input.modelKey : '',
    ...(typeof input.providerKey === 'string' && input.providerKey
      ? { providerKey: input.providerKey }
      : {}),
    size: requestedSize,
    aspectRatio: requestedRatio,
    ...(capabilities.driver === 'relay-text-images' &&
    isRelayImageCropAspectRatio(requestedRatio) &&
    input.localCropAspectRatio === requestedRatio &&
    input.size === RELAY_IMAGE_CROP_SIZES[requestedRatio]
      ? { localCropAspectRatio: requestedRatio }
      : {}),
    ...(resolution ? { resolution } : {}),
    ...(input.outputFormat === 'png' || input.outputFormat === 'gif'
      ? { outputFormat: input.outputFormat }
      : {}),
    ...(input.outputFormat === 'gif'
      ? { gifPreset: input.gifPreset ?? VIDU_DEFAULT_GIF_PRESET }
      : {}),
    // 与分辨率同理：配置层保留用户意图，发送与否由能力表在网关决定（parseImageGen 用保守表归一化）。
    ...(input.background === 'transparent' ? { background: 'transparent' as const } : {}),
    ...(typeof input.seed === 'number' && Number.isFinite(input.seed) ? { seed: input.seed } : {}),
    // W1：retry 是节点配置的一部分，随归一化原样保留（钳制交给 parseRetryConfig）。
    ...(input.retry ? { retry: parseRetryConfig(input) } : {}),
    ...(typeof input.requireReference === 'boolean' ? { requireReference: input.requireReference } : {}),
    count
  }
}
