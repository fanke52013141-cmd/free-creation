import { arkAudioEndpoint, arkArtifacts, buildArkAudioBody, parseArkSubtitle, readArkResult } from './seed-audio-ark'
import { generationAdmission } from './generation-admission'
// 音频生成（TTS）：按供应商协议分派
//   specId === 'minimax' → MiniMax T2A v2（POST {base}/v1/t2a_v2，返回 hex 音频）
//   其余 → OpenAI 兼容 /audio/speech（独立音频生成节点使用）
// 产物 Buffer 走 media 管线入库，节点侧拿到 MediaAsset 即可播放。
// TokenDance 等网关以 /gateway/minimax 前缀转发原生 MiniMax 协议，路径结构一致。
//
// 配音（speech）节点是「模型驱动」的：由 config.backend 明确选择协议，而不是
// 按上游节点类型猜测。各条协议各自只发送自己文档化的字段：
//   minimax → POST {base}/v1/t2a_async_v2（异步任务 + 文件检索下载）
//   volc    → POST {base}/api/v3/tts/create（火山引擎语音合成 1.0）
import { randomUUID } from 'node:crypto'
import type {
  AudioGenerateInput,
  SpeechGenerateInput,
  SpeechGenerateResult,
  SpeechSubtitle
} from '../../shared/contracts'
import type { MediaAsset, ProviderConfig } from '../../shared/types'
import {
  ARK_AUDIO_MODEL,
  VOLC_REFERENCE_AUDIO_MAX_BYTES,
  VOLC_REFERENCE_AUDIO_MAX_COUNT,
  VOLC_REFERENCE_AUDIO_MAX_SECONDS,
  volcReferencePromptPrefix,
  MINIMAX_ASYNC_SPEECH_MODELS,
  SPEECH_TEXT_LIMITS,
  isSpeechEmotionSupported,
  isSpeechLanguageBoostSupported,
  parsePronunciationTones,
  speechTextLimit,
  voiceModifyOf,
  type SpeechConfig
} from '../../shared/speech'
import { getMediaAbsPath, getMediaAsset, readMediaBuffer, saveBufferAsset } from '../store/media.repo'
import { getDb } from '../store/db'
import { probeMediaDurationMs } from '../media/video-transform'
import { looksLikeTar, pickAudioFromTar } from '../media/tar-audio'
import { getProvider } from './providers.repo'
import { assertMatchingId, opaqueId, parseProtocolJson } from './protocol-ids'
import { generationConnectionDigest, withGenerationReceipt, type ConfirmUnacceptedSpeech, type GenerationJournal } from './generation-receipts'
import {
  beginExternalRunGatewayCall,
  settleExternalRunGatewayCall
} from '../agent-access/run-recovery-store'
import type { GatewayRecoveryResult } from './recovery-types'
import { GatewayError } from './factory'
import { CONTROL_TIMEOUT_MS, SYNTHESIS_TIMEOUT_MS, fetchUpstream } from './upstream-fetch'
import { describeUpstreamHttpError } from '../../shared/upstream-error'
import { generateQianwenSpeechToAsset } from './qianwen-voice'

/**
 * 上游错误统一出口：服务商可能返回 JSON 错误体、嵌套 base_resp，
 * 甚至整页 HTML 错误页。归一化后节点上看到的是一句可行动的话，而不是 markup。
 */
function upstreamError(status: number, body: string, context: string): GatewayError {
  const error = describeUpstreamHttpError(status, body, context)
  return new GatewayError(error.code, error.message)
}

const EXT_BY_FORMAT: Record<string, string> = {
  mp3: '.mp3',
  opus: '.opus',
  aac: '.aac',
  flac: '.flac',
  wav: '.wav',
  pcm: '.pcm',
  pcmu_raw: '.ulaw',
  pcmu_wav: '.wav',
  ogg_opus: '.ogg',
  ogg: '.ogg'
}

const MIME_BY_FORMAT: Record<string, string> = {
  mp3: 'audio/mpeg',
  opus: 'audio/ogg',
  aac: 'audio/aac',
  flac: 'audio/flac',
  wav: 'audio/wav',
  pcm: 'audio/pcm',
  pcmu_raw: 'audio/basic',
  pcmu_wav: 'audio/wav',
  ogg_opus: 'audio/ogg',
  ogg: 'audio/ogg'
}

/** MiniMax async T2A v2 支持的完整音频格式枚举。 */
const MINIMAX_FORMATS = new Set([
  'mp3',
  'pcm',
  'flac',
  'wav',
  'pcmu_raw',
  'pcmu_wav',
  'opus'
])

/** 火山 1.0 输出格式；格式支持范围与 MiniMax 不同。 */
const VOLC_FORMATS = new Set(['mp3', 'wav', 'pcm', 'ogg_opus'])

/** 配音节点默认音色是 OpenAI 命名（alloy 等），MiniMax 端没有这些音色，映射到系统音色。 */
const OPENAI_DEFAULT_VOICES = new Set(['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'])
const MINIMAX_DEFAULT_VOICE = 'male-qn-qingse'

