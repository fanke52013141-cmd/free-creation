/**
 * 千问 AI 平台（platform.qianwenai.com）原生语音协议共享真值。
 *
 * 覆盖三条非实时链路：
 * - 语音合成 Qwen-Audio-TTS / CosyVoice：POST {root}/api/v1/services/audio/tts/SpeechSynthesizer
 * - 语音合成 Qwen3-TTS：POST {root}/api/v1/services/aigc/multimodal-generation/generation
 * - 音色复刻 / 音色设计（创建、查询、删除）：POST {root}/api/v1/services/audio/tts/customization
 *
 * 注意：这三条原生路径都不是 OpenAI `/v1/audio/speech` 兼容接口；
 * 非流式请求不得携带 `X-DashScope-SSE: enable`（带了会变成 SSE 流式）。
 * 本模块只做纯函数与常量，不依赖 Electron / Node fs，供主进程网关、模型验证器、渲染层执行器与测试共用。
 */
import type { ModelOperation } from '@free-creation/model-contracts'
import type { SpeechConfig, SpeechFormat } from './speech'

export const QIANWEN_DEFAULT_BASE_URL = 'https://cn-beijing.maas.qianwenaiapi.com/api/v1'
export const QIANWEN_SINGAPORE_BASE_URL = 'https://ap-southeast-1.maas.qianwenaiapi.com/api/v1'
export const QIANWEN_ENROLLMENT_MODEL = 'voice-enrollment'

/** 相对 `<origin>/api/v1` 的服务路径。 */
export const QIANWEN_CUSTOMIZATION_PATH = '/services/audio/tts/customization'
export const QIANWEN_SPEECH_SYNTHESIZER_PATH = '/services/audio/tts/SpeechSynthesizer'
export const QIANWEN_MULTIMODAL_GENERATION_PATH = '/services/aigc/multimodal-generation/generation'

export type QianwenSpeechFamily = 'qwen-audio' | 'cosyvoice' | 'qwen3-tts'

export const QIANWEN_DEFAULT_SPEECH_MODEL = 'qwen-audio-3.0-tts-flash'
export const QIANWEN_DEFAULT_DESIGN_PREVIEW = '各位听众朋友们，大家好，欢迎收听本期音色设计试听。'

/** Qwen3-TTS 官方限制 600 字符；Qwen-Audio / CosyVoice 接口文档未声明固定上限，由服务端校验。 */
export const QIANWEN_QWEN3_TEXT_LIMIT = 600
export const QIANWEN_VOICE_PROMPT_MAX = 500
export const QIANWEN_INSTRUCTION_MAX = 500
export const QIANWEN_DESIGN_PREVIEW_MIN = 15
export const QIANWEN_DESIGN_PREVIEW_MAX = 200
export const QIANWEN_CLONE_MAX_BYTES = 10 * 1024 * 1024
/** 参考音频要求：时长 ≤ 60 秒且内容含至少 5 秒连续朗读，采样率 ≥ 16kHz。 */
export const QIANWEN_CLONE_MIN_DURATION_SEC = 5
export const QIANWEN_CLONE_MAX_DURATION_SEC = 60
export const QIANWEN_CLONE_MIN_SAMPLE_RATE = 16000

export const QIANWEN_SAMPLE_RATES = [8000, 12000, 16000, 22050, 24000, 44100, 48000] as const

/** Qwen3-TTS 的 `input.language_type` 枚举（默认 Auto）。 */
export const QIANWEN_LANGUAGE_TYPES = [
  'Auto',
  'Chinese',
  'English',
  'German',
  'Italian',
  'Portuguese',
  'Spanish',
  'Japanese',
  'Korean',
  'French',
  'Russian'
] as const

/** SpeechSynthesizer 的 `input.language_hints` 常用语种代码（qwen-audio-4-tts 还支持 zh-sh 等方言代码，允许手填）。 */
export const QIANWEN_LANGUAGE_HINTS = [
  'zh', 'en', 'fr', 'de', 'ja', 'ko', 'ru', 'pt', 'th', 'id', 'vi', 'es', 'it', 'ms', 'fil', 'ar'
] as const

export interface QianwenModelPreset {
  modelId: string
  label: string
  operations: ModelOperation[]
  hasSystemVoice: boolean
}

const SYNTH = 'speech.synthesize' as const
const CLONE = 'voice.clone' as const
const DESIGN = 'voice.design' as const

