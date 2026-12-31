import { NodeFooterActions, NodeIdentity } from '../../../canvas/NodePresentation'
import { useMediaDisplayUrl } from '../../../canvas/use-media-display-url'
import { useCallback, useEffect, useRef, useState } from 'react'
import { stopEventPropagation, useEditor } from 'tldraw'
import type { ImageCropAspectRatio, ImageCropConfig, NormalizedPoint } from '@shared/image-crop'
import {
  DEFAULT_IMAGE_CROP_CONFIG,
  IMAGE_CROP_ASPECT_RATIOS,
  imageCropContainMapping,
  parseImageCropConfig,
  serializeImageCropConfig,
  validateImageCropConfig
} from '@shared/image-crop'
import { gatherUpstreamMedia } from '../../../canvas/graph'
import { ImageSourceRemoveButton } from '../../../canvas/ReferenceRemoveButton'
import { markUndoPoint } from '../../../canvas/history'
import { mediaUrl, type NodeBodyProps, type NodeSettingsProps } from '../../registry'
import { readNodeConfig } from '../../../canvas/node-persistence'
import { useNodePanelStore } from '../../../stores/nodePanel'
import { runNodeManually } from '../../../engine/executor'
import { guiWorkflowInputOptions } from '../../../stores/workflowInput'
import { useAppStore } from '../../../stores/app'
import { useGatewayStore } from '../../../stores/gateway'
import { toast } from '../../../stores/toast'
import { Icon } from '../../../components/Icon'
import { AppSelect } from '../../../components/AppSelect'
import {
  MediaFileActions,
  MediaSourceBadge,
  useClickGuard,
  useSourceWiringNotice,
  useStoredNodeConfig
} from './shared'
import './node-workbench.css'

type DragTarget =
  | { kind: 'rect'; corner: 0 | 1 | 2 | 3 }
  | { kind: 'quad'; point: 0 | 1 | 2 | 3 }
  | { kind: 'move'; start: NormalizedPoint; rect: ImageCropConfig['rect'] }

type InlineCropDrag =
  | { kind: 'move'; start: NormalizedPoint; rect: ImageCropConfig['rect'] }
  | { kind: 'corner'; corner: 0 | 1 | 2 | 3; base: ImageCropConfig }

const clamp = (value: number): number => Math.min(1, Math.max(0, value))

const COMMON_ASPECT_RATIOS: readonly ImageCropAspectRatio[] = [
  'free',
  '1:1',
  '16:9',
  '21:9',
  '9:16',
  '4:3',
  '3:4'
]

const EXTRA_ASPECT_RATIOS: readonly ImageCropAspectRatio[] = ['3:2', '2:3', '9:21', '5:4', '4:5']

function updateRect(
  config: ImageCropConfig,
  corner: 0 | 1 | 2 | 3,
  point: NormalizedPoint
): ImageCropConfig {
  const min = 0.02
  const { x, y, width, height } = config.rect
  const right = x + width
  const bottom = y + height
  const next = { ...config.rect }
  if (corner === 0) {
    next.x = Math.min(point.x, right - min)
    next.y = Math.min(point.y, bottom - min)
    next.width = right - next.x
    next.height = bottom - next.y
  } else if (corner === 1) {
    next.y = Math.min(point.y, bottom - min)
    next.width = Math.max(min, point.x - x)
    next.height = bottom - next.y
  } else if (corner === 2) {
    next.x = Math.min(point.x, right - min)
    next.width = right - next.x
    next.height = Math.max(min, point.y - y)
  } else {
    next.width = Math.max(min, point.x - x)
    next.height = Math.max(min, point.y - y)
  }
  return parseImageCropConfig(JSON.stringify({ ...config, rect: next }))
}

/** 拖动选区内部时整体平移；保持原尺寸且绝不越过原图边界。 */
function moveRect(
  config: ImageCropConfig,
  start: NormalizedPoint,
  initial: ImageCropConfig['rect'],
  point: NormalizedPoint
): ImageCropConfig {
  const x = Math.max(0, Math.min(1 - initial.width, initial.x + point.x - start.x))
  const y = Math.max(0, Math.min(1 - initial.height, initial.y + point.y - start.y))
  return parseImageCropConfig(JSON.stringify({ ...config, rect: { ...initial, x, y } }))
}

