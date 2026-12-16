import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../shared/types'
import type { AgentFlowAssetRef } from '../../shared/agent-flow/asset-ref'
import type { FlowAssetVersion } from '../../shared/agent-flow/assets'
import { NodeExecuteCommandSchema, type FlowCommandReceipt } from '../../shared/agent-flow/commands'
import { deriveFlowReviewBindings, type FlowNode } from '../../shared/agent-flow/flow-graph'
import type { ProfessionalStageContract } from '../../shared/agent-flow/professional-contract'
import {
  ProfessionalDeliveryBindingSchema,
  checkProfessionalApproval,
  validateProfessionalOutputs,
  type ProfessionalDeliveryBinding,
  type ProfessionalStoredApprovalEvidence,
  type ProfessionalStoryboardFacts
} from '../../shared/agent-flow/professional-validation'
import { AgentResumeSchema } from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { FlowAssetStore } from './asset-store'
import { FlowCollaborationStore } from './collaboration-store'
import { CoordinationStore, type CoordinationRun } from './coordination-store'
import {
  FlowReviewStore,
  reviewBinding,
  reviewDigest,
  assertReviewEvidenceForMode
} from './review-store'
import { FlowTaskStore, agentThread, type AgentTaskRecord } from './task-store'
import { professionalContractHash } from './professional-skills'
import { assertScopedReviewRecord } from './scoped-review-evidence'

export interface ProfessionalDeliveryScope {
  projectId: string
  runId: string
  stageNodeId: string
  taskId: string
  /** Must be projected by Main from this run's exact granted brief/reference registry. */
  storyboardFacts?: ProfessionalStoryboardFacts
}

interface ScopedCandidate {
  state: 'candidate'
  binding: ProfessionalDeliveryBinding
  settled: boolean
}
type NoCandidate =
  | { state: 'legacy' }
  | { state: 'pending'; reason: 'candidate' | 'approval' }
  | { state: 'invalid'; code: string }

export type ProfessionalCandidateResult = ScopedCandidate | NoCandidate
export type ProfessionalFinalizeResult =
  { state: 'accepted'; binding: ProfessionalDeliveryBinding; evidenceId?: string } | NoCandidate

interface CandidateFacts {
  run: CoordinationRun
  node: FlowNode
  contract: ProfessionalStageContract
  task?: AgentTaskRecord
  assets: FlowAssetVersion[]
  candidate: ScopedCandidate
}

const same = (left: unknown, right: unknown): boolean =>
  canonicalFlowJson(left ?? null) === canonicalFlowJson(right ?? null)
const invalid = (code: string): NoCandidate => ({ state: 'invalid', code })

/** Host-only read authority. It never admits a model verdict or takes an output body from IPC. */
export class ProfessionalDeliveryHost {
  private readonly runs: CoordinationStore
  private readonly tasks: FlowTaskStore
  private readonly assets: FlowAssetStore
  private readonly reports: FlowReviewStore

  constructor(
    private readonly db: Database.Database,
    private readonly open: (projectId: string) => ProjectFile | null
  ) {
    this.runs = new CoordinationStore(db)
    this.tasks = new FlowTaskStore(db)
    this.assets = new FlowAssetStore(db, open)
    this.reports = new FlowReviewStore(db)
  }

  resolve(scope: ProfessionalDeliveryScope): ProfessionalCandidateResult {
    const result = this.load(scope)
    return 'state' in result ? result : result.candidate
  }

  /** Validate a completed rework held by the specialist, before publishing or collecting it. */
  resolveRework(scope: ProfessionalDeliveryScope): ProfessionalCandidateResult {
    const result = this.load(scope, true)
    return 'state' in result ? result : result.candidate
  }

  finalize(scope: ProfessionalDeliveryScope): ProfessionalFinalizeResult {
    const result = this.load(scope)
    if ('state' in result) return result
    if (!result.candidate.settled) return { state: 'pending', reason: 'candidate' }
    const { binding } = result.candidate
    const required = result.contract.approval
    const trustedEvidence =
      required === 'human'
        ? this.humanEvidence(result)
        : required === 'ai-review'
          ? this.reviewEvidence(result)
          : undefined
    const checked = checkProfessionalApproval({ required, binding, trustedEvidence })
    if (checked.state === 'rejected' || checked.state === 'stale')
      return invalid('PROFESSIONAL_APPROVAL_' + checked.state.toUpperCase())
    return checked.canRelease
      ? {
          state: 'accepted',
          binding,
          ...(trustedEvidence ? { evidenceId: trustedEvidence.evidenceId } : {})
        }
      : { state: 'pending', reason: 'approval' }
  }

