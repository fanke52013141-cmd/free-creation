// @vitest-environment jsdom
// Real editor, actual document listener and save coordinator, actual SQLite/fs
// save. The isolated host constructs the same candidate snapshot / acknowledged
// baseline as CanvasEditor. This is a local repository test, not native UI.
import { expect, it, vi } from 'vitest'
import { createTLStore, Editor, createShapeId, defaultBindingUtils, defaultTools } from 'tldraw'
import { NodeCardUtil, type NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { deriveGraph } from '@renderer/canvas/graph'
import { CanvasSaveSession } from '@renderer/canvas/canvas-save-session'
import { commitProjectedRebinding, type RebindingProjection } from '@renderer/composite/projected-rebinding'
import { useSaveCoordinator, waitForCanvasCommit } from '@renderer/stores/save-coordinator'
import { stableInputJson } from '@shared/engine/input-fingerprint'
import { registerAllNodeTypes } from './helpers/registerNodes'
import type { CompositeManifest } from '@shared/composite/manifest'
import { createProject, saveProjectAsync, openProject } from '../src/main/store/projects.repo'
import { publishCompositeVersion } from '../src/main/store/composite.repo'
import { closeDb, getDb } from '../src/main/store/db'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
registerAllNodeTypes()
it.each(['unchanged','independent-title','net-zero-across-frames'] as const)('V07 real projection save count / %s',async mode=>{
 const oldData=process.env.CANVAS_DATA_DIR,dir=mkdtempSync(join(tmpdir(),'projection-count-'));process.env.CANVAS_DATA_DIR=dir
 const utils=[NodeCardUtil,CarrierArrowUtil],editor=new Editor({store:createTLStore({shapeUtils:utils,bindingUtils:defaultBindingUtils}),shapeUtils:utils,bindingUtils:defaultBindingUtils,tools:defaultTools,initialState:'select',getContainer:()=>document.createElement('div')})
 let stop=()=>{}
 try {
  const p=createProject('synthetic'),id=createShapeId('binding'),transient=createShapeId('transient'),cap='count-fixture'
  const one:CompositeManifest={schemaVersion:1,runtimeVersion:2,capabilityId:cap,version:'1.0',name:'test',inputs:[],outputs:[{id:'x',label:'Out',type:'text',required:true,cardinality:'one',source:{nodeId:'n1',portId:'out-text'}}],graph:{nodes:[{id:'n1',nodeType:'text',title:'test',text:'fixture',contractVersion:3,dx:0,dy:0,w:340,h:260,ports:[{id:'out-text',name:'文本',dir:'out',type:'text',required:true,cardinality:'one'}]}],edges:[]},dependencies:[{kind:'node',id:'text',contractVersion:3}]}
  const two={...one,version:'2.0'},a=(await publishCompositeVersion(one)).record,b=(await publishCompositeVersion(two)).record
  editor.createShape({id,type:'node-card',props:{nodeType:'composite',title:'old',config:JSON.stringify({capabilityId:cap,version:a.version,contentHash:a.contentHash})},meta:{compositeManifest:one}} as never)
  editor.markHistoryStoppingPoint('baseline')
  const baseline=editor.store.getStoreSnapshot('document'),base=(await saveProjectAsync({id:p.id,expectedGraphVersion:0,tldrawSnapshot:baseline,graph:deriveGraph(editor)}))!.graphVersion
  const session=new CanvasSaveSession();session.ready=true;session.baseline=baseline
  let v=base,events=0;const saves:{kind:string,expected:number,version:string,title:string}[]=[]
  const versionOf=(g:ReturnType<typeof deriveGraph>)=>JSON.parse(g.nodes.find(n=>n.id===id)!.params.config as string).version
  const record=async(kind:string,snapshot:ReturnType<Editor['store']['getStoreSnapshot']>,graph:ReturnType<typeof deriveGraph>,expected:number)=>{
    saves.push({kind,expected,version:versionOf(graph),title:graph.nodes.find(n=>n.id===id)!.title})
    const receipt=await saveProjectAsync({id:p.id,tldrawSnapshot:snapshot,graph,expectedGraphVersion:expected});if(!receipt)throw Error('missing receipt');return receipt
  }
  useSaveCoordinator.getState().bind({projectId:p.id,ownsReadyEditor:e=>e===editor,getGraphVersion:()=>v,hasUncommittedDocument:()=>session.hasUncommittedDocument(editor),hasCommittedDocument:()=>session.hasCommittedDocument(editor),onFailure:e=>{throw e},onConflict:()=>{throw Error('unexpected conflict')}, save:async()=>{const snap=editor.store.getStoreSnapshot('document');session.pending=snap;try{const r=await record('ordinary',snap,deriveGraph(editor),v);v=r.graphVersion;session.baseline=snap;return r}finally{if(session.pending===snap)session.pending=undefined}}})
  useSaveCoordinator.getState().reset(base)
  // This is the actual production listener predicate and normal save state,
  // not a synthetic dirty-version simulation. Count real dispatched edits.
  stop=editor.store.listen(({changes})=>{if(session.hasChanges(changes,editor)){events++;useSaveCoordinator.getState().markDirty()}},{scope:'document'})
  const result=await useSaveCoordinator.getState().commitProjection(editor,base,async stillOwns=>{
   let projected:RebindingProjection|undefined,receipt:{graphVersion:number}|undefined
   const outcome=await commitProjectedRebinding(editor,id,two,b.contentHash,base,{ownsCanvas:expected=>stillOwns()&&v===expected,persist: async candidate=>{
    projected=candidate;session.beginProjection(candidate.original)
    const actualWrite=record('projected',candidate.snapshot,candidate.graph,base)
    if(mode==='independent-title'){
      editor.updateShape({id,type:'node-card',props:{title:'independent changed'}});editor.markHistoryStoppingPoint('title')
      await vi.waitFor(()=>expect(useSaveCoordinator.getState().dirtyVersion).toBeGreaterThan(base),{timeout:5000})
    }else if(mode==='net-zero-across-frames'){
      editor.createShape({id:transient,type:'node-card',x:600,props:{nodeType:'text',title:'real user created'}} as never);editor.markHistoryStoppingPoint('user-created')
      await vi.waitFor(()=>expect(useSaveCoordinator.getState().dirtyVersion).toBeGreaterThan(base),{timeout:5000})
      editor.deleteShapes([transient]);editor.markHistoryStoppingPoint('user-deleted')
      await new Promise(r=>setTimeout(r,60));expect(editor.getShape(transient)).toBeUndefined();expect(session.hasUncommittedDocument(editor)).toBe(false)
    }
    receipt=await actualWrite;return receipt
   }})
   expect(outcome.status).toBe('completed');if(!projected||!receipt)throw Error('missing projection')
   v=receipt.graphVersion;const live=editor.store.getStoreSnapshot('document').store
   // Same identity adoption rule as the production host.
   session.baseline={store:Object.fromEntries(Object.entries(projected.snapshot.store).map(([key,data])=>{const value=live[key as keyof typeof live];return [key,value&&stableInputJson(value)===stableInputJson(data)?value:data]}))};session.finishProjection(projected.original)
   return {graphVersion:receipt.graphVersion,result:outcome}
  })
  expect(result.status).toBe('completed');await waitForCanvasCommit(p.id);await new Promise(r=>setTimeout(r,100));await waitForCanvasCommit(p.id)
  const durable=openProject(p.id)!;const actual=durable.nodes.find(n=>n.id===id)!;const index=getDb().prepare('SELECT graph_version FROM projects WHERE id=?').get(p.id)
  console.log('physical count',JSON.stringify({mode,base,end:durable.meta.graphVersion,saves,events,liveDirty:session.hasUncommittedDocument(editor),title:actual.title,index}))
  expect(versionOf(deriveGraph(editor))).toBe('2.0');expect(JSON.parse(actual.params.config as string).version).toBe('2.0');expect(actual.title).toBe(mode==='independent-title'?'independent changed':'old');expect(index).toEqual({graph_version:durable.meta.graphVersion});expect(session.hasUncommittedDocument(editor)).toBe(false)
  expect(session.hasCommittedDocument(editor)).toBe(true)
  if(mode==='net-zero-across-frames'){expect(events).toBeGreaterThan(0);editor.undo();expect(editor.getShape<NodeCardShape>(id)?.props.config).toContain('1.0');editor.undo();expect(editor.getShape(transient)).toBeTruthy();editor.undo();expect(editor.getShape(transient)).toBeUndefined()}
  expect(saves.map(x=>x.kind)).toEqual(mode==='independent-title'?['projected','ordinary']:['projected'])
  expect(durable.meta.graphVersion).toBe(base+(mode==='independent-title'?2:1))
 }finally{stop();editor.dispose();closeDb();useSaveCoordinator.setState({deps:null,inFlight:false});if(oldData===undefined)delete process.env.CANVAS_DATA_DIR;else process.env.CANVAS_DATA_DIR=oldData;rmSync(dir,{recursive:true,force:true})}
},60000)
