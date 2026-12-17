import type Database from 'better-sqlite3'
import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons'
import type { ProjectFile } from '../../shared/types'
import type { NodeShape } from '../../shared/engine/executor-types'
import {
  AgentNodeConfigSchema,
  ReviewNodeConfigSchema,
  type ReviewDecision
} from '../../shared/agent-flow/node-contracts'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import {
  canonicalFlowJson,
  semanticProjectPayload
} from '../../shared/agent-flow/semantic-revision'
import { DETERMINISTIC_PROJECTIONS } from '../../shared/engine/deterministic-projections'
import type { AgentPublication } from '../../shared/agent-flow/coordination'
import {
  CoordinationStore,
  type CoordinationRun,
  type CoordinationReview
} from './coordination-store'
import { FlowReviewStore, reviewBinding, reviewDigest } from './review-store'
import { FlowAssetStore } from './asset-store'
import { assertScopedReviewRecord, scopedReworkFeedback } from './scoped-review-evidence'
import type { FlowAgentDesktopHost } from './desktop-host'
import { projectSemanticRevision } from './command-intent'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { reviewBindingIssue } from '../../shared/agent-flow/review-binding-policy'

function saved(file: ProjectFile, id: string): NodeShape {
  const node = (file.tldrawSnapshot as { store: Record<string, NodeShape> }).store[id]
  if (!node) throw new AgentRuntimeError('FLOW_NODE_MISSING', 'review-scope')
  return node
}

/** Normal execution and read-only recovery must agree on the specialist's exact output version. */
export function assertCoordinatorReviewOutput(
  file: ProjectFile,
  nodeId: string,
  decision: ReviewDecision,
  outputs: ReviewDecision['subjects']
): void {
  const config = ReviewNodeConfigSchema.parse(JSON.parse(saved(file, nodeId).props.config))
  if (
    MEDIA_REVIEW_SOURCE[config.reviewMode ?? 'text-json'] &&
    (decision.subjects.length !== 1 ||
      !outputs.some((ref) => canonicalFlowJson(ref) === canonicalFlowJson(decision.subjects[0])))
  )
    throw new AgentRuntimeError('FLOW_REVIEW_NOT_READY', 'review-control')
}

/** 媒体审核的受控源契约：负责 Agent  owning 一个可执行生成节点，审核只读其固定媒体产物。 */
const MEDIA_REVIEW_SOURCE: Record<
  string,
  { portId: string; nodeType: string; contractVersion: number }
> = {
  'sampled-video': { portId: 'out-video', nodeType: 'video', contractVersion: 7 },
  image: { portId: 'out-image', nodeType: 'image-gen', contractVersion: 3 },
  audio: { portId: 'out-audio', nodeType: 'speech', contractVersion: 4 },
  'audio-video': { portId: 'out-video', nodeType: 'video', contractVersion: 7 }
}

export function bindCoordinatorReviews(
  file: ProjectFile,
  reviewIds: string[],
  childIds: string[],
  controls: Set<string>,
  taskId: string
): CoordinationReview[] {
  const responsible = new Set<string>()
  return reviewIds.map((nodeId) => {
    const config = ReviewNodeConfigSchema.parse(JSON.parse(saved(file, nodeId).props.config))
    const mediaSource = MEDIA_REVIEW_SOURCE[config.reviewMode ?? 'text-json']
    const owner = config.responsibleNodeId
    // A terminal review may have no downstream child to gate. The coordinator still
    // requires every bound review to pass before it accepts finish outputs.
    if (
      !owner ||
      !config.modelDefinitionId ||
      reviewBindingIssue({
        reviewNodeId: nodeId,
        owner,
        subjectSources: config.subjectSources,
        gatedNodeIds: config.gatedNodeIds,
        priorOwners: responsible,
        controls,
        allowExternalSubject: Boolean(mediaSource),
        subjectConnected: (source) =>
          file.edges.some((edge) =>
            edge.from.nodeId === source.nodeId &&
            edge.from.portId === source.portId &&
            edge.to.nodeId === nodeId
          )
      })
    )
      throw new AgentRuntimeError('FLOW_REWORK_SCOPE_INVALID', 'review-scope')
    const type = saved(file, owner).props.nodeType
    if (type === 'agent' ? !childIds.includes(owner) : !['text', 'json'].includes(type))
      throw new AgentRuntimeError('FLOW_REWORK_TARGET_UNSUPPORTED', 'review-scope')
    if (mediaSource) {
      const specialist =
        type === 'agent'
          ? AgentNodeConfigSchema.parse(JSON.parse(saved(file, owner).props.config))
          : null
      const source = config.subjectSources[0]
      const target = file.nodes.find((node) => node.id === source.nodeId)
      if (
        !specialist ||
        specialist.role !== 'specialist' ||
        config.subjectSources.length !== 1 ||
        source.portId !== mediaSource.portId ||
        target?.type !== mediaSource.nodeType ||
        target.contractVersion !== mediaSource.contractVersion ||
        saved(file, source.nodeId).props.nodeType !== mediaSource.nodeType ||
        !specialist.allowedNodeIds.includes(source.nodeId) ||
        !controls.has(source.nodeId) ||
        config.gatedNodeIds.includes(source.nodeId)
      )
        throw new AgentRuntimeError('FLOW_REWORK_TARGET_UNSUPPORTED', 'review-scope')
    }
    responsible.add(owner)
    controls.add(owner)
    return {
      nodeId,
      responsibleNodeId: owner,
      requestId: reviewDigest([taskId, nodeId, 0]),
      state: 'ready',
      round: 0
    }
  })
}

