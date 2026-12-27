import { describe, it, expect } from 'vitest'
import { exclusiveInputErrors } from '../src/shared/engine/input-constraints'
import type { PortDecl } from '../src/shared/types'
import { effectiveCompositeInputIssues } from '../src/shared/composite/effective-inputs'
import { nodeContract } from '../src/shared/agent-access/node-contracts'
import { NODE_CATALOG_OPERATIONS, NODE_CATALOG_OUTPUTS } from '../src/shared/agent-access/ops/node-catalog'
import { validateCompositePublication } from '../src/shared/composite/validate'
import { planCompositeInputBindings } from '../src/shared/composite/runtime'
import { planCompositeUpgrade } from "../src/shared/composite/upgrade"
import type { CompositeGraphNode, CompositeManifest } from '../src/shared/composite/manifest'
const node = (id:string,type:string):CompositeGraphNode => {
  const c=nodeContract(type)!
  return {id,nodeType:type,contractVersion:c.contractVersion,title:id,dx:0,dy:0,w:300,h:200,ports:[...c.ports.in,...c.ports.out].map(p=>({id:p.id,name:p.id,dir:p.dir,type:p.type as 'text',cardinality:p.cardinality,required:p.required,
    ...(p.schema?{schemaRef:{id:p.schema.split('@')[0]!,version:Number(p.schema.split('@')[1])}}:{})}))}
}
function fixture(type:string):CompositeManifest{
  const n=node('s1',type),out=n.ports!.find(p=>p.dir==='out')!
  return {capabilityId:'test-effective',version:'1.0',schemaVersion:1,runtimeVersion:2,name:'测试',
    graph:{nodes:[n],edges:[]},dependencies:[{kind:'node',id:type,contractVersion:n.contractVersion}],inputs:[],
    outputs:[{id:'result',label:'结果',type:out.type,required:true,cardinality:'one',source:{nodeId:n.id,portId:out.id},...(out.schemaRef?{schemaRef:out.schemaRef}:{})}]}
}
describe('I01-I05 fixed real node inputs',()=>{
  it('optional-to-required image-crop blocks publication; stored v2 with no packets blocks before dispatch; real packet permits it',()=>{
    const m=fixture('image-crop')
    m.inputs=[{id:'source',label:'图片',type:'image',required:false,cardinality:'one',targets:[{nodeId:'s1',portId:'in-image'}]}]
    m.graph.nodes[0]!.mediaRefs=[{mediaId:'fake-ref',mediaPath:'not-a-source',mime:'image/png'}]
    expect(validateCompositePublication(m).issues.map(i=>i.code)).toContain('REQUIRED_INPUT_UNBOUND')
    expect(effectiveCompositeInputIssues(m,()=>null,new Map())[0]).toMatchObject({code:'INPUT_REQUIRED',portId:'in-image',nodeId:'s1'})
    expect(effectiveCompositeInputIssues(m,()=>null,new Map([['in-source',[{}]]]))).toEqual([])
    m.inputs[0]!.required=true
    expect(validateCompositePublication(m)).toMatchObject({ok:true})
  })
  it('exclusive packet count rejects zero/two; repeated ASR instances each count one independently',()=>{
    const m=fixture('asr-subtitle')
    m.inputs = (['audio','video'] as const).map(type=>({id:type,label:type,type,required:false,cardinality:'one',targets:[{nodeId:'s1',portId:'in-'+type}]}))
    expect(effectiveCompositeInputIssues(m,()=>null)).toEqual([])
    expect(effectiveCompositeInputIssues(m,()=>null,new Map())[0]?.code).toBe('INPUT_EXCLUSIVE_GROUP')
    const a=new Map([['in-audio',[{}]]]); expect(effectiveCompositeInputIssues(m,()=>null,a)).toEqual([])
    a.set('in-video',[{}]); expect(effectiveCompositeInputIssues(m,()=>null,a)[0]?.code).toBe('INPUT_EXCLUSIVE_GROUP')
    m.graph.nodes.push(node('s2','asr-subtitle'));m.inputs[1]!.targets[0]!.nodeId='s2'
    expect(effectiveCompositeInputIssues(m,()=>null,a)).toEqual([])
  })
  it('current ASR catalog exposes only actual grouped ports through explicit opt-in',()=>{
    expect(NODE_CATALOG_OPERATIONS['node.type.get'].input.safeParse({typeId:'asr-subtitle',includeInputContracts:true}).success).toBe(true)
    const c=nodeContract('asr-subtitle')!
    expect(c.ports.in.filter(p=>p.exclusiveGroup).map(p=>p.id)).toEqual(['in-audio','in-video'])
    expect(NODE_CATALOG_OUTPUTS['node.type.get'].safeParse(c).success).toBe(true)
  })
  it.each([0,false,null])('V04 valid literal %s injects a real JSON packet even when falsy',d=>{
    const m=fixture('json')
    m.inputs=[{id:'input',label:'输入',type:'json',schemaRef:{id:'json.any',version:1},required:true,cardinality:'one',targets:[{nodeId:'s1',portId:'in-json'}],defaultValue:d}]
    expect(validateCompositePublication(m).ok).toBe(true)
    expect(planCompositeInputBindings(m,new Map())).toMatchObject({issues:[],bindings:[{value:{kind:'json',data:d}}]})
  })
})