/**
 * 固定比例拖拽：始终以对角为锚点，用户拖动任意一个圆点即可等比例放大或缩小。
 * ratio 是图片像素比例；归一化坐标需要除以 sourceAspect 才能保持视觉比例正确。
 */
function updateRectWithAspect(
  config: ImageCropConfig,
  corner: 0 | 1 | 2 | 3,
  point: NormalizedPoint,
  ratio: number,
  sourceAspect: number
): ImageCropConfig {
  const { x, y, width, height } = config.rect
  const right = x + width
  const bottom = y + height
  const anchor =
    corner === 0
      ? { x: right, y: bottom }
      : corner === 1
        ? { x, y: bottom }
        : corner === 2
          ? { x: right, y }
          : { x, y }
  const xDirection = corner === 0 || corner === 2 ? -1 : 1
  const yDirection = corner === 0 || corner === 1 ? -1 : 1
  const normalizedRatio = ratio / Math.max(0.0001, sourceAspect)
  const desiredWidth = Math.abs(point.x - anchor.x)
  const desiredHeight = Math.abs(point.y - anchor.y)
  let nextWidth = desiredWidth
  let nextHeight = desiredHeight
  if (desiredHeight === 0 || desiredWidth / desiredHeight >= normalizedRatio) {
    nextHeight = desiredWidth / normalizedRatio
  } else {
    nextWidth = desiredHeight * normalizedRatio
  }

  const availableWidth = xDirection > 0 ? 1 - anchor.x : anchor.x
  const availableHeight = yDirection > 0 ? 1 - anchor.y : anchor.y
  const maxWidth = Math.min(availableWidth, availableHeight * normalizedRatio)
  if (maxWidth <= 0) return config
  nextWidth = Math.min(nextWidth, maxWidth)
  nextHeight = nextWidth / normalizedRatio
  if (nextWidth < 0.02 || nextHeight < 0.02) return config

  return parseImageCropConfig(
    JSON.stringify({
      ...config,
      rect: {
        x: xDirection > 0 ? anchor.x : anchor.x - nextWidth,
        y: yDirection > 0 ? anchor.y : anchor.y - nextHeight,
        width: nextWidth,
        height: nextHeight
      }
    })
  )
}

/** 切换比例时以原选区中心为基准，内接到新比例，绝不越过原图。 */
function fitRectToAspect(
  config: ImageCropConfig,
  ratio: number,
  sourceAspect: number
): ImageCropConfig {
  const normalizedRatio = ratio / Math.max(0.0001, sourceAspect)
  let width = config.rect.width
  let height = config.rect.height
  if (width / height > normalizedRatio) width = height * normalizedRatio
  else height = width / normalizedRatio
  const centerX = config.rect.x + config.rect.width / 2
  const centerY = config.rect.y + config.rect.height / 2
  const x = clamp(Math.min(centerX - width / 2, 1 - width))
  const y = clamp(Math.min(centerY - height / 2, 1 - height))
  return parseImageCropConfig(JSON.stringify({ ...config, rect: { x, y, width, height } }))
}

function rectCorners(config: ImageCropConfig): NormalizedPoint[] {
  const { x, y, width, height } = config.rect
  return [
    { x, y },
    { x: x + width, y },
    { x, y: y + height },
    { x: x + width, y: y + height }
  ]
}

// 存储与执行固定为 TL/TR/BL/BR；仅绘制边界时沿周长依次连接四个顶点。
function QuadOutline({ points }: { points: ImageCropConfig['points'] }): React.JSX.Element {
  const [tl, tr, bl, br] = points
  return (
    <svg
      className="crop-quad-overlay"
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <polygon points={[tl, tr, br, bl].map((p) => `${p.x * 100},${p.y * 100}`).join(' ')} />
    </svg>
  )
}

