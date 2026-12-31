import { ReviewDecisionSchema, type HumanTaskValue } from '@shared/agent-flow/node-contracts'
import { parseStoredNodeValue } from '@shared/engine/values'
import { archivedHumanDraft, type ArchivedDeliverySnapshot } from './flow-rework-reset'
import { humanDeliveryText } from './human-delivery'

function archivedText(entry: ArchivedDeliverySnapshot, nodeType: string): string {
  if (nodeType === 'ai-review' && entry.nodeResult) {
    try {
      const review = ReviewDecisionSchema.parse(JSON.parse(entry.nodeResult))
      return ['当时的审核：' + (review.passed ? '通过' : '退回') + ' · 第 ' + (review.reviewRevision + 1) + ' 轮', review.feedback].join('\n')
    } catch { /* Older archives may carry only a generic output. */ }
  }
  const draft = archivedHumanDraft(entry)
  if (draft) return draft.kind === 'text' || draft.kind === 'json' ? humanDeliveryText(draft) : '已归档人工媒体'
  const result = parseStoredNodeValue(entry.nodeResult ?? '')
  if (result?.kind === 'text' || result?.kind === 'markdown') return result.text
  if (result?.kind === 'json' || result?.kind === 'camera') return JSON.stringify(result.data, null, 2)
  return result || entry.mediaPath ? '已归档媒体' : entry.text || '没有可预览的正文。'
}

export function AgentStageHistory({ items, nodeType, draftType, onUse, onForkText }: {
  items: ArchivedDeliverySnapshot[]
  nodeType: string
  draftType?: HumanTaskValue['kind']
  onForkText?: (text:string) => void
  onUse: (value: HumanTaskValue) => void
}): React.JSX.Element {
  return (
    <section className="ass-history-bar" aria-label="历史归档">
      <p className="ass-history-label">历史归档 · 仅供核对，不是本轮交付或审核</p>
      <div className="ass-history-list" tabIndex={0} aria-label="已归档版本">
        {items.map((item, index) => {
          const historical = draftType ? archivedHumanDraft(item) : undefined
          return (
            <details className="ass-history-item" key={item.archiveId}>
              <summary>{'归档 #' + (items.length - index) + ' · ' + new Date(item.archivedAt).toLocaleString('zh-CN', { hour12: false })}</summary>
              <pre>{archivedText(item, nodeType)}</pre>
              {onForkText && (()=>{const draft=archivedHumanDraft(item);const value=parseStoredNodeValue(item.nodeResult??'')
                const text=draft&&(draft.kind==='text'||draft.kind==='json')?humanDeliveryText(draft):
                  value&&(value.kind==='text'||value.kind==='markdown')?value.text:value?.kind==='json'?JSON.stringify(value.data,null,2):item.text
                return text?<button type="button" className="ass-chip-btn" onClick={()=>onForkText(text)}>从此处试写</button>:null})()}
              {historical && historical.kind === draftType && (historical.kind === 'text' || historical.kind === 'json') && (
                <button type="button" className="ass-chip-btn" onClick={() => onUse(historical)}>用作草稿</button>
              )}
            </details>
          )
        })}
      </div>
    </section>
  )
}
