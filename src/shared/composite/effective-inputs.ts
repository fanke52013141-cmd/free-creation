import type { CompositeGraphNode, CompositeManifest } from './manifest'
import { resolvedCompositeNodePorts } from './node-snapshot'
import { readCompositeInstanceRef, readCompositeManifest } from './outputs'
import { compositeDefaultInputValue } from './public-values'
type Supply = {known:number; pending:boolean; optional:boolean}
type Lookup = (id:string,version:string) => CompositeManifest | null
export interface EffectiveInputIssue {
  code:'REQUIRED_INPUT_UNBOUND'|'INPUT_REQUIRED'|'INPUT_EXCLUSIVE_GROUP'|'PORT_TYPE_MISMATCH'
  path:string
  nodeId:string
  portId:string
  message:string
}
export function fixedCompositeInput(node: CompositeGraphNode, port:{id:string;type:string}):boolean {
  // Media asset cards are source-only in the registered contract, not consumers.
  // A stored processing result, or a fabricated asset input, cannot fill an input.
  return node.nodeType==='text' && port.id==='in-text' && port.type==='text' && !!node.text?.trim()
}

function fixedAssetKind(node: CompositeGraphNode): 'image'|'video'|'audio'|'file'|undefined {
  switch(node.nodeType){
    case 'image':case 'audio':case 'file':return node.nodeType
    case 'video-asset':return 'video'
    default:return undefined
  }
}

function hasFixedAssetOutput(node:CompositeGraphNode,kind:NonNullable<ReturnType<typeof fixedAssetKind>>):boolean {
  // The isolated editor restores mediaRefs[0], never searches later entries for a matching MIME.
  const ref=node.mediaRefs?.[0]
  return !!(ref?.mediaId && ref.mediaPath && ref.mime && (kind==='file'||ref.mime.toLowerCase().startsWith(kind+'/')))
}

/** Evaluate each occurrence independently: two references to one immutable version can have different inputs. */
export function effectiveCompositeInputIssues(
  manifest:CompositeManifest, lookup:Lookup, packets?:ReadonlyMap<string,readonly unknown[]>, descend=true
): EffectiveInputIssue[] {
  const issues: EffectiveInputIssue[] = []
  const counts = new Map<string,Supply>()
  for (const input of manifest.inputs) {
    const count = packets?.get('in-'+input.id)?.length ?? 0
    const defaulted = compositeDefaultInputValue(input) !== null
    counts.set('in-'+input.id,{known:count || (defaulted || (!packets && input.required) ? 1:0),
      pending:false, optional:!packets && !input.required && !defaulted})
  }
  const visit=(m:CompositeManifest, incoming:Map<string,Supply>, stack:Set<string>, prefix:string, owner?:string):void => {
    if (m.runtimeVersion !== 2 || stack.size >= 32) return
    const key=JSON.stringify([m.capabilityId,m.version])
    if(stack.has(key)) return // independent graph-expansion gate reports cycles and budgets
    const active=new Set([...stack,key])
    for(const node of m.graph.nodes){
      const ports=resolvedCompositeNodePorts(node,lookup)?.filter((p)=>p.dir==='in')??[]
      const supplies=new Map<string,Supply>(), groups=new Map<string, {sum:number;pending:boolean;optional:boolean;id:string}>()
      for(const port of ports){
        const required = port.required || !!node.ports?.find((p)=>p.id===port.id && p.dir==='in')?.required
        const state:Supply={known:fixedCompositeInput(node,port)?1:0,pending:false,optional:false}
        for(const edge of m.graph.edges){
          if(edge.to.nodeId!==node.id || edge.to.portId!==port.id) continue
          // Runtime packets may be absent for optional successful outputs; defer their count until dispatch.
          const src=m.graph.nodes.find((n)=>n.id===edge.from.nodeId)
          // A declared required output is not a materialized packet.
          const kind=src && fixedAssetKind(src)
          if(src && kind){
            // A source-only asset with no materialized, matching reference cannot
            // become ready later. Do not disguise a deterministic absence as a pending executor.
            if(edge.from.portId==='out-'+kind && hasFixedAssetOutput(src,kind)) state.known++
          } else state.pending=true
        }
        for(const p of m.inputs){
          if(!p.targets.some(t=>t.nodeId===node.id&&t.portId===port.id)) continue
          const v=incoming.get('in-'+p.id)
          if(v){state.known+=v.known;state.pending ||= v.pending;state.optional ||= v.optional}
        }
        const nestedRef=node.nodeType==='composite'?readCompositeInstanceRef(node.config):null
        const nested=node.nodeType==='composite'?(nestedRef?lookup(nestedRef.capabilityId,nestedRef.version):readCompositeManifest(node.config)):null
        const exposed=nested?.inputs.find(p=>'in-'+p.id===port.id)
        if (!state.known && exposed && compositeDefaultInputValue(exposed)!==null) state.known=1
        if(required && !state.known && !state.pending)
          issues.push({code:packets ? 'INPUT_REQUIRED':'REQUIRED_INPUT_UNBOUND',nodeId:owner??node.id,portId:port.id,path:prefix+node.id,message:'固定节点 '+prefix+node.id+' 的必填输入 '+port.id+' 没有可消费来源'})
        supplies.set(port.id,state)
        if(port.exclusiveGroup){
          const g=groups.get(port.exclusiveGroup)??{sum:0,pending:false,optional:false,id:port.id}
          g.sum+=state.known;g.pending ||=state.pending;g.optional ||=state.optional;groups.set(port.exclusiveGroup,g)
        }
      }
      for(const [group,g] of groups) if(g.sum>1 || (!g.sum&&!g.pending&&!g.optional))
        issues.push({code:'INPUT_EXCLUSIVE_GROUP',nodeId:owner??node.id,portId:g.id,path:prefix+node.id,message:'固定节点 '+prefix+node.id+' 互斥输入组 '+group+' 需要恰好一个来源'})
      if(descend && node.nodeType==='composite'){
        const ref=readCompositeInstanceRef(node.config)
        const nested=ref?lookup(ref.capabilityId,ref.version):readCompositeManifest(node.config)
        if(nested) visit(nested,supplies,active,prefix+node.id+'.',owner??node.id)
      }
    }
    // A malformed explicit asset reference must not be returned as a typed
    // public output even if no required input consumes it. Keep the consumer's
    // missing-input diagnosis first when both conditions apply.
    for(const node of m.graph.nodes){
      const kind=fixedAssetKind(node)
      if(kind && node.mediaRefs?.length && !hasFixedAssetOutput(node,kind))
        issues.push({code:'PORT_TYPE_MISMATCH',nodeId:owner??node.id,portId:'out-'+kind,path:prefix+node.id,
          message:'固定素材 '+prefix+node.id+' 的原引用不符合 '+kind+' 类型'})
    }
  }
  visit(manifest,counts,new Set(),'graph.nodes.')
  return issues
}
