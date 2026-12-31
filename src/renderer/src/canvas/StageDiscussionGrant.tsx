import { useState } from 'react'
import type { DiscussionScope } from './stage-workspace-client'
export type GrantChoice = NonNullable<DiscussionScope['grant']>
export function StageDiscussionGrant({
  scope,
  problem,
  disabled,
  onGrant,
  onRevoke
}: {
  scope?: DiscussionScope
  problem?: string
  disabled: boolean
  onGrant: (v: GrantChoice) => void
  onRevoke: () => void
}): React.JSX.Element {
  const initial = scope?.grant
  const required = scope?.materialFields.filter((f) => f.required).map((f) => f.index) ?? []
  const [indexes, setIndexes] = useState<number[]>(initial?.materialIndexes ?? required)
  const [history, setHistory] = useState(initial?.allowHistory ?? false)
  const [draft, setDraft] = useState(initial?.allowDraft ?? false)
  if (!scope)
    return <p role="status">{problem || '正在核对模型与本分支的发送许可。'} 仅笔记仍可保存。</p>
  return (
    <details className="sw-grant" open={!scope.grant}>
      <summary>模型发送许可 · {scope.grant ? '已授权' : '未授权'}</summary>
      <p>
        {scope.modelLabel} · {scope.recipientHost} · 用途：本分支讨论。实际发送可能产生文本费用。
      </p>
      {scope.materialFields.map((f) => (
        <label key={f.index}>
          <input
            type="checkbox"
            disabled={disabled || f.required}
            checked={f.required || indexes.includes(f.index)}
            onChange={(e) =>
              setIndexes((arr) =>
                e.target.checked ? [...arr, f.index] : arr.filter((x) => x !== f.index)
              )
            }
          />
          {f.label}
          {f.required ? '（必需）' : ''}
        </label>
      ))}
      <label>
        <input
          type="checkbox"
          disabled={disabled}
          checked={history}
          onChange={(e) => setHistory(e.target.checked)}
        />
        允许选择本分支已完成问答
      </label>
      <label>
        <input
          type="checkbox"
          disabled={disabled}
          checked={draft}
          onChange={(e) => setDraft(e.target.checked)}
        />
        允许主动附带试稿
      </label>
      <div className="sw-actions">
        <button
          type="button"
          disabled={disabled}
          onClick={() =>
            onGrant({
              materialIndexes: [...new Set([...required, ...indexes])],
              allowHistory: history,
              allowDraft: draft
            })
          }
        >
          {scope.grant ? '重新申请授权' : '申请本分支发送许可'}
        </button>
        {scope.grant && (
          <button type="button" disabled={disabled} onClick={onRevoke}>
            撤销发送许可
          </button>
        )}
      </div>
    </details>
  )
}
