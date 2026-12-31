/**
 * Discoverable *write* fields for external node configuration. The very same
 * schemas drive node.type.get and graph.patch's pre-mutation field checks.
 * They describe portable shapes, not model availability or authorization.
 * Unknown top-level fields deliberately pass through for custom/legacy nodes.
 */
import { z } from 'zod'
import {
  ALL_IMAGE_ASPECT_RATIOS,
  imageCapabilitiesFor,
  imageGenerationRatios
} from '../image-capabilities'
import { IMAGE_EDIT_RESOLUTIONS, MAX_IMAGE_EDIT_INSTRUCTION } from '../image-edit'
import { DEFAULT_IMAGE_SPLIT_CONFIG, MAX_IMAGE_SPLIT_TILES } from '../image-split'
import {
  DEFAULT_IMAGE_CROP_CONFIG,
  IMAGE_CROP_ASPECT_RATIOS,
  parseImageCropConfig,
  validateImageCropConfig
} from '../image-crop'
import { DEFAULT_SILENCE_TRIM_CONFIG } from '../silence-trim'
import { STRUCTURED_SCHEMA_OPTIONS } from '../structured-data'
import { DEFAULT_TTS_CONFIG, isValidMiniMaxVoiceId, TTS_LANGUAGE_BOOSTS } from '../tts'
import { DEFAULT_VIDEO_CLAY_CONFIG, DEFAULT_VIDEO_DEPTH_CONFIG } from '../video-conversion'
import { DEFAULT_VOICE_DESIGN_CONFIG, VOICE_DESIGN_PREVIEW_LIMIT } from '../voice-design'
import {
  QIANWEN_DESIGN_TARGET_MODELS,
  QIANWEN_LANGUAGE_TYPES,
  QIANWEN_SAMPLE_RATES,
  isValidQianwenPrefix
} from '../qianwen-tts'
import { normalizeWebsiteUrl } from '../website-link'
import { DEFAULT_SOUND_ADJUST_CONFIG } from '../sound-adjust'
import { ARK_AUDIO_MODEL, DEFAULT_SPEECH_CONFIG, SPEECH_BACKENDS, isSpeechLanguageBoostSupported } from '../speech'
import { VIDU_GIF_PRESETS } from '../vidu-models'
import { videoCapabilitiesFor } from '../video-capabilities'
import { AI_PROCESS_MAX_OUTPUT_TOKENS } from '../engine/ai-process-limits'

