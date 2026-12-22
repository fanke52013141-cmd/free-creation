import { z } from 'zod'
import { hasTimelineOverlap, readTimelineDocument, TIMELINE_LIMITS } from './timeline'
import type { TimelineMediaCatalog } from './timeline-document'

const time = z
  .number()
  .int()
  .min(0)
  .max(30 * 24 * 60 * 60 * 1000)
const key = z.string().trim().min(1).max(120)
const base = { markerId: z.string().regex(/^[A-Za-z0-9_-]{1,48}$/), trackId: key, clipId: key }
export const TimelineEditPlanSchema = z
  .object({
    version: z.literal(1),
    markers: z
      .array(
        z.discriminatedUnion('action', [
          z
            .object({
              ...base,
              action: z.literal('replace'),
              startMs: time,
              endMs: time,
              mediaId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
              sourceInMs: time,
              audio: z.enum(['replacement', 'mute'])
            })
            .strict(),
          z.object({ ...base, action: z.literal('place'), startMs: time }).strict()
        ])
      )
      .min(1)
      .max(32)
  })
  .strict()
type Plan = z.infer<typeof TimelineEditPlanSchema>
type Edit = Plan['markers'][number]
const invalid = (reason: string): never => {
  throw new Error(reason)
}

/** Source durations come from the target project's media probe, never from the Agent.
 * Work on a fresh parsed document: unknown fields and unaffected clips stay intact.
 * A placement is resolved against the final layout, so two consecutive clips can swap atomically. */
export function compileTimelineEditPlan(
  text: string,
  plan: Plan,
  media: TimelineMediaCatalog,
  durationOf: (id: string) => number | undefined
): string {
  const doc = JSON.parse(text || 'null') as Record<string, unknown> | null
  const parsed = readTimelineDocument(doc)
  if (!doc || !parsed.ok) throw new Error('请先保存有效的轨道片段，再按标记剪辑')
  const raw = doc.clips as Record<string, unknown>[]
  const known = new Map(parsed.data.clips.map((c) => [c.id, c]))
  const ids = new Set(known.keys()),
    markerIds = new Set<string>()
  const grouped = new Map<string, Edit[]>()
  for (const edit of plan.markers) {
    if (markerIds.has(edit.markerId)) invalid('标记 ID 重复')
    markerIds.add(edit.markerId)
    const clip = known.get(edit.clipId)
    if (!clip || clip.trackId !== edit.trackId) throw new Error('标记不在指定轨道和片段上')
    if (parsed.data.tracks.find((t) => t.id === edit.trackId)?.locked) invalid('目标轨道已锁定')
    const group = grouped.get(clip.id) ?? []
    group.push(edit)
    grouped.set(clip.id, group)
  }
  const genId = (markerId: string, suffix: string): string => {
    const id = 'edit-' + markerId + '-' + suffix
    if (ids.has(id)) invalid('标记产物 ID 已存在，请重新读取轨道')
    ids.add(id)
    return id
  }
  doc.clips = raw.flatMap((item) => {
    const id = String(item.id).trim()
    const edits = grouped.get(id)
    if (!edits) return [item]
    const clip = known.get(id)!
    if (edits.length === 1 && edits[0].action === 'place') {
      const startMs = edits[0].startMs,
        delta = startMs - clip.startMs
      return [
        {
          ...item,
          startMs,
          ...(clip.words
            ? {
                words: clip.words.map((w) => ({
                  ...w,
                  start_time: w.start_time + delta,
                  end_time: w.end_time + delta
                }))
              }
            : {})
        }
      ]
    }
    const replacements = edits
      .filter((e) => e.action === 'replace')
      .sort((a, b) => a.startMs - b.startMs)
    if (replacements.length !== edits.length || clip.kind === 'subtitle')
      invalid('同一片段不能混用排布和替换；字幕不作媒体替换')
    const pieces: Record<string, unknown>[] = []
    const targetEnd = clip.startMs + clip.durationMs
    let cursor = clip.startMs
    const originalPiece = (from: number, to: number, partId: string): void => {
      if (to - from < TIMELINE_LIMITS.minClipMs)
        invalid('标记边界留下不足 100ms 的残片，不自动移动边界')
      pieces.push({
        ...item,
        id: partId,
        startMs: from,
        durationMs: to - from,
        inMs: clip.kind === 'image' ? 0 : clip.inMs + from - clip.startMs
      })
    }
    for (const e of replacements) {
      if (
        e.startMs < cursor ||
        e.endMs > targetEnd ||
        e.endMs - e.startMs < TIMELINE_LIMITS.minClipMs
      )
        invalid('标记重叠、越界或不足 100ms')
      const asset = media.get(e.mediaId)
      if (!asset || asset.kind !== clip.kind)
        throw new Error('替换素材不存在、非本项目或类型与片段不一致')
      const len = e.endMs - e.startMs
      const sourceDurationMs = asset.kind === 'image' ? 0 : durationOf(asset.id)
      if (
        asset.kind === 'image'
          ? e.sourceInMs !== 0
          : sourceDurationMs === undefined ||
            !Number.isSafeInteger(sourceDurationMs) ||
            e.sourceInMs + len > sourceDurationMs
      )
        invalid('替换素材时长未探测或过短；不会变速、补帧或移动后续镜头')
      if (e.startMs > cursor)
        originalPiece(cursor, e.startMs, pieces.length ? genId(e.markerId, 'before') : id)
      pieces.push({
        id: pieces.length ? genId(e.markerId, 'replace') : id,
        trackId: clip.trackId,
        kind: asset.kind,
        mediaId: asset.id,
        mediaPath: asset.path,
        name: asset.name ?? '替换片段',
        startMs: e.startMs,
        durationMs: len,
        inMs: e.sourceInMs,
        sourceDurationMs,
        volume: e.audio === 'mute' ? 0 : clip.volume
      })
      cursor = e.endMs
    }
    if (cursor < targetEnd)
      originalPiece(
        cursor,
        targetEnd,
        genId(replacements[replacements.length - 1].markerId, 'after')
      )
    return pieces
  })
  const next = readTimelineDocument(doc)
  if (!next.ok) throw new Error(next.reason)
  if (hasTimelineOverlap(next.data)) invalid('目标轨道发生重叠，不自动顺延')
  return JSON.stringify(doc)
}