/**
 * MiniMax 两条 t2a 通道都要求 `voice_setting.voice_id`，实测缺它会在创建任务之前就被
 * 上游拒掉（`invalid params, voice id wrong`，不计费）。旧实现假设「不发就让服务端用
 * 它自己的默认音色」，那是没有真跑过的猜测——配音节点默认音色为空，于是默认状态必失败。
 * 空值与 OpenAI 命名都落到 MiniMax 的系统音色，两条通道同一个解析口径。
 */
function resolveMiniMaxVoiceId(voiceId: string | undefined): string {
  const trimmed = voiceId?.trim() ?? ''
  return !trimmed || OPENAI_DEFAULT_VOICES.has(trimmed) ? MINIMAX_DEFAULT_VOICE : trimmed
}

/** 异步 T2A 的轮询节奏；合成任务通常数十秒完成。 */
const ASYNC_POLL_INTERVAL_MS = 2000
const ASYNC_POLL_TIMEOUT_MS = 10 * 60 * 1000

/** 下载 URL 生成起 9 小时内有效；这里用更保守的 10 分钟超时避免长挂。 */
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export async function generateAudioToAsset(input: AudioGenerateInput, signal?: AbortSignal): Promise<MediaAsset> {
  return generationAdmission.run({ projectId: input.projectId, providerId: input.providerId, signal, diagnostics: input.diagnostics }, () => generateAudioToAssetAfterAdmission(input))
}

async function generateAudioToAssetAfterAdmission(input: AudioGenerateInput): Promise<MediaAsset> {
  if (!input.text?.trim()) throw new GatewayError('INVALID_INPUT', '朗读文本不能为空')

  const p = await getProvider(input.providerId)
  if (!p) throw new GatewayError('PROVIDER_NOT_FOUND', '供应商不存在')

  if (p.specId === 'minimax') return generateViaMiniMax(p, input)
  return generateViaOpenAICompatible(p, input)
}

// ── 配音节点：模型驱动的合成入口 ──

/**
 * 本次请求真正会用的音色 ID，用于产物溯源。只有 MiniMax 通道存在「用户留空 → 兜底成
 * 系统音色」的改写；火山留空时服务端用了哪个音色我们无从得知，返回
 * undefined 让调用方跳过溯源，而不是编一个默认值冒充已溯源。
 */
export function effectiveSpeechVoiceId(
  backend: SpeechConfig['backend'],
  voiceId: string | undefined
): string | undefined {
  if (backend === 'minimax') return resolveMiniMaxVoiceId(voiceId)
  return voiceId?.trim() || undefined
}

export async function generateSpeechToAsset(
  input: SpeechGenerateInput,
  confirmUnacceptedSpeech?: ConfirmUnacceptedSpeech,
  signal?: AbortSignal
): Promise<SpeechGenerateResult> {
  return generationAdmission.run({ projectId: input.projectId, providerId: input.providerId, signal }, () => generateSpeechToAssetAfterAdmission(input, confirmUnacceptedSpeech, signal))
}

