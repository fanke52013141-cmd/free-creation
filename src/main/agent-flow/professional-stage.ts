import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../shared/types'
import type { FlowGraph, FlowNode } from '../../shared/agent-flow/flow-graph'
import type { EffectiveInputSelector } from '../../shared/agent-flow/effective-input-contract'
import {
  composeExecutionEnvelope,
  type ExecutionEnvelope
} from '../../shared/agent-flow/execution-envelope'
import { isProfessionalStoryboardSchema } from '../../shared/agent-flow/professional-contract'
import {
  ProfessionalStoryboardFactsSchema,
  type ProfessionalStoryboardFacts
} from '../../shared/agent-flow/professional-validation'
import {
  AgentRuntimeError,
  type AgentTaskSnapshot
} from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import type { FlowAssetStore } from './asset-store'
import { projectSemanticRevision } from './command-intent'
import type { CoordinationRun } from './coordination-store'
import {
  readHostedInputProjections,
  type HostedEffectiveInputPlanReceipt
} from './host-effective-input-plan'
import { ProfessionalDeliveryHost } from './professional-delivery'
import {
  assertProfessionalGraphSkills,
  mergeProfessionalMethodInstructions,
  professionalContractHash,
  resolveProfessionalMethod
} from './professional-skills'
import { FlowPiSkillGrantStore, savedFlowPiSkillScope } from './flow-pi-skills'
import { FlowSkillStore } from './skill-store'

type Child = CoordinationRun['children'][number]
const fail = (code: string): never => {
  throw new AgentRuntimeError(code, 'professional-stage')
}

const needsBrief = (node: FlowNode): boolean =>
  !!node.professional?.outputs.some(
    (output) => output.schemaRef && isProfessionalStoryboardSchema(output.schemaRef)
  )

function isBrief(node: FlowNode, selector: EffectiveInputSelector): boolean {
  return (
    selector.path === 'storyboardFacts' &&
    selector.required &&
    selector.as === 'json' &&
    selector.consumer.kind ===
      (node.kind === 'agent' ? 'model' : node.kind === 'human-task' ? 'human' : 'tool')
  )
}

/**
 * Host-owned link between the frozen graph, the authorization receipt and the
 * delivery/approval stores. No model, renderer or latest-canvas value is proof.
 */
export class ProfessionalStageGuard {
  private readonly skills: FlowSkillStore
  private readonly pi: FlowPiSkillGrantStore
  private readonly deliveries: ProfessionalDeliveryHost

  constructor(
    db: Database.Database,
    private readonly open: (projectId: string) => ProjectFile | null,
    private readonly assets: FlowAssetStore
  ) {
    this.skills = new FlowSkillStore(db)
    this.pi = new FlowPiSkillGrantStore(db)
    this.deliveries = new ProfessionalDeliveryHost(db, open)
  }

  admit(graph: FlowGraph, file?: ProjectFile, coordinatorNodeId?: string): void {
    assertProfessionalGraphSkills(this.skills, graph)
    for (const node of graph.nodes) {
      if (node.piSkillMethod) {
        if (!file || !coordinatorNodeId || graph.inputProtocol !== 'scoped-v2' || !node.professional)
          return fail('FLOW_PI_SKILL_SCOPE_INVALID')
        const pi = this.fixedPi(file, coordinatorNodeId, node)
        mergeProfessionalMethodInstructions(
          resolveProfessionalMethod(this.skills, node.professional, node.tools ?? [{ id: 'node.execute', version: '1' }]).methodInstructions,
          pi.instructions
        )
      }
      if (
        needsBrief(node) &&
        (graph.inputProtocol !== 'scoped-v2' ||
          node.scopedInputs?.selectors.filter((selector) => isBrief(node, selector)).length !== 1)
      )
        fail('PROFESSIONAL_RULE_INPUT_MISSING')
    }
  }

  checkSkills(node: FlowNode, config: AgentTaskSnapshot['config']): void {
    if (!node.professional) return
    const expected = (node.professional.method?.skills ?? []).map(({ id, version }) => ({
      id,
      version
    }))
    if (canonicalFlowJson(config.skills) !== canonicalFlowJson(expected))
      fail('PROFESSIONAL_SKILL_MISMATCH')
  }

  private fixedPi(
    file: ProjectFile, coordinatorNodeId: string, node: FlowNode, expected?: AgentTaskSnapshot['piSkillTaskPin']
  ): ReturnType<FlowPiSkillGrantStore['resolve']> {
    const scope = savedFlowPiSkillScope(file, { projectId: file.meta.id, coordinatorNodeId, nodeId: node.nodeId })
    if (!scope.method || canonicalFlowJson(scope.method) !== canonicalFlowJson(node.piSkillMethod ?? null))
      return fail('FLOW_PI_SKILL_SCOPE_CHANGED')
    return this.pi.resolve(scope, expected)
  }

