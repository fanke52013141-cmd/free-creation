// @vitest-environment jsdom
// G06/G07: release/current normative example and runtime contracts, never an inventory count alone.
import { beforeAll, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { getNodeType, getNodePorts } from '@renderer/nodes/registry'
import type { NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { GENERATED_NODE_CONTRACTS } from '@shared/agent-access/generated/node-contracts.generated'
import { NODE_CATALOG_OUTPUTS } from '@shared/agent-access/ops/node-catalog'
import { exclusiveInputErrors } from '@shared/engine/input-constraints'
import { buildOutputPackets } from '@renderer/engine/contracts'
import { isDocumentOutputNode } from '@renderer/engine/executor'
import type { CanvasNode } from '@shared/types'
beforeAll(registerAllNodeTypes)
function example(doc: string) {
  const start = doc.indexOf('#### 媒体能力示例')
  if (start < 0) throw Error('missing media heading')
  const block = doc.slice(start).split(/\n#{1,6}\s/, 1)[0]
  const rows = block.split('\n').filter(l=>l.startsWith('|') && l.includes('截取视频') && l.includes('video-clip@'))
  if(rows.length!==1) throw Error('missing/duplicate current example')
  expect(rows[0].match(/video-clip@(\d+)/)?.[1], 'current example').toBe(String(getNodeType('video-clip')!.contractVersion))
}
it('G06 only the current normative media example is version-checked; later history cannot rescue a stale example',()=>{
  const doc=readFileSync('NODE_CONTRACT_SPEC.md','utf8'),history='\n## 历史版本\n旧 video-clip@5 是历史说明。\n'
  example(doc);example(doc+history)
  const changed=doc.replace(/(\|[^\n]*截取视频[^\n]*?video-clip@)\d+/,(_,s)=>s+'5')
  expect(()=>example(changed+'\n## 历史版本\nvideo-clip@6\n')).toThrow(/current example/)
})
const getWire=()=>JSON.parse(JSON.stringify(GENERATED_NODE_CONTRACTS.find(n=>n.typeId==='video-clip')!))
function assertParity(wire: ReturnType<typeof getWire>) {
  const spec=getNodeType('video-clip')!
  const gui=getNodePorts(spec,{props:{nodeType:'video-clip',config:spec.initialConfig??'',text:'',mediaId:'',mediaPath:'',mediaMime:''}} as unknown as NodeCardShape)
  NODE_CATALOG_OUTPUTS['node.type.get'].parse(wire)
  expect(wire.contractVersion).toBe(spec.contractVersion)
  expect(wire.outputSource,'source').toBe(spec.outputSource??'run')
  for(const dir of ['in','out'] as const){
    expect(wire.ports[dir].map((p:{id:string})=>p.id)).toEqual(gui[dir].map(p=>p.id))
    for (const p of gui[dir]){
      const other=wire.ports[dir].find((v:{id:string})=>v.id===p.id)
      expect(other.exclusiveGroup,'exclusiveGroup').toBe(p.exclusiveGroup)
      expect(other.schema,'Schema').toBe(p.schema ? p.schema.id+'@'+p.schema.version : undefined)
    }
  }
  return gui
}
it('G07 source-media group cannot disappear; legal one-of alternatives survive, zero and both fail',()=>{
  const w=getWire(); const gui=assertParity(w)
  for(const [a,v,n] of [[1,0,0],[0,1,0],[0,0,1],[1,1,1]])expect(exclusiveInputErrors(gui.in,new Map([['in-audio',a],['in-video',v]]))).toHaveLength(n)
  delete w.ports.in.find((p:{id:string})=>p.id==='in-audio').exclusiveGroup
  expect(()=>assertParity(w)).toThrow(/exclusiveGroup/)
})
it('G07 changing generated outputSource is rejected against actual run/document scheduling',()=>{
  const w=getWire();assertParity(w)
  expect(isDocumentOutputNode('video-clip')).toBe(false);expect(isDocumentOutputNode('image')).toBe(true)
  w.outputSource='document';expect(()=>assertParity(w)).toThrow(/source/)
})
it('G07 changing list.items@1 is rejected and the actual packet builder rejects a non-list',()=>{
  const w=getWire();assertParity(w)
  const node={id:'clip',type:'video-clip',params:{},ports:[]} as unknown as CanvasNode
  expect(buildOutputPackets(node,{'out-items':{kind:'json',data:[{id:'first'},{id:'second'}]}},'r').errors).toEqual([])
  expect(buildOutputPackets(node,{'out-items':{kind:'json',data:{wrong:true}}},'r').errors.join(';')).toContain('list.items@1')
  w.ports.out.find((p:{id:string})=>p.id==='out-items').schema='list.items@2';expect(()=>assertParity(w)).toThrow(/Schema/)
})
