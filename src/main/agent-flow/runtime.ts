import { mergeProfessionalMethodInstructions } from './professional-skills'
import { Annotation, StateGraph, START, END, Command, interrupt } from '@langchain/langgraph'
import { createHash } from 'node:crypto'
import {
  AgentDecisionSchema,
  AgentRuntimeError,
  type AgentDecision,
  type AgentTaskSnapshot,
  type AgentResume,
  type FixedSkill
} from '../../shared/agent-flow/runtime-contracts'
import type { FlowCommandReceipt } from '../../shared/agent-flow/commands'
import { FlowCommandError } from '../../shared/agent-flow/commands'
import { composeExecutionEnvelope } from '../../shared/agent-flow/execution-envelope'
import { FlowAssetError } from '../../shared/agent-flow/assets'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { FlowSqliteSaver } from './checkpoint'
import { FlowTaskStore, agentThread, type AgentTaskRecord } from './task-store'
import type { FlowSkillStore } from './skill-store'
import type { AgentTelemetry } from './runtime-diagnostics'
import type { AgentToolPort } from './ledger-tool'
import type {
  CoordinationContext,
  CoordinationDecision
} from '../../shared/agent-flow/coordination'

import type { ScopedAgentDecisionInput } from './scoped-model-input'
import type { ScopedAgentDiscussionInput } from '../../shared/agent-flow/scoped-discussion'
import { hostedCommandInputs } from './host-effective-input-plan'
import type { FlowAssetValue } from '../../shared/agent-flow/assets'
import { buildScopedToolObservationPlan } from './host-scoped-observation'

export interface AgentModelContext {
  goal: string
  methodInstructions?: string
  outputRequirements?: string
  mode: AgentTaskSnapshot['config']['interactionMode']
  targets: AgentTaskSnapshot['targets']
  directInputs?: AgentTaskSnapshot['directInputs']
  /** AF-02：阶段输入清单；存在时决策上下文只取清单内容。 */
  contextManifest?: AgentTaskSnapshot['contextManifest']
  skills: Array<
    Pick<FixedSkill, 'id' | 'version' | 'name' | 'description' | 'contentHash'> & {
      resources?: string[]
    }
  >
  loaded: Record<string, string>
  receipts: FlowCommandReceipt[]
  humanAccepted: boolean
  humanFeedback?: string
  rework?: AgentTaskSnapshot['rework']
  selectedOutputs?: AgentTaskRecord['outputRefs']
  /** C2：节点配置是否启用受控联网搜索工具 web.search@1。 */
  searchEnabled?: boolean
  scopedInput?: ScopedAgentDecisionInput
}
export interface AgentModelPort {
  review?(
    input: import('../../shared/agent-flow/review').ReviewContext,
    signal: AbortSignal,
    beforeDispatch?: () => void
  ): Promise<import('../../shared/agent-flow/review').ReviewModelVerdict>
  build?(
    input: import('../../shared/agent-flow/builder').BuildContext,
    signal: AbortSignal
  ): Promise<import('../../shared/agent-flow/builder').BuildPlan>
  coordinate?(input: CoordinationContext, signal: AbortSignal): Promise<CoordinationDecision>
  decide(input: AgentModelContext, signal: AbortSignal): Promise<AgentDecision>
  discuss?(
    goal: string,
    history: Array<{ text: string; reply?: string }>,
    message: string,
    signal: AbortSignal,
    workingDraft?: string
  ): Promise<string>
  /** Scoped hosts never fall back to the legacy thread discussion method. */
  discussScoped?(input: ScopedAgentDiscussionInput, signal: AbortSignal): Promise<string>
}
export interface AgentRuntime {
  start(): Promise<AgentTaskRecord>
  inspect(): AgentTaskRecord
  resume(raw: unknown): Promise<AgentTaskRecord>
  cancel(): AgentTaskRecord
}
const State = Annotation.Root({
  decision: Annotation<AgentDecision>(),
  receipts: Annotation<FlowCommandReceipt[]>({ default: () => [], reducer: (_, next) => next }),
  loaded: Annotation<Record<string, string>>({ default: () => ({}), reducer: (_, next) => next }),
  humanAccepted: Annotation<boolean>({ default: () => false, reducer: (_, next) => next }),
  gateAdopted: Annotation<boolean>({ default: () => false, reducer: (_, next) => next }),
  humanFeedback: Annotation<string>({ default: () => '', reducer: (_, next) => next }),
  selectedOutputs: Annotation<AgentTaskRecord['outputRefs']>({
    default: () => [],
    reducer: (_, next) => next
  }),
  retryTool: Annotation<boolean>({ default: () => false, reducer: (_, next) => next })
})
const busy = new WeakMap<object, Set<string>>()
const cancellations = new WeakMap<object, Map<string, AbortController>>()

