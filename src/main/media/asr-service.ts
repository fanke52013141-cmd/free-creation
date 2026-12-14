// 主进程：双模式语音转字幕（ASR）统一服务。
//
// 支持两种后端：
// 1. local      ：本地离线 sherpa-onnx-node + SenseVoice int8（零费用、隐私不出本机）
// 2. volc-flash ：线上火山引擎豆包大模型录音文件识别极速版（POST /api/v3/auc/bigmodel/recognize/flash，
//                 Base64 直传无需 TOS，原生返回 utterances[] + 毫秒级 words[]）
//
// 公共流水线：
// 任意音视频 / 时间线音轨 → FFmpeg 统一转为 16kHz 单声道 16-bit PCM WAV →
// 复用现有 Silero VAD（vad-silero.ts）按静音边界切分为 ≤25s 语音段（防长音频 OOM / 超体限制）→
// 按 backend 分发识别 → 统一断句器输出标准 voice.subtitle@1。
//
// 日志安全（LOGGING_SPEC）：只记录 backend、chunkCount、sentenceCount、durationMs 与错误码，
// 严禁记录 API Key、音频二进制/Base64 或识别出的字幕正文。
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AsrTranscribeInput, AsrTranscribeResult } from '../../shared/contracts'
import {
  mergeSubtitlePayloads,
  normalizeVolcUtterancesToSubtitle,
  segmentWordsToSubtitle,
  type VoiceSubtitlePayload,
  type VolcUtteranceLike
} from '../../shared/subtitle-segmenter'
import { isMediaCancelled, trackMediaJob } from './cancellation'
import { FFPROBE_MISSING_HINT, resolveFfprobeBinary, runFfmpeg, runProcess } from './ffmpeg-runner'
import { detectSpeechProbabilities, SILERO_VAD_FRAME_MS, sileroVadAvailable } from './vad-silero'
import { transcribeChunkWithSherpa } from './asr-sherpa'
import { getProvider, listProviders } from '../gateway/providers.repo'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { newSpanId, newTraceId } from '../../shared/observability'
import type { ProviderConfig } from '../../shared/types'

const SAMPLE_RATE = 16_000
const MAX_CHUNK_MS = 25_000
const MIN_SILENCE_SPLIT_MS = 320
const SPEECH_THRESHOLD = 0.35
const VOLC_ASR_TIMEOUT_MS = 120_000
const VOLC_DEFAULT_BASE = 'https://openspeech.bytedance.com'

interface AudioChunk {
  startMs: number
  endMs: number
  samples: Float32Array
}

/** 用 FFmpeg 把单个媒体文件转为 16kHz 单声道 16-bit PCM WAV。 */
async function extractMono16kWav(sourcePath: string, outputWavPath: string): Promise<void> {
  await runFfmpeg([
    '-i',
    sourcePath,
    '-vn',
    '-ac',
    '1',
    '-ar',
    String(SAMPLE_RATE),
    '-f',
    'wav',
    '-acodec',
    'pcm_s16le',
    '-y',
    outputWavPath
  ])
}

/** 探测媒体文件是否包含至少一条音轨（跳过 AI 生成的无声视频，防止 FFmpeg `[idx:a]` 报空流错）。 */
async function probeHasAudioStream(filePath: string): Promise<boolean> {
  try {
    const stdout = await runProcess(
      resolveFfprobeBinary(),
      [
        '-v',
        'error',
        '-select_streams',
        'a',
        '-show_entries',
        'stream=index',
        '-of',
        'csv=p=0',
        filePath
      ],
      FFPROBE_MISSING_HINT,
      { captureStdout: true }
    )
    return stdout.trim().length > 0
  } catch {
    return false
  }
}

