import { RangeInput } from '../../../components/RangeInput'
import { NodeIdentity, NodePrimaryButton } from '../../../canvas/NodePresentation'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { stopEventPropagation, useEditor, useValue, type Editor } from 'tldraw'
import {
  IMAGE_EDIT_MISSING_EDIT,
  imageEditOutputIssue,
  parseImageEditConfig,
  serializeImageEditConfig,
  validateImageEditConfig,
  type ImageEditAnnotation,
  type ImageEditAnnotationType,
  type ImageEditColor,
  type ImageEditConfig,
  type ImageEditPoint,
  type ImageEditAspectRatio,
  type ImageEditResolution
} from '@shared/image-edit'
import { resolveImageModelOption } from '@shared/engine/models'
import { parseJsonObj } from '@shared/engine/helpers'
import { GenerationImageOptions } from './generation-image-options'
import {
  imageCapabilitiesFor,
  imageCapabilityIssues,
  imageEditSendsAspectRatio,
  imageEditSendsMask
} from '@shared/image-capabilities'
import { gatherUpstreamMedia } from '../../../canvas/graph'
import { ImageSourceRemoveButton } from '../../../canvas/ReferenceRemoveButton'
import { useMediaDisplayUrl } from '../../../canvas/use-media-display-url'
import type { NodeCardShape } from '../../../canvas/NodeCardShape'
import { runNodeManually } from '../../../engine/executor'
import { guiWorkflowInputOptions } from '../../../stores/workflowInput'
import { modelsByModality, useGatewayStore } from '../../../stores/gateway'
import { useAppStore } from '../../../stores/app'
import { toast } from '../../../stores/toast'
import { Icon } from '../../../components/Icon'
import { ModalShell } from '../../../components/ModalShell'
import { AppSelect } from '../../../components/AppSelect'
import { parseMediaResultCollection } from '../../nodeValues'
import './image-edit-model-row.css'
import './image-edit-workbench.css'
import { mediaUrl, type NodeBodyProps, type NodeSettingsProps } from '../../registry'
import { ModelSelect, NoModelHint, useClickGuard, useSourceWiringNotice, useStoredNodeConfig } from './shared'
import './node-workbench.css'

const COLORS: Array<{ id: ImageEditColor; label: string }> = [
  { id: 'red', label: '红 · 修改' },
  { id: 'blue', label: '蓝 · 替换' },
  { id: 'yellow', label: '黄 · 保留' }
]
type ImageEditTool = ImageEditAnnotationType | 'mask' | 'move'
type MoveTarget = { kind: 'annotation'; id: string } | { kind: 'mask'; index: number }

const TOOLS: Array<{
  id: ImageEditTool
  label: string
  icon: 'move' | 'arrow' | 'rectangle' | 'brush' | 'text' | 'mask'
}> = [
  { id: 'move', label: '移动', icon: 'move' },
  { id: 'arrow', label: '箭头', icon: 'arrow' },
  { id: 'rect', label: '矩形', icon: 'rectangle' },
  { id: 'brush', label: '画笔', icon: 'brush' },
  { id: 'text', label: '文字', icon: 'text' },
  { id: 'mask', label: '遮罩', icon: 'mask' }
]
export function ImageEditBody({ shape, openPreview }: NodeBodyProps): React.JSX.Element {
  const editor = useEditor()
  const noSourceLine = useSourceWiringNotice(editor, shape.id, 'in-image', '原图')
  const [workbenchOpen, setWorkbenchOpen] = useState(false)
  const source = useValue('image edit input', () =>
    gatherUpstreamMedia(editor, shape.id, 'in-image', 'image'), [editor, shape.id])
  const displayRef = useRef<HTMLImageElement>(null)
  const displayUrl = useMediaDisplayUrl(source?.mediaPath ?? '', 680, displayRef)
  const guard = useClickGuard()

  return (
    <>
      {source ? (
        <div className="node-media-wrap">
          <div
            className="node-media image-edit-source reference-source-surface"
            data-node-interactive="media-preview"
            onPointerDown={guard.onPointerDown}
            onDoubleClick={(event) => guard.onDoubleClick(event, () =>
              openPreview({ kind: 'image', url: mediaUrl(source.mediaPath), title: source.name || '引用原图' })
            )}
          >
            <img ref={displayRef} src={displayUrl} alt="已引用的原图预览" draggable={false} decoding="async" />
            <ImageSourceRemoveButton editor={editor} nodeId={shape.id} mediaId={source.mediaId} />
          </div>
        </div>
      ) : (
        <NodeIdentity>
          <span className="node-wiring warn">{noSourceLine}</span>
        </NodeIdentity>
      )}
      <NodePrimaryButton
        variant="secondary"
        onPointerDown={stopEventPropagation}
        onClick={(event) => {
          stopEventPropagation(event)
          setWorkbenchOpen(true)
        }}
      >
        打开工作台
      </NodePrimaryButton>
      {workbenchOpen && (
        <ImageEditWorkbench shape={shape} editor={editor} onClose={() => setWorkbenchOpen(false)} />
      )}
    </>
  )
}

