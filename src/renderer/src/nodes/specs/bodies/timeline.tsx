import { RangeInput } from '../../../components/RangeInput'
import { useDesktopWorkbenchFullscreen } from '../../../canvas/use-desktop-workbench-fullscreen'
// 时间线节点 Body（M2）
//
// 交互契约（NODE_UI_STANDARD §19）：
// - 刻度尺、片段条、片段裁剪手柄、轨道头按钮是「实际控件」，标 data-node-pointer="control"，
//   指针归它们自己；卡片内其它空白不拦截，仍可单击选中、按住拖动整张卡片。
// - 拖动片段走 window 级 pointermove + 本地预览状态，**拖动过程中不写 tldraw 文档**，
//   松手时一次性提交并 markUndoPoint —— 一次拖动 = 一步撤销，也不会逐帧重排整卡。
// - 删除/分割是离散操作，每次各自形成一步撤销。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useEditor, useValue } from 'tldraw'
import {
  TIMELINE_LIMITS,
  addClip,
  addReferences,
  addSubtitleClip,
  addSubtitleClipsFromSchema,
  addTrack,
  clipEndMs,
  clipsOfTrack,
  createEmptyTimeline,
  findClip,
  formatTimecode,
  freeStartMsFor,
  moveClip,
  moveTrack,
  normalizeSubtitleStyle,
  overlappingClips,
  parseTimeline,
  removeClip,
  removeReference,
  removeTrack,
  resolveMoveStartMs,
  rulerStepMs,
  snapDropStartMs,
  resolveClipDurationMs,
  serializeTimeline,
  splitClip,
  splitClipKeep,
  timelineDurationMs,
  visibleTimelineDurationMs,
  trimClip,
  updateSubtitleClipText,
  updateTimelineSubtitleStyle,
  type AddClipInput,
  type TimelineClip,
  type TimelineClipKind,
  type TimelineData,
  type TimelineMediaKind,
  type TimelineSubtitleStyle
} from '@shared/timeline'
import { readTimelineRenderConfig } from '@shared/engine/executors/timeline'
import { timelineAsrClips, timelineSubtitleOffsets } from '@shared/timeline-playback'
import type { AsrBackendKind } from '@shared/contracts'
import type { VoiceSubtitlePayload } from '@shared/subtitle-segmenter'
import { validateNodeSchema } from '@shared/node-schemas'
import { TIMELINE_UI } from '../../../canvas/node-ui-tokens'
import { ModalShell } from '../../../components/ModalShell'
import { reportCanvasFailure } from '../../../canvas/canvas-diagnostics'
import { nodeLifetime } from '../../../engine/node-lifetime'
import { useConfirmStore } from '../../../stores/confirm'
import { markUndoPoint } from '../../../canvas/history'
import { readConnectedNodeInputs } from '../../../canvas/graph'
import { ReferenceRemoveButton } from '../../../canvas/ReferenceRemoveButton'
import { removeNodeReferences, useCanRemoveReferences } from '../../../canvas/reference-actions'
import type { NodeValue } from '@shared/engine/values'
import type { NodeBodyProps } from '../../registry'
import { mediaUrl } from '../../registry'
import { Icon } from '../../../components/Icon'
import { toast } from '../../../stores/toast'
import { useAppStore } from '../../../stores/app'
import { useMediaStore } from '../../../stores/media'
import { useGatewayStore } from '../../../stores/gateway'
import { runNodeManually } from '../../../engine/executor'
import { guiWorkflowInputOptions } from '../../../stores/workflowInput'
import { VideoThumb } from './media-thumbnail'
import { TimelineEditorStage, type BinTab } from './timeline-editor'
import {
  TIMELINE_ASSET_DRAG_TYPE,
  parseTimelineAssetPayload,
  type TimelineEditorAsset
} from './timeline-editor-shared'
import {
  primaryTimelinePointer,
  timelineDropTarget,
  timelineScale,
  timelineTimeMs,
  useTimelineGesture
} from './timeline-interaction'
import './timeline.css'

/** 主进程探测接口（M3 接线后可用）；未接线时返回 null，调用方按未知时长处理。 */
interface MediaProbeBridge {
  probeMediaMetadata?: (input: { projectId: string; mediaId: string }) => Promise<{
    ok: boolean
    data?: {
      kind: string
      durationMs: number | null
      width: number | null
      height: number | null
    }
    error?: { code?: string; message: string }
  }>
}

function probeBridge(): MediaProbeBridge {
  return window.api as unknown as MediaProbeBridge
}

const CLIP_KIND_LABEL: Record<TimelineClipKind, string> = {
  video: '视频',
  image: '图片',
  audio: '音频',
  subtitle: '字幕'
}

const CLIP_KIND_ICON: Record<TimelineClipKind, 'video' | 'image' | 'audio' | 'asr-subtitle'> = {
  video: 'video',
  image: 'image',
  audio: 'audio',
  subtitle: 'asr-subtitle'
}

/** 素材种类：优先用库里的 kind，缺失时按 mime 兜底。 */
function assetKind(asset: { kind?: string; mime?: string }): TimelineMediaKind | null {
  if (asset.kind === 'image' || asset.kind === 'video' || asset.kind === 'audio') return asset.kind
  const mime = asset.mime ?? ''
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  return null
}

/** 只有媒体类 NodeValue 能落到引用素材池；字幕 JSON 走专门的 in-subtitle 读取。 */
function mediaValueOf(
  value: NodeValue | null
): { kind: TimelineMediaKind; mediaId: string; mediaPath: string; name?: string } | null {
  if (!value) return null
  if (value.kind === 'image' || value.kind === 'video' || value.kind === 'audio') {
    return {
      kind: value.kind,
      mediaId: value.mediaId,
      mediaPath: value.mediaPath,
      ...(value.name ? { name: value.name } : {})
    }
  }
  return null
}

interface DragState {
  clipId: string
  mode: 'move' | 'start' | 'end'
  pointerStartX: number
  original: TimelineClip
  trackId: string
  startMs: number
  durationMs: number
  inMs: number
}

interface SurfaceProps {
  data: TimelineData
  selectedClipId: string | null
  onSelectClip: (clipId: string | null) => void
  playheadMs: number
  onSeek: (ms: number) => void
  pixelsPerSecond: number
  onZoom: (next: number) => void
  onCommit: (next: TimelineData, label: string) => void
  onAddMedia: (trackId: string) => void
  /** 从素材库拖到轨道：由调用方按落点时间插入片段。 */
  onDropAsset?: (asset: TimelineEditorAsset, trackId: string, startMs: number) => void
  onSplit: () => void
  /** 向左分割（保留左边）/ 向右分割（保留右边）。 */
  onSplitKeep: (side: 'left' | 'right') => void
  onDeleteClip: () => void
  /** 撤销 / 重做（走画布历史）。 */
  onUndo: () => void
  onRedo: () => void
  /** 自动吸附：默认开启，拖动/裁剪时贴合相邻片段边缘与播放头。 */
  snapEnabled: boolean
  onToggleSnap: () => void
  /** 媒体 id → 画布节点标题：视频/图片改名后，轨道片段与引用条同步显示新名字。 */
  mediaTitles: Record<string, string>
  onToggleFullscreen?: () => void
  fullscreen?: boolean
}

