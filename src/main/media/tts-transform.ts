import { generationAdmission } from '../gateway/generation-admission'
// MiniMax 云端音色克隆：上传参考音频并登记可复用音色 ID。
import { randomUUID } from 'crypto'
import { readFile } from 'fs/promises'
import { extname } from 'path'
import type { TtsGenerateInput, VoiceCloneResult } from '../../shared/contracts'
import {
  MINIMAX_CLONE_MAX_BYTES,
  MINIMAX_CLONE_MAX_SECONDS,
  MINIMAX_CLONE_MIMES,
  MINIMAX_CLONE_PROMPT_MAX_SECONDS,
  MINIMAX_CLONE_MIN_SECONDS,
  MINIMAX_VOICE_CLONE_MODELS,
  formatReferenceAudioDurationIssue,
  isValidMiniMaxVoiceId
} from '../../shared/tts'
import { qianwenSupportsClone } from '../../shared/qianwen-tts'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { getDb } from '../store/db'
import { getMediaAbsPath } from '../store/media.repo'
import { getProvider } from '../gateway/providers.repo'
import { cloneMiniMaxVoice } from '../gateway/voice'
import { registerQianwenCloneVoice } from '../gateway/qianwen-voice'
import { probeMedia } from './media-probe'
import { probeMediaDurationMs } from './video-transform'
import { GatewayError } from '../gateway/factory'
export async function transformTts(input: TtsGenerateInput, signal?: AbortSignal): Promise<VoiceCloneResult> {
  if (input.config.backend === 'qianwen') return transformQianwenTts(input, signal)
  return transformMiniMaxTts(input, signal)
}

/**
 * 千问音色复刻：参考音频 Base64 Data URI 直传 customization → 轮询 query_voice 状态。
 * 日志沿用与 MiniMax 相同的 node.stage 阶段事件与私有值脱敏，不记录 voice_id、prompt、音频原文或 Base64。
 */
async function transformQianwenTts(input: TtsGenerateInput, signal?: AbortSignal): Promise<VoiceCloneResult> {
  const config = input.config
  let phase = 'configuration'
  const privateValues = [config.voiceId, input.referenceAudioId, config.qianwenLanguageHint ?? '']
  const report = (level: 'info' | 'error', message: string, fields: Record<string, unknown> = {}): void => {
    emitGatewayEvent('node.stage', message, {
      runId: input.runId,
      nodeId: input.nodeId,
      ...(input.traceId ? { traceId: input.traceId } : {}),
      ...(!input.traceId ? { correlationMissing: true } : {})
    }, {
      level,
      phase,
      privateValues,
      attributes: { operation: 'voice.clone', ...fields }
    })
  }
  report('info', '开始千问音色复刻', {
    providerId: config.providerId,
    modelId: config.modelId
  })
  try {
    if (!config.providerId) throw new GatewayError('INVALID_INPUT', '请选择千问供应商连接')
    if (!qianwenSupportsClone(config.modelId)) {
      throw new GatewayError('INVALID_INPUT', `千问音色复刻不支持目标模型 ${config.modelId || '未选择'}`)
    }
    const provider = await getProvider(config.providerId)
    if (!provider) throw new GatewayError('PROVIDER_NOT_FOUND', '千问供应商连接不存在')
    if (provider.specId !== 'qianwen') {
      throw new GatewayError('INVALID_INPUT', '千问音色复刻只能选择千问 AI 平台协议供应商')
    }
    if (!provider.apiKey) throw new GatewayError('PROVIDER_NO_KEY', '千问 API Key 不可用，请在模型设置中重新配置密钥')

    phase = 'reference-audio'
    report('info', '开始读取千问复刻参考音频')
    const reference = await readReferenceAudio(input.referenceAudioId)
    const probed = await probeMedia(reference.abs).catch(() => null)
    const durationMs = probed && probed.ok ? probed.meta.durationMs : await probeMediaDurationMs(reference.abs).catch(() => 0)
    const sampleRate = probed && probed.ok ? probed.meta.sampleRate : null
    report('info', '参考音频已读取', {
      mime: reference.mime,
      bytes: reference.buf.length,
      extension: extname(reference.path).toLowerCase() || 'unknown',
      ...(durationMs ? { durationMs } : {})
    })

    phase = 'voice-registration'
    report('info', '开始向千问提交音色复刻创建', { modelId: config.modelId })
    const result = await generationAdmission.run(
      { projectId: input.projectId, providerId: provider.id, signal },
      () => registerQianwenCloneVoice({
        provider,
        reference: {
          buf: reference.buf,
          mime: reference.mime,
          fileName: reference.path,
          durationMs: durationMs || null,
          sampleRate
        },
        config,
        signal,
        onStage: (nextPhase, message) => {
          phase = nextPhase
          report('info', message, { modelId: config.modelId })
        }
      })
    )
    report('info', result.voiceStatus === 'OK' ? '千问参考音色登记成功且已可用' : '千问参考音色已登记，当前仍在审核部署中（稍后即可用于对应目标模型合成）', {
      modelId: result.targetModel
    })
    return result
  } catch (error) {
    report('error', error instanceof Error ? error.message : String(error))
    throw error
  }
}

