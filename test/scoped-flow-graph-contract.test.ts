import { describe, expect, it } from 'vitest'
import { FlowGraphSchema, validateFlowGraph, type FlowGraph } from '../src/shared/agent-flow/flow-graph'
import { flowBusinessGraph } from '../src/shared/agent-flow/scoped-graph-contract'
import { compileFlowGraph, canvasNodeId } from '../src/shared/agent-flow/flow-graph-compiler'
import { isFlowComplete, nextReadyNodes } from '../src/shared/agent-flow/flow-graph-router'
import { AgentNodeConfigSchema } from '../src/shared/agent-flow/node-contracts'

function fixture(): FlowGraph {
  return FlowGraphSchema.parse({
    schemaVersion: 1, inputProtocol: 'scoped-v2', graphId: 'scoped-graph', name: '人机任务', goal: '固定输入的流程',
    entry: 'source', exits: ['end'], budgets: { maxSteps: 3, maxActiveMs: 600000, maxLoopIterations: 8 },
    nodes: [
      { nodeId: 'source', title: '想法', kind: 'human-task', participation: 'human', goal: '想法', completion: '交付',
        scopedInputs: { selectors: [], budgetBytes: 0 } },
      { nodeId: 'agent', title: '专业助手', kind: 'agent', participation: 'autonomous', goal: '加工', completion: '交付',
        modelDefinitionId: 'model-a', allowedNodeIds: ['private-tool'], scopedInputs: { budgetBytes: 8192, requestBudgetBytes: 65536, selectors: [
          {sourceStageKey: 'source', sourcePortId: 'out-text', path: '', required: true, consumer: {kind:'model'}},
          {sourceStageKey: 'source', sourcePortId: 'out-text', path: '', required: true, consumer: {kind:'tool',nodeId:'private-tool',targetPortId:'in-value'}}
        ] } },
      { nodeId: 'private-tool', title: '内部工具', kind: 'capability', participation: 'autonomous', capability: 'text-pass@1', goal: '处理', completion: '提交工具回执', toolOf: 'agent' },
      { nodeId: 'end', title: '接收', kind: 'human-task', participation: 'human', goal: '确认交付', completion: '交付',
        scopedInputs: { budgetBytes: 8192, selectors: [
          {sourceStageKey:'agent',sourcePortId:'out-text',path:'',required:true,consumer:{kind:'human',nodeId:'end',targetPortId:'in-text'}}
        ] } }
    ],
    edges: [
      { kind:'data',from:{nodeId:'source',portId:'out-text'},to:{nodeId:'agent',portId:'in-text'} },
      { kind:'data',from:{nodeId:'source',portId:'out-text'},to:{nodeId:'private-tool',portId:'in-value'} },
      { kind:'data',from:{nodeId:'agent',portId:'out-text'},to:{nodeId:'end',portId:'in-text'} }
    ]
  })
}

