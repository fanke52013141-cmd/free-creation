import type Database from 'better-sqlite3'
import { coordinationWaitReason, isDispatchOnlyWait } from './coordination-wait'
import type { ProjectFile } from '../../shared/types'
import { graphCanvasVersion } from './graph-canvas-version'
import { verifyHumanTaskWait } from './human-task-input'
import { sampleCoordinationClock, type CoordinationTiming } from './coordination-clock'
import type {
  AgentNodeConfigSchema,
  StateMachineNodeConfigSchema
} from '../../shared/agent-flow/node-contracts'
import type { z } from 'zod'
import type { FlowAgentReply, FlowAgentRun, FlowAgentView } from '../../shared/agent-flow/desktop-tasks'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import type { ReviewDecision, HumanTaskBinding } from '../../shared/agent-flow/node-contracts'
import type { FlowRunOverview, FlowEventActorSource } from '../../shared/agent-flow/run-overview'

const MAX_EMBEDDED_CONTEXT_BYTES = 16 * 1024
const MAX_STORED_CONTEXT_BYTES = 4 * 1024 * 1024
const MAX_COORDINATION_RUN_BYTES = 8 * 1024 * 1024

export interface FrozenContinuation {
  phase: 'admitted' | 'returned'
  task: FlowAgentView
  refs: FlowAgentReply['refs']
  adoptionDigest?: string
}

interface StoredCoordinationContext {
  childTaskId: string
  manifestJson: string
}

export interface CoordinationReview {
  nodeId: string
  requestId: string
  state: 'ready' | 'pending' | 'passed' | 'rejected' | 'human-wait' | 'manual-wait'
  round: number
  decision?: ReviewDecision
  originalInputs?: FlowAgentReply['refs']
  reworkTaskId?: string
  responsibleNodeId?: string
  manualDefinition?: { text: unknown; content: unknown }
}

export interface CoordinationRun extends CoordinationTiming {
  projectId: string
  nodeId: string
  taskId: string
  /** Hash of the validated start request. Legacy records have no digest. */
  startDigest?: string
  goal: string
  config: z.infer<typeof AgentNodeConfigSchema>
  stateNodeId: string
  stateConfig: z.infer<typeof StateMachineNodeConfigSchema>
  scopeIds: string[]
  scopeRevision: string
  sourceGraph?: FlowRunOverview['sourceGraph']
  childIds: string[]
  state: FlowAgentView['state']
  phase: string
  revision: number
  waitRevision: number
  decisions: number
  paused: boolean
  code?: string
  contextWaitStageKey?: string
  contextWaitLimitBytes?: number
  contextWaitRetainedBytes?: number
  traceId: string
  spanId: string
  children: Array<{
    nodeId: string
    taskId: string
    goal: string
    completion: string
    inputs: FlowAgentReply['refs']
    state: string
    handoffNote?: string
    outputs: FlowAgentReply['refs']
    /** Exact host acceptance, no output text, method or model payload. */
    professionalDelivery?: {
      binding: import('../../shared/agent-flow/professional-validation').ProfessionalDeliveryBinding
      evidenceId?: string
    }
    /** BL-11：v2 子图循环体的轮次（缺省=1；非循环节点不写）。 */
    compositeWait?: { runId: string; stepKey: string }
    /** BL-21：capability 的「AI 产出、人采用」——交付已生成、等待人工采用。 */
    adoptionPending?: boolean
    adoptionDecision?: { eventId:string; digest:string; waitRevision:number }
    /** BL-21：可信 continue 已采用该 task 的固定交付；随运行持久化并供下游条件/审计读取。 */
    humanDecided?: boolean
    round?: number
    /** Manual revision attempt, separate from graph loop and review budgets. */
    stageRevisionRound?: number
    contextManifest?: import('../../shared/agent-flow/stage-contracts').ContextManifest
    effectiveInputPlan?: import('../../shared/agent-flow/host-effective-input-contract').HostedEffectiveInputPlanReceipt
    piSkillTaskPin?: import('../../shared/agent-flow/flow-pi-skill').FlowPiSkillTaskPin
    executionEnvelope?: import('../../shared/agent-flow/execution-envelope').ExecutionEnvelope
    /** V1 freezes the exact command ports here; scoped-v2 already has an effectiveInputPlan. */
    humanTaskInputs?: import('../../shared/agent-flow/commands').NodeExecuteCommand['inputs']
    humanTaskWaitRevision?: number
    humanTaskViewHash?: string
    humanTaskAttempt?: { commandId: string; submissionHash?: string }
    /** Persist evidence of both exact C4 command attempts for refresh-only recovery/publication. */
    refreshHumanOpen?: {commandId:string}
    refreshHumanApplied?: {commandId:string;submissionHash:string}
    routedInputEdgeIds?: string[]
    publicationInputEdges?: import('../../shared/types').CanvasEdge[]
  }>
  outputs: FlowAgentReply['refs']
  reviews?: CoordinationReview[]
  controlSteps?: number
  skippedNodeIds?: string[]
  stalledNodeIds?: string[]
  decisionPending?: boolean
  recovery?: { reasons: string[]; canRestore: boolean }
  /** AF-05：阶段交付验收记录（按阶段身份索引；返工后下游标 stale）。 */
  stageDeliveries?: import('../../shared/agent-flow/stage-contracts').StageDeliveryRecord[]
  /** Durable revision operation. Ordinary scheduler must never consume it. */
  stageRevision?: { revisionId: string; oldTaskId: string; newTaskId: string }
  stageRefreshRequired?: string[]
  /** Host-only exact durable refresh admission and completed receipt. */
  stageRefresh?: import('./selective-refresh-host-contract').ActiveSelectiveRefresh
  stageRefreshHistory?: import('./selective-refresh-host-contract').SelectiveRefreshRecord[]
  revisionOrdinal?: number
  /** Run 启动时冻结的项目创作档案快照；任务中途修改项目档案不影响本次运行。 */
  projectContextSnapshot?: import('../../shared/project-creative').ProjectCreativeContextSnapshot
  /** AF-05：局部返工轮次（用于派生新子任务身份，旧历史不改写）。 */
  reworkRound?: number
  /** AF-05：返工保留的旧交付历史（只读事实）。 */
  reworkHistory?: import('../../shared/agent-flow/stage-contracts').StageDeliveryRecord[]
  /** O4-P4：图模式循环节点迭代计数（nodeId → 已分派次数）。 */
  loopIterations?: Record<string, number>
}