  private load(scope: ProfessionalDeliveryScope, publishingRework = false): CandidateFacts | NoCandidate {
    const run = this.runs.byTask(scope.projectId, scope.runId)
    if (!run || run.projectId !== scope.projectId || run.taskId !== scope.runId)
      return invalid('PROFESSIONAL_SCOPE_STALE')
    const node = run.config.graph?.nodes.find(({ nodeId }) => nodeId === scope.stageNodeId)
    if (!node?.professional) return { state: 'legacy' }
    if (
      ['cancelled', 'failed'].includes(run.state) ||
      this.runs.latest(run.projectId, run.nodeId)?.taskId !== run.taskId
    )
      return invalid('PROFESSIONAL_SCOPE_STALE')
    const child = run.children.findLast(({ nodeId }) => nodeId === node.nodeId)
    if (!child || child.taskId !== scope.taskId) return invalid('PROFESSIONAL_SCOPE_STALE')
    const settled = child.state === 'completed'
    let task: AgentTaskRecord | undefined
    let refs: AgentFlowAssetRef[] = []
    try {
      if (node.kind === 'agent') {
        const thread = agentThread({
          projectId: scope.projectId,
          agentNodeId: node.nodeId,
          taskId: child.taskId
        })
        if (!this.db.prepare('SELECT 1 FROM flow_agent_tasks WHERE thread=?').get(thread))
          return { state: 'pending', reason: 'candidate' }
        task = this.tasks.read(thread)
        if (
          task.snapshot.projectId !== scope.projectId ||
          task.snapshot.agentNodeId !== node.nodeId ||
          task.snapshot.taskId !== child.taskId ||
          task.snapshot.coordinatorTaskId !== run.taskId
        )
          return invalid('PROFESSIONAL_SCOPE_STALE')
        if (settled) {
          if (task.state !== 'completed' || !same(child.outputs, task.outputRefs))
            return invalid('PROFESSIONAL_OUTPUT_UNCONFIRMED')
          refs = task.outputRefs
        } else if (publishingRework && child.state === 'waiting' && task.state === 'completed') {
          const cycle = run.reviews?.find((review) => review.responsibleNodeId === node.nodeId)
          if (!cycle || cycle.state !== 'human-wait' || cycle.reworkTaskId !== child.taskId ||
              !cycle.decision || cycle.decision.passed ||
              task.snapshot.rework?.reviewId !== cycle.decision.reviewId ||
              task.snapshot.rework.round !== cycle.round)
            return invalid('PROFESSIONAL_SCOPE_STALE')
          refs = task.outputRefs
        } else if (
          task.state === 'waiting' &&
          task.waitKind === 'human' &&
          task.humanGate?.purpose === 'adoption' &&
          task.humanGate.taskId === child.taskId &&
          task.humanGate.waitRevision === task.waitRevision
        ) {
          refs = task.humanGate.proposalRefs
        } else return { state: 'pending', reason: 'candidate' }
      } else if (node.kind === 'capability' || node.kind === 'human-task') {
        if (!settled && !child.adoptionPending) return { state: 'pending', reason: 'candidate' }
        if (!this.hasCommittedCommand(run, child)) return invalid('PROFESSIONAL_OUTPUT_UNCONFIRMED')
        refs = child.outputs
      } else return invalid('PROFESSIONAL_CONTRACT_INVALID')

      const assets = this.assets.resolveInputs(scope.projectId, refs)
      const candidates = assets.map((asset) => ({
        portId:
          node.kind === 'agent'
            ? // The v1 Agent projects single native text/JSON to these exact public ports. Media
              // wrappers and aggregated outputs need a separate, explicitly pinned projection.
              asset.value.kind === 'text'
              ? 'out-text'
              : asset.value.kind === 'json'
                ? 'out-json'
                : 'unsupported'
            : asset.ref.sourceNodeId === node.nodeId
              ? asset.ref.sourcePortId
              : 'unsupported',
        asset
      }))
      const output = validateProfessionalOutputs({
        projectId: scope.projectId,
        contract: node.professional,
        candidates,
        storyboardFacts: scope.storyboardFacts
      })
      if (!output.ok) return invalid(output.issues[0]?.code ?? 'PROFESSIONAL_OUTPUT_UNCONFIRMED')
      const binding = ProfessionalDeliveryBindingSchema.parse({
        projectId: run.projectId,
        runId: run.taskId,
        stageNodeId: node.nodeId,
        taskId: child.taskId,
        definitionHash: run.sourceGraph?.contentHash ?? `sha256:${run.scopeRevision}`,
        contractHash: professionalContractHash(node.professional),
        subjects: output.subjects
      })
      return {
        run,
        node,
        contract: node.professional,
        task,
        assets,
        candidate: { state: 'candidate', binding, settled }
      }
    } catch {
      return invalid('PROFESSIONAL_OUTPUT_UNCONFIRMED')
    }
  }

