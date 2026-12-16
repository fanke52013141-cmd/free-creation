import { describe, expect, it, vi } from 'vitest'
import type { EffectiveInputConsumer, EffectiveInputSelector } from '../src/shared/agent-flow/effective-input-plan'
import {
  buildHostedEffectiveInputPlan,
  hostEffectiveInputPlanHash,
  hostedCommandInputs,
  routedInputEdgeIdsByReceiver,
  restoreHostedEffectiveInputPlan,
  type BuildHostedEffectiveInputPlan,
  type HostInputEdge
} from '../src/main/agent-flow/host-effective-input-plan'

const model = { kind: 'model' } as const
const tool = { kind: 'tool', nodeId: 'tool', targetPortId: 'in-value' } as const
const secret = 'unused-private-field-never-deliver'
const expectedRef = {
  assetId: 'asset',
  versionId: 'approved-2',
  sourceNodeId: 'producer-tool',
  sourcePortId: 'out-value'
}
const edge = (id: string, target: string, targetPort: string, source = 'writer'): HostInputEdge => ({
  id,
  from: { nodeId: source, portId: 'out-json' },
  to: { nodeId: target, portId: targetPort }
})
const modelEdge = edge('model-in', 'expert', 'in-json')
const toolEdge = edge('tool-in', 'tool', 'in-value')
const businessEdge = edge('business-in', 'delivery', 'in-value')
const deadToolEdge = edge('dead-in', 'tool', 'in-value', 'unchosen')
const selector = (consumer: EffectiveInputConsumer, path: string): EffectiveInputSelector => ({
  sourceStageKey: 'writer-stage',
  sourcePortId: 'out-json',
  consumer,
  path,
  as: 'text',
  required: true
})
function fixture(): BuildHostedEffectiveInputPlan {
  const selectors = [selector(model, 'subject'), selector(tool, 'line'), selector(tool, 'tone')]
  return {
    mode: 'graph',
    scope: {
      projectId: 'project',
      runId: 'run',
      taskId: 'expert-run-2',
      stageKey: 'expert',
      round: 2,
      definitionRevision: 'sha256:' + 'a'.repeat(64)
    },
    receiver: {
      kind: 'specialist',
      stageNodeId: 'expert',
      allowedToolNodeIds: ['tool'],
      ownedTools: [{ nodeId: 'tool', ownerNodeId: 'expert' }],
      businessNodeIds: ['writer', 'expert', 'delivery']
    },
    canvasEdges: [modelEdge, toolEdge, businessEdge, deadToolEdge],
    admittedEdgeIds: ['model-in', 'tool-in', 'business-in'],
    selectors,
    authorizedBindings: selectors.map((selected) => ({
      ...selected,
      sourceNodeId: 'writer',
      targetNodeId: selected.consumer.kind === 'model' ? 'expert' : 'tool',
      targetPortId: selected.consumer.kind === 'model' ? 'in-json' : 'in-value',
      edgeId: selected.consumer.kind === 'model' ? 'model-in' : 'tool-in',
      deliveryId: 'writer-delivery-2',
      sourceRound: 2,
      ref: expectedRef
    })),
    deliveries: [{
      projectId: 'project',
      runId: 'run',
      sourceStageKey: 'writer-stage',
      sourceNodeId: 'writer',
      sourcePortId: 'out-json',
      round: 2,
      deliveryId: 'writer-delivery-2',
      ref: expectedRef,
      value: {
        kind: 'json',
        data: { subject: 'Safe model subject', line: 'Tool line', tone: 'Tool tone', secret }
      }
    }],
    slots: [
      { consumer: model, cardinality: 'one', kinds: ['text'], required: true },
      { consumer: tool, cardinality: 'many', kinds: ['text'], required: true }
    ],
    budgetBytes: 4096
  }
}

