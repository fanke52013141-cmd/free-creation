import { useEffect, useState } from 'react'
import { FLOW_PI_SKILL_ERRORS, type FlowPiSkillGrantScope, type FlowPiSkillGrantView, type FlowPiSkillRequest } from '@shared/agent-flow/flow-pi-skill'

/** Saved graph declarations are editable only through the existing build/version path.
 * This panel only handles the separate authorization on this computer. */
export function FlowPiSkillAuthorization({ scope, methodKey, frozen }: {
  scope: FlowPiSkillGrantScope
  methodKey: string
  frozen: boolean
}): React.JSX.Element {
  const { projectId, coordinatorNodeId, nodeId } = scope
  const [open, setOpen] = useState(false)
  const [generation, refresh] = useState(0)
  const [view, setView] = useState<FlowPiSkillGrantView>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const supported = typeof window.api?.manageFlowPiSkillGrant === 'function'

  useEffect(() => {
    if (!open || !supported) return
    let disposed = false
    void window.api.manageFlowPiSkillGrant({ projectId, coordinatorNodeId, nodeId, action: 'inspect' })
      .then((result) => {
        if (disposed) return
        if (result.ok) setView(result.data)
        else { setView(undefined); setNotice(result.error.message) }
      })
      .catch(() => {
        if (!disposed) { setView(undefined); setNotice('技能授权状态未确认，请重试。') }
      })
    return () => { disposed = true }
  }, [coordinatorNodeId, generation, methodKey, nodeId, open, projectId, supported])
  const change = async (action: FlowPiSkillRequest['action']): Promise<void> => {
    if (!supported || busy || (action === 'authorize' && frozen)) return
    setBusy(true)
    setNotice('')
    try {
      const reply = await window.api.manageFlowPiSkillGrant({ projectId, coordinatorNodeId, nodeId, action })
      if (!reply.ok) {
        setNotice(reply.error.message)
        return
      }
      setView(reply.data)
      setNotice(action === 'authorize' ? '已批准，仅用于这个项目与环节的所列版本。' : '已撤销。不会改变独立节点的 Pi 权限。')
    } catch {
      setView(undefined)
      setNotice('授权状态未确认，请重新读取。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <details className="agent-flow-targets" data-flow-pi-grant onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>本流程固定 Pi 内容授权</summary>
      {open && (
        <>
          <p className="contract-settings-hint">只用于这个专业环节：核心正文加列出的文本资料。不安装技能，不继承独立节点授权，不提供工具。要换版本或范围，请先保存新流程定义，然后重新批准。</p>
          <p role="status" data-flow-pi-grant-state={view?.state ?? 'loading'}>
            {!supported ? '当前宿主无法批准固定 Pi 内容。'
              : view?.state === 'authorized' ? '已批准'
              : view?.state === 'authorization-required' ? '未批准，流程无法使用这些内容'
              : view?.state === 'unavailable' ? '所选技能不可用，请检查安装、启用和版本'
              : view?.state === 'not-declared' ? '已保存的流程没有声明固定 Pi 内容'
              : '正在核对授权'}
          </p>
          {view?.recipient && <p>接收方：{view.recipient.origin} · {view.recipient.connectionId} · {view.recipient.modelId}</p>}
          {view?.errorCode && <p role="status">{FLOW_PI_SKILL_ERRORS[view.errorCode]}</p>}
          {!!view?.method?.bindings.length && (
            <ul>
              {view.method.bindings.map(({ pin, resources }) => (
                <li key={pin.id}>
                  <strong>Pi · {pin.id}@{pin.version}</strong>
                  <p><code>{pin.contentHash}</code></p>
                  <p>{resources?.length ? '核心正文 + ' + resources.join('、') : '仅核心正文'}</p>
                </li>
              ))}
            </ul>
          )}
          {view?.state === 'authorization-required' && (
            <button type="button" disabled={busy || frozen} onClick={() => void change('authorize')}>批准使用固定内容</button>
          )}
          {(view?.state === 'authorized' || view?.state === 'unavailable') && (
            <button type="button" disabled={busy} onClick={() => void change('revoke')}>撤销本环节授权</button>
          )}
          {frozen && view?.state === 'authorization-required' && <p>请先完成或停止当前流程，再批准使用。</p>}
          <button type="button" disabled={busy || !supported} onClick={() => refresh((n) => n + 1)}>重新核对授权</button>
          {notice && <p role="status">{notice}</p>}
        </>
      )}
    </details>
  )
}
