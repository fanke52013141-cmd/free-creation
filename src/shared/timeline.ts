// 时间线数据模型（时间线节点唯一真值）
//
// 存放位置：节点 `props.text` 的 JSON 字符串（与分镜板同构），不新增 tldraw shape prop——
// 新增 prop 需要改 NodeCardProps + 迁移序列 + 快照 schema，代价远大于收益。
//
// 设计约束（对应 docs 与 NODE_CONTRACT_SPEC）：
// 1. 时间单位一律整数毫秒；任何 UI 交互都换算成毫秒再写模型。
// 2. 媒体引用必须是独立字符串字段 `mediaId` / `mediaPath`，项目包导入的重映射按字符串
//    精确值替换（src/shared/media-reference-remap.ts）；拼成 "id|path" 会漏映射。
// 3. 分割不复制媒体文件：一段切两段，共享 mediaId，各自不同的 inMs。
// 4. 同一条通用轨道不新增重叠片段；需要混音或叠加时使用不同轨道。
// 5. 本模块必须是纯函数：不碰 React、不碰 DOM、不碰 IPC，执行器与单元测试共用。
import type { PortType } from './types'
import {
  DEFAULT_SUBTITLE_STYLE,
  normalizeSubtitleStyle,
  type TimelineSubtitleStyle
} from './subtitle-layout'
import type { VoiceSubtitlePayload, VoiceSubtitleWord } from './subtitle-segmenter'

export type { TimelineSubtitleStyle }
export { DEFAULT_SUBTITLE_STYLE, normalizeSubtitleStyle }

export const TIMELINE_SCHEMA_VERSION = 1

/** 片段种类决定合成方式（画面 / 图片静帧 / 音频 / 字幕）；轨道本身不绑定类型。 */
export type TimelineClipKind = 'video' | 'image' | 'audio' | 'subtitle'

/**
 * 轨道是「通用轨道」：不区分视频轨/音频轨，放进去什么素材就按素材类型处理
 * （视频/图片走画面与静帧，音频走声音）。2026-11-02 用户裁决：不要给轨道规定类型。
 */
export interface TimelineTrack {
  id: string
  name: string
  muted: boolean
  locked: boolean
  visible: boolean
}

export type TimelineMediaKind = 'video' | 'image' | 'audio'

export interface TimelineClip {
  id: string
  trackId: string
  kind: TimelineClipKind
  /** 媒体引用：必须是独立字符串，供项目包导入时重映射；字幕片段为空串。 */
  mediaId: string
  mediaPath: string
  name: string
  /** 时间线上的起点（毫秒） */
  startMs: number
  /** 在时间线上的长度（毫秒） */
  durationMs: number
  /** 源素材内的起点（毫秒）；图片/字幕恒为 0。 */
  inMs: number
  /** 源素材总时长（毫秒）；图片/字幕为 0，表示无源时长约束。 */
  sourceDurationMs: number
  /** 音量 0..1（音频片段与视频原音都适用）。 */
  volume: number
  /** 仅字幕片段：显示的字幕正文。 */
  text?: string
  /** 仅字幕片段：可选字词级时间戳（毫秒），供精准切分使用。 */
  words?: VoiceSubtitleWord[]
  /** 仅字幕片段：单条覆盖样式，缺省继承 TimelineData.subtitleStyle。 */
  styleOverride?: Partial<TimelineSubtitleStyle>
}

/**
 * 引用素材（2026-11-03 用户裁决）：左侧面板展示的是「与轨道线连接的素材」，
 * 不是整个项目素材库。连线进来的、以及从本地/画布导入的素材都记在这里，
 * 用户点选或长按拖入轨道后才产生片段。
 */
export interface TimelineReference {
  mediaId: string
  mediaPath: string
  name: string
  kind: TimelineMediaKind
}

export interface TimelineData {
  schemaVersion: typeof TIMELINE_SCHEMA_VERSION
  /** 合成基准帧率；只影响成片，不影响编辑坐标。 */
  frameRate: number
  tracks: TimelineTrack[]
  clips: TimelineClip[]
  /** 引用素材池：只存媒体引用与名称，不产生片段。 */
  references: TimelineReference[]
  /** 全局默认字幕样式；缺省回退 DEFAULT_SUBTITLE_STYLE。 */
  subtitleStyle?: TimelineSubtitleStyle
}

export type TimelineParseResult =
  | { ok: true; data: TimelineData; empty: boolean }
  | { ok: false; reason: string }

export const TIMELINE_LIMITS = {
  maxTracks: 12,
  maxClips: 1500,
  maxReferences: 200,
  minClipMs: 100,
  /** 图片片段的默认时长（用户拖入图片时使用） */
  defaultImageClipMs: 4000,
  /** 手动新建字幕片段的默认时长 */
  defaultSubtitleClipMs: 3000,
  maxFrameRate: 60,
  minFrameRate: 1
} as const

export const DEFAULT_TIMELINE_FRAME_RATE = 30

/** 与 tldraw/Node 侧 ID 习惯一致；crypto 不可用时退化为随机串（单机场景足够）。 */
export function timelineId(prefix: string): string {
  const uuid = globalThis.crypto?.randomUUID?.()
  const suffix = uuid ? uuid.slice(0, 8) : Math.random().toString(36).slice(2, 10)
  return `${prefix}-${suffix}`
}

export function createEmptyTimeline(): TimelineData {
  // 2026-11-03 用户裁决：默认三条通用轨道（可放任何素材），高度按三条轨道预留。
  const tracks: TimelineTrack[] = [1, 2, 3].map((index) => ({
    id: timelineId('t'),
    name: `轨道 ${index}`,
    muted: false,
    locked: false,
    visible: true
  }))
  return {
    schemaVersion: TIMELINE_SCHEMA_VERSION,
    frameRate: DEFAULT_TIMELINE_FRAME_RATE,
    tracks,
    clips: [],
    references: []
  }
}

/**
 * 旧默认两条轨道 → 当前默认三条（只补空轨道，不删除任何轨道/片段）。
 * 用于打开旧项目时的一次性迁移；返回 added 让调用方决定是否需要落盘。
 */
