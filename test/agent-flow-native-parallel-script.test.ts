// @vitest-environment jsdom
// Exercise exactly the graph and deterministic model used by the Windows harness.
// Real SQLite, SDK over loopback HTTP and renderer executor. Only the canvas/IPC
// plumbing is a fixture here: this test alone never signs a desktop row.
import { beforeEach, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { makeParallelGraph, verifyParallelOrder } from './harness/agent-flow/v2-parallel-scenario'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import { mount, projectId, sendTool, shapeId, useNodeFetchAbortSignals } from './helpers/agent-flow-minimum-input-fixture'

beforeEach(useNodeFetchAbortSignals)
const require=createRequire(import.meta.url)
it.each(['forward','reverse'])('two native-script specialists await each other and the durable first task (%s)',async order=>{
  const key='v2-parallel-'+order+'-gui'
  const {graph,compiled}=makeParallelGraph(key)
  expect(compiled.runtimeErrors).toEqual([])
  const sdk=(url:string,assets:ConstructorParameters<typeof AgentSdkModel>[2],taskId:string):AgentSdkModel=>{
    const transport=createScopedAgentFetchTransport(f=>createOpenAICompatible({name:'fixture-local',baseURL:url,fetch:f}).chatModel('fixture'),fetch)
    return new AgentSdkModel(transport.model,projectId,assets,{traceId:'parallel-native-qa',taskId},undefined,transport)
  }
  const first=order==='forward'?'left':'right',slow=order==='forward'?'right':'left'
  const f=await mount(graph,{scopedModel:sdk,respond:async(raw,res,index)=>{
    const input=JSON.parse(JSON.parse(raw).messages.find((m:{role:string})=>m.role==='user').content)
    const decision=await decide(input)
    if(!decision)throw Error('UNEXPECTED_NATIVE_FIXTURE_TARGET')
    sendTool(res,decision.name,decision.args,index)
  }})
  const decide=require('../scripts/foundation-v2/parallel-native-fixture.cjs').createParallelFixture(f.directory,8000)
  const a=f.card(shapeId(key+'-a'))
  a.props.config=JSON.stringify({...JSON.parse(a.props.config),fallback:'right',valueType:'string'})
  let witnessed=false
  const query=f.db.prepare('SELECT state FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=? ORDER BY rowid DESC LIMIT 1')
  const state=(side:string):string|undefined=>(query.get(projectId,shapeId(key+'-'+side)) as {state:string}|undefined)?.state
  const timer=setInterval(()=>{
    if(!witnessed && state(first)==='completed' && state(slow) && state(slow)!=='completed'){
      writeFileSync(join(f.directory,key+'-first-committed'),first,{flag:'wx'})
      witnessed=true
    }
  },15)
  try {
    const reply=await f.start()
    expect(reply.task.state,reply.task.code).toBe('completed')
    expect(witnessed).toBe(true)
    const run=f.coordinator.store.latest(projectId,f.root)!
    verifyParallelOrder(run,key)
    expect(reply.refs).toEqual(run.outputs)
    expect(['left','right'].map(s=>f.observed.filter(e=>e.grant.command.targetNodeId===shapeId(key+'-tool-'+s)).length)).toEqual([1,1])
  } finally { clearInterval(timer) }
},30000)
