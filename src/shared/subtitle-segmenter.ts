// ASR 语音识别结果 → 标准 voice.subtitle@1 字幕时间轴（纯函数断句与规整）。
//
// 借鉴 VideoCaptioner 与 @remotion/captions 的断句策略：
// 1. 优先按句末标点（。！？!?）与明显停顿（> maxGapMs）断句；
// 2. 超过单句最大视觉长度或时长时，优先在逗号/顿号/空格处切分，绝不劈断英文单词；
// 3. 保留毫秒级 words[] 字词时间戳，供轨道线精准分割与后续对齐使用；
// 4. Fail-closed：缺少有效时间戳时返回失败，绝不伪造时间轴。

export interface VoiceSubtitleWord {
  text: string
  start_time: number
  end_time: number
}

export interface VoiceSubtitleSentence {
  text: string
  start_time: number
  end_time: number
  words?: VoiceSubtitleWord[]
}

export interface VoiceSubtitlePayload {
  text: string
  sentences: VoiceSubtitleSentence[]
}

export interface SubtitleSegmentOptions {
  /** 单句最大中文等效字数（英文字符按 0.5 计，默认 18）。 */
  maxCharsPerLine?: number
  /** 单句最长持续毫秒数（默认 4500ms）。 */
  maxDurationMs?: number
  /** 视为自然停顿换句的词间静音间隔（默认 450ms）。 */
  maxGapMs?: number
}

export const DEFAULT_SUBTITLE_SEGMENT_OPTIONS: Required<SubtitleSegmentOptions> = {
  maxCharsPerLine: 18,
  maxDurationMs: 4500,
  maxGapMs: 450
}

const STRONG_PUNCT = /[。！？!?.]+$/
const WEAK_PUNCT = /[，、；：,;]+$/
const STRIP_TRAILING_PUNCT = /[，。、；：,]+$/

/** 中文/全角按 1 计，ASCII 按 0.5 计，估算视觉等效长度。 */
function visualLength(text: string): number {
  let sum = 0
  for (const ch of text) {
    sum += ch.charCodeAt(0) > 127 ? 1 : 0.5
  }
  return sum
}

function joinWordsText(words: readonly VoiceSubtitleWord[]): string {
  let out = ''
  for (const word of words) {
    const piece = word.text
    if (!piece) continue
    // 两个英文/数字词之间自动补空格
    if (
      out.length > 0 &&
      /[A-Za-z0-9]$/.test(out) &&
      /^[A-Za-z0-9]/.test(piece)
    ) {
      out += ' '
    }
    out += piece
  }
  return out.replace(/\s+/g, ' ').trim()
}

function buildSentence(words: VoiceSubtitleWord[]): VoiceSubtitleSentence | null {
  const valid = words.filter((w) => w.text.trim().length > 0)
  if (valid.length === 0) return null
  const text = joinWordsText(valid).replace(STRIP_TRAILING_PUNCT, '').trim()
  if (!text) return null
  const start_time = Math.max(0, Math.round(valid[0].start_time))
  const rawEnd = Math.round(valid[valid.length - 1].end_time)
  const end_time = Math.max(start_time + 100, rawEnd)
  return {
    text,
    start_time,
    end_time,
    words: valid.map((w) => ({
      text: w.text,
      start_time: Math.max(0, Math.round(w.start_time)),
      end_time: Math.max(Math.round(w.start_time) + 20, Math.round(w.end_time))
    }))
  }
}

/**
 * 将带毫秒时间戳的词/字序列切分为适合短视频阅读的字幕句子。
 */
