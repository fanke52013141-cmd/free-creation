import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Icon, type IconName } from '../components/Icon'

function LocalVideo({ file }: { file: File }): React.JSX.Element {
  const ref = useRef<HTMLVideoElement>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const url = URL.createObjectURL(file)
    if (ref.current) ref.current.src = url
    return () => URL.revokeObjectURL(url)
  }, [file])
  return (
    <>
      <video ref={ref} autoPlay muted loop playsInline controls onError={() => setFailed(true)} />
      {failed && <small role="status">无法预览此视频，请检查文件或编码格式。</small>}
    </>
  )
}

/** Top-layer preview stays visible outside the scrollable thread and narrow composer. */
export function ChatAttachment({
  name,
  icon,
  preview,
  thumbnail,
  inMessage = false,
  onOpen,
  onRemove,
  busy
}: {
  name: string
  icon: IconName
  preview: ReactNode | File
  thumbnail?: string
  inMessage?: boolean
  onOpen?: () => void
  onRemove?: () => void
  busy?: boolean
}): React.JSX.Element {
  const anchor = useRef<HTMLDivElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [brokenThumbnail, setBrokenThumbnail] = useState<string>()
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  function show(): void {
    clearTimeout(timer.current)
    setOpen(true)
  }
  function leave(): void {
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setOpen(false), 160)
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  useEffect(() => {
    const box = popup.current
    const trigger = anchor.current
    if (!open || !box || !trigger) return
    box.showPopover()
    const position = (): void => {
      const r = trigger.getBoundingClientRect()
      const thread = inMessage ? trigger.closest('.chat-dialog-messages, .chat-float-messages') : null
      const header = trigger.closest('.chat-float, .chat-dialog')
        ?.querySelector('.chat-float-header, .chat-dialog-header')
      const minTop = Math.max(8, thread?.getBoundingClientRect().top ?? 0, (header?.getBoundingClientRect().bottom ?? 0) + 6)
      const above = Math.max(0, r.top - 6 - minTop)
      const below = Math.max(0, innerHeight - 8 - r.bottom - 6)
      const placeAbove = above >= box.offsetHeight || above > below
      box.style.maxHeight = Math.floor(placeAbove ? above : below) + 'px'
      box.style.left =
        Math.max(
          8,
          Math.min(innerWidth - box.offsetWidth - 8, r.left + r.width / 2 - box.offsetWidth / 2)
        ) + 'px'
      box.style.top = Math.max(minTop, placeAbove
        ? r.top - box.offsetHeight - 6
        : Math.min(innerHeight - box.offsetHeight - 8, r.bottom + 6)) + 'px'
    }
    const observer = new ResizeObserver(position)
    observer.observe(box)
    position()
    const close = (): void => setOpen(false)
    const scroll = (event: Event): void => {
      if (!(event.target instanceof Node && box.contains(event.target))) close()
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        close()
      }
    }
    window.addEventListener('keydown', escape, true)
    window.addEventListener('scroll', scroll, true)
    window.addEventListener('resize', close)
    return () => {
      observer.disconnect()
      window.removeEventListener('keydown', escape, true)
      window.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', close)
      if (box.isConnected) box.hidePopover()
    }
  }, [inMessage, open])
  return (
    <div
      ref={anchor}
      className={thumbnail ? 'chat-file-chip chat-file-image' + (inMessage ? ' in-message' : '') : 'chat-file-chip'}
      onMouseEnter={show}
      onMouseLeave={leave}
      onFocus={show}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) leave()
      }}
    >
      <button
        type="button"
        className="chat-file-open"
        aria-label={'预览附件 ' + name}
        onClick={() => {
          if (onOpen) {
            setOpen(false)
            onOpen()
          } else show()
        }}
      >
        {thumbnail && brokenThumbnail !== thumbnail ? (
          <img src={thumbnail} alt="" loading="lazy" onError={() => setBrokenThumbnail(thumbnail)} />
        ) : (
          <Icon name={icon} size={16} />
        )}
      </button>
      {onRemove && (
        <button
          type="button"
          className="chat-file-remove"
          aria-label={'移除 ' + name}
          disabled={busy}
          onClick={onRemove}
        >
          <Icon name="close" size={12} />
        </button>
      )}
      {open && (
        <div ref={popup} popover="manual" className="chat-file-preview" onMouseEnter={show}>
          <strong>{name}</strong>
          {preview instanceof File ? <LocalVideo file={preview} /> : preview}
        </div>
      )}
    </div>
  )
}
