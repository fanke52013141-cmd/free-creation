// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import { StageDeliveryRecordSchema } from '../src/shared/agent-flow/stage-contracts'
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
  sendTool,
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
  it.each([false,true])('F08 two independent specialist exits complete in controlled order (reverse=%s)', async (reverse) => {
    const base = scopedGraph()
    const peer = 'qa-peer', peerTool='qa-peer-tool'
    const duplicate = <T>(item:T):T => JSON.parse(JSON.stringify(item).replaceAll(agent,peer).replaceAll(internal,peerTool))
    const graph = {
      ...base,
      budgets:{maxParallelTasks:2},
      nodes:[...base.nodes.filter(n=>n.nodeId!==sink),
        duplicate(base.nodes.find(n=>n.nodeId===agent)!),
        duplicate(base.nodes.find(n=>n.nodeId===internal)!)],
      edges:[...base.edges.filter(e=>e.to.nodeId!==sink),
        ...base.edges.filter(e=>e.to.nodeId===agent || e.to.nodeId===internal).map(duplicate)],
      exits:[agent,peer]
    }
    const first=shapeId(reverse?peer:agent)
    const firstTool=shapeId(reverse?peerTool:internal)
    const arrived=new Set<string>()
    const finished:string[]=[]
    const waitUntil = async (predicate:()=>boolean) => {
      const deadline=Date.now()+6000
      while(!predicate()){
        if(Date.now()>=deadline)throw new Error('F08_PARALLEL_BARRIER_TIMEOUT')
        await new Promise(resolve=>setTimeout(resolve,15))
      }
    }
    const f=await mount(graph,{scopedModel:sdk,respond:async(raw,response,index)=>{
      const decoded=JSON.parse(raw)
      const payload=JSON.parse(decoded.messages.find((m:{role:string})=>m.role==='user').content)
      if(!payload.receipts?.length){
        const target=payload.targets[0].nodeId as string
        arrived.add(target)
        await waitUntil(()=>arrived.size===2)
        sendTool(response,'execute_node',{targetNodeId:target},index)
      } else {
        const receipt=payload.receipts.at(-1)
        if(receipt.targetNodeId!==firstTool)
          await waitUntil(()=>(f.db.prepare('SELECT state FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=?')
            .get(projectId,first) as {state:string}|undefined)?.state==='completed')
        finished.push(receipt.targetNodeId)
        sendTool(response,'finish_task',{outputs:receipt.outputRefs},index)
      }
    }})
    const done=await f.submit()
    expect(done.task.state).toBe('completed')
    expect([...arrived].sort()).toEqual([shapeId(internal),shapeId(peerTool)].sort())
    expect(finished).toEqual([firstTool,shapeId(reverse?internal:peerTool)])
    const expected=[internal,peerTool].map(id=>f.observed.filter(entry=>entry.grant.command.targetNodeId===shapeId(id)))
    expect(expected.map(e=>e.length)).toEqual([1,1])
    const refs=expected.map(e=>e[0].receipt.outputRefs[0])
    expect(done.refs).toEqual(refs)
    const directory=f.closeForRestart()
    const reopened=await mount(graph,{scopedModel:sdk,resumeDirectory:directory})
    const replay=await reopened.start()
    expect(replay.task.state).toBe('completed')
    expect(replay.refs).toEqual(refs)
    expect(reopened.observed).toHaveLength(0)
    expect(reopened.requests).toHaveLength(0)
  },20000)

  it('F08 empty projection does not waive review or erase a previous formal delivery', async () => {
    const f = await runMulti()
    const run=f.saved
    const id=shapeId(other), child=run.children.find(c=>c.nodeId===id)!
    child.outputs=[]
    const official = run.stageDeliveries!.find(d=>d.taskId===child.taskId)!
    expect(StageDeliveryRecordSchema.safeParse(official).success).toBe(true)
    const invalid=StageDeliveryRecordSchema.safeParse({...official,outputRefs:[]})
    expect(invalid.success).toBe(false)
    if (!invalid.success) expect(invalid.error.issues.map(i=>i.path.join('.'))).toContain('outputRefs')
    expect(()=>scopedExitRefs(run)).toThrowError('AGENT_OUTPUT_UNVERIFIED')
    official.stale=true
    expect(()=>scopedExitRefs(run)).toThrowError('AGENT_OUTPUT_UNVERIFIED')
    official.stale=false
    run.stageDeliveries=run.stageDeliveries!.filter(d=>d.taskId!==child.taskId)
    expect(scopedExitRefs(run)).toEqual([f.expected[1]])
    run.reviews=[{nodeId:'review',requestId:'fixture',state:'rejected',responsibleNodeId:id,round:1}]
    expect(()=>scopedExitRefs(run)).toThrowError('AGENT_OUTPUT_UNVERIFIED')
    run.reviews=[]
    const last=run.children.find(c=>c.nodeId===shapeId(sink))!
    last.outputs=[]
    run.stageDeliveries=run.stageDeliveries!.filter(d=>d.taskId!==last.taskId)
    expect(()=>scopedExitRefs(run)).toThrowError('AGENT_OUTPUT_UNVERIFIED')
  })

  it('F08 wrong canonical reference for the same physical version is never silently deduplicated', async () => {
    const f=await runMulti()
    const a=f.saved.children.find(c=>c.nodeId===shapeId(other))!
    const b=f.saved.children.find(c=>c.nodeId===shapeId(sink))!
    const ref={...a.outputs[0],sourcePortId:'other-output'}
    b.outputs=[ref]
    f.saved.stageDeliveries!.find(d=>d.taskId===b.taskId)!.outputRefs=[ref]
    expect(()=>scopedExitRefs(f.saved)).toThrowError('AGENT_OUTPUT_UNVERIFIED')
  })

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
    const current=run.children.find(c=>c.nodeId===first)!
    const scope=current.effectiveInputPlan!.receipt.scope
    scope.round=2
    expect(()=>scopedExitRefs(run)).toThrowError('AGENT_OUTPUT_UNVERIFIED')
    scope.round=1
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
