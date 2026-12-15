// 对外文档边界和编辑原子性；不以 normalizeTimeline 的宽松清洗代替保存重开验收。
import { describe, expect, it } from 'vitest'
import { remapMediaReferences } from '@shared/media-reference-remap'
import { validateNodeSchema } from '@shared/node-schemas'
import {
  addClip,
  addReferences,
  addSubtitleClip,
  addSubtitleClipsFromSchema,
  createEmptyTimeline,
  hasTimelineOverlap,
  moveClip,
  parseTimeline,
  removeClip,
  removeTrack,
  serializeTimeline,
  splitClip,
  splitClipKeep,
  timelineDurationMs,
  TIMELINE_LIMITS,
  trimClip,
  updateSubtitleClipText,
  updateTrack,
  visibleTimelineDurationMs,
  type TimelineClip,
  type TimelineData,
  type TimelineEditResult
} from '@shared/timeline'
import { prepareTimelineWrite, timelineMediaIds } from '@shared/timeline-document'

function image(trackId: string, index = 0): TimelineClip {
  return {
    trackId,
    id: 'c' + index,
    kind: 'image',
    mediaId: 'img' + index,
    mediaPath: 'projects/p/media/' + index + '.png',
    name: '图' + index,
    startMs: index * 1000,
    durationMs: 1000,
    inMs: 0,
    sourceDurationMs: 0,
    volume: 1
  }
}

function base(count = 0): TimelineData {
  const data = createEmptyTimeline()
  data.clips = Array.from({ length: count }, (_, i) => image(data.tracks[0].id, i))
  return data
}

function edited(result: TimelineEditResult): TimelineData {
  if (!result.ok) throw new Error(result.reason)
  return result.data
}

function reopen(data: TimelineData): TimelineData {
  const result = parseTimeline(serializeTimeline(data))
  if (!result.ok) throw new Error(result.reason)
  return result.data
}

function caption(text = '你好， 世界！'): TimelineData {
  const data = base()
  return edited(
    addSubtitleClip(data, {
      trackId: data.tracks[0].id,
      text,
      startMs: 1000,
      durationMs: 1000,
      words: [
        { text: '你好', start_time: 1000, end_time: 1300 },
        { text: '世界', start_time: 1400, end_time: 2000 }
      ]
    })
  )
}