export function padTimelineTracks(
  data: TimelineData,
  minCount: number
): { data: TimelineData; added: number } {
  const missing = Math.max(0, Math.round(minCount) - data.tracks.length)
  if (missing === 0) return { data, added: 0 }
  const tracks = [...data.tracks]
  for (let index = 0; index < missing; index += 1) {
    tracks.push({
      id: timelineId('t'),
      name: `轨道 ${tracks.length + 1}`,
      muted: false,
      locked: false,
      visible: true
    })
  }
  return { data: { ...data, tracks }, added: missing }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asInt = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback

const asBool = (value: unknown, fallback: boolean): boolean =>
  typeof value === 'boolean' ? value : fallback

const asString = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : fallback

const CLIP_KINDS: readonly TimelineClipKind[] = ['video', 'image', 'audio', 'subtitle']
const MEDIA_KINDS: readonly TimelineMediaKind[] = ['video', 'image', 'audio']

const REFERENCE_KIND_LABEL: Record<TimelineMediaKind, string> = {
  video: '视频',
  image: '图片',
  audio: '音频'
}

function normalizeWords(raw: unknown): VoiceSubtitleWord[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: VoiceSubtitleWord[] = []
  for (const item of raw) {
    if (!isObject(item)) continue
    const text = asString(item.text).trim()
    if (!text) continue
    const start = asInt(item.start_time, -1)
    const end = asInt(item.end_time, -1)
    if (start < 0 || end <= start) continue
    out.push({ text, start_time: start, end_time: end })
  }
  return out.length > 0 ? out : undefined
}

/**
 * 把任意来源的数据规整成合法时间线：丢弃孤儿片段、夹取时长、排序、去重。
 * 仅用于兼容规整；用户文档必须经 parseTimeline 先检查，不可直接覆盖缺失引用或未知版本。
 */
export function normalizeTimeline(raw: unknown): TimelineData {
  const fallback = createEmptyTimeline()
  if (!isObject(raw)) return fallback
  const rawTracks = Array.isArray(raw.tracks) ? raw.tracks : []
  const tracks: TimelineTrack[] = []
  for (const item of rawTracks.slice(0, TIMELINE_LIMITS.maxTracks)) {
    if (!isObject(item)) continue
    const id = asString(item.id).trim()
    if (!id || tracks.some((track) => track.id === id)) continue
    tracks.push({
      id,
      // 旧数据里的 kind（视频轨/音频轨）不再参与判定：轨道是通用的，读到就丢弃。
      name: asString(item.name, `轨道 ${tracks.length + 1}`),
      muted: asBool(item.muted, false),
      locked: asBool(item.locked, false),
      visible: asBool(item.visible, true)
    })
  }
  const trackById = new Map(tracks.map((track) => [track.id, track]))
  const clips: TimelineClip[] = []
  const rawClips = Array.isArray(raw.clips) ? raw.clips : []
  for (const item of rawClips.slice(0, TIMELINE_LIMITS.maxClips)) {
    if (!isObject(item)) continue
    const id = asString(item.id).trim()
    const trackId = asString(item.trackId).trim()
    if (!id || clips.some((clip) => clip.id === id)) continue
    const track = trackById.get(trackId)
    if (!track) continue
    const kind = CLIP_KINDS.includes(item.kind as TimelineClipKind)
      ? (item.kind as TimelineClipKind)
      : 'video'
    const sourceDurationMs = Math.max(0, asInt(item.sourceDurationMs, 0))
    const inMs = Math.max(0, asInt(item.inMs, 0))
    const durationMs = Math.min(
      Math.max(TIMELINE_LIMITS.minClipMs, asInt(item.durationMs, 1000)),
      availableSourceMs(kind, inMs, sourceDurationMs)
    )
    const words = kind === 'subtitle' ? normalizeWords(item.words) : undefined
    const subtitleText = kind === 'subtitle' ? asString(item.text, '') : undefined
    const styleOverride =
      kind === 'subtitle' && isObject(item.styleOverride)
        ? (item.styleOverride as Partial<TimelineSubtitleStyle>)
        : undefined
    clips.push({
      id,
      trackId,
      kind,
      mediaId: kind === 'subtitle' ? '' : asString(item.mediaId).trim(),
      mediaPath: kind === 'subtitle' ? '' : asString(item.mediaPath).trim(),
      name: asString(item.name, kind === 'subtitle' ? '字幕' : '素材'),
      startMs: Math.max(0, asInt(item.startMs, 0)),
      durationMs,
      // 图片/字幕没有源时长约束；视频/音频按源尾截断。
      inMs: kind === 'image' || kind === 'subtitle' ? 0 : inMs,
      sourceDurationMs: kind === 'image' || kind === 'subtitle' ? 0 : sourceDurationMs,
      volume: Math.min(1, Math.max(0, typeof item.volume === 'number' ? item.volume : 1)),
      ...(subtitleText !== undefined ? { text: subtitleText } : {}),
      ...(words ? { words } : {}),
      ...(styleOverride ? { styleOverride } : {})
    })
  }
  const references: TimelineReference[] = []
  const rawReferences = Array.isArray(raw.references) ? raw.references : []
  for (const item of rawReferences.slice(0, TIMELINE_LIMITS.maxReferences)) {
    if (!isObject(item)) continue
    const mediaId = asString(item.mediaId).trim()
    const mediaPath = asString(item.mediaPath).trim()
    const kind = MEDIA_KINDS.includes(item.kind as TimelineMediaKind)
      ? (item.kind as TimelineMediaKind)
      : null
    if (!mediaId || !mediaPath || !kind) continue
    if (references.some((reference) => reference.mediaId === mediaId)) continue
    references.push({
      mediaId,
      mediaPath,
      kind,
      name: asString(item.name, REFERENCE_KIND_LABEL[kind])
    })
  }
  const subtitleStyle = isObject(raw.subtitleStyle)
    ? normalizeSubtitleStyle(raw.subtitleStyle)
    : undefined
  return {
    schemaVersion: TIMELINE_SCHEMA_VERSION,
    frameRate: Math.min(
      TIMELINE_LIMITS.maxFrameRate,
      Math.max(
        TIMELINE_LIMITS.minFrameRate,
        asInt(raw.frameRate, DEFAULT_TIMELINE_FRAME_RATE) || DEFAULT_TIMELINE_FRAME_RATE
      )
    ),
    tracks,
    clips: sortClips(clips),
    references,
    ...(subtitleStyle ? { subtitleStyle } : {})
  }
}

/** 严格读取结构；兼容无版本号、旧轨道 kind 和缺省字段。不能恢复的记录禁止覆盖原文。 */
export function readTimelineDocument(raw: unknown): TimelineParseResult {
  if (!isObject(raw) || !Array.isArray(raw.tracks) || !Array.isArray(raw.clips)) {
    return { ok: false, reason: '时间线数据缺少 tracks/clips 字段' }
  }
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== TIMELINE_SCHEMA_VERSION) {
    return { ok: false, reason: '暂不支持此版本的时间线，请保留原数据' }
  }
  if (raw.references !== undefined && !Array.isArray(raw.references)) {
    return { ok: false, reason: '时间线素材引用格式不正确' }
  }
  const references = raw.references ?? []
  if (raw.tracks.length > TIMELINE_LIMITS.maxTracks ||
      raw.clips.length > TIMELINE_LIMITS.maxClips ||
      references.length > TIMELINE_LIMITS.maxReferences) {
    return { ok: false, reason: '时间线超出轨道、片段或引用数量上限，未截断原数据' }
  }
  for (const clip of raw.clips) {
    if (!isObject(clip) || !CLIP_KINDS.includes(clip.kind as TimelineClipKind)) {
      return { ok: false, reason: '时间线中有无法识别的片段类型' }
    }
    // 旧 CLI F5 仅写入 mediaId；新写入在项目目录内补路径。读旧项目不因空路径丢失可用素材。
    if (clip.kind !== 'subtitle' && (!asString(clip.mediaId).trim() ||
        (clip.mediaPath !== undefined && typeof clip.mediaPath !== 'string'))) {
      return { ok: false, reason: '时间线缺少片段素材引用，请保留原数据并重新关联素材' }
    }
    if (clip.kind === 'subtitle' && typeof clip.text !== 'string') {
      return { ok: false, reason: '时间线缺少字幕正文' }
    }
    for (const key of ['startMs', 'durationMs', 'inMs', 'sourceDurationMs']) {
      const value = clip[key]
      if (value !== undefined && (typeof value !== 'number' || value < 0 ||
        !Number.isSafeInteger(Math.round(value)) || (key === 'durationMs' && !value))) {
        return { ok: false, reason: '时间线片段的时间范围无效' }
      }
    }
  }
  const data = normalizeTimeline(raw)
  if (data.tracks.length === 0 || data.tracks.length !== raw.tracks.length ||
      data.clips.length !== raw.clips.length || data.references.length !== references.length) {
    return { ok: false, reason: '时间线包含重复、无效或失去轨道的记录，未删除原数据' }
  }
  if (data.clips.some(c => c.durationMs < TIMELINE_LIMITS.minClipMs || !Number.isSafeInteger(clipEndMs(c)))) {
    return { ok: false, reason: '时间线片段超出源素材范围或可编辑时长不足' }
  }
  return { ok: true, data, empty: false }
}

