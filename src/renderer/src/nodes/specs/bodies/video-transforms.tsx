import { useDesktopWorkbenchFullscreen } from '../../../canvas/use-desktop-workbench-fullscreen'
import { RangeInput } from '../../../components/RangeInput'
import { NodeIdentity, NodePrimaryButton } from '../../../canvas/NodePresentation'
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { stopEventPropagation, useEditor, useValue, type Editor, type TLShapeId } from 'tldraw'
import { MAX_VIDEO_MARKERS, readVideoMarkers, resolveVideoMarkerSnap } from '@shared/video-markers'
import { useVideoScrubPreview } from './use-video-scrub-preview'
import { planGraphPatch } from '../../../canvas/graph-patch'
import type { NodeBodyProps, NodeSettingsProps } from '../../registry'
import { mediaUrl } from '../../registry'
import { gatherUpstreamMedia, gatherUpstreamMediaSources, countIncomingConnections } from '../../../canvas/graph'
import { markUndoPoint } from '../../../canvas/history'
import { readNodeConfig } from '../../../canvas/node-persistence'
import type { NodeCardShape } from '../../../canvas/NodeCardShape'
import { useAppStore } from '../../../stores/app'
import { useGatewayStore } from '../../../stores/gateway'
import { toast } from '../../../stores/toast'
import { runNodeManually } from '../../../engine/executor'
import { guiWorkflowInputOptions } from '../../../stores/workflowInput'
import { Icon } from '../../../components/Icon'
import { ModalShell } from '../../../components/ModalShell'
import { modalBtn } from '../../../components/modal-btn'
import { AppSelect } from '../../../components/AppSelect'
import { projectNodeOutputs } from '../../nodeValues'
import {
  MediaFileActions,
  MediaSourceBadge,
  useClickGuard,
  createImageContinuation,
  createVideoContinuation
} from './shared'
import {
  parseVideoFrameConfig,
  parseVideoClipConfig,
  parseVideoAudioConfig,
  parseVocalSeparationConfig,
  serializeVideoFrameConfig,
  serializeVideoClipConfig,
  serializeVideoAudioConfig
} from '@shared/video-transform'
import type {
  VideoFrameConfig,
  VideoClipConfig,
  VideoAudioConfig,
  ClipQuality,
  AudioFormat,
  VocalSeparationConfig,
  VocalMode
} from '@shared/video-transform'
import './node-workbench.css'

type BodyMode = 'frame' | 'clip' | 'audio'

const clamp = (value: number, max: number): number => Math.min(Math.max(0, value), max)
const timeLabel = (value: number): string => `${(value / 1000).toFixed(2)}s`

