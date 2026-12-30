import { useRef } from 'react'
import { shouldSubmitComposer, type DraftSnapshot } from './use-stage-workspace'
export function StageConversation({
  record,
  onEdit,
  onFlush,
  onAction,
  onNote,
  onMode,
  onTake,
  onFork,
  reviewed,
  sending,
  locked,
  canDiscuss
}: {
  record: DraftSnapshot
  onEdit: (v: string) => void
  onFlush: () => void
  onAction: () => void
  onNote: () => void
  onMode: (v: 'selection' | 'continuous') => void
  onTake: (s: string) => void
  onFork: (seq: number) => void
  reviewed: boolean
  sending: boolean
  locked: boolean
  canDiscuss: boolean
}): React.JSX.Element {
  const composing = useRef(false)
  return (
    <>
      <div className="sw-heading">
        <h2>分支对话</h2>
        <select
          aria-label="讨论模式"
          disabled={locked || sending}
          value={record.mode}
          onChange={(e) => onMode(e.target.value === 'continuous' ? 'continuous' : 'selection')}
        >
          <option value="selection">仅本次选择</option>
          <option value="continuous">本分支连续</option>
        </select>
      </div>
      <div
        className="sw-turns"
        tabIndex={0}
        data-sw-scroll="thread"
        role="region"
        aria-label="本分支记录"
      >
        {!record.turns.length && <p>这个方向还没有记录。</p>}
        {record.turns.map((t) => (
          <article key={t.seq}>
            <small>
              {t.role === 'note' ? '仅笔记' : t.role === 'assistant' ? 'AI' : '我'}
              {t.status !== 'complete' ? ' · 尚未完成' : ''}
            </small>
            <p className="sw-turn-text" id={'sw-turn-' + t.seq}>
              {t.text}
            </p>
            {t.role === 'assistant' && t.status === 'complete' && (
              <div className="sw-actions">
                <button
                  type="button"
                  disabled={locked}
                  onClick={() => {
                    const sel = window.getSelection()
                    const body = document.getElementById('sw-turn-' + t.seq)
                    const picked =
                      sel && body?.contains(sel.anchorNode) && body?.contains(sel.focusNode)
                        ? sel.toString().trim()
                        : ''
                    onTake(picked || t.text)
                  }}
                >
                  选段或整条带入试稿
                </button>
                <button type="button" disabled={locked} onClick={() => onFork(t.seq)}>
                  从此处试写
                </button>
              </div>
            )}
          </article>
        ))}
      </div>
      <textarea
        aria-label="本分支未发消息"
        data-sw-focus="input"
        className="sw-composer"
        value={record.input}
        maxLength={16384}
        disabled={locked || sending}
        onChange={(e) => onEdit(e.target.value)}
        onBlur={onFlush}
        onCompositionStart={() => {
          composing.current = true
        }}
        onCompositionEnd={() => {
          composing.current = false
        }}
        onKeyDown={(e) => {
          if (
            shouldSubmitComposer(
              e.key,
              e.shiftKey,
              composing.current || e.nativeEvent.isComposing,
              e.nativeEvent.keyCode
            )
          ) {
            e.preventDefault()
            if (record.input.trim() && !locked && !sending && canDiscuss && !e.repeat) onAction()
          }
        }}
      />
      <div className="sw-actions">
        <button type="button" disabled={locked || sending || !record.input.trim()} onClick={onNote}>
          仅笔记
        </button>
        <button
          type="button"
          className="sw-primary"
          disabled={locked || sending || !record.input.trim() || !canDiscuss}
          onClick={onAction}
        >
          {sending ? '等待回复…' : reviewed ? '继续聊' : '查看发送范围'}
        </button>
      </div>
    </>
  )
}
