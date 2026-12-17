import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../shared/types'
import {
  FlowCommandError, NodeExecuteCommandSchema, type FlowCommandReceipt, type NodeExecuteCommand
} from '../../shared/agent-flow/commands'
import { FlowMcpCarrierConfigSchema, FLOW_MCP_TOOL_REF, isPrivateFlowMcpCarrier } from '../../shared/agent-flow/flow-mcp-tool'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import type { FlowMcpControlledHost } from './flow-mcp-host'
import { flowMcpDigest, rejectFlowMcp } from './flow-mcp-intent'
import { FlowMcpLedger, type FlowMcpLedgerView } from './flow-mcp-ledger'
import type { FlowMcpTaskScope } from './flow-mcp-scope'
import type { AgentToolPort } from './ledger-tool'
import { readCommandInputPlan } from './command-input-plan'
import { CoordinationStore } from './coordination-store'
import { FlowAssetStore } from './asset-store'

interface BindingRow {
  project_id: string
  command_id: string
  task_id: string
  run_id: string
  target_node_id: string
  input_plan_hash: string
  inputs_json: string
  business_action_id: string | null
  signature: string
  created_at: number
}
interface RuntimeRows {
  node_id: string
  wait_revision: number
}

function intentError(): never { throw new FlowCommandError('FLOW_MCP_COMMAND_SCOPE_INVALID', 'flow-mcp-command') }

/** Private desktop runtime branch. Generic CLI, renderer grants, executors and public
 * node.execute never call this bridge. The default desktop registration is absent. */
export class FlowMcpRuntimeBridge {
  private readonly assets: FlowAssetStore
  private readonly ledger: FlowMcpLedger
  constructor(
    private readonly db: Database.Database,
    private readonly open: (id: string) => ProjectFile | null,
    private readonly host: FlowMcpControlledHost
  ) {
    this.assets = new FlowAssetStore(db, open)
    this.ledger = new FlowMcpLedger(db)
  }

  private row(projectId: string, commandId: string): BindingRow | undefined {
    return this.db.prepare('SELECT * FROM flow_mcp_command_bindings WHERE project_id=? AND command_id=?')
      .get(projectId, commandId) as BindingRow | undefined
  }
  hasCommand(projectId: string, commandId: string): boolean {
    return !!this.row(projectId, commandId)
  }
  private receipt(row: BindingRow, effect: FlowMcpLedgerView | undefined): FlowCommandReceipt {
    const base = {
      projectId: row.project_id, commandId: row.command_id, taskId: row.task_id, targetNodeId: row.target_node_id,
      runId: row.run_id, effectiveInputPlanHash: row.input_plan_hash,
      inputs: JSON.parse(row.inputs_json) as NodeExecuteCommand['inputs'], outputRefs: []
    }
    if (effect?.state === 'confirmed') {
      const ref = effect.evidence?.output
      if (!ref || ref.sourceNodeId !== row.target_node_id)
        return { ...base, state: 'failed', code: 'FLOW_MCP_PRIOR_RESULT_NOT_ATTACHABLE' }
      try { this.assets.resolveInputs(row.project_id, [ref]) }
      catch { return { ...base, state: 'unknown', code: 'FLOW_MCP_EVIDENCE_UNAVAILABLE' } }
      return { ...base, state: 'committed', outputRefs: [ref] }
    }
    if (effect?.state === 'cancelled-unstarted') return { ...base, state: 'cancelled', code: 'FLOW_MCP_NOT_SENT' }
    if (effect?.state === 'unknown' || effect?.state === 'possibly-sent')
      return { ...base, state: 'unknown', code: 'FLOW_MCP_EFFECT_UNRESOLVED' }
    return { ...base, state: 'pending', code: 'FLOW_MCP_CONFIRMATION_PENDING' }
  }
  readCommand(projectId: string, commandId: string): FlowCommandReceipt | undefined {
    const row = this.row(projectId, commandId)
    return row ? this.receipt(row, row.business_action_id ? this.ledger.read(projectId, row.business_action_id) : undefined) : undefined
  }
  orderedReceipts(projectId: string, taskId: string): Array<{ createdAt: number; receipt: FlowCommandReceipt }> {
    const rows = this.db.prepare(`SELECT * FROM flow_mcp_command_bindings WHERE project_id=? AND task_id=?
      ORDER BY created_at, command_id`).all(projectId, taskId) as BindingRow[]
    return rows.map((row) => ({ createdAt: row.created_at, receipt: this.receipt(row,
      row.business_action_id ? this.ledger.read(projectId, row.business_action_id) : undefined) }))
  }

