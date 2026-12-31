/**
 * 千问 AI 平台（原生语音接口）主进程网关实现。
 *
 * 协议真值在 `src/shared/qianwen-tts.ts`，本文件只负责带超时/鉴权的 HTTP 执行、
 * 音色状态轮询、产物落盘和生成回执台账对接。
 *
 * 安全约定：
 * - 所有请求必须经 `fetchUpstream`（携带凭据自动禁用自动重定向）；
 * - 下载 `output.audio.url`（OSS 签名地址）时绝不携带 Authorization 头；
 * - 非流式请求绝不携带 `X-DashScope-SSE`；
 * - 音色创建类接口若超时/网络中断，远端可能已创建音色，错误文案明确提示先核对音色列表，
 *   绝不自动重放或建议无脑重试。
 */
import type { SpeechGenerateInput, VoiceCloneResult, VoiceDesignInput, VoiceDesignResult } from '../../shared/contracts'
import type { SpeechConfig } from '../../shared/speech'
import type { TtsConfig } from '../../shared/tts'
import type { MediaAsset, ProviderConfig } from '../../shared/types'
import {
  QIANWEN_CLONE_MAX_BYTES,
  QIANWEN_CLONE_MAX_DURATION_SEC,
  QIANWEN_CLONE_MIN_DURATION_SEC,
  QIANWEN_CLONE_MIN_SAMPLE_RATE,
  QIANWEN_CUSTOMIZATION_PATH,
  buildQianwenCloneCreateBody,
  buildQianwenDeleteVoiceBody,
  buildQianwenDesignCreateBody,
  buildQianwenQueryVoiceBody,
  buildQianwenSpeechRequest,
  isValidQianwenPrefix,
  parseQianwenCreatedVoice,
  parseQianwenDesignResult,
  parseQianwenSpeechResult,
  parseQianwenVoiceStatus,
  qianwenCloneLanguageHintSupported,
  qianwenKnownNonBeijingRegion,
  qianwenServiceUrl,
  qianwenSupportsClone
} from '../../shared/qianwen-tts'
import { describeUpstreamHttpError } from '../../shared/upstream-error'
import { getDb } from '../store/db'
import { saveBufferAsset } from '../store/media.repo'
import { GatewayError } from './factory'
import { withGenerationReceipt, type ConfirmUnacceptedSpeech } from './generation-receipts'
import { CONTROL_TIMEOUT_MS, SYNTHESIS_TIMEOUT_MS, UpstreamStatusError, fetchUpstream } from './upstream-fetch'

/** 下载音频体积上限（非实时同步返回 10–60 秒音频，100MB 已极宽松，防异常大文件拖垮内存）。 */
const MAX_AUDIO_DOWNLOAD_BYTES = 100 * 1024 * 1024
const AUDIO_DOWNLOAD_TIMEOUT_MS = 120 * 1000

function upstreamError(status: number, body: string, context: string): UpstreamStatusError {
  const error = describeUpstreamHttpError(status, body, context)
  return new UpstreamStatusError(error.code, error.message, status)
}

function authHeaders(p: ProviderConfig): Record<string, string> {
  return {
    ...p.headers,
    Authorization: `Bearer ${p.apiKey}`,
    'Content-Type': 'application/json'
  }
}

function toGatewayError(error: unknown, fallbackContext: string): GatewayError {
  if (error instanceof GatewayError) return error
  const message = error instanceof Error ? error.message : String(error)
  return new GatewayError('INVALID_INPUT', `${fallbackContext}：${message}`)
}

async function parseJsonBody(res: Response, context: string): Promise<unknown> {
  const raw = await res.text().catch(() => '')
  try {
    return raw ? JSON.parse(raw) : null
  } catch {
    throw new GatewayError('INVALID_RESPONSE', `${context}：服务端返回了非 JSON 响应，未重复提交`)
  }
}