async function generateSpeechToAssetAfterAdmission(
  input: SpeechGenerateInput,
  confirmUnacceptedSpeech?: ConfirmUnacceptedSpeech, signal?: AbortSignal
): Promise<SpeechGenerateResult> {
  if (input.generation?.recoveryOnly)
    throw new GatewayError('TASK_OUTCOME_UNKNOWN', '原生图任务恢复不允许发起配音请求')
  const text = input.text?.trim()
  if (!text) throw new GatewayError('INVALID_INPUT', '朗读文本不能为空')

  const config = input.config
  const limit = config.backend === 'volc' && input.modelId === ARK_AUDIO_MODEL ? 10000 : speechTextLimit(config.backend, input.modelId)
  if ((input.modelId === ARK_AUDIO_MODEL ? [...text].length : text.length) > limit) {
    throw new GatewayError('INVALID_INPUT', `朗读文本超过 ${limit} 字符上限（当前 ${text.length}）`)
  }

  const p = await getProvider(input.providerId)
  if (!p) throw new GatewayError('PROVIDER_NOT_FOUND', '供应商不存在')
  if (!p.apiKey) {
    throw new GatewayError('PROVIDER_NO_KEY', '语音合成供应商的 API Key 不可用，请在模型供应商中重新配置密钥')
  }

  // 回传「实际生效」的音色供产物溯源：只有 MiniMax 通道存在「用户留空 → 网关兜底成
  // 系统音色」的改写；火山通道留空时服务端用了什么音色我们并不知道，因此回传
  // undefined 而不是编一个默认值冒充已溯源。
  const spokenAs = effectiveSpeechVoiceId(config.backend, input.voiceId)

  if (config.backend === 'minimax') {
    if (p.specId !== 'minimax') {
      throw new GatewayError('INVALID_INPUT', 'MiniMax 配音通道只能选择 MiniMax 供应商')
    }
    const asset = await generateViaMiniMaxAsync(p, input, confirmUnacceptedSpeech)
    return { asset, voiceId: spokenAs }
  }

  if (config.backend === 'qianwen') {
    if (p.specId !== 'qianwen') {
      throw new GatewayError('INVALID_INPUT', '千问配音通道只能选择千问 AI 平台协议供应商')
    }
    // 回传实际发出的 voice（含默认系统音色兜底结果）用于产物溯源。
    // 千问配音内部已复用 withGenerationReceipt 写断点，这里不能再包一层台账。
    return generateQianwenSpeechToAsset(p, { ...input, text }, signal, confirmUnacceptedSpeech)
  }

  if (config.backend === 'volc') {
    if (input.modelId === ARK_AUDIO_MODEL && p.specId === 'volc-speech') {
      return withSpeechLedger(input, p, async () => {
        const endpoint = arkAudioEndpoint(p.baseURL)
        const references = await readVolcReferenceAudio(input, true)
        const body = buildArkAudioBody(text, config, input.voiceId, references)
        const res = await fetchUpstream(endpoint, { method: 'POST', headers: {
          Authorization: 'Bearer ' + p.apiKey, 'Content-Type': 'application/json'
        }, body: JSON.stringify(body), signal }, 10 * 60_000, '方舟声音生成')
        if (!res.ok) throw upstreamError(res.status, await res.text().catch(() => ''), '方舟声音生成失败')
        const links = arkArtifacts(await res.json())
        const diagnostics = { projectId: input.projectId, nodeId: input.generation?.nodeId, nodeType: 'speech' }
        const buffer = await readArkResult(links.audio, 100 * 1024 * 1024, signal, false, diagnostics)
        if (buffer.length < 44 || buffer.toString('ascii',0,4) !== 'RIFF' || buffer.toString('ascii',8,12) !== 'WAVE')
          throw new GatewayError('INVALID_RESPONSE', '方舟未返回 WAV 音频')
        const subtitle = config.enableSubtitle && links.subtitle ?
          parseArkSubtitle((await readArkResult(links.subtitle, 2 * 1024 * 1024, signal, true, diagnostics)).toString('utf8')) : undefined
        return { asset: await saveAudioAsset(input.projectId, buffer, 'wav', text), voiceId: spokenAs,
          ...(subtitle ? { subtitle } : {}) }
      })
    }
    if (p.specId !== 'volc-speech') {
      throw new GatewayError('INVALID_INPUT', '火山语音合成 1.0 只能选择火山引擎语音供应商')
    }
    return withSpeechLedger(input, p, async () => ({
      ...(await generateViaVolc(p, input)),
      voiceId: spokenAs
    }))
  }
  throw new GatewayError('INVALID_INPUT', '不支持的语音合成供应商')
}

/**
 * 火山配音没有可恢复的供应商任务号，但仍须在请求边界留下外部 Run 断点：
 * 宿主中断后步骤会落到 unknown 并提示人工核对，而不能被当作“尚未开始”静默跳过。
 * 千问配音已由 withGenerationReceipt 写断点，不经过此函数，避免同一步骤重复记调用。
 */
async function withSpeechLedger<T>(
  input: SpeechGenerateInput,
  provider: ProviderConfig,
  run: () => Promise<T>
): Promise<T> {
  const externalTaskId = input.generation?.externalTaskId
  if (!externalTaskId) return run()
  const callId = `speech-${randomUUID()}`
  if (
    !beginExternalRunGatewayCall({
      taskId: externalTaskId,
      projectId: input.projectId,
      nodeId: input.generation?.nodeId,
      gatewayTaskId: callId,
      kind: 'speech.synthesize',
      providerId: input.providerId,
      modelId: input.modelId,
      connectionDigest: generationConnectionDigest(provider)
    })
  )
    throw new GatewayError('GENERATION_REJECTED', '所属外部任务已不在执行中，未提交请求')
  try {
    const result = await run()
    try {
      settleExternalRunGatewayCall(externalTaskId, callId, 'succeeded')
    } catch {
      // 产物已落盘，台账写入失败不能把成功合成变成可重复计费的重试。
    }
    return result
  } catch (error) {
    const code = error instanceof GatewayError ? error.code : 'SPEECH_ERROR'
    const definitive = [
      'INVALID_INPUT',
      'PROVIDER_NOT_FOUND',
      'PROVIDER_MISSING',
      'PROVIDER_NO_KEY',
      'PROVIDER_DRIFTED',
      'UPSTREAM_AUTH'
    ].includes(code)
    try {
      settleExternalRunGatewayCall(externalTaskId, callId, definitive ? 'failed' : 'unknown', code)
    } catch {
      // 保留原始业务错误，不用台账失败覆盖它。
    }
    throw error
  }
}

/**
 * MiniMax 异步语音合成的请求体（纯函数，便于对协议做 wire 断言）。
 * 只发送真正偏离默认值的可选字段，避免把空对象塞进请求体。
 */