/** 官方「支持模型」矩阵收敛出的非实时预设（实时 qwen-audio-4-live / *-realtime-* 与 Omni 不在此列）。 */
export const QIANWEN_MODEL_PRESETS: readonly QianwenModelPreset[] = [
  {
    modelId: 'qwen-audio-4-tts',
    label: 'qwen-audio-4-tts（支持合成 / 复刻）',
    operations: [SYNTH, CLONE],
    hasSystemVoice: true
  },
  {
    modelId: 'qwen-audio-3.1-tts-plus',
    label: 'qwen-audio-3.1-tts-plus（合成 / 复刻 / 设计）',
    operations: [SYNTH, CLONE, DESIGN],
    hasSystemVoice: true
  },
  {
    modelId: 'qwen-audio-3.1-tts-flash',
    label: 'qwen-audio-3.1-tts-flash（合成 / 复刻 / 设计）',
    operations: [SYNTH, CLONE, DESIGN],
    hasSystemVoice: true
  },
  {
    modelId: 'qwen-audio-3.0-tts-plus',
    label: 'qwen-audio-3.0-tts-plus（合成 / 复刻 / 设计）',
    operations: [SYNTH, CLONE, DESIGN],
    hasSystemVoice: true
  },
  {
    modelId: 'qwen-audio-3.0-tts-flash',
    label: 'qwen-audio-3.0-tts-flash（合成 / 复刻 / 设计）',
    operations: [SYNTH, CLONE, DESIGN],
    hasSystemVoice: true
  },
  {
    modelId: 'cosyvoice-v3.5-plus',
    label: 'cosyvoice-v3.5-plus（合成 / 复刻 / 设计 · 无系统音色）',
    operations: [SYNTH, CLONE, DESIGN],
    hasSystemVoice: false
  },
  {
    modelId: 'cosyvoice-v3.5-flash',
    label: 'cosyvoice-v3.5-flash（合成 / 复刻 / 设计 · 无系统音色）',
    operations: [SYNTH, CLONE, DESIGN],
    hasSystemVoice: false
  },
  {
    modelId: 'cosyvoice-v3-plus',
    label: 'cosyvoice-v3-plus（合成 / 复刻 / 设计）',
    operations: [SYNTH, CLONE, DESIGN],
    hasSystemVoice: true
  },
  {
    modelId: 'cosyvoice-v3-flash',
    label: 'cosyvoice-v3-flash（合成 / 复刻 / 设计）',
    operations: [SYNTH, CLONE, DESIGN],
    hasSystemVoice: true
  },
  {
    modelId: 'cosyvoice-v2',
    label: 'cosyvoice-v2（支持合成 / 复刻，不支持音色设计）',
    operations: [SYNTH, CLONE],
    hasSystemVoice: true
  },
  {
    modelId: 'qwen3-tts-flash',
    label: 'qwen3-tts-flash（仅语音合成，不支持复刻/设计）',
    operations: [SYNTH],
    hasSystemVoice: true
  }
]

/** 官方音色复刻 `target_model` 非实时支持列表（用于本项目的复刻音色可直接接非实时 speech 节点）。 */
export const QIANWEN_CLONE_TARGET_MODELS: readonly string[] = [
  'qwen-audio-4-tts',
  'qwen-audio-3.1-tts-plus',
  'qwen-audio-3.1-tts-flash',
  'qwen-audio-3.0-tts-plus',
  'qwen-audio-3.0-tts-flash',
  'cosyvoice-v3.5-plus',
  'cosyvoice-v3.5-flash',
  'cosyvoice-v3-plus',
  'cosyvoice-v3-flash',
  'cosyvoice-v2'
]

/** 官方音色设计 `target_model` 支持列表（cosyvoice-v2、qwen-audio-4-tts、qwen3-tts 均不支持设计）。 */
export const QIANWEN_DESIGN_TARGET_MODELS: readonly string[] = [
  'cosyvoice-v3.5-plus',
  'cosyvoice-v3.5-flash',
  'cosyvoice-v3-plus',
  'cosyvoice-v3-flash',
  'qwen-audio-3.1-tts-plus',
  'qwen-audio-3.1-tts-flash',
  'qwen-audio-3.0-tts-plus',
  'qwen-audio-3.0-tts-flash'
]