export function segmentWordsToSubtitle(
  words: readonly VoiceSubtitleWord[],
  options: SubtitleSegmentOptions = {}
): VoiceSubtitlePayload {
  const maxChars = Math.max(6, Math.min(60, options.maxCharsPerLine ?? DEFAULT_SUBTITLE_SEGMENT_OPTIONS.maxCharsPerLine))
  const maxDurationMs = Math.max(1000, Math.min(15000, options.maxDurationMs ?? DEFAULT_SUBTITLE_SEGMENT_OPTIONS.maxDurationMs))
  const maxGapMs = Math.max(150, Math.min(3000, options.maxGapMs ?? DEFAULT_SUBTITLE_SEGMENT_OPTIONS.maxGapMs))

  const cleanWords = words
    .filter(
      (w) =>
        typeof w.text === 'string' &&
        w.text.trim().length > 0 &&
        Number.isFinite(w.start_time) &&
        Number.isFinite(w.end_time)
    )
    .map((w) => ({
      text: w.text.trim(),
      start_time: Math.max(0, Math.round(w.start_time)),
      end_time: Math.max(Math.round(w.start_time) + 20, Math.round(w.end_time))
    }))

  const sentences: VoiceSubtitleSentence[] = []
  let bucket: VoiceSubtitleWord[] = []

  const flush = (): void => {
    const built = buildSentence(bucket)
    if (built) sentences.push(built)
    bucket = []
  }

  for (let i = 0; i < cleanWords.length; i += 1) {
    const word = cleanWords[i]
    if (bucket.length > 0) {
      const prev = bucket[bucket.length - 1]
      const gap = word.start_time - prev.end_time
      const currentText = joinWordsText(bucket)
      const currentLen = visualLength(currentText)
      const currentDur = prev.end_time - bucket[0].start_time

      if (
        gap >= maxGapMs ||
        currentDur >= maxDurationMs ||
        currentLen + visualLength(word.text) > maxChars
      ) {
        flush()
      }
    }

    bucket.push(word)
    const text = joinWordsText(bucket)
    const len = visualLength(text)
    if (STRONG_PUNCT.test(word.text)) {
      flush()
    } else if (WEAK_PUNCT.test(word.text) && len >= maxChars * 0.55) {
      flush()
    }
  }
  flush()

  return {
    text: sentences.map((s) => s.text).join('\n'),
    sentences
  }
}

/**
 * 将 sherpa-onnx（SenseVoice / Paraformer）返回的 tokens[] + timestamps[]（秒）
 * 转换为毫秒级 VoiceSubtitleWord[]。
 * SenseVoice / BPE 词元可能带前导空格或 ▁，需要按词合并英文子词。
 */
