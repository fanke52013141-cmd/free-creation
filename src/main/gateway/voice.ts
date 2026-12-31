import { generationAdmission } from './generation-admission'
// 音色能力网关（MiniMax）：文件上传 / 快速复刻 / 音色设计。
//
// 与 audio.ts 的分工：audio.ts 只负责「把文本变成音频」，本文件负责「把音色变成
// 可复用的 voice_id」。两者都不在渲染层直连供应商，渲染层只能经 window.api。
import type { VoiceDesignInput, VoiceDesignResult } from '../../shared/contracts'
import type { ProviderConfig } from '../../shared/types'
import { randomUUID } from 'crypto'
import {
  DEFAULT_TTS_CONFIG,
  MINIMAX_CLONE_MAX_BYTES,
  MINIMAX_CLONE_MAX_SECONDS,
  MINIMAX_CLONE_MIMES,
  MINIMAX_CLONE_MIN_SECONDS,
  MINIMAX_VOICE_CLONE_MODELS,
  formatReferenceAudioDurationIssue,
  isValidMiniMaxVoiceId,
  normalizeMiniMaxVoiceId,
  TTS_LANGUAGE_BOOSTS,
  type TtsConfig
} from '../../shared/tts'
import { VOICE_DESIGN_PREVIEW_LIMIT } from '../../shared/voice-design'
import { isSpeechLanguageBoostSupported } from '../../shared/speech'
import { saveBufferAsset } from '../store/media.repo'
import { probeMedia } from '../media/media-probe'
import { getProvider } from './providers.repo'
import { designQianwenVoiceAfterAdmission } from './qianwen-voice'
import { exactJsonInteger, opaqueId, parseProtocolJson } from './protocol-ids'
import { GatewayError } from './factory'
import {
  CONTROL_TIMEOUT_MS,
  SYNTHESIS_TIMEOUT_MS,
  UPLOAD_TIMEOUT_MS,
  fetchUpstream
} from './upstream-fetch'
import { describeUpstreamHttpError } from '../../shared/upstream-error'

/**
 * 上游错误统一出口：MiniMax 失败时可能是 JSON 错误体，也可能是网关的 HTML 错误页。
 * 归一化后节点看到的是一句能行动的话，而不是被截断的响应体。
 */
function upstreamError(status: number, body: string, context: string): GatewayError {
  const error = describeUpstreamHttpError(status, body, context)
  return new GatewayError(error.code, error.message)
}

interface MiniMaxEnvelope {
  base_resp?: { status_code?: number; status_msg?: string }
}

function assertMiniMaxOk(payload: MiniMaxEnvelope | null, prefix: string): void {
  const baseResp = payload?.base_resp
  if (baseResp && typeof baseResp.status_code === 'number' && baseResp.status_code !== 0) {
    throw new GatewayError(
      'UPSTREAM_ERROR',
      `${prefix}：${baseResp.status_msg || `错误码 ${baseResp.status_code}`}`
    )
  }
}

async function requireMiniMax(providerId: string): Promise<ProviderConfig> {
  const provider = await getProvider(providerId)
  if (!provider) throw new GatewayError('PROVIDER_NOT_FOUND', '供应商不存在')
  if (provider.specId !== 'minimax') {
    throw new GatewayError('INVALID_INPUT', '音色复刻与音色设计只能选择 MiniMax 供应商')
  }
  if (!provider.apiKey) {
    throw new GatewayError('PROVIDER_NO_KEY', 'MiniMax API Key 不可用，请在模型供应商中重新配置密钥')
  }
  return provider
}

