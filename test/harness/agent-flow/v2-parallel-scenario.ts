// Native-only deterministic graph. Two real specialists own separate text
// tools, share a source, and must deliver in the declared [left,right] order.
import assert from 'node:assert/strict'
import { FlowGraphSchema } from '../../../src/shared/agent-flow/flow-graph'
import { compileFlowGraph } from '../../../src/shared/agent-flow/flow-graph-compiler'
export const parallelScenarios = ['parallel-forward','parallel-reverse'] as const
export type ParallelScenario = typeof parallelScenarios[number]
export function makeParallelGraph(key:string):{graph:ReturnType<typeof FlowGraphSchema.parse>;compiled:ReturnType<typeof compileFlowGraph>}{
  const id=(s:string):string=>key+'-'+s
  const node=(name:string,kind:string,config:object):object=>({nodeId:id(name),title:name,kind,
    goal:'Use the single assigned processor',completion:'deliver its one text result',participation:'autonomous',...config})
  const edge=(to:string,toPort:string):object=>({kind:'data',from:{nodeId:id('a'),portId:'out-value'},to:{nodeId:id(to),portId:toPort}})
  const sides=['left','right']
  const graph=FlowGraphSchema.parse({schemaVersion:1,inputProtocol:'scoped-v2',budgets:{maxParallelTasks:2},
    graphId:key,name:key,goal:'Two independent, ordered business outputs',entry:id('a'),exits:sides.map(id),
    nodes:[node('a','capability',{capability:'text-pass@1',scopedInputs:{budgetBytes:1024,selectors:[]}}),...sides.flatMap(side=>{
      const t='tool-'+side
      const field={sourceStageKey:id('a'),sourcePortId:'out-value',required:true,path:'text',as:'text'}
      return [node(side,'agent',{modelDefinitionId:'agent-test-model',allowedNodeIds:[id(t)],
        scopedInputs:{budgetBytes:2048,requestBudgetBytes:32768,selectors:[
          {...field,consumer:{kind:'model'}},{...field,consumer:{kind:'tool',nodeId:id(t),targetPortId:'in-value'}}]}}),
      node(t,'capability',{capability:'text-pass@1',toolOf:id(side)})]
    })],
    edges:sides.flatMap(s=>[edge(s,'in-text'),edge('tool-'+s,'in-value')])})
  return {graph,compiled:compileFlowGraph(graph)}
}

export function verifyParallelOrder(run: import('../../../src/main/agent-flow/coordination-store').CoordinationRun,key:string): void {
  const ids=['left','right'].map(side=>'shape:'+key+'-'+side)
  const children=ids.map(id=>run.children.filter(c=>c.nodeId===id))
  assert.deepEqual(children.map(c=>c.length),[1,1])
  assert.ok(children.every(([c])=>c.state==='completed' && c.outputs.length===1 && !c.adoptionPending))
  const refs=children.map(([c])=>c.outputs[0])
  assert.notEqual(refs[0].versionId,refs[1].versionId)
  assert.deepEqual(run.outputs,refs)
}