function pointFromEvent(event: React.PointerEvent, element: HTMLDivElement): ImageEditPoint {
  const bounds = element.getBoundingClientRect()
  return {
    x: Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)),
    y: Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height))
  }
}

function arrowHead(
  points: ImageEditPoint[],
  strokeWidth = 3
): { polygon: string; curve: string } | null {
  const end = points[points.length - 1]
  const previous = points[points.length - 2]
  if (!end || !previous) return null
  const dx = (end.x - previous.x) * 100
  const dy = (end.y - previous.y) * 100
  const dist = Math.hypot(dx, dy)
  if (dist < 0.2) return null
  const start = { x: previous.x * 100, y: previous.y * 100 }
  const bend = Math.min(dist * 0.1, 3.2)
  const control = { x: start.x + dx / 2 + (dy / dist) * bend, y: start.y + dy / 2 - (dx / dist) * bend }
  // 流线型倒钩箭头：长度随画笔粗细自适应，夹角约 26°，尾部做内凹倒钩
  const length = Math.min(dist * 0.42, 2 + strokeWidth * 0.55)
  const theta = (26 * Math.PI) / 180
  const indent = length * 0.26
  const tip = { x: end.x * 100, y: end.y * 100 }
  const angle = Math.atan2(tip.y - control.y, tip.x - control.x)
  const left = {
    x: tip.x - length * Math.cos(angle - theta),
    y: tip.y - length * Math.sin(angle - theta)
  }
  const right = {
    x: tip.x - length * Math.cos(angle + theta),
    y: tip.y - length * Math.sin(angle + theta)
  }
  const notch = {
    x: tip.x - (length - indent) * Math.cos(angle),
    y: tip.y - (length - indent) * Math.sin(angle)
  }
  const polygon = [tip, left, notch, right]
    .map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`)
    .join(' ')
  return { polygon, curve: `M ${start.x} ${start.y} Q ${control.x} ${control.y} ${notch.x} ${notch.y}` }
}

function normalizedRect(
  points: ImageEditPoint[]
): { x: number; y: number; width: number; height: number } | null {
  const start = points[0]
  const end = points[1]
  if (!start || !end) return null
  return {
    x: Math.min(start.x, end.x) * 100,
    y: Math.min(start.y, end.y) * 100,
    width: Math.abs(end.x - start.x) * 100,
    height: Math.abs(end.y - start.y) * 100
  }
}

const clampUnit = (value: number): number => Math.min(1, Math.max(0, value))

function distanceToSegment(
  point: ImageEditPoint,
  start: ImageEditPoint,
  end: ImageEditPoint
): number {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const lengthSquared = dx * dx + dy * dy
  if (!lengthSquared) return Math.hypot(point.x - start.x, point.y - start.y)
  const t = clampUnit(((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared)
  return Math.hypot(point.x - (start.x + dx * t), point.y - (start.y + dy * t))
}

function annotationHit(annotation: ImageEditAnnotation, point: ImageEditPoint): boolean {
  const tolerance = Math.max(0.018, (annotation.strokeWidth ?? 3) / 260)
  if (annotation.type === 'text') {
    const anchor = annotation.points[0]
    if (!anchor) return false
    // SVG text 的锚点在左下角，不能只命中一个极小的点；按真实文本宽度和基线
    // 命中，文字中间任意位置都可被移动工具拖住。
    const width = Math.max(0.075, (annotation.text?.length ?? 1) * 0.036)
    const height = Math.max(0.055, tolerance * 3)
    return (
      point.x >= anchor.x - tolerance &&
      point.x <= anchor.x + width + tolerance &&
      point.y >= anchor.y - height - tolerance &&
      point.y <= anchor.y + tolerance
    )
  }
  if (annotation.type === 'rect') {
    const rect = normalizedRect(annotation.points)
    if (!rect) return false
    const x = point.x * 100
    const y = point.y * 100
    const pad = tolerance * 100
    return (
      x >= rect.x - pad &&
      x <= rect.x + rect.width + pad &&
      y >= rect.y - pad &&
      y <= rect.y + rect.height + pad
    )
  }
  return annotation.points.some((current, index, points) => {
    const previous = points[index - 1]
    return previous ? distanceToSegment(point, previous, current) <= tolerance : false
  })
}

function translatePoints(points: ImageEditPoint[], dx: number, dy: number): ImageEditPoint[] {
  return points.map((point) => ({ x: clampUnit(point.x + dx), y: clampUnit(point.y + dy) }))
}

function sameMoveTarget(left: MoveTarget | null, right: MoveTarget | null): boolean {
  if (!left || !right) return left === right
  return (
    left.kind === right.kind &&
    (left.kind === 'annotation' && right.kind === 'annotation'
      ? left.id === right.id
      : left.kind === 'mask' && right.kind === 'mask' && left.index === right.index)
  )
}

export function ImageEditSettings({
  shape,
  editor,
  projectId
}: NodeSettingsProps): React.JSX.Element {
  return (
    <section className="contract-section">
      <h4>P图</h4>
      <ImageEditEditorCore shape={shape} editor={editor} projectId={projectId} />
    </section>
  )
}

/** 标注编辑器核心：画布、工具、预设、颜色、遮罩、模型与运行。设置面板与弹窗工作台共用。 */
function ImageEditEditorCore({
  shape,
  editor,
  projectId,
  workbench = false,
  resultPath,
  onRunSubmitted,
  onLabelEditing
}: NodeSettingsProps & {
  workbench?: boolean
  resultPath?: string
  onRunSubmitted?: () => void
  onLabelEditing?: (editing: boolean) => void
}): React.JSX.Element {
  const previewRef = useRef<HTMLDivElement>(null)
  const textEntryRef = useRef<HTMLInputElement>(null)
  const draft = useRef<ImageEditAnnotation | null>(null)
  const maskDraft = useRef<ImageEditPoint[] | null>(null)
  const maskBase = useRef<ImageEditPoint[][]>([])
  const moveDraft = useRef<{
    target: MoveTarget
    start: ImageEditPoint
    base: ImageEditConfig
    latest: ImageEditConfig
  } | null>(null)
  // 卡片上可以直接改「修改说明」，弹窗工作台与设置面板也是同一份配置的两份视图，所以
  // 这里读文档而不是拷一份挂载时的镜像；overlay 只活在一次绘制手势里（见 save/finish）。
  const rawConfig = useStoredNodeConfig(editor, shape.id)
  const docConfig = parseImageEditConfig(rawConfig)
  const [overlay, setOverlay] = useState<ImageEditConfig | null>(null)
  const config = overlay ?? docConfig
  const [storedTool, setStoredTool] = useState<ImageEditTool>('arrow')
  const [color, setColor] = useState<ImageEditColor>('red')
  const [loadedImage, setLoadedImage] = useState<{ path: string; aspect: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [redoAnnotations, setRedoAnnotations] = useState<ImageEditAnnotation[]>([])
  const [textEntry, setTextEntry] = useState<{ point: ImageEditPoint; value: string } | null>(null)
  const [brushSize, setBrushSize] = useState(4)
  const [selectedMoveTarget, setSelectedMoveTarget] = useState<MoveTarget | null>(null)
  const [comparing, setComparing] = useState(false)
  const [split, setSplit] = useState(50)
  const source = gatherUpstreamMedia(editor, shape.id, 'in-image', 'image')
  const latestResultPath = useValue('image edit comparison result', () => {
    if (!workbench || resultPath) return ''
    const saved = editor.getShape(shape.id)?.meta.nodeResult
    const results = parseMediaResultCollection(typeof saved === 'string' ? saved : '')
    return (results?.results.find((item) => item.mediaId === results.selectedMediaId) ??
      results?.results.at(-1))?.mediaPath ?? ''
  }, [editor, shape.id, workbench, resultPath])
  const comparisonPath = resultPath || latestResultPath
  const aspect = loadedImage && loadedImage.path === source?.mediaPath ? loadedImage.aspect : null
  const noSourceLine = useSourceWiringNotice(editor, shape.id, 'in-image', '原图')
  const providers = useGatewayStore((s) => s.providers)
  const options = modelsByModality(providers, 'image').filter(
    ({ model }) => !model.operations || model.operations.includes('image.edit')
  )
  const loaded = useGatewayStore((s) => s.loaded)
  const load = useGatewayStore((s) => s.load)
  useEffect(() => {
    if (!loaded) void load()
  }, [loaded, load])

  const save = (next: ImageEditConfig, preserveRedo = false): void => {
    // 落库即交还给文档真值，overlay 只负责绘制手势中的即时预览。
    setOverlay(null)
    if (!preserveRedo) setRedoAnnotations([])
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: serializeImageEditConfig(next) }
    })
  }

  const selectedOption = resolveImageModelOption(options, config, {
    fallbackToDefault: !config.modelKey
  })
  const capabilities = selectedOption
    ? imageCapabilitiesFor(selectedOption.provider.specId, selectedOption.model.id, {
        hasReferences: true,
        outputFormat: config.outputFormat
      })
    : null
  const gif = config.outputFormat === 'gif' && capabilities?.outputFormats?.includes('gif')
  // 控件是否呈现由「网关会不会把这个字段发出去」决定（NODE_UI_SPEC §16.15）：TOAPIS 的
  // 异步任务端点没有 mask 字段，也不接收画幅遮罩，所以那条通道上连遮罩工具都不出现。
  const sendsMask = capabilities ? imageEditSendsMask(capabilities) : false
  const sendsRatio = capabilities ? imageEditSendsAspectRatio(capabilities) : false
  const ratioOptions: ImageEditAspectRatio[] = capabilities?.ratios ?? ['auto']
  const currentRatio: ImageEditAspectRatio = ratioOptions.includes(config.aspectRatio ?? 'auto')
    ? (config.aspectRatio ?? 'auto')
    : 'auto'
  const visibleTools = sendsMask ? TOOLS : TOOLS.filter((item) => item.id !== 'mask')
  // 切到不接收遮罩的通道时按渲染期派生回箭头，而不是在 effect 里补一次 setState。
  const tool: ImageEditTool = sendsMask || storedTool !== 'mask' ? storedTool : 'arrow'

  useEffect(() => {
    if (!textEntry) return
    const frame = requestAnimationFrame(() => textEntryRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [textEntry])
  const add = (annotation: ImageEditAnnotation): void =>
    save({ ...config, annotations: [...config.annotations, annotation].slice(-64) })
  const findMoveTarget = (point: ImageEditPoint): MoveTarget | null => {
    const annotation = [...config.annotations].reverse().find((item) => annotationHit(item, point))
    if (annotation) return { kind: 'annotation', id: annotation.id }
    const mask = config.mask
    if (!mask?.enabled) return null
    const tolerance = Math.max(0.025, mask.brushSize / 2)
    for (let index = mask.strokes.length - 1; index >= 0; index -= 1) {
      const stroke = mask.strokes[index]
      if (
        stroke?.some((current, pointIndex, points) => {
          const previous = points[pointIndex - 1]
          return previous ? distanceToSegment(point, previous, current) <= tolerance : false
        })
      ) {
        return { kind: 'mask', index }
      }
    }
    return null
  }
  const commitTextEntry = (): void => {
    if (!textEntry) return
    const text = textEntry.value.trim()
    const point = textEntry.point
    setTextEntry(null)
    if (!text) return
    add({
      id: `annotation-${Date.now()}`,
      type: 'text',
      color,
      points: [point],
      text,
      strokeWidth: brushSize
    })
  }
  const start = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (comparing || event.button !== 0) return
    stopEventPropagation(event)
    const el = previewRef.current
    if (!el) return
    const startPoint = pointFromEvent(event, el)
    if (tool === 'move') {
      const target = findMoveTarget(startPoint)
      if (!target) {
        setSelectedMoveTarget(null)
        return
      }
      moveDraft.current = { target, start: startPoint, base: config, latest: config }
      setSelectedMoveTarget(target)
      el.setPointerCapture(event.pointerId)
      return
    }
    if (tool === 'mask') {
      maskBase.current = config.mask?.strokes ?? []
      maskDraft.current = [startPoint]
      el.setPointerCapture(event.pointerId)
      return
    }
    if (tool === 'text') {
      setTextEntry({ point: startPoint, value: '' })
      return
    }
    draft.current = {
      id: `annotation-${Date.now()}`,
      type: tool,
      color,
      points: [startPoint],
      strokeWidth: brushSize
    }
    el.setPointerCapture(event.pointerId)
  }
  const move = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!previewRef.current) return
    if (maskDraft.current) {
      const next = [...maskDraft.current, pointFromEvent(event, previewRef.current)]
      maskDraft.current = next
      setOverlay({
        ...config,
        mask: {
          enabled: true,
          strokes: [...maskBase.current, next],
          brushSize: config.mask?.brushSize ?? 0.08,
          invert: config.mask?.invert ?? false
        }
      })
      return
    }
    if (moveDraft.current) {
      const active = moveDraft.current
      const point = pointFromEvent(event, previewRef.current)
      const dx = point.x - active.start.x
      const dy = point.y - active.start.y
      let next: ImageEditConfig
      if (active.target.kind === 'annotation') {
        const annotationId = active.target.id
        next = {
          ...active.base,
          annotations: active.base.annotations.map((annotation) =>
            annotation.id === annotationId
              ? { ...annotation, points: translatePoints(annotation.points, dx, dy) }
              : annotation
          )
        }
      } else {
        const maskIndex = active.target.index
        next = {
          ...active.base,
          mask: active.base.mask
            ? {
                ...active.base.mask,
                strokes: active.base.mask.strokes.map((stroke, index) =>
                  index === maskIndex ? translatePoints(stroke, dx, dy) : stroke
                )
              }
            : active.base.mask
        }
      }
      active.latest = next
      setOverlay(next)
      return
    }
    if (!draft.current) return
    const endPoint = pointFromEvent(event, previewRef.current)
    const next = {
      ...draft.current,
      // 箭头和矩形只需要起止点；保留 brush 的完整轨迹，避免画成闭合填充面。
      points:
        draft.current.type === 'arrow' || draft.current.type === 'rect'
          ? [draft.current.points[0], endPoint]
          : [...draft.current.points, endPoint]
    }
    draft.current = next
    setOverlay({
      ...config,
      annotations: [...config.annotations.filter((a) => a.id !== next.id), next]
    })
  }
  const finish = (): void => {
    if (maskDraft.current) {
      const stroke = maskDraft.current
      maskDraft.current = null
      if (stroke.length < 2) {
        // 起笔后又抬手：不落库，但预览残影必须交还给文档，否则会一直挂在图上。
        setOverlay(null)
        return
      }
      save({
        ...config,
        mask: {
          enabled: true,
          strokes: [...maskBase.current, stroke],
          brushSize: config.mask?.brushSize ?? 0.08,
          invert: config.mask?.invert ?? false
        }
      })
      return
    }
    if (moveDraft.current) {
      const next = moveDraft.current.latest
      moveDraft.current = null
      save(next)
      return
    }
    if (!draft.current) return
    const next = draft.current
    draft.current = null
    if (next.points.length < 2) {
      setOverlay(null)
      return
    }
    save({ ...config, annotations: [...config.annotations.filter((a) => a.id !== next.id), next] })
  }
  const removeLast = (): void => {
    const last = config.annotations.at(-1)
    if (!last) return
    setRedoAnnotations((items) => [last, ...items].slice(0, 64))
    save({ ...config, annotations: config.annotations.slice(0, -1) }, true)
  }
  const restoreLast = (): void => {
    const [next, ...rest] = redoAnnotations
    if (!next) return
    setRedoAnnotations(rest)
    save({ ...config, annotations: [...config.annotations, next].slice(-64) }, true)
  }
  const cliIssue =
    capabilities?.referenceMode === 'local-path'
      ? imageCapabilityIssues(capabilities, {
          prompt: config.instruction,
          referenceImageCount: 2,
          resolution: config.resolution,
          aspectRatio:
            config.aspectRatio === 'auto' && capabilities.driver === 'dreamina-cli'
              ? undefined
              : config.aspectRatio,
          outputFormat: config.outputFormat,
          gifPreset: config.gifPreset
        })[0]
      : undefined
  const validationError =
    imageEditOutputIssue(parseJsonObj(rawConfig)) ||
    validateImageEditConfig(config) ||
    cliIssue ||
    (config.modelKey && !selectedOption ? '所选图片编辑模型不可用或未验证，请重新选择' : null)
  const run = async (): Promise<void> => {
    if (validationError) {
      toast(validationError)
      return
    }
    if (!selectedOption) return toast('请选择可用的图片编辑模型')
    if (
      selectedOption.model.operations &&
      !selectedOption.model.operations.includes('image.edit')
    ) {
      return toast('所选模型不支持图片编辑，请选择支持 P 图的模型')
    }
    // 默认模型也必须落入配置，执行器才能使用工作台实际显示的选择。
    save({ ...config, modelKey: selectedOption.key })
    setBusy(true)
    // 工作台只是配置界面；提交后立即回到画布查看真实节点运行状态和产物。
    if (workbench) onRunSubmitted?.()
    try {
      await runNodeManually(
        editor,
        projectId,
        providers,
        shape.id,
        undefined,
        undefined,
        undefined,
        guiWorkflowInputOptions
      )
    } finally {
      setBusy(false)
    }
  }
  const invalid = validationError
  return (
    <div className={`image-edit-settings ${workbench ? 'image-edit-settings-workbench' : ''}`}>
      <section className="image-edit-stage" aria-label="图像标注画布">
        {workbench && source && (
          <div className="image-edit-view-switch" role="group" aria-label="图像视图">
            <button type="button" aria-pressed={!comparing} onClick={() => setComparing(false)}>
              标注视图
            </button>
            <button type="button" aria-pressed={comparing} disabled={!aspect} onClick={() => {
              setSplit(50)
              setComparing(true)
            }}>
              原图对比
            </button>
          </div>
        )}
        {source ? (
          <div
            className={`image-edit-preview tool-${tool}`}
            style={{ aspectRatio: aspect ?? 16 / 10 }}
          >
            <img
              src={mediaUrl(source.mediaPath)}
              alt="待修改原图"
              draggable={false}
              onLoad={(e) => {
                const { naturalWidth, naturalHeight } = e.currentTarget
                if (naturalWidth && naturalHeight)
                  setLoadedImage({ path: source.mediaPath, aspect: naturalWidth / naturalHeight })
              }}
            />
            {/* 与 object-fit:contain 共用实际图像边界。留白不接受起笔，移动时依靠指针捕获在边缘截断。 */}
            {aspect && (
              <div className="image-edit-frame">
                <div
                  className="image-edit-plane"
                  ref={previewRef}
                  style={{
                    width: `min(100%, calc(100cqh * ${aspect}))`,
                    height: `min(100%, calc(100cqw / ${aspect}))`
                  }}
                  onPointerDown={start}
                  onPointerMove={move}
                  onPointerUp={finish}
                  onPointerCancel={finish}
                >
                  {(!comparing || !comparisonPath) && <svg
                    className="image-edit-overlay"
                    viewBox="0 0 100 100"
                    preserveAspectRatio="none"
                    aria-hidden="true"
                    style={comparing ? { clipPath: `inset(0 0 0 ${split}%)` } : undefined}
                  >
                    {config.mask?.enabled &&
                      config.mask.strokes.map((stroke, index) => (
                        <polyline
                          key={`mask-${index}`}
                          points={stroke.map((p) => `${p.x * 100},${p.y * 100}`).join(' ')}
                          className={`image-edit-mask-mark ${sameMoveTarget(selectedMoveTarget, { kind: 'mask', index }) ? 'selected' : ''}`}
                          style={{
                            strokeWidth: Math.max(1, (config.mask?.brushSize ?? 0.08) * 100)
                          }}
                        />
                      ))}
                    {config.annotations.map((a) => {
                      if (a.points.length === 0) return null
                      const pts = a.points.map((p) => `${p.x * 100},${p.y * 100}`).join(' ')
                      const selected = sameMoveTarget(selectedMoveTarget, {
                        kind: 'annotation',
                        id: a.id
                      })
                      if (a.type === 'rect') {
                        const rect = normalizedRect(a.points)
                        if (rect)
                          return (
                            <g key={a.id} className="image-edit-rectangle">
                              <rect
                                {...rect}
                                rx="0.8"
                                className={`image-edit-mark ${a.color} ${selected ? 'selected' : ''}`}
                                style={{ strokeWidth: a.strokeWidth ?? 3 }}
                              />
                              {[rect.x, rect.x + rect.width].flatMap((x, column) =>
                                [rect.y, rect.y + rect.height].map((y, row) => (
                                  <circle key={column * 2 + row} cx={x} cy={y} r="0.55"
                                    className={`image-edit-mark image-edit-rect-corner ${a.color}`} />
                                ))
                              )}
                            </g>
                          )
                      }
                      if (a.type === 'text') {
                        const x = a.points[0].x * 100
                        const y = a.points[0].y * 100
                        return (
                          <g
                            key={a.id}
                            className={`image-edit-text-group ${selected ? 'selected' : ''}`}
                          >
                            <text x={x} y={y} className={`image-edit-text ${a.color}`}>
                              {a.text}
                            </text>
                          </g>
                        )
                      }
                      if (a.type === 'arrow') {
                        const arrowInfo = arrowHead(a.points, a.strokeWidth ?? 3)
                        return (
                          <g key={a.id} className={selected ? 'selected' : ''}>
                            {arrowInfo ? (
                              <>
                                <path d={arrowInfo.curve}
                                  className={`image-edit-mark ${a.color} ${selected ? 'selected' : ''}`}
                                  style={{ strokeWidth: a.strokeWidth ?? 3, strokeLinecap: 'round' }} />
                                <polygon points={arrowInfo.polygon}
                                  className={`image-edit-arrow-head ${a.color} ${selected ? 'selected' : ''}`} />
                              </>
                            ) : null}
                          </g>
                        )
                      }
                      return (
                        <polyline
                          key={a.id}
                          points={pts}
                          className={`image-edit-mark ${a.color} ${selected ? 'selected' : ''}`}
                          style={{
                            strokeWidth: a.strokeWidth ?? 3,
                            strokeLinecap: 'round',
                            strokeLinejoin: 'round'
                          }}
                        />
                      )
                    })}
                  </svg>}
                  {comparing && (
                    <div className="image-edit-compare">
                      {comparisonPath && (
                        <img src={mediaUrl(comparisonPath)} alt="P图结果" draggable={false}
                          style={{ clipPath: `inset(0 0 0 ${split}%)` }} />
                      )}
                      <span className="image-edit-compare-label">原图</span>
                      <div className="image-edit-compare-line" style={{ left: `${split}%` }} aria-hidden="true">
                        <Icon name="compare" size={16} />
                      </div>
                      <input className="image-edit-compare-slider" type="range" min={0} max={100}
                        value={split} aria-label="移动原图对比分隔线"
                        onPointerDown={stopEventPropagation}
                        onChange={(event) => setSplit(Number(event.currentTarget.value))} />
                    </div>
                  )}
                  {!comparing && textEntry && (
                    <input
                      ref={textEntryRef}
                      className="image-edit-text-entry"
                      style={{
                        left: `clamp(0px, ${textEntry.point.x * 100}%, 100% - 180px)`,
                        top: `clamp(15px, ${textEntry.point.y * 100}%, 100% - 15px)`
                      }}
                      value={textEntry.value}
                      aria-label="输入图片标注文字"
                      placeholder="输入文字后回车"
                      onPointerDown={(event) => event.stopPropagation()}
                      onChange={(event) =>
                        setTextEntry((current) =>
                          current
                            ? { ...current, value: event.target.value.slice(0, 120) }
                            : current
                        )
                      }
                      onFocus={() => onLabelEditing?.(true)}
                      onBlur={() => {
                        onLabelEditing?.(false)
                        commitTextEntry()
                      }}
                      onKeyDown={(event) => {
                        event.stopPropagation()
                        if (event.nativeEvent.isComposing) return
                        if (event.key === 'Enter') {
                          onLabelEditing?.(false)
                          event.preventDefault()
                          commitTextEntry()
                        }
                        if (event.key === 'Escape') {
                          onLabelEditing?.(false)
                          setTextEntry(null)
                        }
                      }}
                    />
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="crop-no-source">{noSourceLine}</div>
        )}
      </section>
      <aside className="image-edit-sidebar" aria-label="标注与生成控制">
        {source && (
          <section className="image-edit-panel" aria-label="标注工具">
            <div className="image-edit-panel-head">
              {workbench && <h3>标注工具</h3>}
              <div className="image-edit-tools image-edit-history">
                <button
                  aria-label="撤销上一步标注"
                  disabled={!config.annotations.length}
                  onPointerDown={stopEventPropagation}
                  onClick={removeLast}
                >
                  <Icon name="undo" size={14} />
                </button>
                <button
                  aria-label="重做上一步标注"
                  disabled={!redoAnnotations.length}
                  onPointerDown={stopEventPropagation}
                  onClick={restoreLast}
                >
                  <Icon name="redo" size={14} />
                </button>
                <button
                  onPointerDown={stopEventPropagation}
                  onClick={() => save({ ...config, annotations: [] })}
                >
                  清空
                  <Icon name="trash" size={13} />
                </button>
                {config.mask?.strokes.length ? (
                  <button
                    onPointerDown={stopEventPropagation}
                    onClick={() => save({ ...config, mask: { ...config.mask!, strokes: [] } })}
                  >
                    清空遮罩
                    <Icon name="trash" size={13} />
                  </button>
                ) : null}
              </div>
            </div>
            <div className="image-edit-tools image-edit-drawing-tools" role="group" aria-label="绘制工具">
              {visibleTools.map((item) => (
                <button
                  key={item.id}
                  className={tool === item.id ? 'active' : ''}
                  aria-label={item.label}
                  aria-pressed={tool === item.id}
                  onPointerDown={stopEventPropagation}
                  onClick={() => {
                    setStoredTool(item.id)
                    if (item.id !== 'move') setSelectedMoveTarget(null)
                  }}
                >
                  <Icon name={item.icon} size={13} />
                  {item.label}
                </button>
              ))}
            </div>
            {workbench && <span className="image-edit-field-label">标注意图</span>}
            <div className="image-edit-colors" role="group" aria-label="标注意图">
              {COLORS.map((item) => (
                <button
                  key={item.id}
                  className={`image-edit-color ${item.id} ${color === item.id ? 'active' : ''}`}
                  onPointerDown={stopEventPropagation}
                  onClick={() => setColor(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            {(workbench || tool === 'brush' || tool === 'mask') && (
              <label className="image-edit-size-control">
                <span>{tool === 'mask' ? '遮罩大小' : '线条粗细'}</span>
                <RangeInput
                  min={tool === 'mask' ? '0.02' : '1'}
                  max={tool === 'mask' ? '0.3' : '12'}
                  step={tool === 'mask' ? '0.01' : '1'}
                  value={tool === 'mask' ? (config.mask?.brushSize ?? 0.08) : brushSize}
                  onPointerDown={(event) => event.stopPropagation()}
                  onChange={(event) => {
                    const value = Number(event.target.value)
                    if (tool === 'mask') {
                      save({
                        ...config,
                        mask: {
                          ...(config.mask ?? {
                            enabled: true,
                            strokes: [],
                            brushSize: 0.08,
                            invert: false
                          }),
                          brushSize: value
                        }
                      })
                    } else {
                      setBrushSize(value)
                    }
                  }}
                />
                <output>
                  {tool === 'mask'
                    ? `${Math.round((config.mask?.brushSize ?? 0.08) * 100)}%`
                    : brushSize}
                </output>
              </label>
            )}
            {sendsMask && (
              <div className="image-edit-mask-options">
                <label>
                  <input
                    type="checkbox"
                    checked={config.mask?.enabled ?? false}
                    onPointerDown={(e) => e.stopPropagation()}
                    onChange={(event) =>
                      save({
                        ...config,
                        mask: {
                          enabled: event.target.checked,
                          strokes: config.mask?.strokes ?? [],
                          brushSize: config.mask?.brushSize ?? 0.08,
                          invert: config.mask?.invert ?? false
                        }
                      })
                    }
                  />
                  启用遮罩
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={config.mask?.invert ?? false}
                    disabled={!config.mask?.enabled}
                    onPointerDown={(e) => e.stopPropagation()}
                    onChange={(event) =>
                      save({
                        ...config,
                        mask: {
                          ...(config.mask ?? { enabled: true, strokes: [], brushSize: 0.08 }),
                          invert: event.target.checked
                        }
                      })
                    }
                  />
                  反选区域
                </label>
              </div>
            )}
            {!sendsMask && config.mask?.strokes.length ? (
              <p className="node-wiring warn">
                已画遮罩，但当前模型通道不接收遮罩字段，这次运行只按标注与修改说明处理。
              </p>
            ) : null}
          </section>
        )}
        <section className="image-edit-panel image-edit-generation-panel" aria-label="生成配置">
          {workbench && <h3>生成配置</h3>}
          {workbench && <span className="image-edit-field-label">生成模型</span>}
          <div className="gen-row image-edit-model-row">
            <ModelSelect
              // 未显式选择模型时下拉直接落在解析出的默认模型上（ToAPIS 优先），
              // 用户 2026-09-18 拍板：图片节点默认就是 TOAPIS。
              ariaLabel="P图模型"
              value={selectedOption?.key ?? config.modelKey}
              options={options}
              onChange={(modelKey) => {
                const next = options.find((item) => item.key === modelKey)
                if (!next) return
                const caps = imageCapabilitiesFor(next.provider.specId, next.model.id, {
                  hasReferences: true
                })
                const keepFormat =
                  config.outputFormat && caps.outputFormats?.includes(config.outputFormat)
                save({
                  ...config,
                  modelKey,
                  size: 'auto',
                  aspectRatio: caps.ratios.includes(config.aspectRatio ?? 'auto')
                    ? config.aspectRatio
                    : (caps.ratios[0] ?? 'auto'),
                  resolution:
                    config.resolution && caps.resolutions.includes(config.resolution)
                      ? config.resolution
                      : caps.defaultResolution,
                  ...(keepFormat ? {} : { outputFormat: undefined, gifPreset: undefined })
                })
              }}
            />
            {capabilities && selectedOption && (
              <GenerationImageOptions
                modelKey={selectedOption.key}
                capabilities={capabilities}
                value={config}
                labelPrefix="P图"
                onChange={(patch) =>
                  save({
                    ...config,
                    ...patch,
                    size: patch.size ?? 'auto',
                    aspectRatio: patch.aspectRatio ?? 'auto'
                  })
                }
              />
            )}
            {sendsRatio && !gif && !workbench && (
              <AppSelect
                className="gen-select w92"
                value={currentRatio}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => {
                  const val = e.target.value as ImageEditAspectRatio
                  save({ ...config, aspectRatio: val })
                }}
                aria-label="选择画幅比例"
              >
                {ratioOptions.map((ratio) => (
                  <option key={ratio} value={ratio}>
                    {ratio === 'auto' ? '比例' : ratio}
                  </option>
                ))}
              </AppSelect>
            )}
            {capabilities && !gif && capabilities.resolutions.length > 0 && (
              <AppSelect
                className="gen-select w86"
                value={config.resolution ?? capabilities.resolutions[0]}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => save({ ...config, resolution: e.target.value as ImageEditResolution })}
                aria-label="选择分辨率"
              >
                {capabilities.resolutions.map((res) => (
                  <option key={res} value={res}>
                    {capabilities.driver === 'vidu-cli' && res === '1k' ? '1080p' : res}
                  </option>
                ))}
              </AppSelect>
            )}
          </div>
          <label className="image-edit-instruction-field">
            {workbench && <span className="image-edit-field-label">修改说明</span>}
            <textarea
              className="gen-prompt image-edit-instruction-input"
              rows={5}
              aria-label="修改说明"
              value={config.instruction}
              placeholder="描述需要修改的内容…"
              onPointerDown={(e) => e.stopPropagation()}
              onChange={(e) => save({ ...config, instruction: e.target.value.slice(0, 4000) })}
            />
          </label>
        </section>
        {invalid && (!workbench || invalid !== IMAGE_EDIT_MISSING_EDIT) && <p className="crop-invalid">{invalid}</p>}
        {!options.length && <NoModelHint />}
        <button
          type="button"
          className="btn-primary small gen-go"
          disabled={busy || !source || !options.length || Boolean(invalid)}
          onPointerDown={stopEventPropagation}
          onClick={(e) => {
            e.stopPropagation()
            void run()
          }}
        >
          {busy ? (
            '修改中…'
          ) : (
            <>
              <span>运行 P 图</span>
              <Icon name="spark" size={14} />
            </>
          )}
        </button>
      </aside>
    </div>
  )
}

/** P 图工作台复用节点的标注配置和执行入口。 */
export function ImageEditWorkbench({
  shape,
  editor,
  resultPath,
  onClose
}: {
  shape: NodeCardShape
  editor: Editor
  resultPath?: string
  onClose: () => void
}): React.JSX.Element {
  const projectId = useAppStore((s) => s.currentProject)?.id ?? ''
  // Esc 由 ModalShell 仲裁：下拉、标注文字编辑、工作台逐层退出。
  const [editingLabel, setEditingLabel] = useState(false)
  return createPortal(
    <ModalShell
      size="xl"
      title="P图工作台"
      ariaLabel="P图工作台"
      icon="image-edit"
      className="image-edit-workbench"
      bodyClassName="modal-shell-body--flush"
      closeOnEscape={!editingLabel}
      onClose={onClose}
    >
      {/* 2026-11-21 弹窗统一：壳换 ModalShell（image-edit-workbench 类供 QA 脚本定位）。 */}
      <div className="image-edit-workbench-body">
        <ImageEditEditorCore
          shape={shape}
          editor={editor}
          projectId={projectId}
          workbench
          resultPath={resultPath}
          onRunSubmitted={onClose}
          onLabelEditing={setEditingLabel}
        />
      </div>
    </ModalShell>,
    document.body
  )
}