describe('轨道线编辑、持久化与兼容边界', () => {
  it('满 1500 片段时双侧分割不吞掉最后一段，单侧保留仍可用', () => {
    const data = base(TIMELINE_LIMITS.maxClips)
    expect(splitClip(data, 'c0', 500)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('1500')
    })
    const after = reopen(edited(splitClipKeep(data, 'c0', 500, 'right')))
    expect(after.clips.map((c) => c.id)).toEqual(data.clips.map((c) => c.id))
    expect(after.clips[0]).toMatchObject({ startMs: 500, durationMs: 500, inMs: 0 })
    expect(timelineDurationMs(after)).toBe(1500000)
    const over = { ...data, clips: [...data.clips, image(data.tracks[0].id, data.clips.length)] }
    expect(() => serializeTimeline(over)).toThrow(/上限/)
    expect(parseTimeline(JSON.stringify(over)).ok).toBe(false)
  })

  it('引用池超限整批不变；同 ID 精确去重，路径冲突不静默成功', () => {
    const data = base()
    const [a, b] = data.tracks
    data.references = Array.from({ length: TIMELINE_LIMITS.maxReferences - 1 }, (_, i) => ({
      ...image(a.id, i),
      kind: 'image' as const
    }))
    const last = { ...image(a.id, 199), kind: 'image' as const }
    const extra = { ...image(b.id, 200), kind: 'image' as const }
    expect(addReferences(data, [last, extra]).ok).toBe(false)
    expect(data.references).toHaveLength(199)
    const full = edited(addReferences(data, [last]))
    expect(edited(addReferences(full, [{ ...last, mediaId: ' img199 ' }]))).toBe(full)
    expect(addReferences(full, [{ ...last, mediaPath: 'other' }]).ok).toBe(false)
    expect(addReferences(full, [extra]).ok).toBe(false)
    expect(reopen(full).references).toHaveLength(200)
  })

  it.each(['image', 'audio', 'video', 'subtitle'] as const)(
    '同轨 %s 不能从两边裁入邻段，贴边与跨轨合法',
    (kind) => {
      const data = base(2)
      const [a, b] = data.tracks
      for (const clip of data.clips) {
        clip.kind = kind
        if (kind === 'audio' || kind === 'video')
          Object.assign(clip, { inMs: 500, sourceDurationMs: 3000 })
        if (kind === 'subtitle') Object.assign(clip, { text: '字幕', mediaPath: '', mediaId: '' })
      }
      expect(trimClip(data, 'c0', 'end', 1001).ok).toBe(false)
      expect(trimClip(data, 'c1', 'start', 999).ok).toBe(false)
      expect(addSubtitleClip(data, { trackId: a.id, startMs: 1, text: '冲突' }).ok).toBe(false)
      expect(hasTimelineOverlap(edited(trimClip(data, 'c1', 'start', 1000)))).toBe(false)
      expect(hasTimelineOverlap(edited(moveClip(data, 'c1', { trackId: b.id, startMs: 0 })))).toBe(
        false
      )
      expect(hasTimelineOverlap(reopen(data))).toBe(false)
    }
  )

  it('源内起点和源尾统一约束；剩余不足 100 ms 不补出假片段', () => {
    const data = base()
    const clip = {
      ...image(data.tracks[0].id),
      kind: 'video' as const,
      inMs: 900,
      sourceDurationMs: 1000
    }
    expect(edited(addClip(data, clip)).clips[0]).toMatchObject({ durationMs: 100, inMs: 900 })
    expect(addClip(data, { ...clip, inMs: 901 }).ok).toBe(false)
    expect(addClip(data, { ...clip, inMs: 1001 }).ok).toBe(false)
    const historical = { ...data, clips: [clip] }
    expect(reopen(historical).clips[0].durationMs).toBe(100)
    expect(parseTimeline(JSON.stringify({ ...data, clips: [{ ...clip, inMs: 901 }] })).ok).toBe(
      false
    )
    const owned = new Map([
      [clip.mediaId, { id: clip.mediaId, path: clip.mediaPath, kind: clip.kind }]
    ])
    const write = prepareTimelineWrite(JSON.stringify({ ...historical, extension: 42 }), owned)
    if (!write.ok) throw new Error(write.reason)
    expect(JSON.parse(write.text)).toMatchObject({ clips: [{ durationMs: 100 }], extension: 42 })
  })

  it('版本、结构、孤儿、重复、非法时间不能被当成空白或悄悄覆盖；兼容老轨道及空路径', () => {
    const d = base(1)
    const c = d.clips[0]
    for (const input of [
      { ...d, schemaVersion: 2 },
      { clips: [c] },
      { ...d, tracks: [] },
      { ...d, clips: [c, c] },
      { ...d, clips: [{ ...c, trackId: 'gone' }] },
      { ...d, clips: [{ ...c, startMs: -1 }] },
      { ...d, clips: [{ ...c, durationMs: 0 }] },
      { ...d, clips: [{ ...c, mediaId: '' }] },
      { ...d, references: [{}] }
    ]) {
      expect(parseTimeline(JSON.stringify(input)).ok).toBe(false)
    }
    expect(parseTimeline('')).toMatchObject({ ok: true, empty: true })
    const old = { tracks: [{ ...d.tracks[0], kind: 'video' }], clips: [{ ...c, mediaPath: '' }] }
    expect(parseTimeline(JSON.stringify(old))).toMatchObject({
      ok: true,
      data: { clips: [{ mediaId: c.mediaId }] }
    })
  })

  it('老项目的同轨重叠可保留及移出，不能作为新写入继续传播', () => {
    const d = base(2)
    d.clips[1].startMs = 500
    const old = reopen(d)
    expect(hasTimelineOverlap(old)).toBe(true)
    expect(old.clips).toHaveLength(2)
    const assets = new Map(
      old.clips.map((c) => [
        c.mediaId,
        { id: c.mediaId, path: c.mediaPath, kind: 'image' as const }
      ])
    )
    expect(prepareTimelineWrite(serializeTimeline(old), assets)).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT'
    })
    expect(hasTimelineOverlap(edited(moveClip(old, 'c1', { startMs: 1000 })))).toBe(false)
  })

  it('源轨、目标轨均尊重锁定；外部写入不得一边解锁一边改片段', () => {
    const d = caption()
    const [a, b] = d.tracks
    const id = d.clips[0].id
    const source = edited(updateTrack(d, a.id, { locked: true }))
    const target = edited(updateTrack(d, b.id, { locked: true }))
    expect(moveClip(source, id, { trackId: b.id, startMs: 0 }).ok).toBe(false)
    expect(moveClip(target, id, { trackId: b.id, startMs: 0 }).ok).toBe(false)
    expect(removeClip(source, id).ok).toBe(false)
    expect(removeTrack(source, a.id).ok).toBe(false)
    expect(updateSubtitleClipText(source, id, '改字').ok).toBe(false)
    expect(prepareTimelineWrite('', new Map(), serializeTimeline(source)).ok).toBe(false)
    expect(
      prepareTimelineWrite(serializeTimeline(d), new Map(), serializeTimeline(source)).ok
    ).toBe(true)
  })

  it('隐藏轨不延长成片；可见的静音轨与字幕尾都计入时长', () => {
    const d = caption()
    d.tracks[0].muted = true
    d.tracks[1].visible = false
    d.clips.push(image(d.tracks[1].id, 10))
    expect(visibleTimelineDurationMs(d)).toBe(2000)
    expect(timelineDurationMs(d)).toBe(11000)
    d.tracks[0].visible = false
    expect(visibleTimelineDurationMs(d)).toBe(0)
  })
})

