// 主进程：本地离线 ASR 推理（sherpa-onnx-node + SenseVoice Small int8 ONNX）。
//
// 模型分发策略：
// - SenseVoice int8 模型约 230MB，不打入应用主安装包，存放于 userData/models/sense-voice/
//   （支持环境变量 CANVAS_STUDIO_ASR_MODEL_DIR 覆盖，与 CANVAS_STUDIO_SILERO_VAD_MODEL 同口径）。
// - sherpa-onnx-node 采用动态 import 加载，未安装或未下载模型时返回清晰可操作的提示，
//   不阻塞应用启动或其他节点运行。
import { app } from 'electron'
import { existsSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AsrLocalStatus } from '../../shared/contracts'
import { sherpaTokensToWords, type VoiceSubtitleWord } from '../../shared/subtitle-segmenter'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { newSpanId, newTraceId } from '../../shared/observability'

/** SenseVoice Small int8 模型所需文件。 */
const MODEL_FILE = 'model.int8.onnx'
const TOKENS_FILE = 'tokens.txt'

/** 官方开源模型直链（ModelScope / HuggingFace 镜像，用户触发下载时拉取）。 */
const SENSEVOICE_MODEL_URLS = {
  model:
    process.env.CANVAS_STUDIO_ASR_MODEL_URL?.trim() ||
    'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx',
  tokens:
    process.env.CANVAS_STUDIO_ASR_TOKENS_URL?.trim() ||
    'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt'
} as const

export function resolveAsrModelDir(): string {
  const configured = process.env.CANVAS_STUDIO_ASR_MODEL_DIR?.trim()
  if (configured) return configured
  try {
    return join(app.getPath('userData'), 'models', 'sense-voice')
  } catch {
    return join(process.cwd(), 'resources', 'models', 'sense-voice')
  }
}

function modelFilesExist(dir: string): boolean {
  return existsSync(join(dir, MODEL_FILE)) && existsSync(join(dir, TOKENS_FILE))
}

interface SherpaRecognizer {
  createStream(): {
    acceptWaveform(input: { sampleRate: number; samples: Float32Array }): void
  }
  decode(stream: unknown): void
  getResult(stream: unknown): {
    text?: string
    tokens?: string[]
    timestamps?: number[]
  }
}

interface SherpaModule {
  OfflineRecognizer?: new (config: unknown) => SherpaRecognizer
  createOfflineRecognizer?: (config: unknown) => SherpaRecognizer
}

async function loadSherpaModule(): Promise<SherpaModule | null> {
  try {
    // 动态加载，避免缺少可选原生包时阻断主进程启动。
    const modName = 'sherpa-onnx-node'
    return (await import(modName)) as unknown as SherpaModule
  } catch {
    return null
  }
}

/** 探测本地 ASR 能力（原生绑定 + 模型文件）。 */
export async function getAsrLocalStatus(): Promise<AsrLocalStatus> {
  const modelDir = resolveAsrModelDir()
  const modelAvailable = modelFilesExist(modelDir)
  const mod = await loadSherpaModule()
  const addonAvailable = Boolean(mod?.OfflineRecognizer || mod?.createOfflineRecognizer)

  if (!addonAvailable) {
    return {
      available: false,
      addonAvailable: false,
      modelAvailable,
      modelDir,
      message: '未检测到本地 ASR 原生运行时（sherpa-onnx-node）。可切换为「火山极速版」线上识别，或安装 sherpa-onnx-node。'
    }
  }
  if (!modelAvailable) {
    return {
      available: false,
      addonAvailable: true,
      modelAvailable: false,
      modelDir,
      message: `尚未下载本地 SenseVoice 语音识别模型（目录：${modelDir}）。请点击「下载本地模型」或改用「火山极速版」。`
    }
  }
  return {
    available: true,
    addonAvailable: true,
    modelAvailable: true,
    modelDir,
    message: '本地离线 SenseVoice 语音识别已就绪'
  }
}

let cachedRecognizer: { key: string; instance: SherpaRecognizer } | null = null

