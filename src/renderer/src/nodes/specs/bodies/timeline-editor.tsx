// 轨道线全屏编辑器（2026-11-03）：CapCut / 剪映 形态的「素材库 + 预览 + 时间轴」三段式。
//
// 视觉规范来自 Stitch「Calibrated Studio Workspace」：画布 #0E1116 / 面板 #191D24 /
// 描边 rgb(255 255 255 / 7%) / 强调 #239AD3 / 8px 网格 / 面板 12px、片段 4px 圆角。
//
// 交互要点（2026-11-03 用户裁决，同日二次裁决统一为拖拽落轨）：
// - 素材库支持多选（Ctrl/⌘+点击、Shift+点击范围），**先选中的排前面**；
// - 单击只选中，**不直接落轨**：按住直接拖到目标轨道，按落点插入，带浮层预览；
// - 已移除「加入轨道」按钮与双击追加，引用素材条使用同一套手势；
// - 预览支持播放/暂停、比例切换、音量、全屏播放；导出成片走节点运行链路。
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { stopEventPropagation } from 'tldraw'

import {
  clipsOfTrack,
  effectiveSubtitleStyle,
  formatTimecode,
  timelineDurationMs,
  type TimelineClip,
  type TimelineData,
  type TimelineSubtitleStyle
} from '@shared/timeline'
import {
  SUBTITLE_STYLE_PRESETS,
  drawSubtitleOnCanvas,
  layoutSubtitleBlock,
  type SubtitleCanvas2D
} from '@shared/subtitle-layout'
import type { AsrBackendKind, FontListItem } from '@shared/contracts'
import { importLocalFont, listAvailableFonts } from '../../../canvas/font-loader'
import { Icon } from '../../../components/Icon'
import { mediaUrl } from '../../registry'
import { toast } from '../../../stores/toast'
import { clipCovers, type TimelineEditorAsset } from './timeline-editor-shared'
import { VideoThumb } from './media-thumbnail'

const KIND_LABEL: Record<TimelineEditorAsset['kind'], string> = {
  video: '视频',
  image: '图片',
  audio: '音频'
}

type BinTab = 'all' | TimelineEditorAsset['kind'] | 'subtitle'

const FILTERS: ReadonlyArray<{ id: BinTab; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'image', label: '图片' },
  { id: 'video', label: '视频' },
  { id: 'audio', label: '音频' },
  { id: 'subtitle', label: '字幕' }
]

/** 为内置与常见字体生成精简的卡片标题与风格副标。 */
function formatFontCardMeta(font: FontListItem): { title: string; subtitle: string } {
  const match = /^([^（(]+)[（(]([^）)]+)[）)]/.exec(font.label)
  if (match) {
    return { title: match[1].trim(), subtitle: match[2].trim() }
  }
  return {
    title: font.label,
    subtitle: font.source === 'builtin' ? '内置商用' : font.source === 'custom' ? '已导入' : '系统字体'
  }
}