/** 空卡片与坏 JSON 是两件事：前者是正常空态，后者要让用户看到“需要修数据”。 */
export function parseTimeline(text: string): TimelineParseResult {
  const trimmed = (text ?? '').trim()
  if (!trimmed) return { ok: true, data: createEmptyTimeline(), empty: true }
  try {
    return readTimelineDocument(JSON.parse(trimmed))
  } catch {
    return { ok: false, reason: '时间线数据不是合法 JSON' }
  }
}

export function serializeTimeline(data: TimelineData): string {
  const parsed = readTimelineDocument(data)
  if (!parsed.ok) throw new Error(parsed.reason)
  return JSON.stringify(parsed.data)
}

function sortClips(clips: TimelineClip[]): TimelineClip[] {
  return [...clips].sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id))
}

export function clipEndMs(clip: TimelineClip): number {
  return clip.startMs + clip.durationMs
}

/** 时间线总时长 = 所有片段末端的最大值（毫秒）。 */
export function timelineDurationMs(data: TimelineData): number {
  return data.clips.reduce((max, clip) => Math.max(max, clipEndMs(clip)), 0)
}

/** 预览与合成共用的播放范围。静音只影响声音；隐藏轨不延长播放。 */
export function visibleTimelineDurationMs(data: TimelineData): number {
  const visible = new Set(data.tracks.filter(track => track.visible).map(track => track.id))
  return data.clips.reduce((max, clip) => visible.has(clip.trackId) ? Math.max(max, clipEndMs(clip)) : max, 0)
}

/** 保留历史项目中已有的重叠，供用户手动修正；新建/覆盖文档不得引入重叠。 */
export function hasTimelineOverlap(data: TimelineData): boolean {
  const endByTrack = new Map<string, number>()
  for (const clip of sortClips(data.clips)) {
    if ((endByTrack.get(clip.trackId) ?? 0) > clip.startMs) return true
    endByTrack.set(clip.trackId, clipEndMs(clip))
  }
  return false
}

export function findTrack(data: TimelineData, trackId: string): TimelineTrack | undefined {
  return data.tracks.find((track) => track.id === trackId)
}

export function findClip(data: TimelineData, clipId: string): TimelineClip | undefined {
  return data.clips.find((clip) => clip.id === clipId)
}

export function clipsOfTrack(data: TimelineData, trackId: string): TimelineClip[] {
  return sortClips(data.clips.filter((clip) => clip.trackId === trackId))
}

/**
 * 同轨冲突检查（2026-11-08 用户裁决）：同一轨道上的片段一律不允许重叠——
 * 图片/视频/音频一视同仁；需要叠音就放到另一条轨道。
 */
export function overlappingClips(
  data: TimelineData,
  candidate: {
    trackId: string
    startMs: number
    durationMs: number
    kind?: TimelineClipKind
  },
  ignoreClipId?: string
): TimelineClip[] {
  if (!findTrack(data, candidate.trackId)) return []
  const start = candidate.startMs
  const end = candidate.startMs + candidate.durationMs
  return data.clips.filter((clip) => {
    if (clip.trackId !== candidate.trackId) return false
    if (ignoreClipId && clip.id === ignoreClipId) return false
    return clip.startMs < end && clipEndMs(clip) > start
  })
}

export type TimelineEditResult =
  | { ok: true; data: TimelineData; clipId?: string; trackId?: string }
  | { ok: false; reason: string }

// ── 轨道操作 ──

// ── 引用素材池 ──

