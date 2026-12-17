import type Database from 'better-sqlite3'
import { z } from 'zod'
import type { ProjectFile } from '../../shared/types'
import { FlowMcpCarrierConfigSchema, FLOW_MCP_TOOL_REF, flowMcpGraphIssues, type FlowMcpTool } from '../../shared/agent-flow/flow-mcp-tool'
import { AgentNodeConfigSchema } from '../../shared/agent-flow/node-contracts'
import { ProfessionalIdSchema } from '../../shared/agent-flow/professional-contract'
import { professionalContractHash } from './professional-skills'
import { AgentTaskSnapshotSchema, type AgentTaskSnapshot } from '../../shared/agent-flow/runtime-contracts'
import type { EffectiveInputSelector } from '../../shared/agent-flow/effective-input-contract'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { CoordinationStore } from './coordination-store'
import { FlowAssetStore } from './asset-store'
import { projectSemanticRevision } from './command-intent'
import { readHostedInputProjections } from './host-effective-input-plan'
import { rejectFlowMcp, type PrepareFlowMcpIntentInput } from './flow-mcp-intent'

export const FlowMcpTaskScopeSchema = z.object({
  projectId: ProfessionalIdSchema, coordinatorNodeId: ProfessionalIdSchema, runId: ProfessionalIdSchema,
  ownerNodeId: ProfessionalIdSchema, taskId: ProfessionalIdSchema, carrierNodeId: ProfessionalIdSchema,
  round: z.number().int().min(1), waitRevision: z.number().int().nonnegative()
}).strict()
export type FlowMcpTaskScope = z.infer<typeof FlowMcpTaskScopeSchema>
export type FlowMcpScopePhase = 'execute' | 'reconcile'
export interface LiveFlowMcpTask {
  readonly scope: FlowMcpTaskScope
  readonly task: AgentTaskSnapshot
  readonly tool: FlowMcpTool
  readonly selectors: readonly EffectiveInputSelector[]
  readonly labels: { flow: string; stage: string }
  readonly project: ProjectFile
}
interface Shape { id?: string; type?: string; props?: { nodeType?: string; config?: string } }
interface TaskRow { agent_node_id: string; snapshot_json: string; wait_revision: number; state: string; wait_kind: string | null }

function scopeChanged(): never { return rejectFlowMcp('FLOW_MCP_SCOPE_CHANGED') }
function shape(project: ProjectFile, id: string, type: string): Shape {
  const records = (project.tldrawSnapshot as { store?: Record<string, Shape> } | null)?.store
  const item = records?.[id]
  if (!item || item.id !== id || item.type !== 'node-card' || item.props?.nodeType !== type ||
      project.nodes.filter((node) => node.id === id && node.type === type).length !== 1) return scopeChanged()
  return item
}
function config(item: Shape): unknown {
  try { return JSON.parse(item.props?.config ?? '') } catch { return scopeChanged() }
}