const opt = <T extends z.ZodRawShape>(shape: T): z.ZodType => z.looseObject(shape).partial()
const bool = z.boolean()
const string = z.string()
const millisecond = z.int().nonnegative()
const model = { modelKey: string, featureKey: string }
const image = {
  ...model,
  size: string,
  aspectRatio: z.enum(ALL_IMAGE_ASPECT_RATIOS),
  resolution: z.enum(IMAGE_EDIT_RESOLUTIONS),
  outputFormat: z.enum(['png', 'gif']),
  gifPreset: z.enum(VIDU_GIF_PRESETS)
}
const splitCount = z.int().min(1).max(MAX_IMAGE_SPLIT_TILES)
const fraction = z.number().min(0).max(1)
const point = z.strictObject({ x: fraction, y: fraction })
const localVideoResolution = z.union([z.literal(512), z.literal(768), z.literal(1024)])
const voiceRouting = { providerId: string, modelId: string, voiceId: string }
const schemaByType: Readonly<Partial<Record<string, z.ZodType>>> = {
  'image-crop': opt({
    mode: z.enum(['rect', 'quad']),
    aspectRatio: z.enum(Object.keys(IMAGE_CROP_ASPECT_RATIOS)),
    rect: z
      .strictObject({
        x: fraction,
        y: fraction,
        width: z.number().min(0.0001).max(1),
        height: z.number().min(0.0001).max(1)
      })
      .describe('Normalized rectangle, x + width and y + height must not exceed 1.')
      .meta({ default: DEFAULT_IMAGE_CROP_CONFIG.rect }),
    points: z
      .array(point)
      .length(4)
      .describe(
        'Top-left, top-right, bottom-left, bottom-right; a quad must not cross or collapse.'
      )
      .meta({ default: DEFAULT_IMAGE_CROP_CONFIG.points })
  }),
  website: opt({
    name: string,
    url: string.describe(
      'HTTP(S) address; bare host names are accepted. No userinfo; empty for a draft.'
    )
  }),
  'video-depth': opt({
    version: z.literal(1),
    maxResolution: localVideoResolution,
    nearColor: z.enum(['white', 'black']),
    preserveAudio: bool
  }),
  'video-clay': opt({
    version: z.union([z.literal(1), z.literal(2)]),
    maxResolution: localVideoResolution,
    preserveAudio: bool,
    preset: z.enum(['soft', 'studio', 'structure']),
    quality: z.enum(['fast', 'standard', 'fine']),
    reliefStrength: z.number().min(0.25).max(5),
    lightAzimuth: z.number().min(0).max(359),
    lightElevation: z.number().min(5).max(85),
    ambientLight: z.number().min(0).max(0.9),
    shadowStrength: fraction,
    temporalStability: fraction,
    fieldOfView: z.number().min(25).max(90)
  }),
  'silence-trim': opt({
    version: z.literal(1),
    engine: z.enum(['silence', 'vad']),
    thresholdDb: z.number().min(-60).max(0),
    vadThreshold: z.number().min(0.05).max(0.95),
    minGapMs: millisecond.max(10_000),
    marginMs: millisecond.max(1000),
    keepGapMs: millisecond.max(2000)
  }),
  'asr-subtitle': opt({
    backend: z.enum(['local', 'volc-flash']),
    language: z.enum(['auto', 'zh', 'en', 'yue', 'ja', 'ko']),
    providerId: string,
    maxCharsPerLine: z.int().min(6).max(60),
    maxDurationMs: z.int().min(1000).max(15000)
  }),
  'voice-design': opt({
    ...voiceRouting,
    previewText: string.max(VOICE_DESIGN_PREVIEW_LIMIT).describe('试听文本；MiniMax 1–500 字符，千问 15–200 字符（与所选目标模型一致）'),
    aigcWatermark: bool,
    qianwenLanguageHint: z.enum(['zh', 'en', '']).describe('千问音色设计预览语种提示（zh/en，空为自动；仅千问生效）')
  }),
  tts: opt({
    ...voiceRouting,
    voiceId: string.describe(
      'MiniMax: 留空自动，或 8–256 位 ASCII 字母/数字/-/_（首字母、尾字母数字）；千问: 留空自动，或 1–10 位字母数字前缀。'
    ),
    backend: z.enum(['minimax', 'qianwen']),
    needNoiseReduction: bool,
    needVolumeNormalization: bool,
    aigcWatermark: bool,
    textValidation: string.max(200),
    accuracy: fraction,
    languageBoost: z.enum(TTS_LANGUAGE_BOOSTS.map(({ value }) => value)),
    promptText: string,
    qianwenLanguageHint: string.max(20).describe('千问复刻参考音频语种提示（如 zh、en；cosyvoice-v2 与 qwen-audio-4-tts 不支持会自动忽略）')
  }),
  processor: opt({
    operation: z.enum(['pass', 'pick', 'template']),
    valueType: z.enum(['string', 'number', 'boolean', 'object', 'array', 'any']),
    fallback: string,
    path: string,
    template: string
  }),
  structured: opt({
    schema: z
      .union(
        STRUCTURED_SCHEMA_OPTIONS.map(({ schema }) =>
          z.strictObject({ id: z.literal(schema.id), version: z.literal(schema.version) })
        )
      )
      .meta({ default: { id: 'json.any', version: 1 } })
  }),
  iterate: opt({
    onFailure: z.enum(['skip', 'fail', 'retry']),
    maxRetries: z.int().min(0).max(10),
    limit: z.int().nonnegative(),
    runMode: z.enum(['all', 'resume', 'failed', 'changed']),
    concurrency: z.int().min(1).max(4)
  }),
  'image-gen': opt({
    ...image,
    requireReference: bool.describe('Require at least one bound image; never fall back to paid text-only generation.'),
    providerKey: string,
    count: z.int().min(1).max(9),
    background: z.literal('transparent')
  }),
  'image-edit': opt({ ...image, instruction: string.max(MAX_IMAGE_EDIT_INSTRUCTION) }),
  'image-split': opt({
    rows: splitCount,
    columns: splitCount,
    xCuts: z.array(z.number().gt(0).lt(1)).max(63).describe('Interior vertical separators in increasing source-X order; [] restores equal spacing.'),
    yCuts: z.array(z.number().gt(0).lt(1)).max(63).describe('Interior horizontal separators in increasing source-Y order; [] restores equal spacing.'),
    scalePercent: z.number().min(1).max(100)
  }),
  video: opt({
    ...model,
    mode: z.enum(['reference', 'first-last-frame', 'first-frame', 'text']),
    params: z
      .strictObject({
        sourceOperation: z.enum(['edit', 'extend']),
        duration: z.int(),
        generateAudio: bool,
        ratio: string,
        resolution: string,
        seed: z.int(),
        watermark: bool
      })
      .partial()
  }),
  'video-frame': opt({
    mode: z.enum(['first', 'last', 'custom']),
    timeMs: millisecond,
    format: z.enum(['png', 'jpg'])
  }),
  'video-clip': opt({
    version: z.literal(3),
    ranges: z.array(z.object({startMs:millisecond,endMs:millisecond}).strict().refine(r => r.endMs>r.startMs)).min(1).max(12),
    startMs: millisecond,
    endMs: millisecond,
    keepVideo: bool,
    keepAudio: bool,
    includeAudio: bool,
    quality: z.enum(['fast', 'balanced', 'high']),
    audioFormat: z.enum(['wav', 'm4a']),
    audioSampleRate: z.union([z.literal(44100), z.literal(48000)]),
    extractVocals: bool,
    vocalMode: z.enum(['fast', 'quality'])
  }),
  speech: opt({
    arkMode: z.enum(['speech','sound-design']),
    enableSubtitle: bool,
    speechRate: z.int().min(-50).max(100),
    loudnessRate: z.int().min(-50).max(100),
    pitchRate: z.int().min(-12).max(12),
    featureKey: string,
    backend: z.enum(SPEECH_BACKENDS.map(({ value }) => value)),
    providerId: string,
    modelId: string,
    voiceId: string,
    speed: z.number().min(0.5).max(2),
    volume: z.number().min(0.01).max(10),
    pitch: z.number().min(-12).max(12),
    qianwenVolume: z.int().min(0).max(100).describe('千问音量 0–100（默认 50；Qwen3-TTS 不支持）'),
    qianwenPitch: z.number().min(0.5).max(2).describe('千问音调倍率 0.5–2.0（默认 1.0；Qwen3-TTS 不支持）'),
    qianwenSampleRate: z.number().int().refine(
      (value) => (QIANWEN_SAMPLE_RATES as readonly number[]).includes(value),
      'expected one of 8000, 12000, 16000, 22050, 24000, 44100, 48000'
    ).describe('千问采样率（Qwen3-TTS 不支持）'),
    qianwenLanguageHint: string.max(20).describe('千问语言提示代码（如 zh、en、zh-sh 方言；Qwen3-TTS 请改用 qianwenLanguageType）'),
    qianwenLanguageType: z.enum(QIANWEN_LANGUAGE_TYPES).describe('千问 Qwen3-TTS 语种（Auto/Chinese/English 等）'),
    qianwenInstruction: string.max(500).describe('千问语气与情感自然语言指令（≤500 字符；Qwen3-TTS 非流式不支持）'),
    localDevice: z.enum(['cpu', 'cuda']),
    localFp16: bool,
    durationFactor: z.number().min(0.5).max(2)
  }),
  'sound-adjust': opt({
    mode: z.enum(['rate', 'duration']),
    rate: z.number().min(0.25).max(4),
    targetDurationMs: z.int().min(100).max(36_000_000),
    volumePercent: z.int().min(0).max(300)
  }),
  'ai-process': opt({
    ...model,
    system: string,
    mode: z.enum(['text', 'markdown', 'json']),
    temperature: z.number().min(0).max(2),
    maxTokens: z.int().min(1).max(AI_PROCESS_MAX_OUTPUT_TOKENS)
  })
}