/** 追加引用素材：按传入顺序去重，不产生片段。 */
export function addReferences(
  data: TimelineData,
  refs: TimelineReference[]
): TimelineEditResult {
  const existing = new Map(data.references.map((reference) => [reference.mediaId, reference]))
  const next = [...data.references]
  for (const ref of refs) {
    const mediaId = asString(ref.mediaId).trim()
    const mediaPath = asString(ref.mediaPath).trim()
    if (!mediaId || !mediaPath || !MEDIA_KINDS.includes(ref.kind)) {
      return { ok: false, reason: '引用素材信息不完整' }
    }
    const prior = existing.get(mediaId)
    if (prior) {
      if (prior.mediaPath !== mediaPath || prior.kind !== ref.kind) {
        return { ok: false, reason: '相同素材的类型或路径不一致' }
      }
      continue
    }
    if (next.length >= TIMELINE_LIMITS.maxReferences) {
      return { ok: false, reason: `最多引用 ${TIMELINE_LIMITS.maxReferences} 个素材，本次未添加` }
    }
    const entry = { ...ref, mediaId, mediaPath }
    existing.set(mediaId, entry)
    next.push(entry)
  }
  if (next.length === data.references.length) return { ok: true, data }
  return { ok: true, data: { ...data, references: next } }
}

/** 移除一条引用素材（不影响已经在轨道上的片段）。 */
export function removeReference(data: TimelineData, mediaId: string): TimelineEditResult {
  if (!data.references.some((reference) => reference.mediaId === mediaId)) {
    return { ok: false, reason: '引用素材不存在' }
  }
  return {
    ok: true,
    data: {
      ...data,
      references: data.references.filter((reference) => reference.mediaId !== mediaId)
    }
  }
}

export function addTrack(data: TimelineData, name?: string): TimelineEditResult {
  if (data.tracks.length >= TIMELINE_LIMITS.maxTracks) {
    return { ok: false, reason: `最多 ${TIMELINE_LIMITS.maxTracks} 条轨道` }
  }
  const track: TimelineTrack = {
    id: timelineId('t'),
    name: name?.trim() || `轨道 ${data.tracks.length + 1}`,
    muted: false,
    locked: false,
    visible: true
  }
  return {
    ok: true,
    trackId: track.id,
    data: { ...data, tracks: [...data.tracks, track] }
  }
}

/**
 * 轨道拖动排序（2026-11-03）：把某条轨道移动到目标下标，片段跟着轨道走。
 * 用户预期是「轨道整体换位置」，不是把片段挤到别的轨道里。
 */
export function moveTrack(
  data: TimelineData,
  trackId: string,
  toIndex: number
): TimelineEditResult {
  const from = data.tracks.findIndex((track) => track.id === trackId)
  if (from < 0) return { ok: false, reason: '轨道不存在' }
  if (data.tracks[from].locked) return { ok: false, reason: '轨道已锁定' }
  const index = Math.max(0, Math.min(data.tracks.length - 1, Math.round(toIndex)))
  if (index === from) return { ok: true, data }
  const tracks = [...data.tracks]
  const [moved] = tracks.splice(from, 1)
  tracks.splice(index, 0, moved)
  return { ok: true, trackId: moved.id, data: { ...data, tracks } }
}

export function removeTrack(data: TimelineData, trackId: string): TimelineEditResult {
  if (!findTrack(data, trackId)) return { ok: false, reason: '轨道不存在' }
  if (findTrack(data, trackId)?.locked) return { ok: false, reason: '轨道已锁定' }
  if (data.tracks.length <= 1) return { ok: false, reason: '至少保留一条轨道' }
  return {
    ok: true,
    data: {
      ...data,
      tracks: data.tracks.filter((track) => track.id !== trackId),
      clips: data.clips.filter((clip) => clip.trackId !== trackId)
    }
  }
}

export function updateTrack(
  data: TimelineData,
  trackId: string,
  patch: Partial<Pick<TimelineTrack, 'name' | 'muted' | 'locked' | 'visible'>>
): TimelineEditResult {
  if (!findTrack(data, trackId)) return { ok: false, reason: '轨道不存在' }
  return {
    ok: true,
    data: {
      ...data,
      tracks: data.tracks.map((track) => (track.id === trackId ? { ...track, ...patch } : track))
    }
  }
}

// ── 片段操作 ──

export interface AddClipInput {
  trackId: string
  kind: TimelineClipKind
  mediaId: string
  mediaPath: string
  name: string
  sourceDurationMs: number
  /** 缺省：视频/音频用源全长，图片用默认时长 */
  durationMs?: number
  /** 缺省：追加到该轨末端 */
  startMs?: number
  inMs?: number
}

/** 视频/音频在源尾被截断后、放上时间线的实际可用长度。 */
export function availableSourceMs(kind: TimelineClipKind, inMs: number, sourceDurationMs: number): number {
  if (kind === 'image' || kind === 'subtitle') return Infinity
  if (sourceDurationMs <= 0) return Infinity
  return Math.max(0, sourceDurationMs - inMs)
}

/**
 * 落轨时最终使用的片段时长（与 addClip 内部同一算法）。
 * 拖放避让需要在调用 addClip 之前就知道长度，因此抽成公共函数，避免两处算法漂移。
 */
export function resolveClipDurationMs(input: AddClipInput): number {
  const sourceDurationMs = Math.max(0, Math.round(input.sourceDurationMs))
  const inMs = Math.max(0, Math.round(input.inMs ?? 0))
  const available = availableSourceMs(input.kind, inMs, sourceDurationMs)
  // 源时长未知（未探测到）时不能把片段长度算成 Infinity：给一个可编辑的占位长度，
  // 用户之后可以裁剪；探测到真实时长后 addClip 会按源尾截断。
  const fallbackMs = input.kind === 'image' ? TIMELINE_LIMITS.defaultImageClipMs : 5000
  const requested = input.durationMs ?? (Number.isFinite(available) ? available : fallbackMs)
  const bounded = Number.isFinite(requested) ? requested : fallbackMs
  return Math.max(
    TIMELINE_LIMITS.minClipMs,
    Math.round(Number.isFinite(available) ? Math.min(bounded, available) : bounded)
  )
}

/**
 * 落轨避让（2026-11-08 用户裁决）：同轨不再允许任何重叠，画面和音频都要避让——
 * 从期望起点向右找第一个能完整放下 durationMs 的空档。
 */
