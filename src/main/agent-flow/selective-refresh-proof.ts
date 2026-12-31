import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../shared/types'
import type { NodeShape } from '../../shared/engine/executor-types'
import { buildProjectionShape } from '../../shared/agent-access/run-ops'
import { DETERMINISTIC_PROJECTIONS, readPinnedOutputs } from '../../shared/engine/deterministic-projections'
import { matchesPinnedAsset } from '../../shared/engine/output-visibility'
import { isLegacyArchivedExecutionResult } from '../../shared/engine/archived-execution-result'
import { readStoredNodeRunStatus } from '../../shared/engine/run-status'
import { NodeExecuteCommandSchema, type FlowCommandReceipt } from '../../shared/agent-flow/commands'
import { AgentFlowAssetRefSchema } from '../../shared/agent-flow/node-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { hostedCommandInputs } from './host-effective-input-plan'
import { projectSemanticRevision } from './command-intent'
import type { CoordinationRun } from './coordination-store'
import type { FlowAssetStore } from './asset-store'

const same = (a: unknown,b: unknown): boolean =>
  canonicalFlowJson(a ?? null) === canonicalFlowJson(b ?? null)
const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v
function deny(): never {
  throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
}

/** A refresh result is formal only if a previously admitted *exact* command, its
 * committed immutable refs and the persisted canvas projection all agree.
 * No model, ledger claim/admission, mutation, replay or network call is made. */
export function verifiedRefreshOutput(input:{
  db:Database.Database; run:CoordinationRun; file:ProjectFile; assets:FlowAssetStore
  nodeId:string; taskId:string
}):{child:CoordinationRun['children'][number]; receipt:FlowCommandReceipt} {
  const {db,run,file,assets,nodeId,taskId}=input
  const admission=run.stageRefresh
  const child=run.children.find(c=>c.nodeId===nodeId&&c.taskId===taskId)
  const scope=child?.effectiveInputPlan?.receipt.scope
  const node=file.nodes.find(n=>n.id===nodeId)
  if (!admission || admission.taskIds[nodeId]!==taskId || !admission.approvedNodeIds.includes(nodeId) ||
    admission.scopeRevision!==run.scopeRevision || file.meta.id!==run.projectId ||
    !child || run.children.filter(c=>c.nodeId===nodeId&&c.taskId===taskId).length!==1 ||
    !['ready','completed'].includes(child.state) || child.adoptionPending || !child.effectiveInputPlan ||
    !scope || scope.projectId!==run.projectId || scope.runId!==run.taskId || scope.stageKey!==nodeId ||
    scope.taskId!==taskId || !node || !['ai-process','processor'].includes(node.type)) return deny()
  const rows=db.prepare(`SELECT command_id,lease_id,run_id,command_json,receipt_json,state,admitted
    FROM flow_commands WHERE project_id=? AND task_id=? AND target_node_id=?`)
    .all(run.projectId,taskId,nodeId) as Array<{
      command_id:string;lease_id:string;run_id:string;command_json:string;receipt_json:string;state:string;admitted:number
    }>
  if(rows.length!==1||rows[0].state!=='committed'||rows[0].admitted!==1) return deny()
  const row=rows[0]
  try {
    const command=NodeExecuteCommandSchema.parse(JSON.parse(row.command_json))
    const receipt=JSON.parse(row.receipt_json) as FlowCommandReceipt
    const refs=AgentFlowAssetRefSchema.array().min(1).max(128).parse(receipt.outputRefs)
    const recorded=hostedCommandInputs(child.effectiveInputPlan,nodeId)
    const saved=buildProjectionShape(file,nodeId)
    const marker=saved?.meta.nodeRun as Record<string,unknown>|undefined
    if(!saved || !marker || command.projectId!==run.projectId || command.taskId!==taskId ||
      command.targetNodeId!==nodeId || command.parentCoordinatorTaskId!==run.taskId ||
      command.agentNodeId!==run.nodeId || command.commandId!==row.command_id ||
      command.contractVersion!==node.contractVersion ||
      command.expectedSemanticRevision!==projectSemanticRevision(file) ||
      command.effectiveInputPlanHash!==child.effectiveInputPlan.hash ||
      !same(command.inputs,recorded.inputs) || !same(command.routedInputEdgeIds,recorded.routedInputEdgeIds) ||
      receipt.state!=='committed'||receipt.commandId!==row.command_id||receipt.runId!==row.run_id||
      receipt.projectId!==run.projectId||receipt.taskId!==taskId||receipt.targetNodeId!==nodeId||
      receipt.effectiveInputPlanHash!==child.effectiveInputPlan.hash||!same(receipt.inputs,command.inputs)||
      !nonempty(receipt.nodeExecutionId)||!nonempty(receipt.inputFingerprint)||
      (child.state==='completed'?!same(child.outputs,refs):child.outputs.length!==0)||
      readStoredNodeRunStatus(marker)!=='success'||marker.runId!==row.run_id||
      marker.commandId!==row.command_id||marker.commandLeaseId!==row.lease_id||
      marker.nodeExecutionId!==receipt.nodeExecutionId||marker.inputFingerprint!==receipt.inputFingerprint||
      marker.effectiveInputPlanHash!==child.effectiveInputPlan.hash||
      !Array.isArray(marker.fixedInputs)||!same(marker.fixedInputs,command.inputs)) return deny()
    const shape=saved as unknown as NodeShape
    if(readPinnedOutputs(saved.meta.pinnedOutput)||isLegacyArchivedExecutionResult(shape))return deny()
    const projector=DETERMINISTIC_PROJECTIONS[node.type]
    if(!projector)return deny()
    const actual=projector(shape)
    const ports=Object.keys(actual)
    if(refs.length!==ports.length||new Set(refs.map(r=>r.sourcePortId)).size!==refs.length)return deny()
    const versions=assets.resolveInputs(run.projectId,refs)
    for(let i=0;i<refs.length;i++){
      const ref=refs[i], value=actual[ref.sourcePortId]
      if(ref.sourceNodeId!==nodeId||!value||!matchesPinnedAsset(run.projectId,ref,{[ref.sourcePortId]:value},versions[i]))
        return deny()
    }
    return {child,receipt:{...receipt,outputRefs:refs}}
  } catch { return deny() }
}