const defaultsByType: Readonly<Record<string, Record<string, string | number | boolean>>> = {
  'image-crop': {
    mode: DEFAULT_IMAGE_CROP_CONFIG.mode,
    aspectRatio: DEFAULT_IMAGE_CROP_CONFIG.aspectRatio
  },
  'video-depth': { ...DEFAULT_VIDEO_DEPTH_CONFIG },
  'video-clay': { ...DEFAULT_VIDEO_CLAY_CONFIG },
  'silence-trim': { ...DEFAULT_SILENCE_TRIM_CONFIG },
  'asr-subtitle': { backend: 'local', language: 'auto', maxCharsPerLine: 18, maxDurationMs: 4500 },
  'voice-design': {
    providerId: DEFAULT_VOICE_DESIGN_CONFIG.providerId,
    modelId: DEFAULT_VOICE_DESIGN_CONFIG.modelId,
    voiceId: DEFAULT_VOICE_DESIGN_CONFIG.voiceId,
    previewText: DEFAULT_VOICE_DESIGN_CONFIG.previewText,
    aigcWatermark: DEFAULT_VOICE_DESIGN_CONFIG.aigcWatermark
  },
  tts: {
    backend: DEFAULT_TTS_CONFIG.backend,
    modelId: DEFAULT_TTS_CONFIG.modelId,
    providerId: DEFAULT_TTS_CONFIG.providerId,
    voiceId: DEFAULT_TTS_CONFIG.voiceId,
    needNoiseReduction: DEFAULT_TTS_CONFIG.needNoiseReduction,
    needVolumeNormalization: DEFAULT_TTS_CONFIG.needVolumeNormalization,
    aigcWatermark: DEFAULT_TTS_CONFIG.aigcWatermark,
    accuracy: DEFAULT_TTS_CONFIG.accuracy,
    textValidation: DEFAULT_TTS_CONFIG.textValidation,
    languageBoost: DEFAULT_TTS_CONFIG.languageBoost,
    promptText: DEFAULT_TTS_CONFIG.promptText
  },
  processor: { operation: 'pass', valueType: 'any', fallback: '', path: '', template: '' },
  iterate: { onFailure: 'skip', maxRetries: 0, limit: 0, runMode: 'all', concurrency: 2 },
  'image-gen': { count: 1 },
  'image-split': {
    rows: DEFAULT_IMAGE_SPLIT_CONFIG.rows,
    columns: DEFAULT_IMAGE_SPLIT_CONFIG.columns,
    scalePercent: DEFAULT_IMAGE_SPLIT_CONFIG.scalePercent
  },
  speech: {
    backend: DEFAULT_SPEECH_CONFIG.backend,
    speed: DEFAULT_SPEECH_CONFIG.speed,
    volume: DEFAULT_SPEECH_CONFIG.volume,
    pitch: DEFAULT_SPEECH_CONFIG.pitch
  },
  'sound-adjust': {
    mode: DEFAULT_SOUND_ADJUST_CONFIG.mode,
    rate: DEFAULT_SOUND_ADJUST_CONFIG.rate,
    volumePercent: DEFAULT_SOUND_ADJUST_CONFIG.volumePercent,
    targetDurationMs: DEFAULT_SOUND_ADJUST_CONFIG.targetDurationMs
  },
  'ai-process': { mode: 'text', temperature: 0.7, maxTokens: AI_PROCESS_MAX_OUTPUT_TOKENS }
}
const schemaCache = new Map<string, Record<string, unknown>>()

