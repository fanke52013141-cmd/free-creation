import type { VideoGenerationMode } from './types'
import type { VideoCapabilities } from './video-capabilities'

/**
 * Official CLI contract: https://github.com/shengshu-ai/vidu-cli/tree/v0.2.47
 * Raw 3.1 names BOTH an image and a video model. Namespace new image bindings,
 * leave existing video bindings untouched, and never derive a model by fallback.
 */
export const VIDU_CLI_VERSION = '0.2.47'
export const VIDU_Q4_MODEL = '3.4'
export const VIDU_Q3_MODEL = '3.2'
export const VIDU_Q2_PRO_MODEL = '3.1_pro'
export const VIDU_SEEDANCE_20 = '3.2_a'
export const VIDU_SEEDANCE_25 = 'viduq3.1-drama-std'
export const VIDU_WAN_3 = 'viduq2-drama-std'
export const VIDU_HAPPYWAN = 'happywan'

const imagePrefix = 'vidu-image-'
const imageLabels = new Map([
  ['3.2_image_2_6_fast', 'Image 2.6 Fast'],
  ['3.2_image_2_6_pro', 'Image 2.6 Pro'],
  ['3.2_image_2_5_fast', 'Image 2.5 Fast'],
  ['3.2_image_2_5_pro', 'Image 2.5 Pro'],
  ['3.2_image_2', '全能 Image 2'],
  ['3.2_fast_m', '全能 Q3 Fast'],
  ['3.2_pro_m', '全能 Q3 Pro'],
  ['3.1', 'Vidu Q2 图片']
])

export const VIDU_IMAGE_MODELS = Array.from(imageLabels.keys(), (raw) => imagePrefix + raw)
export const VIDU_IMAGE_MAX_REFERENCES = 19
export const VIDU_IMAGE_MAX_PROMPT_CHARS = 5000

export function viduImageRawModel(modelId: string): string | undefined {
  if (typeof modelId !== 'string' || !modelId.startsWith(imagePrefix)) return undefined
  const raw = modelId.slice(imagePrefix.length)
  return imageLabels.has(raw) ? raw : undefined
}

export function isViduImageModel(modelId: string): boolean {
  return viduImageRawModel(modelId) !== undefined
}

export const VIDU_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4']
export const VIDU_RESOLUTIONS = ['540p', '720p', '1080p', '2k', '4k']
const extendedRatios = [...VIDU_RATIOS, '21:9', 'adaptive']
const nativeRatios = [...VIDU_RATIOS, '21:9', '3:2', '2:3']
const hd = ['480p', '720p', '1080p']
const MiB = 1024 * 1024

interface ViduVideoDefinition {
  label: string
  duration: [number, number]
  autoDuration?: boolean
  frames?: boolean
  /** Maxima for direct local images, videos and audios, NOT Vidu material IDs. */
  references: [number, number, number]
  maxTotal?: number
  ratios?: string[]
  resolutions?: string[]
  audioOnly?: boolean
  switchAudio?: boolean
  promptLimit?: number
  imageMiB?: number
  videoMiB?: number
  audioMiB?: number
  /** Per-clip lower bound and combined upper bound, seconds per media kind. */
  clipBudget?: [number, number]
  referenceBudgetNote?: string
}

const videos = new Map<string, ViduVideoDefinition>([
  [
    VIDU_Q4_MODEL,
    {
      label: 'Vidu Q4',
      duration: [1, 16],
      references: [15, 0, 3],
      resolutions: VIDU_RESOLUTIONS,
      promptLimit: 20000,
      audioOnly: true,
      audioMiB: 20,
      referenceBudgetNote: '可只用音频，单段 1–16 秒，最多 3 段'
    }
  ],
  [VIDU_Q3_MODEL, { label: 'Vidu Q3', duration: [1, 16], references: [19, 0, 0], frames: true }],
  [
    VIDU_HAPPYWAN,
    {
      label: 'HappyWan',
      duration: [2, 45],
      references: [50, 10, 10],
      ratios: extendedRatios,
      resolutions: hd,
      audioOnly: true,
      promptLimit: 15000,
      imageMiB: 30,
      videoMiB: 200,
      audioMiB: 15,
      clipBudget: [2, 45],
      referenceBudgetNote: '可只用音频，每段 2–45 秒，音频、视频分别合计不超过 45 秒'
    }
  ],
  [
    VIDU_SEEDANCE_25,
    {
      label: 'Seedance 2.5',
      duration: [4, 30],
      references: [30, 10, 10],
      ratios: VIDU_RATIOS,
      resolutions: hd,
      switchAudio: true,
      imageMiB: 30,
      videoMiB: 200,
      audioMiB: 15,
      clipBudget: [4, 30],
      referenceBudgetNote: '需要图片或视频，每段 4–30 秒，音频、视频分别合计不超过 30 秒'
    }
  ],
  [
    VIDU_SEEDANCE_20,
    {
      label: 'Seedance 2.0',
      duration: [4, 15],
      autoDuration: true,
      references: [9, 3, 3],
      frames: true,
      ratios: extendedRatios,
      resolutions: hd,
      switchAudio: true,
      imageMiB: 30,
      videoMiB: 200,
      audioMiB: 15,
      clipBudget: [2, 15],
      referenceBudgetNote: '需要图片或视频，每段 2–15 秒，音频、视频分别合计不超过 15 秒'
    }
  ],
  [
    VIDU_WAN_3,
    {
      label: 'Wan 3',
      duration: [2, 30],
      references: [10, 5, 5],
      frames: true,
      ratios: extendedRatios,
      resolutions: hd,
      audioOnly: true,
      switchAudio: true,
      promptLimit: 20000,
      imageMiB: 20,
      videoMiB: 100,
      audioMiB: 15,
      clipBudget: [1, 15],
      referenceBudgetNote:
        '音频、视频分别合计最多 15 秒；参考视频每段至少 1 秒，输入与输出合计最多 30 秒'
    }
  ],
  [
    VIDU_Q2_PRO_MODEL,
    {
      // Also enforce the 48-frame budget (4/image or video second) before upload.
      label: 'Vidu Q2 Pro',
      duration: [2, 8],
      autoDuration: true,
      references: [12, 19, 0],
      maxTotal: 19,
      referenceBudgetNote: '参考图片张数加参考视频总秒数不超过 12（48 帧槽）'
    }
  ],
  ['3.1', { label: 'Vidu Q2', duration: [2, 8], references: [19, 0, 0], frames: true }],
  ['3.0', { label: 'Vidu Q1', duration: [5, 5], references: [19, 0, 0], frames: true }]
])