/** A single bounded decision loop. The editable flow remains the saved canvas. */
export function createAgentRuntime(options: {
  snapshot: AgentTaskSnapshot
  store: FlowTaskStore
  skills: FlowSkillStore
  /** Main-only Pi text. Not stored in task JSON and never a NodeExecuteCommand envelope. */
  piSkillModelInstructions?: string
  model: AgentModelPort
  tools: AgentToolPort
  scopedInput?: ScopedAgentDecisionInput
  resolveScopedOutput?: (ref: AgentTaskRecord['outputRefs'][number]) => FlowAssetValue
  assertRevision: (snapshot: AgentTaskSnapshot) => void
  telemetry: AgentTelemetry
  diagnostics?: { traceId: string; spanId: string }
}): AgentRuntime {
  if(options.snapshot.revisionOf) throw new AgentRuntimeError('FLOW_STAGE_REVISION_BUSY','stage-revision-runtime')
  const { store, model, tools, assertRevision } = options
  const thread = agentThread(options.snapshot)
  const telemetry: AgentTelemetry = (...args) => {
    try {
      options.telemetry(...args)
    } catch {
      /* Non-fatal. */
    }
  }
  const config = {
    configurable: { thread_id: thread, checkpoint_ns: '' },
    recursionLimit: 256,
    callbacks: []
  }
  let signal: AbortSignal
  function valid(): AgentTaskRecord {
    const record = store.read(thread)
    if (record.state === 'cancelled' || signal?.aborted)
      throw new AgentRuntimeError('AGENT_CANCELLED', 'runtime')
    assertRevision(record.snapshot)
    const hosted = record.snapshot.effectiveInputPlan
    const scoped = options.scopedInput
    if (hosted
      ? (!scoped || scoped.inputPlan.hash !== hosted.receipt.hash ||
         scoped.requestBudgetBytes !== record.snapshot.scopedRequestBudgetBytes)
      : scoped !== undefined)
      throw new AgentRuntimeError('AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH', 'runtime')
    return record
  }
  async function timed<T>(run: () => Promise<T>): Promise<T> {
    const begin = performance.now()
    try {
      const result = await new Promise<T>((resolve, reject) => {
        const abort = (): void =>
          reject(new AgentRuntimeError('AGENT_CANCELLED_OR_TIMED_OUT', 'runtime'))
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
        else
          run()
            .then(resolve, reject)
            .finally(() => signal.removeEventListener('abort', abort))
      })
      valid()
      return result
    } finally {
      store.charge(thread, performance.now() - begin)
    }
  }
  function wait(kind: 'human' | 'reconcile'): AgentResume {
    const before = valid()
    const revision =
      before.state === 'waiting' && before.waitKind === kind
        ? before.waitRevision
        : store.wait(thread, kind)
    const response = interrupt({
      taskId: before.snapshot.taskId,
      waitRevision: revision,
      kind
    }) as AgentResume
    if (
      response.taskId !== before.snapshot.taskId ||
      response.waitRevision !== revision ||
      response.kind !== kind
    )
      throw new AgentRuntimeError('RESUME_CONFLICT', 'resume')
    store.setState(thread, 'running')
    return response
  }
  const graph = new StateGraph(State)
    .addNode('decide', async (state) => {
      const record = valid()
      store.setState(thread, 'running')
      const hosted = record.snapshot.effectiveInputPlan
      const scopedInput = options.scopedInput
      const observations = record.snapshot.scopedObservations ?? []
      let observationPlan: ScopedAgentDecisionInput['observationPlan']
      if (observations.length) {
        if (!scopedInput || !hosted || !options.resolveScopedOutput)
          throw new AgentRuntimeError('AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH', 'scoped-observation')
        observationPlan = buildScopedToolObservationPlan({
          primary: scopedInput.inputPlan,
          hostedPlanHash: hosted.hash,
          ownedToolNodeIds: hosted.targetNodeIds,
          observations,
          receipts: state.receipts,
          resolve: options.resolveScopedOutput
        })
      }
      store.reserve(thread, 'decisions')
      const decision = AgentDecisionSchema.parse(
        await timed(() =>
          model.decide(
            {
              goal: record.snapshot.goal,
              ...(record.snapshot.professionalContractHash ? {
                methodInstructions: mergeProfessionalMethodInstructions(
                  record.snapshot.executionEnvelope?.methodInstructions,
                  options.piSkillModelInstructions
                ),
                outputRequirements: record.snapshot.executionEnvelope?.outputRequirements
              } : {}),
              mode: record.snapshot.config.interactionMode,
              targets: record.snapshot.targets,
              directInputs: record.snapshot.directInputs,
              contextManifest: record.snapshot.contextManifest,
              skills: record.skills.map(
                ({ id, version, name, description, contentHash, resources }) => ({
                  id,
                  version,
                  name,
                  description,
                  contentHash,
                  resources: ['SKILL.md', ...Object.keys(resources)]
                })
              ),
              loaded: state.loaded,
              receipts: state.receipts,
              humanAccepted: state.humanAccepted,
              humanFeedback: options.scopedInput
                ? state.humanFeedback
                : state.humanFeedback || record.snapshot.humanFeedback,
              rework: record.snapshot.rework,
              ...(options.scopedInput ? {
                scopedInput: {
                  ...options.scopedInput,
                  // Only the host-built view of this exact task's committed tools.
                  observationPlan,
                  // This is same-task human feedback, not inherited draft/previous-run text.
                  ...(state.humanFeedback ? { includeHumanFeedback: true as const } : {})
                }
              } : {}),
              selectedOutputs: state.selectedOutputs,
              searchEnabled: record.snapshot.config.tools.some(
                (item) => item.id === 'web.search' && item.version === '1'
              )
            },
            signal
          )
        )
      )
      if (decision.kind === 'wait' && record.snapshot.config.interactionMode === 'autonomous')
        throw new AgentRuntimeError('HUMAN_WAIT_DENIED', 'decision')
      return { decision }
    })
    .addNode('skill', (state) => {
      const record = valid()
      store.setState(thread, 'running')
      store.reserve(thread, 'tools')
      if (state.decision.kind !== 'load-skill')
        throw new AgentRuntimeError('INVALID_DECISION', 'skill')
      const decision = state.decision
      const fixed = record.skills.find((item) => item.id === decision.skillId)
      if (!fixed) throw new AgentRuntimeError('SKILL_NOT_BOUND', 'skill-load')
      if (
        decision.resource !== undefined &&
        decision.resource !== 'SKILL.md' &&
        !Object.prototype.hasOwnProperty.call(fixed.resources, decision.resource)
      )
        throw new AgentRuntimeError('SKILL_RESOURCE_DENIED', 'skill-load')
      const content =
        decision.resource === undefined || decision.resource === 'SKILL.md'
          ? fixed.instructions
          : fixed.resources[decision.resource]
      if (content === undefined) throw new AgentRuntimeError('SKILL_RESOURCE_DENIED', 'skill-load')
      const loaded = {
        ...state.loaded,
        [`${fixed.id}@${fixed.version}:${decision.resource ?? 'instructions'}`]: content
      }
      if (Buffer.byteLength(JSON.stringify(loaded)) > 131072)
        throw new AgentRuntimeError('SKILL_CONTEXT_TOO_LARGE', 'skill-load')
      telemetry('skill_loaded', 'skill-load')
      return { loaded }
    })
    .addNode('tool', async (state) => {
      const record = valid()
      if (state.decision.kind !== 'execute') throw new AgentRuntimeError('INVALID_DECISION', 'tool')
      const decision = state.decision
      const target = record.snapshot.targets.find((item) => item.nodeId === decision.targetNodeId)
      if (
        !target ||
        (decision.prompt !== undefined &&
          (record.snapshot.rework?.videoTargetNodeId !== target.nodeId ||
            target.contractVersion !== 7)) ||
        !record.snapshot.config.tools.some(
          (item) => item.id === 'node.execute' && item.version === '1'
        )
      )
        throw new AgentRuntimeError('AGENT_TOOL_DENIED', 'tool-scope')
      // Only the observed sequence enters the ID; checkpoint re-entry must reuse it.
      const commandId = `agent:${createHash('sha256').update(`${thread}:${state.receipts.length}`).digest('hex')}`
      const hosted = record.snapshot.effectiveInputPlan
      const scopedTarget = hosted ? hostedCommandInputs(hosted, target.nodeId) : undefined
      if (scopedTarget && canonicalFlowJson(scopedTarget.inputs) !== canonicalFlowJson(target.inputs))
        throw new AgentRuntimeError('AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH', 'tool-scope')
      store.reserveCommand(thread, commandId)
      const receipt = await timed(() =>
        tools.execute(
          {
            schemaVersion: 1,
            kind: 'node.execute',
            commandId,
            projectId: record.snapshot.projectId,
            taskId: record.snapshot.taskId,
            agentNodeId: record.snapshot.agentNodeId,
            targetNodeId: target.nodeId,
            contractVersion: target.contractVersion,
            inputs: target.inputs,
            ...(scopedTarget
              ? { routedInputEdgeIds: scopedTarget.routedInputEdgeIds, effectiveInputPlanHash: hosted!.hash }
              : record.snapshot.routedInputEdgeIdsByTarget?.[target.nodeId]
                ? { routedInputEdgeIds: record.snapshot.routedInputEdgeIdsByTarget[target.nodeId] }
                : {}),
            ...(record.snapshot.rework?.videoTargetNodeId === target.nodeId
              ? {
                  videoRework: {
                    reviewId: record.snapshot.rework.reviewId,
                    round: record.snapshot.rework.round,
                    ...(decision.prompt !== undefined ? { prompt: decision.prompt } : {})
                  }
                }
              : {}),
            expectedSemanticRevision: record.snapshot.semanticRevision,
            ...((): {
              envelope?: import('../../shared/agent-flow/execution-envelope').ExecutionEnvelope
            } => {
              const base = record.snapshot.executionEnvelope
              if (!base || tools.isPrivateCarrier?.(target.nodeId)) return {}
              const envelope = composeExecutionEnvelope({
                stageGoal: base.stageGoal,
                methodInstructions: base.methodInstructions,
                outputRequirements: base.outputRequirements,
                // Scoped tool receivers obtain only their declared fields. A model-only
                // human response must not be silently copied into a tool's inputs.
                humanFeedback: hosted ? undefined : state.humanFeedback || record.snapshot.humanFeedback,
                // Only a reissued scoped assignment with its one, host-authorized private target
                // may receive this round's feedback. No rejected body or transcript is forwarded.
                reworkFeedback: !hosted || (options.scopedInput?.includeReworkFeedback &&
                    hosted.targetNodeIds.length === 1 && hosted.targetNodeIds[0] === target.nodeId)
                  ? record.snapshot.rework?.feedback : undefined
              })
              return envelope ? { envelope } : {}
            })(),
            traceId: options.diagnostics?.traceId ?? record.snapshot.traceId,
            spanId: options.diagnostics?.spanId ?? record.snapshot.spanId
          },
          signal
        )
      )
      if (
        receipt.commandId !== commandId ||
        receipt.projectId !== record.snapshot.projectId ||
        receipt.taskId !== record.snapshot.taskId ||
        receipt.targetNodeId !== target.nodeId ||
        (receipt as FlowCommandReceipt & { effectiveInputPlanHash?: string }).effectiveInputPlanHash !== hosted?.hash ||
        canonicalFlowJson(receipt.inputs) !== canonicalFlowJson(target.inputs)
      )
        throw new AgentRuntimeError('AGENT_RECEIPT_INVALID', 'receipt')
      if (receipt.state === 'pending' || receipt.state === 'unknown') {
        wait('reconcile')
        // Re-enter through the same command ID and read its ledger, never replay a grant.
        return { retryTool: true }
      }
      store.setState(thread, 'running')
      return { receipts: [...state.receipts, receipt], retryTool: false }
    })
    .addNode('search', async (state) => {
      const record = valid()
      store.setState(thread, 'running')
      store.reserve(thread, 'tools')
      if (state.decision.kind !== 'search')
        throw new AgentRuntimeError('INVALID_DECISION', 'search')
      // C2 受控联网：仅当节点配置显式勾选 web.search@1 才允许（默认不联网）。
      if (
        !record.snapshot.config.tools.some(
          (item) => item.id === 'web.search' && item.version === '1'
        ) ||
        !tools.search
      )
        throw new AgentRuntimeError('AGENT_TOOL_DENIED', 'tool-scope')
      const decision = state.decision
      const commandId = `agent:search:${createHash('sha256').update(`${thread}:${state.receipts.length}`).digest('hex')}`
      const receipt = await timed(() =>
        tools.search!(
          {
            projectId: record.snapshot.projectId,
            taskId: record.snapshot.taskId,
            agentNodeId: record.snapshot.agentNodeId,
            commandId,
            query: decision.query,
            count: decision.count
          },
          signal
        )
      )
      if (
        receipt.commandId !== commandId ||
        receipt.projectId !== record.snapshot.projectId ||
        receipt.taskId !== record.snapshot.taskId ||
        receipt.state !== 'committed'
      )
        throw new AgentRuntimeError('AGENT_RECEIPT_INVALID', 'receipt')
      // 搜索结果作为 committed 候选资产入回执；finish_task/人工选择只能引用固定引用。
      return { receipts: [...state.receipts, receipt] }
    })
    .addNode('human', (state) => {
      const record = valid()
      const proposed = state.decision.kind === 'finish' ? state.decision.outputs : undefined
      const receiptOutputs = state.receipts
        .filter((item) => item.state === 'committed')
        .map((item) => item.outputRefs)
      const available = receiptOutputs.flat()
      if (proposed?.some((ref) => !available.some((item) => canonicalFlowJson(ref) === canonicalFlowJson(item))))
        throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'finish')
      const proposalRefs = proposed ?? receiptOutputs.filter((refs) => refs.length).at(-1) ?? []
      const policy = record.snapshot.humanGatePolicy
      const gate = proposed || policy
        ? store.openHumanGate(thread, {
            allowed: [...new Set(policy?.allowed ?? (['approve', 'edit', 'reject', 'respond'] as const))],
            candidates: [...new Map([...proposalRefs, ...available].map(
              (ref) => [canonicalFlowJson(ref), ref]
            )).values()].slice(0, 128),
            proposalRefs,
            purpose: proposalRefs.length ? 'adoption' : 'discussion',
            ...(!proposed && policy?.legacyVoluntaryContinue ? { legacyContinue: true } : {})
          })
        : undefined
      const response = wait('human')
      const human = response.humanDecision
      if (gate) {
        if (!human || human.gateId !== gate.gateId)
          throw new AgentRuntimeError('HUMAN_DECISION_REQUIRED', 'human-gate')
        if (human.action === 'respond')
          return {
            decision: { kind: 'wait' as const },
            humanAccepted: false,
            gateAdopted: false,
            humanFeedback: response.feedback ?? '',
            selectedOutputs: []
          }
        if (human.action === 'reject') throw new AgentRuntimeError('HUMAN_REJECTED', 'human')
        return {
          // Finalization after explicit adoption is deterministic; only legacy voluntary
          // GUI continue still invokes the model, with the exact witnessed refs fixed.
          decision: human.legacyContinue
            ? { kind: 'wait' as const }
            : { kind: 'finish' as const, outputs: human.outputRefs },
          humanAccepted: true,
          gateAdopted: true,
          humanFeedback: response.feedback ?? '',
          selectedOutputs: human.outputRefs
        }
      }
      if (!response.accepted) throw new AgentRuntimeError('HUMAN_REJECTED', 'human')
      if (response.selectedOutputs?.some(
        (ref) => !available.some((item) => canonicalFlowJson(item) === canonicalFlowJson(ref))
      ))
        throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'human-selection')
      return {
        humanAccepted: true,
        humanFeedback: response.feedback ?? '',
        // A legacy response can confirm only a candidate already present at the wait,
        // never a future output the model has yet to generate.
        selectedOutputs: response.selectedOutputs?.length ? response.selectedOutputs : proposalRefs
      }
    })
    .addNode('finish', (state) => {
      const record = valid()
      if (state.decision.kind !== 'finish')
        throw new AgentRuntimeError('INVALID_DECISION', 'finish')
      if (
        record.snapshot.config.interactionMode === 'collaborative' &&
        (!state.humanAccepted || !state.selectedOutputs.length)
      )
        throw new AgentRuntimeError('HUMAN_DECISION_REQUIRED', 'finish')
      if (state.selectedOutputs.length &&
          canonicalFlowJson(state.decision.outputs) !== canonicalFlowJson(state.selectedOutputs))
        throw new AgentRuntimeError('AGENT_SELECTION_CONFLICT', 'finish')
      const refs = state.receipts
        .filter((item) => item.state === 'committed')
        .flatMap((item) => item.outputRefs)
      // An edited version was written by the trusted host with its adoption receipt,
      // and therefore is not in the earlier tool receipts. All other refs must be.
      if (!state.gateAdopted && state.decision.outputs.some(
        (output) => !refs.some((ref) => canonicalFlowJson(output) === canonicalFlowJson(ref))
      ))
        throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'finish')
      return {}
    })
    .addEdge(START, 'decide')
    .addConditionalEdges('decide', (state) => {
      if (
        state.decision.kind === 'finish' &&
        store.read(thread).snapshot.config.interactionMode === 'collaborative' &&
        (!state.humanAccepted || !state.selectedOutputs.length)
      ) return 'wait'
      return state.decision.kind
    }, {
      execute: 'tool',
      'load-skill': 'skill',
      search: 'search',
      wait: 'human',
      finish: 'finish'
    })
    .addConditionalEdges('tool', (state) => (state.retryTool ? 'tool' : 'decide'), {
      tool: 'tool',
      decide: 'decide'
    })
    .addEdge('skill', 'decide')
    .addEdge('search', 'decide')
    .addConditionalEdges('human', (state) => state.decision.kind === 'finish' ? 'finish' : 'decide', {
      decide: 'decide',
      finish: 'finish'
    })
    .addEdge('finish', END)
    .compile({ checkpointer: new FlowSqliteSaver(store.db, telemetry) })

  async function execute(
    input: Parameters<typeof graph.invoke>[0],
    stage: 'started' | 'resumed'
  ): Promise<AgentTaskRecord> {
    let locks = busy.get(store.db)
    if (!locks) busy.set(store.db, (locks = new Set()))
    if (locks.has(thread)) throw new AgentRuntimeError('AGENT_TASK_BUSY', 'runtime')
    locks.add(thread)
    const controller = new AbortController()
    let controllers = cancellations.get(store.db)
    if (!controllers) cancellations.set(store.db, (controllers = new Map()))
    controllers.set(thread, controller)
    signal = controller.signal
    const remaining = store.read(thread).snapshot.maxActiveMs - store.read(thread).activeMs
    const timer = setTimeout(() => controller.abort(), Math.max(1, remaining))
    timer.unref()
    telemetry(stage, stage === 'started' ? 'start' : 'resume')
    try {
      valid()
      const result = await graph.invoke(input, { ...config, signal })
      const state = await graph.getState(config)
      valid()
      if (state.tasks.some((task) => task.interrupts?.length)) {
        telemetry('waiting', store.read(thread).waitKind ?? 'wait')
      } else {
        if (result.decision?.kind !== 'finish')
          throw new AgentRuntimeError('AGENT_FINISH_MISSING', 'finish')
        const outputs = result.decision.outputs
        store.db.transaction(() => {
          const current = valid()
          if (current.snapshot.config.interactionMode === 'collaborative' &&
              !store.humanAccepted(thread, outputs))
            throw new AgentRuntimeError('HUMAN_DECISION_REQUIRED', 'finish')
          store.setState(thread, 'completed', undefined, outputs)
        }).immediate()
        telemetry('completed', 'finish')
      }
    } catch (error) {
      const record = store.read(thread)
      if (record.state === 'cancelled') return record
      const code = controller.signal.aborted
        ? 'AGENT_CANCELLED_OR_TIMED_OUT'
        : error instanceof AgentRuntimeError ||
            error instanceof FlowCommandError ||
            error instanceof FlowAssetError
          ? error.code
          : 'AGENT_RUNTIME_FAILED'
      const phase =
        error instanceof AgentRuntimeError ||
        error instanceof FlowCommandError ||
        error instanceof FlowAssetError
          ? (error.phase ?? 'asset')
          : 'runtime'
      store.setState(thread, 'blocked', code)
      telemetry('blocked', phase, code)
    } finally {
      clearTimeout(timer)
      locks.delete(thread)
      controllers.delete(thread)
    }
    return store.read(thread)
  }
  return {
    start: async (): Promise<AgentTaskRecord> => {
      // Duplicate starts read existing facts and never cause a second invocation.
      let record: AgentTaskRecord
      try {
        record = store.read(thread)
      } catch (error) {
        if (!(error instanceof AgentRuntimeError) || error.code !== 'AGENT_TASK_MISSING')
          throw error
        telemetry('admission_started', 'task-bind')
        try {
          assertRevision(options.snapshot)
          // 2026-11-20 规范审查：与 desktop-host.bind 的准入白名单同口径（C2 交付时
          // 只放宽了 desktop 侧，这里留下沉睡守卫会把带 web.search@1 的专家在
          // task-bind 分支误拒）。specialist = node.execute@1 + 可选 web.search@1；
          // 必选性由 desktop 准入（AGENT_TOOL_REQUIRED）与 skills.bind 精确报错承接，
          // 这里只做"不得出现白名单之外的工具"。
          if (
            options.snapshot.config.tools.some(
              (tool) =>
                !((tool.id === 'node.execute' || tool.id === 'web.search') && tool.version === '1')
            )
          )
            throw new AgentRuntimeError('AGENT_TOOL_UNSUPPORTED', 'task-bind')
          record = store.create(
            options.snapshot,
            options.skills.bind(options.snapshot.config.skills, options.snapshot.config.tools)
          )
          telemetry('admission_completed', 'task-bind')
        } catch (error) {
          const code =
            error instanceof AgentRuntimeError ||
            error instanceof FlowCommandError ||
            error instanceof FlowAssetError
              ? error.code
              : 'AGENT_ADMISSION_FAILED'
          telemetry('admission_failed', 'task-bind', code)
          throw error instanceof AgentRuntimeError
            ? error
            : new AgentRuntimeError(code, 'task-bind')
        }
      }
      if (record.state !== 'ready') return record
      store.setState(thread, 'running')
      return execute({}, 'started')
    },
    inspect: (): AgentTaskRecord => store.read(thread),
    resume: async (raw: unknown): Promise<AgentTaskRecord> => {
      telemetry('resume_check_started', 'resume-validation')
      try {
        assertRevision(store.read(thread).snapshot)
        if (busy.get(store.db)?.has(thread))
          throw new AgentRuntimeError('AGENT_TASK_BUSY', 'resume')
        const { response, replay } = store.response(thread, raw)
        const state = await graph.getState(config)
        telemetry('resume_check_completed', 'resume-validation')
        if (replay && !state.tasks.some((task) => task.interrupts?.length))
          return store.read(thread)
        if (replay && store.read(thread).waitRevision !== response.waitRevision)
          return store.read(thread)
        return execute(new Command({ resume: response }), 'resumed')
      } catch (error) {
        const code =
          error instanceof AgentRuntimeError ||
          error instanceof FlowCommandError ||
          error instanceof FlowAssetError
            ? error.code
            : 'AGENT_RESUME_INVALID'
        telemetry('resume_check_failed', 'resume-validation', code)
        throw error instanceof AgentRuntimeError
          ? error
          : new AgentRuntimeError(code, 'resume-validation')
      }
    },
    cancel: (): AgentTaskRecord => {
      const record = store.read(thread)
      if (['completed', 'failed', 'cancelled'].includes(record.state)) return record
      store.setState(thread, 'cancelled', 'AGENT_CANCELLED')
      cancellations.get(store.db)?.get(thread)?.abort()
      telemetry('cancelled', 'cancel')
      return store.read(thread)
    }
  }
}