const DEFAULT_VOICES_BY_MODEL: Record<string, string> = {
  'qwen-audio-4-tts': 'longanlingxin_v4',
  'qwen-audio-3.1-tts-plus': 'longanlingxin_v3.1',
  'qwen-audio-3.1-tts-flash': 'longanhuan_v3.1',
  'qwen-audio-3.0-tts-plus': 'longanlingxin',
  'qwen-audio-3.0-tts-flash': 'longanfengyue',
  'cosyvoice-v3-plus': 'longanyang',
  'cosyvoice-v3-flash': 'longanyang',
  'cosyvoice-v2': 'longyingxiao',
  'qwen3-tts-flash': 'Cherry'
}

/** 按官方音色列表核对的常用系统音色（用于节点下拉快捷选择；仍允许手填其它音色 ID）。 */
const SYSTEM_VOICES_BY_MODEL: Record<string, string[]> = {
  'qwen-audio-4-tts': ['longanlingxin_v4', 'longanlingxi_v4', 'longanfengyue_v4', 'tangxiaoning_v4'],
  'qwen-audio-3.1-tts-plus': ['longanlingxin_v3.1', 'xunanchuan_v3.1', 'longanhuan_v3.1', 'longanfengyue_v3.1'],
  'qwen-audio-3.1-tts-flash': ['longanhuan_v3.1', 'longanlingxin_v3.1', 'longanfengyue_v3.1', 'xunanchuan_v3.1'],
  'qwen-audio-3.0-tts-plus': ['longanlingxin', 'longanlufeng'],
  'qwen-audio-3.0-tts-flash': ['longanfengyue', 'longanyuanfei', 'longanlingxi'],
  'cosyvoice-v3-plus': ['longanyang', 'longanhuan'],
  'cosyvoice-v3-flash': ['longanyang', 'longanhuan_v3', 'longhuhu_v3'],
  'cosyvoice-v2': ['longyingxiao', 'longjiqi', 'longhouge', 'longjixin'],
  'qwen3-tts-flash': ['Cherry']
}

export function qianwenSpeechFamily(modelId: string | undefined): QianwenSpeechFamily | null {
  const id = (modelId ?? '').trim()
  if (!id || /realtime|-live/i.test(id)) return null
  if (id.startsWith('qwen-audio-') && id.includes('tts')) return 'qwen-audio'
  if (id.startsWith('cosyvoice-')) return 'cosyvoice'
  if (id.startsWith('qwen3-tts-')) return 'qwen3-tts'
  return null
}

export function qianwenSupportsSpeech(modelId: string): boolean {
  return qianwenSpeechFamily(modelId) !== null
}

export function qianwenSupportsClone(modelId: string): boolean {
  return QIANWEN_CLONE_TARGET_MODELS.includes(modelId.trim())
}

export function qianwenSupportsDesign(modelId: string): boolean {
  return QIANWEN_DESIGN_TARGET_MODELS.includes(modelId.trim())
}

/** cosyvoice-v3.5-plus / flash 官方不支持系统音色，必须传复刻或设计得到的自定义 voice_id。 */
export function qianwenHasSystemVoice(modelId: string): boolean {
  const id = modelId.trim()
  if (id.startsWith('cosyvoice-v3.5')) return false
  return qianwenSupportsSpeech(id)
}

export function defaultQianwenVoice(modelId: string): string {
  const id = modelId.trim()
  if (id in DEFAULT_VOICES_BY_MODEL) return DEFAULT_VOICES_BY_MODEL[id]
  if (!qianwenHasSystemVoice(id)) return ''
  // 兼容带日期快照的官方型号命名：回落到同族已核对的基础音色
  const family = qianwenSpeechFamily(id)
  if (family === 'qwen3-tts') return 'Cherry'
  if (family === 'cosyvoice') return id.includes('v2') ? 'longyingxiao' : 'longanyang'
  if (family === 'qwen-audio') {
    if (id.includes('4-tts')) return 'longanlingxin_v4'
    if (id.includes('3.1')) return 'longanlingxin_v3.1'
    return 'longanlingxin'
  }
  return ''
}

export function qianwenSystemVoices(modelId: string): string[] {
  const id = modelId.trim()
  if (id in SYSTEM_VOICES_BY_MODEL) return [...SYSTEM_VOICES_BY_MODEL[id]]
  const def = defaultQianwenVoice(id)
  return def ? [def] : []
}

export function qianwenTextLimit(modelId: string): number | null {
  return qianwenSpeechFamily(modelId) === 'qwen3-tts' ? QIANWEN_QWEN3_TEXT_LIMIT : null
}

/** `language_hints` 在复刻创建时的支持范围：cosyvoice-v2 与 qwen-audio-4-tts 不支持，传了也应省略。 */
export function qianwenCloneLanguageHintSupported(targetModel: string): boolean {
  const id = targetModel.trim()
  if (id === 'qwen-audio-4-tts' || id === 'cosyvoice-v2') return false
  return qianwenSupportsClone(id)
}

