// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import { agent, allowed, mount, projectId, scopedGraph, shapeId, sink, useNodeFetchAbortSignals } from './helpers/agent-flow-minimum-input-fixture'

beforeEach(useNodeFetchAbortSignals)

type AssetResolver = ConstructorParameters<typeof AgentSdkModel>[2]

function sdk(url: string, assets: AssetResolver, taskId: string): AgentSdkModel {
  const transport = createScopedAgentFetchTransport(
    (fetch) => createOpenAICompatible({
      name: 'fixture-local', baseURL: url, fetch
    }).chatModel('fixture'),
    fetch
  )
  return new AgentSdkModel(transport.model, projectId, assets, { traceId: 'scope-workbench', taskId }, undefined, transport)
}

describe('scoped collaboration workbench only exposes the model-side grant', () => {
  it('reads the current fixed fields, not a tool-only field or live canvas, and fails closed on a broken receipt', async () => {
    const graph = scopedGraph()
    const config = graph.nodes.find((node) => node.nodeId === agent) as
      { scopedInputs: { budgetBytes: number; selectors: Array<{ path: string; consumer: { kind: string } }> } }
    config.scopedInputs.budgetBytes = 16_384
    config.scopedInputs.selectors.find((selector) => selector.consumer.kind === 'tool')!.path = 'private'
    const terminal = graph.nodes.find((node) => node.nodeId === sink) as
      { scopedInputs: { budgetBytes: number } }
    terminal.scopedInputs.budgetBytes = 16_384
    const f = await mount(graph, { scopedModel: sdk })
    expect((await f.submit()).task.state).toBe('completed')
    const identity = { projectId, nodeId: shapeId(agent) }
    const view = f.host.collaboration(identity)!
    expect(view.effectiveInputs).toMatchObject({
      state: 'ready',
      taskId: view.task.taskId,
      entries: [{
        consumer: { kind: 'model' },
        sourcePortId: 'out-json',
        path: 'evidence',
        value: { kind: 'text', text: allowed }
      }]
    })
    expect(view.workbench).toMatchObject({
      scope: { taskId: view.task.taskId, waitRevision: view.task.waitRevision },
      phase: 'delivered',
      inputs: { state: 'ready', count: 1 },
      delivery: { state: 'confirmed', source: 'stage-receipt', refs: view.candidates }
    })
    expect(JSON.stringify(view.workbench)).not.toContain('EXCLUDED_SYNTHETIC_RAW_BODY_')
    const initial = view.effectiveInputs!
    expect(JSON.stringify(initial)).not.toContain('EXCLUDED_SYNTHETIC_RAW_BODY_')
    expect(initial.state).toBe('ready')
    if (initial.state !== 'ready') throw new Error('expected ready')
    expect(initial.entries).toHaveLength(1)
    expect(initial.budget.visibleBytes).toBeLessThan(initial.budget.usedBytes)

    // A malformed physical version is not permission to read a current canvas fallback.
    f.db.prepare('UPDATE flow_asset_versions SET value_json=? WHERE project_id=? AND version_id=?')
      .run(JSON.stringify({ kind: 'json', data: { evidence: 'changed after execution' } }), projectId,
        initial.entries[0].ref.versionId)
    const reloaded = f.host.collaboration(identity)!
    expect(reloaded.effectiveInputs).toEqual({
      state: 'unavailable', code: 'AGENT_EFFECTIVE_INPUT_UNAVAILABLE'
    })
    expect(reloaded.inputs).toEqual([])
    expect(reloaded.workbench?.inputs).toEqual({
      state: 'unavailable', code: 'AGENT_EFFECTIVE_INPUT_UNAVAILABLE'
    })
    // The input became unavailable after execution; the separate exact delivery is unchanged.
    expect(reloaded.workbench?.delivery).toEqual(view.workbench?.delivery)
  })
})
