// @vitest-environment jsdom
// Real canvas and node executors; only desktop transport/providers and human consent are fixtures.
// Each nonempty tick completes all currently started remote requests. No credentials or external traffic.
import { beforeAll, expect, it } from 'vitest'
import { runWorkflow, runWorkflowForNodes, runNodeManually } from '@renderer/engine/executor'
import { setResourceLimit, useResourceQueue } from '@renderer/engine/resource-queue'
import {
  approveAllConfirms,
  bindSaveCoordinator,
  buildFlowEditor,
  fullModelCatalogApi,
  installWindowApi,
  mediaEnvelopeOk,
  resetEnginePhase,
  runStateOf,
  stubProviders,
  type FlowEdgeInit,
  type FlowNodeInit,
  type GatewayEventListener
} from './helpers/flowHarness'
import { registerAllNodeTypes } from './helpers/registerNodes'

beforeAll(() => {
  registerAllNodeTypes()
  bindSaveCoordinator()
})

type Modality = 'image-gen' | 'speech' | 'ai-process'
type Mode = 'whole' | 'selection' | 'manual'
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function workload(kinds: Modality[], mode: Mode, stopWaiting = false) {
  // One isolated editor per run. Use a shared, locally-fixed two-slot provider budget.
  const nodes: FlowNodeInit[] = [],
    edges: FlowEdgeInit[] = []
  const ids = kinds.map((nodeType, i) => {
    const id = `${nodeType}-${i}`
    nodes.push({ id, nodeType, text: id })
    if (nodeType === 'ai-process') {
      nodes.push({ id: 'input-' + i, nodeType: 'text', text: 'reference ' + id })
      edges.push({ from: 'input-' + i, to: id, fromPort: 'out-text', toPort: 'in-text' })
    }
    return id
  })
  const { editor, node } = buildFlowEditor(nodes, edges)
  resetEnginePhase()
  const oldLimit = useResourceQueue.getState().limits.provider
  setResourceLimit('provider', 2)
  const starts: string[] = [],
    completions: string[] = [],
    rounds: string[][] = []
  let peak = 0,
    active = 0,
    peakQueued = 0
  const terminal: Array<{ id: string; done: () => void }> = []
  const observe = (id: string) => {
    starts.push(id)
    peak = Math.max(peak, ++active)
    return new Promise<void>((resolve) =>
      terminal.push({
        id,
        done: () => {
          active--
          completions.push(id)
          resolve()
        }
      })
    )
  }
  const listeners = new Set<GatewayEventListener>()
  const restoreTransport = installWindowApi({
    ...fullModelCatalogApi(),
    gateway: {
      onEvent: (cb: GatewayEventListener) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
      chatCancel: async () => ({ ok: true }),
      chatStart: async (input: { nodeAgent: { nodeId: string } }) => {
        const id = input.nodeAgent.nodeId
        void observe(id).then(() => {
          for (const cb of listeners) {
            cb({ kind: 'chat-delta', taskId: id, text: 'result ' + id })
            cb({ kind: 'chat-done', taskId: id })
          }
        })
        return { ok: true, data: { taskId: id } }
      },
      imageGenerate: async (input: { generation: { nodeId: string } }) => {
        const id = input.generation.nodeId
        await observe(id)
        return mediaEnvelopeOk(id + '-asset', '/fixture/' + id + '.png', 'image/png')
      },
      speechGenerate: async (input: { generation: { nodeId: string } }) => {
        const id = input.generation.nodeId
        await observe(id)
        return {
          ok: true,
          data: {
            asset: mediaEnvelopeOk(id + '-asset', '/fixture/' + id + '.mp3', 'audio/mpeg').data
          }
        }
      }
    }
  })
  const restoreConsent = approveAllConfirms()
  const unsubscribe = useResourceQueue.subscribe(({ tasks }) => {
    peakQueued = Math.max(
      peakQueued,
      tasks.filter((t) => t.projectId === 'p' && t.status === 'queued').length
    )
  })
  try {
    const startedAt = performance.now()
    const providers = stubProviders()
    // Match the options supplied by the actual canvas toolbar and selection menu.
    const gui = {
      offerCompositeOverrides: true,
      requestInputs: async () => [],
      requestInput: async () => {
        throw Error('unexpected required prompt in prepared graph')
      }
    }
    const request =
      mode === 'whole'
        ? runWorkflow(editor, 'p', providers, gui)
        : mode === 'selection'
          ? runWorkflowForNodes(editor, 'p', providers, ids as never, gui)
          : Promise.all(ids.map((id) => runNodeManually(editor, 'p', providers, id as never)))
    let settled = false,
      cancelled: string | undefined
    const finished = request.finally(() => {
      settled = true
    })
    // 40ms steps only pace the synthetic provider. Assert logical rounds and concurrency, not
    // real-time ratios: an overloaded CI runner may schedule timers late.
    for (let tick = 0; !settled && tick < 100; tick++) {
      await Promise.race([sleep(40), finished])
      if (stopWaiting && !cancelled) {
        const next = useResourceQueue
          .getState()
          .tasks.find((t) => t.projectId === 'p' && t.status === 'queued')
        if (next) {
          cancelled = next.ownerNodeId
          next.cancel()
        }
      }
      const arrived = terminal.splice(0)
      if (arrived.length) rounds.push(arrived.map((r) => r.id))
      // Complete in reverse arrival order to exercise identity, not just totals.
      for (const item of arrived.reverse()) item.done()
    }
    expect(settled, 'deadlocked queue').toBe(true)
    const status = await finished
    if (mode !== 'manual') expect(status).toBe('completed')
    const completedIds = ids.filter((id) => id !== cancelled)
    const metrics = {
      mode,
      kinds: kinds.join(','),
      requests: starts.length,
      unique: new Set(starts).size,
      peak,
      peakQueued,
      rounds: rounds.map((a) => a.length),
      cancelled: cancelled ?? null,
      elapsedMs: Math.round(performance.now() - startedAt)
    }
    console.info('[generation-concurrency]', JSON.stringify(metrics))
    expect([...starts].sort()).toEqual([...completedIds].sort())
    expect([...completions].sort()).toEqual([...completedIds].sort())
    for (const id of completedIds) {
      expect(runStateOf(node(id)).run, id).toBe('success')
      expect(JSON.stringify(runStateOf(node(id)).result), id).toContain(id)
    }
    expect(useResourceQueue.getState().tasks.filter((t) => t.projectId === 'p')).toHaveLength(0)
    return metrics
  } finally {
    unsubscribe()
    restoreTransport()
    restoreConsent()
    setResourceLimit('provider', oldLimit)
  }
}

const modes = ['whole', 'selection'] as const
const bursts = modes.flatMap((mode) =>
  (['image-gen', 'speech', 'ai-process'] as const).map((kind) => ({ mode, kind }))
)
it.each(bursts)('$mode: six $kind nodes share the two-slot budget', async ({ mode, kind }) => {
  const stats = await workload(Array<Modality>(6).fill(kind), mode)
  expect(stats.peak, kind).toBe(2)
  expect(stats.rounds, kind).toEqual([2, 2, 2])
})
it.each(modes)('%s: independent mixed branches use the same budget', async (mode) => {
  const stats = await workload(
    ['image-gen', 'speech', 'ai-process', 'image-gen', 'speech', 'ai-process'],
    mode
  )
  expect(stats.peak).toBe(2)
  expect(stats.rounds.length).toBe(3)
})
it('manual: cancelling a queued image avoids that submission and preserves unrelated results', async () => {
  const stats = await workload(Array<Modality>(6).fill('image-gen'), 'manual', true)
  expect(stats.peak).toBe(2)
  expect(stats.peakQueued).toBe(4)
  expect(stats.cancelled).not.toBeNull()
  expect(stats.requests).toBe(5)
})