/** Offline adapter rules, never proof that a model is configured, paid for or reachable. */
export const agentModelProfileInput = z
  .object({
    provider: z.enum([
      'image-relay-999',
      'openai',
      'relay',
      'openrouter',
      'toapis',
      'dreamina',
      'vidu',
      'minimax',
      'seedance',
      'qianwen-web',
      'volc-speech'
    ]),
    modelId: z.string().trim().min(1).max(200),
    outputFormat: z.enum(['png', 'gif']).optional(),
    hasReferences: z.boolean().optional(),
    gatewayProxy: z.boolean().optional(),
    mode: z.enum(['reference', 'text', 'first-frame', 'first-last-frame']).optional()
  })
  .strict()
export type AgentModelProfileInput = z.infer<typeof agentModelProfileInput>
type AgentModelProfile = {
  source: 'offline-adapter-rules'
  provider: AgentModelProfileInput['provider']
  modelId: string
  availableOptions: Record<string, unknown>
}

export function agentModelProfile(
  typeId: string,
  context: AgentModelProfileInput
): AgentModelProfile | undefined {
  const { provider, modelId } = context
  if (typeId === 'speech' && provider === 'volc-speech' && modelId === ARK_AUDIO_MODEL) {
    return { source:'offline-adapter-rules', provider, modelId, availableOptions: {
      modes:['speech','sound-design'], referencePort:'in-audio', referenceAudioFormats:['wav','mp3'],
      maxReferencesIncludingSpeaker:6, referenceDurationSeconds:[2,30], maxReferenceBytes:15*1024*1024,
      outputFormat:'wav', sampleRate:44100, subtitleFormat:'srt', supportsWaveformContinuation:false
    } }
  }
  if (typeId === 'image-gen' || typeId === 'image-edit') {
    if (!['image-relay-999', 'openai', 'relay', 'openrouter', 'toapis', 'dreamina', 'vidu'].includes(provider))
      return undefined
    const caps = imageCapabilitiesFor(provider, modelId, {
      hasReferences: context.hasReferences,
      outputFormat: context.outputFormat
    })
    return {
      source: 'offline-adapter-rules' as const,
      provider,
      modelId,
      availableOptions: {
        ratios: typeId === 'image-gen' ? imageGenerationRatios(caps) : caps.ratios,
        resolutions: caps.resolutions,
        outputFormats: caps.outputFormats,
        gifPresets: caps.gifPresets,
        supportsTransparentBackground: caps.supportsTransparentBackground,
        maxReferenceImages: caps.maxReferenceImages
      }
    }
  }
  if (
    typeId === 'video' &&
    ['minimax', 'seedance', 'dreamina', 'qianwen-web', 'vidu'].includes(provider)
  ) {
    const caps = videoCapabilitiesFor(provider, modelId, {
      mode: context.mode,
      gatewayProxy: context.gatewayProxy
    })
    return {
      source: 'offline-adapter-rules' as const,
      provider,
      modelId,
      availableOptions: {
        modes: caps.modes,
        ratios: caps.ratios,
        resolutions: caps.resolutions,
        durations: caps.durations,
        supportsGeneratedAudio: caps.supportsGeneratedAudio,
        supportsSeed: caps.supportsSeed,
        supportsWatermark: caps.supportsWatermark,
        maxReferenceImages: caps.maxReferenceImages,
        maxReferenceVideos: caps.maxReferenceVideos,
        maxReferenceAudios: caps.maxReferenceAudios,
        frameRatioDerived: caps.frameRatioDerived
      }
    }
  }
  return undefined
}

