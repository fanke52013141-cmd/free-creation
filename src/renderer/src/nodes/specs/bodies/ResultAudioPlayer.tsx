import { useEffect, useRef, useState } from 'react'
import { stopEventPropagation } from 'tldraw'
import { mediaUrl, type NodeBodyProps } from '../../registry'
import { MediaFileActions, useClickGuard } from './shared'

/** 语音合成和音色设计的运行结果。每张卡独占播放器；参考音频不在这里。 */
export function ResultAudioPlayer({
  shape,
  openPreview,
  path,
  subtitle
}: Pick<NodeBodyProps, 'shape' | 'openPreview'> & {
  path: string
  subtitle: string
}): React.JSX.Element {
  const guard = useClickGuard()
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [playing, setPlaying] = useState(false)
  useEffect(() => {
    return () => {
      audioRef.current?.pause()
      if (audioRef.current) audioRef.current.src = ''
      audioRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!audioRef.current) return
    audioRef.current.pause()
    audioRef.current.src = ''
    audioRef.current = null
    setPlaying(false)
  }, [path])

  const pause = (): void => {
    audioRef.current?.pause()
    setPlaying(false)
  }
  const togglePlay = (): void => {
    if (playing) return pause()
    const el = audioRef.current
    if (el) {
      el.currentTime = 0
      void el.play().then(() => setPlaying(true))
      return
    }
    const created = new Audio(mediaUrl(path))
    created.currentTime = 0
    created.onended = () => setPlaying(false)
    created.onpause = () => setPlaying(false)
    audioRef.current = created
    void created.play().then(() => setPlaying(true))
  }

  return (
    <div
      className="node-audio-player"
      data-node-interactive="media-preview"
      title="双击打开大窗播放器"
      onPointerDown={guard.onPointerDown}
      onDoubleClick={(e) =>
        guard.onDoubleClick(e, () => {
          if (playing) pause()
          openPreview({
            kind: 'audio',
            url: mediaUrl(path),
            title: shape.props.title
          })
        })
      }
    >
      <div className={`audio-player-wave ${playing ? 'playing' : ''}`}>
        {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
          <span key={i} style={{ animationDelay: `${i * 0.12}s` }} />
        ))}
      </div>
      <div className="audio-player-info">
        <span className="audio-player-name">{shape.props.title}</span>
        <span className="audio-player-meta">{subtitle}</span>
      </div>
      <div className="audio-player-actions">
        <button
          className="audio-play-btn"
          onPointerDown={(e) => stopEventPropagation(e)}
          onClick={(e) => {
            e.stopPropagation()
            togglePlay()
          }}
        >
          {playing ? '暂停' : '播放'}
        </button>
        <MediaFileActions shape={shape} />
      </div>
    </div>
  )
}