export function sherpaTokensToWords(
  tokens: readonly string[],
  timestampsSec: readonly number[],
  chunkOffsetMs = 0,
  chunkDurationMs = 0
): VoiceSubtitleWord[] {
  const count = Math.min(tokens.length, timestampsSec.length)
  const raw: VoiceSubtitleWord[] = []
  for (let i = 0; i < count; i += 1) {
    const rawToken = tokens[i] ?? ''
    const startSec = timestampsSec[i]
    if (!Number.isFinite(startSec)) continue
    // 过滤 SenseVoice 富文本控制标签（如 <|zh|>、<|NEUTRAL|>、<|Speech|>）
    if (/^<\|[^|]+\|>$/.test(rawToken.trim())) continue
    const nextSec = i + 1 < count && Number.isFinite(timestampsSec[i + 1]) ? timestampsSec[i + 1] : null
    const startMs = Math.max(0, Math.round(chunkOffsetMs + startSec * 1000))
    const fallbackEndMs =
      chunkDurationMs > 0
        ? Math.min(chunkOffsetMs + chunkDurationMs, startMs + 320)
        : startMs + 280
    const endMs =
      nextSec !== null
        ? Math.max(startMs + 40, Math.min(startMs + 600, Math.round(chunkOffsetMs + nextSec * 1000)))
        : Math.max(startMs + 40, fallbackEndMs)

    const isContinuationSubword =
      raw.length > 0 &&
      /^[A-Za-z0-9'’]+$/.test(rawToken) &&
      !rawToken.startsWith(' ') &&
      !rawToken.startsWith('▁') &&
      /[A-Za-z0-9]$/.test(raw[raw.length - 1].text)

    const clean = rawToken.replace(/^▁+/, '').trim()
    if (!clean) continue
    if (isContinuationSubword) {
      raw[raw.length - 1] = {
        text: raw[raw.length - 1].text + clean,
        start_time: raw[raw.length - 1].start_time,
        end_time: Math.max(raw[raw.length - 1].end_time, endMs)
      }
    } else {
      raw.push({ text: clean, start_time: startMs, end_time: endMs })
    }
  }
  return raw
}

export interface VolcUtteranceLike {
  text?: unknown
  start_time?: unknown
  end_time?: unknown
  words?: unknown
}

/**
 * 将火山引擎豆包录音文件识别极速版（flash）的 utterances 归一化为 voice.subtitle@1。
 * 若单条 utterance 过长且带 words[]，自动按 maxCharsPerLine 重新精细断句。
 */
export function normalizeVolcUtterancesToSubtitle(
  utterances: readonly VolcUtteranceLike[],
  options: SubtitleSegmentOptions = {},
  chunkOffsetMs = 0
): VoiceSubtitlePayload {
  const maxChars = options.maxCharsPerLine ?? DEFAULT_SUBTITLE_SEGMENT_OPTIONS.maxCharsPerLine
  const maxDurationMs = options.maxDurationMs ?? DEFAULT_SUBTITLE_SEGMENT_OPTIONS.maxDurationMs
  const sentences: VoiceSubtitleSentence[] = []

  for (const utt of utterances) {
    if (!utt || typeof utt !== 'object') continue
    const text = typeof utt.text === 'string' ? utt.text.trim() : ''
    const startRaw = typeof utt.start_time === 'number' && Number.isFinite(utt.start_time) ? utt.start_time : null
    const endRaw = typeof utt.end_time === 'number' && Number.isFinite(utt.end_time) ? utt.end_time : null
    if (!text || startRaw === null || endRaw === null) continue

    const start_time = Math.max(0, Math.round(chunkOffsetMs + startRaw))
    const end_time = Math.max(start_time + 100, Math.round(chunkOffsetMs + endRaw))

    const rawWords = Array.isArray(utt.words) ? utt.words : []
    const words: VoiceSubtitleWord[] = []
    for (const w of rawWords) {
      if (!w || typeof w !== 'object') continue
      const item = w as Record<string, unknown>
      if (
        typeof item.text === 'string' &&
        item.text.trim() &&
        typeof item.start_time === 'number' &&
        Number.isFinite(item.start_time) &&
        typeof item.end_time === 'number' &&
        Number.isFinite(item.end_time)
      ) {
        const ws = Math.max(0, Math.round(chunkOffsetMs + item.start_time))
        const we = Math.max(ws + 20, Math.round(chunkOffsetMs + item.end_time))
        words.push({ text: item.text.trim(), start_time: ws, end_time: we })
      }
    }

    if (words.length > 0 && (visualLength(text) > maxChars || end_time - start_time > maxDurationMs)) {
      const sub = segmentWordsToSubtitle(words, options)
      sentences.push(...sub.sentences)
    } else {
      sentences.push({
        text: text.replace(STRIP_TRAILING_PUNCT, '').trim() || text,
        start_time,
        end_time,
        ...(words.length > 0 ? { words } : {})
      })
    }
  }

  return {
    text: sentences.map((s) => s.text).join('\n'),
    sentences
  }
}

/** 合并多个分段识别出的 VoiceSubtitlePayload（按时间升序排列）。 */
export function mergeSubtitlePayloads(
  payloads: readonly VoiceSubtitlePayload[]
): VoiceSubtitlePayload {
  const sentences = payloads
    .flatMap((p) => p.sentences)
    .sort((a, b) => a.start_time - b.start_time || a.end_time - b.end_time)
  return {
    text: sentences.map((s) => s.text).join('\n'),
    sentences
  }
}