/** 下载千问返回的 OSS 签名音频 URL：不携带任何鉴权头，禁用重定向，限制体积。 */
export async function downloadQianwenAudioUrl(audioUrl: string, signal?: AbortSignal): Promise<Buffer> {
  let parsed: URL
  try {
    parsed = new URL(audioUrl)
  } catch {
    throw new GatewayError('INVALID_RESPONSE', '千问返回的音频 URL 格式无效')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new GatewayError('INVALID_RESPONSE', '千问返回的音频 URL 只允许 http/https 协议')
  }
  const res = await fetchUpstream(
    audioUrl,
    { method: 'GET', redirect: 'error' as RequestRedirect, signal },
    AUDIO_DOWNLOAD_TIMEOUT_MS,
    '千问音频文件下载'
  )
  if (!res.ok) {
    throw new GatewayError('UPSTREAM_ERROR', `千问音频文件下载失败（HTTP ${res.status}），未重新提交合成`)
  }
  const buf = Buffer.from(await res.arrayBuffer())
  if (!buf.length) throw new GatewayError('EMPTY_RESULT', '千问音频文件内容为空')
  if (buf.length > MAX_AUDIO_DOWNLOAD_BYTES) {
    throw new GatewayError('INVALID_RESPONSE', '千问音频文件超过体积安全上限（100MB）')
  }
  return buf
}

/**
 * 执行一次千问非流式合成并返回音频 Buffer（供节点合成、复刻参考音频准备和模型验证复用）。
 * journal 仅在真正 POST 前 reserve；确定性 4xx 释放占位；超时/5xx 无 taskId 可恢复，
 * 不调用 journal.accepted()，让 withGenerationReceipt 保留占位并抛 TASK_OUTCOME_UNKNOWN。
 */
export async function synthesizeQianwenAudioBuffer(
  p: ProviderConfig,
  input: { modelId: string; text: string; voiceId?: string; config: Partial<SpeechConfig>; signal?: AbortSignal },
  journal?: { reserve(): void; rejected(): void }
): Promise<{ audio: Buffer; format: string; voice: string }> {
  let req
  try {
    req = buildQianwenSpeechRequest({
      baseUrl: p.baseURL,
      modelId: input.modelId,
      text: input.text,
      voiceId: input.voiceId,
      config: input.config
    })
  } catch (error) {
    throw toGatewayError(error, '千问语音参数校验失败')
  }

  journal?.reserve()
  let res: Response
  try {
    res = await fetchUpstream(
      req.url,
      {
        method: 'POST',
        headers: authHeaders(p),
        body: JSON.stringify(req.body),
        signal: input.signal
      },
      SYNTHESIS_TIMEOUT_MS,
      '千问语音合成'
    )
  } catch (error) {
    // 网络断开/超时：服务端可能已合成计费，绝不释放占位或自动重发。
    if (error instanceof GatewayError) throw error
    throw new GatewayError('UPSTREAM_ERROR', `千问语音合成网络请求异常：${error instanceof Error ? error.message : '连接失败'}`)
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '')
    if (res.status >= 400 && res.status < 500) {
      // 4xx 在合成前即被上游拒绝（鉴权、参数、音色或额度拒绝），释放占位是安全的。
      journal?.rejected()
    }
    throw upstreamError(res.status, body, '千问语音合成失败')
  }

  const payload = await parseJsonBody(res, '千问语音合成')
  const { audioUrl, audioBase64 } = parseQianwenSpeechResult(payload)
  let audio: Buffer
  if (audioBase64) {
    audio = Buffer.from(audioBase64, 'base64')
  } else if (audioUrl) {
    audio = await downloadQianwenAudioUrl(audioUrl, input.signal)
  } else {
    throw new GatewayError('EMPTY_RESULT', '千问语音合成未返回音频 URL 或音频数据（未重复提交，请核对控制台用量）')
  }
  if (!audio.length) {
    throw new GatewayError('EMPTY_RESULT', '千问语音合成返回音频为空（未重复提交）')
  }
  return { audio, format: req.format, voice: req.voice }
}

