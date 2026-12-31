// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { Editor, createTLStore, createShapeId, defaultBindingUtils, defaultTools } from 'tldraw'
import { NodeCardUtil, type NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { commitProjectedRebinding } from '@renderer/composite/projected-rebinding'
import { planGraphPatch } from '@renderer/canvas/graph-patch'
import { registerAllNodeTypes } from './helpers/registerNodes'
import type { CompositeManifest } from '@shared/composite/manifest'
registerAllNodeTypes()
it.each(['fails','fails-during-title-edit','succeeds'] as const)('V07 stand-alone external binding save %s: pinned result & history protected', async mode => {
  const utils=[NodeCardUtil,CarrierArrowUtil]
  const e=new Editor({store:createTLStore({shapeUtils:utils,bindingUtils:defaultBindingUtils}),
    shapeUtils:utils,bindingUtils:defaultBindingUtils,tools:defaultTools,initialState:'select',getContainer:()=>document.createElement('div')})
  try {
    const id=createShapeId('v07'), cfgA={capabilityId:'v07',version:'1.0',contentHash:'a'.repeat(64)}
    const a:CompositeManifest={schemaVersion:1,runtimeVersion:2,capabilityId:'v07',version:'1.0',name:'two fixed versions',
      inputs:[],outputs:[{id:'x',label:'Result',type:'text',required:true,cardinality:'one',source:{nodeId:'n1',portId:'out-text'}}],
      graph:{nodes:[{id:'n1',nodeType:'text',title:'node',contractVersion:3,dx:0,dy:0,w:300,h:260}],edges:[]},dependencies:[{kind:'node',id:'text',contractVersion:3}]}
    const b={...a,version:'2.0'}, cfgB={...cfgA,version:'2.0',contentHash:'b'.repeat(64)}
    e.createShape({id,type:'node-card',props:{nodeType:'composite',title:'original',config:JSON.stringify(cfgA),mediaId:'old-asset'},
      meta:{compositeManifest:a,nodeResult:'existing-readable-result',compositeRunId:'old-run'}} as never)
    const read=()=>e.getShape<NodeCardShape>(id)!
    const snap=read()
    const plan=planGraphPatch(e,[{action:'node.update',nodeId:id,config:cfgB}],[],undefined,{['node:'+id]:{manifest:b,contentHash:cfgB.contentHash}})
    if(!plan.ok)throw Error('fixture: '+JSON.stringify(plan.issue))
    e.markHistoryStoppingPoint('before-agent-upgrade')
    const save=vi.fn(async()=>{
      expect(read()).toEqual(snap)
      if(mode==='succeeds')return {graphVersion:2}
      if(mode==='fails-during-title-edit')e.updateShape({id,type:'node-card',props:{title:'user edit'}})
      throw Error('fixture disk error')
    })
    const result=await commitProjectedRebinding(e,id,b,cfgB.contentHash,1,{ownsCanvas:v=>v===1,persist:save,
      recheckCompatibility:()=>planGraphPatch(e,[{action:'node.update',nodeId:id,config:cfgB}],[],undefined,{['node:'+id]:{manifest:b,contentHash:cfgB.contentHash}}).ok})
    if(mode==='succeeds'){
      expect(result.status).toBe('completed')
      expect(JSON.parse(read().props.config)).toEqual(cfgB)
      expect(read().meta).toMatchObject({compositeResultStale:true,compositeRunId:'',nodeResult:''})
      expect(read().props.mediaId).toBe('')
      e.undo();expect(read()).toEqual(snap)
    }else{
      expect(result).toEqual({status:'unknown',reason:'reply-lost'})
      expect(read()).toEqual(mode==='fails'?snap:{...snap,props:{...snap.props,title:'user edit'}})
      if(mode==='fails-during-title-edit'){e.undo();expect(read()).toEqual(snap);e.redo();expect(read()).toEqual({...snap,props:{...snap.props,title:'user edit'}})}
    }
    expect(save).toHaveBeenCalledOnce()
  }finally{e.dispose()}
},30000)
