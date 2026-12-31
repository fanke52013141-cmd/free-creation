// @vitest-environment jsdom
import { expect,it } from 'vitest'
import { createTLStore, Editor, createShapeId, defaultBindingUtils, defaultTools } from 'tldraw'
import { NodeCardUtil,type NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { deriveGraph, createEdge } from '@renderer/canvas/graph'
import { commitProjectedRebinding } from '@renderer/composite/projected-rebinding'
import { registerAllNodeTypes } from './helpers/registerNodes'
import type { CompositeManifest } from '@shared/composite/manifest'
import { createProject, saveProjectAsync, openProject,projectJsonPath } from '../src/main/store/projects.repo'
import { publishCompositeVersion } from '../src/main/store/composite.repo'
import { closeDb,getDb } from '../src/main/store/db'
import { mkdtempSync, mkdirSync, rmdirSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
registerAllNodeTypes()

it.each(['failure','net-zero-failure','success','lost-reply','superseded-binding','incident-edge-change','project-switch'] as const)('projection experiment real editor + SQLite + write / %s',async mode=>{
 const oldData=process.env.CANVAS_DATA_DIR,dir=mkdtempSync(join(tmpdir(),'isolated-projection-experiment-'));process.env.CANVAS_DATA_DIR=dir
 const utils=[NodeCardUtil,CarrierArrowUtil],editor=new Editor({store:createTLStore({shapeUtils:utils,bindingUtils:defaultBindingUtils}),shapeUtils:utils,bindingUtils:defaultBindingUtils,tools:defaultTools,initialState:'select',getContainer:()=>document.createElement('div')})
 try {
  const p=createProject('synthetic original'),id=createShapeId('upgrade'),userNode=createShapeId('concurrent-user-node'),cap='projection-fixture'
  const one:CompositeManifest={schemaVersion:1,runtimeVersion:2,capabilityId:cap,version:'1.0',name:'fixture',inputs:[],outputs:[{id:'x',label:'Result',type:'text',required:true,cardinality:'one',source:{nodeId:'n1',portId:'out-text'}}],graph:{nodes:[{id:'n1',nodeType:'text',title:'fixture',text:'fixture',contractVersion:3,dx:0,dy:0,w:340,h:260,ports:[{id:'out-text',name:'文本',dir:'out',type:'text',required:true,cardinality:'one'}]}],edges:[]},dependencies:[{kind:'node',id:'text',contractVersion:3}]}
  const two={...one,version:'2.0'},three={...one,version:'3.0'},a=(await publishCompositeVersion(one)).record,b=(await publishCompositeVersion(two)).record,c=(await publishCompositeVersion(three)).record
  const cfg=(r:typeof a)=>JSON.stringify({capabilityId:cap,version:r.version,contentHash:r.contentHash})
  editor.createShape({id,type:'node-card',props:{nodeType:'composite',title:'old',config:cfg(a)},meta:{compositeManifest:one,nodeResult:'historical result'}} as never)
  editor.markHistoryStoppingPoint('baseline')
  const shape=()=>editor.getShape<NodeCardShape>(id)!,readVersion=()=>JSON.parse(shape().props.config).version
  const save=async(v:number)=>saveProjectAsync({id:p.id,expectedGraphVersion:v,tldrawSnapshot:editor.store.getStoreSnapshot('document'),graph:deriveGraph(editor)})
  const version=(await save(0))!.graphVersion,path=projectJsonPath(p.id), originalBytes=readFileSync(path)
  let owner=true,calls=0
  const result=await commitProjectedRebinding(editor,id,two,b.contentHash,version,{
   ownsCanvas:v=>owner&&v===version,
   async persist(projected){
    calls++;expect(projected.version).toBe(version);expect(readVersion()).toBe('1.0')
    expect(JSON.parse((projected.snapshot.store[id] as NodeCardShape).props.config).version).toBe('2.0')
    expect(JSON.parse(projected.graph.nodes.find(n=>n.id===id)!.params.config as string).version).toBe('2.0')
    const deny=path+'.tmp';if(mode==='failure'||mode==='net-zero-failure')mkdirSync(deny)
    // Storage owns its projected graph while the real editor remains version 1.
    const pending=saveProjectAsync({id:p.id,expectedGraphVersion:version,tldrawSnapshot:projected.snapshot,graph:projected.graph})
    editor.updateShape({id,type:'node-card',props:{title:'independent title'}});editor.markHistoryStoppingPoint('user-title')
    editor.updateShape({id,type:'node-card',x:92,y:101});editor.markHistoryStoppingPoint('user-move')
    editor.createShape({id:userNode,type:'node-card',x:500,props:{nodeType:'text',title:'independent node'}} as never);editor.markHistoryStoppingPoint('user-new')
    if(mode==='net-zero-failure'){editor.deleteShapes([userNode]);editor.markHistoryStoppingPoint('user-deleted')}
    if(mode==='incident-edge-change')expect(createEdge(editor,{shapeId:id,portId:'out-x'},{shapeId:userNode,portId:'in-text'})).toBe(true)
    if(mode==='superseded-binding'){editor.updateShape({id,type:'node-card',props:{config:cfg(c)},meta:{compositeManifest:three}} as never);editor.markHistoryStoppingPoint('other binding')}
    if(mode==='project-switch')owner=false
    try {const receipt=await pending;if(!receipt)throw Error('no save');if(mode==='lost-reply')throw Error('response lost');return receipt}
    finally{if(mode==='failure'||mode==='net-zero-failure')rmdirSync(deny)}
   }
  })
  expect(calls).toBe(1);expect(shape().props.title).toBe('independent title');expect([shape().x,shape().y]).toEqual([92,101]);expect(Boolean(editor.getShape(userNode))).toBe(mode!=='net-zero-failure')
  if(mode==='failure'||mode==='net-zero-failure'){
   expect(result).toEqual({status:'unknown',reason:'reply-lost'});expect(readVersion()).toBe('1.0');expect(readFileSync(path)).toEqual(originalBytes)
   expect(getDb().prepare('SELECT graph_version FROM projects WHERE id=?').get(p.id)).toEqual({graph_version:version})
   if(mode==='net-zero-failure'){editor.undo();expect(editor.getShape(userNode)).toBeTruthy();expect(readVersion()).toBe('1.0');expect(shape().meta.nodeResult).toBe('historical result')}
   editor.undo();expect(editor.getShape(userNode)).toBeUndefined();expect(readVersion()).toBe('1.0')
   editor.undo();expect(shape().x).toBe(0);expect(readVersion()).toBe('1.0')
   editor.undo();expect(shape().props.title).toBe('old');expect(readVersion()).toBe('1.0')
   editor.redo();expect(shape().props.title).toBe('independent title');expect(readVersion()).toBe('1.0')
   editor.redo();expect([shape().x,shape().y]).toEqual([92,101]);expect(readVersion()).toBe('1.0')
   editor.redo();expect(editor.getShape(userNode)).toBeTruthy();expect(readVersion()).toBe('1.0')
   if(mode==='net-zero-failure'){editor.redo();expect(editor.getShape(userNode)).toBeUndefined();expect(readVersion()).toBe('1.0')}
   expect(shape().meta.nodeResult).toBe('historical result')
  }else if(mode==='success'){
   expect(result.status).toBe('completed');expect(readVersion()).toBe('2.0');expect(openProject(p.id)?.meta.graphVersion).toBe(version+1)
   // Explicit following sync mimics the proposed SaveCoordinator's preserved
   // dirty-document pass; the experiment does not implement that coordinator yet.
   expect((await save(version+1))?.graphVersion).toBe(version+2);closeDb()
   const final=openProject(p.id)!;expect(final.nodes.find(n=>n.id===id)?.title).toBe('independent title');expect(final.nodes.some(n=>n.id===userNode)).toBe(true)
   editor.undo();expect(readVersion()).toBe('1.0');expect(shape().meta.nodeResult).toBe('historical result');expect(shape().props.title).toBe('independent title');expect([shape().x,shape().y]).toEqual([92,101]);expect(editor.getShape(userNode)).toBeTruthy()
   editor.redo();expect(readVersion()).toBe('2.0');expect(shape().meta.nodeResult).toBe('');expect(editor.getShape(userNode)).toBeTruthy()
  }else{
   expect(result.status).toBe('unknown');if(mode==='incident-edge-change')expect(deriveGraph(editor).edges.some(e=>e.from.nodeId===id&&e.to.nodeId===userNode)).toBe(true);expect(readVersion()).toBe(mode==='superseded-binding'?'3.0':'1.0');closeDb();const durable=openProject(p.id)!
   expect(durable.meta.graphVersion).toBe(version+1);expect(JSON.parse(durable.nodes.find(n=>n.id===id)!.params.config as string).version).toBe('2.0')
  }
 }finally{editor.dispose();closeDb();if(oldData===undefined)delete process.env.CANVAS_DATA_DIR;else process.env.CANVAS_DATA_DIR=oldData;rmSync(dir,{recursive:true,force:true})}
},60000)
