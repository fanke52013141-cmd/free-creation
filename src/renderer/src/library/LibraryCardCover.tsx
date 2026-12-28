import { Icon, type IconName } from '../components/Icon'
import { mediaUrl } from '../nodes/registry'
import './library.css'

export function LibraryCardCover({
  icon,
  path,
  compact = false
}: {
  icon: IconName
  path?: string
  compact?: boolean
}): React.JSX.Element {
  const Cover = compact ? 'span' : 'div'
  return (
    <Cover className={compact ? 'asset-thumb library-card-cover-compact' : 'library-resource-cover'}>
      {icon === 'video' && path ? (
        <>
          <video src={`${mediaUrl(path)}#t=0.001`} preload="metadata" muted playsInline aria-hidden="true" />
          <span className="asset-play-badge" aria-hidden="true"><Icon name="play" size={13} /></span>
        </>
      ) : icon === 'image' && path ? (
        <>
          <span
            className="library-cover-ambient"
            aria-hidden="true"
            style={{ backgroundImage: `url("${mediaUrl(path)}")` }}
          />
          <img
            src={mediaUrl(path)}
            alt=""
            loading="lazy"
            draggable={compact ? false : undefined}
            onLoad={(event) => {
              const image = event.currentTarget
              if (image.naturalWidth && image.naturalHeight) {
                const ratio = image.naturalWidth / image.naturalHeight
                const shape = ratio < 0.88 ? 'portrait' : ratio > 1.12 ? 'landscape' : 'square'
                image.style.setProperty('--library-image-ratio', String(ratio))
                image.parentElement?.setAttribute('data-media-shape', shape)
              }
            }}
          />
        </>
      ) : (
        <span className="library-default-cover" data-icon-kind={icon} aria-hidden="true">
          <Icon name={icon} size={compact ? 48 : 64} />
        </span>
      )}
    </Cover>
  )
}