/** A public review executor may join an occupied scope only for the persisted pending request. */
export function controlledReview(
  db: Database.Database,
  projectId: string,
  nodeId: string,
  requestId: string
): boolean {
  const owner = new CoordinationStore(db).owner(projectId, nodeId)
  if (!owner) return false
  const row = db
    .prepare('SELECT body_json FROM flow_coordination_runs WHERE project_id=? AND task_id=?')
    .get(projectId, owner) as { body_json: string } | undefined
  if (!row) return false
  const run = JSON.parse(row.body_json) as CoordinationRun
  return (
    run.state === 'running' &&
    !!run.reviews?.some(
      (review) =>
        review.nodeId === nodeId && review.requestId === requestId && review.state === 'pending'
    )
  )
}

/** The canvas remains the editable definition; this store contains execution facts only. */
export class CoordinationStore {
  constructor(private readonly db: Database.Database) {}
  private hydrate(run: CoordinationRun): CoordinationRun {
    const rows = this.db
      .prepare(
        `SELECT child_task_id, manifest_json FROM flow_coordination_contexts
         WHERE project_id=? AND task_id=?`
      )
      .all(run.projectId, run.taskId) as Array<{
      child_task_id: string
      manifest_json: string
    }>
    if (!rows.length) return run
    const manifests = new Map(rows.map((row) => [row.child_task_id, row.manifest_json]))
    for (const child of run.children) {
      if (child.contextManifest) continue
      const manifest = manifests.get(child.taskId)
      if (manifest) child.contextManifest = JSON.parse(manifest)
    }
    return run
  }

