import { react, useEditor, useValue } from 'tldraw'
import { useLayoutEffect, useState, type RefObject } from 'react'
import { mediaThumbUrl, mediaUrl } from '../nodes/registry'
import { canvasPerfPolicy } from './canvas-performance-tier'
import { requestOriginal } from './image-upgrade'

export function useMediaDisplayUrl(
  relPath: string | null | undefined,
  width: 128 | 680 = 680,
  ref?: RefObject<HTMLImageElement | null>
): string {
  const editor = useEditor()
  const useThumb = useValue('media thumbnails', () => canvasPerfPolicy(editor).useMediaThumbnails, [
    editor
  ])
  const url = relPath ? mediaUrl(relPath) : ''
  const [original, setOriginal] = useState('')
  useLayoutEffect(() => {
    const element = ref?.current
    if (!useThumb || !url || !element) return
    let timer: ReturnType<typeof setTimeout>
    let cancel: (() => void) | undefined
    let visible = false
    let ready = false
    function reset(): void {
      clearTimeout(timer)
      cancel?.()
      cancel = undefined
    }
    function schedule(): void {
      reset()
      if (!visible) {
        ready = false
        setOriginal('')
        return
      }
      timer = setTimeout(() => {
        if (element!.getBoundingClientRect().width <= width) {
          ready = false
          setOriginal('')
        } else if (!ready) {
          cancel = requestOriginal(url, () => {
            ready = true
            setOriginal(url)
          })
        }
      }, 150)
    }
    const intersection = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1]
        visible = entry.isIntersecting && entry.intersectionRatio > 0
        schedule()
      },
      { root: editor.getContainer(), threshold: 0.001 }
    )
    intersection.observe(element)
    const size = new ResizeObserver(schedule)
    size.observe(element)
    const stop = react('delay original until camera settles', () => {
      editor.getCamera()
      if (visible) schedule()
    })
    return () => {
      stop()
      intersection.disconnect()
      size.disconnect()
      reset()
      setOriginal('')
    }
  }, [editor, ref, url, useThumb, width])
  if (!relPath) return ''
  return !useThumb || original === url ? url : mediaThumbUrl(relPath, width)
}
