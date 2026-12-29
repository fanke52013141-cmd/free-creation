import { expect, it } from 'vitest'
import { FlowGraphSchema } from '../src/shared/agent-flow/flow-graph'
import { compileFlowGraph } from '../src/shared/agent-flow/flow-graph-compiler'
import { flowRouteState, nextReadyNodes } from '../src/shared/agent-flow/flow-graph-router'
import type { StageEntryFacts } from '../src/shared/agent-flow/stage-contracts'

it.each([false, true])('F02 direct incoming edge is dead on its own false condition; same-port alternate still admits D, reversed=%s', (reversed) => {
  const cap = (nodeId: string) => ({ nodeId, title: nodeId, kind:'capability', capability:'text-pass@1',
    participation:'autonomous', goal:'forward fixture', completion:'fixed value' })
  const edge = (from: string, to: string) => ({ kind:'data',from:{nodeId:from,portId:'out-value'},
    to:{nodeId:to,portId:to === 'd' ? 'in-text' : 'in-value'} })
  const inputs = [{...edge('b','d'),condition:[{kind:'output-field',stageKey:'b',path:'text',op:'equals',value:'go'}]}, edge('c','d')]
  const graph = FlowGraphSchema.parse({schemaVersion:1,graphId:'f02-direct',name:'direct',goal:'no false skip',
    nodes:[cap('a'),cap('b'),cap('c'),{nodeId:'d',title:'d',kind:'agent',participation:'autonomous',
      modelDefinitionId:'isolated',allowedNodeIds:['a'],goal:'merge',completion:'receipt'}],
    entry:'a',exits:['d'],edges:[edge('a','b'),edge('a','c'),...(reversed ? inputs.reverse() : inputs)]})
  expect(compileFlowGraph(graph).runtimeErrors).toEqual([])
  const facts: StageEntryFacts = {deliveries:['a','b','c'].map(nodeId => ({nodeId,stageKey:nodeId,
    outputs:[{kind:'text',text:nodeId === 'b' ? 'not selected' : 'current'}],humanDecided:false})),reviews:[]}
  const delivered = new Set(['a','b','c'])
  const route = flowRouteState(graph,facts,delivered)
  const one = graph.edges.find(e => e.from.nodeId === 'b' && e.to.nodeId === 'd')!
  const other = graph.edges.find(e => e.from.nodeId === 'c' && e.to.nodeId === 'd')!
  expect(one.to.portId).toBe(other.to.portId)
  expect([route.edgeState(one),route.edgeState(other)]).toEqual(['dead','satisfied'])
  const result = nextReadyNodes(graph,facts,delivered)
  expect(result.ready).toEqual(['d'])
  expect(result.skipped).not.toContain('d')
})