  private serialize(run: CoordinationRun): {
    bodyJson: string
    contexts: StoredCoordinationContext[]
  } {
    const contexts: StoredCoordinationContext[] = []
    const children = run.children.map((child) => {
      if (!child.contextManifest) return child
      const manifestJson = JSON.stringify(child.contextManifest)
      const bytes = Buffer.byteLength(manifestJson, 'utf8')
      if (bytes > MAX_STORED_CONTEXT_BYTES)
        throw new AgentRuntimeError('AGENT_CONTEXT_TOO_LARGE', 'coordination-context')
      if (bytes <= MAX_EMBEDDED_CONTEXT_BYTES) return child
      contexts.push({ childTaskId: child.taskId, manifestJson })
      const stored = { ...child }
      delete stored.contextManifest
      return stored
    })
    const bodyJson = JSON.stringify({ ...run, children })
    if (Buffer.byteLength(bodyJson, 'utf8') > MAX_COORDINATION_RUN_BYTES)
      throw new AgentRuntimeError('AGENT_CONTEXT_TOO_LARGE', 'coordination')
    return { bodyJson, contexts }
  }

  private replaceContexts(
    run: CoordinationRun,
    contexts: readonly StoredCoordinationContext[]
  ): void {
    this.db
      .prepare('DELETE FROM flow_coordination_contexts WHERE project_id=? AND task_id=?')
      .run(run.projectId, run.taskId)
    const insert = this.db.prepare(
      `INSERT INTO flow_coordination_contexts
       (project_id, task_id, child_task_id, manifest_json) VALUES (?,?,?,?)`
    )
    for (const context of contexts)
      insert.run(run.projectId, run.taskId, context.childTaskId, context.manifestJson)
  }