/**
 * MiniMax 快速复刻：上传参考音频并登记 voice_id。正式合成由语音合成节点完成。
 */
async function transformMiniMaxTts(input: TtsGenerateInput, signal?: AbortSignal): Promise<VoiceCloneResult> {
  const config = input.config
  let phase = 'configuration'
  const privateValues = [
    config.promptText,
    config.voiceId,
    input.referenceAudioId,
    config.promptMediaId
  ]
  // L04：语音克隆阶段事件走统一底座（含最后一道脱敏与字段白名单）；
  // P1-B：执行器传入运行根 traceId 时建立真实祖先关联；旧输入没有 trace 时
  // 仍显式标记 correlationMissing，不补造关联。
  const report = (level: 'info' | 'error', message: string, fields: Record<string, unknown> = {}): void => {
    emitGatewayEvent('node.stage', message, {
      runId: input.runId,
      nodeId: input.nodeId,
      ...(input.traceId ? { traceId: input.traceId } : {}),
      ...(!input.traceId ? { correlationMissing: true } : {})
    }, {
      level,
      phase,
      privateValues,
      attributes: { operation: 'voice.clone', ...fields }
    })
  }
  report('info', '开始 MiniMax 语音克隆', {
    providerId: config.providerId,
    modelId: config.modelId,
    hasPromptAudio: Boolean(config.promptMediaId)
  })
  try {
  if (!config.providerId) throw new GatewayError('INVALID_INPUT', '请选择 MiniMax 供应商')
  if (!MINIMAX_VOICE_CLONE_MODELS.includes(config.modelId)) {
    throw new GatewayError('INVALID_INPUT', `MiniMax 音色克隆不支持模型 ${config.modelId}`)
  }
  const provider = await getProvider(config.providerId)
  if (!provider) throw new GatewayError('PROVIDER_NOT_FOUND', 'MiniMax 供应商不存在')
  if (provider.specId !== 'minimax') {
    throw new GatewayError('INVALID_INPUT', '语音克隆只能选择 MiniMax 供应商')
  }

  phase = 'reference-audio'
  report('info', '开始读取参考音频')
  const reference = await readReferenceAudio(input.referenceAudioId)
  report('info', '参考音频已读取', {
    mime: reference.mime,
    bytes: reference.buf.length,
    extension: extname(reference.path).toLowerCase() || 'unknown'
  })
  if (!MINIMAX_CLONE_MIMES.includes((reference.mime || '').toLowerCase())) {
    throw new GatewayError('INVALID_INPUT', 'MiniMax 复刻参考音频仅支持 mp3、m4a 或 wav')
  }
  if (reference.buf.length > MINIMAX_CLONE_MAX_BYTES) {
    throw new GatewayError('INVALID_INPUT', 'MiniMax 复刻参考音频不能超过 20MB')
  }
  // 参考音频必须 10 秒～5 分钟：不先量时长，用户只会收到一句英文的
  // "voice duration too short"。本机没有 FFprobe 时跳过这道检查，交给上游判断。
  const durationMs = await probeMediaDurationMs(reference.abs).catch(() => 0)
  report(
    'info',
    durationMs > 0
      ? '参考音频时长已检测'
      : '本机无法检测参考音频时长，将由服务端继续校验',
    { durationMs: durationMs || undefined }
  )
  if (durationMs > 0) {
    const seconds = durationMs / 1000
    if (seconds < MINIMAX_CLONE_MIN_SECONDS || seconds > MINIMAX_CLONE_MAX_SECONDS) {
      throw new GatewayError(
        'INVALID_INPUT',
        formatReferenceAudioDurationIssue(seconds)
      )
    }
  }
  if (config.voiceId.trim() && !isValidMiniMaxVoiceId(config.voiceId.trim())) {
    throw new GatewayError(
      'INVALID_INPUT',
      '自定义 Voice ID 需 8～256 位、以字母开头、只含字母数字与 - _、且末位不能是 - 或 _'
    )
  }

  const promptAudio = config.promptMediaId
    ? await readReferenceAudio(config.promptMediaId, '克隆提示音')
    : null
  if (promptAudio) {
    if (!MINIMAX_CLONE_MIMES.includes(promptAudio.mime.toLowerCase())) {
      throw new GatewayError('INVALID_INPUT', 'MiniMax 克隆提示音仅支持 mp3、m4a 或 wav 格式')
    }
    if (promptAudio.buf.length > MINIMAX_CLONE_MAX_BYTES) {
      throw new GatewayError('INVALID_INPUT', 'MiniMax 克隆提示音不能超过 20MB')
    }
    const promptDurationMs = await probeMediaDurationMs(promptAudio.abs).catch(() => 0)
    if (promptDurationMs >= MINIMAX_CLONE_PROMPT_MAX_SECONDS * 1000) {
      throw new GatewayError(
        'INVALID_INPUT',
        `MiniMax 克隆提示音必须小于 ${MINIMAX_CLONE_PROMPT_MAX_SECONDS} 秒`
      )
    }
  }

  phase = 'voice-registration'
  report('info', '开始向 MiniMax 登记参考音色')
  const voiceId = await generationAdmission.run({ projectId: input.projectId, providerId: provider.id, signal }, () => cloneMiniMaxVoice({
    providerId: provider.id,
    reference: {
      absPath: reference.abs,
      buf: reference.buf,
      mime: reference.mime,
      fileName: `canvas_clone_${randomUUID().slice(0, 12)}${extname(reference.path) || '.wav'}`
    },
    prompt: promptAudio
      ? {
          buf: promptAudio.buf,
          mime: promptAudio.mime,
          fileName: `canvas_prompt_${randomUUID().slice(0, 12)}${extname(promptAudio.path) || '.wav'}`,
          text: config.promptText
        }
      : null,
    config
  }))
  report('info', '参考音色登记成功')

  return { voiceId }
  } catch (error) {
    report('error', error instanceof Error ? error.message : String(error))
    throw error
  }
}

interface ReferenceAudioPayload {
  buf: Buffer
  mime: string
  path: string
  abs: string
}

/** 读取本地图库中的参考音频；mediaId 无效或文件丢失时抛出明确错误。 */
async function readReferenceAudio(
  mediaId: string,
  label = '参考音频'
): Promise<ReferenceAudioPayload> {
  if (!mediaId) throw new GatewayError('INVALID_INPUT', `缺少${label}`)
  const row = getDb().prepare('SELECT mime, path FROM media WHERE id = ?').get(mediaId) as
    { mime: string; path: string } | undefined
  if (!row) throw new GatewayError('MEDIA_NOT_FOUND', `${label}不存在或已删除`)
  const abs = getMediaAbsPath(row.path)
  if (!abs) throw new GatewayError('MEDIA_NOT_FOUND', `${label}路径不合法`)
  let buf: Buffer
  try {
    buf = await readFile(abs)
  } catch {
    throw new GatewayError('MEDIA_NOT_FOUND', `${label}文件读取失败`)
  }
  return { buf, mime: row.mime || 'audio/wav', path: row.path, abs }
}
