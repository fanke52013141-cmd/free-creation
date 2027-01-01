// Explicit opt-in, isolated native transport. No real approval issued by this fixture.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { writeFileSync, realpathSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import type { BrowserWindow } from 'electron'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { startLocalAccessServer } from '../../../src/main/agent-access/server'
import { getDb } from '../../../src/main/store/db'
import { CoordinationStore } from '../../../src/main/agent-flow/coordination-store'
import { FlowGraphSchema } from '../../../src/shared/agent-flow/flow-graph'
import { compileFlowGraph } from '../../../src/shared/agent-flow/flow-graph-compiler'
import { makeParallelGraph, parallelScenarios, verifyParallelOrder } from './v2-parallel-scenario'
import { verifyD5ReadOnlyNative } from './d5-readonly-native'
import { verifyExtraRoutes,verifyExtraReopen,prepareExtraImageFixture } from './v2-extra-native'
import type { ParallelScenario } from './v2-parallel-scenario'
import type { FlowAgentView } from '../../../src/shared/agent-flow/desktop-tasks'

type Surface='GUI'|'CLI'|'MCP'
type Scenario='xor-left'|'xor-right'|'dead-three-hop'|ParallelScenario
type AccessWire={status:string;error?:{code:string};data?:{task?:FlowAgentView;refs?:unknown[];ok?:boolean;preview?:unknown;errors?:{code:string}[]}}
function graphFor(key: string, scenario: Scenario): {graph: ReturnType<typeof FlowGraphSchema.parse>;compiled:ReturnType<typeof compileFlowGraph>} {
  if(scenario==='parallel-forward'||scenario==='parallel-reverse')return makeParallelGraph(key)
  const id=(s:string):string=>key+'-'+s
  const cap=(n:string,capability='text-pass@1')=>({nodeId:id(n),title:n,kind:'capability',participation:'autonomous',capability,goal:'pass',completion:'one output'})
  const edge=(from:string,fromPort:string,to:string,toPort:string)=>({kind:'data',from:{nodeId:id(from),portId:fromPort},to:{nodeId:id(to),portId:toPort}})
  const dead=scenario==='dead-three-hop'
  const branch={...edge('a','out-value','b',dead?'in-text':'in-value'),condition:[{kind:'output-field',stageKey:id('a'),path:'text',op:'equals',value:'left'}]}
  const otherwise={...edge('a','out-value',dead?'e':'c','in-value'),otherwise:true}
  const graph=FlowGraphSchema.parse({schemaVersion:1,graphId:key,name:key,goal:'V2 isolated routing evidence',
    entry:id('a'),exits:dead?[id('d'),id('e')]:[id('join')],
    nodes:dead?[cap('a'),cap('b','image-gen@3'),cap('c','image-edit@2'),cap('d'),cap('e')]:
      [cap('a'),cap('b'),cap('c'),{nodeId:id('join'),title:'join',kind:'agent',participation:'autonomous',
        goal:'Run the assigned processor and complete with its fixed result',completion:'one output',
        modelDefinitionId:'agent-test-model',allowedNodeIds:[id('a')]}],
    edges:dead?[branch,otherwise,edge('b','out-image','c','in-image'),edge('c','out-image','d','in-value')]:
      [branch,otherwise,edge('b','out-value','join','in-text'),edge('c','out-value','join','in-text')]})
  return {graph,compiled:compileFlowGraph(graph)}
}
const nonce=():string=>Date.now()+':'+randomUUID()
export async function verifyV2Routes(win:BrowserWindow,projectId:string,directory:string,extra?:Awaited<ReturnType<typeof prepareExtraImageFixture>>,reopenExtra=false):Promise<unknown>{
  assert.equal(realpathSync(dirname(directory)),realpathSync(tmpdir()))
  assert.ok(basename(directory).startsWith('canvas-flow-agent-'))
  assert.equal(realpathSync(process.env.CANVAS_DATA_DIR!),realpathSync(directory))
  assert.equal(process.env.CANVAS_AGENT_PROBE_KEY,undefined)
  const endpoint=new URL(process.env.CANVAS_AGENT_FIXTURE_BASE_URL!)
  assert.equal(endpoint.hostname,'127.0.0.1')
  const cli=resolve('out','main','local-agent.js')
  const matrix: Record<string,unknown>[]=[]
  let negativePorts=0
  const local=await startLocalAccessServer({dataDirectory:directory,appVersion:'V2-isolated',activeProjectId:()=>projectId})
  const mcp=new Client({name:'v2-routing-readback',version:'1'},{capabilities:{}})
  const transport=new StdioClientTransport({command:process.execPath,args:[cli,'mcp','serve','--stdio','--profile','full','--data-dir',directory],env:{ELECTRON_RUN_AS_NODE:'1'},stderr:'pipe'})
  const call=async(surface:Exclude<Surface,'GUI'>,op:string,input:Record<string,unknown>):Promise<AccessWire>=>{
    const envelope={input,idempotencyKey:nonce()}
    if(surface==='MCP'){
      const wire=await mcp.callTool({name:op.replaceAll('.','_'),arguments:envelope},undefined,{timeout:90000})
      return wire.structuredContent as AccessWire
    }
    const file=join(directory,'v2-cli-'+randomUUID()+'.json')
    writeFileSync(file,JSON.stringify(envelope))
    try{
      const result=await promisify(execFile)(process.execPath,[cli,...op.split('.'),'--data-dir',directory,'--input-file',file],
        {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,timeout:90000,maxBuffer:1024*1024})
      return JSON.parse(result.stdout) as AccessWire
    } catch(error){
      const failure=error as {code?:number;stdout?:string}
      if(failure.code===2 && failure.stdout) return JSON.parse(failure.stdout) as AccessWire
      throw error
    } finally { unlinkSync(file) }
  }
  try {
    await mcp.connect(transport)
    if(reopenExtra){
      const original=await verifyExtraReopen(win,projectId,directory,call)
      if(process.env.CANVAS_D5_SUPPLEMENTAL==='1')await verifyD5ReadOnlyNative(win,projectId,directory,call,'reopen')
      return original
    }
    if(extra){
      await verifyExtraRoutes(win,projectId,directory,call,extra,entry=>{
        matrix.push(entry)
        writeFileSync(join(directory,'v2-routing-partial.json'),JSON.stringify(matrix,null,2))
      })
      assert.equal(matrix.length,6)
      if(process.env.CANVAS_D5_SUPPLEMENTAL==='1')await verifyD5ReadOnlyNative(win,projectId,directory,call,'execute')
      return {projectId,matrix,fixture:'isolated-autonomous-only',humanApproval:'not-performed'}
    }
    for (const scenario of ['dead-three-hop','xor-left','xor-right',...parallelScenarios] as Scenario[]) {
      for (const surface of ['GUI','CLI','MCP'] as Surface[]) {
        const key='v2-'+scenario+'-'+surface.toLowerCase()
        const {graph,compiled}=graphFor(key,scenario)
        assert.deepEqual(compiled.runtimeErrors,[])
        const a='shape:'+key+'-a', root=compiled.coordinatorNodeId
        await win.webContents.executeJavaScript(`(async()=>{
          const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor;
          const {createEdge}=await import('/src/canvas/graph.ts');
          const {ensureCanvasSaved}=await import('/src/canvas/flow-asset-actions.ts');
          for(const n of ${JSON.stringify(compiled.nodes)}){
            let config=JSON.parse(n.config);
            if(n.id===${JSON.stringify(a)}) config={...config,fallback:${JSON.stringify(scenario==='xor-left'?'left':'right')},valueType:'string'};
            if(n.id===${JSON.stringify(root)}) config={...config,modelDefinitionId:'agent-test-model'};
            editor.createShape({id:n.id,type:'node-card',x:n.x,y:n.y,props:{nodeType:n.type,title:n.title,text:n.text,config:JSON.stringify(config)}});
          }
          for(const e of ${JSON.stringify(compiled.edges)}) if(!createEdge(editor,{shapeId:e.from.nodeId,portId:e.from.portId},{shapeId:e.to.nodeId,portId:e.to.portId}))throw Error('EDGE_NOT_CREATED');
          await ensureCanvasSaved(); const b=editor.getShapePageBounds(${JSON.stringify(root)}); if(!b)throw Error('ROOT_MISSING'); editor.zoomToBounds(b,{inset:20});
        })()`)
        const initial={projectId,nodeId:root,action:'start'}
        const isParallel = scenario==='parallel-forward' || scenario==='parallel-reverse'
        const node=(n:string):string=>'shape:'+key+'-'+n
        const firstSide=scenario==='parallel-forward'?'left':'right'
        const secondSide=firstSide==='left'?'right':'left'
        let firstCommittedBeforeSecond=false, observationError:unknown
        const barrier=isParallel ? setInterval(()=>{
          try {
            if (firstCommittedBeforeSecond || observationError) return
            const state=(side:string):unknown=>(getDb().prepare('SELECT state FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=? ORDER BY rowid DESC LIMIT 1').get(projectId,node(side)) as {state:string}|undefined)?.state
            if (state(firstSide)!=='completed') return
            assert.ok(state(secondSide) && state(secondSide)!=='completed','V2_OVERLAP_REQUIRED')
            writeFileSync(join(directory,key+'-first-committed'),firstSide,{flag:'wx'})
            firstCommittedBeforeSecond=true
          } catch(error){ observationError=error }
        },25):undefined
        try {
        if(surface==='GUI') {
          await win.webContents.executeJavaScript(`(async()=>{for(let i=0;i<100;i++){const b=document.querySelector('[data-node-id="${root}"] .node-standard-primary');if(b&&!b.disabled){b.click();return}await new Promise(r=>setTimeout(r,80))}throw Error('ROOT_BUTTON_UNAVAILABLE')})()`)
        } else {
          const result=await call(surface,'flowAgent.run',initial)
          assert.equal(result.status,'completed',result.error?.code)
          assert.equal(result.data?.task?.state,'completed',result.data?.task?.code)
        }
        const task=await win.webContents.executeJavaScript(`(async()=>{for(let i=0;i<650;i++){
          const reply=await window.api.inspectFlowAgent(${JSON.stringify({projectId,nodeId:root})});
          if(!reply.ok)throw Error(reply.error.code);
          if(reply.data?.state==='completed')return reply.data;
          if(reply.data&&['failed','blocked','waiting','unknown'].includes(reply.data.state))throw Error(reply.data.code||reply.data.state);
          await new Promise(r=>setTimeout(r,120))}throw Error('ROOT_TIMEOUT')})()`) as FlowAgentView
        const run=new CoordinationStore(getDb()).byTask(projectId,task.taskId)!
        const children=run.children.map(c=>c.nodeId)
        const skips=(run.skippedNodeIds||[]).slice().sort()
        const expected=(isParallel?['a','left','right']:scenario==='dead-three-hop'?['a','e']:['a',scenario==='xor-left'?'b':'c','join']).map(node)
        const excluded=(isParallel?[]:scenario==='dead-three-hop'?['b','c','d']:[scenario==='xor-left'?'c':'b']).map(node).sort()
        if(isParallel)assert.deepEqual([...children].sort(),[...expected].sort())
        else assert.deepEqual(children,expected)
        assert.deepEqual(skips,excluded)
        for(const n of excluded)assert.equal((getDb().prepare('SELECT count(*) AS n FROM flow_commands WHERE project_id=? AND target_node_id=?').get(projectId,n) as {n:number}).n,0)
        assert.ok(run.outputs.length>0)
        if(isParallel){
          if(observationError) throw observationError
          assert.ok(firstCommittedBeforeSecond,'V2_NO_DURABLE_FIRST_FINISH')
          verifyParallelOrder(run,key)
          for(const side of ['left','right'])assert.equal((getDb().prepare('SELECT count(*) AS n FROM flow_commands WHERE project_id=? AND target_node_id=?').get(projectId,node('tool-'+side)) as {n:number}).n,1)
        } else assert.deepEqual(run.outputs,run.children.at(-1)?.outputs)
        const count=():number=>(getDb().prepare('SELECT count(*) AS n FROM flow_commands WHERE project_id=?').get(projectId) as {n:number}).n
        const beforeReconcile=count()
        for(const s of ['CLI','MCP'] as const){
          const result=await call(s,'flowAgent.run',{...initial,action:'reconcile',eventId:randomUUID(),expectedTaskId:task.taskId,expectedWaitRevision:task.waitRevision})
          assert.equal(result.status,'completed',result.error?.code)
          assert.equal(result.data?.task?.taskId,task.taskId)
          assert.deepEqual(result.data?.refs,run.outputs)
        }
        assert.deepEqual(new CoordinationStore(getDb()).byTask(projectId,task.taskId)!.children,run.children)
        assert.equal(count(),beforeReconcile)
        matrix.push({surface,scenario,taskId:task.taskId,children,skips,exit:run.outputs,...(isParallel?{observedFirst:firstSide,observedSecond:secondSide,firstCommittedBeforeSecond,declaredOrder:['left','right'],toolCommandCounts:[1,1]}:{}),excludedCommandCount:0,reconciled:['CLI','MCP']})
        writeFileSync(join(directory,'v2-routing-partial.json'),JSON.stringify(matrix,null,2))
        if(scenario==='dead-three-hop' && surface==='GUI'){
          const bad=structuredClone(graph);bad.edges[0].to.portId='not-a-port'
          const counts=():number[]=>['flow_builds','flow_commands'].map(table=>(getDb().prepare('SELECT count(*) AS n FROM '+table+' WHERE project_id=?').get(projectId) as {n:number}).n)
          const before=counts()
          for(const s of ['CLI','MCP'] as const){
            const result=await call(s,'flowGraph.propose',{projectId,graph:bad})
            assert.equal(result.status,'completed',result.error?.code)
            assert.equal(result.data?.ok,false)
            assert.equal(result.data?.preview,null)
            assert.ok(result.data?.errors?.some(err=>err.code==='PORT_NOT_FOUND'))
            assert.deepEqual(counts(),before)
            negativePorts++
          }
        }
        } finally {if(barrier) clearInterval(barrier)}
      }
    }
    assert.equal(matrix.length,15)
    assert.equal(negativePorts,2)
    return {projectId,matrix,e7WrongPortCount:negativePorts,e7WrongPortPreview:'CLI + MCP rejected; not full recipient/authority E7',
      missing:['cross-round skip, rework + empty via native surfaces','real human approval (never simulated)']}
  } finally {await mcp.close();await transport.close();local.close()}
}
