// 即梦 CLI 1.4.22 的命令级能力。与官网、云 API 的模型目录和运行时会员权限不是一回事。
// 依据 dreamina {text2image,image2image,text2video,image2video,frames2video,multimodal2video} --help。
// 目录、能力表和 CLI 校验同源；不依赖 shared/types，避免循环加载。保留原有默认顺序。
export const DREAMINA_IMAGE_RATIOS = [
  '16:9',
  '9:16',
  '1:1',
  '4:3',
  '3:4',
  '3:2',
  '2:3',
  '21:9'
] as const
export const DREAMINA_VIDEO_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] as const

const IMAGE_STANDARD = { resolutions: ['2k', '4k'], maxReferenceImages: 10 } as const
const IMAGE_TEXT_ONLY = { resolutions: ['1k', '2k'], maxReferenceImages: 0 } as const
const IMAGE_PROFILES = [
  { id: '5.0', ...IMAGE_STANDARD },
  { id: '5.0Pro', resolutions: ['1.5k', '2k', '4k'], maxReferenceImages: 10 },
  { id: '4.7', ...IMAGE_STANDARD },
  { id: '4.6', ...IMAGE_STANDARD },
  { id: '4.5', ...IMAGE_STANDARD },
  { id: '4.1', ...IMAGE_STANDARD },
  { id: '4.0', ...IMAGE_STANDARD },
  { id: '3.1', ...IMAGE_TEXT_ONLY },
  { id: '3.0', ...IMAGE_TEXT_ONLY }
] as const

const SEEDANCE_20 = {
  resolutions: ['720p'],
  minDuration: 4,
  maxDuration: 15,
  supportsReference: true,
  supportsText: true,
  supportsFirstFrame: true,
  supportsFirstLastFrames: true,
  frameRatioDerived: false,
  maxReferenceImages: 9,
  maxReferenceVideos: 3,
  maxReferenceAudios: 3,
  maxReferenceTotal: 12,
  requiresVisual: true,
  // 视频和音频分别计算：每段、每类总和均须在 2 秒至此上限之间。
  maxReferenceDuration: 15
} as const

const SEEDANCE_1 = {
  resolutions: ['720p'],
  minDuration: 5,
  supportsReference: false,
  supportsText: false,
  supportsFirstFrame: true,
  frameRatioDerived: true,
  maxReferenceImages: 0,
  maxReferenceVideos: 0,
  maxReferenceAudios: 0,
  maxReferenceTotal: 0,
  requiresVisual: true,
  maxReferenceDuration: 0
} as const

const VIDEO_PROFILES = [
  {
    id: 'seedance2.5',
    ...SEEDANCE_20,
    resolutions: ['480p', '720p', '1080p'],
    maxDuration: 30,
    frameRatioDerived: true,
    maxReferenceImages: 30,
    maxReferenceVideos: 10,
    maxReferenceAudios: 10,
    maxReferenceTotal: 50,
    requiresVisual: false,
    maxReferenceDuration: 30
  },
  { id: 'seedance2.0_vip', ...SEEDANCE_20, resolutions: ['720p', '1080p', '4k'] },
  { id: 'seedance2.0fast_vip', ...SEEDANCE_20 },
  { id: 'seedance2.0mini', ...SEEDANCE_20 },
  { id: 'seedance2.0', ...SEEDANCE_20 },
  { id: 'seedance2.0fast', ...SEEDANCE_20 },
  { id: 'seedance1.5pro', ...SEEDANCE_1, maxDuration: 12, supportsFirstLastFrames: true },
  { id: 'seedance1.0fast', ...SEEDANCE_1, maxDuration: 10, supportsFirstLastFrames: false }
] as const

export const DREAMINA_IMAGE_MODELS = IMAGE_PROFILES.map(({ id }) => id)
export const DREAMINA_VIDEO_MODELS = VIDEO_PROFILES.map(({ id }) => id)

function normalize(modelId: string): string {
  return typeof modelId === 'string' ? modelId.trim().toLowerCase() : ''
}

export function dreaminaImageProfile(modelId: string): (typeof IMAGE_PROFILES)[number] | undefined {
  const value = normalize(modelId)
  return IMAGE_PROFILES.find(({ id }) => id.toLowerCase() === value)
}

export function dreaminaVideoProfile(modelId: string): (typeof VIDEO_PROFILES)[number] | undefined {
  const value = normalize(modelId)
  return VIDEO_PROFILES.find(({ id }) => id.toLowerCase() === value)
}

export function isDreaminaImageModel(modelId: string): boolean {
  return Boolean(dreaminaImageProfile(modelId))
}

export function isDreaminaVideoModel(modelId: string): boolean {
  return Boolean(dreaminaVideoProfile(modelId))
}

export function isDreaminaModelSupported(modelId: string): boolean {
  return isDreaminaImageModel(modelId) || isDreaminaVideoModel(modelId)
}

export function dreaminaUnsupportedModelMessage(modelId: string): string {
  return (
    (modelId ? '当前即梦 CLI 不支持此模型。' : '请选择即梦模型。') +
    '可用模型：' +
    [...DREAMINA_IMAGE_MODELS, ...DREAMINA_VIDEO_MODELS].join(' / ')
  )
}
