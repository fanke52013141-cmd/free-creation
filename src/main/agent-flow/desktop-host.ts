import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import type { ProjectFile } from '../../shared/types'
import { AgentNodeConfigSchema } from '../../shared/agent-flow/node-contracts'
import {
  AgentTaskSnapshotSchema,
  AgentResumeSchema,
  AgentRuntimeError,
  type AgentTaskSnapshot
} from '../../shared/agent-flow/runtime-contracts'
import {
  FlowAgentRunSchema,
  type FlowAgentRun,
  type FlowAgentStop,
  type FlowDispatchControl,
  type FlowAgentReply,
  type FlowAgentView,
  type FlowAgentCatalog,
  FlowAgentCollaborationSchema,
  FlowAgentCollaborationEnvelopeSchema,
  type FlowAgentCollaborationView,
  type FlowAgentCollaboration,
  type FlowAgentEffectiveInputsView,
  type VisibleEffectiveInputValue
} from '../../shared/agent-flow/desktop-tasks'
import { FlowSkillStore, BUILTIN_FLOW_SKILLS } from './skill-store'
import { BUILTIN_CONTENT_SKILLS } from '../../shared/skill-agent'
import { aiProcessPolicy } from '../../shared/engine/ai-process-policy'
import { FlowTaskStore, agentThread, type AgentTaskRecord } from './task-store'
import { FlowAssetStore } from './asset-store'
import type { FlowAssetValue, FlowAssetVersion } from '../../shared/agent-flow/assets'
import { SCOPED_DISCUSSION_REPLY_MAX_CHARS, type ScopedAgentDiscussionInput } from '../../shared/agent-flow/scoped-discussion'
import {
  hostedCommandInputs,
  readHostedInputProjections,
  restoreHostedEffectiveInputPlan,
  type HostedEffectiveInputPlanReceipt
} from './host-effective-input-plan'
import { admittedVideoFlowInputs } from './video-input-policy'
import { assertFlowMediaInputLimit } from './image-assets'
import { agentReplyOutputProjection } from '../../shared/agent-flow/agent-outputs'
import { createAgentRuntime, type AgentRuntime, type AgentModelPort } from './runtime'
import { createAgentTelemetry } from './runtime-diagnostics'
import { createLedgerToolPort } from './ledger-tool'
import { createSearchPort } from './search-tool'
import { getProvider } from '../gateway/providers.repo'
import { stopAgentVideos } from './video-tasks'
import { controlVideoTask } from '../gateway/video'
import {
  videoFlowAssetValid,
  imageGenFlowInputsValid,
  imageGenFlowConfigValid,
  imageEditFlowInputsValid,
  imageEditFlowConfigValid,
  speechFlowInputsValid,
  speechFlowConfigValid,
  ttsFlowInputsValid,
  codeFlowInputsValid,
  cropFlowConfigValid,
  localImageFlowInputsValid,
  splitFlowConfigValid,
  ttsFlowConfigValid,
  textFlowInputsValid,
  aiProcessFlowInputsValid,
  humanTaskFlowConfigValid,
  humanTaskFlowInputsValid,
  flowTargetContract,
  flowTargetPorts
} from '../../shared/agent-flow/video-adapter'
import type { FlowCommandDesktop } from '../ipc/flow-commands.ipc'
import { projectSemanticRevision, collaborationScopeRevision } from './command-intent'
import { FlowCollaborationStore, type CollaborationEvent } from './collaboration-store'
import { HumanGateViewSchema, type HumanGateDecision } from '../../shared/agent-flow/human-gate'
import type { FlowCommandReceipt, NodeExecuteCommand } from '../../shared/agent-flow/commands'
import { readPinnedOutputs } from '../../shared/engine/deterministic-projections'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import type { z } from 'zod'
import { AgentFlowAssetRefSchema } from '../../shared/agent-flow/node-contracts'
import type { CoordinatorPort, ModelIdentity } from '../../shared/agent-flow/coordination'
import { isPrivateFlowMcpCarrier } from '../../shared/agent-flow/flow-mcp-tool'
import type { FlowMcpRuntimeBridge } from './flow-mcp-runtime-bridge'
import { CoordinationStore, type CoordinationRun } from './coordination-store'
import { isCurrentAssignment } from './coordination-policy'
import { FlowReviewStore, reviewBinding } from './review-store'
import { nextScopedReworkPlan } from './scoped-review-evidence'
import { mergeProfessionalMethodInstructions, professionalContractHash, resolveProfessionalMethod } from './professional-skills'
import { FlowPiSkillGrantStore, savedFlowPiSkillScope } from './flow-pi-skills'
import { specialistWorkbench } from './workbench-projection'
import {
  describeScopedDiscussion,
  projectScopedDiscussion,
  sameScopedDiscussion,
  scopedDiscussionDraft,
  unavailableDiscussion
} from './host-scoped-discussion'

type Identity = { projectId: string; nodeId: string }
interface ScopedAssignmentInput {
  coordinatorTaskId: string
  plan: HostedEffectiveInputPlanReceipt
  requestBudgetBytes: number
  observations?: AgentTaskSnapshot['scopedObservations']
}
/** Raw shape configs may predate a save; a broken draft must not crash reads with a bare JSON.parse. */
function agentRoleOf(config: string | undefined): string | undefined {
  try {
    return (JSON.parse(config ?? '{}') as { role?: string }).role
  } catch {
    return undefined
  }
}
const view = (record: AgentTaskRecord): FlowAgentView => ({
  taskId: record.snapshot.taskId,
  state: record.state,
  waitKind: record.waitKind,
  waitRevision: record.waitRevision,
  ...(record.state === 'waiting' && record.waitKind === 'human' && record.humanGate
    ? { humanGate: HumanGateViewSchema.strip().parse(record.humanGate) }
    : {}),
  decisions: record.decisions,
  tools: record.tools,
  code: record.code,
  prepared:
    record.state === 'ready' &&
    !!(record.snapshot.parentTaskId || record.snapshot.coordinatorTaskId)
})

/** Trusted desktop admission derives all execution scope from the saved canvas. */
export class FlowAgentDesktopHost {
  private coordinator?: CoordinatorPort
  setCoordinator(port: CoordinatorPort): void {
    this.coordinator = port
  }
  private readonly store: FlowTaskStore
  private readonly skills: FlowSkillStore
  private readonly piSkills: FlowPiSkillGrantStore
  private readonly assets: FlowAssetStore
  private readonly active = new Map<string, AgentRuntime>()
  private readonly admission = new Set<string>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly activeRequests = new WeakMap<AbortController, string>()
  constructor(
    private readonly db: Database.Database,
    private readonly open: (projectId: string) => ProjectFile | null,
    private readonly desktop: FlowCommandDesktop,
    private readonly model: (
      snapshot: ModelIdentity,
      signal: AbortSignal,
      assertPiSkillDispatch?: () => void
    ) => Promise<AgentModelPort>,
    private readonly privateMcp?: FlowMcpRuntimeBridge
  ) {
    this.store = new FlowTaskStore(db)
    this.skills = new FlowSkillStore(db)
    this.piSkills = new FlowPiSkillGrantStore(db)
    this.assets = new FlowAssetStore(db, open)
    for (const skill of [...BUILTIN_FLOW_SKILLS, ...BUILTIN_CONTENT_SKILLS])
      this.skills.import(skill)
  }

  private assertPiSkillSnapshot(snapshot: AgentTaskSnapshot, readContent: boolean): string | undefined {
    const pin = snapshot.piSkillTaskPin
    if (!pin) return undefined
    const error = (code: string): never => { throw new AgentRuntimeError(code, 'professional-pi-skill') }
    const coordination = new CoordinationStore(this.db)
    const parent = snapshot.coordinatorTaskId
      ? coordination.byTask(snapshot.projectId, snapshot.coordinatorTaskId) : null
    if (!parent || parent.nodeId !== pin.coordinatorNodeId ||
        parent.config.graph?.inputProtocol !== 'scoped-v2' ||
        !snapshot.professionalContractHash || !snapshot.effectiveInputPlan ||
        coordination.owner(snapshot.projectId, snapshot.agentNodeId) !== parent.taskId ||
        coordination.latest(snapshot.projectId, parent.nodeId)?.taskId !== parent.taskId ||
        parent.children.findLast((child) => child.nodeId === snapshot.agentNodeId)?.taskId !== snapshot.taskId)
      return error('FLOW_PI_SKILL_SCOPE_CHANGED')
    const { file } = this.saved({ projectId: snapshot.projectId, nodeId: snapshot.agentNodeId })
    const saved = savedFlowPiSkillScope(file, { projectId: snapshot.projectId, coordinatorNodeId: parent.nodeId, nodeId: snapshot.agentNodeId })
    const pinned = parent.config.graph.nodes.find((node) => node.nodeId === snapshot.agentNodeId)
    if (!saved.method || !pinned?.piSkillMethod ||
        canonicalFlowJson(saved.method) !== canonicalFlowJson(pinned.piSkillMethod))
      return error('FLOW_PI_SKILL_SCOPE_CHANGED')
    const approved = this.piSkills.authorized(saved)
    if (!approved) return error('FLOW_PI_SKILL_NOT_AUTHORIZED')
    if (!pin.recipientFingerprint || pin.recipientFingerprint !== approved.recipientFingerprint)
      return error('FLOW_PI_SKILL_RECIPIENT_CHANGED')
    if (canonicalFlowJson(approved) !== canonicalFlowJson(pin)) return error('FLOW_PI_SKILL_SCOPE_CHANGED')
    if (readContent) return this.piSkills.resolve(saved, pin).instructions
    this.piSkills.assertMetadataReady(saved)
    return undefined
  }

  private activeSelectiveRefresh(snapshot:AgentTaskSnapshot):boolean {
    return !!snapshot.coordinatorTaskId&&!!new CoordinationStore(this.db).byTask(snapshot.projectId,snapshot.coordinatorTaskId)?.stageRefresh
  }
  private assertSelectiveRefreshEffect(snapshot:AgentTaskSnapshot,command?:NodeExecuteCommand,required=false):void {
    if(!this.activeSelectiveRefresh(snapshot)){
      if(required)throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
      return
    }
    if(!this.coordinator?.assertSelectiveRefreshEffect)
      throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
    this.coordinator.assertSelectiveRefreshEffect(snapshot,command)
  }

  private piSkillDispatchCheck(snapshot: AgentTaskSnapshot, signal: AbortSignal): (() => void) | undefined {
    const refreshRequired=this.activeSelectiveRefresh(snapshot)
    if (!snapshot.piSkillTaskPin && !refreshRequired) return undefined
    return () => {
      if (signal.aborted) throw new AgentRuntimeError('AGENT_CANCELLED', 'professional-pi-skill')
      // SDK request assembly can await. Recheck the exact live grant, installed
      // metadata and owner after that gap, not just during runtime admission.
      this.assertPiSkillSnapshot(snapshot, false)
      this.assertSelectiveRefreshEffect(snapshot,undefined,refreshRequired)
    }
  }

  private key(input: Identity): string {
    return JSON.stringify([input.projectId, input.nodeId])
  }
  private saved(input: Identity): {
    file: ProjectFile
    shape: {
      id: string
      props: { nodeType: string; config: string; text: string }
      meta?: Record<string, unknown>
    }
  } {
    if (!this.desktop.isActive(input.projectId))
      throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE', 'admission')
    const file = this.open(input.projectId)
    if (!file) throw new AgentRuntimeError('FLOW_PROJECT_MISSING', 'admission')
    const record = (file.tldrawSnapshot as { store?: Record<string, unknown> } | undefined)
      ?.store?.[input.nodeId] as ReturnType<FlowAgentDesktopHost['saved']>['shape'] | undefined
    if (!record || record.props.nodeType !== 'agent')
      throw new AgentRuntimeError('AGENT_NODE_MISSING', 'admission')
    return { file, shape: record }
  }

  private latest(input: Identity): AgentTaskRecord | null {
    const row = this.db
      .prepare(
        "SELECT thread FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=? AND NOT(state='cancelled' AND json_extract(snapshot_json,'$.revisionOf') IS NOT NULL) ORDER BY rowid DESC LIMIT 1"
      )
      .get(input.projectId, input.nodeId) as { thread: string } | undefined
    return row ? this.store.read(row.thread) : null
  }
  /** Scope is authoritative even before the new run has dispatched this specialist. */
  private controllingRun(input: Identity): CoordinationRun | null {
    const row = this.db.prepare(
      `SELECT r.body_json FROM flow_coordination_scope s JOIN flow_coordination_runs r
       ON r.project_id=s.project_id AND r.task_id=s.task_id
       WHERE s.project_id=? AND s.node_id=?`
    ).get(input.projectId, input.nodeId) as { body_json: string } | undefined
    return row ? JSON.parse(row.body_json) as CoordinationRun : null
  }