  private hasCommittedCommand(
    run: CoordinationRun,
    child: CoordinationRun['children'][number]
  ): boolean {
    const rows = this.db
      .prepare(
        "SELECT command_json, receipt_json FROM flow_commands WHERE project_id=? AND task_id=? AND target_node_id=? AND state='committed'"
      )
      .all(run.projectId, child.taskId, child.nodeId) as Array<{
      command_json: string
      receipt_json: string
    }>
    return rows.some((row) => {
      const command = NodeExecuteCommandSchema.parse(JSON.parse(row.command_json))
      const receipt = JSON.parse(row.receipt_json) as FlowCommandReceipt
      return (
        command.projectId === run.projectId &&
        command.agentNodeId === run.nodeId &&
        command.parentCoordinatorTaskId === run.taskId &&
        command.taskId === child.taskId &&
        command.targetNodeId === child.nodeId &&
        receipt.projectId === run.projectId &&
        receipt.taskId === child.taskId &&
        receipt.commandId === command.commandId &&
        receipt.targetNodeId === child.nodeId &&
        receipt.state === 'committed' &&
        same(receipt.outputRefs, child.outputs)
      )
    })
  }

  private humanEvidence(result: CandidateFacts): ProfessionalStoredApprovalEvidence | undefined {
    const {
      task,
      candidate: { binding }
    } = result
    const gate = task?.humanGate
    if (
      !task ||
      !gate ||
      gate.purpose !== 'adoption' ||
      gate.taskId !== binding.taskId ||
      gate.waitRevision !== task.waitRevision
    )
      return undefined
    const thread = agentThread(task.snapshot)
    const responses = this.db
      .prepare('SELECT signature FROM flow_agent_responses WHERE thread=? AND wait_revision=?')
      .all(thread, task.waitRevision) as Array<{ signature: string }>
    const events = new FlowCollaborationStore(this.db).read(thread)
    const refs = binding.subjects.map(({ ref }) => ref)
    for (const row of responses) {
      const response = AgentResumeSchema.safeParse(JSON.parse(row.signature))
      if (
        !response.success ||
        response.data.kind !== 'human' ||
        !response.data.accepted ||
        response.data.taskId !== binding.taskId ||
        response.data.waitRevision !== gate.waitRevision ||
        response.data.semanticRevision !== task.snapshot.semanticRevision ||
        !same(response.data.selectedOutputs, refs)
      )
        continue
      const decision = response.data.humanDecision
      if (
        !decision ||
        decision.gateId !== gate.gateId ||
        !decision.sourceEventId ||
        !['approve', 'edit'].includes(decision.action) ||
        !gate.allowed.includes(decision.action) ||
        !same(decision.outputRefs, refs)
      )
        continue
      const event = events.find(({ eventId }) => eventId === decision.sourceEventId)
      if (
        event?.action !== 'submit' ||
        event.actor?.kind !== 'user' ||
        event.actor.roleId !== gate.roleId ||
        event.projectId !== binding.projectId ||
        event.nodeId !== binding.stageNodeId ||
        event.taskId !== binding.taskId ||
        event.waitRevision !== gate.waitRevision ||
        !same(event.humanDecision, decision)
      )
        continue
      return { kind: 'human', evidenceId: event.eventId, decision: 'passed', binding }
    }
    return undefined
  }

