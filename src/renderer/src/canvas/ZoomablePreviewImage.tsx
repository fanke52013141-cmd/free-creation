import Panzoom from '@panzoom/panzoom'
import { useEffect, useRef } from 'react'

export function ZoomablePreviewImage({ src, alt }: { src: string; alt: string }): React.JSX.Element {
  const imageRef = useRef<HTMLImageElement>(null)

  useEffect(() => {
    const image = imageRef.current
    const viewport = image?.parentElement
    if (!image || !viewport) return

    const panzoom = Panzoom(image, { canvas: true, minScale: 1, maxScale: 8, cursor: 'grab' })
    const zoom = (event: WheelEvent): void => {
      event.stopPropagation()
      if (event.ctrlKey) panzoom.zoomWithWheel(event)
    }
    const reset = (): void => { panzoom.reset({ animate: false }) }
    viewport.addEventListener('wheel', zoom, { passive: false })
    viewport.addEventListener('dblclick', reset)
    return () => {
      viewport.removeEventListener('wheel', zoom)
      viewport.removeEventListener('dblclick', reset)
      panzoom.destroy()
      panzoom.resetStyle()
    }
  }, [src])

  return (
    <div className="media-preview-image-viewport" title="Ctrl + 滚轮缩放，拖动平移，双击复位">
      <img ref={imageRef} src={src} alt={alt} draggable={false} />
    </div>
  )
}