describe('I04 same source group in registered singular and captured contracts (no model)',()=>{
  for (const kind of ['video-clip','sound-adjust','asr-subtitle']) for (const [label,ids] of [
    ['zero',[]],['audio',['audio']],['video',['video']],['both',['audio','video']]
  ] as const){
    it(kind+' '+label,()=>{
      const m=fixture(kind)
      m.inputs=(['audio','video'] as const).map(type=>({id:type,label:type,type,required:false,cardinality:'one',targets:[{nodeId:'s1',portId:'in-'+type}]}))
      const spec=nodeContract(kind)!
      const single=spec.ports.in.filter(p=>p.exclusiveGroup).map(p=>({id:p.id,dir:'in',name:p.name||p.id,type:p.type,exclusiveGroup:p.exclusiveGroup})) as PortDecl[]
      expect(single.map(p=>p.id).sort()).toEqual(['in-audio','in-video'])
      const packets=new Map(ids.map(type=>['in-'+type,[{kind:type,mediaId:'fixture-'+type}]]))
      expect(exclusiveInputErrors(single,new Map([...packets].map(([key,x])=>[key,x.length])))).toHaveLength(ids.length===1?0:1)
      const errors=effectiveCompositeInputIssues(m,()=>null,packets)
      expect(errors,kind+' '+label).toEqual(ids.length===1?[]:[expect.objectContaining({code:'INPUT_EXCLUSIVE_GROUP',nodeId:'s1',path:'graph.nodes.s1'})])
    })
  }
  it('I05 shared audio reaches each receiver once and a second video only conflicts at s2',()=>{
    const m=fixture('asr-subtitle')
    m.graph.nodes.push(node('s2','asr-subtitle'))
    m.inputs=[{id:'shared',label:'共同来源',type:'audio',required:true,cardinality:'one',targets:['s1','s2'].map(nodeId=>({nodeId,portId:'in-audio'}))},
      {id:'extra',label:'对照视频',type:'video',required:false,cardinality:'one',targets:[{nodeId:'s2',portId:'in-video'}]}]
    const audio={kind:'audio',mediaId:'A',mediaPath:'projects/qa/media/A',mime:'audio/wav'} as const
    const planned=planCompositeInputBindings(m,new Map([['in-shared',[{type:'audio',value:audio,source:{nodeId:'fixture',portId:'out-audio',runId:'1'},createdAt:1}]]]))
    expect(planned.issues).toEqual([])
    expect(planned.bindings.map(x=>[x.target.nodeId,x.value])).toEqual([['s1',audio],['s2',audio]])
    expect(effectiveCompositeInputIssues(m,()=>null,new Map([['in-shared',[audio]]]))).toEqual([])
    expect(effectiveCompositeInputIssues(m,()=>null,new Map<string,unknown[]>([['in-shared',[audio]],['in-extra',[{}]]]))).toEqual(
      [expect.objectContaining({code:'INPUT_EXCLUSIVE_GROUP',nodeId:'s2',path:'graph.nodes.s2'})])
  })
})

