import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../shared/types'
import type { NodeShape } from '../../shared/engine/executor-types'
import { buildProjectionShape } from '../../shared/agent-access/run-ops'
import { DETERMINISTIC_PROJECTIONS, readPinnedOutputs } from '../../shared/engine/deterministic-projections'
import { matchesPinnedAsset } from '../../shared/engine/output-visibility'
import { isLegacyArchivedExecutionResult } from '../../shared/engine/archived-execution-result'
import { readStoredNodeRunStatus } from '../../shared/engine/run-status'
import { NodeExecuteCommandSchema, type FlowCommandReceipt } from '../../shared/agent-flow/commands'
import { deriveFlowReviewBindings, flowNodeCapabilityRef, type FlowGraph, type FlowNode, resolveFlowNodeDimensions } from '../../shared/agent-flow/flow-graph'
import { AgentFlowAssetRefSchema } from '../../shared/agent-flow/node-contracts'
import { revisionProjectionMatches } from '../../shared/agent-flow/stage-revision-projection'
import { agentReplyOutputProjection } from '../../shared/agent-flow/agent-outputs'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { AgentRuntimeError, AgentResumeSchema } from '../../shared/agent-flow/runtime-contracts'
import { hostedCommandInputs } from './host-effective-input-plan'
import { projectSemanticRevision } from './command-intent'
import { FlowTaskStore, agentThread, type AgentTaskRecord } from './task-store'
import { FlowReviewStore, reviewBinding, reviewDigest } from './review-store'
import { scopedReworkFeedback } from './scoped-review-evidence'
import { effectiveInputScopeHash } from '../../shared/agent-flow/effective-input-plan'
import { hostEffectiveInputPlanHash } from './host-effective-input-plan'
import { FlowCollaborationStore, type CollaborationEvent } from './collaboration-store'
import type { StoredHumanGate } from '../../shared/agent-flow/human-gate'
import type { CoordinationRun } from './coordination-store'
import type { FlowAssetStore } from './asset-store'

