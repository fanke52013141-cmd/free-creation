import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { RefreshStaleBinding } from '@shared/agent-flow/selective-refresh-transport'
import type { AgentFlowAssetRef } from '@shared/agent-flow/node-contracts'
import { parseStoredNodeValue, type NodeValue } from '@shared/engine/values'
import { sameFlowAssetRef } from './use-agent-collaboration'
type Entry = { state: 'loading' | 'error' } | { state: 'ready'; value: NodeValue }
const key = (ref: AgentFlowAssetRef): string =>
  JSON.stringify([ref.assetId, ref.versionId, ref.sourceNodeId, ref.sourcePortId])
/** Strict host history metadata only; read an exact old ref on an explicit click, never export as current. */
export function StageRefreshHistorical({
  projectId,
  binding,
  names,
  renderValue
}: {
  projectId: string
  binding?: RefreshStaleBinding
  names: Record<string, string>
  renderValue: (v: NodeValue) => ReactNode
}): React.JSX.Element {
  const live = useRef(false),
    [entries, setEntries] = useState<Record<string, Entry>>({})
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  const read = async (ref: AgentFlowAssetRef): Promise<void> => {
    if (!binding?.oldOutputRefs.some((r) => sameFlowAssetRef(r, ref))) return
    const id = key(ref)
    setEntries((s) => ({ ...s, [id]: { state: 'loading' } }))
    try {
      const result = await window.api.readFlowAsset({ projectId, versionId: ref.versionId })
      if (!result.ok || !sameFlowAssetRef(ref, result.data.ref))
        throw Error('HISTORICAL_RESULT_UNVERIFIED')
      const value = parseStoredNodeValue(JSON.stringify(result.data.value))
      if (!value) throw Error('HISTORICAL_RESULT_UNVERIFIED')
      if (live.current) setEntries((s) => ({ ...s, [id]: { state: 'ready', value } }))
    } catch {
      if (live.current) setEntries((s) => ({ ...s, [id]: { state: 'error' } }))
    }
  }
  return (
    <div className="agent-delivery-versions" data-agent-delivery-state="historical">
      <p role="status">
        <strong>旧交付 · 待更新</strong>。仅供历史回看，不能作为当前有效成果或最终导出。
      </p>
      {binding?.inputs.map((input) => {
        // Main proves the logical stage and its fixed physical source separately.
        const source = names[input.sourceStageNodeId] || input.sourceStageKey
        return (
          <div className="agent-delivery-version" key={JSON.stringify(input)}>
            <p>
              <span>
                基于{source} V{input.previousOrdinal}
              </span>{' '}
              <code>{input.previousVersionId}</code>
            </p>
            <p>
              {'currentVersionId' in input && 'currentOrdinal' in input ? (
                <>
                  <span>
                    当前{source} V{input.currentOrdinal}
                  </span>{' '}
                  <code>{input.currentVersionId}</code>
                </>
              ) : (
                <span>当前{source}版本尚未核实</span>
              )}
            </p>
          </div>
        )
      })}
      {binding?.oldOutputRefs.map((ref) => {
        const item = entries[key(ref)]
        return (
          <div className="agent-delivery-version" key={key(ref)}>
            <p>历史版本 · {ref.sourcePortId}</p>
            <code data-agent-historical-version={ref.versionId}>{ref.versionId}</code>
            {item?.state === 'ready' ? (
              renderValue(item.value)
            ) : (
              <button
                className="ass-chip-btn"
                type="button"
                disabled={item?.state === 'loading'}
                onClick={() => void read(ref)}
              >
                {item?.state === 'loading' ? '读取中…' : '查看旧版本'}
              </button>
            )}
            {item?.state === 'error' && <p role="alert">旧版本正文暂不可核实，不展示其他稿件。</p>}
          </div>
        )
      })}
      {!binding?.oldOutputRefs.length && <p>当前未取得可核实的历史版本引用，旧交付保留。</p>}
    </div>
  )
}