  private currentRecord(input: Identity, parent = this.controllingRun(input)): AgentTaskRecord | null {
    const oldId=parent?.stageRevision?.oldTaskId
    const historical=oldId?parent?.children.find(c=>c.nodeId===input.nodeId&&c.taskId===oldId):undefined
    const record=historical?this.store.read(agentThread({projectId:input.projectId,agentNodeId:input.nodeId,taskId:historical.taskId})):this.latest(input)
    if (!record) return null
    if(historical)return record
    if (parent) return isCurrentAssignment(parent, record.snapshot) ? record : null
    // An already-finished run may have skipped this branch and released its scope. Do not
    // resurrect a previous run's discussion just because there is no newer specialist thread.
    const previous = record.snapshot.coordinatorTaskId
    if (previous && this.db.prepare(
      `SELECT 1 FROM flow_coordination_runs prior JOIN flow_coordination_runs newer
       ON newer.project_id=prior.project_id AND newer.node_id=prior.node_id AND newer.rowid>prior.rowid
       WHERE prior.project_id=? AND prior.task_id=? LIMIT 1`
    ).get(input.projectId, previous)) return null
    return record
  }

  private gateSubmission(
    record: AgentTaskRecord,
    events?: readonly CollaborationEvent[]
  ): CollaborationEvent | undefined {
    const { humanGate: gate, snapshot } = record
    if (!gate || gate.taskId !== snapshot.taskId || gate.waitRevision !== record.waitRevision)
      return undefined
    return (events ?? new FlowCollaborationStore(this.db).read(agentThread(snapshot)))
      .findLast((event) =>
        event.action === 'submit' &&
        event.projectId === snapshot.projectId &&
        event.nodeId === snapshot.agentNodeId &&
        event.taskId === snapshot.taskId &&
        event.waitRevision === gate.waitRevision &&
        event.humanDecision?.gateId === gate.gateId &&
        event.humanDecision.sourceEventId === event.eventId &&
        gate.allowed.includes(event.humanDecision.action)
      )
  }

  private recordedGateResume(record: AgentTaskRecord, decision: HumanGateDecision): string | undefined {
    const row = this.db
      .prepare('SELECT event_id, signature FROM flow_agent_responses WHERE thread=? AND wait_revision=?')
      .get(agentThread(record.snapshot), record.waitRevision) as
        { event_id: string; signature: string } | undefined
    if (!row) return undefined
    const result = AgentResumeSchema.safeParse(JSON.parse(row.signature))
    return result.success &&
      canonicalFlowJson(result.data.humanDecision ?? null) === canonicalFlowJson(decision)
      ? row.event_id
      : undefined
  }

  private gateParent(record: AgentTaskRecord): {
    coordinatorNodeId: string
    coordinatorTaskId: string
  } | undefined {
    const { coordinatorTaskId, projectId, agentNodeId, taskId } = record.snapshot
    if (!coordinatorTaskId) return undefined
    const store = new CoordinationStore(this.db)
    const parent = store.owner(projectId, agentNodeId) === coordinatorTaskId
      ? store.byTask(projectId, coordinatorTaskId)
      : null
    if (!parent ||
        ['completed', 'cancelled', 'failed'].includes(parent.state) ||
        !parent.children.some((child) => child.nodeId === agentNodeId && child.taskId === taskId))
      throw new AgentRuntimeError('FLOW_HUMAN_DECISION_OWNER_UNAVAILABLE', 'human-gate')
    return { coordinatorNodeId: parent.nodeId, coordinatorTaskId }
  }

  private taskView(record: AgentTaskRecord, events?: readonly CollaborationEvent[]): FlowAgentView {
    const result = view(record)
    if (!result.humanGate) return result
    const decision = this.gateSubmission(record, events)?.humanDecision
    let parent: ReturnType<FlowAgentDesktopHost['gateParent']>
    try {
      parent = this.gateParent(record)
    } catch (error) {
      if (!(error instanceof AgentRuntimeError) || error.code !== 'FLOW_HUMAN_DECISION_OWNER_UNAVAILABLE')
        throw error
      const withoutGate = { ...result }
      delete withoutGate.humanGate
      // An orphaned unresolved child still exists in the ledger: retain that waiting
      // fact, but it has no actionable gate. A submitted decision without a verified
      // parent is specifically blocked from resuming, never redirected to another run.
      return decision
        ? { ...withoutGate, state: 'blocked', waitKind: null, code: error.code }
        : { ...withoutGate, code: error.code }
    }
    if (!decision) return result
    return {
      ...result,
      humanDecisionPending: {
        gateId: decision.gateId,
        action: decision.action,
        taskId: result.taskId,
        waitRevision: result.waitRevision,
        ...parent,
        state: this.recordedGateResume(record, decision) ? 'resume-recorded' : 'pending-resume'
      }
    }
  }

  inspect(input: Identity): FlowAgentView | null {
    const file = this.open(input.projectId)
    const type = (
      file?.tldrawSnapshot as {
        store?: Record<string, { props: { nodeType: string; config: string } }>
      }
    )?.store?.[input.nodeId]?.props
    if (
      this.coordinator &&
      (type?.nodeType === 'state-machine' ||
        (type?.nodeType === 'agent' && agentRoleOf(type.config) === 'coordinator'))
    )
      return this.coordinator.inspect(input)
    const run = this.controllingRun(input)
    const review = run?.reviews?.find(
      (cycle) => cycle.responsibleNodeId === input.nodeId && cycle.decision
    )
    const reviewFeedback = review?.decision
      ? {
          reviewNodeId: review.nodeId,
          reviewId: review.decision.reviewId,
          feedback: review.decision.feedback,
          round: review.round,
          state: review.state,
          subjects: review.decision.subjects
        }
      : undefined
    if (['text', 'json'].includes(type?.nodeType ?? '')) {
      if (!this.desktop.isActive(input.projectId))
        throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE', 'inspect')
      return run && reviewFeedback
        ? {
            taskId: run.taskId,
            state: run.state,
            waitKind: 'human',
            waitRevision: run.waitRevision,
            decisions: run.decisions,
            tools: 0,
            reviewFeedback
          }
        : null
    }
    const saved = this.saved(input)
    const record = this.currentRecord(input, run)
    if (!record) return null
    if (
      (record.state === 'running' ||
        (record.state === 'ready' &&
          !record.snapshot.parentTaskId &&
          !record.snapshot.coordinatorTaskId)) &&
      !this.active.has(this.key(input)) &&
      !this.admission.has(this.key(input))
    ) {
      this.store.setState(agentThread(record.snapshot), 'blocked', 'AGENT_SESSION_LOST')
      createAgentTelemetry(record.snapshot)('blocked', 'session-recovery', 'AGENT_SESSION_LOST')
      return this.taskView(this.store.read(agentThread(record.snapshot)))
    }
    if (record.state === 'blocked' && record.code === 'FLOW_ASSET_PROJECTION_MISSING') {
      const canRestore =
        projectSemanticRevision(saved.file) === record.snapshot.semanticRevision &&
        !!this.restorableCommittedReceipt(record, this.receipts(record), saved.shape.meta)
      return {
        ...this.taskView(record),
        recovery: {
          reasons: [
            canRestore ? 'FLOW_ASSET_PROJECTION_MISSING' : 'FLOW_TASK_CHECKPOINT_UNCONFIRMED'
          ],
          canRestore
        }
      }
    }
    return { ...this.taskView(record), reviewFeedback }
  }
  stop(input: FlowAgentStop): FlowAgentView | null {
    if (this.coordinator && agentRoleOf(this.saved(input).shape.props.config) === 'coordinator')
      return this.coordinator.stop(input)
    this.saved(input)
    const pendingRevision=this.latest(input)
    if(pendingRevision?.snapshot.revisionOf&&!['completed','cancelled'].includes(pendingRevision.state))throw new AgentRuntimeError('FLOW_STAGE_REVISION_BUSY','stage-revision')
    const controller = this.controllers.get(this.key(input))
    if (
      input.expectedRequestId !== undefined &&
      (!controller || this.activeRequests.get(controller) !== input.expectedRequestId)
    ) return null
    controller?.abort()
    const videoOwner = this.latest(input)
    if (videoOwner) stopAgentVideos(this.db, input.projectId, videoOwner.snapshot.taskId)
    const runtime = this.active.get(this.key(input))
    if (runtime) return view(runtime.cancel())
    const record = this.latest(input)
    if (!record) return null
    if (!['completed', 'cancelled', 'failed'].includes(record.state)) {
      this.store.setState(agentThread(record.snapshot), 'cancelled', 'AGENT_CANCELLED')
      createAgentTelemetry(record.snapshot)('cancelled', 'stop')
    }
    return view(this.store.read(agentThread(record.snapshot)))
  }
  catalog(input: Identity, models: FlowAgentCatalog['models']): FlowAgentCatalog {
    // A new node can open settings before its first autosave. This is a read-only
    // catalog; task admission still requires the complete saved node and graph.
    if (!this.desktop.isActive(input.projectId) || !this.open(input.projectId))
      throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE', 'catalog')
    return {
      models,
      tools: [
        { id: 'node.execute', version: '1', name: '执行画布数据处理或视频节点' },
        { id: 'graph.preview', version: '1', name: '文本模板流程预览' },
        { id: 'agent.dispatch', version: '1', name: '分派专业 Agent 任务' },
        { id: 'review.execute', version: '1', name: '执行范围内的固定版本审核' },
        { id: 'web.search', version: '1', name: '受控联网搜索（豆包搜索，需显式启用）' }
      ],
      skills: this.skills.list().map(({ id, version, name, description }) => ({
        id,
        version,
        name,
        description
      }))
    }
  }

