// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import { scopedExitRefs } from '../src/main/agent-flow/scoped-exit-delivery'
import { projectAgentOutputs } from '../src/shared/agent-flow/agent-outputs'
import { runFlowAgentRunOperation } from '../src/main/agent-access/flow-agent-run-ops'
import {
  publishFlowAgentAccessPort,
  resetFlowAgentAccessPortForTest,
  type FlowAgentAccessPort
} from '../src/main/agent-access/flow-bridge'
import {
  agent,
  internal,
  mount,
  projectId,
  scopedGraph,
  shapeId,
  sink,
  useNodeFetchAbortSignals
} from './helpers/agent-flow-minimum-input-fixture'

beforeEach(useNodeFetchAbortSignals)

function sdk(url: string, assets: ConstructorParameters<typeof AgentSdkModel>[2], taskId: string) {
  const transport = createScopedAgentFetchTransport(
    (fetch) =>
      createOpenAICompatible({ name: 'fixture-local', baseURL: url, fetch }).chatModel('fixture'),
    fetch
  )
  return new AgentSdkModel(
    transport.model,
    projectId,
    assets,
    { traceId: 'exit-fixture', taskId },
    undefined,
    transport
  )
}
const other = 'qa-other'
async function runMulti() {
  const graph = scopedGraph()
  const duplicate = <T>(item: T): T => JSON.parse(JSON.stringify(item).replaceAll(sink, other))
  graph.nodes.push(duplicate(graph.nodes.find((item) => item.nodeId === sink)!))
  graph.edges.push(duplicate(graph.edges.find((edge) => edge.to.nodeId === sink)!))
  // The declared order is deliberately opposite to the actual execution order.
  graph.exits = [other, sink]
  const f = await mount(graph, { scopedModel: sdk })
  const done = await f.submit()
  expect(done.task.state).toBe('completed')
  const saved = f.coordinator.store.latest(projectId, f.root)!
  const expected = graph.exits.map(
    (id) =>
      f.observed.find((entry) => entry.grant.command.targetNodeId === shapeId(id))!.receipt
        .outputRefs[0]
  )
  expect(expected[0].versionId).not.toBe(expected[1].versionId)
  expect(done.refs).toEqual(expected)
  expect(saved.outputs).toEqual(expected)
  expect(done.outputs['out-json']).toEqual({
    kind: 'json',
    data: {
      schemaVersion: 1,
      kind: 'flow.agent-output-set',
      outputs: expected.map((ref) => ({ ref, assetKind: 'text' }))
    }
  })
  return { ...f, done, expected, saved }
}

describe('scoped-v2 business exits', () => {
  it('emits every declared fixed version in order, across GUI projection, persistence, replay, restoration and the shared CLI/MCP port', async () => {
    const f = await runMulti()
    expect(f.done.refs.some((ref) => ref.sourceNodeId === shapeId(internal))).toBe(false)
    const root = f.card(f.root)
    root.meta.nodeResult = JSON.stringify({
      schemaVersion: 1,
      taskId: f.done.task.taskId,
      refs: f.done.refs,
      outputs: f.done.outputs
    })
    expect(projectAgentOutputs(root)).toEqual(f.done.outputs)
    expect((await f.start()).refs).toEqual(f.expected)
    const lookup = {
      projectId,
      nodeId: f.root,
      action: 'restore',
      eventId: 'restore-request',
      expectedTaskId: f.done.task.taskId,
      expectedWaitRevision: f.done.task.waitRevision
    }
    // Simulate interruption after the durable flow.completed event, before ACK.
    f.saved.state = 'blocked'
    f.coordinator.store.reoccupy(f.saved, f.saved.scopeIds)
    f.coordinator.store.save(f.saved)
    const restored = await f.host.run({
      ...lookup,
      requestId: 'restore-outputs',
      traceId: 'restore',
      spanId: 'restore'
    })
    expect(restored.task.state).toBe('completed')
    expect(restored.refs).toEqual(f.expected)
    publishFlowAgentAccessPort({ run: f.host.run.bind(f.host) } as FlowAgentAccessPort)
    try {
      for (const clientId of ['cli', 'mcp']) {
        const replayed = await runFlowAgentRunOperation('flowAgent.run', lookup, {
          activeProjectId: () => projectId,
          clientId,
          diagnostics: { requestId: 'restored-' + clientId, traceId: 'cli-mcp', spanId: 'view' }
        })
        expect(replayed).toMatchObject({ refs: f.expected, outputs: f.done.outputs })
      }
    } finally {
      resetFlowAgentAccessPortForTest()
    }
    expect(f.requests).toHaveLength(2)
  })

  it('skips only officially skipped exits, deduplicates one version, rejects stale, internal and incomplete receipts', async () => {
    const f = await runMulti()
    const run = f.saved
    const graph = run.config.graph!
    const first = shapeId(other)
    graph.exits.push(first)
    expect(scopedExitRefs(run)).toEqual(f.expected)
    run.skippedNodeIds = [first]
    expect(scopedExitRefs(run)).toEqual([f.expected[1]])
    run.skippedNodeIds = []
    graph.exits.push(shapeId(internal))
    expect(() => scopedExitRefs(run)).toThrowError('AGENT_OUTPUT_UNVERIFIED')
    graph.exits.pop()
    run.loopIterations = { [first]: 2 }
    expect(() => scopedExitRefs(run)).toThrowError('AGENT_OUTPUT_UNVERIFIED')
    run.loopIterations = {}
    const delivery = run.stageDeliveries!.find((entry) => entry.nodeId === first)!
    delivery.stale = true
    expect(() => scopedExitRefs(run)).toThrowError('AGENT_OUTPUT_UNVERIFIED')
    delivery.stale = false
    const agentRef = run.children.find((child) => child.nodeId === shapeId(agent))!.outputs[0]
    for (const outputs of [[f.expected[1]], [...f.expected].reverse(), [agentRef, f.expected[1]]]) {
      run.outputs = outputs
      f.coordinator.store.save(run)
      await expect(f.start()).rejects.toMatchObject({ code: 'AGENT_OUTPUT_UNVERIFIED' })
    }
    expect(f.requests).toHaveLength(2)
  })
})