  receipts(projectId: string, taskId: string): FlowCommandReceipt[] {
    return this.orderedReceipts(projectId, taskId).map(({ receipt }) => receipt)
  }

  /** Binding a task is not permission to execute. Skip the public executor catalog. */
  checkTarget(file: ProjectFile, runId: string, ownerNodeId: string, targetNodeId: string): string[] {
    const node = file.nodes.find(({ id }) => id === targetNodeId)
    const shape = (file.tldrawSnapshot as { store?: Record<string, { id?: string; type?: string;
      props?: { nodeType?: string; config?: string } }> } | undefined)?.store?.[targetNodeId]
    const store = new CoordinationStore(this.db)
    const run = store.byTask(file.meta.id, runId)
    const declaration = run?.config.graph?.nodes.find(({ nodeId }) => nodeId === targetNodeId)
    const owner = run?.config.graph?.nodes.find(({ nodeId }) => nodeId === ownerNodeId)
    if (!node || !isPrivateFlowMcpCarrier(node.type) || node.contractVersion !== 1 ||
        shape?.id !== targetNodeId || shape.type !== 'node-card' || shape.props?.nodeType !== FLOW_MCP_TOOL_REF.id ||
        !run || run.config.graph?.inputProtocol !== 'scoped-v2' || !declaration?.flowMcpTool ||
        declaration.toolOf !== ownerNodeId || owner?.kind !== 'agent' || !owner.professional ||
        !owner.allowedNodeIds?.includes(targetNodeId) || store.owner(file.meta.id, ownerNodeId) !== runId ||
        store.owner(file.meta.id, targetNodeId) !== runId) return intentError()
    let saved
    try { saved = FlowMcpCarrierConfigSchema.parse(JSON.parse(shape.props.config ?? '')) }
    catch { return intentError() }
    if (saved.ownerNodeId !== ownerNodeId || canonicalFlowJson(saved.tool) !== canonicalFlowJson(declaration.flowMcpTool))
      return intentError()
    this.host.assertConfigured(file.meta.id, saved.tool)
    return saved.tool.inputs.map(({ key }) => 'in-' + key)
  }

  private context(raw: NodeExecuteCommand): { command: NodeExecuteCommand; scope: FlowMcpTaskScope; signature: string } {
    const parsed = NodeExecuteCommandSchema.safeParse(raw)
    if (!parsed.success) return intentError()
    const command = parsed.data
    if (command.envelope || command.contextMaterial || command.videoRework || command.scopedHumanTask ||
        !command.effectiveInputPlanHash || command.contractVersion !== 1) return intentError()
    const file = this.open(command.projectId)
    if (!file) return intentError()
    const plan = readCommandInputPlan(this.db, file, command)
    if (!plan) return intentError()
    const runId = plan.receipt.scope.runId
    const facts = this.db.prepare(`SELECT r.node_id,t.wait_revision FROM flow_coordination_runs r
      JOIN flow_agent_tasks t ON t.project_id=r.project_id
      WHERE r.project_id=? AND r.task_id=? AND t.task_id=? AND t.agent_node_id=?`)
      .get(command.projectId, runId, command.taskId, command.agentNodeId) as RuntimeRows | undefined
    if (!facts) return intentError()
    this.checkTarget(file, runId, command.agentNodeId, command.targetNodeId)
    const scope = {
      projectId: command.projectId, coordinatorNodeId: facts.node_id, runId, ownerNodeId: command.agentNodeId,
      taskId: command.taskId, carrierNodeId: command.targetNodeId, round: plan.receipt.scope.round,
      waitRevision: facts.wait_revision
    }
    // Wait revision may legitimately advance on reconcile. The frozen command,
    // original business association and exact asset refs still cannot change.
    const fixed = { ...command, traceId: undefined, spanId: undefined }
    return { command, scope, signature: flowMcpDigest(['private-mcp-command-v1', fixed, plan.hash, runId]) }
  }

