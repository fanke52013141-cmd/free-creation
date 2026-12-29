// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { FlowGraphSchema, validateFlowGraph } from '../src/shared/agent-flow/flow-graph'
import {
  buildEffectiveInputPlan,
  effectiveInputScopeHash
} from '../src/shared/agent-flow/effective-input-plan'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import {
  agent,
  allowed,
  hidden,
  internal,
  localModel,
  mount,
  projectId,
  scopedGraph,
  shapeId,
  sink,
  sourceBody
} from './helpers/agent-flow-minimum-input-fixture'

type AssetResolver = ConstructorParameters<typeof AgentSdkModel>[2]
function sdk(url: string, assets: AssetResolver, taskId: string): AgentSdkModel {
  const transport = createScopedAgentFetchTransport(
    (fetch) =>
      createOpenAICompatible({ name: 'fixture-local', baseURL: url, fetch }).chatModel('fixture'),
    fetch
  )
  return new AgentSdkModel(
    transport.model,
    projectId,
    assets,
    { traceId: 'scope-http', taskId },
    undefined,
    transport
  )
}
const safe = { kind: 'text', text: allowed } as const
const containsHidden = (value: unknown): boolean =>
  JSON.stringify(value)?.includes('EXCLUDED_SYNTHETIC_RAW_BODY_') ?? false

