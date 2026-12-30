import { describe, expect, it, vi } from 'vitest'
import { compileHostedGraphStage } from '../src/main/agent-flow/host-scoped-flow-stage'
import { hostedCommandInputs } from '../src/main/agent-flow/host-effective-input-plan'
import { agentReplyOutputProjection } from '../src/shared/agent-flow/agent-outputs'
import type { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import type { CoordinationRun } from '../src/main/agent-flow/coordination-store'
import type { FlowAssetValue } from '../src/shared/agent-flow/assets'
import type { FlowGraph, FlowNode } from '../src/shared/agent-flow/flow-graph'
import type { ProjectFile } from '../src/shared/types'
import { PROCESSOR_PORTS } from '../src/shared/agent-flow/processor-contract'

function fixture(port = 'out-text', multiple = false, stale = false) {
  const ref = { assetId: 'physical-asset', versionId: 'v-exact', sourceNodeId: 'private-tool', sourcePortId: 'out-value' }
  const refs = multiple ? [ref, { ...ref, versionId: 'v-another' }] : [ref]
  const values = refs.map(() => ({ kind: 'text', text: 'fixed owned tool result' } as const))
  const resolve = vi.fn((_projectId: string, input: typeof refs) =>
    input.map((current) => ({ ref: current, value: values[refs.findIndex((item) => item.versionId === current.versionId)] as FlowAssetValue }))
  )
  const submit = vi.fn(() => { throw new Error('scoped source must not create an alias version') })
  const stage = {
    kind: 'capability', nodeId: 'final',
    scopedInputs: {
      selectors: [{
        sourceStageKey: 'expert', sourcePortId: port,
        consumer: { kind: 'tool', nodeId: 'final', targetPortId: 'in-value' },
        path: '', required: true
      }],
      budgetBytes: 4096
    }
  } as FlowNode
  const edge = { id: 'accepted-to-final', from: { nodeId: 'expert', portId: port }, to: { nodeId: 'final', portId: 'in-value' } }
  const file = {
    meta: { id: 'project', name: 'isolated', graphVersion: 1 },
    nodes: [{ id: 'final', type: 'processor', contractVersion: 1, ports: [...PROCESSOR_PORTS.in, ...PROCESSOR_PORTS.out],
      params: { config: '{"operation":"pass"}' } }],
    edges: [edge],
    tldrawSnapshot: { store: {
      final: { id: 'final', type: 'node-card', props: { nodeType: 'processor', config: '{"operation":"pass"}' } },
      expert: { meta: {
      nodeRun: { runId: 'approved-task', status: 'success', startedAt: 1, inputs: {} },
      nodeResult: JSON.stringify({
        taskId: stale ? 'older-task' : 'approved-task', refs,
        outputs: agentReplyOutputProjection(refs, values)
      })
    } } } }
  } as unknown as ProjectFile
  const run = {
    projectId: 'project', taskId: 'parent',
    config: { graph: {
      inputProtocol: 'scoped-v2',
      nodes: [{ kind: 'agent', nodeId: 'expert' }, stage],
      edges: [edge]
    } as FlowGraph },
    children: [{ nodeId: 'expert', taskId: 'approved-task', state: 'completed', outputs: refs }]
  } as unknown as CoordinationRun
  return {
    ref, submit, resolve, run,
    build: () => compileHostedGraphStage({
      run, file, stage, taskId: 'final-task',
      edgeSatisfied: () => true, requiredPort: () => true, assets: { resolveInputs: resolve, submit } as unknown as FlowAssetStore
    })
  }
}

describe('scoped Agent output binds logical port to exact original physical version', () => {
  it('uses the original committed tool version; the logical source and physical ref are distinct', () => {
    const f = fixture()
    const hosted = f.build()
    expect(hosted.bindings[0]).toMatchObject({ sourceNodeId: 'expert', edgeId: 'accepted-to-final' })
    expect(hosted.receipt.entries[0]).toMatchObject({ sourcePortId: 'out-text', ref: f.ref })
    expect(hostedCommandInputs(hosted, 'final')).toMatchObject({
      inputs: [{ targetPortId: 'in-value', assets: [f.ref] }],
      routedInputEdgeIds: ['accepted-to-final']
    })
    expect(f.submit).not.toHaveBeenCalled()
  })

  it('refuses a multi-result logical output as ambiguous instead of choosing/copying a version', () => {
    const f = fixture('out-json', true)
    expect(f.build).toThrow('FLOW_SCOPED_OUTPUT_BINDING_AMBIGUOUS')
    expect(f.submit).not.toHaveBeenCalled()
  })

  it('refuses retained historical source on an otherwise valid scoped edge before resolving it', () => {
    const f = fixture()
    f.run.stageRefreshRequired = ['expert']
    expect(f.build).toThrow('AGENT_EFFECTIVE_INPUT_BLOCKED')
    expect(f.resolve).not.toHaveBeenCalled()
    expect(f.submit).not.toHaveBeenCalled()
  })

  it('refuses an older saved Agent output presentation despite a valid asset ref', () => {
    const f = fixture('out-text', false, true)
    expect(f.build).toThrow('FLOW_INPUT_DELIVERY_NOT_PROJECTED')
    expect(f.submit).not.toHaveBeenCalled()
  })
})
