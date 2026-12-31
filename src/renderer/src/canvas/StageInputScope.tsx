import type { ReactNode } from 'react'
import type { ContextPreview, WorkspaceSelection } from './stage-workspace-client'
export function StageInputScope({
  fixed,
  preview,
  selection,
  change,
  disabled,
  canAttachDraft,
  scope,
  record
}: {
  fixed: ReactNode
  preview?: ContextPreview
  selection: WorkspaceSelection
  change: (s: WorkspaceSelection) => void
  scope?: import('./stage-workspace-client').DiscussionScope
  record: import('./use-stage-workspace').DraftSnapshot
  canAttachDraft: boolean
  disabled: boolean
}): React.JSX.Element {
  return (
    <>
      <h2>固定输入</h2>
      {fixed}
      <h2>本次使用</h2>
      <label>
        <input
          type="checkbox"
          disabled={disabled || !canAttachDraft}
          checked={Boolean(selection.includeCurrentDraft)}
          onChange={(e) =>
            change({ ...selection, includeCurrentDraft: e.target.checked ? true : undefined })
          }
        />
        附带我的试稿
      </label>
      {scope?.grant &&
        scope.materialFields
          .filter((f) => !f.required && scope.grant?.materialIndexes.includes(f.index))
          .map((f) => (
            <label key={f.index}>
              <input
                type="checkbox"
                disabled={disabled}
                checked={(selection.materialIndexes ?? []).includes(f.index)}
                onChange={(e) =>
                  change({
                    ...selection,
                    materialIndexes: e.target.checked
                      ? [...(selection.materialIndexes ?? []), f.index]
                      : (selection.materialIndexes ?? []).filter((i) => i !== f.index)
                  })
                }
              />
              {f.label}
            </label>
          ))}
      {scope?.grant?.allowHistory &&
        record.turns.some(
          (t) => t.role === 'assistant' && t.originBranchId === record.branchId
        ) && (
          <details>
            <summary>选择本分支回答（最多 4 轮）</summary>
            {record.turns
              .filter(
                (t) =>
                  t.role === 'assistant' &&
                  t.status === 'complete' &&
                  t.originBranchId === record.branchId &&
                  t.requestId
              )
              .map((t) => {
                const id = t.requestId!,
                  chosen = (selection.pairIds ?? []).includes(id)
                return (
                  <label key={t.seq}>
                    <input
                      type="checkbox"
                      disabled={disabled || (!chosen && (selection.pairIds?.length ?? 0) >= 4)}
                      checked={chosen}
                      onChange={(e) =>
                        change({
                          ...selection,
                          pairIds: e.target.checked
                            ? [...(selection.pairIds ?? []), id]
                            : (selection.pairIds ?? []).filter((i) => i !== id),
                          excludePairIds: e.target.checked
                            ? selection.excludePairIds?.filter((i) => i !== id)
                            : selection.excludePairIds
                        })
                      }
                    />
                    回答 #{t.seq}：{t.text.slice(0, 48)}
                  </label>
                )
              })}
          </details>
        )}
      {preview ? (
        <div role="status">
          <p>
            {preview.modelLabel} · {preview.materialIndexes.length} 项已授权材料 · 最近{' '}
            {preview.pairIds.length} 轮 · {preview.draftIncluded ? '附带试稿' : '未附试稿'}
          </p>
          <p>
            {preview.requestBytes} / {preview.requestBudgetBytes} 字节
          </p>
          {preview.pairIds.map((id, i) => (
            <button
              key={id}
              type="button"
              disabled={disabled}
              onClick={() =>
                change({
                  ...selection,
                  pairIds: selection.pairIds?.filter((x) => x !== id),
                  excludePairIds: [...(selection.excludePairIds ?? []), id]
                })
              }
            >
              移除第 {i + 1} 轮
            </button>
          ))}
          {preview.omittedPairIds.length > 0 && (
            <p>因预算或范围排除了 {preview.omittedPairIds.length} 轮。</p>
          )}
        </div>
      ) : (
        <p>输入问题后查看实际发送范围。仅笔记不发给模型。</p>
      )}
      {Boolean(selection.excludePairIds?.length) && (
        <button
          type="button"
          disabled={disabled}
          onClick={() => change({ ...selection, excludePairIds: undefined })}
        >
          恢复排除的对话
        </button>
      )}
    </>
  )
}
