import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { FlowAgentCollaborationView } from '@shared/agent-flow/desktop-tasks'
import type { AgentFlowAssetRef } from '@shared/agent-flow/node-contracts'

type CollaborationLoad =
  | { state: 'loading' | 'empty' }
  | { state: 'error'; message: string }
  | { state: 'ready'; view: FlowAgentCollaborationView }

const loading: CollaborationLoad = { state: 'loading' }
interface CollaborationQuery {
  load: CollaborationLoad
  reload: () => Promise<void>
  replaceView: (view: FlowAgentCollaborationView) => void
}
interface CollaborationOwner {
  scope: string
  sequence: number
}

export function sameFlowAssetRef(a: AgentFlowAssetRef, b: AgentFlowAssetRef): boolean {
  return (
    a.assetId === b.assetId &&
    a.versionId === b.versionId &&
    a.sourceNodeId === b.sourceNodeId &&
    a.sourcePortId === b.sourcePortId
  )
}

export function collaborationRevision(view: FlowAgentCollaborationView): string {
  return JSON.stringify([view.task.taskId, view.task.waitRevision, view.revision])
}

/** Only the last query for the visible node may decide whether a collaboration exists. */
export function useAgentCollaboration(projectId: string, nodeId: string, enabled = true): CollaborationQuery {
  const scope = JSON.stringify([projectId, nodeId, enabled])
  const [record, setRecord] = useState<{ scope: string; load: CollaborationLoad }>()
  const [observedScope, setObservedScope] = useState(scope)
  if (observedScope !== scope) {
    setObservedScope(scope)
    setRecord(undefined)
  }
  const ownerRef = useRef<CollaborationOwner | null>(null)
  const request = useCallback(async (owner: CollaborationOwner): Promise<void> => {
    if (!enabled || owner.scope !== scope || ownerRef.current !== owner) return
    const sequence = ++owner.sequence
    const apply = (load: CollaborationLoad): void => {
      if (ownerRef.current === owner && owner.sequence === sequence) setRecord({ scope, load })
    }
    try {
      const result = await window.api.flowAgentCollaboration({ projectId, nodeId })
      apply(
        !result.ok
          ? { state: 'error', message: result.error.message }
          : result.data
            ? { state: 'ready', view: result.data }
            : { state: 'empty' }
      )
    } catch {
      apply({ state: 'error', message: '协作记录读取失败。' })
    }
  }, [enabled, nodeId, projectId, scope])

  useLayoutEffect(() => {
    const owner = { scope, sequence: 0 }
    ownerRef.current = owner
    void request(owner)
    return () => {
      ownerRef.current = null
    }
  }, [request, scope])

  const reload = async (): Promise<void> => {
    const owner = ownerRef.current
    if (!enabled || owner?.scope !== scope) return
    setRecord({ scope, load: loading })
    await request(owner)
  }

  const replaceView = (view: FlowAgentCollaborationView): void => {
    const owner = ownerRef.current
    if (!owner || owner.scope !== scope) return
    owner.sequence++
    setRecord({ scope, load: { state: 'ready', view } })
  }

  return { load: record?.scope === scope ? record.load : loading, reload, replaceView }
}