const same=(a:unknown,b:unknown): boolean=>canonicalFlowJson(a??null)===canonicalFlowJson(b??null)
const nonempty=(v:unknown):v is string=>typeof v==='string'&&!!v
const deny=():never=>{throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')}

/** First collaborative lane keeps the original professional contract, with a fresh
 * explicit approval of exactly one newly committed text proposal. Editing/rejection and
 * further discussion are separate unsupported scopes rather than authority to rerun. */
export function isRefreshCollaborative(stage:FlowNode):boolean{
  const p=stage.professional
  return stage.kind==='agent'&&stage.participation==='collaborative'&&!!p&&p.approval==='human'&&
    p.outputs.length===1&&p.outputs[0].kind==='text'&&p.outputs[0].portId==='out-text'&&
    p.outputs[0].minCount===1&&p.outputs[0].maxCount===1&&stage.decisions?.allowed.includes('approve')===true
}
/** Optional deterministic text-revision producer with exactly one separately selected review.
 * This shape check is not authorization; the coordinator must bind both ids to one operation. */
export function textRefreshReview(graph:FlowGraph,stage:FlowNode):FlowNode|undefined {
  const contract=stage.professional
  if(stage.kind!=='agent'||stage.participation!=='autonomous'||!contract||
    contract.approval!=='ai-review'||contract.outputs.length!==1||
    contract.outputs[0].kind!=='text'||contract.outputs[0].portId!=='out-text'||
    contract.outputs[0].minCount!==1||contract.outputs[0].maxCount!==1||contract.method)return
  const reviews=graph.nodes.filter(n=>n.kind==='review'&&deriveFlowReviewBindings(graph,n).responsibleNodeId===stage.nodeId)
  if(reviews.length!==1)return
  const r=reviews[0],b=deriveFlowReviewBindings(graph,r)
  if(!r.review||!['stop','rework'].includes(r.review.rejectPolicy)||!r.scopedInputs||r.loop||r.piSkillMethod||!r.modelDefinitionId||
    r.scopedInputs.selectors.length!==1||b.subjectSources.length!==1||b.subjectSources[0].nodeId!==stage.nodeId||
    b.subjectSources[0].portId!=='out-text'||b.gatedNodeIds.length)return
  return r
}
/** Exactly one owned deterministic text processor; no external/private MCP/search/method/review/loop.
 * Human approval is a new scoped gate, not a flag inherited from the previous stage. */
export function supportedRefreshAgent(graph:FlowGraph,file:ProjectFile,stage:FlowNode):boolean{
  const collaborative=isRefreshCollaborative(stage),review=textRefreshReview(graph,stage)
  if(graph.inputProtocol!=='scoped-v2'||stage.kind!=='agent'||stage.toolOf||
    (!collaborative&&!review&&(!!stage.professional||resolveFlowNodeDimensions(stage).decider!=='none'))||stage.piSkillMethod||
    stage.loop||stage.inputs||!stage.scopedInputs||!stage.modelDefinitionId||
    stage.allowedNodeIds?.length!==1||
    stage.tools?.length!==1||stage.tools[0].id!=='node.execute'||stage.tools[0].version!=='1'||
    (!review&&graph.nodes.some(n=>n.kind==='review'&&deriveFlowReviewBindings(graph,n).responsibleNodeId===stage.nodeId)))return false
  const toolId=stage.allowedNodeIds[0]
  const owned=graph.nodes.filter(n=>n.toolOf===stage.nodeId)
  if(owned.length!==1||owned[0].nodeId!==toolId||owned[0].kind!=='capability')return false
  const cap=flowNodeCapabilityRef(owned[0]),physical=file.nodes.find(n=>n.id===toolId)
  const saved=buildProjectionShape(file,toolId)
  if(!cap||cap.kind!=='node'||cap.version!=='1'||!['text-pass','text-template'].includes(cap.id)||
    physical?.type!=='processor'||physical.contractVersion!==1||saved?.props.nodeType!=='processor')return false
  try{
    const config=JSON.parse(String(saved.props.config))
    return config.operation===(cap.id==='text-pass'?'pass':'template')
  }catch{return false}
}

/** Specialist proof differs from capability: the immutable result belongs to its private
 * tool but the business Agent's saved logical port AND its task/plan must independently agree. */
type ProofInput={db:Database.Database;run:CoordinationRun;file:ProjectFile;assets:FlowAssetStore;nodeId:string;taskId:string}
function exactApprovedEvent(db:Database.Database,record:AgentTaskRecord,gateId:string,waitRevision:number,refs:FlowCommandReceipt['outputRefs'],roleId:string): CollaborationEvent | undefined{
  const thread=agentThread(record.snapshot)
  const events=new FlowCollaborationStore(db).read(thread).filter(e=>e.action==='submit'&&
    e.projectId===record.snapshot.projectId&&e.nodeId===record.snapshot.agentNodeId&&e.taskId===record.snapshot.taskId&&
    e.waitRevision===waitRevision&&e.humanDecision?.gateId===gateId)
  if(events.length!==1)return undefined
  const e=events[0]
  return e.actor?.kind==='user'&&e.actor.roleId===roleId&&e.humanDecision?.action==='approve'&&
    e.humanDecision.sourceEventId===e.eventId&&same(e.humanDecision.outputRefs,refs)?e:undefined
}
function exactConsumedApproval(db:Database.Database,record:AgentTaskRecord,w:NonNullable<NonNullable<CoordinationRun['stageRefresh']>['humanWait']>,refs:FlowCommandReceipt['outputRefs']):boolean{
  if(!w.gateId||!w.roleId||w.waitRevision!==record.waitRevision||w.taskId!==record.snapshot.taskId||
    !same(w.proposalRefs,refs))return false
  const event=exactApprovedEvent(db,record,w.gateId,w.waitRevision,refs,w.roleId)
  if(!event?.humanDecision||!new FlowTaskStore(db).humanAccepted(agentThread(record.snapshot),refs))return false
  const rows=db.prepare('SELECT signature,event_id FROM flow_agent_responses WHERE thread=? AND wait_revision=?')
    .all(agentThread(record.snapshot),w.waitRevision) as Array<{signature:string;event_id:string}>
  if(rows.length!==1)return false
  const response=AgentResumeSchema.safeParse(JSON.parse(rows[0].signature))
  return response.success&&response.data.kind==='human'&&response.data.accepted===true&&
    same(response.data.humanDecision,event.humanDecision)
}
// A normal review retry and a first manually selected review can share the numeric
// round. Domain-separate their request identities; neither can consume the other verdict.
export function selectiveReviewRequest(run:CoordinationRun,operationId:string,reviewNodeId:string,round:number):string{
  return reviewDigest(['selective-review-v1',run.projectId,run.taskId,operationId,reviewNodeId,run.scopeRevision,round])
}
// Prove each bound prior rejection backwards to the explicit first task of this operation.
// A snapshot marker by itself is not permission to substitute a task, version, or input grant.
export function exactSelectiveRework(input:ProofInput,snapshot:AgentTaskRecord['snapshot']):boolean {
  const {db,run,file,nodeId,taskId}=input,a=run.stageRefresh
  const g=run.config.graph,stage=g?.nodes.find(n=>n.nodeId===nodeId)
  const review=g&&stage&&textRefreshReview(g,stage)
  if(!snapshot.rework)return !a?.reviewReworks?.length
  if(!a||a.taskIds[nodeId]!==taskId||a.quote.maxMinorUnits!==0||!review||review.review?.rejectPolicy!=='rework'||
    a.selectedNodeIds.length!==1||a.selectedNodeIds[0]!==review.nodeId||a.approvedNodeIds.length!==2)return false
  const history=a.reviewReworks??[],initial=reviewDigest([run.taskId,nodeId,run.reworkRound])
  if(history.length<1||(a.initialReviewRound??0)+history.length>review.review.maxReworks||history.at(-1)?.taskId!==taskId)return false
  const binding=reviewBinding(file,review.nodeId),tasks=new FlowTaskStore(db),reports=new FlowReviewStore(db)
  let next=snapshot
  for(let ix=history.length-1;ix>=0;ix--){
    const row=history[ix],round=(a.initialReviewRound??0)+ix+1,r=next.rework
    const previousTaskId=ix?history[ix-1].taskId:initial
    const request=selectiveReviewRequest(run,a.operationId,review.nodeId,round-1)
    if(!r||!next.parentTaskId||next.parentTaskId!==previousTaskId||next.taskId!==row.taskId||
      row.reviewRequestId!==request||r.originalTaskId!==initial||r.round!==round||
      r.reviewNodeId!==review.nodeId||r.criteria!==binding.shape.props.text||r.videoTargetNodeId)return false
    const report=reports.forRequest(run.projectId,request)
    if(!report||report.round!==round||report.decision.reviewRevision!==round-1||report.decision.passed||
      report.projectId!==run.projectId||report.nodeId!==review.nodeId||report.cycleId!==binding.cycleId||
      r.reviewId!==report.decision.reviewId||r.rulesVersion!==report.decision.rulesVersion||
      report.decision.rulesVersion!==binding.config.rulesVersion||r.feedback!==scopedReworkFeedback(report.decision)||
      r.reviewId!=='review-'+reviewDigest([run.projectId,request]).slice(0,24)||
      row.taskId!==reviewDigest([run.taskId,nodeId,r.reviewId,round])||
      !same(r.rejectedOutputs,report.decision.subjects))return false
    const prev=tasks.read(agentThread({projectId:run.projectId,agentNodeId:nodeId,taskId:previousTaskId}))
    const old=prev.snapshot.effectiveInputPlan,entry=report.scopedInputPlan?.receipt.entries[0]
    if(!old||old.material||old.receipt.scope.round!==round||prev.state!=='completed'||
      prev.snapshot.coordinatorTaskId!==run.taskId||prev.snapshot.agentNodeId!==nodeId||
      prev.snapshot.taskId!==previousTaskId||prev.snapshot.semanticRevision!==next.semanticRevision||
      !same(prev.outputRefs,r.rejectedOutputs)||entry?.deliveryId!==previousTaskId||!same(entry.ref,prev.outputRefs[0]))return false
    const scope={...old.receipt.scope,taskId:row.taskId,round:round+1}
    const expected={...old,receipt:{...old.receipt,scope,scopeHash:effectiveInputScopeHash(scope)}}
    if(!same({...expected,hash:hostEffectiveInputPlanHash(expected)},next.effectiveInputPlan))return false
    next=prev.snapshot
  }
  return next.taskId===initial&&!next.rework
}
function verifyAgentProof(input:ProofInput,waiting:boolean):{child:CoordinationRun['children'][number];receipt:FlowCommandReceipt;record:AgentTaskRecord;gate?:StoredHumanGate}{
  const {db,run,file,assets,nodeId,taskId}=input
  const a=run.stageRefresh,g=run.config.graph,stage=g?.nodes.find(n=>n.nodeId===nodeId)
  const child=run.children.findLast(c=>c.nodeId===nodeId)
  if(!a||a.taskIds[nodeId]!==taskId||!a.approvedNodeIds.includes(nodeId)||a.scopeRevision!==run.scopeRevision||
    !g||!stage||!supportedRefreshAgent(g,file,stage)||file.meta.id!==run.projectId||
    !child||child.taskId!==taskId||!['ready','running','waiting','blocked','completed'].includes(child.state)||child.adoptionPending||
    !child.effectiveInputPlan)return deny()
  const toolId=stage.allowedNodeIds![0],scope=child.effectiveInputPlan.receipt.scope
  try{
    const record=new FlowTaskStore(db).read(agentThread({projectId:run.projectId,agentNodeId:nodeId,taskId}))
    const snap=record.snapshot,collaborative=isRefreshCollaborative(stage)
    const gate=record.humanGate
    const refs=AgentFlowAssetRefSchema.array().length(1).parse(waiting?gate?.proposalRefs:record.outputRefs)
    if(waiting?(!collaborative||record.state!=='waiting'||record.waitKind!=='human'||!gate||gate.purpose!=='adoption'||
      gate.taskId!==taskId||gate.waitRevision!==record.waitRevision||gate.allowed.length!==1||gate.allowed[0]!=='approve'||
      !same(gate.candidates,refs)):(record.state!=='completed'||
      (collaborative?(record.waitKind!=='human'||!gate||!a.humanWait||gate.gateId!==a.humanWait.gateId||gate.taskId!==taskId||
        gate.waitRevision!==a.humanWait.waitRevision||gate.roleId!==a.humanWait.roleId||
        gate.allowed.length!==1||gate.allowed[0]!=='approve'||gate.purpose!=='adoption'||
        !same(gate.proposalRefs,refs)||!same(gate.candidates,refs)||!exactConsumedApproval(db,record,a.humanWait,refs)):(record.waitKind!==null||!!gate))))return deny()
    if(snap.projectId!==run.projectId||
      snap.agentNodeId!==nodeId||snap.taskId!==taskId||snap.coordinatorTaskId!==run.taskId||
      snap.config.interactionMode!==(collaborative?'collaborative':'autonomous')||!exactSelectiveRework(input,snap)||snap.revisionOf||snap.piSkillTaskPin||
      snap.semanticRevision!==projectSemanticRevision(file)||snap.effectiveInputPlan?.hash!==child.effectiveInputPlan.hash||
      scope.projectId!==run.projectId||scope.runId!==run.taskId||scope.taskId!==taskId||scope.stageKey!==nodeId||
      snap.targets.length!==1||snap.targets[0].nodeId!==toolId||snap.targets[0].contractVersion!==1||
      (child.state==='completed'?!same(child.outputs,refs):child.outputs.length!==0&&!(waiting&&same(child.outputs,refs))))return deny()
    const rows=db.prepare(`SELECT command_id,lease_id,run_id,target_node_id,command_json,receipt_json,state,admitted
      FROM flow_commands WHERE project_id=? AND task_id=?`).all(run.projectId,taskId) as Array<{
        command_id:string;lease_id:string;run_id:string;target_node_id:string;command_json:string;receipt_json:string;state:string;admitted:number}>
    if(rows.length!==1||rows[0].state!=='committed'||rows[0].admitted!==1||rows[0].target_node_id!==toolId)return deny()
    const row=rows[0],command=NodeExecuteCommandSchema.parse(JSON.parse(row.command_json))
    const receipt=JSON.parse(row.receipt_json) as FlowCommandReceipt
    const grant=hostedCommandInputs(child.effectiveInputPlan,toolId)
    const tool=buildProjectionShape(file,toolId),marker=tool?.meta.nodeRun as Record<string,unknown>|undefined
    if(!tool||!marker||receipt.state!=='committed'||command.commandId!==row.command_id||receipt.commandId!==row.command_id||
      command.projectId!==run.projectId||command.taskId!==taskId||command.agentNodeId!==nodeId||
      (command.parentCoordinatorTaskId!==undefined&&command.parentCoordinatorTaskId!==run.taskId)||
      command.targetNodeId!==toolId||command.contractVersion!==1||command.expectedSemanticRevision!==snap.semanticRevision||
      command.effectiveInputPlanHash!==child.effectiveInputPlan.hash||!same(command.inputs,grant.inputs)||
      !same(command.routedInputEdgeIds,grant.routedInputEdgeIds)||receipt.projectId!==run.projectId||receipt.taskId!==taskId||
      receipt.targetNodeId!==toolId||receipt.runId!==row.run_id||receipt.effectiveInputPlanHash!==child.effectiveInputPlan.hash||
      !same(receipt.inputs,command.inputs)||!same(receipt.outputRefs,refs)||!nonempty(receipt.nodeExecutionId)||
      !nonempty(receipt.inputFingerprint)||readStoredNodeRunStatus(marker)!=='success'||marker.runId!==row.run_id||
      marker.commandId!==row.command_id||marker.commandLeaseId!==row.lease_id||marker.nodeExecutionId!==receipt.nodeExecutionId||
      marker.inputFingerprint!==receipt.inputFingerprint||marker.effectiveInputPlanHash!==child.effectiveInputPlan.hash||
      !Array.isArray(marker.fixedInputs)||!same(marker.fixedInputs,command.inputs))return deny()
    const toolShape=tool as unknown as NodeShape
    if(readPinnedOutputs(tool.meta.pinnedOutput)||isLegacyArchivedExecutionResult(toolShape))return deny()
    const values=assets.resolveInputs(run.projectId,refs)
    const outputs=DETERMINISTIC_PROJECTIONS.processor(toolShape)
    const ref=refs[0],value=outputs[ref.sourcePortId]
    if(Object.keys(outputs).length!==1||ref.sourceNodeId!==toolId||!value||!matchesPinnedAsset(run.projectId,ref,{[ref.sourcePortId]:value},values[0]))return deny()
    if(!waiting){
      const logical=buildProjectionShape(file,nodeId)
      if(!logical||!revisionProjectionMatches(logical.meta,taskId,refs,agentReplyOutputProjection(refs,values.map(v=>v.value))))return deny()
    }
    return {child,record,gate,receipt:{...receipt,outputRefs:refs}}
  }catch{return deny()}
}
export function verifiedRefreshAgentOutput(input:ProofInput): Pick<ReturnType<typeof verifyAgentProof>, 'child' | 'receipt'>{
  const {child,receipt}=verifyAgentProof(input,false)
  return {child,receipt}
}
export function verifiedRefreshAgentWait(input:ProofInput): ReturnType<typeof verifyAgentProof> & { gate: StoredHumanGate; approved: boolean }{
  const proof=verifyAgentProof(input,true)
  if(!proof.gate)return deny()
  const gate=proof.gate
  return {...proof,gate,approved:!!exactApprovedEvent(input.db,proof.record,gate.gateId,gate.waitRevision,gate.proposalRefs,gate.roleId)}
}