export function freeStartMsFor(
  data: TimelineData,
  trackId: string,
  requestedStartMs: number,
  durationMs: number,
  kind?: TimelineClipKind
): number {
  // kind 保留在签名里兼容既有调用方：2026-11-08 起所有片段一视同仁，不再区分类型避让。
  void kind
  const start = Math.max(0, Math.round(requestedStartMs))
  const length = Math.max(1, Math.round(durationMs))
  let cursor = start
  for (const clip of clipsOfTrack(data, trackId)) {
    if (cursor + length <= clip.startMs) break
    if (cursor < clipEndMs(clip)) cursor = clipEndMs(clip)
  }
  return cursor
}

export interface ClipMoveSnapInput {
  data: TimelineData
  trackId: string
  clipId: string
  rawStartMs: number
  durationMs: number
  /** 吸附参考点：同轨其它片段两端、时间线起点、播放头。 */
  snapPointsMs: number[]
  thresholdMs: number
  snapEnabled: boolean
}

/**
 * 拖动片段时的落点吸附（2026-11-03 用户反馈「开了自动吸附却贴不上」）：
 * 1) 起点或末端对齐参考点，取位移更小的一种；
 * 2) 若落点仍与同轨画面片段重叠，直接贴到最近的重叠片段前/后边缘，保证首尾相连；
 * 3) 关掉吸附时保留原始位置。
 */
export function resolveMoveStartMs(input: ClipMoveSnapInput): number {
  const raw = Math.max(0, Math.round(input.rawStartMs))
  if (!input.snapEnabled) return raw
  const clip = findClip(input.data, input.clipId)
  const kind = clip?.kind
  const duration = Math.max(1, Math.round(input.durationMs))
  const overlapsAt = (startMs: number): TimelineClip[] =>
    overlappingClips(
      input.data,
      { trackId: input.trackId, startMs, durationMs: duration, kind },
      input.clipId
    )
  const points = [0, ...input.snapPointsMs]
  let best = raw
  let bestDistance = Math.max(0, input.thresholdMs)
  for (const point of points) {
    for (const candidate of [point, point - duration]) {
      if (candidate < 0) continue
      const distance = Math.abs(candidate - raw)
      if (distance <= bestDistance) {
        best = candidate
        bestDistance = distance
      }
    }
  }
  if (overlapsAt(best).length === 0) return Math.max(0, Math.round(best))
  const attachCandidates: number[] = []
  for (const other of overlapsAt(best)) {
    attachCandidates.push(other.startMs + other.durationMs)
    attachCandidates.push(other.startMs - duration)
  }
  let attached: number | null = null
  let attachedDistance = Number.POSITIVE_INFINITY
  for (const candidate of attachCandidates) {
    if (candidate < 0) continue
    if (overlapsAt(candidate).length > 0) continue
    const distance = Math.abs(candidate - raw)
    if (distance < attachedDistance) {
      attached = candidate
      attachedDistance = distance
    }
  }
  return Math.max(0, Math.round(attached ?? best))
}

export interface SnapDropInput {
  data: TimelineData
  trackId: string
  rawStartMs: number
  durationMs: number
  kind: TimelineClipKind
}

/**
 * 素材落轨的磁吸（2026-11-08 用户裁决）：
 * 1) 落点与同轨已有片段重叠 → 直接吸附到该片段末尾（有内容就接在后面）；
 * 2) 落在空白区 → 吸到最近的合法边缘（片段起点 / 末端），保证首尾相连；
 * 3) 音频/图片/视频一视同仁，空轨保持落点原样。
 */
export function snapDropStartMs(input: SnapDropInput): number {
  const raw = Math.max(0, Math.round(input.rawStartMs))
  const duration = Math.max(1, Math.round(input.durationMs))
  const clips = clipsOfTrack(input.data, input.trackId)
  if (clips.length === 0) return raw
  const overlapsAt = (startMs: number): TimelineClip[] =>
    overlappingClips(input.data, {
      trackId: input.trackId,
      startMs,
      durationMs: duration,
      kind: input.kind
    })

  // 1) 拖到已有内容上：接在这段（最靠后的重叠片段）后面。
  const hit = clips.filter((clip) => raw < clipEndMs(clip) && raw + duration > clip.startMs)
  if (hit.length > 0) {
    const anchor = hit.reduce((best, clip) => (clipEndMs(clip) >= clipEndMs(best) ? clip : best))
    return freeStartMsFor(input.data, input.trackId, clipEndMs(anchor), duration, input.kind)
  }

  // 2) 空白区：吸附到最近的不重叠边缘；没有候选就顺延到首个能放下的空档。
  const candidates = new Set<number>([0])
  for (const clip of clips) {
    candidates.add(clip.startMs)
    candidates.add(clipEndMs(clip))
    candidates.add(clip.startMs - duration)
  }
  let best = raw
  let bestDistance = Number.POSITIVE_INFINITY
  for (const candidate of candidates) {
    if (candidate < 0) continue
    if (overlapsAt(candidate).length > 0) continue
    const distance = Math.abs(candidate - raw)
    if (distance < bestDistance) {
      best = candidate
      bestDistance = distance
    }
  }
  return Math.max(0, Math.round(bestDistance === Number.POSITIVE_INFINITY ? freeStartMsFor(input.data, input.trackId, raw, duration, input.kind) : best))
}

