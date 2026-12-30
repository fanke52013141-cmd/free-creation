'use strict'
const HEAD='29a3dbb8c9c35401564eba68cf81b774de9b8033'
const TREE='b6e951943d207c07f540e67694d7d4040554c8bb'
function node(type, spec) {
 const cv=spec.contractVersion
 return {id:'n1',nodeType:type,contractVersion:cv,title:'隔离验证',dx:0,dy:0,w:340,h:260,
 ...(spec.initialConfig?{config:spec.initialConfig}:{}),ports:[...spec.ports.in,...spec.ports.out].map(({id,name,dir,type,required,cardinality,schema})=>({id,name:name||id,dir,type,required,cardinality,...(schema?{schemaRef:{id:schema.split('@')[0],version:Number(schema.split('@')[1])}}:{})}))}
}
function one(id,type,spec) {
 const n=node(type,spec),kind=type==='image-crop'?'image':type, input='in-'+kind, out='out-'+kind
 const schema=kind==='json'?{schemaRef:{id:'json.any',version:1}}:{}
 return {schemaVersion:1,runtimeVersion:2,capabilityId:id,name:id,version:'1.0',
 inputs:[{id:'x',label:'输入',type:kind,...schema,required:true,cardinality:'one',targets:[{nodeId:'n1',portId:input}]}],
 outputs:[{id:'y',label:'输出',type:kind,...schema,required:true,cardinality:'one',source:{nodeId:'n1',portId:out}}],
 graph:{nodes:[n],edges:[]},dependencies:[{kind:'node',id:type,contractVersion:n.contractVersion}]}
}
function versions(id,type,spec,change){
 const old=one(id,type,spec)
 if(change!=='added') old.inputs[0].defaultValue=change==='removed'?'fallback':'old-local-only'
 const next=structuredClone(old)
 next.version=change==='removed'?'2.0':'1.1'
 if(change==='removed') delete next.inputs[0].defaultValue
 else next.inputs[0].defaultValue='new-local-only'
 return {old,next}
}
module.exports={HEAD,TREE,one,versions}
