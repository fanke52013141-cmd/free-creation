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
    <div aria-label="本轮最小必要输入">
      <p role="status">
        已授权正文 {data.budget.visibleBytes} 字节 · 任务包占用 {data.budget.usedBytes} /{' '}
        {data.budget.limitBytes} 字节
      </p>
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
            <p>
              {entry.path ? '字段：' + entry.path : '已授权整值'} · {entry.bytes} 字节
              {entry.required ? ' · 必需' : ''}
            </p>
            <p>
              固定版本 <code className="ass-input-version">{entry.ref.versionId}</code>
            </p>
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
          </div>
        ))
      )}
    </div>
  )
}