/** 提取字体族的首选家族名，用于判断高亮匹配与卡片字体预览。 */
function primaryFontFamily(raw: string): string {
  return raw.split(',')[0]?.trim().replace(/^["']|["']$/g, '') ?? ''
}

const PRESET_CARD_META: Readonly<Record<string, { short: string; sub: string }>> = {
  'classic-white': { short: '经典', sub: '白字黑边' },
  'cinema-yellow': { short: '电影', sub: '黄字黑边' },
  'dark-pill': { short: '黑底', sub: '圆角白字' },
  'light-pill': { short: '胶囊', sub: '浅底黑字' }
}

const ASPECTS: ReadonlyArray<{ id: string; label: string; ratio: string }> = [
  { id: '16:9', label: '16:9', ratio: '16 / 9' },
  { id: '9:16', label: '9:16', ratio: '9 / 16' },
  { id: '1:1', label: '1:1', ratio: '1 / 1' },
  { id: '4:3', label: '4:3', ratio: '4 / 3' }
]

/** 播放条时间码：HH:MM:SS（与剪映一致）。 */
function formatClock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  return [hours, minutes, seconds].map((value) => String(value).padStart(2, '0')).join(':')
}

/** 将毫秒格式化为 mm:ss.d（用于字幕检视器区间徽标）。 */
function formatSubTime(ms: number): string {
  const sec = Math.max(0, ms) / 1000
  const m = Math.floor(sec / 60)
  const s = (sec % 60).toFixed(1).padStart(4, '0')
  return `${String(m).padStart(2, '0')}:${s}`
}

/** 判断当前字幕样式是否匹配某个预设（高亮激活态）。 */
function isPresetActive(
  current: TimelineSubtitleStyle,
  patch: Partial<TimelineSubtitleStyle>
): boolean {
  return (Object.entries(patch) as Array<[keyof TimelineSubtitleStyle, unknown]>).every(
    ([key, val]) => current[key] === val
  )
}

/** 播放头位置上最上层的画面片段（音频与字幕不参与底图视频预览）。 */
function visualClipAtPlayhead(data: TimelineData, playheadMs: number): TimelineClip | null {
  for (let index = data.tracks.length - 1; index >= 0; index -= 1) {
    const track = data.tracks[index]
    if (!track.visible) continue
    const clips = clipsOfTrack(data, track.id).filter(
      (clip) => clip.kind !== 'audio' && clip.kind !== 'subtitle' && clipCovers(clip, playheadMs)
    )
    if (clips.length > 0) return clips[clips.length - 1]
  }
  return null
}

/** 播放头位置上所有可见的字幕片段。 */
function subtitleClipsAtPlayhead(data: TimelineData, playheadMs: number): TimelineClip[] {
  const result: TimelineClip[] = []
  for (const track of data.tracks) {
    if (!track.visible) continue
    for (const clip of clipsOfTrack(data, track.id)) {
      if (clip.kind === 'subtitle' && clipCovers(clip, playheadMs) && (clip.text ?? '').trim()) {
        result.push(clip)
      }
    }
  }
  return result
}

/** 播放头位置上的音频片段（跳过静音/隐藏轨道）：用于全屏预览的音频播放。 */
// eslint-disable-next-line react-refresh/only-export-components -- 与时间线编辑器同源的纯函数
export function audioClipAtPlayhead(data: TimelineData, playheadMs: number): TimelineClip | null {
  for (let index = data.tracks.length - 1; index >= 0; index -= 1) {
    const track = data.tracks[index]
    if (!track.visible || track.muted) continue
    const clips = clipsOfTrack(data, track.id).filter(
      (clip) => clip.kind === 'audio' && clipCovers(clip, playheadMs)
    )
    if (clips.length > 0) return clips[clips.length - 1]
  }
  return null
}

function sourceTimeAt(clip: TimelineClip, playheadMs: number): number {
  return Math.max(0, playheadMs - clip.startMs + clip.inMs)
}

export interface TimelineEditorStageProps {
  projectId: string
  data: TimelineData
  resolution: string
  playheadMs: number
  onSeek: (ms: number) => void
  /** 左侧面板内容：与轨道线连接的引用素材（连线 + 本地/画布导入）。 */
  references: TimelineEditorAsset[]
  mediaTitles: Record<string, string>
  /** 多选素材按顺序落轨：assets 顺序即用户选择顺序；startMs 提供时依次紧挨着摆放。 */
  onAddAssets: (assets: TimelineEditorAsset[], trackId?: string, startMs?: number) => void
  onImportLocal: () => void
  onImportCanvas: () => void
  onExport: () => void
  onClose: () => void
  exporting: boolean
  /** 字幕交互扩展（可选，兼容旧单测最小 props）。 */
  selectedClipId?: string | null
  onAddSubtitle?: (atMs: number) => void
  onUpdateSubtitleText?: (clipId: string, text: string) => void
  onUpdateSubtitleStyle?: (patch: Partial<TimelineSubtitleStyle>) => void
  onRecognizeSubtitles?: (backend: AsrBackendKind) => void
  recognizing?: boolean
  hasUpstreamSubtitles?: boolean
  onImportUpstreamSubtitles?: () => void
}

export function TimelineEditorStage({
  data,
  resolution,
  playheadMs,
  onSeek,
  references,
  mediaTitles,
  onAddAssets,
  onImportLocal,
  onImportCanvas,
  onExport,
  onClose,
  exporting,
  selectedClipId,
  onAddSubtitle,
  onUpdateSubtitleText,
  onUpdateSubtitleStyle,
  onRecognizeSubtitles,
  recognizing = false,
  hasUpstreamSubtitles = false,
  onImportUpstreamSubtitles
}: TimelineEditorStageProps): React.JSX.Element {
  const [filter, setFilter] = useState<BinTab>('all')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const lastClickedRef = useRef<string | null>(null)
  const [playing, setPlaying] = useState(false)
  const [aspect, setAspect] = useState(() => {
    const match = /(\d+)\s*[×xX]\s*(\d+)/.exec(resolution)
    if (!match) return '16:9'
    const w = Number(match[1])
    const h = Number(match[2])
    if (!w || !h) return '16:9'
    if (h > w) return '9:16'
    if (w === h) return '1:1'
    if (Math.abs(w / h - 4 / 3) < 0.08) return '4:3'
    return '16:9'
  })
  const [volume, setVolume] = useState(80)
  const [layout, setLayout] = useState<'left' | 'right' | 'hidden'>('left')
  const [importMenuOpen, setImportMenuOpen] = useState(false)
  const [draggingIds, setDraggingIds] = useState<string[]>([])
  const [ghost, setGhost] = useState<{
    x: number
    y: number
    asset: TimelineEditorAsset
    count: number
  } | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const subtitleCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const [asrBackend, setAsrBackend] = useState<AsrBackendKind>('local')
  const [fonts, setFonts] = useState<FontListItem[]>([])
  const [fontRevision, setFontRevision] = useState(0)

  useEffect(() => {
    let alive = true
    void listAvailableFonts(false, () => {
      if (alive) setFontRevision((v) => v + 1)
    }).then((list) => {
      if (!alive) return
      setFonts(list)
      setFontRevision((v) => v + 1)
    })
    return () => {
      alive = false
    }
  }, [])

  const activeSubtitles = subtitleClipsAtPlayhead(data, playheadMs)
  const subtitleCount = data.clips.filter((c) => c.kind === 'subtitle').length
  const selectedSubtitleClip =
    selectedClipId
      ? data.clips.find((c) => c.id === selectedClipId && c.kind === 'subtitle') ?? null
      : activeSubtitles[0] ?? null
  const currentSubStyle = effectiveSubtitleStyle(data)
  const activePrimaryFont = primaryFontFamily(currentSubStyle.fontFamily).toLowerCase()
  const canvasW = aspect === '9:16' ? 1080 : aspect === '1:1' ? 1080 : aspect === '4:3' ? 1440 : 1920
  const canvasH = aspect === '9:16' ? 1920 : 1080
  const posXPx = Math.round((currentSubStyle.positionX ?? 0.5) * canvasW)
  const posYPx = Math.round(currentSubStyle.positionY * canvasH)
  const maxMarginXPx = Math.round(canvasW * 0.375)
  const minMarginXPx = Math.round(canvasW * 0.02)
  const marginXPx = Math.round(((1 - currentSubStyle.maxWidthRatio) / 2) * canvasW)
  const [showMarginGuides, setShowMarginGuides] = useState(false)

  const [subOverlayBox, setSubOverlayBox] = useState<{
    x: number
    y: number
    width: number
    height: number
  } | null>(null)
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [draggingSub, setDraggingSub] = useState(false)
  const [snappedCenterX, setSnappedCenterX] = useState(false)
  const [editingSubClipId, setEditingSubClipId] = useState<string | null>(null)
  const inlineSubEditorRef = useRef<HTMLTextAreaElement | null>(null)
  const prevSelectedClipIdRef = useRef<string | null>(null)

  // 点击下方轨道中的字幕片段时，自动切到「字幕」Tab 方便直接编辑文案与样式。
  useEffect(() => {
    if (selectedClipId && selectedClipId !== prevSelectedClipIdRef.current) {
      const picked = data.clips.find((c) => c.id === selectedClipId)
      if (picked?.kind === 'subtitle') {
        setFilter('subtitle')
      }
    }
    prevSelectedClipIdRef.current = selectedClipId ?? null
  }, [selectedClipId, data.clips])

  // 打开画面内联字幕编辑框时自动聚焦并自适应高度；若仍是默认占位文案则全选方便直接覆盖。
  useEffect(() => {
    if (!editingSubClipId) return
    const el = inlineSubEditorRef.current
    if (!el) return
    el.focus()
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
    if (el.value === '请输入字幕内容') {
      el.select()
    }
  }, [editingSubClipId])

  const inlineEditingClip = editingSubClipId
    ? data.clips.find((c) => c.id === editingSubClipId && c.kind === 'subtitle') ?? null
    : null

  useEffect(() => {
    const el = stageRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = (): void => {
      const rect = el.getBoundingClientRect()
      setStageSize({ width: rect.width, height: rect.height })
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // 计算 object-fit: contain 后的字幕画布在舞台内的精确投影矩形（保证拖拽 1:1 跟手）。
  const canvasStageRect = (() => {
    if (stageSize.width <= 0 || stageSize.height <= 0) return null
    const scale = Math.min(stageSize.width / canvasW, stageSize.height / canvasH)
    const width = canvasW * scale
    const height = canvasH * scale
    return {
      left: (stageSize.width - width) / 2,
      top: (stageSize.height - height) / 2,
      width,
      height
    }
  })()

  // 原地编辑内容变化时实时贴合文字高度，避免出现多余大框或滚动条。
  useEffect(() => {
    const el = inlineSubEditorRef.current
    if (!el || !inlineEditingClip) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [inlineEditingClip, currentSubStyle.fontSize, currentSubStyle.maxWidthRatio, canvasStageRect?.height])

  // 字幕预览 Canvas：与主进程 @napi-rs/canvas 调用同一份 drawSubtitleOnCanvas，保证字号/换行/位置一致。
  // 正在画面内原地编辑的那条字幕跳过 Canvas 绘制，避免与透明原生输入层重影。
  useEffect(() => {
    const canvas = subtitleCanvasRef.current
    if (!canvas) return
    if (canvas.width !== canvasW) canvas.width = canvasW
    if (canvas.height !== canvasH) canvas.height = canvasH
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, canvasW, canvasH)
    let primaryBox: { x: number; y: number; width: number; height: number } | null = null
    for (const sub of activeSubtitles) {
      const style = effectiveSubtitleStyle(data, sub)
      if (sub.id === editingSubClipId) {
        const measured = layoutSubtitleBlock(
          sub.text || ' ',
          style,
          canvasW,
          canvasH,
          (text, fontCss) => {
            ctx.font = fontCss
            return ctx.measureText(text).width
          }
        )
        if (measured) primaryBox = measured.box
        continue
      }
      const res = drawSubtitleOnCanvas(
        ctx as unknown as SubtitleCanvas2D,
        sub.text ?? '',
        style,
        canvasW,
        canvasH
      )
      if (res && (!primaryBox || sub.id === selectedClipId)) {
        primaryBox = res.box
      }
    }
    setSubOverlayBox(primaryBox)
  }, [activeSubtitles, canvasW, canvasH, data, fontRevision, selectedClipId, editingSubClipId])

  const beginSubtitleDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || !canvasStageRect || !onUpdateSubtitleStyle) return
    event.preventDefault()
    stopEventPropagation(event)
    const targetSub = selectedSubtitleClip ?? activeSubtitles[0] ?? null
    const startClientX = event.clientX
    const startClientY = event.clientY
    const startPosX = currentSubStyle.positionX ?? 0.5
    const startPosY = currentSubStyle.positionY
    const drawnW = Math.max(1, canvasStageRect.width)
    const drawnH = Math.max(1, canvasStageRect.height)
    let moved = false

    const onMove = (moveEvent: PointerEvent): void => {
      const dx = moveEvent.clientX - startClientX
      const dy = moveEvent.clientY - startClientY
      if (!moved && Math.abs(dx) + Math.abs(dy) <= 4) return
      if (!moved) {
        moved = true
        setDraggingSub(true)
        setEditingSubClipId(null)
      }
      let nextX = Math.min(0.98, Math.max(0.02, startPosX + dx / drawnW))
      const nextY = Math.min(0.98, Math.max(0.02, startPosY + dy / drawnH))
      const isCenterSnap = Math.abs(nextX - 0.5) < 0.012
      if (isCenterSnap) nextX = 0.5
      setSnappedCenterX(isCenterSnap)
      onUpdateSubtitleStyle({
        positionX: Number(nextX.toFixed(4)),
        positionY: Number(nextY.toFixed(4))
      })
    }

    const onUp = (): void => {
      setDraggingSub(false)
      setSnappedCenterX(false)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      // 单击（位移 ≤ 4px）直接进入画面内联文字编辑，同时切到「字幕」Tab！
      if (!moved && targetSub) {
        setFilter('subtitle')
        setEditingSubClipId(targetSub.id)
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }
  const ghostRef = useRef<{ x: number; y: number; assets: TimelineEditorAsset[] } | null>(null)
  const playStartedAtRef = useRef(0)
  const playBaseRef = useRef(0)

  const importedAssets = references
  const visible =
    filter === 'all' || filter === 'subtitle'
      ? importedAssets
      : importedAssets.filter((a) => a.kind === filter)
  const totalMs = timelineDurationMs(data)
  const clip = visualClipAtPlayhead(data, playheadMs)
  const previewUrl = clip?.mediaPath ? mediaUrl(clip.mediaPath) : null
  const audioClip = audioClipAtPlayhead(data, playheadMs)
  const audioUrl = audioClip?.mediaPath ? mediaUrl(audioClip.mediaPath) : null
  const aspectRatio = ASPECTS.find((item) => item.id === aspect)?.ratio ?? '16 / 9'

  // 播放推进：以墙钟时间为准，视频只做低频纠偏（避免每帧 seek 造成卡顿）。
  useEffect(() => {
    if (!playing) return
    playStartedAtRef.current = performance.now()
    playBaseRef.current = playheadMs
    let frame = 0
    const tick = (): void => {
      const elapsed = performance.now() - playStartedAtRef.current
      const next = playBaseRef.current + elapsed
      if (next >= totalMs) {
        onSeek(totalMs)
        setPlaying(false)
        return
      }
      onSeek(next)
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
    // playheadMs 只在开始播放时作为基准，否则每次 seek 都会重置计时。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, totalMs])

  useEffect(() => {
    const video = videoRef.current
    if (!video || !clip || clip.kind !== 'video') return
    const target = sourceTimeAt(clip, playheadMs) / 1000
    if (Math.abs(video.currentTime - target) > 0.35) {
      try {
        video.currentTime = target
      } catch {
        // 元数据未就绪时忽略，下一帧再同步。
      }
    }
    if (playing) void video.play().catch(() => undefined)
    else video.pause()
  }, [clip, playheadMs, playing])

  useEffect(() => {
    if (videoRef.current) videoRef.current.volume = volume / 100
    if (audioRef.current) audioRef.current.volume = volume / 100
  }, [volume, previewUrl, audioUrl])

  // 音频轨在全屏预览里也要出声：跟随播放头 seek，播放/暂停与视频一致。
  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !audioClip) return
    const target = sourceTimeAt(audioClip, playheadMs) / 1000
    if (Math.abs(audio.currentTime - target) > 0.35) {
      try {
        audio.currentTime = target
      } catch {
        // 元数据未就绪时忽略，下一次播放头变化再同步。
      }
    }
    if (playing) void audio.play().catch(() => undefined)
    else audio.pause()
  }, [audioClip, playheadMs, playing])

  // ── 多选（保持点击顺序）与长按拖动 ────────────────────────────────
  const orderOf = (id: string): number => selectedIds.indexOf(id)
  const toggleSelect = (event: React.MouseEvent, id: string): void => {
    if (event.shiftKey && lastClickedRef.current) {
      const pool = visible.map((asset) => asset.mediaId)
      const from = pool.indexOf(lastClickedRef.current)
      const to = pool.indexOf(id)
      if (from >= 0 && to >= 0) {
        const range = pool.slice(Math.min(from, to), Math.max(from, to) + 1)
        setSelectedIds((prev) => {
          const next = [...prev]
          for (const item of range) if (!next.includes(item)) next.push(item)
          return next
        })
        return
      }
    }
    if (event.ctrlKey || event.metaKey) {
      setSelectedIds((prev) =>
        prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
      )
      lastClickedRef.current = id
      return
    }
    setSelectedIds([id])
    lastClickedRef.current = id
  }

  const assetsToDrag = (asset: TimelineEditorAsset): TimelineEditorAsset[] => {
    const picked = selectedIds
      .map((id) => importedAssets.find((item) => item.mediaId === id))
      .filter((item): item is TimelineEditorAsset => Boolean(item))
    if (picked.some((item) => item.mediaId === asset.mediaId)) return picked
    return [asset]
  }

  const laneFromPoint = (
    x: number,
    y: number
  ): { trackId: string; startMs: number } | null => {
    const scope = document.querySelector<HTMLElement>('.tl-modal')
    const lanes = Array.from(
      (scope ?? document).querySelectorAll<HTMLElement>('[data-timeline-lane]')
    )
    let element = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-timeline-lane]')
    if (element && scope && !scope.contains(element)) element = null
    // 兜底：落点偏到刻度尺/行间隙时取纵向最近的一条轨道，避免「拖到空白处没反应」。
    if (!element && lanes.length > 0) {
      element = lanes.reduce((best, lane) => {
        const rect = lane.getBoundingClientRect()
        const distance = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0
        const bestRect = best.getBoundingClientRect()
        const bestDistance =
          y < bestRect.top ? bestRect.top - y : y > bestRect.bottom ? y - bestRect.bottom : 0
        return distance < bestDistance ? lane : best
      })
    }
    if (!element) return null
    const trackId = element.dataset.timelineLane ?? ''
    const pps = Number(element.dataset.timelinePps ?? '0')
    if (!trackId || !pps) return null
    const rect = element.getBoundingClientRect()
    const clampedX = Math.min(Math.max(x, rect.left), Math.max(rect.left, rect.right - 1))
    return { trackId, startMs: Math.max(0, Math.round(((clampedX - rect.left) / pps) * 1000)) }
  }

  // 2026-11-03 用户裁决：不再长按等待——按下后直接拖动即可，单击（位移 ≤4px）仍是选中。
  const beginAssetDrag = (event: React.PointerEvent, asset: TimelineEditorAsset): void => {
    if (event.button !== 0) return
    const assetsToDrop = assetsToDrag(asset)
    const origin = { x: event.clientX, y: event.clientY }
    ghostRef.current = { ...origin, assets: assetsToDrop }
    const onMove = (moveEvent: PointerEvent): void => {
      if (!ghostRef.current) return
      const moved =
        Math.abs(moveEvent.clientX - origin.x) + Math.abs(moveEvent.clientY - origin.y) > 4
      const started = document.body.classList.contains('tl-asset-dragging')
      if (!started) {
        if (!moved) return
        if (!selectedIds.includes(asset.mediaId)) {
          setSelectedIds(assetsToDrop.map((item) => item.mediaId))
        }
        setGhost({ x: moveEvent.clientX, y: moveEvent.clientY, asset, count: assetsToDrop.length })
        setDraggingIds(assetsToDrop.map((item) => item.mediaId))
        document.body.classList.add('tl-asset-dragging')
      }
      setGhost((prev) => (prev ? { ...prev, x: moveEvent.clientX, y: moveEvent.clientY } : prev))
    }
    const onUp = (upEvent: PointerEvent): void => {
      const dropping = ghostRef.current && document.body.classList.contains('tl-asset-dragging')
      if (dropping) {
        const target = laneFromPoint(upEvent.clientX, upEvent.clientY)
        if (target) {
          onAddAssets(ghostRef.current!.assets, target.trackId, target.startMs)
          setSelectedIds([])
        } else {
          toast('没放到轨道上：请把素材拖到下方时间轴的空白处')
        }
      }
      ghostRef.current = null
      setGhost(null)
      setDraggingIds([])
      document.body.classList.remove('tl-asset-dragging')
      cleanup()
    }
    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  return (
    <div className={`tl-editor is-aspect-${aspect.replace(':', '-')}`}>
      <header className="tl-editor-head">
        <span className="tl-editor-brand">
          <span className="tl-editor-glyph">
            <Icon name="timeline" size={16} />
          </span>
          <strong>轨道线</strong>
          <span className="tl-editor-meta">
            {data.tracks.length} 条轨道 · {data.clips.length} 个片段 · {formatTimecode(totalMs)}
          </span>
        </span>
        <span className="tl-editor-actions">
          <button
            type="button"
            className="tl-editor-layout"
            data-node-pointer="control"
            data-layout={layout}
            title="切换布局：素材库在左 / 在右 / 收起"
            aria-label="切换布局"
            onClick={() =>
              setLayout((value) => (value === 'left' ? 'right' : value === 'right' ? 'hidden' : 'left'))
            }
          >
            <Icon name="layers" size={13} />
            {layout === 'left' ? '素材在左' : layout === 'right' ? '素材在右' : '素材收起'}
          </button>
          <button
            type="button"
            className="tl-editor-export"
            data-node-pointer="control"
            disabled={exporting || data.clips.length === 0}
            onClick={onExport}
          >
            <Icon name="download" size={14} />
            {exporting ? '合成中…' : '导出成片'}
          </button>
          <button
            type="button"
            className="tl-editor-close"
            data-node-pointer="control"
            aria-label="返回画布"
            title="返回画布（Esc）"
            onClick={onClose}
          >
            <Icon name="arrow-left" size={14} />
            <span>返回画布</span>
          </button>
        </span>
      </header>

      <div
        className={`tl-editor-main is-bin-${layout}`}
      >
        <aside className="tl-bin" aria-label="素材与字幕" data-selected-ids={selectedIds.join(',')}>
          <div className="tl-bin-filters">
            <div className="tl-bin-filter-group" role="tablist" aria-label="素材与字幕分类">
              {FILTERS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={filter === item.id}
                  className={filter === item.id ? 'active' : ''}
                  data-node-pointer="control"
                  onClick={() => {
                    setFilter(item.id)
                    setImportMenuOpen(false)
                  }}
                >
                  <span>{item.label}</span>
                  {item.id === 'subtitle' && subtitleCount > 0 ? (
                    <span className="tl-bin-tab-dot" aria-hidden="true" />
                  ) : null}
                </button>
              ))}
            </div>
            {filter !== 'subtitle' ? (
              <div className="tl-bin-import-wrap">
                <button
                  type="button"
                  className="tl-bin-import"
                  data-node-pointer="control"
                  aria-expanded={importMenuOpen}
                  onPointerDown={(event) => stopEventPropagation(event)}
                  onClick={() => setImportMenuOpen((open) => !open)}
                >
                  <Icon name="add" size={12} />
                  导入
                </button>
                {importMenuOpen ? (
                  <div className="tl-import-menu" role="menu" data-node-pointer="control">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setImportMenuOpen(false)
                        onImportLocal()
                      }}
                    >
                      从本地导入
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setImportMenuOpen(false)
                        onImportCanvas()
                      }}
                    >
                      从画布导入
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {filter === 'subtitle' ? (
            <div
              className="tl-sub-panel scrollbar-hidden"
              aria-label="字幕设置与语音识别"
              data-node-pointer="control"
            >
              <div className="tl-sub-card">
                {onRecognizeSubtitles && (
                  <div className="tl-sub-engine-row">
                    <span className="tl-sub-card-title">语音引擎</span>
                    <div className="tl-sub-segmented" role="group" aria-label="语音识别引擎">
                      <button
                        type="button"
                        className={asrBackend === 'local' ? 'is-active' : ''}
                        onClick={() => setAsrBackend('local')}
                      >
                        本地 SenseVoice
                      </button>
                      <button
                        type="button"
                        className={asrBackend === 'volc-flash' ? 'is-active' : ''}
                        onClick={() => setAsrBackend('volc-flash')}
                      >
                        火山极速版
                      </button>
                    </div>
                  </div>
                )}
                <div className="tl-sub-action-row">
                  {onRecognizeSubtitles && (
                    <button
                      type="button"
                      className="tl-sub-btn primary is-grow"
                      disabled={recognizing}
                      onClick={() => onRecognizeSubtitles(asrBackend)}
                    >
                      <Icon name="asr-subtitle" size={14} />
                      <span>{recognizing ? '识别中…' : '语音识别字幕'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="tl-sub-btn"
                    title="在当前播放头位置添加一条字幕"
                    onClick={() => onAddSubtitle?.(playheadMs)}
                  >
                    + 加字幕
                  </button>
                  {hasUpstreamSubtitles && onImportUpstreamSubtitles && (
                    <button
                      type="button"
                      className="tl-sub-btn"
                      title="同步上游连线字幕到轨道"
                      onClick={onImportUpstreamSubtitles}
                    >
                      同步上游
                    </button>
                  )}
                </div>
              </div>

              <div className="tl-sub-card">
                <div className="tl-sub-card-head">
                  <span className="tl-sub-card-title is-dot">当前字幕段</span>
                  {selectedSubtitleClip && (
                    <span className="tl-sub-time-pill">
                      {formatSubTime(selectedSubtitleClip.startMs)} —{' '}
                      {formatSubTime(selectedSubtitleClip.startMs + selectedSubtitleClip.durationMs)}
                    </span>
                  )}
                </div>
                {selectedSubtitleClip ? (
                  <>
                    <textarea
                      className="tl-sub-textarea scrollbar-hidden"
                      rows={2}
                      placeholder="输入当前字幕文案（按字号自动换行排版）"
                      value={selectedSubtitleClip.text ?? ''}
                      onKeyDown={(e) => e.stopPropagation()}
                      onFocus={(e) => {
                        if (e.currentTarget.value === '请输入字幕内容') {
                          e.currentTarget.select()
                        }
                      }}
                      onChange={(e) =>
                        onUpdateSubtitleText?.(selectedSubtitleClip.id, e.target.value)
                      }
                    />
                    <div className="tl-sub-card-foot">
                      <span>按字号自动换行排版</span>
                      <span className="tl-sub-mono">{(selectedSubtitleClip.text ?? '').length} 字</span>
                    </div>
                  </>
                ) : (
                  <p className="tl-sub-empty-hint">
                    点击下方字幕条，或将播放头移至字幕区间即可编辑文案。
                  </p>
                )}
              </div>

              <div className="tl-sub-card">
                <div className="tl-sub-card-head">
                  <span className="tl-sub-card-title">字体选择</span>
                  <button
                    type="button"
                    className="tl-sub-link-btn"
                    onClick={async () => {
                      const imported = await importLocalFont()
                      if (!imported) return
                      const refreshed = await listAvailableFonts(true)
                      if (typeof document !== 'undefined' && document.fonts?.ready) {
                        await document.fonts.ready.catch(() => undefined)
                      }
                      setFonts(refreshed)
                      setFontRevision((v) => v + 1)
                      onUpdateSubtitleStyle?.({ fontFamily: imported.family })
                      toast(`已导入字体「${imported.family}」`)
                    }}
                  >
                    + 导入本地字体
                  </button>
                </div>
                <div className="tl-sub-font-grid scrollbar-hidden">
                  {fonts.map((font) => {
                    const meta = formatFontCardMeta(font)
                    const active = activePrimaryFont === font.family.toLowerCase()
                    return (
                      <button
                        key={`${font.source}-${font.family}`}
                        type="button"
                        className={`tl-sub-font-card${active ? ' is-active' : ''}`}
                        title={font.label}
                        onClick={() => onUpdateSubtitleStyle?.({ fontFamily: font.family })}
                      >
                        <span
                          className="tl-sub-font-name"
                          style={{ fontFamily: `"${font.family}", sans-serif` }}
                        >
                          {meta.title}
                        </span>
                        <span className="tl-sub-font-meta">{meta.subtitle}</span>
                        {active ? <span className="tl-sub-font-check">✓</span> : null}
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="tl-sub-card">
                <div className="tl-sub-card-head">
                  <span className="tl-sub-card-title">花字样式预设</span>
                  <span className="tl-sub-card-sub">一键套用</span>
                </div>
                <div className="tl-sub-preset-cards">
                  {SUBTITLE_STYLE_PRESETS.map((preset) => {
                    const meta = PRESET_CARD_META[preset.id] ?? { short: preset.label, sub: '' }
                    const active = isPresetActive(currentSubStyle, preset.patch)
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`tl-sub-preset-card is-${preset.id}${active ? ' is-active' : ''}`}
                        title={preset.label}
                        onClick={() => onUpdateSubtitleStyle?.(preset.patch)}
                      >
                        <span className="tl-sub-preset-sample">{meta.short}</span>
                        <span className="tl-sub-preset-sub">{meta.sub}</span>
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="tl-sub-card">
                <div className="tl-sub-card-head">
                  <span className="tl-sub-card-title">排版参数</span>
                </div>
                <label className="tl-sub-slider">
                  <span className="tl-sub-slider-head">
                    <span>字号大小</span>
                    <span className="tl-sub-mono">{currentSubStyle.fontSize} px</span>
                  </span>
                  <input
                    type="range"
                    min={20}
                    max={110}
                    step={2}
                    value={currentSubStyle.fontSize}
                    onChange={(e) => onUpdateSubtitleStyle?.({ fontSize: Number(e.target.value) })}
                  />
                </label>

                <div className="tl-sub-xy-block">
                  <div className="tl-sub-slider-head">
                    <span>位置坐标</span>
                    <button
                      type="button"
                      className="tl-sub-link-btn"
                      onClick={() => onUpdateSubtitleStyle?.({ positionX: 0.5, positionY: 0.86 })}
                    >
                      重置居中
                    </button>
                  </div>
                  <div className="tl-sub-xy-grid">
                    <label className="tl-sub-xy-field">
                      <span className="tl-sub-xy-axis">X</span>
                      <input
                        type="number"
                        aria-label="字幕 X 轴像素位置"
                        min={0}
                        max={canvasW}
                        step={1}
                        value={posXPx}
                        onChange={(e) => {
                          const v = Number(e.target.value)
                          if (!Number.isFinite(v)) return
                          const clamped = Math.min(canvasW, Math.max(0, v))
                          onUpdateSubtitleStyle?.({
                            positionX: Number(Math.min(0.98, Math.max(0.02, clamped / canvasW)).toFixed(4))
                          })
                        }}
                      />
                      <span className="tl-sub-xy-unit">px</span>
                    </label>
                    <label className="tl-sub-xy-field">
                      <span className="tl-sub-xy-axis">Y</span>
                      <input
                        type="number"
                        aria-label="字幕 Y 轴像素位置"
                        min={0}
                        max={canvasH}
                        step={1}
                        value={posYPx}
                        onKeyDown={(e) => e.stopPropagation()}
                        onChange={(e) => {
                          const v = Number(e.target.value)
                          if (!Number.isFinite(v)) return
                          const clamped = Math.min(canvasH, Math.max(0, v))
                          onUpdateSubtitleStyle?.({
                            positionY: Number(Math.min(0.98, Math.max(0.02, clamped / canvasH)).toFixed(4))
                          })
                        }}
                      />
                      <span className="tl-sub-xy-unit">px</span>
                    </label>
                  </div>
                </div>

                <div className="tl-sub-margin-block">
                  <div className="tl-sub-slider-head">
                    <span>左右留白</span>
                    <label className="tl-sub-margin-num">
                      <input
                        type="number"
                        aria-label="字幕左右留白像素"
                        min={minMarginXPx}
                        max={maxMarginXPx}
                        step={4}
                        value={marginXPx}
                        onFocus={() => setShowMarginGuides(true)}
                        onBlur={() => setShowMarginGuides(false)}
                        onKeyDown={(e) => e.stopPropagation()}
                        onChange={(e) => {
                          const v = Number(e.target.value)
                          if (!Number.isFinite(v)) return
                          const clamped = Math.min(maxMarginXPx, Math.max(minMarginXPx, v))
                          const ratio = Math.min(0.96, Math.max(0.25, 1 - (2 * clamped) / canvasW))
                          onUpdateSubtitleStyle?.({ maxWidthRatio: Number(ratio.toFixed(4)) })
                        }}
                      />
                      <span className="tl-sub-xy-unit">px</span>
                    </label>
                  </div>
                  <input
                    type="range"
                    aria-label="调整字幕左右留白"
                    min={minMarginXPx}
                    max={maxMarginXPx}
                    step={4}
                    value={marginXPx}
                    onPointerDown={() => setShowMarginGuides(true)}
                    onPointerUp={() => setShowMarginGuides(false)}
                    onBlur={() => setShowMarginGuides(false)}
                    onChange={(e) => {
                      const clamped = Math.min(maxMarginXPx, Math.max(minMarginXPx, Number(e.target.value)))
                      const ratio = Math.min(0.96, Math.max(0.25, 1 - (2 * clamped) / canvasW))
                      onUpdateSubtitleStyle?.({ maxWidthRatio: Number(ratio.toFixed(4)) })
                    }}
                  />
                </div>

                <label className="tl-sub-slider">
                  <span className="tl-sub-slider-head">
                    <span>描边粗细</span>
                    <span className="tl-sub-mono">{currentSubStyle.strokeWidth} px</span>
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={10}
                    step={1}
                    value={currentSubStyle.strokeWidth}
                    onChange={(e) =>
                      onUpdateSubtitleStyle?.({ strokeWidth: Number(e.target.value) })
                    }
                  />
                </label>

                <label className="tl-sub-toggle-row">
                  <span>字幕底框（半透明遮罩）</span>
                  <input
                    type="checkbox"
                    className="tl-sub-switch"
                    checked={currentSubStyle.bgEnabled}
                    onChange={(e) => onUpdateSubtitleStyle?.({ bgEnabled: e.target.checked })}
                  />
                </label>
              </div>
            </div>
          ) : (
            <div className="tl-bin-grid">
            {visible.length === 0 ? (
              <p className="tl-bin-empty">
                还没有引用素材：先点「导入」添加，再直接拖到轨道
              </p>
            ) : (
              visible.map((asset) => {
                const order = orderOf(asset.mediaId)
                return (
                  <button
                    key={`${asset.mediaId}-${asset.mediaPath}`}
                    type="button"
                    className={`tl-asset is-${asset.kind}${order >= 0 ? ' is-selected' : ''}${draggingIds.includes(asset.mediaId) ? ' is-dragging' : ''}`}
                    data-media-id={asset.mediaId}
                    data-node-pointer="control"
                    onPointerDown={(event) => {
                      stopEventPropagation(event)
                      beginAssetDrag(event, asset)
                    }}
                    onClick={(event) => {
                      event.stopPropagation()
                      toggleSelect(event, asset.mediaId)
                    }}
                  >
                    {order >= 0 ? <span className="tl-asset-order">{order + 1}</span> : null}
                    <span className="tl-asset-thumb">
                      {asset.kind === 'image' ? (
                        <img src={mediaUrl(asset.mediaPath)} alt="" draggable={false} />
                      ) : asset.kind === 'video' ? (
                        <VideoThumb path={asset.mediaPath} />
                      ) : (
                        <Icon name="audio" size={18} />
                      )}
                      <span className="tl-asset-kind">{KIND_LABEL[asset.kind]}</span>
                      {typeof asset.durationMs === 'number' ? (
                        <span className="tl-asset-duration">{formatTimecode(asset.durationMs)}</span>
                      ) : null}
                    </span>
                    <span className="tl-asset-name">{mediaTitles[asset.mediaId] ?? asset.name}</span>
                  </button>
                )
              })
            )}
          </div>
          )}
        </aside>

        <section className="tl-preview" aria-label="成片预览">
          <div className="tl-preview-stage">
            <div className="tl-preview-frame" style={{ aspectRatio }} ref={stageRef}>
              {previewUrl && clip ? (
                clip.kind === 'image' ? (
                  <img
                    className="tl-preview-media"
                    src={previewUrl}
                    alt="预览画面"
                    draggable={false}
                  />
                ) : (
                  <video
                    ref={videoRef}
                    className="tl-preview-media"
                    src={previewUrl}
                    playsInline
                    preload="auto"
                  />
                )
              ) : audioClip && audioUrl ? (
                <div className="tl-preview-audio" aria-label="音频预览">
                  <span className="tl-preview-audio-icon">
                    <Icon name="audio" size={30} />
                  </span>
                  <span className="tl-preview-audio-name">{audioClip.name}</span>
                  <span className="tl-preview-audio-hint">音频轨 · 播放时出声</span>
                </div>
              ) : (
                <p className="tl-preview-empty">没有媒体可供预览</p>
              )}
              <audio ref={audioRef} src={audioUrl ?? undefined} preload="auto" hidden />
              <canvas
                ref={subtitleCanvasRef}
                className="tl-preview-subtitle-canvas"
                aria-hidden="true"
              />
              {canvasStageRect &&
                (showMarginGuides || inlineEditingClip || (subOverlayBox && activeSubtitles.length > 0)) && (
                  <div
                    className="tl-sub-drag-layer"
                    style={{
                      left: canvasStageRect.left,
                      top: canvasStageRect.top,
                      width: canvasStageRect.width,
                      height: canvasStageRect.height
                    }}
                  >
                    {showMarginGuides && (
                      <>
                        <div
                          className="tl-sub-margin-guide"
                          style={{ left: `${((1 - currentSubStyle.maxWidthRatio) / 2) * 100}%` }}
                          aria-hidden="true"
                        />
                        <div
                          className="tl-sub-margin-guide"
                          style={{ right: `${((1 - currentSubStyle.maxWidthRatio) / 2) * 100}%` }}
                          aria-hidden="true"
                        />
                      </>
                    )}
                    {snappedCenterX && <div className="tl-sub-snap-guide-x" aria-hidden="true" />}
                    {inlineEditingClip ? (() => {
                      const stageScale = canvasStageRect.height / 1080
                      const liveFontSize = Math.max(10, currentSubStyle.fontSize * stageScale)
                      const liveStroke = Math.max(0, currentSubStyle.strokeWidth * stageScale)
                      const padX = Math.max(4, Math.round(liveFontSize * 0.42))
                      const padY = Math.max(2, Math.round(liveFontSize * 0.24))
                      const strokeShadow =
                        liveStroke > 0
                          ? `0 0 ${Math.max(1, Math.round(liveStroke * 1.4))}px ${currentSubStyle.strokeColor}, 0 1px ${Math.max(1, Math.round(liveStroke))}px ${currentSubStyle.strokeColor}`
                          : 'none'
                      const bgCss = currentSubStyle.bgEnabled
                        ? currentSubStyle.bgColor
                        : 'transparent'
                      const boxLeftPct = Math.max(
                        4,
                        Math.min(
                          96,
                          subOverlayBox
                            ? ((subOverlayBox.x + subOverlayBox.width / 2) / canvasW) * 100
                            : (currentSubStyle.positionX ?? 0.5) * 100
                        )
                      )
                      const boxTopPct = Math.max(
                        6,
                        Math.min(
                          94,
                          subOverlayBox
                            ? ((subOverlayBox.y + subOverlayBox.height / 2) / canvasH) * 100
                            : currentSubStyle.positionY * 100
                        )
                      )
                      const maxBoxPct = currentSubStyle.maxWidthRatio * 100
                      const tightWidthPct = subOverlayBox
                        ? Math.min(maxBoxPct, Math.max((subOverlayBox.width / canvasW) * 100 + 2.5, 10))
                        : Math.min(maxBoxPct, 22)
                      return (
                        <textarea
                          ref={inlineSubEditorRef}
                          className="tl-sub-inline-editor scrollbar-hidden"
                          data-node-pointer="control"
                          data-tl-sub-inline-edit="true"
                          rows={1}
                          placeholder="输入字幕…"
                          value={inlineEditingClip.text ?? ''}
                          style={{
                            left: `${boxLeftPct}%`,
                            top: `${boxTopPct}%`,
                            width: `${tightWidthPct}%`,
                            padding: `${padY}px ${padX}px`,
                            fontFamily: currentSubStyle.fontFamily,
                            fontSize: `${liveFontSize}px`,
                            fontWeight: currentSubStyle.fontWeight === 'bold' ? 700 : 400,
                            lineHeight: currentSubStyle.lineHeight,
                            color: currentSubStyle.color,
                            textAlign: currentSubStyle.align,
                            textShadow: strokeShadow,
                            background: bgCss,
                            borderRadius: `${Math.round(currentSubStyle.bgRadius * stageScale)}px`
                          }}
                          onPointerDown={(e) => stopEventPropagation(e)}
                          onKeyDown={(e) => {
                            e.stopPropagation()
                            if (e.key === 'Escape') {
                              e.preventDefault()
                              setEditingSubClipId(null)
                            }
                          }}
                          onBlur={() => setEditingSubClipId(null)}
                          onChange={(e) =>
                            onUpdateSubtitleText?.(inlineEditingClip.id, e.target.value)
                          }
                        />
                      )
                    })() : subOverlayBox && activeSubtitles.length > 0 ? (
                      <div
                        className={`tl-sub-drag-box${draggingSub ? ' is-dragging' : ''}`}
                        data-node-pointer="control"
                        aria-label="编辑或拖动字幕"
                        style={{
                          left: `${(subOverlayBox.x / canvasW) * 100}%`,
                          top: `${(subOverlayBox.y / canvasH) * 100}%`,
                          width: `${(subOverlayBox.width / canvasW) * 100}%`,
                          height: `${(subOverlayBox.height / canvasH) * 100}%`
                        }}
                        onPointerDown={beginSubtitleDrag}
                      />
                    ) : null}
                  </div>
                )}
            </div>
            <span className="tl-preview-badge">{resolution}</span>
          </div>
          {/* 播放条独立占位在视频下方（2026-11-03 用户裁决：不要浮在画面上挡住视频） */}
          <div className="tl-transport">
              <button
                type="button"
                className="tl-transport-play"
                data-node-pointer="control"
                title={playing ? '暂停' : '播放'}
                aria-label={playing ? '暂停' : '播放'}
                onClick={() => {
                  if (totalMs === 0) return
                  if (!playing && playheadMs >= totalMs) onSeek(0)
                  setPlaying((value) => !value)
                }}
              >
                <Icon name={playing ? 'pause' : 'play'} size={14} />
              </button>
              <span className="tl-transport-time">
                {formatClock(playheadMs)}
                <i>/</i>
                {formatClock(totalMs)}
              </span>
              <span className="tl-transport-spacer" />
              <label className="tl-transport-ratio" title="预览比例（只影响预览，不影响成片）">
                <Icon name="rectangle" size={12} />
                <select
                  aria-label="预览比例"
                  data-node-pointer="control"
                  value={aspect}
                  onChange={(event) => setAspect(event.target.value)}
                >
                  {ASPECTS.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
              <span className="tl-transport-volume">
                <Icon name={volume === 0 ? 'volume-off' : 'volume'} size={13} />
                <input
                  type="range"
                  aria-label="预览音量"
                  data-node-pointer="control"
                  min={0}
                  max={100}
                  step={5}
                  value={volume}
                  onChange={(event) => setVolume(Number(event.target.value))}
                />
              </span>
              <button
                type="button"
                className="tl-transport-btn"
                data-node-pointer="control"
                title="全屏播放预览"
                aria-label="全屏播放预览"
                onClick={() => {
                  const host = stageRef.current
                  if (!host) return
                  if (document.fullscreenElement) void document.exitFullscreen()
                  else void host.requestFullscreen?.().catch(() => undefined)
                }}
              >
                <Icon name="fullscreen" size={13} />
              </button>
          </div>
        </section>
      </div>

      {ghost
        ? createPortal(
            <div
              className="tl-asset-ghost"
              style={{ left: ghost.x, top: ghost.y }}
              aria-hidden="true"
            >
              <span className="tl-asset-ghost-thumb">
                {ghost.asset.kind === 'image' ? (
                  <img src={mediaUrl(ghost.asset.mediaPath)} alt="" draggable={false} />
                ) : ghost.asset.kind === 'video' ? (
                  <VideoThumb path={ghost.asset.mediaPath} />
                ) : (
                  <Icon name="audio" size={16} />
                )}
              </span>
              <span className="tl-asset-ghost-name">{ghost.asset.name}</span>
              {ghost.count > 1 ? (
                <span className="tl-asset-ghost-count">{ghost.count}</span>
              ) : null}
            </div>,
            document.body
          )
        : null}
    </div>
  )
}