/** 格式化时间码 mm:ss.mmm */
function timecode(ms: number): string {
  const roundedMs = Math.round(ms)
  const totalSec = roundedMs / 1000
  const mm = Math.floor(totalSec / 60)
  const ss = Math.floor(totalSec % 60)
  const mmm = roundedMs % 1000
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(mmm).padStart(3, '0')}`
}

function workbenchTimecode(ms: number): string {
  const hours = Math.floor(ms / 3600000)
  return `${String(hours).padStart(2, '0')}:${timecode(ms % 3600000)}`
}

// ── 统一时间轴组件 ──

/** 手动时间码输入：接受 mm:ss.mmm 或纯秒数；合法值防抖自动提交，blur/卸载立即提交 */
function TimeInput({
  label,
  valueMs,
  full = false,
  max,
  onCommit
}: {
  label?: string
  valueMs: number
  full?: boolean
  max: number
  onCommit: (ms: number) => void
}): React.JSX.Element {
  const format = full ? workbenchTimecode : timecode
  const [text, setText] = useState(format(valueMs))
  // 实时保存：手输时间码防抖提交，工作台/面板关闭不触发 blur 也不会丢。
  const pendingRef = useRef<number | null>(null)
  const timerRef = useRef<number | null>(null)
  const commitRef = useRef(onCommit)
  const valueMsRef = useRef(valueMs)
  // ref 同步在渲染后的 effect 里完成（react-hooks/refs）；事件与定时器读到的是最新值。
  useEffect(() => {
    commitRef.current = onCommit
    valueMsRef.current = valueMs
  })

  const parseTimecode = (s: string): number | null => {
    const parts = s.trim().split(':')
    if (parts.length === 1) {
      const sec = parseFloat(parts[0])
      return Number.isNaN(sec) ? null : Math.round(sec * 1000)
    }
    if (full && parts.length === 3) {
      const [hours, minutes, seconds] = parts.map(Number)
      return parts.every((part) => part !== '') && [hours, minutes, seconds].every(Number.isFinite)
        ? Math.round((hours * 3600 + minutes * 60 + seconds) * 1000)
        : null
    }
    if (parts.length === 2) {
      const mm = parseInt(parts[0], 10)
      const ss = parseFloat(parts[1])
      return Number.isNaN(mm) || Number.isNaN(ss) ? null : Math.round((mm * 60 + ss) * 1000)
    }
    return null
  }

  const commitPending = (): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (pendingRef.current === null) return
    const ms = pendingRef.current
    pendingRef.current = null
    if (ms !== valueMsRef.current) commitRef.current(ms)
  }
  const unmountCommitRef = useRef(commitPending)
  useEffect(() => {
    unmountCommitRef.current = commitPending
  })
  useEffect(() => () => unmountCommitRef.current(), [])

  // 拖动时间轴/播放位置回灌显示；用户有未提交草稿时不打断输入。
  useEffect(() => {
    if (pendingRef.current === null) setText(format(valueMs))
  }, [format, valueMs])

  const handleBlur = (): void => {
    const ms = parseTimecode(text)
    if (ms !== null) {
      pendingRef.current = null
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      if (clamp(ms, max) !== valueMsRef.current) onCommit(clamp(ms, max))
    } else {
      setText(format(valueMs))
    }
  }

  return (
    <label className="video-timeline-input">
      {label && <span>{label}</span>}
      <input
        type="text"
        value={text}
        onPointerDown={(e) => e.stopPropagation()}
        onChange={(event): void => {
          const next = event.currentTarget.value
          setText(next)
          const ms = parseTimecode(next)
          if (ms === null) return
          pendingRef.current = clamp(ms, max)
          if (timerRef.current !== null) window.clearTimeout(timerRef.current)
          timerRef.current = window.setTimeout(commitPending, 600)
        }}
        onBlur={handleBlur}
        onKeyDown={(event): void => {
          if (event.key === 'Enter') event.currentTarget.blur()
          if (event.key === 'Escape') {
            setText(format(valueMs))
            pendingRef.current = null
            if (timerRef.current !== null) {
              window.clearTimeout(timerRef.current)
              timerRef.current = null
            }
            event.currentTarget.blur()
          }
        }}
      />
    </label>
  )
}

/** 波形画布组件：接收归一化峰值数组并在 canvas 上绘制竖条 */
function Waveform({
  peaks,
  durationMs,
  startMs,
  endMs
}: {
  peaks: number[]
  durationMs: number
  startMs?: number
  endMs?: number
}): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect((): void => {
    const canvas = canvasRef.current
    if (!canvas || peaks.length === 0) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = window.devicePixelRatio || 1
    const rect = canvas.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return
    canvas.width = rect.width * dpr
    canvas.height = rect.height * dpr
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    const w = rect.width
    const h = rect.height
    const midY = h / 2
    const max = Math.max(1, durationMs)
    const startX = startMs !== undefined ? (startMs / max) * w : 0
    const endX = endMs !== undefined ? (endMs / max) * w : w

    ctx.clearRect(0, 0, w, h)

    const barWidth = w / peaks.length
    const gap = Math.max(0.5, barWidth * 0.15)
    // 竖条取槽位的一半并居中，保持音波细致观感。
    const barDrawWidth = (barWidth - gap) / 2

    for (let i = 0; i < peaks.length; i++) {
      const x = i * barWidth
      const inRegion = x + barWidth / 2 >= startX && x + barWidth / 2 <= endX
      const amplitude = Math.max(0.5, peaks[i] * (h * 0.42))
      ctx.fillStyle = inRegion ? '#f472b6' : 'rgba(148, 163, 184, 0.3)'
      ctx.fillRect(x + (barWidth - barDrawWidth) / 2, midY - amplitude, barDrawWidth, amplitude * 2)
    }
  }, [peaks, durationMs, startMs, endMs])

  return <canvas ref={canvasRef} className="video-timeline-waveform" />
}

interface TimelineScrub {
  trackRef: RefObject<HTMLDivElement | null>
  start: () => void
  preview: (timeMs: number) => void
  finish: (timeMs: number | null) => void
}

interface TimelineDrag {
  pointerId: number
  kind: 'point' | 'start' | 'end' | 'playhead'
  offsetMs: number
  snappedMs: number | null
  bounds: DOMRect
  handle: HTMLElement | null
  pendingX: number | null
  positionMs: number | null
}

function MediaTimeline({
  durationMs,
  pointMs,
  startMs,
  endMs,
  progressMs,
  markers,
  integrated = false,
  fps,
  thumbnails,
  waveform,
  isPlaying,
  loopEnabled,
  onSeek,
  onPoint,
  onRange,
  scrub,
  onCommit,
  onPlayPause,
  onToggleLoop
}: {
  durationMs: number
  /** 单游标模式（取帧）传入此值 */
  pointMs?: number
  /** 双游标模式（截取/提音）传入这两个值 */
  startMs?: number
  endMs?: number
  /** 播放时间轴上的进度 */
  progressMs?: number
  markers?: readonly number[]
  /** 紧凑播放器模式：进度与截取范围共用轨道，控制项由调用方渲染 */
  integrated?: boolean
  fps: number | null
  /** 8~12 张缩略图 data URL 数组 */
  thumbnails?: string[]
  /** 归一化音频峰值数组（仅提音模式传入） */
  waveform?: number[]
  /** 当前是否播放中 */
  isPlaying?: boolean
  /** 区间循环是否启用（仅双游标模式） */
  loopEnabled?: boolean
  onSeek: (timeMs: number) => void
  onPoint?: (timeMs: number) => void
  onRange?: (startMs: number, endMs: number) => void
  scrub?: TimelineScrub
  onCommit: () => void
  /** 播放/暂停回调 */
  onPlayPause?: () => void
  /** 切换区间循环 */
  onToggleLoop?: () => void
}): React.JSX.Element {
  const max = Math.max(1, durationMs)
  const isPoint = typeof pointMs === 'number'
  const currentStart = clamp(startMs ?? 0, Math.max(0, max - 1))
  const currentEnd = Math.max(currentStart + 1, clamp(endMs ?? max, max))
  const currentPoint = clamp(pointMs ?? 0, max)
  const percent = (value: number): string => `${(value / max) * 100}%`
  const frameInterval = fps ? 1000 / fps : null
  const frameAt = (ms: number): number => (fps ? Math.round((ms / 1000) * fps) + 1 : 0)
  const hasFrames = !!frameInterval

  const stepFrame = (current: number, dir: 1 | -1): number =>
    frameInterval ? clamp(current + dir * frameInterval, max) : current

  const handleBtn =
    (fn: () => void) =>
    (event: React.MouseEvent): void => {
      stopEventPropagation(event)
      fn()
    }

  // 取帧逐帧
  const prevPoint = (): void => {
    const t = stepFrame(currentPoint, -1)
    onSeek(t)
    onPoint?.(t)
    onCommit()
  }
  const nextPoint = (): void => {
    const t = stepFrame(currentPoint, 1)
    onSeek(t)
    onPoint?.(t)
    onCommit()
  }

  const drag = useRef<TimelineDrag | null>(null)
  const dragFrame = useRef(0)

  useEffect(() => () => cancelAnimationFrame(dragFrame.current), [])

  const clientXToMs = (x: number, bounds: DOMRect): number => {
    return bounds.width > 0 ? ((x - bounds.left) / bounds.width) * max : 0
  }

  const applyDrag = (kind: 'point' | 'start' | 'end' | 'playhead', timeMs: number): void => {
    const ms = clamp(timeMs, max)
    if (kind === 'playhead') {
      onSeek(ms)
    } else if (kind === 'point') {
      onSeek(ms)
      onPoint?.(ms)
    } else if (kind === 'start') {
      const start = Math.min(ms, currentEnd - 1)
      onSeek(start)
      onRange?.(start, currentEnd)
    } else {
      const end = Math.max(ms, currentStart + 1)
      onSeek(end)
      onRange?.(currentStart, end)
    }
  }

  const resolveDragTime = (active: TimelineDrag, x: number): number => {
    const timeMs = clientXToMs(x, active.bounds) - active.offsetMs
    const min = active.kind === 'end' ? currentStart + 1 : 0
    const limit = active.kind === 'start' ? currentEnd - 1 : max
    if (markers?.length && active.bounds.width > 0) {
      active.snappedMs = resolveVideoMarkerSnap(timeMs, markers, max / active.bounds.width, active.snappedMs, min, limit)
    }
    return Math.max(min, Math.min(limit, Math.round(active.snappedMs ?? timeMs)))
  }

  const paintScrub = (active: TimelineDrag, track: HTMLDivElement, timeMs: number): void => {
    active.positionMs = timeMs
    if (active.kind === 'start' || active.kind === 'end') {
      track.style.setProperty(`--${active.kind}`, percent(timeMs))
      active.handle?.setAttribute('aria-valuenow', String(timeMs))
    }
  }

  const handleTrackPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || drag.current) return
    event.preventDefault()
    stopEventPropagation(event)
    const track = event.currentTarget
    const bounds = track.getBoundingClientRect()
    const ms = clientXToMs(event.clientX, bounds)
    const handle = (event.target as Element).closest<HTMLElement>('[data-handle]')
    const kind = handle?.dataset.handle === 'playhead'
      ? 'playhead'
      : isPoint
      ? 'point'
      : handle?.dataset.handle === 'start' ||
          (!handle && Math.abs(ms - currentStart) <= Math.abs(ms - currentEnd))
        ? 'start'
        : 'end'
    const handleMs = kind === 'playhead' ? progressMs ?? 0 :
      kind === 'point' ? currentPoint : kind === 'start' ? currentStart : currentEnd
    const active: TimelineDrag = {
      pointerId: event.pointerId, kind, offsetMs: handle ? ms - handleMs : 0, snappedMs: null, bounds,
      handle: handle ?? track.querySelector<HTMLElement>(`[data-handle="${kind}"]`),
      pendingX: null, positionMs: null
    }
    drag.current = active
    track.setPointerCapture(event.pointerId)
    if (scrub) {
      scrub.start()
      if (!handle) {
        const timeMs = resolveDragTime(active, event.clientX)
        paintScrub(active, track, timeMs)
        scrub.preview(timeMs)
      }
    } else if (!handle) {
      applyDrag(kind, ms)
    }
  }

  const handleTrackPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const active = drag.current
    if (!active || active.pointerId !== event.pointerId) return
    stopEventPropagation(event)
    if (!scrub) {
      applyDrag(active.kind, clientXToMs(event.clientX, active.bounds) - active.offsetMs)
      return
    }
    active.pendingX = event.clientX
    if (dragFrame.current) return
    const track = event.currentTarget
    dragFrame.current = requestAnimationFrame(() => {
      dragFrame.current = 0
      if (drag.current !== active || active.pendingX === null) return
      const timeMs = resolveDragTime(active, active.pendingX)
      active.pendingX = null
      if (active.positionMs !== timeMs) {
        paintScrub(active, track, timeMs)
        scrub.preview(timeMs)
      }
    })
  }

  const finishTrackDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    const active = drag.current
    if (!active || active.pointerId !== event.pointerId) return
    stopEventPropagation(event)
    drag.current = null
    if (scrub) {
      cancelAnimationFrame(dragFrame.current)
      dragFrame.current = 0
      const moved = active.pendingX !== null || active.positionMs !== null
      const finalX = event.type === 'pointerup' && moved ? event.clientX : active.pendingX
      const timeMs = finalX === null ? active.positionMs : resolveDragTime(active, finalX)
      if (timeMs !== null) {
        paintScrub(active, event.currentTarget, timeMs)
        if (active.kind === 'start') onRange?.(timeMs, currentEnd)
        if (active.kind === 'end') onRange?.(currentStart, timeMs)
      }
      scrub.finish(timeMs)
    }
    onCommit()
  }

  return (
    <div className={`video-timeline ${integrated ? 'integrated' : ''}`} aria-label="媒体时间轴">
      {/* 缩略图条 */}
      {!integrated && thumbnails && thumbnails.length > 0 && (
        <div className="video-timeline-thumbnails">
          {thumbnails.map((src, i) => (
            <img key={i} src={src} alt="" draggable={false} />
          ))}
        </div>
      )}

      {/* 波形（仅提音模式传入 peaks 时渲染） */}
      {waveform && waveform.length > 0 && (
        <Waveform
          peaks={waveform}
          durationMs={max}
          startMs={isPoint ? undefined : currentStart}
          endMs={isPoint ? undefined : currentEnd}
        />
      )}

      {/* 时间标签 */}
      {!integrated && (
        <div className="video-timeline-ruler">
          <span>00:00.000</span>
          <span>{timecode(max)}</span>
        </div>
      )}

      {/* 滑块轨道：手柄与粉色柱共用同一百分比坐标系 */}
      <div
        ref={scrub?.trackRef}
        className="video-timeline-track"
        data-point={isPoint || undefined}
        style={
          {
            ...(isPoint
              ? { '--point': percent(currentPoint) }
              : { '--start': percent(currentStart), '--end': percent(currentEnd) }),
            ...(integrated && typeof progressMs === 'number'
              ? { '--played': percent(clamp(progressMs, max)) }
              : {})
          } as React.CSSProperties
        }
        onPointerDown={handleTrackPointerDown}
        onPointerMove={handleTrackPointerMove}
        onPointerUp={finishTrackDrag}
        onPointerCancel={finishTrackDrag}
        onLostPointerCapture={finishTrackDrag}
        onDragStart={(event) => event.preventDefault()}
      >
        {integrated && thumbnails && thumbnails.length > 0 && (
          <div className="video-timeline-thumbnails" aria-hidden="true">
            {thumbnails.map((src, index) => (
              <img key={index} src={src} alt="" draggable={false} />
            ))}
          </div>
        )}
        {integrated && typeof progressMs === 'number' && (
          <span className="video-operations-playhead" data-handle="playhead" aria-hidden="true" />
        )}
        {isPoint ? (
          <div
            className={integrated ? 'video-operations-playhead' : 'video-timeline-handle'}
            data-handle="point"
            style={{ left: percent(currentPoint) }}
            role="slider"
            aria-label="取帧位置"
            aria-valuemin={0}
            aria-valuemax={max}
            aria-valuenow={currentPoint}
          />
        ) : (
          <>
            <div
              className="video-timeline-handle"
              data-handle="start"
              style={{ left: 'var(--start)' }}
              role="slider"
              aria-label="起始时间"
              aria-valuemin={0}
              aria-valuemax={max}
              aria-valuenow={currentStart}
            />
            <div
              className="video-timeline-handle"
              data-handle="end"
              style={{ left: 'var(--end)' }}
              role="slider"
              aria-label="结束时间"
              aria-valuemin={0}
              aria-valuemax={max}
              aria-valuenow={currentEnd}
            />
          </>
        )}
      </div>

      {/* 其他场景继续使用传统时间轴控件；紧凑播放器在轨道下方统一渲染控制栏 */}
      {!integrated && (
        <>
          <div className="video-timeline-controls">
            {onPlayPause && (
              <button
                type="button"
                className="video-timeline-btn"
                onPointerDown={stopEventPropagation}
                onClick={handleBtn(onPlayPause)}
                title={isPlaying ? '暂停' : '播放'}
              >
                {isPlaying ? '\u23F8' : '\u25B6'}
              </button>
            )}
            {onToggleLoop && (
              <button
                type="button"
                className={`video-timeline-btn ${loopEnabled ? 'active' : ''}`}
                onPointerDown={stopEventPropagation}
                onClick={handleBtn(onToggleLoop)}
                title={loopEnabled ? '关闭区间循环' : '开启区间循环'}
              >
                {'\u21BB'}
              </button>
            )}
            {isPoint ? (
              <>
                <button
                  type="button"
                  className="video-timeline-btn"
                  disabled={!hasFrames}
                  onPointerDown={stopEventPropagation}
                  onClick={handleBtn(prevPoint)}
                  title="上一帧"
                >
                  {'\u23EE'}
                </button>
                <button
                  type="button"
                  className="video-timeline-btn"
                  disabled={!hasFrames}
                  onPointerDown={stopEventPropagation}
                  onClick={handleBtn(nextPoint)}
                  title="下一帧"
                >
                  {'\u23ED'}
                </button>
                <TimeInput
                  key={`point-${currentPoint}`}
                  valueMs={currentPoint}
                  max={max}
                  onCommit={(ms): void => {
                    onSeek(ms)
                    onPoint?.(ms)
                    onCommit()
                  }}
                />
              </>
            ) : (
              <>
                <TimeInput
                  key={`start-${currentStart}`}
                  label="起"
                  valueMs={currentStart}
                  max={max}
                  onCommit={(ms): void => {
                    const t = Math.min(ms, currentEnd - 1)
                    onSeek(t)
                    onRange?.(t, currentEnd)
                    onCommit()
                  }}
                />
                <TimeInput
                  key={`end-${currentEnd}`}
                  label="终"
                  valueMs={currentEnd}
                  max={max}
                  onCommit={(ms): void => {
                    const t = Math.max(ms, currentStart + 1)
                    onSeek(t)
                    onRange?.(currentStart, t)
                    onCommit()
                  }}
                />
              </>
            )}
          </div>

          {/* 读数 */}
          <div className="video-timeline-readout">
            {isPoint ? (
              <strong>{timecode(currentPoint)}</strong>
            ) : (
              <strong>
                {timecode(currentStart)} — {timecode(currentEnd)}
              </strong>
            )}
            <span>
              {fps ? `${fps.toFixed(2)} fps · ` : ''}
              {isPoint
                ? `第 ${frameAt(currentPoint)} 帧`
                : `时长 ${timeLabel(currentEnd - currentStart)}`}
            </span>
          </div>
        </>
      )}
    </div>
  )
}

// ── 裁剪工作台弹窗（A2：抽帧/截视频/截音频从右侧面板改为弹窗，看得更清晰）──

function VideoTrimWorkbench({
  shape,
  editor,
  projectId,
  mode,
  onClose
}: {
  shape: NodeCardShape
  editor: Editor
  projectId: string
  mode: BodyMode
  onClose: () => void
}): React.JSX.Element {
  useDesktopWorkbenchFullscreen()
  const title = mode === 'frame' ? '抽帧' : mode === 'clip' ? '视频截取' : '截音频'
  return createPortal(
    <ModalShell
      size="xl"
      title={`${title}工作台`}
      ariaLabel={`${title}工作台`}
      className="video-trim-dialog"
      bodyClassName="modal-shell-body--flush"
      onClose={onClose}
    >
      {/* 2026-11-21 弹窗统一：壳换 ModalShell，工作区结构原样保留。 */}
      <div className="video-trim-workbench">
        <div className="video-trim-workbench-body">
          <VideoTransformSettings
            shape={shape}
            editor={editor}
            projectId={projectId}
            mode={mode}
            onRunSubmitted={onClose}
          />
        </div>
      </div>
    </ModalShell>,
    document.body
  )
}

type VideoOperationMode = 'clip' | 'frame'
type ClipOutput = 'video-only' | 'audio-only' | 'video-with-audio'

/** 从视频来源统一打开的工作台；配置先保存在弹窗状态，确认后才创建真实节点。 */
export function VideoOperationsWorkbench({
  source,
  sourceMedia,
  editingClip,
  editor,
  initialMode = 'clip',
  onClose
}: {
  source: NodeCardShape
  sourceMedia?: { mediaId: string; mediaPath: string }
  editingClip?: NodeCardShape
  editor: Editor
  initialMode?: VideoOperationMode
  onClose: () => void
}): React.JSX.Element {
  useDesktopWorkbenchFullscreen()

  const videoRef = useRef<HTMLVideoElement>(null)
  const previewWrapRef = useRef<HTMLDivElement>(null)
  const playerRef = useRef<HTMLDivElement>(null)
  const clipTrackRef = useRef<HTMLDivElement>(null)
  const rulerRef = useRef<HTMLInputElement>(null)
  const timeLabelRef = useRef<HTMLSpanElement>(null)
  const rulerDrag = useRef<{
    msPerPixel: number
    snappedMs: number | null
    pendingMs: number | null
    positionMs: number | null
  } | null>(null)
  const rulerFrame = useRef(0)
  const scrubPreview = useVideoScrubPreview(videoRef)
  const project = useAppStore((state) => state.currentProject)
  const providers = useGatewayStore((state) => state.providers)
  const videoOutput = projectNodeOutputs(source)['out-video']
  const sourceMediaId = sourceMedia?.mediaId ??
    (videoOutput?.kind === 'video' ? videoOutput.mediaId : (source.props.mediaId ?? ''))
  const sourceMediaPath = sourceMedia?.mediaPath ??
    (videoOutput?.kind === 'video' ? videoOutput.mediaPath : (source.props.mediaPath ?? ''))
  const [savedClip] = useState(() =>
    editingClip ? parseVideoClipConfig(readNodeConfig(editingClip)) : undefined
  )
  const needsInitialRange = useRef(!savedClip)

  const [mode, setMode] = useState<VideoOperationMode>(initialMode)
  const [durationMs, setDurationMs] = useState(0)
  const [thumbnailResult, setThumbnailResult] = useState<{
    sourceMediaId: string
    projectId: string
    thumbnails: string[]
  } | null>(null)
  const savedPreview = savedClip?.preview
  const restoredTimeMs = savedPreview?.timeMs ?? savedClip?.startMs ?? 0
  const [currentTimeMs, setCurrentTimeMs] = useState(restoredTimeMs)
  const savedMarkers = useValue('video timeline markers', () => editor.getShape(source.id)?.meta.videoMarkers,
    [editor, source.id])
  const tags = readVideoMarkers(savedMarkers).find((entry) => entry.mediaId === sourceMediaId)?.timesMs ?? []
  const [previewBounds, setPreviewBounds] = useState({ width: 0, height: 0 })
  const [fps, setFps] = useState<number | null>(null)
  const [videoAspectRatio, setVideoAspectRatio] = useState<number | null>(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [isMuted, setIsMuted] = useState(savedPreview?.muted ?? false)
  const [volume, setVolume] = useState(savedPreview?.volume ?? 1)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [clipCfg, setClipCfg] = useState<VideoClipConfig>(() => savedClip ?? ({
    ...parseVideoClipConfig(''),
    audioSampleRate: 48000
  }))
  const [frameCfg, setFrameCfg] = useState<VideoFrameConfig>(() => parseVideoFrameConfig(''))
  const [clipOutput, setClipOutput] = useState<ClipOutput>(() => {
    if (savedClip?.keepAudio && !savedClip.keepVideo) return 'audio-only'
    if (savedClip?.keepVideo && !savedClip.includeAudio) return 'video-only'
    return 'video-with-audio'
  })
  const [extractVocals, setExtractVocals] = useState(savedClip?.extractVocals ?? false)
  const [vocalCfg, setVocalCfg] = useState<VocalSeparationConfig>(() => ({
    ...parseVocalSeparationConfig(''),
    mode: savedClip?.vocalMode ?? 'quality',
    outputAccompaniment: false
  }))
  const [localCapabilities, setLocalCapabilities] = useState<Awaited<
    ReturnType<typeof window.api.getLocalMediaCapabilities>
  > | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const max = durationMs || Math.max(clipCfg.endMs, frameCfg.timeMs + 1, 1000)
  const thumbnails =
    thumbnailResult?.sourceMediaId === sourceMediaId && thumbnailResult.projectId === project?.id
      ? thumbnailResult.thumbnails
      : []
  const hasVideoDuration = durationMs > 0
  const tagTime = Math.round(clamp(currentTimeMs, durationMs))
  const atTag = tags.includes(tagTime)
  const updateMarker = (action: 'add' | 'remove', timeMs: number): void => {
    if (!sourceMediaId || editor.getIsReadonly() || (action === 'add' && tags.includes(timeMs))) return
    const result = planGraphPatch(editor, [{
      action: 'node.update', nodeId: source.id, videoMarker: { action, mediaId: sourceMediaId, timeMs }
    }], [])
    if (!result.ok) {
      toast(result.issue.code === 'VIDEO_MARKER_LIMIT' ? `最多可添加 ${MAX_VIDEO_MARKERS} 个标签` : '无法更新视频标签')
      return
    }
    editor.run(() => result.plan.apply(editor), { history: 'ignore' })
  }
  const fittedPlayerWidth =
    videoAspectRatio && previewBounds.width > 0 && previewBounds.height > 0
      ? Math.min(previewBounds.width, previewBounds.height * videoAspectRatio)
      : null
  const playerFrameStyle = fittedPlayerWidth
    ? {
        width: `${fittedPlayerWidth}px`,
        height: `${fittedPlayerWidth / videoAspectRatio!}px`,
        aspectRatio: String(videoAspectRatio)
      }
    : undefined
  const needsVocalSeparation = mode === 'clip' && clipOutput === 'audio-only' && extractVocals
  const ffmpegAvailable = localCapabilities?.ok ? localCapabilities.data.ffmpeg.available : null
  const separatorAvailable = localCapabilities?.ok
    ? localCapabilities.data.audioSeparator.available
    : null
  const syncDuration = useCallback((nextDurationMs: number): void => {
    if (nextDurationMs <= 0) return
    const initialize = needsInitialRange.current
    needsInitialRange.current = false
    setDurationMs(nextDurationMs)
    setClipCfg((previous) => {
      const startMs = Math.min(previous.startMs, nextDurationMs - 1)
      const endMs = initialize ? nextDurationMs : Math.min(previous.endMs, nextDurationMs)
      return { ...previous, startMs, endMs: Math.max(startMs + 1, endMs) }
    })
    setFrameCfg((previous) => ({
      ...previous,
      timeMs: Math.min(previous.timeMs, Math.max(0, nextDurationMs - 1))
    }))
  }, [setClipCfg, setFrameCfg])

  useEffect(() => {
    let active = true
    void window.api.getLocalMediaCapabilities().then((result) => {
      if (active) setLocalCapabilities(result)
    })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    const wrap = previewWrapRef.current
    if (!wrap) return
    const updateBounds = (): void => {
      const width = wrap.clientWidth
      const height = wrap.clientHeight
      setPreviewBounds((previous) =>
        previous.width === width && previous.height === height ? previous : { width, height }
      )
    }
    updateBounds()
    const observer = new ResizeObserver(updateBounds)
    observer.observe(wrap)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const updateFullscreen = (): void =>
      setIsFullscreen(document.fullscreenElement === playerRef.current)
    document.addEventListener('fullscreenchange', updateFullscreen)
    return () => document.removeEventListener('fullscreenchange', updateFullscreen)
  }, [])

  useEffect(() => {
    if (!project || !sourceMediaId) return
    let active = true
    void window.api.probeVideo({ projectId: project.id, sourceMediaId }).then((result) => {
      if (!active || !result.ok) return
      syncDuration(result.data.durationMs)
      setFps(result.data.fps)
    })
    return () => {
      active = false
    }
  }, [project, sourceMediaId, syncDuration])

  useEffect(() => {
    if (!project?.id || !sourceMediaId || !hasVideoDuration) return
    let active = true
    const projectId = project.id
    void window.api
      .generateVideoThumbnails({ projectId, sourceMediaId, count: 10 })
      .then((result) => {
        if (active && result.ok)
          setThumbnailResult({ projectId, sourceMediaId, thumbnails: result.data.thumbnails })
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [project?.id, sourceMediaId, hasVideoDuration])

  const seek = (timeMs: number): void => {
    const safeTime = clamp(Math.round(timeMs), Math.max(0, durationMs))
    const video = videoRef.current
    if (video && video.currentTime !== safeTime / 1000) video.currentTime = safeTime / 1000
    setCurrentTimeMs(safeTime)
  }
  useEffect(() => {
    if (rulerRef.current && !rulerDrag.current) rulerRef.current.value = String(Math.min(currentTimeMs, durationMs))
  }, [currentTimeMs, durationMs])
  useEffect(() => () => cancelAnimationFrame(rulerFrame.current), [])

  // The timeline moves at display refresh rate even when the decoder has an outstanding seek.
  const paintPlaybackTime = (timeMs: number): void => {
    clipTrackRef.current?.style.setProperty('--played', `${(timeMs / max) * 100}%`)
    if (rulerRef.current) rulerRef.current.value = String(timeMs)
    if (timeLabelRef.current) timeLabelRef.current.textContent = workbenchTimecode(timeMs)
  }
  const previewPlaybackTime = (timeMs: number): void => {
    paintPlaybackTime(timeMs)
    scrubPreview.preview(timeMs)
  }
  const startScrub = (): void => {
    const focused = document.activeElement
    if (focused instanceof HTMLInputElement && focused.closest('.video-operations-time-fields')) focused.blur()
    scrubPreview.start()
  }
  const finishScrub = (timeMs: number | null): void => {
    scrubPreview.finish()
    if (timeMs !== null) {
      paintPlaybackTime(timeMs)
      seek(timeMs)
    } else {
      handleTimeUpdate()
    }
  }
  const resolveRulerTime = (active: NonNullable<typeof rulerDrag.current>, timeMs: number): number => {
    active.snappedMs = resolveVideoMarkerSnap(timeMs, tags, active.msPerPixel, active.snappedMs, 0, durationMs)
    return active.snappedMs ?? timeMs
  }
  const finishRulerDrag = (): void => {
    const active = rulerDrag.current
    if (!active) return
    rulerDrag.current = null
    cancelAnimationFrame(rulerFrame.current)
    rulerFrame.current = 0
    finishScrub(active.pendingMs === null ? active.positionMs : resolveRulerTime(active, active.pendingMs))
  }
  const saveRange = (startMs: number, endMs: number): void => {
    const start = Math.round(clamp(startMs, Math.max(0, max - 1)))
    const end = Math.round(Math.max(start + 1, clamp(endMs, max)))
    setClipCfg((previous) => ({ ...previous, startMs: start, endMs: end }))
  }
  const savePoint = (timeMs: number): void =>
    setFrameCfg((previous) => ({
      ...previous,
      mode: 'custom',
      timeMs: Math.round(clamp(timeMs, Math.max(0, max - 1)))
    }))
  const handleTimeUpdate = (): void => {
    const video = videoRef.current
    if (!video || scrubPreview.active.current || video.seeking) return
    setCurrentTimeMs(Math.round(video.currentTime * 1000))
  }
  const jumpBy = (deltaMs: number): void => {
    const nextTime = clamp(
      Math.round((videoRef.current?.currentTime ?? currentTimeMs / 1000) * 1000) + deltaMs,
      Math.max(0, durationMs)
    )
    seek(nextTime)
    if (mode === 'frame') savePoint(nextTime)
  }
  const togglePlayback = (): void => {
    const video = videoRef.current
    if (!video) return
    if (video.paused) void video.play().catch(() => toast('视频暂时无法播放'))
    else video.pause()
  }
  const toggleMute = (): void => {
    const video = videoRef.current
    if (!video) return
    const nextMuted = !video.muted
    video.muted = nextMuted
    setIsMuted(nextMuted)
  }
  const toggleFullscreen = (): void => {
    const player = playerRef.current
    if (!player) return
    const action =
      document.fullscreenElement === player ? document.exitFullscreen() : player.requestFullscreen()
    void action.catch(() => toast('无法切换全屏播放'))
  }

  const makeOperation = (): void => {
    if (!project) return toast('项目未就绪')
    if (!sourceMediaId || !sourceMediaPath) return toast('当前视频没有可用的媒体文件')
    setSubmitting(true)
    let targetNodeId: TLShapeId | null = null

    editor.run(() => {
      if (mode === 'frame') {
        targetNodeId = createVideoContinuation(editor, source, 'video-frame', {
          config: serializeVideoFrameConfig(frameCfg)
        })
        return
      }

      const clipConfig: VideoClipConfig = {
        ...clipCfg,
        preview: {
          timeMs: Math.round((videoRef.current?.currentTime ?? currentTimeMs / 1000) * 1000),
          volume: videoRef.current?.volume ?? volume,
          muted: videoRef.current?.muted ?? isMuted,
          playing: videoRef.current ? !videoRef.current.paused && !videoRef.current.ended : false,
          outputSettingsOpen: true
        },
        keepVideo: clipOutput !== 'audio-only',
        keepAudio: clipOutput === 'audio-only',
        includeAudio: clipOutput === 'video-with-audio',
        audioFormat: needsVocalSeparation ? 'wav' : clipCfg.audioFormat,
        extractVocals: needsVocalSeparation,
        vocalMode: vocalCfg.mode
      }
      const config = serializeVideoClipConfig(clipConfig)
      if (editingClip) {
        editor.updateShape({ id: editingClip.id, type: 'node-card', props: { config } })
        targetNodeId = editingClip.id
        return
      }
      const title = clipOutput === 'audio-only'
        ? (needsVocalSeparation ? '提取人声' : '提取音频')
        : '视频截取'
      targetNodeId = createVideoContinuation(editor, source, 'video-clip', { title, config })
    })

    if (!targetNodeId) {
      setSubmitting(false)
      return toast('无法创建视频操作节点，请检查来源视频与连线')
    }
    markUndoPoint(editor, editingClip && mode === 'clip' ? 'video-clip-config' : 'video-operation-create')
    const targetId = targetNodeId
    onClose()
    window.setTimeout(() => {
      void runNodeManually(
        editor,
        project.id,
        providers,
        targetId,
        undefined,
        undefined,
        undefined,
        guiWorkflowInputOptions
      )
    }, 0)
  }

  const separatorUnavailable =
    needsVocalSeparation && vocalCfg.mode === 'quality' && separatorAvailable === false

  return createPortal(
    <ModalShell
      size="xl"
      title="视频操作"
      className="video-operations-dialog"
      ariaLabel="视频操作工作台"
      hideHeader
      bodyClassName="modal-shell-body--flush"
      onClose={onClose}
    >
      {/* 2026-11-21 弹窗统一：壳换 ModalShell（hideHeader：自带三栏工具栏，
          标题/状态徽章/tabs/关闭按钮原位保留）；video-operations-dialog 类
          供 E2E 几何断言定位，皮肤 token 随类保留。 */}
      <div
        className="video-trim-workbench"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="video-trim-workbench-head video-operations-head">
          <div className="video-operations-title">
            <Icon name="video-asset" size={20} />
            <span>视频操作</span>
            <span className={`video-operations-status ${ffmpegAvailable === false ? 'warn' : ''}`}>
              <i />
              {ffmpegAvailable === null
                ? '检测本机媒体工具…'
                : ffmpegAvailable
                  ? 'FFmpeg 已就绪'
                  : 'FFmpeg 不可用'}
            </span>
          </div>
          <div
            className="video-operations-tabs"
            role="tablist"
            aria-label="视频操作类型"
            onKeyDown={(event) => {
              const { key } = event
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return
              event.preventDefault()
              event.stopPropagation()
              const next =
                key === 'Home'
                  ? 'clip'
                  : key === 'End'
                    ? 'frame'
                    : mode === 'clip'
                      ? 'frame'
                      : 'clip'
              setMode(next)
              event.currentTarget.querySelector<HTMLButtonElement>(`[data-mode="${next}"]`)?.focus()
            }}
          >
            {(
              [
                ['clip', '视频截取', 'clip'],
                ['frame', '抽帧', 'frame']
              ] as const
            ).map(([value, label, icon]) => (
              <button
                key={value}
                type="button"
                role="tab"
                id={`video-operation-tab-${value}`}
                data-mode={value}
                tabIndex={mode === value ? 0 : -1}
                aria-controls="video-operation-options"
                aria-selected={mode === value}
                className={mode === value ? 'active' : ''}
                onClick={() => setMode(value)}
              >
                <Icon name={icon} size={16} />
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="modal-shell-close video-operations-close"
            aria-label="关闭工作台"
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        <div className="video-operations-body">
          <div ref={playerRef} className="video-operations-workspace" aria-label="视频播放器">
            <div className="video-operations-player">
              <div ref={previewWrapRef} className="video-operations-preview-wrap">
                {sourceMediaPath ? (
                  <div className="video-operations-player-frame" style={playerFrameStyle}>
                    <video
                      ref={videoRef}
                      className="video-operations-preview"
                      src={mediaUrl(sourceMediaPath)}
                      preload="metadata"
                      playsInline
                      aria-label="视频预览，点击播放或暂停"
                      onClick={togglePlayback}
                      onLoadedMetadata={(event) => {
                        const video = event.currentTarget
                        const seconds = video.duration
                        if (Number.isFinite(seconds) && seconds > 0) {
                          syncDuration(Math.round(seconds * 1000))
                          video.currentTime = Math.min(restoredTimeMs / 1000, seconds)
                        }
                        video.volume = savedPreview?.volume ?? 1
                        video.muted = savedPreview?.muted ?? false
                        if (savedPreview?.playing) void video.play().catch(() => undefined)
                        setCurrentTimeMs(Math.round(video.currentTime * 1000))
                        if (video.videoWidth > 0 && video.videoHeight > 0)
                          setVideoAspectRatio(video.videoWidth / video.videoHeight)
                      }}
                      onPlay={() => setIsPlaying(true)}
                      onPause={() => setIsPlaying(false)}
                      onTimeUpdate={handleTimeUpdate}
                      onSeeked={() => {
                        if (scrubPreview.active.current) scrubPreview.flush()
                        else handleTimeUpdate()
                      }}
                      onVolumeChange={(event) => {
                        setVolume(event.currentTarget.volume)
                        setIsMuted(event.currentTarget.muted)
                      }}
                      onEnded={() => setIsPlaying(false)}
                    />
                  </div>
                ) : (
                  <div className="video-operations-no-source">当前视频无法预览</div>
                )}
              </div>
            </div>

            <div className="video-operations-controls">
              <div className="video-operations-controls-main">
                <button
                  type="button"
                  className="video-operations-player-button step"
                  aria-label="后退 5 秒"
                  title="后退 5 秒"
                  disabled={durationMs <= 0}
                  onClick={() => jumpBy(-5000)}
                >
                  <Icon name="skip-back" size={18} />
                </button>
                <button
                  type="button"
                  className="video-operations-player-button primary"
                  aria-label={isPlaying ? '暂停' : '播放'}
                  title={isPlaying ? '暂停' : '播放'}
                  disabled={!sourceMediaPath}
                  onClick={togglePlayback}
                >
                  <Icon name={isPlaying ? 'pause' : 'play'} size={15} />
                </button>
                <button
                  type="button"
                  className="video-operations-player-button step"
                  aria-label="快进 5 秒"
                  title="快进 5 秒"
                  disabled={durationMs <= 0}
                  onClick={() => jumpBy(5000)}
                >
                  <Icon name="skip-forward" size={18} />
                </button>
                <div className="video-operations-timecode">
                  <span className="video-operations-player-time current" ref={timeLabelRef}>
                    {workbenchTimecode(currentTimeMs)}
                  </span>
                  <span className="video-operations-player-time-separator">/</span>
                  <span className="video-operations-player-time">
                    {workbenchTimecode(durationMs)}
                  </span>
                </div>
              </div>
              <div className="video-operations-controls-secondary">
                <div className="video-operations-volume-control">
                  <button
                    type="button"
                    className="video-operations-player-button video-operations-volume-button"
                    aria-label={isMuted ? '取消静音' : '静音'}
                    disabled={!sourceMediaPath}
                    onClick={toggleMute}
                  >
                    <Icon name={isMuted ? 'volume-off' : 'volume'} size={15} />
                  </button>
                  <RangeInput
                    className="video-operations-player-volume"
                    aria-label="音量"
                    min={0}
                    max={1}
                    step={0.05}
                    value={volume}
                    disabled={!sourceMediaPath}
                    onChange={(event) => {
                      const nextVolume = Number(event.currentTarget.value)
                      const video = videoRef.current
                      if (!video) return
                      video.volume = nextVolume
                      setVolume(nextVolume)
                    }}
                  />
                </div>
                {mode === 'clip' && (
                  <button
                    type="button"
                    className="video-operations-tag-button"
                    aria-label="打标签"
                    aria-pressed={atTag}
                    title={atTag ? '当前位置已有标签，双击轨道标签可删除' : '在播放位置打标签'}
                    disabled={!hasVideoDuration || editor.getIsReadonly()}
                    onClick={() => {
                      const time = Math.round(clamp((videoRef.current?.currentTime ?? currentTimeMs / 1000) * 1000, durationMs))
                      updateMarker('add', time)
                    }}
                  >
                    <Icon name="bookmark" size={15} />
                    打标签
                  </button>
                )}
                <button
                  type="button"
                  className="video-operations-player-button"
                  aria-label={isFullscreen ? '退出全屏' : '全屏'}
                  title={isFullscreen ? '退出全屏' : '全屏'}
                  disabled={!sourceMediaPath}
                  onClick={toggleFullscreen}
                >
                  <Icon name={isFullscreen ? 'fullscreen-exit' : 'fullscreen'} size={15} />
                </button>
              </div>
            </div>
            <div className="video-operations-timeline">
              <div className="video-operations-axes">
                <div className="video-operations-ruler">
                  <div className="video-operations-ruler-labels" aria-hidden="true">
                    {Array.from({ length: 9 }, (_, step) => {
                      const mark = Math.round((max * step) / 8)
                      const label = workbenchTimecode(mark)
                      return <span key={step}>{max < 8000 ? label : label.split('.')[0]}</span>
                    })}
                  </div>
                  <input
                    ref={rulerRef}
                    className="video-operations-ruler-seek"
                    type="range"
                    aria-label="播放进度"
                    min={0}
                    max={Math.max(1, durationMs)}
                    step={1}
                    defaultValue={Math.min(currentTimeMs, Math.max(1, durationMs))}
                    disabled={durationMs <= 0}
                    onPointerDown={(event) => {
                      if (mode !== 'clip' || event.button !== 0 || scrubPreview.active.current) return
                      const width = event.currentTarget.getBoundingClientRect().width
                      if (!width) return
                      rulerDrag.current = { msPerPixel: durationMs / width, snappedMs: null, pendingMs: null, positionMs: null }
                      startScrub()
                    }}
                    onPointerUp={finishRulerDrag}
                    onPointerCancel={finishRulerDrag}
                    onLostPointerCapture={finishRulerDrag}
                    onBlur={finishRulerDrag}
                    onChange={(event) => {
                      const timeMs = Number(event.currentTarget.value)
                      const active = rulerDrag.current
                      if (!active) {
                        seek(timeMs)
                        return
                      }
                      active.pendingMs = timeMs
                      if (rulerFrame.current) return
                      rulerFrame.current = requestAnimationFrame(() => {
                        rulerFrame.current = 0
                        if (rulerDrag.current !== active || active.pendingMs === null) return
                        const previewMs = resolveRulerTime(active, active.pendingMs)
                        active.pendingMs = null
                        active.positionMs = previewMs
                        previewPlaybackTime(previewMs)
                      })
                    }}
                  />
                </div>
                <div className="video-operations-axis">
                  {mode === 'clip' && tags.length > 0 && (
                    <div className="video-operations-tag-lane" role="group" aria-label="时间轴标签">
                      {tags.filter((time) => time <= max).map((time) => (
                        <button
                          key={time}
                          type="button"
                          className="video-operations-tag"
                          aria-label={`跳转到标签 ${workbenchTimecode(time)}`}
                          title={`${workbenchTimecode(time)} · 双击删除标签`}
                          style={{ left: `${(time / max) * 100}%` }}
                          onClick={() => seek(time)}
                          onDoubleClick={(event) => {
                            event.stopPropagation()
                            updateMarker('remove', time)
                          }}
                        />
                      ))}
                    </div>
                  )}
                  {mode === 'frame' ? (
                    <MediaTimeline
                      durationMs={max}
                      pointMs={
                        frameCfg.mode === 'first'
                          ? 0
                          : frameCfg.mode === 'last'
                            ? max - 1
                            : frameCfg.timeMs
                      }
                      integrated
                      thumbnails={thumbnails}
                      fps={fps}
                      onSeek={seek}
                      onPoint={savePoint}
                      onCommit={() => undefined}
                    />
                  ) : (
                    <MediaTimeline
                      durationMs={max}
                      startMs={clipCfg.startMs}
                      endMs={clipCfg.endMs}
                      progressMs={currentTimeMs}
                      markers={tags}
                      integrated
                      thumbnails={thumbnails}
                      fps={fps}
                      onSeek={seek}
                      onRange={saveRange}
                      scrub={{ trackRef: clipTrackRef, start: startScrub, preview: previewPlaybackTime, finish: finishScrub }}
                      onCommit={() => undefined}
                    />
                  )}
                </div>
              </div>
            </div>
            {mode === 'clip' && (
              <div className="video-operations-time-fields">
                <TimeInput
                  full
                  label="起始"
                  valueMs={clipCfg.startMs}
                  max={max}
                  onCommit={(ms) => {
                    const next = Math.min(ms, clipCfg.endMs - 1)
                    saveRange(next, clipCfg.endMs)
                    seek(next)
                  }}
                />
                <TimeInput
                  full
                  label="截止"
                  valueMs={clipCfg.endMs}
                  max={max}
                  onCommit={(ms) => {
                    const next = Math.max(ms, clipCfg.startMs + 1)
                    saveRange(clipCfg.startMs, next)
                    seek(next)
                  }}
                />
                <div className="video-operations-duration-badge">
                  <span>时长</span>
                  <output>{workbenchTimecode(clipCfg.endMs - clipCfg.startMs)}</output>
                </div>
              </div>
            )}
          </div>

          <section
            className="video-operations-options"
            id="video-operation-options"
            role="tabpanel"
            aria-labelledby={`video-operation-tab-${mode}`}
          >
            {ffmpegAvailable === false && (
              <div className="local-capability-alert" role="alert">
                <strong>本机未检测到 FFmpeg</strong>
                <span>视频截取与抽帧需要 FFmpeg；安装后即可执行。</span>
              </div>
            )}

            {mode === 'frame' ? (
              <div className="video-operations-option-line">
                <div
                  className="video-operations-output-choices"
                  role="radiogroup"
                  aria-label="取帧位置"
                >
                  {(
                    [
                      ['first', '首帧'],
                      ['last', '尾帧'],
                      ['custom', '指定时刻']
                    ] as const
                  ).map(([value, label]) => (
                    <label key={value}>
                      <input
                        type="radio"
                        name="video-operation-frame-mode"
                        checked={frameCfg.mode === value}
                        disabled={value === 'last' && durationMs <= 0}
                        onChange={() => {
                          const timeMs =
                            value === 'first' ? 0 : value === 'last' ? max - 1 : frameCfg.timeMs
                          setFrameCfg((previous) => ({ ...previous, mode: value, timeMs }))
                          seek(timeMs)
                        }}
                      />
                      {label}
                    </label>
                  ))}
                </div>
                <TimeInput
                  key={`integrated-point-${frameCfg.timeMs}`}
                  full
                  label="取帧"
                  valueMs={
                    frameCfg.mode === 'first'
                      ? 0
                      : frameCfg.mode === 'last'
                        ? max - 1
                        : frameCfg.timeMs
                  }
                  max={max}
                  onCommit={(ms) => {
                    savePoint(ms)
                    seek(ms)
                  }}
                />
                <label className="video-operations-inline-select">
                  格式
                  <AppSelect
                    value={frameCfg.format}
                    onChange={(event) => {
                      const format = event.currentTarget.value as 'png' | 'jpg'
                      setFrameCfg((previous) => ({ ...previous, format }))
                    }}
                  >
                    <option value="png">PNG（无损）</option>
                    <option value="jpg">JPG（体积小）</option>
                  </AppSelect>
                </label>
              </div>
            ) : (
              <>
                <div className="video-operations-clip-choices">
                  <div className="video-operations-option-line">
                    <span className="video-operations-option-label">保留内容</span>
                    <div
                      className="video-operations-output-choices"
                      role="radiogroup"
                      aria-label="保留内容"
                    >
                      {(
                        [
                          ['video-only', '仅画面', 'video-asset'],
                          ['audio-only', '仅音频', 'audio'],
                          ['video-with-audio', '画面 + 音频', 'video-audio']
                        ] as const
                      ).map(([value, label, icon]) => (
                        <label key={value}>
                          <input
                            type="radio"
                            name="video-operation-output"
                            value={value}
                            checked={clipOutput === value}
                            onChange={() => {
                              setClipOutput(value)
                              if (value !== 'audio-only') setExtractVocals(false)
                            }}
                          />
                          <Icon name={icon} size={14} />
                          {label}
                        </label>
                      ))}
                    </div>
                  </div>
                  {clipOutput === 'audio-only' && (
                    <div className="video-operations-option-line">
                      <span className="video-operations-option-label">音频处理</span>
                      <div
                        className="video-operations-audio-tabs"
                        role="tablist"
                        aria-label="音频处理"
                        onKeyDown={(event) => {
                          const { key } = event
                          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return
                          event.preventDefault()
                          const next = key === 'End' || (key !== 'Home' && !extractVocals)
                          setExtractVocals(next)
                          event.currentTarget.querySelectorAll('button')[Number(next)]?.focus()
                        }}
                      >
                        {(['保留原音频', '提取人声'] as const).map((label, index) => {
                          const vocals = index === 1
                          const selected = extractVocals === vocals
                          return (
                            <button
                              key={label}
                              type="button"
                              id={`video-operation-audio-tab-${index}`}
                              role="tab"
                              aria-selected={selected}
                              aria-controls="video-operation-audio-parameters"
                              tabIndex={selected ? 0 : -1}
                              onClick={() => setExtractVocals(vocals)}
                            >
                              <Icon name={vocals ? 'mic' : 'audio'} size={14} />
                              {label}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </div>
                {separatorUnavailable && (
                  <div className="video-operations-capability" role="alert">
                    本机未配置 DBS-TIGER 对白分离。请配置本地模型，或选择快速人声增强。
                  </div>
                )}
                <div
                  className="video-operations-output-settings"
                  id={clipOutput === 'audio-only' ? 'video-operation-audio-parameters' : undefined}
                  role={clipOutput === 'audio-only' ? 'tabpanel' : 'group'}
                  aria-labelledby={clipOutput === 'audio-only' ? `video-operation-audio-tab-${Number(extractVocals)}` : undefined}
                  aria-label={clipOutput === 'audio-only' ? undefined : '输出参数设置'}
                >
                  <h3 className="video-operations-output-heading">
                    <Icon name="settings" size={15} />
                    输出参数设置
                  </h3>
                  {clipOutput !== 'audio-only' && (
                    <div className="video-operations-option-line">
                      <span className="video-operations-option-label">画面质量</span>
                      <div
                        className="video-operations-output-choices"
                        role="radiogroup"
                        aria-label="画面质量"
                      >
                        {(
                          [
                            ['balanced', '平衡 · CRF 18'],
                            ['high', '高质量 · CRF 14']
                          ] as const
                        ).map(([quality, label]) => (
                          <label key={quality}>
                            <input
                              type="radio"
                              name="video-operation-clip-quality"
                              checked={clipCfg.quality === quality}
                              onChange={() => setClipCfg((previous) => ({ ...previous, quality }))}
                            />
                            {label}
                          </label>
                        ))}
                      </div>
                    </div>
                  )}
                  {clipOutput === 'video-with-audio' && (
                    <div className="video-operations-option-line">
                      <span className="video-operations-option-label">音轨</span>
                      <span className="video-operations-output-value">
                        {clipCfg.quality === 'fast' ? '原音轨（嵌入视频）' : 'AAC（嵌入视频）'}
                      </span>
                    </div>
                  )}
                  {clipOutput === 'audio-only' && (
                    <>
                      <div className="video-operations-option-line">
                        <span className="video-operations-option-label">音频格式</span>
                        <label className="video-operations-inline-select">
                          <AppSelect
                            aria-label="音频格式"
                            value={needsVocalSeparation ? 'wav' : clipCfg.audioFormat}
                            disabled={needsVocalSeparation}
                            onChange={(event) => {
                              const audioFormat = event.currentTarget.value as AudioFormat
                              setClipCfg((previous) => ({ ...previous, audioFormat }))
                            }}
                          >
                            <option value="wav">WAV（无损）</option>
                            <option value="m4a">M4A（体积小）</option>
                          </AppSelect>
                        </label>
                      </div>
                      <div className="video-operations-option-line">
                        <span className="video-operations-option-label">采样率</span>
                        <label className="video-operations-inline-select">
                          <AppSelect
                            aria-label="采样率"
                            value={String(clipCfg.audioSampleRate)}
                            onChange={(event) => {
                              const audioSampleRate =
                                event.currentTarget.value === '48000' ? 48000 : 44100
                              setClipCfg((previous) => ({ ...previous, audioSampleRate }))
                            }}
                          >
                            <option value="44100">44.1 kHz</option>
                            <option value="48000">48 kHz</option>
                          </AppSelect>
                        </label>
                      </div>
                    </>
                  )}
                  {needsVocalSeparation && (
                    <div className="video-operations-option-line">
                      <span className="video-operations-option-label">分离方式</span>
                      <div className="video-operations-inline-select">
                        <AppSelect
                          aria-label="分离方式"
                          value={vocalCfg.mode}
                          onChange={(event) => {
                            const nextMode = event.currentTarget.value as VocalMode
                            setVocalCfg((previous) => ({ ...previous, mode: nextMode }))
                          }}
                        >
                          <option value="quality">高质量分离（DBS-TIGER）</option>
                          <option value="fast">快速人声增强（效果有限）</option>
                        </AppSelect>
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}
          </section>
        </div>

        <footer className="video-operations-footer">
          <button type="button" className={modalBtn('secondary')} onClick={onClose} disabled={submitting}>
            取消
          </button>
          <button
            type="button"
            className={`${modalBtn('primary')} video-operations-submit`}
            onClick={makeOperation}
            disabled={
              submitting ||
              !project ||
              !sourceMediaId ||
              ffmpegAvailable === false ||
              separatorUnavailable
            }
          >
            <Icon
              name={mode === 'frame' ? 'frame' : clipOutput !== 'audio-only' ? 'clip' : needsVocalSeparation ? 'mic' : 'audio'}
              size={16}
            />
            {submitting
              ? '正在创建…'
              : mode === 'frame'
                ? '抽取当前帧'
                : clipOutput === 'audio-only'
                  ? extractVocals
                    ? '提取人声'
                    : '提取原音频'
                  : clipOutput === 'video-only'
                    ? '截取画面'
                    : '截取画面和音频'}
          </button>
        </footer>
      </div>
    </ModalShell>,
    document.body
  )
}

// ── 卡片 Body（画布上展示）──

export function VideoTransformBody({
  shape,
  openPreview,
  mode
}: NodeBodyProps & { mode: BodyMode }): React.JSX.Element {
  const guard = useClickGuard()
  const editor = useEditor()
  const projectId = useAppStore((s) => s.currentProject?.id ?? '')
  const [workbenchOpen, setWorkbenchOpen] = useState(false)
  const [operationsOpen, setOperationsOpen] = useState(false)
  // 截取可以选择视频或独立音频，抽帧与旧提音入口只接受视频。
  // 卡片历史结果 mediaPath 不是运行条件，所以判据按连线给出。
  const sourceCount = countIncomingConnections(editor, shape.id, 'in-video') + (mode==='clip' ? countIncomingConnections(editor,shape.id,'in-audio'):0)
  // 已连线时不再显示「源视频（in-video）：N 个」——来源 chip 已在卡片上方呈现，
  // 重复信息没有价值（用户 2026-10-05）；只在未连线时保留运行会跳过的警告。
  const sourceWiring =
    sourceCount === 0 ? (
      <span className="node-wiring warn">{mode==='clip'?'请连接一段视频或音频':'源视频（in-video）未连线，运行会跳过'}</span>
    ) : null
  // 空态文案与节点 label / 视频节点底部按钮保持同一套命名（用户 2026-09-18 拍板）。
  const label = mode === 'frame' ? '抽帧' : mode === 'clip' ? '视频截取' : '截音频'
  const clipConfig = workbenchOpen && mode === 'clip' ? parseVideoClipConfig(readNodeConfig(shape)) : null
  const clipVideo = clipConfig && !clipConfig.ranges && !(clipConfig.keepVideo && clipConfig.keepAudio)
    ? gatherUpstreamMediaSources(editor, shape.id, 'in-video', 'video')[0]
    : undefined
  const workbenchEl = !workbenchOpen ? null : clipVideo ? (
    <VideoOperationsWorkbench
      source={clipVideo.source}
      sourceMedia={clipVideo.value}
      editingClip={shape}
      editor={editor}
      onClose={() => setWorkbenchOpen(false)}
    />
  ) : (
    <VideoTrimWorkbench
      shape={shape}
      editor={editor}
      projectId={projectId}
      mode={mode}
      onClose={() => setWorkbenchOpen(false)}
    />
  )
  const operationsEl = operationsOpen ? (
    <VideoOperationsWorkbench
      source={shape}
      editor={editor}
      onClose={() => setOperationsOpen(false)}
    />
  ) : null
  if (!shape.props.mediaPath) {
    return (
      <NodeIdentity>
        <NodePrimaryButton
          className="btn-ghost small"
          onPointerDown={stopEventPropagation}
          onClick={(event) => {
            stopEventPropagation(event)
            setWorkbenchOpen(true)
          }}
        >
          配置{label}
        </NodePrimaryButton>
        {sourceWiring}
        {workbenchEl}
        {operationsEl}
      </NodeIdentity>
    )
  }
  const previewKind = mode === 'frame' ? 'image' : mode === 'clip' ? 'video' : 'audio'
  return (
    <div className="node-media-wrap">
      <div
        className="node-media"
        data-node-interactive="media-preview"
        onPointerDown={guard.onPointerDown}
        onDoubleClick={(event) =>
          guard.onDoubleClick(event, () =>
            openPreview({
              kind: previewKind,
              url: mediaUrl(shape.props.mediaPath),
              title: shape.props.title
            })
          )
        }
      >
        {mode === 'frame' ? (
          <img src={mediaUrl(shape.props.mediaPath)} alt={shape.props.title} draggable={false} />
        ) : mode === 'clip' ? (
          <video src={mediaUrl(shape.props.mediaPath)} muted preload="metadata" playsInline />
        ) : (
          <div className="node-audio-thumb">
            <Icon name="audio" size={30} />
          </div>
        )}
        {mode === 'clip' && <span className="play-badge">▶</span>}
      </div>
      {mode === 'audio' && (
        <audio
          className="node-inline-audio"
          controls
          preload="metadata"
          src={mediaUrl(shape.props.mediaPath)}
          onPointerDown={stopEventPropagation}
        />
      )}
      <div className="node-media-actions">
        <button
          className="btn-ghost small"
          onPointerDown={stopEventPropagation}
          onClick={(event) => {
            stopEventPropagation(event)
            setWorkbenchOpen(true)
          }}
        >
          调整
        </button>
        <MediaSourceBadge shape={shape} fallback="本地视频处理" />
        <MediaFileActions shape={shape} />
      </div>
      {sourceWiring}
      {/* 输出后续操作快捷入口 */}
      {mode === 'frame' && (
        <div className="node-media-next-actions" aria-label="图片后续操作">
          <button
            className="btn-ghost small"
            onPointerDown={stopEventPropagation}
            onClick={(event) => {
              stopEventPropagation(event)
              createImageContinuation(editor, shape, 'image-edit')
            }}
          >
            修改
          </button>
          <button
            className="btn-ghost small"
            onPointerDown={stopEventPropagation}
            onClick={(event) => {
              stopEventPropagation(event)
              createImageContinuation(editor, shape, 'image-gen')
            }}
          >
            继续生图
          </button>
        </div>
      )}
      {mode === 'clip' && (
        <div className="node-media-next-actions" aria-label="视频后续操作">
          <button
            className="btn-ghost small"
            onPointerDown={stopEventPropagation}
            onClick={(event) => {
              stopEventPropagation(event)
              setOperationsOpen(true)
            }}
          >
            视频操作
          </button>
        </div>
      )}
      {workbenchEl}
      {operationsEl}
    </div>
  )
}

// ── 右侧详情面板 ──

function VideoTransformSettings({
  shape,
  editor,
  mode,
  onRunSubmitted
}: NodeSettingsProps & { mode: BodyMode; onRunSubmitted?: () => void }): React.JSX.Element {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [durationMs, setDurationMs] = useState(0)
  const [fps, setFps] = useState<number | null>(null)
  const project = useAppStore((state) => state.currentProject)
  const providers = useGatewayStore((state) => state.providers)
  const source = gatherUpstreamMedia(editor, shape.id, 'in-video', 'video')
  const sourceAudio=mode==='clip' ? gatherUpstreamMedia(editor,shape.id,'in-audio','audio') : null

  // 各模式独立配置状态
  const [frameCfg, setFrameCfg] = useState<VideoFrameConfig>(() =>
    parseVideoFrameConfig(readNodeConfig(shape))
  )
  const [clipCfg, setClipCfg] = useState<VideoClipConfig>(() =>
    parseVideoClipConfig(readNodeConfig(shape))
  )
  const [audioCfg, setAudioCfg] = useState<VideoAudioConfig>(() =>
    parseVideoAudioConfig(readNodeConfig(shape))
  )
  const frameRef = useRef(frameCfg)
  const clipRef = useRef(clipCfg)
  const audioRef = useRef(audioCfg)

  // 缩略图和播放状态
  const [thumbnails, setThumbnails] = useState<string[]>([])
  const [waveform, setWaveform] = useState<number[]>([])
  const [isPlaying, setIsPlaying] = useState(false)
  const [loopEnabled, setLoopEnabled] = useState(false)
  const [clipTab, setClipTab] = useState<'video' | 'audio'>('video')
  const [localCapabilities, setLocalCapabilities] = useState<Awaited<
    ReturnType<typeof window.api.getLocalMediaCapabilities>
  > | null>(null)

  const isFrame = mode === 'frame'
  const isClip = mode === 'clip'
  const label = isFrame ? '抽帧' : isClip ? '视频截取' : '截音频'

  useEffect(() => {
    let active = true
    void window.api.getLocalMediaCapabilities().then((result) => {
      if (active) setLocalCapabilities(result)
    })
    return () => {
      active = false
    }
  }, [])

  const mediaEngineReady = localCapabilities?.ok ? localCapabilities.data.ffmpeg.available : null

  // 当前模式的有效时间上限
  const max = Math.max(
    1,
    durationMs ||
      (isFrame ? frameCfg.timeMs + 1000 : isClip ? clipCfg.endMs + 1000 : audioCfg.endMs + 1000)
  )

  // 探测视频元数据
  useEffect(() => {
    if (!project || !source?.mediaId) return
    let active = true
    void window.api
      .probeVideo({ projectId: project.id, sourceMediaId: source.mediaId })
      .then((result) => {
        if (!active || !result.ok) return
        setDurationMs(result.data.durationMs)
        setFps(result.data.fps)
      })
    return () => {
      active = false
    }
  }, [project, source?.mediaId])

  // 缩略图拉取（durationMs 就绪后触发一次）
  useEffect(() => {
    if (!project || !source?.mediaId || durationMs <= 0) return
    let active = true
    void window.api
      .generateVideoThumbnails({
        projectId: project.id,
        sourceMediaId: source.mediaId,
        count: 10
      })
      .then((result) => {
        if (!active || !result.ok) return
        setThumbnails(result.data.thumbnails)
      })
    return () => {
      active = false
    }
  }, [project, source?.mediaId, durationMs])

  // 波形数据拉取（提音模式、以及会产出音频的视频截取模式）
  useEffect(() => {
    if (!project || !source?.mediaId || isFrame || (isClip && !clipCfg.keepAudio)) return
    let active = true
    void window.api
      .generateAudioWaveform({
        projectId: project.id,
        sourceMediaId: source.mediaId,
        samples: 300
      })
      .then((result) => {
        if (!active || !result.ok) return
        setWaveform(result.data.peaks)
      })
    return () => {
      active = false
    }
  }, [project, source?.mediaId, isFrame, isClip, clipCfg.keepAudio])

  // ── 取帧配置操作 ──
  const saveFrame = (timeMs: number): void => {
    const next: VideoFrameConfig = {
      ...frameRef.current,
      timeMs: Math.round(clamp(timeMs, max))
    }
    frameRef.current = next
    setFrameCfg(next)
  }
  const setFrameMode = (frameMode: VideoFrameConfig['mode']): void => {
    const next: VideoFrameConfig = { ...frameRef.current, mode: frameMode }
    frameRef.current = next
    setFrameCfg(next)
  }
  const setFrameFormat = (format: 'png' | 'jpg'): void => {
    const next: VideoFrameConfig = { ...frameRef.current, format }
    frameRef.current = next
    setFrameCfg(next)
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: serializeVideoFrameConfig(next) }
    })
    markUndoPoint(editor, 'video-frame-format')
  }
  const persistFrame = (): void => {
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: serializeVideoFrameConfig(frameRef.current) }
    })
    markUndoPoint(editor, 'video-frame-config')
  }

  // ── 截取配置操作 ──
  const saveClip = (startMs: number, endMs: number): void => {
    const start = Math.round(clamp(startMs, Math.max(0, max - 1)))
    const end = Math.round(Math.max(start + 1, clamp(endMs, max)))
    const next: VideoClipConfig = { ...clipRef.current, startMs: start, endMs: end }
    clipRef.current = next
    setClipCfg(next)
  }
  const patchClip = (patch: Partial<VideoClipConfig>, undoLabel: string): void => {
    const next: VideoClipConfig = { ...clipRef.current, ...patch }
    clipRef.current = next
    setClipCfg(next)
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: serializeVideoClipConfig(next) }
    })
    markUndoPoint(editor, undoLabel)
  }
  const setClipQuality = (quality: ClipQuality): void =>
    patchClip({ quality }, 'video-clip-quality')
  const toggleClipAudio = (includeAudio: boolean): void =>
    patchClip({ includeAudio }, 'video-clip-audio')
  /** 保留内容三态：只画面 / 只音频 / 画面+音频。至少保留一条由调用方保证。 */
  const setClipKeep = (keepVideo: boolean, keepAudio: boolean): void =>
    patchClip({ keepVideo, keepAudio }, 'video-clip-keep')
  const setClipAudioFormat = (audioFormat: AudioFormat): void =>
    patchClip({ audioFormat }, 'video-clip-audio-format')
  const setClipAudioSampleRate = (audioSampleRate: 44100 | 48000): void =>
    patchClip({ audioSampleRate }, 'video-clip-audio-rate')
  const persistClip = (): void => {
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: serializeVideoClipConfig(clipRef.current) }
    })
    markUndoPoint(editor, 'video-clip-config')
  }

  // ── 提音配置操作 ──
  const saveAudio = (startMs: number, endMs: number): void => {
    const start = Math.round(clamp(startMs, Math.max(0, max - 1)))
    const end = Math.round(Math.max(start + 1, clamp(endMs, max)))
    const next: VideoAudioConfig = { ...audioRef.current, startMs: start, endMs: end }
    audioRef.current = next
    setAudioCfg(next)
  }
  const persistAudio = (): void => {
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: serializeVideoAudioConfig(audioRef.current) }
    })
    markUndoPoint(editor, 'video-audio-config')
  }

  const togglePlay = (): void => {
    const video = videoRef.current
    if (!video) return
    if (video.paused) {
      // 截取/提音模式下，启用循环时从起点开始播放
      if (!isFrame && loopEnabled) {
        const start = isClip ? clipRef.current.startMs : audioRef.current.startMs
        video.currentTime = start / 1000
      }
      void video.play()
    } else {
      video.pause()
    }
  }

  // 区间循环：播放到达 endMs 时回跳到 startMs
  const handleTimeUpdate = (): void => {
    const video = videoRef.current
    if (!video || !loopEnabled || isFrame || video.paused) return
    const currentMs = video.currentTime * 1000
    const endMs = isClip ? clipRef.current.endMs : audioRef.current.endMs
    const startMs = isClip ? clipRef.current.startMs : audioRef.current.startMs
    if (currentMs >= endMs) {
      video.currentTime = startMs / 1000
    }
  }

  const toggleLoop = (): void => {
    setLoopEnabled((prev) => !prev)
  }

  const seek = (timeMs: number): void => {
    const video = videoRef.current
    if (video) video.currentTime = timeMs / 1000
  }

  const commit = (): void => {
    if (isFrame) persistFrame()
    else if (isClip) persistClip()
    else persistAudio()
  }

  const submitAndRun = (): void => {
    if (!source && !sourceAudio) {
      toast('请先连接视频或音频')
      return
    }
    if (!project) {
      toast('项目未就绪')
      return
    }
    // 配置先落盘，之后仅通过统一节点运行器执行；工作台不会直接触发媒体转换。
    commit()
    onRunSubmitted?.()
    // 让关闭状态先完成一次 React 提交，下一事件周期再启动节点运行。
    window.setTimeout(() => {
      void runNodeManually(
        editor,
        project.id,
        providers,
        shape.id,
        undefined,
        undefined,
        undefined,
        guiWorkflowInputOptions
      )
    }, 0)
  }

  return (
    <section className="contract-section video-transform-settings">
      <h4>{label}</h4>
      {mediaEngineReady === false && (
        <div className="local-capability-alert" role="alert">
          <strong>本机媒体引擎未就绪</strong>
          <span>
            {localCapabilities?.ok
              ? localCapabilities.data.ffmpeg.message
              : '无法读取本机工具状态。'}
          </span>
          <small>本节点不会修改原视频；安装或配置 FFmpeg 后重新打开此面板即可再次检测。</small>
        </div>
      )}
      {mediaEngineReady === true && <div className="local-capability-ok">本机 FFmpeg 已就绪</div>}
      {isClip && (source || sourceAudio) && (
        <fieldset>
          <legend>截取区间</legend>
          <button
            type="button"
            className="btn-ghost small"
            onClick={() =>
              patchClip(
                clipCfg.ranges
                  ? { ranges: undefined }
                  : {
                      ranges: [{ startMs: clipCfg.startMs, endMs: clipCfg.endMs }],
                      keepAudio: !!sourceAudio,
                      keepVideo: !sourceAudio,
                      extractVocals: false,
                      quality: 'balanced'
                    },
                'clip-mode'
              )
            }
          >
            {clipCfg.ranges ? '改用单段' : '使用多段'}
          </button>
          {clipCfg.ranges && (
            <>
              <label>
                每段输出{' '}
                <select
                  aria-label="每段输出类型"
                  value={sourceAudio || clipCfg.keepAudio ? 'audio' : 'video'}
                  disabled={!!sourceAudio}
                  onChange={(e) =>
                    setClipKeep(e.target.value === 'video', e.target.value === 'audio')
                  }
                >
                  <option value="video">视频</option>
                  <option value="audio">音频</option>
                </select>
              </label>
              {clipCfg.ranges.map((r, i) => (
                <div key={i}>
                  <label>
                    第{i + 1}段开始（毫秒）
                    <input
                      type="number"
                      min={0}
                      value={r.startMs}
                      onChange={(e) =>
                        patchClip(
                          {
                            ranges: clipCfg.ranges!.map((x, j) =>
                              j === i ? { ...x, startMs: Number(e.target.value) } : x
                            )
                          },
                          'clip-ranges'
                        )
                      }
                    />
                  </label>
                  <label>
                    结束（毫秒）
                    <input
                      type="number"
                      min={r.startMs + 1}
                      value={r.endMs}
                      onChange={(e) =>
                        patchClip(
                          {
                            ranges: clipCfg.ranges!.map((x, j) =>
                              j === i ? { ...x, endMs: Number(e.target.value) } : x
                            )
                          },
                          'clip-ranges'
                        )
                      }
                    />
                  </label>
                  <button
                    type="button"
                    disabled={clipCfg.ranges!.length === 1}
                    onClick={() =>
                      patchClip(
                        { ranges: clipCfg.ranges!.filter((_, j) => j !== i) },
                        'clip-ranges'
                      )
                    }
                  >
                    删除第{i + 1}段
                  </button>
                </div>
              ))}
              <button
                type="button"
                disabled={clipCfg.ranges.length >= 12}
                onClick={() => {
                  const t = clipCfg.ranges!.at(-1)!.endMs
                  patchClip(
                    { ranges: [...clipCfg.ranges!, { startMs: t, endMs: t + 1000 }] },
                    'clip-ranges'
                  )
                }}
              >
                添加区间
              </button>
            </>
          )}
        </fieldset>
      )}
      {source && sourceAudio ? (
        <div role="alert">源视频与源音频只能连接一个。</div>
      ) : sourceAudio || (isClip && clipCfg.ranges) ? (
        <>
          {sourceAudio && (
            <audio controls preload="metadata" src={mediaUrl(sourceAudio.mediaPath)} />
          )}
          {!clipCfg.ranges && (
            <>
              <label>
                开始（毫秒）
                <input
                  type="number"
                  min={0}
                  value={clipCfg.startMs}
                  onChange={(e) => patchClip({ startMs: Number(e.target.value) }, 'clip-range')}
                />
              </label>
              <label>
                结束（毫秒）
                <input
                  type="number"
                  min={clipCfg.startMs + 1}
                  value={clipCfg.endMs}
                  onChange={(e) => patchClip({ endMs: Number(e.target.value) }, 'clip-range')}
                />
              </label>
            </>
          )}
          <button type="button" className="btn-primary node-workbench-run" onClick={submitAndRun}>
            开始截取
          </button>
        </>
      ) : source ? (
        <>
          {/* 第一层：视频预览 */}
          <video
            ref={videoRef}
            className="video-transform-preview"
            src={mediaUrl(source.mediaPath)}
            muted
            preload="metadata"
            onLoadedMetadata={(event) =>
              setDurationMs(Math.round(event.currentTarget.duration * 1000))
            }
            onPlay={() => setIsPlaying(true)}
            onPause={() => setIsPlaying(false)}
            onTimeUpdate={handleTimeUpdate}
          />

          {isFrame ? (
            <>
              {/* 取帧模式选择 */}
              <div className="frame-preset-row">
                <button
                  type="button"
                  className={`btn-ghost small frame-preset-btn ${frameCfg.mode === 'first' ? 'active' : ''}`}
                  onPointerDown={stopEventPropagation}
                  onClick={(event) => {
                    stopEventPropagation(event)
                    setFrameMode('first')
                    seek(0)
                    persistFrame()
                  }}
                >
                  首帧
                </button>
                <button
                  type="button"
                  className={`btn-ghost small frame-preset-btn ${frameCfg.mode === 'last' ? 'active' : ''}`}
                  disabled={durationMs <= 0}
                  onPointerDown={stopEventPropagation}
                  onClick={(event) => {
                    stopEventPropagation(event)
                    setFrameMode('last')
                    const last = Math.max(0, max - 1)
                    seek(last)
                    saveFrame(last)
                    persistFrame()
                  }}
                >
                  尾帧
                </button>
                <button
                  type="button"
                  className={`btn-ghost small frame-preset-btn ${frameCfg.mode === 'custom' ? 'active' : ''}`}
                  onPointerDown={stopEventPropagation}
                  onClick={(event) => {
                    stopEventPropagation(event)
                    setFrameMode('custom')
                    persistFrame()
                  }}
                >
                  自定义
                </button>
              </div>

              {/* 自定义模式才显示时间轴 */}
              {frameCfg.mode === 'custom' && (
                <MediaTimeline
                  durationMs={max}
                  pointMs={frameCfg.timeMs}
                  fps={fps}
                  thumbnails={thumbnails}
                  isPlaying={isPlaying}
                  onSeek={seek}
                  onPoint={saveFrame}
                  onCommit={commit}
                  onPlayPause={togglePlay}
                />
              )}

              {/* 格式选择 */}
              <label className="audio-isolation-mode">
                输出格式
                <AppSelect
                  value={frameCfg.format}
                  onChange={(event) => setFrameFormat(event.currentTarget.value as 'png' | 'jpg')}
                >
                  <option value="png">PNG（无损）</option>
                  <option value="jpg">JPG（体积小）</option>
                </AppSelect>
              </label>
            </>
          ) : isClip ? (
            <>
              <MediaTimeline
                durationMs={max}
                startMs={clipCfg.startMs}
                endMs={clipCfg.endMs}
                fps={fps}
                thumbnails={thumbnails}
                waveform={clipCfg.keepAudio ? waveform : undefined}
                isPlaying={isPlaying}
                loopEnabled={loopEnabled}
                onSeek={seek}
                onRange={saveClip}
                onCommit={commit}
                onPlayPause={togglePlay}
                onToggleLoop={toggleLoop}
              />
              {/* A3：画面/音频并入同一节点后由「保留内容」决定产出哪几条资产。 */}
              <div className="clip-keep-row" role="group" aria-label="保留内容">
                <span className="clip-keep-label">保留内容</span>
                {(
                  [
                    { v: true, a: false, text: '只保留画面' },
                    { v: false, a: true, text: '只保留音频' },
                    { v: true, a: true, text: '画面 + 音频' }
                  ] as const
                ).map((preset) => (
                  <button
                    key={preset.text}
                    type="button"
                    className={`btn-ghost small frame-preset-btn ${
                      clipCfg.keepVideo === preset.v && clipCfg.keepAudio === preset.a
                        ? 'active'
                        : ''
                    }`}
                    onPointerDown={stopEventPropagation}
                    onClick={(event) => {
                      stopEventPropagation(event)
                      setClipKeep(preset.v, preset.a)
                      setClipTab(preset.v ? 'video' : 'audio')
                    }}
                  >
                    {preset.text}
                  </button>
                ))}
              </div>
              {clipCfg.keepVideo && clipCfg.keepAudio && (
                <div className="clip-tabs" role="tablist" aria-label="截取参数">
                  {(['video', 'audio'] as const).map((tab) => (
                    <button
                      key={tab}
                      type="button"
                      role="tab"
                      aria-selected={clipTab === tab}
                      className={`clip-tab ${clipTab === tab ? 'active' : ''}`}
                      onPointerDown={stopEventPropagation}
                      onClick={(event) => {
                        stopEventPropagation(event)
                        setClipTab(tab)
                      }}
                    >
                      {tab === 'video' ? '画面参数' : '音频参数'}
                    </button>
                  ))}
                </div>
              )}
              {(!clipCfg.keepAudio || clipTab === 'video') && clipCfg.keepVideo && (
                <>
                  <label className="audio-isolation-mode">
                    编码质量
                    <AppSelect
                      value={clipCfg.quality}
                      onChange={(event) => setClipQuality(event.currentTarget.value as ClipQuality)}
                    >
                      {clipCfg.quality === 'fast' && (
                        <option value="fast" disabled>
                          旧版快速模式
                        </option>
                      )}
                      <option value="balanced">平衡（重编码 CRF 18）</option>
                      <option value="high">高质量（重编码 CRF 14）</option>
                    </AppSelect>
                  </label>
                  <label className="audio-checkbox-row">
                    <input
                      type="checkbox"
                      checked={clipCfg.includeAudio}
                      onChange={(event) => toggleClipAudio(event.currentTarget.checked)}
                    />
                    视频片段内保留原声
                  </label>
                </>
              )}
              {(!clipCfg.keepVideo || clipTab === 'audio') && clipCfg.keepAudio && (
                <>
                  <label className="audio-isolation-mode">
                    音频格式
                    <AppSelect
                      value={clipCfg.audioFormat}
                      onChange={(event) =>
                        setClipAudioFormat(event.currentTarget.value as AudioFormat)
                      }
                    >
                      <option value="wav">WAV（无损，适合人声分离）</option>
                      <option value="m4a">M4A（体积小）</option>
                    </AppSelect>
                  </label>
                  <label className="audio-isolation-mode">
                    采样率
                    <AppSelect
                      value={String(clipCfg.audioSampleRate)}
                      onChange={(event) =>
                        setClipAudioSampleRate(
                          event.currentTarget.value === '48000' ? 48000 : 44100
                        )
                      }
                    >
                      <option value="44100">44.1 kHz</option>
                      <option value="48000">48 kHz</option>
                    </AppSelect>
                  </label>
                </>
              )}
            </>
          ) : (
            <MediaTimeline
              durationMs={max}
              startMs={audioCfg.startMs}
              endMs={audioCfg.endMs}
              fps={fps}
              thumbnails={thumbnails}
              waveform={waveform}
              isPlaying={isPlaying}
              loopEnabled={loopEnabled}
              onSeek={seek}
              onRange={saveAudio}
              onCommit={commit}
              onPlayPause={togglePlay}
              onToggleLoop={toggleLoop}
            />
          )}
          <button
            type="button"
            className="btn-primary node-workbench-run"
            onPointerDown={stopEventPropagation}
            onClick={(event) => {
              stopEventPropagation(event)
              submitAndRun()
            }}
          >
            <Icon name={isFrame ? 'frame' : isClip ? 'clip' : 'audio'} size={15} />
            {isFrame ? '开始抽帧' : isClip ? '截取视频' : '截取音频'}
          </button>
        </>
      ) : (
        <div className="crop-no-source">请从视频节点连线到左侧“源视频”端口。</div>
      )}
    </section>
  )
}

// ── 导出：每种模式的 Body 和 Settings ──

export const VideoFrameBody = (props: NodeBodyProps): React.JSX.Element => (
  <VideoTransformBody {...props} mode="frame" />
)
export const VideoClipBody = (props: NodeBodyProps): React.JSX.Element => (
  <VideoTransformBody {...props} mode="clip" />
)
export const VideoAudioBody = (props: NodeBodyProps): React.JSX.Element => (
  <VideoTransformBody {...props} mode="audio" />
)
export const VideoFrameSettings = (props: NodeSettingsProps): React.JSX.Element => (
  <VideoTransformSettings {...props} mode="frame" />
)
export const VideoClipSettings = (props: NodeSettingsProps): React.JSX.Element => (
  <VideoTransformSettings {...props} mode="clip" />
)
export const VideoAudioSettings = (props: NodeSettingsProps): React.JSX.Element => (
  <VideoTransformSettings {...props} mode="audio" />
)
