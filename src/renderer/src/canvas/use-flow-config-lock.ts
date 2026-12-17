import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { computed, useValue, type Computed, type Editor, type TLShapeId } from 'tldraw'
import { AgentNodeConfigSchema } from '@shared/agent-flow/node-contracts'
import type { NodeCardShape } from './NodeCardShape'
import { useResourceQueue } from '../engine/resource-queue'
import { frozenAgentConfiguration } from './agent-workbench-view'
import {
  currentFlowAgentInspection,
  subscribeFlowAgentInspection
} from './flow-agent-inspection'

type LockReason = 'active' | 'checking' | 'unavailable' | 'none'

interface ConfigLock {
  locked: boolean
  reason: LockReason
  canEditNow: () => boolean
}

export function storedAgentConfigFrozen(raw: unknown): boolean {
  try {
    return typeof raw === 'string' && frozenAgentConfiguration(JSON.parse(raw))
  } catch {
    return false
  }
}

type OwnerIndex = ReadonlyMap<string, readonly string[]>
const ownerIndexes = new WeakMap<Editor, Computed<OwnerIndex>>()

function readOwnerIndex(editor: Editor): OwnerIndex {
  const owners = new Map<string, string[]>()
  for (const raw of editor.getCurrentPageShapes()) {
    if (raw.type !== 'node-card') continue
    const card = raw as NodeCardShape
    if (card.props.nodeType !== 'agent') continue
    try {
      const parsed = AgentNodeConfigSchema.safeParse(JSON.parse(card.props.config))
      if (!parsed.success || parsed.data.role === 'builder') continue
      const config = parsed.data
      const children = new Set([
        ...config.allowedNodeIds,
        ...(config.stages ?? []).map((stage) => stage.nodeId),
        ...(config.graph?.nodes ?? []).map((stage) => stage.nodeId)
      ])
      for (const child of children) {
        if (child === card.id) continue
        const prior = owners.get(child)
        if (prior) prior.push(card.id)
        else owners.set(child, [card.id])
      }
    } catch {
      // An invalid declaration does not grant control.
    }
  }
  return owners
}

export function flowConfigOwners(editor: Editor, nodeId: TLShapeId, type?: string): string[] {
  // One reactive reverse index per editor, not a scan per mounted node or inspected owner.
  let index: OwnerIndex
  if (editor.store) {
    let cached = ownerIndexes.get(editor)
    if (!cached) {
      cached = computed('flow config owner index', () => readOwnerIndex(editor))
      ownerIndexes.set(editor, cached)
    }
    index = cached.get()
  } else {
    // Lightweight embedders do not promise a reactive shape store.
    index = readOwnerIndex(editor)
  }
  const direct = index.get(nodeId) ?? []
  const watched = new Set<string>(type === 'agent' ? [nodeId] : [])
  // Include coordinator → specialist → owned capability. Do not treat an observed node or
  // a generic graph edge as the owner. The host still rejects version conflicts independently.
  for (const owner of direct) {
    watched.add(owner)
    for (const indirect of index.get(owner) ?? []) {
      if (indirect !== nodeId) watched.add(indirect)
    }
  }
  return [...watched].sort()
}

function localShapeBusy(shape?: NodeCardShape): boolean {
  return ['pending', 'queued', 'running'].includes(shape?.props.exec ?? '')
}

function reasonOf(
  editor: Editor,
  projectId: string | undefined,
  nodeId: TLShapeId,
  ids: readonly string[]
): LockReason {
  const watched = new Set([nodeId, ...ids])
  if (
    useResourceQueue.getState().tasks.some(
      (task) => task.projectId === projectId && (watched.has(task.ownerNodeId) || watched.has(task.key.slice(task.projectId.length + 1)))
    ) ||
    [...watched].some((id) => localShapeBusy(editor.getShape<NodeCardShape>(id as TLShapeId)))
  ) return 'active'
  let reason: LockReason = 'none'
  const supported = projectId && typeof window.api?.inspectFlowAgent === 'function'
  for (const id of ids) {
    const stored = editor.getShape<NodeCardShape>(id as TLShapeId)?.meta?.agentTask
    if (!supported) {
      if (storedAgentConfigFrozen(stored)) return 'active'
      continue
    }
    const inspection = currentFlowAgentInspection(projectId, id)
    if (
      frozenAgentConfiguration(inspection.task) ||
      (inspection.status !== 'available' && storedAgentConfigFrozen(stored))
    ) return 'active'
    if (inspection.status === 'unavailable') reason = 'unavailable'
    else if (inspection.status === 'checking' && reason === 'none') reason = 'checking'
  }
  return reason
}

export function useFlowConfigLock(
  editor: Editor,
  projectId: string | undefined,
  nodeId: TLShapeId,
  type?: string
): ConfigLock {
  const key = useValue(
    'flow-config-owners',
    () => JSON.stringify(type ? flowConfigOwners(editor, nodeId, type) : []),
    [editor, nodeId, type]
  )
  const ids = useMemo(() => JSON.parse(key) as string[], [key])
  const subscribe = useCallback((update: () => void) => {
    const subscriptions = projectId ? ids.map((id) => subscribeFlowAgentInspection(projectId, id, update)) : []
    subscriptions.push(useResourceQueue.subscribe(update))
    return () => subscriptions.forEach((unsubscribe) => unsubscribe())
  }, [ids, projectId])
  // Observe local shape transitions independently of host receipts. This subscription is only
  // a tldraw invalidation trigger; do not cache a host reason in a tldraw computed value.
  useValue(
    'flow-config-local-shapes',
    () => [nodeId, ...ids].map((id) => {
      const shape = editor.getShape<NodeCardShape>(id as TLShapeId)
      return `${localShapeBusy(shape) ? 1 : 0}${storedAgentConfigFrozen(shape?.meta?.agentTask) ? 1 : 0}`
    }).join(''),
    [editor, ids, nodeId]
  )
  const read = useCallback(() => reasonOf(editor, projectId, nodeId, ids), [editor, ids, nodeId, projectId])
  const reason = useSyncExternalStore(subscribe, read, read)
  const canEditNow = useCallback(
    () => reasonOf(editor, projectId, nodeId, type ? flowConfigOwners(editor, nodeId, type) : []) === 'none',
    [editor, nodeId, projectId, type]
  )
  return { locked: reason !== 'none', reason, canEditNow }
}
