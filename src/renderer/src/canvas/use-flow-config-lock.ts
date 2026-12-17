import { useEffect, useState } from 'react'
import { useValue, type Editor, type TLShapeId } from 'tldraw'
import type { FlowAgentView } from '@shared/agent-flow/desktop-tasks'
import { AgentNodeConfigSchema } from '@shared/agent-flow/node-contracts'
import type { NodeCardShape } from './NodeCardShape'
import { frozenAgentConfiguration } from './agent-workbench-view'

interface ConfigLock {
  locked: boolean
  reason: 'active' | 'checking' | 'unavailable' | 'none'
}

export function storedAgentConfigFrozen(raw: unknown): boolean {
  try {
    return typeof raw === 'string' && frozenAgentConfiguration(JSON.parse(raw))
  } catch {
    return false
  }
}

export function flowConfigOwners(editor: Editor, nodeId: TLShapeId, type?: string): string[] {
  const own = type === 'agent' ? [String(nodeId)] : []
  const agents = new Map<string, ReturnType<typeof AgentNodeConfigSchema.parse>>()
  for (const raw of editor.getCurrentPageShapes()) {
    if (raw.type !== 'node-card') continue
    const card = raw as NodeCardShape
    if (card.props.nodeType !== 'agent') continue
    try {
      const parsed = AgentNodeConfigSchema.safeParse(JSON.parse(card.props.config))
      if (parsed.success && parsed.data.role !== 'builder') agents.set(card.id, parsed.data)
    } catch {
      // An invalid declaration does not grant control.
    }
  }
  const watched = new Set(own)
  const owns = (config: ReturnType<typeof AgentNodeConfigSchema.parse>, child: string): boolean =>
    config.allowedNodeIds.includes(child) ||
    Boolean(config.stages?.some((stage) => stage.nodeId === child)) ||
    Boolean(config.graph?.nodes.some((stage) => stage.nodeId === child))
  // Include coordinator → specialist → owned capability. Do not treat an observed node or
  // a generic graph edge as the owner. The host still rejects version conflicts independently.
  const reachable = new Set<string>([nodeId])
  for (let pass = 0; pass < 2; pass++) {
    const prior = [...reachable]
    for (const [id, config] of agents) {
      if (prior.some((child) => child !== id && owns(config, child))) {
        watched.add(id)
        reachable.add(id)
      }
    }
  }
  return [...watched].sort()
}

export function useFlowConfigLock(
  editor: Editor,
  projectId: string,
  nodeId: TLShapeId,
  type?: string
): ConfigLock {
  const keys = useValue(
    'flow-config-owners',
    () => JSON.stringify(type ? flowConfigOwners(editor, nodeId, type) : []),
    [editor, nodeId, type]
  )
  const token = JSON.stringify([projectId, nodeId, keys])
  const [record, setRecord] = useState<{ token: string; lock: ConfigLock }>()
  const supported = typeof window.api?.inspectFlowAgent === 'function'
  const hasOwners = keys !== '[]'

  useEffect(() => {
    if (!supported || !hasOwners) return
    const ids = JSON.parse(keys) as string[]
    let disposed = false
    let sequence = 0
    let timer: ReturnType<typeof setTimeout>
    const read = async (): Promise<void> => {
      const ownSequence = ++sequence
      const receipts = await Promise.allSettled(
        ids.map((id) => window.api.inspectFlowAgent({ projectId, nodeId: id }))
      )
      if (disposed || ownSequence !== sequence) return
      let failed = false
      let active = false
      for (const receipt of receipts) {
        if (receipt.status !== 'fulfilled' || !receipt.value.ok) failed = true
        else if (frozenAgentConfiguration(receipt.value.data)) active = true
      }
      setRecord({
        token,
        lock: {
          locked: active || failed,
          reason: active ? 'active' : failed ? 'unavailable' : 'none'
        }
      })
      timer = setTimeout(
        () => {
          if (!document.hidden) void read()
        },
        active ? 1500 : 3000
      )
    }
    const changed = (event: Event): void => {
      const detail = (
        event as CustomEvent<{ projectId: string; nodeId: string; task?: FlowAgentView }>
      ).detail
      if (detail && (detail.projectId !== projectId || !ids.includes(detail.nodeId))) return
      if (frozenAgentConfiguration(detail?.task))
        setRecord({ token, lock: { locked: true, reason: 'active' } })
      clearTimeout(timer)
      void read()
    }
    const visible = (): void => {
      clearTimeout(timer)
      if (!document.hidden) void read()
    }
    window.addEventListener('canvas-agent-task-updated', changed)
    document.addEventListener('visibilitychange', visible)
    void read()
    return () => {
      disposed = true
      clearTimeout(timer)
      window.removeEventListener('canvas-agent-task-updated', changed)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [hasOwners, keys, projectId, supported, token])

  if (!hasOwners) return { locked: false, reason: 'none' }
  if (!supported) {
    const ids = JSON.parse(keys) as string[]
    const active = ids.some((id) =>
      storedAgentConfigFrozen(editor.getShape<NodeCardShape>(id as TLShapeId)?.meta?.agentTask)
    )
    return { locked: active, reason: active ? 'active' : 'none' }
  }
  return record?.token === token ? record.lock : { locked: true, reason: 'checking' }
}
