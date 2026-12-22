import type { ProviderSpecId, VideoGenParams, VideoGenerationMode } from './types'
import { viduVideoProfile } from './vidu-models'
import { dreaminaVideoProfile, DREAMINA_VIDEO_RATIOS } from './dreamina-models'
import { qianwenVideoProfile } from './qianwen-web-models'

/** Shared model profiles used by the UI and both video adapters. */
export interface VideoCapabilities {
  /** Whether visible controls become structured request fields or verified gateway compatibility syntax. */
  parameterTransport: 'structured' | 'gateway-compatibility'
  ratios: string[]
  durations: number[]
  /** Optional marks for a continuous integer-second duration slider. */
  durationTicks?: number[]
  resolutions: string[]
  /** Product defaults are explicit. Array order must never decide cost or quality. */
  defaultRatio: string
  /** 时长按秒计费：默认值取该模型允许的最短时长，且不依赖 durations 的排列顺序。 */
  defaultDuration: number
  defaultResolution: string
  modes: VideoGenerationMode[]
  supportsFirstLastFrames: boolean
  supportsReferenceImages: boolean
  supportsReferenceVideo: boolean
  supportsReferenceAudio: boolean
  supportsGeneratedAudio: boolean
  supportsSeed: boolean
  supportsWatermark: boolean
  maxReferenceImages: number
  maxReferenceVideos: number
  maxReferenceAudios: number
  /** Total payload budget; image, video and audio have independent ceilings too. */
  maxReferenceTotal?: number
  minReferenceImages?: number
  /** Some adapters have additional format/slot and aggregate-duration checks. */
  minReferenceDuration?: number
  maxReferenceDuration?: number
  maxReferenceImageBytes?: number
  maxReferenceVideoBytes?: number
  maxReferenceAudioBytes?: number
  /** Legacy cloud nodes originally stored text even when connected images chose the wire mode. */
  legacyAutoText?: boolean
  frameRatioDerived?: boolean
  referenceBudgetNote?: string
  fixedGeneratedAudio?: boolean
  /**
   * reference 模式是否必须有图像或视频锚点。即梦 2.0 家族要求至少 1 张图或 1 段视频，
   * 2.5 允许纯音频；未声明时沿用原有校验（不做额外限制）。
   */
  requiresVisualReference?: boolean
  /** Undefined means the provider has not supplied a verified prompt ceiling. */
  maxPromptChars?: number
}

export interface VideoCapabilityContext {
  gatewayProxy?: boolean
  mode?: VideoGenerationMode
}

export interface VideoCapabilityRequest {
  prompt?: string
  params?: VideoGenParams
  mode?: VideoGenerationMode
  hasFirstFrame?: boolean
  hasLastFrame?: boolean
  imageCount?: number
  referenceImageCount?: number
  referenceVideoCount?: number
  referenceAudioCount?: number
}

export interface NormalizeVideoParamsOptions {
  framesDetermineRatio?: boolean
}

export function canonicalVideoModelId(modelId: string): string {
  return modelId
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
}

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index)

/** 厂商按分辨率档位定价，各家档位名写法不同，所以按像素档排序而不是数组位置。 */
const RESOLUTION_COST_ORDER = ['480p', '540p', '720p', '768p', '1080p', '2k', '4k']

/** 该模型支持范围内最便宜的一档；认不出的写法排最后，宁可显式也不要猜。 */
export function cheapestResolution(resolutions: string[]): string {
  const rank = (value: string): number => {
    const index = RESOLUTION_COST_ORDER.indexOf(value.trim().toLowerCase())
    return index === -1 ? RESOLUTION_COST_ORDER.length : index
  }
  return [...resolutions].sort((a, b) => rank(a) - rank(b))[0] ?? ''
}

const H3_RESOLUTIONS = ['768P', '2K']
const H3_MAX_RESOLUTIONS = ['480P', '768P']