export const VIDU_VIDEO_MODELS = [...videos.keys()]

export function isViduVideoModel(modelId: string): boolean {
  return videos.has(modelId)
}

export function viduModelLabel(modelId: string): string {
  const image = viduImageRawModel(modelId)
  return (image ? imageLabels.get(image) : videos.get(modelId)?.label) ?? modelId
}

export function viduVideoProfile(
  modelId: string,
  mode?: VideoGenerationMode
): VideoCapabilities | undefined {
  const spec = videos.get(modelId)
  if (!spec) return undefined
  const min = modelId === VIDU_Q4_MODEL && mode === 'first-frame' ? 3 : spec.duration[0]
  const max = spec.duration[1]
  const durations = Array.from({ length: max - min + 1 }, (_, i) => min + i)
  if (spec.autoDuration) durations.push(-1)
  const [images, video, audio] = spec.references
  // These are the wire operations, not four UI choices. Multi-reference may
  // become text on models with text2video; the frame group may omit its tail.
  const modes: VideoGenerationMode[] = spec.frames
    ? ['text', 'first-frame', 'first-last-frame', 'reference']
    : modelId === VIDU_Q4_MODEL
      ? ['first-frame', 'reference']
      : modelId === VIDU_SEEDANCE_25
        ? ['text', 'reference']
        : ['reference']
  const resolutions = spec.resolutions ?? ['1080p']
  const derived = modelId !== VIDU_WAN_3 && (mode === 'first-frame' || mode === 'first-last-frame')
  return {
    parameterTransport: 'structured',
    modes,
    ratios: [...(spec.ratios ?? nativeRatios)],
    durations,
    resolutions: [...resolutions],
    defaultDuration: min,
    defaultRatio: '16:9',
    defaultResolution:
      spec.resolutions === hd ? '480p' : modelId === VIDU_Q4_MODEL ? '540p' : '1080p',
    supportsFirstLastFrames: !!spec.frames,
    supportsReferenceImages: true,
    supportsReferenceVideo: video > 0,
    supportsReferenceAudio: audio > 0,
    supportsGeneratedAudio: !!spec.switchAudio,
    supportsSeed: false,
    supportsWatermark: false,
    requiresVisualReference: !spec.audioOnly,
    maxReferenceImages: images,
    maxReferenceVideos: video,
    maxReferenceAudios: audio,
    maxReferenceTotal: spec.maxTotal ?? images + video + audio,
    frameRatioDerived: derived,
    maxPromptChars: spec.promptLimit ?? 5000,
    ...(modelId === VIDU_HAPPYWAN ? { fixedGeneratedAudio: true } : {}),
    ...(spec.referenceBudgetNote ? { referenceBudgetNote: spec.referenceBudgetNote } : {}),
    ...(spec.clipBudget
      ? {
          minReferenceDuration: spec.clipBudget[0],
          maxReferenceDuration: spec.clipBudget[1]
        }
      : {}),
    // Seedance rejects exactly 30 MiB; HappyWan accepts it.
    ...(spec.imageMiB
      ? {
          maxReferenceImageBytes:
            spec.imageMiB * MiB -
            Number(modelId === VIDU_SEEDANCE_20 || modelId === VIDU_SEEDANCE_25)
        }
      : {}),
    ...(spec.videoMiB ? { maxReferenceVideoBytes: spec.videoMiB * MiB } : {}),
    ...(spec.audioMiB ? { maxReferenceAudioBytes: spec.audioMiB * MiB } : {})
  }
}

export const VIDU_GIF_PRESETS = ['896x896_9', '640x640_16'] as const
export const VIDU_DEFAULT_GIF_PRESET = VIDU_GIF_PRESETS[0]

export function isViduImage26(modelId: string): boolean {
  const raw = viduImageRawModel(modelId)
  return raw === '3.2_image_2_6_fast' || raw === '3.2_image_2_6_pro'
}

export function viduImageFormats(modelId: string): ('png' | 'gif')[] {
  return isViduImage26(modelId) ? ['png', 'gif'] : isViduImageModel(modelId) ? ['png'] : []
}
