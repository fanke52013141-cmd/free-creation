import { useRef } from 'react'
import type { CanvasRestorePreview } from '@shared/history-restore'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'
import './history-restore-preview.css'

export interface HistoryRestoreDialogState {
  label: string
  timestamp?: number
  fromAgent: boolean
  phase: 'checking' | 'ready' | 'blocked' | 'unchanged' | 'applying' | 'notice'
  preview?: CanvasRestorePreview
  message?: string
  refresh?: boolean
}

const categories = [
  ['nodes', '节点'],
  ['edges', '连线'],
  ['groups', '分组'],
  ['backdrops', '背景板']
] as const

const directions = [
  ['removed', '将移除'],
  ['added', '将恢复'],
  ['modified', '将修改']
] as const

function Changes({ preview }: { preview: CanvasRestorePreview }): React.JSX.Element {
  return (
    <div className="history-restore-changes" aria-label="具体变更">
      {directions.map(([key, title]) => {
        const count = categories.reduce((sum, [kind]) => sum + preview.changes[kind][key].count, 0)
        return count > 0 ? (
          <details key={key} open={key === 'removed'} className="history-restore-detail">
            <summary>
              <span>{title}</span>
              <span className="history-restore-count">{count} 项</span>
            </summary>
            {categories.map(([kind, label]) => {
              const items = preview.changes[kind][key]
              return items.count > 0 ? (
                <div key={kind} className="history-restore-change-category">
                  <h3>{label} · {items.count}</h3>
                  <ul>
                    {items.examples.map((item) => <li key={item.id}>{item.label}</li>)}
                  </ul>
                  {items.count > items.examples.length && (
                    <p className="history-restore-caption">另有 {items.count - items.examples.length} 项未展开。</p>
                  )}
                </div>
              ) : null
            })}
          </details>
        ) : null
      })}
    </div>
  )
}

const fullTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
})

export function HistoryRestorePreview({
  state,
  onCancel,
  onConfirm,
  onRefresh
}: {
  state: HistoryRestoreDialogState
  onCancel: () => void
  onConfirm: () => void
  onRefresh: () => void
}): React.JSX.Element {
  const cancelRef = useRef<HTMLButtonElement>(null)
  const { phase, preview } = state
  const applying = phase === 'applying'
  const ready = phase === 'ready' && preview && !preview.noChange && !preview.media.missing.length
  const date = state.timestamp !== undefined ? new Date(state.timestamp) : undefined
  const validDate = date && Number.isFinite(date.valueOf()) ? date : undefined
  return (
    <ModalShell
      size="m"
      layer="confirm"
      title="预览画布恢复"
      icon={phase === 'blocked' ? 'warning' : 'info'}
      onClose={onCancel}
      closeDisabled={applying}
      closeOnEscape={!applying}
      closeOnOverlay={false}
      initialFocusRef={cancelRef}
      className="history-restore-modal"
      footer={
        <>
          <button
            ref={cancelRef}
            type="button"
            className={modalBtn('secondary')}
            data-testid="history-restore-cancel"
            disabled={applying}
            onClick={onCancel}
          >
            {phase === 'unchanged' || phase === 'notice' ? '关闭' : '取消'}
          </button>
          {state.refresh && (
            <button
              type="button"
              className={modalBtn('primary')}
              data-testid="history-restore-refresh"
              onClick={onRefresh}
            >
              重新预览
            </button>
          )}
          {(ready || applying) && (
            <button
              type="button"
              className={modalBtn('danger')}
              data-testid="history-restore-confirm"
              disabled={applying}
              onClick={onConfirm}
            >
              {applying ? '正在恢复…' : '恢复到此版本'}
            </button>
          )}
        </>
      }
    >
      <div className="history-restore-preview" data-testid="history-restore-preview">
        <div className="history-restore-target">
          <span className="history-restore-caption">目标版本</span>
          <strong>{state.label}</strong>
          {validDate && <time dateTime={validDate.toISOString()}>{fullTime.format(validDate)}</time>}
          {state.fromAgent && <span className="history-restore-source">外部 Agent 请求</span>}
        </div>
        {phase === 'checking' && <p role="status">正在比较当前画布与此版本…</p>}
        {applying && <p role="status">正在保存恢复前版本，再更新当前画布。</p>}
        {state.message && <p className="history-restore-message" role={phase === 'blocked' || phase === 'notice' ? 'alert' : 'status'}>{state.message}</p>}
        {preview && (
          <>
            <p className="history-restore-meter">节点 {preview.currentNodes} → {preview.targetNodes}</p>
            {!!preview.media.missing.length && (
              <details open className="history-restore-detail history-restore-media">
                <summary>缺少 {preview.media.missing.length} 项素材</summary>
                <ul>
                  {preview.media.missing.map((id) => <li key={id}>{id}</li>)}
                </ul>
              </details>
            )}
            {!preview.noChange && <Changes preview={preview} />}
            {(ready || applying) && (
              <p className="history-restore-caption">只替换当前画布内容，不删除素材文件，也不重新运行节点。</p>
            )}
          </>
        )}
      </div>
    </ModalShell>
  )
}
