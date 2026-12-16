import { useEffect, useRef, useState } from 'react'
import type { ChatImageAttachment } from '@shared/types'
import { Icon } from '../components/Icon'
import { mediaUrl } from '../nodes/registry'
import { downloadChatImage } from './chat-image-download'
import { keepChatTabInside } from './chat-ui-interactions'

export function ChatImagePreview({
  image,
  projectId,
  floating,
  close
}: {
  image: ChatImageAttachment
  projectId?: string
  floating?: boolean
  close: () => void
}): React.JSX.Element {
  const [broken, setBroken] = useState(false)
  const closeButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    closeButton.current?.focus({ preventScroll: true })
  }, [])
  return (
    <div
      className={floating ? 'chat-float-preview' : 'chat-dialog-image-preview'}
      role="dialog"
      aria-modal={floating ? undefined : true}
      aria-label="图片预览"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing) return
        if (event.key === 'Tab') keepChatTabInside(event, event.currentTarget)
        else if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          close()
        }
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <header>
        <span className={floating ? 'chat-float-preview-name' : undefined} title={image.name}>
          {image.name}
        </span>
        {projectId && (
          <button
            type="button"
            className={floating ? 'chat-float-preview-download' : undefined}
            onClick={() => void downloadChatImage(projectId, image)}
          >
            <Icon name="download" size={16} /> 下载
          </button>
        )}
        <button
          ref={closeButton}
          type="button"
          className={floating ? 'chat-float-iconbtn' : undefined}
          aria-label="关闭图片预览"
          onClick={close}
        >
          <Icon name="close" size={18} />
        </button>
      </header>
      {broken ? (
        <p role="alert">图片无法读取，请检查项目文件</p>
      ) : (
        <img src={mediaUrl(image.mediaPath)} alt={image.name} onError={() => setBroken(true)} />
      )}
    </div>
  )
}