describe('hosted effective input grants and real receiver routing', () => {
  it('preserves a real tool input edge when selecting the expert direct-input edges', () => {
    const routes = routedInputEdgeIdsByReceiver({
      canvasEdges: [modelEdge, toolEdge, businessEdge, deadToolEdge],
      satisfiedGraphEdges: [modelEdge, toolEdge, businessEdge],
      receiverNodeIds: ['expert', 'tool'],
      receiverEdgeFilters: new Map([["expert", new Set<string>()]])
    })
    expect([...routes.entries()]).toEqual([['expert', []], ['tool', ['tool-in']]])
  })

  it('uses exact scoped views for model and tools, keeping repeated refs but a unique edge', () => {
    const { plan, hosted } = buildHostedEffectiveInputPlan(fixture())
    expect(plan.blocking).toBe(false)
    expect(plan.entries.map((entry) => [entry.consumer.kind, entry.value])).toEqual([
      ['model', { kind: 'text', text: 'Safe model subject' }],
      ['tool', { kind: 'text', text: 'Tool line' }],
      ['tool', { kind: 'text', text: 'Tool tone' }]
    ])
    expect(JSON.stringify(plan)).not.toContain(secret)
    expect(JSON.stringify(hosted)).not.toContain('Safe model subject')
    expect(JSON.stringify(hosted)).not.toContain('Tool line')
    expect(hosted.receipt.entries[0].sourcePortId).toBe('out-json')
    expect(hosted.receipt.entries[0].ref.sourcePortId).toBe('out-value')
    expect(hostedCommandInputs(hosted, 'tool')).toEqual({
      inputs: [{ targetPortId: 'in-value', assets: [expectedRef, expectedRef] }],
      routedInputEdgeIds: ['tool-in']
    })
    expect(() => hostedCommandInputs(hosted, 'delivery')).toThrow('FLOW_INPUT_RECEIVER_SCOPE_INVALID')
  })

  it.each(['project', 'run', 'round', 'version'] as const)(
    'does not silently replace a scoped delivery with a different %s',
    (change) => {
      const input = fixture()
      const original = input.deliveries[0]!
      input.deliveries = [{
        ...original,
        ...(change === 'project' ? { projectId: 'other' } : {}),
        ...(change === 'run' ? { runId: 'other' } : {}),
        ...(change === 'round' ? { round: 1 } : {}),
        ...(change === 'version' ? { ref: { ...original.ref, versionId: 'old-1' } } : {})
      }]
      const { plan, hosted } = buildHostedEffectiveInputPlan(input)
      expect(plan.blocking).toBe(true)
      expect(plan.entries).toEqual([])
      expect(() => hostedCommandInputs(hosted, 'tool')).toThrow('AGENT_EFFECTIVE_INPUT_BLOCKED')
    }
  )

  it('won’t grant a declared tool edge when that branch has not satisfied the route', () => {
    const input = fixture()
    input.admittedEdgeIds = ['model-in', 'business-in', 'dead-in']
    const { plan } = buildHostedEffectiveInputPlan(input)
    expect(plan.blocking).toBe(true)
    expect(plan.entries).toEqual([])
  })

  it('rejects malformed receiver scopes and bindings instead of falling back to the whole graph', () => {
    const input = fixture()
    const valid = input.receiver as Extract<BuildHostedEffectiveInputPlan['receiver'], { kind: 'specialist' }>
    expect(() => buildHostedEffectiveInputPlan({
      ...input, receiver: { ...valid, businessNodeIds: [...valid.businessNodeIds, 'tool'] }
    })).toThrow('FLOW_INPUT_TOOL_SCOPE_INVALID')
    expect(() => buildHostedEffectiveInputPlan({
      ...input, receiver: { ...valid, ownedTools: [{ nodeId: 'tool', ownerNodeId: 'someone-else' }] }
    })).toThrow('FLOW_INPUT_TOOL_SCOPE_INVALID')
    expect(() => buildHostedEffectiveInputPlan({
      ...input, authorizedBindings: input.authorizedBindings.map((item) =>
        item.consumer.kind === 'tool' ? { ...item, edgeId: 'business-in' } : item)
    })).toThrow('FLOW_INPUT_EDGE_BINDING_INVALID')
  })

  it('binds routes into the stored hash and verifies receiver even when given a rehashed record', () => {
    const { hosted } = buildHostedEffectiveInputPlan(fixture())
    const changed = {
      ...hosted, bindings: hosted.bindings.map((binding) =>
        binding.targetNodeId === 'tool' ? { ...binding, targetNodeId: 'delivery' } : binding)
    }
    expect(() => hostedCommandInputs(changed, 'tool')).toThrow('FLOW_INPUT_PLAN_INTEGRITY_INVALID')
    expect(() => hostedCommandInputs({ ...changed, hash: hostEffectiveInputPlanHash(changed) }, 'tool'))
      .toThrow('FLOW_INPUT_EDGE_BINDING_INVALID')
  })

  it('allows only declared fixed-order model material without an edge', () => {
    const input = fixture()
    input.selectors = [input.selectors[0]!]
    input.slots = [input.slots[0]!]
    input.authorizedBindings = input.authorizedBindings.slice(0, 1).map((route) => {
      const { edgeId: _edge, targetPortId: _port, ...binding } = route
      return binding
    })
    expect(() => buildHostedEffectiveInputPlan(input)).toThrow('FLOW_INPUT_EDGE_BINDING_REQUIRED')
    expect(buildHostedEffectiveInputPlan({ ...input, mode: 'fixed-order' }).plan.blocking).toBe(false)
  })

  it('authorizes a declared zero-input command but skips all right-looking unowned targets', () => {
    const input = fixture()
    input.selectors = []
    input.slots = []
    const { hosted } = buildHostedEffectiveInputPlan(input)
    expect(hostedCommandInputs(hosted, 'tool')).toEqual({ inputs: [], routedInputEdgeIds: [] })
    expect(() => hostedCommandInputs(hosted, 'other')).toThrow('FLOW_INPUT_RECEIVER_SCOPE_INVALID')
  })
})

