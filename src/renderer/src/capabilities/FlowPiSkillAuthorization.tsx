import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  FLOW_PI_SKILL_ERRORS,
  type FlowPiSkillGrantScope,
  type FlowPiSkillGrantView,
  type FlowPiSkillRequest
} from '@shared/agent-flow/flow-pi-skill'
import './flow-pi-skill-authorization.css'

type GrantRead = { key: string; state: 'loading' } | { key: string; state: 'error'; detail: string } |
  { key: string; state: 'ready'; view: FlowPiSkillGrantView }

const grantLabel: Record<FlowPiSkillGrantView['state'], string> = {
  authorized: '已批准',
  'authorization-required': '未批准，流程无法使用这些内容',
  unavailable: '当前无法批准这些固定内容',
  'not-declared': '已保存的流程没有声明固定 Pi 内容'
}

/** This panel changes only the local grant, never the saved workflow definition. */
export function FlowPiSkillAuthorization({ scope, methodKey, frozen }: {
  scope: FlowPiSkillGrantScope
  methodKey: string
  frozen: boolean
}): React.JSX.Element {
  const { projectId, coordinatorNodeId, nodeId } = scope
  const scopeKey = JSON.stringify([projectId, coordinatorNodeId, nodeId, methodKey])
  const [open, setOpen] = useState(false)
  const [read, setRead] = useState<GrantRead>()
  const [mutating, setMutating] = useState<string>()
  const [notice, setNotice] = useState<{ key: string; text: string; warning: boolean }>()
  const owner = useRef<{ key: string; sequence: number; busy: boolean } | null>(null)
  const supported = typeof window.api?.manageFlowPiSkillGrant === 'function'
  const active = read?.key === scopeKey ? read : undefined
  const view = active?.state === 'ready' ? active.view : undefined
  const actionNotice = notice?.key === scopeKey ? notice : undefined
  const loading = !active || active.state === 'loading'
  const busy = mutating === scopeKey

  useLayoutEffect(() => {
    owner.current = { key: scopeKey, sequence: 0, busy: false }
    return () => { owner.current = null }
  }, [scopeKey, open])

  const inspect = useCallback(async (): Promise<void> => {
    const current = owner.current
    if (!open || !supported || !current || current.key !== scopeKey || current.busy) return
    const sequence = ++current.sequence
    const valid = (): boolean => owner.current === current && current.sequence === sequence
    setNotice(undefined)
    setRead({ key: scopeKey, state: 'loading' })
    try {
      const result = await window.api.manageFlowPiSkillGrant({ projectId, coordinatorNodeId, nodeId, action: 'inspect' })
      if (!valid()) return
      setRead(result.ok
        ? { key: scopeKey, state: 'ready', view: result.data }
        : { key: scopeKey, state: 'error', detail: result.error.message })
    } catch {
      if (valid()) setRead({ key: scopeKey, state: 'error', detail: '固定内容授权暂不可读取。' })
    }
  }, [scopeKey, open, supported, projectId, coordinatorNodeId, nodeId])
  useEffect(() => {
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) void inspect()
    })
    return () => { cancelled = true }
  }, [inspect])

  const change = async (action: Exclude<FlowPiSkillRequest['action'], 'inspect'>): Promise<void> => {
    const current = owner.current
    if (!open || !supported || !current || current.key !== scopeKey || current.busy || loading || !view ||
        (action === 'authorize' && (frozen || !view.recipient || view.state !== 'authorization-required'))) return
    const sequence = ++current.sequence
    const valid = (): boolean => owner.current === current && current.sequence === sequence
    current.busy = true
    setMutating(scopeKey)
    setNotice(undefined)
    try {
      const reply = await window.api.manageFlowPiSkillGrant({ projectId, coordinatorNodeId, nodeId, action })
      if (!valid()) return
      if (!reply.ok) {
        setNotice({ key: scopeKey, text: reply.error.message, warning: true })
        return
      }
      setRead({ key: scopeKey, state: 'ready', view: reply.data })
      setNotice({ key: scopeKey, warning: false, text: action === 'authorize'
        ? '已批准，仅适用于本项目、本环节及这里列出的版本。'
        : '已撤销。本机独立节点的授权不受影响；如需再次批准请先重新核对。' })
    } catch {
      if (valid()) setRead({ key: scopeKey, state: 'error', detail: '本次授权操作结果未确认，请重新核对。' })
    } finally {
      if (valid()) { current.busy = false; setMutating(undefined) }
    }
  }

  return (
    <details className="agent-flow-targets flow-pi-grant" data-flow-pi-grant onToggle={(event) => {
      setOpen(event.currentTarget.open); setRead(undefined); setNotice(undefined); setMutating(undefined)
    }}>
      <summary>本流程固定 Pi 内容授权</summary>
      {open && <>
        <p className="contract-settings-hint">只用于这个专业环节：核心正文加列出的文本资料。不安装技能，不继承独立节点授权，也不授予工具。更换版本或范围，须先保存新流程定义再重新批准。</p>
        <p role={active?.state === 'error' ? 'alert' : 'status'} data-flow-pi-grant-state={!supported ? 'unavailable' : view?.state ?? (loading ? 'loading' : 'error')}>
          {!supported ? '当前宿主无法批准固定 Pi 内容。' : active?.state === 'error' ? '未能核对授权。'
            : view ? grantLabel[view.state] : '正在核对授权…'}
        </p>
        {active?.state === 'error' && <p className="flow-pi-error">{active.detail}</p>}
        {view?.errorCode && <p className="flow-pi-error" role="status">{FLOW_PI_SKILL_ERRORS[view.errorCode]}</p>}
        {view?.recipient && <p>接收方：{view.recipient.origin} · {view.recipient.connectionId} · {view.recipient.modelId}</p>}
        {!!view?.method?.bindings.length && (
          <ul>{view.method.bindings.map(({ pin, resources }) => <li key={pin.id}>
            <strong>Pi · {pin.id}@{pin.version}</strong>
            <p><code>{pin.contentHash}</code></p>
            <p>{resources?.length ? '核心正文 + ' + resources.join('、') : '仅核心正文'}</p>
          </li>)}</ul>
        )}
        {view?.state === 'authorization-required' && !view.recipient && <p>先核对接收方，再批准使用。</p>}
        {frozen && view?.state === 'authorization-required' && <p>请先完成或停止当前流程，再批准使用。</p>}
        <div className="flow-pi-grant-actions">
          {view?.state === 'authorization-required' && <button type="button" disabled={busy || frozen || !view.recipient} onClick={() => void change('authorize')}>批准使用固定内容</button>}
          {(view?.state === 'authorized' || view?.state === 'unavailable' || view?.errorCode === 'FLOW_PI_SKILL_RECIPIENT_CHANGED') &&
            <button type="button" disabled={busy} onClick={() => void change('revoke')}>撤销本环节授权</button>}
          <button type="button" disabled={busy || !supported || loading} onClick={() => void inspect()}>重新核对授权</button>
        </div>
        {actionNotice && <p className={actionNotice.warning ? 'flow-pi-error' : undefined} role={actionNotice.warning ? 'alert' : 'status'}>{actionNotice.text}</p>}
      </>}
    </details>
  )
}
