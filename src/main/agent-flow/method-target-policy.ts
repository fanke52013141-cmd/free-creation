import type { FlowGraph } from '../../shared/agent-flow/flow-graph'
import { FlowJsonModelPinSchema } from '../../shared/agent-flow/flow-json-model'
import { ProfessionalSkillRefSchema } from '../../shared/agent-flow/professional-contract'
import type { SqliteModelHost } from '../model-host/sqlite-model-host'
type ModelHost=Pick<SqliteModelHost,'getModel'|'getConnection'|'getValidation'|'getBinding'>
import { flowChatProtocolSupported, resolveFlowToolModelBinding } from '../model-host/flow-model-binding'
import type { MethodBindingAdmission } from './method-package'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'

const reject = (): never => {throw new AgentRuntimeError('METHOD_TARGET_BINDING_UNAVAILABLE','method-preview')}
/** This check is synchronous and checks shape only. Catalog identities must
 * additionally pass assertTargetModels before a preview can be saved. */
export const validTargetBinding: MethodBindingAdmission = (s,v) => {
  switch(s.kind) {
    case 'method':return ProfessionalSkillRefSchema.safeParse(v).success
    case 'model':case 'feature':return typeof v === 'string' && v.length>0 && v.length<=200
    case 'field':return typeof v==='string' && v.length<=512
    case 'condition':return v===null || typeof v==='string' || typeof v==='boolean' || (typeof v==='number' && Number.isFinite(v))
    case 'text':return typeof v==='string' && v.trim().length>0 && v.length<=8192
  }
}
/** Metadata-only discovery. Never read a secret or call validation/provider.
 * The actual run still performs its original independent admission/preflight. */
export async function assertTargetModels(host: ModelHost, graph: FlowGraph): Promise<void> {
  const agents=new Set(graph.nodes.flatMap(n=>n.modelDefinitionId?[n.modelDefinitionId]:[]))
  for(const id of agents) await resolveFlowToolModelBinding(host,id,{},'preflight')
  for(const n of graph.nodes){
    const p=n.params
    if(!p || (p.featureKey===undefined && p.expectedModelKey===undefined))continue
    const pin=FlowJsonModelPinSchema.safeParse({featureKey:p.featureKey,expectedModelKey:p.expectedModelKey,requestBudgetBytes:p.requestBudgetBytes})
    if(!pin.success)return reject()
    const binding=await host.getBinding(pin.data.featureKey)
    if(!binding?.enabled || binding.target.operation!=='text.generate' ||
       binding.target.connectionId+'::'+binding.target.modelId!==pin.data.expectedModelKey)return reject()
    const def=await host.getModel(binding.modelDefinitionId)
    if(!def?.enabled || def.connectionId!==binding.target.connectionId || def.modelId!==binding.target.modelId ||
       !def.capabilities.some(c=>c.operation==='text.generate'))return reject()
    const connection=await host.getConnection(def.connectionId)
    if(!connection?.enabled || !flowChatProtocolSupported(connection.protocol))return reject()
    const evidence=await host.getValidation(def.connectionId,def.id,'text.generate')
    if(evidence?.status!=='verified')return reject()
  }
}