export function addClip(data: TimelineData, input: AddClipInput): TimelineEditResult {
  if (data.clips.length >= TIMELINE_LIMITS.maxClips) {
    return { ok: false, reason: `最多 ${TIMELINE_LIMITS.maxClips} 个片段` }
  }
  const track = findTrack(data, input.trackId)
  if (!track) return { ok: false, reason: '目标轨道不存在' }
  if (track.locked) return { ok: false, reason: '轨道已锁定' }
  if (!MEDIA_KINDS.includes(input.kind as TimelineMediaKind)) return { ok: false, reason: '请使用有效的媒体片段类型' }
  if (!asString(input.mediaId).trim() || !asString(input.mediaPath).trim()) return { ok: false, reason: '缺少片段素材引用' }
  if ([input.startMs, input.inMs, input.durationMs, input.sourceDurationMs].some(
    value => value !== undefined && (!Number.isFinite(value) || !Number.isSafeInteger(Math.round(value)))
  )) return { ok: false, reason: '时间线片段的时间范围无效' }
  const sourceDurationMs = Math.max(0, Math.round(input.sourceDurationMs))
  const inMs = Math.max(0, Math.round(input.inMs ?? 0))
  if (availableSourceMs(input.kind, inMs, sourceDurationMs) < TIMELINE_LIMITS.minClipMs) {
    return { ok: false, reason: '源内起点超出素材时长或剩余时长不足' }
  }
  const durationMs = resolveClipDurationMs(input)
  const startMs =
    input.startMs !== undefined
      ? Math.max(0, Math.round(input.startMs))
      : clipsOfTrack(data, input.trackId).reduce((end, clip) => Math.max(end, clipEndMs(clip)), 0)
  if (!Number.isSafeInteger(startMs + durationMs)) return { ok: false, reason: '时间线片段的时间范围无效' }
  const clip: TimelineClip = {
    id: timelineId('c'),
    trackId: input.trackId,
    kind: input.kind,
    mediaId: input.mediaId.trim(),
    mediaPath: input.mediaPath.trim(),
    name: input.name.trim() || '素材',
    startMs,
    durationMs,
    inMs: input.kind === 'image' ? 0 : inMs,
    sourceDurationMs: input.kind === 'image' ? 0 : sourceDurationMs,
    volume: 1
  }
  if (overlappingClips(data, clip).length > 0) {
    return { ok: false, reason: '该位置已有片段，请拖到空格或换轨' }
  }
  return {
    ok: true,
    clipId: clip.id,
    data: { ...data, clips: sortClips([...data.clips, clip]) }
  }
}

/** 移动片段（可跨轨）。同轨重叠会被拒绝，调用方据此回弹。 */
export function moveClip(
  data: TimelineData,
  clipId: string,
  target: { trackId?: string; startMs: number }
): TimelineEditResult {
  const clip = findClip(data, clipId)
  if (!clip) return { ok: false, reason: '片段不存在' }
  const trackId = target.trackId ?? clip.trackId
  const track = findTrack(data, trackId)
  if (!track) return { ok: false, reason: '目标轨道不存在' }
  if (track.locked || findTrack(data, clip.trackId)?.locked) return { ok: false, reason: '轨道已锁定' }
  const startMs = Math.max(0, Math.round(target.startMs))
  if (!Number.isSafeInteger(startMs + clip.durationMs)) return { ok: false, reason: '移动位置无效' }
  if (
    overlappingClips(
      data,
      { trackId, startMs, durationMs: clip.durationMs, kind: clip.kind },
      clipId
    ).length > 0
  ) {
    return { ok: false, reason: '与同轨片段重叠' }
  }
  const moved = { ...clip, trackId, startMs }
  if (clip.words) {
    const delta = startMs - clip.startMs
    moved.words = clip.words.map(w => ({ ...w, start_time: w.start_time + delta, end_time: w.end_time + delta }))
    boundWords(moved)
  }
  return replaceClip(data, moved)
}

function replaceClip(data: TimelineData, clip: TimelineClip): TimelineEditResult {
  return {
    ok: true,
    clipId: clip.id,
    data: {
      ...data,
      clips: sortClips(data.clips.map((item) => item.id === clip.id ? clip : item))
    }
  }
}

/** 时间戳始终是时间线绝对毫秒。被裁掉一整个词时保留正文，不再使用缺词的识别结果重新拼接。 */
function boundWords(clip: TimelineClip): void {
  if (!clip.words) return
  const bounded = clip.words.map(word => ({
    ...word,
    start_time: Math.max(clip.startMs, word.start_time),
    end_time: Math.min(clipEndMs(clip), word.end_time)
  }))
  if (bounded.some(word => word.start_time >= word.end_time)) delete clip.words
  else clip.words = bounded
}

/** 裁剪：图片/字幕只改显示区间；媒体在源范围内裁剪。任何类型都不得侵入同轨其他片段。 */
export function trimClip(
  data: TimelineData,
  clipId: string,
  edge: 'start' | 'end',
  timeMs: number
): TimelineEditResult {
  const clip = findClip(data, clipId)
  if (!clip) return { ok: false, reason: '片段不存在' }
  if (findTrack(data, clip.trackId)?.locked) return { ok: false, reason: '轨道已锁定' }
  const time = Math.round(timeMs)
  if (!Number.isSafeInteger(time)) return { ok: false, reason: '裁剪位置无效' }
  const media = clip.kind === 'audio' || clip.kind === 'video'
  const next = { ...clip }
  if (edge === 'start') {
    const minStart = media ? Math.max(0, clip.startMs - clip.inMs) : 0
    const end = clipEndMs(clip)
    next.startMs = Math.max(minStart, Math.min(time, end - TIMELINE_LIMITS.minClipMs))
    next.inMs = media ? clip.inMs + next.startMs - clip.startMs : 0
    next.durationMs = end - next.startMs
  } else {
    next.durationMs = Math.max(TIMELINE_LIMITS.minClipMs, time - clip.startMs)
  }
  next.durationMs = Math.min(next.durationMs, availableSourceMs(next.kind, next.inMs, next.sourceDurationMs))
  if (next.durationMs < TIMELINE_LIMITS.minClipMs) return { ok: false, reason: '剩余素材时长不足' }
  if (overlappingClips(data, next, clipId).length) return { ok: false, reason: '与同轨片段重叠' }
  boundWords(next)
  return replaceClip(data, next)
}

// 以可见字素为最小单位，避免从 emoji、组合附标或 ZWJ 序列中间切开。
const graphemeSegmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' })

function subtitleName(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length <= 24) return trimmed || '字幕'
  let count = 0
  for (const part of graphemeSegmenter.segment(trimmed)) {
    if (++count > 24) return trimmed.slice(0, part.index)
  }
  return trimmed
}