/** 上传克隆参考音频或辅助提示音，返回 MiniMax file_id。 */
export async function uploadMiniMaxFile(
  provider: ProviderConfig,
  purpose: 'voice_clone' | 'prompt_audio',
  file: { buf: Buffer; mime: string; fileName: string }
): Promise<number | string> {
  const base = provider.baseURL.replace(/\/+$/, '')
  const form = new FormData()
  form.set('purpose', purpose)
  form.set('file', new Blob([new Uint8Array(file.buf)], { type: file.mime }), file.fileName)

  const res = await fetchUpstream(
    `${base}/v1/files/upload`,
    {
      method: 'POST',
      headers: { ...provider.headers, Authorization: `Bearer ${provider.apiKey}` },
      body: form
    },
    UPLOAD_TIMEOUT_MS,
    'MiniMax 上传音频'
  )
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw upstreamError(res.status, detail, 'MiniMax 上传音频失败')
  }
  const payload = parseProtocolJson(await res.text()) as MiniMaxEnvelope & {
    file?: { file_id?: number | string }
  }
  assertMiniMaxOk(payload, 'MiniMax 上传音频失败')
  const fileId = opaqueId(payload?.file?.file_id)
  if (!fileId || !/^[1-9]\d*$/.test(fileId)) {
    throw new GatewayError('UPSTREAM_ERROR', 'MiniMax 未返回有效的 file_id')
  }
  return Number.isSafeInteger(Number(fileId)) ? Number(fileId) : fileId
}

export interface CloneVoiceRequest {
  providerId: string
  reference: { buf: Buffer; mime: string; fileName: string; absPath: string }
  /** 可选的克隆提示音及其原文（clone_prompt）。 */
  prompt?: { buf: Buffer; mime: string; fileName: string; text: string } | null
  config: TtsConfig
}

/**
 * MiniMax voice_clone 请求体（纯函数，便于 wire 断言）。
 * clone_prompt 只在真的上传了提示音时才出现——缺了 prompt_text 就是坏数据，
 * 由调用方在执行前拒绝，而不是发一个半成品字段。
 *
 * text_validation 只在用户填写参考音频原文时发送；它是字符串而不是布尔开关，
 * 与它配套的 accuracy 阈值也只在该字段存在时生效。accuracy=0 会被 MiniMax 当作默认
 * 阈值 0.7，因此为 0 时省略该字段，界面也会显示默认值。
 */
export function buildVoiceCloneBody(
  fileId: number | string,
  voiceId: string,
  config: TtsConfig,
  prompt?: { prompt_audio: number | string; prompt_text: string } | null
): Record<string, unknown> {
  const model = config.modelId || DEFAULT_TTS_CONFIG.modelId
  if (!MINIMAX_VOICE_CLONE_MODELS.includes(model)) {
    throw new GatewayError('INVALID_INPUT', `MiniMax 音色克隆不支持模型 ${model}`)
  }
  return {
    file_id: exactJsonInteger(String(fileId)),
    voice_id: voiceId,
    model,
    ...(config.textValidation.trim()
      ? {
          text_validation: config.textValidation.trim(),
          ...(config.accuracy > 0 ? { accuracy: config.accuracy } : {})
        }
      : {}),
    need_noise_reduction: config.needNoiseReduction,
    need_volume_normalization: config.needVolumeNormalization,
    aigc_watermark: config.aigcWatermark,
    ...(TTS_LANGUAGE_BOOSTS.some((item) => item.value === config.languageBoost) &&
    config.languageBoost &&
    isSpeechLanguageBoostSupported(config.modelId, config.languageBoost)
      ? { language_boost: config.languageBoost }
      : {}),
    ...(prompt ? { clone_prompt: { ...prompt, prompt_audio: exactJsonInteger(String(prompt.prompt_audio)) } } : {})
  }
}

/** MiniMax voice_design 请求体（纯函数）：只发送文档化的四个字段。 */
export function buildVoiceDesignBody(
  prompt: string,
  previewText: string,
  voiceId: string,
  aigcWatermark: boolean
): Record<string, unknown> {
  return {
    prompt,
    preview_text: previewText,
    ...(voiceId ? { voice_id: voiceId } : {}),
    aigc_watermark: aigcWatermark
  }
}

/**
 * MiniMax 快速复刻：登记一个 voice_id 并返回它。
 * 只登记音色，不产生音频产物——产物由 T2A 合成链路负责，保持「音色」与「音频」
 * 两种输出的语义不被混为一谈。
 */