function moveQuadPoint(
  config: ImageCropConfig,
  corner: 0 | 1 | 2 | 3,
  point: NormalizedPoint
): ImageCropConfig {
  const points: ImageCropConfig['points'] = [...config.points]
  points[corner] = point
  return { ...config, points }
}

export function ImageCropBody({ shape, openPreview }: NodeBodyProps): React.JSX.Element {
  const guard = useClickGuard()
  const editor = useEditor()
  const project = useAppStore((state) => state.currentProject)
  const providers = useGatewayStore((state) => state.providers)
  const source = gatherUpstreamMedia(editor, shape.id, 'in-image', 'image')
  const config = parseImageCropConfig(readNodeConfig(shape))
  const [previewAspect, setPreviewAspect] = useState(1)
  const resultRef = useRef<HTMLImageElement>(null)
  const resultUrl = useMediaDisplayUrl(shape.props.mediaPath, 680, resultRef)
  const previewContainerRef = useRef<HTMLDivElement>(null)
  const [containerSize, setContainerSize] = useState<{ w: number; h: number } | null>(null)
  const inlineDrag = useRef<InlineCropDrag | null>(null)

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

  const openSettings = (): void =>
    useNodePanelStore.getState().open('contract', shape.id, 'settings')
  const setAspectRatio = (aspectRatio: ImageCropAspectRatio): void => {
    const ratio = IMAGE_CROP_ASPECT_RATIOS[aspectRatio]
    const base: ImageCropConfig = { ...config, mode: 'rect', aspectRatio }
    const next = ratio ? fitRectToAspect(base, ratio, previewAspect) : base
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: serializeImageCropConfig(next) }
    })
    markUndoPoint(editor, 'image-crop-inline-aspect-ratio')
  }
  const runCrop = async (): Promise<void> => {
    if (!source) return toast('请先连接一张图片')
    if (!project) return toast('项目未就绪')
    await runNodeManually(
      editor,
      project.id,
      providers,
      shape.id,
      undefined,
      undefined,
      undefined,
      guiWorkflowInputOptions
    )
  }

  // 完整显示原图；图片、选区与指针共享映射，留白不属于原图坐标。
  const cropPreviewMapping = imageCropContainMapping(
    previewAspect,
    containerSize ? containerSize.w / containerSize.h : previewAspect
  )

  if (!shape.props.mediaPath && !source) {
    return <NodeIdentity></NodeIdentity>
  }
  if (!shape.props.mediaPath && source) {
    const pointForInlineEvent = (event: React.PointerEvent<HTMLDivElement>): NormalizedPoint => {
      const bounds = event.currentTarget.getBoundingClientRect()
      return {
        x: clamp(
          ((event.clientX - bounds.left) / bounds.width - cropPreviewMapping.offsetX) /
            cropPreviewMapping.scaleX
        ),
        y: clamp(
          ((event.clientY - bounds.top) / bounds.height - cropPreviewMapping.offsetY) /
            cropPreviewMapping.scaleY
        )
      }
    }
    const beginInlineDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
      stopEventPropagation(event)
      const bounds = event.currentTarget.getBoundingClientRect()
      const viewportX = (event.clientX - bounds.left) / bounds.width
      const viewportY = (event.clientY - bounds.top) / bounds.height
      const { offsetX, offsetY, scaleX, scaleY } = cropPreviewMapping
      if (
        viewportX < offsetX ||
        viewportX > offsetX + scaleX ||
        viewportY < offsetY ||
        viewportY > offsetY + scaleY
      )
        return
      const point = pointForInlineEvent(event)
      const corners = config.mode === 'quad' ? config.points : rectCorners(config)
      const cornerIndex = corners.findIndex(
        (item) => Math.abs(item.x - point.x) < 0.045 && Math.abs(item.y - point.y) < 0.045
      )
      if (cornerIndex >= 0) {
        inlineDrag.current = { kind: 'corner', corner: cornerIndex as 0 | 1 | 2 | 3, base: config }
      } else {
        if (config.mode === 'quad') return
        const { x, y, width, height } = config.rect
        if (point.x < x || point.x > x + width || point.y < y || point.y > y + height) return
        inlineDrag.current = { kind: 'move', start: point, rect: { ...config.rect } }
      }
      event.currentTarget.setPointerCapture(event.pointerId)
    }
    const moveInlineDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
      const active = inlineDrag.current
      if (!active) return
      const point = pointForInlineEvent(event)
      const next =
        active.kind === 'move'
          ? moveRect(config, active.start, active.rect, point)
          : active.base.mode === 'quad'
            ? moveQuadPoint(active.base, active.corner, point)
            : IMAGE_CROP_ASPECT_RATIOS[active.base.aspectRatio]
              ? updateRectWithAspect(
                  active.base,
                  active.corner,
                  point,
                  IMAGE_CROP_ASPECT_RATIOS[active.base.aspectRatio]!,
                  previewAspect
                )
              : updateRect(active.base, active.corner, point)
      editor.updateShape({
        id: shape.id,
        type: 'node-card',
        props: { config: serializeImageCropConfig(next) }
      })
    }
    const finishInlineDrag = (): void => {
      if (!inlineDrag.current) return
      inlineDrag.current = null
      markUndoPoint(editor, 'image-crop-inline-drag')
    }
    return (
      <div className="crop-inline-workbench">
        <div className="crop-inline-toolbar" role="group" aria-label="裁剪比例">
          {COMMON_ASPECT_RATIOS.map((aspectRatio) => (
            <button
              key={aspectRatio}
              type="button"
              className={
                config.mode === 'rect' && config.aspectRatio === aspectRatio ? 'active' : ''
              }
              title={config.mode === 'quad' ? '切换至矩形裁剪' : undefined}
              onPointerDown={stopEventPropagation}
              onClick={(event) => {
                stopEventPropagation(event)
                setAspectRatio(aspectRatio)
              }}
            >
              {aspectRatio === 'free' ? '自由' : aspectRatio}
            </button>
          ))}
        </div>
        <div
          ref={previewContainerRef}
          className="crop-inline-preview reference-source-surface"
          data-node-interactive="media-preview"
          onPointerDown={guard.onPointerDown}
          onDoubleClick={(event) =>
            guard.onDoubleClick(event, () =>
              openPreview({
                kind: 'image',
                url: mediaUrl(source.mediaPath),
                title: shape.props.title
              })
            )
          }
        >
          <div
            className="crop-inline-canvas"
            onPointerDown={beginInlineDrag}
            onPointerMove={moveInlineDrag}
            onPointerUp={finishInlineDrag}
            onPointerCancel={finishInlineDrag}
          >
            <img
              ref={(img) => {
                if (img?.complete && img.naturalWidth && img.naturalHeight) {
                  const aspect = img.naturalWidth / img.naturalHeight
                  if (Math.abs(previewAspect - aspect) > 0.001) {
                    setPreviewAspect(aspect)
                  }
                }
              }}
              src={mediaUrl(source.mediaPath)}
              alt="待裁剪图片"
              draggable={false}
              style={{
                width: `${cropPreviewMapping.scaleX * 100}%`,
                height: `${cropPreviewMapping.scaleY * 100}%`,
                left: `${cropPreviewMapping.offsetX * 100}%`,
                top: `${cropPreviewMapping.offsetY * 100}%`
              }}
              onLoad={(event) => {
                const image = event.currentTarget
                if (image.naturalWidth && image.naturalHeight) {
                  setPreviewAspect(image.naturalWidth / image.naturalHeight)
                }
              }}
            />
            {config.mode === 'quad' ? (
              <div
                className="crop-inline-quad"
                aria-label="四角透视"
                style={{
                  width: `${cropPreviewMapping.scaleX * 100}%`,
                  height: `${cropPreviewMapping.scaleY * 100}%`,
                  left: `${cropPreviewMapping.offsetX * 100}%`,
                  top: `${cropPreviewMapping.offsetY * 100}%`
                }}
              >
                <QuadOutline points={config.points} />
                {config.points.map((p, index) => (
                  <i
                    key={index}
                    className="crop-inline-handle"
                    style={{ left: `${p.x * 100}%`, top: `${p.y * 100}%` }}
                  />
                ))}
              </div>
            ) : (
              <span
                className="crop-inline-selection"
                style={{
                  left: `${(cropPreviewMapping.offsetX + config.rect.x * cropPreviewMapping.scaleX) * 100}%`,
                  top: `${(cropPreviewMapping.offsetY + config.rect.y * cropPreviewMapping.scaleY) * 100}%`,
                  width: `${config.rect.width * cropPreviewMapping.scaleX * 100}%`,
                  height: `${config.rect.height * cropPreviewMapping.scaleY * 100}%`
                }}
              >
                {[0, 1, 2, 3].map((corner) => (
                  <i key={corner} className={`crop-inline-handle corner-${corner}`} />
                ))}
              </span>
            )}
          </div>
          <ImageSourceRemoveButton editor={editor} nodeId={shape.id} mediaId={source.mediaId} />
        </div>
        <NodeFooterActions>
          <div className="crop-inline-actions">
            <button
              className="btn-primary small"
              onPointerDown={stopEventPropagation}
              onClick={(event) => {
                stopEventPropagation(event)
                void runCrop()
              }}
            >
              裁剪图片
            </button>
          </div>
        </NodeFooterActions>
      </div>
    )
  }
  return (
    <div className="node-media-wrap">
      <div
        className="node-media"
        data-node-interactive="media-preview"
        onPointerDown={guard.onPointerDown}
        onDoubleClick={(event) =>
          guard.onDoubleClick(event, () =>
            openPreview({
              kind: 'image',
              url: mediaUrl(shape.props.mediaPath),
              title: shape.props.title
            })
          )
        }
      >
        <img ref={resultRef} src={resultUrl} alt={shape.props.title} draggable={false} />
      </div>
      <div className="node-media-actions">
        <button
          className="btn-ghost small"
          onPointerDown={stopEventPropagation}
          onClick={(event) => {
            stopEventPropagation(event)
            openSettings()
          }}
        >
          <Icon name="edit" size={13} /> 调整裁剪
        </button>
        <MediaSourceBadge shape={shape} fallback="本地裁剪" />
        <MediaFileActions shape={shape} />
      </div>
      <button
        className="btn-ghost small crop-run-hint"
        onPointerDown={stopEventPropagation}
        onClick={(event) => {
          stopEventPropagation(event)
          openSettings()
        }}
      >
        在右侧「设置」中重新裁剪
        <Icon name="settings" size={13} />
      </button>
    </div>
  )
}