/** 保存千问音频并修正 mime（saveBufferAsset 按扩展名推断的 mime 不够精确，沿用 audio.ts 做法）。 */
export async function saveQianwenAudioAsset(
  projectId: string,
  buf: Buffer,
  format: string,
  label: string
): Promise<MediaAsset> {
  const ext = format === 'wav' ? '.wav' : format === 'pcm' ? '.pcm' : format === 'opus' ? '.opus' : '.mp3'
  const mime = format === 'wav' ? 'audio/wav' : format === 'pcm' ? 'audio/pcm' : format === 'opus' ? 'audio/ogg' : 'audio/mpeg'
  const asset = await saveBufferAsset(projectId, buf, ext, label)
  if (asset.mime !== mime) {
    getDb().prepare('UPDATE media SET mime = ? WHERE id = ?').run(mime, asset.id)
    asset.mime = mime
  }
  return asset
}

/** 供 audio.ts 配音节点调用的千问合成主入口（含 generationAdmission 外层由 audio.ts 已持有）。 */
export async function generateQianwenSpeechToAsset(
  p: ProviderConfig,
  input: SpeechGenerateInput,
  signal?: AbortSignal,
  confirmUnacceptedSpeech?: ConfirmUnacceptedSpeech
): Promise<{ asset: MediaAsset; voiceId?: string }> {
  let spokenVoice = input.voiceId?.trim() || ''
  const asset = await withGenerationReceipt(
    'speech.synthesize',
    input,
    p,
    async (journal) => {
      const { audio, format, voice } = await synthesizeQianwenAudioBuffer(
        p,
        {
          modelId: input.modelId,
          text: input.text.trim(),
          voiceId: input.voiceId,
          config: input.config,
          signal
        },
        journal
      )
      spokenVoice = voice
      return saveQianwenAudioAsset(input.projectId, audio, format, input.text.trim())
    },
    confirmUnacceptedSpeech
  )
  return { asset, voiceId: spokenVoice || undefined }
}

async function postQianwenCustomization(
  p: ProviderConfig,
  body: Record<string, unknown>,
  timeoutMs: number,
  context: string,
  signal?: AbortSignal
): Promise<unknown> {
  const url = qianwenServiceUrl(p.baseURL, QIANWEN_CUSTOMIZATION_PATH)
  let res: Response
  try {
    res = await fetchUpstream(
      url,
      { method: 'POST', headers: authHeaders(p), body: JSON.stringify(body), signal },
      timeoutMs,
      context
    )
  } catch (error) {
    if (error instanceof GatewayError && error.code === 'TIMEOUT') {
      throw new GatewayError('TIMEOUT', `${context}超时：远端可能已执行，请先核对千问控制台音色列表，避免重复创建`)
    }
    if (error instanceof GatewayError) throw error
    throw new GatewayError('UPSTREAM_ERROR', `${context}网络异常：远端结果未确认，请先到千问控制台核对后再操作`)
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw upstreamError(res.status, detail, context)
  }
  return parseJsonBody(res, context)
}

export async function queryQianwenVoice(
  p: ProviderConfig,
  voiceId: string,
  signal?: AbortSignal
): Promise<{ status: string; targetModel: string }> {
  const payload = await postQianwenCustomization(
    p,
    buildQianwenQueryVoiceBody(voiceId),
    CONTROL_TIMEOUT_MS,
    '千问音色状态查询',
    signal
  )
  return parseQianwenVoiceStatus(payload)
}

