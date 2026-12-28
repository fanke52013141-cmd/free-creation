import { useEffect } from 'react'
import type { LibraryResourceSummary } from '@shared/library/types'
import { Icon } from '../components/Icon'
import { mediaUrl } from '../nodes/registry'

export function LibraryPreviewLightbox({
  items,
  index,
  onClose,
  onIndexChange
}: {
  items: readonly LibraryResourceSummary[]
  index: number
  onClose: () => void
  onIndexChange: (index: number) => void
}): React.JSX.Element | null {
  const resource = items[index]
  const hasPrevious = index > 0
  const hasNext = index >= 0 && index < items.length - 1

  useEffect(() => {
    if (!resource) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      } else if (event.key === 'ArrowLeft' && hasPrevious) {
        event.preventDefault()
        event.stopPropagation()
        onIndexChange(index - 1)
      } else if (event.key === 'ArrowRight' && hasNext) {
        event.preventDefault()
        event.stopPropagation()
        onIndexChange(index + 1)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [resource, index, hasPrevious, hasNext, onClose, onIndexChange])

  if (!resource?.coverPath) return null

  return (
    <div className="library-lightbox" role="dialog" aria-modal="true" aria-label={`预览：${resource.title}`}>
      <div className="library-lightbox-backdrop" onMouseDown={onClose} />
      <div className="library-lightbox-dialog">
        <header className="library-lightbox-header">
          <div className="library-lightbox-title">
            <strong>{resource.title}</strong>
            <span>{index + 1} / {items.length}</span>
          </div>
          <button type="button" className="library-icon-button library-lightbox-close" aria-label="关闭预览" onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
        </header>

        <div className="library-lightbox-stage">
          {hasPrevious && (
            <button
              type="button"
              className="library-lightbox-nav library-lightbox-prev"
              aria-label="上一张"
              onClick={() => onIndexChange(index - 1)}
            >
            <Icon name="chevron-left" size={24} />
            </button>
          )}
          <img className="library-lightbox-image" src={mediaUrl(resource.coverPath)} alt={resource.title} />
          {hasNext && (
            <button
              type="button"
              className="library-lightbox-nav library-lightbox-next"
              aria-label="下一张"
              onClick={() => onIndexChange(index + 1)}
            >
            <Icon name="chevron-right" size={24} />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