/** Permit only the waiting manual source's body; all other graph semantics remain fixed. */
export function coordinationScopePayload(
  file: ProjectFile,
  ids: string[],
  reviews: CoordinationReview[] = []
): unknown {
  const payload = semanticProjectPayload(file) as {
    nodes: Array<{ id: string; text: unknown; content: unknown }>
    edges: Array<{ from: { nodeId: string }; to: { nodeId: string } }>
  }
  // Index membership only. Semantic node order and many-input edge order stay authoritative.
  const selected = new Set(ids)
  return {
    nodes: payload.nodes
      .filter((node) => selected.has(node.id))
      .map((node) => {
        const manual = reviews.find(
          (review) => review.state === 'manual-wait' && review.responsibleNodeId === node.id
        )?.manualDefinition
        return manual ? { ...node, text: manual.text, content: manual.content } : node
      }),
    edges: payload.edges.filter((edge) => selected.has(edge.to.nodeId))
  }
}

/** Deterministic control loop. Models provide verdicts; they never choose permissions or budgets. */
export class CoordinatorReviews {
  private readonly store: CoordinationStore
  private readonly reports: FlowReviewStore
  private readonly assets: FlowAssetStore
  constructor(
    db: Database.Database,
    private readonly open: (id: string) => ProjectFile | null,
    private readonly specialists: FlowAgentDesktopHost,
    private readonly publish: (grant: AgentPublication, signal: AbortSignal) => Promise<void>,
    private readonly check: (run: CoordinationRun) => ProjectFile,
    private readonly recordEvent?: (run: CoordinationRun, eventId: string, event: string) => void,
    private readonly checkCandidate?: (run: CoordinationRun, child: CoordinationRun['children'][number]) => void
  ) {
    this.store = new CoordinationStore(db)
    this.reports = new FlowReviewStore(db)
    this.assets = new FlowAssetStore(db, open)
  }
  private reserve(run: CoordinationRun): void {
    if (run.decisions + (run.controlSteps ?? 0) >= run.config.maxSteps)
      throw new AgentRuntimeError('AGENT_BUDGET_EXHAUSTED', 'review-control')
    run.controlSteps = (run.controlSteps ?? 0) + 1
    this.store.save(run)
  }
  private event(run: CoordinationRun, cycle: CoordinationReview, event: string): void {
    const eventId = `${cycle.requestId}:${event}`
    if (this.recordEvent) this.recordEvent(run, eventId, event)
    else this.store.event(run, eventId, event, run.revision)
    emitGatewayEvent(
      'agent.coordination.stage',
      '审核返工控制阶段',
      {
        projectId: run.projectId,
        nodeId: cycle.nodeId,
        taskId: run.taskId,
        requestId: cycle.requestId,
        traceId: run.traceId,
        spanId: run.spanId
      },
      {
        attributes: {
          phase: event,
          code: 'FLOW_REVIEW_CONTROL',
          reviewId: cycle.decision?.reviewId,
          reworkTaskId: cycle.reworkTaskId,
          versionId: cycle.decision?.subjects[0]?.versionId,
          round: cycle.round,
          subjectCount: cycle.decision?.subjects.length ?? 0
        }
      }
    )
  }
  private ensureLive(run: CoordinationRun, signal: AbortSignal): void {
    if (signal.aborted || this.store.latest(run.projectId, run.nodeId)?.state === 'cancelled')
      throw new AgentRuntimeError('AGENT_CANCELLED', 'review-control')
    this.check(run)
  }
  private async startRework(
    run: CoordinationRun, owner: string, taskId: string, signal: AbortSignal
  ): Promise<'again' | 'wait'> {
    // Only the persisted ready task may be started. A host restart can retry the
    // same identity, but must not create another round or another command.
    const reply = await AsyncLocalStorageProviderSingleton.runWithConfig(
      {},
      () => this.specialists.run({
        projectId: run.projectId, nodeId: owner, action: 'start',
        requestId: taskId, expectedTaskId: taskId,
        traceId: run.traceId, spanId: run.spanId
      }),
      true
    )
    this.ensureLive(run, signal)
    if (reply.task.state === 'completed') return 'again'
    if (reply.task.state === 'waiting' || run.config.graph?.inputProtocol !== 'scoped-v2') return 'wait'
    throw new AgentRuntimeError(reply.task.code ?? 'FLOW_CHILD_BLOCKED', 'rework')
  }