/** 把时间线的多段音轨/带原声视频片段混成一条 16kHz 单声道 WAV（供轨道线一键识别字幕）。 */
async function mixTimelineAudioToWav(
  clips: Array<{ sourcePath: string; startMs: number; durationMs: number; inMs?: number; volume?: number }>,
  outputWavPath: string
): Promise<void> {
  if (clips.length === 0) throw new Error('时间线上没有可识别的音频或带声视频片段')
  const audibleClips: typeof clips = []
  for (const clip of clips) {
    if (await probeHasAudioStream(clip.sourcePath)) {
      audibleClips.push(clip)
    }
  }
  if (audibleClips.length === 0) {
    throw new Error('时间线上的视频/音频片段均不含有效音轨，请先添加配音或带声视频')
  }

  const args: string[] = []
  const filters: string[] = []
  const labels: string[] = []

  audibleClips.forEach((clip, idx) => {
    const inSec = Math.max(0, (clip.inMs ?? 0) / 1000).toFixed(3)
    const durSec = Math.max(0.1, clip.durationMs / 1000).toFixed(3)
    const vol = typeof clip.volume === 'number' ? Math.max(0, Math.min(1, clip.volume)) : 1
    const delayMs = Math.max(0, Math.round(clip.startMs))
    args.push('-ss', inSec, '-t', durSec, '-i', clip.sourcePath)
    filters.push(
      `[${idx}:a]aresample=${SAMPLE_RATE},aformat=channel_layouts=mono,volume=${vol.toFixed(3)},adelay=${delayMs}[a${idx}]`
    )
    labels.push(`[a${idx}]`)
  })

  const filterComplex =
    labels.length === 1
      ? `${filters[0]}`
      : `${filters.join(';')};${labels.join('')}amix=inputs=${labels.length}:duration=longest:dropout_transition=0:normalize=0[aout]`
  const mapLabel = labels.length === 1 ? '[a0]' : '[aout]'

  await runFfmpeg([
    ...args,
    '-filter_complex',
    filterComplex,
    '-map',
    mapLabel,
    '-ac',
    '1',
    '-ar',
    String(SAMPLE_RATE),
    '-f',
    'wav',
    '-acodec',
    'pcm_s16le',
    '-y',
    outputWavPath
  ])
}

/** 读取 16-bit PCM WAV 的采样为归一化 Float32Array（-1..1）。 */
function parsePcm16Wav(buf: Buffer): Float32Array {
  // 跳过 WAV 头，定位 'data' chunk
  let offset = 12
  let dataStart = 44
  let dataSize = Math.max(0, buf.length - 44)
  while (offset + 8 <= buf.length) {
    const id = buf.subarray(offset, offset + 4).toString('ascii')
    const size = buf.readUInt32LE(offset + 4)
    if (id === 'data') {
      dataStart = offset + 8
      dataSize = Math.min(size, buf.length - dataStart)
      break
    }
    offset += 8 + size + (size % 2)
  }
  const sampleCount = Math.floor(dataSize / 2)
  const out = new Float32Array(sampleCount)
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = buf.readInt16LE(dataStart + i * 2) / 32768
  }
  return out
}

/** 将 Float32Array 编码为标准 16kHz 单声道 PCM16 WAV Buffer（供线上接口 Base64 发送）。 */
function encodePcm16Wav(samples: Float32Array): Buffer {
  const dataBytes = samples.length * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16) // PCM chunk size
  buf.writeUInt16LE(1, 20) // PCM format
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(SAMPLE_RATE, 24)
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28) // byte rate
  buf.writeUInt16LE(2, 32) // block align
  buf.writeUInt16LE(16, 34) // bits per sample
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    buf.writeInt16LE(s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), 44 + i * 2)
  }
  return buf
}

/**
 * 利用 Silero VAD 按静音边界将长音频切分为 ≤ MAX_CHUNK_MS 的语音段；
 * 若 VAD 不可用或音频本身 ≤ MAX_CHUNK_MS，退回固定步长切分。
 */
async function splitAudioIntoChunks(samples: Float32Array): Promise<AudioChunk[]> {
  const totalMs = Math.round((samples.length / SAMPLE_RATE) * 1000)
  if (totalMs <= 0) return []
  if (totalMs <= MAX_CHUNK_MS) {
    return [{ startMs: 0, endMs: totalMs, samples }]
  }

  let probs: number[] | null = null
  try {
    const vadStatus = await sileroVadAvailable()
    if (vadStatus.available) {
      probs = await detectSpeechProbabilities(samples)
    }
  } catch {
    probs = null
  }

  const chunks: AudioChunk[] = []
  let startMs = 0
  while (startMs < totalMs) {
    let endMs = Math.min(totalMs, startMs + MAX_CHUNK_MS)
    if (endMs < totalMs && probs && probs.length > 0) {
      // 在 [startMs + 12s, endMs] 区间寻找最安静的一段（连续静音 >= MIN_SILENCE_SPLIT_MS）
      const searchStartFrame = Math.floor((startMs + MAX_CHUNK_MS * 0.5) / SILERO_VAD_FRAME_MS)
      const searchEndFrame = Math.min(probs.length - 1, Math.floor(endMs / SILERO_VAD_FRAME_MS))
      const neededFrames = Math.max(1, Math.floor(MIN_SILENCE_SPLIT_MS / SILERO_VAD_FRAME_MS))
      let bestFrame = -1
      let run = 0
      for (let f = searchEndFrame; f >= searchStartFrame; f -= 1) {
        if (probs[f] < SPEECH_THRESHOLD) {
          run += 1
          if (run >= neededFrames) {
            bestFrame = f + Math.floor(run / 2)
            break
          }
        } else {
          run = 0
        }
      }
      if (bestFrame > searchStartFrame) {
        endMs = Math.min(totalMs, bestFrame * SILERO_VAD_FRAME_MS)
      }
    }
    const sIdx = Math.floor((startMs / 1000) * SAMPLE_RATE)
    const eIdx = Math.min(samples.length, Math.floor((endMs / 1000) * SAMPLE_RATE))
    if (eIdx > sIdx) {
      chunks.push({ startMs, endMs, samples: samples.subarray(sIdx, eIdx) })
    }
    if (endMs <= startMs) break
    startMs = endMs
  }
  return chunks
}

