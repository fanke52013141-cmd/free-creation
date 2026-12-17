import type { FlowAgentCollaborationView } from '@shared/agent-flow/desktop-tasks'

import { scopedInputView } from './scoped-input-view'

export function ScopedInputProjection({
  view,
  scopedDeclared
}: {
  view: FlowAgentCollaborationView | null | undefined
  scopedDeclared: boolean
}): React.JSX.Element | null {
  const data = scopedInputView(view)
  if (!scopedDeclared && !data) return null
  if (!data || data.state === 'unrecorded')
    return <p role="status">本轮固定输入尚未记录。等待任务包就绪后查看，不读取实时上游正文。</p>
  if (data.state === 'unavailable')
    return <p role="alert">本轮固定输入无法核对，请重新读取任务。未显示不确定的上游内容。</p>
  return (
    <div className="ass-scoped-input" aria-label="本轮最小必要输入">
      {data.entries.length === 0 ? (
        <p>本轮明确无需模型输入。</p>
      ) : (
        data.entries.map((entry, index) => (
          <div
            className="ass-io-card"
            key={entry.ref.versionId + ':' + entry.sourcePortId + ':' + entry.path + ':' + index}
          >
            <div className="ass-io-card-head">
              <span className="ass-io-card-name">
                {entry.sourceStageKey} · {entry.sourcePortId}
              </span>
            </div>
            {entry.purpose && <p>{entry.purpose}</p>}
            {entry.value.kind === 'text' || entry.value.kind === 'markdown' ? (
              <pre className="ass-text-block">{entry.value.text}</pre>
            ) : entry.value.kind === 'json' ? (
              <pre className="ass-code-block">{JSON.stringify(entry.value.data, null, 2)}</pre>
            ) : (
              <p>
                固定
                {entry.value.kind === 'image'
                  ? '图片'
                  : entry.value.kind === 'audio'
                    ? '音频'
                    : '视频'}
                引用，未传入机器路径。
              </p>
            )}
            <details className="ass-input-details">
              <summary>{entry.path ? '选取字段' : '固定整值'} · {entry.bytes} 字节</summary>
              {entry.path && <p>字段：<code>{entry.path}</code></p>}
              <p>固定版本：<code className="ass-input-version">{entry.ref.versionId}</code></p>
            </details>
          </div>
        ))
      )}
      <p className="ass-input-meter" role="status">正文 {data.budget.visibleBytes} B · 任务包 {data.budget.usedBytes} / {data.budget.limitBytes} B</p>
    </div>
  )
}
