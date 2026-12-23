// 轨道线的媒体引用声明。仅检查 clips/references，禁止把自由正文（包括形似 JSON 的字幕）当引用。
import { clipsOfTrack, hasTimelineOverlap, parseTimeline, readTimelineDocument } from './timeline'
import type { MediaAsset } from './types'

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

/** 项目包及复制流程识别轨道文档，避免将合法的字幕 JSON 误认成新的媒体引用。 */
export function isTimelineMediaDocument(
  value: unknown
): value is Record<string, unknown> & { clips: unknown[] } {
  return object(value) && Array.isArray(value.tracks) && Array.isArray(value.clips) &&
    (value.schemaVersion === 1 || value.clips.some((item) => object(item) && 'trackId' in item))
}

export function timelineMediaRows(document: Record<string, unknown>): Record<string, unknown>[] {
  const clips = Array.isArray(document.clips) ? document.clips.filter(object) : []
  const refs = Array.isArray(document.references) ? document.references.filter(object) : []
  return [...clips.filter((c) => c.kind !== 'subtitle'), ...refs]
}

/** 删除和恢复的影响提示不能因为另一条坏记录而把已有引用统计为 0。 */
export function timelineMediaIds(text: unknown): Set<string> {
  const ids = new Set<string>()
  if (typeof text !== 'string' || !text.trim()) return ids
  try {
    const doc: unknown = JSON.parse(text)
    if (object(doc))
      for (const row of timelineMediaRows(doc)) {
        if (typeof row.mediaId === 'string' && row.mediaId.trim()) ids.add(row.mediaId.trim())
      }
  } catch {
    // 无法确定结构时不猜测；编辑和执行走严格校验，原文不被覆盖。
  }
  return ids
}

export function savedNodeMediaIds(node: unknown): Set<string> {
  if (!object(node) || !object(node.content)) return new Set()
  const content = node.content
  if (node.type === 'timeline' && content.kind === 'text') return timelineMediaIds(content.text)
  return new Set(
    content.kind === 'media' && typeof content.mediaId === 'string' && content.mediaId
      ? [content.mediaId]
      : []
  )
}

type TimelineMedia = Pick<MediaAsset, 'id' | 'path' | 'kind' | 'name'>
export type TimelineMediaCatalog = ReadonlyMap<string, TimelineMedia>
type WriteResult =
  | { ok: true; text: string }
  | { ok: false; code: 'MEDIA_NOT_FOUND' | 'INVALID_INPUT'; reason: string }

/**
 * GUI 模板套用、CLI/MCP 建图或更新前共用。调用者必须提供目标项目自己的目录。
 * 兼容历史脚本只给 ID（空路径由已登记媒体补齐）；非空路径或种类不一致绝不代换。
 * 失败不改原文。旧同轨重叠仍可在原项目打开修复，不能作为新的一批写入。
 */
export function prepareTimelineWrite(
  text: string,
  media: TimelineMediaCatalog,
  previousText?: string
): WriteResult {
  const invalid = (reason: string): WriteResult => ({ ok: false, code: 'INVALID_INPUT', reason })
  let nextText = text
  if (text.trim()) {
    let doc: unknown
    try {
      doc = JSON.parse(text)
    } catch {
      return invalid('时间线数据不是合法 JSON')
    }
    if (!object(doc)) return invalid('轨道线文档格式错误')
    let changed = false
    for (const row of timelineMediaRows(doc)) {
      if (typeof row.mediaId !== 'string' || !row.mediaId.trim())
        return invalid('缺少轨道线素材标识')
      const asset = media.get(row.mediaId)
      if (
        !asset ||
        asset.kind !== row.kind ||
        (row.mediaPath !== undefined && row.mediaPath !== '' && asset.path !== row.mediaPath)
      ) {
        return {
          ok: false,
          code: 'MEDIA_NOT_FOUND',
          reason: '轨道线素材不在当前项目或类型不匹配，未添加。请在原项目中操作或使用完整项目包。'
        }
      }
      if (!row.mediaPath) {
        row.mediaPath = asset.path
        changed = true
      }
    }
    const result = readTimelineDocument(doc)
    if (!result.ok) return invalid(result.reason)
    if (hasTimelineOverlap(result.data)) return invalid('轨道线包含同轨重叠片段')
    // 与编辑器一致地持久化源尾截断结果；未知扩展字段和未变化的原始格式保留。
    const durations = new Map(result.data.clips.map((clip) => [clip.id, clip.durationMs]))
    if (Array.isArray(doc.clips))
      for (const clip of doc.clips) {
        const bounded = durations.get(clip.id.trim())
        if (bounded !== undefined && clip.durationMs !== undefined && clip.durationMs !== bounded) {
          clip.durationMs = bounded
          changed = true
        }
      }
    if (changed) nextText = JSON.stringify(doc)
  }
  if (previousText?.trim()) {
    const old = parseTimeline(previousText)
    if (!old.ok) return invalid('原轨道线文档无法安全读取，请先在原画布中检查，不覆盖原文')
    if (old.data.tracks.some((t) => t.locked)) {
      const next = parseTimeline(nextText)
      if (!next.ok) return invalid(next.reason)
      for (const track of old.data.tracks.filter((t) => t.locked)) {
        // 旧 CLI 可能仅保存 ID。补全同一素材的路径不是对锁定片段的编辑。
        const original = clipsOfTrack(old.data, track.id).map((clip) =>
          clip.mediaPath || clip.kind === 'subtitle'
            ? clip
            : { ...clip, mediaPath: media.get(clip.mediaId)?.path ?? '' }
        )
        if (
          !next.data.tracks.some((t) => t.id === track.id) ||
          JSON.stringify(original) !== JSON.stringify(clipsOfTrack(next.data, track.id))
        ) {
          return invalid('轨道已锁定，请先解锁再编辑')
        }
      }
    }
  }
  return { ok: true, text: nextText }
}
