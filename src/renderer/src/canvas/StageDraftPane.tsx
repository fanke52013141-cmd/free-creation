import type { ReactNode } from 'react'
import type { DraftSnapshot } from './use-stage-workspace'

const statusLabels = {
  saved: '已保存',
  dirty: '尚未保存',
  saving: '正在保存…',
  conflict: '版本已变化 · 尚未保存',
  unsaved: '尚未保存'
}
export function StageDraftPane({
  record,
  formal,
  formalHeading = '当前正式稿',
  onEdit,
  onFlush,
  onRetry,
  onCompare,
  onFork,
  disabled
}: {
  record: DraftSnapshot
  formal: ReactNode
  formalHeading?: string
  onEdit: (value: string) => void
  onFlush: () => void
  onRetry: () => void
  onCompare: () => void
  onFork: () => void
  disabled: boolean
}): React.JSX.Element {
  return (
    <>
      <h2>{formalHeading}</h2>
      <div className="sw-formal">{formal}</div>
      <div className="sw-heading">
        <h2>我的试稿</h2>
        <span role="status" data-save-status={record.status}>
          {record.status === 'saved' && record.revision === 0
            ? '尚未写入'
            : statusLabels[record.status]}
        </span>
      </div>
      <textarea
        className="sw-draft"
        aria-label="我的试稿"
        maxLength={262144}
        disabled={record.archived || disabled}
        value={record.draft}
        onChange={(e) => onEdit(e.target.value)}
        onBlur={onFlush}
      />
      {record.problem && <p role="alert">{record.problem}</p>}
      {record.status === 'unsaved' && (
        <button type="button" onClick={onRetry}>
          重新存稿
        </button>
      )}
      {record.status === 'conflict' && (
        <div className="sw-actions">
          <button type="button" onClick={onCompare}>
            查看最新
          </button>
          <button type="button" onClick={onFork}>
            另存试稿
          </button>
        </div>
      )}
      <p>试稿不会替换正式交付，也不会自行更新下游。</p>
    </>
  )
}
