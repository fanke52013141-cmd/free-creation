import { Icon } from '../components/Icon'
import { StarDustField } from './StarDustField'
import './generation-loading-field.css'

interface GenerationLoadingOverlayProps {
  title: string
  description?: string
  progress?: number
  remainingMs?: number
  waiting?: boolean
  waitingLabel?: string
  compact?: boolean
}

function formatRemainingTime(milliseconds: number): string {
  if (milliseconds >= 60_000) {
    const totalSeconds = Math.ceil(milliseconds / 1000)
    const minutes = Math.floor(totalSeconds / 60)
    const seconds = totalSeconds % 60
    return seconds ? `${minutes}分${seconds}秒` : `${minutes}分钟`
  }
  return `${Math.max(0, milliseconds / 1000).toFixed(1)}s`
}

export function GenerationLoadingOverlay({
  title,
  description,
  progress,
  remainingMs,
  waiting = false,
  waitingLabel = '等待执行',
  compact = false
}: GenerationLoadingOverlayProps): React.JSX.Element {
  const normalizedProgress = progress === undefined ? undefined : Math.max(0, Math.min(99, Math.floor(progress)))
  const estimateLabel = waiting
    ? '等待开始'
    : remainingMs !== undefined && remainingMs <= 0
      ? '已超出预估'
      : remainingMs === undefined ? '' : formatRemainingTime(remainingMs)

  return (
    <div className={compact ? "generation-loading-card generation-loading-card--compact" : "generation-loading-card"} role="status" aria-live="polite">
      <StarDustField compact={compact} progress={normalizedProgress} />
      <div className="generation-loading-copy">
        <strong>
          {waiting ? waitingLabel : title}
          <span className="generation-loading-dots" aria-hidden="true">
            <span>.</span>
            <span>.</span>
            <span>.</span>
          </span>
        </strong>
        {description && <small>{description}</small>}
        {normalizedProgress !== undefined && <div
          className="generation-loading-progress"
          role="progressbar"
          aria-label={`${title}预计进度`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={normalizedProgress}
        >
          <span className="generation-loading-track">
            <span style={{ width: `${normalizedProgress}%` }}>
              <i />
            </span>
          </span>
          <div className="generation-loading-meta">
            <span>预计进度 <b>{normalizedProgress}%</b></span>
            {remainingMs !== undefined && <span className="generation-loading-eta">
              <Icon name="reset" size={13} />
              {!waiting && remainingMs > 0 && <span>预估剩余</span>}
              <b>{estimateLabel}</b>
            </span>}
          </div>
        </div>}
      </div>
    </div>
  )
}
