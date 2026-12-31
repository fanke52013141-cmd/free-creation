import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../shared/types'
import type { FlowNode } from '../../shared/agent-flow/flow-graph'
import { HumanTaskNodeConfigSchema } from '../../shared/agent-flow/node-contracts'
import { NodeExecuteCommandSchema, type FlowCommandReceipt } from '../../shared/agent-flow/commands'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { buildProjectionShape } from '../../shared/agent-access/run-ops'
import { recoverHumanTaskAttempt } from './human-task-recovery'
import { hostedCommandInputs } from './host-effective-input-plan'
import { projectSemanticRevision } from './command-intent'
import type { CoordinationRun, CoordinationStore } from './coordination-store'
import type { FlowAssetStore } from './asset-store'

const same=(a:unknown,b:unknown): boolean=>canonicalFlowJson(a??null)===canonicalFlowJson(b??null)
const deny=():never=>{throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')}
type Child=CoordinationRun['children'][number]
type Context={db:Database.Database;store:CoordinationStore;assets:FlowAssetStore;run:CoordinationRun;file:ProjectFile;nodeId:string;taskId:string}
type Row={command_id:string;state:string;admitted:number;principal:string;command_json:string;receipt_json:string;run_id:string}

/** First controlled C4 lane is pure text, with no implicit invocation, loop, or professional review. */
export function supportedRefreshHuman(file:ProjectFile,node:FlowNode):boolean{
  if(node.kind!=='human-task'||node.loop||node.professional||node.toolOf||node.humanOutputType!=='text')return false
  const physical=file.nodes.find(n=>n.id===node.nodeId)
  const shape=buildProjectionShape(file,node.nodeId)
  if(!physical||physical.type!=='human-task'||!shape||typeof shape.props.config!=='string')return false
  try{return HumanTaskNodeConfigSchema.parse(JSON.parse(shape.props.config)).outputType==='text'}catch{return false}
}

function exact(ctx:Context):{child:Child;meta:Record<string,unknown>;rows:Row[];open:FlowCommandReceipt}{
  const {db,run,file,nodeId,taskId,store}=ctx
  const a=run.stageRefresh
  const child=run.children.findLast(c=>c.nodeId===nodeId)
  const stage=run.config.graph?.nodes.find(n=>n.nodeId===nodeId)
  const meta=buildProjectionShape(file,nodeId)?.meta
  const scope=child?.effectiveInputPlan?.receipt.scope
  if(!a||a.taskIds[nodeId]!==taskId||!a.approvedNodeIds.includes(nodeId)||a.scopeRevision!==run.scopeRevision||
    !stage||!supportedRefreshHuman(file,stage)||!child||child.taskId!==taskId||
    run.children.filter(c=>c.nodeId===nodeId).length!==1||!child.effectiveInputPlan||
    !scope||scope.projectId!==run.projectId||scope.runId!==run.taskId||scope.stageKey!==nodeId||scope.taskId!==taskId||
    file.meta.id!==run.projectId||!meta||store.owner(run.projectId,run.nodeId)!==run.taskId||
    store.owner(run.projectId,nodeId)!==run.taskId)return deny()
  const openAttempt=child.refreshHumanOpen??(['ready','blocked'].includes(child.state)&&!child.humanTaskAttempt?.submissionHash?child.humanTaskAttempt:undefined)
  const rows=db.prepare(`SELECT command_id,state,admitted,principal,command_json,receipt_json,run_id FROM flow_commands
    WHERE project_id=? AND task_id=? AND target_node_id=?`).all(run.projectId,taskId,nodeId) as Row[]
  const row=rows.find(r=>r.command_id===openAttempt?.commandId)
  if(!row||row.state!=='skipped'||row.admitted!==1||row.principal!=='internal'||rows.length>2)return deny()
  try{
    const c=NodeExecuteCommandSchema.parse(JSON.parse(row.command_json))
    const receipt=JSON.parse(row.receipt_json) as FlowCommandReceipt
    const expected=hostedCommandInputs(child.effectiveInputPlan,nodeId)
    if(!c.scopedHumanTask||c.agentNodeId!==run.nodeId||c.parentCoordinatorTaskId!==run.taskId||
      c.projectId!==run.projectId||c.taskId!==taskId||c.targetNodeId!==nodeId||c.commandId!==row.command_id||
      c.expectedSemanticRevision!==projectSemanticRevision(file)||c.effectiveInputPlanHash!==child.effectiveInputPlan.hash||
      !same(c.inputs,expected.inputs)||!same(c.routedInputEdgeIds,expected.routedInputEdgeIds)||
      receipt.state!=='skipped'||receipt.code!=='FLOW_EXECUTION_SKIPPED'||receipt.commandId!==row.command_id||
      receipt.projectId!==run.projectId||receipt.taskId!==taskId||receipt.targetNodeId!==nodeId||
      receipt.runId!==row.run_id||receipt.effectiveInputPlanHash!==child.effectiveInputPlan.hash||
      !same(receipt.inputs,c.inputs)||receipt.outputRefs.length)return deny()
    return {child,meta,rows,open:receipt}
  }catch{return deny()}
}
function recover(ctx:Context,child:Child,meta:Record<string,unknown>,attempt:Child['humanTaskAttempt'],state:'ready'|'waiting'): ReturnType<typeof recoverHumanTaskAttempt>{
  const proof=structuredClone(ctx.run)
  const c=proof.children.findLast(x=>x.nodeId===child.nodeId)!
  c.state=state
  c.humanTaskAttempt=attempt
  return recoverHumanTaskAttempt(ctx.db,ctx.store,ctx.assets,proof,c,ctx.file,meta)
}
/** Wait proven by saved C4 view, matching skipped-open ledger, and exact frozen inputs.
 * Neither reading the wait nor recovering it can apply human input. */
export function verifiedRefreshHumanWait(ctx:Context): { child: Child; meta: Record<string, unknown>; open: FlowCommandReceipt; result: Extract<ReturnType<typeof recover>, { state: 'waiting' }> }{
  const {child,meta,rows,open}=exact(ctx)
  if(rows.length!==1||!['ready','waiting','blocked'].includes(child.state))return deny()
  const result=recover(ctx,child,meta,{commandId:open.commandId},'ready')
  if(!result||result.state!=='waiting')return deny()
  return {child,meta,open,result}
}
export function verifiedRefreshHumanOutput(ctx:Context):{child:Child;receipt:FlowCommandReceipt}{
  const {child,meta,rows}=exact(ctx)
  const attempt=child.refreshHumanApplied??child.humanTaskAttempt
  if(!attempt?.submissionHash||rows.length!==2||!['waiting','blocked','completed'].includes(child.state))return deny()
  const row=rows.find(r=>r.command_id===attempt.commandId&&r.state==='committed'&&r.admitted===1&&r.principal==='internal')
  if(!row)return deny()
  const result=recover(ctx,child,meta,attempt,'waiting')
  if(!result||result.state!=='completed'||(child.state==='completed'?!same(child.outputs,result.outputs):child.outputs.length!==0))return deny()
  const receipt=JSON.parse(row.receipt_json) as FlowCommandReceipt
  return {child,receipt:{...receipt,outputRefs:result.outputs}}
}