function splitSubtitle(clip: TimelineClip, left: TimelineClip, right: TimelineClip): boolean {
  const text = clip.text ?? ''
  const boundaries = Array.from(graphemeSegmenter.segment(text), part => part.index).slice(1)
  if (!boundaries.length) return false
  const splitAt = right.startMs
  let cut: number | undefined
  delete left.words
  delete right.words
  // 只用字级时间戳决定“在哪里切”，从不以识别原文替换当前正文中的标点、空格、手工修改。
  const words = clip.words
  if (words && words.length > 1) {
    let cursor = 0
    const starts: number[] = []
    for (const word of words) {
      const start = text.indexOf(word.text, cursor)
      if (start < 0 || /[^\s\p{P}]/u.test(text.slice(cursor, start))) break
      starts.push(start)
      cursor = start + word.text.length
    }
    const index = words.findIndex(word => (word.start_time + word.end_time) / 2 >= splitAt)
    if (starts.length === words.length && !/[^\s\p{P}]/u.test(text.slice(cursor)) &&
        index > 0 && boundaries.includes(starts[index])) {
      cut = starts[index]
      left.words = words.slice(0, index)
      right.words = words.slice(index)
      boundWords(left)
      boundWords(right)
    }
  }
  if (cut === undefined) {
    const count = Math.round((boundaries.length + 1) * left.durationMs / clip.durationMs)
    cut = boundaries[Math.min(boundaries.length, Math.max(1, count)) - 1]
  }
  left.text = text.slice(0, cut)
  right.text = text.slice(cut)
  left.name = subtitleName(left.text)
  right.name = subtitleName(right.text)
  return true
}

/** 普通分割和单侧分割共用同一切点、字级规则；单侧裁掉另一半不占用新增名额。 */
function cutClip(
  data: TimelineData, clipId: string, atMs: number, keep?: 'left' | 'right'
): TimelineEditResult {
  const clip = findClip(data, clipId)
  if (!clip) return { ok: false, reason: '片段不存在' }
  if (findTrack(data, clip.trackId)?.locked) return { ok: false, reason: '轨道已锁定' }
  if (!keep && data.clips.length >= TIMELINE_LIMITS.maxClips) {
    return { ok: false, reason: `最多 ${TIMELINE_LIMITS.maxClips} 个片段，本次未分割` }
  }
  const offset = Math.round(atMs) - clip.startMs
  if (!Number.isSafeInteger(offset) || offset < TIMELINE_LIMITS.minClipMs ||
      clip.durationMs - offset < TIMELINE_LIMITS.minClipMs) {
    return { ok: false, reason: '分割点太靠近片段边缘' }
  }
  const left: TimelineClip = { ...clip, durationMs: offset }
  const right: TimelineClip = {
    ...clip,
    id: keep ? clipId : timelineId('c'),
    startMs: clip.startMs + offset,
    durationMs: clip.durationMs - offset,
    inMs: clip.kind === 'image' || clip.kind === 'subtitle' ? 0 : clip.inMs + offset
  }
  if (clip.kind === 'subtitle' && !splitSubtitle(clip, left, right)) {
    return { ok: false, reason: '字幕至少需要两个字符才能分割' }
  }
  if (keep) return replaceClip(data, keep === 'left' ? left : right)
  return {
    ok: true,
    clipId: right.id,
    data: {
      ...data,
      clips: sortClips(data.clips.flatMap(item => item.id === clipId ? [left, right] : [item]))
    }
  }
}

export function splitClip(data: TimelineData, clipId: string, atMs: number): TimelineEditResult {
  return cutClip(data, clipId, atMs)
}

export function splitClipKeep(
  data: TimelineData, clipId: string, atMs: number, keep: 'left' | 'right'
): TimelineEditResult {
  return cutClip(data, clipId, atMs, keep)
}

export function removeClip(data: TimelineData, clipId: string): TimelineEditResult {
  const clip = findClip(data, clipId)
  if (!clip) return { ok: false, reason: '片段不存在' }
  if (findTrack(data, clip.trackId)?.locked) return { ok: false, reason: '轨道已锁定' }
  return { ok: true, data: { ...data, clips: data.clips.filter(item => item.id !== clipId) } }
}

/** 找到播放头所在位置的片段（用于“分割”按钮的默认目标）。 */
export function clipAtTime(
  data: TimelineData,
  trackId: string,
  timeMs: number
): TimelineClip | undefined {
  return clipsOfTrack(data, trackId).find(
    (clip) => timeMs > clip.startMs && timeMs < clipEndMs(clip)
  )
}