/** 删除指定音色（best-effort，用于模型验证创建的临时音色清理；失败只返回 false 不抛错）。 */
export async function deleteQianwenVoice(
  p: ProviderConfig,
  voiceId: string,
  signal?: AbortSignal
): Promise<boolean> {
  try {
    await postQianwenCustomization(
      p,
      buildQianwenDeleteVoiceBody(voiceId),
      CONTROL_TIMEOUT_MS,
      '千问临时音色清理',
      signal
    )
    return true
  } catch {
    return false
  }
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('已取消'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('已取消'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 轮询音色状态直到 OK / UNDEPLOYED 或窗口耗尽。
 * 查询遇到瞬时 5xx 时继续下一轮（不重置整个窗口）；4xx 鉴权/权限问题立即抛出。
 */
export async function awaitQianwenVoiceReady(
  p: ProviderConfig,
  voiceId: string,
  options: {
    timeoutMs?: number
    intervalMs?: number
    signal?: AbortSignal
    onPoll?: (status: string, elapsedMs: number) => void
  } = {}
): Promise<{ status: string; targetModel: string; ready: boolean }> {
  const timeoutMs = options.timeoutMs ?? 90_000
  const intervalMs = options.intervalMs ?? 2000
  const started = Date.now()
  let lastStatus = ''
  let lastTargetModel = ''
  while (true) {
    if (options.signal?.aborted) throw options.signal.reason ?? new Error('已取消')
    try {
      const res = await queryQianwenVoice(p, voiceId, options.signal)
      lastStatus = res.status
      lastTargetModel = res.targetModel
    } catch (error) {
      if (error instanceof UpstreamStatusError && error.status >= 500) {
        // 状态查询偶发 5xx 不改变已创建音色的事实，继续轮询
      } else {
        throw error
      }
    }
    if (lastStatus === 'OK') return { status: lastStatus, targetModel: lastTargetModel, ready: true }
    if (lastStatus === 'UNDEPLOYED') return { status: lastStatus, targetModel: lastTargetModel, ready: false }
    const elapsed = Date.now() - started
    options.onPoll?.(lastStatus || 'QUERYING', elapsed)
    if (elapsed >= timeoutMs) return { status: lastStatus || 'DEPLOYING', targetModel: lastTargetModel, ready: false }
    await sleepWithSignal(intervalMs, options.signal)
  }
}

function resolveQianwenAudioMime(mime: string, fileName = ''): 'audio/wav' | 'audio/mpeg' | 'audio/mp4' | null {
  const m = (mime || '').trim().toLowerCase()
  if (m === 'audio/wav' || m === 'audio/x-wav' || m === 'audio/wave') return 'audio/wav'
  if (m === 'audio/mpeg' || m === 'audio/mp3') return 'audio/mpeg'
  if (m === 'audio/mp4' || m === 'audio/x-m4a' || m === 'audio/m4a') return 'audio/mp4'
  const ext = (fileName.split('.').pop() ?? '').toLowerCase()
  if (ext === 'wav') return 'audio/wav'
  if (ext === 'mp3') return 'audio/mpeg'
  if (ext === 'm4a') return 'audio/mp4'
  return null
}

/**
 * 千问音色复刻：创建 create_voice → 轮询 query_voice 至 OK。
 * 返回 VoiceCloneResult（含 targetModel / voiceStatus）；超时仍在 DEPLOYING 时如实返回
 * voiceStatus='DEPLOYING' 和已创建的 voice_id，避免用户重复点击导致重复创建音色。
 */
export async function registerQianwenCloneVoice(params: {
  provider: ProviderConfig
  reference: { buf: Buffer; mime: string; fileName?: string; durationMs?: number | null; sampleRate?: number | null }
  config: Pick<TtsConfig, 'modelId' | 'voiceId' | 'qianwenLanguageHint'>
  signal?: AbortSignal
  waitTimeoutMs?: number
  onStage?: (phase: 'voice-registration' | 'voice-polling', message: string) => void
}): Promise<VoiceCloneResult> {
  const { provider, reference, config, signal } = params
  const targetModel = config.modelId.trim()
  if (!qianwenSupportsClone(targetModel)) {
    throw new GatewayError(
      'INVALID_INPUT',
      `千问音色复刻不支持目标模型「${targetModel || '未选择'}」（可选 qwen-audio-4-tts、qwen-audio-3.1/3.0、cosyvoice-v3.5/v3/v2）`
    )
  }
  const mime = resolveQianwenAudioMime(reference.mime, reference.fileName)
  if (!mime) {
    throw new GatewayError('INVALID_INPUT', '千问复刻参考音频仅支持 WAV（16-bit）、MP3 或 M4A 格式')
  }
  if (!reference.buf.length || reference.buf.length > QIANWEN_CLONE_MAX_BYTES) {
    throw new GatewayError('INVALID_INPUT', '千问复刻参考音频必须非空且不超过 10 MB')
  }
  if (reference.durationMs != null && reference.durationMs > 0) {
    const seconds = reference.durationMs / 1000
    if (seconds < QIANWEN_CLONE_MIN_DURATION_SEC || seconds > QIANWEN_CLONE_MAX_DURATION_SEC) {
      const shown = Math.round(seconds * 10) / 10
      throw new GatewayError(
        'INVALID_INPUT',
        `千问复刻参考音频时长需在 ${QIANWEN_CLONE_MIN_DURATION_SEC}～${QIANWEN_CLONE_MAX_DURATION_SEC} 秒之间（含至少 5 秒连续清晰朗读），当前约 ${shown} 秒`
      )
    }
  }
  if (reference.sampleRate != null && reference.sampleRate > 0 && reference.sampleRate < QIANWEN_CLONE_MIN_SAMPLE_RATE) {
    throw new GatewayError(
      'INVALID_INPUT',
      `千问复刻参考音频采样率需 ≥16kHz（当前 ${Math.round(reference.sampleRate / 1000)}kHz），请更换高清录音`
    )
  }

  const prefix = config.voiceId.trim()
  if (prefix && !isValidQianwenPrefix(prefix)) {
    throw new GatewayError('INVALID_INPUT', '千问音色前缀（节点内音色 ID）只能由 1～10 位英文字母或数字组成')
  }

  let body: Record<string, unknown>
  try {
    body = buildQianwenCloneCreateBody({
      targetModel,
      audioDataUri: `data:${mime};base64,${reference.buf.toString('base64')}`,
      prefix: prefix || undefined,
      languageHint: config.qianwenLanguageHint
    })
  } catch (error) {
    throw toGatewayError(error, '千问复刻参数校验失败')
  }
  // 复刻创建属于控制面操作，但音频 Data URI 上传较大，给 120s 窗口。
  const payload = await postQianwenCustomization(
    provider,
    body,
    SYNTHESIS_TIMEOUT_MS,
    '千问音色复刻创建',
    signal
  )
  const created = parseQianwenCreatedVoice(payload)
  if (!created.voiceId) {
    throw new GatewayError(
      'EMPTY_RESULT',
      '千问音色复刻未返回 voice_id；远端结果未确认，请先核对千问控制台音色列表，切勿直接重复提交'
    )
  }
  params.onStage?.('voice-polling', '千问音色已受理创建，正在确认音色状态')
  const polled = await awaitQianwenVoiceReady(provider, created.voiceId, {
    timeoutMs: params.waitTimeoutMs ?? 90_000,
    intervalMs: 2000,
    signal
  })
  if (polled.status === 'UNDEPLOYED') {
    throw new GatewayError(
      'UPSTREAM_ERROR',
      `千问音色审核未通过（UNDEPLOYED），请检查参考音频是否含背景噪声、歌声或敏感内容；已创建的 voice_id 为 ${created.voiceId}，可在千问控制台查看或删除`
    )
  }
  return {
    voiceId: created.voiceId,
    targetModel: created.targetModel || targetModel,
    voiceStatus: polled.status || 'DEPLOYING'
  }
}

/** 供 transformTts 分流使用：从本地图库参考音频登记千问音色（调用方负责 generationAdmission 与 node.stage 日志）。 */
export async function cloneQianwenVoiceForNode(params: {
  provider: ProviderConfig
  reference: { buf: Buffer; mime: string; fileName?: string; durationMs?: number | null; sampleRate?: number | null }
  config: Pick<TtsConfig, 'modelId' | 'voiceId' | 'qianwenLanguageHint'>
  signal?: AbortSignal
  onStage?: (phase: 'voice-registration' | 'voice-polling', message: string) => void
}): Promise<VoiceCloneResult> {
  return registerQianwenCloneVoice(params)
}

/** 供 qianwenCloneLanguageHintSupported 提示复用（节点 UI 与参数校验判断是否需要提示语种被忽略）。 */
export { qianwenCloneLanguageHintSupported }

export async function designQianwenVoiceAfterAdmission(
  provider: ProviderConfig,
  input: VoiceDesignInput,
  signal?: AbortSignal
): Promise<VoiceDesignResult> {
  if (qianwenKnownNonBeijingRegion(provider.baseURL)) {
    throw new GatewayError(
      'INVALID_INPUT',
      '千问音色设计官方仅支持华北 2（北京）接入地址与 API Key；请将该连接的 Base URL 改为 https://cn-beijing.maas.qianwenaiapi.com/api/v1 并配置北京地域密钥'
    )
  }
  const config = input.config
  let body: Record<string, unknown>
  try {
    body = buildQianwenDesignCreateBody({
      targetModel: config.modelId,
      voicePrompt: input.prompt ?? '',
      previewText: config.previewText ?? '',
      prefix: config.voiceId || undefined,
      languageHint: config.qianwenLanguageHint
    })
  } catch (error) {
    throw toGatewayError(error, '千问音色设计参数校验失败')
  }

  const payload = await postQianwenCustomization(
    provider,
    body,
    SYNTHESIS_TIMEOUT_MS,
    '千问音色设计',
    signal
  )
  const result = parseQianwenDesignResult(payload)
  if (!result.voiceId) {
    throw new GatewayError(
      'EMPTY_RESULT',
      '千问音色设计未返回 voice_id；远端是否已创建音色未确认，请先到千问控制台音色列表核对，避免重复创建'
    )
  }
  if (!result.previewBase64) {
    throw new GatewayError(
      'EMPTY_RESULT',
      `千问音色设计已返回 voice_id（${result.voiceId}），但未返回试听音频 Base64 数据；请勿直接重复创建`
    )
  }
  const buf = Buffer.from(result.previewBase64, 'base64')
  if (!buf.length) {
    throw new GatewayError('EMPTY_RESULT', '千问音色设计返回的试听音频数据为空')
  }
  const fmt = result.responseFormat.toLowerCase() === 'mp3' ? 'mp3' : result.responseFormat.toLowerCase() === 'pcm' ? 'pcm' : 'wav'
  const asset = await saveQianwenAudioAsset(input.projectId, buf, fmt, `音色试听-${result.voiceId}`)

  // 创建成功后再做一次状态确认（最多 15s，失败不掩盖已拿到的 voice_id 与试听音频）
  let voiceStatus: string | undefined
  try {
    const statusRes = await awaitQianwenVoiceReady(provider, result.voiceId, {
      timeoutMs: 15_000,
      intervalMs: 2000,
      signal
    })
    if (statusRes.status === 'UNDEPLOYED') {
      throw new GatewayError('UPSTREAM_ERROR', `千问设计的音色审核未通过（UNDEPLOYED），voice_id：${result.voiceId}`)
    }
    voiceStatus = statusRes.status || undefined
  } catch (error) {
    if (error instanceof GatewayError && error.message.includes('UNDEPLOYED')) throw error
    // 查询状态失败时如实不填 status，不把未知状态冒充 OK
  }
  return {
    asset,
    voiceId: result.voiceId,
    targetModel: result.targetModel || config.modelId,
    ...(voiceStatus ? { voiceStatus } : {})
  }
}