/** M1：节点自有的裁剪工作台；所有参数最终仅写入 props.config。 */
export function ImageCropSettings({ shape, editor }: NodeSettingsProps): React.JSX.Element {
  const previewRef = useRef<HTMLDivElement>(null)
  const drag = useRef<DragTarget | null>(null)
  // 卡片上可以直接拖裁剪框，面板必须读文档而不是拷一份挂载时的镜像，否则下一次保存会把
  // 画布那次改动整份写回旧值；只有拖动过程中才需要本地覆盖值（持久化被合并成一帧一次）。
  const docConfig = parseImageCropConfig(useStoredNodeConfig(editor, shape.id))
  const [dragConfig, setDragConfig] = useState<ImageCropConfig | null>(null)
  const config = dragConfig ?? docConfig
  const configRef = useRef(docConfig)
  const pendingPersist = useRef<ImageCropConfig | null>(null)
  const persistFrame = useRef<number | null>(null)
  const [previewAspect, setPreviewAspect] = useState<number | null>(null)
  const source = gatherUpstreamMedia(editor, shape.id, 'in-image', 'image')
  const noSourceLine = useSourceWiringNotice(editor, shape.id, 'in-image', '原图')

  const persist = useCallback(
    (next: ImageCropConfig): void => {
      pendingPersist.current = null
      persistFrame.current = null
      configRef.current = next
      editor.updateShape({
        id: shape.id,
        type: 'node-card',
        props: { config: serializeImageCropConfig(next) }
      })
    },
    [editor, shape.id]
  )
  const flushPersist = useCallback((): void => {
    if (persistFrame.current !== null) {
      cancelAnimationFrame(persistFrame.current)
      persistFrame.current = null
    }
    if (pendingPersist.current) persist(pendingPersist.current)
  }, [persist])
  const save = (next: ImageCropConfig): void => {
    configRef.current = next
    // 拖动每个 pointermove 都写入 tldraw 文档会让画布重排、产生明显掉帧。
    // 预览仍每帧更新，持久化则合并为最多一帧一次并在松手时立即落盘。
    if (!drag.current) return persist(next)
    setDragConfig(next)
    pendingPersist.current = next
    if (persistFrame.current === null) {
      persistFrame.current = requestAnimationFrame(() => {
        if (pendingPersist.current) persist(pendingPersist.current)
      })
    }
  }
  useEffect(() => () => flushPersist(), [flushPersist])
  const pointForEvent = (event: React.PointerEvent): NormalizedPoint | null => {
    const bounds = previewRef.current?.querySelector('img')?.getBoundingClientRect()
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null
    return {
      x: clamp((event.clientX - bounds.left) / bounds.width),
      y: clamp((event.clientY - bounds.top) / bounds.height)
    }
  }
  const onMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const target = drag.current
    const point = target ? pointForEvent(event) : null
    if (!target || !point) return
    if (target.kind === 'move') {
      save(moveRect(configRef.current, target.start, target.rect, point))
    } else if (target.kind === 'rect') {
      const current = configRef.current
      const ratio = IMAGE_CROP_ASPECT_RATIOS[current.aspectRatio]
      save(
        ratio
          ? updateRectWithAspect(current, target.corner, point, ratio, previewAspect ?? 1)
          : updateRect(current, target.corner, point)
      )
    } else {
      save(moveQuadPoint(configRef.current, target.point, point))
    }
  }
  const finishDrag = (): void => {
    if (!drag.current) return
    drag.current = null
    flushPersist()
    // 覆盖值只活在这一次手势里：松手后预览交还给文档真值。
    setDragConfig(null)
    markUndoPoint(editor, 'image-crop-config')
  }
  const begin = (target: DragTarget, event: React.PointerEvent<HTMLElement>): void => {
    stopEventPropagation(event)
    configRef.current = config
    drag.current = target
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const handles = config.mode === 'rect' ? rectCorners(config) : config.points
  const invalid = validateImageCropConfig(config)
  const setAspectRatio = (aspectRatio: ImageCropAspectRatio): void => {
    const ratio = IMAGE_CROP_ASPECT_RATIOS[aspectRatio]
    const base: ImageCropConfig = { ...config, mode: 'rect', aspectRatio }
    const next = ratio ? fitRectToAspect(base, ratio, previewAspect ?? 1) : base
    save(next)
    markUndoPoint(editor, 'image-crop-aspect-ratio')
  }

  return (
    <section className="contract-section crop-settings">
      <h4>图片裁剪</h4>
      <div className="crop-mode-row" role="group" aria-label="裁剪方式">
        <button
          className={config.mode === 'rect' ? 'active' : ''}
          onClick={() => save({ ...config, mode: 'rect' })}
        >
          矩形裁剪
          <Icon name="crop" size={13} />
        </button>
        <button
          className={config.mode === 'quad' ? 'active' : ''}
          onClick={() => save({ ...config, mode: 'quad' })}
        >
          四角透视
          <Icon name="crop" size={13} />
        </button>
        <button onClick={() => save(structuredClone(DEFAULT_IMAGE_CROP_CONFIG))}>
          重置
          <Icon name="reset" size={13} />
        </button>
      </div>
      {config.mode === 'rect' && (
        <div className="crop-aspect-settings">
          <span className="crop-aspect-label">裁剪比例</span>
          <div className="crop-aspect-shortcuts" role="group" aria-label="常用裁剪比例">
            {COMMON_ASPECT_RATIOS.map((aspectRatio) => (
              <button
                key={aspectRatio}
                type="button"
                className={config.aspectRatio === aspectRatio ? 'active' : ''}
                onClick={() => setAspectRatio(aspectRatio)}
              >
                {aspectRatio === 'free' ? '自由' : aspectRatio}
              </button>
            ))}
          </div>
          <label className="crop-aspect-more">
            更多比例
            <AppSelect
              value={EXTRA_ASPECT_RATIOS.includes(config.aspectRatio) ? config.aspectRatio : ''}
              onChange={(event) => {
                const value = event.currentTarget.value as ImageCropAspectRatio
                if (value) setAspectRatio(value)
              }}
            >
              <option value="">选择比例</option>
              {EXTRA_ASPECT_RATIOS.map((aspectRatio) => (
                <option key={aspectRatio} value={aspectRatio}>
                  {aspectRatio}
                </option>
              ))}
            </AppSelect>
          </label>
          <small>
            {config.aspectRatio === 'free'
              ? '自由拖动：四个角点可分别调整宽高。'
              : `固定 ${config.aspectRatio}：拖动任意角点，选区会等比例缩放。`}
          </small>
        </div>
      )}
      {source ? (
        <>
          <div
            ref={previewRef}
            className="crop-preview"
            style={{ aspectRatio: previewAspect ?? 16 / 10 }}
            onPointerMove={onMove}
            onPointerUp={finishDrag}
            onPointerCancel={finishDrag}
          >
            <img
              key={source.mediaId}
              src={mediaUrl(source.mediaPath)}
              alt="待裁剪原图"
              draggable={false}
              onLoad={(event) => {
                const image = event.currentTarget
                if (image.naturalWidth && image.naturalHeight) {
                  setPreviewAspect(image.naturalWidth / image.naturalHeight)
                }
              }}
            />
            {config.mode === 'rect' ? (
              <div
                className="crop-rect-overlay"
                style={{
                  left: `${config.rect.x * 100}%`,
                  top: `${config.rect.y * 100}%`,
                  width: `${config.rect.width * 100}%`,
                  height: `${config.rect.height * 100}%`
                }}
                onPointerDown={(event) => {
                  const point = pointForEvent(event)
                  if (point) begin({ kind: 'move', start: point, rect: { ...config.rect } }, event)
                }}
              />
            ) : (
              <QuadOutline points={config.points} />
            )}
            {handles.map((point, index) => (
              <button
                type="button"
                key={index}
                className="crop-handle"
                aria-label={`调整${config.mode === 'rect' ? '矩形' : '透视'}角点 ${index + 1}`}
                style={{ left: `${point.x * 100}%`, top: `${point.y * 100}%` }}
                onPointerDown={(event) =>
                  begin(
                    config.mode === 'rect'
                      ? { kind: 'rect', corner: index as 0 | 1 | 2 | 3 }
                      : { kind: 'quad', point: index as 0 | 1 | 2 | 3 },
                    event
                  )
                }
              />
            ))}
          </div>
          <small className="crop-source-label">输入：{source.name?.trim() || '未命名图片'}</small>
          {config.mode === 'rect' && (
            <div
              className="crop-result-preview"
              style={{
                aspectRatio: `${(previewAspect ?? 1) * (config.rect.width / config.rect.height)}`
              }}
            >
              <img
                src={mediaUrl(source.mediaPath)}
                alt="裁剪结果预览"
                draggable={false}
                style={{
                  width: `${100 / config.rect.width}%`,
                  height: `${100 / config.rect.height}%`,
                  transform: `translate(${-config.rect.x * 100}%, ${-config.rect.y * 100}%)`
                }}
              />
              <span>裁剪结果预览</span>
            </div>
          )}
        </>
      ) : (
        <div className="crop-no-source">{noSourceLine}</div>
      )}
      {invalid && <p className="crop-invalid">{invalid}</p>}
      <p className="crop-coordinate-hint">
        坐标以原图比例保存；矩形模式支持自由或固定比例，四角透视用于校正倾斜画面。运行后输出 PNG
        图片。
      </p>
    </section>
  )
}