export async function cloneMiniMaxVoice(request: CloneVoiceRequest): Promise<string> {
  const reference = request.reference
  if (!MINIMAX_CLONE_MIMES.includes(reference.mime.toLowerCase()))
    throw new GatewayError('INVALID_INPUT', 'MiniMax 复刻参考音频仅支持 mp3、m4a 或 wav')
  if (reference.buf.length > MINIMAX_CLONE_MAX_BYTES)
    throw new GatewayError('INVALID_INPUT', 'MiniMax 复刻参考音频不能超过 20MB')
  const probe = await probeMedia(reference.absPath)
  if (!probe.ok || !probe.meta.hasAudio || !probe.meta.durationMs)
    throw new GatewayError('INVALID_INPUT', '无法检测参考音频时长，请确认文件可播放且 FFprobe 可用')
  const seconds = probe.meta.durationMs / 1000
  if (seconds < MINIMAX_CLONE_MIN_SECONDS || seconds > MINIMAX_CLONE_MAX_SECONDS)
    throw new GatewayError('INVALID_INPUT', formatReferenceAudioDurationIssue(seconds))
  const provider = await requireMiniMax(request.providerId)
  const config = request.config
  const base = provider.baseURL.replace(/\/+$/, '')

  const fileId = await uploadMiniMaxFile(provider, 'voice_clone', request.reference)

  let promptPayload: { prompt_audio: number | string; prompt_text: string } | undefined
  if (request.prompt) {
    if (!request.prompt.text.trim()) {
      throw new GatewayError('INVALID_INPUT', '填写克隆提示音后必须同时提供其原文')
    }
    const promptAudioId = await uploadMiniMaxFile(provider, 'prompt_audio', request.prompt)
    promptPayload = { prompt_audio: promptAudioId, prompt_text: request.prompt.text.trim() }
  }

  const requested = config.voiceId.trim()
  const voiceId = normalizeMiniMaxVoiceId(requested) || `canvas-voice-${randomSuffix()}`

  let res: Response
  try {
    res = await fetchUpstream(
      `${base}/v1/voice_clone`,
      {
        method: 'POST',
        headers: { ...provider.headers, Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildVoiceCloneBody(fileId, voiceId, config, promptPayload))
      },
      CONTROL_TIMEOUT_MS,
      'MiniMax 创建克隆音色'
    )
  } catch (error) {
    if (error instanceof GatewayError && error.code === 'TIMEOUT') {
      throw new GatewayError(
        'TIMEOUT',
        'MiniMax 创建克隆音色超时：远端是否已登记尚未确认；请先在供应商音色管理中确认，避免重复创建'
      )
    }
    throw error
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw upstreamError(res.status, detail, 'MiniMax 创建克隆音色失败')
  }
  // 2026-09-19 真跑回执：成功登记时是
  // {"input_sensitive":false,"input_sensitive_type":0,"demo_audio":"","base_resp":{"status_code":0,…}}
  // base_resp 为 0 但 input_sensitive 为真时音色并不存在，必须在这里停下，
  // 否则下游拿着一个没登记的 voice_id 去合成，只会收到一句看不懂的 upstream 报错。
  const payload = (await res.json().catch(() => null)) as MiniMaxEnvelope & {
    input_sensitive?: boolean
  }
  assertMiniMaxOk(payload, 'MiniMax 创建克隆音色失败')
  if (payload?.base_resp?.status_code !== 0) {
    throw new GatewayError('UPSTREAM_ERROR', 'MiniMax 创建克隆音色失败：服务端未返回成功登记回执')
  }
  if (payload?.input_sensitive === true) {
    throw new GatewayError(
      'UPSTREAM_ERROR',
      'MiniMax 判定参考音频内容敏感，没有登记这个音色；请换一段干净的录音'
    )
  }
  return voiceId
}

