// 语音转字幕节点执行器（asr-subtitle@1）：
// 接收 in-audio 或 in-video（二选一），调用主进程双模式 ASR（本地 SenseVoice / 线上火山极速版），
// 产出标准 voice.subtitle@1（out-subtitle）与合并全文（out-text）。
//
// 日志安全（LOGGING_SPEC）：只记 backend、源种类、音频时长、分片数与字幕条数，绝不记正文。
import type { AsrTranscribeConfig } from '@shared/contracts'
import type { NodeExecutionContext, NodeExecutionResult } from '../executor-types'
import { inputMedia } from '../inputs'
import { runCancellableMedia } from '../media-cancel'
import { capabilityFailure, unavailableLocalCapability } from '../preflight'

export interface AsrSubtitleNodeConfig extends AsrTranscribeConfig {
  backend: 'local' | 'volc-flash'
  language: 'auto' | 'zh' | 'en' | 'yue' | 'ja' | 'ko'
  maxCharsPerLine: number
  maxDurationMs: number
}

export const DEFAULT_ASR_SUBTITLE_CONFIG: AsrSubtitleNodeConfig = {
  backend: 'local',
  language: 'auto',
  maxCharsPerLine: 18,
  maxDurationMs: 4500
}

export function parseAsrSubtitleConfig(raw: string): AsrSubtitleNodeConfig {
  try {
    const parsed = JSON.parse(raw || '{}') as Record<string, unknown>
    const backend = parsed.backend === 'volc-flash' ? 'volc-flash' : 'local'
    const language =
      parsed.language === 'zh' ||
      parsed.language === 'en' ||
      parsed.language === 'yue' ||
      parsed.language === 'ja' ||
      parsed.language === 'ko'
        ? parsed.language
        : 'auto'
    const maxCharsPerLine =
      typeof parsed.maxCharsPerLine === 'number' && Number.isFinite(parsed.maxCharsPerLine)
        ? Math.max(6, Math.min(60, Math.round(parsed.maxCharsPerLine)))
        : DEFAULT_ASR_SUBTITLE_CONFIG.maxCharsPerLine
    const maxDurationMs =
      typeof parsed.maxDurationMs === 'number' && Number.isFinite(parsed.maxDurationMs)
        ? Math.max(1000, Math.min(15000, Math.round(parsed.maxDurationMs)))
        : DEFAULT_ASR_SUBTITLE_CONFIG.maxDurationMs
    const providerId =
      typeof parsed.providerId === 'string' && parsed.providerId.trim()
        ? parsed.providerId.trim()
        : undefined
    return {
      backend,
      language,
      maxCharsPerLine,
      maxDurationMs,
      ...(providerId ? { providerId } : {})
    }
  } catch {
    return { ...DEFAULT_ASR_SUBTITLE_CONFIG }
  }
}

export async function asrSubtitleExecutor(ctx: NodeExecutionContext): Promise<NodeExecutionResult> {
  const audios = inputMedia(ctx.inputs, 'in-audio', 'audio')
  const videos = inputMedia(ctx.inputs, 'in-video', 'video')
  if (audios.length > 0 && videos.length > 0) {
    return {
      status: 'failed',
      reason: '语音转字幕一次只能连接一种源媒体（请只连 in-audio 或 in-video）',
      diagnosticPhase: 'input'
    }
  }
  const source = audios[0] ?? videos[0]
  const kind: 'audio' | 'video' | null = audios[0] ? 'audio' : videos[0] ? 'video' : null
  if (!source || !kind) {
    return { status: 'skipped', reason: '请连接上游音频（in-audio）或视频（in-video）' }
  }
  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }

  const ffmpegReason = await unavailableLocalCapability(ctx.gateway, 'ffmpeg')
  if (ffmpegReason) {
    return { status: 'failed', reason: capabilityFailure('ffmpeg', ffmpegReason), diagnosticPhase: 'capability' }
  }
  const transcribe = ctx.gateway.asrTranscribe
  if (!transcribe) {
    return {
      status: 'failed',
      reason: '当前运行环境不支持语音转字幕（缺少主进程 ASR 通道）',
      diagnosticPhase: 'capability'
    }
  }

  const config = parseAsrSubtitleConfig(String(ctx.shape.props.config ?? ''))
  ctx.setDiagnosticTarget?.({
    operation: 'speech.transcribe',
    providerId: config.backend === 'local' ? 'local' : (config.providerId ?? 'volcengine'),
    modelId: config.backend === 'local' ? 'local:sensevoice-int8' : 'volc.bigasr.auc_turbo'
  })
  ctx.trace?.('input', 'info', `语音转字幕开始：${kind} · 通道 ${config.backend} · 语言 ${config.language}`)

  try {
    const outcome = await runCancellableMedia(ctx, () =>
      transcribe({
        projectId: ctx.projectId,
        nodeId: ctx.node.id,
        ...(ctx.executionId ? { executionId: ctx.executionId } : {}),
        sourceMediaId: source.mediaId,
        kind,
        config
      })
    )
    if (outcome.cancelled) return { status: 'skipped', reason: '已取消' }
    const res = outcome.value
    if (!res.ok) {
      return { status: 'failed', reason: res.error.message, diagnosticPhase: 'execution' }
    }
    const { subtitle, text, chunkCount, durationMs } = res.data
    ctx.updateMeta?.({
      nodeExtra: JSON.stringify({ 'out-subtitle': subtitle, asrRunId: ctx.runId })
    })
    ctx.updateResult(
      JSON.stringify({
        kind: 'text',
        text,
        runId: ctx.runId
      })
    )
    ctx.trace?.(
      'result',
      'info',
      `识别完成：${subtitle.sentences.length} 句 / ${chunkCount} 段 / ${durationMs}ms`
    )
    return { status: 'done' }
  } catch (error) {
    return {
      status: 'failed',
      reason: error instanceof Error ? error.message : String(error),
      diagnosticPhase: 'execution'
    }
  }
}
