import { type Editor } from 'tldraw'
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Icon, type IconName } from '../components/Icon'
import { mediaUrl } from '../nodes/registry'
import { useMediaDisplayUrl } from './use-media-display-url'
import { VideoThumb } from '../nodes/specs/bodies/media-thumbnail'
import type { NodeCardShape } from './NodeCardShape'
import { readConnectedNodeInputs, type ConnectedNodeInput } from './graph'
import { referenceLayout } from './reference-layout'
import { NODE_UI } from './node-ui-tokens'
import { nodePageIndex } from './node-page-index'
import { referenceIdentity } from './reference-identity'
import { useComputedValue } from './use-computed-value'
import { ReferenceRemoveButton } from './ReferenceRemoveButton'
import { removeNodeReferences, useCanRemoveReferences } from './reference-actions'
import { toast } from '../stores/toast'

function connectedInputsEqual(a: ConnectedNodeInput[], b: ConnectedNodeInput[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (
      left.edgeId !== right.edgeId ||
      left.targetPortId !== right.targetPortId ||
      left.sourceNodeId !== right.sourceNodeId ||
      left.sourceNodeName !== right.sourceNodeName ||
      left.sourcePortId !== right.sourcePortId ||
      left.order !== right.order ||
      left.value !== right.value
    ) {
      return false
    }
  }
  return true
}

type OpenPreview = (next: { url: string; kind: 'image' | 'video' | 'audio'; title: string }) => void
const keyOf = (input: ConnectedNodeInput): string => input.edgeId
const isMediaThumb = (input: ConnectedNodeInput): boolean =>
  input.value?.kind === 'image' || input.value?.kind === 'video'
function voiceId(input: ConnectedNodeInput): string | null {
  const value = input.value
  if (input.sourcePortSchema?.id !== 'voice.profile' || value?.kind !== 'json') return null
  return value.data &&
    typeof value.data === 'object' &&
    'voice_id' in value.data &&
    typeof value.data.voice_id === 'string'
    ? value.data.voice_id
    : null
}
function summary(input: ConnectedNodeInput): string {
  const value = input.value
  if (!value) return ''
  if (value.kind === 'text' || value.kind === 'markdown')
    return value.text.replace(/\s+/g, ' ') || '空文本'
  if (value.kind === 'json' || value.kind === 'camera')
    return voiceId(input) ?? JSON.stringify(value.data)
  return value.name || input.sourceNodeName || value.kind
}
/** 2026-11-02 用户裁决：浮层标题只保留「文件名」，类型改用图标表达，不再显示端口名与来源行。 */
function nameOf(input: ConnectedNodeInput): string {
  const value = input.value
  if (!value) return input.targetPortName
  if (
    value.kind === 'text' ||
    value.kind === 'markdown' ||
    value.kind === 'json' ||
    value.kind === 'camera'
  )
    return input.sourceNodeName || input.targetPortName
  return value.name || input.sourceNodeName || input.targetPortName
}
function iconOf(input: ConnectedNodeInput): IconName {
  if (voiceId(input) !== null) return 'mic'
  switch (input.value?.kind) {
    case 'image':
      return 'image'
    case 'video':
      return 'video'
    case 'audio':
      return 'audio'
    case 'file':
      return 'document'
    case 'json':
      return 'json'
    case 'camera':
      return 'video'
    default:
      return 'text'
  }
}
function ReferenceVisual({ input, sequence }: { input: ConnectedNodeInput; sequence: number | undefined }): React.JSX.Element {
  const [failed, setFailed] = useState(false)
  const value = input.value
  const thumbUrl = useMediaDisplayUrl(
    value?.kind === 'image' ? value.mediaPath : undefined,
    128
  )
  if (value?.kind === 'image' || value?.kind === 'video')
    return (
      <>
        {failed ? (
          <Icon name="warning" size={16} />
        ) : value.kind === 'image' ? (
          <img
            src={thumbUrl}
            alt=""
            draggable={false}
            decoding="async"
            loading="lazy"
            onError={() => setFailed(true)}
          />
        ) : (
          <VideoThumb path={value.mediaPath} alt="" />
        )}
        {value.kind === 'video' && <Icon name="play" size={12} className="reference-video-mark" />}
      </>
    )
  return (
    <>
      <span className="reference-source-index">{sequence === undefined ? '—' : String(sequence).padStart(2, '0')}</span>
      <Icon name={iconOf(input)} size={15} />
    </>
  )
}
function ReferenceDetail({
  input,
  openPreview,
  onRemove
}: {
  input: ConnectedNodeInput
  openPreview: OpenPreview
  onRemove?: () => void
}): React.JSX.Element {
  const [failed, setFailed] = useState(false)
  const value = input.value
  const text =
    value?.kind === 'text' || value?.kind === 'markdown'
      ? value.text
      : value?.kind === 'json' || value?.kind === 'camera'
        ? JSON.stringify(value.data, null, 2)
        : null
  const title = nameOf(input)
  return (
    <article className="reference-detail">
      <header>
        <Icon name={iconOf(input)} size={14} />
        <strong title={title}>{title}</strong>
        {text !== null && (
          <button
            type="button"
            className="reference-action reference-copy"
            onClick={() => {
              void navigator.clipboard.writeText(voiceId(input) ?? text)
            }}
            aria-label={voiceId(input) !== null ? '复制音色 ID' : '复制完整内容'}
          >
            <Icon name="copy" size={14} />
          </button>
        )}
        {onRemove && <ReferenceRemoveButton onRemove={onRemove} />}
      </header>
      {value?.kind === 'markdown' ? (
        <div className="reference-markdown">
          <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml>
            {value.text}
          </ReactMarkdown>
        </div>
      ) : text !== null ? (
        <pre>{text || '空文本'}</pre>
      ) : value?.kind === 'image' && !failed ? (
        <img
          className="reference-detail-media"
          src={mediaUrl(value.mediaPath)}
          alt={title}
          onError={() => setFailed(true)}
          onClick={() =>
            openPreview({
              url: mediaUrl(value.mediaPath),
              kind: 'image',
              title: input.sourceNodeName
            })
          }
        />
      ) : value?.kind === 'video' && !failed ? (
        <video
          className="reference-detail-media"
          src={mediaUrl(value.mediaPath)}
          preload="metadata"
          muted
          playsInline
          onError={() => setFailed(true)}
          onClick={() =>
            openPreview({
              url: mediaUrl(value.mediaPath),
              kind: 'video',
              title: input.sourceNodeName
            })
          }
        />
      ) : value?.kind === 'audio' ? (
        <audio
          controls
          preload="metadata"
          src={mediaUrl(value.mediaPath)}
          onError={() => setFailed(true)}
        />
      ) : value?.kind === 'file' ? (
        <small>{value.mime}</small>
      ) : null}
      {failed && <small role="alert">媒体无法读取</small>}
    </article>
  )
}