/** 时间码：时间线刻度用 mm:ss；不足一小时不显示小时位。 */
export function formatTimecode(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

/** 刻度步长：按缩放级别选一个“整”间隔，避免刻度标签挤在一起。 */
export function rulerStepMs(pixelsPerSecond: number, minLabelPx = 72): number {
  const candidates = [500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000]
  const perMs = pixelsPerSecond / 1000
  return candidates.find((step) => step * perMs >= minLabelPx) ?? candidates[candidates.length - 1]
}

/** 片段 kind → 端口/媒体类型，做连线与素材校验时共用。 */
export function clipPortType(kind: TimelineClipKind): PortType {
  if (kind === 'subtitle') return 'json'
  return kind === 'image' ? 'image' : kind === 'audio' ? 'audio' : 'video'
}

/** 统计：给卡片摘要与执行器日志用，不参与业务判断。 */
export function timelineSummary(data: TimelineData): {
  trackCount: number
  clipCount: number
  subtitleCount: number
  durationMs: number
} {
  return {
    trackCount: data.tracks.length,
    clipCount: data.clips.length,
    subtitleCount: data.clips.filter((c) => c.kind === 'subtitle').length,
    durationMs: timelineDurationMs(data)
  }
}

/** 计算某条字幕片段生效的完整样式（全局默认 + 片段覆盖）。 */
export function effectiveSubtitleStyle(
  data: TimelineData,
  clip?: Pick<TimelineClip, 'styleOverride'>
): TimelineSubtitleStyle {
  const base = normalizeSubtitleStyle(data.subtitleStyle, DEFAULT_SUBTITLE_STYLE)
  return clip?.styleOverride ? normalizeSubtitleStyle(clip.styleOverride, base) : base
}

/** 更新时间线全局默认字幕样式。 */
export function updateTimelineSubtitleStyle(
  data: TimelineData,
  patch: Partial<TimelineSubtitleStyle>
): TimelineData {
  const current = normalizeSubtitleStyle(data.subtitleStyle, DEFAULT_SUBTITLE_STYLE)
  return {
    ...data,
    subtitleStyle: normalizeSubtitleStyle({ ...current, ...patch }, current)
  }
}

/** 在指定轨道添加一条字幕片段。 */
export function addSubtitleClip(
  data: TimelineData,
  input: {
    trackId: string
    text: string
    startMs: number
    durationMs?: number
    words?: VoiceSubtitleWord[]
    styleOverride?: Partial<TimelineSubtitleStyle>
  }
): TimelineEditResult {
  const track = findTrack(data, input.trackId)
  if (!track) return { ok: false, reason: '目标轨道不存在' }
  if (track.locked) return { ok: false, reason: '轨道已锁定' }
  if (data.clips.length >= TIMELINE_LIMITS.maxClips) {
    return { ok: false, reason: `片段数已达上限（${TIMELINE_LIMITS.maxClips}）` }
  }
  const text = input.text.trim()
  const startMs = Math.max(0, Math.round(input.startMs))
  const durationMs = Math.max(
    TIMELINE_LIMITS.minClipMs,
    Math.round(input.durationMs ?? TIMELINE_LIMITS.defaultSubtitleClipMs)
  )
  if (!Number.isSafeInteger(startMs + durationMs)) return { ok: false, reason: '字幕时间无效' }
  const clip: TimelineClip = {
    id: timelineId('c'),
    trackId: input.trackId,
    kind: 'subtitle',
    mediaId: '',
    mediaPath: '',
    name: subtitleName(text),
    startMs,
    durationMs,
    inMs: 0,
    sourceDurationMs: 0,
    volume: 1,
    text,
    ...(input.words && input.words.length > 0 ? { words: input.words } : {}),
    ...(input.styleOverride ? { styleOverride: input.styleOverride } : {})
  }
  if (overlappingClips(data, clip).length) return { ok: false, reason: '与同轨片段重叠' }
  boundWords(clip)
  return {
    ok: true,
    clipId: clip.id,
    data: { ...data, clips: sortClips([...data.clips, clip]) }
  }
}

/** 更新字幕片段的正文（同步更新显示名）。 */
export function updateSubtitleClipText(
  data: TimelineData,
  clipId: string,
  text: string
): TimelineEditResult {
  const clip = findClip(data, clipId)
  if (!clip || clip.kind !== 'subtitle') return { ok: false, reason: '字幕片段不存在' }
  if (findTrack(data, clip.trackId)?.locked) return { ok: false, reason: '轨道已锁定' }
  if (clip.text === text) return { ok: true, clipId, data }
  // 保留编辑过程中的空格与手动换行，避免打字时被 trim 吞掉；手改正文后旧词时间不再有效。
  const edited = { ...clip, text, name: subtitleName(text) }
  delete edited.words
  return replaceClip(data, edited)
}

type SubtitleBatchResult = { data: TimelineData; trackId: string; addedCount: number; reason?: string }

/** 批量字幕是一次原子编辑。若无法完整铺轨，调用方得到原数据与明确原因，不得提交部分结果。 */
export function addSubtitleClipsFromSchema(
  data: TimelineData,
  payload: VoiceSubtitlePayload,
  options: { trackId?: string; offsetMs?: number; replaceTrack?: boolean } = {}
): SubtitleBatchResult {
  const fail = (reason: string): SubtitleBatchResult => ({
    data, trackId: options.trackId ?? '', addedCount: 0, reason
  })
  if (!Array.isArray(payload?.sentences) || !payload.sentences.length) return fail('没有可导入的字幕，已保留原内容')
  let next = data
  let target = options.trackId !== undefined ? findTrack(next, options.trackId) : undefined
  if (options.trackId !== undefined && !target) return fail('目标轨道不存在')
  if (!target) {
    const candidates = next.tracks.filter(t => !t.locked)
    target = candidates.find(t => {
      const clips = clipsOfTrack(next, t.id)
      return clips.length > 0 && clips.every(c => c.kind === 'subtitle')
    }) ?? candidates.find(t => !clipsOfTrack(next, t.id).length)
    if (!target) {
      const created = addTrack(next, '字幕轨')
      if (!created.ok) return fail('没有可用的字幕轨道，请先腾出一条轨道')
      next = created.data
      target = next.tracks[next.tracks.length - 1]
    }
  }
  if (target.locked) return fail('轨道已锁定')
  const trackId = target.id
  const retained = options.replaceTrack
    ? next.clips.filter(c => !(c.trackId === trackId && c.kind === 'subtitle'))
    : next.clips
  if (retained.length + payload.sentences.length > TIMELINE_LIMITS.maxClips) {
    return fail(`最多 ${TIMELINE_LIMITS.maxClips} 个片段，本批字幕未导入`)
  }
  const offsetMs = Math.max(0, Math.round(options.offsetMs ?? 0))
  const added: TimelineClip[] = []
  for (const sentence of payload.sentences) {
    const text = asString(sentence?.text).trim()
    if (!text) return fail('存在空字幕，本批字幕未导入')
    const startMs = offsetMs + Math.round(sentence.start_time)
    const endMs = offsetMs + Math.round(sentence.end_time)
    if (!Number.isFinite(sentence.start_time) || !Number.isFinite(sentence.end_time) ||
        !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) ||
        startMs < offsetMs || endMs <= startMs) {
      return fail('字幕起止时间无效，本批字幕未导入')
    }
    const words = normalizeWords(sentence.words)?.map(word => ({
      ...word, start_time: offsetMs + word.start_time, end_time: offsetMs + word.end_time
    }))
    const clip: TimelineClip = {
      id: timelineId('c'),
      trackId,
      kind: 'subtitle',
      mediaId: '',
      mediaPath: '',
      name: subtitleName(text),
      startMs,
      durationMs: Math.max(TIMELINE_LIMITS.minClipMs, endMs - startMs),
      inMs: 0,
      sourceDurationMs: 0,
      volume: 1,
      ...(words ? { words } : {}),
      text
    }
    if (!Number.isSafeInteger(clipEndMs(clip))) return fail('字幕时间超出范围')
    boundWords(clip)
    added.push(clip)
  }
  // 仅核对待加入的区间，不因旧项目其他轨道已有异常而丢弃历史片段。
  const targetClips = sortClips([...retained.filter(c => c.trackId === trackId), ...added])
  const inserted = new Set(added)
  let end = 0
  let insertedEnd = 0
  for (const clip of targetClips) {
    if (clip.startMs < (inserted.has(clip) ? end : insertedEnd)) {
      return fail('本批字幕与同轨片段重叠，已保留原内容')
    }
    end = Math.max(end, clipEndMs(clip))
    if (inserted.has(clip)) insertedEnd = clipEndMs(clip)
  }
  return {
    data: { ...next, clips: sortClips([...retained, ...added]) },
    trackId,
    addedCount: added.length
  }
}