describe('Independent scoped-v2 transport and renderer acceptance', () => {
  it('sends only the declared value through both HTTP rounds and the actual renderer ledger', async () => {
    const f = await mount(scopedGraph(), { scopedModel: sdk })
    const result = await f.submit()
    const grants = f.observed.map((item) => item.grant.command.targetNodeId)
    expect(result.task).toMatchObject({ state: 'completed' })
    expect(result.outputs['out-text']).toEqual(safe)
    expect(f.requests).toHaveLength(2)
    expect(f.requests.map((item) => item.payload.protocol)).toEqual(['scoped-v2', 'scoped-v2'])
    expect(f.requests.map((item) => containsHidden(item.raw))).toEqual([false, false])
    expect(f.requests[0].payload.fixedInputs).toMatchObject([
      { sourcePortId: 'out-json', path: 'evidence', value: safe }
    ])
    expect(f.requests[1].payload.fixedInputs).toMatchObject([
      { sourcePortId: 'out-json', path: 'evidence', value: safe }
    ])
    expect(f.requests[1].payload.receipts).toMatchObject([
      { state: 'committed', targetNodeId: shapeId(internal) }
    ])
    // No declared observation selector: result refs are enough for finish.
    expect(f.requests[1].payload.observedOutputs).toEqual([])
    // A successful internal command is not also a scheduled graph business stage.
    expect(grants.filter((id) => id === shapeId(internal))).toHaveLength(1)
    expect(grants.filter((id) => id === shapeId(sink))).toHaveLength(1)
    const used = f.observed.find((item) => item.grant.command.targetNodeId === shapeId(internal))!
    expect(used.grant.command.agentNodeId).toBe(shapeId(agent))
    expect(used.grant.inputs).toHaveLength(1)
    expect(used.grant.inputs[0].versions).toHaveLength(1)
    expect(used.grant.inputs[0].versions[0]).toMatchObject({
      value: safe,
      projection: {
        contentHash: expect.stringMatching(/^sha256:/),
        bytes: Buffer.byteLength(JSON.stringify(safe))
      }
    })
    expect(containsHidden(used.grant)).toBe(false)
    expect(used.receipt).toMatchObject({ state: 'committed', inputFingerprint: expect.any(String) })
    expect(used.rendererRun).toMatchObject({
      status: 'success',
      inputFingerprint: used.receipt.inputFingerprint,
      effectiveInputPlanHash: expect.stringMatching(/^sha256:/)
    })
    expect(used.receipt).toHaveProperty(
      'effectiveInputPlanHash',
      used.rendererRun?.effectiveInputPlanHash
    )
    expect(used.grant.command).toHaveProperty(
      'effectiveInputPlanHash',
      used.rendererRun?.effectiveInputPlanHash
    )
    expect(f.assets.read(projectId, used.receipt.outputRefs[0].versionId).value).toEqual(safe)
    const receiver = f.observed.find((item) => item.grant.command.targetNodeId === shapeId(sink))!
    expect(receiver.grant.inputs[0].sources).toEqual([
      { nodeId: shapeId(agent), portId: 'out-text' }
    ])
    const version = receiver.grant.inputs[0].versions[0]
    expect(version.ref).toMatchObject({
      sourceNodeId: shapeId(internal),
      sourcePortId: 'out-value'
    })
    expect(version.ref.versionId).toBe(used.receipt.outputRefs[0].versionId)
    expect(version.value).toEqual(safe)
    expect(containsHidden(receiver.grant)).toBe(false)
    const task = f.db
      .prepare('SELECT snapshot_json FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=?')
      .get(projectId, shapeId(agent)) as { snapshot_json: string }
    const snapshot = JSON.parse(task.snapshot_json)
    const hosted = snapshot.effectiveInputPlan
    expect(hosted).toMatchObject({
      hash: used.rendererRun?.effectiveInputPlanHash,
      receipt: {
        entries: expect.arrayContaining([
          expect.objectContaining({ sourcePortId: 'out-json', path: 'evidence' })
        ])
      },
      bindings: expect.arrayContaining([
        expect.objectContaining({ targetNodeId: shapeId(internal), targetPortId: 'in-value' })
      ])
    })
    expect(hosted.receipt.entries.every((entry) => !Object.hasOwn(entry, 'value'))).toBe(true)
    expect(containsHidden(hosted)).toBe(false)
  })

  it('missing required field results in no specialist HTTP request and no downstream or tool lease', async () => {
    const f = await mount(scopedGraph(), { scopedModel: sdk })
    const outcome = await f
      .submit({ kind: 'json', data: { private: hidden } })
      .catch((error: { code?: string }) => ({ error: true as const, code: error.code }))
    expect('error' in outcome ? outcome.code : outcome.task.code).toMatch(
      /(?:INPUT|CONTEXT).*?(?:MISSING|BLOCKED)/
    )
    expect(f.requests).toHaveLength(0)
    expect(f.observed.map((item) => item.grant.command.targetNodeId)).not.toContain(
      shapeId(internal)
    )
    expect(f.observed.map((item) => item.grant.command.targetNodeId)).not.toContain(shapeId(sink))
  })

  it.each(['all', 'any'] as const)('F03 %s routing cannot authorize an absent required field', async (joinPolicy) => {
    const base = scopedGraph()
    const later = 'qa-later'
    const graph = {
      ...base,
      nodes: [
        ...base.nodes.map((n) => n.nodeId === agent ? { ...n, joinPolicy } : n),
        {
          nodeId: later, title: later, kind: 'capability', capability: 'text-pass@1',
          goal: 'deliver public fixture only', completion: 'fixed result', participation: 'autonomous',
          scopedInputs: { selectors: [{
            sourceStageKey: base.entry, sourcePortId: 'out-json', path: 'public',
            consumer: { kind: 'tool', nodeId: later, targetPortId: 'in-value' }, required: true, as: 'text'
          }], budgetBytes: 2048, requestBudgetBytes: 32768 }
        }
      ],
      edges: [...base.edges,
        { kind:'data',from:{nodeId:base.entry,portId:'out-json'},to:{nodeId:later,portId:'in-value'} },
        { kind:'data',from:{nodeId:later,portId:'out-value'},to:{nodeId:agent,portId:'in-text'} }
      ]
    }
    const f = await mount(graph, { scopedModel: sdk })
    const blocked = await f.submit({ kind: 'json', data: { public: 'safe' } })
      .then((r) => r.task.code, (err: { code: string }) => err.code)
    expect(blocked).toBe('AGENT_EFFECTIVE_INPUT_BLOCKED')
    const grants = f.observed.map((c) => c.grant.command.targetNodeId)
    expect(grants.filter((id) => id === shapeId(later))).toHaveLength(joinPolicy === 'all' ? 1 : 0)
    expect(grants.filter((id) => id === shapeId(internal) || id === shapeId(sink))).toHaveLength(0)
    expect(f.requests).toHaveLength(0)
  })

  it('data edge and owner must be explicit; no compile-time permission from downstream/control proximity', () => {
    const valid = (raw: unknown) => {
      const graph = FlowGraphSchema.safeParse(raw)
      return graph.success && validateFlowGraph(graph.data).ok
    }
    expect(valid(scopedGraph())).toBe(true)
    expect(valid(scopedGraph({ missingToolEdge: true }))).toBe(false)
    expect(valid(scopedGraph({ wrongOwner: true }))).toBe(false)
  })

  it('a model asking to run the formal business downstream as a private tool is refused', async () => {
    const f = await mount(scopedGraph(), { scopedModel: sdk, target: shapeId(sink) })
    const result = await f
      .submit()
      .catch((error: { code?: string }) => ({ error: true as const, code: error.code }))
    expect(f.requests.length).toBeGreaterThan(0)
    expect('task' in result && result.task.state === 'completed').toBe(false)
    expect(f.observed.map((item) => item.grant.command.targetNodeId)).not.toContain(shapeId(sink))
    expect(f.observed.map((item) => item.grant.command.targetNodeId)).not.toContain(
      shapeId(internal)
    )
  })

  it('a caller string cannot impersonate a trusted v2 material plan or an already submitted human work item', async () => {
    const f = await mount(scopedGraph(), { scopedModel: sdk })
    const first = await f.start()
    expect(first.task.state).toBe('waiting')
    const result = await f
      .advance(first.task, { contextMaterial: 'synthetic-disallowed material' })
      .catch((error: { code?: string }) => ({ error: true as const, code: error.code }))
    expect('task' in result && result.task.state === 'completed').toBe(false)
    expect(f.requests).toHaveLength(0)
    expect(f.observed.map((item) => item.grant.command.targetNodeId)).not.toContain(
      shapeId(internal)
    )
    expect(f.observed.map((item) => item.grant.command.targetNodeId)).not.toContain(shapeId(sink))
  })

  it('same path is port-specific; actual escaped Unicode wire body permits N and refuses N−1 before any extra request', async () => {
    const provider = await localModel({ target: shapeId(internal) })
    const taskId = 'qa-port-and-wire'
    const client = sdk(provider.url, { resolveInputs: () => [] }, taskId)
    const scope = {
      projectId,
      runId: 'qa-port-run',
      taskId,
      stageKey: agent,
      round: 1,
      definitionRevision: 'sha256:' + '1'.repeat(64)
    }
    const logical = 'qa-upstream-agent'
    const physicalTextRef = {
      assetId: 'text-asset',
      versionId: 'text-ver',
      sourceNodeId: 'shape:upstream-private-text-tool',
      sourcePortId: 'out-value'
    }
    const physicalJsonRef = {
      assetId: 'json-asset',
      versionId: 'json-ver',
      sourceNodeId: 'shape:upstream-private-json-tool',
      sourcePortId: 'out-value'
    }
    const selector = {
      sourceStageKey: logical,
      sourcePortId: 'out-text',
      path: 'text',
      consumer: { kind: 'model' } as const,
      required: true
    }
    const plan = buildEffectiveInputPlan({
      scope,
      selectors: [selector],
      grants: [
        {
          sourceStageKey: selector.sourceStageKey,
          sourcePortId: selector.sourcePortId,
          path: selector.path,
          consumer: selector.consumer,
          scopeHash: effectiveInputScopeHash(scope),
          deliveryId: 'text-delivery',
          sourceRound: 1,
          ref: physicalTextRef
        }
      ],
      deliveries: [
        {
          projectId,
          runId: scope.runId,
          sourceStageKey: logical,
          sourcePortId: 'out-text',
          round: 1,
          deliveryId: 'text-delivery',
          ref: physicalTextRef,
          value: safe
        },
        {
          projectId,
          runId: scope.runId,
          sourceStageKey: logical,
          sourcePortId: 'out-json',
          round: 1,
          deliveryId: 'json-delivery',
          ref: physicalJsonRef,
          value: { kind: 'json', data: { text: hidden, notRequested: 'synthetic-private-other' } }
        }
      ],
      slots: [{ consumer: { kind: 'model' }, cardinality: 'one', required: true, kinds: ['text'] }],
      budgetBytes: 1024
    })
    expect(plan.blocking).toBe(false)
    expect(plan.entries.map((entry) => entry.ref)).toEqual([physicalTextRef])
    const decision = {
      goal: 'Only needed unicode value',
      mode: 'autonomous' as const,
      targets: [{ nodeId: shapeId(internal), contractVersion: 1, inputs: [] }],
      directInputs: [],
      skills: [],
      loaded: {},
      receipts: [],
      humanAccepted: false,
      scopedInput: { protocol: 'scoped-v2' as const, inputPlan: plan, requestBudgetBytes: 32768 }
    }
    const signal = new AbortController().signal
    await expect(client.decide(decision, signal)).resolves.toMatchObject({ kind: 'execute' })
    expect(provider.requests).toHaveLength(1)
    const wire = provider.requests[0]
    expect(wire.payload.fixedInputs).toEqual([
      { sourceStageKey: logical, sourcePortId: 'out-text', path: 'text', value: safe }
    ])
    expect(containsHidden(wire.raw)).toBe(false)
    const bytes = Buffer.byteLength(wire.raw, 'utf8')
    expect(bytes).toBeGreaterThan(wire.raw.length)
    expect(bytes).toBeGreaterThan(Buffer.byteLength(wire.userRaw, 'utf8'))
    await expect(
      client.decide(
        { ...decision, scopedInput: { ...decision.scopedInput, requestBudgetBytes: bytes - 1 } },
        signal
      )
    ).rejects.toMatchObject({ code: 'AGENT_CONTEXT_TOO_LARGE', phase: 'model-request-bytes' })
    expect(provider.requests).toHaveLength(1)
    await expect(
      client.decide(
        { ...decision, scopedInput: { ...decision.scopedInput, requestBudgetBytes: bytes } },
        signal
      )
    ).resolves.toMatchObject({ kind: 'execute' })
    expect(provider.requests).toHaveLength(2)
    expect(Buffer.byteLength(provider.requests[1].raw, 'utf8')).toBe(bytes)
  })
})