describe('scoped FlowGraph declaration', () => {
  it('retains a real tool carrier on canvas but excludes it from business routing and step admission', () => {
    const g = fixture()
    expect(validateFlowGraph(g)).toEqual({ ok: true })
    expect(flowBusinessGraph(g).nodes.map((n) => n.nodeId)).toEqual(['source','agent','end'])
    expect(nextReadyNodes(g, { deliveries: [], reviews: [] }, new Set(['source'])).ready).toEqual(['agent'])
    expect(nextReadyNodes(g, { deliveries: [], reviews: [] }, new Set(['source','agent'])).ready).toEqual(['end'])
    expect(isFlowComplete(g, { deliveries: [], reviews: [] }, new Set(['source','agent','end']))).toBe(true)
    const compiled = compileFlowGraph(g)
    expect(compiled.nodes.some((n) => n.id === canvasNodeId('private-tool'))).toBe(true)
    const coord = compiled.nodes.find((n) => n.id === compiled.coordinatorNodeId)!
    const config = AgentNodeConfigSchema.parse(JSON.parse(coord.config))
    const agent = config.graph!.nodes.find((n) => n.nodeId === canvasNodeId('agent'))!
    expect(agent.scopedInputs!.selectors[1]).toMatchObject({ sourceStageKey: canvasNodeId('source'),
      sourcePortId: 'out-text', consumer:{kind:'tool',nodeId:canvasNodeId('private-tool'),targetPortId:'in-value'} })
    expect(config.graph!.nodes.find((n) => n.nodeId === canvasNodeId('private-tool'))!.toolOf).toBe(canvasNodeId('agent'))
  })
  it('proves a required source on an explicitly unconditional all-join without weakening alternative routes', () => {
    const makeJoin = (): FlowGraph => {
      const g = fixture()
      const end = g.nodes.find((n) => n.nodeId === 'end')!
      end.joinPolicy = 'all'
      g.edges.push({ kind: 'data', from: { nodeId: 'source', portId: 'out-text' },
        to: { nodeId: 'end', portId: 'in-text' } })
      return g
    }
    const g = makeJoin()
    expect(validateFlowGraph(g)).toEqual({ ok: true })
    expect(nextReadyNodes(g, { deliveries: [], reviews: [] }, new Set(['source'])).ready).toEqual(['agent'])
    expect(nextReadyNodes(g, { deliveries: [], reviews: [] }, new Set(['source', 'agent'])).ready).toEqual(['end'])
    const any = makeJoin()
    any.nodes.find((n) => n.nodeId === 'end')!.joinPolicy = 'any'
    expect(validateFlowGraph(any)).toMatchObject({ ok: false, errors: expect.arrayContaining([
      expect.objectContaining({ code: 'REQUIRED_SELECTOR_UNREACHABLE', nodeId: 'end' })
    ]) })
    const conditional = makeJoin()
    conditional.edges.find((e) => e.from.nodeId === 'source' && e.to.nodeId === 'agent')!.condition =
      [{ kind: 'output-field', stageKey: 'source', path: 'text', op: 'exists' }]
    expect(validateFlowGraph(conditional)).toMatchObject({ ok: false, errors: expect.arrayContaining([
      expect.objectContaining({ code: 'REQUIRED_SELECTOR_UNREACHABLE', nodeId: 'end' })
    ]) })
    const loop = makeJoin()
    loop.nodes.find((n) => n.nodeId === 'agent')!.loop = { maxIterations: 2,
      exitCondition: [{ kind: 'output-field', stageKey: 'agent', path: 'text', op: 'exists' }] }
    loop.budgets.maxSteps = 4
    expect(validateFlowGraph(loop)).toMatchObject({ ok: false, errors: expect.arrayContaining([
      expect.objectContaining({ code: 'REQUIRED_SELECTOR_UNREACHABLE', nodeId: 'end' })
    ]) })
  })
  it('rejects missing opt-in, mixed legacy and scoped inputs, and implicit tool permissions', () => {
    const legacy = fixture()
    delete legacy.inputProtocol
    expect(FlowGraphSchema.safeParse(legacy).success).toBe(false)
    const mixed = fixture()
    mixed.nodes[1].inputs = {selectors:[{sourceStageKey:'source',path:'',required:true}],budgetBytes:1024}
    expect(FlowGraphSchema.safeParse(mixed).success).toBe(false)
    const implicit = fixture()
    delete implicit.nodes[1].allowedNodeIds
    expect(FlowGraphSchema.safeParse(implicit).success).toBe(false)
  })
  it('rejects selecting an unconnected port, different consumer, or a private tool as a business source', () => {
    for (const mutate of [
      (g: FlowGraph) => {g.nodes[1].scopedInputs!.selectors[0].sourcePortId='out-json'},
      (g: FlowGraph) => {g.nodes[1].scopedInputs!.selectors[1].consumer={kind:'tool',nodeId:'end',targetPortId:'in-text'}},
      (g: FlowGraph) => {g.nodes[3].scopedInputs!.selectors[0].sourceStageKey='private-tool'}
    ]) {
      const g = fixture()
      mutate(g)
      expect(FlowGraphSchema.safeParse(g).success).toBe(false)
    }
  })
  it('rejects using a tool as a flow exit or adding private tool output edges', () => {
    const g=fixture();g.exits=['private-tool']
    expect(FlowGraphSchema.safeParse(g).success).toBe(false)
    const edges=fixture();edges.edges.push({kind:'data',from:{nodeId:'private-tool',portId:'out-value'},to:{nodeId:'end',portId:'in-text'}})
    expect(FlowGraphSchema.safeParse(edges).success).toBe(false)
  })
  it('observations authorize only a declared private tool output, never broad business data', () => {
    const g=fixture()
    g.nodes[1].scopedInputs!.observations=[{toolNodeId:'private-tool',sourcePortId:'out-value',path:'',required:true,as:'text'}]
    expect(FlowGraphSchema.safeParse(g).success).toBe(true)
    expect(validateFlowGraph(g)).toEqual({ok:true})
    const compiled=compileFlowGraph(g)
    const coord=AgentNodeConfigSchema.parse(JSON.parse(compiled.nodes.find((n)=>n.id===compiled.coordinatorNodeId)!.config))
    expect(coord.graph!.nodes.find((n)=>n.nodeId===canvasNodeId('agent'))!.scopedInputs!.observations![0].toolNodeId).toBe(canvasNodeId('private-tool'))
    g.nodes[1].scopedInputs!.observations![0].sourcePortId='out-not-a-port'
    expect(validateFlowGraph(g)).toMatchObject({ok:false,errors:[{code:'PORT_NOT_FOUND'}]})
    g.nodes[1].scopedInputs!.observations![0].toolNodeId='source'
    expect(FlowGraphSchema.safeParse(g).success).toBe(false)
  })

})