export function buildMiniMaxAsyncTtsBody(
  input: Pick<SpeechGenerateInput, 'modelId' | 'text' | 'voiceId'>,
  config: SpeechConfig
): Record<string, unknown> {
  if (!MINIMAX_ASYNC_SPEECH_MODELS.includes(input.modelId)) {
    throw new GatewayError('INVALID_INPUT', `MiniMax 异步语音合成不支持模型 ${input.modelId}`)
  }
  const format = MINIMAX_FORMATS.has(config.format) ? config.format : 'mp3'
  const tones = parsePronunciationTones(config.pronunciationTones)
  const voiceModify = ['mp3', 'wav', 'flac'].includes(format) ? voiceModifyOf(config) : null
  const voiceSetting: Record<string, unknown> = {
    voice_id: resolveMiniMaxVoiceId(input.voiceId),
    speed: config.speed,
    vol: config.volume,
    pitch: config.pitch,
    ...(isSpeechEmotionSupported(input.modelId, config.emotion) && config.emotion
      ? { emotion: config.emotion }
      : {}),
    ...(config.englishNormalization ? { english_normalization: true } : {})
  }

  return {
    model: input.modelId,
    text: input.text.trim(),
    voice_setting: voiceSetting,
    audio_setting: {
      audio_sample_rate: config.sampleRate,
      ...(format === 'mp3' ? { bitrate: config.bitrate } : {}),
      format,
      channel: config.audioChannel
    },
    ...(tones.length ? { pronunciation_dict: { tone: tones } } : {}),
    ...(config.languageBoost && isSpeechLanguageBoostSupported(input.modelId, config.languageBoost)
      ? { language_boost: config.languageBoost }
      : {}),
    ...(voiceModify ? { voice_modify: voiceModify } : {}),
    aigc_watermark: config.aigcWatermark
  }
}

/** 火山引擎语音合成 1.0 请求体；references 与 speaker 可以同时传入。 */
export function buildVolcSpeechBody(
  input: Pick<SpeechGenerateInput, 'modelId' | 'text' | 'voiceId'>,
  config: SpeechConfig,
  referenceAudioData: readonly string[] = []
): Record<string, unknown> {
  if (input.modelId !== 'seed-audio-1.0') {
    throw new GatewayError('INVALID_INPUT', '火山语音合成仅支持 seed-audio-1.0')
  }
  const textPrompt = `${volcReferencePromptPrefix(referenceAudioData.length)}${input.text.trim()}`
  const format = VOLC_FORMATS.has(config.format) ? config.format : 'wav'
  return {
    model: input.modelId,
    text_prompt: textPrompt,
    ...(referenceAudioData.length
      ? { references: referenceAudioData.map((audio_data) => ({ audio_data })) }
      : {}),
    ...(input.voiceId.trim() ? { speaker: input.voiceId.trim() } : {}),
    audio_config: {
      format,
      sample_rate: config.sampleRate,
      speech_rate: config.speechRate,
      loudness_rate: config.loudnessRate,
      pitch_rate: config.pitchRate,
      enable_subtitle: config.enableSubtitle
    },
    watermark: { aigc_watermark: config.aigcWatermark, aigc_metadata: { enable: false } }
  }
}

/**
 * MiniMax 异步语音合成：创建任务 → 轮询 → 用 file_id 走文件检索拿下载地址 → 落盘。
 * 异步通道是配音节点的默认主通道，因为它承载了完整的 voice_setting / audio_setting /
 * pronunciation_dict / voice_modify 参数面，同步的 t2a_v2 只接受其中一小部分。
 */
async function generateViaMiniMaxAsync(
  p: ProviderConfig,
  input: SpeechGenerateInput,
  confirmUnacceptedSpeech?: ConfirmUnacceptedSpeech
): Promise<MediaAsset> {
  return withGenerationReceipt('speech.synthesize', input, p, async journal => {
    const { audio, format } = await generateMiniMaxAsyncAudioBuffer(p, input, journal)
    return saveAudioAsset(input.projectId, audio, format, input.text.trim())
  }, confirmUnacceptedSpeech)
}