describe('restore an immutable hosted input plan', () => {
  it('reproduces only frozen projections from refs, not whole bodies or current canvas outputs', () => {
    const input = fixture()
    const { plan, hosted } = buildHostedEffectiveInputPlan(input)
    const restart = JSON.parse(JSON.stringify(hosted)) as typeof hosted
    const read = vi.fn(() => input.deliveries[0]!.value)
    const result = restoreHostedEffectiveInputPlan(restart, input.scope, read)
    expect(result).toEqual(plan)
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith(expectedRef)
    expect(JSON.stringify(result)).not.toContain(secret)
  })

  it('does not read an asset when the saved context belongs to another task, run, project or revision', () => {
    const input = fixture()
    const { hosted } = buildHostedEffectiveInputPlan(input)
    const read = vi.fn(() => input.deliveries[0]!.value)
    for (const expected of [
      { ...input.scope, projectId: 'other' },
      { ...input.scope, runId: 'other' },
      { ...input.scope, taskId: 'other' },
      { ...input.scope, definitionRevision: 'sha256:' + '0'.repeat(64) }
    ]) expect(() => restoreHostedEffectiveInputPlan(hosted, expected, read))
      .toThrow('AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH')
    expect(read).not.toHaveBeenCalled()
  })

  it('fails closed when a version no longer yields the agreed projection/hash', () => {
    const input = fixture()
    const { hosted } = buildHostedEffectiveInputPlan(input)
    expect(() => restoreHostedEffectiveInputPlan(hosted, input.scope, () => ({
      kind: 'json', data: { subject: 'replacement', line: 'Tool line', tone: 'Tool tone' }
    }))).toThrow('FLOW_INPUT_PLAN_PROJECTION_MISMATCH')
  })
})