async function resolveVolcProvider(providerId?: string): Promise<ProviderConfig> {
  if (providerId) {
    const exact = await getProvider(providerId)
    if (!exact) throw new Error(`未找到指定的火山引擎供应商：${providerId}`)
    if (!exact.apiKey) throw new Error('所选火山引擎供应商尚未配置 API Key')
    return exact
  }
  const all = await listProviders()
  const summary =
    all.find((p) => p.specId === 'volc-speech' && p.hasApiKey) ??
    all.find((p) => p.specId === 'doubao' && p.hasApiKey)
  if (!summary) {
    throw new Error('未找到已配置密钥的火山引擎语音供应商，请先在「模型设置」中配置火山引擎，或切换为「本地离线」模式')
  }
  const found = await getProvider(summary.id)
  if (!found?.apiKey) {
    throw new Error('火山引擎供应商密钥不可用，请检查「模型设置」')
  }
  return found
}

/** 构造火山极速版鉴权 Header（兼容单 Key 与 appId:accessKey 两种写法）。 */
export function buildVolcFlashHeaders(apiKey: string): Record<string, string> {
  const trimmed = apiKey.trim()
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Api-Resource-Id': 'volc.bigasr.auc_turbo',
    'X-Api-Request-Id': randomUUID()
  }
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
    headers['X-Api-App-Key'] = trimmed.slice(0, colonIdx).trim()
    headers['X-Api-Access-Key'] = trimmed.slice(colonIdx + 1).trim()
  } else {
    headers['X-Api-Key'] = trimmed
    headers['X-Api-Access-Key'] = trimmed
  }
  return headers
}

/** 调用火山引擎豆包录音文件识别极速版（Base64 直传，零 TOS 依赖）。 */
async function transcribeChunkWithVolcFlash(
  provider: ProviderConfig,
  wavBuffer: Buffer,
  options: {
    language: string
    chunkOffsetMs: number
    maxCharsPerLine?: number
    maxDurationMs?: number
  }
): Promise<VoiceSubtitlePayload> {
  const base = (provider.baseURL || VOLC_DEFAULT_BASE).replace(/\/+$/, '')
  const url = `${base}/api/v3/auc/bigmodel/recognize/flash`
  const controller = new AbortController()
  const untrack = trackMediaJob(() => controller.abort())
  const timer = setTimeout(() => controller.abort(), VOLC_ASR_TIMEOUT_MS)

  try {
    controller.signal.throwIfAborted()
    const body = {
      user: { uid: 'canvas-studio-local' },
      audio: {
        format: 'wav',
        codec: 'raw',
        data: wavBuffer.toString('base64')
      },
      request: {
        model_name: 'bigmodel',
        enable_punc: true,
        enable_itn: true,
        show_utterances: true,
        ...(options.language && options.language !== 'auto' ? { language: options.language } : {})
      }
    }

    const diag = { traceId: newTraceId(), spanId: newSpanId() }
    emitGatewayEvent('media.asr.started', '火山极速版语音识别请求开始', diag, {
      attributes: { backend: 'volc-flash' }
    })
    let failedLogged = false
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: buildVolcFlashHeaders(provider.apiKey),
        body: JSON.stringify(body),
        signal: controller.signal
      })
      if (!res.ok) {
        failedLogged = true
        emitGatewayEvent('media.asr.failed', '火山极速版语音识别 HTTP 失败', diag, {
          status: 'failed',
          phase: 'request',
          attributes: { backend: 'volc-flash', statusCode: res.status }
        })
        throw new Error(`火山语音识别极速版请求失败（HTTP ${res.status}）`)
      }
      const json = (await res.json().catch(() => null)) as {
        code?: number
        message?: string
        result?: {
          text?: string
          utterances?: VolcUtteranceLike[]
        }
      } | null
      if (!json) throw new Error('火山语音识别返回数据无法解析')
      if (typeof json.code === 'number' && json.code !== 0 && json.code !== 1000 && json.code !== 20000000) {
        throw new Error(`火山语音识别失败（code ${json.code}）：${json.message || '请检查账号权限与音频格式'}`)
      }
      const utterances = Array.isArray(json.result?.utterances) ? json.result!.utterances! : []
      if (utterances.length === 0) {
        const rawText = typeof json.result?.text === 'string' ? json.result.text.trim() : ''
        if (!rawText) {
          emitGatewayEvent('media.asr.completed', '火山极速版语音识别完成（空语音段）', diag, {
            status: 'success',
            attributes: { backend: 'volc-flash', sentenceCount: 0 }
          })
          return { text: '', sentences: [] }
        }
        throw new Error('火山语音识别未返回时间轴（utterances 为空），无法生成对齐字幕')
      }
      const normalized = normalizeVolcUtterancesToSubtitle(
        utterances,
        {
          maxCharsPerLine: options.maxCharsPerLine,
          maxDurationMs: options.maxDurationMs
        },
        options.chunkOffsetMs
      )
      emitGatewayEvent('media.asr.completed', '火山极速版语音识别完成', diag, {
        status: 'success',
        attributes: { backend: 'volc-flash', sentenceCount: normalized.sentences.length }
      })
      return normalized
    } catch (error) {
      if (!failedLogged) {
        emitGatewayEvent('media.asr.failed', '火山极速版语音识别失败', diag, {
          status: 'failed',
          phase: 'request',
          attributes: { backend: 'volc-flash' }
        })
      }
      throw error
    }
  } finally {
    clearTimeout(timer)
    untrack()
  }
}

