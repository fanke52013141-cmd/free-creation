import { useLayoutEffect, useState, type RefObject } from 'react'

/** Fixed-position menus depend on both the measured element and the available window. */
export function useMenuBounds(
  ref: RefObject<HTMLDivElement | null>,
  x: number,
  y: number
): {
  left: number
  top: number
  width: number
  height: number
  viewportWidth: number
  viewportHeight: number
} {
  const [box, setBox] = useState({
    width: 0,
    height: 0,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight
  })
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = (): void => {
      const { width, height } = element.getBoundingClientRect()
      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight
      setBox((prev) =>
        prev.width === width &&
        prev.height === height &&
        prev.viewportWidth === viewportWidth &&
        prev.viewportHeight === viewportHeight
          ? prev
          : { width, height, viewportWidth, viewportHeight }
      )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [ref])
  return {
    ...box,
    left: Math.max(12, Math.min(x, box.viewportWidth - box.width - 12)),
    top: Math.max(12, Math.min(y, box.viewportHeight - box.height - 12))
  }
}
