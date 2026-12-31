import { planSelectiveRefresh, approvedRefreshWave, type RefreshScopePlan } from '../../shared/agent-flow/selective-refresh-scope'
import { assertRefreshAdmission, fingerprintRefreshAdmission, verifyRefreshPreviewTicket, type RefreshAdmissionFacts, type RefreshPreviewTicket } from './selective-refresh-admission'
import { RefreshInputSchema, RefreshOperationSchema, RefreshResumeHumanSchema, type RefreshInput, type RefreshOperation, type RefreshAuthority, type RefreshAuthorityAction, type SelectiveRefreshResult, type RefreshQuote } from './selective-refresh-host-contract'
import { authorizeSelectiveRefresh } from './selective-refresh-authority'
import { withSelectiveReviewLease } from './selective-review-lease'
import { hasProjectedRefreshOrigin } from './selective-refresh-origin'
import { captureHistoricalRefreshInputs } from './selective-refresh-history'
import { verifiedRefreshOutput } from './selective-refresh-proof'
import { supportedRefreshAgent, verifiedRefreshAgentOutput, isRefreshCollaborative, verifiedRefreshAgentWait, textRefreshReview, exactSelectiveRework, selectiveReviewRequest } from './selective-refresh-agent'
import { supportedRefreshHuman, verifiedRefreshHumanWait, verifiedRefreshHumanOutput } from './selective-refresh-human'
import { isStageWorkspaceEnabled, type StageWorkspacePrincipal } from './stage-workspace-host'
import { NodeExecuteCommandSchema, type FlowCommandReceipt } from '../../shared/agent-flow/commands'
import { compositeDefaultInputValue } from '../../shared/composite/public-values'
import { findCompositeCommandWait } from './composite-target'
import { hasBoundHumanSubmission } from '../../shared/agent-flow/human-task-submission'
import { prepareHumanTaskManifest, verifyHumanTaskWait } from './human-task-input'
import {
  humanTaskAttempt,
  matchesAppliedHumanSubmission,
  recoverHumanTaskAttempt
} from './human-task-recovery'
import type Database from 'better-sqlite3'
import { graphCanvasVersion } from './graph-canvas-version'
import { MethodSelectionSchema,MethodStartSchema,selectReusableMethod,type MethodSelection,type ReusableMethodBinding } from './method-reuse'
import { readStageRevisionProject,withPinnedMethodProject } from '../store/projects.repo'
type TrustedMethodStart = { selector:MethodSelection; binding?:ReusableMethodBinding }
function methodStartDigestInput(input:FlowAgentRun,method?:TrustedMethodStart):FlowAgentRun {
  // Only this main-owned entry can attach the exact definition pin to start identity.
  return method ? Object.assign({},input,{methodSelection:method.selector}) : input
}
import { freezePublicationInputs } from '../../shared/agent-flow/publication-route'
import { createHash } from 'node:crypto'
import { Annotation, StateGraph, START, END } from '@langchain/langgraph'
import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons'
import type { ProjectFile, CanvasNode, PortDecl } from '../../shared/types'
import {
  AgentNodeConfigSchema,
  ReviewNodeConfigSchema,
  StateMachineNodeConfigSchema,
  type AgentFlowAssetRef
} from '../../shared/agent-flow/node-contracts'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import type { AgentTaskSnapshot } from '../../shared/agent-flow/runtime-contracts'
import {
  FlowAgentRunSchema,
  type FlowAgentRun,
  type FlowAgentStop,
  type FlowDispatchControl,
  type FlowAgentReply,
  type FlowAgentView
} from '../../shared/agent-flow/desktop-tasks'
import {
  CoordinationDecisionSchema,
  type CoordinationDecision,
  type AgentPublication,
  type FlowStageReworkImpact,
  type ModelIdentity,
  AdoptionQuerySchema,
  type AdoptionQuery,
  type AdoptionPreview
} from '../../shared/agent-flow/coordination'
import {
  evaluateStageEntry,
  StageDeliveryRecordSchema,
  type ContextManifest,
  type StageDeliveryFact,
  type StageEntryFacts
} from '../../shared/agent-flow/stage-contracts'
import {
  compileFixedOrderRouting,
  graphReworkNodes,
  nextReadyNodes,
  isFlowComplete,
  loopNeedsAnotherIteration,
  loopExitConditionSatisfied,
  flowRouteState
} from '../../shared/agent-flow/flow-graph-router'
import { FlowAssetError, type FlowAssetValue } from '../../shared/agent-flow/assets'
import { readCompositeInstanceManifest } from '../../shared/composite/outputs'
import {
  flowNodeCapabilityRef,
  deriveFlowReviewBindings,
  isDispatchableFlowNodeKind,
  loopBodyInfo,
  resolveFlowNodeDimensions,
  type LoopBodyInfo,
  type FlowNode,
  type FlowGraph
} from '../../shared/agent-flow/flow-graph'
import {
  assembleContextManifest,
  buildContextManifest,
  contextManifestBlocking,
  uniqueContextContributions
} from '../../shared/agent-flow/context-manifest'
import {
  composeExecutionEnvelope,
  type ExecutionEnvelope
} from '../../shared/agent-flow/execution-envelope'
import { contextMaterialBudget } from '../../shared/agent-flow/material-budget'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import type { AgentModelPort } from './runtime'
import type { FlowAgentDesktopHost } from './desktop-host'
import { captureProjectCreativeContext } from '../store/project-creative-service'
import { flowBusinessGraph, scopedGraphIssues } from '../../shared/agent-flow/scoped-graph-contract'
import { compileHostedGraphStage, scopedCompositePublicInputs } from './host-scoped-flow-stage'
import { ProfessionalStageGuard } from './professional-stage'
import { assertScopedReviewBindings } from './scoped-review'
import { assertScopedExitReceipt, scopedExitRefs } from './scoped-exit-delivery'
import { assertScopedReviewRecord, scopedReworkFeedback } from './scoped-review-evidence'
import {
  hostedCommandInputs,
  routedInputEdgeIdsByReceiver,
  type HostedEffectiveInputPlanReceipt
} from './host-effective-input-plan'
import { CoordinationStore, type CoordinationRun } from './coordination-store'
import { admitAssignments, assignmentWaves, readyAssignmentIds } from './parallel-admission'
import { coordinationWaitReason, isDispatchOnlyWait } from './coordination-wait'
import { sampleCoordinationClock, startCoordinationClock } from './coordination-clock'
import {
  classifyCoordinationStart,
  coordinationResumeDigest,
  coordinationStartDigest,
  fitsStepBudget,
  planHumanDispatch,
  reworkBudgetBlock
} from './coordination-policy'
import { cancelCoordinatorCompositeWaits, cancelWaitingCompositeRun } from '../store/composite-run.repo'
import { newSpanId } from '../../shared/observability'
import { FlowAssetStore } from './asset-store'
import { agentReplyOutputProjection } from '../../shared/agent-flow/agent-outputs'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { projectSemanticRevision } from './command-intent'
import { stopAgentVideos } from './video-tasks'
import { FlowReviewStore, reviewBinding, reviewDigest } from './review-store'
import { readStoredNodeRunStatus } from '../../shared/engine/run-status'
import {
  CoordinatorReviews,
  bindCoordinatorReviews,
  coordinationScopePayload,
  assertCoordinatorReviewOutput
} from './coordinator-reviews'

type Identity = { projectId: string; nodeId: string }
type MaterialEdgePlan = { edge: FlowGraph['edges'][number]; manifest: ContextManifest }
type CapabilityMaterialPlan = {
  materialPortId: string
  materialRefs: Map<FlowGraph['edges'][number], AgentFlowAssetRef>
  retainedPlans: MaterialEdgePlan[]
  preserved: ContextManifest['entries']
  retainedBytes: number
}
const hash = (value: unknown): string =>
  createHash('sha256').update(canonicalFlowJson(value)).digest('hex')
function scopeRevision(
  file: ProjectFile,
  ids: string[],
  reviews: CoordinationRun['reviews'] = []
): string {
  return hash(coordinationScopePayload(file, ids, reviews))
}
function shape(
  file: ProjectFile,
  id: string
): { props: { nodeType: string; config: string; text: string }; meta?: Record<string, unknown> } {
  const item = (file.tldrawSnapshot as { store: Record<string, ReturnType<typeof shape>> }).store[
    id
  ]
  if (!item) throw new AgentRuntimeError('FLOW_NODE_MISSING', 'scope')
  return item
}
const taskKey = (run: Pick<CoordinationRun, 'projectId' | 'taskId'>): string =>
  JSON.stringify([run.projectId, run.taskId])
const terminal = (run: CoordinationRun): boolean =>
  ['completed', 'cancelled', 'failed'].includes(run.state)

/** One coordinator owns the saved scope. Specialists keep their own tasks and checkpoints. */
export class FlowCoordinatorHost {
  readonly store: CoordinationStore
  private readonly assets: FlowAssetStore
  private readonly active = new Map<string, AbortController>()
  private readonly activeRequests = new WeakMap<AbortController, string>()
  private readonly refreshPreviews = new Map<string,{input:RefreshInput;actorDigest:string;intentDigest:string;
    ticket:RefreshPreviewTicket;plan:RefreshScopePlan;quote:RefreshQuote}>()
  private readonly refreshPending = new Set<string>()
  /** Ephemeral main-only effect guard; a crash never restores model/tool send permission. */
  private readonly refreshAgentEffects = new Map<string,{nodeId:string;taskId:string;check:()=>ProjectFile}>()

