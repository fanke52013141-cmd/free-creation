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
                image.style.setProperty('--library-image-ratio', String(ratio))
                // 风格库按横竖形态分画框：竖版海报贴合自然比例（限幅 3:5–4:5），避免固定 9:16 框上下留大块空隙；其余剧照/原画进 16:9。
                const portrait = ratio < 0.95
                image.parentElement?.setAttribute('data-media-shape', portrait ? 'portrait' : 'landscape')
                if (portrait) {
                  image.parentElement?.style.setProperty('--library-cover-ratio', String(Math.min(0.8, Math.max(0.6, ratio))))
                }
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