function TimelineSurface({
  data,
  selectedClipId,
  onSelectClip,
  playheadMs,
  onSeek,
  pixelsPerSecond,
  onZoom,
  onCommit,
  onAddMedia,
  onDropAsset,
  onSplit,
  onSplitKeep,
  onDeleteClip,
  onUndo,
  onRedo,
  snapEnabled,
  onToggleSnap,
  onToggleFullscreen,
  mediaTitles,
  fullscreen = false
}: SurfaceProps): React.JSX.Element {
  const beginGesture = useTimelineGesture()
  const [drag, setDrag] = useState<DragState | null>(null)
  const [trackDrag, setTrackDrag] = useState<{
    trackId: string
    from: number
    to: number
  } | null>(null)
  const pxPerMs = pixelsPerSecond / 1000
  // 缩放：按钮按倍数微调，Ctrl/⌘+滚轮按 1.12 倍细调，范围见 TIMELINE_UI。
  const ZOOM_BUTTON_FACTOR = 1.3
  const ZOOM_WHEEL_FACTOR = 1.12
  const minZoom = TIMELINE_UI.pixelsPerSecondMin
  const maxZoom = TIMELINE_UI.pixelsPerSecondMax
  const zoomSpan = maxZoom / minZoom
  // Match the multiplicative buttons and wheel with equal slider travel per zoom ratio.
  const zoomPosition = Math.round(100 * Math.log(pixelsPerSecond / minZoom) / Math.log(zoomSpan))
  const clampZoom = (value: number): number =>
    Math.min(maxZoom, Math.max(minZoom, Math.round(value * 10) / 10))
  const tracks = useMemo(
    () => data.tracks.map((track) => ({ track, clips: clipsOfTrack(data, track.id) })),
    [data]
  )
  const durationMs = useMemo(() => timelineDurationMs(data), [data])
  const playableMs = useMemo(() => visibleTimelineDurationMs(data), [data])
  // 时间轴宽度跟随卡片可用宽度：横向拉宽时逐步显示后面的时间，而不是留一片空白；
  // 只有内容比视口长时才出现横向滚动。
  const [viewportWidth, setViewportWidth] = useState(0)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const host = scrollRef.current
    if (!host) return
    const update = (): void => setViewportWidth(host.clientWidth)
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(host)
    return () => observer.disconnect()
  }, [])
  const laneViewport = Math.max(240, viewportWidth - TIMELINE_UI.trackHeaderWidth)
  const naturalWidth = Math.round((durationMs + TIMELINE_UI.tailPaddingMs) * pxPerMs)
  const contentWidth = Math.max(320, laneViewport, naturalWidth)
  const visibleMs = contentWidth / pxPerMs
  // 超长历史工程不能按毫秒展开数百万个刻度。按整数倍稀释，保持时间映射不变。
  const step = rulerStepMs(pixelsPerSecond)
  const stepMs = step * Math.max(1, Math.ceil(visibleMs / step / 4096))
  const ticks = useMemo(() => {
    const list: number[] = []
    for (let t = 0; t <= visibleMs; t += stepMs) list.push(t)
    return list
  }, [visibleMs, stepMs])

  const clientXToMs = (clientX: number, lane: HTMLElement): number => {
    return timelineTimeMs(lane, clientX, pixelsPerSecond)
  }
  const laneRef = useRef<HTMLDivElement | null>(null)

  // 自动吸附：把拖动/裁剪的目标时间吸到「同轨相邻片段边缘、时间线起点、播放头」。
  // 阈值按像素算（12px）；拖动整段时起点或末端都会参与吸附，重叠时直接贴到最近边缘。
  const SNAP_PX = 12
  const snapPointsFor = (trackId: string, clipId: string): number[] => {
    const points = [0, playheadMs]
    for (const clip of clipsOfTrack(data, trackId)) {
      if (clip.id === clipId) continue
      points.push(clip.startMs, clip.startMs + clip.durationMs)
    }
    return points
  }
  const snapMs = (value: number, points: number[]): number => {
    const threshold = SNAP_PX / pxPerMs
    let best: number | null = null
    for (const point of points) {
      if (Math.abs(point - value) > threshold) continue
      if (best === null || Math.abs(point - value) < Math.abs(best - value)) best = point
    }
    return best === null ? value : Math.max(0, Math.round(best))
  }

  // 所有拖动只提交一次，取消或移出本时间轴不写文档。
  const beginClipDrag = (
    event: React.PointerEvent,
    clip: TimelineClip,
    mode: DragState['mode']
  ): void => {
    if (!primaryTimelinePointer(event)) return
    event.stopPropagation()
    event.preventDefault()
    // 关闭全屏或点过工具条时，焦点可能还留在按钮上；此时 Delete 会被控件保护吞掉。
    event.currentTarget.closest<HTMLElement>('.tl-clip')?.focus({ preventScroll: true })
    onSelectClip(clip.id)
    if (data.tracks.find((track) => track.id === clip.trackId)?.locked) return
    const scope = scrollRef.current
    if (!scope) return
    const scale = timelineScale(scope)
    const originalScroll = scope.scrollLeft
    let current: DragState = {
      clipId: clip.id, mode, pointerStartX: event.clientX, original: clip,
      trackId: clip.trackId, startMs: clip.startMs, durationMs: clip.durationMs, inMs: clip.inMs
    }
    let rejection = ''
    const updateDrag = (next: DragState): void => {
      current = next
      setDrag(next)
    }
    const onMove = (event: PointerEvent): void => {
      const logicalDx = (event.clientX - current.pointerStartX) / scale + scope.scrollLeft - originalScroll
      const deltaMs = logicalDx / pxPerMs
      if (current.mode === 'move') {
        const row = document
          .elementFromPoint(event.clientX, event.clientY)
          ?.closest<HTMLElement>('[data-timeline-track]')
        if (!row || !scope.contains(row)) return
        const trackId = row.dataset.timelineTrack ?? current.trackId
        const rawStart = Math.max(0, Math.round(current.original.startMs + deltaMs))
        const nextStart = resolveMoveStartMs({
          data,
          trackId,
          clipId: current.clipId,
          rawStartMs: rawStart,
          durationMs: current.original.durationMs,
          snapPointsMs: snapPointsFor(trackId, current.clipId),
          thresholdMs: SNAP_PX / pxPerMs,
          snapEnabled
        })
        updateDrag({
          ...current,
          trackId,
          startMs: nextStart
        })
        return
      }
      const rawTarget =
        current.mode === 'start'
          ? current.original.startMs + deltaMs
          : current.original.startMs + current.original.durationMs + deltaMs
      const targetMs = snapEnabled
        ? snapMs(rawTarget, snapPointsFor(current.trackId, current.clipId))
        : rawTarget
      const preview = trimClip(data, current.clipId, current.mode, targetMs)
      if (!preview.ok) {
        rejection = preview.reason
        return
      }
      rejection = ''
      const clip = preview.data.clips.find((item) => item.id === current.clipId)
      if (!clip) return
      updateDrag({
        ...current,
        startMs: clip.startMs,
        durationMs: clip.durationMs,
        inMs: clip.inMs
      })
    }
    const onUp = (event: PointerEvent): void => {
      setDrag(null)
      if (rejection) return toast(rejection)
      if (mode === 'move') {
        const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-timeline-track]')
        if (!row || !scope.contains(row) || row.dataset.timelineTrack !== current.trackId) return
      }
      const moved =
        current.startMs !== current.original.startMs || current.trackId !== current.original.trackId
      if (current.mode === 'move') {
        if (!moved) return
        const result = moveClip(data, current.clipId, {
          trackId: current.trackId,
          startMs: current.startMs
        })
        if (!result.ok) {
          toast(result.reason)
          return
        }
        onCommit(result.data, 'timeline-move-clip')
        return
      }
      const trimmed =
        current.durationMs !== current.original.durationMs ||
        current.inMs !== current.original.inMs ||
        current.startMs !== current.original.startMs
      if (!trimmed) return
      const result = trimClip(
        data,
        current.clipId,
        current.mode,
        current.mode === 'start' ? current.startMs : current.startMs + current.durationMs
      )
      if (!result.ok) {
        toast(result.reason)
        return
      }
      onCommit(result.data, 'timeline-trim-clip')
    }
    beginGesture(event, { move: onMove, end: onUp, cancel: () => setDrag(null) })
  }

  /** 只在本节点同一时间轴内排序，不使用整页行号。 */
  const beginTrackDrag = (event: React.PointerEvent, trackId: string, fromIndex: number): void => {
    if (!primaryTimelinePointer(event)) return
    if (event.target instanceof Element && event.target.closest('button')) return
    event.stopPropagation()
    event.preventDefault()
    if (data.tracks[fromIndex]?.locked) return
    const targetIndex = (e: PointerEvent): number => {
      const row = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-timeline-track]')
      if (!row || !scrollRef.current?.contains(row)) return -1
      return data.tracks.findIndex((t) => t.id === row.dataset.timelineTrack)
    }
    setTrackDrag({ trackId, from: fromIndex, to: fromIndex })
    beginGesture(event, {
      move: (e) => setTrackDrag({ trackId, from: fromIndex, to: targetIndex(e) }),
      cancel: () => setTrackDrag(null),
      end: (e) => {
        setTrackDrag(null)
        const to = targetIndex(e)
        if (to < 0 || to === fromIndex) return
        const result = moveTrack(data, trackId, to)
        if (!result.ok) return toast(result.reason)
        onCommit(result.data, 'timeline-move-track')
      }
    })
  }

  const beginRulerDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!primaryTimelinePointer(event)) return
    event.stopPropagation()
    event.preventDefault()
    const lane = laneRef.current
    if (!lane) return
    onSeek(clientXToMs(event.clientX, lane))
    beginGesture(event, {
      move: (e) => onSeek(clientXToMs(e.clientX, lane)),
      cancel: () => onSeek(playheadMs),
      end: (e) => onSeek(clientXToMs(e.clientX, lane))
    })
  }

  // 原生非 passive 事件：Ctrl+滚轮只缩放一次，不顺带滚动或缩放画布。
  useEffect(() => {
    const scope = scrollRef.current?.closest<HTMLElement>(fullscreen ? '.tl-modal' : '.tl-surface')
    if (!scope) return
    const wheel = (event: WheelEvent): void => {
      if ((!event.ctrlKey && !event.metaKey) || !event.deltaY) return
      event.preventDefault()
      event.stopPropagation()
      const factor = event.deltaY < 0 ? ZOOM_WHEEL_FACTOR : 1 / ZOOM_WHEEL_FACTOR
      onZoom(clampZoom(pixelsPerSecond * factor))
    }
    scope.addEventListener('wheel', wheel, { capture: true, passive: false })
    return () => scope.removeEventListener('wheel', wheel, true)
  }, [fullscreen, onZoom, pixelsPerSecond])

  const playheadLeft = Math.round(playheadMs * pxPerMs)
  const selected = selectedClipId ? findClip(data, selectedClipId) : undefined

  return (
    <div
      className={`tl-surface${fullscreen ? ' is-fullscreen' : ''}`}
      // 节点内真正的控件（按钮/菜单项）必须在冒泡到画布前拦住 pointerdown：
      // 否则 tldraw 会把它当成画布按下（并 preventDefault），按钮的 click 永远不触发。
      // 只拦控件，不拦片段条/刻度尺/空白，避免把「空白拖动整卡」也一起吞掉。
      onPointerDownCapture={(event) => {
        const target = event.target
        if (target instanceof Element && target.closest('button, [role="menuitem"]')) {
          event.stopPropagation()
        }
      }}
    >
      <div className="tl-toolbar">
        <button
          type="button"
          className="tl-btn is-icon"
          data-node-pointer="control"
          title="撤销（Ctrl/⌘+Z）"
          onClick={onUndo}
        >
          <Icon name="undo" size={13} />
        </button>
        <button
          type="button"
          className="tl-btn is-icon"
          data-node-pointer="control"
          title="重做（Ctrl/⌘+Shift+Z）"
          onClick={onRedo}
        >
          <Icon name="redo" size={13} />
        </button>
        <button
          type="button"
          className="tl-btn is-icon"
          data-node-pointer="control"
          title="在播放头处分割选中片段（Ctrl/⌘+B）"
          aria-label="分割"
          disabled={!selected || data.tracks.find((t) => t.id === selected.trackId)?.locked}
          onClick={onSplit}
        >
          <Icon name="split" size={13} />
        </button>
        <button
          type="button"
          className="tl-btn is-icon"
          data-node-pointer="control"
          title="向左分割：保留切点左侧，删除右侧"
          aria-label="向左分割"
          disabled={!selected || data.tracks.find((t) => t.id === selected.trackId)?.locked}
          onClick={() => onSplitKeep('left')}
        >
          <Icon name="split-left" size={13} />
        </button>
        <button
          type="button"
          className="tl-btn is-icon"
          data-node-pointer="control"
          title="向右分割：保留切点右侧，删除左侧"
          aria-label="向右分割"
          disabled={!selected || data.tracks.find((t) => t.id === selected.trackId)?.locked}
          onClick={() => onSplitKeep('right')}
        >
          <Icon name="split-right" size={13} />
        </button>
        <button
          type="button"
          className="tl-btn is-icon"
          data-node-pointer="control"
          title="删除选中片段（Delete）"
          aria-label="删除片段"
          disabled={!selected || data.tracks.find((t) => t.id === selected.trackId)?.locked}
          onClick={onDeleteClip}
        >
          <Icon name="trash" size={13} />
        </button>
        <button
          type="button"
          className="tl-btn is-icon"
          data-node-pointer="control"
          data-tl-snap={snapEnabled ? 'on' : 'off'}
          aria-pressed={snapEnabled}
          aria-label={snapEnabled ? '自动吸附：开' : '自动吸附：关'}
          onClick={onToggleSnap}
        >
          <Icon name={snapEnabled ? 'link' : 'link-off'} size={13} />
        </button>
        <button
          type="button"
          className="tl-btn"
          data-node-pointer="control"
          title="再加一条通用轨道"
          onClick={() => {
            const result = addTrack(data)
            if (!result.ok) return toast(result.reason)
            onCommit(result.data, 'timeline-add-track')
          }}
        >
          <Icon name="add" size={13} />
          轨道
        </button>
        <button
          type="button"
          className="tl-btn"
          data-node-pointer="control"
          onClick={() => onAddMedia(selected?.trackId ?? data.tracks[0]?.id ?? '')}
        >
          <Icon name="upload" size={13} />
          添加素材
        </button>
        <span className="tl-toolbar-spacer" />
        <span className="tl-timecode" data-node-pointer="control">
          {formatTimecode(playheadMs)} / {formatTimecode(playableMs)}
        </span>
        {/* 时间轴缩放：连续缩放（Ctrl+滚轮可细调，2026-11-03 用户裁决） */}
        <span className="tl-zoom" data-node-pointer="control">
          <button
            type="button"
            className="tl-zoom-step"
            aria-label="时间轴缩小"
            disabled={pixelsPerSecond <= minZoom}
            onClick={() => onZoom(clampZoom(pixelsPerSecond / ZOOM_BUTTON_FACTOR))}
          >
            <Icon name="zoom-out" size={16} />
          </button>
          <RangeInput
            aria-label="时间轴缩放"
            aria-valuetext={`${pixelsPerSecond} 像素每秒`}
            min={0}
            max={100}
            step={1}
            value={zoomPosition}
            onPointerDown={(event) => event.stopPropagation()}
            onChange={(event) => onZoom(clampZoom(minZoom * zoomSpan ** (Number(event.target.value) / 100)))}
          />
          <button
            type="button"
            className="tl-zoom-step"
            aria-label="时间轴放大"
            disabled={pixelsPerSecond >= maxZoom}
            onClick={() => onZoom(clampZoom(pixelsPerSecond * ZOOM_BUTTON_FACTOR))}
          >
            <Icon name="zoom-in" size={16} />
          </button>
        </span>
        {onToggleFullscreen ? (
          <button
            type="button"
            className="tl-btn"
            data-node-pointer="control"
            data-tl-fullscreen-toggle="true"
            title={fullscreen ? '退出全屏编辑（Esc）' : '全屏编辑'}
            onClick={onToggleFullscreen}
          >
            <Icon name="fullscreen" size={13} />
            {fullscreen ? '退出' : '全屏编辑'}
          </button>
        ) : null}
      </div>

      <div className="tl-scroll" ref={scrollRef}>
        <div className="tl-inner" style={{ width: TIMELINE_UI.trackHeaderWidth + contentWidth }}>
          <div
            className="tl-ruler-row"
            style={{ width: TIMELINE_UI.trackHeaderWidth + contentWidth }}
          >
            <div className="tl-corner" style={{ width: TIMELINE_UI.trackHeaderWidth }}>
              <Icon name="timeline" size={13} />
            </div>
            <div
              className="tl-ruler"
              data-node-pointer="control"
              ref={laneRef}
              style={{ width: contentWidth }}
              onPointerDown={beginRulerDrag}
            >
              {ticks.map((tick) => (
                <div key={tick} className="tl-tick" style={{ left: Math.round(tick * pxPerMs) }}>
                  <span>{formatTimecode(tick)}</span>
                </div>
              ))}
            </div>
          </div>

          {tracks.map(({ track, clips }, index) => {
            const dropTarget = trackDrag && trackDrag.trackId !== track.id && trackDrag.to === index
            return (
              <div
                className={`tl-row${dropTarget ? ' is-drop-target' : ''}${
                  trackDrag?.trackId === track.id ? ' is-track-dragging' : ''
                }`}
                key={track.id}
                data-timeline-track={track.id}
                style={{ height: TIMELINE_UI.trackHeight }}
              >
                <div
                  className="tl-row-header"
                  style={{ width: TIMELINE_UI.trackHeaderWidth }}
                  title="拖动轨道头可调整轨道顺序"
                  data-node-pointer="control"
                  onPointerDown={(event) => beginTrackDrag(event, track.id, index)}
                >
                  <Icon name="layers" size={13} />
                  <span className="tl-row-title" title={track.name}>
                    {track.name}
                  </span>
                  <button
                    type="button"
                    className="tl-row-btn"
                    data-node-pointer="control"
                    disabled={track.locked}
                    title={track.muted ? '取消静音' : '静音'}
                    onClick={() => {
                      onCommit(
                        {
                          ...data,
                          tracks: data.tracks.map((item) =>
                            item.id === track.id ? { ...item, muted: !item.muted } : item
                          )
                        },
                        'timeline-toggle-mute'
                      )
                    }}
                  >
                    <Icon name={track.muted ? 'volume-off' : 'volume'} size={12} />
                  </button>
                  <button
                    type="button"
                    className="tl-row-btn"
                    data-node-pointer="control"
                    title="删除轨道"
                    disabled={track.locked || data.tracks.length <= 1}
                    onClick={() => {
                      const result = removeTrack(data, track.id)
                      if (!result.ok) return toast(result.reason)
                      onCommit(result.data, 'timeline-remove-track')
                    }}
                  >
                    <Icon name="trash" size={12} />
                  </button>
                </div>
                <div
                  className={`tl-lane${track.muted ? ' is-muted' : ''}`}
                  style={{ width: contentWidth }}
                  data-timeline-lane={track.id}
                  data-timeline-pps={pixelsPerSecond}
                  onDragOver={(event) => {
                    if (!onDropAsset) return
                    if (!event.dataTransfer.types.includes(TIMELINE_ASSET_DRAG_TYPE)) return
                    event.preventDefault()
                    event.dataTransfer.dropEffect = 'copy'
                  }}
                  onDrop={(event) => {
                    if (!onDropAsset) return
                    const raw = event.dataTransfer.getData(TIMELINE_ASSET_DRAG_TYPE)
                    const asset = raw ? parseTimelineAssetPayload(raw) : null
                    if (!asset) return
                    event.preventDefault()
                    event.stopPropagation()
                    onDropAsset(asset, track.id, clientXToMs(event.clientX, event.currentTarget))
                  }}
                >
                  {clips.map((clip) => {
                    const dragging = drag?.clipId === clip.id
                    const left = (dragging ? drag.startMs : clip.startMs) * pxPerMs
                    const width = (dragging ? drag.durationMs : clip.durationMs) * pxPerMs
                    const isSelected = clip.id === selectedClipId
                    const displayName =
                      clip.kind === 'subtitle'
                        ? (clip.text?.trim() || clip.name || '字幕')
                        : (mediaTitles[clip.mediaId] ?? clip.name)
                    return (
                      <div
                        key={clip.id}
                        className={`tl-clip${isSelected ? ' is-selected' : ''} is-kind-${clip.kind}${
                          dragging ? ' is-dragging' : ''
                        }${clip.kind === 'audio' ? ' is-audio' : ''}`}
                        data-node-pointer="control"
                        tabIndex={-1}
                        data-kind={clip.kind}
                        data-media-id={clip.mediaId}
                        style={{ left: Math.round(left), width: Math.max(12, Math.round(width)) }}
                        onPointerDown={(event) => beginClipDrag(event, clip, 'move')}
                      >
                        {clip.kind === 'image' && clip.mediaPath ? (
                          <span
                            className="tl-clip-thumb"
                            style={{ backgroundImage: `url(${mediaUrl(clip.mediaPath)})` }}
                          />
                        ) : clip.kind === 'video' && clip.mediaPath ? (
                          <VideoThumb path={clip.mediaPath} className="tl-clip-thumb-img" />
                        ) : null}
                        <span className="tl-clip-label">
                          <Icon name={CLIP_KIND_ICON[clip.kind]} size={11} />
                          <span className="tl-clip-name">{displayName}</span>
                        </span>
                        <span
                          className="tl-clip-handle is-start"
                          data-node-pointer="control"
                          onPointerDown={(event) => beginClipDrag(event, clip, 'start')}
                        />
                        <span
                          className="tl-clip-handle is-end"
                          data-node-pointer="control"
                          onPointerDown={(event) => beginClipDrag(event, clip, 'end')}
                        />
                      </div>
                    )
                  })}
                </div>
              </div>
            )
          })}

          <div
            className="tl-playhead"
            style={{ left: TIMELINE_UI.trackHeaderWidth + playheadLeft }}
          />
        </div>
      </div>
    </div>
  )
}