  private bind(
    raw: FlowAgentRun,
    reusePriorSubmissions = false,
    scoped?: ScopedAssignmentInput
  ): AgentTaskSnapshot {
    const { file, shape } = this.saved(raw)
    const config = AgentNodeConfigSchema.parse(JSON.parse(shape.props.config))
    if (config.role !== 'specialist')
      throw new AgentRuntimeError('AGENT_ROLE_NOT_READY', 'admission')
    if (!shape.props.text.trim()) throw new AgentRuntimeError('AGENT_GOAL_REQUIRED', 'admission')
    if (!config.modelDefinitionId) throw new AgentRuntimeError('AGENT_MODEL_REQUIRED', 'admission')
    if (!config.tools.some((tool) => tool.id === 'node.execute' && tool.version === '1'))
      throw new AgentRuntimeError('AGENT_TOOL_REQUIRED', 'admission')
    // C2：specialist 必选 node.execute@1，可选受控联网 web.search@1；其余工具仍拒绝。
    if (
      config.tools.some(
        (tool) =>
          !((tool.id === 'node.execute' || tool.id === 'web.search') && tool.version === '1')
      )
    )
      throw new AgentRuntimeError('AGENT_TOOL_UNSUPPORTED', 'admission')
    const semanticRevision = projectSemanticRevision(file)
    const scopedPlan = scoped
      ? restoreHostedEffectiveInputPlan(scoped.plan, {
          projectId: raw.projectId,
          runId: scoped.coordinatorTaskId,
          taskId: raw.requestId,
          definitionRevision: semanticRevision
        }, (ref) => this.assets.resolveInputs(raw.projectId, [ref])[0]!.value)
      : undefined
    if (scoped && (
      scoped.plan.targetNodeIds.length !== config.allowedNodeIds.length ||
      scoped.plan.targetNodeIds.some((id) => !config.allowedNodeIds.includes(id))
    ))
      throw new AgentRuntimeError('FLOW_INPUT_TOOL_SCOPE_INVALID', 'admission')
    // Reject known-unrunnable targets before freezing any upstream asset versions.
    const savedTargets = (file.tldrawSnapshot as {
      store: Record<string, { props: { config: string; nodeType: string } }>
    }).store
    for (const nodeId of config.allowedNodeIds) {
      const node = file.nodes.find((item) => item.id === nodeId)
      if (node?.type === 'chat' && savedTargets[nodeId]?.props?.nodeType === 'chat')
        throw new AgentRuntimeError('FLOW_CHAT_TARGET_UNSUPPORTED', 'admission')
      if (node?.type !== 'ai-process' || node.contractVersion !== 1) continue
      const props = savedTargets[nodeId]?.props
      if (props?.nodeType !== node.type)
        throw new AgentRuntimeError('AGENT_TARGET_UNSUPPORTED', 'admission')
      for (const rawConfig of [props.config, node.params.config]) {
        const policy = aiProcessPolicy(rawConfig, 'flow')
        if (!policy.ok) throw new AgentRuntimeError(policy.code, 'ai-process-config')
      }
    }
    const routedInputEdgeIds = raw.routedInputEdgeIds
      ? new Set(raw.routedInputEdgeIds)
      : undefined
    const edgesTo = (nodeId: string): ProjectFile['edges'] =>
      file.edges.filter(
        (edge) =>
          edge.to.nodeId === nodeId &&
          (!routedInputEdgeIds || routedInputEdgeIds.has(edge.id))
      )
    const versions = new Map<string, z.infer<typeof AgentFlowAssetRefSchema>>()
    const freeze = (
      from: { nodeId: string; portId: string },
      submissionId: string
    ): z.infer<typeof AgentFlowAssetRefSchema> => {
      const key = JSON.stringify(from)
      const prior = versions.get(key)
      if (prior) return prior
      if (reusePriorSubmissions) {
        const receipt = this.assets.readSubmission(raw.projectId, submissionId)
        if (receipt) {
          const ref = AgentFlowAssetRefSchema.parse(receipt.ref)
          if (ref.sourceNodeId !== from.nodeId || ref.sourcePortId !== from.portId)
            throw new AgentRuntimeError('ASSET_SUBMISSION_CONFLICT', 'admission')
          this.assets.resolveInputs(raw.projectId, [ref])
          versions.set(key, ref)
          return ref
        }
      }
      for (const review of file.nodes.filter((node) => node.type === 'ai-review')) {
        const approval = new FlowReviewStore(this.db).approval(file, review.id)
        if (!approval) continue
        const binding = reviewBinding(file, review.id)
        if (
          !binding.config.gatedNodeIds.some(
            (id) => config.allowedNodeIds.includes(id) || id === raw.nodeId
          )
        )
          continue
        const index = binding.config.subjectSources.findIndex(
          (source) => source.nodeId === from.nodeId && source.portId === from.portId
        )
        if (index >= 0) {
          const ref = approval.decision.subjects[index]
          versions.set(key, ref)
          return ref
        }
      }
      const source = (
        file.tldrawSnapshot as { store: Record<string, { meta?: Record<string, unknown> }> }
      ).store[from.nodeId]
      const stored = source?.meta?.flowAssetRef
      let ref: z.infer<typeof AgentFlowAssetRefSchema>
      if (typeof stored === 'string') {
        ref = AgentFlowAssetRefSchema.parse(JSON.parse(stored))
        const value = this.assets.resolveInputs(raw.projectId, [ref])[0].value
        const pinned = readPinnedOutputs(source.meta?.pinnedOutput)?.[from.portId]
        if (!pinned || canonicalFlowJson(pinned) !== canonicalFlowJson(value))
          throw new AgentRuntimeError('AGENT_INPUT_NOT_FIXED', 'admission')
      } else {
        ref = this.assets.submitForFlow({
          projectId: raw.projectId,
          nodeId: from.nodeId,
          portId: from.portId,
          submissionId,
          expectedGraphVersion: file.meta.graphVersion,
          traceId: raw.traceId,
          spanId: raw.spanId
        }).ref
      }
      versions.set(key, ref)
      return ref
    }
    const targets = config.allowedNodeIds.map((nodeId) => {
      const scopedTarget = scoped ? hostedCommandInputs(scoped.plan, nodeId) : undefined
      const valuesFor = (targetPortId: string, refs: FlowAgentReply['refs']): FlowAssetValue[] => {
        if (!scopedPlan) return this.assets.resolveInputs(raw.projectId, refs).map((version) => version.value)
        return scopedPlan.entries.filter((entry) => entry.consumer.kind === 'tool' &&
          entry.consumer.nodeId === nodeId && entry.consumer.targetPortId === targetPortId)
          .map((entry) => {
            if ('mediaId' in entry.value && !('mediaPath' in entry.value))
              throw new AgentRuntimeError('AGENT_INPUT_TYPE_INVALID', 'admission')
            return entry.value as FlowAssetValue
          })
      }
      const node = file.nodes.find((item) => item.id === nodeId)
      if (node && isPrivateFlowMcpCarrier(node.type)) {
        if (!this.privateMcp || !scoped || !scopedTarget)
          throw new AgentRuntimeError('FLOW_MCP_HOST_UNAVAILABLE', 'admission')
        const ports = this.privateMcp.checkTarget(file, scoped.coordinatorTaskId, raw.nodeId, nodeId)
        if (scopedTarget.inputs.length !== ports.length || ports.some((port) =>
          scopedTarget.inputs.filter((input) => input.targetPortId === port && input.assets.length === 1).length !== 1))
          throw new AgentRuntimeError('FLOW_MCP_COMMAND_SCOPE_INVALID', 'admission')
        return { nodeId, contractVersion: 1 as const, inputs: scopedTarget.inputs }
      }
      const adapter = node && flowTargetContract(node)
      if (!node || !adapter) throw new AgentRuntimeError('AGENT_TARGET_UNSUPPORTED', 'admission')
      const edges = scopedTarget
        ? file.edges.filter((edge) => scopedTarget.routedInputEdgeIds.includes(edge.id))
        : edgesTo(nodeId)
      if (
        edges.some((edge) => !adapter.inputs.includes(edge.to.portId)) ||
        edges.some((edge) => {
          const port = flowTargetPorts(node).find((item) => item.id === edge.to.portId)
          return (
            !port ||
            (port.cardinality === 'one' &&
              edges.filter((item) => item.to.portId === edge.to.portId).length > 1)
          )
        })
      )
        throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'admission')
      const inputs = scopedTarget?.inputs ?? [...new Set(edges.map((edge) => edge.to.portId))].map((targetPortId) => ({
        targetPortId,
        assets: edges
          .filter((edge) => edge.to.portId === targetPortId)
          .map((edge) => freeze(edge.from, `task:${raw.requestId}:${versions.size}`))
      }))
      const targetProps = (
        file.tldrawSnapshot as { store: Record<string, { props: { config: string; text: string } }> }
      ).store[nodeId]?.props
      let targetConfig: unknown = {}
      try {
        if (!targetProps) throw new Error('missing target props')
        targetConfig = JSON.parse(String(targetProps.config || '{}'))
      } catch {
        throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'admission')
      }
      if (
        node.type === 'video' &&
        !admittedVideoFlowInputs(
          this.db,
          targetConfig,
          targetProps.text || '',
          inputs.map((input) => ({
            targetPortId: input.targetPortId,
            values: valuesFor(input.targetPortId, input.assets).map((value) => {
              if (!videoFlowAssetValid(input.targetPortId, value))
                throw new AgentRuntimeError('AGENT_INPUT_TYPE_INVALID', 'admission')
              if (
                ['in-reference-video', 'in-reference-audio'].includes(input.targetPortId) &&
                (!['video', 'audio'].includes(value.kind) ||
                  !('contentSha256' in value) ||
                  !value.contentSha256)
              )
                throw new AgentRuntimeError('AGENT_INPUT_NOT_FIXED', 'admission')
              if (
                ['in-reference-video', 'in-reference-audio'].includes(input.targetPortId) &&
                (value.kind === 'video' || value.kind === 'audio')
              )
                assertFlowMediaInputLimit(this.db, value)
              return value
            })
          }))
        )
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      if (
        node.type === 'image-gen' &&
        (!imageGenFlowConfigValid(targetConfig) ||
          !imageGenFlowInputsValid(
            inputs.map((input) => ({
              targetPortId: input.targetPortId,
              values: valuesFor(input.targetPortId, input.assets)
            }))
          ))
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      if (
        node.type === 'image-edit' &&
        (!imageEditFlowConfigValid(targetConfig) ||
          !imageEditFlowInputsValid(
            inputs.map((input) => ({
              targetPortId: input.targetPortId,
              values: valuesFor(input.targetPortId, input.assets)
            }))
          ))
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      if (
        node.type === 'speech' &&
        (!speechFlowConfigValid(targetConfig) ||
          !speechFlowInputsValid(
            targetConfig,
            inputs.map((input) => ({
              targetPortId: input.targetPortId,
              values: valuesFor(input.targetPortId, input.assets)
            }))
          ))
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      if (
        node.type === 'tts' &&
        (!ttsFlowConfigValid(targetConfig) ||
          !ttsFlowInputsValid(
            targetConfig,
            inputs.map((input) => ({
              targetPortId: input.targetPortId,
              values: valuesFor(input.targetPortId, input.assets)
            }))
          ))
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      if (
        (node.type === 'image-crop' || node.type === 'image-split') &&
        (!(node.type === 'image-crop'
          ? cropFlowConfigValid(targetConfig)
          : splitFlowConfigValid(targetConfig)) ||
          !localImageFlowInputsValid(
            inputs.map((input) => ({
              targetPortId: input.targetPortId,
              values: valuesFor(input.targetPortId, input.assets)
            }))
          ))
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      if (
        node.type === 'code' &&
        !codeFlowInputsValid(
          targetConfig,
          inputs.map((input) => ({
            targetPortId: input.targetPortId,
            values: this.assets
              .resolveInputs(raw.projectId, input.assets)
              .map((version) => version.value)
          }))
        )
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      // C1：文本/AI 处理目标——输入类型校验与适配器同包；AF-01 输出端口由配置 mode 派生。
      if (
        node.type === 'text' &&
        !textFlowInputsValid(
          inputs.map((input) => ({
            targetPortId: input.targetPortId,
            values: this.assets
              .resolveInputs(raw.projectId, input.assets)
              .map((version) => version.value)
          }))
        )
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      if (
        node.type === 'ai-process' &&
        !aiProcessFlowInputsValid(
          inputs.map((input) => ({
            targetPortId: input.targetPortId,
            values: valuesFor(input.targetPortId, input.assets)
          }))
        )
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      // C4：人工任务目标——输入为参考上下文（类型校验同适配器）；AF-01 输出端口由 outputType 派生。
      if (
        node.type === 'human-task' &&
        (!humanTaskFlowConfigValid(targetConfig) ||
          !humanTaskFlowInputsValid(
            inputs.map((input) => ({
              targetPortId: input.targetPortId,
              values: valuesFor(input.targetPortId, input.assets)
            }))
          ))
      )
        throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
      return { nodeId, contractVersion: node.contractVersion as 1 | 2 | 3 | 4 | 7, inputs }
    })
    const directInputs = scopedPlan
      ? [...new Map(scopedPlan.entries.filter((entry) => entry.consumer.kind === 'model')
          .map((entry) => [canonicalFlowJson(entry.ref), entry.ref])).values()]
      : edgesTo(raw.nodeId)
      .map((edge, index) => {
        if (!['in-text', 'in-json'].includes(edge.to.portId))
          throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'admission')
        const ref = freeze(edge.from, `task:${raw.requestId}:context:${index}`)
        const input = this.assets.resolveInputs(raw.projectId, [ref])[0]
        if (
          (edge.to.portId === 'in-json' && input.value.kind !== 'json') ||
          (edge.to.portId === 'in-text' &&
            input.value.kind !== 'text' &&
            input.value.kind !== 'markdown')
        )
          throw new AgentRuntimeError('AGENT_INPUT_TYPE_INVALID', 'admission')
        return ref
      })
    const routedInputEdgeIdsByTarget = raw.routedInputEdgeIds
      ? Object.fromEntries(
          targets.map((target) => [
            target.nodeId,
            edgesTo(target.nodeId).map((edge) => edge.id)
          ])
        )
      : undefined
    return AgentTaskSnapshotSchema.parse({
      runtimeVersion: 1,
      projectId: raw.projectId,
      agentNodeId: raw.nodeId,
      taskId: raw.requestId,
      semanticRevision,
      config,
      ...(scoped ? {
        coordinatorTaskId: scoped.coordinatorTaskId,
        effectiveInputPlan: scoped.plan,
        scopedRequestBudgetBytes: scoped.requestBudgetBytes,
        ...(scoped.observations?.length ? { scopedObservations: scoped.observations } : {})
      } : {}),
      ...(config.interactionMode === 'collaborative' ? {
        humanGatePolicy: { allowed: ['approve', 'edit', 'reject', 'respond'], legacyVoluntaryContinue: true }
      } : {}),
      goal: shape.props.text,
      scopeRevision: collaborationScopeRevision(file, raw.nodeId),
      directInputs,
      ...(raw.routedInputEdgeIds ? { routedInputEdgeIds: raw.routedInputEdgeIds } : {}),
      ...(routedInputEdgeIdsByTarget ? { routedInputEdgeIdsByTarget } : {}),
      maxDecisions: config.maxSteps,
      targets,
      traceId: raw.traceId,
      spanId: raw.spanId
    })
  }

  /** Main host only; the public run schema cannot carry a plan or mint an assignment. */
  describeScopedAssignment(input: FlowAgentRun, scoped: ScopedAssignmentInput): AgentTaskSnapshot {
    if (new CoordinationStore(this.db).owner(input.projectId, input.nodeId) !== scoped.coordinatorTaskId)
      throw new AgentRuntimeError('FLOW_SCOPE_REJECTED', 'assignment')
    return this.bind(input, false, scoped)
  }

  pause(input: Identity): FlowAgentView | null {
    if (!this.coordinator || agentRoleOf(this.saved(input).shape.props.config) !== 'coordinator')
      throw new AgentRuntimeError('FLOW_COORDINATOR_CONFIG_INVALID', 'pause')
    return this.coordinator.pause(input)
  }
  private dispatchCoordinator(input: FlowDispatchControl): CoordinatorPort {
    if (!this.coordinator || agentRoleOf(this.saved(input).shape.props.config) !== 'coordinator')
      throw new AgentRuntimeError('FLOW_COORDINATOR_CONFIG_INVALID', 'dispatch-control')
    return this.coordinator
  }

  controlDispatch(input: FlowDispatchControl): FlowAgentView {
    return this.dispatchCoordinator(input).controlDispatch(input)
  }

  describeAssignment(input: FlowAgentRun, reusePriorSubmissions = false): AgentTaskSnapshot {
    return this.bind(input, reusePriorSubmissions)
  }
  assignment(input: Identity, coordinatorTaskId: string): AgentTaskRecord | null {
    this.saved(input)
    if (new CoordinationStore(this.db).owner(input.projectId, input.nodeId) !== coordinatorTaskId)
      throw new AgentRuntimeError('FLOW_SCOPE_REJECTED', 'assignment')
    const record = this.latest(input)
    if (record && record.snapshot.coordinatorTaskId !== coordinatorTaskId)
      throw new AgentRuntimeError('FLOW_SCOPE_REJECTED', 'assignment')
    return record
  }
  /**
   * AF-01：指定子任务是否存在显式人工采用（accepted=true 的 human 续接）。
   * 仅读取已持久化续接事实；任务身份/范围不符时返回 false，不推断同意。
   */
  humanDecision(input: Identity, coordinatorTaskId: string, taskId: string): boolean {
    const record = this.assignedRecord(input, coordinatorTaskId, taskId)
    return !!record && this.store.humanAccepted(agentThread(record.snapshot))
  }
  private assignedRecord(input: Identity, coordinatorTaskId: string, taskId: string): AgentTaskRecord | null {
    const thread = agentThread({ projectId: input.projectId, agentNodeId: input.nodeId, taskId })
    if (!this.db.prepare('SELECT 1 FROM flow_agent_tasks WHERE thread=?').get(thread)) return null
    const record = this.store.read(thread)
    return record.snapshot.coordinatorTaskId === coordinatorTaskId ? record : null
  }
  assertAdoptedAssignment(input: Identity, coordinatorTaskId: string, taskId: string): void {
    const record = this.assignedRecord(input, coordinatorTaskId, taskId)
    if (record?.snapshot.config.interactionMode === 'collaborative' &&
        !this.store.humanAccepted(agentThread(record.snapshot)))
      throw new AgentRuntimeError('HUMAN_DECISION_REQUIRED', 'stage-delivery')
  }
  /** 显式协作提交即人工事实；不必等待子 Agent 运行时先消费并写 response。 */
  hasHumanSubmission(input: Identity, taskId: string, waitRevision: number): boolean {
    const record = this.latest(input)
    if (!record || record.snapshot.taskId !== taskId || record.waitRevision !== waitRevision)
      return false
    if (record.humanGate) return !!this.gateSubmission(record)
    return new FlowCollaborationStore(this.db)
      .read(agentThread(record.snapshot))
      .some((event) =>
        event.action === 'submit' && event.waitRevision === waitRevision &&
        typeof event.accepted === 'boolean'
      )
  }
  /** Rework can retire only a consumed, explicitly rejected wait in the active scoped run.
   * A chat message, a pending submission or a generic blocked worker is not sufficient. */
  isScopedRejection(input: Identity, coordinatorTaskId: string, taskId: string): boolean {
    const owner = this.controllingRun(input)
    if (
      owner?.taskId !== coordinatorTaskId ||
      owner.config.graph?.inputProtocol !== 'scoped-v2' ||
      owner.state !== 'blocked' ||
      owner.code !== 'HUMAN_REJECTED' ||
      this.active.has(this.key(input)) ||
      this.admission.has(this.key(input))
    ) return false
    const record = this.currentRecord(input, owner)
    const scope = record?.snapshot.effectiveInputPlan?.receipt.scope
    if (
      !record || record.state !== 'blocked' || record.code !== 'HUMAN_REJECTED' ||
      record.snapshot.taskId !== taskId || record.snapshot.coordinatorTaskId !== coordinatorTaskId ||
      scope?.runId !== coordinatorTaskId || scope.taskId !== taskId ||
      scope.projectId !== input.projectId || scope.stageKey !== input.nodeId
    ) return false
    const decision = this.gateSubmission(record)?.humanDecision
    return decision?.action === 'reject' && !!this.recordedGateResume(record, decision)
  }
  supersedeScopedRejection(input: Identity, coordinatorTaskId: string, taskId: string): void {
    if (!this.db.inTransaction || !this.isScopedRejection(input, coordinatorTaskId, taskId))
      throw new AgentRuntimeError('FLOW_STAGE_REWORK_ACTIVE_CHILD', 'rework')
    const thread = agentThread({ projectId: input.projectId, agentNodeId: input.nodeId, taskId })
    this.store.setState(thread, 'cancelled', 'AGENT_SUPERSEDED')
  }
  deliveryHandoff(projectId: string, agentNodeId: string, taskId: string): string | undefined {
    const thread = agentThread({ projectId, agentNodeId, taskId })
    const submissions = new FlowCollaborationStore(this.db).read(thread)
      .filter((event) => event.action === 'submit')
    if (!submissions.length) return undefined
    const record = this.store.read(thread)
    if (!this.store.humanAccepted(thread)) return undefined
    const submission = submissions.findLast((event) => event.waitRevision === record.waitRevision)
    return submission?.accepted ? submission.handoffNote : undefined
  }
  /** AF-02：预览主控阶段输入编制（只读）；非主控/无声明返回 null。 */
  previewStageContext(
    input: Identity,
    stageKey: string,
    includeBody = false
  ): import('../../shared/agent-flow/coordination').StageContextPreview | null {
    if (!this.coordinator || agentRoleOf(this.saved(input).shape.props.config) !== 'coordinator')
      return null
    return this.coordinator.previewStageContext?.(input, stageKey, includeBody) ?? null
  }
  /** C 组：返工影响预览（只读，固定顺序主控）；非主控/不支持返回 null。 */
  previewStageRework(
    input: Identity,
    stageKey: string
  ): import('../../shared/agent-flow/coordination').FlowStageReworkImpact | null {
    if (!this.coordinator || agentRoleOf(this.saved(input).shape.props.config) !== 'coordinator')
      return null
    const coordinator = this.coordinator as CoordinatorPort & {
      previewStageRework?: (
        input: Identity,
        stageKey: string
      ) => import('../../shared/agent-flow/coordination').FlowStageReworkImpact | null
    }
    return coordinator.previewStageRework?.(input, stageKey) ?? null
  }
  /** AF-05：局部返工（固定顺序主控）；非主控/不支持返回 null。 */
  reworkStage(input: Identity, stageKey: string): FlowAgentView | null {
    if (!this.coordinator || agentRoleOf(this.saved(input).shape.props.config) !== 'coordinator')
      return null
    const coordinator = this.coordinator as CoordinatorPort & {
      reworkStage?: (input: Identity, stageKey: string) => FlowAgentView
    }
    return coordinator.reworkStage?.(input, stageKey) ?? null
  }
  prepareRework(
    input: Identity,
    coordinatorTaskId: string,
    parentTaskId: string,
    taskId: string,
    rework: NonNullable<AgentTaskSnapshot['rework']>
  ): AgentTaskRecord {
    const record = this.assignment(input, coordinatorTaskId)
    if (record?.snapshot.taskId === taskId) {
      if (record.snapshot.effectiveInputPlan && (record.snapshot.parentTaskId !== parentTaskId ||
          canonicalFlowJson(record.snapshot.rework ?? null) !== canonicalFlowJson(rework)))
        throw new AgentRuntimeError('RESUME_CONFLICT', 'rework')
      return record
    }
    if (!record || record.state !== 'completed' || record.snapshot.taskId !== parentTaskId)
      throw new AgentRuntimeError('RESUME_CONFLICT', 'rework')
    const file = this.saved(input).file
    let nextPlan: HostedEffectiveInputPlanReceipt | undefined
    if (record.snapshot.effectiveInputPlan) {
      const store = new CoordinationStore(this.db)
      const run = store.byTask(input.projectId, coordinatorTaskId)
      const review = run?.reviews?.find((entry) => entry.nodeId === rework.reviewNodeId)
      if (!run || !review || store.owner(input.projectId, input.nodeId) !== coordinatorTaskId ||
          store.latest(input.projectId, run.nodeId)?.taskId !== run.taskId)
        throw new AgentRuntimeError('FLOW_REWORK_SCOPE_INVALID', 'rework')
      nextPlan = nextScopedReworkPlan({
        run, file, taskId, rework, assets: this.assets, previous: record,
        report: new FlowReviewStore(this.db).forRequest(input.projectId, review.requestId)
      })
    }
    if (this.receipts(record).some((receipt) => ['pending', 'unknown'].includes(receipt.state)))
      throw new AgentRuntimeError('AGENT_NOT_WAITING', 'rework')
    this.assets.resolveInputs(input.projectId, rework.rejectedOutputs)
    const snapshot = AgentTaskSnapshotSchema.parse({
      ...record.snapshot,
      taskId,
      parentTaskId,
      semanticRevision: projectSemanticRevision(file),
      ...(nextPlan ? { effectiveInputPlan: nextPlan } : {}),
      rework
    })
    return this.store.create(snapshot, record.skills)
  }
  private assignmentSnapshot(
    input: FlowAgentRun,
    assignment: {
      goal: string
      completion: string
      inputs: FlowAgentReply['refs']
      contextManifest?: AgentTaskSnapshot['contextManifest']
      executionEnvelope?: AgentTaskSnapshot['executionEnvelope']
    },
    coordinatorTaskId: string,
    prepared?: AgentTaskSnapshot,
    allowFreshScoped = false
  ): AgentTaskSnapshot {
    if (new CoordinationStore(this.db).owner(input.projectId, input.nodeId) !== coordinatorTaskId)
      throw new AgentRuntimeError('FLOW_SCOPE_REJECTED', 'assignment')
    if (prepared?.coordinatorTaskId === coordinatorTaskId) {
      const stored = prepared.effectiveInputPlan
        ? this.assignedRecord(input, coordinatorTaskId, input.requestId)
        : this.assignment(input, coordinatorTaskId)
      if (stored) {
        if (canonicalFlowJson(stored.snapshot) !== canonicalFlowJson(prepared) ||
            prepared.taskId !== input.requestId ||
            canonicalFlowJson(prepared.directInputs) !== canonicalFlowJson(assignment.inputs))
          throw new AgentRuntimeError('TASK_INTENT_CONFLICT', 'assignment')
        return stored.snapshot
      }
      if (!allowFreshScoped || !prepared.effectiveInputPlan)
        throw new AgentRuntimeError('TASK_INTENT_CONFLICT', 'assignment')
    }
    const snapshot = prepared ? AgentTaskSnapshotSchema.parse(prepared) : this.bind(input)
    if (
      snapshot.projectId !== input.projectId ||
      snapshot.agentNodeId !== input.nodeId ||
      snapshot.taskId !== input.requestId ||
      snapshot.semanticRevision !== projectSemanticRevision(this.saved(input).file)
    )
      throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'assignment')
    if (
      assignment.inputs.some(
        (ref) =>
          !snapshot.directInputs.some(
            (allowed) => canonicalFlowJson(allowed) === canonicalFlowJson(ref)
          )
      )
    )
      throw new AgentRuntimeError('FLOW_HANDOFF_INPUT_REJECTED', 'assignment')
    snapshot.goal = `${snapshot.goal}\n本次主控分派要求：${assignment.goal}\n完成条件：${assignment.completion}`
    snapshot.directInputs = assignment.inputs
    snapshot.coordinatorTaskId = coordinatorTaskId
    if (assignment.contextManifest) snapshot.contextManifest = assignment.contextManifest
    if (assignment.executionEnvelope) snapshot.executionEnvelope = assignment.executionEnvelope
    return AgentTaskSnapshotSchema.parse(snapshot)
  }
  prepareAssignment(
    input: FlowAgentRun,
    assignment: {
      goal: string
      completion: string
      inputs: FlowAgentReply['refs']
      contextManifest?: AgentTaskSnapshot['contextManifest']
      executionEnvelope?: AgentTaskSnapshot['executionEnvelope']
    },
    coordinatorTaskId: string,
    prepared?: AgentTaskSnapshot
  ): AgentTaskSnapshot {
    const snapshot = this.assignmentSnapshot(input, assignment, coordinatorTaskId, prepared, true)
    return this.store.create(
      snapshot,
      this.skills.bind(snapshot.config.skills, snapshot.config.tools)
    ).snapshot
  }
  async runAssignment(
    input: FlowAgentRun,
    assignment: {
      goal: string
      completion: string
      inputs: FlowAgentReply['refs']
      contextManifest?: AgentTaskSnapshot['contextManifest']
      executionEnvelope?: AgentTaskSnapshot['executionEnvelope']
    },
    coordinatorTaskId: string,
    prepared?: AgentTaskSnapshot
  ): Promise<FlowAgentReply> {
    const snapshot = this.assignmentSnapshot(input, assignment, coordinatorTaskId, prepared)
    return this.run({ ...input, expectedTaskId: snapshot.taskId }, snapshot)
  }
  /**
   * ②：graph 模式直接执行能力/人工节点——复用 agent node.execute 同一账本端口
   * （createLedgerToolPort + 同一 renderer deliver），不另建执行器。协调器按图路由
   * 构造 NodeExecuteCommand 后经此执行，回执 committed 才算交付。
   */
  async executeNodeCommand(
    command: NodeExecuteCommand,
    signal: AbortSignal
  ): Promise<FlowCommandReceipt> {
    return createLedgerToolPort(this.desktop.ledger, this.desktop.deliver).execute(command, signal)
  }
  private reply(record: AgentTaskRecord): FlowAgentReply {
    const versions =
      record.state === 'completed'
        ? this.assets.resolveInputs(record.snapshot.projectId, record.outputRefs)
        : []
    const outputs = agentReplyOutputProjection(
      record.outputRefs,
      versions.map((version) => version.value)
    )
    return {
      task: this.taskView(record),
      outputs,
      refs: record.state === 'completed' ? record.outputRefs : []
    }
  }

  private collaborationInputs(record: AgentTaskRecord): FlowAgentEffectiveInputsView | undefined {
    const { snapshot } = record
    const hosted = snapshot.effectiveInputPlan
    if (!hosted) return this.requiresScopedDiscussion(record) ? { state: 'unrecorded' } : undefined
    try {
      const projections = readHostedInputProjections(hosted, {
        projectId: snapshot.projectId,
        runId: snapshot.coordinatorTaskId ?? snapshot.taskId,
        taskId: snapshot.taskId,
        definitionRevision: snapshot.semanticRevision
      }, (ref) => this.assets.resolveInputs(snapshot.projectId, [ref])[0]!.value, (entry) => entry.consumer.kind === 'model')
      const entries = projections.map(({ index, entry }) => {
        const raw = entry.value
        let value: VisibleEffectiveInputValue
        if ('mediaId' in raw) {
          value = {
            kind: raw.kind, mediaId: raw.mediaId, mime: raw.mime,
            ...(raw.contentSha256 !== undefined ? { contentSha256: raw.contentSha256 } : {})
          }
        } else {
          value = raw.kind === 'json'
            ? { kind: 'json', data: raw.data }
            : { kind: raw.kind, text: raw.text }
        }
        return {
          consumer: { kind: 'model' as const },
          sourceStageKey: entry.sourceStageKey,
          sourceNodeId: hosted.bindings[index]!.sourceNodeId,
          sourcePortId: entry.sourcePortId,
          path: entry.path,
          ...(entry.purpose !== undefined ? { purpose: entry.purpose } : {}),
          required: entry.required,
          ref: entry.ref,
          bytes: entry.bytes,
          contentHash: entry.contentHash,
          value
        }
      })
      return {
        state: 'ready',
        taskId: snapshot.taskId,
        waitRevision: record.waitRevision,
        planHash: hosted.hash,
        budget: {
          limitBytes: hosted.receipt.budget.limitBytes,
          usedBytes: hosted.receipt.budget.usedBytes,
          visibleBytes: entries.reduce((sum, entry) => sum + entry.bytes, 0)
        },
        entries
      }
    } catch {
      return { state: 'unavailable', code: 'AGENT_EFFECTIVE_INPUT_UNAVAILABLE' }
    }
  }

  private requiresScopedDiscussion(record: AgentTaskRecord): boolean {
    const { snapshot } = record
    if (snapshot.effectiveInputPlan || snapshot.scopedRequestBudgetBytes !== undefined) return true
    if (!snapshot.coordinatorTaskId) return false
    const parent = new CoordinationStore(this.db).byTask(snapshot.projectId, snapshot.coordinatorTaskId)
    // A missing parent is not evidence that this controlled task uses legacy disclosure.
    return !parent || parent.config.graph?.inputProtocol === 'scoped-v2'
  }

  private assessScopedWait(
    record: AgentTaskRecord,
    task: FlowAgentView,
    events: readonly CollaborationEvent[]
  ): string | undefined {
    if (task.state !== 'waiting' || task.waitKind !== 'human' ||
        record.snapshot.config.interactionMode !== 'collaborative') return 'AGENT_NOT_WAITING'
    if (record.humanGate && !task.humanGate) return 'FLOW_HUMAN_DECISION_OWNER_UNAVAILABLE'
    if (task.humanDecisionPending || events.some((event) =>
      event.action === 'submit' && event.projectId === record.snapshot.projectId &&
      event.nodeId === record.snapshot.agentNodeId && event.taskId === record.snapshot.taskId &&
      event.waitRevision === record.waitRevision)) return 'FLOW_DISCUSSION_DECISION_PENDING'
    return undefined
  }

  private currentScopedDiscussionRecord(
    input: FlowAgentCollaboration,
    expected: AgentTaskRecord,
    events: readonly CollaborationEvent[]
  ): AgentTaskRecord {
    const { file } = this.saved(input)
    const record = this.currentRecord(input)
    if (!record ||
        record.snapshot.taskId !== input.taskId ||
        record.waitRevision !== input.waitRevision ||
        record.snapshot.semanticRevision !== expected.snapshot.semanticRevision ||
        record.snapshot.effectiveInputPlan?.hash !== expected.snapshot.effectiveInputPlan?.hash)
      throw new AgentRuntimeError('RESUME_CONFLICT', 'discussion')
    if (projectSemanticRevision(file) !== expected.snapshot.semanticRevision)
      throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'discussion')
    const blocked = this.assessScopedWait(record, this.taskView(record), events)
    if (blocked) throw new AgentRuntimeError(blocked, 'discussion')
    return record
  }

  private async discussScoped(
    record: AgentTaskRecord,
    store: FlowCollaborationStore,
    thread: string,
    input: FlowAgentCollaboration
  ): Promise<string> {
    if (input.accepted !== undefined || input.selectedInputs !== undefined || input.selectedOutputs !== undefined)
      throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'discussion')
    const read = (): ScopedAgentDiscussionInput => {
      store.check(thread, input)
      const events = store.read(thread)
      const current = this.currentScopedDiscussionRecord(input, record, events)
      this.assertPiSkillSnapshot(current.snapshot, false)
      const resolve = (ref: AgentTaskRecord['outputRefs'][number]): FlowAssetVersion =>
        this.assets.resolveInputs(input.projectId, [ref])[0]!
      return projectScopedDiscussion(current, input, {
        resolve,
        currentDraft: () => scopedDiscussionDraft(current, this.receipts(current), resolve),
        events: () => events
      })
    }
    // Validate every selected item before model resolution, and recheck after the async boundary.
    const request = read()
    const signal = AbortSignal.timeout(30000)
    const model = await this.model(record.snapshot, signal, this.piSkillDispatchCheck(record.snapshot, signal))
    if (!model.discussScoped)
      throw new AgentRuntimeError('AGENT_DISCUSSION_UNAVAILABLE', 'discussion')
    const current = read()
    if (!sameScopedDiscussion(request, current))
      throw new AgentRuntimeError('FLOW_DISCUSSION_SELECTION_STALE', 'discussion')
    const reply = await model.discussScoped(current, signal)
    if (!reply.trim() || reply.length > SCOPED_DISCUSSION_REPLY_MAX_CHARS)
      throw new AgentRuntimeError('COLLABORATION_LIMIT', 'discussion')
    if (!sameScopedDiscussion(current, read()))
      throw new AgentRuntimeError('FLOW_DISCUSSION_SELECTION_STALE', 'discussion')
    return reply
  }

  collaboration(input: Identity): FlowAgentCollaborationView | null {
    const { file } = this.saved(input)
    const controlling = this.controllingRun(input)
    const record = this.currentRecord(input, controlling)
    if (!record) return null
    const { snapshot } = record
    const thread = agentThread(snapshot)
    const events = new FlowCollaborationStore(this.db).read(thread)
    const coordinator = new CoordinationStore(this.db)
    const parent = controlling ??
      (snapshot.coordinatorTaskId ? coordinator.byTask(input.projectId, snapshot.coordinatorTaskId) : null)
    let semanticRevision: string | undefined
    try {
      semanticRevision = projectSemanticRevision(file)
    } catch {
      // A partial/out-of-date saved canvas can show a read-only stale workbench,
      // but it can never match or authorize the immutable task revision.
    }
    let savedReceipts: FlowCommandReceipt[] | undefined
    const receipts = (): FlowCommandReceipt[] => savedReceipts ??= this.receipts(record)
    const adopted = record.state === 'completed' && record.outputRefs.length
      ? record.outputRefs
      : undefined
    const candidates = adopted ??
      (record.state === 'waiting' ? record.humanGate?.candidates : undefined) ??
      receipts().filter((item) => item.state === 'committed').flatMap((item) => item.outputRefs)
    const task = this.taskView(record, events)
    const effectiveInputs = this.collaborationInputs(record)
    let workingDraft: string | undefined
    let discussionContext: FlowAgentCollaborationView['discussionContext']
    if (effectiveInputs) {
      if (effectiveInputs.state !== 'ready')
        discussionContext = unavailableDiscussion('AGENT_EFFECTIVE_INPUT_UNAVAILABLE')
      else {
        const blocked = semanticRevision !== snapshot.semanticRevision
          ? 'FLOW_REVISION_CONFLICT'
          : this.assessScopedWait(record, task, events)
        try {
          const draft = task.state === 'waiting'
            ? scopedDiscussionDraft(record, receipts(),
                (ref) => this.assets.resolveInputs(input.projectId, [ref])[0]!)
            : undefined
          workingDraft = draft?.text
          discussionContext = blocked
            ? unavailableDiscussion(blocked)
            : describeScopedDiscussion(record, draft, events)
        } catch {
          discussionContext = unavailableDiscussion('FLOW_DISCUSSION_SELECTION_STALE')
        }
      }
    }
    // Existing clients still receive the old working draft; only the new projection
    // distinguishes draft, human choice, and a separately proved formal delivery.
    let outputMaterialized = false
    if ((!effectiveInputs || task.state === 'completed') && candidates.length) {
      try {
        const versions = this.assets.resolveInputs(input.projectId, candidates)
        const last = versions[versions.length - 1]?.value
        if (last && (last.kind === 'text' || last.kind === 'markdown')) workingDraft = last.text
        else if (last && last.kind === 'json') workingDraft = JSON.stringify(last.data)
        outputMaterialized = Boolean(adopted && versions.length === adopted.length)
      } catch {
        // A missing fixed asset is not substitutable with a newer canvas value.
      }
    }
    const workbench = specialistWorkbench({
      record, task, parent, semanticRevision, effectiveInputs, receipts,
      gateDecision: this.gateSubmission(record, events)?.humanDecision,
      hasLegacyPublication: () => !!parent &&
        coordinator.hasEvent(parent, `${snapshot.taskId}:completed`, 'agent.completed'),
      humanAccepted: (refs) => this.store.humanAccepted(thread, refs),
      outputsAvailable: () => outputMaterialized && this.assets.currentProjectionAvailable(input.projectId,input.nodeId)
    })
    return {
      task,
      workbench,
      ...(discussionContext ? { discussionContext } : {}),
      ...(effectiveInputs ? { effectiveInputs } : {}),
      goal: record.snapshot.goal,
      revision: events.length,
      messages: [
        ...(record.snapshot.parentTaskId
          ? (() => {
              const parent = this.db
                .prepare(
                  'SELECT thread FROM flow_agent_tasks WHERE project_id=? AND task_id=? AND agent_node_id=?'
                )
                .get(input.projectId, record.snapshot.parentTaskId, input.nodeId) as
                { thread: string } | undefined
              return parent ? new FlowCollaborationStore(this.db).read(parent.thread) : []
            })()
          : []),
        ...events
      ].map(({ eventId, action, text, reply, actor, handoffNote }) => ({
        eventId,
        kind: action,
        text,
        reply,
        ...(handoffNote ? { handoffNote } : {}),
        actor: actor ?? { kind: 'user', roleId: 'owner' }
      })),
      inputs: effectiveInputs
        ? effectiveInputs.state === 'ready' ? effectiveInputs.entries.map((entry) => entry.ref) : []
        : [
            ...record.snapshot.directInputs,
            ...record.snapshot.targets.flatMap((target) => target.inputs.flatMap((port) => port.assets))
          ],
      candidates,
      ...(workingDraft !== undefined ? { workingDraft } : {})
    }
  }
  private receipts(record: AgentTaskRecord): FlowCommandReceipt[] {
    const legacy = (
      this.db
        .prepare(
          'SELECT receipt_json,created_at FROM flow_commands WHERE project_id=? AND task_id=? ORDER BY created_at,command_id'
        )
        .all(record.snapshot.projectId, record.snapshot.taskId) as Array<{ receipt_json: string; created_at: number }>
    ).map((row) => ({ receipt: JSON.parse(row.receipt_json) as FlowCommandReceipt, createdAt: row.created_at }))
    const privateReceipts = this.privateMcp?.orderedReceipts(record.snapshot.projectId, record.snapshot.taskId) ?? []
    if (!privateReceipts.length) return legacy.map(({ receipt }) => receipt)
    const sharedIds = new Set(legacy.map(({ receipt }) => receipt.commandId))
    if (privateReceipts.some(({ receipt }) => sharedIds.has(receipt.commandId)))
      throw new AgentRuntimeError('AGENT_RECEIPT_INVALID', 'receipt')
    return [...legacy, ...privateReceipts]
      .sort((a, b) => a.createdAt - b.createdAt || (a.receipt.commandId < b.receipt.commandId ? -1 : 1))
      .map(({ receipt }) => receipt)
  }
  private restorableCommittedReceipt(
    record: AgentTaskRecord,
    receipts: FlowCommandReceipt[],
    shapeMeta: Record<string, unknown> | undefined
  ): FlowCommandReceipt | null {
    if (record.snapshot.parentTaskId || record.snapshot.coordinatorTaskId || receipts.length !== 1)
      return null
    const [receipt] = receipts
    if (record.snapshot.config.interactionMode === 'collaborative' &&
        !this.store.humanAccepted(agentThread(record.snapshot), receipt.outputRefs))
      return null
    if (
      receipt.state !== 'committed' ||
      receipt.projectId !== record.snapshot.projectId ||
      receipt.taskId !== record.snapshot.taskId ||
      !record.snapshot.targets.some((target) => target.nodeId === receipt.targetNodeId) ||
      !receipt.outputRefs.length ||
      receipt.outputRefs.some((ref) => ref.sourceNodeId !== receipt.targetNodeId) ||
      (record.outputRefs.length > 0 &&
        canonicalFlowJson(record.outputRefs) !== canonicalFlowJson(receipt.outputRefs))
    )
      return null
    try {
      const versions = this.assets.resolveInputs(record.snapshot.projectId, receipt.outputRefs)
      const outputs = agentReplyOutputProjection(
        receipt.outputRefs,
        versions.map((version) => version.value)
      )
      const projected = shapeMeta?.nodeResult
      if (projected !== undefined && projected !== null) {
        const saved = typeof projected === 'string' ? JSON.parse(projected) : (projected as object)
        if (
          canonicalFlowJson(saved) !==
          canonicalFlowJson({
            schemaVersion: 1,
            taskId: record.snapshot.taskId,
            outputs,
            refs: receipt.outputRefs
          })
        )
          return null
      }
      return receipt
    } catch {
      return null
    }
  }
  /** Main-only native-confirmed transaction; preserve exact original gate validation. */
  submitStageRevisionEdit(input:FlowAgentCollaboration):FlowAgentReply['refs'] {
    if(!this.db.inTransaction||input.action!=='submit'||input.decision!=='edit')throw new AgentRuntimeError('FLOW_STAGE_REVISION_UNSUPPORTED','stage-revision')
    const record=this.latest(input)
    if(!record?.humanGate||record.snapshot.taskId!==input.taskId)throw new AgentRuntimeError('RESUME_CONFLICT','human-gate')
    const thread=agentThread(record.snapshot)
    this.submitAtHumanGate(thread,input,{kind:'user',roleId:record.humanGate.roleId})
    const event=new FlowCollaborationStore(this.db).read(thread).find(e=>e.eventId===input.eventId)
    if(!event?.humanDecision||event.humanDecision.action!=='edit')throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED','stage-revision')
    return event.humanDecision.outputRefs
  }
  private submitAtHumanGate(
    thread: string,
    input: FlowAgentCollaboration,
    actor: import('../../shared/agent-flow/desktop-tasks').CollaborationActor
  ): void {
    this.db.transaction(() => {
      const store = new FlowCollaborationStore(this.db)
      if (store.check(thread, input)) return
      const record = this.store.read(thread)
      const gate = record.humanGate
      const { snapshot } = record
      if (!gate || record.state !== 'waiting' || record.waitKind !== 'human' ||
          snapshot.taskId !== input.taskId || record.waitRevision !== input.waitRevision ||
          this.latest(input)?.snapshot.taskId !== input.taskId ||
          (input.gateId && input.gateId !== gate.gateId) ||
          projectSemanticRevision(this.saved(input).file) !== snapshot.semanticRevision)
        throw new AgentRuntimeError('RESUME_CONFLICT', 'human-gate')
      this.gateParent(record)
      if (store.read(thread).some((event) => event.humanDecision?.gateId === gate.gateId))
        throw new AgentRuntimeError('HUMAN_DECISION_ALREADY_SUBMITTED', 'human-gate')
      if (!input.decision && typeof input.accepted !== 'boolean')
        throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'human-gate')
      const action = input.decision ?? (input.accepted === true ? 'approve' : 'reject')
      if (!gate.allowed.includes(action))
        throw new AgentRuntimeError('HUMAN_DECISION_NOT_ALLOWED', 'human-gate')
      const adopts = action === 'approve' || action === 'edit'
      const selected = input.selectedOutputs ?? []
      let outputRefs: FlowAgentReply['refs'] = adopts
        ? selected.length ? selected : gate.proposalRefs
        : []
      if (adopts && (
        !outputRefs.length ||
        new Set(outputRefs.map(canonicalFlowJson)).size !== outputRefs.length ||
        outputRefs.some((ref) => !gate.candidates.some(
          (item) => canonicalFlowJson(item) === canonicalFlowJson(ref)
        ))
      )) throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'human-selection')
      if (adopts) this.assets.resolveInputs(input.projectId, outputRefs)
      if (action === 'edit') {
        const version = this.assets.submitHumanEditedOutput({
          projectId: input.projectId,
          agentNodeId: input.nodeId,
          taskId: input.taskId,
          gateId: gate.gateId,
          eventId: input.eventId,
          roleId: gate.roleId,
          waitRevision: gate.waitRevision,
          baseRef: outputRefs[0]!,
          value: input.editedOutput!
        })
        outputRefs = [version.ref]
      }
      store.append(thread, input, {
        actor,
        humanDecision: { gateId: gate.gateId, action, outputRefs, sourceEventId: input.eventId }
      })
    }).immediate()
  }

  async cooperate(raw: unknown): Promise<FlowAgentCollaborationView> {
    const envelope = FlowAgentCollaborationEnvelopeSchema.safeParse(raw)
    const input = envelope.success
      ? envelope.data.input
      : FlowAgentCollaborationSchema.parse(raw)
    const origin = envelope.success ? envelope.data.origin : null
    this.saved(input)
    const controlling=this.controllingRun(input),refresh=controlling?.stageRefresh,wait=refresh?.humanWait
    if(refresh){
      // Fail opaque before looking at a gate ID, editable action, or proposed version.
      // Only the desktop user addressing this exact active wait receives an actionable reason.
      if(origin||refresh.state!=='awaiting_human'||controlling?.state!=='waiting'||!wait?.gateId||
        wait.nodeId!==input.nodeId||wait.taskId!==input.taskId||wait.waitRevision!==input.waitRevision||
        input.action!=='submit'||input.text.trim())
        throw new AgentRuntimeError('FLOW_REFRESH_SCOPE_CHANGED','selective-refresh')
      if(input.gateId!==wait.gateId)throw new AgentRuntimeError('RESUME_CONFLICT','selective-refresh')
      if(input.decision!=='approve')throw new AgentRuntimeError('HUMAN_DECISION_NOT_ALLOWED','selective-refresh')
      if(input.selectedOutputs?.length&&canonicalFlowJson(input.selectedOutputs)!==canonicalFlowJson(wait.proposalRefs))
        throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED','selective-refresh')
    }
    const pending=this.latest(input)
    if(pending?.snapshot.revisionOf&&!['completed','cancelled'].includes(pending.state))throw new AgentRuntimeError('FLOW_STAGE_REVISION_BUSY','stage-revision')
    // A saved note is inert and can coexist with an active task. It never changes
    // the model's fixed goal/inputs or supplies consent to an interrupt.
    if (input.action === 'note') {
      const record = this.currentRecord(input)
      if (
        !record ||
        record.snapshot.taskId !== input.taskId ||
        record.waitRevision !== input.waitRevision
      )
        throw new AgentRuntimeError('RESUME_CONFLICT', 'discussion')
      if (record.snapshot.config.interactionMode !== 'collaborative')
        throw new AgentRuntimeError('HUMAN_WAIT_DENIED', 'discussion')
      if (!input.text.trim()) throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'discussion')
      new FlowCollaborationStore(this.db).append(agentThread(record.snapshot), input, {
        actor: origin ?? { kind: 'user', roleId: record.snapshot.config.humanRole ?? 'owner' }
      })
      return this.collaboration(input)!
    }
    const key = this.key(input)
    if (this.admission.has(key) || this.active.has(key))
      throw new AgentRuntimeError('AGENT_TASK_BUSY', 'collaboration')
    this.admission.add(key)
    try {
      const rows = this.db
        .prepare(
          'SELECT thread FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=? AND task_id=?'
        )
        .get(input.projectId, input.nodeId, input.taskId) as { thread: string } | undefined
      if (!rows) throw new AgentRuntimeError('AGENT_TASK_MISSING', 'collaboration')
      const store = new FlowCollaborationStore(this.db)
      const record = this.currentRecord(input)
      if (
        !record ||
        (record.snapshot.taskId !== input.taskId && record.snapshot.parentTaskId !== input.taskId)
      )
        throw new AgentRuntimeError('RESUME_CONFLICT', 'collaboration')
      if (store.check(rows.thread, input)) return this.collaboration(input)!
      if (record.snapshot.taskId !== input.taskId || record.waitRevision !== input.waitRevision)
        throw new AgentRuntimeError('RESUME_CONFLICT', 'collaboration')
      if (record.snapshot.config.interactionMode !== 'collaborative')
        throw new AgentRuntimeError('HUMAN_WAIT_DENIED', 'collaboration')
      if (
        !(record.state === 'waiting' && record.waitKind === 'human') &&
        !(
          input.action === 'revise' &&
          record.state === 'blocked' &&
          record.code === 'HUMAN_REJECTED'
        )
      )
        throw new AgentRuntimeError('AGENT_NOT_WAITING', 'collaboration')
      const { file, shape } = this.saved(input)
      if (
        input.action !== 'revise' &&
        projectSemanticRevision(file) !== record.snapshot.semanticRevision
      )
        throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'collaboration')
      const actor = origin ?? { kind: 'user' as const, roleId: record.snapshot.config.humanRole ?? 'owner' }
      if (input.action === 'revise') {
        if (record.snapshot.effectiveInputPlan)
          throw new AgentRuntimeError('FLOW_SCOPED_REWORK_PLAN_REQUIRED', 'revision')
        if (
          !input.text.trim() ||
          shape.props.text !== input.text ||
          !record.snapshot.scopeRevision ||
          collaborationScopeRevision(file, input.nodeId) !== record.snapshot.scopeRevision
        )
          throw new AgentRuntimeError('COLLABORATION_SCOPE_CONFLICT', 'revision')
        if (this.receipts(record).some((receipt) => ['pending', 'unknown'].includes(receipt.state)))
          throw new AgentRuntimeError('AGENT_NOT_WAITING', 'revision')
        const child = this.bind({
          ...input,
          action: 'start',
          requestId: input.eventId,
          traceId: randomUUID(),
          spanId: randomUUID()
        })
        child.parentTaskId = record.snapshot.taskId
        child.coordinatorTaskId = record.snapshot.coordinatorTaskId
        // Revision is a new attempt, not authority to enlarge the stage's decision policy.
        if (record.snapshot.humanGatePolicy) child.humanGatePolicy = record.snapshot.humanGatePolicy
        child.rework = record.snapshot.rework
        if (record.snapshot.rework) {
          if (input.selectedInputs?.length)
            throw new AgentRuntimeError('AGENT_INPUT_NOT_FIXED', 'rework-revision')
          child.directInputs = record.snapshot.directInputs
          child.targets = record.snapshot.targets
        }
        const submitted = store
          .read(rows.thread)
          .filter((event) => event.action === 'submit')
          .at(-1)
        child.humanFeedback = submitted?.text
        const choices = input.selectedInputs ?? []
        const originals = [
          ...child.directInputs,
          ...child.targets.flatMap((target) => target.inputs.flatMap((port) => port.assets))
        ]
        for (const choice of choices) {
          this.assets.resolveInputs(input.projectId, [choice])
          if (
            !originals.some(
              (ref) =>
                ref.sourceNodeId === choice.sourceNodeId && ref.sourcePortId === choice.sourcePortId
            )
          )
            throw new AgentRuntimeError('AGENT_INPUT_NOT_FIXED', 'revision')
        }
        if (
          new Set(choices.map((ref) => JSON.stringify([ref.sourceNodeId, ref.sourcePortId])))
            .size !== choices.length
        )
          throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'revision')
        const select = (
          ref: AgentTaskRecord['outputRefs'][number]
        ): AgentTaskRecord['outputRefs'][number] =>
          choices.find(
            (choice) =>
              choice.sourceNodeId === ref.sourceNodeId && choice.sourcePortId === ref.sourcePortId
          ) ?? ref
        child.directInputs = child.directInputs.map(select)
        child.targets = child.targets.map((target) => ({
          ...target,
          inputs: target.inputs.map((port) => ({ ...port, assets: port.assets.map(select) }))
        }))
        const directEdges = file.edges.filter((edge) => edge.to.nodeId === input.nodeId)
        child.directInputs.forEach((ref, index) => {
          const value = this.assets.resolveInputs(input.projectId, [ref])[0].value
          if (
            (directEdges[index].to.portId === 'in-json' && value.kind !== 'json') ||
            (directEdges[index].to.portId === 'in-text' &&
              !['text', 'markdown'].includes(value.kind))
          )
            throw new AgentRuntimeError('AGENT_INPUT_TYPE_INVALID', 'revision')
        })
        this.db.transaction(() => {
          this.store.setState(rows.thread, 'cancelled', 'AGENT_SUPERSEDED')
          this.store.create(child, record.skills)
          store.append(rows.thread, input, { actor, childTaskId: child.taskId })
        })()
      } else if (input.action === 'submit') {
        if (record.humanGate) {
          this.submitAtHumanGate(rows.thread, input, actor)
          return this.collaboration(input)!
        }
        if (input.gateId || input.decision || typeof input.accepted !== 'boolean')
          throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'human')
        const candidates = this.collaboration(input)!.candidates
        this.assets.resolveInputs(input.projectId, input.selectedOutputs ?? [])
        if (
          new Set((input.selectedOutputs ?? []).map((ref) => canonicalFlowJson(ref))).size !==
          (input.selectedOutputs ?? []).length
        )
          throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'human-selection')
        if (
          input.selectedOutputs?.some(
            (ref) =>
              !candidates.some(
                (candidate) => canonicalFlowJson(candidate) === canonicalFlowJson(ref)
              )
          )
        )
          throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'human')
        store.append(rows.thread, input, { actor })
      } else {
        if (!input.text.trim()) throw new AgentRuntimeError('AGENT_INPUT_INVALID', 'discussion')
        let reply: string | undefined
        if (input.action === 'discuss' && this.requiresScopedDiscussion(record)) {
          reply = await this.discussScoped(record, store, rows.thread, input)
        } else if (input.action === 'discuss') {
          if (input.discussionSelection)
            throw new AgentRuntimeError('FLOW_DISCUSSION_SELECTION_STALE', 'discussion')
          const model = await this.model(record.snapshot, AbortSignal.timeout(30000))
          if (!model.discuss)
            throw new AgentRuntimeError('AGENT_DISCUSSION_UNAVAILABLE', 'discussion')
          // AF-04：讨论自动携带当前工作稿（最近一次已提交候选成果），模型针对实际稿件提意见。
          const candidates = this.collaboration(input)?.candidates ?? []
          let workingDraft: string | undefined
          if (candidates.length) {
            const versions = this.assets.resolveInputs(input.projectId, candidates)
            const last = versions[versions.length - 1]?.value
            if (last && (last.kind === 'text' || last.kind === 'markdown')) workingDraft = last.text
            else if (last && last.kind === 'json') workingDraft = JSON.stringify(last.data)
          }
          reply = await model.discuss(
            record.snapshot.goal,
            store.read(rows.thread).map(({ text, reply }) => ({ text, reply })),
            input.text,
            AbortSignal.timeout(30000),
            workingDraft
          )
          this.saved(input)
          if (
            this.latest(input)?.state !== 'waiting' ||
            projectSemanticRevision(this.saved(input).file) !== record.snapshot.semanticRevision
          )
            throw new AgentRuntimeError('RESUME_CONFLICT', 'discussion')
        }
        store.append(rows.thread, input, { actor, reply })
      }
      return this.collaboration(input)!
    } finally {
      this.admission.delete(key)
    }
  }

  private admitRun(
    key: string,
    requestId: string,
    phase: 'admission' | 'recovery'
  ): AbortController {
    if (this.admission.has(key) || this.active.has(key))
      throw new AgentRuntimeError('AGENT_TASK_BUSY', phase)
    const controller = new AbortController()
    this.admission.add(key)
    this.controllers.set(key, controller)
    this.activeRequests.set(controller, requestId)
    return controller
  }

  private releaseRun(key: string, controller: AbortController): void {
    if (this.controllers.get(key) !== controller) return
    this.controllers.delete(key)
    this.admission.delete(key)
  }

  private async recover(input: FlowAgentRun): Promise<FlowAgentReply> {
    const observed = (): AgentTaskRecord => {
      const record = this.currentRecord(input)
      if (
        !record ||
        record.snapshot.taskId !== input.expectedTaskId ||
        record.waitRevision !== input.expectedWaitRevision
      )
        throw new AgentRuntimeError('RESUME_CONFLICT', 'recovery')
      return record
    }
    let record = observed()
    const checkedCanvas = (): ReturnType<FlowAgentDesktopHost['saved']> => {
      const saved = this.saved(input)
      if (projectSemanticRevision(saved.file) !== record.snapshot.semanticRevision)
        throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'recovery')
      return saved
    }
    const key = this.key(input)
    const controller = this.admitRun(key, input.requestId, 'recovery')
    try {
      let saved = checkedCanvas()
      if (record.state === 'completed') {
        const reply = this.reply(record)
        reply.task.recovery = { reasons: [], canRestore: false }
        return reply
      }
      for (const receipt of this.receipts(record).filter((receipt) =>
        ['pending', 'unknown'].includes(receipt.state)
      )) {
        // No generic ledger or provider recovery for private MCP effects.
        if (this.privateMcp?.hasCommand(input.projectId, receipt.commandId)) continue
        let video: { id: string } | undefined
        try {
          video = this.db
            .prepare(
              "SELECT id FROM tasks WHERE project_id=? AND node_id=? AND kind='video' AND json_extract(input,'$.flowCommandId')=?"
            )
            .get(input.projectId, receipt.targetNodeId, receipt.commandId) as
            { id: string } | undefined
        } catch {
          continue // Missing local facts remain uncertain.
        }
        if (video) {
          const checked = await controlVideoTask(video.id, false, input.traceId).then(
            () => true,
            () => false
          )
          // A stop, task replacement or canvas edit can arrive even when the query rejects.
          // Never settle the ledger or restore a projection against the pre-await snapshot.
          const current = observed()
          if (
            current.state === 'cancelled' &&
            (controller.signal.aborted || record.state !== 'cancelled')
          )
            return this.reply(current)
          if (controller.signal.aborted || this.controllers.get(key) !== controller)
            throw new AgentRuntimeError('AGENT_CANCELLED', 'recovery')
          if (
            current.state !== record.state ||
            current.waitKind !== record.waitKind ||
            current.code !== record.code ||
            current.snapshot.semanticRevision !== record.snapshot.semanticRevision
          )
            throw new AgentRuntimeError('RESUME_CONFLICT', 'recovery')
          record = current
          saved = checkedCanvas()
          if (!checked) continue
        }
        try {
          this.desktop.ledger.commit({ projectId: input.projectId, commandId: receipt.commandId })
        } catch {
          /* Missing saved facts remain uncertain. */
        }
      }
      const unresolved = this.receipts(record).filter((receipt) =>
        ['pending', 'unknown'].includes(receipt.state)
      )
      const uncertain = unresolved.length > 0
      const restorable =
        !uncertain &&
        record.state === 'blocked' &&
        ['AGENT_SESSION_LOST', 'FLOW_ASSET_PROJECTION_MISSING'].includes(record.code ?? '')
          ? this.restorableCommittedReceipt(record, this.receipts(record), saved.shape.meta)
          : null
      if (input.action === 'restore') {
        if (!restorable)
          throw new AgentRuntimeError(
            uncertain ? 'FLOW_COMMAND_OUTCOME_UNKNOWN' : 'FLOW_TASK_CHECKPOINT_UNCONFIRMED',
            'recovery'
          )
        this.store.setState(
          agentThread(record.snapshot),
          'completed',
          undefined,
          restorable.outputRefs
        )
        record = this.store.read(agentThread(record.snapshot))
        const telemetry = createAgentTelemetry(record.snapshot, {
          traceId: input.traceId,
          spanId: input.spanId
        })
        telemetry('resumed', 'session-recovery', 'FLOW_ASSET_PROJECTION_MISSING')
        telemetry('completed', 'session-recovery')
      } else if (restorable && record.code === 'AGENT_SESSION_LOST') {
        this.store.setState(
          agentThread(record.snapshot),
          'blocked',
          'FLOW_ASSET_PROJECTION_MISSING',
          record.outputRefs
        )
        record = this.store.read(agentThread(record.snapshot))
      }
      if (
        record.state === 'waiting' &&
        record.waitKind === 'reconcile' &&
        unresolved.length &&
        unresolved.every(
          (receipt) =>
            !!this.db
              .prepare(
                "SELECT 1 FROM tasks WHERE project_id=? AND node_id=? AND kind='video' AND json_extract(input,'$.flowCommandId')=? AND status NOT IN ('submitted','running')"
              )
              .get(input.projectId, receipt.targetNodeId, receipt.commandId)
        )
      ) {
        this.store.setState(
          agentThread(record.snapshot),
          'waiting',
          'FLOW_VIDEO_RECONCILE_READY',
          record.outputRefs
        )
        record.code = 'FLOW_VIDEO_RECONCILE_READY'
      }
      if (record.state === 'waiting' && record.waitKind === 'reconcile' && !uncertain) {
        this.store.setState(
          agentThread(record.snapshot),
          'waiting',
          'FLOW_COMMAND_FACTS_VERIFIED',
          record.outputRefs
        )
        record.code = 'FLOW_COMMAND_FACTS_VERIFIED'
      }
      const reply = this.reply(record)
      reply.task.recovery = {
        reasons: uncertain
          ? ['FLOW_COMMAND_OUTCOME_UNKNOWN']
          : restorable && record.state !== 'completed'
            ? ['FLOW_ASSET_PROJECTION_MISSING']
            : record.state === 'completed'
              ? []
              : ['FLOW_TASK_CHECKPOINT_UNCONFIRMED'],
        canRestore: !!restorable && record.state !== 'completed'
      }
      return reply
    } finally {
      this.releaseRun(key, controller)
    }
  }

  previewAdoption(input:import('../../shared/agent-flow/coordination').AdoptionQuery):import('../../shared/agent-flow/coordination').AdoptionPreview {
    if(!this.coordinator?.previewAdoption || agentRoleOf(this.saved(input).shape.props.config)!=='coordinator')
      throw new AgentRuntimeError('FLOW_ADOPTION_RECHECK_REQUIRED','adoption')
    return this.coordinator.previewAdoption(input)
  }
  continuationReceipt(input:FlowAgentRun):FlowAgentReply|null {
    if(agentRoleOf(this.saved(input).shape.props.config)!=='coordinator')return null
    return this.coordinator?.continuationReceipt?.(input)??null
  }
  async run(raw: unknown, assigned?: AgentTaskSnapshot): Promise<FlowAgentReply> {
    const input = FlowAgentRunSchema.parse(raw)
    if (this.coordinator && agentRoleOf(this.saved(input).shape.props.config) === 'coordinator')
      return this.coordinator.run(raw)
    if (input.dispatchResume) throw new AgentRuntimeError('FLOW_DISPATCH_REQUIRES_RECHECK', 'dispatch-control')
    if (input.action === 'reconcile' || input.action === 'restore') {
      if(this.controllingRun(input)?.stageRefresh)
        throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
      return this.recover(input)
    }
    const owner = new CoordinationStore(this.db).owner(input.projectId, input.nodeId)
    const prior = this.latest(input)
    if(this.controllingRun(input)?.stageRefresh){
      if(assigned)this.assertSelectiveRefreshEffect(assigned)
      else if(prior?.state==='completed'&&input.action==='start'&&prior.snapshot.taskId===input.requestId)
        this.assertSelectiveRefreshEffect(prior.snapshot)
      else throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
    }
    if(prior?.snapshot.revisionOf && !['completed','cancelled'].includes(prior.state)) throw new AgentRuntimeError('FLOW_STAGE_REVISION_BUSY','stage-revision')
    if (
      owner &&
      !assigned &&
      !(
        prior?.snapshot.coordinatorTaskId === owner &&
        (input.action === 'continue' ||
          input.requestId === prior.snapshot.taskId ||
          (prior.state === 'ready' &&
            !!prior.snapshot.parentTaskId &&
            input.expectedTaskId === prior.snapshot.taskId))
      )
    )
      throw new AgentRuntimeError('FLOW_CONTROL_OCCUPIED', 'admission')
    const key = this.key(input)
    const controller = this.admitRun(key, input.requestId, 'admission')
    let runtime: AgentRuntime | undefined
    let admittingTaskId: string | undefined
    try {
      this.saved(input)
      const old = this.latest(input)
      if (
        input.expectedTaskId &&
        (old?.snapshot.taskId !== input.expectedTaskId ||
          (input.expectedWaitRevision !== undefined &&
            old.waitRevision !== input.expectedWaitRevision))
      )
        throw new AgentRuntimeError('RESUME_CONFLICT', 'resume')
      if (
        input.action === 'start' &&
        old &&
        old.snapshot.taskId === input.requestId &&
        !(
          old.state === 'ready' &&
          (old.snapshot.parentTaskId ||
            (old.snapshot.coordinatorTaskId &&
              assigned?.coordinatorTaskId === old.snapshot.coordinatorTaskId)) &&
          input.expectedTaskId === old.snapshot.taskId
        )
      )
        return this.reply(old)
      if (
        input.action === 'continue' &&
        old?.state === 'completed' &&
        input.eventId &&
        (this.db.prepare('SELECT 1 FROM flow_agent_responses WHERE thread=? AND event_id=?')
          .get(agentThread(old.snapshot), input.eventId) ||
          (() => {
            const decision = this.gateSubmission(old)?.humanDecision
            return decision && this.recordedGateResume(old, decision)
          })())
      )
        return this.reply(old)
      if (
        input.action === 'start' &&
        old &&
        !['completed', 'cancelled', 'failed'].includes(old.state) &&
        !(
          old.state === 'ready' &&
          (old.snapshot.parentTaskId ||
            (old.snapshot.coordinatorTaskId &&
              assigned?.coordinatorTaskId === old.snapshot.coordinatorTaskId)) &&
          input.expectedTaskId === old.snapshot.taskId
        )
      )
        throw new AgentRuntimeError('AGENT_TASK_OCCUPIED', 'admission')
      if (input.action === 'continue' && (!old || old.state !== 'waiting' || !input.eventId))
        throw new AgentRuntimeError('AGENT_NOT_WAITING', 'resume')
      const prepared =
        input.action === 'start' &&
        old?.state === 'ready' &&
        (!!old.snapshot.parentTaskId ||
          (!!old.snapshot.coordinatorTaskId &&
            assigned?.coordinatorTaskId === old.snapshot.coordinatorTaskId)) &&
        input.expectedTaskId === old.snapshot.taskId
      const snapshot =
        input.action === 'continue' || prepared ? old!.snapshot : (assigned ?? this.bind(input))
      // A changed saved workflow invalidates the entire old wait, even when it
      // has not received a decision. Check before model admission or gate handling.
      if (input.action === 'continue' &&
          projectSemanticRevision(this.saved(input).file) !== snapshot.semanticRevision)
        throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'resume')
      let piSkillModelInstructions: string | undefined
      if (snapshot.professionalContractHash && (input.action === 'start' || snapshot.piSkillTaskPin)) {
        const parent = snapshot.coordinatorTaskId
          ? new CoordinationStore(this.db).byTask(input.projectId, snapshot.coordinatorTaskId)
          : null
        const stage = parent?.config.graph?.nodes.find((node) => node.nodeId === input.nodeId)
        if (!stage?.professional || professionalContractHash(stage.professional) !== snapshot.professionalContractHash ||
            Boolean(stage.piSkillMethod) !== Boolean(snapshot.piSkillTaskPin))
          throw new AgentRuntimeError('PROFESSIONAL_SKILL_MISMATCH', 'admission')
        piSkillModelInstructions = this.assertPiSkillSnapshot(snapshot, true)
        const base = resolveProfessionalMethod(this.skills, stage.professional, snapshot.config.tools).methodInstructions
        mergeProfessionalMethodInstructions(base, piSkillModelInstructions)
        if (base?.trim() !== snapshot.executionEnvelope?.methodInstructions)
          throw new AgentRuntimeError('PROFESSIONAL_SKILL_MISMATCH', 'admission')
      } else if (snapshot.piSkillTaskPin) {
        throw new AgentRuntimeError('FLOW_PI_SKILL_SCOPE_CHANGED', 'admission')
      }
      const telemetry = createAgentTelemetry(snapshot, {
        traceId: input.traceId,
        spanId: input.spanId
      })
      if (input.action === 'start' && !prepared)
        this.store.create(snapshot, this.skills.bind(snapshot.config.skills, snapshot.config.tools))
      admittingTaskId = snapshot.taskId
      const human = old?.humanGate
        ? this.gateSubmission(old)
        : old
          ? new FlowCollaborationStore(this.db).read(agentThread(old.snapshot))
              .findLast((event) => event.action === 'submit' && event.waitRevision === old.waitRevision)
          : undefined
      const gate = old?.state === 'waiting' && old.waitKind === 'human' ? old.humanGate : undefined
      const explicitDecision = human?.humanDecision
      const gateDecision: HumanGateDecision | undefined = explicitDecision
      if (input.action === 'continue' && old?.waitKind === 'human') {
        if (gate) {
          this.gateParent(old)
          if (!gateDecision) throw new AgentRuntimeError('HUMAN_DECISION_REQUIRED', 'admission')
        } else if (!human && !input.humanConfirmed) {
          throw new AgentRuntimeError('HUMAN_DECISION_REQUIRED', 'admission')
        }
      }
      if (gateDecision?.outputRefs.length) this.assets.resolveInputs(input.projectId, gateDecision.outputRefs)
      const acceptedHuman = gateDecision
        ? gateDecision.action === 'approve' || gateDecision.action === 'edit'
        : human !== undefined ? human.accepted !== false : input.humanConfirmed !== undefined
      const decided = input.action === 'continue' && explicitDecision && explicitDecision.action !== 'respond'
      const refreshRequired=this.activeSelectiveRefresh(snapshot)
      this.assertSelectiveRefreshEffect(snapshot,undefined,refreshRequired)
      const model: AgentModelPort = decided
        ? {
            decide: async () => {
              throw new AgentRuntimeError('HUMAN_DECISION_INVALID', 'finalization')
            }
          }
        : await this.model(
            { ...snapshot, traceId: input.traceId, spanId: input.spanId },
            controller.signal,
            this.piSkillDispatchCheck(snapshot, controller.signal)
          )
      if (controller.signal.aborted) throw new AgentRuntimeError('AGENT_CANCELLED', 'admission')
      const legacyToolPort = createLedgerToolPort(this.desktop.ledger, this.desktop.deliver)
      const nativeToolPort = this.privateMcp?.port(snapshot, legacyToolPort) ?? legacyToolPort
      runtime = createAgentRuntime({
        snapshot,
        store: this.store,
        skills: this.skills,
        ...(piSkillModelInstructions ? { piSkillModelInstructions } : {}),
        model,
        ...(snapshot.effectiveInputPlan ? {
          scopedInput: {
            protocol: 'scoped-v2',
            inputPlan: restoreHostedEffectiveInputPlan(snapshot.effectiveInputPlan, {
              projectId: snapshot.projectId,
              runId: snapshot.coordinatorTaskId ?? snapshot.taskId,
              taskId: snapshot.taskId,
              definitionRevision: snapshot.semanticRevision
            }, (ref) => this.assets.resolveInputs(snapshot.projectId, [ref])[0]!.value),
            requestBudgetBytes: snapshot.scopedRequestBudgetBytes!,
            ...(snapshot.rework && snapshot.effectiveInputPlan.targetNodeIds.length === 1
              ? { includeReworkFeedback: true as const } : {})
          },
          resolveScopedOutput: (ref) => this.assets.resolveInputs(snapshot.projectId, [ref])[0]!.value
        } : {}),
        tools: {
          ...nativeToolPort,
          execute: (command,signal) => {
            this.assertSelectiveRefreshEffect(snapshot,command,refreshRequired)
            return nativeToolPort.execute(command,signal)
          },
          search: (query,signal) => {
            if(refreshRequired||this.activeSelectiveRefresh(snapshot))
              throw new AgentRuntimeError('AGENT_TOOL_DENIED','selective-refresh')
            return createSearchPort(this.assets, async (id) => (await getProvider(id))?.apiKey ?? '')(query,signal)
          }
        },
        telemetry,
        diagnostics: { traceId: input.traceId, spanId: input.spanId },
        assertRevision: (fixed) => {
          const { file } = this.saved({ projectId: fixed.projectId, nodeId: fixed.agentNodeId })
          if (projectSemanticRevision(file) !== fixed.semanticRevision)
            throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'revision')
          this.assertPiSkillSnapshot(fixed, false)
          this.assertSelectiveRefreshEffect(fixed,undefined,refreshRequired)
        }
      })
      this.active.set(key, runtime)
      if (input.action === 'continue' && old!.waitKind === 'reconcile') {
        const commands = this.db
          .prepare(
            "SELECT command_id FROM flow_commands WHERE project_id=? AND task_id=? AND state IN ('pending','unknown')"
          )
          .all(input.projectId, snapshot.taskId) as Array<{ command_id: string }>
        for (const command of commands) {
          try {
            this.desktop.ledger.commit({
              projectId: input.projectId,
              commandId: command.command_id
            })
          } catch {
            /* Still uncertain. */
          }
        }
      }
      const record =
        input.action === 'start'
          ? await runtime.start()
          : await runtime.resume({
              taskId: snapshot.taskId,
              semanticRevision: snapshot.semanticRevision,
              waitRevision: old!.waitRevision,
              // A gate is consumed once. A second click or host restart can replay its
              // same response even when the outer GUI continue request has a new event ID.
              eventId: explicitDecision
                ? this.recordedGateResume(old!, explicitDecision) ?? 'gate-resume:' + explicitDecision.gateId.slice(7)
                : input.eventId ?? randomUUID(),
              kind: old!.waitKind,
              ...(old!.waitKind === 'human'
                ? {
                    accepted: acceptedHuman,
                    feedback: human?.text,
                    selectedOutputs: gateDecision?.outputRefs ?? human?.selectedOutputs,
                    ...(gateDecision ? { humanDecision: gateDecision } : {})
                  }
                : {})
            })
      return this.reply(record)
    } catch (error) {
      const record = this.latest(input)
      if (record?.state === 'cancelled') return this.reply(record)
      if (record && record.state === 'ready' && record.snapshot.taskId === admittingTaskId) {
        const code = error instanceof AgentRuntimeError ? error.code : 'AGENT_ADMISSION_FAILED'
        this.store.setState(
          agentThread(record.snapshot),
          controller.signal.aborted ? 'cancelled' : 'blocked',
          code
        )
        createAgentTelemetry(record.snapshot)(
          controller.signal.aborted ? 'cancelled' : 'blocked',
          'admission',
          code
        )
      }
      throw error
    } finally {
      if (runtime) this.active.delete(key)
      this.releaseRun(key, controller)
    }
  }
}