  private reviewEvidence(result: CandidateFacts): ProfessionalStoredApprovalEvidence | undefined {
    const {
      run,
      node,
      candidate: { binding }
    } = result
    const cycle = run.reviews?.find((review) => review.responsibleNodeId === node.nodeId)
    if (!cycle || (cycle.state !== 'passed' && cycle.state !== 'rejected')) return undefined
    const graph = run.config.graph
    const reviewNode = graph?.nodes.find((entry) => entry.nodeId === cycle.nodeId)
    const file = this.open(run.projectId)
    if (!graph || !reviewNode?.review || !file || file.meta.id !== run.projectId) return undefined
    try {
      const current = reviewBinding(file, cycle.nodeId)
      const frozen = deriveFlowReviewBindings(graph, reviewNode)
      const record = this.reports.forRequest(run.projectId, cycle.requestId)
      assertScopedReviewRecord(run, file, this.assets, cycle, record)
      const review = record?.decision
      if (
        !record ||
        !review ||
        record.requestId !== cycle.requestId ||
        record.projectId !== run.projectId ||
        record.nodeId !== cycle.nodeId ||
        record.signature !== current.signature ||
        record.cycleId !== current.cycleId ||
        review.reviewNodeId !== cycle.nodeId ||
        review.cycleId !== current.cycleId ||
        !same(review, cycle.decision) ||
        review.passed !== (cycle.state === 'passed') ||
        reviewNode.review.criteria !== current.shape.props.text ||
        current.config.modelDefinitionId !== reviewNode.modelDefinitionId ||
        current.config.responsibleNodeId !== frozen.responsibleNodeId ||
        current.config.rejectPolicy !== reviewNode.review.rejectPolicy ||
        current.config.maxReworks !== reviewNode.review.maxReworks ||
        !same(current.config.subjectSources, frozen.subjectSources) ||
        !same(current.config.gatedNodeIds, frozen.gatedNodeIds) ||
        current.config.rulesVersion !== review.rulesVersion ||
        (current.config.reviewMode ?? 'text-json') !== 'text-json' ||
        !assertReviewEvidenceForMode(this.db, run.projectId, current.config.reviewMode, review) ||
        (review.passed && this.reports.approval(file, cycle.nodeId)?.requestId !== record.requestId)
      )
        return undefined
      const saved = (
        file.tldrawSnapshot as { store: Record<string, { meta?: { nodeResult?: string } }> }
      ).store[node.nodeId]
      if (
        JSON.parse(saved?.meta?.nodeResult ?? '{}').taskId !== binding.taskId ||
        review.subjects.length !== binding.subjects.length ||
        review.subjects.length !== frozen.subjectSources.length
      )
        return undefined

      for (const [index, source] of frozen.subjectSources.entries()) {
        const candidateIndex = binding.subjects.findIndex(({ portId }) => portId === source.portId)
        if (candidateIndex < 0 || source.nodeId !== node.nodeId) return undefined
        const expected = binding.subjects[candidateIndex]
        const reviewed = review.subjects[index]
        if (same(expected.ref, reviewed)) continue
        if (graph.inputProtocol === 'scoped-v2') return undefined
        // A text/JSON review can use an Agent-port projection of a tool's fixed value.
        // That alias must be the receipt created by this exact review signature, not a
        // different version with the same bytes. The signature includes the Agent task.
        const alias = this.assets.readSubmission(
          run.projectId,
          `review-${reviewDigest([cycle.nodeId, current.signature, index]).slice(0, 32)}`
        )
        if (
          !alias ||
          alias.ref.sourceNodeId !== node.nodeId ||
          alias.ref.sourcePortId !== source.portId ||
          !same(alias.ref, reviewed) ||
          !same(alias.value, result.assets[candidateIndex].value)
        )
          return undefined
      }
      return {
        kind: 'ai-review',
        evidenceId: review.reviewId,
        decision: review.passed ? 'passed' : 'rejected',
        binding
      }
    } catch {
      return undefined
    }
  }
}
