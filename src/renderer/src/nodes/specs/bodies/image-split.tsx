import './image-split-controls.css'
import { useMediaDisplayUrl } from '../../../canvas/use-media-display-url'
import { useEffect, useRef, useState } from 'react'
import { useEditor, useValue } from 'tldraw'
import { nodePageIndex } from '../../../canvas/node-page-index'
import { focusCanvas } from '../../../canvas/focus-canvas'
import {
  buildImageSplitTiles,
  gridCuts,
  imageSplitCount,
  maxImageSplitColumns,
  parseImageSplitConfig,
  serializeImageSplitConfig,
  type ImageSplitConfig
} from '@shared/image-split'
import { gatherUpstreamMedia } from '../../../canvas/graph'
import { ImageSourceRemoveButton } from '../../../canvas/ReferenceRemoveButton'
import { markUndoPoint } from '../../../canvas/history'
import { readNodeConfig } from '../../../canvas/node-persistence'
import { mediaUrl, type NodeBodyProps, type NodeSettingsProps } from '../../registry'
import { NodeIdentity } from '../../../canvas/NodePresentation'
import { NumberStepper } from '../../../components/NumberStepper'
import { useClickGuard, useSourceWiringNotice, useStoredNodeConfig } from './shared'

function positiveInteger(value: string, fallback: number): number {
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(1, Math.round(number)) : fallback
}

export function ImageSplitBody({ shape, openPreview }: NodeBodyProps): React.JSX.Element {
  const editor = useEditor()
  const guard = useClickGuard()
  const source = gatherUpstreamMedia(editor, shape.id, 'in-image', 'image')
  const displayRef = useRef<HTMLImageElement>(null)
  const displayUrl = useMediaDisplayUrl(source?.mediaPath, 680, displayRef)
  const config = parseImageSplitConfig(readNodeConfig(shape))
  const running = ['queued', 'pending', 'running'].includes(shape.props.exec)
  const tiles = buildImageSplitTiles(config)
  const receipt = shape.meta.artifactGridRunId
  const resultIds = useValue('latest split cards', () => typeof receipt === 'string'
    ? (nodePageIndex(editor).artifacts.get(shape.id) ?? [])
      .filter((artifact) => artifact.meta.artifactRunId === receipt)
      .map((artifact) => artifact.id)
    : [], [editor, shape.id, receipt])
  const [previewAspect, setPreviewAspect] = useState<number | null>(null)
  const previewContainerRef = useRef<HTMLDivElement>(null)
  const [containerSize, setContainerSize] = useState<{ w: number; h: number } | null>(null)

  useEffect(() => {
    const el = previewContainerRef.current
    if (!el) return
    const updateSize = (): void => {
      // CSS 布局尺寸不包含画布缩放，避免预览在缩放时被二次放大。
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        setContainerSize({ w: el.clientWidth, h: el.clientHeight })
      }
    }
    updateSize()
    const observer = new ResizeObserver(updateSize)
    observer.observe(el)
    return () => observer.disconnect()
  }, [source?.mediaPath])

  // 快速拆分卡片保持契约统一的 340×260 初始尺寸（呈现规范 §3.1）：
  // 预览网格由 CSS flex + overflow 钳制；旧卡一次性压缩逻辑随"尚无历史用户数据"移除，
  // '快速拆分' 仍由卡片右上角统一运行按钮执行。

  const save = (partial: Partial<ImageSplitConfig>, reason: string): void => {
    const next = parseImageSplitConfig(JSON.stringify({ ...config, ...partial }))
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: serializeImageSplitConfig(next) }
    })
    markUndoPoint(editor, reason)
  }

  const openSourcePreview = (): void => {
    if (!source) return
    openPreview({ kind: 'image', url: mediaUrl(source.mediaPath), title: '待拆分原图' })
  }

  return (
    <div className="image-split-quick">
      <div className="image-split-quick-controls" aria-label="快速拆分设置">
        <label>
          行数
          <NumberStepper
            disabled={running}
            ariaLabel="行数"
            min={1}
            max={64}
            step={1}
            value={String(config.rows)}
            onChange={(next) =>
              save({ rows: positiveInteger(next, config.rows) }, 'image-split-rows')
            }
          />
        </label>
        <label>
          列数
          <NumberStepper
            disabled={running}
            ariaLabel="列数"
            min={1}
            max={maxImageSplitColumns(config.rows)}
            step={1}
            value={String(config.columns)}
            onChange={(next) =>
              save({ columns: positiveInteger(next, config.columns) }, 'image-split-columns')
            }
          />
        </label>
        <label>
          面积
          <span className="image-split-percent-input">
            <NumberStepper
              disabled={running}
            ariaLabel="面积"
              min={1}
              max={100}
              step={1}
              value={String(config.scalePercent)}
              onChange={(next) =>
                save(
                  { scalePercent: Math.min(100, positiveInteger(next, config.scalePercent)) },
                  'image-split-scale'
                )
              }
            />
            <b>%</b>
          </span>
        </label>
      </div>
      {source ? (
        <div className="image-split-reference reference-source-surface">
        <div
          ref={previewContainerRef}
          className="image-split-quick-grid"
          aria-label="预览原图"
          data-node-interactive="media-preview"
          role="button"
          tabIndex={0}
          title="回车或双击预览原图"
          onPointerDown={guard.onPointerDown}
          onDoubleClick={(event) => {
            guard.onDoubleClick(event, openSourcePreview)
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            event.stopPropagation()
            openSourcePreview()
          }}
        >
        <div
          className="image-split-canvas"
          style={
            containerSize && previewAspect
              ? containerSize.w / containerSize.h > previewAspect
                ? {
                    height: `${containerSize.h}px`,
                    width: `${Math.round(containerSize.h * previewAspect)}px`,
                    aspectRatio: previewAspect
                  }
                : {
                    width: `${containerSize.w}px`,
                    height: `${Math.round(containerSize.w / previewAspect)}px`,
                    aspectRatio: previewAspect
                  }
              : previewAspect
                ? { aspectRatio: previewAspect }
                : { width: '100%', height: '100%' }
          }
        >
          <img
            ref={(image) => {
              displayRef.current = image
              if (image?.complete && image.naturalWidth && image.naturalHeight) {
                const aspect = image.naturalWidth / image.naturalHeight
                if (aspect !== previewAspect) setPreviewAspect(aspect)
              }
            }}
            src={displayUrl}
            alt="拆分范围预览"
            draggable={false}
            onLoad={(event) => {
              const image = event.currentTarget
              if (image.naturalWidth && image.naturalHeight) {
                setPreviewAspect(image.naturalWidth / image.naturalHeight)
              }
            }}
          />
          {tiles.map((tile) => (
            <span
              className="image-split-preview-tile"
              key={tile.index}
              style={{
                left: `${tile.rect.x * 100}%`,
                top: `${tile.rect.y * 100}%`,
                width: `${tile.rect.width * 100}%`,
                height: `${tile.rect.height * 100}%`
              }}
            >
              <em>{tile.index + 1}</em>
            </span>
          ))}
        </div>
        </div>
          <ImageSourceRemoveButton editor={editor} nodeId={shape.id} mediaId={source.mediaId} />
        </div>
      ) : (
        /* 2026-11-02 用户裁决：拆分空态不渲染网格预览，统一为居中大图标身份块。 */
        <NodeIdentity />
      )}
      {resultIds.length > 0 && (
        <button type="button" className="image-split-locate"
          title="仅移动视野，不移动结果卡片"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); focusCanvas(editor, resultIds) }}>
          定位本批 {resultIds.length} 张
        </button>
      )}
    </div>
  )
}

