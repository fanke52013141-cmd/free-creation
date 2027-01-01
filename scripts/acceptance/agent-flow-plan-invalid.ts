import assert from 'node:assert/strict'
import type {FlowGraph} from '../../src/shared/agent-flow/flow-graph'
import {admitFlowPlan as admit} from '../../src/shared/agent-flow/flow-plan-admission'
import type {PlanAdmissionScope} from '../../src/shared/agent-flow/plan-proposal-preflight'
/** Faults are injected after the planner and before any persistence, from the actual valid graph. */
export function checkInvalidDrafts(raw:FlowGraph,scope:PlanAdmissionScope): void{
 function check(name:string, mutate:(g:FlowGraph)=>void, expected:string[], custom:PlanAdmissionScope=scope): void{
   const graph=structuredClone(raw);mutate(graph)
   const r=admit(graph,custom)
   assert.equal(r.ok,false,name+' incorrectly accepted')
   if(r.ok)throw Error(name)
   assert.ok(r.issues.some(x=>expected.includes(x.code) && (x.nodeId || x.path)),name+' must locate offending step / limit: '+JSON.stringify(r.issues))
   console.log('PASS E26 '+name+': '+r.issues.map(x=>x.code+'@'+(x.nodeId||x.path||'?')).join(','))
 }
 check('unknown capability',g=>{g.nodes.find(n=>n.nodeId==='scene')!.capability='unregistered@1'},['FLOW_PLAN_CAPABILITY_NOT_ALLOWED','FLOW_PLAN_SCHEMA'])
 check('invalid target port',g=>{g.edges.find(e=>'to' in e && typeof e.to==='object' && e.to.nodeId==='board')!.to={nodeId:'board',portId:'in-absent'}},['PORT_NOT_FOUND','FLOW_PLAN_SCHEMA'])
 check('removed input source',g=>{g.nodes.find(n=>n.nodeId==='board')!.scopedInputs!.selectors=[]},['FLOW_PLAN_INPUT_SOURCE_MISSING','FLOW_PLAN_SCHEMA'])
 check('unbounded cycle',g=>{g.edges.push({kind:'data',from:{nodeId:'board',portId:'out-json'},to:{nodeId:'script',portId:'in-json'}});g.nodes.find(n=>n.nodeId==='script')!.scopedInputs!.selectors.push({sourceStageKey:'board',sourcePortId:'out-json',path:'shots',as:'text',consumer:{kind:'model'},required:true})},['CYCLE_WITHOUT_LOOP','LOOP_BODY_INVALID'])
 check('exceeded budget',()=>{},['FLOW_PLAN_BUDGET_EXCEEDED'],{...scope,maxSteps:1})
}
