// @vitest-environment jsdom
// Real canvas/arrow bindings, same contract collector + image executor as Run. Only the
// final media channel is a local recorder; no provider is contacted or billed.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, createShapeId, createTLStore, defaultBindingUtils, defaultTools, type TLShapeId } from 'tldraw'
import { NodeCardUtil, type NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { batchConnectionFromSelection } from '@renderer/canvas/batch-connection'
import { createEdge, deriveGraph, gatherUpstreamMediaSources, moveInputSlot, readConnectedNodeInputs, tryConnect, tryConnectBatch } from '@renderer/canvas/graph'
import { addNodeLibraryEntry } from '@renderer/canvas/node-library'
import { extractTemplateFromSelection, templateEdgesForNodes, templatePayloadFromGraph } from '@renderer/stores/workflow'
import { buildOutputPackets, collectContractInputs } from '@renderer/engine/contracts'
import { projectNodeOutputs } from '@renderer/nodes/nodeValues'
import { imageGenExecutor } from '@shared/engine/executors/imageGen'
import type { NodeExecutionContext } from '@shared/engine/executor-types'
import { registerAllNodeTypes } from './helpers/registerNodes'

registerAllNodeTypes()
const open: Editor[] = []
function canvas() {
  const shapeUtils = [NodeCardUtil, CarrierArrowUtil]
  const editor = new Editor({ store: createTLStore({shapeUtils,bindingUtils:defaultBindingUtils}),
    shapeUtils, bindingUtils:defaultBindingUtils, tools:defaultTools, initialState:'select',
    getContainer:()=>document.createElement('div') })
  open.push(editor)
  return editor
}
afterEach(()=>{for (const e of open.splice(0)) e.dispose()})
const id = (name:string) => createShapeId(name)
const dest = id('target')
const imgPort = 'in-images'
function setMedia(editor:Editor, source:TLShapeId, name:string) {
  editor.updateShape({type:'node-card',id:source,props:{mediaId:name,mediaPath:'refs/'+name+'.png',mediaMime:'image/png'}})
}
function scene() {
  const e = canvas()
  for (const name of ['A','B','C','D','E']) {
    e.createShape({id:id(name),type:'node-card', props:{nodeType:'image',title:name}})
    setMedia(e,id(name),name)
  }
  e.createShape({id:dest,type:'node-card',x:800,props:{nodeType:'image-gen',title:'目标',text:'合照'}})
  return e
}
function batch(e:Editor,...names:string[]) {
  const from = batchConnectionFromSelection(e,names.map(id))!
  expect(tryConnectBatch(e,from,dest,undefined,imgPort)).toMatchObject({created:names.length})
}
function single(e:Editor, name:string) {
  expect(tryConnect(e,{shapeId:id(name),portId:'out-image',portType:'image'},dest,undefined,imgPort)).toBeNull()
}
function incoming(e:Editor,node:TLShapeId) {
  return readConnectedNodeInputs(e,node).filter(v=>v.targetPortId===imgPort).map(v=>v.sourceNodeName)
}
async function request(e:Editor,target:TLShapeId,expected:string[],prompt?:string) {
  const graph=deriveGraph(e)
  const node=graph.nodes.find(n=>n.id===target)!
  const shape=e.getShape<NodeCardShape>(target)!
  if(prompt) e.updateShape({type:'node-card',id:target,props:{text:prompt}})
  const outputs=new Map(graph.nodes.filter(n=>n.type==='image').map(n=>[n.id,buildOutputPackets(n,projectNodeOutputs(e.getShape<NodeCardShape>(n.id as TLShapeId)!),'this-run').value]))
  const contract=collectContractInputs(node,graph.edges,outputs)
  expect(contract.errors).toEqual([])
  expect(incoming(e,target)).toEqual(expected)
  expect(gatherUpstreamMediaSources(e,target,imgPort,'image').map(x=>x.value.mediaId)).toEqual(expected)
  const imageGenerate=vi.fn(async (_input:{referenceMediaIds?:string[];prompt:string})=>({ok:true,data:{id:'result',path:'result.png',mime:'image/png',name:'结果'}}))
  const ctx={node,shape:e.getShape<NodeCardShape>(shape.id),inputs:contract.value,projectId:'order-qa',providers:[{id:'p',name:'local',specId:'toapis',createdAt:0,baseURL:'',hasApiKey:false,models:[{id:'gpt-image-2-vip',name:'local',providerId:'p',modality:'image'}]}],gateway:{imageGenerate},signal:{cancelled:false},updateResult:()=>{},updateProps:()=>{}} as unknown as NodeExecutionContext
  expect(await imageGenExecutor(ctx)).toEqual({status:'done'})
  expect(imageGenerate).toHaveBeenCalledTimes(1)
  const sent=imageGenerate.mock.calls[0][0]
  if(!prompt) expect(sent.referenceMediaIds).toEqual(expected)
  return sent
}
describe('真实多图接入与提交',()=>{
  it('两批 A/B+C/D；显式上移；图卡预览、实际请求及普通模板重插一致',async()=>{
    const e=scene()
    batch(e,'A','B'); batch(e,'C','D')
    await request(e,dest,['A','B','C','D'])
    const graph=deriveGraph(e)
    const edge=graph.edges.find(row=>row.from.nodeId===id('D'))!
    expect(moveInputSlot(e,dest,imgPort,edge.id as TLShapeId,-1)).toBe(true)
    const names=['A','B','D','C']
    await request(e,dest,names)
    // Numeric aliases must still refer to the same source even when the channel's
    // existing @mention translation moves explicitly named images to the tail.
    const sent=await request(e,dest,names,'采用@图3')
    expect(sent.referenceMediaIds![Number(sent.prompt.match(/\d+/)![0])-1]).toBe('D')
    e.updateShape({id:dest,type:'node-card',props:{text:'合照'}})
    // Change enumeration/z-order so replay cannot pass by accident.
    e.sendToBack([edge.id as TLShapeId])
    const selection=[dest,id('C'),id('B'),id('D'),id('A')].map(x=>e.getShape<NodeCardShape>(x)!)
    const saved=extractTemplateFromSelection(selection,templateEdgesForNodes(selection,deriveGraph(e).edges))
    const fresh=canvas()
    const {nodeIds,skippedEdges}=addNodeLibraryEntry(fresh,{...JSON.parse(JSON.stringify(saved)),id:'t',name:'t',createdAt:0,nodeCount:selection.length},false)
    expect(skippedEdges).toBe(0)
    // Ordinary templates intentionally omit all project media. Rebind fixture media after insertion.
    for(const [i,n] of selection.entries()) if(n.props.nodeType==='image') setMedia(fresh,nodeIds[i],n.props.title)
    await request(fresh,nodeIds[0],names)
    expect(templatePayloadFromGraph(deriveGraph(fresh)).edges.map(x=>x.connectOrder).sort()).toEqual([1,2,3,4])
  })
  it('先手连 A 再批连 B/C、删除 B 再次接入、重复连接不占位',async()=>{
    const e=scene();single(e,'A');batch(e,'B','C')
    await request(e,dest,['A','B','C'])
    const prior=deriveGraph(e).edges.find(x=>x.from.nodeId===id('B'))!
    e.deleteShape(prior.id as TLShapeId)
    single(e,'B')
    expect(tryConnect(e,{shapeId:id('C'),portId:'out-image',portType:'image'},dest,undefined,imgPort)).toBe('已存在相同连线')
    await request(e,dest,['A','C','B'])
  })
  it('旧图冲突编号及未标号边采用历史实际顺序；旧图只读无改动、追加 E 及撤销不改变其他口',async()=>{
    const e=scene()
    for(const [n,rank] of [['A',1],['B',2],['C',1],['D',undefined]] as const)
      expect(createEdge(e,{shapeId:id(n),portId:'out-image'},{shapeId:dest,portId:imgPort},false,rank)).toBe(true)
    const history=deriveGraph(e).edges.map(x=>[x.id,x.connectOrder])
    const before=gatherUpstreamMediaSources(e,dest,imgPort,'image').map(x=>x.value.mediaId)
    expect(before).toHaveLength(4)
    const old=deriveGraph(e)
    const persisted=templatePayloadFromGraph(old)
    expect(persisted.edges.toSorted((a,b) => a.connectOrder! - b.connectOrder!).map(edge=>persisted.nodes[edge.fromIdx].title)).toEqual(before)
    expect(persisted.edges.every(edge=>Number.isInteger(edge.connectOrder))).toBe(true)
    expect(deriveGraph(e).edges.map(x=>[x.id,x.connectOrder])).toEqual(history)
    e.markHistoryStoppingPoint('old')
    single(e,'E')
    await request(e,dest,[...before,'E'])
    e.undo()
    expect(deriveGraph(e).edges.map(x=>[x.id,x.connectOrder])).toEqual(history)
  })
  it('筛选普通模板时，已绑定的 iterationProvenance 视觉箭头不变为数据边',()=>{
    const e=scene();single(e,'A')
    const existing=deriveGraph(e).edges[0].id as TLShapeId
    e.updateShape({id:existing,type:'arrow',meta:{...e.getShape(existing)!.meta,iterationProvenance:'x'}})
    const selected=[id('A'),dest].map(x=>e.getShape<NodeCardShape>(x)!)
    const saved=extractTemplateFromSelection(selected,templateEdgesForNodes(selected,deriveGraph(e).edges))
    expect(saved.edges).toEqual([])
    const fresh=canvas()
    addNodeLibraryEntry(fresh,{...saved,name:'历史',id:'p',createdAt:0,nodeCount:2},false)
    expect(deriveGraph(fresh).edges).toEqual([])
  })
})