type AgentNodeConfigContract = {
  coverage: 'listed-fields'
  patchSemantics: 'shallow-merge-null-deletes'
  schema: Record<string, unknown>
  defaults: Record<string, string | number | boolean>
  modelDependent: boolean
}

export function agentNodeConfigContract(typeId: string): AgentNodeConfigContract | undefined {
  const schema = schemaByType[typeId]
  if (!schema) return undefined
  let jsonSchema = schemaCache.get(typeId)
  if (!jsonSchema) {
    jsonSchema = z.toJSONSchema(schema) as Record<string, unknown>
    schemaCache.set(typeId, jsonSchema)
  }
  return {
    coverage: 'listed-fields' as const,
    // graph.patch mergeConfig is shallow: a params object replaces the whole object.
    patchSemantics: 'shallow-merge-null-deletes' as const,
    schema: jsonSchema,
    defaults: defaultsByType[typeId] ?? {},
    // Global type domains may be wider than a chosen model's supported subset.
    modelDependent:
      typeId === 'video' ||
      typeId === 'image-gen' ||
      typeId === 'image-edit' ||
      typeId === 'speech' ||
      typeId === 'ai-process' ||
      typeId === 'voice-design' ||
      typeId === 'tts' ||
      typeId === 'asr-subtitle'
  }
}

/**
 * Only validate keys a caller explicitly supplies. Updating a title on a
 * migrated node must not rewrite or reject a historical configuration. Null
 * removes a top-level field in graph.patch, it is not a literal field value.
 */
