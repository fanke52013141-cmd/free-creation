import { ChatAttachment } from './ChatAttachment'
import { useState } from 'react'
import type { ChatImageAttachment } from '@shared/types'
import { mediaUrl } from '../nodes/registry'
import { Icon } from '../components/Icon'
import { downloadChatImage } from './chat-image-download'
import { toast } from '../stores/toast'
import type { ChatMessageSkin } from './chat-message-view'

const BUSY_NONE = ''

// 把图片本身（位图 + PNG）写入系统剪贴板；随后可在画布上 Ctrl+V 或右键「粘贴」。
async function copyChatImage(image: ChatImageAttachment): Promise<void> {
  try {
    const result = await window.api.copyMediaImage(image.mediaId)
    if (!result.ok) return toast(`复制失败：${result.error.message}`)
    toast('图片已复制，可粘贴到画布')
  } catch {
    toast('图片复制失败，请检查系统剪贴板权限')
  }
}

// 对话里生成的图片卡片。沉浸式工作台（dialog）与悬浮对话窗（float）共用同一份渲染：
// skin 只决定类名前缀，样式分别由 chat-dialog.css 与 chat-floating.css 负责。
export function ChatImageGallery({
  images,
  projectId,
  onPreview,
  compact = false,
  skin = 'dialog'
}: {
  images: ChatImageAttachment[]
  projectId: string
  onPreview: (image: ChatImageAttachment) => void
  compact?: boolean
  skin?: ChatMessageSkin
}): React.JSX.Element {
  const [busy, setBusy] = useState(BUSY_NONE)
  const [failed, setFailed] = useState<string[]>([])
  const prefix = `chat-${skin}-image`
  return (
    <div
      className={compact ? 'chat-sent-files' : `${prefix}-gallery`}
      aria-label={compact ? '图片附件' : '生成的图片'}
    >
      {images.map((image) => {
        const card = (
          <figure className={prefix} key={image.mediaId}>
            {failed.includes(image.mediaId) ? (
              <p role="alert">图片文件缺失或无法读取</p>
            ) : (
              <button
                type="button"
                className={`${prefix}-open`}
                aria-label={`预览图片 ${image.name}`}
                onClick={() => onPreview(image)}
              >
                <img
                  src={mediaUrl(image.mediaPath)}
                  alt={image.name}
                  loading="lazy"
                  onError={() => setFailed((current) => [...current, image.mediaId])}
                />
              </button>
            )}
            <figcaption>
              <span title={image.name}>{image.name}</span>
              <div className={`${prefix}-actions`}>
                <button
                  type="button"
                  aria-label={`放大图片 ${image.name}`}
                  title="放大预览"
                  disabled={failed.includes(image.mediaId)}
                  onClick={() => onPreview(image)}
                >
                  <Icon name="search" size={14} />
                  预览
                </button>
                <button
                  type="button"
                  aria-label={`复制图片 ${image.name}`}
                  title="复制图片，可粘贴到画布"
                  disabled={failed.includes(image.mediaId) || Boolean(busy)}
                  onClick={() => {
                    setBusy(image.mediaId)
                    void copyChatImage(image).finally(() => setBusy(BUSY_NONE))
                  }}
                >
                  <Icon name="copy" size={14} />
                  复制
                </button>
                <button
                  type="button"
                  aria-label={`下载图片 ${image.name}`}
                  title="下载到本地"
                  disabled={Boolean(busy)}
                  onClick={() => {
                    setBusy(image.mediaId)
                    void downloadChatImage(projectId, image).finally(() => setBusy(BUSY_NONE))
                  }}
                >
                  <Icon name="download" size={14} />
                  {busy === image.mediaId ? '处理中' : '下载'}
                </button>
              </div>
            </figcaption>
          </figure>
        )
        return compact ? (
          <ChatAttachment
            key={image.mediaId}
            icon="image"
            name={image.name}
            thumbnail={mediaUrl(image.mediaPath)}
            inMessage
            preview={card}
            onOpen={() => onPreview(image)}
          />
        ) : (
          card
        )
      })}
    </div>
  )
}