/** 拆分工作台：与卡片上的快捷输入写同一份 props.config，两边都读文档真值。 */
export function ImageSplitSettings({ shape, editor }: NodeSettingsProps): React.JSX.Element {
  // 卡片上有同一份配置的快捷入口，所以这里读文档而不是拷一份本地镜像：拷镜像会让
  // 「卡片改了行列 → 面板拖面积」把行列写回旧值（NODE_UI_SPEC §16.25）。
  const config = parseImageSplitConfig(useStoredNodeConfig(editor, shape.id))
  const [previewAspect, setPreviewAspect] = useState<number | null>(null)
  const source = gatherUpstreamMedia(editor, shape.id, 'in-image', 'image')
  const noSourceLine = useSourceWiringNotice(editor, shape.id, 'in-image', '原图')
  const running = ['queued', 'pending', 'running'].includes(shape.props.exec)
  const [draft, setDraft] = useState<{ key: string; patch: Partial<ImageSplitConfig> } | null>(null)
  const previewKey = JSON.stringify([shape.id, source?.mediaPath, config])
  const display = draft?.key === previewKey && !running ? { ...config, ...draft.patch } : config
  const tiles = buildImageSplitTiles(display)
  const columnCap = maxImageSplitColumns(config.rows)

  const save = (partial: Partial<ImageSplitConfig>, reason: string): void => {
    const next = parseImageSplitConfig(JSON.stringify({ ...config, ...partial }))
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: serializeImageSplitConfig(next) }
    })
    markUndoPoint(editor, reason)
  }

  return (
    <section className="contract-section image-split-settings">
      <h4>图片宫格拆分</h4>
      <div className="image-split-controls">
        <label>
          行数
          <NumberStepper
            disabled={running}
            ariaLabel="行数"
            min={1}
            max={64}
            step={1}
            value={String(config.rows)}
            onChange={(next) =>
              save({ rows: positiveInteger(next, config.rows) }, 'image-split-rows')
            }
          />
        </label>
        <label>
          列数
          <NumberStepper
            disabled={running}
            ariaLabel="列数"
            min={1}
            max={columnCap}
            step={1}
            value={String(config.columns)}
            onChange={(next) =>
              save({ columns: positiveInteger(next, config.columns) }, 'image-split-columns')
            }
          />
        </label>
        <label>
          面积缩放
          <span className="image-split-percent-input">
            <NumberStepper
              disabled={running}
            ariaLabel="面积缩放"
              min={1}
              max={100}
              step={1}
              value={String(config.scalePercent)}
              onChange={(next) =>
                save(
                  { scalePercent: Math.min(100, positiveInteger(next, config.scalePercent)) },
                  'image-split-scale'
                )
              }
            />
            <b>%</b>
          </span>
        </label>
      </div>
      <p className="image-split-summary">
        <strong>
          {config.rows} × {config.columns} = {imageSplitCount(config)} 份
        </strong>
        {(config.xCuts || config.yCuts) && <button type="button" disabled={running}
          onClick={() => save({ xCuts: undefined, yCuts: undefined }, 'image-split-equal-grid')}>恢复等分</button>}
      </p>
      {source ? (
        <div
          className="image-split-preview"
          style={{ aspectRatio: previewAspect ?? 16 / 10 }}
          aria-label={`${config.rows} 行 ${config.columns} 列拆分预览`}
        >
          <img
            ref={(image) => {
              if (image?.complete && image.naturalWidth && image.naturalHeight) {
                const aspect = image.naturalWidth / image.naturalHeight
                if (aspect !== previewAspect) setPreviewAspect(aspect)
              }
            }}
            src={mediaUrl(source.mediaPath)}
            alt="待拆分原图"
            draggable={false}
            onLoad={(event) => {
              const image = event.currentTarget
              if (image.naturalWidth && image.naturalHeight) {
                setPreviewAspect(image.naturalWidth / image.naturalHeight)
              }
            }}
          />
          {tiles.map((tile) => (
            <span
              className="image-split-preview-tile"
              key={tile.index}
              style={{
                left: `${tile.rect.x * 100}%`,
                top: `${tile.rect.y * 100}%`,
                width: `${tile.rect.width * 100}%`,
                height: `${tile.rect.height * 100}%`
              }}
            >
              <em>{tile.index + 1}</em>
            </span>
          ))}
          {!running && (['xCuts', 'yCuts'] as const).flatMap((axis) => {
            const horizontal = axis === 'xCuts'
            const cuts = gridCuts(horizontal ? config.columns : config.rows, display[axis])
            return cuts.map((at, i) => {
              const min = (cuts[i - 1] ?? 0) + 0.0001
              const max = (cuts[i + 1] ?? 1) - 0.0001
              const patch = (value: number): Partial<ImageSplitConfig> => ({
                [axis]: cuts.map((v, n) => n === i ? Math.min(max, Math.max(min, value)) : v)
              })
              const position = (el: HTMLElement, x: number, y: number): number => {
                const rect = el.parentElement!.getBoundingClientRect()
                return horizontal ? (x - rect.left) / rect.width : (y - rect.top) / rect.height
              }
              return <button type="button" role="slider" key={axis + i}
                className={'split-cut-handle ' + (horizontal ? 'split-cut-x' : 'split-cut-y')}
                aria-label={`${horizontal ? '竖' : '横'}分割线 ${i + 1}`}
                aria-orientation={horizontal ? 'horizontal' : 'vertical'} aria-valuemin={Math.floor(min * 100)}
                aria-valuemax={Math.ceil(max * 100)} aria-valuenow={Number((at * 100).toFixed(2))}
                title="拖动分线；方向键微调"
                style={horizontal ? { left: `${at * 100}%` } : { top: `${at * 100}%` }}
                onPointerDown={(e) => { if (e.button !== 0) return; e.stopPropagation(); e.currentTarget.setPointerCapture(e.pointerId) }}
                onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  e.stopPropagation()
                  setDraft({ key: previewKey, patch: patch(position(e.currentTarget, e.clientX, e.clientY)) })
                } }}
                onPointerUp={(e) => { if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
                  e.stopPropagation(); e.currentTarget.releasePointerCapture(e.pointerId)
                  save(patch(position(e.currentTarget, e.clientX, e.clientY)), 'image-split-separator')
                  setDraft(null)
                }}
                onLostPointerCapture={() => setDraft(null)}
                onPointerCancel={() => setDraft(null)}
                onKeyDown={(e) => {
                  const decrease = e.key === (horizontal ? 'ArrowLeft' : 'ArrowUp')
                  const increase = e.key === (horizontal ? 'ArrowRight' : 'ArrowDown')
                  if (!decrease && !increase) return
                  e.preventDefault(); e.stopPropagation()
                  save(patch(at + (increase ? 0.01 : -0.01)), 'image-split-separator')
                }} />
            })
          })}
        </div>
      ) : (
        <div className="crop-no-source">{noSourceLine.replace('，运行会跳过。', '')}</div>
      )}
    </section>
  )
}