export interface ResolvedAsrSource {
  sourcePath?: string
  timelineAudioClips?: Array<{
    sourcePath: string
    startMs: number
    durationMs: number
    inMs?: number
    volume?: number
  }>
}

/**
 * 双模式 ASR 主入口：执行音频提取 → VAD 切段 → 按 backend 分发 → 合并断句输出 voice.subtitle@1。
 */
export async function runAsrTranscribe(
  input: AsrTranscribeInput,
  resolved: ResolvedAsrSource
): Promise<AsrTranscribeResult> {
  const backend = input.config?.backend === 'volc-flash' ? 'volc-flash' : 'local'
  const language = input.config?.language ?? 'auto'
  const segmentOptions = {
    maxCharsPerLine: input.config?.maxCharsPerLine,
    maxDurationMs: input.config?.maxDurationMs
  }

  let tempDir: string | null = null
  try {
    tempDir = await mkdtemp(join(tmpdir(), 'canvas-studio-asr-'))
    const wavPath = join(tempDir, 'input-16k.wav')

    if (resolved.timelineAudioClips && resolved.timelineAudioClips.length > 0) {
      await mixTimelineAudioToWav(resolved.timelineAudioClips, wavPath)
    } else if (resolved.sourcePath) {
      await extractMono16kWav(resolved.sourcePath, wavPath)
    } else {
      throw new Error('缺少可识别的音频或视频输入')
    }

    if (isMediaCancelled()) throw new Error('语音识别已停止')
    const wavBuf = await readFile(wavPath)
    const samples = parsePcm16Wav(wavBuf)
    const durationMs = Math.round((samples.length / SAMPLE_RATE) * 1000)
    if (durationMs < 100) {
      throw new Error('音频时长过短（不足 0.1 秒），无法识别字幕')
    }

    const chunks = await splitAudioIntoChunks(samples)
    if (chunks.length === 0) {
      throw new Error('未检测到有效音频片段')
    }

    const payloads: VoiceSubtitlePayload[] = []
    if (backend === 'volc-flash') {
      const provider = await resolveVolcProvider(input.config?.providerId)
      for (const chunk of chunks) {
        if (isMediaCancelled()) throw new Error('语音识别已停止')
        const chunkWav = encodePcm16Wav(chunk.samples)
        const part = await transcribeChunkWithVolcFlash(provider, chunkWav, {
          language,
          chunkOffsetMs: chunk.startMs,
          ...segmentOptions
        })
        if (part.sentences.length > 0) payloads.push(part)
      }
    } else {
      for (const chunk of chunks) {
        if (isMediaCancelled()) throw new Error('语音识别已停止')
        const words = await transcribeChunkWithSherpa(chunk.samples, {
          language,
          chunkOffsetMs: chunk.startMs,
          chunkDurationMs: chunk.endMs - chunk.startMs
        })
        if (words.length > 0) {
          const part = segmentWordsToSubtitle(words, segmentOptions)
          if (part.sentences.length > 0) payloads.push(part)
        }
      }
    }

    const merged = mergeSubtitlePayloads(payloads)
    if (merged.sentences.length === 0) {
      throw new Error('未识别出有效语音内容（音频可能为纯静音或无对白）')
    }
    // 清理中间文件（临时目录在 finally 删除，这里无需保留）
    await writeFile(join(tempDir, '.done'), '1').catch(() => undefined)
    return {
      subtitle: merged,
      text: merged.text,
      backend,
      chunkCount: chunks.length,
      durationMs
    }
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