/** MiniMax 异步 T2A 的无落盘变体，供模型能力验收复用真实生产请求链路。 */
export async function generateMiniMaxAsyncAudioBuffer(
  p: ProviderConfig,
  input: Pick<SpeechGenerateInput, 'modelId' | 'text' | 'voiceId' | 'config'>,
  journal?: GenerationJournal
): Promise<{ audio: Buffer; format: string }> {
  const config = input.config
  const base = p.baseURL.replace(/\/+$/, '')
  const format = MINIMAX_FORMATS.has(config.format) ? config.format : 'mp3'

  let taskId = journal?.original?.taskId
  let fileId = journal?.original?.fileId
  if (!journal?.original) {
    // 本地参数校验和序列化在占用回执之前完成，此阶段尚未向供应商发出请求。
    const body = JSON.stringify(buildMiniMaxAsyncTtsBody(input, config))
    journal?.reserve()
    const res = await fetchUpstream(
      `${base}/v1/t2a_async_v2`,
      {
        method: 'POST',
        headers: {
          ...p.headers,
          Authorization: `Bearer ${p.apiKey}`,
          'Content-Type': 'application/json'
        },
        body
      },
      CONTROL_TIMEOUT_MS,
      'MiniMax 创建语音合成任务'
    )

    if (!res.ok) {
      if ([401, 403, 429].includes(res.status)) journal?.rejected()
      const body = await res.text().catch(() => '')
      throw upstreamError(res.status, body, 'MiniMax 创建语音合成任务失败')
    }
    const created = parseProtocolJson(await res.text())
    // MiniMax 的鉴权拒绝也可能封装在 HTTP 200 中。只有明确的拒绝码
    // 且没有任何远端任务/文件标识时，才允许释放本次提交占位。
    const envelope = created as MiniMaxEnvelope
    const responseCode = envelope.base_resp?.status_code
    const authRejected =
      responseCode === 1004 ||
      (typeof responseCode === 'number' &&
        responseCode !== 0 &&
        typeof envelope.base_resp?.status_msg === 'string' &&
        /^invalid api key$/i.test(envelope.base_resp.status_msg.trim()))
    if (
      authRejected &&
      created.task_id == null &&
      created.taskId == null &&
      created.file_id == null &&
      created.fileId == null
    ) {
      journal?.rejected()
      throw new GatewayError(
        'UPSTREAM_AUTH',
        'MiniMax 拒绝创建语音合成任务，请核对当前连接的鉴权及模型权限'
      )
    }
    assertMiniMaxOk(created, 'MiniMax 创建语音合成任务失败')
    taskId = opaqueId(created.task_id)
    fileId = opaqueId(created.file_id)
    if (taskId || fileId) journal?.accepted({ taskId, fileId, audioFormat: format })
  }
  // 提交时的 file_id 仅是占位。必须先确认原任务成功，不可直接下载或重投。
  if (taskId) fileId = await pollMiniMaxAsyncTask(base, p, taskId, journal)
  if (!fileId) {
    throw new GatewayError('EMPTY_RESULT', 'MiniMax 未返回 task_id 或 file_id')
  }

  const downloadUrl = await retrieveMiniMaxFileUrl(base, p, fileId)
  const downloaded = await downloadBinary(downloadUrl)
  // 下载地址给的是 ustar 归档（实测 content-type application/x-tar），音频在成员里；
  // 不解包就把归档按 .mp3 落盘，节点上是一个永远播不出声的假音频。
  const audio = looksLikeTar(downloaded) ? pickAudioFromTar(downloaded) : downloaded
  if (!audio) {
    throw new GatewayError('EMPTY_RESULT', 'MiniMax 异步合成的产物里没有可播放的音频成员')
  }
  return { audio, format }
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

/** 轮询异步任务直到成功；失败或超时都抛出带服务端原因的错误。 */
async function pollMiniMaxAsyncTask(
  base: string,
  p: ProviderConfig,
  taskId: string,
  journal?: GenerationJournal
): Promise<string> {
  const deadline = Date.now() + ASYNC_POLL_TIMEOUT_MS
  let lastStatus = ''
  while (Date.now() < deadline) {
    const res = await fetchUpstream(
      `${base}/v1/query/t2a_async_query_v2?task_id=${encodeURIComponent(taskId)}`,
      { headers: { ...p.headers, Authorization: `Bearer ${p.apiKey}` } },
      CONTROL_TIMEOUT_MS,
      'MiniMax 查询语音合成任务'
    )
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw upstreamError(res.status, body, 'MiniMax 查询语音合成任务失败')
    }
    const payload = parseProtocolJson(await res.text())
    assertMatchingId(payload, taskId)
    assertMiniMaxOk(payload, 'MiniMax 查询语音合成任务失败')
    lastStatus = typeof payload?.status === 'string' ? payload.status : lastStatus
    const fileId = opaqueId(payload.file_id)
    if (fileId && /^(success|succeeded|completed)$/i.test(lastStatus)) return fileId
    // Success 是实测值；超时/取消的状态不匹配失败就会白轮满 10 分钟，用户以为还在合成。
    if (/fail|error|expired|timeout|cancel/i.test(lastStatus)) {
      journal?.rejected()
      throw new GatewayError(
        'UPSTREAM_ERROR',
        `MiniMax 语音合成任务失败（状态 ${lastStatus || '未知'}）`
      )
    }
    await sleep(ASYNC_POLL_INTERVAL_MS)
  }
  throw new GatewayError(
    'TIMEOUT',
    `MiniMax 语音合成超时（${ASYNC_POLL_TIMEOUT_MS / 60000} 分钟，最后状态 ${lastStatus || '未知'}）`
  )
}

/** 文件检索接口返回带时效的下载地址；这里不做缓存，避免用到过期 URL。 */
async function retrieveMiniMaxFileUrl(
  base: string,
  p: ProviderConfig,
  fileId: string
): Promise<string> {
  const res = await fetchUpstream(
    `${base}/v1/files/retrieve?file_id=${encodeURIComponent(fileId)}`,
    { headers: { ...p.headers, Authorization: `Bearer ${p.apiKey}` } },
    CONTROL_TIMEOUT_MS,
    'MiniMax 检索合成文件'
  )
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw upstreamError(res.status, body, 'MiniMax 检索合成文件失败')
  }
  const payload = parseProtocolJson(await res.text()) as MiniMaxEnvelope & {
    file?: { download_url?: string; file_id?: string }
  }
  assertMatchingId(payload as Record<string, unknown>, fileId, ['file_id', 'fileId'])
  if (payload.file) assertMatchingId(payload.file, fileId, ['file_id', 'fileId', 'id'])
  assertMiniMaxOk(payload, 'MiniMax 检索合成文件失败')
  const url = payload?.file?.download_url
  if (!url) throw new GatewayError('EMPTY_RESULT', 'MiniMax 未返回合成文件的下载地址')
  return url
}