  /** Only admission may ask for latest; async continuations are tied to their original task. */
  byTask(projectId: string, taskId: string): CoordinationRun | null {
    const row = this.db
      .prepare('SELECT body_json FROM flow_coordination_runs WHERE project_id=? AND task_id=?')
      .get(projectId, taskId) as { body_json: string } | undefined
    return row ? this.hydrate(JSON.parse(row.body_json) as CoordinationRun) : null
  }
  latest(projectId: string, nodeId: string): CoordinationRun | null {
    const row = this.db
      .prepare(
        `SELECT body_json FROM flow_coordination_runs WHERE project_id=? AND (node_id=? OR json_extract(body_json,'$.stateNodeId')=?) ORDER BY rowid DESC LIMIT 1`
      )
      .get(projectId, nodeId, nodeId) as { body_json: string } | undefined
    return row ? this.hydrate(JSON.parse(row.body_json) as CoordinationRun) : null
  }
  save(run: CoordinationRun, preserveDispatch = true, expectedRevision = run.revision): void {
    this.db.transaction(() => {
      const current = this.byTask(run.projectId, run.taskId)
      if (!current) throw new AgentRuntimeError('FLOW_RUN_MISSING', 'coordination')
      if (current.state === 'cancelled' && run.state !== 'cancelled')
        throw new AgentRuntimeError('AGENT_CANCELLED', 'coordination')
      const owner = this.owner(run.projectId, run.nodeId)
      if (current.nodeId !== run.nodeId || (owner && owner !== run.taskId) ||
        current.revision !== expectedRevision)
        throw new AgentRuntimeError('FLOW_STATE_REVISION_CONFLICT', 'coordination')
      // Background checkpoints can be older than a pause or an unpause. Never
      // bring a stale dispatch flag back, regardless of which direction it changed.
      if (preserveDispatch) run.paused = current.paused
      // Charge one authoritative interval, regardless of the number of active children. A pause
      // request is not an idle boundary: in-flight launches drain before the host enters waiting.
      if (current.executionClock) {
        const checkpoint = sampleCoordinationClock(
          current, current.config.graph?.budgets.maxActiveMs, Date.now(), run.state === 'running'
        )
        Object.assign(run, checkpoint.timing)
      }
      const { bodyJson, contexts } = this.serialize(run)
      const updated = this.db
        .prepare('UPDATE flow_coordination_runs SET body_json=? WHERE project_id=? AND task_id=?')
        .run(bodyJson, run.projectId, run.taskId)
      if (updated.changes !== 1)
        throw new AgentRuntimeError('FLOW_RUN_MISSING', 'coordination')
      this.replaceContexts(run, contexts)
    })()
  }
  create(run: CoordinationRun, occupied: string[]): void {
    const { bodyJson, contexts } = this.serialize(run)
    this.db.transaction(() => {
      if (
        occupied.some((id) =>
          this.db
            .prepare('SELECT 1 FROM flow_coordination_scope WHERE project_id=? AND node_id=?')
            .get(run.projectId, id)
        )
      )
        throw new AgentRuntimeError('FLOW_CONTROL_OCCUPIED', 'scope')
      this.db
        .prepare('INSERT INTO flow_coordination_runs VALUES (?,?,?,?)')
        .run(run.projectId, run.nodeId, run.taskId, bodyJson)
      this.replaceContexts(run, contexts)
      for (const id of occupied)
        this.db
          .prepare('INSERT INTO flow_coordination_scope VALUES (?,?,?)')
          .run(run.projectId, id, run.taskId)
    })()
  }
  owner(projectId: string, nodeId: string): string | null {
    const row = this.db
      .prepare('SELECT task_id FROM flow_coordination_scope WHERE project_id=? AND node_id=?')
      .get(projectId, nodeId) as { task_id: string } | undefined
    return row?.task_id ?? null
  }
  /** Only the latest child of the still-owned parent may receive a formal human decision. */
  ownedHumanWait(
    run: CoordinationRun, nodeId: string, meta: Record<string, unknown> | undefined
  ): HumanTaskBinding | undefined {
    const child = run.children.findLast((entry) => entry.nodeId === nodeId)
    if (
      !child ||
      child.state !== 'waiting' ||
      child.humanTaskWaitRevision === undefined ||
      !child.humanTaskViewHash ||
      !run.config.graph?.nodes.some((node) => node.nodeId === nodeId && node.kind === 'human-task') ||
      this.owner(run.projectId, run.nodeId) !== run.taskId ||
      this.owner(run.projectId, nodeId) !== run.taskId
    )
      return undefined
    try {
      return verifyHumanTaskWait(run.taskId, child, meta).binding
    } catch {
      return undefined
    }
  }
  /** The current, selected C4 gate may accept human input while the general scheduler
   * is intentionally paused. Callers must supply metadata from the trusted saved primary.
   * This returns identity only, never approval, permission, input body or a request to run. */
  currentSelectiveRefreshHumanWait(run:CoordinationRun,nodeId:string,meta:Record<string,unknown>|undefined):
    {nodeId:string;taskId:string;waitRevision:number;inputPlanHash:string}|null {
    const a=run.stageRefresh,w=a?.humanWait
    const latest=this.latest(run.projectId,run.nodeId)
    if(!a||a.state!=='awaiting_human'||!w||run.state!=='waiting'||!run.paused||
      run.stageRevision||run.waitRevision!==w.parentWaitRevision||run.scopeRevision!==a.scopeRevision||
      a.approvedNodeIds.length!==1||a.approvedNodeIds[0]!==nodeId||w.nodeId!==nodeId||
      a.taskIds[nodeId]!==w.taskId||!run.stageRefreshRequired?.includes(nodeId)||
      latest?.taskId!==run.taskId||latest.revision!==run.revision||latest.stageRefresh?.operationId!==a.operationId||
      !run.scopeIds.every(id=>this.owner(run.projectId,id)===run.taskId))return null
    if(this.db.prepare(`SELECT 1 FROM flow_commands WHERE project_id=? AND state IN ('pending','unknown')
      AND (task_id=? OR json_extract(command_json,'$.parentCoordinatorTaskId')=?)`).get(run.projectId,run.taskId,run.taskId)||
      Object.values(a.taskIds).some(taskId=>this.db.prepare("SELECT 1 FROM flow_commands WHERE project_id=? AND task_id=? AND state IN ('pending','unknown')").get(run.projectId,taskId)))return null
    const child=run.children.findLast(c=>c.nodeId===nodeId)
    const binding=this.ownedHumanWait(run,nodeId,meta)
    if(!child?.refreshHumanOpen||child.state!=='waiting'||child.taskId!==w.taskId||child.humanTaskWaitRevision!==w.waitRevision||
      !binding||binding.runId!==run.taskId||binding.taskId!==w.taskId||binding.waitRevision!==w.waitRevision||
      binding.inputPlanHash!==child.effectiveInputPlan?.hash)return null
    const ledger=this.db.prepare(`SELECT state,admitted FROM flow_commands WHERE project_id=? AND task_id=?
      AND target_node_id=? AND command_id=? AND principal='internal'`).get(run.projectId,w.taskId,nodeId,child.refreshHumanOpen.commandId) as
      {state:string;admitted:number}|undefined
    if(ledger?.state!=='skipped'||ledger.admitted!==1||
      Number(this.db.prepare('SELECT COUNT(*) FROM flow_commands WHERE project_id=? AND task_id=?').pluck().get(run.projectId,w.taskId))!==1)return null
    return {nodeId,taskId:w.taskId,waitRevision:w.waitRevision,inputPlanHash:binding.inputPlanHash}
  }
  release(run: CoordinationRun): void {
    this.db
      .prepare('DELETE FROM flow_coordination_scope WHERE project_id=? AND task_id=?')
      .run(run.projectId, run.taskId)
  }
  /** AF-05：返工后重新占用控制范围（完成时曾 release）；幂等。 */
  reoccupy(run: CoordinationRun, occupied: string[]): void {
    this.db.transaction(() => {
      for (const id of occupied) {
        const owner = this.owner(run.projectId, id)
        if (owner && owner !== run.taskId)
          throw new AgentRuntimeError('FLOW_CONTROL_OCCUPIED', 'rework')
        if (!owner)
          this.db.prepare('INSERT INTO flow_coordination_scope VALUES (?,?,?)')
            .run(run.projectId, id, run.taskId)
      }
    })()
  }
  hasEvent(run: CoordinationRun, eventId: string, event: string): boolean {
    const row = this.db
      .prepare(
        'SELECT signature FROM flow_coordination_events WHERE project_id=? AND task_id=? AND event_id=?'
      )
      .get(run.projectId, run.taskId, eventId) as { signature: string } | undefined
    return !!row && JSON.parse(row.signature).event === event
  }
  continuation(
    latest: CoordinationRun | null,
    input: FlowAgentRun,
    digest: string
  ): FrozenContinuation | null {
    const run = latest?.taskId === input.expectedTaskId
      ? latest
      : this.byTask(input.projectId, input.expectedTaskId!)
    if (!run || run.nodeId !== input.nodeId) return null
    const row = this.db.prepare(
      'SELECT signature FROM flow_coordination_events WHERE project_id=? AND task_id=? AND event_id=?'
    ).get(run.projectId, run.taskId, input.eventId!) as { signature: string } | undefined
    if (!row) return null
    const stored = JSON.parse(row.signature) as {
      event?: string
      waitRevision?: number
      resumeDigest?: string
      receipt?: FrozenContinuation
    }
    // Legacy records without exact intent and a sealed receipt are not approval proofs.
    if (stored.event !== 'human.continue' || stored.waitRevision !== input.expectedWaitRevision ||
        stored.resumeDigest !== digest || !stored.receipt ||
        stored.receipt.task.taskId !== input.expectedTaskId ||
        (input.adoptionDigest !== undefined && stored.receipt.adoptionDigest !== input.adoptionDigest))
      throw new AgentRuntimeError('RESUME_CONFLICT', 'resume')
    return stored.receipt
  }
  sealContinuation(input: FlowAgentRun, digest: string, reply: FlowAgentReply): void {
    this.db.transaction(() => {
      const key=[input.projectId,input.expectedTaskId!,input.eventId!]
      const row=this.db.prepare('SELECT signature FROM flow_coordination_events WHERE project_id=? AND task_id=? AND event_id=?')
        .get(...key) as {signature:string} | undefined
      if(!row) throw new AgentRuntimeError('RESUME_CONFLICT','receipt')
      const signature=JSON.parse(row.signature)
      const receipt=signature.receipt as FrozenContinuation | undefined
      if(!receipt || signature.resumeDigest!==digest) throw new AgentRuntimeError('RESUME_CONFLICT','receipt')
      if(receipt.phase==='returned') return
      const {taskId,state,waitKind,waitRevision,decisions,tools,code,paused,waitReason,phase,children,recovery}=reply.task
      const sealed:FrozenContinuation={...receipt,phase:'returned',task:{taskId,state,waitKind,waitRevision,decisions,tools,
        code,paused,waitReason,phase,children,recovery},refs:reply.refs}
      this.db.prepare('UPDATE flow_coordination_events SET signature=? WHERE project_id=? AND task_id=? AND event_id=?')
        .run(canonicalFlowJson({...signature,receipt:sealed}),...key)
    }).immediate()
  }
  event(
    run: CoordinationRun,
    eventId: string,
    event: string,
    expectedRevision: number,
    actorSource?: FlowEventActorSource,
    resumeRevision?: number,
    resumeDigest?: string
  ): void {
    const legacySignature = canonicalFlowJson({ event, expectedRevision })
    const signature = canonicalFlowJson({
      event, expectedRevision, actorSource, waitRevision: resumeRevision, resumeDigest
    })
    this.db.transaction(() => {
      const prior = this.db
        .prepare(
          'SELECT signature FROM flow_coordination_events WHERE project_id=? AND task_id=? AND event_id=?'
        )
        .get(run.projectId, run.taskId, eventId) as { signature: string } | undefined
      if (prior) {
        const original = JSON.parse(prior.signature) as Record<string,unknown>
        delete original.receipt
        if (canonicalFlowJson(original) !== signature && prior.signature !== legacySignature)
          throw new AgentRuntimeError('FLOW_STATE_EVENT_CONFLICT', 'state')
        return
      }
      const stored = this.latest(run.projectId, run.nodeId)
      if (!stored || stored.taskId !== run.taskId || stored.revision !== expectedRevision)
        throw new AgentRuntimeError('FLOW_STATE_REVISION_CONFLICT', 'state')
      const next = run.stateConfig.transitions.find(
        (t) => t.from === run.phase && t.event === event
      )
      const graphReworkPhase = event === 'flow.rework' && run.config.executionMode === 'graph'
        ? run.stateConfig.transitions.find((transition) => transition.event === 'flow.rework')?.to ??
          run.stateConfig.transitions.find((transition) => transition.event === 'human.continue')?.from
        : undefined
      const phase = next?.to ?? graphReworkPhase
      if (!phase) throw new AgentRuntimeError('FLOW_STATE_TRANSITION_DENIED', 'state')
      if (resumeRevision !== undefined && (stored.state !== 'waiting' || stored.waitRevision !== resumeRevision))
        throw new AgentRuntimeError('RESUME_CONFLICT', 'resume')
      const previous = { phase: run.phase, revision: run.revision, state: run.state, paused: run.paused }
      try {
        run.phase = phase
        run.revision++
        if (resumeRevision !== undefined) {
          run.state = 'running'
          run.paused = false
        }
        this.db
          .prepare('INSERT INTO flow_coordination_events VALUES (?,?,?,?,?,?)')
          .run(run.projectId, run.taskId, eventId, run.revision,
            resumeDigest && resumeRevision !== undefined ? canonicalFlowJson({
              ...JSON.parse(signature),
              receipt:{phase:'admitted',task:{taskId:run.taskId,state:'running',waitKind:null,waitRevision:resumeRevision,
                decisions:run.decisions,tools:run.children.length},refs:[],
                adoptionDigest:run.children.find(c=>c.adoptionDecision?.eventId===eventId)?.adoptionDecision?.digest}
            }) : signature, run.phase)
        this.save(run, resumeRevision === undefined, expectedRevision)
      } catch (error) {
        Object.assign(run, previous)
        throw error
      }
    })()
  }
  lastEvent(run: Pick<CoordinationRun, 'projectId' | 'taskId' | 'revision'>): string {
    const row = this.db.prepare(
      'SELECT signature FROM flow_coordination_events WHERE project_id=? AND task_id=? AND revision=?'
    ).get(run.projectId, run.taskId, run.revision) as { signature: string } | undefined
    try {
      return row ? String(JSON.parse(row.signature).event ?? '') : ''
    } catch { return '' }
  }
  /**
   * O3：一次流程运行的统一总览（只读投影）。把权威运行（flow_coordination_runs）与
   * 事件日志（flow_coordination_events）聚合为单一视图：运行状态/阶段/修订 + 子任务 +
   * 可回放事件时间线。事件来源归因：human.* 记 user，其余协调器可信事件记 agent。
   * 不写任何状态；权威仍是命令账本与运行实例，本视图仅供总览/回放。
   */
  overview(projectId: string, nodeId: string, file?: ProjectFile | null,
    strictRefreshFile?: ProjectFile | null
  ): FlowRunOverview | null {
    const run = this.latest(projectId, nodeId)
    if (!run) return null
    const rows = this.db
      .prepare(
        `SELECT event_id, revision, signature, state FROM flow_coordination_events
         WHERE project_id=? AND task_id=? ORDER BY revision`
      )
      .all(projectId, run.taskId) as Array<{
      event_id: string
      revision: number
      signature: string
      state: string
    }>
    const events = rows.map((row) => {
      let event = ''
      let actorSource: FlowEventActorSource = 'system'
      try {
        const stored = JSON.parse(row.signature) as { event?: string; actorSource?: FlowEventActorSource }
        event = stored.event ?? ''
        const child = event.startsWith('agent.')
          ? run.children.find((item) => row.event_id.startsWith(`${item.taskId}:`))
          : undefined
        actorSource = stored.actorSource ?? (
          child ? `agent:${child.nodeId}` : event === 'human.continue' ? 'user:owner' : 'system'
        )
      } catch {
        /* 损坏签名按空事件处理，不阻断总览。 */
      }
      return {
        eventId: row.event_id,
        revision: row.revision,
        event,
        state: row.state,
        actorSource,
        source: (event.startsWith('human.') ? 'user' : 'agent') as 'user' | 'agent'
      }
    })
    // 流程总览面板：附带声明式图拓扑（节点身份/类型/参与方式 + 边 + 入口/出口）与审核门禁
    // 状态，使 GUI 能把"运行事实"映射回"用户可见的流程结构"。只读投影，不改权威。
    const graph = run.config.graph
    const graphView = graph
      ? {
          name: graph.name,
          entry: graph.entry,
          exits: graph.exits,
          ...(graph.roles ? { roles: graph.roles.map(({ roleId, name }) => ({ roleId, name })) } : {}),
          nodes: graph.nodes.map((node) => ({
            nodeId: node.nodeId,
            title: node.title,
            kind: node.kind,
            participation: node.participation,
            ...(node.humanRole ? { humanRole: node.humanRole } : {}),
            ...(node.review
              ? {
                  review: {
                    criteria: node.review.criteria,
                    rejectPolicy: node.review.rejectPolicy,
                    maxReworks: node.review.maxReworks
                  }
                }
              : {})
          })),
          edges: graph.edges.map((edge) => ({
            from: edge.from.nodeId,
            to: edge.to.nodeId,
            kind: edge.kind ?? 'data'
          }))
        }
      : undefined
    const reviews = (run.reviews ?? []).map((review) => ({
      nodeId: review.nodeId,
      state: review.state,
      round: review.round,
      ...(review.responsibleNodeId ? { responsibleNodeId: review.responsibleNodeId } : {}),
      ...(review.decision
        ? { passed: review.decision.passed, feedback: review.decision.feedback }
        : {})
    }))
    // D5 pauses the ordinary scheduler intentionally while the new C4 waits. Only trusted
    // current-primary metadata with the exact persisted owner/task/plan binding can describe it.
    const refreshNode=run.stageRefresh?.humanWait?.nodeId
    const savedRefresh= strictRefreshFile?.meta.id===projectId
      ? strictRefreshFile.tldrawSnapshot as {store?:Record<string,{meta?:Record<string,unknown>}>} : undefined
    const selectiveRefreshHumanWait=refreshNode && savedRefresh
      ? this.currentSelectiveRefreshHumanWait(run,refreshNode,savedRefresh.store?.[refreshNode]?.meta)
      : null
    // Match the child the coordinator would advance. This is read-only evidence,
    // not an authorization to accept an old result or bypass confirmation.
    const adoptionChild = run.state === 'waiting' && run.code === 'HUMAN_ADOPTION_REQUIRED'
      ? run.children.find((child) => child.adoptionPending)
      : undefined
    return {
      projectId,
      nodeId: run.nodeId,
      taskId: run.taskId,
      state: run.state,
      phase: run.phase,
      revision: run.revision,
      goal: run.goal,
      paused: run.paused,
      waitRevision: run.waitRevision,
      waitReason: coordinationWaitReason(run),
      canResumeDispatch: isDispatchOnlyWait(run, events.at(-1)?.event ?? ''),
      ...(run.code ? { code: run.code } : {}),
      ...(selectiveRefreshHumanWait?{selectiveRefreshHumanWait}:{}),
      ...(run.state === 'waiting' && run.code === 'FLOW_CONTEXT_OVER_BUDGET' &&
        run.contextWaitStageKey ? { contextMaterialWait: {
          stageKey: run.contextWaitStageKey, waitRevision: run.waitRevision,
          ...(run.contextWaitRetainedBytes ? { retainedBytes: run.contextWaitRetainedBytes } : {}),
          ...(run.contextWaitLimitBytes ? { limitBytes: run.contextWaitLimitBytes } : {})
        } } : {}),
      executionMode: (run.config.executionMode ?? 'model') as 'model' | 'fixed-order' | 'graph',
      ...(graphView ? { graph: graphView } : {}),
      ...(run.sourceGraph ? { sourceGraph: run.sourceGraph } : {}),
      ...(file ? { canvasVersion: graphCanvasVersion(this.db, file, run.nodeId) } : {}),
      ...(run.skippedNodeIds?.length ? { skippedNodeIds: run.skippedNodeIds } : {}),
      ...(run.stalledNodeIds?.length ? { stalledNodeIds: run.stalledNodeIds } : {}),
      children: run.children.map((child) => {
        const task = ['ready', 'waiting', 'running', 'blocked'].includes(child.state)
          ? this.db.prepare(
              'SELECT state, wait_kind, code FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=? AND task_id=?'
            ).get(projectId, child.nodeId, child.taskId) as
              { state: string; wait_kind: 'human' | 'reconcile' | null; code: string | null } | undefined
          : undefined
        const state = child.state === 'ready' && task ? task.state : child.state
        const command = ['waiting', 'running', 'blocked'].includes(state)
          ? this.db.prepare(
              "SELECT state, admitted, json_extract(receipt_json, '$.code') AS code FROM flow_commands WHERE project_id=? AND task_id=? AND state IN ('pending','unknown') ORDER BY (state='unknown') DESC LIMIT 1"
            ).get(projectId, child.taskId) as { state: string; admitted: number; code: string | null } | undefined
          : undefined
        // A saved card alone cannot authorize a submission. Do not advertise a stale wait
        // to the GUI if its owning run or the exact input snapshot cannot be verified.
        const human = state === 'waiting' && file &&
          graph?.nodes.some((node) => node.nodeId === child.nodeId && node.kind === 'human-task')
        const saved = file?.tldrawSnapshot as {
          store?: Record<string, { meta?: Record<string, unknown> }>
        } | undefined
        const staleHuman = human && this.ownedHumanWait(
          run, child.nodeId, saved?.store?.[child.nodeId]?.meta
        )?.taskId !== child.taskId
        const waitKind = task?.wait_kind === 'reconcile' || (command?.state === 'unknown' && command.admitted)
          ? 'reconcile'
          : staleHuman || command?.code === 'FLOW_SESSION_LOST' || task?.code === 'AGENT_SESSION_LOST' || run.code === 'AGENT_SESSION_LOST'
            ? (['waiting', 'running', 'blocked'].includes(state) ? 'host' : undefined)
            : task?.wait_kind === 'human' && state === 'waiting'
              ? 'human'
              : command?.state === 'pending' && command.admitted ? 'tool' : undefined
        return {
          nodeId: child.nodeId,
          taskId: child.taskId,
          state,
          goal: child.goal,
          ...(child.compositeWait ? { compositeWait: child.compositeWait } : {}),
          ...(child === adoptionChild && state === 'waiting' && !waitKind && !child.compositeWait
            ? { adoptionPending: true as const } : {}),
          ...(waitKind ? { waitKind } : {})
        }
      }),
      staleNodeIds: [...new Set([
        ...(run.reworkHistory ?? []).map(record=>record.nodeId).filter(
          id=>!run.children.some(child=>child.nodeId===id&&child.state==='completed')),
        ...(run.stageRefreshRequired??[])
      ])],
      reviews,
      events
    }
  }
}

/** O3：流程运行统一总览（只读投影，非权威实体）。形状定义在 shared，三入口共用。 */
export type { FlowRunOverview } from '../../shared/agent-flow/run-overview'