type DetailState = { key: string | null; anchor: HTMLElement; rect: DOMRect; focusPanel: boolean }
export function ConnectedInputPreview({
  editor,
  shape,
  openPreview,
  previewedPort,
  excludeMedia
}: {
  editor: Editor
  shape: NodeCardShape
  openPreview: OpenPreview
  previewedPort?: string
  excludeMedia?: boolean
}): React.JSX.Element | null {
  const canRemove = useCanRemoveReferences(editor, shape.id)
  const inputs = useComputedValue(
    'connected node inputs',
    () => {
      const connected = readConnectedNodeInputs(editor, shape.id)
      return connected.filter(({ targetPortId, value }) => targetPortId !== previewedPort &&
        (!excludeMedia || (value?.kind !== 'image' && value?.kind !== 'video' && value?.kind !== 'audio')))
    },
    connectedInputsEqual,
    [editor, shape.id, previewedPort, excludeMedia]
  )
  const resolved = inputs.filter((input) => input.value !== null)
  const sourceIdsKey = resolved.map((input) => input.sourceNodeId).join(',')
  const sequence = useComputedValue(
    'reference source sequences',
    () => {
      if (!sourceIdsKey) return new Map<string, number>()
      const all = nodePageIndex(editor).sequence
      const subset = new Map<string, number>()
      for (const id of sourceIdsKey.split(',')) {
        const seq = all.get(id)
        if (seq !== undefined) subset.set(id, seq)
      }
      return subset
    },
    (prev, next) => {
      if (prev.size !== next.size) return false
      for (const [k, v] of prev) {
        if (next.get(k) !== v) return false
      }
      return true
    },
    [editor, sourceIdsKey]
  )
  const row = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [width, setWidth] = useState(NODE_UI.width - NODE_UI.content.padding * 2)
  const [detail, setDetail] = useState<DetailState | null>(null)
  const [position, setPosition] = useState<CSSProperties & { '--ref-fullview-max'?: string }>({
    visibility: 'hidden'
  })
  const layout = referenceLayout(resolved.map(isMediaThumb), width,
    resolved.map(input => Math.max(NODE_UI.reference.textMinWidth,
      referenceIdentity(input, sequence.get(input.sourceNodeId)).length * 8 + 24)))
  const visible = resolved.slice(0, layout.widths.length)
  const active = detail?.key ? resolved.find((input) => keyOf(input) === detail.key) : undefined
  const imagePreview = active?.value?.kind === 'image'
  const videoAudioPreview = shape.props.nodeType === 'video' && active?.value?.kind === 'audio'
  const showing = Boolean(detail && (detail.key === null ? layout.hidden > 0 : active))

  useEffect(() => {
    const element = row.current
    if (!element) return
    const observer = new ResizeObserver(() => setWidth(element.clientWidth))
    observer.observe(element)
    return () => observer.disconnect()
  }, [resolved.length > 0])
  useEffect(
    () => () => {
      if (openTimer.current) clearTimeout(openTimer.current)
      if (closeTimer.current) clearTimeout(closeTimer.current)
    },
    []
  )
  useEffect(() => {
    if (!showing || !detail) return
    const place = (): void => {
      const anchor = detail.anchor.isConnected ? detail.anchor.getBoundingClientRect() : detail.rect
      const box = panel.current?.getBoundingClientRect()
      const panelWidth = box?.width ?? (imagePreview ? 360 : 480)
      const theme = getComputedStyle(row.current ?? detail.anchor)
      const colors = Object.fromEntries(
        ['--bg', '--line', '--txt', '--muted', '--brand'].map((name) => [
          name,
          theme.getPropertyValue(name)
        ])
      )
      // 保留与触发项相邻的边；上方不足时向下展开，避免 +N 列表被压成半行。
      const limit = imagePreview ? 315 : 420
      const bottomEdge = Math.min(anchor.top - 8, window.innerHeight - 8)
      const topEdge = Math.max(8, anchor.bottom + 8)
      const spaceAbove = Math.max(0, bottomEdge - 8)
      const spaceBelow = Math.max(0, window.innerHeight - topEdge - 8)
      const below = spaceAbove < limit && spaceBelow > spaceAbove
      const available = below ? spaceBelow : spaceAbove
      setPosition({
        ...colors,
        '--ref-fullview-max': `${Math.min(limit, available)}px`,
        visibility: available >= 20 ? 'visible' : 'hidden',
        left: Math.max(8, Math.min(anchor.left, window.innerWidth - panelWidth - 8)),
        ...(below ? { top: topEdge } : { bottom: window.innerHeight - bottomEdge })
      })
    }
    const observer = new ResizeObserver(place)
    if (panel.current) observer.observe(panel.current)
    place()
    const dismiss = (event: PointerEvent): void => {
      if (
        !panel.current?.contains(event.target as Node) &&
        !detail.anchor.contains(event.target as Node)
      )
        setDetail(null)
    }
    const key = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setDetail(null)
        const anchor = detail.anchor.isConnected ? detail.anchor : row.current?.querySelector<HTMLElement>('.reference-more')
        anchor?.focus()
        if (openTimer.current) clearTimeout(openTimer.current)
      }
    }
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('keydown', key)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    const focusFrame = detail.focusPanel
      ? requestAnimationFrame(() => panel.current?.querySelector<HTMLButtonElement>('button')?.focus())
      : undefined
    return () => {
      if (focusFrame !== undefined) cancelAnimationFrame(focusFrame)
      observer.disconnect()
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('keydown', key)
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [showing, detail, imagePreview])
  const keep = (): void => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
  }
  const hide = (): void => {
    if (openTimer.current) clearTimeout(openTimer.current)
    keep()
    closeTimer.current = setTimeout(() => setDetail(null), 150)
  }
  const show = (anchor: HTMLElement, key: string | null, delay = 0, focusPanel = false): void => {
    keep()
    if (openTimer.current) clearTimeout(openTimer.current)
    const rect = anchor.getBoundingClientRect()
    // Explicit keyboard activation must not be superseded by a later hover timer.
    const next = { anchor, key, rect, focusPanel }
    if (focusPanel) {
      openTimer.current = null
      setDetail(next)
    } else {
      openTimer.current = setTimeout(() => setDetail(next), delay)
    }
  }
  const focusDetail = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== 'Tab' || event.shiftKey || detail?.anchor !== event.currentTarget) return
    const firstAction = panel.current?.querySelector<HTMLButtonElement>('button')
    if (!firstAction) return
    event.preventDefault()
    firstAction.focus()
  }
  const remove = (input: ConnectedNodeInput): void => {
    if (!removeNodeReferences(editor, shape.id, [input])) {
      toast('当前引用无法取消')
      return
    }
    if (openTimer.current) clearTimeout(openTimer.current)
    keep()
    setDetail(null)
    if (panel.current?.contains(document.activeElement)) row.current?.focus({ preventScroll: true })
  }
  if (!resolved.length) return null
  const variables = {
    '--reference-height': `${NODE_UI.reference.height}px`,
    '--reference-gap': `${NODE_UI.reference.gap}px`,
    '--reference-bottom-gap': `${NODE_UI.reference.bottomGap}px`
  } as CSSProperties
  return (
    <section className="connected-inputs" aria-label="已连接输入" style={variables}>
      <div ref={row} className="connected-input-list" tabIndex={-1}>
        {visible.map((input, index) => (
          <button
            type="button"
            key={keyOf(input)}
            className={
              isMediaThumb(input)
                ? 'reference-thumb'
                : `connected-input-item connected-input-${input.value?.kind}`
            }
            style={{ width: layout.widths[index] }}
            data-reference-code={referenceIdentity(input, sequence.get(input.sourceNodeId))}
            aria-label={`${referenceIdentity(input, sequence.get(input.sourceNodeId))}，${input.targetPortName}：${summary(input)}，来源 ${input.sourceNodeName}`}
            aria-haspopup="dialog"
            aria-expanded={showing && detail?.key === keyOf(input)}
            onPointerDown={(event) => event.stopPropagation()}
            onMouseEnter={(event) => show(event.currentTarget, keyOf(input), 300)}
            onMouseLeave={hide}
            onFocus={(event) => show(event.currentTarget, keyOf(input))}
            onBlur={hide}
            onKeyDown={focusDetail}
            onClick={(event) => {
              event.stopPropagation()
              const value = input.value
              if (value?.kind === 'image' || value?.kind === 'video') {
                setDetail(null)
                if (openTimer.current) clearTimeout(openTimer.current)
                openPreview({
                  url: mediaUrl(value.mediaPath),
                  kind: value.kind,
                  title: input.sourceNodeName
                })
              } else show(event.currentTarget, keyOf(input))
            }}
          >
            <ReferenceVisual key={`${keyOf(input)}:${summary(input)}`} input={input} sequence={sequence.get(input.sourceNodeId)} />
          </button>
        ))}
        {layout.hidden > 0 && (
          <button
            type="button"
            className="reference-more"
            aria-label={`查看另外 ${layout.hidden} 项引用`}
            aria-haspopup="dialog"
            onPointerDown={(event) => event.stopPropagation()}
            onMouseEnter={(event) => show(event.currentTarget, null, 300)}
            onMouseLeave={hide}
            onFocus={(event) => show(event.currentTarget, null)}
            onBlur={hide}
            onKeyDown={focusDetail}
            onClick={(event) => {
              event.stopPropagation()
              show(event.currentTarget, null)
            }}
          >
            +{layout.hidden}
          </button>
        )}
      </div>
      {showing &&
        createPortal(
          <div
            ref={panel}
            className={`reference-fullview${imagePreview ? ' reference-fullview--image' : ''}${videoAudioPreview ? ' reference-fullview--video-audio' : ''}`}
            role="dialog"
            aria-label="引用详情"
            style={position}
            onMouseEnter={keep}
            onMouseLeave={hide}
            onFocusCapture={keep}
            onBlurCapture={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node)) hide()
            }}
            onPointerDown={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
          >
            {active ? (
              <ReferenceDetail key={keyOf(active)} input={active} openPreview={openPreview}
                onRemove={canRemove ? () => remove(active) : undefined} />
            ) : (
              <>
                <strong className="reference-list-title">更多引用 · {layout.hidden}</strong>
                {resolved.slice(visible.length).map((input) => (
                  <button
                    type="button"
                    className="reference-overflow-item"
                    key={keyOf(input)}
                    onMouseEnter={(event) => show(event.currentTarget, keyOf(input), 300)}
                    onClick={(event) => show(event.currentTarget, keyOf(input), 0, event.detail === 0)}
                  >
                    <Icon name={iconOf(input)} size={16} />
                    <span>
                      {input.targetPortName} · {summary(input)}
                    </span>
                    <small>
                      {input.sourceNodeName} · {input.sourcePortName}
                    </small>
                  </button>
                ))}
              </>
            )}
          </div>,
          document.body
        )}
    </section>
  )
}
