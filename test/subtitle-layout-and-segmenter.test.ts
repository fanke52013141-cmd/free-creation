// 字幕自动排版、时间片切分、ASR 断句与时间线字幕模型单测。
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SUBTITLE_STYLE,
  layoutSubtitleBlock,
  normalizeSubtitleStyle,
  sliceSubtitleIntervals,
  wrapSubtitleText
} from '../src/shared/subtitle-layout'
import {
  mergeSubtitlePayloads,
  normalizeVolcUtterancesToSubtitle,
  segmentWordsToSubtitle,
  sherpaTokensToWords
} from '../src/shared/subtitle-segmenter'
import { validateNodeSchema } from '../src/shared/node-schemas'
import {
  addSubtitleClip,
  addSubtitleClipsFromSchema,
  createEmptyTimeline,
  effectiveSubtitleStyle,
  normalizeTimeline,
  splitClip,
  updateSubtitleClipText,
  updateTimelineSubtitleStyle
} from '../src/shared/timeline'

/** 简化确定性宽度测量：中文 48px，ASCII 24px（模拟 48px 字号）。 */
const mockMeasure = (text: string): number => {
  let w = 0
  for (const ch of text) w += ch.charCodeAt(0) > 127 ? 48 : 24
  return w
}

describe('字幕自动断行排版（subtitle-layout）', () => {
  it('英文单词不被从中间劈开，且行首不出现禁则标点', () => {
    const lines = wrapSubtitleText('欢迎使用 CanvasStudio，这是一个自动排版测试。', 460, mockMeasure)
    expect(lines.length).toBeGreaterThanOrEqual(2)
    // 英文单词保持完整
    expect(lines.some((line) => line.includes('CanvasStudio'))).toBe(true)
    // 行首不能出现逗号/句号
    for (const line of lines) {
      expect(/^[，。！？、；：,.!?]/.test(line)).toBe(false)
    }
  })

  it('layoutSubtitleBlock 按画布高度等比缩放字号并落在画布安全区内', () => {
    const style = normalizeSubtitleStyle({ fontSize: 60, positionY: 0.9, bgEnabled: true })
    const layout1080 = layoutSubtitleBlock('测试字幕排版', style, 1920, 1080, (s) => mockMeasure(s))
    const layout720 = layoutSubtitleBlock('测试字幕排版', style, 1280, 720, (s) => mockMeasure(s))
    expect(layout1080).not.toBeNull()
    expect(layout720).not.toBeNull()
    expect(layout1080!.fontSizePx).toBeCloseTo(60, 1)
    expect(layout720!.fontSizePx).toBeCloseTo(40, 1)
    expect(layout1080!.box.y + layout1080!.box.height).toBeLessThanOrEqual(1080)
  })

  it('sliceSubtitleIntervals 把重叠与空档切成严格单调无重叠时间片', () => {
    const slices = sliceSubtitleIntervals(
      [
        { startMs: 1000, endMs: 3000, text: '第一句', style: DEFAULT_SUBTITLE_STYLE },
        { startMs: 2500, endMs: 4000, text: '第二句', style: DEFAULT_SUBTITLE_STYLE }
      ],
      5000
    )
    expect(slices.map((s) => [s.startMs, s.endMs, s.items.length])).toEqual([
      [0, 1000, 0],
      [1000, 2500, 1],
      [2500, 3000, 2],
      [3000, 4000, 1],
      [4000, 5000, 0]
    ])
  })
})