  private readonly terminalEvents = new Set<string>()
  private readonly reviews: CoordinatorReviews
  private readonly professional: ProfessionalStageGuard
  private readonly reports: FlowReviewStore
  constructor(
    private readonly db: Database.Database,
    private readonly open: (id: string) => ProjectFile | null,
    private readonly isActive: (id: string) => boolean,
    private readonly specialists: FlowAgentDesktopHost,
    private readonly model: (
      identity: ModelIdentity,
      signal: AbortSignal
    ) => Promise<AgentModelPort>,
    private readonly publish: (input: AgentPublication, signal: AbortSignal) => Promise<void>,
    private readonly cancelReview?: (projectId: string, nodeId: string, requestId: string) => void,
    /**
     * O1：把协调器已核对的可信事实投影到画布状态机节点（来源 agent，仅内部通道）。
     * best-effort：run.phase 是权威，投影失败/修订竞态不阻断 flow。缺省则不投影（存量兼容）。
     */
    private readonly projectStateEvent?: (
      projectId: string,
      stateNodeId: string,
      event: string,
      expectedRevision: number,
      eventId: string,
      phaseProjection?: import('../../shared/agent-flow/desktop-tasks').FlowPhaseProjection
    ) => Promise<void>
  ) {
    this.store = new CoordinationStore(db)
    this.reports = new FlowReviewStore(db)
    this.assets = new FlowAssetStore(db, open)
    this.professional = new ProfessionalStageGuard(db, open, this.assets)
    this.reviews = new CoordinatorReviews(
      db, open, specialists, publish, (run) => this.check(run),
      (run, eventId, event) => this.emitTrustedEvent(run, eventId, event, run.revision),
      (run, child) => this.professional.checkRework(run, child)
    )
  }
  /**
   * O1：可信事件 choke point。先推进协调器权威 run.phase（store.event：修订 CAS + 迁移合法性，
   * 事件来源限定为账本回执/资产登记/审核结论），再把同一可信事实投影到画布状态机节点，使可见
   * 节点随节点完成自动推进。投影 best-effort：失败/竞态仅诊断记录，不阻断 flow（run.phase 权威）。
   * 与 store.event 同签名，便于在全部事件发射点统一替换。
   */
  private emitTrustedEvent(
    run: CoordinationRun,
    eventId: string,
    event: string,
    expectedRevision: number,
    actorSource?: import('../../shared/agent-flow/run-overview').FlowEventActorSource,
    resumeRevision?: number,
    resumeDigest?: string
  ): void {
    const child = event.startsWith('agent.')
      ? run.children.find((entry) => eventId.startsWith(`${entry.taskId}:`))
      : undefined
    this.store.event(run, eventId, event, expectedRevision, actorSource ?? (
      child ? `agent:${child.nodeId}` : 'system'
    ), resumeRevision, resumeDigest)
    if (!this.projectStateEvent) return
    let canvasRevision = 1
    try {
      const file = this.open(run.projectId)
      const shape = (
        file?.tldrawSnapshot as { store?: Record<string, { meta?: Record<string, unknown> }> }
      )?.store?.[run.stateNodeId]
      const instance = JSON.parse(String(shape?.meta?.stateMachine ?? '')) as { revision?: number }
      if (typeof instance?.revision === 'number') canvasRevision = instance.revision
    } catch {
      /* 无实例：初始修订 1（与执行器初始化一致）。 */
    }
    void this.projectStateEvent(
      run.projectId,
      run.stateNodeId,
      event,
      canvasRevision,
      eventId,
      run.config.executionMode === 'graph' && run.stateConfig.initialState === 'idle' &&
        run.stateConfig.states.includes('reviewing') && run.stateConfig.states.includes('waiting-human')
        ? { taskId: run.taskId, phase: run.phase, revision: run.revision }
        : undefined
    ).catch(() => {
      emitGatewayEvent(
        'agent.coordination.state_projection_skipped',
        '状态机可信投影未应用（run.phase 仍为权威）',
        {
          traceId: run.traceId,
          spanId: run.spanId,
          projectId: run.projectId,
          nodeId: run.stateNodeId,
          taskId: run.taskId
        },
        { status: 'failed', phase: 'state-projection', attributes: { event } }
      )
    })
  }
  private emitCoordinationTerminal(
    run: CoordinationRun,
    outcome: 'completed' | 'cancelled' | 'failed',
    context: { projectId: string; nodeId: string; taskId: string; traceId: string; spanId: string },
    attributes: { phase?: string; code?: string; resumesTraceId?: string } = {},
    retain = true
  ): void {
    if (this.terminalEvents.has(taskKey(run))) return
    if (retain) this.terminalEvents.add(taskKey(run))
    emitGatewayEvent(
      `agent.coordination.${outcome}`,
      outcome === 'cancelled'
        ? '主 Agent 协调已取消'
        : outcome === 'failed'
          ? '主 Agent 协调未确认'
          : '主 Agent 协调结束',
      context,
      {
        status: outcome === 'completed' ? 'success' : outcome === 'cancelled' ? 'cancelled' : 'failed',
        attributes
      }
    )
  }
  private file(input: Identity): ProjectFile {
    const file = this.open(input.projectId)
    if (!this.isActive(input.projectId) || !file)
      throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE', 'coordination')
    return file
  }
  private check(run: CoordinationRun): ProjectFile {
    const file = this.file(run)
    if (scopeRevision(file, run.scopeIds, run.reviews) !== run.scopeRevision)
      throw new AgentRuntimeError('FLOW_REVISION_CONFLICT', 'coordination')
    return file
  }
  private refreshKey(input: RefreshOperation): string {
    return canonicalFlowJson([input.projectId, input.runId, input.operationId])
  }
  private refreshRun(input: RefreshOperation, authority: RefreshAuthority): CoordinationRun {
    const run = this.store.byTask(input.projectId, input.runId)
    if (
      !run ||
      run.nodeId !== input.coordinatorId ||
      this.store.latest(input.projectId, input.coordinatorId)?.taskId !== input.runId
    )
      throw new AgentRuntimeError('FLOW_REFRESH_PREVIEW_CHANGED', 'selective-refresh')
    if (
      this.db
        .prepare('SELECT value FROM settings WHERE key=?')
        .pluck()
        .get('stageWorkspaceV1:' + run.projectId) !== 'true'
    )
      throw new AgentRuntimeError('WORKSPACE_FORBIDDEN', 'selective-refresh')
    this.refreshFile(run,authority)
    return run
  }
  private refreshFile(run: CoordinationRun, authority: RefreshAuthority): ProjectFile {
    if(!this.isActive(run.projectId))throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE','selective-refresh')
    const file=authority.readSavedProject(run.projectId)
    if(!file||file.meta.id!==run.projectId)
      throw new AgentRuntimeError('FLOW_REFRESH_SAVED_AUTHORITY_REQUIRED','selective-refresh')
    if(scopeRevision(file,run.scopeIds,run.reviews)!==run.scopeRevision)
      throw new AgentRuntimeError('FLOW_REVISION_CONFLICT','selective-refresh')
    return file
  }
  private refreshActor(
    input: RefreshOperation,
    principal: StageWorkspacePrincipal,
    authority: RefreshAuthority,
    scope: readonly string[],
    action: RefreshAuthorityAction
  ): { actorDigest: string; permission: string; } {
    return authorizeSelectiveRefresh(authority,principal,input,scope,action)
  }
  private refreshProjected(run: CoordinationRun,authority:RefreshAuthority): boolean {
    return run.code==='FLOW_STAGE_REFRESH_REQUIRED' && hasProjectedRefreshOrigin(this.db,run,this.refreshFile(run,authority),this.assets)
  }
  private refreshRouting(run: CoordinationRun,authority:RefreshAuthority): {
    graph: FlowGraph
    file: ProjectFile
    iterations: Record<string, number>
    snapshot: ReturnType<FlowCoordinatorHost['graphRoutingSnapshot']>
    readFacts: {
      stageFacts: StageEntryFacts
      executionSkipped: Set<string>
      loopIterations: Record<string, number>
      isRequiredInput: ReturnType<FlowCoordinatorHost['requiredGraphInput']>
    }
  } {
    const graph = run.config.graph
    if (run.config.executionMode !== 'graph' || graph?.inputProtocol !== 'scoped-v2')
      throw new AgentRuntimeError('FLOW_REFRESH_SCOPE_UNSUPPORTED', 'selective-refresh')
    const file = this.refreshFile(run,authority)
    const business = flowBusinessGraph(graph)
    const iterations = { ...(run.loopIterations ?? {}) }
    const snapshot = this.graphRoutingSnapshot(run, loopBodyInfo(business), iterations)
    const readFacts = {
      stageFacts: snapshot.facts,
      executionSkipped: snapshot.executionSkipped,
      loopIterations: iterations,
      isRequiredInput: this.requiredGraphInput(file, business)
    }
    return { graph: business, file, iterations, snapshot, readFacts }
  }
  /** A bounded standalone deterministic text loop, not permission to run the rest of the graph. */
  private isRefreshTextLoop(graph:FlowGraph,file:ProjectFile,n:FlowNode):boolean {
    const cap=flowNodeCapabilityRef(n),physical=file.nodes.find(x=>x.id===n.nodeId)
    if(graph.inputProtocol!=='scoped-v2'||n.kind!=='capability'||n.toolOf||!n.loop||n.loop.body||
      n.professional||n.inputs||!n.scopedInputs||resolveFlowNodeDimensions(n).decider!=='none'||
      !n.loop.exitCondition.every(c=>c.kind==='output-field'&&c.stageKey===n.nodeId)||
      [...loopBodyInfo(graph).values()].some(b=>b.body.has(n.nodeId))||
      graph.nodes.some(r=>r.kind==='review'&&deriveFlowReviewBindings(graph,r).responsibleNodeId===n.nodeId)||
      physical?.type!=='processor'||physical.contractVersion!==1||cap?.kind!=='node'||
      cap.version!=='1'||!['text-pass','text-template'].includes(cap.id))return false
    const saved=shape(file,n.nodeId)
    try{return saved.props.nodeType==='processor'&&JSON.parse(String(saved.props.config)).operation===
      (cap.id==='text-pass'?'pass':'template')}catch{return false}
  }
  private refreshFacts(
    input: RefreshInput,
    principal: StageWorkspacePrincipal,
    authority: RefreshAuthority,
    action: 'preview' | 'apply'
  ): { run: CoordinationRun; facts: RefreshAdmissionFacts; auth: { actorDigest: string; permission: string; }; } {
    const run = this.refreshRun(input,authority)
    const selectedAuth = this.refreshActor(input,principal,authority,input.selectedNodeIds,action)
    const routing = this.refreshRouting(run,authority)
    const plan = planSelectiveRefresh(
      { kind: 'graph', graph: routing.graph },
      run.stageRefreshRequired ?? [],
      input.selectedNodeIds,
      routing.readFacts
    )
    // Narrow text scope; a specialist can use only one deterministic private text tool
    // and every model/tool effect is separately checked. Reviews/loops/human/media remain blocked.
    for (const id of plan.approvedCandidate) {
      const n = routing.graph.nodes.find((n) => n.nodeId === id)
      const physical = routing.file.nodes.find((n) => n.id === id)
      const inLoop = !!n?.loop || [...loopBodyInfo(routing.graph).values()].some(b=>b.body.has(id))
      const capability = n?.kind==='capability'&&!n.professional&&resolveFlowNodeDimensions(n).decider==='none'&&
        !!physical&&['ai-process','processor'].includes(physical.type)
      const specialist = n?.kind==='agent'&&!!run.config.graph&&supportedRefreshAgent(run.config.graph,routing.file,n)&&
        (!isRefreshCollaborative(n)||plan.approvedCandidate.length===1)
      const pairedOwner=run.config.graph?.nodes.find(s=>s.kind==='agent'&&textRefreshReview(run.config.graph!,s)?.nodeId===
        (n?.kind==='review'?id:plan.selected[0]))
      const pair=!!pairedOwner&&!!run.config.graph&&plan.selected.length===1&&plan.approvedCandidate.length===2&&
        plan.approvedCandidate.includes(pairedOwner.nodeId)&&plan.approvedCandidate.includes(plan.selected[0])&&
        textRefreshReview(run.config.graph,pairedOwner)?.nodeId===plan.selected[0]&&
        supportedRefreshAgent(run.config.graph,routing.file,pairedOwner)&&
        run.reviews?.some(r=>r.nodeId===plan.selected[0]&&r.responsibleNodeId===pairedOwner.nodeId&&r.round>=0&&r.round<=(textRefreshReview(run.config.graph!,pairedOwner)?.review?.maxReworks??0)&&r.state==='ready')
      if(n?.professional?.approval==='ai-review'&&!pair)plan.blockers.push({nodeId:id,code:'FLOW_REFRESH_SCOPE_UNSUPPORTED'})
      const human = !!n&&plan.approvedCandidate.length===1&&supportedRefreshHuman(routing.file,n)
      const standaloneLoop=!!n&&plan.approvedCandidate.length===1&&this.isRefreshTextLoop(routing.graph,routing.file,n)
      if((inLoop&&!standaloneLoop)||(!capability&&!specialist&&!human&&!(n?.kind==='review'&&pair)))
        plan.blockers.push({nodeId:id,code:'FLOW_REFRESH_SCOPE_UNSUPPORTED'})
    }
    // Authorization must cover all necessary predecessors, not only the user's selected targets.
    const auth = plan.approvedCandidate.length ? this.refreshActor(input,principal,authority,plan.approvedCandidate,action) : selectedAuth
    if (auth.actorDigest !== selectedAuth.actorDigest)
      throw new AgentRuntimeError('WORKSPACE_FORBIDDEN','selective-refresh')
    const uncertain = this.db
      .prepare(
        `SELECT 1 FROM flow_commands WHERE project_id=?
      AND state IN ('pending','unknown') AND (task_id=? OR
      json_extract(command_json,'$.parentCoordinatorTaskId')=?) LIMIT 1`
      )
      .get(run.projectId, run.taskId, run.taskId)
    const quote = authority.quote(structuredClone(input), structuredClone(plan))
    const clock = sampleCoordinationClock(run, run.config.graph?.budgets.maxActiveMs, Date.now())
    const facts: RefreshAdmissionFacts = {
      projectId: run.projectId,
      coordinatorId: run.nodeId,
      runId: run.taskId,
      runRevision: run.revision,
      waitRevision: run.waitRevision,
      scopeRevision: run.scopeRevision,
      inputVersionDigest: hash([run.stageDeliveries, run.stageRefreshRequired]),
      authorizationDigest: auth.permission,
      principalId: auth.actorDigest,
      operationId: input.operationId,
      projected: this.refreshProjected(run,authority),
      pendingRevision: !!run.stageRevision,
      parentState: run.state,
      active: this.active.has(taskKey(run)),
      scopeOwned: run.scopeIds.every((id) => this.store.owner(run.projectId, id) === run.taskId),
      unresolvedCommand:
        !!uncertain ||
        run.children.some(
          (c) =>
            !!this.db
              .prepare(
                `SELECT 1 FROM flow_commands
        WHERE project_id=? AND task_id=? AND state IN ('pending','unknown') LIMIT 1`
              )
              .get(run.projectId, c.taskId)
        ),
      affectedChildActive: run.children.some(
        (c) =>
          plan.approvedCandidate.includes(c.nodeId) &&
          !['completed', 'failed', 'cancelled', 'skipped'].includes(c.state)
      ),
      activeReview: (run.reviews ?? []).some((r) =>
        ['pending', 'human-wait', 'manual-wait'].includes(r.state)
      ),
      refreshInProgress: !!run.stageRefresh,
      manualRounds: (run.revisionOrdinal ?? 0) + (run.reworkRound ?? 0),
      maxManualRounds: 10,
      requiredStepClaims: plan.approvedCandidate.reduce((n,id)=>{
        const stage=routing.graph.nodes.find(x=>x.nodeId===id)
        return n+(stage?.loop?.maxIterations??1)+
          (stage?.kind==='review'&&stage.review?.rejectPolicy==='rework' ? 2*Math.max(0,stage.review.maxReworks-(run.reviews?.find(c=>c.nodeId===id)?.round??0)) : 0)
      },0),
      availableStepClaims: run.config.maxSteps - run.decisions - (run.controlSteps ?? 0),
      remainingMs: clock.remainingMs,
      plan,
      quote
    }
    return { run, facts, auth }
  }
  /** Main-only, separate read-only preview. Neither reworkStage nor ordinary Continue admits this intent. */
  previewSelectiveRefresh(
    raw: unknown,
    principal: StageWorkspacePrincipal,
    authority: RefreshAuthority
  ): { operationId: string; plan: RefreshScopePlan; quote: RefreshQuote; expiresAt: number } {
    const input = RefreshInputSchema.parse(raw),
      { facts, auth, run } = this.refreshFacts(input, principal, authority, 'preview')
    if (run.stageRefreshHistory?.some((r) => r.operationId === input.operationId))
      throw new AgentRuntimeError('FLOW_REFRESH_PREVIEW_CHANGED', 'selective-refresh')
    assertRefreshAdmission(facts, Date.now())
    const key = this.refreshKey(input),
      digest = hash(input),
      fingerprint = fingerprintRefreshAdmission(facts)
    for (const [id, entry] of this.refreshPreviews)
      if (entry.ticket.expiresAt <= Date.now()) this.refreshPreviews.delete(id)
    const previous = this.refreshPreviews.get(key)
    if (!previous && this.refreshPreviews.size >= 64)
      throw new AgentRuntimeError('AGENT_TASK_BUSY', 'selective-refresh')
    if (previous && (previous.actorDigest !== auth.actorDigest || previous.intentDigest !== digest))
      throw new AgentRuntimeError('FLOW_REFRESH_PREVIEW_CHANGED', 'selective-refresh')
    const ticket = {
      fingerprint,
      expiresAt: Math.min(
        Date.now() + 120000,
        facts.quote.kind === 'bounded' ? facts.quote.expiresAt : 0
      )
    }
    this.refreshPreviews.set(key, {
      input,
      actorDigest: auth.actorDigest,
      intentDigest: digest,
      ticket,
      plan: structuredClone(facts.plan),
      quote: structuredClone(facts.quote)
    })
    return {
      operationId: input.operationId,
      plan: structuredClone(facts.plan),
      quote: structuredClone(facts.quote),
      expiresAt: ticket.expiresAt
    }
  }
  private refreshReceipt(
    run: CoordinationRun,
    op: RefreshOperation,
    principal: StageWorkspacePrincipal,
    authority: RefreshAuthority,
    action: RefreshAuthorityAction
  ): SelectiveRefreshResult | null {
    const row = run.stageRefreshHistory?.find((r) => r.operationId === op.operationId)
    if (!row) return null
    const auth = this.refreshActor(op,principal,authority,row.authorizedScopeNodeIds??row.approvedNodeIds,action)
    if (row.actorDigest !== auth.actorDigest)
      throw new AgentRuntimeError('WORKSPACE_FORBIDDEN', 'selective-refresh')
    const { actorDigest: _actor, intentDigest: _intent, authorizedScopeNodeIds: _scope,
      resumedHumanWait:_resumed,historicalInputRefs:_historical,...result } = row
    void _actor
    void _intent
    void _scope
    void _resumed
    void _historical
    return structuredClone(result)
  }
  /** Inspecting a known persisted operation is inert and requires its exact scope. */
  inspectSelectiveRefresh(
    raw: unknown,
    principal: StageWorkspacePrincipal,
    authority: RefreshAuthority
  ): SelectiveRefreshResult | null {
    const op = RefreshOperationSchema.parse(raw), run = this.refreshRun(op,authority)
    const previous = this.refreshReceipt(run,op,principal,authority,'inspect')
    if (previous) return previous
    const active = run.stageRefresh
    if (!active || active.operationId !== op.operationId) {
      this.refreshActor(op,principal,authority,[op.coordinatorId],'inspect')
      return null
    }
    const auth = this.refreshActor(op,principal,authority,active.approvedNodeIds,'inspect')
    if (active.actorDigest !== auth.actorDigest)
      throw new AgentRuntimeError('WORKSPACE_FORBIDDEN', 'selective-refresh')
    if(active.state==='awaiting_human'){
      this.proveRefreshHumanWait(run,authority,op)
      return this.humanRefreshWaitResult(run)
    }
    return {
      operationId: active.operationId,
      state: 'recovery_required',
      approvedNodeIds: [...active.approvedNodeIds],
      completed: structuredClone(active.completed),
      retainedStale: [...(run.stageRefreshRequired ?? [])],
      code: this.active.has(taskKey(run)) ? 'AGENT_TASK_BUSY' : 'FLOW_REFRESH_RECOVERY_REQUIRED'
    }
  }
  /**
   * Main adapter must pass its authenticated principal and native confirmation implementation.
   * This method never reads humanConfirmed / accepted / a cost quote from the wire.
   */
  async applySelectiveRefresh(
    raw: unknown,
    principal: StageWorkspacePrincipal,
    authority: RefreshAuthority
  ): Promise<SelectiveRefreshResult> {
    const op = RefreshOperationSchema.parse(raw), run = this.refreshRun(op,authority)
    const previous = this.refreshReceipt(run,op,principal,authority,'apply')
    if (previous) return previous
    if (run.stageRefresh) {
      const active = run.stageRefresh
      if(active.operationId===op.operationId&&active.state==='awaiting_human'){
        const read=this.refreshActor(op,principal,authority,active.approvedNodeIds,'inspect')
        if(read.actorDigest!==active.actorDigest||read.permission!==active.authorizationDigest)
          throw new AgentRuntimeError('WORKSPACE_FORBIDDEN','selective-refresh')
        this.proveRefreshHumanWait(run,authority,op)
        return this.humanRefreshWaitResult(run)
      }
      const auth = this.refreshActor(op,principal,authority,active.approvedNodeIds,'apply')
      if(active.actorDigest !== auth.actorDigest)
        throw new AgentRuntimeError('WORKSPACE_FORBIDDEN','selective-refresh')
      throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED', 'selective-refresh')
    }
    const key = this.refreshKey(op),
      preview = this.refreshPreviews.get(key),
      parentKey = taskKey(run)
    if (!preview) throw new AgentRuntimeError('FLOW_REFRESH_PREVIEW_CHANGED', 'selective-refresh')
    const auth = this.refreshActor(op,principal,authority,preview.plan.approvedCandidate,'apply')
    if (preview.actorDigest !== auth.actorDigest)
      throw new AgentRuntimeError('WORKSPACE_FORBIDDEN', 'selective-refresh')
    if (this.refreshPending.has(parentKey))
      throw new AgentRuntimeError('AGENT_TASK_BUSY', 'selective-refresh')
    this.refreshPending.add(parentKey)
    try {
      verifyRefreshPreviewTicket(
        preview.ticket,
        this.refreshFacts(preview.input, principal, authority, 'apply').facts,
        Date.now()
      )
      const allowed = await authority.confirm({
        request: structuredClone(preview.input),
        scope: structuredClone(preview.plan),
        quote: structuredClone(preview.quote)
      })
      if (!allowed) {
        // Native refusal is a durable, inert receipt. Its exact *reviewed* scope is
        // retained privately for replay authentication, not presented as approved execution.
        const cancelled=this.db.transaction(()=>{
          const latest=this.refreshRun(op,authority)
          const existing=latest.stageRefreshHistory?.find(r=>r.operationId===op.operationId)
          if(existing)return this.refreshReceipt(latest,op,principal,authority,'apply')!
          if(latest.stageRefresh?.operationId===op.operationId)
            throw new AgentRuntimeError('FLOW_REFRESH_PREVIEW_CHANGED','selective-refresh')
          const result:SelectiveRefreshResult={operationId:op.operationId,state:'cancelled',
            approvedNodeIds:[],completed:[],retainedStale:[...(latest.stageRefreshRequired??[])]}
          latest.stageRefreshHistory=[...(latest.stageRefreshHistory??[]),{
            ...result,actorDigest:auth.actorDigest,intentDigest:preview.intentDigest,
            authorizedScopeNodeIds:[...preview.plan.approvedCandidate]}]
          this.store.save(latest,false)
          return result
        }).immediate()
        this.refreshPreviews.delete(key)
        return cancelled
      }
      const admitted = this.db
        .transaction(() => {
          const current = this.refreshFacts(preview.input, principal, authority, 'apply')
          verifyRefreshPreviewTicket(preview.ticket, current.facts, Date.now())
          if(current.auth.actorDigest !== auth.actorDigest)
            throw new AgentRuntimeError('WORKSPACE_FORBIDDEN','selective-refresh')
          const r = current.run,
            quote = current.facts.quote
          if (quote.kind !== 'bounded')
            throw new AgentRuntimeError('FLOW_REFRESH_COST_UNVERIFIED', 'selective-refresh')
          const approved = current.facts.plan.approvedCandidate
          if (current.facts.plan.skipped.length)
            throw new AgentRuntimeError('FLOW_REFRESH_SCOPE_UNSUPPORTED', 'selective-refresh')
          // Freeze only proven historical version identities before detaching old routing.
          // Never copy prior input bodies, model prompts or old authorization.
          const historicalInputRefs=captureHistoricalRefreshInputs(r,approved,this.assets,this.refreshFile(r,authority))
          // Do not destroy the old formal versions: only remove stale selected child
          // bindings from active routing. Their task/ledger records remain immutable.
          r.children = r.children.filter((c) => !approved.includes(c.nodeId))
          r.reworkRound = (r.reworkRound ?? 0) + 1
          for(const id of approved)if(r.config.graph?.nodes.find(n=>n.nodeId===id)?.loop)
            r.loopIterations={...r.loopIterations,[id]:1}
          r.stageRefresh = {
            operationId: op.operationId,
            actorDigest: auth.actorDigest,
            intentDigest: preview.intentDigest,
            admissionDigest: preview.ticket.fingerprint,
            authorizationDigest: current.facts.authorizationDigest,
            scopeRevision: r.scopeRevision,
            selectedNodeIds: current.facts.plan.selected,
            approvedNodeIds: approved,
            taskIds: Object.fromEntries(approved.map((id) => {
              const review=r.reviews?.find(c=>c.nodeId===id)
              return [id,review?selectiveReviewRequest(r,op.operationId,id,review.round):
                this.graphStageTaskId(r,id,r.config.graph?.nodes.find(n=>n.nodeId===id)?.loop?1:undefined)]
            })),
            completed: [],
            ...(historicalInputRefs.length?{historicalInputRefs}:{}),
            ...(r.reviews?.some(c=>approved.includes(c.nodeId))?{
              initialReviewRound:r.reviews.find(c=>approved.includes(c.nodeId))!.round}:{}),
            quote,
            state: 'admitted'
          }
          r.state = 'running'
          r.code = undefined
          r.paused = false
          r.waitRevision++
          r.outputs = []
          this.store.save(r, false)
          this.store.event(r, 'refresh:' + hash(op) + ':admitted', 'flow.rework', r.revision)
          return r
        })
        .immediate()
      this.refreshPreviews.delete(key)
      return await this.executeAdmittedRefresh(admitted, op, principal, authority, preview.plan)
    } finally {
      this.refreshPending.delete(parentKey)
    }
  }
  /** Called only by main desktop runtime. A resumed old task/session cannot obtain permission
   * just from an admitted node ID. Exact live parent, new task, plan, owner and current quote are checked
   * before every model request/worker effect; only one owned deterministic tool command is permitted. */
  assertSelectiveRefreshEffect(snapshot:AgentTaskSnapshot,command?:import('../../shared/agent-flow/commands').NodeExecuteCommand):void {
    const run=snapshot.coordinatorTaskId?this.store.byTask(snapshot.projectId,snapshot.coordinatorTaskId):null
    const admission=run?.stageRefresh,effect=run?this.refreshAgentEffects.get(taskKey(run)):undefined
    if(!run||!admission||!effect||admission.state!=='admitted'||run.state!=='running'||
      effect.nodeId!==snapshot.agentNodeId||effect.taskId!==snapshot.taskId||
      admission.taskIds[effect.nodeId]!==effect.taskId||!admission.approvedNodeIds.includes(effect.nodeId)||
      !run.stageRefreshRequired?.includes(effect.nodeId))
      throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
    const file=effect.check(),graph=run.config.graph,stage=graph?.nodes.find(n=>n.nodeId===effect.nodeId)
    const child=run.children.findLast(c=>c.nodeId===effect.nodeId)
    if(!graph||!stage||!supportedRefreshAgent(graph,file,stage)||!child||child.taskId!==effect.taskId||
      !child.effectiveInputPlan||snapshot.effectiveInputPlan?.hash!==child.effectiveInputPlan.hash||
      snapshot.semanticRevision!==projectSemanticRevision(file)||
      !exactSelectiveRework({db:this.db,run,file,assets:this.assets,nodeId:stage.nodeId,taskId:child.taskId},snapshot)||
      snapshot.config.interactionMode!==(isRefreshCollaborative(stage)?'collaborative':'autonomous')||
      (isRefreshCollaborative(stage)&&canonicalFlowJson(snapshot.humanGatePolicy?.allowed)!==canonicalFlowJson(['approve']))||
      snapshot.targets.length!==1||snapshot.targets[0].nodeId!==stage.allowedNodeIds![0])
      throw new AgentRuntimeError('FLOW_REFRESH_SCOPE_CHANGED','selective-refresh')
    const review=textRefreshReview(graph,stage)
    if(review&&(admission.approvedNodeIds.length!==2||!admission.approvedNodeIds.includes(review.nodeId)||
      admission.selectedNodeIds.length!==1||admission.selectedNodeIds[0]!==review.nodeId))
      throw new AgentRuntimeError('FLOW_REFRESH_SCOPE_CHANGED','selective-refresh')
    if(command){
      const target=stage.allowedNodeIds![0],plan=hostedCommandInputs(child.effectiveInputPlan,target)
      if(command.projectId!==run.projectId||command.taskId!==child.taskId||command.agentNodeId!==effect.nodeId||
        command.targetNodeId!==target||command.contractVersion!==1||command.expectedSemanticRevision!==snapshot.semanticRevision||
        command.effectiveInputPlanHash!==child.effectiveInputPlan.hash||
        canonicalFlowJson(command.inputs)!==canonicalFlowJson(plan.inputs)||
        canonicalFlowJson(command.routedInputEdgeIds??null)!==canonicalFlowJson(plan.routedInputEdgeIds))
        throw new AgentRuntimeError('FLOW_REFRESH_SCOPE_CHANGED','selective-refresh')
      const rows=this.db.prepare('SELECT command_id,state,admitted FROM flow_commands WHERE project_id=? AND task_id=?')
        .all(run.projectId,child.taskId) as Array<{command_id:string;state:string;admitted:number}>
      // No duplicate side effects. An exact committed replay may return its own receipt,
      // but a new second command or unresolved prior effect is never issued.
      if(rows.length&&(rows.length!==1||rows[0].command_id!==command.commandId||rows[0].state!=='committed'||rows[0].admitted!==1))
        throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
    }
  }
  private proveRefreshOutput(run:CoordinationRun,id:string,taskId:string,authority:RefreshAuthority): ReturnType<typeof verifiedRefreshAgentOutput>{
    const before=this.refreshFile(run,authority),stage=run.config.graph?.nodes.find(n=>n.nodeId===id)
    const input={db:this.db,run,file:before,assets:this.assets,nodeId:id,taskId}
    const proof=stage?.kind==='agent'?verifiedRefreshAgentOutput(input):stage?.kind==='human-task'?
      verifiedRefreshHumanOutput({...input,store:this.store}):verifiedRefreshOutput(input)
    const after=this.refreshFile(run,authority)
    for(const nodeId of [id,...(stage?.kind==='agent'?stage.allowedNodeIds??[]:[])]){
      const old=shape(before,nodeId).meta,newer=shape(after,nodeId).meta
      if(before.meta.graphVersion!==after.meta.graphVersion||
        canonicalFlowJson([old?.nodeRun??null,old?.nodeResult??null,old?.humanTask??null])!==canonicalFlowJson([newer?.nodeRun??null,newer?.nodeResult??null,newer?.humanTask??null]))
        throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
    }
    return proof
  }
  /** Commit a fresh selected delivery only after the admitted command and saved output
   * have been proved independently. Recovery uses exactly this same transaction. */
  private commitRefreshDelivery(run: CoordinationRun,id: string,taskId: string,authority:RefreshAuthority): void {
    const admission=run.stageRefresh
    if(!this.db.inTransaction || !admission || !run.stageRefreshRequired?.includes(id) ||
      admission.completed.some(c=>c.nodeId===id||c.taskId===taskId))
      throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
    const {child,receipt}=this.proveRefreshOutput(run,id,taskId,authority)
    if(run.config.graph?.nodes.find(n=>n.nodeId===id)?.kind==='human-task')child.humanDecided=true
    if(child.state!=='completed') {
      child.state='completed'
      child.outputs=receipt.outputRefs
      this.store.save(run,false)
      if(!this.store.hasEvent(run,`${taskId}:completed`,'agent.completed'))
        this.emitTrustedEvent(run,`${taskId}:completed`,'agent.completed',run.revision)
    }
    const stage=run.config.graph?.nodes.find(n=>n.nodeId===id)
    if(stage?.loop){
      const round=run.loopIterations?.[id]
      if(!run.config.graph||!this.isRefreshTextLoop(run.config.graph,this.refreshFile(run,authority),stage)||
        !round||round>stage.loop.maxIterations||round!==child.round||child.effectiveInputPlan?.receipt.scope.round!==round||
        child.taskId!==this.graphStageTaskId(run,id,round))
        throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
      const values=this.assets.resolveInputs(run.projectId,receipt.outputRefs).map(v=>v.value)
      const facts:StageEntryFacts={deliveries:[{stageKey:id,nodeId:id,outputs:values,humanDecided:false}],reviews:[]}
      if(round<stage.loop.maxIterations&&!loopExitConditionSatisfied(stage,facts)){
        run.loopIterations={...run.loopIterations,[id]:round+1}
        admission.taskIds[id]=this.graphStageTaskId(run,id,round+1)
        this.store.save(run,false)
        return // Not a formal delivery until this fresh iteration sequence is finished.
      }
    }
    // D4's recorder refuses stale outputs. This marker is removed only inside the
    // transaction, after exact proof, with fresh delivery/history written atomically.
    run.stageRefreshRequired=run.stageRefreshRequired.filter(n=>n!==id)
    this.recordStageDeliveries(run)
    const delivery=run.stageDeliveries?.find(d=>d.nodeId===id&&d.taskId===taskId&&!d.stale)
    const historical=(run.stageDeliveries??[]).filter(d=>d.nodeId===id&&d.stale)
    const prior=historical.at(-1)
    if(!delivery || !prior || prior.staleReason!=='upstream_revision' || !prior.sourceRevisionId ||
      canonicalFlowJson(delivery.outputRefs)!==canonicalFlowJson(child.outputs))
      throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
    run.reworkHistory=[...(run.reworkHistory??[]),...historical]
    run.stageDeliveries=(run.stageDeliveries??[]).filter(d=>!historical.includes(d)).map(d=>d===delivery?
      StageDeliveryRecordSchema.parse({...d,sourceRevisionId:prior.sourceRevisionId,previousRefs:prior.outputRefs}):d)
    admission.completed.push({nodeId:id,taskId,outputRefs:child.outputs})
    this.store.save(run,false)
  }
  private finishSelectiveRefresh(run:CoordinationRun,op:RefreshOperation,authority:RefreshAuthority):SelectiveRefreshResult {
    const admission=run.stageRefresh
    if(!this.db.inTransaction||!admission||admission.operationId!==op.operationId||
       admission.selectedNodeIds.some(id=>run.stageRefreshRequired?.includes(id))||
       new Set(admission.completed.map(c=>c.nodeId)).size!==admission.completed.length)
      throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
    for(const row of admission.completed){
      const reviewed=run.reviews?.find(r=>r.nodeId===row.nodeId)
      if(reviewed){
        const report=this.reports.forRequest(run.projectId,row.taskId)
        if(reviewed.requestId!==row.taskId||!report?.decision.passed||reviewed.state!=='passed'||
          !admission.completed.some(c=>c.nodeId===reviewed.responsibleNodeId&&canonicalFlowJson(c.outputRefs)===canonicalFlowJson(row.outputRefs))||
          canonicalFlowJson(report.decision.subjects)!==canonicalFlowJson(row.outputRefs))
          throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
        assertScopedReviewRecord(run,this.refreshFile(run,authority),this.assets,reviewed,report)
        continue
      }
      const {child}=this.proveRefreshOutput(run,row.nodeId,row.taskId,authority)
      const delivery=run.stageDeliveries?.find(d=>d.nodeId===row.nodeId&&d.taskId===row.taskId&&!d.stale)
      if(child.state!=='completed'||!delivery||run.stageRefreshRequired?.includes(row.nodeId)||
         canonicalFlowJson(delivery.outputRefs)!==canonicalFlowJson(row.outputRefs)||
         canonicalFlowJson(child.outputs)!==canonicalFlowJson(row.outputRefs))
        throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
    }
    if(!admission.selectedNodeIds.every(id=>admission.completed.some(c=>c.nodeId===id)))
      throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
    const retained=run.stageRefreshRequired??[]
    const result:SelectiveRefreshResult={operationId:op.operationId,state:retained.length?'partial':'completed',
      approvedNodeIds:[...admission.approvedNodeIds],completed:structuredClone(admission.completed),retainedStale:[...retained]}
    const wait=admission.humanWait
    run.stageRefreshHistory=[...(run.stageRefreshHistory??[]),{...result,actorDigest:admission.actorDigest,intentDigest:admission.intentDigest,
      ...(admission.historicalInputRefs?.length?{historicalInputRefs:structuredClone(admission.historicalInputRefs)}:{}),
      ...(wait?{resumedHumanWait:{nodeId:wait.nodeId,taskId:wait.taskId,waitRevision:wait.waitRevision,
        authorizationDigest:admission.authorizationDigest}}:{})}]
    delete run.stageRefresh
    if(retained.length){
      run.state='blocked';run.code='FLOW_STAGE_REFRESH_REQUIRED';run.paused=true;run.outputs=[]
      this.store.save(run,false)
    }else{
      delete run.stageRefreshRequired
      this.assertChildrenComplete(run)
      this.completeRoutedFlow(run,scopedExitRefs(run))
      this.store.release(run)
    }
    return result
  }
  /** Resume recorded publication only, never execution. Unknown, unissued or foreign
   * commands cannot be resubmitted. A missing later wave stays explicitly blocked. */
  recoverSelectiveRefresh(raw:unknown,principal:StageWorkspacePrincipal,authority:RefreshAuthority):SelectiveRefreshResult {
    const op=RefreshOperationSchema.parse(raw)
    return this.db.transaction(():SelectiveRefreshResult=>{
      const run=this.refreshRun(op,authority)
      const prior=this.refreshReceipt(run,op,principal,authority,'recover')
      if(prior)return prior
      const a=run.stageRefresh,activeKey=taskKey(run)
      if(!a||a.operationId!==op.operationId)throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
      const auth=this.refreshActor(op,principal,authority,a.approvedNodeIds,'recover')
      if(auth.actorDigest!==a.actorDigest||auth.permission!==a.authorizationDigest)
        throw new AgentRuntimeError('WORKSPACE_FORBIDDEN','selective-refresh')
      if(this.active.has(activeKey)||this.refreshPending.has(activeKey))throw new AgentRuntimeError('AGENT_TASK_BUSY','selective-refresh')
      if(run.stageRevision||!['running','blocked','waiting'].includes(run.state)||a.scopeRevision!==run.scopeRevision||
        !run.scopeIds.every(id=>this.store.owner(run.projectId,id)===run.taskId))
        throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
      // Never resolve or re-send pending/unknown effects here, even if other parts committed.
      this.assertRefreshCommandsSettled(run,a.taskIds)
      if(a.state==='awaiting_human'){
        this.proveRefreshHumanWait(run,authority,op)
        return this.humanRefreshWaitResult(run)
      }
      // Review recovery is evidence-only. Never call a missing reviewer, create a new
      // task, adopt a refusal, or let a fresh producer become formal without its own verdict.
      const pair=run.reviews?.find(c=>a.selectedNodeIds.includes(c.nodeId))
      if(pair){
        const graph=run.config.graph,owner=graph?.nodes.find(n=>n.nodeId===pair.responsibleNodeId)
        if(!graph||!owner||!supportedRefreshAgent(graph,this.refreshFile(run,authority),owner)||
          textRefreshReview(graph,owner)?.nodeId!==pair.nodeId||a.approvedNodeIds.length!==2||
          a.selectedNodeIds.length!==1||!a.approvedNodeIds.includes(owner.nodeId)||!a.approvedNodeIds.includes(pair.nodeId))
          throw new AgentRuntimeError('FLOW_REFRESH_SCOPE_CHANGED','selective-refresh')
        const unavailable=():SelectiveRefreshResult=>({operationId:op.operationId,state:'recovery_required',
          approvedNodeIds:[...a.approvedNodeIds],completed:structuredClone(a.completed),retainedStale:[...(run.stageRefreshRequired??[])],
          code:pair.state==='rejected'?(a.reviewStopReason??'FLOW_REVIEW_STOPPED'):'FLOW_REFRESH_RECOVERY_REQUIRED'})
        if(a.completed.length===2)return this.finishSelectiveRefresh(run,op,authority)
        if(a.completed.length||a.taskIds[pair.nodeId]!==pair.requestId||!['pending','passed','rejected'].includes(pair.state))
          return unavailable()
        const report=this.reports.forRequest(run.projectId,pair.requestId)
        if(!report)return unavailable()
        assertScopedReviewRecord(run,this.refreshFile(run,authority),this.assets,pair,report)
        const {child}=this.proveRefreshOutput(run,owner.nodeId,a.taskIds[owner.nodeId],authority)
        pair.decision=report.decision;pair.originalInputs=report.decision.subjects
        pair.state=report.decision.passed?'passed':'rejected'
        this.store.save(run,false)
        if(!report.decision.passed)return unavailable()
        this.professional.verify(run,child,true)
        this.commitRefreshDelivery(run,owner.nodeId,child.taskId,authority)
        a.completed.push({nodeId:pair.nodeId,taskId:pair.requestId,outputRefs:report.decision.subjects})
        run.stageRefreshRequired=run.stageRefreshRequired!.filter(n=>n!==pair.nodeId)
        this.store.save(run,false)
        return this.finishSelectiveRefresh(run,op,authority)
      }
      const waitingStage=run.config.graph?.nodes.find(n=>n.nodeId===a.approvedNodeIds[0])
      if(run.state==='waiting'&&(a.approvedNodeIds.length!==1||!waitingStage||
        (waitingStage.kind!=='human-task'&&!isRefreshCollaborative(waitingStage))))
        throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
      for(const id of a.approvedNodeIds){
        const taskId=a.taskIds[id]
        if(!taskId)throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
        if(a.completed.some(c=>c.nodeId===id))continue
        const stage=run.config.graph?.nodes.find(n=>n.nodeId===id)
        const target=stage?.kind==='agent'?stage.allowedNodeIds?.[0]:id
        if(!target)throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
        const rows=this.db.prepare('SELECT state FROM flow_commands WHERE project_id=? AND task_id=? AND target_node_id=?')
          .all(run.projectId,taskId,target) as Array<{state:string}>
        if(!rows.length)continue // never dispatch an unissued wave
        if(stage&&isRefreshCollaborative(stage)&&rows.length===1&&rows[0].state==='committed'){
          const rec=this.specialists.inspect({projectId:run.projectId,nodeId:id})
          if(rec?.state==='waiting'&&rec.taskId===taskId)
            return this.recordHumanRefreshWait(run,id,taskId,authority)
        }
        if(stage?.kind==='human-task'&&rows.length===1&&rows[0].state==='skipped'){
          if(a.approvedNodeIds.length!==1)throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
          return this.recordHumanRefreshWait(run,id,taskId,authority)
        }
        if(stage?.kind==='human-task'?
          rows.length!==2||rows.filter(row=>row.state==='skipped').length!==1||rows.filter(row=>row.state==='committed').length!==1:
          rows.length!==1||rows[0].state!=='committed')
          throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
        this.commitRefreshDelivery(run,id,taskId,authority)
      }
      if(a.selectedNodeIds.every(id=>!run.stageRefreshRequired?.includes(id)))return this.finishSelectiveRefresh(run,op,authority)
      a.state='recovery_required';run.state='blocked';run.code='FLOW_REFRESH_RECOVERY_REQUIRED';run.paused=true;run.outputs=[]
      this.store.save(run,false)
      return {operationId:op.operationId,state:'recovery_required',approvedNodeIds:[...a.approvedNodeIds],
        completed:structuredClone(a.completed),retainedStale:[...(run.stageRefreshRequired??[])],code:'FLOW_REFRESH_RECOVERY_REQUIRED'}
    }).immediate()
  }
  private assertRefreshCommandsSettled(run:CoordinationRun,taskIds:Record<string,string>):void{
    if(this.db.prepare(`SELECT 1 FROM flow_commands WHERE project_id=? AND state IN ('pending','unknown')
      AND (task_id=? OR json_extract(command_json,'$.parentCoordinatorTaskId')=?)`).get(run.projectId,run.taskId,run.taskId)||
      Object.values(taskIds).some(taskId=>this.db.prepare("SELECT 1 FROM flow_commands WHERE project_id=? AND task_id=? AND state IN ('pending','unknown')").get(run.projectId,taskId)))
      throw new AgentRuntimeError('FLOW_COMMAND_OUTCOME_UNKNOWN','selective-refresh')
  }
  private humanRefreshWaitResult(run:CoordinationRun):SelectiveRefreshResult {
    const a=run.stageRefresh,w=a?.humanWait
    if(!a||!w||a.state!=='awaiting_human'||run.state!=='waiting')
      throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
    return {operationId:a.operationId,state:'waiting',approvedNodeIds:[...a.approvedNodeIds],
      completed:structuredClone(a.completed),retainedStale:[...(run.stageRefreshRequired??[])],
      humanWait:{nodeId:w.nodeId,taskId:w.taskId,waitRevision:w.waitRevision}}
  }
  private proveRefreshHumanWait(run:CoordinationRun,authority:RefreshAuthority,op:RefreshOperation): ({ kind: 'agent' } & ReturnType<typeof verifiedRefreshAgentWait>) | ({ kind: 'c4' } & ReturnType<typeof verifiedRefreshHumanWait>){
    const a=run.stageRefresh,w=a?.humanWait
    if(!a||a.operationId!==op.operationId||a.state!=='awaiting_human'||!w||run.state!=='waiting'||
      run.waitRevision!==w.parentWaitRevision||a.approvedNodeIds.length!==1||a.approvedNodeIds[0]!==w.nodeId||
      !run.stageRefreshRequired?.includes(w.nodeId))
      throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
    const base={db:this.db,store:this.store,assets:this.assets,run,file:this.refreshFile(run,authority),nodeId:w.nodeId,taskId:w.taskId}
    if(w.gateId){
      const proof=verifiedRefreshAgentWait(base),g=proof.gate
      if(proof.child.state!=='waiting'||g.gateId!==w.gateId||g.waitRevision!==w.waitRevision||g.roleId!==w.roleId||
        canonicalFlowJson(g.proposalRefs)!==canonicalFlowJson(w.proposalRefs))
        throw new AgentRuntimeError('HUMAN_TASK_REVISION_CONFLICT','selective-refresh')
      return {kind:'agent' as const,...proof}
    }
    const proof=verifiedRefreshHumanWait(base)
    if(proof.child.state!=='waiting'||proof.result.humanTaskWaitRevision!==w.waitRevision||
      proof.child.humanTaskWaitRevision!==w.waitRevision||proof.child.humanTaskViewHash!==proof.result.humanTaskViewHash)
      throw new AgentRuntimeError('HUMAN_TASK_REVISION_CONFLICT','selective-refresh')
    return {kind:'c4' as const,...proof}
  }
  private recordHumanRefreshWait(run:CoordinationRun,id:string,taskId:string,authority:RefreshAuthority):SelectiveRefreshResult{
    if(!this.db.inTransaction||!run.stageRefresh||run.stageRefresh.approvedNodeIds.length!==1)
      throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
    const base={db:this.db,store:this.store,assets:this.assets,run,file:this.refreshFile(run,authority),nodeId:id,taskId}
    const stage=run.config.graph?.nodes.find(n=>n.nodeId===id)
    if(stage&&isRefreshCollaborative(stage)){
      const proof=verifiedRefreshAgentWait(base),g=proof.gate
      if(proof.child.state!=='waiting')run.waitRevision++
      proof.child.state='waiting';proof.child.outputs=[]
      run.stageRefresh.state='awaiting_human'
      run.stageRefresh.humanWait={nodeId:id,taskId,waitRevision:g.waitRevision,parentWaitRevision:run.waitRevision,
        gateId:g.gateId,roleId:g.roleId,proposalRefs:g.proposalRefs}
      run.state='waiting';run.paused=true;run.outputs=[]
      this.store.save(run,false)
      return this.humanRefreshWaitResult(run)
    }
    const proof=verifiedRefreshHumanWait(base)
    if(proof.child.state!=='waiting')run.waitRevision++
    proof.child.state='waiting'
    proof.child.refreshHumanOpen={commandId:proof.open.commandId}
    delete proof.child.humanTaskAttempt
    proof.child.humanTaskWaitRevision=proof.result.humanTaskWaitRevision
    proof.child.humanTaskViewHash=proof.result.humanTaskViewHash
    run.stageRefresh.state='awaiting_human'
    run.stageRefresh.humanWait={nodeId:id,taskId,waitRevision:proof.result.humanTaskWaitRevision,parentWaitRevision:run.waitRevision}
    run.state='waiting';run.paused=true;run.outputs=[]
    this.store.save(run,false)
    return this.humanRefreshWaitResult(run)
  }
  /** Continue only a newly opened C4 binding with a persisted explicit human submission.
   * A caller cannot pass a decision body, reuse an old wait, restore execution authorization
   * from a receipt, or schedule an unrelated flow. */
  async resumeSelectiveRefresh(raw:unknown,principal:StageWorkspacePrincipal,authority:RefreshAuthority):Promise<SelectiveRefreshResult>{
    const input=RefreshResumeHumanSchema.parse(raw)
    const {nodeId,taskId,waitRevision,...op}=input
    const initial=this.refreshRun(op,authority),a=initial.stageRefresh,key=taskKey(initial)
    const history=initial.stageRefreshHistory?.find(r=>r.operationId===op.operationId)
    if(history){
      const read=this.refreshActor(op,principal,authority,history.authorizedScopeNodeIds??history.approvedNodeIds,'recover')
      const w=history.resumedHumanWait
      if(read.actorDigest!==history.actorDigest||!w||read.permission!==w.authorizationDigest)
        throw new AgentRuntimeError('WORKSPACE_FORBIDDEN','selective-refresh')
      if(w.nodeId!==nodeId||w.taskId!==taskId||w.waitRevision!==waitRevision)
        throw new AgentRuntimeError('HUMAN_TASK_REVISION_CONFLICT','selective-refresh')
      const result=this.refreshReceipt(initial,op,principal,authority,'recover')
      if(!result)throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
      return result
    }
    if(!a||a.operationId!==op.operationId||a.state!=='awaiting_human'||!a.humanWait||
      a.humanWait.nodeId!==nodeId||a.humanWait.taskId!==taskId||a.humanWait.waitRevision!==waitRevision)
      throw new AgentRuntimeError('HUMAN_TASK_REVISION_CONFLICT','selective-refresh')
    const auth=this.refreshActor(op,principal,authority,a.approvedNodeIds,'wave')
    if(auth.actorDigest!==a.actorDigest||auth.permission!==a.authorizationDigest)
      throw new AgentRuntimeError('WORKSPACE_FORBIDDEN','selective-refresh')
    if(this.active.has(key)||this.refreshPending.has(key))
      throw new AgentRuntimeError('AGENT_TASK_BUSY','selective-refresh')
    this.refreshPending.add(key)
    try{
      const prepared=this.db.transaction(()=>{
        const run=this.refreshRun(op,authority),admission=run.stageRefresh
        if(!admission||admission.state!=='awaiting_human'||!admission.humanWait||
          admission.humanWait.nodeId!==nodeId||admission.humanWait.taskId!==taskId||admission.humanWait.waitRevision!==waitRevision||
          admission.actorDigest!==auth.actorDigest||admission.authorizationDigest!==auth.permission||
          this.refreshActor(op,principal,authority,admission.approvedNodeIds,'wave').permission!==admission.authorizationDigest||
          !run.scopeIds.every(id=>this.store.owner(run.projectId,id)===run.taskId)||
          Date.now()>=admission.quote.expiresAt)
          throw new AgentRuntimeError('FLOW_REFRESH_PREVIEW_CHANGED','selective-refresh')
        this.assertRefreshCommandsSettled(run,admission.taskIds)
        const proof=this.proveRefreshHumanWait(run,authority,op)
        if(proof.kind==='agent'){
          if(!proof.approved||!this.specialists.hasHumanSubmission({projectId:run.projectId,nodeId},taskId,waitRevision))
            throw new AgentRuntimeError('HUMAN_TASK_REVISION_CONFLICT','selective-refresh')
        }else{
          const binding=this.store.ownedHumanWait(run,nodeId,proof.meta)
          if(!binding||binding.taskId!==taskId||binding.waitRevision!==waitRevision||!hasBoundHumanSubmission(proof.meta,binding))
            throw new AgentRuntimeError('HUMAN_TASK_REVISION_CONFLICT','selective-refresh')
        }
        const routing=this.refreshRouting(run,authority)
        const plan=planSelectiveRefresh({kind:'graph',graph:routing.graph},run.stageRefreshRequired??[],admission.selectedNodeIds,routing.readFacts)
        if(plan.blockers.length||canonicalFlowJson(plan.approvedCandidate)!==canonicalFlowJson(admission.approvedNodeIds)||
          canonicalFlowJson(authority.quote(structuredClone(op),structuredClone(plan)))!==canonicalFlowJson(admission.quote))
          throw new AgentRuntimeError('FLOW_REFRESH_COST_UNVERIFIED','selective-refresh')
        this.ensureBudget(run)
        admission.state='admitted';run.state='running';run.paused=false
        this.store.save(run,false)
        return {run,plan}
      }).immediate()
      return await this.executeAdmittedRefresh(prepared.run,op,principal,authority,prepared.plan,{nodeId,taskId,waitRevision})
    }finally{this.refreshPending.delete(key)}
  }
  private async executeAdmittedRefresh(
    run: CoordinationRun,
    op: RefreshOperation,
    principal: StageWorkspacePrincipal,
    authority: RefreshAuthority,
    quotedPlan: RefreshScopePlan,
    resumingHuman?:{nodeId:string;taskId:string;waitRevision:number}
  ): Promise<SelectiveRefreshResult> {
    const controller = new AbortController(),
      activeKey = taskKey(run)
    if (this.active.has(activeKey))
      throw new AgentRuntimeError('AGENT_TASK_BUSY', 'selective-refresh')
    this.active.set(activeKey, controller)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const remaining = this.ensureBudget(run),
        admission = run.stageRefresh!
      timer = setTimeout(() => controller.abort(), remaining)
      timer.unref()
      // Run only bounded, explicitly admitted work; the full graph scheduler is never
      // started and no old approval/continue marker is created.
      while (admission.selectedNodeIds.some((id) => run.stageRefreshRequired?.includes(id))) {
        if (
          this.refreshActor(op, principal, authority,admission.approvedNodeIds,'wave').permission !== admission.authorizationDigest
        )
          throw new AgentRuntimeError('WORKSPACE_FORBIDDEN', 'selective-refresh')
        if (
          Date.now() >= admission.quote.expiresAt ||
          controller.signal.aborted ||
          canonicalFlowJson(authority.quote(structuredClone(op), structuredClone(quotedPlan))) !== canonicalFlowJson(admission.quote)
        )
          throw new AgentRuntimeError('FLOW_REFRESH_COST_UNVERIFIED', 'selective-refresh')
        this.ensureBudget(run)
        const current = this.store.byTask(run.projectId, run.taskId)
        if (
          !current?.stageRefresh ||
          current.stageRefresh.operationId !== admission.operationId ||
          current.stageRefresh.scopeRevision !== run.scopeRevision ||
          current.revision !== run.revision ||
          !run.scopeIds.every((id) => this.store.owner(run.projectId, id) === run.taskId)
        )
          throw new AgentRuntimeError('FLOW_REFRESH_PREVIEW_CHANGED', 'selective-refresh')
        const remainingSelected = admission.selectedNodeIds.filter((id) =>
          run.stageRefreshRequired?.includes(id)
        )
        const routing = this.refreshRouting(run,authority)
        const plan = planSelectiveRefresh(
          { kind: 'graph', graph: routing.graph },
          run.stageRefreshRequired ?? [],
          remainingSelected,
          routing.readFacts
        )
        const wave = approvedRefreshWave(plan, admission.approvedNodeIds)
        const id = wave[0]
        const prior=id?run.children.findLast(c=>c.nodeId===id):undefined
        const continuingHuman=!!prior&&!!resumingHuman&&resumingHuman.nodeId===id&&prior.taskId===resumingHuman.taskId&&
          prior.state==='waiting'&&(prior.humanTaskWaitRevision===resumingHuman.waitRevision||
            (admission.humanWait?.gateId&&admission.humanWait.waitRevision===resumingHuman.waitRevision))
        const round=id?run.loopIterations?.[id]:undefined
        const upcoming=routing.graph.nodes.find(n=>n.nodeId===id)
        const nextIteration=!!prior&&!!upcoming&&!!round&&round>1&&this.isRefreshTextLoop(routing.graph,routing.file,upcoming)&&
          prior.taskId===this.graphStageTaskId(run,id,round-1)&&prior.round===round-1&&prior.state==='completed'&&
          admission.taskIds[id]===this.graphStageTaskId(run,id,round)
        if (!id || !admission.taskIds[id] || (!!prior&&!continuingHuman&&!nextIteration))
          throw new AgentRuntimeError('FLOW_REFRESH_SCOPE_CHANGED', 'selective-refresh')
        const stage = routing.graph.nodes.find((n) => n.nodeId === id)!
        const { facts, delivered, executionSkipped } = routing.snapshot
        const { edgeState } = flowRouteState(
          routing.graph,
          facts,
          delivered,
          routing.iterations,
          routing.readFacts.isRequiredInput,
          executionSkipped
        )
        if (!fitsStepBudget(run,continuingHuman?0:1))
          throw new AgentRuntimeError('AGENT_BUDGET_EXHAUSTED', 'selective-refresh')
        const beforeEffect=(): ProjectFile => {
            const live=this.store.byTask(run.projectId,run.taskId)
            if(!live?.stageRefresh||live.stageRefresh.operationId!==admission.operationId||
              live.stageRefresh.state!=='admitted'||live.state!=='running'||
              !live.scopeIds.every(id=>this.store.owner(run.projectId,id)===run.taskId)||
              this.refreshActor(op,principal,authority,admission.approvedNodeIds,'wave').permission!==admission.authorizationDigest||
              controller.signal.aborted||Date.now()>=admission.quote.expiresAt||
              canonicalFlowJson(authority.quote(structuredClone(op),structuredClone(quotedPlan)))!==canonicalFlowJson(admission.quote))
              throw new AgentRuntimeError('FLOW_REFRESH_PREVIEW_CHANGED','selective-refresh')
            return this.refreshFile(live,authority)
          }
        const input:FlowAgentRun={projectId:run.projectId,nodeId:run.nodeId,requestId:hash(op),
          traceId:run.traceId,spanId:run.spanId,action:'start'}
        let progress:boolean
        if(stage.kind==='agent'){
          const file=beforeEffect()
          if(!run.config.graph||!supportedRefreshAgent(run.config.graph,file,stage))
            throw new AgentRuntimeError('FLOW_REFRESH_SCOPE_UNSUPPORTED','selective-refresh')
          const taskId=admission.taskIds[id]
          if(this.refreshAgentEffects.has(activeKey))throw new AgentRuntimeError('AGENT_TASK_BUSY','selective-refresh')
          this.refreshAgentEffects.set(activeKey,{nodeId:id,taskId,check:beforeEffect})
          try{
            if(continuingHuman&&prior&&resumingHuman){
              const a=this.specialists.assignment({projectId:run.projectId,nodeId:id},run.taskId)
              const proof=verifiedRefreshAgentWait({db:this.db,assets:this.assets,run,file:beforeEffect(),nodeId:id,taskId})
              if(!isRefreshCollaborative(stage)||!a||a.snapshot.taskId!==taskId||!proof.approved||
                proof.gate.gateId!==admission.humanWait?.gateId||proof.gate.waitRevision!==resumingHuman.waitRevision)
                throw new AgentRuntimeError('HUMAN_TASK_REVISION_CONFLICT','selective-refresh')
              const reply=await AsyncLocalStorageProviderSingleton.runWithConfig({},()=>this.specialists.runAssignment({
                ...input,nodeId:id,action:'continue',requestId:taskId,expectedTaskId:taskId,
                expectedWaitRevision:resumingHuman.waitRevision,eventId:taskId+':refresh-resume:'+resumingHuman.waitRevision
              },prior,run.taskId,a.snapshot),true)
              if(reply.task.state!=='completed')throw new AgentRuntimeError(reply.task.code??'FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
              prior.state='completed';prior.outputs=reply.refs
              this.store.save(run)
              beforeEffect()
              await this.publishChild(run,id,reply,controller.signal)
              this.emitTrustedEvent(run,taskId+':completed','agent.completed',run.revision)
              progress=true
            }else{
              const plan=this.compileScopedStage(run,file,stage,taskId,edgeState,admission.initialReviewRound===undefined?undefined:admission.initialReviewRound+1)
              const allEdges=this.routedCanvasEdgeIds(routing.graph,file,edgeState)
              const routedInput={...input,routedInputEdgeIds:this.routedAgentInputEdgeIds(run,stage,routing.graph,file,facts,edgeState,allEdges)}
              progress=await this.dispatchRoutedAgent(run,routedInput,stage,controller.signal,undefined,{
                scopedPlan:plan,requestBudgetBytes:stage.scopedInputs?.requestBudgetBytes,observations:stage.scopedInputs?.observations})
            }
          }finally{this.refreshAgentEffects.delete(activeKey)}
          if(!progress&&!continuingHuman&&isRefreshCollaborative(stage)&&run.state==='waiting'){
            return this.db.transaction(()=>{
              if(this.refreshActor(op,principal,authority,admission.approvedNodeIds,'wave').permission!==admission.authorizationDigest)
                throw new AgentRuntimeError('WORKSPACE_FORBIDDEN','selective-refresh')
              return this.recordHumanRefreshWait(run,id,taskId,authority)
            }).immediate()
          }
        }else if(stage.kind==='human-task'){
          if(admission.approvedNodeIds.length!==1||!supportedRefreshHuman(beforeEffect(),stage))
            throw new AgentRuntimeError('FLOW_REFRESH_SCOPE_UNSUPPORTED','selective-refresh')
          progress=await this.dispatchHumanTask(run,input,stage,routing.graph,facts,edgeState,controller.signal,beforeEffect)
          if(!progress&&!continuingHuman&&run.state==='waiting'){
            return this.db.transaction(()=>{
              if(this.refreshActor(op,principal,authority,admission.approvedNodeIds,'wave').permission!==admission.authorizationDigest)
                throw new AgentRuntimeError('WORKSPACE_FORBIDDEN','selective-refresh')
              return this.recordHumanRefreshWait(run,id,admission.taskIds[id],authority)
            }).immediate()
          }
        }else{
          progress=await this.dispatchCapability(run,input,stage,routing.graph,facts,edgeState,routing.iterations,
            controller.signal,beforeEffect)
        }
        if (!progress)
          throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED', 'selective-refresh')
        const paired=run.config.graph&&textRefreshReview(run.config.graph,stage)
        if(paired){
          const reviewId=paired.nodeId,cycle=run.reviews?.find(r=>r.nodeId===reviewId)
          for(;;){
          const request=admission.taskIds[reviewId]
          if(!request||!cycle||cycle.responsibleNodeId!==id||cycle.state!=='ready'||cycle.round!==(admission.initialReviewRound??0)+(admission.reviewReworks?.length??0)||
            admission.approvedNodeIds.length!==2||admission.selectedNodeIds.length!==1||admission.selectedNodeIds[0]!==reviewId||
            this.reports.forRequest(run.projectId,request))throw new AgentRuntimeError('FLOW_REFRESH_SCOPE_CHANGED','selective-refresh')
          const {child}=this.proveRefreshOutput(run,id,admission.taskIds[id],authority)
          this.professional.verify(run,child,false)
          if(!fitsStepBudget(run,1))throw new AgentRuntimeError('AGENT_BUDGET_EXHAUSTED','selective-refresh')
          const file=beforeEffect()
          run.controlSteps=(run.controlSteps??0)+1;cycle.requestId=request;cycle.state='pending'
          this.store.save(run,false);this.emitTrustedEvent(run,request+':review.started','review.started',run.revision)
          await withSelectiveReviewLease(this.db,run,reviewId,request,beforeEffect,()=>this.publish({
            kind:'review',projectId:run.projectId,nodeId:reviewId,taskId:request,
            semanticRevision:projectSemanticRevision(file),traceId:run.traceId,spanId:run.spanId
          },controller.signal))
          beforeEffect()
          const report=this.reports.forRequest(run.projectId,request)
          assertScopedReviewRecord(run,this.refreshFile(run,authority),this.assets,cycle,report)
          if(!report)throw new AgentRuntimeError('FLOW_REVIEW_NOT_READY','selective-refresh')
          cycle.decision=report.decision;cycle.originalInputs??=report.decision.subjects
          cycle.state=report.decision.passed?'passed':'rejected';this.store.save(run,false)
          this.emitTrustedEvent(run,request+':review.'+cycle.state,'review.'+cycle.state,run.revision)
          if(!report.decision.passed){
            if(paired.review?.rejectPolicy!=='rework')throw new AgentRuntimeError('FLOW_REVIEW_STOPPED','selective-refresh')
            if(cycle.round>=paired.review.maxReworks||admission.quote.maxMinorUnits!==0){
              const code=cycle.round>=paired.review.maxReworks?'FLOW_REVIEW_BUDGET_EXHAUSTED':'FLOW_REFRESH_COST_UNVERIFIED'
              admission.reviewStopReason=code
              this.store.save(run,false)
              throw new AgentRuntimeError(code,'selective-refresh')
            }
            // Both exact ids were confirmed. Only an attested zero-cost operation can
            // retry without new financial consent. Reserve the ordinary retry + new review.
            beforeEffect();this.ensureBudget(run)
            if(!fitsStepBudget(run,2))throw new AgentRuntimeError('AGENT_BUDGET_EXHAUSTED','selective-refresh')
            const prepared=this.db.transaction(()=>{
              const current=beforeEffect(),binding=reviewBinding(current,reviewId)
              if(binding.config.rejectPolicy!=='rework'||binding.config.maxReworks!==paired.review?.maxReworks||
                this.store.byTask(run.projectId,run.taskId)?.revision!==run.revision||
                this.refreshAgentEffects.has(activeKey))throw new AgentRuntimeError('FLOW_REFRESH_SCOPE_CHANGED','selective-refresh')
              assertScopedReviewRecord(run,current,this.assets,cycle,report)
              this.assertRefreshCommandsSettled(run,admission.taskIds)
              const previous=this.specialists.assignment({projectId:run.projectId,nodeId:id},run.taskId)
              if(previous?.state!=='completed'||previous.snapshot.taskId!==child.taskId)
                throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
              const round=cycle.round+1,next=reviewDigest([run.taskId,id,report.decision.reviewId,round])
              const nextReview=selectiveReviewRequest(run,op.operationId,reviewId,round)
              if(this.reports.forRequest(run.projectId,nextReview)||
                this.db.prepare('SELECT 1 FROM flow_agent_tasks WHERE project_id=? AND task_id=?').get(run.projectId,next))
                throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
              const rec=this.specialists.prepareRework({projectId:run.projectId,nodeId:id},run.taskId,child.taskId,next,{
                originalTaskId:previous.snapshot.rework?.originalTaskId??child.taskId,reviewId:report.decision.reviewId,
                reviewNodeId:reviewId,rulesVersion:report.decision.rulesVersion,rejectedOutputs:report.decision.subjects,
                criteria:binding.shape.props.text,feedback:scopedReworkFeedback(report.decision),round
              })
              if(rec.state!=='ready'||!rec.snapshot.effectiveInputPlan)throw new AgentRuntimeError('FLOW_SCOPED_REWORK_PLAN_REQUIRED','selective-refresh')
              admission.reviewReworks=[...(admission.reviewReworks??[]),{reviewRequestId:request,taskId:next}]
              admission.taskIds[id]=next;admission.taskIds[reviewId]=nextReview
              cycle.round=round;cycle.requestId=nextReview;cycle.reworkTaskId=next;cycle.state='human-wait'
              child.taskId=next;child.outputs=[];child.state='waiting';delete child.professionalDelivery
              child.effectiveInputPlan=rec.snapshot.effectiveInputPlan
              run.controlSteps=(run.controlSteps??0)+1;this.store.save(run,false)
              return rec.snapshot
            }).immediate()
            this.emitTrustedEvent(run,prepared.taskId+':rework.created','rework.created',run.revision)
            this.refreshAgentEffects.set(activeKey,{nodeId:id,taskId:prepared.taskId,check:beforeEffect})
            try{
              beforeEffect()
              const reply=await AsyncLocalStorageProviderSingleton.runWithConfig({},()=>this.specialists.run({
                ...input,nodeId:id,action:'start',requestId:prepared.taskId,expectedTaskId:prepared.taskId
              },prepared),true)
              beforeEffect()
              if(reply.task.state!=='completed'||reply.task.taskId!==prepared.taskId)
                throw new AgentRuntimeError(reply.task.code??'FLOW_CHILD_BLOCKED','selective-refresh')
              this.specialists.assertAdoptedAssignment({projectId:run.projectId,nodeId:id},run.taskId,prepared.taskId)
              this.professional.checkRework(run,child)
              await this.publish({projectId:run.projectId,nodeId:id,taskId:prepared.taskId,
                ...(child.publicationInputEdges?{inputEdges:child.publicationInputEdges}:{}),
                semanticRevision:projectSemanticRevision(beforeEffect()),traceId:run.traceId,spanId:run.spanId},controller.signal)
              beforeEffect();child.state='completed';child.outputs=reply.refs;cycle.state='ready';this.store.save(run,false)
            }finally{this.refreshAgentEffects.delete(activeKey)}
            continue
          }
          this.db.transaction(()=>{
            beforeEffect();this.professional.verify(run,child,true)
            this.commitRefreshDelivery(run,id,admission.taskIds[id],authority)
            admission.completed.push({nodeId:reviewId,taskId:request,outputRefs:report.decision.subjects})
            run.stageRefreshRequired=run.stageRefreshRequired!.filter(n=>n!==reviewId)
            this.store.save(run,false)
          }).immediate()
          break
          }
          continue
        }
        this.db
          .transaction(() => {
            if (
              this.refreshActor(op, principal, authority,admission.approvedNodeIds,'wave').permission !==
              admission.authorizationDigest
            )
              throw new AgentRuntimeError('WORKSPACE_FORBIDDEN', 'selective-refresh')
            this.commitRefreshDelivery(run,id,admission.taskIds[id],authority)
          })
          .immediate()
      }
      const result = this.db.transaction(()=>{
        if(this.refreshActor(op,principal,authority,admission.approvedNodeIds,'wave').permission!==admission.authorizationDigest)
          throw new AgentRuntimeError('WORKSPACE_FORBIDDEN','selective-refresh')
        return this.finishSelectiveRefresh(run,op,authority)
      }).immediate()
      return result
    } catch (error) {
      const current = this.store.byTask(run.projectId, run.taskId)
      if (current?.stageRefresh?.operationId === op.operationId) {
        current.stageRefresh.state = 'recovery_required'
        current.state = 'blocked'
        current.code = 'FLOW_REFRESH_RECOVERY_REQUIRED'
        current.paused = true
        current.outputs = []
        this.store.save(current, false)
      }
      throw error
    } finally {
      clearTimeout(timer)
      this.refreshAgentEffects.delete(activeKey)
      this.active.delete(activeKey)
    }
  }

