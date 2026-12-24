import { create } from 'zustand'
import {
  DEFAULT_PROJECT_CONCURRENCY, DEFAULT_PROVIDER_CONCURRENCY, MAX_PROJECT_CONCURRENCY, PROCESS_GENERATION_CONCURRENCY
} from '@shared/engine/generation-concurrency'

export type GenerationWorkload = 'image' | 'audio' | 'ai' | 'video'

export interface ResourceTask {
  id: string
  key: string
  ownerNodeId: string
  projectId: string
  label: string
  resource: string
  connectionId?: string
  workload?: GenerationWorkload
  stopsWorkflow?: boolean
  status: 'preparing' | 'queued' | 'running'
  cancel: () => void
}

export const useResourceQueue = create<{ tasks: ResourceTask[]; limits: Record<string, number>; projectLimits: ReadonlyMap<string, number> }>(
  () => ({
    tasks: [],
    limits: { provider: PROCESS_GENERATION_CONCURRENCY, gpu: 1, media: 2, local: 4 },
    projectLimits: new Map()
  })
)

interface Entry {
  routePending?: boolean
  suspended?: boolean
  resume?: (acquired: boolean) => void
  task: ResourceTask
  resolve: (release: (() => void) | null) => void
}
const entries: Entry[] = []

function publish(): void {
  useResourceQueue.setState({ tasks: entries.map(({ task }) => ({ ...task })) })
}

function drain(): void {
  const used = new Map<string, number>()
  const connections = new Map<string, number>()
  const projectUsage = new Map<string, number>()
  const { limits, projectLimits } = useResourceQueue.getState()
  const occupy = (task: ResourceTask): void => {
    used.set(task.resource, (used.get(task.resource) ?? 0) + 1)
    if (task.connectionId) connections.set(task.connectionId, (connections.get(task.connectionId) ?? 0) + 1)
    if (task.resource === 'provider')
      projectUsage.set(task.projectId, (projectUsage.get(task.projectId) ?? 0) + 1)
  }
  for (const { task } of entries) if (task.status === 'running') occupy(task)
  const classifying = new Set<string>()
  for (const entry of entries) {
    const { task } = entry
    if (entry.routePending) { classifying.add(task.projectId); continue }
    // A later pin may resolve sooner than an earlier default on the same connection.
    // Preserve arrival order during discovery; never wait for a previous model call.
    if (task.resource === 'provider' && task.status !== 'running' && classifying.has(task.projectId)) continue
    if (task.status === 'preparing') task.status = 'queued'
    const limit = limits[task.resource] ?? limits[task.resource.split(':')[0]] ?? 1
    if (entry.suspended || task.status !== 'queued' || (used.get(task.resource) ?? 0) >= limit)
      continue
    if (task.resource === 'provider' &&
        (projectUsage.get(task.projectId) ?? 0) >= (projectLimits.get(task.projectId) ?? DEFAULT_PROJECT_CONCURRENCY))
      continue // Skip only this congested project; never globally block an eligible waiter.
    if (task.connectionId && (connections.get(task.connectionId) ?? 0) >= DEFAULT_PROVIDER_CONCURRENCY)
      continue // Waiting for a busy connection does not consume project or process capacity.
    task.status = 'running'
    occupy(task)
    if (entry.resume) {
      const resumed = entry.resume
      entry.resume = undefined
      resumed(true)
      continue
    }
    let released = false
    entry.resolve(() => {
      if (released) return
      released = true
      const index = entries.indexOf(entry)
      if (index >= 0) entries.splice(index, 1)
      drain()
    })
  }
  publish()
}

// Keep the node reservation but lend its slot to other jobs while a user decides.
// Re-enter through the same limiter; never resume past cancellation/removal.
export async function withReleasedSlot<T>(
  projectId: string,
  nodeId: string,
  request: () => Promise<T | null>,
  onCancel?: (listener: () => void) => () => void
): Promise<T | null> {
  const entry = entries.find(
    ({ task }) => task.key === `${projectId}/${nodeId}` && task.status === 'running'
  )
  if (!entry) return null
  entry.suspended = true
  entry.task.status = 'queued'
  drain()
  const result = await request()
  if (result === null || !entries.includes(entry)) return null
  const off = onCancel?.(entry.task.cancel)
  try {
    if (!entries.includes(entry)) return null
    return await new Promise<T | null>((resolve) => {
      entry.resume = (acquired) => resolve(acquired ? result : null)
      entry.suspended = false
      drain()
    })
  } finally {
    off?.()
  }
}

export function setResourceLimit(resource: string, limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > (resource === 'provider' ? PROCESS_GENERATION_CONCURRENCY : 64)) return
  useResourceQueue.setState((state) => ({ limits: { ...state.limits, [resource]: limit } }))
  drain()
}

// This cache is a renderer projection. The saved project policy is owned by the main process.
export function setProjectQueueLimit(projectId: string, limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PROJECT_CONCURRENCY) return
  if (useResourceQueue.getState().projectLimits.get(projectId) === limit) return
  useResourceQueue.setState(state => ({
    projectLimits: new Map(state.projectLimits).set(projectId, limit)
  }))
  drain()
}

export function hasNodeTask(projectId: string, nodeId: string): boolean {
  return entries.some(({ task }) => task.key === `${projectId}/${nodeId}`)
}

/** Reservation is synchronous; queued tasks occupy their node but no resource slot. */
export function acquireNodeResource(input: {
  projectId: string
  nodeId: string
  ownerNodeId?: string
  label: string
  resource: string
  connectionId?: string | Promise<string | undefined>
  workload?: GenerationWorkload
  stopsWorkflow?: boolean
  cancel: () => void
}): Promise<(() => void) | null> | null {
  const key = `${input.projectId}/${input.nodeId}`
  if (hasNodeTask(input.projectId, input.nodeId)) return null
  return new Promise((resolve) => {
    const route = input.resource === 'provider' ? input.connectionId : undefined
    const lookup = typeof route === 'object' ? route : undefined
    const task: ResourceTask = {
      id: crypto.randomUUID(),
      key,
      ownerNodeId: input.ownerNodeId ?? input.nodeId,
      projectId: input.projectId,
      label: input.label,
      resource: input.resource,
      ...(typeof route === 'string' && route && { connectionId: route }),
      ...(input.workload && { workload: input.workload }),
      ...(input.stopsWorkflow && { stopsWorkflow: true }),
      status: lookup ? 'preparing' : 'queued',
      cancel: () => {
        input.cancel()
        if (task.status === 'running') return
        const index = entries.findIndex((entry) => entry.task === task)
        if (index >= 0) entries.splice(index, 1)[0]?.resume?.(false)
        resolve(null)
        drain()
      }
    }
    const entry: Entry = { task, resolve, routePending: !!lookup }
    entries.push(entry)
    if (lookup) {
      const finish = (id?: string): void => {
        if (!entries.includes(entry)) return // cancelled while resolving: no resurrection
        entry.routePending = false
        if (id) task.connectionId = id
        drain()
      }
      void lookup.then(finish, () => finish())
    }
    drain()
  })
}
