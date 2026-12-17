import type { ReactNode } from 'react'
import type { AgentFlowAssetRef } from '@shared/agent-flow/node-contracts'
import type { AgentDeliveryView, AgentStageStatusView } from './agent-workbench-view'

export function StageStatus({
  status,
  className
}: {
  status: AgentStageStatusView
  className?: string
}): React.JSX.Element {
  return (
    <p className={className} data-agent-phase={status.phase} role="status">
      <strong>{status.label}</strong>
      {status.detail && <span> · {status.detail}</span>}
    </p>
  )
}

export function StageSection({
  kind,
  title,
  className,
  children
}: {
  kind: 'inputs' | 'candidate' | 'delivery'
  title: string
  className?: string
  children: ReactNode
}): React.JSX.Element {
  return (
    <section className={className} data-agent-section={kind} aria-label={title}>
      {children}
    </section>
  )
}

export function DeliveryVersions({
  delivery,
  preview
}: {
  delivery: AgentDeliveryView
  preview?: (ref: AgentFlowAssetRef) => ReactNode
}): React.JSX.Element {
  return (
    <div className="agent-delivery-versions" data-agent-delivery-state={delivery.state}>
      <p role={delivery.state === 'unavailable' ? 'alert' : 'status'}>{delivery.message}</p>
      {delivery.refs.map((ref) => (
        <div
          key={[ref.assetId, ref.versionId, ref.sourceNodeId, ref.sourcePortId].join('/')}
          className="agent-delivery-version"
        >
          <p>
            {delivery.state === 'confirmed' ? '交付版本' : '已采用版本'} · {ref.sourcePortId}
          </p>
          <code data-agent-delivery-version={ref.versionId}>{ref.versionId}</code>
          {delivery.state === 'confirmed' && preview?.(ref)}
          {delivery.state === 'pending' && preview && <details className="ass-adopted-preview">
            <summary>核对已采用内容（待继续）</summary>
            {preview(ref)}
          </details>}
        </div>
      ))}
    </div>
  )
}