async function downloadBinary(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
  if (!res.ok) {
    throw new GatewayError('UPSTREAM_ERROR', `下载合成音频失败：HTTP ${res.status}`)
  }
  const buf = Buffer.from(await res.arrayBuffer())
  if (!buf.length) throw new GatewayError('EMPTY_RESULT', '下载到的音频为空')
  return buf
}

/** 火山引擎语音合成 1.0：一次请求同步返回 Base64 音频与可选字幕。 */
async function generateViaVolc(
  p: ProviderConfig,
  input: SpeechGenerateInput
): Promise<SpeechGenerateResult> {
  const config = input.config
  const base = p.baseURL.replace(/\/+$/, '')
  const referenceAudioData = await readVolcReferenceAudio(input)
  const body = buildVolcSpeechBody(input, config, referenceAudioData)
  const textPrompt = typeof body.text_prompt === 'string' ? body.text_prompt : ''
  const audioConfig = body.audio_config as { format: string }
  if (textPrompt.length > SPEECH_TEXT_LIMITS.volc) {
    throw new GatewayError(
      'INVALID_INPUT',
      `火山语音合成 1.0 提示词超过 ${SPEECH_TEXT_LIMITS.volc} 字符（参考音频引用也计入上限）`
    )
  }

  const res = await fetchUpstream(
    `${base}/api/v3/tts/create`,
    {
      method: 'POST',
      headers: {
        'X-Api-Key': p.apiKey,
        'X-Api-Request-Id': randomUUID(),
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    },
    SYNTHESIS_TIMEOUT_MS,
    '火山语音合成'
  )

  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw upstreamError(res.status, body, '火山语音合成失败')
  }
  const payload = (await res.json().catch(() => null)) as {
    code?: number
    message?: string
    audio?: string
    subtitle?: { text?: string; sentences?: unknown[] }
  } | null

  if (typeof payload?.code === 'number' && payload.code !== 0) {
    throw new GatewayError(
      'UPSTREAM_ERROR',
      `火山语音合成失败 ${payload.code}：${payload.message || '未知错误'}`
    )
  }
  const audio = payload?.audio
  if (!audio) throw new GatewayError('EMPTY_RESULT', '火山语音合成未返回音频数据')

  const buf = Buffer.from(audio, 'base64')
  if (!buf.length) throw new GatewayError('EMPTY_RESULT', '火山返回的音频数据无效')

  const asset = await saveAudioAsset(input.projectId, buf, audioConfig.format, input.text.trim())
  const subtitle = config.enableSubtitle ? normalizeSubtitle(payload?.subtitle) : undefined
  return subtitle ? { asset, subtitle } : { asset }
}

/** 从项目媒体库读取火山语音合成 1.0 的参考音频，并在发请求前执行文档限制。 */
async function readVolcReferenceAudio(input: SpeechGenerateInput, ark = false): Promise<string[]> {
  const ids = input.referenceAudioIds ?? []
  const maxCount = ark ? 6 - Number(Boolean(input.voiceId.trim())) : VOLC_REFERENCE_AUDIO_MAX_COUNT
  if (ids.length > maxCount) {
    throw new GatewayError(
      'INVALID_INPUT',
      `当前模型最多可再接收 ${maxCount} 段参考音频`
    )
  }

  const encoded: string[] = []
  for (const id of ids) {
    const row = getDb()
      .prepare('SELECT path FROM media WHERE id = ?')
      .get(id) as { path: string } | undefined
    if (!row || !row.path.startsWith(`projects/${input.projectId}/media/`)) {
      throw new GatewayError('MEDIA_NOT_FOUND', '火山参考音频不存在或不属于当前项目')
    }
    const extension = row.path.slice(row.path.lastIndexOf('.')).toLowerCase()
    if (ark && !['.wav','.mp3'].includes(extension))
      throw new GatewayError('INVALID_INPUT', '方舟参考音频仅支持 WAV、MP3')
    if (!['.wav', '.mp3', '.pcm', '.ogg', '.opus'].includes(extension)) {
      throw new GatewayError(
        'INVALID_INPUT',
        '火山参考音频仅支持 wav、mp3、pcm 或 ogg_opus 格式'
      )
    }
    const media = await readMediaBuffer(id)
    if (!media) throw new GatewayError('MEDIA_NOT_FOUND', '火山参考音频文件读取失败')
    if (media.buf.length > (ark ? 15 * 1024 * 1024 : VOLC_REFERENCE_AUDIO_MAX_BYTES)) {
      throw new GatewayError('INVALID_INPUT', ark ? '方舟参考音频单段不能超过 15 MB' : '火山参考音频单段不能超过 10MB')
    }
    const absPath = getMediaAbsPath(row.path)
    const durationMs = absPath ? await probeMediaDurationMs(absPath).catch(() => 0) : 0
    if (ark && (!Number.isFinite(durationMs) || durationMs < 2000)) throw new GatewayError('INVALID_INPUT','方舟参考音频须可读取时长且为 2–30 秒')
    if (durationMs > VOLC_REFERENCE_AUDIO_MAX_SECONDS * 1000) {
      throw new GatewayError(
        'INVALID_INPUT',
        `火山参考音频单段不能超过 ${VOLC_REFERENCE_AUDIO_MAX_SECONDS} 秒，当前约 ${(durationMs / 1000).toFixed(1)} 秒`
      )
    }
    encoded.push((ark ? 'data:audio/' + extension.slice(1) + ';base64,' : '') + media.buf.toString('base64'))
  }
  return encoded
}

