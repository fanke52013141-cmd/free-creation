import type Database from 'better-sqlite3'
import type { BrowserWindow } from 'electron'
import { IPC, type IpcEnvelope } from '../../shared/contracts'
import { MethodInspectInputSchema,type MethodTargetOptions,type Slot } from '../../shared/agent-flow/method-contracts'
import { assertBoundedMethodJson } from '../agent-flow/method-package'
import type { MethodPackageHost } from '../agent-flow/method-package-host'
import { FlowSkillStore } from '../agent-flow/skill-store'
import type { SqliteModelHost } from '../model-host/sqlite-model-host'
import { flowChatProtocolSupported,resolveFlowToolModelBinding } from '../model-host/flow-model-binding'
import { ipcMain,businessOperationAllowed } from '../security/license/business-ipc'
import { isTrustedFlowBusinessSender } from './stage-workspaces.ipc'
import type { FlowRendererTrust } from '../agent-flow/flow-renderer-trust'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { newTraceId, newSpanId } from '../../shared/observability'

/** File bytes are selected by the renderer's user, not read at a client-specified path.
 * Only explicit local menu metadata is returned, never connection urls, secrets or skill bodies. */
async function options(h:SqliteModelHost, db:Database.Database,slots:readonly Slot[]):Promise<MethodTargetOptions> {
  const connections=new Set(h.listConnections().filter(c=>c.enabled && flowChatProtocolSupported(c.protocol)).map(c=>c.id))
  const models=h.listModels().filter(d=>d.enabled && connections.has(d.connectionId) && d.capabilities.some(c=>c.operation==='text.generate'))
  const agents:MethodTargetOptions['agents']=[]
  if(slots.some(s=>s.kind==='model'&&!s.field.endsWith('expectedModelKey')))for(const d of models){
    try{await resolveFlowToolModelBinding(h,d.id,{},'preflight');agents.push({id:d.id,label:d.name})}
    catch(e){if(!e||typeof e!=='object'||!('code' in e)||!String(e.code).startsWith('AGENT_MODEL_'))throw e}
  }
  const processors:MethodTargetOptions['processors']=[]
  if(slots.some(s=>s.kind==='feature'||s.field.endsWith('expectedModelKey')))for(const d of models)if((await h.getValidation(d.connectionId,d.id,'text.generate'))?.status==='verified')
    processors.push({id:d.connectionId+'::'+d.modelId,label:d.name})
  const valid=new Set(processors.map(p=>p.id))
  const features=h.listBindings().filter(b=>b.enabled&&b.target.operation==='text.generate'&&valid.has(b.target.connectionId+'::'+b.target.modelId))
    .map(b=>({id:b.featureKey,label:b.featureKey}))
  const methods=(slots.some(s=>s.kind==='method')?new FlowSkillStore(db).inspectCatalog():[]).map(s=>({id:s.id+'@'+s.version,label:s.name+' · '+s.version,
    pin:{id:s.id,version:s.version,contentHash:s.contentHash,load:'required-core' as const}}))
  return {agents,processors,features,methods}
}
export function registerFlowMethodGui(window:()=>BrowserWindow|null, host:MethodPackageHost, catalog:SqliteModelHost, db:Database.Database, trust:FlowRendererTrust):void{
  for(const [phase,channel] of [['export',IPC.flowAgents.methodExport],['inspect',IPC.flowAgents.methodInspect],['import',IPC.flowAgents.methodImportPreview]] as const)
    ipcMain.handle(channel,async(e,raw):Promise<IpcEnvelope<unknown>>=>{
      const frame=e.senderFrame
      const trusted=(): boolean=>businessOperationAllowed()&&!!frame&&frame===e.senderFrame&&isTrustedFlowBusinessSender(window(),e,trust)
      const ctx={traceId:newTraceId(),spanId:newSpanId()}
      const start=Date.now()
      emitGatewayEvent('agent.desktop.started','流程方法操作开始',ctx,{attributes:{phase:'method-'+phase}})
      try{
        if(!trusted())throw Error('FLOW_SENDER_REJECTED')
        assertBoundedMethodJson(raw)
        let data:unknown
        if(phase==='export')data=host.exportVersion(raw)
        else if(phase==='inspect'){
          const q=MethodInspectInputSchema.parse(raw)
          const pkg=host.inspect(q.projectId,q.methodPackage)
          const choices=await options(catalog,db,pkg.slots)
          host.checkProject(q.projectId)
          data={methodPackage:pkg,options:choices}
        }else{
          const p=await host.importPreview(raw,trusted)
          data={projectId:p.projectId,buildId:p.buildId}
        }
        if(!trusted())throw Error('FLOW_SENDER_REJECTED')
        emitGatewayEvent('agent.desktop.completed','流程方法操作完成',ctx,{status:'success',durationMs:Date.now()-start,attributes:{phase:'method-'+phase}})
        return {ok:true,data}
      }catch(error){
        const candidate=error instanceof Error?((error as {code?:string}).code??error.message).split(':')[0]:''
        const code=/^(?:WORKSPACE_|METHOD_|SKILL_|FLOW_|AGENT_|REQUEST_ID_)[A-Z0-9_]{1,75}$/.test(candidate)?candidate:'METHOD_INVALID_INPUT'
        emitGatewayEvent('agent.desktop.failed','流程方法操作未完成',ctx,{status:'failed',durationMs:Date.now()-start,attributes:{phase:'method-'+phase,code}})
        return {ok:false,error:{code,message:code}}
      }
    })
}
