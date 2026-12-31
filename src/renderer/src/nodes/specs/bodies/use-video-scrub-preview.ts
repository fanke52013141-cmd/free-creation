import { useEffect, useRef, type RefObject } from 'react'

const PREVIEW_INTERVAL_MS = 1000 / 12

interface PreviewSession {
  pendingMs: number | null
  timer: number | undefined
}

interface VideoScrubPreview {
  active: RefObject<PreviewSession | null>
  start: () => void
  finish: () => void
  preview: (timeMs: number) => void
  flush: () => void
}

/** Keep only the newest drag position while the video is busy decoding. */
export function useVideoScrubPreview(videoRef: RefObject<HTMLVideoElement | null>): VideoScrubPreview {
  const active = useRef<PreviewSession | null>(null)

  useEffect(() => () => window.clearTimeout(active.current?.timer), [])

  const finish = (): void => {
    window.clearTimeout(active.current?.timer)
    active.current = null
  }

  const start = (): void => {
    finish()
    active.current = { pendingMs: null, timer: undefined }
  }

  const flush = (): void => {
    const session = active.current
    const video = videoRef.current
    if (!session || session.pendingMs === null || !video || video.seeking || session.timer !== undefined) return
    const time = session.pendingMs / 1000
    session.pendingMs = null
    if (video.currentTime !== time) {
      session.timer = window.setTimeout(() => {
        session.timer = undefined
        flush()
      }, PREVIEW_INTERVAL_MS)
      video.currentTime = time
    }
  }

  const preview = (timeMs: number): void => {
    if (!active.current) return
    active.current.pendingMs = timeMs
    flush()
  }

  return { active, start, finish, preview, flush }
}