/**
 * 把用户填写的千问 Base URL 规范化为 `<origin>/api/v1` 根。
 * 兼容以下填法：
 * - `https://cn-beijing.maas.qianwenaiapi.com`（裸 origin）
 * - `https://cn-beijing.maas.qianwenaiapi.com/api/v1`（默认推荐填法）
 * - 误粘贴完整 endpoint：`.../api/v1/services/audio/tts/SpeechSynthesizer` 或 `.../customization`
 */
export function qianwenApiRoot(baseUrl: string | undefined): string {
  const raw = (baseUrl ?? '').trim() || QIANWEN_DEFAULT_BASE_URL
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`千问 Base URL 无效：${raw}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('千问 Base URL 必须使用 http 或 https')
  }
  // 保留 path 前缀（如反向代理子路径），剥掉误粘贴的 /services/... 部分
  const servicesIdx = parsed.pathname.indexOf('/services/')
  if (servicesIdx >= 0) parsed.pathname = parsed.pathname.slice(0, servicesIdx)
  let pathname = parsed.pathname.replace(/\/+$/, '')
  if (!pathname.endsWith('/api/v1')) pathname = `${pathname}/api/v1`
  return `${parsed.origin}${pathname}`
}

export function qianwenServiceUrl(baseUrl: string | undefined, servicePath: string): string {
  return `${qianwenApiRoot(baseUrl)}${servicePath}`
}

/** 已知非北京官方地域（音色设计目前仅支持华北 2（北京）接入地址）；自定义反代/本地测试地址不拦截。 */
export function qianwenKnownNonBeijingRegion(baseUrl: string | undefined): boolean {
  try {
    const host = new URL(baseUrl || QIANWEN_DEFAULT_BASE_URL).hostname.toLowerCase()
    if (host.endsWith('.maas.qianwenaiapi.com') && host !== 'cn-beijing.maas.qianwenaiapi.com') return true
    return false
  } catch {
    return false
  }
}

export const QIANWEN_PREFIX_RE = /^[A-Za-z0-9]{1,10}$/

export function isValidQianwenPrefix(value: string): boolean {
  return QIANWEN_PREFIX_RE.test(value)
}

/** 生成符合规则的字母数字前缀（1～10 位）：fallbackTag 仅取字母数字，其余用随机后缀补齐。 */
export function makeQianwenPrefix(fallbackTag = 'cs', randomHex = ''): string {
  const cleanTag = fallbackTag.replace(/[^A-Za-z0-9]/g, '').slice(0, 4) || 'cs'
  const suffixSource = randomHex.replace(/[^a-fA-F0-9]/g, '').slice(0, 6) || Math.random().toString(16).slice(2, 8)
  const suffix = (suffixSource || '000001').padEnd(6, '0')
  return (cleanTag + suffix).slice(0, 10)
}

export interface QianwenHttpRequest {
  url: string
  method: 'POST'
  body: Record<string, unknown>
  format: string
  voice: string
}

function resolveSpeechFormat(format: SpeechFormat | undefined): 'mp3' | 'wav' | 'pcm' | 'opus' {
  if (format === 'wav' || format === 'pcm' || format === 'opus' || format === 'mp3') return format
  return 'mp3'
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(max, Math.max(min, n))
}

/**
 * 构造非流式语音合成请求（不含任何鉴权头，调用方附 `Authorization: Bearer <key>`）。
 * Qwen3-TTS 只发送官方 `input` 表里的 `text`、`voice`、`language_type`；
 * 音量/语速/音调/格式/采样率等字段绝不塞进 Qwen3-TTS 请求体。
 */
export function buildQianwenSpeechRequest(params: {
  baseUrl?: string
  modelId: string
  text: string
  voiceId?: string
  config: Partial<SpeechConfig>
}): QianwenHttpRequest {
  const model = params.modelId.trim()
  const family = qianwenSpeechFamily(model)
  if (!family) {
    throw new Error(`千问语音合成不支持模型「${model || '未选择'}」（实时 live/realtime 模型不在本接口范围）`)
  }
  const text = params.text
  if (!text.trim()) throw new Error('合成文本不能为空')
  const qwen3Limit = qianwenTextLimit(model)
  if (qwen3Limit && text.length > qwen3Limit) {
    throw new Error(`Qwen3-TTS 单次合成文本最多 ${qwen3Limit} 字符（当前 ${text.length} 字符）`)
  }
  const voice = (params.voiceId ?? '').trim() || (params.config?.voiceId ?? '').trim() || defaultQianwenVoice(model)
  if (!voice) {
    throw new Error(`模型 ${model} 不支持系统音色，请填写复刻/设计的音色 ID 或连接上游音色档案`)
  }
  const cfg = params.config ?? {}

  if (family === 'qwen3-tts') {
    const languageType = typeof cfg.qianwenLanguageType === 'string' ? cfg.qianwenLanguageType.trim() : ''
    const input: Record<string, unknown> = { text, voice }
    if (languageType && languageType !== 'Auto') input.language_type = languageType
    return {
      url: qianwenServiceUrl(params.baseUrl, QIANWEN_MULTIMODAL_GENERATION_PATH),
      method: 'POST',
      body: { model, input },
      format: 'wav',
      voice
    }
  }

  const format = resolveSpeechFormat(cfg.format)
  const volume = Math.round(clampNumber(cfg.qianwenVolume, 0, 100, 50))
  const rate = Math.round(clampNumber(cfg.speed, 0.5, 2, 1) * 1000) / 1000
  const pitch = Math.round(clampNumber(cfg.qianwenPitch, 0.5, 2, 1) * 1000) / 1000
  const sampleRateRaw = typeof cfg.qianwenSampleRate === 'number' ? cfg.qianwenSampleRate : 24000
  const sampleRate = (QIANWEN_SAMPLE_RATES as readonly number[]).includes(sampleRateRaw) ? sampleRateRaw : 24000

  const input: Record<string, unknown> = {
    text,
    voice,
    format,
    sample_rate: sampleRate,
    volume,
    rate,
    pitch
  }
  const langHint = (cfg.qianwenLanguageHint ?? '').trim()
  if (langHint) {
    if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(langHint)) {
      throw new Error(`语种提示「${langHint}」格式无效，请填 zh、en 或方言代码如 zh-sh`)
    }
    input.language_hints = [langHint]
  }
  const instruction = (cfg.qianwenInstruction ?? '').trim()
  if (instruction) {
    if (instruction.length > QIANWEN_INSTRUCTION_MAX) {
      throw new Error(`语气/指令内容最多 ${QIANWEN_INSTRUCTION_MAX} 字符`)
    }
    input.instruction = instruction
  }
  if (cfg.aigcWatermark === true) input.enable_aigc_tag = true

  return {
    url: qianwenServiceUrl(params.baseUrl, QIANWEN_SPEECH_SYNTHESIZER_PATH),
    method: 'POST',
    body: { model, input },
    format,
    voice
  }
}

export function buildQianwenCloneCreateBody(params: {
  targetModel: string
  audioDataUri: string
  prefix?: string
  languageHint?: string
}): Record<string, unknown> {
  const targetModel = params.targetModel.trim()
  if (!qianwenSupportsClone(targetModel)) {
    throw new Error(`千问音色复刻不支持目标模型「${targetModel || '未选择'}」`)
  }
  if (!params.audioDataUri.startsWith('data:audio/')) {
    throw new Error('千问音色复刻参考音频必须是公网 URL 或 data:audio/ 开头的 Base64 Data URI')
  }
  const prefix = (params.prefix ?? '').trim() || makeQianwenPrefix('cs')
  if (!isValidQianwenPrefix(prefix)) {
    throw new Error('千问音色前缀（voiceId）只能由 1～10 位英文字母或数字组成')
  }
  const input: Record<string, unknown> = {
    action: 'create_voice',
    target_model: targetModel,
    prefix,
    audio: params.audioDataUri
  }
  const hint = (params.languageHint ?? '').trim()
  if (hint && qianwenCloneLanguageHintSupported(targetModel)) {
    if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(hint)) {
      throw new Error(`参考音频语种提示「${hint}」格式无效`)
    }
    input.language_hints = [hint]
  }
  return { model: QIANWEN_ENROLLMENT_MODEL, input }
}

export function buildQianwenDesignCreateBody(params: {
  targetModel: string
  voicePrompt: string
  previewText: string
  prefix?: string
  languageHint?: string
  sampleRate?: number
}): Record<string, unknown> {
  const targetModel = params.targetModel.trim()
  if (!qianwenSupportsDesign(targetModel)) {
    throw new Error(`千问音色设计不支持目标模型「${targetModel || '未选择'}」（cosyvoice-v2、qwen-audio-4-tts、qwen3-tts 不在支持列表）`)
  }
  const voicePrompt = params.voicePrompt.trim()
  if (!voicePrompt) throw new Error('千问音色设计描述不能为空')
  if (voicePrompt.length > QIANWEN_VOICE_PROMPT_MAX) {
    throw new Error(`千问音色设计描述最多 ${QIANWEN_VOICE_PROMPT_MAX} 字符（当前 ${voicePrompt.length} 字符）`)
  }
  const previewText = params.previewText.trim()
  if (
    previewText.length < QIANWEN_DESIGN_PREVIEW_MIN ||
    previewText.length > QIANWEN_DESIGN_PREVIEW_MAX
  ) {
    throw new Error(
      `千问音色设计试听文本需为 ${QIANWEN_DESIGN_PREVIEW_MIN}～${QIANWEN_DESIGN_PREVIEW_MAX} 字符（当前 ${previewText.length} 字符）`
    )
  }
  const prefix = (params.prefix ?? '').trim() || makeQianwenPrefix('vd')
  if (!isValidQianwenPrefix(prefix)) {
    throw new Error('千问音色前缀（voiceId）只能由 1～10 位英文字母或数字组成')
  }
  const input: Record<string, unknown> = {
    action: 'create_voice',
    target_model: targetModel,
    voice_prompt: voicePrompt,
    preview_text: previewText,
    prefix
  }
  const hint = (params.languageHint ?? '').trim()
  if (hint) {
    if (hint !== 'zh' && hint !== 'en') throw new Error("千问音色设计 language_hints 仅支持 'zh' 或 'en'")
    input.language_hints = [hint]
  }
  const sr = params.sampleRate && (QIANWEN_SAMPLE_RATES as readonly number[]).includes(params.sampleRate)
    ? params.sampleRate
    : 24000
  return {
    model: QIANWEN_ENROLLMENT_MODEL,
    input,
    // 官方参数表：sample_rate 与 response_format 位于顶层 parameters（与 model、input 平级）
    parameters: { sample_rate: sr, response_format: 'wav' }
  }
}

export function buildQianwenQueryVoiceBody(voiceId: string): Record<string, unknown> {
  return {
    model: QIANWEN_ENROLLMENT_MODEL,
    input: { action: 'query_voice', voice_id: voiceId }
  }
}

export function buildQianwenDeleteVoiceBody(voiceId: string): Record<string, unknown> {
  return {
    model: QIANWEN_ENROLLMENT_MODEL,
    input: { action: 'delete_voice', voice_id: voiceId }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function parseQianwenSpeechResult(payload: unknown): { audioUrl: string; audioBase64: string; requestId: string } {
  const root = asRecord(payload)
  const output = asRecord(root.output)
  const audio = asRecord(output.audio)
  const audioUrl = typeof audio.url === 'string' ? audio.url.trim() : ''
  const audioBase64 = typeof audio.data === 'string' ? audio.data.trim() : ''
  const requestId = typeof root.request_id === 'string' ? root.request_id : ''
  return { audioUrl, audioBase64, requestId }
}

export function parseQianwenCreatedVoice(payload: unknown): { voiceId: string; targetModel: string } {
  const root = asRecord(payload)
  const output = asRecord(root.output)
  return {
    voiceId: typeof output.voice_id === 'string' ? output.voice_id.trim() : '',
    targetModel: typeof output.target_model === 'string' ? output.target_model.trim() : ''
  }
}

export function parseQianwenDesignResult(payload: unknown): {
  voiceId: string
  targetModel: string
  previewBase64: string
  responseFormat: string
  requestId: string
} {
  const root = asRecord(payload)
  const output = asRecord(root.output)
  const preview = asRecord(output.preview_audio)
  return {
    voiceId: typeof output.voice_id === 'string' ? output.voice_id.trim() : '',
    targetModel: typeof output.target_model === 'string' ? output.target_model.trim() : '',
    previewBase64: typeof preview.data === 'string' ? preview.data.trim() : '',
    responseFormat: typeof preview.response_format === 'string' ? preview.response_format.trim() : 'wav',
    requestId: typeof root.request_id === 'string' ? root.request_id : ''
  }
}

export function parseQianwenVoiceStatus(payload: unknown): { status: string; targetModel: string } {
  const output = asRecord(asRecord(payload).output)
  return {
    status: typeof output.status === 'string' ? output.status.trim().toUpperCase() : '',
    targetModel: typeof output.target_model === 'string' ? output.target_model.trim() : ''
  }
}