async function getRecognizer(language: string): Promise<SherpaRecognizer> {
  const modelDir = resolveAsrModelDir()
  const status = await getAsrLocalStatus()
  if (!status.available) throw new Error(status.message)

  const lang = language === 'auto' ? '' : language
  const cacheKey = `${modelDir}::${lang}`
  if (cachedRecognizer?.key === cacheKey) return cachedRecognizer.instance

  const mod = await loadSherpaModule()
  if (!mod) throw new Error('sherpa-onnx-node 加载失败')

  const config = {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: {
        model: join(modelDir, MODEL_FILE),
        language: lang,
        useInverseTextNormalization: 1
      },
      tokens: join(modelDir, TOKENS_FILE),
      numThreads: 2,
      provider: 'cpu',
      debug: 0
    }
  }

  const instance = mod.OfflineRecognizer
    ? new mod.OfflineRecognizer(config)
    : mod.createOfflineRecognizer!(config)
  cachedRecognizer = { key: cacheKey, instance }
  return instance
}

/**
 * 识别一段 16kHz 单声道 Float32 PCM 音频块，返回带全局毫秒偏移的词/字序列。
 */
export async function transcribeChunkWithSherpa(
  samples: Float32Array,
  options: { language: string; chunkOffsetMs: number; chunkDurationMs: number }
): Promise<VoiceSubtitleWord[]> {
  const recognizer = await getRecognizer(options.language)
  const stream = recognizer.createStream()
  stream.acceptWaveform({ sampleRate: 16000, samples })
  recognizer.decode(stream)
  const result = recognizer.getResult(stream)
  const tokens = Array.isArray(result?.tokens) ? result.tokens : []
  const timestamps = Array.isArray(result?.timestamps) ? result.timestamps : []
  if (tokens.length > 0 && timestamps.length > 0) {
    return sherpaTokensToWords(tokens, timestamps, options.chunkOffsetMs, options.chunkDurationMs)
  }
  const fallbackText = typeof result?.text === 'string' ? result.text.trim() : ''
  if (!fallbackText) return []
  return [
    {
      text: fallbackText,
      start_time: Math.max(0, Math.round(options.chunkOffsetMs)),
      end_time: Math.max(
        Math.round(options.chunkOffsetMs) + 100,
        Math.round(options.chunkOffsetMs + Math.max(300, options.chunkDurationMs))
      )
    }
  ]
}

/**
 * 下载本地 SenseVoice int8 模型文件（model.int8.onnx + tokens.txt）到 userData/models/sense-voice/。
 */
export async function downloadSenseVoiceModel(): Promise<AsrLocalStatus> {
  const modelDir = resolveAsrModelDir()
  await mkdir(modelDir, { recursive: true })

  const downloadFile = async (url: string, targetPath: string): Promise<void> => {
    const diag = { traceId: newTraceId(), spanId: newSpanId() }
    const tmpPath = `${targetPath}.tmp`
    emitGatewayEvent('media.asr.started', '本地 SenseVoice 模型下载开始', diag, {
      attributes: { backend: 'local' }
    })
    let failedLogged = false
    try {
      const res = await fetch(url)
      if (!res.ok) {
        failedLogged = true
        emitGatewayEvent('media.asr.failed', '本地 SenseVoice 模型下载失败', diag, {
          status: 'failed',
          phase: 'request',
          attributes: { backend: 'local', statusCode: res.status }
        })
        throw new Error(`模型文件下载失败（HTTP ${res.status}）`)
      }
      const arrayBuffer = await res.arrayBuffer()
      if (arrayBuffer.byteLength === 0) throw new Error('下载的模型文件为空')
      await writeFile(tmpPath, Buffer.from(arrayBuffer))
      await rename(tmpPath, targetPath)
      emitGatewayEvent('media.asr.completed', '本地 SenseVoice 模型下载完成', diag, {
        status: 'success',
        attributes: { backend: 'local', bytes: arrayBuffer.byteLength }
      })
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined)
      if (!failedLogged) {
        emitGatewayEvent('media.asr.failed', '本地 SenseVoice 模型下载失败', diag, {
          status: 'failed',
          phase: 'request',
          attributes: { backend: 'local' }
        })
      }
      throw error
    }
  }

  if (!existsSync(join(modelDir, TOKENS_FILE))) {
    await downloadFile(SENSEVOICE_MODEL_URLS.tokens, join(modelDir, TOKENS_FILE))
  }
  if (!existsSync(join(modelDir, MODEL_FILE))) {
    await downloadFile(SENSEVOICE_MODEL_URLS.model, join(modelDir, MODEL_FILE))
  }
  cachedRecognizer = null
  return getAsrLocalStatus()
}
