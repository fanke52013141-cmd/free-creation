// 方舟 Seed Audio 1.5 — https://docs.volcengine.com/docs/ark/generate-audio-api
import { ARK_AUDIO_MODEL, ARK_AUDIO_PROMPT_LIMIT, arkAudioPromptPrefix, type SpeechConfig } from '../../shared/speech'
import type { GatewayDiagnosticsContext, SpeechSubtitle } from '../../shared/contracts'
import { emitGatewayEvent } from '../diagnostics/gateway-events'

export function arkAudioEndpoint(base: string): string {
  const url = new URL(base)
  if (
    url.origin !== 'https://ark.cn-beijing.volces.com' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/(?:api\/v3\/?)?$/.test(url.pathname)
  )
    throw new Error(
      'Seed Audio 1.5 需要独立的方舟连接：https://ark.cn-beijing.volces.com/api/v3；不能使用 OpenSpeech 密钥。'
    )
  return url.origin + '/api/v3/contents/generations'
}
export function arkOutputUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('方舟未返回有效产物地址')
  const u = new URL(raw)
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    u.port ||
    !u.hostname.endsWith('.volces.com')
  )
    throw new Error('方舟产物地址不属于受支持的 HTTPS 下载域名')
  return u.href
}
type ArkAudioReference = { type: 'audio_url'; audio_url: { url: string }; role: 'reference_audio' }
type ArkAudioBody = {
  model: typeof ARK_AUDIO_MODEL
  content: [{ type: 'text'; text: string }, ...ArkAudioReference[]]
  output_format: 'wav'
  audio_config: { sample_rate: number; speech_rate?: number; loudness_rate?: number; pitch_rate?: number }
  include?: 'subtitles.srt'[]
  watermark: boolean
}

export function buildArkAudioBody(
  text: string,
  cfg: SpeechConfig,
  voiceId: string,
  urls: readonly string[]
): ArkAudioBody {
  const mode = cfg.arkMode ?? 'speech'
  const speaker = voiceId.trim()
  if (speaker && !/^[A-Za-z0-9_-]+$/.test(speaker)) throw new Error('无效的方舟 speaker ID')
  if (urls.length + Number(Boolean(speaker)) > 6) throw new Error('参考音频及音色 ID 合计最多 6 段')
  const refs = [...urls, ...(speaker ? ['speaker://' + speaker] : [])]
  const prompt = arkAudioPromptPrefix(mode, refs.length) + text.trim()
  if (!text.trim() || [...prompt].length > ARK_AUDIO_PROMPT_LIMIT)
    throw new Error('方舟声音提示词必须为 1–10000 字符（含音色指令）')
  return {
    model: ARK_AUDIO_MODEL,
    content: [
      { type: 'text', text: prompt },
      ...refs.map((url): ArkAudioReference => ({
        type: 'audio_url',
        audio_url: { url },
        role: 'reference_audio'
      }))
    ],
    output_format: 'wav',
    audio_config: {
      sample_rate: 44100,
      ...(mode === 'speech'
        ? {
            speech_rate: cfg.speechRate,
            loudness_rate: cfg.loudnessRate,
            pitch_rate: cfg.pitchRate
          }
        : {})
    },
    ...(cfg.enableSubtitle ? { include: ['subtitles.srt'] } : {}),
    watermark: cfg.aigcWatermark
  }
}
type Artifact = { url?: unknown; format?: unknown }
export function arkArtifacts(value: unknown): { audio: string; subtitle: string | undefined } {
  const c = (value as { content?: { audios?: Artifact[]; subtitles?: Artifact[] } } | null)?.content
  if (!Array.isArray(c?.audios) || c.audios.length !== 1) throw new Error('方舟未返回单个音频产物')
  const sub = Array.isArray(c.subtitles) ? c.subtitles.find((x) => x?.format === 'srt') : undefined
  return {
    audio: arkOutputUrl(c.audios[0]?.url),
    subtitle: sub ? arkOutputUrl(sub.url) : undefined
  }
}
export async function readArkResult(
  url: string, limit: number, signal?: AbortSignal, allowEmpty = false,
  diagnostics?: GatewayDiagnosticsContext
): Promise<Buffer> {
  // Signed URLs and raw network errors may contain tokens. Only record the bounded byte count and static phase.
  const phase = allowEmpty ? 'subtitle-download' : 'audio-download'
  const start = performance.now()
  emitGatewayEvent('media.download_started', '开始下载方舟声音产物', diagnostics, { phase })
  try {
    const buffer = await downloadArkBytes(url, limit, signal, allowEmpty)
    emitGatewayEvent('media.download_completed', '方舟声音产物下载完成', diagnostics, {
      phase, status: 'success', durationMs: Math.round(performance.now() - start), byteSize: buffer.length
    })
    return buffer
  } catch (error) {
    emitGatewayEvent('media.download_failed', '方舟声音产物下载失败', diagnostics, {
      phase, status: 'failed', durationMs: Math.round(performance.now() - start)
    })
    throw error
  }
}
async function downloadArkBytes(url: string, limit: number, signal: AbortSignal | undefined, allowEmpty: boolean): Promise<Buffer> {
  const res = await fetch(arkOutputUrl(url), {
    redirect: 'error',
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(120_000)])
      : AbortSignal.timeout(120_000)
  })
  if (!res.ok || !res.body) throw new Error('方舟产物下载失败，HTTP ' + res.status)
  if (Number(res.headers.get('content-length')) > limit) throw new Error('方舟产物超出大小上限')
  const reader = res.body.getReader()
  const parts: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.length
      if (size > limit) {
        await reader.cancel()
        throw new Error('方舟产物超出大小上限')
      }
      parts.push(Buffer.from(chunk.value))
    }
  } finally {
    reader.releaseLock()
  }
  if (!size && !allowEmpty) throw new Error('方舟产物为空')
  return Buffer.concat(parts, size)
}
export function parseArkSubtitle(srt: string): SpeechSubtitle | undefined {
  if (!srt.trim()) return undefined
  const ms = (s: string): number => {
    const [h, m, t, f] = s.split(/[:,.]/).map(Number)
    return ((h * 60 + m) * 60 + t) * 1000 + f
  }
  const sentences: SpeechSubtitle['sentences'] = []
  for (const block of srt
    .trim()
    .replace(/^\uFEFF/, '')
    .replace(/\r/g, '')
    .split(/\n\s*\n/)) {
    const m =
      /^(?:\d+\n)?(\d+:\d{2}:\d{2}[,.]\d{3})\s+-->\s+(\d+:\d{2}:\d{2}[,.]\d{3})[^\n]*\n([\s\S]+)$/.exec(
        block.trim()
      )
    if (!m || ms(m[2]) < ms(m[1])) throw new Error('方舟返回了无效的 SRT 字幕')
    sentences.push({ start_time: ms(m[1]), end_time: ms(m[2]), text: m[3].trim() })
  }
  return sentences.length ? { text: sentences.map((x) => x.text).join(''), sentences } : undefined
}