describe('V06 input compatibility at fixed node occurrences',()=>{
  const channels=(m:CompositeManifest):void=>{
    m.inputs=(['audio','video'] as const).map(type=>({id:type,label:type,type,required:false,cardinality:'one',targets:[{nodeId:'s1',portId:'in-'+type}]}))
  }
  const links=(...ids:string[])=>ids.map((id,i)=>({dir:'in' as const,portId:'in-'+id,type:id,cardinality:'one' as const,edgeId:'edge-'+i,nodeId:'source-'+i}))
  const separate=():CompositeManifest=>{
    const m=fixture('asr-subtitle');channels(m);m.graph.nodes.push(node('s2','asr-subtitle'));m.inputs[1]!.targets[0]!.nodeId='s2';return m
  }
  it('new exclusive group rejects previously admitted empty and dual calls; one input remains valid',()=>{
    const before=fixture('timeline'),next=fixture('asr-subtitle');channels(before);channels(next)
    expect(validateCompositePublication(before).issues).toEqual([])
    expect(validateCompositePublication(next).issues).toEqual([])
    expect(effectiveCompositeInputIssues(before,()=>null,new Map())).toEqual([])
    expect(planCompositeUpgrade(before,next,[]).ok).toBe(false)
    expect(effectiveCompositeInputIssues(before,()=>null,new Map([['in-audio',[{}]],['in-video',[{}]]]))).toEqual([])
    expect(effectiveCompositeInputIssues(next,()=>null,new Map([['in-audio',[{}]]]))).toEqual([])
    expect(effectiveCompositeInputIssues(next,()=>null,new Map([['in-audio',[{}]],['in-video',[{}]]]))[0]?.code).toBe('INPUT_EXCLUSIVE_GROUP')
    const impact=planCompositeUpgrade(before,next,links('audio','video'))
    expect(impact.ok).toBe(false)
    expect(impact.impact.breaking.map(x=>x.edgeId)).toEqual(['edge-0','edge-1'])
    expect(planCompositeUpgrade(before,next,links('video')).ok).toBe(true)
  })
  it('nested fixed reference projects old packet combinations across public aliases, never merges distinct occurrences',()=>{
    const independent=separate(),exclusive=fixture('asr-subtitle');channels(exclusive)
    independent.capabilityId=exclusive.capabilityId='child';exclusive.version='2.0'
    const outer=(version:string):CompositeManifest=>{
      const m=fixture('asr-subtitle');m.capabilityId='outer';channels(m)
      m.graph.nodes=[{...m.graph.nodes[0]!,nodeType:'composite',id:'s1',config:JSON.stringify({ref:{capabilityId:'child',version}})}]
      return m
    }
    const before=outer('1.0'),next=outer('2.0')
    const read=(id:string,v:string)=>id==='child'?(v==='1.0'?independent:exclusive):null
    const double=links('audio','video')
    expect(planCompositeUpgrade(before,before,double,read).ok).toBe(true)
    expect(planCompositeUpgrade(before,next,double,read)).toMatchObject({ok:false,impact:{narrowedGroups:[{nodeId:'s1',portIds:['in-audio','in-video']}]}})
    expect(planCompositeUpgrade(before,next,links('audio'),read).ok).toBe(true)
  })
})

it('I09 opted-in catalog accepts input groups but strict outputs reject them even for an input-capable node',()=>{
  const r=nodeContract('asr-subtitle')!
  const schema=NODE_CATALOG_OUTPUTS['node.type.get']
  expect(schema.safeParse(r).success).toBe(true)
  expect(r.ports.in.filter(p=>p.exclusiveGroup).map(p=>p.id)).toEqual(['in-audio','in-video'])
  const response={...r,ports:{...r.ports,out:r.ports.out.map((p,i)=>i?p:{...p,exclusiveGroup:'forged-input-only-group'})}}
  const bad=schema.safeParse(response)
  expect(bad.success).toBe(false)
  if(!bad.success)expect(bad.error.issues).toEqual(expect.arrayContaining([expect.objectContaining({path:['ports','out',0],code:'unrecognized_keys'})]))
})