  async execute(raw: NodeExecuteCommand, signal: AbortSignal): Promise<FlowCommandReceipt> {
    const { command, scope, signature } = this.context(raw)
    this.db.transaction(() => {
      const old = this.row(command.projectId, command.commandId)
      if (old) {
        if (old.signature !== signature) return intentError()
        return
      }
      this.db.prepare(`INSERT INTO flow_mcp_command_bindings
        (project_id,command_id,task_id,run_id,target_node_id,input_plan_hash,inputs_json,signature,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(command.projectId, command.commandId, command.taskId, scope.runId, command.targetNodeId,
          command.effectiveInputPlanHash, canonicalFlowJson(command.inputs), signature, Date.now())
    }).immediate()
    // No native repeat prompt or call after this command has possibly sent.
    const existing = this.readCommand(command.projectId, command.commandId)
    if (existing && existing.state !== 'pending') return existing
    try {
      await this.host.execute(scope, signal, (entry) => {
        const saved = this.db.prepare(`UPDATE flow_mcp_command_bindings SET business_action_id=?
          WHERE project_id=? AND command_id=? AND signature=?
           AND (business_action_id IS NULL OR business_action_id=?)`)
          .run(entry.businessActionId, command.projectId, command.commandId, signature, entry.businessActionId)
        if (saved.changes !== 1) return intentError()
      })
    } catch (error) {
      const current = this.readCommand(command.projectId, command.commandId)
      if (current?.state === 'cancelled' || current?.state === 'unknown') return current
      throw error
    }
    return this.readCommand(command.projectId, command.commandId) ?? intentError()
  }

  /** Merge just this private native branch into the actual runtime port, not the public registry. */
  port(snapshot: { projectId: string; targets: Array<{ nodeId: string }> }, fallback: AgentToolPort): AgentToolPort {
    const file = this.open(snapshot.projectId)
    const ids = new Set(snapshot.targets.filter(({ nodeId }) =>
      file?.nodes.some((node) => node.id === nodeId && isPrivateFlowMcpCarrier(node.type))).map(({ nodeId }) => nodeId))
    return {
      ...fallback,
      isPrivateCarrier: (target) => ids.has(target),
      execute: (command, signal) => ids.has(command.targetNodeId)
        ? this.execute(command, signal)
        : fallback.execute(command, signal)
    }
  }

  /** Native application can call the already verified read-only reconciliation on an explicit action.
   * No GUI/CLI self-grant or automatic LangGraph recovery hookup is added here. */
  async reconcile(raw: NodeExecuteCommand, signal: AbortSignal): Promise<FlowCommandReceipt> {
    const { command, scope, signature } = this.context(raw)
    const row = this.row(command.projectId, command.commandId)
    if (!row || row.signature !== signature) return intentError()
    const receipt = this.readCommand(command.projectId, command.commandId)
    if (!receipt) return rejectFlowMcp('FLOW_MCP_INTENT_MISSING')
    if (receipt.state !== 'unknown') return receipt
    await this.host.reconcile(scope, signal)
    return this.readCommand(command.projectId, command.commandId) ?? intentError()
  }
}