/** 字幕只保留结构化时间轴；字段缺失时丢弃整条字幕而不是伪造空句子。 */
function normalizeSubtitle(raw: unknown): SpeechSubtitle | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const data = raw as { text?: unknown; sentences?: unknown }
  if (!Array.isArray(data.sentences)) return undefined
  const sentences = data.sentences
    .map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null
      const sentence = item as Record<string, unknown>
      if (
        typeof sentence.start_time !== 'number' ||
        typeof sentence.end_time !== 'number' ||
        typeof sentence.text !== 'string'
      ) {
        return null
      }
      return {
        start_time: sentence.start_time,
        end_time: sentence.end_time,
        text: sentence.text,
        ...(Array.isArray(sentence.words) ? { words: sentence.words } : {})
      }
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
  if (!sentences.length) return undefined
  return {
    text: typeof data.text === 'string' ? data.text : sentences.map((s) => s.text).join(''),
    sentences
  }
}

/** MiniMax T2A v2：同步返回完整音频，data.audio 为 hex 编码。 */
async function generateViaMiniMax(
  p: ProviderConfig,
  input: AudioGenerateInput
): Promise<MediaAsset> {
  const requestedFormat = input.format || 'mp3'
  const format = MINIMAX_FORMATS.has(requestedFormat) ? requestedFormat : 'mp3'
  const voiceId = resolveMiniMaxVoiceId(input.voice)

  const res = await fetchUpstream(
    `${p.baseURL.replace(/\/+$/, '')}/v1/t2a_v2`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${p.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: input.modelId,
        text: input.text.trim(),
        stream: false,
        voice_setting: { voice_id: voiceId, speed: 1, vol: 1, pitch: 0 },
        audio_setting: { sample_rate: 32000, bitrate: 128000, format, channel: 1 },
        ...(typeof input.aigcWatermark === 'boolean'
          ? { aigc_watermark: input.aigcWatermark }
          : {})
      })
    },
    SYNTHESIS_TIMEOUT_MS,
    'MiniMax 同步语音合成'
  )

  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw upstreamError(res.status, body, 'MiniMax 同步语音合成失败')
  }
  const payload = (await res.json().catch(() => null)) as {
    data?: { audio?: string }
    base_resp?: { status_code?: number; status_msg?: string }
  } | null
  assertMiniMaxOk(payload, 'MiniMax TTS 错误')
  const hex = payload?.data?.audio
  if (!hex) throw new GatewayError('EMPTY_RESULT', 'TTS 未返回音频数据')
  const buf = Buffer.from(hex, 'hex')
  if (!buf.length) throw new GatewayError('EMPTY_RESULT', 'TTS 音频数据无效')

  return saveAudioAsset(input.projectId, buf, format, input.text.trim())
}

/** OpenAI 兼容 /audio/speech 端点。 */
async function generateViaOpenAICompatible(
  p: ProviderConfig,
  input: AudioGenerateInput
): Promise<MediaAsset> {
  const format = input.format || 'mp3'
  const voice = input.voice || 'alloy'

  const res = await fetchUpstream(
    `${p.baseURL.replace(/\/+$/, '')}/audio/speech`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${p.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: input.modelId,
        input: input.text.trim(),
        voice,
        response_format: format
      })
    },
    SYNTHESIS_TIMEOUT_MS,
    'OpenAI 兼容配音'
  )

  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw upstreamError(res.status, body, 'OpenAI 兼容配音失败')
  }

  const buf = Buffer.from(await res.arrayBuffer())
  if (!buf.length) throw new GatewayError('EMPTY_RESULT', 'TTS 未返回音频数据')

  return saveAudioAsset(input.projectId, buf, format, input.text.trim())
}

async function saveAudioAsset(
  projectId: string,
  buf: Buffer,
  format: string,
  label: string
): Promise<MediaAsset> {
  const ext = EXT_BY_FORMAT[format] ?? '.mp3'
  const asset = await saveBufferAsset(projectId, buf, ext, label)

  // 补全 mime：saveBufferAsset 可能根据 ext 推断了 mime，此处强制修正
  const mime = MIME_BY_FORMAT[format] ?? 'audio/mpeg'
  if (asset.mime !== mime) {
    const db = getDb()
    db.prepare('UPDATE media SET mime = ? WHERE id = ?').run(mime, asset.id)
    asset.mime = mime
  }
  return asset
}

