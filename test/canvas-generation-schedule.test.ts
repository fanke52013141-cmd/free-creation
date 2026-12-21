// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { runWorkflow, runWorkflowForNodes } from '@renderer/engine/executor'
import { runReadyCanvasSegments } from '@renderer/engine/ready-canvas-segments'
import { useResourceQueue } from '@renderer/engine/resource-queue'
import { registerAllNodeTypes } from './helpers/registerNodes'
import {
  approveAllConfirms, buildFlowEditor, fullModelCatalogApi, installWindowApi,
  mediaEnvelopeOk, resetEnginePhase, runStateOf, stubProviders
} from './helpers/flowHarness'

function gate() {
  let open!: () => void
  const pending = new Promise<void>((resolve) => { open = resolve })
  return { open, pending }
}
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5))
  expect(check()).toBe(true)
}

const restore: (() => void)[] = []
beforeAll(registerAllNodeTypes)
beforeEach(() => { resetEnginePhase(); restore.push(approveAllConfirms()) })
afterEach(() => { while (restore.length) restore.pop()!() })

it.each(['whole', 'selected'])('%s: actual image and speech transports overlap, no duplicate deliveries', async (mode) => {
  const barrier = gate()
  let active = 0, peak = 0
  const called: string[] = []
  const hold = async (id: string) => {
    called.push(id); peak = Math.max(peak, ++active)
    try { await barrier.pending } finally { active-- }
  }
  restore.push(installWindowApi({
    ...fullModelCatalogApi(),
    gateway: {
      imageGenerate: async ({ generation: { nodeId } }: { generation: { nodeId: string } }) => {
        await hold(nodeId)
        return mediaEnvelopeOk(nodeId, nodeId + '.png', 'image/png')
      },
      speechGenerate: async ({ generation: { nodeId } }: { generation: { nodeId: string } }) => {
        await hold(nodeId)
        return { ok: true, data: { asset: { id: nodeId, path: nodeId + '.mp3', mime: 'audio/mpeg' } } }
      }
    }
  }))
  const { editor, node } = buildFlowEditor([
    { id: 'picture1', nodeType: 'image-gen', text: 'one' },
    { id: 'audio1', nodeType: 'speech', text: 'voice' },
    { id: 'picture2', nodeType: 'image-gen', text: 'two' }
  ])
  const ids = ['picture1', 'audio1', 'picture2']
  const run = mode === 'whole' ? runWorkflow(editor, 'parallel-mixed', stubProviders())
    : runWorkflowForNodes(editor, 'parallel-mixed', stubProviders(), ids as never)
  try {
    await until(() => active >= 2)
    const rows = useResourceQueue.getState().tasks.filter((task) => task.projectId === 'parallel-mixed')
    expect(rows.length).toBeGreaterThanOrEqual(2)
    expect(rows.every((task) => task.stopsWorkflow === true)).toBe(true)
  } finally { barrier.open(); await run }
  expect(await run).toBe('completed')
  expect(peak).toBeGreaterThanOrEqual(2)
  expect(called.slice().sort()).toEqual(ids.slice().sort())
  expect(ids.map((id) => runStateOf(node(id)).run)).toEqual(ids.map(() => 'success'))
  expect(useResourceQueue.getState().tasks).toHaveLength(0)
})

it('diamond waits for BOTH parents; independent branch can finish and unlock its own child first', async () => {
  const a = gate(), b = gate(), d = gate()
  const starts: string[] = []
  const deps: Record<string, string[]> = { C: ['A','B'], E: ['D'] }
  const run = runReadyCanvasSegments(['A','B','D','C','E'].map(id => ({ id })), () => true,
    n => deps[n.id] ?? [], async n => {
      starts.push(n.id)
      await ({ A: a, B: b, D: d } as Record<string, ReturnType<typeof gate>>)[n.id]?.pending
      return null
    }, () => false)
  try {
    await until(() => starts.length === 3)
    b.open(); d.open()
    await until(() => starts.includes('E'))
    expect(starts).not.toContain('C')
  } finally { a.open(); b.open(); d.open(); await run }
  expect(starts.at(-1)).toBe('C')
})

it('interactive barrier waits for running generation, and waiting never dispatches later work', async () => {
  const held = gate(), starts: string[] = []
  const run = runReadyCanvasSegments(['A','B','human','C'].map(id => ({ id })), n => n.id !== 'human',
    () => [], async n => {
      starts.push(n.id)
      if (n.id === 'B') await held.pending
      return n.id === 'human' ? { waiting: true } : null
    }, () => false)
  try {
    await until(() => starts.length === 2)
    expect(starts).toEqual(['A','B'])
  } finally { held.open() }
  expect(await run).toEqual({ waiting: true })
  expect(starts).toEqual(['A','B','human'])
})

it('stop does not start tasks beyond the admission window, and joins admitted tasks before return', async () => {
  const held = gate(), started: string[] = [], finished: string[] = []
  let cancelled = false
  const run = runReadyCanvasSegments(Array.from({ length: 20 }, (_, i) => ({ id: String(i) })), () => true,
    () => [], async n => {
      started.push(n.id)
      await held.pending
      finished.push(n.id)
      return null
    }, () => cancelled)
  try { await until(() => started.length === 8); cancelled = true } finally { held.open(); await run }
  expect(started).toHaveLength(8)
  expect(finished).toEqual(started)
})