  /** Called on dispatch as well as queued assignment recovery, before a new task can start. */
  prepare(node: FlowNode, candidate: AgentTaskSnapshot, coordinatorNodeId?: string): ExecutionEnvelope | undefined {
    if (!node.professional) return undefined
    this.checkSkills(node, candidate.config)
    const { methodInstructions } = resolveProfessionalMethod(
      this.skills,
      node.professional,
      candidate.config.tools
    )
    let piMethod: string | undefined
    if (node.piSkillMethod) {
      const file = this.open(candidate.projectId)
      if (!file || !coordinatorNodeId || !candidate.effectiveInputPlan ||
          candidate.agentNodeId !== node.nodeId)
        return fail('FLOW_PI_SKILL_SCOPE_INVALID')
      const resolved = this.fixedPi(file, coordinatorNodeId, node, candidate.piSkillTaskPin)
      candidate.piSkillTaskPin = resolved.pin
      piMethod = resolved.instructions
    } else if (candidate.piSkillTaskPin) {
      return fail('FLOW_PI_SKILL_SCOPE_CHANGED')
    }
    // The old envelope can reach other models through a capability command.
    // Check the combined budget, but never put Pi text in that transferable envelope.
    mergeProfessionalMethodInstructions(methodInstructions, piMethod)
    const envelope = composeExecutionEnvelope({
      stageGoal: node.goal,
      methodInstructions,
      outputRequirements: node.completion
    })
    const hash = professionalContractHash(node.professional)
    if (
      candidate.professionalContractHash &&
      (candidate.professionalContractHash !== hash ||
        canonicalFlowJson(candidate.executionEnvelope ?? null) !==
          canonicalFlowJson(envelope ?? null))
    )
      fail('PROFESSIONAL_CONTRACT_INVALID')
    candidate.professionalContractHash = hash
    candidate.executionEnvelope = envelope
    return envelope
  }

  /** Resolve the facts from one explicit projected field; never scan all upstream outputs. */
  brief(
    run: CoordinationRun,
    node: FlowNode,
    taskId: string,
    plan: HostedEffectiveInputPlanReceipt | undefined
  ): ProfessionalStoryboardFacts | undefined {
    if (!needsBrief(node)) return undefined
    const file = this.open(run.projectId)
    if (!file || !plan || plan.receipt.scope.stageKey !== node.nodeId)
      return fail('PROFESSIONAL_RULE_INPUT_MISSING')
    const projected = readHostedInputProjections(
      plan,
      {
        projectId: run.projectId,
        runId: run.taskId,
        taskId,
        definitionRevision: projectSemanticRevision(file)
      },
      (ref) => this.assets.resolveInputs(run.projectId, [ref])[0]!.value,
      (entry) => isBrief(node, entry)
    )
    const value = projected[0]?.entry.value
    if (projected.length !== 1 || value?.kind !== 'json')
      return fail('PROFESSIONAL_RULE_INPUT_MISSING')
    const facts = ProfessionalStoryboardFactsSchema.safeParse(value.data)
    if (!facts.success) return fail('PROFESSIONAL_RULE_INPUT_MISSING')
    return facts.data
  }

  /** The child remains waiting until publication succeeds. Cancellation cannot collect a late result. */
  checkRework(run: CoordinationRun, child: Child): void {
    const node = run.config.graph?.nodes.find(({ nodeId }) => nodeId === child.nodeId)
    if (!node?.professional) return
    const result = this.deliveries.resolveRework({
      projectId: run.projectId,
      runId: run.taskId,
      stageNodeId: node.nodeId,
      taskId: child.taskId,
      storyboardFacts: this.brief(run, node, child.taskId, child.effectiveInputPlan)
    })
    if (result.state !== 'candidate')
      fail(result.state === 'invalid' ? result.code : 'PROFESSIONAL_OUTPUT_UNCONFIRMED')
  }

  /** A review may inspect a structurally valid candidate, but routing always requires acceptance. */
  verify(run: CoordinationRun, child: Child, release: boolean): boolean {
    const node = run.config.graph?.nodes.find(({ nodeId }) => nodeId === child.nodeId)
    if (!node?.professional) return false
    const scope = {
      projectId: run.projectId,
      runId: run.taskId,
      stageNodeId: node.nodeId,
      taskId: child.taskId,
      storyboardFacts: this.brief(run, node, child.taskId, child.effectiveInputPlan)
    }
    if (!release && node.professional.approval === 'ai-review') {
      const result = this.deliveries.resolve(scope)
      if (result.state !== 'candidate' || !result.settled)
        fail(result.state === 'invalid' ? result.code : 'PROFESSIONAL_OUTPUT_UNCONFIRMED')
      return false
    }
    const result = this.deliveries.finalize(scope)
    if (result.state !== 'accepted')
      return fail(result.state === 'invalid' ? result.code : 'PROFESSIONAL_APPROVAL_REQUIRED')
    const receipt = {
      binding: result.binding,
      ...(result.evidenceId ? { evidenceId: result.evidenceId } : {})
    }
    if (
      child.professionalDelivery &&
      canonicalFlowJson(child.professionalDelivery) !== canonicalFlowJson(receipt)
    )
      fail('PROFESSIONAL_SCOPE_STALE')
    if (child.professionalDelivery) return false
    child.professionalDelivery = receipt
    return true
  }
}