describe('字幕编辑保持用户正文及绝对词时间', () => {
  it('批量替换婉拒合法的空识别、部分坏行、相互重叠、超限和锁定，原轨不变', () => {
    const d = caption()
    const trackId = d.tracks[0].id
    const empty = { text: '未断句文本', sentences: [] }
    expect(validateNodeSchema({ id: 'voice.subtitle', version: 1 }, empty).ok).toBe(true)
    const row = { text: '甲', start_time: 0, end_time: 600 }
    for (const sentences of [
      [],
      [row, row],
      [row, { ...row, text: ' ' }],
      [row, { ...row, end_time: 0 }],
      Array(TIMELINE_LIMITS.maxClips + 1).fill(row)
    ]) {
      const result = addSubtitleClipsFromSchema(
        d,
        { text: '原文', sentences },
        { trackId, replaceTrack: true }
      )
      expect(result.data).toBe(d)
      expect(result.addedCount).toBe(0)
      expect(result.reason).toBeTruthy()
    }
    const locked = edited(updateTrack(d, trackId, { locked: true }))
    const result = addSubtitleClipsFromSchema(
      locked,
      { text: '甲', sentences: [row] },
      { trackId, replaceTrack: true }
    )
    expect(result.data).toBe(locked)
    expect(result.reason).toContain('锁定')
    expect(d.clips[0].text).toBe('你好， 世界！')
  })

  it('批量添加遇同轨非字幕不能替换掉旧字幕；有效字幕与词按 offset 一次性平移', () => {
    const d = caption()
    const trackId = d.tracks[0].id
    d.clips.push(image(trackId))
    const word = { text: '甲', start_time: 0, end_time: 800 }
    const payload = { text: '甲', sentences: [{ ...word, words: [word] }] }
    expect(addSubtitleClipsFromSchema(d, payload, { trackId, replaceTrack: true }).data).toBe(d)
    const after = addSubtitleClipsFromSchema(d, payload, {
      trackId,
      offsetMs: 1000,
      replaceTrack: true
    })
    expect(after.addedCount).toBe(1)
    expect(reopen(after.data).clips).toMatchObject([
      { kind: 'image' },
      { text: '甲', startMs: 1000, words: [{ start_time: 1000, end_time: 1800 }] }
    ])
    expect(word.start_time).toBe(0)
  })

  it('移动后精准切分，标点和空格无损；保留单侧与双侧采用同一切点', () => {
    const d = caption()
    const id = d.clips[0].id
    const moved = reopen(edited(moveClip(d, id, { startMs: 5000, trackId: d.tracks[1].id })))
    expect(moved.clips[0].words?.map((w) => w.start_time)).toEqual([5000, 5400])
    expect(d.clips[0].words?.[0].start_time).toBe(1000)
    const after = reopen(edited(splitClip(moved, id, 5350)))
    expect(after.clips.map((c) => c.text)).toEqual(['你好， ', '世界！'])
    expect(after.clips.map((c) => c.words?.length)).toEqual([1, 1])
    for (const [index, side] of (['left', 'right'] as const).entries()) {
      const keep = reopen(edited(splitClipKeep(moved, id, 5350, side)))
      expect(keep.clips).toEqual([{ ...after.clips[index], id }])
    }
  })

  it('裁剪夹取词时间；整词移除或手工改文后弃用旧词，不用旧识别覆盖新文', () => {
    const d = caption()
    const id = d.clips[0].id
    expect(edited(trimClip(d, id, 'start', 1200)).clips[0].words?.[0].start_time).toBe(1200)
    const short = edited(trimClip(d, id, 'end', 1250))
    expect(short.clips[0].words).toBeUndefined()
    expect(short.clips[0].text).toBe(d.clips[0].text)
    const changed = reopen(edited(updateSubtitleClipText(d, id, '新文字😄')))
    expect(changed.clips[0].words).toBeUndefined()
    expect(
      edited(splitClip(changed, id, 1500))
        .clips.map((c) => c.text)
        .join('')
    ).toBe('新文字😄')
  })

  it.each(['😄', '👨‍👩‍👧‍👦', '🇨🇳', 'e\u0301'])('分割与显示名称不切开字素 %s', (symbol) => {
    const d = caption('你' + symbol + '好')
    const after = reopen(edited(splitClip(d, d.clips[0].id, 1500)))
    expect(after.clips.map((c) => c.text)).toEqual(['你' + symbol, '好'])
    const text = '甲'.repeat(23) + symbol
    expect(caption(text).clips[0].name).toBe(text)
    const one = caption(symbol)
    expect(splitClip(one, one.clips[0].id, 1500).ok).toBe(false)
  })

  it('项目重映射只动片段和引用池，不改恰好同名的字幕、词表、轨道名及片段 ID', () => {
    const d = caption('img0')
    const clip = image(d.tracks[1].id)
    d.clips.push(clip)
    d.clips[0].words = [{ text: 'img0', start_time: 1000, end_time: 1300 }]
    d.tracks[0].name = clip.mediaPath
    d.references = [{ ...clip, kind: 'image' }]
    const copied = remapMediaReferences(
      { props: { text: serializeTimeline(d) } },
      {
        ids: new Map([['img0', 'new-image']]),
        paths: new Map([[clip.mediaPath, 'new-path']])
      }
    )
    const result = parseTimeline(copied.props.text)
    if (!result.ok) throw new Error(result.reason)
    expect(result.data.tracks[0].name).toBe(clip.mediaPath)
    expect(result.data.clips).toMatchObject([
      { id: clip.id, mediaId: 'new-image', mediaPath: 'new-path' },
      { text: 'img0', words: [{ text: 'img0' }] }
    ])
    expect(result.data.references).toMatchObject([{ mediaId: 'new-image', mediaPath: 'new-path' }])
    expect([...timelineMediaIds(copied.props.text)]).toEqual(['new-image'])
  })
})