/**
 * 引用素材条（2026-11-03 用户裁决）：连线进来的图片/视频/音频先作为「引用」展示，
 * 不再自动铺到轨道。单击只选中（Ctrl/⌘ 多选、Shift 连选）；按住直接拖到目标轨道即落轨，
 * 落点即开始位置（无需长按）。素材库使用同一套手势。
 */
function TimelineRefStrip({
  assets,
  mediaTitles,
  surfaceRef,
  onAddAssets,
  onRemoveReference
}: {
  assets: TimelineEditorAsset[]
  mediaTitles: Record<string, string>
  surfaceRef?: React.RefObject<HTMLDivElement | null>
  onAddAssets: (assets: TimelineEditorAsset[], trackId: string, startMs: number) => void
  onRemoveReference?: (mediaId: string) => boolean
}): React.JSX.Element | null {
  const beginGesture = useTimelineGesture()
  const [ghost, setGhost] = useState<{
    x: number
    y: number
    asset: TimelineEditorAsset
    count: number
  } | null>(null)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [draggingIds, setDraggingIds] = useState<string[]>([])
  const pressRef = useRef<{
    asset: TimelineEditorAsset
    drag: TimelineEditorAsset[]
    originX: number
    originY: number
    x: number
    y: number
    started: boolean
  } | null>(null)
  if (assets.length === 0) return null

  /** 按选择顺序取出要一起拖动的素材；按下的不是已选项时只拖它自己。 */
  const assetsToDrag = (asset: TimelineEditorAsset): TimelineEditorAsset[] => {
    if (!selectedIds.includes(asset.mediaId)) return [asset]
    const picked = selectedIds
      .map((id) => assets.find((item) => item.mediaId === id))
      .filter((item): item is TimelineEditorAsset => Boolean(item))
    return picked.length > 0 ? picked : [asset]
  }

  /** 单击选中（Ctrl/⌘ 切换，Shift 从最后一个选中项起连选），不再直接追加到轨道。 */
  const applySelection = (event: PointerEvent, asset: TimelineEditorAsset): void => {
    if (event.ctrlKey || event.metaKey) {
      setSelectedIds((prev) =>
        prev.includes(asset.mediaId)
          ? prev.filter((id) => id !== asset.mediaId)
          : [...prev, asset.mediaId]
      )
      return
    }
    if (event.shiftKey) {
      const pool = assets.map((item) => item.mediaId)
      setSelectedIds((prev) => {
        const anchor = prev[prev.length - 1]
        const from = anchor ? pool.indexOf(anchor) : -1
        const to = pool.indexOf(asset.mediaId)
        if (from < 0 || to < 0) return [asset.mediaId]
        const range = pool.slice(Math.min(from, to), Math.max(from, to) + 1)
        const next = [...prev]
        for (const id of range) if (!next.includes(id)) next.push(id)
        return next
      })
      return
    }
    setSelectedIds([asset.mediaId])
  }

  // 2026-11-03 用户裁决：不再长按等待——按下后直接拖动即可，单击（位移 ≤4px）仍是选中。
  const DRAG_THRESHOLD_PX = 4
  const startPress = (event: React.PointerEvent, asset: TimelineEditorAsset): void => {
    if (!primaryTimelinePointer(event)) return
    event.stopPropagation()
    const state = {
      asset,
      drag: assetsToDrag(asset),
      originX: event.clientX,
      originY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      started: false
    }
    pressRef.current = state
    const beginDrag = (): void => {
      state.started = true
      if (!selectedIds.includes(asset.mediaId))
        setSelectedIds(state.drag.map((item) => item.mediaId))
      setGhost({ x: state.x, y: state.y, asset, count: state.drag.length })
      setDraggingIds(state.drag.map((item) => item.mediaId))
      document.body.classList.add('tl-asset-dragging')
    }
    const finish = (): void => {
      pressRef.current = null
      setGhost(null)
      setDraggingIds([])
      document.body.classList.remove('tl-asset-dragging')
    }
    const onMove = (moveEvent: PointerEvent): void => {
      const current = pressRef.current
      if (!current) return
      current.x = moveEvent.clientX
      current.y = moveEvent.clientY
      if (!current.started) {
        const moved =
          Math.abs(moveEvent.clientX - current.originX) +
            Math.abs(moveEvent.clientY - current.originY) >
          DRAG_THRESHOLD_PX
        if (!moved) return
        beginDrag()
      }
      setGhost((prev) => (prev ? { ...prev, x: current.x, y: current.y } : prev))
    }
    const onUp = (upEvent: PointerEvent): void => {
      const current = pressRef.current
      pressRef.current = null
      const dragging = Boolean(current?.started)
      if (dragging) {
        const target = timelineDropTarget(surfaceRef?.current ?? null, upEvent.clientX, upEvent.clientY)
        if (target) {
          onAddAssets(current?.drag ?? [asset], target.trackId, target.startMs)
          setSelectedIds([])
        } else {
          toast('没放到轨道上：请把素材拖到轨道的时间轴空白处')
        }
      } else if (current) {
        applySelection(upEvent, asset)
      }
      finish()
    }
    beginGesture(event, { move: onMove, end: onUp, cancel: finish })
  }

  return (
    <div className="tl-refs" aria-label="引用素材">
      <span className="tl-refs-title">引用素材</span>
      <div className="tl-refs-list">
        {assets.map((asset) => (
          <div className="tl-ref-item reference-source-surface" key={`${asset.mediaId}-${asset.mediaPath}`}>
          <button
            type="button"
            className={`tl-ref is-${asset.kind}${selectedIds.includes(asset.mediaId) ? ' is-selected' : ''}${draggingIds.includes(asset.mediaId) ? ' is-dragging' : ''}`}
            data-node-pointer="control"
            data-media-id={asset.mediaId}
            aria-pressed={selectedIds.includes(asset.mediaId)}
            onPointerDown={(event) => startPress(event, asset)}
          >
            <span className="tl-ref-thumb">
              {asset.kind === 'image' ? (
                <img src={mediaUrl(asset.mediaPath)} alt="" draggable={false} />
              ) : asset.kind === 'video' ? (
                <VideoThumb path={asset.mediaPath} />
              ) : (
                <Icon name="audio" size={13} />
              )}
            </span>
            <span className="tl-ref-name">{mediaTitles[asset.mediaId] ?? asset.name}</span>
          </button>
            {onRemoveReference && <ReferenceRemoveButton overlay onRemove={() => {
              if (onRemoveReference(asset.mediaId)) setSelectedIds((ids) => ids.filter((id) => id !== asset.mediaId))
            }} />}
          </div>
        ))}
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
              {ghost.count > 1 ? <span className="tl-asset-ghost-count">{ghost.count}</span> : null}
            </div>,
            document.body
          )
        : null}
    </div>
  )
}