describe('ASR 断句与 voice.subtitle@1 规整（subtitle-segmenter）', () => {
  it('sherpaTokensToWords 过滤 SenseVoice 控制标签并合并英文子词', () => {
    const words = sherpaTokensToWords(
      ['<|zh|>', '<|NEUTRAL|>', '你', '好', '▁Can', 'vas', '。'],
      [0, 0, 0.1, 0.3, 0.6, 0.8, 1.0],
      1000,
      1500
    )
    expect(words.map((w) => w.text)).toEqual(['你', '好', 'Canvas', '。'])
    expect(words[0].start_time).toBe(1100)
  })

  it('segmentWordsToSubtitle 按停顿与句末标点切分并通过 voice.subtitle@1 校验', () => {
    const payload = segmentWordsToSubtitle(
      [
        { text: '今', start_time: 100, end_time: 220 },
        { text: '天', start_time: 220, end_time: 340 },
        { text: '天', start_time: 340, end_time: 460 },
        { text: '气', start_time: 460, end_time: 580 },
        { text: '真', start_time: 580, end_time: 700 },
        { text: '好', start_time: 700, end_time: 820 },
        { text: '。', start_time: 820, end_time: 900 },
        { text: '我', start_time: 1800, end_time: 1920 },
        { text: '们', start_time: 1920, end_time: 2040 },
        { text: '出', start_time: 2040, end_time: 2160 },
        { text: '发', start_time: 2160, end_time: 2280 }
      ],
      { maxCharsPerLine: 16, maxGapMs: 450 }
    )
    expect(payload.sentences).toHaveLength(2)
    expect(payload.sentences[0].text).toBe('今天天气真好')
    expect(payload.sentences[1].text).toBe('我们出发')
    expect(validateNodeSchema({ id: 'voice.subtitle', version: 1 }, payload).ok).toBe(true)
  })

  it('normalizeVolcUtterancesToSubtitle 对超长分句利用 words 自动再切分', () => {
    const words = '这是一段非常长而且需要被自动切分成两句展示在屏幕上的短视频口播文案'
      .split('')
      .map((ch, idx) => ({ text: ch, start_time: idx * 120, end_time: (idx + 1) * 120 }))
    const payload = normalizeVolcUtterancesToSubtitle(
      [
        {
          text: words.map((w) => w.text).join(''),
          start_time: 0,
          end_time: words.length * 120,
          words
        }
      ],
      { maxCharsPerLine: 14 }
    )
    expect(payload.sentences.length).toBeGreaterThanOrEqual(2)
    expect(validateNodeSchema({ id: 'voice.subtitle', version: 1 }, payload).ok).toBe(true)
  })

  it('mergeSubtitlePayloads 按时间升序合并多段识别结果', () => {
    const merged = mergeSubtitlePayloads([
      { text: '后段', sentences: [{ text: '后段', start_time: 5000, end_time: 6000 }] },
      { text: '前段', sentences: [{ text: '前段', start_time: 1000, end_time: 2000 }] }
    ])
    expect(merged.sentences.map((s) => s.text)).toEqual(['前段', '后段'])
  })
})

describe('时间线字幕片段模型（timeline.ts）', () => {
  it('支持添加、修改、分割字幕片段与全局字幕样式持久化', () => {
    let data = createEmptyTimeline()
    const trackId = data.tracks[2].id
    const added = addSubtitleClip(data, {
      trackId,
      text: '第一行第二行',
      startMs: 500,
      durationMs: 2000
    })
    expect(added.ok).toBe(true)
    if (!added.ok || !added.clipId) return
    data = added.data

    const edited = updateSubtitleClipText(data, added.clipId, '你好世界')
    expect(edited.ok).toBe(true)
    if (!edited.ok) return
    data = edited.data

    const split = splitClip(data, added.clipId, 1500)
    expect(split.ok).toBe(true)
    if (!split.ok) return
    data = split.data
    expect(data.clips.filter((c) => c.kind === 'subtitle')).toHaveLength(2)

    data = updateTimelineSubtitleStyle(data, { fontSize: 64, bgEnabled: true })
    const reparsed = normalizeTimeline(JSON.parse(JSON.stringify(data)))
    expect(effectiveSubtitleStyle(reparsed).fontSize).toBe(64)
    expect(effectiveSubtitleStyle(reparsed).bgEnabled).toBe(true)
    expect(reparsed.clips.filter((c) => c.kind === 'subtitle')).toHaveLength(2)
  })

  it('addSubtitleClipsFromSchema 将 voice.subtitle@1 批量铺轨并支持替换旧字幕', () => {
    const data = createEmptyTimeline()
    const first = addSubtitleClipsFromSchema(data, {
      text: '一\n二',
      sentences: [
        { text: '一', start_time: 0, end_time: 1000 },
        { text: '二', start_time: 1200, end_time: 2200 }
      ]
    })
    expect(first.addedCount).toBe(2)
    const replaced = addSubtitleClipsFromSchema(
      first.data,
      { text: '三', sentences: [{ text: '三', start_time: 300, end_time: 1300 }] },
      { trackId: first.trackId, replaceTrack: true }
    )
    expect(replaced.data.clips.filter((c) => c.kind === 'subtitle')).toHaveLength(1)
    expect(replaced.data.clips.find((c) => c.kind === 'subtitle')?.text).toBe('三')
  })
})
