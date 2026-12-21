import { afterEach, expect, it } from 'vitest'
import { DEFAULT_PROJECT_CONCURRENCY, PROCESS_GENERATION_CONCURRENCY } from '@shared/engine/generation-concurrency'
import { bindProjectQueuePolicy, saveProjectQueueLimit } from '@renderer/engine/project-queue-policy'
import { acquireNodeResource, setProjectQueueLimit, setResourceLimit, useResourceQueue, type GenerationWorkload } from '@renderer/engine/resource-queue'

const releaseAll: Array<() => void> = []
afterEach(() => {
  for (const task of useResourceQueue.getState().tasks) if (task.status === 'queued') task.cancel()
  for (const release of releaseAll.splice(0)) release()
  setResourceLimit('provider', PROCESS_GENERATION_CONCURRENCY)
})
const run = (p: string, n: string, workload: GenerationWorkload) =>
  acquireNodeResource({ projectId: p, nodeId: n, label: n, resource: 'provider', workload, cancel: () => undefined })!
const occupied = (p?: string) => useResourceQueue.getState().tasks.filter(t => (!p || t.projectId === p) && t.status === 'running')
const waiting = (p?: string) => useResourceQueue.getState().tasks.filter(t => (!p || t.projectId === p) && t.status === 'queued')

it('each of 3 projects gets its own cap under one process ceiling; a saturated project cannot head-of-line block another', async () => {
  setResourceLimit('provider', PROCESS_GENERATION_CONCURRENCY)
  setProjectQueueLimit('A', 1)
  setProjectQueueLimit('B', 3)
  const kinds: GenerationWorkload[] = ['image', 'audio', 'ai', 'video']
  const tasks = ['A', 'B', 'C', 'D'].flatMap(p => kinds.map((k, n) => run(p, String(n), k)))
  expect(occupied('A')).toHaveLength(1)
  expect(occupied('B')).toHaveLength(3)
  expect(occupied('C')).toHaveLength(DEFAULT_PROJECT_CONCURRENCY)
  expect(waiting('D')).toHaveLength(4)
  expect(occupied()).toHaveLength(PROCESS_GENERATION_CONCURRENCY)
  const first = (await tasks[0])!
  first()
  expect(occupied('A')[0].label).toBe('1')
  expect(occupied()).toHaveLength(PROCESS_GENERATION_CONCURRENCY)
  for (const t of [...waiting()]) t.cancel()
  for (const t of tasks) { const release = await t; if (release) releaseAll.push(release) }
})

it('lowering a project cap drains without cancelling; raising backfills the oldest eligible mixed workload immediately', async () => {
  setProjectQueueLimit('P', 3)
  const task = ['image', 'audio', 'ai', 'video', 'image'].map((k,n) => run('P', String(n), k as GenerationWorkload))
  const [one, two] = await Promise.all(task.slice(0, 2))
  setProjectQueueLimit('P', 1)
  expect(occupied('P')).toHaveLength(3)
  one!(); two!()
  expect(occupied('P').map(t => t.workload)).toEqual(['ai'])
  expect(waiting('P').map(t => t.workload)).toEqual(['video', 'image'])
  setProjectQueueLimit('P', 2)
  expect(occupied('P').map(t => t.workload)).toEqual(['ai', 'video'])
  waiting('P')[0].cancel()
  for (const pending of task) { const release = await pending; if (release) releaseAll.push(release) }
})

it('delayed settings reads and write receipts never roll back an external update; disposal ignores stale events', async () => {
  let finishRead!: (result: {ok: true; data: number}) => void
  let finishWrite!: (result: {ok: true; data: number}) => void
  const listeners = new Set<(id:string,limit:number)=>void>()
  const bridge = {
    getProjectConcurrency: () => new Promise<{ok:true;data:number}>(r => { finishRead = r }),
    setProjectConcurrency: () => new Promise<{ok:true;data:number}>(r => { finishWrite = r }),
    onProjectConcurrencyChanged: (listener: (id:string, limit:number)=>void) => {
      listeners.add(listener); return () => { listeners.delete(listener) }
    }
  }
  const binding = bindProjectQueuePolicy('external-demo', bridge)
  const save = saveProjectQueueLimit('external-demo', 3, bridge)
  for (const listener of listeners) { listener('external-demo', 7); listener('unrelated', 1) }
  finishRead({ok:true, data:2}); finishWrite({ok:true, data:3})
  await binding.ready
  expect(await save).toBe(true)
  expect(useResourceQueue.getState().projectLimits.get('external-demo')).toBe(7)
  binding.dispose()
  expect(listeners.size).toBe(0)
  expect(await saveProjectQueueLimit('external-demo', 1, {})).toBe(false)
  expect(useResourceQueue.getState().projectLimits.get('external-demo')).toBe(7)
})