/** C1：仅查询原 MiniMax 异步配音任务并取回文件，不提交新任务。 */
export async function recoverMiniMaxSpeechTask(
  gatewayTaskId: string,
  projectId: string
): Promise<GatewayRecoveryResult> {
  const row = getDb()
    .prepare("SELECT * FROM tasks WHERE id=? AND project_id=? AND kind='speech.synthesize'")
    .get(gatewayTaskId, projectId) as
    | { id: string; provider_id: string; status: string; input: string | null; output: string | null }
    | undefined
  if (!row) return { status: 'blocked', errorCode: 'GATEWAY_TASK_NOT_FOUND' }
  if (row.status === 'success' && row.output) {
    try {
      const mediaId = (JSON.parse(row.output) as { mediaId?: string }).mediaId
      return mediaId && getMediaAsset(mediaId)
        ? { status: 'succeeded', mediaId }
        : { status: 'blocked', errorCode: 'MEDIA_NOT_FOUND' }
    } catch {
      return { status: 'blocked', errorCode: 'MEDIA_NOT_FOUND' }
    }
  }
  let saved: {
    connection?: string
    receipt?: { taskId?: string; fileId?: string; audioFormat?: string }
  }
  try {
    saved = JSON.parse(row.input ?? '{}') as typeof saved
  } catch {
    return { status: 'blocked', errorCode: 'GATEWAY_TASK_INVALID' }
  }
  const remoteTaskId = saved.receipt?.taskId
  let fileId = opaqueId(saved.receipt?.fileId)
  if (!remoteTaskId && !fileId) return { status: 'blocked', errorCode: 'PROVIDER_TASK_REF_MISSING' }
  const provider = await getProvider(row.provider_id)
  if (!provider) return { status: 'blocked', errorCode: 'PROVIDER_NOT_FOUND' }
  if (provider.specId !== 'minimax')
    return { status: 'blocked', errorCode: 'UNSUPPORTED_RECOVERY_KIND' }
  if (!saved.connection || generationConnectionDigest(provider) !== saved.connection)
    return { status: 'blocked', errorCode: 'PROVIDER_DRIFTED' }
  const base = provider.baseURL.replace(/\/+$/, '')
  if (remoteTaskId) {
    let payload: Record<string, unknown>
    try {
      const res = await fetchUpstream(
        `${base}/v1/query/t2a_async_query_v2?task_id=${encodeURIComponent(remoteTaskId)}`,
        { headers: { ...provider.headers, Authorization: `Bearer ${provider.apiKey}` } },
        CONTROL_TIMEOUT_MS,
        'MiniMax 恢复查询语音合成任务'
      )
      if (!res.ok) {
        if (res.status === 401 || res.status === 403)
          return { status: 'blocked', errorCode: 'UPSTREAM_AUTH' }
        if (res.status === 404) return { status: 'blocked', errorCode: 'PROVIDER_TASK_NOT_FOUND' }
        return { status: 'pending' }
      }
      payload = parseProtocolJson(await res.text()) as Record<string, unknown>
    } catch {
      return { status: 'pending' }
    }
    try {
      assertMatchingId(payload, remoteTaskId)
    } catch {
      return { status: 'blocked', errorCode: 'PROVIDER_TASK_MISMATCH' }
    }
    try {
      assertMiniMaxOk(payload as MiniMaxEnvelope, 'MiniMax 恢复查询语音合成任务失败')
    } catch {
      const message = String((payload.base_resp as { status_msg?: string } | undefined)?.status_msg ?? '')
      return {
        status: 'blocked',
        errorCode: /api key/i.test(message) ? 'UPSTREAM_AUTH' : 'UPSTREAM_ERROR'
      }
    }
    const lastStatus = typeof payload.status === 'string' ? payload.status : ''
    fileId = opaqueId(payload.file_id)
    if (/^(success|succeeded|completed)$/i.test(lastStatus) && !fileId)
      return { status: 'failed', errorCode: 'EMPTY_RESULT' }
    if (!/^(success|succeeded|completed)$/i.test(lastStatus)) {
      if (/fail|error|expired|timeout|cancel/i.test(lastStatus)) {
        getDb()
          .prepare("UPDATE tasks SET status='failed',error=?,updated_at=? WHERE id=?")
          .run('MINIMAX_TASK_FAILED', Date.now(), row.id)
        return { status: 'failed', errorCode: 'MINIMAX_TASK_FAILED' }
      }
      return { status: 'pending' }
    }
  }
  if (!fileId) return { status: 'failed', errorCode: 'EMPTY_RESULT' }
  try {
    const downloadUrl = await retrieveMiniMaxFileUrl(base, provider, fileId)
    const downloaded = await downloadBinary(downloadUrl)
    const audio = looksLikeTar(downloaded) ? pickAudioFromTar(downloaded) : downloaded
    if (!audio) return { status: 'failed', errorCode: 'EMPTY_RESULT' }
    const format = MINIMAX_FORMATS.has(saved.receipt?.audioFormat ?? '')
      ? saved.receipt!.audioFormat!
      : 'mp3'
    const asset = await saveAudioAsset(projectId, audio, format, '恢复产物')
    getDb()
      .prepare("UPDATE tasks SET status='success',output=?,error=NULL,updated_at=? WHERE id=?")
      .run(JSON.stringify({ mediaId: asset.id }), Date.now(), row.id)
    return { status: 'succeeded', mediaId: asset.id }
  } catch (error) {
    const code = error instanceof GatewayError ? error.code : ''
    if (code === 'EMPTY_RESULT') return { status: 'failed', errorCode: code }
    return { status: 'pending' }
  }
}