export function TimelineBody({ shape }: NodeBodyProps): React.JSX.Element {
  const editor = useEditor()
  const beginGesture = useTimelineGesture()
  const modalRef = useRef<HTMLDivElement | null>(null)
  const project = useAppStore((store) => store.currentProject)
  const parsed = useMemo(() => parseTimeline(shape.props.text), [shape.props.text])
  const data = useMemo(() => parsed.ok ? parsed.data : createEmptyTimeline(), [parsed])
  const render = useMemo(() => readTimelineRenderConfig(shape.props.config), [shape.props.config])
  const presentationData = useMemo(
    () => data.subtitleStyle || !render.subtitleStyle
      ? data
      : { ...data, subtitleStyle: normalizeSubtitleStyle(render.subtitleStyle) },
    [data, render]
  )
  // 旧 CLI 项目可能只有 mediaId。仅从当前项目已成功加载的同类型资产派生预览路径，
  // 不借用其他项目/失败缓存的路径，也不把预览补全结果写回时间线正文。
  const needsPaths = useMemo(
    () => data.clips.some((clip) => clip.kind !== 'subtitle' && !clip.mediaPath),
    [data]
  )
  const media = useMediaStore((store) =>
    needsPaths && project && store.projectId === project.id && store.loaded && !store.loadFailed
      ? store.assets
      : null
  )
  const previewData = useMemo(() => {
    if (!media) return presentationData
    const byId = new Map(media.map((asset) => [asset.id, asset]))
    const clips = presentationData.clips.map((clip) => {
      if (clip.mediaPath || clip.kind === 'subtitle') return clip
      const asset = byId.get(clip.mediaId)
      return asset?.kind === clip.kind && asset.path ? { ...clip, mediaPath: asset.path } : clip
    })
    return { ...presentationData, clips }
  }, [media, presentationData])
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const [{ selectedClipId, filter }, setSelection] = useState<{
    selectedClipId: string | null
    filter: BinTab
  }>({ selectedClipId: null, filter: 'all' })
  const setFilter = (filter: BinTab): void => {
    setSelection((current) => (current.filter === filter ? current : { ...current, filter }))
  }
  const selectClip = (id: string | null, timeline = data): void => {
    const isSubtitle = id !== null && findClip(timeline, id)?.kind === 'subtitle'
    setSelection((current) =>
      current.selectedClipId === id
        ? current
        : { selectedClipId: id, filter: isSubtitle ? 'subtitle' : current.filter }
    )
  }
  const [playheadMs, setPlayheadMs] = useState(0)
  const [seekRevision, setSeekRevision] = useState(0)
  const seekFromRuler = (ms: number): void => {
    setPlayheadMs(ms)
    setSeekRevision((revision) => revision + 1)
  }
  const [pixelsPerSecond, setPixelsPerSecond] = useState<number>(TIMELINE_UI.defaultPixelsPerSecond)
  const [fullscreen, setFullscreen] = useState(false)
  useDesktopWorkbenchFullscreen(fullscreen)
  const [exporting, setExporting] = useState(false)
  const [snapEnabled, setSnapEnabled] = useState(true)
  // 全屏编辑时时间轴区的高度（像素）：默认三条轨道，可拖动分隔条调整（2026-11-03 用户裁决）。
  const [timelineHeightPx, setTimelineHeightPx] = useState<number>(TIMELINE_UI.fullscreenPaneHeight)
  const providers = useGatewayStore((store) => store.providers)
  const loadProviders = useGatewayStore((store) => store.load)

  useEffect(() => {
    void loadProviders()
  }, [loadProviders])

  // 异步操作只归属于发起时所在的项目和节点实例。Undo 复活相同 id 也不是原来的实例。
  const currentNode = (): typeof shape | undefined => {
    if (!mounted.current || useAppStore.getState().currentProject?.id !== project?.id) return
    const current = editor.getShape<typeof shape>(shape.id)
    return current?.type === 'node-card' && current.props.nodeType === 'timeline' ? current : undefined
  }
  const changedMessage = '轨道线已变化，未覆盖当前编辑，请重试'
  const latestTimeline = (ownsNode: () => boolean): { data: TimelineData; text: string } | null => {
    const current = ownsNode() && currentNode()
    if (!current || current.props.config !== shape.props.config) {
      toast(changedMessage)
      return null
    }
    const { text } = current.props
    // 空节点反序列化会分配轨道 id；未发生编辑时沿用本次渲染的 id。
    if (text === shape.props.text && parsed.ok) return { data, text }
    const latest = parseTimeline(text)
    if (!latest.ok) {
      toast(latest.reason)
      return null
    }
    return { data: latest.data, text }
  }
  const commit = (next: TimelineData, label: string, expectedText = shape.props.text): boolean => {
    const current = currentNode()
    if (!current || current.props.text !== expectedText || current.props.config !== shape.props.config) {
      toast(changedMessage)
      return false
    }
    try {
      const text = serializeTimeline(next)
      if (text !== expectedText) {
        markUndoPoint(editor, label)
        editor.updateShape({ id: shape.id, type: 'node-card', props: { text } })
        markUndoPoint(editor, label)
      }
      return true
    } catch {
      if (project) reportCanvasFailure(project.id, 'timeline-write')
      toast('轨道线数据未通过校验，修改未保存')
      return false
    }
  }

  const importMediaToTrack = async (trackId: string): Promise<void> => {
    if (!project) return toast('项目未就绪')
    const track = data.tracks.find((item) => item.id === trackId)
    if (!track) return toast('请先选择一条轨道')
    if (track.locked) return toast('轨道已锁定')
    const ownsNode = nodeLifetime(editor, shape.id)
    try {
      const response = await window.api.pickMedia(project.id)
      if (!response.ok) return toast(`导入失败：${response.error.message}`)
      if (!ownsNode() || !currentNode()) return
      if (response.data.errors.length > 0) toast(response.data.errors[0].reason)
      const assets: TimelineEditorAsset[] = []
      for (const asset of response.data.assets) {
        const kind = assetKind(asset)
        if (!kind) {
          toast(`${asset.name ?? '该文件'} 不是图片/视频/音频`)
          continue
        }
        assets.push({
          kind,
          mediaId: asset.id,
          mediaPath: asset.path,
          name: asset.name ?? CLIP_KIND_LABEL[kind],
          durationMs: asset.durationSec && asset.durationSec > 0
            ? Math.round(asset.durationSec * 1000)
            : undefined
        })
      }
      if (assets.length) await addAssetsToTrack(assets, trackId, undefined, true)
    } catch (error) {
      toast(`导入失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 素材库/引用素材 → 轨道：按住直接拖到目标轨道才落轨（2026-11-03 用户裁决），
  // activeTrackId 仅用于「添加素材到这条轨道」按钮与工具栏既有入口。
  const activeTrackId =
    (selectedClipId ? findClip(data, selectedClipId)?.trackId : undefined) ??
    data.tracks[0]?.id ??
    ''
  const resolutionLabel = `${render.width}×${render.height}`

  const importReferences = (
    refs: TimelineEditorAsset[],
    source: 'canvas' | 'local',
    ownsNode: () => boolean
  ): void => {
    const latest = latestTimeline(ownsNode)
    if (!latest) return
    const result = addReferences(latest.data, refs)
    if (!result.ok) return toast(result.reason)
    const added = result.data.references.length - latest.data.references.length
    if (!added) return toast('所选素材已在引用素材中')
    if (commit(result.data, `timeline-import-${source}-references`, latest.text)) {
      toast(`已导入 ${added} 个素材到引用素材`)
    }
  }

  /** 从本地导入到「引用素材」池（不自动铺轨，由用户拖入轨道）。 */
  const importLocalReferences = async (): Promise<void> => {
    if (!project) return toast('项目未就绪')
    const ownsNode = nodeLifetime(editor, shape.id)
    try {
      const response = await window.api.pickMedia(project.id)
      if (!response.ok) return toast(`导入失败：${response.error.message}`)
      if (response.data.errors.length > 0) toast(response.data.errors[0].reason)
      const refs: TimelineEditorAsset[] = []
      for (const asset of response.data.assets) {
        const kind = assetKind(asset)
        if (!kind) continue
        refs.push({
          mediaId: asset.id,
          mediaPath: asset.path,
          name: asset.name ?? CLIP_KIND_LABEL[kind],
          kind
        })
      }
      if (refs.length === 0) return
      importReferences(refs, 'local', ownsNode)
    } catch (error) {
      toast(`导入失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 从画布导入：优先取选中的媒体节点；没选中时导入画布上全部媒体节点。 */
  const importCanvasSelection = (): void => {
    const collect = (
      shapes: ReturnType<typeof editor.getSelectedShapes>
    ): TimelineEditorAsset[] => {
      const refs: TimelineEditorAsset[] = []
      const seen = new Set<string>()
      for (const candidate of shapes) {
        if (candidate.type !== 'node-card') continue
        const props = candidate.props as unknown as {
          mediaId?: string
          mediaPath?: string
          mediaMime?: string
          title?: string
        }
        const mediaId = typeof props.mediaId === 'string' ? props.mediaId : ''
        const mediaPath = typeof props.mediaPath === 'string' ? props.mediaPath : ''
        if (!mediaId || !mediaPath || seen.has(mediaId)) continue
        const mime = typeof props.mediaMime === 'string' ? props.mediaMime : ''
        const kind = mime.startsWith('video/')
          ? 'video'
          : mime.startsWith('audio/')
            ? 'audio'
            : mime.startsWith('image/')
              ? 'image'
              : null
        if (!kind) continue
        seen.add(mediaId)
        refs.push({
          mediaId,
          mediaPath,
          name: (typeof props.title === 'string' && props.title) || '画布素材',
          kind
        })
      }
      return refs
    }
    let refs = collect(editor.getSelectedShapes())
    if (refs.length === 0) {
      refs = collect(editor.getCurrentPageShapes())
    }
    if (refs.length === 0) return toast('画布上还没有可导入的图片/视频/音频素材')
    importReferences(refs, 'canvas', nodeLifetime(editor, shape.id))
  }

  /** 先探测整批，再在最新文档上原子落轨。探测期间的静音、添加、移动均不会被旧快照覆盖。 */
  const addAssetsToTrack = async (
    assets: TimelineEditorAsset[],
    trackId?: string,
    startMs?: number,
    appendToTrack = false
  ): Promise<void> => {
    if (!project) return toast('项目未就绪')
    const targetTrackId = trackId ?? activeTrackId
    if (!targetTrackId) return toast('请先添加一条轨道')
    if (data.tracks.find((track) => track.id === targetTrackId)?.locked) return toast('轨道已锁定')
    const ownsNode = nodeLifetime(editor, shape.id)
    const bridge = probeBridge()
    const inputs: AddClipInput[] = []
    try {
      for (const asset of assets) {
        let durationMs = asset.durationMs ?? 0
        if (asset.kind !== 'image' && bridge.probeMediaMetadata) {
          const probe = await bridge.probeMediaMetadata({
            projectId: project.id,
            mediaId: asset.mediaId
          })
          if (!ownsNode() || !currentNode()) return
          if (!probe.ok && probe.error?.code === 'MEDIA_NOT_FOUND') {
            return toast('素材不存在或已删除，本次未添加')
          }
          // FFprobe 未安装或探测不可用时，保留原有的已知时长 / 可裁剪占位时长策略。
          if (probe.ok && probe.data?.durationMs) durationMs = probe.data.durationMs
        }
        inputs.push({
          trackId: targetTrackId,
          kind: asset.kind,
          mediaId: asset.mediaId,
          mediaPath: asset.mediaPath,
          name: asset.name,
          sourceDurationMs: durationMs
        })
      }
    } catch {
      if (ownsNode() && currentNode()) {
        reportCanvasFailure(project.id, 'timeline-probe')
        toast('素材信息读取失败，本次未添加')
      }
      return
    }
    const latest = latestTimeline(ownsNode)
    if (!latest || !inputs.length) return
    let next = latest.data
    let cursor = startMs ?? timelineDurationMs(next)
    let firstClipId: string | null = null
    for (const input of inputs) {
      if (!appendToTrack) {
        const duration = resolveClipDurationMs(input)
        input.startMs = snapEnabled
          ? snapDropStartMs({
              data: next,
              trackId: targetTrackId,
              rawStartMs: cursor,
              durationMs: duration,
              kind: input.kind
            })
          : freeStartMsFor(next, targetTrackId, cursor, duration, input.kind)
      }
      const added = addClip(next, input)
      if (!added.ok) return toast(added.reason)
      next = added.data
      firstClipId ??= added.clipId ?? null
      const placed = findClip(next, added.clipId ?? '')
      if (placed) cursor = clipEndMs(placed)
    }
    const label = appendToTrack ? 'timeline-add-media' : 'timeline-add-asset'
    if (!commit(next, label, latest.text)) return
    if (appendToTrack) toast('已添加到轨道线')
    else selectClip(firstClipId, next)
  }

  const addAssetToTrack = (
    asset: TimelineEditorAsset,
    trackId?: string,
    startMs?: number
  ): Promise<void> => addAssetsToTrack([asset], trackId, startMs)

  const exportComposition = async (): Promise<void> => {
    if (!project || exporting) return
    if (data.clips.length === 0) return toast('先把素材放到轨道上')
    setExporting(true)
    try {
      const result = await runNodeManually(
        editor,
        project.id,
        providers,
        shape.id,
        undefined,
        undefined,
        undefined,
        guiWorkflowInputOptions
      )
      if (result.status !== 'done' && !result.cancelled && currentNode()) {
        toast(result.reason || (result.status === 'failed' ? '合成失败' : '本次未合成'))
      }
    } catch (error) {
      toast(`合成失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setExporting(false)
    }
  }

  const splitAtPlayhead = (): void => {
    const target =
      (activeClipId ? findClip(data, activeClipId) : undefined) ??
      data.clips.find((clip) => playheadMs > clip.startMs && playheadMs < clipEndMs(clip))
    if (!target) return toast('请先选中一个片段，并把播放头移到片段内部')
    const result = splitClip(data, target.id, playheadMs)
    if (!result.ok) return toast(result.reason)
    commit(result.data, 'timeline-split-clip')
    selectClip(result.clipId ?? null, result.data)
  }

  /** 向左/向右分割：切一刀并删掉另一侧（剪映三态分割）。 */
  const splitKeepAtPlayhead = (side: 'left' | 'right'): void => {
    const target =
      (activeClipId ? findClip(data, activeClipId) : undefined) ??
      data.clips.find((clip) => playheadMs > clip.startMs && playheadMs < clipEndMs(clip))
    if (!target) return toast('请先选中一个片段，并把播放头移到片段内部')
    const result = splitClipKeep(data, target.id, playheadMs, side)
    if (!result.ok) return toast(result.reason)
    commit(result.data, side === 'left' ? 'timeline-split-keep-left' : 'timeline-split-keep-right')
    selectClip(result.clipId ?? null, result.data)
  }

  const deleteSelected = (): void => {
    if (!activeClipId) return
    const result = removeClip(data, activeClipId)
    if (!result.ok) return toast(result.reason)
    commit(result.data, 'timeline-remove-clip')
    selectClip(null)
  }

  const undo = (): void => {
    editor.undo()
  }
  const redo = (): void => {
    editor.redo()
  }

  // 上游素材不再自动铺轨（2026-11-03 用户裁决）：连线只是「引用」，
  // 由用户从引用素材条点选或长按拖到轨道上，顺序与落点都由用户决定。
  const connectedInputs = useValue(
    'timeline connected inputs',
    () => readConnectedNodeInputs(editor, shape.id),
    [editor, shape.id]
  )

  // 媒体 id → 画布节点标题：视频/图片改名后，轨道片段与引用条同步显示新名字。
  const mediaTitlesJson = useValue(
    'timeline media titles',
    () => {
      const map: Record<string, string> = {}
      for (const candidate of editor.getCurrentPageShapes()) {
        if (candidate.type !== 'node-card') continue
        const props = candidate.props as unknown as { mediaId?: string; title?: string }
        const mediaId = typeof props.mediaId === 'string' ? props.mediaId : ''
        const title = typeof props.title === 'string' ? props.title.trim() : ''
        if (mediaId && title) map[mediaId] = title
      }
      return JSON.stringify(map)
    },
    [editor]
  )
  const mediaTitles = useMemo<Record<string, string>>(
    () => JSON.parse(mediaTitlesJson) as Record<string, string>,
    [mediaTitlesJson]
  )

  // 连线素材（运行时派生，不落盘）：与 data.references 合并后就是左侧「引用素材」池。
  const connectedRefs = useMemo<TimelineEditorAsset[]>(() => {
    const seen = new Set<string>()
    const found: TimelineEditorAsset[] = []
    for (const input of connectedInputs) {
      const value = mediaValueOf(input.value)
      if (!value || seen.has(value.mediaId)) continue
      seen.add(value.mediaId)
      found.push({
        mediaId: value.mediaId,
        mediaPath: value.mediaPath,
        name: value.name ?? CLIP_KIND_LABEL[value.kind],
        kind: value.kind
      })
    }
    return found
  }, [connectedInputs])

  // 引用素材池 = 已落盘引用（本地/画布导入） ∪ 当前连线素材（按连线顺序）。
  const allRefs = useMemo<TimelineEditorAsset[]>(() => {
    const out: TimelineEditorAsset[] = []
    const seen = new Set<string>()
    for (const reference of data.references) {
      if (seen.has(reference.mediaId)) continue
      seen.add(reference.mediaId)
      out.push({
        mediaId: reference.mediaId,
        mediaPath: reference.mediaPath,
        name: mediaTitles[reference.mediaId] ?? reference.name,
        kind: reference.kind
      })
    }
    for (const reference of connectedRefs) {
      if (seen.has(reference.mediaId)) continue
      seen.add(reference.mediaId)
      out.push({ ...reference, name: mediaTitles[reference.mediaId] ?? reference.name })
    }
    return out
  }, [data.references, connectedRefs, mediaTitles])

  const canRemoveReferences = useCanRemoveReferences(editor, shape.id)
  const removeTimelineReference = (mediaId: string): boolean => {
    const latest = latestTimeline(nodeLifetime(editor, shape.id))
    if (!latest) return false
    const inputs = readConnectedNodeInputs(editor, shape.id)
      .filter(({ value }) => mediaValueOf(value)?.mediaId === mediaId)
    const removed = removeReference(latest.data, mediaId)
    try {
      const text = removed.ok ? serializeTimeline(removed.data) : undefined
      if (removeNodeReferences(editor, shape.id, inputs, text)) return true
    } catch {
      if (project) reportCanvasFailure(project.id, 'timeline-write')
    }
    toast('当前引用无法取消')
    return false
  }

  const [recognizingSubtitles, setRecognizingSubtitles] = useState(false)

  const connectedSubtitles = useMemo<VoiceSubtitlePayload[]>(() => {
    const found: VoiceSubtitlePayload[] = []
    for (const input of connectedInputs) {
      if (input.targetPortId !== 'in-subtitle') continue
      if (
        input.value?.kind === 'json' &&
        validateNodeSchema({ id: 'voice.subtitle', version: 1 }, input.value.data).ok
      ) {
        found.push(input.value.data as VoiceSubtitlePayload)
      }
    }
    return found
  }, [connectedInputs])

  const handleAddSubtitle = (atMs: number): void => {
    const available = data.tracks.filter((track) => !track.locked)
    const targetTrack =
      available.find((track) => {
        const clips = clipsOfTrack(data, track.id)
        if (!clips.length || !clips.every((clip) => clip.kind === 'subtitle')) return false
        return !overlappingClips(data, {
          trackId: track.id,
          startMs: atMs,
          durationMs: TIMELINE_LIMITS.defaultSubtitleClipMs
        }).length
      }) ?? available.find((track) => !clipsOfTrack(data, track.id).length)
    if (!targetTrack) return toast('没有可用的字幕位置，请移动播放头或添加一条轨道')
    const res = addSubtitleClip(data, {
      trackId: targetTrack.id,
      text: '请输入字幕内容',
      startMs: atMs
    })
    if (!res.ok) return toast(res.reason)
    if (!commit(res.data, 'timeline-add-subtitle')) return
    if (res.clipId) selectClip(res.clipId, res.data)
  }

  const handleUpdateSubtitleText = (clipId: string, text: string): void => {
    const res = updateSubtitleClipText(data, clipId, text)
    if (!res.ok) return toast(res.reason)
    if (res.data !== data) commit(res.data, 'timeline-edit-subtitle')
  }

  const handleUpdateSubtitleStyle = (patch: Partial<TimelineSubtitleStyle>): void => {
    commit(updateTimelineSubtitleStyle(presentationData, patch), 'timeline-subtitle-style')
  }

  // 字幕是对输入快照的推导，不能像独立素材那样移植到已经改变的时间线上。
  const replaceSubtitleBatch = async (
    payloads: VoiceSubtitlePayload[],
    offsets: number[],
    source: 'upstream' | 'asr',
    ownsNode: () => boolean
  ): Promise<void> => {
    const latest = latestTimeline(ownsNode)
    if (!latest) return
    if (latest.text !== shape.props.text) return toast(changedMessage)
    let next = data
    let trackId: string | undefined
    let total = 0
    for (const [index, payload] of payloads.entries()) {
      const result = addSubtitleClipsFromSchema(next, payload, {
        trackId,
        offsetMs: offsets[index],
        replaceTrack: index === 0
      })
      if (result.reason || !result.addedCount) {
        return toast(result.reason || '没有可导入的字幕，已保留原内容')
      }
      trackId = result.trackId
      next = result.data
      total += result.addedCount
    }
    if (!trackId || !total) return
    const replaced = clipsOfTrack(data, trackId).filter((clip) => clip.kind === 'subtitle')
    if (replaced.length) {
      const confirmed = await useConfirmStore.getState().confirm({
        title: '替换已有字幕？',
        message: `将用 ${total} 条新字幕替换该轨道原有的 ${replaced.length} 条字幕。其他轨道不变。`,
        confirmText: '替换字幕',
        danger: true
      })
      if (!confirmed || !ownsNode()) return
    }
    const label = source === 'asr' ? 'timeline-asr-subtitles' : 'timeline-import-subtitles'
    if (commit(next, label)) toast(`已${source === 'asr' ? '识别' : '同步'} ${total} 条字幕到轨道`)
  }

  const handleImportUpstreamSubtitles = (): void => {
    if (!connectedSubtitles.length) return toast('未检测到上游字幕输入')
    const offsets = timelineSubtitleOffsets(
      connectedSubtitles,
      data.clips.filter((clip) => clip.kind === 'audio')
    )
    void replaceSubtitleBatch(connectedSubtitles, offsets, 'upstream', nodeLifetime(editor, shape.id))
  }

  const asrPending = useRef(false)
  const handleRecognizeSubtitles = async (backend: AsrBackendKind): Promise<void> => {
    if (!project) return toast('请先打开项目')
    if (asrPending.current) return
    const ownsNode = nodeLifetime(editor, shape.id)
    const audioClips = timelineAsrClips(data)
    if (audioClips.length === 0) {
      return toast('轨道上还没有可识别的音频或视频片段')
    }
    asrPending.current = true
    setRecognizingSubtitles(true)
    try {
      const res = await window.api?.asrTranscribe?.({
        projectId: project.id,
        nodeId: shape.id,
        timelineAudioClips: audioClips,
        config: { backend, language: 'auto', maxCharsPerLine: 18, maxDurationMs: 4500 }
      })
      if (!ownsNode() || !currentNode()) return
      if (!res?.ok) {
        toast(`识别失败：${res?.error.message || '未知错误'}`)
        return
      }
      await replaceSubtitleBatch([res.data.subtitle], [0], 'asr', ownsNode)
    } catch {
      if (ownsNode() && currentNode()) {
        reportCanvasFailure(project.id, 'timeline-asr')
        toast('识别失败，已保留原字幕')
      }
    } finally {
      asrPending.current = false
      if (mounted.current) setRecognizingSubtitles(false)
    }
  }

  // 快捷键：选中片段时 Delete/Backspace 只删片段；节点失去选中时片段选中态随之清空，
  // 画布的全局 Delete 恢复原样。作用域判断不参与删除决策——单击片段已经把上下文说清楚了。
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const nodeSelected = useValue(
    'timeline node selected',
    () => editor.getOnlySelectedShapeId() === shape.id,
    [editor, shape.id]
  )
  // 节点失去选中态即视为没有片段上下文：用派生值而不是在 effect 里清 state，
  // 避免级联渲染，也保证「点击画布空白后 Delete 回到画布的删除语义」。
  const activeClipId = (fullscreen || nodeSelected) && selectedClipId && findClip(data, selectedClipId)
    ? selectedClipId
    : null

  // 切到另一对象或单击卡头后，再按 Delete 应操作当前画布选区，而非此前选过的片段。
  useEffect(() => {
    if (fullscreen || !selectedClipId) return
    const clearOnOutsidePress = (e: PointerEvent): void => {
      if (!(e.target instanceof Element)) return
      if (surfaceRef.current?.contains(e.target) && e.target.closest(
        '.tl-clip, .tl-toolbar, .tl-ruler, .tl-inline-sub-bar'
      )) return
      setSelection((current) => ({ ...current, selectedClipId: null }))
    }
    window.addEventListener('pointerdown', clearOnOutsidePress, true)
    return () => window.removeEventListener('pointerdown', clearOnOutsidePress, true)
  }, [fullscreen, selectedClipId])

  // 2026-11-08：不再用 setEditingShape 抢占键盘。Delete/Backspace 已在上面的捕获阶段
  // 拦截（window keydown capture），足够阻止画布删节点；强行进入编辑态会让 tldraw
  // 的框选/拖动异常（用户反馈框选轨道线时选框消失、节点拖不动）。

  useEffect(() => {
    const isEditableTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false
      const tag = target.tagName
      return (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target.isContentEditable ||
        Boolean(target.closest('[contenteditable="true"]'))
      )
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      // 正在输入框/文本域内打字或退格时，绝不拦截键盘去删除轨道片段！
      if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return
      if (event.isComposing || !surfaceRef.current || (!fullscreen && !nodeSelected)) return
      if (document.querySelector('[role="listbox"][data-state="open"], [role="menu"][data-state="open"]')) return
      const dialogs = document.querySelectorAll('[aria-modal="true"]')
      if (dialogs.length && !dialogs[dialogs.length - 1].contains(modalRef.current)) return
      if (document.querySelector('.modal-shell-overlay--confirm')) return
      if (!fullscreen && (event.defaultPrevented || editor.getEditingShape())) return
      const modifier = event.ctrlKey || event.metaKey
      if (fullscreen && modifier && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        event.stopPropagation()
        if (event.shiftKey) redo()
        else undo()
        return
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (!activeClipId) return
        event.preventDefault()
        event.stopPropagation()
        deleteSelected()
        return
      }
      if (modifier && event.key.toLowerCase() === 'b') {
        event.preventDefault()
        event.stopPropagation()
        splitAtPlayhead()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  })

  // 让 ModalShell 统一处理 Esc 和下拉，避免多个捕获监听同时关掉父工作台。
  const closeTopTimelineLayer = (): void => {
    if (modalRef.current?.dataset.timelineGesture) return
    const active = document.activeElement
    if (active instanceof HTMLTextAreaElement && active.dataset.tlSubInlineEdit === 'true') {
      active.blur()
      return
    }
    if (document.fullscreenElement?.classList.contains('tl-preview')) {
      void document.exitFullscreen().catch(() => undefined)
      return
    }
    setFullscreen(false)
  }

  // 全屏编辑：拖动分隔条调整时间轴高度（默认正好三条轨道，范围 1 条轨道 ~ 视口的 62%）。
  const beginTimelineResize = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!primaryTimelinePointer(event)) return
    event.preventDefault()
    event.stopPropagation()
    const modal = event.currentTarget.closest('.tl-modal')
    if (!modal) return
    const rect = modal.getBoundingClientRect()
    const minHeight = TIMELINE_UI.rulerHeight + TIMELINE_UI.trackHeight + TIMELINE_UI.toolbarHeight
    const maxHeight = rect.height * 0.62
    const onMove = (moveEvent: PointerEvent): void => {
      const next = rect.bottom - 8 - moveEvent.clientY
      setTimelineHeightPx(Math.round(Math.min(maxHeight, Math.max(minHeight, next))))
    }
    beginGesture(event, {
      move: onMove,
      end: onMove,
      cancel: () => setTimelineHeightPx(timelineHeightPx)
    })
  }

  const surface = (
    <TimelineSurface
      data={data}
      selectedClipId={activeClipId}
      onSelectClip={selectClip}
      playheadMs={playheadMs}
      onSeek={seekFromRuler}
      pixelsPerSecond={pixelsPerSecond}
      onZoom={setPixelsPerSecond}
      onCommit={commit}
      onAddMedia={(trackId) => void importMediaToTrack(trackId)}
      onDropAsset={(asset, trackId, startMs) => void addAssetToTrack(asset, trackId, startMs)}
      onSplit={splitAtPlayhead}
      onSplitKeep={splitKeepAtPlayhead}
      onDeleteClip={deleteSelected}
      onUndo={undo}
      onRedo={redo}
      snapEnabled={snapEnabled}
      onToggleSnap={() => setSnapEnabled((value) => !value)}
      mediaTitles={mediaTitles}
      onToggleFullscreen={() => {
        if (!fullscreen) {
          const selected = selectedClipId ? findClip(data, selectedClipId) : undefined
          setFilter(selected?.kind === 'subtitle' ? 'subtitle' : 'all')
        }
        setFullscreen(!fullscreen)
      }}
      fullscreen={fullscreen}
    />
  )

  if (!parsed.ok) {
    return (
      <div className="tl-error" data-node-pointer="control">
        <p>{parsed.reason}</p>
        <button
          type="button"
          className="btn-ghost"
          data-node-pointer="control"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={async () => {
            const ownsNode = nodeLifetime(editor, shape.id)
            const confirmed = await useConfirmStore.getState().confirm({
              title: '重置轨道线？',
              message: '原有轨道、片段和引用素材记录将被清空。建议先备份项目。',
              confirmText: '重置轨道线',
              danger: true
            })
            if (!confirmed || !ownsNode() || !commit(createEmptyTimeline(), 'timeline-reset')) return
            selectClip(null)
            setPlayheadMs(0)
          }}
        >
          重置轨道线
        </button>
      </div>
    )
  }

  const embeddedSelectedSubtitle = !fullscreen && activeClipId
    ? data.clips.find((c) => c.id === selectedClipId && c.kind === 'subtitle') ?? null
    : null

  return (
    <div
      className="tl-body"
      ref={surfaceRef}
      data-timeline-selected={!fullscreen && activeClipId ? 'true' : undefined}
    >
      {fullscreen ? null : (
        <TimelineRefStrip
          assets={allRefs}
          mediaTitles={mediaTitles}
          surfaceRef={surfaceRef}
          onRemoveReference={canRemoveReferences ? removeTimelineReference : undefined}
          onAddAssets={(assets, trackId, startMs) =>
            void addAssetsToTrack(assets, trackId, startMs)
          }
        />
      )}
      {fullscreen ? null : surface}
      {embeddedSelectedSubtitle ? (
        <div
          className="tl-inline-sub-bar"
          data-node-pointer="control"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <span className="tl-inline-sub-tag">
            <Icon name="asr-subtitle" size={12} />
            字幕
          </span>
          <input
            type="text"
            className="tl-inline-sub-input"
            data-node-pointer="control"
            placeholder="输入字幕内容…"
            readOnly={data.tracks.find((t) => t.id === embeddedSelectedSubtitle.trackId)?.locked}
            value={embeddedSelectedSubtitle.text ?? ''}
            onKeyDown={(event) => event.stopPropagation()}
            onFocus={(event) => {
              if (event.currentTarget.value === '请输入字幕内容') {
                event.currentTarget.select()
              }
            }}
            onChange={(event) =>
              handleUpdateSubtitleText(embeddedSelectedSubtitle.id, event.target.value)
            }
          />
        </div>
      ) : null}
      {fullscreen
        ? createPortal(
            <ModalShell
              size="fullscreen"
              title="轨道线"
              ariaLabel="轨道线全屏编辑"
              hideHeader
              bodyClassName="modal-shell-body--flush"
              onClose={closeTopTimelineLayer}
            >
              {/* 2026-11-21 弹窗统一：tl-modal 壳退役（编辑台自带工具栏，hideHeader 模式）。 */}
              <div
                className="tl-modal"
                ref={modalRef}
                onPointerDown={(event) => event.stopPropagation()}
              >
                <TimelineEditorStage
                  projectId={project?.id ?? ''}
                  data={previewData}
                  resolution={resolutionLabel}
                  playheadMs={playheadMs}
                  onSeek={setPlayheadMs}
                  onScrub={seekFromRuler}
                  seekRevision={seekRevision}
                  onSelectClip={selectClip}
                  onAddAssets={(assets, trackId, startMs) =>
                    void addAssetsToTrack(assets, trackId, startMs)
                  }
                  references={allRefs}
                  onRemoveReference={canRemoveReferences ? removeTimelineReference : undefined}
                  mediaTitles={mediaTitles}
                  onImportLocal={() => void importLocalReferences()}
                  onImportCanvas={importCanvasSelection}
                  onExport={() => void exportComposition()}
                  onClose={() => setFullscreen(false)}
                  exporting={exporting}
                  filter={filter}
                  onFilterChange={setFilter}
                  selectedClipId={selectedClipId}
                  onAddSubtitle={handleAddSubtitle}
                  onUpdateSubtitleText={handleUpdateSubtitleText}
                  onUpdateSubtitleStyle={handleUpdateSubtitleStyle}
                  onRecognizeSubtitles={(backend) => void handleRecognizeSubtitles(backend)}
                  recognizing={recognizingSubtitles}
                  hasUpstreamSubtitles={connectedSubtitles.length > 0}
                  onImportUpstreamSubtitles={handleImportUpstreamSubtitles}
                />
                <div
                  className="tl-timeline-splitter"
                  role="separator"
                  aria-label="调整时间轴高度"
                  onPointerDown={beginTimelineResize}
                />
                <div className="tl-timeline-pane" style={{ height: `${timelineHeightPx}px` }}>
                  {surface}
                </div>
              </div>
            </ModalShell>,
            document.body
          )
        : null}
    </div>
  )
}

export const TIMELINE_BODY_LIMITS = TIMELINE_LIMITS