  private ensureBudget(run: CoordinationRun): number {
    const { timing, remainingMs } = sampleCoordinationClock(
      run, run.config.graph?.budgets.maxActiveMs, Date.now(), true
    )
    if (!(remainingMs > 0)) throw new AgentRuntimeError('AGENT_BUDGET_EXHAUSTED', 'coordination')
    Object.assign(run, timing)
    return remainingMs
  }
  private view(run: CoordinationRun, liveChildren = true): FlowAgentView {
    const waitReason = coordinationWaitReason(run)
    return {
      taskId: run.taskId,
      state: run.state,
      waitKind: waitReason === 'human' ? 'human' : null,
      waitReason,
      waitRevision: run.waitRevision,
      paused: run.paused,
      decisions: run.decisions,
      tools: run.children.length,
      code: run.code,
      recovery: run.recovery,
      phase: run.phase,
      children: run.children.map(({ nodeId, taskId, state }) => {
        // ②：capability 子节点无 agent 任务，不就绪态查询 specialist（避免 AGENT_NODE_MISSING）。
        const graphNodes = run.config.graph?.nodes
        const isAgent = !graphNodes || graphNodes.find((node) => node.nodeId === nodeId)?.kind === 'agent'
        const live =
          liveChildren && state === 'ready' && isAgent
            ? this.specialists.inspect({ projectId: run.projectId, nodeId })
            : null
        return { nodeId, taskId, state: live?.taskId === taskId ? live.state : state }
      })
    }
  }
  inspect(input: Identity): FlowAgentView | null {
    this.file(input)
    const run = this.store.latest(input.projectId, input.nodeId)
    if (!run) return null
    if (run.state === 'running' && !this.active.has(taskKey(run))) {
      run.state = 'blocked'
      if(run.stageRefresh){
        run.stageRefresh.state='recovery_required'
        run.code='FLOW_REFRESH_RECOVERY_REQUIRED'
        run.paused=true
        this.store.save(run,false)
      }else{
        run.code = 'AGENT_SESSION_LOST'
        this.store.save(run)
      }
    }
    return this.view(run)
  }
  pause(input: Identity): FlowAgentView | null {
    this.file(input)
    const run = this.store.latest(input.projectId, input.nodeId)
    if (!run || terminal(run)) return run ? this.view(run) : null
    this.assertNoPendingStageRevision(run)
    if(run.stageRefreshRequired?.length)throw new AgentRuntimeError('FLOW_STAGE_REVISION_BUSY','stage-revision')
    run.paused = true
    this.store.save(run, false)
    return this.view(run)
  }
  private dispatchTarget(input: FlowDispatchControl): CoordinationRun {
    this.file(input)
    const run = this.store.latest(input.projectId, input.nodeId)
    if (!run || run.nodeId !== input.nodeId ||
        this.store.owner(run.projectId, run.nodeId) !== run.taskId ||
        run.taskId !== input.expectedTaskId || run.waitRevision !== input.expectedWaitRevision ||
        run.state !== input.expectedState)
      throw new AgentRuntimeError('RESUME_CONFLICT', 'dispatch-control')
    this.assertNoPendingStageRevision(run)
    if(run.stageRefreshRequired?.length)throw new AgentRuntimeError('FLOW_STAGE_REVISION_BUSY','stage-revision')
    if (run.state === 'running' && !this.active.has(taskKey(run)))
      throw new AgentRuntimeError('AGENT_SESSION_LOST', 'dispatch-control')
    return run
  }
  controlDispatch(input: FlowDispatchControl): FlowAgentView {
    const run = this.dispatchTarget(input)
    const paused = input.action === 'pause'
    if (run.paused !== paused) {
      run.paused = paused
      this.store.save(run, false)
    }
    return this.view(run)
  }
  stop(input: FlowAgentStop): FlowAgentView | null {
    this.file(input)
    const run = this.store.latest(input.projectId, input.nodeId)
    const controller = run ? this.active.get(taskKey(run)) : undefined
    if (
      input.expectedRequestId !== undefined &&
      (!controller || this.activeRequests.get(controller) !== input.expectedRequestId)
    ) return null
    if (!run || terminal(run)) return run ? this.view(run) : null
    this.assertNoPendingStageRevision(run)
    if(run.stageRefreshRequired?.length)throw new AgentRuntimeError('FLOW_STAGE_REVISION_BUSY','stage-revision')
    const wasActive = !!controller
    run.state = 'cancelled'
    run.code = 'AGENT_CANCELLED'
    let failure: unknown
    const attempt = (action: () => void): void => {
      try {
        action()
      } catch (error) {
        failure ??= error
      }
    }
    // Same commit: stopping this parent revokes its exact child waits before a stale
    // approval can return from the desktop. Independent runs of the same node are untouched.
    const revoked = this.db.transaction(() => {
      this.store.save(run)
      return cancelCoordinatorCompositeWaits(this.db, run.projectId, run.taskId)
    }).immediate()
    attempt(() => controller?.abort())
    for (const child of revoked) {
      attempt(() => emitGatewayEvent(
        'composite.run.cancelled',
        '父流程停止，节点流待办已撤回',
        { traceId: child.id, spanId: newSpanId(), projectId: child.projectId,
          ...(child.instanceNodeId ? { nodeId: child.instanceNodeId } : {}) },
        { phase: 'step', attributes: { code: 'COMPOSITE_WAIT_REVOKED', capabilityId: child.capabilityId,
          capabilityVersion: child.capabilityVersion, ...(child.parentRunId ? { parentRunId: child.parentRunId } : {}) } }
      ))
    }
    for (const review of run.reviews ?? [])
      attempt(() => this.cancelReview?.(run.projectId, review.nodeId, review.requestId))
    for (const child of run.children.filter(
      (c) => !['completed', 'cancelled', 'failed'].includes(c.state)
    )) {
      attempt(() => {
        const kind = run.config.graph?.nodes.find((node) => node.nodeId === child.nodeId)?.kind
        if (kind === 'capability') {
          stopAgentVideos(this.db, run.projectId, child.taskId)
          child.state = 'cancelled'
          return
        }
        if (kind === 'human-task') {
          child.state = 'cancelled'
          return
        }
        const saved = this.specialists.inspect({ projectId: run.projectId, nodeId: child.nodeId })
        // A completed worker task is not a collected rework. A stop during publication
        // must not convert a still-pending candidate into a completed business child.
        if (run.reviews?.some((cycle) => cycle.state === 'human-wait' &&
            cycle.reworkTaskId === child.taskId && cycle.responsibleNodeId === child.nodeId) &&
            saved?.taskId === child.taskId && saved.state === 'completed') {
          child.state = 'cancelled'
          return
        }
        if (saved?.taskId === child.taskId && saved.state === 'completed') {
          const assignment = this.specialists.assignment(
            { projectId: run.projectId, nodeId: child.nodeId },
            run.taskId
          )
          child.state = 'completed'
          child.outputs = assignment?.outputRefs ?? []
        } else if (saved?.taskId === child.taskId) {
          this.specialists.stop({ projectId: run.projectId, nodeId: child.nodeId })
          child.state = 'cancelled'
        }
      })
      if (!['completed', 'cancelled', 'failed'].includes(child.state)) child.state = 'cancelled'
    }
    attempt(() => this.store.save(run))
    attempt(() => {
      if (run.stateConfig.transitions.some((edge) => edge.from === run.phase && edge.event === 'flow.stopped')) {
        this.emitTrustedEvent(run, `${run.taskId}:stopped`, 'flow.stopped', run.revision)
      }
    })
    attempt(() => this.store.release(run))
    attempt(() => this.emitCoordinationTerminal(run, 'cancelled', {
      projectId: run.projectId,
      nodeId: run.nodeId,
      taskId: run.taskId,
      traceId: run.traceId,
      spanId: run.spanId
    }, { code: 'AGENT_CANCELLED' }, wasActive))
    if (failure) throw failure
    return this.view(run)
  }
  private bind(input: FlowAgentRun,method?:TrustedMethodStart): CoordinationRun {
    if(!method)return this.bindSaved(input,this.file(input))
    const binding=method.binding
    if(!binding)throw new AgentRuntimeError('FLOW_METHOD_CANVAS_MISSING','definition')
    // Lock spans exact saved-file recheck and durable coordinator/scope creation.
    // No model dispatch or await occurs while this lock is held.
    const run=withPinnedMethodProject(input.projectId,binding.graphVersion,(file)=>{
      if(!this.isActive(input.projectId))throw new AgentRuntimeError('FLOW_CANVAS_DIVERGED','definition')
      const current=selectReusableMethod(this.db,file,method.selector)
      if(current.coordinatorNodeId!==binding.coordinatorNodeId||current.buildId!==binding.buildId)
        throw new AgentRuntimeError('FLOW_CANVAS_DIVERGED','definition')
      return this.bindSaved(input,file,method)
    })
    if(!run)throw new AgentRuntimeError('FLOW_CANVAS_DIVERGED','definition')
    return run
  }
  private bindSaved(input: FlowAgentRun,file:ProjectFile,method?:TrustedMethodStart): CoordinationRun {
    const root = shape(file, input.nodeId)
    const config = AgentNodeConfigSchema.parse(JSON.parse(root.props.config))
    const fixedOrder = config.executionMode === 'fixed-order'
    const graphMode = config.executionMode === 'graph'
    const canvasVersion = graphMode ? graphCanvasVersion(this.db, file, input.nodeId) : undefined
    if (canvasVersion?.diverged)
      throw new AgentRuntimeError('FLOW_CANVAS_DIVERGED', 'definition')
    if (
      root.props.nodeType !== 'agent' ||
      config.role !== 'coordinator' ||
      !root.props.text.trim() ||
      // AF-01/O4-P3：固定顺序与图模式由规则推进，主控不需要决策模型；旧模式仍要求模型。
      (!fixedOrder && !graphMode && !config.modelDefinitionId)
    )
      throw new AgentRuntimeError('FLOW_COORDINATOR_CONFIG_INVALID', 'admission')
    if (
      !config.tools.some((t) => t.id === 'agent.dispatch' && t.version === '1') ||
      config.tools.some(
        (t) => !['agent.dispatch', 'review.execute'].includes(t.id) || t.version !== '1'
      ) ||
      config.skills.length
    )
      throw new AgentRuntimeError('AGENT_TOOL_UNSUPPORTED', 'admission')
    if (
      !config.allowedNodeIds.length ||
      new Set(config.allowedNodeIds).size !== config.allowedNodeIds.length
    )
      throw new AgentRuntimeError('FLOW_COORDINATOR_SCOPE_INVALID', 'scope')
    const controls = new Set([input.nodeId])
    const reviewIds = config.allowedNodeIds.filter(
      (id) => shape(file, id).props.nodeType === 'ai-review'
    )
    if (graphMode) this.professional.admit(config.graph!, file, input.nodeId)
    const scoped = config.graph?.inputProtocol === 'scoped-v2'
    const privateTools = new Set(scoped ? config.graph!.nodes.filter((node) => node.toolOf)
      .map((node) => node.nodeId) : [])
    if (scoped) {
      const graph = config.graph!
      if (scopedGraphIssues(graph).length)
        throw new AgentRuntimeError('FLOW_SCOPED_GRAPH_INVALID', 'admission')
      assertScopedReviewBindings(file, graph)
    }
    const childIds = config.allowedNodeIds.filter((id) => !reviewIds.includes(id) && !privateTools.has(id))
    for (const id of privateTools) {
      if (shape(file, id).props.nodeType === 'agent' || reviewIds.includes(id))
        throw new AgentRuntimeError('FLOW_INPUT_TOOL_SCOPE_INVALID', 'admission')
      controls.add(id)
    }
    if (
      !childIds.length ||
      (reviewIds.length &&
        !config.tools.some((tool) => tool.id === 'review.execute' && tool.version === '1'))
    )
      throw new AgentRuntimeError('FLOW_COORDINATOR_SCOPE_INVALID', 'scope')
    for (const id of reviewIds) controls.add(id)
    const reservedControls = new Set([...controls, ...childIds])
    for (const id of childIds) {
      const child = shape(file, id)
      const graphNode = graphMode ? config.graph!.nodes.find((node) => node.nodeId === id) : undefined
      // ②：capability/human-task 子节点非 agent specialist（处理器/纯人工），跳过 agent 契约校验。
      if (graphNode?.kind === 'capability' || graphNode?.kind === 'human-task') {
        if (child.props.nodeType === 'agent' || id === input.nodeId)
          throw new AgentRuntimeError('FLOW_COORDINATOR_SCOPE_INVALID', 'scope')
        controls.add(id)
        continue
      }
      const cfg = AgentNodeConfigSchema.parse(JSON.parse(child.props.config))
      if (child.props.nodeType !== 'agent' || cfg.role !== 'specialist' || id === input.nodeId)
        throw new AgentRuntimeError('FLOW_COORDINATOR_SCOPE_INVALID', 'scope')
      if (graphNode?.professional) this.professional.checkSkills(graphNode, cfg)
      if (scoped && (!graphNode?.allowedNodeIds ||
          graphNode.allowedNodeIds.length !== cfg.allowedNodeIds.length ||
          cfg.allowedNodeIds.some((targetId) => !graphNode.allowedNodeIds!.includes(targetId))))
        throw new AgentRuntimeError('FLOW_INPUT_TOOL_SCOPE_INVALID', 'admission')
      for (const target of cfg.allowedNodeIds) {
        // BL-11：graph 模式下控制关系由 FlowGraph 拓扑决定；agent 的 legacy
        // allowedNodeIds 只作兼容声明，不再与图节点争用控制权。
        if (!graphMode && reservedControls.has(target))
          throw new AgentRuntimeError('FLOW_CONTROL_OCCUPIED', 'scope')
        controls.add(target)
      }
      controls.add(id)
      const task = this.specialists.inspect({ projectId: input.projectId, nodeId: id })
      if (task && !['completed', 'cancelled', 'failed'].includes(task.state))
        throw new AgentRuntimeError('AGENT_TASK_OCCUPIED', 'scope')
    }
    // AF-01：固定顺序模式要求每个专业子节点恰好被一个声明阶段承载；
    // 要求人工采用的阶段必须由人机协作子节点承载（纯自主节点无法产生人工决定）。
    if (fixedOrder) {
      const stages = config.stages!
      const stageByNode = new Map(stages.map((stage) => [stage.nodeId, stage]))
      if (stages.length !== childIds.length || childIds.some((id) => !stageByNode.has(id)))
        throw new AgentRuntimeError('FLOW_STAGE_SCOPE_INVALID', 'scope')
      for (const id of childIds) {
        const stage = stageByNode.get(id)!
        if (!stage.requireHumanDecision) continue
        const childConfig = AgentNodeConfigSchema.parse(JSON.parse(shape(file, id).props.config))
        if (childConfig.interactionMode !== 'collaborative')
          throw new AgentRuntimeError('FLOW_STAGE_HUMAN_MODE_REQUIRED', 'scope')
      }
    }
    // O4-P3/②/⑥：图模式支持 agent + capability + human-task + review 节点路由；
    // 图节点承载必须与子节点+审核节点一一对应；路由只认交付事实（见 graphStep）。
    if (graphMode) {
      const graph = config.graph!
      // BL-05：与 validateFlowGraph 同一种类白名单（校验即准入）。
      if (graph.nodes.some((node) => !isDispatchableFlowNodeKind(node.kind)))
        throw new AgentRuntimeError('FLOW_GRAPH_NODE_KIND_UNSUPPORTED', 'scope')
      const graphNodeIds = new Set(graph.nodes.map((node) => node.nodeId))
      const scopeIds = [...childIds, ...reviewIds, ...privateTools]
      if (graphNodeIds.size !== scopeIds.length || scopeIds.some((id) => !graphNodeIds.has(id)))
        throw new AgentRuntimeError('FLOW_GRAPH_SCOPE_INVALID', 'scope')
      const reviewGraphNodeIds = new Set(
        graph.nodes.filter((node) => node.kind === 'review').map((node) => node.nodeId)
      )
      if (reviewIds.some((id) => !reviewGraphNodeIds.has(id)))
        throw new AgentRuntimeError('FLOW_GRAPH_SCOPE_INVALID', 'scope')
    }
    const states = config.relations.filter(
      (r) =>
        r.kind === 'observes' &&
        r.sourceNodeId === input.nodeId &&
        shape(file, r.targetNodeId).props.nodeType === 'state-machine'
    )
    if (states.length !== 1) throw new AgentRuntimeError('FLOW_STATE_REQUIRED', 'scope')
    const stateNodeId = states[0].targetNodeId
    const stateConfig = StateMachineNodeConfigSchema.parse(
      JSON.parse(shape(file, stateNodeId).props.config)
    )
    controls.add(stateNodeId)
    const reviews = bindCoordinatorReviews(file, reviewIds, childIds, controls, input.requestId)
    const scopeIds = [
      ...new Set([
        ...controls,
        ...file.edges.filter((e) => controls.has(e.to.nodeId)).map((e) => e.from.nodeId)
      ])
    ]

    const usesProjectContext =
      (config.stages ?? []).some((stage) => Boolean(stage.inputs?.projectContext)) ||
      (config.graph?.nodes ?? []).some((node) => Boolean(node.inputs?.projectContext))
    const run: CoordinationRun = {
      projectId: input.projectId,
      nodeId: input.nodeId,
      taskId: input.requestId,
      startDigest: coordinationStartDigest(methodStartDigestInput(input,method)),
      goal: root.props.text,
      config,
      stateNodeId,
      stateConfig,
      scopeIds,
      scopeRevision: scopeRevision(file, scopeIds),
      sourceGraph: canvasVersion?.sourceGraph,
      childIds,
      reviews,
      controlSteps: 0,
      state: 'running',
      phase: stateConfig.initialState,
      revision: 0,
      waitRevision: 0,
      decisions: 0,
      paused: false,
      ...(usesProjectContext
        ? { projectContextSnapshot: captureProjectCreativeContext(input.projectId) }
        : {}),
      children: [],
      outputs: [],
      traceId: input.traceId,
      spanId: input.spanId,
      ...startCoordinationClock(graphMode ? config.graph!.budgets : undefined, Date.now())
    }
    this.store.create(run, [...controls])
    return run
  }
  private reply(run: CoordinationRun, historicalReplay = false): FlowAgentReply {
    if (run.state === 'completed') this.assertExitReceipt(run)
    const versions =
      run.state === 'completed' ? this.assets.resolveInputs(run.projectId, run.outputs) : []
    const outputs = agentReplyOutputProjection(
      run.outputs,
      versions.map((version) => version.value)
    )
    return {
      task: this.view(run, !historicalReplay),
      refs: run.state === 'completed' ? run.outputs : [],
      outputs,
      ...(historicalReplay ? { historicalReplay: true } : {})
    }
  }
  private adoptionPreview(run:CoordinationRun,input:AdoptionQuery):AdoptionPreview {
    if (run.taskId!==input.expectedTaskId || run.waitRevision!==input.expectedWaitRevision ||
        run.code!=='HUMAN_ADOPTION_REQUIRED' || run.paused || run.state!=='waiting' ||
        this.store.owner(run.projectId,run.nodeId)!==run.taskId)
      throw new AgentRuntimeError('FLOW_ADOPTION_RECHECK_REQUIRED','adoption')
    this.check(run)
    const pending=run.children.filter(c=>c.adoptionPending)
    const child=pending[0]
    if(pending.length!==1 || !child || child.state!=='waiting' ||
        run.children.filter(c=>c.taskId===child.taskId).length!==1 || run.children.findLast(c=>c.nodeId===child.nodeId)!==child ||
        this.store.owner(run.projectId,child.nodeId)!==run.taskId ||
        !child.outputs.length || new Set(child.outputs.map(canonicalFlowJson)).size!==child.outputs.length)
      throw new AgentRuntimeError('FLOW_ADOPTION_RECHECK_REQUIRED','adoption')
    const versions=this.assets.resolveInputs(run.projectId,child.outputs)
    if (versions.some(v=>v.value.kind==='video' && !v.value.contentSha256))
      throw new AgentRuntimeError('FLOW_ADOPTION_RECHECK_REQUIRED','adoption')
    const binding:AdoptionPreview['binding']={
      projectId:run.projectId, coordinatorNodeId:run.nodeId,parentTaskId:run.taskId,
      waitRevision:run.waitRevision,childNodeId:child.nodeId,childTaskId:child.taskId,
      round:child.round??1,reworkRound:run.reworkRound??0,scopeRevision:run.scopeRevision,
      candidates:versions.map(v=>({ref:v.ref,digest:v.digest})),
      downstream:(run.config.graph?.edges??[]).filter(e=>e.from.nodeId===child.nodeId).map(e=>e.to.nodeId)
    }
    return {binding,values:versions.map(v=>v.value),digest:createHash('sha256').update(canonicalFlowJson(binding)).digest('hex')}
  }
  previewAdoption(raw:AdoptionQuery):AdoptionPreview {
    const input=AdoptionQuerySchema.parse(raw)
    this.file(input)
    const run=this.store.latest(input.projectId,input.nodeId)
    if(!run) throw new AgentRuntimeError('FLOW_ADOPTION_RECHECK_REQUIRED','adoption')
    return this.adoptionPreview(run,input)
  }
  continuationReceipt(input:FlowAgentRun):FlowAgentReply|null {
    this.file(input)
    if(input.action!=='continue') return null
    const frozen=this.store.continuation(this.store.latest(input.projectId,input.nodeId),input,coordinationResumeDigest(input))
    if(!frozen)return null
    if(frozen.phase!=='returned') {
      const run=this.store.byTask(input.projectId,input.expectedTaskId!)
      if(run && this.active.has(taskKey(run)))throw new AgentRuntimeError('AGENT_TASK_BUSY','coordination')
      throw new AgentRuntimeError('FLOW_CONTINUATION_RESULT_UNKNOWN','receipt')
    }
    const task=frozen.task
    return {task:{...task,code:task.code,paused:task.paused,waitReason:task.waitReason,phase:task.phase,
      children:task.children,recovery:task.recovery},refs:frozen.refs,
      outputs:agentReplyOutputProjection(frozen.refs,this.assets.resolveInputs(input.projectId,frozen.refs).map(v=>v.value)),
      historicalReplay:true}
  }
  private sealReply(input:FlowAgentRun,reply:FlowAgentReply,resumeDigest:string|undefined):FlowAgentReply {
    if(resumeDigest) {
      try {this.store.sealContinuation(input,resumeDigest,reply)}
      catch {throw new AgentRuntimeError('FLOW_CONTINUATION_RESULT_UNKNOWN','receipt')}
    }
    return reply
  }
  /** Main-only method start: no confirmation flags or material/approval can be
   * imported. Prior intent replays its pinned historical run, not a new graph. */
  async runMethod(raw:unknown):Promise<FlowAgentReply> {
    const {projectId,requestId,traceId,spanId,...selector}=MethodStartSchema.parse(raw)
    if(!this.isActive(projectId))throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE','definition')
    const stored=this.store.byTask(projectId,requestId)
    const selected = selector.coordinatorNodeId ?? stored?.nodeId
    const file=selected?null:readStageRevisionProject(projectId)
    const nodeId=selected??(file?selectReusableMethod(this.db,file,selector).coordinatorNodeId:null)
    if(!nodeId)throw new AgentRuntimeError('FLOW_CANVAS_DIVERGED','definition')
    return this.runMethodOnCanvas({projectId,nodeId,requestId,traceId,spanId,action:'start'},selector)
  }
  /** Trusted transport supplies the actual authenticated principal through the
   * exact ordinary request, not an identity or approval inherited from a package. */
  async runMethodOnCanvas(run:unknown, exact:unknown):Promise<FlowAgentReply> {
    const input=FlowAgentRunSchema.parse(run), selector=MethodSelectionSchema.parse(exact)
    if(input.action!=='start'||(selector.coordinatorNodeId && selector.coordinatorNodeId!==input.nodeId))
      throw new AgentRuntimeError('INVALID_INPUT','definition')
    if(!this.isActive(input.projectId))throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE','definition')
    if(!isStageWorkspaceEnabled(this.db,input.projectId))throw new AgentRuntimeError('WORKSPACE_DISABLED','definition')
    const prior=this.store.byTask(input.projectId,input.requestId)
    let binding:ReusableMethodBinding|undefined
    if(!prior){
      const file=readStageRevisionProject(input.projectId)
      if(!file)throw new AgentRuntimeError('FLOW_CANVAS_DIVERGED','definition')
      binding=selectReusableMethod(this.db,file,{...selector,coordinatorNodeId:input.nodeId})
      if(binding.coordinatorNodeId!==input.nodeId)throw new AgentRuntimeError('FLOW_METHOD_CANVAS_MISSING','definition')
    }
    return this.runOwned(input,{selector:{...selector,coordinatorNodeId:input.nodeId},binding})
  }
  async run(raw: unknown): Promise<FlowAgentReply> {
    return this.runOwned(raw)
  }
  private async runOwned(raw: unknown,method?:TrustedMethodStart): Promise<FlowAgentReply> {
    const input = FlowAgentRunSchema.parse(raw)
    if(!method)this.file(input)
    else if(!this.isActive(input.projectId))throw new AgentRuntimeError('FLOW_PROJECT_INACTIVE','definition')
    let run = this.store.latest(input.projectId, input.nodeId)
    if(run){this.assertNoPendingStageRevision(run);if(run.stageRefreshRequired?.length)throw new AgentRuntimeError('FLOW_STAGE_REVISION_BUSY','stage-revision')}
    if (input.action === 'reconcile' || input.action === 'restore') return this.recover(input)
    if (input.action === 'start') {
      // A retry can refer to any earlier run, even while the next run is occupied.
      const prior = this.store.byTask(input.projectId, input.requestId)
      const disposition = classifyCoordinationStart(methodStartDigestInput(input,method), prior, run?.taskId)
      if (disposition === 'conflict') throw new AgentRuntimeError('REQUEST_ID_CONFLICT', 'admission')
      if (prior) {
        if (disposition === 'historical') return this.reply(prior, true)
        if (terminal(prior)) this.store.release(prior)
        return this.reply(prior)
      }
      if (run && !terminal(run)) throw new AgentRuntimeError('AGENT_TASK_OCCUPIED', 'admission')
    }
    const resumeDigest = input.action === 'continue' ? coordinationResumeDigest(input) : undefined
    if (input.action === 'continue') {
      const replay=this.continuationReceipt(input)
      if(replay)return replay
      if (
        !run ||
        run.state !== 'waiting' ||
        run.taskId !== input.expectedTaskId ||
        run.waitRevision !== input.expectedWaitRevision
      )
        throw new AgentRuntimeError('RESUME_CONFLICT', 'resume')
      if (input.dispatchResume && (this.store.owner(run.projectId, run.nodeId) !== run.taskId ||
          !isDispatchOnlyWait(run, this.store.lastEvent(run))))
        throw new AgentRuntimeError('FLOW_DISPATCH_REQUIRES_RECHECK', 'dispatch-control')
      const file = this.check(run)
      const clock=sampleCoordinationClock(run,run.config.graph?.budgets.maxActiveMs,Date.now(),true)
      if(clock.remainingMs<=0) {
        const expired=run
        this.db.transaction(()=>{
          Object.assign(expired,clock.timing)
          expired.state='failed';expired.code='AGENT_BUDGET_EXHAUSTED'
          if(expired.stateConfig.transitions.some(e=>e.from===expired.phase && e.event==='flow.failed'))
            this.store.event(expired,expired.taskId+':failed:'+expired.revision,'flow.failed',expired.revision)
          this.store.save(expired);this.store.release(expired)
        }).immediate()
        this.emitCoordinationTerminal(expired,'failed',{projectId:expired.projectId,nodeId:expired.nodeId,
          taskId:expired.taskId,traceId:input.traceId,spanId:input.spanId},{code:expired.code})
        throw new AgentRuntimeError('AGENT_BUDGET_EXHAUSTED','coordination')
      }
      if(run.code==='HUMAN_ADOPTION_REQUIRED') {
        if(!input.humanConfirmed || !input.adoptionDigest)
          throw new AgentRuntimeError('HUMAN_CONFIRMATION_REQUIRED','adoption')
        if(this.adoptionPreview(run,{...input,expectedTaskId:run.taskId,expectedWaitRevision:run.waitRevision}).digest!==input.adoptionDigest)
          throw new AgentRuntimeError('FLOW_ADOPTION_RECHECK_REQUIRED','adoption')
      } else if(input.adoptionDigest)throw new AgentRuntimeError('FLOW_ADOPTION_RECHECK_REQUIRED','adoption')
      // Reject a stale assignment before consuming the parent's event id or wait revision.
      let boundHumanWaits=0,unsubmittedHumanWaits=0
      const waitingChildren=run.children.filter(c=>c.state==='waiting')
      for (const child of run.children) {
        if (child.state !== 'waiting' || !run.config.graph?.nodes.some((node) =>
          node.nodeId === child.nodeId && node.kind === 'human-task'
        )) continue
        const meta = shape(file, child.nodeId).meta
        const binding=this.store.ownedHumanWait(run,child.nodeId,meta)
        if (binding?.taskId !== child.taskId)
          throw new AgentRuntimeError('HUMAN_TASK_REVISION_CONFLICT', 'resume')
        boundHumanWaits++
        if(!hasBoundHumanSubmission(meta,binding))unsubmittedHumanWaits++
      }
      // Ordinary polling of a pending todo is read-only; a window marker cannot create a decision.
      if(waitingChildren.length && boundHumanWaits===waitingChildren.length &&
          unsubmittedHumanWaits===boundHumanWaits && !input.contextMaterial && !input.dispatchResume && !input.adoptionDigest)
        return this.reply(run)
      if(run.code!=='HUMAN_ADOPTION_REQUIRED'&&!input.contextMaterial&&!input.dispatchResume) {
        let unresolvedGates=0
        for(const child of waitingChildren) {
          const kind=run.config.graph?.nodes.find(n=>n.nodeId===child.nodeId)?.kind??'agent'
          if(kind!=='agent'||run.reviews?.some(r=>r.responsibleNodeId===child.nodeId&&r.state==='human-wait'))continue
          const current=this.specialists.inspect({projectId:run.projectId,nodeId:child.nodeId})
          if(current?.state==='waiting'&&current.humanGate&&!this.specialists.hasHumanSubmission(
            {projectId:run.projectId,nodeId:child.nodeId},child.taskId,current.waitRevision))
            unresolvedGates++
        }
        // A distinct completed/decided sibling may be collected without approving anyone else.
        if(unresolvedGates>0&&unresolvedGates===waitingChildren.length)
          throw new AgentRuntimeError('HUMAN_DECISION_REQUIRED','resume')
      }
      if (run.code === 'FLOW_CONTEXT_OVER_BUDGET' && !input.humanConfirmed)
        throw new AgentRuntimeError('HUMAN_CONFIRMATION_REQUIRED', 'resume')
      const waitingStage = run.contextWaitStageKey
      if (input.contextMaterial && (run.code !== 'FLOW_CONTEXT_OVER_BUDGET' || !waitingStage))
        throw new AgentRuntimeError('FLOW_CONTEXT_MATERIAL_UNEXPECTED', 'resume')
      // Refuse before consuming the event ID, transitioning state, or starting a command.
      // Rejected edits can be corrected on exactly the same human wait after a restart.
      if (input.contextMaterial && run.contextWaitLimitBytes !== undefined) {
        const waiting = run
        const material = input.contextMaterial
        const limit = run.contextWaitLimitBytes
        this.db.transaction(() => {
          const retained = waiting.contextWaitRetainedBytes ?? this.previousMaterialReservation(waiting, file)
          if (contextMaterialBudget(material, retained, limit).exceeded)
            throw new AgentRuntimeError('FLOW_CONTEXT_OVER_BUDGET', 'graph-context')
        })()
      }
    } else run = this.bind(input,method)
    const fixed = run!
    if (this.active.has(taskKey(fixed)))
      throw new AgentRuntimeError('AGENT_TASK_BUSY', 'coordination')
    const controller = new AbortController()
    this.active.set(taskKey(fixed), controller)
    this.activeRequests.set(controller, input.requestId)
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    let eventAdmitted=false
    const context = {
      projectId: fixed.projectId,
      nodeId: fixed.nodeId,
      taskId: fixed.taskId,
      traceId: input.traceId,
      spanId: input.spanId
    }
    emitGatewayEvent('agent.coordination.started', '主 Agent 协调开始', context, {
      attributes: input.action === 'continue' ? { resumesTraceId: fixed.traceId } : {}
    })
    try {
      const remainingMs = this.ensureBudget(fixed)
      deadlineTimer = setTimeout(
        () => controller.abort(new AgentRuntimeError('AGENT_BUDGET_EXHAUSTED', 'coordination')),
        remainingMs
      )
      deadlineTimer.unref()
      const event = input.action === 'start' ? 'flow.started' : 'human.continue'
      const actorSource = input.humanConfirmed || input.runOrigin !== 'external'
        ? `user:${fixed.config.humanRole ?? 'owner'}` as const
        : input.externalClientId
          ? `agent:external:${input.externalClientId}` as const
          : 'agent:external'
      const eventId=input.eventId??`${fixed.taskId}:start`
      const eventRevision=fixed.revision
      let adoptedEvent:string|undefined
      if(input.adoptionDigest) {
        this.db.transaction(()=>{
          const latest=this.store.latest(input.projectId,input.nodeId)
          if(!latest || latest.taskId!==fixed.taskId || latest.revision!==eventRevision ||
              this.adoptionPreview(latest,{...input,expectedTaskId:input.expectedTaskId!,expectedWaitRevision:input.expectedWaitRevision!}).digest!==input.adoptionDigest)
            throw new AgentRuntimeError('FLOW_ADOPTION_RECHECK_REQUIRED','adoption')
          const chosen=fixed.children.find(c=>c.adoptionPending)!
          chosen.adoptionDecision={eventId,digest:input.adoptionDigest!,waitRevision:fixed.waitRevision}
          chosen.state='completed';chosen.humanDecided=true;delete chosen.adoptionPending
          fixed.code=undefined
          this.store.event(fixed,eventId,event,eventRevision,actorSource,input.expectedWaitRevision,resumeDigest)
          adoptedEvent=chosen.taskId+':adopted'
          this.store.event(fixed,adoptedEvent,'agent.completed',fixed.revision,'agent:'+chosen.nodeId as `agent:${string}`)
        }).immediate()
        eventAdmitted=true
      }
      this.emitTrustedEvent(fixed,eventId,event,eventRevision,actorSource,
        input.action==='continue'?input.expectedWaitRevision:undefined,resumeDigest)
      eventAdmitted=true
      if(adoptedEvent) this.emitTrustedEvent(fixed,adoptedEvent,'agent.completed',eventRevision+1)
      fixed.state = 'running'
      if (fixed.code === 'FLOW_CONTEXT_OVER_BUDGET') fixed.code = undefined
      fixed.paused = false
      fixed.traceId = input.traceId
      fixed.spanId = input.spanId
      this.store.save(fixed, false)
      // AF-01/O4-P3：固定顺序与图模式不调用主控模型；旧模式保持原有模型协调语义。
      const ruleDriven =
        fixed.config.executionMode === 'fixed-order' || fixed.config.executionMode === 'graph'
      const model = ruleDriven
        ? null
        : await this.model({ ...fixed, agentNodeId: fixed.nodeId }, controller.signal)
      if (!ruleDriven && !model!.coordinate)
        throw new AgentRuntimeError('AGENT_TOOL_UNSUPPORTED', 'coordination')
      const Graph = Annotation.Root({
        again: Annotation<boolean>({ reducer: (_, value) => value, default: () => true })
      })
      const graph = new StateGraph(Graph)
        .addNode('coordinate', async () => ({
          again: await this.step(fixed, input, model, controller.signal)
        }))
        .addEdge(START, 'coordinate')
        .addConditionalEdges('coordinate', (state) => (state.again ? 'coordinate' : END))
        .compile()
      await graph.invoke({}, { recursionLimit: 130 })
      const current = this.store.byTask(fixed.projectId, fixed.taskId)!
      if (controller.signal.aborted && current.state !== 'cancelled') {
        const code = controller.signal.reason instanceof AgentRuntimeError
          ? controller.signal.reason.code
          : 'AGENT_BUDGET_EXHAUSTED'
        current.state = 'failed'
        current.code = code
        if (current.stateConfig.transitions.some((edge) => edge.from === current.phase && edge.event === 'flow.failed')) {
          this.emitTrustedEvent(current, `${current.taskId}:failed:${current.revision}`, 'flow.failed', current.revision)
        }
        this.store.save(current)
        this.store.release(current)
        this.emitCoordinationTerminal(current, 'failed', context, { code })
        return this.sealReply(input,this.reply(current),resumeDigest)
      }
      if (terminal(current)) this.store.release(current)
      this.emitCoordinationTerminal(
        current,
        current.state === 'cancelled' ? 'cancelled' : current.state === 'failed' ? 'failed' : 'completed',
        context,
        { code: current.code }
      )
      return this.sealReply(input,this.reply(current),resumeDigest)
    } catch (error) {
      if(error instanceof AgentRuntimeError && error.code==='FLOW_CONTINUATION_RESULT_UNKNOWN')throw error
      if(!eventAdmitted && input.adoptionDigest)throw error
      const current = this.store.byTask(fixed.projectId, fixed.taskId)!
      if (current.state !== 'cancelled') {
        const abortCode = controller.signal.aborted && controller.signal.reason instanceof AgentRuntimeError
          ? controller.signal.reason.code
          : undefined
        const code = abortCode ?? (error instanceof AgentRuntimeError ? error.code : 'FLOW_COORDINATION_FAILED')
        current.state = code === 'AGENT_BUDGET_EXHAUSTED' ? 'failed' : 'blocked'
        current.code = code
        if (current.stateConfig.transitions.some((edge) => edge.from === current.phase && edge.event === 'flow.failed')) {
          this.emitTrustedEvent(current, `${current.taskId}:failed:${current.revision}`, 'flow.failed', current.revision)
        }
        this.store.save(current)
        if (current.state === 'failed') this.store.release(current)
      }
      this.emitCoordinationTerminal(
        current,
        current.state === 'cancelled' ? 'cancelled' : 'failed',
        context,
        { phase: 'coordination', code: current.code }
      )
      if (current.state === 'cancelled') return this.sealReply(input,this.reply(current),resumeDigest)
      throw error
    } finally {
      clearTimeout(deadlineTimer)
      this.active.delete(taskKey(fixed))
      this.terminalEvents.delete(taskKey(fixed))
    }
  }
  private async step(
    run: CoordinationRun,
    input: FlowAgentRun,
    model: AgentModelPort | null,
    signal: AbortSignal
  ): Promise<boolean> {
    const stored = this.store.byTask(run.projectId, run.taskId)!
    if (signal.aborted || stored.state === 'cancelled') return false
    this.ensureBudget(run)
    this.check(run)
    if (stored.paused) return this.wait(run, 'flow.paused')
    // A restored legacy child with no adoption must not become a routing fact.
    this.assertAdoptedChildren(run)
    if (run.config.graph?.inputProtocol === 'scoped-v2' &&
        run.children.some((child) => !child.effectiveInputPlan))
      throw new AgentRuntimeError('FLOW_SCOPED_PLAN_REQUIRED', 'assignment-recovery')
    this.checkProfessionalDeliveries(run, false)
    const control = await this.reviews.step(run, signal)
    if (control === 'again') return true
    const pendingChildren = run.children.filter(
      (c) =>
        c.state === 'waiting' &&
        !run.reviews?.some(
          (review) => review.responsibleNodeId === c.nodeId && review.state === 'human-wait'
        ) &&
        // ②：capability/human-task 图节点由 graphStep 直接执行/停等，不走 agent 停等续跑。
        (run.config.graph?.nodes.find((node) => node.nodeId === c.nodeId)?.kind ?? 'agent') ===
          'agent'
    )
    let pendingWait = false
    let pendingProgress = false
    let pendingFailure: unknown
    for (const pending of pendingChildren) {
      try {
        const state = this.specialists.inspect({ projectId: run.projectId, nodeId: pending.nodeId })
        if (state?.taskId !== pending.taskId) {
          const revised = this.specialists.assignment(
            { projectId: run.projectId, nodeId: pending.nodeId },
            run.taskId
          )
          if (!revised || revised.snapshot.parentTaskId !== pending.taskId)
            throw new AgentRuntimeError('RESUME_CONFLICT', 'handoff')
          pending.taskId = revised.snapshot.taskId
          this.store.save(run)
        }
        if (!state) throw new AgentRuntimeError('RESUME_CONFLICT', 'handoff')
        if (state.state === 'ready') {
          pending.state = 'ready'
          this.store.save(run)
          continue
        }
        if (state.state === 'waiting') {
          if (!this.specialists.hasHumanSubmission(
            { projectId: run.projectId, nodeId: pending.nodeId },
            pending.taskId,
            state.waitRevision
          )) {
            pendingWait = true
            continue
          }
          const assignment = this.specialists.assignment(
            { projectId: run.projectId, nodeId: pending.nodeId },
            run.taskId
          )
          if (!assignment || assignment.snapshot.taskId !== pending.taskId)
            throw new AgentRuntimeError('RESUME_CONFLICT', 'handoff')
          const reply = await AsyncLocalStorageProviderSingleton.runWithConfig(
            {},
            () => this.specialists.runAssignment(
              {
                projectId: run.projectId,
                traceId: run.traceId,
                spanId: run.spanId,
                nodeId: pending.nodeId,
                action: 'continue',
                humanConfirmed: 'gui' as const,
                eventId: `${pending.taskId}:resume:${state.waitRevision}`,
                requestId: pending.taskId,
                expectedTaskId: pending.taskId,
                expectedWaitRevision: state.waitRevision
              },
              {
                goal: pending.goal,
                completion: pending.completion,
                inputs: pending.inputs,
                ...(pending.contextManifest ? { contextManifest: pending.contextManifest } : {}),
                ...(pending.executionEnvelope ? { executionEnvelope: pending.executionEnvelope } : {})
              },
              run.taskId,
              assignment.snapshot
            ),
            true
          )
          pending.state = reply.task.state
          pending.outputs = reply.refs
          this.store.save(run)
          if (pending.state === 'completed') {
            await this.publishChild(run, pending.nodeId, reply, signal)
            this.emitTrustedEvent(run, `${pending.taskId}:completed`, 'agent.completed', run.revision)
            pendingProgress = true
          } else if (pending.state === 'waiting') {
            pendingWait = true
          } else {
            throw new AgentRuntimeError(reply.task.code ?? 'FLOW_CHILD_BLOCKED', 'handoff')
          }
          continue
        }
        if (state.state !== 'completed')
          throw new AgentRuntimeError(state.code ?? 'FLOW_CHILD_BLOCKED', 'handoff')
        const reply = await this.specialists.run({
          projectId: run.projectId,
          traceId: run.traceId,
          spanId: run.spanId,
          nodeId: pending.nodeId,
          action: 'start',
          requestId: pending.taskId,
          expectedTaskId: pending.taskId
        })
        pending.state = reply.task.state
        pending.outputs = reply.refs
        this.store.save(run)
        await this.publishChild(run, pending.nodeId, reply, signal)
        this.emitTrustedEvent(run, `${pending.taskId}:completed`, 'agent.completed', run.revision)
        pendingProgress = true
      } catch (error) {
        pendingFailure ??= error
      }
      if (signal.aborted || this.store.byTask(run.projectId, run.taskId)!.state === 'cancelled')
        return false
    }
    if (pendingFailure) throw pendingFailure
    if (pendingProgress) return true
    if (pendingWait || control === 'wait') return this.wait(run, 'human.wait')
    // No routing, stage delivery or follow-up work on a candidate awaiting exact approval.
    this.checkProfessionalDeliveries(run, true)
    if (stored.paused) return this.wait(run, 'flow.paused')
    const queuedChildren = run.children.filter(
      (child) => ['ready', 'queued'].includes(child.state) &&
        (run.config.graph?.nodes.find((node) => node.nodeId === child.nodeId)?.kind ?? 'agent') === 'agent'
    )
    if (queuedChildren.length) {
      const file = this.check(run)
      const assignments = queuedChildren.map((child) => ({
        nodeId: child.nodeId,
        goal: child.goal,
        completion: child.completion,
        inputs: child.inputs
      }))
      const prepared = new Map<string, AgentTaskSnapshot>()
      for (const child of queuedChildren) {
        const identity = { projectId: run.projectId, nodeId: child.nodeId }
        let task = this.specialists.assignment(identity, run.taskId)
        if (!task || task.snapshot.taskId !== child.taskId) {
          const assignmentInput = {
            ...input,
            ...(child.routedInputEdgeIds ? { routedInputEdgeIds: child.routedInputEdgeIds } : {}),
            nodeId: child.nodeId,
            action: 'start' as const,
            requestId: child.taskId
          }
          const definitionStage = run.config.graph?.nodes.find((node) => node.nodeId === child.nodeId)
          if (run.config.graph?.inputProtocol === 'scoped-v2' &&
              (!child.effectiveInputPlan || !definitionStage?.scopedInputs?.requestBudgetBytes))
            throw new AgentRuntimeError('FLOW_SCOPED_PLAN_REQUIRED', 'assignment-recovery')
          const candidate = child.effectiveInputPlan
            ? this.specialists.describeScopedAssignment(assignmentInput, {
                coordinatorTaskId: run.taskId,
                plan: child.effectiveInputPlan,
                requestBudgetBytes: definitionStage!.scopedInputs!.requestBudgetBytes!,
                observations: definitionStage!.scopedInputs!.observations
              })
            : this.specialists.describeAssignment(assignmentInput, true)
          if (
            child.inputs.some(
              (ref) =>
                !candidate.directInputs.some(
                  (allowed) => canonicalFlowJson(ref) === canonicalFlowJson(allowed)
                )
            )
          )
            throw new AgentRuntimeError('FLOW_HANDOFF_INPUT_REJECTED', 'handoff')
          this.bindAssignmentHumanGate(run, candidate)
          if (definitionStage?.professional) {
            if (definitionStage.piSkillMethod && !child.piSkillTaskPin)
              throw new AgentRuntimeError('FLOW_PI_SKILL_SCOPE_CHANGED', 'assignment-recovery')
            candidate.piSkillTaskPin = child.piSkillTaskPin
            child.executionEnvelope = this.professional.prepare(definitionStage, candidate, run.nodeId)
          }
          const snapshot = this.specialists.prepareAssignment(
            {
              ...input,
              ...(child.routedInputEdgeIds ? { routedInputEdgeIds: child.routedInputEdgeIds } : {}),
              nodeId: child.nodeId,
              action: 'start',
              requestId: child.taskId
            },
            child,
            run.taskId,
            candidate
          )
          task = this.specialists.assignment(identity, run.taskId)
          if (!task || canonicalFlowJson(task.snapshot) !== canonicalFlowJson(snapshot))
            throw new AgentRuntimeError('RESUME_CONFLICT', 'handoff')
        }
        prepared.set(child.nodeId, task.snapshot)
      }
      const waves = assignmentWaves(
        assignments,
        prepared,
        file,
        run.config.maxParallelTasks ?? 1
      )
      const firstWaveIds = new Set(waves[0]?.map((assignment) => assignment.nodeId) ?? [])
      for (const child of queuedChildren)
        child.state = firstWaveIds.has(child.nodeId) ? 'ready' : 'queued'
      this.store.save(run)
      const waiting = await this.executeAssignmentWave(run, queuedChildren, prepared, signal)
      if (signal.aborted || this.store.byTask(run.projectId, run.taskId)!.state === 'cancelled')
        return false
      if (waiting) return this.wait(run, 'human.wait')
      return true
    }
    // AF-01：固定顺序模式——由声明阶段与进入条件确定性推进，不调用主控模型。
    if (run.config.executionMode === 'fixed-order') return this.fixedOrderStep(run, input, signal)
    // O4-P3：图模式——由声明式图路由确定性推进，只认交付事实，不调用主控模型。
    if (run.config.executionMode === 'graph') return this.graphStep(run, input, signal)
    if (run.decisions + (run.controlSteps ?? 0) >= run.config.maxSteps)
      throw new AgentRuntimeError('AGENT_BUDGET_EXHAUSTED', 'coordination')
    const available = [] as Array<{ nodeId: string; goal: string; inputs: FlowAgentReply['refs'] }>
    const candidates = new Map<string, AgentTaskSnapshot>()
    // Pending review gates are stable within this synchronous admission pass; parse each once.
    const scopeFile = this.check(run)
    const pendingGates =
      run.reviews
        ?.filter((review) => review.state !== 'passed')
        .map((review) => {
          const config = JSON.parse(shape(scopeFile, review.nodeId).props.config) as {
            gatedNodeIds?: string[]
          }
          return new Set(config.gatedNodeIds ?? [])
        }) ?? []
    const pendingScopes = new Map<string, ReadonlySet<string>>()
    for (const id of run.childIds) {
      if (run.children.some((child) => child.nodeId === id && child.state === 'completed')) continue
      const config = AgentNodeConfigSchema.parse(JSON.parse(shape(scopeFile, id).props.config))
      pendingScopes.set(id, new Set([id, ...config.allowedNodeIds]))
    }
    for (const id of readyAssignmentIds(scopeFile, pendingScopes)) {
      if (run.children.some((child) => child.nodeId === id)) continue
      if (pendingGates.some((gates) => gates.has(id))) continue
      try {
        const child = this.specialists.describeAssignment(
          {
            ...input,
            nodeId: id,
            action: 'start',
            requestId: hash([run.taskId, id, ...(run.reworkRound ? [run.reworkRound] : [])])
          },
          true
        )
        candidates.set(id, child)
        available.push({ nodeId: id, goal: child.goal, inputs: child.directInputs })
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'ASSET_OUTPUT_UNAVAILABLE') throw error
      }
    }
    run.decisions++
    run.decisionPending = true
    this.store.save(run)
    let timeout: ReturnType<typeof setTimeout> | undefined
    const decision = CoordinationDecisionSchema.parse(
      await Promise.race([
        model!.coordinate!(
          {
            goal: run.goal,
            mode: run.config.interactionMode,
            maxParallelTasks: run.config.maxParallelTasks ?? 1,
            available,
            completed: run.children
              .filter((c) => c.state === 'completed')
              .map((c) => ({ nodeId: c.nodeId, taskId: c.taskId, outputs: c.outputs }))
          },
          signal
        ),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new AgentRuntimeError('AGENT_MODEL_FAILED', 'coordination-timeout')),
            30000
          )
          timeout.unref()
        })
      ]).finally(() => {
        if (timeout) clearTimeout(timeout)
      })
    )
    this.check(run)
    if (signal.aborted || this.store.byTask(run.projectId, run.taskId)!.state === 'cancelled')
      return false
    if (this.store.byTask(run.projectId, run.taskId)!.paused) {
      run.decisionPending = false
      return this.wait(run, 'flow.paused')
    }
    if (decision.kind === 'wait') {
      if (run.config.interactionMode !== 'collaborative')
        throw new AgentRuntimeError('HUMAN_WAIT_DENIED', 'coordination')
      run.decisionPending = false
      return this.wait(run, 'human.wait')
    }
    if (decision.kind === 'finish') {
      const allowed = new Set(
        run.children
          .filter((c) => c.state === 'completed')
          .flatMap((c) => c.outputs)
          .map(canonicalFlowJson)
      )
      if (
        run.reviews?.some((review) => review.state !== 'passed') ||
        decision.outputs.some((r) => !allowed.has(canonicalFlowJson(r))) ||
        new Set(decision.outputs.map(canonicalFlowJson)).size !== decision.outputs.length
      )
        throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'coordination')
      this.assertChildrenComplete(run)
      this.assets.resolveInputs(run.projectId, decision.outputs)
      run.outputs = decision.outputs
      run.decisionPending = false
      this.emitTrustedEvent(
        run,
        `${run.taskId}:completed${run.reworkRound ? `:${run.reworkRound}` : ''}`,
        'flow.completed',
        run.revision
      )
      run.state = 'completed'
      this.store.save(run)
      return false
    }
    return this.dispatchDecision(run, decision, candidates, signal)
  }

  /**
   * 分派执行（模型决策与固定顺序共用）：先持久化任务身份与固定输入，再产生副作用。
   * 候选快照来自准入 describeAssignment；inputs 逐字校验由 admitAssignments 保证。
   */
  private async dispatchDecision(
    run: CoordinationRun,
    decision: Extract<CoordinationDecision, { kind: 'dispatch' } | { kind: 'dispatch-many' }>,
    candidates: Map<string, AgentTaskSnapshot>,
    signal: AbortSignal,
    contextManifests?: Map<string, ContextManifest>,
    envelopes?: Map<string, ExecutionEnvelope>,
    routedInputEdgeIds?: string[],
    routedInputEdgeIdsByNode?: Map<string, string[]>
  ): Promise<boolean> {
    const file = this.check(run)
    const assignments = admitAssignments(run, decision, candidates)
    for (const assignment of assignments) {
      const candidate = candidates.get(assignment.nodeId)
      if (!candidate) continue
      this.bindAssignmentHumanGate(run, candidate)
      const stage = run.config.graph?.nodes.find(({ nodeId }) => nodeId === assignment.nodeId)
      if (stage?.professional) {
        const envelope = this.professional.prepare(stage, candidate, run.nodeId)
        if (envelope) (envelopes ??= new Map()).set(stage.nodeId, envelope)
      }
      if(run.stageRefresh&&stage&&isRefreshCollaborative(stage)){
        if(!candidate.humanGatePolicy?.allowed.includes('approve'))
          throw new AgentRuntimeError('HUMAN_DECISION_NOT_ALLOWED','selective-refresh')
        candidate.humanGatePolicy={allowed:['approve']}
      }
    }
    const waves = assignmentWaves(
      assignments,
      candidates,
      file,
      run.config.maxParallelTasks ?? 1
    )
    const firstWaveIds = new Set(waves[0]?.map((assignment) => assignment.nodeId) ?? [])
    // BL-11：v2 循环体子任务按载体轮次取独立 taskId（与上一轮历史区分）。
    const bodies = run.config.graph ? loopBodyInfo(run.config.graph) : new Map()
    const roundOf = (nodeId: string): number | undefined => {
      for (const info of bodies.values())
        if (info.body.has(nodeId)) return run.loopIterations?.[info.carrierId] ?? 1
      const graphNode = run.config.graph?.nodes.find((node) => node.nodeId === nodeId)
      return graphNode?.loop && !graphNode.loop.body
        ? run.loopIterations?.[nodeId] ?? 1
        : undefined
    }
    const children = assignments.map((assignment) => {
      const round = roundOf(assignment.nodeId)
      const childRoutedInputEdgeIds = routedInputEdgeIdsByNode?.get(assignment.nodeId) ?? routedInputEdgeIds
      return {
        nodeId: assignment.nodeId,
        taskId: hash([
          run.taskId,
          assignment.nodeId,
          ...(run.reworkRound ? [run.reworkRound] : []),
          ...((round ?? run.loopIterations?.[assignment.nodeId])
            ? [`loop:${round ?? run.loopIterations?.[assignment.nodeId]}`]
            : [])
        ]),
        goal: assignment.goal,
        completion: assignment.completion,
        inputs: assignment.inputs,
        state: firstWaveIds.has(assignment.nodeId) ? 'ready' : 'queued',
        outputs: [] as FlowAgentReply['refs'],
        ...(candidates.get(assignment.nodeId)?.effectiveInputPlan
          ? { effectiveInputPlan: candidates.get(assignment.nodeId)!.effectiveInputPlan }
          : {}),
        ...(typeof round === 'number' ? { round } : {}),
        ...(contextManifests?.get(assignment.nodeId)
          ? { contextManifest: contextManifests.get(assignment.nodeId) }
          : {}),
        ...(envelopes?.get(assignment.nodeId)
          ? { executionEnvelope: envelopes.get(assignment.nodeId) }
          : {}),
        ...(candidates.get(assignment.nodeId)?.piSkillTaskPin
          ? { piSkillTaskPin: candidates.get(assignment.nodeId)!.piSkillTaskPin }
          : {}),
        ...(childRoutedInputEdgeIds ? {
          routedInputEdgeIds: childRoutedInputEdgeIds,
          publicationInputEdges: freezePublicationInputs(file.edges, assignment.nodeId, childRoutedInputEdgeIds)
        } : {})
      }
    })
    run.children.push(...children)
    run.controlSteps = (run.controlSteps ?? 0) + children.length - 1
    run.decisionPending = false
    // All task identities and fixed inputs survive interruption before the first effect.
    this.store.save(run)
    for (const child of children)
      this.emitTrustedEvent(run, `${child.taskId}:dispatch`, 'agent.dispatched', run.revision)
    const prepared = new Map<string, AgentTaskSnapshot>()
    for (const child of children) {
      const candidate = candidates.get(child.nodeId)
      if (!candidate) throw new AgentRuntimeError('FLOW_HANDOFF_INPUT_REJECTED', 'handoff')
      candidate.maxActiveMs = Math.min(candidate.maxActiveMs, this.ensureBudget(run))
      prepared.set(
        child.nodeId,
        this.specialists.prepareAssignment(
          {
            projectId: run.projectId,
            action: 'start',
            nodeId: child.nodeId,
            requestId: child.taskId,
            traceId: run.traceId,
            spanId: run.spanId
          },
          child,
          run.taskId,
          candidate
        )
      )
    }
    const waiting = await this.executeAssignmentWave(run, children, prepared, signal)
    if (signal.aborted || this.store.byTask(run.projectId, run.taskId)!.state === 'cancelled')
      return false
    if (waiting) return this.wait(run, 'human.wait')
    return true
  }

  /**
   * AF-01 固定顺序推进：按声明顺序取第一个未分派阶段，校验进入条件后分派；
   * 全部阶段交付后以最后阶段的正式产物完成。缺字段/缺人工决定不能越过该阶段。
   */
  private async fixedOrderStep(
    run: CoordinationRun,
    input: FlowAgentRun,
    signal: AbortSignal
  ): Promise<boolean> {
    const stages = run.config.stages!
    const facts = this.stageFacts(run)
    // AF-05：同步阶段交付验收记录（已完成阶段的正式产物绑定）。
    this.recordStageDeliveries(run)
    this.store.save(run)
    // 要求人工采用的阶段：子任务即使技术完成，没有显式人工决定也不能交付/推进。
    const undecided = stages.filter((stage) => {
      if (!stage.requireHumanDecision) return false
      const fact = facts.deliveries.find((delivery) => delivery.stageKey === stage.stageKey)
      return fact && !fact.humanDecided
    })
    if (undecided.length) {
      emitGatewayEvent(
        'agent.coordination.stage_human_decision_missing',
        '阶段等待显式人工采用',
        {
          projectId: run.projectId,
          nodeId: run.nodeId,
          taskId: run.taskId,
          traceId: run.traceId,
          spanId: run.spanId
        },
        {
          status: 'skipped',
          attributes: {
            stageKey: undecided[0]!.stageKey,
            missingCount: undecided.length
          }
        }
      )
      return this.wait(run, 'human.wait')
    }
    const graph = compileFixedOrderRouting(stages)
    const delivered = new Set(
      run.children.filter((child) => child.state === 'completed').map((child) => child.nodeId)
    )
    const route = nextReadyNodes(graph, facts, delivered)
    const next = stages.find((stage) => stage.nodeId === route.ready[0])
    if (isFlowComplete(graph, facts, delivered)) {
      const finalChild = run.children.find((child) => graph.exits.includes(child.nodeId))
      if (
        run.reviews?.some((review) => review.state !== 'passed') ||
        (run.stageDeliveries ?? []).some((record) => record.stale) ||
        !finalChild?.outputs.length
      )
        throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'stage-delivery')
      this.assertChildrenComplete(run)
      return this.completeRoutedFlow(run, finalChild.outputs)
    }
    if (!next || run.children.some((child) => child.nodeId === next.nodeId))
      throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'stage-delivery')
    if (run.decisions + (run.controlSteps ?? 0) >= run.config.maxSteps)
      throw new AgentRuntimeError('AGENT_BUDGET_EXHAUSTED', 'coordination')
    const entry = evaluateStageEntry(next, facts)
    if (!entry.ok) {
      const humanPending = entry.reasons.every(
        (reason) =>
          reason.code === 'STAGE_ENTRY_HUMAN_DECISION_MISSING' ||
          reason.code === 'STAGE_ENTRY_REVIEW_NOT_PASSED'
      )
      emitGatewayEvent(
        'agent.coordination.stage_entry_blocked',
        '阶段进入条件未满足',
        {
          projectId: run.projectId,
          nodeId: run.nodeId,
          taskId: run.taskId,
          traceId: run.traceId,
          spanId: run.spanId
        },
        {
          status: humanPending ? 'skipped' : 'failed',
          attributes: {
            stageKey: next.stageKey,
            code: entry.reasons[0]!.code,
            missingCount: entry.reasons.length
          }
        }
      )
      if (humanPending) return this.wait(run, 'human.wait')
      throw new AgentRuntimeError('FLOW_STAGE_ENTRY_UNMET', 'stage-entry')
    }
    // AF-02：声明式输入编制——只取规定内容；必需缺项/超预算阻断，不静默截断。
    let contextManifest: ContextManifest | undefined
    if (next.inputs) {
      contextManifest = buildContextManifest(next.stageKey, next.inputs, facts.deliveries, {
        humanMaterial: run.contextWaitStageKey === next.stageKey ? input.contextMaterial : undefined,
        ...(run.projectContextSnapshot ? { projectContext: run.projectContextSnapshot } : {})
      })
      if (next.inputs.overflow === 'ask-human' && contextManifest.budget.exceeded)
        return this.waitForContextBudget(run, contextManifest)
      const diag = {
        projectId: run.projectId,
        nodeId: run.nodeId,
        taskId: run.taskId,
        traceId: run.traceId,
        spanId: run.spanId
      }
      if (contextManifestBlocking(contextManifest)) {
        emitGatewayEvent('agent.coordination.stage_context_blocked', '阶段输入编制未通过', diag, {
          status: 'failed',
          attributes: {
            stageKey: next.stageKey,
            code: contextManifest.budget.exceeded
              ? 'CONTEXT_OVER_BUDGET'
              : 'CONTEXT_REQUIRED_MISSING',
            missingCount: contextManifest.missing.filter((item) => item.required).length
          }
        })
        throw new AgentRuntimeError(
          contextManifest.budget.exceeded
            ? 'FLOW_CONTEXT_OVER_BUDGET'
            : 'FLOW_CONTEXT_REQUIRED_MISSING',
          'stage-context'
        )
      }
      emitGatewayEvent('agent.coordination.stage_context_compiled', '阶段输入编制完成', diag, {
        attributes: {
          stageKey: next.stageKey,
          entryCount: contextManifest.entries.length,
          usedBytes: contextManifest.budget.usedBytes
        }
      })
    }
    return this.dispatchRoutedAgent(run, input, next, signal, contextManifest, {
      stageKey: next.stageKey,
      methodInstructions: next.method?.instructions
    })
  }

  private bindAssignmentHumanGate(run: CoordinationRun, candidate: AgentTaskSnapshot): void {
    const graph = run.config.graph
    const node = graph?.nodes.find((item) => item.nodeId === candidate.agentNodeId)
    if (!graph || node?.kind !== 'agent' || resolveFlowNodeDimensions(node).decider !== 'human') return
    if (candidate.config.interactionMode !== 'collaborative')
      throw new AgentRuntimeError('FLOW_STAGE_HUMAN_MODE_REQUIRED', 'human-gate')
    const conditions = node.decisions?.when ?? []
    if (conditions.length && !evaluateStageEntry({
      stageKey: node.nodeId,
      nodeId: node.nodeId,
      goal: node.goal,
      completion: node.completion,
      requireHumanDecision: true,
      entry: conditions
    }, this.graphFacts(run, {
      bodies: loopBodyInfo(graph), loopIterations: run.loopIterations ?? {}
    })).ok)
      throw new AgentRuntimeError('FLOW_HUMAN_DECISION_CONDITION_UNMET', 'human-gate')
    candidate.humanGatePolicy = {
      allowed: node.decisions?.allowed ?? ['approve', 'edit', 'reject', 'respond']
    }
  }

  private assertAdoptedChildren(run: CoordinationRun): void {
    for (const child of run.children) {
      if (child.state !== 'completed') continue
      this.specialists.assertAdoptedAssignment(
        { projectId: run.projectId, nodeId: child.nodeId }, run.taskId, child.taskId
      )
    }
  }

  private checkProfessionalDeliveries(run: CoordinationRun, release: boolean): void {
    if (!run.config.graph?.nodes.some((node) => node.professional)) return
    let changed = false
    const checked = new Set<string>()
    // A loop may retain historical children. Only its current, last attempt is a routing fact.
    for (const child of [...run.children].reverse()) {
      if (checked.has(child.nodeId)) continue
      checked.add(child.nodeId)
      if (child.state === 'completed' && this.professional.verify(run, child, release)) changed = true
    }
    if (changed) this.store.save(run)
  }

  private assertChildrenComplete(run: CoordinationRun): void {
    this.checkProfessionalDeliveries(run, true)
    this.assertAdoptedChildren(run)
    if (run.config.executionMode === 'graph') {
      const skipped = new Set(run.skippedNodeIds ?? [])
      const graph = run.config.graph!
      const roundFor = this.graphRoundFor(run, loopBodyInfo(graph), run.loopIterations ?? {})
      const expected = run.childIds.filter((id) => !skipped.has(id))
      if (
        expected.some((nodeId) => !run.children.some((child) =>
          child.nodeId === nodeId && child.state === 'completed' &&
          (child.round ?? 1) === roundFor(nodeId)
        )) ||
        run.children.some((child) => child.state !== 'completed' &&
          !(child.state === 'skipped' && this.verifiedExecutionSkip(run, child)))
      )
        throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'graph-complete')
      return
    }
    if (
      run.children.length !== run.childIds.length ||
      run.children.some((child) => child.state !== 'completed')
    )
      throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'coordination')
  }

  private completeRoutedFlow(run: CoordinationRun, outputs: AgentFlowAssetRef[]): false {
    this.assets.resolveInputs(run.projectId, outputs)
    run.outputs = outputs
    this.emitTrustedEvent(
      run,
      `${run.taskId}:completed${run.reworkRound ? `:${run.reworkRound}` : ''}`,
      'flow.completed',
      run.revision
    )
    run.state = 'completed'
    this.store.save(run)
    return false
  }

  private routedGraphCanvasEdgeIds(
    graph: FlowGraph,
    file: ProjectFile,
    edgeState: ReturnType<typeof flowRouteState>['edgeState'],
    targetNodeId: string,
    effectiveIncoming?: FlowGraph['edges']
  ): string[] {
    const selected = new Set(
      (effectiveIncoming ?? graph.edges)
        .filter((edge) => edgeState(edge) === 'satisfied')
        .map((edge) => canonicalFlowJson({ from: edge.from, to: edge.to }))
    )
    return file.edges
      .filter(
        (edge) =>
          edge.to.nodeId === targetNodeId &&
          selected.has(canonicalFlowJson({ from: edge.from, to: edge.to }))
      )
      .map((edge) => edge.id)
  }

  private routedCanvasEdgeIds(
    graph: FlowGraph,
    file: ProjectFile,
    edgeState: ReturnType<typeof flowRouteState>['edgeState']
  ): string[] {
    const graphEdgeStates = new Map(
      graph.edges.map((edge) => [
        canonicalFlowJson({ from: edge.from, to: edge.to }),
        edgeState(edge)
      ])
    )
    const scopeTargets = new Set(graph.nodes.map((node) => node.nodeId))
    for (const node of graph.nodes) {
      if (node.kind !== 'agent') continue
      try {
        const config = AgentNodeConfigSchema.parse(
          JSON.parse(shape(file, node.nodeId).props.config)
        )
        for (const id of config.allowedNodeIds) scopeTargets.add(id)
      } catch {
        /* The normal bind path reports the invalid carrier config. */
      }
    }
    return file.edges
      .filter((edge) => {
        if (!scopeTargets.has(edge.to.nodeId)) return false
        const key = canonicalFlowJson({ from: edge.from, to: edge.to })
        return !graphEdgeStates.has(key) || graphEdgeStates.get(key) === 'satisfied'
      })
      .map((edge) => edge.id)
  }

  private selectorIncludesEdge(
    run: CoordinationRun,
    node: FlowNode,
    edge: FlowGraph['edges'][number],
    facts: StageEntryFacts
  ): boolean {
    const selectors = node.inputs?.selectors.filter(
      (selector) => selector.sourceStageKey === edge.from.nodeId
    )
    if (!selectors?.length) return true
    const fact = facts.deliveries.find((delivery) => delivery.stageKey === edge.from.nodeId)
    if (!fact) return false
    const upstream = run.children
      .filter((child) => child.nodeId === edge.from.nodeId && child.state === 'completed')
      .at(-1)
    const ref = upstream?.outputs.find(
      (output) => output.sourceNodeId === edge.from.nodeId && output.sourcePortId === edge.from.portId
    )
    const output = ref ? this.assets.resolveInputs(run.projectId, [ref])[0]?.value : undefined
    const outputs = output ? [output] : fact.outputs
    return selectors.some((selector) => {
      const manifest = buildContextManifest(node.nodeId, {
        selectors: [selector],
        budgetBytes: node.inputs!.budgetBytes
      }, [{ ...fact, outputs }], { includeAllCandidates: true })
      return manifest.entries.length > 0
    })
  }

  private routedAgentInputEdgeIds(
    run: CoordinationRun,
    node: FlowNode,
    graph: FlowGraph,
    file: ProjectFile,
    facts: StageEntryFacts,
    edgeState: ReturnType<typeof flowRouteState>['edgeState'],
    fallback: readonly string[]
  ): string[] {
    if (!node.allowedNodeIds?.length) return [...fallback]
    const receivers = [node.nodeId, ...node.allowedNodeIds]
    const activeGraphEdges = graph.edges.filter((edge) => edgeState(edge) === 'satisfied')
    const modelFilters = node.inputs
      ? new Map([[node.nodeId, new Set(this.routedGraphCanvasEdgeIds(
          graph, file, edgeState, node.nodeId, this.selectedIncomingEdges(run, node, graph, facts, edgeState)
        ))]])
      : undefined
    return [...routedInputEdgeIdsByReceiver({
      canvasEdges: file.edges,
      satisfiedGraphEdges: activeGraphEdges,
      receiverNodeIds: receivers,
      receiverEdgeFilters: modelFilters
    }).values()].flat()
  }

  private selectedIncomingEdges(
    run: CoordinationRun,
    node: FlowNode,
    graph: FlowGraph,
    facts: StageEntryFacts,
    edgeState: ReturnType<typeof flowRouteState>['edgeState']
  ): FlowGraph['edges'] {
    const incoming = graph.edges.filter(
      (edge) => edge.to.nodeId === node.nodeId && edgeState(edge) === 'satisfied'
    )
    if (!node.inputs) return incoming
    return incoming.filter((edge) => this.selectorIncludesEdge(run, node, edge, facts))
  }

  /**
   * O4-P3：图模式单步——声明式图路由（nextReadyNodes）决定下一可分派节点。
   * 只认已交付事实 + 声明式条件，不调用主控模型、不接受模型文字改路由。
   * 每步分派一个就绪节点（与 fixed-order 同构），完成后再评估；条件分支/汇合由路由决定。
   */
  private async graphStep(
    run: CoordinationRun,
    input: FlowAgentRun,
    signal: AbortSignal
  ): Promise<boolean> {
    const graph = flowBusinessGraph(run.config.graph!)
    // The parent consumes the exact adoption atomically at admission; no graph step can imply approval.
    if (run.code === 'HUMAN_ADOPTION_REQUIRED')
      throw new AgentRuntimeError('HUMAN_CONFIRMATION_REQUIRED','graph-adoption')
    const file = this.check(run)
    const isRequiredInput = this.requiredGraphInput(file, graph)
    this.recordStageDeliveries(run)
    const bodies = loopBodyInfo(graph)
    const loopIterations = { ...(run.loopIterations ?? {}) }
    // All routing facts must describe the same round, including verified execution skips.
    let snapshot = this.graphRoutingSnapshot(run, bodies, loopIterations)
    const routeSnapshot = (): ReturnType<typeof nextReadyNodes> =>
      nextReadyNodes(graph, snapshot.facts, snapshot.delivered, loopIterations,
        isRequiredInput, snapshot.executionSkipped)
    let route = routeSnapshot()
    if (this.advanceLoopRounds(run, graph, snapshot.facts, snapshot.delivered,
      bodies, loopIterations, new Set(route.skipped))) {
      snapshot = this.graphRoutingSnapshot(run, bodies, loopIterations)
      route = routeSnapshot()
    }
    const { facts, delivered, executionSkipped } = snapshot
    run.skippedNodeIds = route.skipped
    run.stalledNodeIds = undefined
    const { edgeState } = flowRouteState(
      graph, facts, delivered, loopIterations, isRequiredInput, executionSkipped
    )
    const routedInputEdgeIds = this.routedCanvasEdgeIds(graph, file, edgeState)
    const routedInput = { ...input, routedInputEdgeIds }
    if (isFlowComplete(graph, facts, delivered, loopIterations, isRequiredInput, executionSkipped)) {
      this.assertChildrenComplete(run)
      if (graph.inputProtocol === 'scoped-v2') {
        this.recordStageDeliveries(run)
        return this.completeRoutedFlow(run, scopedExitRefs(run))
      }
      // Legacy graphs preserve their historical single-exit projection.
      // 出口可能是审核节点（交付物=被审核通过的固定版本）或普通子节点。
      const exitOutputs = this.currentLegacyGraphExit(run, graph, this.graphRoundFor(run, bodies, loopIterations))
      if (!exitOutputs) throw new AgentRuntimeError('FLOW_CHILD_BLOCKED', 'graph-complete')
      return this.completeRoutedFlow(run, exitOutputs)
    }
    const { ready } = route
    // BL-04 运行期兜底：多值交付同时命中多个互斥分支时拒绝推进（不猜走哪条）。
    if (route.ambiguous.length > 0) {
      emitGatewayEvent(
        'agent.coordination.graph_ambiguous',
        '图路由：同一节点多个互斥分支同时成立',
        { projectId: run.projectId, nodeId: run.nodeId, taskId: run.taskId, traceId: run.traceId, spanId: run.spanId },
        { status: 'failed', attributes: { sourceNodeIds: route.ambiguous.join(',') } }
      )
      throw new AgentRuntimeError('FLOW_BRANCH_AMBIGUOUS', 'graph-route')
    }
    const dispatched = new Set(run.children.map((child) => child.nodeId))
    const bodyOf = new Map<string, LoopBodyInfo>()
    for (const info of bodies.values()) for (const id of info.body) bodyOf.set(id, info)
    // 轮次入口：v2 循环体节点在「当前轮次未交付」时允许重新分派（上一轮子任务不算本轮交付）。
    const roundEntry = (nodeId: string): boolean => bodyOf.has(nodeId) && !delivered.has(nodeId)
    const next = graph.nodes.find(
      (node) =>
        // ⑥：review 节点由 reviews.step 控制环驱动，不经图分派。
        node.kind !== 'review' &&
        ready.includes(node.nodeId) &&
        (!dispatched.has(node.nodeId) ||
          roundEntry(node.nodeId) ||
          loopNeedsAnotherIteration(node, facts, delivered, loopIterations) ||
          // ②：human-task 停等后人工已提交（续跑）→ 重新分派以应用提交并投影交付。
          ((node.kind === 'human-task' || node.kind === 'capability') &&
            run.children.some((child) => child.nodeId === node.nodeId &&
              (child.state === 'waiting' || (node.kind === 'capability' && child.state === 'ready')))))
    )
    if (!next) {
      // BL-03 / AF-8.5b：区分「确有待办（等人/等审核/有在途子任务）」与「停滞」。
      // 停滞=没有就绪节点、没有在途或等待中的子任务、没有未通过的审核——不再报成等待人工。
      const activeChild = run.children.some((child) =>
        ['ready', 'running', 'queued', 'waiting'].includes(child.state)
      )
      const pendingReview = (run.reviews ?? []).some((review) => review.state !== 'passed')
      if (ready.length > 0 || activeChild || pendingReview) return this.wait(run, 'human.wait')
      const stalled = route.blocked.map((item) => item.nodeId)
      run.stalledNodeIds = stalled
      const allExitsSkipped = graph.exits.every((exit) => route.skipped.includes(exit))
      emitGatewayEvent(
        'agent.coordination.graph_stalled',
        '图路由停滞：没有可推进的节点',
        { projectId: run.projectId, nodeId: run.nodeId, taskId: run.taskId, traceId: run.traceId, spanId: run.spanId },
        {
          status: 'failed',
          attributes: {
            reason: allExitsSkipped ? 'ALL_EXITS_SKIPPED' : 'INCOMING_EDGES_UNSATISFIED',
            stalledNodeIds: stalled.join(',').slice(0, 512),
            skippedCount: route.skipped.length
          }
        }
      )
      throw new AgentRuntimeError('FLOW_STALLED', 'graph-route')
    }
    const resumesComposite = next.kind === 'capability' &&
      run.children.some((child) => child.nodeId === next.nodeId && child.compositeWait)
    // A waiting human carries an existing claim. Check its exact round/task inside dispatchHumanTask.
    if (!resumesComposite && next.kind !== 'human-task' && !fitsStepBudget(run))
      throw new AgentRuntimeError('AGENT_BUDGET_EXHAUSTED', 'coordination')
    // ③：并行 fork——多个就绪 agent 节点（无循环、无 capability/human-task 混入）一次性
    // 并发分派（dispatch-many → assignmentWaves 按 maxParallelTasks 真并发），而非逐个串行。
    const readyDispatchable = graph.nodes.filter(
      (node) =>
        ready.includes(node.nodeId) &&
        // v2 循环体节点按轮次串行分派，不进入并行 dispatch-many 波次。
        !bodyOf.has(node.nodeId) &&
        (!dispatched.has(node.nodeId) ||
          loopNeedsAnotherIteration(node, facts, delivered, loopIterations))
    )
    const readyAgents = readyDispatchable.filter((node) => node.kind === 'agent' && !node.loop)
    if (
      readyAgents.length >= 2 &&
      readyAgents.length <= 4 &&
      readyAgents.every((node) => node.inputs?.overflow !== 'ask-human') &&
      readyAgents.length === readyDispatchable.length
    ) {
      const candidates = new Map<string, AgentTaskSnapshot>()
      const contextManifests = new Map<string, ContextManifest>()
      const envelopes = new Map<string, ExecutionEnvelope>()
      const routedInputEdgeIdsByNode = new Map<string, string[]>()
      const assignments = readyAgents.map((node) => {
        if (node.inputs) {
          const manifest = buildContextManifest(
            node.nodeId,
            node.inputs,
            facts.deliveries,
            run.projectContextSnapshot ? { projectContext: run.projectContextSnapshot } : {}
          )
          if (contextManifestBlocking(manifest))
            throw new AgentRuntimeError(
              manifest.budget.exceeded ? 'FLOW_CONTEXT_OVER_BUDGET' : 'FLOW_CONTEXT_REQUIRED_MISSING',
              'graph-context'
            )
          contextManifests.set(node.nodeId, manifest)
        }
        const nodeRoutedInputEdgeIds = this.routedAgentInputEdgeIds(
          run, node, graph, file, facts, edgeState, routedInput.routedInputEdgeIds
        )
        routedInputEdgeIdsByNode.set(node.nodeId, nodeRoutedInputEdgeIds)
        const taskId = this.graphStageTaskId(run, node.nodeId)
        const candidateInput = {
          ...routedInput,
          routedInputEdgeIds: nodeRoutedInputEdgeIds,
          nodeId: node.nodeId,
          action: 'start' as const,
          requestId: taskId
        }
        const candidate = graph.inputProtocol === 'scoped-v2'
          ? this.specialists.describeScopedAssignment(candidateInput, {
              coordinatorTaskId: run.taskId,
              plan: this.compileScopedStage(run, file, node, taskId, edgeState),
              requestBudgetBytes: node.scopedInputs!.requestBudgetBytes!,
              observations: node.scopedInputs!.observations
            })
          : this.specialists.describeAssignment(candidateInput, true)
        candidates.set(node.nodeId, candidate)
        const envelope = composeExecutionEnvelope({
          stageGoal: node.goal,
          outputRequirements: node.completion
        })
        if (envelope) envelopes.set(node.nodeId, envelope)
        return {
          nodeId: node.nodeId,
          goal: node.goal,
          completion: node.completion,
          inputs: candidate.directInputs
        }
      })
      run.decisions++
      this.store.save(run)
      emitGatewayEvent(
        'agent.coordination.graph_dispatched',
        '按声明式图路由并发分派节点',
        {
          projectId: run.projectId,
          nodeId: run.nodeId,
          taskId: run.taskId,
          traceId: run.traceId,
          spanId: run.spanId
        },
        { attributes: { kind: 'parallel-fork', carrierNodeIds: readyAgents.map((n) => n.nodeId).join(',') } }
      )
      return this.dispatchDecision(
        run,
        { kind: 'dispatch-many', assignments },
        candidates,
        signal,
        contextManifests,
        envelopes,
        undefined,
        routedInputEdgeIdsByNode
      )
    }
    const nextBody = bodyOf.get(next.nodeId)
    // Loop rounds must be established before capability/human-task early returns.
    // A completed v1 iteration starts a new task identity; a ready/waiting child is
    // resumed in the same round. Any v2 body entry also initializes its carrier.
    if (nextBody) {
      if ((loopIterations[nextBody.carrierId] ?? 0) === 0) {
        loopIterations[nextBody.carrierId] = 1
        run.loopIterations = loopIterations
      }
    } else if (next.loop && !next.loop.body) {
      const current = loopIterations[next.nodeId] ?? 0
      if (current === 0) {
        const completedPrior = run.children.some(
          (child) => child.nodeId === next.nodeId && child.state === 'completed'
        )
        loopIterations[next.nodeId] = completedPrior ? 2 : 1
      } else {
        const currentChild = run.children.find(
          (child) => child.nodeId === next.nodeId && (child.round ?? 1) === current
        )
        if (currentChild?.state === 'completed') loopIterations[next.nodeId] = current + 1
      }
      run.loopIterations = loopIterations
    }
    // ②：capability 图节点直接执行（复用 node.execute 账本端口），不经 agent 分派。
    if (next.kind === 'capability') {
      return this.dispatchCapability(run, routedInput, next, graph, facts, edgeState, loopIterations, signal)
    }
    // ②：human-task 图节点停等人工提交（C4 执行器），提交后续跑重新分派应用。
    if (next.kind === 'human-task') {
      return this.dispatchHumanTask(run, routedInput, next, graph, facts, edgeState, signal)
    }
    let contextManifest: ContextManifest | undefined
    if (next.inputs) {
      contextManifest = buildContextManifest(next.nodeId, next.inputs, facts.deliveries, {
        humanMaterial: run.contextWaitStageKey === next.nodeId ? input.contextMaterial : undefined,
        ...(run.projectContextSnapshot ? { projectContext: run.projectContextSnapshot } : {})
      })
      if (next.inputs.overflow === 'ask-human' && contextManifest.budget.exceeded)
        return this.waitForContextBudget(run, contextManifest)
      if (contextManifestBlocking(contextManifest))
        throw new AgentRuntimeError(
          contextManifest.budget.exceeded ? 'FLOW_CONTEXT_OVER_BUDGET' : 'FLOW_CONTEXT_REQUIRED_MISSING',
          'graph-context'
        )
    }
    const nextRound = nextBody ? (loopIterations[nextBody.carrierId] ?? 1) : undefined
    const agentInput = {
      ...routedInput,
      routedInputEdgeIds: this.routedAgentInputEdgeIds(
        run, next, graph, file, facts, edgeState, routedInput.routedInputEdgeIds
      )
    }
    const loopRound = nextRound ?? loopIterations[next.nodeId]
    const scopedPlan = graph.inputProtocol === 'scoped-v2'
      ? this.compileScopedStage(run, file, next, this.graphStageTaskId(run, next.nodeId, loopRound), edgeState, loopRound)
      : undefined
    return this.dispatchRoutedAgent(run, agentInput, next, signal, contextManifest, {
      loopRound,
      ...(scopedPlan ? {
        scopedPlan, requestBudgetBytes: next.scopedInputs?.requestBudgetBytes,
        observations: next.scopedInputs?.observations
      } : {})
    })
  }

  private graphStageTaskId(run: CoordinationRun, nodeId: string, round?: number): string {
    return hash([
      run.taskId, nodeId,
      ...(run.reworkRound ? [run.reworkRound] : []),
      ...(round ? [`loop:${round}`] : [])
    ])
  }

  private compileScopedStage(
    run: CoordinationRun,
    file: ProjectFile,
    stage: FlowNode,
    taskId: string,
    edgeState: ReturnType<typeof flowRouteState>['edgeState'],
    round?: number
  ): HostedEffectiveInputPlanReceipt {
    const plan = compileHostedGraphStage({
      db: this.db, run, file, stage, taskId, round,
      edgeSatisfied: (edge) => edgeState(edge) === 'satisfied',
      requiredPort: (nodeId, portId) => {
        const node = file.nodes.find((item) => item.id === nodeId)
        if (!node?.ports.some((port) => port.dir === 'in' && port.id === portId && port.required))
          return false
        if (node.type !== 'composite') return true
        const manifest = readCompositeInstanceManifest(shape(file, nodeId))
        return !manifest?.inputs.some((port) =>
          `in-${port.id}` === portId && compositeDefaultInputValue(port) !== null
        )
      },
      assets: this.assets
    })
    this.professional.brief(run, stage, taskId, plan)
    return plan
  }

  private dispatchRoutedAgent(
    run: CoordinationRun,
    input: FlowAgentRun,
    next: Pick<FlowNode, 'nodeId' | 'goal' | 'completion'>,
    signal: AbortSignal,
    contextManifest: ContextManifest | undefined,
    options: {
      stageKey?: string
      methodInstructions?: string
      loopRound?: number
      scopedPlan?: HostedEffectiveInputPlanReceipt
      requestBudgetBytes?: number
      observations?: AgentTaskSnapshot['scopedObservations']
    }
  ): Promise<boolean> {
    if (run.contextWaitStageKey === (options.stageKey ?? next.nodeId)) {
      run.contextWaitStageKey = undefined
      run.contextWaitRetainedBytes = undefined
      run.contextWaitLimitBytes = undefined
    }
    const assignmentInput = { ...input }
    delete assignmentInput.contextMaterial
    const candidateInput = {
      ...assignmentInput,
      nodeId: next.nodeId,
      action: 'start' as const,
      requestId: this.graphStageTaskId(run, next.nodeId, options.loopRound)
    }
    const candidate = options.scopedPlan
      ? this.specialists.describeScopedAssignment(candidateInput, {
          coordinatorTaskId: run.taskId,
          plan: options.scopedPlan,
          requestBudgetBytes: options.requestBudgetBytes!,
          observations: options.observations
        })
      : this.specialists.describeAssignment(candidateInput, true)
    const candidates = new Map<string, AgentTaskSnapshot>([[next.nodeId, candidate]])
    run.decisions++
    this.store.save(run)
    emitGatewayEvent(
      options.stageKey ? 'agent.coordination.stage_dispatched' : 'agent.coordination.graph_dispatched',
      options.stageKey ? '按声明顺序分派阶段' : '按声明式图路由分派节点',
      {
        projectId: run.projectId,
        nodeId: run.nodeId,
        taskId: run.taskId,
        traceId: run.traceId,
        spanId: run.spanId
      },
      {
        attributes: {
          ...(options.stageKey ? { stageKey: options.stageKey } : {}),
          carrierNodeId: next.nodeId,
          inputCount: candidate.directInputs.length
        }
      }
    )
    const envelope = composeExecutionEnvelope({
      stageGoal: next.goal,
      methodInstructions: options.methodInstructions,
      outputRequirements: next.completion
    })
    return this.dispatchDecision(
      run,
      {
        kind: 'dispatch',
        nodeId: next.nodeId,
        goal: next.goal,
        completion: next.completion,
        inputs: candidate.directInputs
      },
      candidates,
      signal,
      contextManifest ? new Map([[next.nodeId, contextManifest]]) : undefined,
      envelope ? new Map([[next.nodeId, envelope]]) : undefined,
      input.routedInputEdgeIds
    )
  }

  private requiredGraphInput(file: ProjectFile, graph: FlowGraph) {
    const nodeById = new Map(file.nodes.map((node) => [node.id, node]))
    const publicPorts = new Map<string, PortDecl[]>()
    return (nodeId: string, portId: string): boolean => {
      const node = nodeById.get(nodeId)
      if (graph.inputProtocol === 'scoped-v2' && node?.type === 'composite') {
        const ports = publicPorts.get(nodeId) ?? scopedCompositePublicInputs(this.db, file, nodeId, graph)
        publicPorts.set(nodeId, ports)
        return ports.some((p) => p.id === portId && p.required)
      }
      if (!node?.ports.some((port) => port.dir === 'in' && port.id === portId && port.required)) {
        return false
      }
      if (node.type !== 'composite') return true
      const manifest = readCompositeInstanceManifest(shape(file, nodeId))
      return !manifest?.inputs.some((port) =>
        `in-${port.id}` === portId && compositeDefaultInputValue(port) !== null
      )
    }
  }

  private graphRoundFor(
    run: CoordinationRun, bodies: Map<string, LoopBodyInfo>, loopIterations: Record<string, number>
  ): (id: string) => number {
    const carrierOf = new Map<string, string>()
    for (const [carrier, info] of bodies)
      for (const id of info.body) carrierOf.set(id, carrier)
    const loopIds = new Set(run.config.graph?.nodes.filter((node) => node.loop).map((node) => node.nodeId))
    return (id) => loopIterations[carrierOf.get(id) ?? (loopIds.has(id) ? id : '')] ?? 1
  }

  private verifiedExecutionSkip(run: CoordinationRun, child: CoordinationRun['children'][number]): boolean {
    if (child.state !== 'skipped' || child.outputs.length) return false
    const rows = this.db.prepare(
      "SELECT command_json,receipt_json,command_id,run_id FROM flow_commands WHERE project_id=? AND task_id=? AND target_node_id=? AND state='skipped' AND admitted=1"
    ).all(run.projectId, child.taskId, child.nodeId) as {
      command_json: string; receipt_json: string; command_id: string; run_id: string
    }[]
    return rows.some((row) => {
      try {
        const command = NodeExecuteCommandSchema.parse(JSON.parse(row.command_json))
        const receipt = JSON.parse(row.receipt_json) as FlowCommandReceipt
        return command.projectId === run.projectId && command.taskId === child.taskId &&
          command.targetNodeId === child.nodeId && command.agentNodeId === run.nodeId &&
          command.parentCoordinatorTaskId === run.taskId && command.commandId === row.command_id &&
          receipt.projectId === run.projectId && receipt.targetNodeId === child.nodeId &&
          receipt.taskId === child.taskId && receipt.commandId === command.commandId &&
          receipt.runId === row.run_id && receipt.state === 'skipped' &&
          receipt.code === 'FLOW_EXECUTION_SKIPPED' && !!receipt.nodeExecutionId &&
          !!receipt.inputFingerprint && receipt.outputRefs.length === 0
      } catch { return false }
    })
  }

  /** Preserve legacy one-exit ordering, but never promote obsolete round data. */
  private currentLegacyGraphExit(
    run: CoordinationRun, graph: FlowGraph, roundFor: (id: string) => number
  ): AgentFlowAssetRef[] | undefined {
    const eligible = (id: string): boolean => graph.exits.includes(id) && !run.skippedNodeIds?.includes(id)
    const latest = new Map(run.children.filter((child) =>
      child.state === 'completed' && (child.round ?? 1) === roundFor(child.nodeId)
    ).map((child) => [child.nodeId, child]))
    const reviewed = [...(run.reviews ?? [])].reverse().find((review) =>
      eligible(review.nodeId) && review.state === 'passed' && review.decision?.passed &&
      review.decision.subjects.length && (!review.responsibleNodeId ||
      !run.childIds.includes(review.responsibleNodeId) || review.decision.subjects.every((subject) =>
        latest.get(review.responsibleNodeId!)?.outputs.some((ref) =>
          canonicalFlowJson(ref) === canonicalFlowJson(subject)))))
    return reviewed?.decision?.subjects ?? [...run.children].reverse().find((child) =>
      eligible(child.nodeId) && latest.get(child.nodeId) === child && child.outputs.length
    )?.outputs
  }

  private assertExitReceipt(run: CoordinationRun): void {
    assertScopedExitReceipt(run)
    const graph = run.config.graph
    if (!graph || graph.inputProtocol === 'scoped-v2' || !graph.nodes.some((n) => n.loop)) return
    const roundFor = this.graphRoundFor(run, loopBodyInfo(graph), run.loopIterations ?? {})
    const expected = this.currentLegacyGraphExit(run, graph, roundFor)
    if (!expected || canonicalFlowJson(expected) !== canonicalFlowJson(run.outputs))
      throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'graph-replay')
  }

  private graphRoutingSnapshot(
    run: CoordinationRun, bodies: Map<string, LoopBodyInfo>, loopIterations: Record<string, number>
  ): { delivered: Set<string>; facts: StageEntryFacts; executionSkipped: Set<string> } {
    const roundFor = this.graphRoundFor(run, bodies, loopIterations)
    const facts = this.graphFacts(run, { bodies, loopIterations })
    const delivered = new Set(facts.deliveries.map((delivery) => delivery.nodeId))
    const executionSkipped = new Set<string>()
    for (const child of run.children) {
      if (run.stageRefreshRequired?.includes(child.nodeId)||child.state !== 'skipped' || (child.round ?? 1) !== roundFor(child.nodeId)) continue
      if (!this.verifiedExecutionSkip(run, child))
        throw new AgentRuntimeError('FLOW_TASK_CHECKPOINT_UNCONFIRMED', 'graph-route')
      executionSkipped.add(child.nodeId)
    }
    return { delivered, facts, executionSkipped }
  }

  private previousMaterialReservation(run: CoordinationRun, file: ProjectFile): number {
    if (!run.config.graph) return 0
    const graph = flowBusinessGraph(run.config.graph)
    const stage = graph.nodes.find((item) => item.nodeId === run.contextWaitStageKey)
    if (stage?.kind !== 'capability' || !stage.inputs) return 0
    const node = file.nodes.find((item) => item.id === stage.nodeId)
    if (!node) throw new AgentRuntimeError('FLOW_GRAPH_SCOPE_INVALID', 'graph-context')
    const bodies = loopBodyInfo(graph)
    const iterations = run.loopIterations ?? {}
    const { facts, delivered, executionSkipped } = this.graphRoutingSnapshot(run, bodies, iterations)
    const { edgeState } = flowRouteState(graph, facts, delivered, iterations,
      this.requiredGraphInput(file, graph), executionSkipped)
    const body = [...bodies.values()].find((loop) => loop.body.has(stage.nodeId))
    const round = body ? (iterations[body.carrierId] ?? 1) : iterations[stage.nodeId]
    const taskId = this.graphStageTaskId(run, stage.nodeId, round)
    return this.capabilityMaterialPlan(run, file, node, stage, facts, taskId,
      this.selectedIncomingEdges(run, stage, graph, facts, edgeState), 'preview').retainedBytes
  }

  /** Resolve the very same pinned ports for admission, the UI budget and command dispatch. */
  private capabilityMaterialPlan(
    run: CoordinationRun, file: ProjectFile, node: CanvasNode, next: FlowNode, facts: StageEntryFacts,
    taskId: string, selectedEdges: FlowGraph['edges'], mode: 'preview' | 'dispatch'
  ): CapabilityMaterialPlan {
    const materialRefs = new Map<FlowGraph['edges'][number], AgentFlowAssetRef>()
    const inputPorts = node.ports.filter((port) => port.dir === 'in')
    const materialEdges = selectedEdges
    const portOf = (edge: FlowGraph['edges'][number]): PortDecl | undefined =>
      inputPorts.find((port) => port.id === edge.to.portId)
    const textPorts = [
      ...new Set(
        materialEdges
          .filter((edge) => ['text', 'markdown'].includes(portOf(edge)?.type ?? ''))
          .map((edge) => edge.to.portId)
      )
    ]
    if (textPorts.length > 1)
      throw new AgentRuntimeError('FLOW_CONTEXT_MATERIAL_AMBIGUOUS', 'graph-context')
    let materialPortId: string
    if (textPorts.length === 1) materialPortId = textPorts[0]
    else {
      const anyPorts = [
        ...new Set(
          materialEdges
            .filter((edge) => {
              const port = portOf(edge)
              return port?.type === 'any' && port.cardinality === 'one'
            })
            .map((edge) => edge.to.portId)
        )
      ]
      if (anyPorts.length !== 1)
        throw new AgentRuntimeError(
          anyPorts.length > 1
            ? 'FLOW_CONTEXT_MATERIAL_AMBIGUOUS'
            : 'FLOW_CONTEXT_MATERIAL_UNSUPPORTED',
          'graph-context'
        )
      materialPortId = anyPorts[0]
    }
    const plans: MaterialEdgePlan[] = []
    for (const edge of materialEdges) {
      // This entire target is replaced. Its immutable delivery was already validated to build the original manifest.
      if (edge.to.portId === materialPortId) continue
      const upstream = run.children
        .filter((child) => child.nodeId === edge.from.nodeId && child.state === 'completed')
        .at(-1)
      if (!upstream) throw new AgentRuntimeError('FLOW_HANDOFF_INPUT_REJECTED', 'graph-capability')
      const port = portOf(edge)
      if (!port) throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'graph-capability')
      let ref = upstream.outputs.find(
        (output) =>
          output.sourceNodeId === edge.from.nodeId && output.sourcePortId === edge.from.portId
      )
      let value: FlowAssetValue
      if (ref) value = this.assets.resolveInputs(run.projectId, [ref])[0]!.value
      else {
        try {
          const request = {
            projectId: run.projectId,
            nodeId: edge.from.nodeId,
            portId: edge.from.portId,
            submissionId: `cap-input:${hash([taskId, edge.from.nodeId, edge.from.portId, edge.to.portId])}`,
            expectedGraphVersion: file.meta.graphVersion,
            traceId: run.traceId,
            spanId: run.spanId
          }
          // Never commit an alias while merely estimating the human wait. A later layout
          // save may advance graphVersion, but must not conflict with a phantom first submit.
          if (mode === 'preview') value = this.assets.previewForFlow(request)
          else {
            const version = this.assets.submitForFlow(request)
            ref = version.ref
            value = version.value
          }
        } catch (error) {
          if (
            port.required === false &&
            error instanceof FlowAssetError &&
            error.code === 'ASSET_OUTPUT_UNAVAILABLE'
          )
            continue
          throw error
        }
      }
      if (ref) materialRefs.set(edge, ref)
      const sourceFact = facts.deliveries.find(
        (delivery) => delivery.stageKey === edge.from.nodeId
      )
      const declaredInputs = next.inputs!
      const edgeInputs = declaredInputs.projectContext
        ? {
            selectors: declaredInputs.selectors,
            budgetBytes: declaredInputs.budgetBytes,
            ...(declaredInputs.overflow ? { overflow: declaredInputs.overflow } : {}),
            ...(declaredInputs.summarySelector
              ? { summarySelector: declaredInputs.summarySelector }
              : {})
          }
        : declaredInputs
      plans.push({
        edge,
        manifest: buildContextManifest(
          next.nodeId,
          edgeInputs,
          [
            {
              stageKey: edge.from.nodeId,
              nodeId: edge.from.nodeId,
              outputs: [value],
              humanDecided: sourceFact?.humanDecided ?? false,
              ...(sourceFact?.handoffNote ? { handoffNote: sourceFact.handoffNote } : {})
            }
          ],
          { includeAllCandidates: true }
        )
      })
    }
    const retainedPlans = plans.filter((plan) => plan.manifest.entries.length > 0)
    // Preserve the exact per-edge values. assembleContextManifest performs the
    // only global dedupe, so a prior global projection cannot drop or swap them.
    const preserved = retainedPlans.flatMap((plan) => plan.manifest.entries)
    const retainedBytes = uniqueContextContributions(preserved).reduce((sum, entry) => sum + entry.bytes, 0)
    return { materialPortId, materialRefs, retainedPlans, preserved, retainedBytes }
  }

  /**
   * ②：capability 图节点直接执行。按图数据边从已交付子节点输出编制固定输入，经
   * node.execute 同一账本端口执行（复用 renderer 执行器），回执 committed 才记交付。
   * 路由只认交付事实；不经 agent 分派、不调模型。
   * ⑥最小必要输入：声明 inputs 时按 ContextManifest 选择器裁剪——只喂选择器引用的上游源，
   * 校验预算/必需缺项（阻断不静默放行），manifest 记入子任务供追溯（与 agent 节点同口径）。
   */
  private async dispatchCapability(
    run: CoordinationRun,
    input: FlowAgentRun,
    next: FlowNode,
    graph: FlowGraph,
    facts: StageEntryFacts,
    edgeState: ReturnType<typeof flowRouteState>['edgeState'],
    loopIterations: Record<string, number>,
    signal: AbortSignal,
    beforeRefreshEffect?: () => ProjectFile
  ): Promise<boolean> {
    const file = beforeRefreshEffect ? beforeRefreshEffect() : this.check(run)
    const node = file.nodes.find((item) => item.id === next.nodeId)
    if (!node) throw new AgentRuntimeError('FLOW_GRAPH_SCOPE_INVALID', 'graph-capability')
    const capabilityBody = [...loopBodyInfo(graph).values()].find((info) =>
      info.body.has(next.nodeId)
    )
    const capabilityRound = capabilityBody
      ? (loopIterations[capabilityBody.carrierId] ?? 1)
      : undefined
    const loopSuffix = capabilityRound ?? loopIterations[next.nodeId]
    const taskId = hash([
      run.taskId,
      next.nodeId,
      ...(run.reworkRound ? [run.reworkRound] : []),
      ...(loopSuffix ? [`loop:${loopSuffix}`] : [])
    ])
    const prior = run.children.find((item) => item.taskId === taskId)
    const scopedPlan = graph.inputProtocol === 'scoped-v2'
      ? prior?.effectiveInputPlan ?? this.compileScopedStage(run, file, next, taskId, edgeState, loopSuffix)
      : undefined
    const scopedInputs = scopedPlan ? hostedCommandInputs(scopedPlan, next.nodeId) : undefined
    const waiting = node.type === 'composite'
      ? findCompositeCommandWait(this.db, run.projectId, taskId, next.nodeId)
      : undefined
    if (waiting && waiting.state !== 'satisfied' && prior) {
      prior.state = 'waiting'
      prior.compositeWait = { runId: waiting.runId, stepKey: waiting.stepKey }
      this.store.save(run)
      return this.wait(run, 'human.wait')
    }
    const resumeRequestId = waiting?.requestId ?? (prior?.compositeWait
      ? `${prior.compositeWait.runId}:${prior.compositeWait.stepKey}`
      : null)
    const commandId = `graph:${hash([taskId, 'capability', resumeRequestId])}`
    // ⑥最小必要输入：声明 inputs 时编制 manifest，校验预算/必需缺项，并据选择器筛选上游源。
    // BL-40：等待补料后的继续把人工精简材料作为文本输入注入；预算用替换清单重新校验。
    const material =
      run.contextWaitStageKey === next.nodeId && input.contextMaterial?.trim()
        ? input.contextMaterial.trim()
        : undefined
    let materialPortId: string | undefined
    let contextManifest: ContextManifest | undefined
    let selectedEdges: FlowGraph['edges'] | undefined
    let materialIncoming: FlowGraph['edges'] | undefined
    let materialRefs = new Map<FlowGraph['edges'][number], AgentFlowAssetRef>()
    if (next.inputs) {
      const original = buildContextManifest(
        next.nodeId,
        next.inputs,
        facts.deliveries,
        run.projectContextSnapshot ? { projectContext: run.projectContextSnapshot } : {}
      )
      contextManifest = original
      selectedEdges = this.selectedIncomingEdges(run, next, graph, facts, edgeState)
      if (!material && next.inputs.overflow === 'ask-human' && original.budget.exceeded) {
        const plan = this.capabilityMaterialPlan(run, file, node, next, facts, taskId, selectedEdges, 'preview')
        return this.waitForContextBudget(run, original, plan.retainedBytes)
      }
      if (original.missing.some((entry) => entry.required))
        throw new AgentRuntimeError('FLOW_CONTEXT_REQUIRED_MISSING', 'graph-context')
      if (!material && contextManifestBlocking(original))
        throw new AgentRuntimeError(
          original.budget.exceeded ? 'FLOW_CONTEXT_OVER_BUDGET' : 'FLOW_CONTEXT_REQUIRED_MISSING',
          'graph-context'
        )
      if (material) {
        // Original overflow may already have dropped optional candidates. Rebuild the
        // complete contribution universe before applying the confirmed replacement,
        // then re-apply the original budget to the exact effective set.
        const plan = this.capabilityMaterialPlan(run, file, node, next, facts, taskId, selectedEdges, 'dispatch')
        materialPortId = plan.materialPortId
        materialRefs = plan.materialRefs
        const { retainedPlans, preserved, retainedBytes } = plan
        if (contextMaterialBudget(material, retainedBytes, original.budget.limitBytes).exceeded)
          throw new AgentRuntimeError('FLOW_CONTEXT_OVER_BUDGET', 'graph-context')
        const replacement = buildContextManifest(next.nodeId, next.inputs, facts.deliveries, {
          humanMaterial: material,
          ...(run.projectContextSnapshot ? { projectContext: run.projectContextSnapshot } : {})
        })
        const human = replacement.entries.find((entry) => entry.sourceStageKey === 'human:context')
        if (!human) throw new AgentRuntimeError('FLOW_CONTEXT_MATERIAL_UNSUPPORTED', 'graph-context')
        const effective = assembleContextManifest(
          next.nodeId,
          original.budget.limitBytes,
          [...preserved, human],
          original.missing
        )
        const retainedOptionalDropped = effective.dropped.some((dropped) =>
          retainedPlans.some((plan) =>
            plan.manifest.entries.some(
              (entry) =>
                !entry.required &&
                entry.sourceStageKey === dropped.sourceStageKey &&
                entry.path === dropped.path
            )
          )
        )
        if (effective.budget.exceeded || retainedOptionalDropped)
          throw new AgentRuntimeError('FLOW_CONTEXT_OVER_BUDGET', 'graph-context')
        contextManifest = effective
        materialIncoming = retainedPlans.map((plan) => plan.edge)
      }
    }
    if (material && run.contextWaitStageKey === next.nodeId) {
      run.contextWaitStageKey = undefined
      run.contextWaitRetainedBytes = undefined
      run.contextWaitLimitBytes = undefined
    }
    const inputPorts = node.ports.filter((port) => port.dir === 'in')
    const incoming = scopedInputs ? [] : materialIncoming ?? selectedEdges ?? graph.edges.filter(
      (edge) => edge.to.nodeId === next.nodeId && edgeState(edge) === 'satisfied'
    )
    const inputsByPort = new Map<string, AgentFlowAssetRef[]>()
    for (const edge of incoming) {
      const upstream = run.children
        .filter((child) => child.nodeId === edge.from.nodeId && child.state === 'completed')
        .at(-1)
      if (!upstream) throw new AgentRuntimeError('FLOW_HANDOFF_INPUT_REJECTED', 'graph-capability')
      // BL-11 / G8：按边声明的真实端口接线，不再按数组下标猜端口。
      const port = inputPorts.find((candidate) => candidate.id === edge.to.portId)
      if (!port) throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'graph-capability')
      // 与 agent bind 的 freeze 同一机制：assets.submit 生成 sourceNodeId=上游节点的固定引用，
      // 与画布边 from 一致，账本输入源校验通过（raw 子任务 outputRefs 指向底层处理器，源不符）。
      let ref = materialRefs.get(edge) ?? upstream.outputs.find(
        (output) => output.sourceNodeId === edge.from.nodeId && output.sourcePortId === edge.from.portId
      )
      if (!ref) {
        try {
          ref = this.assets.submitForFlow({
            projectId: run.projectId,
            nodeId: edge.from.nodeId,
            portId: edge.from.portId,
            submissionId: `cap-input:${hash([taskId, edge.from.nodeId, edge.from.portId, edge.to.portId])}`,
            expectedGraphVersion: file.meta.graphVersion,
            traceId: run.traceId,
            spanId: run.spanId
          }).ref
        } catch (error) {
          const sourcePort = file.nodes.find((item) => item.id === edge.from.nodeId)
            ?.ports.find((item) => item.dir === 'out' && item.id === edge.from.portId)
          if (sourcePort?.required === false && error instanceof FlowAssetError &&
              error.code === 'ASSET_OUTPUT_UNAVAILABLE') continue
          throw error
        }
      }
      inputsByPort.set(port.id, [...(inputsByPort.get(port.id) ?? []), ref])
    }
    const inputs = scopedInputs?.inputs ?? [...inputsByPort].map(([targetPortId, assets]) => ({ targetPortId, assets }))
    const child: CoordinationRun['children'][number] = prior ?? {
      nodeId: next.nodeId,
      taskId,
      goal: next.goal,
      completion: next.completion,
      inputs: [],
      state: 'ready',
      outputs: [],
      ...(typeof loopSuffix === 'number' ? { round: loopSuffix } : {})
    }
    if (scopedPlan) child.effectiveInputPlan = scopedPlan
    if (contextManifest) child.contextManifest = contextManifest
    if (!prior) {
      run.children.push(child)
      run.decisions++
    }
    this.store.save(run)
    const dispatchEventId = resumeRequestId ? `${commandId}:dispatch` : `${taskId}:dispatch`
    if (!this.store.hasEvent(run, dispatchEventId, 'agent.dispatched'))
      this.emitTrustedEvent(run, dispatchEventId, 'agent.dispatched', run.revision)
    emitGatewayEvent(
      'agent.coordination.graph_dispatched',
      '按声明式图路由分派节点',
      {
        projectId: run.projectId,
        nodeId: run.nodeId,
        taskId: run.taskId,
        traceId: run.traceId,
        spanId: run.spanId
      },
      { attributes: { carrierNodeId: next.nodeId, kind: 'capability', inputCount: inputs.length } }
    )
    beforeRefreshEffect?.()
    const receipt = await this.specialists.executeNodeCommand(
      {
        schemaVersion: 1,
        kind: 'node.execute',
        commandId,
        projectId: run.projectId,
        taskId,
        agentNodeId: run.nodeId,
        targetNodeId: next.nodeId,
        parentCoordinatorTaskId: run.taskId,
        parentDeadlineAt: run.deadlineAt,
        ...(scopedInputs
          ? { routedInputEdgeIds: scopedInputs.routedInputEdgeIds, effectiveInputPlanHash: scopedPlan!.hash }
          : input.routedInputEdgeIds
            ? { routedInputEdgeIds: this.routedGraphCanvasEdgeIds(graph, file, edgeState, next.nodeId, incoming) }
            : {}),
        contractVersion: node.contractVersion,
        inputs,
        ...(material && materialPortId
          ? { contextMaterial: { targetPortId: materialPortId, text: material } }
          : {}),
        expectedSemanticRevision: projectSemanticRevision(file),
        traceId: run.traceId,
        spanId: run.spanId
      },
      signal
    )
    if ((receipt as typeof receipt & { effectiveInputPlanHash?: string }).effectiveInputPlanHash !== scopedPlan?.hash)
      throw new AgentRuntimeError('AGENT_RECEIPT_INVALID', 'effective-input-plan')
    if (signal.aborted || this.store.byTask(run.projectId, run.taskId)!.state === 'cancelled')
      return false
    if (receipt.state === 'skipped' && node.type === 'composite') {
      const pending = findCompositeCommandWait(this.db, run.projectId, taskId, next.nodeId)
      if (pending) {
        child.state = 'waiting'
        child.compositeWait = { runId: pending.runId, stepKey: pending.stepKey }
        this.store.save(run)
        return this.wait(run, 'human.wait')
      }
    }
    delete child.compositeWait
    if (receipt.state === 'skipped' && receipt.code === 'FLOW_EXECUTION_SKIPPED') {
      child.state = 'skipped'
      this.store.save(run)
      return true
    }
    if (receipt.state !== 'committed') {
      child.state = 'blocked'
      this.store.save(run)
      throw new AgentRuntimeError(receipt.code ?? 'FLOW_CHILD_BLOCKED', 'graph-capability')
    }
    child.outputs = receipt.outputRefs
    // BL-21：AI 产出、人采用——交付先挂起，人工在总览「继续」后放行下游。
    if (resolveFlowNodeDimensions(next).decider === 'human') {
      child.state = 'waiting'
      child.adoptionPending = true
      run.code = 'HUMAN_ADOPTION_REQUIRED'
      this.store.save(run)
      return this.wait(run, 'human.wait')
    }
    child.state = 'completed'
    this.store.save(run)
    this.emitTrustedEvent(run, `${taskId}:completed`, 'agent.completed', run.revision)
    return true
  }

  /**
   * ②：human-task 图节点停等人工提交。经 node.execute 同一账本端口触发 C4 执行器：
   * 无待提交→skipped（停等，不伪造成功）；人工经 humanTask.submit 写 pending 后续跑重新
   * 分派（新 commandId）→执行器应用提交→committed 投影交付。路由只认交付事实。
   */
  private async dispatchHumanTask(
    run: CoordinationRun,
    input: FlowAgentRun,
    next: FlowNode,
    graph: FlowGraph,
    facts: StageEntryFacts,
    edgeState: ReturnType<typeof flowRouteState>['edgeState'],
    signal: AbortSignal,
    refreshEffect?:()=>ProjectFile
  ): Promise<boolean> {
    const file = refreshEffect?refreshEffect():this.check(run)
    const node = file.nodes.find((item) => item.id === next.nodeId)
    if (!node) throw new AgentRuntimeError('FLOW_GRAPH_SCOPE_INVALID', 'graph-human-task')
    const humanBody = [...loopBodyInfo(graph).values()].find((info) =>
      info.body.has(next.nodeId)
    )
    const humanRound = humanBody ? (run.loopIterations?.[humanBody.carrierId] ?? 1) : undefined
    const loopSuffix = humanRound ?? (next.loop && !next.loop.body
      ? run.loopIterations?.[next.nodeId]
      : undefined)
    const taskId = hash([
      run.taskId,
      next.nodeId,
      ...(run.reworkRound ? [run.reworkRound] : []),
      ...(loopSuffix ? [`loop:${loopSuffix}`] : [])
    ])
    const prior = run.children.find((item) => item.taskId === taskId)
    const meta = shape(file, next.nodeId).meta
    // A draft, a stale formal submission or a plain Continue never claims another step.
    const binding = prior?.state === 'waiting'
      ? this.store.ownedHumanWait(run, next.nodeId, meta)
      : undefined
    if (prior?.state === 'waiting' && binding?.taskId !== taskId)
      throw new AgentRuntimeError('HUMAN_TASK_REVISION_CONFLICT', 'graph-human-task')
    const submitted = !!binding && hasBoundHumanSubmission(meta, binding)
    const plan = planHumanDispatch(run, taskId, submitted)
    if (plan.kind === 'blocked') throw new AgentRuntimeError(plan.code, 'graph-human-task')
    if (plan.kind === 'wait') return this.wait(run, 'human.wait')
    const { commandId } = plan
    const scopedPlan = graph.inputProtocol === 'scoped-v2'
      ? prior?.effectiveInputPlan ?? this.compileScopedStage(run, file, next, taskId, edgeState, loopSuffix)
      : undefined
    const scopedInputs = scopedPlan ? hostedCommandInputs(scopedPlan, next.nodeId) : undefined
    const child: CoordinationRun['children'][number] = prior ?? {
      nodeId: next.nodeId,
      taskId,
      goal: next.goal,
      completion: next.completion,
      inputs: [],
      state: 'ready',
      outputs: [],
      ...(typeof loopSuffix === 'number' ? { round: loopSuffix } : {})
    }
    if (!prior) {
      if (scopedPlan) {
        child.effectiveInputPlan = scopedPlan
      } else {
        const material = run.contextWaitStageKey === next.nodeId ? input.contextMaterial : undefined
        const manifest = prepareHumanTaskManifest(next, facts.deliveries, material)
        if (manifest?.budget.exceeded) return this.waitForContextBudget(run, manifest)
        if (manifest) child.contextManifest = manifest
        const incoming = this.selectedIncomingEdges(run, next, graph, facts, edgeState)
          .filter((edge) => !manifest || manifest.entries.some((entry) =>
            entry.sourceStageKey === edge.from.nodeId
          ))
        const inputsByPort = new Map<string, AgentFlowAssetRef[]>()
        for (const edge of incoming) {
          const upstream = run.children.findLast((item) =>
            item.nodeId === edge.from.nodeId && item.state === 'completed'
          )
          if (!upstream)
            throw new AgentRuntimeError('FLOW_HANDOFF_INPUT_REJECTED', 'graph-human-task')
          const port = node.ports.find((item) => item.dir === 'in' && item.id === edge.to.portId)
          if (!port) throw new AgentRuntimeError('AGENT_INPUT_TYPE_UNSUPPORTED', 'graph-human-task')
          // Prefer the original delivery. Logical Agent outputs may need a canvas alias, once.
          const ref = upstream.outputs.find((output) =>
            output.sourceNodeId === edge.from.nodeId && output.sourcePortId === edge.from.portId
          ) ?? this.assets.submitForFlow({
            projectId: run.projectId,
            nodeId: edge.from.nodeId,
            portId: edge.from.portId,
            submissionId: `human-input:${hash([taskId, edge.from.nodeId, edge.from.portId, edge.to.portId])}`,
            expectedGraphVersion: file.meta.graphVersion,
            traceId: run.traceId,
            spanId: run.spanId
          }).ref
          inputsByPort.set(port.id, [...(inputsByPort.get(port.id) ?? []), ref])
        }
        child.humanTaskInputs = [...inputsByPort].map(([targetPortId, assets]) => ({ targetPortId, assets }))
        child.routedInputEdgeIds = this.routedGraphCanvasEdgeIds(graph, file, edgeState, next.nodeId, incoming)
        if (material) {
          run.contextWaitStageKey = undefined
          run.contextWaitRetainedBytes = undefined
          run.contextWaitLimitBytes = undefined
        }
      }
      run.children.push(child)
    }
    const inputs = scopedInputs?.inputs ?? child.humanTaskInputs
    if (!inputs) throw new AgentRuntimeError('FLOW_INPUT_PLAN_INTEGRITY_INVALID', 'graph-human-task')
    child.humanTaskAttempt = humanTaskAttempt(commandId, submitted ? meta?.humanTaskPending : undefined)
    run.decisions += plan.charge
    this.store.save(run)
    const attempt = plan.charge ? 'open' : `resume:${run.waitRevision}`
    this.emitTrustedEvent(run, `${taskId}:dispatch:${attempt}`, 'agent.dispatched', run.revision)
    emitGatewayEvent(
      'agent.coordination.graph_dispatched',
      '按声明式图路由分派节点',
      {
        projectId: run.projectId,
        nodeId: run.nodeId,
        taskId: run.taskId,
        traceId: run.traceId,
        spanId: run.spanId
      },
      { attributes: { carrierNodeId: next.nodeId, kind: 'human-task', inputCount: inputs.length } }
    )
    let receipt
    try {
      if(refreshEffect){
        const fresh=refreshEffect(),freshMeta=shape(fresh,next.nodeId).meta
        const pinned=humanTaskAttempt(commandId,submitted?freshMeta?.humanTaskPending:undefined)
        if(!child.humanTaskAttempt||canonicalFlowJson(pinned)!==canonicalFlowJson(child.humanTaskAttempt)||
          (submitted&&(!binding||!hasBoundHumanSubmission(freshMeta,binding))))
          throw new AgentRuntimeError('HUMAN_TASK_REVISION_CONFLICT','selective-refresh')
      }
      receipt = await this.specialists.executeNodeCommand(
        {
          schemaVersion: 1,
          kind: 'node.execute',
          commandId,
          projectId: run.projectId,
          taskId,
          agentNodeId: run.nodeId,
          scopedHumanTask: true,
          parentCoordinatorTaskId: run.taskId,
          parentDeadlineAt: run.deadlineAt,
          ...(scopedInputs
            ? { routedInputEdgeIds: scopedInputs.routedInputEdgeIds, effectiveInputPlanHash: scopedPlan!.hash }
            : { routedInputEdgeIds: child.routedInputEdgeIds }),
          targetNodeId: next.nodeId,
          contractVersion: node.contractVersion,
          inputs,
          expectedSemanticRevision: projectSemanticRevision(file),
          traceId: run.traceId,
          spanId: run.spanId
        },
        signal
      )
    } catch (error) {
      if (signal.aborted || this.store.byTask(run.projectId, run.taskId)!.state === 'cancelled') {
        child.state = 'cancelled'
        this.store.save(run)
        return false
      }
      child.state = 'blocked'
      this.store.save(run)
      throw new AgentRuntimeError(
        error instanceof Error ? error.message : 'FLOW_CHILD_BLOCKED',
        'graph-human-task'
      )
    }
    if (signal.aborted || this.store.byTask(run.projectId, run.taskId)!.state === 'cancelled')
      return false
    if ((receipt as typeof receipt & { effectiveInputPlanHash?: string }).effectiveInputPlanHash !== scopedPlan?.hash)
      throw new AgentRuntimeError('AGENT_RECEIPT_INVALID', 'effective-input-plan')
    if (receipt.state === 'committed') {
      if (!submitted || !matchesAppliedHumanSubmission(child, shape(refreshEffect?refreshEffect():this.check(run), next.nodeId).meta))
        throw new AgentRuntimeError('AGENT_RECEIPT_INVALID', 'graph-human-task')
      if(refreshEffect){
        const a=child.humanTaskAttempt
        if(!a?.submissionHash||!child.refreshHumanOpen)throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
        child.refreshHumanApplied={commandId:a.commandId,submissionHash:a.submissionHash}
      }
      delete child.humanTaskAttempt
      child.state = 'completed'
      child.outputs = receipt.outputRefs
      child.handoffNote = receipt.handoffNote
      this.store.save(run)
      this.emitTrustedEvent(run, `${taskId}:completed`, 'agent.completed', run.revision)
      return true
    }
    if (receipt.state === 'skipped' && receipt.code === 'FLOW_EXECUTION_SKIPPED') {
      const wait = verifyHumanTaskWait(run.taskId, child, shape(refreshEffect?refreshEffect():this.check(run), next.nodeId).meta)
      child.humanTaskWaitRevision = wait.binding.waitRevision
      child.humanTaskViewHash = wait.viewHash
      if(refreshEffect){
        if(submitted||!child.humanTaskAttempt||child.humanTaskAttempt.submissionHash)
          throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
        child.refreshHumanOpen={commandId:child.humanTaskAttempt.commandId}
      }
      delete child.humanTaskAttempt
      child.state = 'waiting'
      this.store.save(run)
      return this.wait(run, 'human.wait')
    }
    if (receipt.state === 'cancelled') {
      child.state = 'cancelled'
      this.store.save(run)
      if (signal.aborted || this.store.byTask(run.projectId, run.taskId)!.state === 'cancelled')
        return false
      throw new AgentRuntimeError(receipt.code ?? 'AGENT_CANCELLED', 'graph-human-task')
    }
    child.state = receipt.state === 'failed' ? 'failed' : 'blocked'
    this.store.save(run)
    throw new AgentRuntimeError(
      receipt.state === 'pending' || receipt.state === 'unknown'
        ? 'FLOW_COMMAND_OUTCOME_UNKNOWN'
        : receipt.code ?? 'FLOW_CHILD_BLOCKED',
      'graph-human-task'
    )
  }

  /**
   * 一轮结束（body 出口全部交付）后评估退出条件：不满足且未达上限则开下一轮。
   * 退出条件仍只读交付事实；达到上限时由 settledNodes 强制落定。
   */
  private advanceLoopRounds(
    run: CoordinationRun,
    graph: FlowGraph,
    facts: StageEntryFacts,
    delivered: ReadonlySet<string>,
    bodies: Map<string, LoopBodyInfo>,
    loopIterations: Record<string, number>,
    skipped: ReadonlySet<string>
  ): boolean {
    let changed = false
    for (const [carrierId, info] of bodies) {
      const round = loopIterations[carrierId] ?? 0
      if (round < 1) continue
      const carrier = graph.nodes.find((node) => node.nodeId === carrierId)
      if (!carrier?.loop) continue
      if (![...info.exits].every((nodeId) => delivered.has(nodeId) || skipped.has(nodeId))) continue
      if (loopExitConditionSatisfied(carrier, facts)) continue
      if (round >= carrier.loop.maxIterations) continue
      loopIterations[carrierId] = round + 1
      run.loopIterations = loopIterations
      changed = true
    }
    if (changed) this.store.save(run)
    return changed
  }

  /** O4-P3/P4：图模式交付事实——stageKey 即节点 id；循环节点取最近一次迭代交付。只读权威资产与续接记录。 */
  private graphFacts(
    run: CoordinationRun,
    scope?: { bodies: Map<string, LoopBodyInfo>; loopIterations: Record<string, number> }
  ): StageEntryFacts {
    const roundFor = scope && this.graphRoundFor(run, scope.bodies, scope.loopIterations)
    const latestByNode = new Map<string, (typeof run.children)[number]>()
    for (const child of run.children) {
      if (run.stageRefreshRequired?.includes(child.nodeId)||child.state !== 'completed' || (roundFor && (child.round ?? 1) !== roundFor(child.nodeId))) continue
      latestByNode.set(child.nodeId, child)
    }
    const deliveries: StageDeliveryFact[] = []
    const graphNodes = run.config.graph?.nodes ?? []
    for (const child of latestByNode.values()) {
      const versions = this.assets.resolveInputs(run.projectId, child.outputs)
      // Agent 查询 specialist 的人工续接；capability 读取 BL-21 采用时持久化的决定事实。
      const isAgent = graphNodes.find((node) => node.nodeId === child.nodeId)?.kind === 'agent'
      deliveries.push({
        stageKey: child.nodeId,
        nodeId: child.nodeId,
        outputs: versions.map((version) => version.value),
        handoffNote: isAgent
          ? this.specialists.deliveryHandoff(run.projectId, child.nodeId, child.taskId)
          : child.handoffNote,
        humanDecided: isAgent
          ? this.specialists.humanDecision(
              { projectId: run.projectId, nodeId: child.nodeId },
              run.taskId,
              child.taskId
            )
          : child.humanDecided === true
      })
    }
    // ⑥审核门禁：审核通过即视为该审核节点"已交付"（交付物=被审核通过的固定版本资产），
    // 下游受控节点据此放行；驳回/待审不交付，下游边不触发。返工由 reviews.step 控制。
    const effectiveReviews: StageEntryFacts['reviews'] = []
    for (const review of run.reviews ?? []) {
      if(run.stageRefreshRequired?.includes(review.nodeId))continue
      if (review.state !== 'passed') {
        effectiveReviews.push({nodeId: review.nodeId, state: review.state})
        continue
      }
      const owner = review.responsibleNodeId && latestByNode.get(review.responsibleNodeId)
      const isChild = !!review.responsibleNodeId && run.childIds.includes(review.responsibleNodeId)
      if (!review.decision?.passed || !review.decision.subjects.length ||
          (isChild && (!owner || !review.decision.subjects.every((subject) =>
            owner.outputs.some((ref) => canonicalFlowJson(ref) === canonicalFlowJson(subject)))))) continue
      effectiveReviews.push({nodeId: review.nodeId, state: review.state})
      const versions = this.assets.resolveInputs(run.projectId, review.decision.subjects)
      deliveries.push({
        stageKey: review.nodeId,
        nodeId: review.nodeId,
        outputs: versions.map((version) => version.value),
        humanDecided: false
      })
    }
    return {
      deliveries,
      reviews: effectiveReviews
    }
  }

  /** 由权威资产与续接记录构造阶段交付事实（不接受调用方正文）。 */
  private stageFacts(run: CoordinationRun): StageEntryFacts {
    const stageByNode = new Map(run.config.stages!.map((stage) => [stage.nodeId, stage]))
    const deliveries: StageDeliveryFact[] = []
    for (const child of run.children) {
      const stage = stageByNode.get(child.nodeId)
      if (!stage || run.stageRefreshRequired?.includes(child.nodeId) || child.state !== 'completed') continue
      const versions = this.assets.resolveInputs(run.projectId, child.outputs)
      deliveries.push({
        stageKey: stage.stageKey,
        nodeId: child.nodeId,
        outputs: versions.map((version) => version.value),
        handoffNote: this.specialists.deliveryHandoff(run.projectId, child.nodeId, child.taskId),
        humanDecided: this.specialists.humanDecision(
          { projectId: run.projectId, nodeId: child.nodeId },
          run.taskId,
          child.taskId
        )
      })
    }
    return {
      deliveries,
      reviews: (run.reviews ?? []).filter(review=>!run.stageRefreshRequired?.includes(review.nodeId)).map((review) => ({ nodeId: review.nodeId, state: review.state }))
    }
  }

  /**
   * AF-02：预览阶段输入编制（只读）。返回当前已交付事实下该阶段会采用的清单摘要；
   * includeBody=false 时不含正文（默认），正文显式读取才返回。无运行/无阶段声明返回 null。
   */
  previewStageContext(
    input: Identity,
    stageKey: string,
    includeBody = false
  ): {
    stageKey: string
    manifestHash: string
    entries: Array<{
      sourceStageKey: string
      path: string
      kind: string
      bytes: number
      required: boolean
      purpose?: string
      value?: unknown
    }>
    missing: ContextManifest['missing']
    dropped: ContextManifest['dropped']
    budget: ContextManifest['budget']
    blocking: boolean
  } | null {
    const run = this.store.latest(input.projectId, input.nodeId)
    if (!run || !run.config.stages) return null
    const stage = run.config.stages.find((item) => item.stageKey === stageKey)
    if (!stage || !stage.inputs) return null
    const manifest = buildContextManifest(
      stageKey,
      stage.inputs,
      this.stageFacts(run).deliveries,
      run.projectContextSnapshot ? { projectContext: run.projectContextSnapshot } : {}
    )
    return {
      stageKey,
      manifestHash: manifest.manifestHash,
      entries: manifest.entries.map((entry) => ({
        sourceStageKey: entry.sourceStageKey,
        path: entry.path,
        kind: entry.kind,
        bytes: entry.bytes,
        required: entry.required,
        ...(entry.purpose ? { purpose: entry.purpose } : {}),
        ...(includeBody ? { value: entry.value } : {})
      })),
      missing: manifest.missing,
      dropped: manifest.dropped,
      budget: manifest.budget,
      blocking: contextManifestBlocking(manifest)
    }
  }

  /** AF-05：为已完成阶段同步交付验收记录（引用既有不可变资产，不复制全文）。 */
  private recordStageDeliveries(run: CoordinationRun): void {
    const stageByNode = new Map(
      (run.config.executionMode === 'graph'
        ? (run.config.graph?.nodes ?? []).map((node) => ({ nodeId: node.nodeId, stageKey: node.nodeId }))
        : run.config.stages ?? []
      ).map((stage) => [stage.nodeId, stage])
    )
    const records = run.stageDeliveries ?? []
    const reviewsPassed = !(run.reviews ?? []).some((review) => review.state !== 'passed')
    for (const child of run.children) {
      const stage = stageByNode.get(child.nodeId)
      if (!stage||child.state!=='completed'||!child.outputs.length||run.children.findLast(x=>x.nodeId===child.nodeId)?.taskId!==child.taskId||run.stageRefreshRequired?.includes(child.nodeId)) continue
      if (run.config.graph?.nodes.some((node) => node.nodeId === child.nodeId && node.professional) &&
          !child.professionalDelivery) continue
      if (records.some((record) => record.taskId === child.taskId && !record.stale)) continue
      const isAgent =
        run.config.executionMode !== 'graph' ||
        run.config.graph?.nodes.some(
          (node) => node.nodeId === child.nodeId && node.kind === 'agent'
        ) === true
      records.push(
        StageDeliveryRecordSchema.parse({
          schemaVersion: 1,
          stageKey: stage.stageKey,
          nodeId: child.nodeId,
          taskId: child.taskId,
          outputRefs: child.outputs,
          handoffNote:
            child.handoffNote ??
            (isAgent
              ? this.specialists.deliveryHandoff(run.projectId, child.nodeId, child.taskId)
              : undefined),
          ...(child.contextManifest
            ? { contextManifestHash: child.contextManifest.manifestHash }
            : {}),
          ...(child.executionEnvelope
            ? { envelopeHash: `sha256:${hash(child.executionEnvelope)}` }
            : {}),
          humanDecided: isAgent
            ? this.specialists.humanDecision(
                { projectId: run.projectId, nodeId: child.nodeId },
                run.taskId,
                child.taskId
              )
            : child.humanDecided === true,
          reviewPassed: child.professionalDelivery
            ? (run.reviews ?? []).filter((review) => review.responsibleNodeId === child.nodeId)
                .every((review) => review.state === 'passed')
            : reviewsPassed,
          definitionRevision: `sha256:${run.scopeRevision}`,
          acceptedAt: Date.now(),
          stale: false
        })
      )
    }
    run.stageDeliveries = records
  }

  /**
   * C 组：返工影响预览（只读）。列出将作废的交付/子任务与保留项，供 GUI 确认弹窗
   * 与 CLI/MCP 预检使用；不修改运行事实、不占占用、不重发命令。
   */
  private reworkTargets(
    run: CoordinationRun,
    stageKey: string
  ): { index: number; affected: FlowStageReworkImpact['willRerunStages'] } | null {
    if (run.config.executionMode === 'fixed-order' && run.config.stages) {
      const index = run.config.stages.findIndex((stage) => stage.stageKey === stageKey)
      if (index < 0) throw new AgentRuntimeError('FLOW_STAGE_MISSING', 'rework-preview')
      return { index, affected: run.config.stages.slice(index) }
    }
    if (run.config.executionMode !== 'graph' || !run.config.graph) return null
    const graph = run.config.graph
    const index = graph.nodes.findIndex((node) => node.nodeId === stageKey)
    if (index < 0) throw new AgentRuntimeError('FLOW_STAGE_MISSING', 'rework-preview')
    const file = this.check(run)
    const dependencies: Array<[string, string]> = []
    for (const review of run.reviews ?? []) {
      const config = ReviewNodeConfigSchema.parse(JSON.parse(shape(file, review.nodeId).props.config))
      if (review.responsibleNodeId) dependencies.push([review.responsibleNodeId, review.nodeId])
      for (const source of config.subjectSources) dependencies.push([source.nodeId, review.nodeId])
      for (const nodeId of config.gatedNodeIds) dependencies.push([review.nodeId, nodeId])
    }
    const affected = graphReworkNodes(graph, stageKey, dependencies)
    return {
      index,
      affected: graph.nodes.filter((node) => affected.has(node.nodeId))
        .map((node) => ({ stageKey: node.nodeId, nodeId: node.nodeId }))
    }
  }

  /** Read-only adoption assessment. Never call legacy rework, record deliveries, or dispatch. */
  stageRevisionPlan(run:CoordinationRun,nodeId:string,newTaskId:string,existingGate:boolean):{
    affected:string[];retained:string[];plan?:HostedEffectiveInputPlanReceipt
  } {
    this.assertNoPendingStageRevision(run)
    const file=this.check(run),graph=run.config.graph,stage=graph?.nodes.find(n=>n.nodeId===nodeId)
    if(!graph||graph.inputProtocol!=='scoped-v2'||run.config.executionMode!=='graph'||!stage||stage.kind!=='agent'||!stage.professional||stage.professional.approval!=='human'||stage.piSkillMethod||graph.exits.includes(nodeId)||run.stageRevision||this.active.has(taskKey(run)))
      throw new AgentRuntimeError('FLOW_STAGE_REVISION_UNSUPPORTED','stage-revision')
    if(this.store.latest(run.projectId,run.nodeId)?.taskId!==run.taskId||(existingGate?run.state!=='waiting':!['completed','waiting'].includes(run.state)&&!(run.state==='blocked'&&run.code==='FLOW_STAGE_REFRESH_REQUIRED'&&run.stageRefreshRequired?.length)))throw new AgentRuntimeError('FLOW_STAGE_REVISION_CONFLICT','stage-revision')
    const child=run.children.findLast(c=>c.nodeId===nodeId)
    if(!child||(existingGate?child.state!=='waiting':child.state!=='completed'))throw new AgentRuntimeError('FLOW_STAGE_REVISION_UNVERIFIED','stage-revision')
    if(run.children.some(c=>!['completed','failed','cancelled','skipped'].includes(c.state)&&!(existingGate&&c.taskId===child.taskId)))throw new AgentRuntimeError('FLOW_STAGE_REVISION_BUSY','stage-revision')
    this.assertRevisionCommandsKnown(run)
    for(const id of run.scopeIds){const owner=this.store.owner(run.projectId,id);if(owner&&owner!==run.taskId||existingGate&&owner!==run.taskId)throw new AgentRuntimeError('FLOW_CONTROL_OCCUPIED','stage-revision')}
    const scope=this.reworkTargets(run,nodeId);if(!scope)throw new AgentRuntimeError('FLOW_STAGE_REVISION_UNSUPPORTED','stage-revision')
    const business=flowBusinessGraph(graph),affected=scope.affected.map(x=>x.nodeId).filter(id=>id!==nodeId&&business.nodes.some(n=>n.nodeId===id))
    // Current text/JSON slice excludes loop dependencies and own AI-review; never guess approval.
    if([...loopBodyInfo(graph).values()].some(x=>x.body.has(nodeId)||affected.some(id=>x.body.has(id)))||stage.loop||run.reviews?.some(x=>x.responsibleNodeId===nodeId))throw new AgentRuntimeError('FLOW_STAGE_REVISION_UNSUPPORTED','stage-revision')
    const retained=business.nodes.map(n=>n.nodeId).filter(id=>id!==nodeId&&!affected.includes(id))
    const blocker=reworkBudgetBlock(run,affected.length+1,Date.now())
    if(blocker||(run.revisionOrdinal??0)>=10)throw new AgentRuntimeError(blocker??'FLOW_REWORK_BUDGET_EXHAUSTED','stage-revision')
    if(existingGate)return {affected,retained}
    const iterations=run.loopIterations??{},bodies=loopBodyInfo(business)
    const {facts,delivered,executionSkipped}=this.graphRoutingSnapshot(run,bodies,iterations)
    const {edgeState}=flowRouteState(business,facts,delivered,iterations,this.requiredGraphInput(file,business),executionSkipped)
    const plan=this.compileScopedStage(run,file,stage,newTaskId,edgeState,child.round)
    if(plan.receipt.blocking)throw new AgentRuntimeError('FLOW_STAGE_REVISION_INPUT_CHANGED','stage-revision')
    return {affected,retained,plan}
  }
  assertRevisionCommandsKnown(run:CoordinationRun):void {
    // A local external dispatch owns an independent taskId. Do not release or
    // republish a controlled target while that exact project's command is unknown.
    const rows=this.db.prepare("SELECT task_id,target_node_id FROM flow_commands WHERE project_id=? AND state IN ('pending','unknown')").all(run.projectId) as {task_id:string;target_node_id:string}[]
    const tasks=new Set([run.taskId,...run.children.map(c=>c.taskId)]), scope=new Set(run.scopeIds)
    if(rows.some(row=>tasks.has(row.task_id)||scope.has(row.target_node_id)))throw new AgentRuntimeError('FLOW_COMMAND_OUTCOME_UNKNOWN','stage-revision')
  }
  /** A reoccupies legal scope and compiles a new, exact task plan; existing formal refs stay live. */
  prepareStageRevision(run:CoordinationRun,nodeId:string,taskId:string,revisionId:string,baseRef:AgentFlowAssetRef,baseDigest:string,expectedPlanHash:string):AgentTaskSnapshot {
    if(!this.db.inTransaction)throw new AgentRuntimeError('FLOW_STAGE_REVISION_UNSUPPORTED','stage-revision')
    const assessed=this.stageRevisionPlan(run,nodeId,taskId,false)
    if(!assessed.plan||assessed.plan.hash!==expectedPlanHash)throw new AgentRuntimeError('FLOW_STAGE_REVISION_INPUT_CHANGED','stage-revision')
    const old=run.children.findLast(c=>c.nodeId===nodeId),node=run.config.graph?.nodes.find(n=>n.nodeId===nodeId),scoped=node?.scopedInputs,budget=scoped?.requestBudgetBytes
    if(!old||!node||!scoped||typeof budget!=='number'||!Number.isSafeInteger(budget)||budget<=0)throw new AgentRuntimeError('FLOW_STAGE_REVISION_INPUT_CHANGED','stage-revision')
    const round=(old.stageRevisionRound??1)+1
    this.store.reoccupy(run,run.scopeIds)
    const candidate=this.specialists.describeScopedAssignment({projectId:run.projectId,nodeId,requestId:taskId,traceId:run.traceId,spanId:run.spanId,action:'start'}, {coordinatorTaskId:run.taskId,plan:assessed.plan,requestBudgetBytes:budget,observations:scoped.observations})
    this.bindAssignmentHumanGate(run,candidate)
    if(!candidate.humanGatePolicy?.allowed.includes('edit'))throw new AgentRuntimeError('HUMAN_DECISION_NOT_ALLOWED','stage-revision')
    candidate.humanGatePolicy={allowed:['edit']}
    candidate.revisionOf={revisionId,oldTaskId:old.taskId,round,baseRef,baseDigest}
    const envelope=this.professional.prepare(node,candidate,run.nodeId)
    run.children.push({nodeId,taskId,goal:old.goal,completion:old.completion,inputs:candidate.directInputs,state:'waiting',outputs:[],round:old.round,stageRevisionRound:round,effectiveInputPlan:assessed.plan,executionEnvelope:envelope,publicationInputEdges:old.publicationInputEdges})
    run.stageRevision={revisionId,oldTaskId:old.taskId,newTaskId:taskId};run.revisionOrdinal=(run.revisionOrdinal??0)+1
    run.state='waiting';run.waitRevision++
    // Durable state event only: no renderer publication in transaction A.
    this.store.event(run,`stage-revision:${revisionId}:A`,'flow.rework',run.revision,'system')
    return candidate
  }
  submitWorkspaceEdit(input:import('../../shared/agent-flow/desktop-tasks').FlowAgentCollaboration):FlowAgentReply['refs']{
    return this.specialists.submitStageRevisionEdit(input)
  }
  async publishStageRevision(grant:AgentPublication):Promise<void>{await this.publish(grant,AbortSignal.timeout(30000))}
  private assertNoPendingStageRevision(run:CoordinationRun):void {
    if(run.stageRevision||run.stageRefresh||this.db.prepare("SELECT 1 FROM flow_stage_revisions WHERE project_id=? AND run_id=? AND phase='published'").get(run.projectId,run.taskId))throw new AgentRuntimeError('FLOW_STAGE_REVISION_BUSY','stage-revision')
  }

  previewStageRework(input: Identity, stageKey: string): FlowStageReworkImpact | null {
    const run = this.store.latest(input.projectId, input.nodeId)
    if (!run) return null
    const targets = this.reworkTargets(run, stageKey)
    if (!targets) return null
    const { index, affected } = targets
    if (run.config.executionMode === 'graph') this.recordStageDeliveries(run)
    const affectedNodes = new Set(affected.map((stage) => stage.nodeId))
    const staleDeliveries = (run.stageDeliveries ?? [])
      .filter((record) => affectedNodes.has(record.nodeId))
      .map((record) => ({
        stageKey: record.stageKey,
        nodeId: record.nodeId,
        acceptedAt: record.acceptedAt,
        outputCount: record.outputRefs.length
      }))
    const keptDeliveries = (run.stageDeliveries ?? []).filter(
      (record) => !affectedNodes.has(record.nodeId)
    ).length
    const activeChildCount = run.children.filter(
      (child) =>
        affectedNodes.has(child.nodeId) &&
        !['completed', 'failed', 'cancelled', 'skipped'].includes(child.state) &&
        !(
          run.config.graph?.inputProtocol === 'scoped-v2' &&
          run.state === 'blocked' && run.code === 'HUMAN_REJECTED' &&
          ['waiting', 'blocked'].includes(child.state) &&
          this.specialists.isScopedRejection(
            { projectId: run.projectId, nodeId: child.nodeId }, run.taskId, child.taskId
          )
        )
    ).length
    const unresolved = this.db
      .prepare(
        "SELECT 1 FROM flow_commands WHERE project_id=? AND task_id=? AND state IN ('pending','unknown') LIMIT 1"
      )
      .get(run.projectId, run.taskId) || run.children.some((child) => this.db.prepare(
      "SELECT 1 FROM flow_commands WHERE project_id=? AND task_id=? AND state IN ('pending','unknown') LIMIT 1"
    ).get(run.projectId, child.taskId))
    const blockedReason = this.active.has(taskKey(run))
      ? 'AGENT_TASK_BUSY'
      : !['completed', 'waiting', 'blocked'].includes(run.state)
        ? 'FLOW_STAGE_REWORK_BUSY'
        : (run.reworkRound ?? 0) >= 10
          ? 'FLOW_REWORK_BUDGET_EXHAUSTED'
          : unresolved
            ? 'FLOW_COMMAND_OUTCOME_UNKNOWN'
            : activeChildCount > 0
              ? 'FLOW_STAGE_REWORK_ACTIVE_CHILD'
              : reworkBudgetBlock(run, affected.length, Date.now())
    return {
      stageKey,
      stageIndex: index + 1,
      round: run.reworkRound ?? 0,
      nextRound: (run.reworkRound ?? 0) + 1,
      maxRounds: 10,
      willRerunStages: affected.map((stage) => ({ stageKey: stage.stageKey, nodeId: stage.nodeId })),
      staleDeliveries,
      keptDeliveries,
      activeChildCount,
      canRework: !blockedReason,
      ...(blockedReason ? { blockedReason } : {})
    }
  }

  /**
   * AF-05：局部返工——从指定阶段起重跑，仅影响该阶段及其下游；上游已完成阶段不重跑。
   * 旧交付移入 reworkHistory（不改写），下游交付标 stale；子任务身份用新轮次派生。
   * 有界：返工轮次上限 10；unknown/pending 命令未结算时拒绝（不盲目重发）。
   */
  reworkStage(input: Identity, stageKey: string): FlowAgentView {
    const run = this.store.latest(input.projectId, input.nodeId)
    const impact = this.previewStageRework(input, stageKey)
    if (!run || !impact)
      throw new AgentRuntimeError('FLOW_STAGE_REWORK_UNSUPPORTED', 'rework')
    this.assertNoPendingStageRevision(run)
    if(run.stageRefreshRequired?.length)throw new AgentRuntimeError('FLOW_STAGE_REVISION_BUSY','stage-revision')
    if (!impact.canRework)
      throw new AgentRuntimeError(impact.blockedReason ?? 'FLOW_STAGE_REWORK_BUSY', 'rework')
    this.check(run)
    if (run.config.executionMode === 'graph') this.recordStageDeliveries(run)
    const affected = new Set(impact.willRerunStages.map((stage) => stage.nodeId))
    const history = run.reworkHistory ?? []
    const kept: CoordinationRun['stageDeliveries'] = []
    for (const record of run.stageDeliveries ?? []) {
      if (affected.has(record.nodeId)) history.push({ ...record, stale: true })
      else kept.push(record)
    }
    const invalidatedWaits = run.children.flatMap((child) =>
      affected.has(child.nodeId) && child.compositeWait ? [child.compositeWait.runId] : []
    )
    const rejected = run.children.filter((child) =>
      affected.has(child.nodeId) && ['waiting', 'blocked'].includes(child.state)
    )
    // 移除受影响阶段的子任务（上游保留）；旧 specialist 任务作为历史保留在任务表。
    run.children = run.children.filter((child) => !affected.has(child.nodeId))
    run.stageDeliveries = kept
    run.reworkHistory = history
    run.reworkRound = (run.reworkRound ?? 0) + 1
    run.skippedNodeIds = undefined
    run.stalledNodeIds = undefined
    if (run.config.executionMode === 'graph') {
      for (const nodeId of affected) delete run.loopIterations?.[nodeId]
      run.reviews = run.reviews?.map((review) => affected.has(review.nodeId)
        ? {
            nodeId: review.nodeId,
            responsibleNodeId: review.responsibleNodeId,
            requestId: hash([run.taskId, review.nodeId, run.reworkRound, 0]),
            state: 'ready',
            round: 0
          }
        : review)
      run.decisions = 0
      run.controlSteps = 0
    }
    run.outputs = []
    run.code = undefined
    run.decisionPending = false
    run.state = 'waiting'
    run.waitRevision++
    this.db.transaction(() => {
      // The business deadline can pass between preview and the first durable mutation.
      const blocked = reworkBudgetBlock(run, affected.size, Date.now())
      if (blocked) throw new AgentRuntimeError(blocked, 'rework')
      // Recheck the exact gate and release its occupied worker atomically with the rewind.
      for (const child of rejected)
        this.specialists.supersedeScopedRejection(
          { projectId: run.projectId, nodeId: child.nodeId }, run.taskId, child.taskId
        )
      this.store.reoccupy(run, run.scopeIds)
      for (const childRunId of invalidatedWaits)
        cancelWaitingCompositeRun(childRunId, run.projectId, this.db)
      this.emitTrustedEvent(run, `${run.taskId}:rework:${run.reworkRound}`, 'flow.rework', run.revision)
    })()
    emitGatewayEvent(
      'agent.coordination.stage_rework',
      '阶段局部返工',
      {
        projectId: run.projectId,
        nodeId: run.nodeId,
        taskId: run.taskId,
        traceId: run.traceId,
        spanId: run.spanId
      },
      {
        attributes: {
          stageKey,
          round: run.reworkRound,
          affectedCount: affected.size
        }
      }
    )
    return this.view(run)
  }

  private async executeAssignmentWave(
    run: CoordinationRun,
    children: CoordinationRun['children'],
    prepared: Map<string, AgentTaskSnapshot>,
    signal: AbortSignal
  ): Promise<boolean> {
    // A full conflict-free wave is independent of the configured execution cap.
    // Never admit a later overlapping/dependent target until the earlier wave publishes.
    const independent = new Set(
      assignmentWaves(children, prepared, this.check(run), 4)[0]?.map((item) => item.nodeId)
    )
    const eligible = children.filter((child) => independent.has(child.nodeId))
    const capacity = Math.max(1, Math.min(4, run.config.maxParallelTasks ?? 1))
    type Child = CoordinationRun['children'][number]
    type Settlement = { child: Child; reply: FlowAgentReply } | { child: Child; error: unknown }
    const active = new Map<string, Promise<Settlement>>()
    const completed = new Map<string, FlowAgentReply>()
    const launch = async (child: Child): Promise<Settlement> => {
      try {
        const reply = await AsyncLocalStorageProviderSingleton.runWithConfig(
          {},
          () => {
            if (signal.aborted) throw new AgentRuntimeError('AGENT_CANCELLED', 'handoff')
            return this.specialists.runAssignment(
              {
                projectId: run.projectId, action: 'start', nodeId: child.nodeId,
                requestId: child.taskId, expectedTaskId: child.taskId,
                traceId: run.traceId, spanId: run.spanId
              },
              child, run.taskId, prepared.get(child.nodeId)
            )
          },
          true
        )
        return { child, reply }
      } catch (error) {
        return { child, error }
      }
    }
    let failure: unknown
    let waiting = false
    let next = 0
    const cancelled = (): boolean =>
      signal.aborted || this.store.byTask(run.projectId, run.taskId)?.state === 'cancelled'
    do {
      const stored = this.store.byTask(run.projectId, run.taskId)
      if (!stored || signal.aborted || stored.state === 'cancelled') return false
      while (!failure && !waiting && !stored.paused && next < eligible.length && active.size < capacity) {
        const child = eligible[next++]
        try {
          this.ensureBudget(run)
          this.check(run)
          if (child.state !== 'ready') {
            child.state = 'ready'
            this.store.save(run)
          }
          active.set(child.taskId, launch(child))
        } catch (error) {
          failure = error
        }
      }
      if (!active.size) break
      const result = await Promise.race(active.values())
      if (cancelled()) return false
      const child = result.child
      active.delete(child.taskId)
      if ('error' in result) {
        child.state = 'blocked'
        failure ??= result.error ?? new AgentRuntimeError('FLOW_CHILD_BLOCKED', 'handoff')
      } else {
        child.state = result.reply.task.state
        child.outputs = result.reply.refs
        if (child.state === 'completed') completed.set(child.taskId, result.reply)
        else if (child.state === 'waiting') waiting = true
        else failure ??= new AgentRuntimeError(result.reply.task.code ?? 'FLOW_CHILD_BLOCKED', 'handoff')
      }
      this.store.save(run)
    } while (active.size || next < eligible.length)
    // Keep visible publication and state-machine events in declaration order even
    // when later branches free a slot before a slower earlier branch.
    for (const child of eligible) {
      const reply = completed.get(child.taskId)
      if (!reply) continue
      if (cancelled()) return false
      try {
        await this.publishChild(run, child.nodeId, reply, signal)
        if (cancelled()) return false
        this.emitTrustedEvent(run, `${child.taskId}:completed`, 'agent.completed', run.revision)
      } catch (error) {
        failure ??= error
      }
    }
    if (failure) throw failure
    return waiting
  }

  /** Read saved execution facts first; restoration republishes only already committed results. */
  private async recover(input: FlowAgentRun): Promise<FlowAgentReply> {
    const run = this.store.latest(input.projectId, input.nodeId)
    if (
      !run ||
      run.taskId !== input.expectedTaskId ||
      run.waitRevision !== input.expectedWaitRevision
    )
      throw new AgentRuntimeError('RESUME_CONFLICT', 'recovery')
    if (this.active.has(taskKey(run))) throw new AgentRuntimeError('AGENT_TASK_BUSY', 'recovery')
    const terminalOnEntry = terminal(run)
    const context = {
      projectId: run.projectId,
      nodeId: run.nodeId,
      taskId: run.taskId,
      traceId: input.traceId,
      spanId: input.spanId
    }
    let failed = false
    const controller = new AbortController()
    this.active.set(taskKey(run), controller)
    this.activeRequests.set(controller, input.requestId)
    emitGatewayEvent('agent.coordination.started', '主控执行事实核对开始', context, {
      attributes: { phase: input.action, resumesTraceId: run.traceId }
    })
    try {
      this.check(run)
      if (terminal(run) || run.state === 'waiting') {
        if (terminal(run)) this.store.release(run)
        return this.reply(run)
      }
      const reasons: string[] = []
      let canRestore = false
      let observed = false
      if (run.decisionPending) reasons.push('FLOW_MODEL_OUTCOME_UNKNOWN')
      const savedResult = (id: string): Record<string, unknown> | null => {
        try {
          return JSON.parse(String(shape(this.check(run), id).meta?.nodeResult ?? 'null'))
        } catch {
          return null
        }
      }
      for (const cycle of run.reviews ?? []) {
        if (cycle.state === 'passed') {
          const file = this.check(run)
          const record = this.reports.approval(file, cycle.nodeId)
          if (!record) reasons.push('FLOW_REVIEW_NOT_READY')
          else assertScopedReviewRecord(run, file, this.assets, cycle, record)
        }
        if (cycle.state !== 'pending') continue
        const file = this.check(run),
          record = this.reports.forRequest(run.projectId, cycle.requestId)
        if (!record || record.signature !== reviewBinding(file, cycle.nodeId).signature) {
          reasons.push('FLOW_REVIEW_OUTCOME_UNKNOWN')
          continue
        }
        try {
          assertScopedReviewRecord(run, file, this.assets, cycle, record, false)
          assertCoordinatorReviewOutput(
            file,
            cycle.nodeId,
            record.decision,
            run.children.find((child) => child.nodeId === cycle.responsibleNodeId)?.outputs ?? []
          )
        } catch {
          reasons.push('FLOW_REVIEW_NOT_READY')
          continue
        }
        observed = true
        const projected = (): boolean => {
          const meta = shape(this.check(run), cycle.nodeId).meta
          return (
            readStoredNodeRunStatus(meta?.nodeRun) === 'success' &&
            (meta?.nodeRun as { runId?: string })?.runId === cycle.requestId &&
            canonicalFlowJson(savedResult(cycle.nodeId)) === canonicalFlowJson(record.decision)
          )
        }
        if (!projected() && input.action === 'restore') {
          const existing = savedResult(cycle.nodeId)
          if (
            existing &&
            canonicalFlowJson(existing) !== canonicalFlowJson(record.decision) &&
            canonicalFlowJson(existing) !== canonicalFlowJson(cycle.decision)
          )
            throw new AgentRuntimeError('FLOW_PROJECTION_CONFLICT', 'recovery')
          run.state = 'running'
          this.store.save(run)
          await this.publish(
            {
              kind: 'review',
              projectId: run.projectId,
              nodeId: cycle.nodeId,
              taskId: cycle.requestId,
              semanticRevision: projectSemanticRevision(file),
              traceId: input.traceId,
              spanId: input.spanId
            },
            controller.signal
          )
        }
        if (!projected()) {
          reasons.push('FLOW_ASSET_PROJECTION_MISSING')
          canRestore = true
          continue
        }
        cycle.decision = record.decision
        cycle.originalInputs ??= record.decision.subjects
        cycle.state = record.decision.passed ? 'passed' : 'rejected'
        this.emitTrustedEvent(
          run,
          `${cycle.requestId}:${record.decision.passed ? 'review.passed' : 'review.rejected'}`,
          record.decision.passed ? 'review.passed' : 'review.rejected',
          run.revision
        )
      }
      for (const child of run.children) {
        const graphKind = run.config.graph?.nodes.find((node) => node.nodeId === child.nodeId)?.kind
        if (graphKind && graphKind !== 'agent') {
          if (graphKind === 'human-task' && (child.humanTaskAttempt || child.state === 'ready')) {
            const file = this.check(run)
            const outcome = recoverHumanTaskAttempt(
              this.db, this.store, this.assets, run, child, file, shape(file, child.nodeId).meta
            )
            if (!outcome) {
              reasons.push('FLOW_TASK_CHECKPOINT_UNCONFIRMED')
              continue
            }
            Object.assign(child, outcome)
            delete child.humanTaskAttempt
            if (outcome.state === 'completed')
              this.emitTrustedEvent(run, `${child.taskId}:completed`, 'agent.completed', run.revision)
            observed = true
            continue
          }
          if (child.state === 'skipped') {
            if (this.verifiedExecutionSkip(run, child)) observed = true
            else reasons.push('FLOW_TASK_CHECKPOINT_UNCONFIRMED')
            continue
          }
          const committedRow = this.db.prepare(
            "SELECT receipt_json FROM flow_commands WHERE project_id=? AND task_id=? AND state='committed'"
          ).get(run.projectId, child.taskId) as { receipt_json: string } | undefined
          const committed = committedRow
            ? canonicalFlowJson(JSON.parse(committedRow.receipt_json).outputRefs) ===
              canonicalFlowJson(child.outputs)
            : false
          if (['ready', 'queued'].includes(child.state)) {
            observed = true
            continue
          }
          if (child.state === 'completed') {
            if (committed) {
              this.assets.resolveInputs(run.projectId, child.outputs)
              observed = true
            } else reasons.push('FLOW_TASK_CHECKPOINT_UNCONFIRMED')
            continue
          }
          if (child.state === 'waiting') {
            if (child.adoptionPending) {
              if (committed) observed = true
              else reasons.push('FLOW_TASK_CHECKPOINT_UNCONFIRMED')
            } else if (child.compositeWait) {
              const waiting = findCompositeCommandWait(
                this.db, run.projectId, child.taskId, child.nodeId
              )
              if (
                waiting &&
                waiting.runId === child.compositeWait.runId &&
                waiting.stepKey === child.compositeWait.stepKey &&
                ['open', 'satisfied'].includes(waiting.state)
              )
                observed = true
              else reasons.push('FLOW_TASK_CHECKPOINT_UNCONFIRMED')
            } else if (graphKind === 'human-task') {
              const skipped = this.db.prepare(
                "SELECT 1 FROM flow_commands WHERE project_id=? AND task_id=? AND state='skipped' AND json_extract(receipt_json,'$.code')='FLOW_EXECUTION_SKIPPED'"
              ).get(run.projectId, child.taskId)
              const meta = shape(this.check(run), child.nodeId).meta
              if (skipped && this.store.ownedHumanWait(run, child.nodeId, meta)?.taskId === child.taskId)
                observed = true
              else reasons.push('FLOW_TASK_CHECKPOINT_UNCONFIRMED')
            } else reasons.push('FLOW_TASK_CHECKPOINT_UNCONFIRMED')
            continue
          }
          reasons.push('FLOW_TASK_CHECKPOINT_UNCONFIRMED')
          continue
        }
        let record: ReturnType<FlowAgentDesktopHost['assignment']> = null
        try {
          record = this.specialists.assignment(
            { projectId: run.projectId, nodeId: child.nodeId },
            run.taskId
          )
        } catch (error) {
          if (!(error instanceof AgentRuntimeError) || error.code !== 'FLOW_SCOPE_REJECTED')
            throw error
        }
        if (!record || record.snapshot.taskId !== child.taskId) {
          if (['ready', 'queued'].includes(child.state)) {
            observed = true
            continue
          }
          reasons.push('FLOW_TASK_CHECKPOINT_UNCONFIRMED')
          continue
        }
        if (
          record.state === 'ready' &&
          record.snapshot.coordinatorTaskId === run.taskId &&
          ['ready', 'queued'].includes(child.state)
        ) {
          observed = true
          continue
        }
        if (
          record.state === 'waiting' ||
          (record.state === 'ready' && record.snapshot.parentTaskId)
        ) {
          observed = true
          child.state = 'waiting'
          continue
        }
        if (record.state !== 'completed') {
          reasons.push('FLOW_TASK_CHECKPOINT_UNCONFIRMED')
          continue
        }
        this.specialists.assertAdoptedAssignment(
          { projectId: run.projectId, nodeId: child.nodeId }, run.taskId, child.taskId
        )
        observed = true
        const values = this.assets.resolveInputs(run.projectId, record.outputRefs)
        const expectedOutputs = agentReplyOutputProjection(
          record.outputRefs,
          values.map((asset) => asset.value)
        )
        const projected = (): boolean => {
          const meta = shape(this.check(run), child.nodeId).meta,
            result = savedResult(child.nodeId)
          return (
            readStoredNodeRunStatus(meta?.nodeRun) === 'success' &&
            (meta?.nodeRun as { runId?: string })?.runId === child.taskId &&
            result?.taskId === child.taskId &&
            canonicalFlowJson(result.refs) === canonicalFlowJson(record.outputRefs) &&
            canonicalFlowJson(result.outputs) === canonicalFlowJson(expectedOutputs)
          )
        }
        if (!projected() && input.action === 'restore') {
          const existing = savedResult(child.nodeId)
          if (
            existing &&
            (existing.taskId !== child.taskId ||
              canonicalFlowJson(existing.refs) !== canonicalFlowJson(record.outputRefs) ||
              canonicalFlowJson(existing.outputs) !== canonicalFlowJson(expectedOutputs))
          )
            throw new AgentRuntimeError('FLOW_PROJECTION_CONFLICT', 'recovery')
          await this.publish(
            {
              projectId: run.projectId,
              nodeId: child.nodeId,
              taskId: child.taskId,
              ...(child.publicationInputEdges ? {inputEdges: child.publicationInputEdges} : {}),
              semanticRevision: projectSemanticRevision(this.check(run)),
              traceId: input.traceId,
              spanId: input.spanId
            },
            controller.signal
          )
        }
        if (!projected()) {
          reasons.push('FLOW_ASSET_PROJECTION_MISSING')
          canRestore = true
          continue
        }
        if (child.state !== 'completed') {
          child.state = 'completed'
          child.outputs = record.outputRefs
          this.emitTrustedEvent(run, `${child.taskId}:completed`, 'agent.completed', run.revision)
        }
      }
      if (!observed) reasons.push('FLOW_TASK_CHECKPOINT_UNCONFIRMED')
      if (controller.signal.aborted) throw new AgentRuntimeError('AGENT_CANCELLED', 'recovery')
      run.recovery = { reasons: [...new Set(reasons)], canRestore }
      if (!reasons.length) {
        if (
          this.store.hasEvent(
            run,
            `${run.taskId}:completed${run.reworkRound ? `:${run.reworkRound}` : ''}`,
            'flow.completed'
          )
        ) {
          const allowed = new Set(
            run.children.flatMap((child) => child.outputs).map(canonicalFlowJson)
          )
          if (
            !run.outputs.length ||
            run.reviews?.some((review) => review.state !== 'passed') ||
            run.outputs.some((ref) => !allowed.has(canonicalFlowJson(ref)))
          )
            throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'recovery')
          this.assertChildrenComplete(run)
          this.assertExitReceipt(run)
          this.assets.resolveInputs(run.projectId, run.outputs)
          run.state = 'completed'
          run.code = undefined
          this.store.save(run)
          this.store.release(run)
          return this.reply(run)
        }
        if (
          run.phase !==
          run.stateConfig.transitions.find(
            (t) => t.from === run.phase && t.event === 'human.continue'
          )?.from
        )
          this.emitTrustedEvent(run, `${input.eventId}:recovery-wait`, 'human.wait', run.revision)
        run.state = 'waiting'
        run.waitRevision++
        run.code = run.children.some((child) => child.adoptionPending)
          ? 'HUMAN_ADOPTION_REQUIRED'
          : undefined
      } else {
        run.state = 'blocked'
        run.code = reasons[0]
      }
      this.store.save(run)
      return this.reply(run)
    } catch (error) {
      failed = true
      const current = this.store.byTask(run.projectId, run.taskId)
      if (current?.state === 'cancelled') {
        this.emitCoordinationTerminal(current, 'cancelled', context, {
          phase: input.action,
          code: 'AGENT_CANCELLED'
        })
        return this.reply(current)
      }
      if (!current || !terminal(current)) {
        run.state = 'blocked'
        run.code = error instanceof AgentRuntimeError ? error.code : 'FLOW_RECOVERY_FAILED'
        run.recovery = { reasons: [run.code], canRestore: false }
        this.store.save(run)
      }
      this.emitCoordinationTerminal(run, 'failed', context, {
        phase: input.action,
        code: error instanceof AgentRuntimeError ? error.code : 'FLOW_RECOVERY_FAILED'
      })
      throw error
    } finally {
      this.active.delete(taskKey(run))
      this.terminalEvents.delete(taskKey(run))
      if (!failed && !terminalOnEntry) {
        const current = this.store.byTask(run.projectId, run.taskId) ?? run
        this.emitCoordinationTerminal(
          current,
          current.state === 'cancelled' ? 'cancelled' : current.state === 'failed' ? 'failed' : 'completed',
          context,
          { phase: input.action, code: current.code }
        )
      }
    }
  }
  private waitForContextBudget(run: CoordinationRun, manifest: ContextManifest, retainedBytes = 0): false {
    run.code = 'FLOW_CONTEXT_OVER_BUDGET'
    run.contextWaitStageKey = manifest.stageKey
    run.contextWaitRetainedBytes = retainedBytes
    run.contextWaitLimitBytes = manifest.budget.limitBytes
    emitGatewayEvent('agent.coordination.stage_context_blocked', '阶段输入超限，等待人工处理', {
      projectId: run.projectId, nodeId: run.nodeId, taskId: run.taskId,
      traceId: run.traceId, spanId: run.spanId
    }, { status: 'skipped', attributes: { stageKey: manifest.stageKey, code: 'CONTEXT_OVER_BUDGET' } })
    return this.wait(run, 'human.wait')
  }

  private wait(run: CoordinationRun, event: string): false {
    this.emitTrustedEvent(run, `${run.taskId}:wait:${run.waitRevision + 1}`, event, run.revision)
    run.state = 'waiting'
    run.waitRevision++
    this.store.save(run)
    return false
  }
  private async publishChild(
    run: CoordinationRun,
    nodeId: string,
    reply: FlowAgentReply,
    signal: AbortSignal
  ): Promise<void> {
    this.specialists.assertAdoptedAssignment(
      { projectId: run.projectId, nodeId }, run.taskId, reply.task.taskId
    )
    const child = run.children.find((item) => item.nodeId === nodeId && item.taskId === reply.task.taskId)
    if (!child) throw new AgentRuntimeError('FLOW_CHILD_BLOCKED', 'handoff')
    if (this.professional.verify(run, child, false)) this.store.save(run)
    await this.publish(
      {
        projectId: run.projectId,
        nodeId,
        taskId: reply.task.taskId,
        ...(child.publicationInputEdges ? {inputEdges: child.publicationInputEdges} : {}),
        semanticRevision: projectSemanticRevision(this.check(run)),
        traceId: run.traceId,
        spanId: run.spanId
      },
      signal
    )
    this.check(run)
  }
}