export function agentNodeConfigIssue(
  typeId: string,
  patch: Record<string, unknown>,
  effectiveJson: string
): string | undefined {
  const schema = schemaByType[typeId]
  if (!schema) return undefined
  const changed = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== null))
  const parsed = schema.safeParse(changed)
  if (!parsed.success) {
    const e = parsed.error.issues[0]
    return `config.${e.path.map(String).join('.') || '(root)'}: ${e.message}`
  }
  if (typeId === 'speech' && 'arkMode' in changed) {
    const effective = JSON.parse(effectiveJson) as Record<string, unknown>
    if (effective.backend !== 'volc' || (effective.modelId && effective.modelId !== ARK_AUDIO_MODEL))
      return 'config.arkMode: requires the Volcengine Seed Audio 1.5 model'
  }
  if (
    typeId === 'website' &&
    typeof patch.url === 'string' &&
    patch.url.trim() &&
    !normalizeWebsiteUrl(patch.url)
  )
    return 'config.url: expected an HTTP(S) address without userinfo'
  const effectiveObj = JSON.parse(effectiveJson) as Record<string, unknown>
  const ttsQianwen = typeId === 'tts' && effectiveObj.backend === 'qianwen'
  if (typeId === 'tts' && typeof patch.voiceId === 'string' && patch.voiceId.trim()) {
    const id = patch.voiceId.trim()
    if (ttsQianwen) {
      if (!isValidQianwenPrefix(id)) return 'config.voiceId: expected 1–10 alphanumeric characters for Qianwen voice prefix'
    } else if (!isValidMiniMaxVoiceId(id)) {
      return 'config.voiceId: expected a valid MiniMax voice id'
    }
  }
  if (typeId === 'tts' && !ttsQianwen && ('languageBoost' in patch || 'modelId' in patch || 'backend' in patch)) {
    const modelId =
      typeof effectiveObj.modelId === 'string' && effectiveObj.modelId
        ? effectiveObj.modelId
        : DEFAULT_TTS_CONFIG.modelId
    if (
      typeof effectiveObj.languageBoost === 'string' &&
      !isSpeechLanguageBoostSupported(modelId, effectiveObj.languageBoost)
    )
      return 'config.languageBoost: not available for the selected clone model'
  }
  if (typeId === 'voice-design' && ('previewText' in patch || 'modelId' in patch || 'voiceId' in patch)) {
    const modelId = typeof effectiveObj.modelId === 'string' ? effectiveObj.modelId : ''
    if ((QIANWEN_DESIGN_TARGET_MODELS as readonly string[]).includes(modelId)) {
      const preview = typeof effectiveObj.previewText === 'string' ? effectiveObj.previewText : ''
      if (preview.length < 15 || preview.length > 200) {
        return 'config.previewText: 千问音色设计的试听文本须为 15–200 字符（切换千问目标模型时请同包设置 15–200 字的 previewText）'
      }
      const voiceId = typeof effectiveObj.voiceId === 'string' ? effectiveObj.voiceId.trim() : ''
      if (voiceId && !isValidQianwenPrefix(voiceId)) {
        return 'config.voiceId: 千问音色设计的前缀须为 1–10 位字母或数字'
      }
    }
  }
  if (typeId === 'image-crop') {
    if (patch.rect) {
      const { x, y, width, height } = patch.rect as typeof DEFAULT_IMAGE_CROP_CONFIG.rect
      if (width > 1 - x + Number.EPSILON || height > 1 - y + Number.EPSILON)
        return 'config.rect: region exceeds the image boundary'
    }
    if ('points' in patch || 'mode' in patch) {
      const effective = parseImageCropConfig(effectiveJson)
      const issue = validateImageCropConfig(effective)
      if (issue) return 'config.points: ' + issue
    }
  }
  if (typeId === 'image-split') {
    // The proposal constructs effectiveJson by merging this patch into defaults
    // or the current node. Do not silently clamp the other side of the grid.
    const effective = JSON.parse(effectiveJson) as Record<string, unknown>
    const rows = effective.rows ?? DEFAULT_IMAGE_SPLIT_CONFIG.rows
    const columns = effective.columns ?? DEFAULT_IMAGE_SPLIT_CONFIG.columns
    for (const [key, count] of [['xCuts', columns], ['yCuts', rows]] as const) {
      const cuts = effective[key]
      if (cuts === undefined || (Array.isArray(cuts) && !cuts.length)) continue
      if (typeof count !== 'number' || !Array.isArray(cuts) || cuts.length !== count - 1 ||
        cuts.some((v, i) => !Number.isFinite(v) || v <= (i ? cuts[i - 1] : 0) || v >= 1))
        return `config.${key}: expected ${Number(count) - 1} increasing interior separators, or [] for equal spacing`
    }
    if (
      typeof rows === 'number' &&
      typeof columns === 'number' &&
      rows * columns > MAX_IMAGE_SPLIT_TILES
    )
      return `config.rows × config.columns: must not exceed ${MAX_IMAGE_SPLIT_TILES}`
  }
  return undefined
}