/**
 * MiniMax 音色设计：用一段文字描述凭空设计音色。
 * 返回的 trial_audio 是 hex 编码的试听音频，必须解码后落盘成真实音频资产——
 * 否则下游拿到的是一个无法播放的字符串。
 */
export async function designMiniMaxVoice(input: VoiceDesignInput, signal?: AbortSignal): Promise<VoiceDesignResult> {
  return generationAdmission.run({ projectId: input.projectId, providerId: input.providerId, signal }, () => designMiniMaxVoiceAfterAdmission(input))
}

/**
 * 音色设计统一入口：按连接目录中的供应商 specId 分流（MiniMax / 千问），
 * 供 IPC 网关与共享执行器调用；保留 designMiniMaxVoice 导出兼容既有测试与引用。
 */
export async function designVoice(input: VoiceDesignInput, signal?: AbortSignal): Promise<VoiceDesignResult> {
  const provider = await getProvider(input.providerId)
  if (provider?.specId === 'qianwen') {
    if (!provider.apiKey) {
      throw new GatewayError('PROVIDER_NO_KEY', '千问 API Key 未保存，请在模型设置中重新填写并保存')
    }
    return generationAdmission.run({ projectId: input.projectId, providerId: input.providerId, signal }, () =>
      designQianwenVoiceAfterAdmission(provider, input, signal)
    )
  }
  return designMiniMaxVoice(input, signal)
}

async function designMiniMaxVoiceAfterAdmission(input: VoiceDesignInput): Promise<VoiceDesignResult> {
  const prompt = input.prompt?.trim()
  if (!prompt) throw new GatewayError('INVALID_INPUT', '音色描述不能为空')

  const provider = await requireMiniMax(input.providerId)
  const base = provider.baseURL.replace(/\/+$/, '')
  const config = input.config
  const previewText = config.previewText.trim()
  if (!previewText) throw new GatewayError('INVALID_INPUT', '试听文本不能为空')
  if (previewText.length > VOICE_DESIGN_PREVIEW_LIMIT) {
    throw new GatewayError(
      'INVALID_INPUT',
      `试听文本不能超过 ${VOICE_DESIGN_PREVIEW_LIMIT} 字符`
    )
  }

  const requested = config.voiceId.trim()
  if (requested && !isValidMiniMaxVoiceId(requested)) {
    throw new GatewayError(
      'INVALID_INPUT',
      '自定义 Voice ID 需 8～256 位、以字母开头、只含字母数字与 - _、且末位不能是 - 或 _'
    )
  }

  const res = await fetchUpstream(
    `${base}/v1/voice_design`,
    {
      method: 'POST',
      headers: { ...provider.headers, Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(buildVoiceDesignBody(prompt, previewText, requested, config.aigcWatermark))
    },
    // 音色设计同步返回试听音频，按合成请求给预算而不是控制面。
    SYNTHESIS_TIMEOUT_MS,
    'MiniMax 音色设计'
  )
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw upstreamError(res.status, detail, 'MiniMax 音色设计失败')
  }
  const payload = (await res.json().catch(() => null)) as MiniMaxEnvelope & {
    voice_id?: string
    trial_audio?: string
  }
  assertMiniMaxOk(payload, 'MiniMax 音色设计失败')

  const voiceId = typeof payload?.voice_id === 'string' ? payload.voice_id.trim() : ''
  if (!voiceId) throw new GatewayError('EMPTY_RESULT', 'MiniMax 未返回设计出的 voice_id')
  const hex = payload?.trial_audio
  if (!hex) throw new GatewayError('EMPTY_RESULT', 'MiniMax 未返回试听音频')

  const buf = Buffer.from(hex, 'hex')
  if (!buf.length) throw new GatewayError('EMPTY_RESULT', 'MiniMax 返回的试听音频数据无效')

  const asset = await saveBufferAsset(input.projectId, buf, '.mp3', `音色试听-${voiceId}`)
  return { asset, voiceId }
}

function randomSuffix(): string {
  return randomUUID().replace(/-/g, '').slice(0, 20)
}