  private async publishRework(
    run: CoordinationRun, cycle: CoordinationReview, child: CoordinationRun['children'][number],
    outputs: ReviewDecision['subjects'], signal: AbortSignal
  ): Promise<'again'> {
    if (run.config.graph?.inputProtocol === 'scoped-v2' ||
        run.config.graph?.nodes.some((node) => node.nodeId === child.nodeId && node.professional))
      this.specialists.assertAdoptedAssignment(
        { projectId: run.projectId, nodeId: child.nodeId }, run.taskId, child.taskId
      )
    this.checkCandidate?.(run, child)
    await this.publish({
      projectId: run.projectId, nodeId: child.nodeId, taskId: child.taskId,
      semanticRevision: projectSemanticRevision(this.check(run)),
      traceId: run.traceId, spanId: run.spanId
    }, signal)
    this.ensureLive(run, signal)
    child.state = 'completed'
    child.outputs = outputs
    cycle.state = 'ready'
    this.store.save(run)
    return 'again'
  }

  async step(run: CoordinationRun, signal: AbortSignal): Promise<'none' | 'again' | 'wait'> {
    const scoped = run.config.graph?.inputProtocol === 'scoped-v2'
    let waiting = false
    for (const cycle of run.reviews ?? []) {
      this.ensureLive(run, signal)
      const file = this.check(run)
      const config = ReviewNodeConfigSchema.parse(
        JSON.parse(saved(file, cycle.nodeId).props.config)
      )
      const owner = cycle.responsibleNodeId!
      const child = run.children.findLast((entry) => entry.nodeId === owner)
      if (cycle.state === 'passed') {
        const approved = this.reports.approval(file, cycle.nodeId)
        assertScopedReviewRecord(run, file, this.assets, cycle, approved)
        if (!approved)
          throw new AgentRuntimeError('FLOW_REVIEW_NOT_READY', 'review-control')
        assertCoordinatorReviewOutput(file, cycle.nodeId, cycle.decision!, child?.outputs ?? [])
        continue
      }
      if (cycle.state === 'human-wait') {
        const record = this.specialists.assignment(
          { projectId: run.projectId, nodeId: owner },
          run.taskId
        )
        if (!record || !child) throw new AgentRuntimeError('FLOW_CHILD_BLOCKED', 'rework')
        if (record.snapshot.taskId !== cycle.reworkTaskId) {
          if (
            record.snapshot.parentTaskId !== cycle.reworkTaskId ||
            !record.snapshot.rework ||
            record.snapshot.rework.reviewId !== cycle.decision?.reviewId
          )
            throw new AgentRuntimeError('RESUME_CONFLICT', 'rework')
          cycle.reworkTaskId = record.snapshot.taskId
          child.taskId = record.snapshot.taskId
          this.store.save(run)
        }
        if (scoped && (record.snapshot.effectiveInputPlan?.hash !== child.effectiveInputPlan?.hash ||
            record.snapshot.rework?.reviewId !== cycle.decision?.reviewId ||
            record.snapshot.rework?.round !== cycle.round))
          throw new AgentRuntimeError('RESUME_CONFLICT', 'rework')
        if (record.state === 'ready') {
          if (
            scoped &&
            (await this.startRework(run, owner, record.snapshot.taskId, signal)) === 'again'
          )
            return 'again'
          waiting = true
          continue
        }
        if (record.state === 'waiting') {
          if (!this.specialists.hasHumanSubmission(
            { projectId: run.projectId, nodeId: owner },
            record.snapshot.taskId,
            record.waitRevision
          )) {
            waiting = true
            continue
          }
          const reply = await AsyncLocalStorageProviderSingleton.runWithConfig(
            {},
            () => this.specialists.runAssignment(
              {
                projectId: run.projectId,
                nodeId: owner,
                action: 'continue',
                humanConfirmed: 'gui' as const,
                eventId: `${record.snapshot.taskId}:review-resume:${record.waitRevision}`,
                requestId: record.snapshot.taskId,
                expectedTaskId: record.snapshot.taskId,
                expectedWaitRevision: record.waitRevision,
                traceId: run.traceId,
                spanId: run.spanId
              },
              {
                goal: child.goal,
                completion: child.completion,
                inputs: child.inputs,
                ...(child.contextManifest ? { contextManifest: child.contextManifest } : {}),
                ...(child.executionEnvelope ? { executionEnvelope: child.executionEnvelope } : {})
              },
              run.taskId,
              record.snapshot
            ),
            true
          )
          this.ensureLive(run, signal)
          if (reply.task.state === 'waiting') {
            waiting = true
            continue
          }
          if (reply.task.state !== 'completed')
            throw new AgentRuntimeError(reply.task.code ?? 'FLOW_CHILD_BLOCKED', 'rework')
          return this.publishRework(run, cycle, child, reply.refs, signal)
        }
        if (record.state !== 'completed')
          throw new AgentRuntimeError(record.code ?? 'FLOW_CHILD_BLOCKED', 'rework')
        return this.publishRework(run, cycle, child, record.outputRefs, signal)
      }
      if (cycle.state === 'manual-wait') {
        const node = saved(file, owner)
        const port = config.subjectSources[0].portId
        const projection = DETERMINISTIC_PROJECTIONS[node.props.nodeType as 'text' | 'json']
        const current = projection?.(node)[port]
        const latest = this.assets.list(run.projectId, owner, port)[0]
        if (
          !current ||
          !latest ||
          cycle.decision?.subjects.some((ref) => ref.versionId === latest.ref.versionId) ||
          canonicalFlowJson(this.assets.read(run.projectId, latest.ref.versionId).value) !==
            canonicalFlowJson(current)
        ) {
          waiting = true
          continue
        }
        cycle.state = 'ready'
        run.scopeRevision = reviewDigest(coordinationScopePayload(file, run.scopeIds, run.reviews))
        this.store.save(run)
        return 'again'
      }
      if (cycle.state === 'rejected') {
        if (scoped) assertScopedReviewRecord(
          run, file, this.assets, cycle, this.reports.forRequest(run.projectId, cycle.requestId)
        )
        if (!cycle.decision || config.rejectPolicy === 'stop')
          throw new AgentRuntimeError('FLOW_REVIEW_STOPPED', 'review-control')
        if (cycle.round >= config.maxReworks)
          throw new AgentRuntimeError('FLOW_REVIEW_BUDGET_EXHAUSTED', 'review-control')
        this.reserve(run)
        cycle.round++
        cycle.requestId = reviewDigest([run.taskId, cycle.nodeId, ...(run.reworkRound ? [run.reworkRound] : []), cycle.round])
        const responsible = saved(file, owner)
        if (['text', 'json'].includes(responsible.props.nodeType)) {
          if (config.subjectSources.length !== 1)
            throw new AgentRuntimeError('FLOW_REWORK_TARGET_UNSUPPORTED', 'rework')
          const definition = (
            semanticProjectPayload(file) as {
              nodes: Array<{ id: string; text: unknown; content: unknown }>
            }
          ).nodes.find((node) => node.id === owner)!
          cycle.manualDefinition = { text: definition.text, content: definition.content }
          cycle.state = 'manual-wait'
          this.event(run, cycle, 'rework.created')
          this.store.save(run)
          waiting = true
          continue
        }
        if (!child || child.state !== 'completed')
          throw new AgentRuntimeError('FLOW_CHILD_BLOCKED', 'rework')
        const taskId = reviewDigest([run.taskId, owner, cycle.decision.reviewId, cycle.round])
        const previous = this.specialists.assignment(
          { projectId: run.projectId, nodeId: owner },
          run.taskId
        )!
        const record = this.specialists.prepareRework(
          { projectId: run.projectId, nodeId: owner },
          run.taskId,
          child.taskId,
          taskId,
          {
            originalTaskId: previous.snapshot.rework?.originalTaskId ?? child.taskId,
            reviewId: cycle.decision.reviewId,
            reviewNodeId: cycle.nodeId,
            rulesVersion: cycle.decision.rulesVersion,
            rejectedOutputs: cycle.decision.subjects,
            criteria: saved(file, cycle.nodeId).props.text,
            feedback: scoped ? scopedReworkFeedback(cycle.decision) : cycle.decision.feedback,
            round: cycle.round,
            ...(config.reviewMode === 'sampled-video'
              ? { videoTargetNodeId: config.subjectSources[0].nodeId }
              : {})
          }
        )
        cycle.reworkTaskId = taskId
        cycle.state = 'human-wait'
        child.taskId = taskId
        child.state = 'waiting'
        child.outputs = []
        delete child.professionalDelivery
        if (scoped) {
          if (!record.snapshot.effectiveInputPlan)
            throw new AgentRuntimeError('FLOW_SCOPED_REWORK_PLAN_REQUIRED', 'rework')
          child.effectiveInputPlan = record.snapshot.effectiveInputPlan
        }
        this.event(run, cycle, 'rework.created')
        this.store.save(run)
        if (!scoped && record.snapshot.config.interactionMode === 'collaborative') {
          waiting = true
          continue
        }
        // A new rework may wait for reconciliation or a human. Its gate stays
        // closed, but a sibling can still publish and proceed to its own review.
        if ((await this.startRework(run, owner, taskId, signal)) === 'again') return 'again'
        waiting = true
        continue
      }
      if (cycle.state === 'pending')
        throw new AgentRuntimeError('FLOW_REVIEW_OUTCOME_UNKNOWN', 'review-control')
      if (saved(file, owner).props.nodeType === 'agent' && child?.state !== 'completed') continue
      if (MEDIA_REVIEW_SOURCE[config.reviewMode ?? 'text-json']) {
        const source = config.subjectSources[0]
        if (
          !child?.outputs.some(
            (ref) => ref.sourceNodeId === source.nodeId && ref.sourcePortId === source.portId
          )
        )
          throw new AgentRuntimeError('FLOW_REVIEW_NOT_READY', 'review-control')
      }
      const binding = reviewBinding(file, cycle.nodeId)
      this.reserve(run)
      cycle.state = 'pending'
      this.event(run, cycle, 'review.started')
      this.store.save(run)
      await this.publish(
        {
          kind: 'review',
          projectId: run.projectId,
          nodeId: cycle.nodeId,
          taskId: cycle.requestId,
          semanticRevision: projectSemanticRevision(file),
          traceId: run.traceId,
          spanId: run.spanId
        },
        signal
      )
      this.ensureLive(run, signal)
      const current = this.open(run.projectId)!
      const record =
        this.reports.forRequest(run.projectId, cycle.requestId) ??
        (scoped ? null : this.reports.latest(run.projectId, cycle.nodeId))
      assertScopedReviewRecord(run, current, this.assets, cycle, record)
      if (
        !record ||
        record.signature !== reviewBinding(current, cycle.nodeId).signature ||
        binding.cycleId !== record.cycleId ||
        canonicalFlowJson(JSON.parse(saved(current, cycle.nodeId).meta?.nodeResult ?? '{}')) !==
          canonicalFlowJson(record.decision)
      )
        throw new AgentRuntimeError('FLOW_REVIEW_NOT_READY', 'review-control')
      assertCoordinatorReviewOutput(current, cycle.nodeId, record.decision, child?.outputs ?? [])
      cycle.decision = record.decision
      cycle.originalInputs ??= record.decision.subjects
      cycle.state = record.decision.passed ? 'passed' : 'rejected'
      this.event(run, cycle, record.decision.passed ? 'review.passed' : 'review.rejected')
      this.store.save(run)
      return 'again'
    }
    return waiting ? 'wait' : 'none'
  }
}