/** Validate live authority without reading any asset body, supplier secret, or model context. */
export function readLiveFlowMcpTask(
  db: Database.Database, project: ProjectFile, raw: FlowMcpTaskScope, phase: FlowMcpScopePhase
): LiveFlowMcpTask {
  const request = FlowMcpTaskScopeSchema.safeParse(raw)
  if (!request.success || project.meta.id !== raw.projectId) return scopeChanged()
  const s = request.data
  const store = new CoordinationStore(db)
  const run = store.latest(s.projectId, s.coordinatorNodeId)
  const child = run?.children.findLast(({ nodeId }) => nodeId === s.ownerNodeId)
  const frozen = run?.config.graph
  if (
    !run || run.taskId !== s.runId || run.projectId !== s.projectId || run.paused ||
    !(phase === 'execute' ? ['running', 'waiting'] : ['running', 'waiting', 'blocked']).includes(run.state) ||
    run.config.role !== 'coordinator' || run.config.executionMode !== 'graph' ||
    !child || child.taskId !== s.taskId || (child.round ?? 1) !== s.round ||
    new Set([s.coordinatorNodeId, s.ownerNodeId, s.carrierNodeId]).size !== 3 ||
    [s.coordinatorNodeId, s.ownerNodeId, s.carrierNodeId].some((id) => store.owner(s.projectId, id) !== s.runId) ||
    frozen?.inputProtocol !== 'scoped-v2' || flowMcpGraphIssues(frozen).length
  ) return scopeChanged()
  const owner = frozen.nodes.find(({ nodeId }) => nodeId === s.ownerNodeId)
  const carrier = frozen.nodes.find(({ nodeId }) => nodeId === s.carrierNodeId)
  if (owner?.kind !== 'agent' || !owner.professional || !owner.scopedInputs || carrier?.toolOf !== s.ownerNodeId ||
      !owner.allowedNodeIds?.includes(s.carrierNodeId) || !carrier.flowMcpTool) return scopeChanged()
  const savedCoordinator = AgentNodeConfigSchema.safeParse(config(shape(project, s.coordinatorNodeId, 'agent')))
  const savedCarrier = FlowMcpCarrierConfigSchema.safeParse(config(shape(project, s.carrierNodeId, FLOW_MCP_TOOL_REF.id)))
  shape(project, s.ownerNodeId, 'agent')
  if (!savedCoordinator.success || !savedCoordinator.data.graph || canonicalFlowJson(savedCoordinator.data.graph) !== canonicalFlowJson(frozen) ||
      !savedCarrier.success || savedCarrier.data.ownerNodeId !== s.ownerNodeId ||
      canonicalFlowJson(savedCarrier.data.tool) !== canonicalFlowJson(carrier.flowMcpTool)) return scopeChanged()
  const row = db.prepare(`SELECT agent_node_id,snapshot_json,wait_revision,state,wait_kind
    FROM flow_agent_tasks WHERE project_id=? AND task_id=?`).get(s.projectId, s.taskId) as TaskRow | undefined
  if (!row || row.agent_node_id !== s.ownerNodeId || row.wait_revision !== s.waitRevision ||
      (row.state !== 'running' && !(phase === 'reconcile' && row.wait_kind === 'reconcile' &&
        ['waiting', 'blocked'].includes(row.state)))) return scopeChanged()
  let snapshot: AgentTaskSnapshot
  try { snapshot = AgentTaskSnapshotSchema.parse(JSON.parse(row.snapshot_json)) }
  catch { return scopeChanged() }
  const hosted = snapshot.effectiveInputPlan
  const scope = hosted?.receipt.scope
  if (!hosted || !scope || snapshot.projectId !== s.projectId || snapshot.agentNodeId !== s.ownerNodeId ||
      snapshot.taskId !== s.taskId || snapshot.coordinatorTaskId !== s.runId ||
      snapshot.config.role !== 'specialist' || !snapshot.config.allowedNodeIds.includes(s.carrierNodeId) ||
      !snapshot.targets.some((target) => target.nodeId === s.carrierNodeId && target.contractVersion === 1) ||
      snapshot.professionalContractHash !== professionalContractHash(owner.professional) ||
      scope.stageKey !== s.ownerNodeId || scope.round !== s.round ||
      snapshot.semanticRevision !== projectSemanticRevision(project) ||
      !hosted.targetNodeIds.includes(s.carrierNodeId) || hosted.material?.targetNodeId === s.carrierNodeId ||
      child.effectiveInputPlan?.hash !== hosted.hash) return scopeChanged()
  return {
    scope: s, task: snapshot, project, tool: carrier.flowMcpTool,
    selectors: owner.scopedInputs.selectors, labels: { flow: frozen.name, stage: owner.title }
  }
}

/** Read only the exact granted fields for this carrier. Do not even load model-only/sibling refs. */
export function readFlowMcpArguments(
  live: LiveFlowMcpTask, assets: FlowAssetStore
): PrepareFlowMcpIntentInput['projections'] {
  const { scope, task, project } = live
  const hosted = task.effectiveInputPlan!
  for (const [index, entry] of hosted.receipt.entries.entries()) {
    if (entry.consumer.kind !== 'tool' || entry.consumer.nodeId !== scope.carrierNodeId) continue
    const binding = hosted.bindings[index]
    const port = entry.consumer.targetPortId
    const matches = project.edges.filter((edge) => edge.id === binding?.edgeId &&
      edge.to.nodeId === scope.carrierNodeId && edge.to.portId === port &&
      edge.from.nodeId === binding.sourceNodeId && edge.from.portId === entry.sourcePortId)
    if (matches.length !== 1 || binding?.targetNodeId !== scope.carrierNodeId || binding.targetPortId !== port ||
        !entry.path || !entry.required || entry.as !== 'json' ||
        !live.selectors.some((declared) => declared.sourceStageKey === entry.sourceStageKey &&
          declared.sourcePortId === entry.sourcePortId && declared.path === entry.path &&
          declared.required === entry.required && declared.as === entry.as &&
          canonicalFlowJson(declared.consumer) === canonicalFlowJson(entry.consumer))) return scopeChanged()
  }
  const values = readHostedInputProjections(hosted, {
    projectId: scope.projectId, runId: scope.runId, taskId: scope.taskId,
    definitionRevision: task.semanticRevision
  }, (ref) => assets.resolveInputs(scope.projectId, [ref])[0]!.value,
  (entry) => entry.consumer.kind === 'tool' && entry.consumer.nodeId === scope.carrierNodeId)
  return values.map(({ entry }) => {
    if (entry.consumer.kind !== 'tool' || entry.value.kind !== 'json' ||
        !(['string', 'number', 'boolean'].includes(typeof entry.value.data))) return scopeChanged()
    return { targetPortId: entry.consumer.targetPortId, value: entry.value.data as string | number | boolean }
  })
}
