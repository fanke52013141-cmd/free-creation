// @vitest-environment jsdom
import { beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest'
import { connectionLaneResolver } from '@renderer/engine/connection-lanes'
import type { CanvasNode } from '@shared/types'
import type { GatewayClient } from '@shared/engine/gateway-client'
import { GenerationAdmission } from '../src/main/gateway/generation-admission'
import { runNodeManually, runWorkflow, runWorkflowForNodes } from '@renderer/engine/executor'
import { useResourceQueue, setProjectQueueLimit, setResourceLimit } from '@renderer/engine/resource-queue'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { resetEnginePhase, approveAllConfirms, installWindowApi, fullModelCatalogApi, stubProviders, mediaEnvelopeOk, buildFlowEditor } from './helpers/flowHarness'

const restores: (() => void)[] = []
beforeAll(registerAllNodeTypes)
beforeEach(() => { resetEnginePhase(); restores.push(approveAllConfirms()) })
afterEach(() => { while (restores.length) restores.pop()!() })

const scenarios = [
  { mode: 'whole', count: 4, sameType: false },
  { mode: 'whole', count: 8, sameType: false },
  { mode: 'selection', count: 8, sameType: true },
  { mode: 'manual', count: 4, sameType: true }
]

// Genuine renderer catalog resolution + execution + the main admission class. Hold ALL
// responses on a latch: B can never "pass" by sneaking in after A has completed.
it.each(scenarios)('$mode: A×$count + B; same node type=$sameType, old and explicit model IDs', async ({mode, count, sameType}) => {
  const project = 'fair-' + mode + count
  const providers = stubProviders()
  const a = providers.find(p => p.id === 'stub-image')!
  a.legacyProviderId = 'old-image-account'
  providers.push({ ...a, id: 'other-image', legacyProviderId: undefined })
  const ids = [...Array.from({length: count}, (_, i) => 'A' + (i + 1)), 'B']
  const expectedB = sameType ? 'other-image' : 'minimax'
  const wire: { id: string; connection: string }[] = []
  const queue = new GenerationAdmission(() => count, 2, 8)
  let release!: () => void, signalB!: () => void
  const held = new Promise<void>(r => { release = r })
  const bStarted = new Promise<void>(r => { signalB = r })
  const active = new Map<string, number>(), peak = new Map<string, number>()
  const hold = (id: string, providerId: string) => queue.run({ projectId: project, providerId }, async () => {
    const n = 1 + (active.get(providerId) ?? 0)
    active.set(providerId, n); peak.set(providerId, Math.max(peak.get(providerId) ?? 0, n))
    wire.push({id, connection: providerId})
    if (wire.some(v => v.id === 'B') && wire.filter(v => v.connection === a.id).length >= 2) signalB()
    try { await held } finally { active.set(providerId, active.get(providerId)! - 1) }
  })
  type Input = { providerId: string; generation: { nodeId: string } }
  restores.push(installWindowApi({ ...fullModelCatalogApi(), gateway: {
    imageGenerate: async ({generation: {nodeId}, providerId}: Input) => {
      await hold(nodeId, providerId); return mediaEnvelopeOk(nodeId, nodeId+'.png','image/png')
    },
    speechGenerate: async ({generation: {nodeId}, providerId}: Input) => {
      await hold(nodeId, providerId); return {ok:true,data:{asset:{id:nodeId,path:nodeId+'.mp3',mime:'audio/mpeg'}}}
    }
  }}))
  setProjectQueueLimit(project, count); setResourceLimit('provider', 8)
  const { editor } = buildFlowEditor(ids.map((id, i) => ({
    id, text:'sample', nodeType: id === 'B' && !sameType ? 'speech' : 'image-gen',
    // Scheduler must group a real migrated alias and the default route to A together.
    config: id === 'B' && sameType ? {modelKey:'other-image::m-image'}
      : sameType && i % 2 === 0 ? {modelKey:'old-image-account::m-image'} : {}
  })))
  const run = mode === 'whole' ? runWorkflow(editor, project, providers)
    : mode === 'selection' ? runWorkflowForNodes(editor, project, providers, ids as never)
    : Promise.all(ids.map(id => runNodeManually(editor, project, providers, id as never)))
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([bStarted, new Promise<void>(r => { timer = setTimeout(r, 2000) })])
    expect(wire, 'B must start while every A receipt is still held').toContainEqual({ id: 'B', connection: expectedB })
    expect(wire.filter(v => v.connection === a.id).map(v => v.id)).toEqual(['A1','A2'])
    expect(useResourceQueue.getState().tasks.filter(t => t.projectId === project && t.status === 'running')).toHaveLength(3)
  } finally { clearTimeout(timer); release(); await run }
  expect(wire.map(v => v.id).sort()).toEqual([...ids].sort())
  expect(wire.filter(v => v.connection === a.id).map(v => v.id)).toEqual(ids.slice(0,-1))
  expect(peak.get(a.id)).toBe(2)
  expect(useResourceQueue.getState().tasks.filter(t => t.projectId === project)).toHaveLength(0)
})

it('read-only scheduling hints never guess a connection or block on a failed lookup; local engines and video retain original lifecycle', async () => {
  const n = (type: CanvasNode['type'], config = {}) => ({ type, params:{ config:JSON.stringify(config) } }) as CanvasNode
  const binding = vi.fn(() => new Promise(() => undefined))
  const lane = connectionLaneResolver(stubProviders(), {resolveModelFeature:binding} as unknown as GatewayClient)
  vi.useFakeTimers()
  try {
    expect(await lane(n('video'))).toBeUndefined()
    expect(await lane(n('speech', {backend:'indextts'}))).toBeUndefined()
    expect(binding).not.toHaveBeenCalled()
    const unresolved = lane(n('image-gen'))
    const sameProfile = lane(n('image-gen'))
    await vi.advanceTimersByTimeAsync(1001)
    expect(await unresolved).toBeUndefined()
    expect(await sameProfile).toBeUndefined()
    expect(binding).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers() }
})