const H3: VideoCapabilities = {
  legacyAutoText: true,
  parameterTransport: 'structured',
  ratios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
  durations: range(4, 15),
  resolutions: H3_RESOLUTIONS,
  defaultRatio: '16:9',
  // 视频按秒计费，默认取该模型允许的最短时长：让用户手动加长，而不是默认多花。
  defaultDuration: 4,
  defaultResolution: cheapestResolution(H3_RESOLUTIONS),
  modes: ['text', 'first-frame', 'first-last-frame', 'reference'],
  supportsFirstLastFrames: true,
  supportsReferenceImages: true,
  supportsReferenceVideo: true,
  supportsReferenceAudio: true,
  supportsGeneratedAudio: false,
  supportsSeed: false,
  supportsWatermark: true,
  maxReferenceImages: 9,
  maxReferenceVideos: 3,
  maxReferenceAudios: 3,
  maxPromptChars: 7000
}

const H3_MAX: VideoCapabilities = {
  ...H3,
  durations: range(5, 15),
  // 继承 H3 的 4 秒默认值会落在自己的时长区间之外，这里必须跟着收窄。
  defaultDuration: 5,
  resolutions: H3_MAX_RESOLUTIONS,
  defaultResolution: cheapestResolution(H3_MAX_RESOLUTIONS),
  modes: ['text', 'first-frame', 'first-last-frame'],
  supportsReferenceImages: false,
  supportsReferenceVideo: false,
  supportsReferenceAudio: false,
  maxReferenceImages: 0,
  maxReferenceVideos: 0,
  maxReferenceAudios: 0,
  maxPromptChars: undefined
}

const seedance = (
  resolutions: string[],
  durations: number[],
  overrides: Partial<VideoCapabilities> = {}
): VideoCapabilities => ({
  legacyAutoText: true,
  parameterTransport: overrides.parameterTransport ?? 'structured',
  ratios: ['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
  durations,
  resolutions,
  defaultRatio: '16:9',
  defaultDuration: Math.min(...durations),
  defaultResolution: cheapestResolution(resolutions),
  modes: ['text', 'first-frame', 'first-last-frame', 'reference'],
  supportsFirstLastFrames: true,
  supportsReferenceImages: true,
  supportsReferenceVideo: true,
  supportsReferenceAudio: true,
  supportsGeneratedAudio: true,
  supportsSeed: false,
  supportsWatermark: true,
  maxReferenceImages: 9,
  maxReferenceVideos: 3,
  maxReferenceAudios: 3,
  ...overrides
})

const SEEDANCE_25 = seedance(['480p', '720p', '1080p'], range(4, 30), {
  maxReferenceImages: 30,
  maxReferenceVideos: 10,
  maxReferenceAudios: 10
})
const SEEDANCE_20 = seedance(['480p', '720p', '1080p', '4k'], range(4, 15))
const SEEDANCE_20_FAST = seedance(['480p', '720p'], range(4, 15))
const SEEDANCE_20_MINI = seedance(['480p', '720p'], range(4, 15))

const FALLBACK: VideoCapabilities = {
  parameterTransport: 'structured',
  ratios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
  durations: [4, 5, 6, 8, 10, 12, 15],
  resolutions: ['720p'],
  defaultRatio: '16:9',
  defaultDuration: 4,
  defaultResolution: '720p',
  modes: ['text'],
  supportsFirstLastFrames: false,
  supportsReferenceImages: false,
  supportsReferenceVideo: false,
  supportsReferenceAudio: false,
  supportsGeneratedAudio: false,
  supportsSeed: false,
  supportsWatermark: false,
  maxReferenceImages: 0,
  maxReferenceVideos: 0,
  maxReferenceAudios: 0
}

/** Never turn an unknown or stale CLI ID into a paid default model. */
const UNSUPPORTED_CLI_VIDEO: VideoCapabilities = {
  ...FALLBACK,
  modes: [],
  durations: [],
  resolutions: [],
  ratios: [],
  defaultResolution: '',
  defaultRatio: ''
}

function dreaminaVideo(modelId: string): VideoCapabilities {
  const profile = dreaminaVideoProfile(modelId)
  if (!profile) return UNSUPPORTED_CLI_VIDEO
  const modes: VideoGenerationMode[] = []
  if (profile.supportsText) modes.push('text')
  if (profile.supportsFirstFrame) modes.push('first-frame')
  if (profile.supportsFirstLastFrames) modes.push('first-last-frame')
  if (profile.supportsReference) modes.push('reference')
  return {
    ...FALLBACK,
    modes,
    ratios: [...DREAMINA_VIDEO_RATIOS],
    durations: range(profile.minDuration, profile.maxDuration),
    resolutions: [...profile.resolutions],
    defaultDuration: profile.minDuration,
    defaultResolution: cheapestResolution([...profile.resolutions]),
    frameRatioDerived: profile.frameRatioDerived,
    supportsFirstLastFrames: profile.supportsFirstLastFrames,
    supportsReferenceImages: profile.supportsReference,
    supportsReferenceVideo: profile.supportsReference,
    supportsReferenceAudio: profile.supportsReference,
    maxReferenceImages: profile.maxReferenceImages,
    maxReferenceVideos: profile.maxReferenceVideos,
    maxReferenceAudios: profile.maxReferenceAudios,
    maxReferenceTotal: profile.maxReferenceTotal,
    requiresVisualReference: profile.requiresVisual,
    ...(profile.supportsReference
      ? { minReferenceDuration: 2, maxReferenceDuration: profile.maxReferenceDuration }
      : {})
  }
}

/** 千问创作网页账号：额度走网页登录态，模型能力来自网页实测（shared/qianwen-web-models）。 */
function qianwenVideo(modelId: string): VideoCapabilities {
  const profile = qianwenVideoProfile(modelId)
  if (!profile) return UNSUPPORTED_CLI_VIDEO
  const modes: VideoGenerationMode[] = []
  if (profile.supportsText) modes.push('text')
  if (profile.supportsFirstFrame) modes.push('first-frame')
  if (profile.supportsFirstLastFrames) modes.push('first-last-frame')
  if (profile.supportsReference) modes.push('reference')
  const minDuration = Math.min(...profile.durationTicks)
  const maxDuration = Math.max(...profile.durationTicks)
  return {
    ...FALLBACK,
    modes,
    ratios: [...profile.ratios],
    durations: range(minDuration, maxDuration),
    durationTicks: [...profile.durationTicks],
    resolutions: [...profile.resolutions],
    defaultRatio: '16:9',
    defaultDuration: minDuration,
    defaultResolution: cheapestResolution([...profile.resolutions]),
    // 首尾帧模式网页默认按「自适应」提交（size: origin），画幅跟随首帧。
    frameRatioDerived: true,
    supportsFirstLastFrames: profile.supportsFirstLastFrames,
    supportsReferenceImages: profile.supportsReference,
    supportsReferenceVideo: profile.supportsReference,
    supportsReferenceAudio: profile.supportsReference,
    supportsGeneratedAudio: profile.supportsGeneratedAudio,
    maxReferenceImages: 9,
    maxReferenceVideos: 3,
    maxReferenceAudios: 3,
    maxReferenceTotal: 12,
    referenceBudgetNote: '参考音频、视频每段 2–45 秒；图片最多 9 张、视频最多 3 段、音频最多 3 段'
  }
}

export function isSeedanceGatewayProxy(specId: ProviderSpecId, baseURL: string): boolean {
  return specId === 'seedance' && baseURL.includes('/gateway/ark/')
}

function profileFor(
  specId: ProviderSpecId,
  modelId: string,
  mode?: VideoGenerationMode
): VideoCapabilities {
  const model = canonicalVideoModelId(modelId)
  if (specId === 'vidu') return viduVideoProfile(modelId, mode) ?? UNSUPPORTED_CLI_VIDEO
  if (specId === 'dreamina') return dreaminaVideo(modelId)
  if (specId === 'qianwen-web') return qianwenVideo(modelId)
  if (specId === 'minimax') {
    if (model === 'minimax-h3-max') return H3_MAX
    if (model === 'minimax-h3') return H3
  }
  if (specId === 'seedance') {
    if (model === 'doubao-seedance-2-6-261215') return SEEDANCE_25
    if (model === 'doubao-seedance-2-5-flash-261115') return { ...SEEDANCE_25, resolutions: ['480p', '720p'], maxReferenceImages: 10, maxReferenceVideos: 5, maxReferenceAudios: 5 }
    if (model.includes('seedance-2-5') || model.includes('seedance-2.5')) return SEEDANCE_25
    if (model.includes('seedance-2-0-mini') || model.includes('seedance-2.0-mini'))
      return SEEDANCE_20_MINI
    if (model.includes('seedance-2-0-fast') || model.includes('seedance-2.0-fast'))
      return SEEDANCE_20_FAST
    if (model.includes('seedance-2-0') || model.includes('seedance-2.0')) return SEEDANCE_20
  }
  return FALLBACK
}

export function videoCapabilitiesFor(
  specId: ProviderSpecId,
  modelId = '',
  context: VideoCapabilityContext = {}
): VideoCapabilities {
  const capabilities = profileFor(specId, modelId, context.mode)
  return context.gatewayProxy && specId === 'seedance'
    ? {
        ...capabilities,
        parameterTransport: 'gateway-compatibility',
        supportsGeneratedAudio: false,
        supportsSeed: false,
        supportsWatermark: false
      }
    : capabilities
}

export function videoRatioIsDerivedByFrames(
  specId: ProviderSpecId,
  modelId: string,
  hasFirstOrLastFrame: boolean
): boolean {
  if (!hasFirstOrLastFrame) return false
  if (specId === 'vidu' || specId === 'dreamina' || specId === 'qianwen-web')
    return Boolean(profileFor(specId, modelId, 'first-last-frame').frameRatioDerived)
  return (
    specId === 'minimax' ||
    (specId === 'seedance' && (canonicalVideoModelId(modelId).includes('seedance-2-5') || canonicalVideoModelId(modelId) === 'doubao-seedance-2-6-261215'))
  )
}

export function normalizeVideoGenParams(
  capabilities: VideoCapabilities,
  params: VideoGenParams = {},
  options: NormalizeVideoParamsOptions = {}
): VideoGenParams {
  const ratio = options.framesDetermineRatio
    ? undefined
    : capabilities.ratios.includes(params.ratio ?? '')
      ? params.ratio
      : capabilities.defaultRatio
  const defaultDuration = capabilities.defaultDuration
  return {
    ...(params.sourceOperation ? { sourceOperation: params.sourceOperation } : {}),
    ...(ratio ? { ratio } : {}),
    ...(capabilities.durations.includes(params.duration ?? Number.NaN)
      ? { duration: params.duration }
      : defaultDuration !== undefined
        ? { duration: defaultDuration }
        : {}),
    ...(capabilities.resolutions.includes(params.resolution ?? '')
      ? { resolution: params.resolution }
      : capabilities.resolutions.includes(capabilities.defaultResolution)
        ? { resolution: capabilities.defaultResolution }
        : {}),
    ...(params.sourceOperation === 'edit' ? { ratio: 'adaptive', duration: -1 } : {}),
    ...(params.sourceOperation === 'extend' ? { ratio: 'adaptive' } : {}),
    ...(capabilities.supportsGeneratedAudio ? { generateAudio: params.generateAudio ?? true } : {}),
    ...(capabilities.supportsSeed && typeof params.seed === 'number' ? { seed: params.seed } : {}),
    ...(capabilities.supportsWatermark && typeof params.watermark === 'boolean'
      ? { watermark: params.watermark }
      : {})
  }
}

const VIDEO_PARAM_TYPES = {
  sourceOperation: 'string',
  ratio: 'string',
  resolution: 'string',
  duration: 'number',
  seed: 'number',
  generateAudio: 'boolean',
  watermark: 'boolean'
} as const

/** IPC input is untrusted. Validate raw values before the normalizer drops them. */
export function videoParamsShapeIssue(params: unknown): string | undefined {
  if (params === undefined) return undefined
  if (
    !params ||
    typeof params !== 'object' ||
    Array.isArray(params) ||
    Object.entries(params).some(
      ([key, value]) =>
        !Object.hasOwn(VIDEO_PARAM_TYPES, key) ||
        (key === 'sourceOperation' && value !== undefined && value !== 'edit' && value !== 'extend') ||
        (value !== undefined &&
          typeof value !== VIDEO_PARAM_TYPES[key as keyof typeof VIDEO_PARAM_TYPES]) ||
        (typeof value === 'number' && !Number.isSafeInteger(value))
    )
  )
    return '视频参数格式不正确，请核对时长、画幅和清晰度'
  return undefined
}

export function videoCapabilityIssues(
  capabilities: VideoCapabilities,
  request: VideoCapabilityRequest
): string[] {
  const params = request.params ?? {}
  const mode = request.mode ?? 'text'
  const imageCount = request.imageCount ?? request.referenceImageCount ?? 0
  const referenceImageCount = request.referenceImageCount ?? (mode === 'reference' ? imageCount : 0)
  const videoCount = request.referenceVideoCount ?? 0
  const audioCount = request.referenceAudioCount ?? 0
  const issues: string[] = []
  if (
    capabilities.maxPromptChars &&
    Array.from(request.prompt?.trim() ?? '').length > capabilities.maxPromptChars
  )
    issues.push(`当前模型的提示词不能超过 ${capabilities.maxPromptChars} 个字符`)
  if (!capabilities.modes.includes(mode)) issues.push('当前模型不支持此视频生成模式')
  if (
    (mode === 'first-frame' || mode === 'first-last-frame') &&
    capabilities.frameRatioDerived &&
    params.ratio !== undefined
  )
    issues.push('当前模型的首尾帧按首图决定画幅，请移除自定义画幅')
  if (params.ratio !== undefined && !capabilities.ratios.includes(params.ratio))
    issues.push(`当前模型不支持画幅 ${params.ratio}`)
  if (params.duration !== undefined && !(params.sourceOperation === 'edit' && params.duration === -1) && !capabilities.durations.includes(params.duration))
    issues.push(`当前模型不支持时长 ${params.duration}s`)
  if (params.resolution !== undefined && !capabilities.resolutions.includes(params.resolution))
    issues.push(`当前模型不支持清晰度 ${params.resolution}`)
  if (
    mode === 'first-frame' &&
    (!request.hasFirstFrame || request.hasLastFrame || imageCount !== 1)
  )
    issues.push('首帧模式需要连接 1 张图片')
  if (
    mode === 'first-last-frame' &&
    (!request.hasFirstFrame || !request.hasLastFrame || imageCount !== 2)
  )
    issues.push('首尾帧模式需要按顺序连接 2 张图片')
  if (mode === 'text' && (imageCount > 0 || request.hasFirstFrame || request.hasLastFrame))
    issues.push('文生视频模式不能连接图片，请改用首帧、首尾帧或参考模式')
  if (mode !== 'reference' && referenceImageCount > 0) issues.push('首尾帧模式与多模态参考不能混用')
  if (mode !== 'reference' && (videoCount > 0 || audioCount > 0))
    issues.push('首尾帧模式与多模态参考不能混用')
  if (mode === 'reference' && (request.hasFirstFrame || request.hasLastFrame))
    issues.push('参考模式不能混用首帧或尾帧')
  if (mode === 'reference' && imageCount !== referenceImageCount)
    issues.push('图片总数与参考图数量不一致')
  if (mode === 'reference' && capabilities.maxReferenceTotal !== undefined) {
    const total = referenceImageCount + videoCount + audioCount
    if (!total) issues.push('当前模型的多参考模式至少需要一个参考素材')
    if (total > capabilities.maxReferenceTotal)
      issues.push(`当前模型全部参考素材最多 ${capabilities.maxReferenceTotal} 个`)
  }
  if (mode === 'reference' && referenceImageCount < (capabilities.minReferenceImages ?? 0))
    issues.push(`当前模型至少需要 ${capabilities.minReferenceImages} 张参考图`)
  if (mode === 'reference' && referenceImageCount > capabilities.maxReferenceImages)
    issues.push(`当前模型最多支持 ${capabilities.maxReferenceImages} 张参考图`)
  if (
    capabilities.requiresVisualReference &&
    mode === 'reference' &&
    referenceImageCount === 0 &&
    videoCount === 0
  )
    issues.push('当前模型的参考模式至少需要 1 张图片或 1 段视频，不能只用音频')
  if (videoCount > capabilities.maxReferenceVideos)
    issues.push(`当前模型最多支持 ${capabilities.maxReferenceVideos} 段参考视频`)
  if (audioCount > capabilities.maxReferenceAudios)
    issues.push(`当前模型最多支持 ${capabilities.maxReferenceAudios} 段参考音频`)
  if (
    params.generateAudio !== undefined &&
    !capabilities.supportsGeneratedAudio &&
    (params.generateAudio || capabilities.maxReferenceTotal !== undefined)
  )
    issues.push('当前模型不支持生成同步音频')
  if (typeof params.seed === 'number' && !capabilities.supportsSeed)
    issues.push('当前模型不支持种子参数')
  if (typeof params.watermark === 'boolean' && !capabilities.supportsWatermark)
    issues.push('当前模型不支持水印参数')
  return issues
}

export interface VideoInputState {
  mode?: VideoGenerationMode
  imageCount?: number
  referenceVideoCount?: number
  referenceAudioCount?: number
}

/** Product modes. The two former choices remain wire formats, not extra UI modes. */
export type VideoNodeMode = 'reference' | 'first-last-frame'
export interface VideoNodeModeResolution {
  nodeMode: VideoNodeMode
  availableNodeModes: VideoNodeMode[]
  mode?: VideoGenerationMode
  issue?: string
}

/**
 * Never change an explicit role to make bad wiring look valid. Empty multi-reference
 * means text only on models which explicitly publish that protocol. A single-frame
 * option is saved as first-frame; the dual-frame protocol always requires a tail.
 */
export function resolveVideoNodeMode(
  capabilities: VideoCapabilities,
  state: VideoInputState
): VideoNodeModeResolution {
  const modes = capabilities.modes
  const availableNodeModes: VideoNodeMode[] = []
  if (modes.includes('reference') || modes.includes('text')) availableNodeModes.push('reference')
  if (modes.includes('first-frame') || modes.includes('first-last-frame'))
    availableNodeModes.push('first-last-frame')
  const imageCount = state.imageCount ?? 0
  const videoCount = state.referenceVideoCount ?? 0
  const audioCount = state.referenceAudioCount ?? 0
  const noMedia = imageCount + videoCount + audioCount === 0
  // Only old MiniMax/Ark canvases treated a saved text value as "automatic".
  // New explicit frame and reference choices never change groups on a connection.
  const selected =
    state.mode === 'text' && !noMedia && capabilities.legacyAutoText ? undefined : state.mode
  const nodeMode: VideoNodeMode =
    selected === 'first-frame' || selected === 'first-last-frame'
      ? 'first-last-frame'
      : selected
        ? 'reference'
        : !modes.includes('reference') &&
            (imageCount || !modes.includes('text')) &&
            availableNodeModes.includes('first-last-frame')
          ? 'first-last-frame'
          : 'reference'
  const result = { nodeMode, availableNodeModes }
  if (!availableNodeModes.length) return { ...result, issue: '当前视频模型不可用，请重新选择' }
  if (!availableNodeModes.includes(nodeMode))
    return { ...result, issue: '当前模型不支持所选模式，请切换模型或模式' }
  let mode = selected ?? nodeMode
  if (mode === 'reference' && noMedia && modes.includes('text')) mode = 'text'
  if (
    !selected &&
    mode === 'first-last-frame' &&
    modes.includes('first-frame') &&
    (imageCount < 2 || !modes.includes('first-last-frame'))
  )
    mode = 'first-frame'
  if (!modes.includes(mode))
    return {
      ...result,
      issue:
        mode === 'first-last-frame'
          ? '当前模型不支持尾帧，请改用仅首帧或切换模型'
          : '当前模型不支持所选视频生成方式，请核对模型和素材'
    }
  if (mode === 'first-frame' && imageCount > 1 && modes.includes('first-last-frame'))
    return { ...result, mode, issue: '已连多张图片，请勾选使用尾帧或移除多余图片' }
  const issues = videoCapabilityIssues(capabilities, {
    mode,
    imageCount,
    referenceVideoCount: videoCount,
    referenceAudioCount: audioCount,
    referenceImageCount: mode === 'reference' ? imageCount : 0,
    hasFirstFrame: nodeMode === 'first-last-frame' && imageCount > 0,
    hasLastFrame: mode === 'first-last-frame' && imageCount > 1
  })
  return issues.length ? { ...result, mode, issue: issues.join('；') } : { ...result, mode }
}

export interface VideoModeResolution {
  /** Undefined means the selected model cannot consume the current connected media. */
  mode?: VideoGenerationMode
  availableModes: VideoGenerationMode[]
}

/**
 * The current connected ports determine which generation modes are valid.
 * This is intentionally shared by the node body and executor so an option cannot
 * look selectable in the UI but become invalid only at submit time.
 */
export function videoModesForInputs(
  capabilities: VideoCapabilities,
  state: Pick<VideoInputState, 'imageCount' | 'referenceVideoCount' | 'referenceAudioCount'>
): VideoGenerationMode[] {
  const imageCount = state.imageCount ?? 0
  const referenceVideoCount = state.referenceVideoCount ?? 0
  const referenceAudioCount = state.referenceAudioCount ?? 0
  const hasMotionReferences = referenceVideoCount > 0 || referenceAudioCount > 0

  if (hasMotionReferences) {
    if (
      !capabilities.modes.includes('reference') ||
      (imageCount > 0 && !capabilities.supportsReferenceImages) ||
      (referenceVideoCount > 0 && !capabilities.supportsReferenceVideo) ||
      (referenceAudioCount > 0 && !capabilities.supportsReferenceAudio)
    ) {
      return []
    }
    return ['reference']
  }

  if (imageCount > 0) {
    const modes: VideoGenerationMode[] = []
    // Reference is deliberately first: for supported models it is the product default
    // after the user connects an image, while first/last-frame remain explicit options.
    if (capabilities.modes.includes('reference') && capabilities.supportsReferenceImages) {
      modes.push('reference')
    }
    if (imageCount === 1 && capabilities.modes.includes('first-frame')) {
      modes.push('first-frame')
    }
    if (imageCount === 2 && capabilities.modes.includes('first-last-frame')) {
      modes.push('first-last-frame')
    }
    return modes
  }

  return capabilities.modes.includes('text') ? ['text'] : []
}

export function resolveVideoMode(
  capabilities: VideoCapabilities,
  state: VideoInputState
): VideoModeResolution {
  const availableModes = videoModesForInputs(capabilities, state)
  return {
    availableModes,
    mode: state.mode && availableModes.includes(state.mode) ? state.mode : availableModes[0]
  }
}

export function videoInputHints(capabilities: VideoCapabilities, state: VideoInputState): string[] {
  const mode = resolveVideoMode(capabilities, state).mode ?? state.mode ?? 'text'
  if (mode === 'first-frame') return ['首帧模式：第 1 张图片作为首帧']
  if (mode === 'first-last-frame') return ['首尾帧模式：第 1 张为首帧，第 2 张为尾帧']
  if (mode === 'reference' && capabilities.supportsReferenceImages) {
    return [state.imageCount ? `已连接 ${state.imageCount} 张参考图` : '可 @ 引用参考图']
  }
  return []
}
