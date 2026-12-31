import { workspaceWireBoundary } from './workspace-wire'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { LanguageModel } from 'ai'
import {
  effectiveInputsFor,
  effectiveInputScopeHash,
  measureSerializedEffectiveRequest,
  type EffectiveInputEntry,
  type EffectiveInputPlan
} from '../../shared/agent-flow/effective-input-plan'
import { AgentFlowAssetRefSchema } from '../../shared/agent-flow/node-contracts'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { MAX_SCOPED_AGENT_REQUEST_BYTES } from '../../shared/agent-flow/scoped-graph-contract'
import type { AgentModelContext } from './runtime'

export interface ScopedAgentDecisionInput {
  protocol: 'scoped-v2'
  inputPlan: EffectiveInputPlan
  /** Optional, frozen model projections of outputs committed for this same task. */
  observationPlan?: EffectiveInputPlan
  requestBudgetBytes: number
  /** Human/review material is opt-in after the existing host gates admit it. */
  includeHumanFeedback?: true
  includeReworkFeedback?: true
}

export type ScopedAgentModelContext = AgentModelContext & { scopedInput?: ScopedAgentDecisionInput }
type PresentScopedContext = AgentModelContext & { scopedInput: ScopedAgentDecisionInput }

function assertPlanScope(
  plan: EffectiveInputPlan,
  projectId: string,
  taskId: string | undefined
): void {
  if (
    !taskId ||
    plan.schemaVersion !== 2 ||
    plan.scope.projectId !== projectId ||
    plan.scope.taskId !== taskId ||
    plan.scopeHash !== effectiveInputScopeHash(plan.scope)
  )
    throw new AgentRuntimeError('AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH', 'model-context')
  if (plan.blocking) throw new AgentRuntimeError('AGENT_EFFECTIVE_INPUT_BLOCKED', 'model-context')
}

interface ModelMaterial {
  sourceStageKey: string
  sourcePortId: string
  path: string
  purpose?: string
  value: unknown
}

function material(entry: EffectiveInputEntry): ModelMaterial {
  const raw = entry.value
  let value: unknown
  if (raw.kind === 'json') value = { kind: 'json', data: raw.data }
  else if (raw.kind === 'text' || raw.kind === 'markdown')
    value = { kind: raw.kind, text: raw.text }
  else if ('mediaId' in raw) {
    // The plan compiler already restricts media given to model slots. This DTO must also
    // never forward a filesystem path even if an internal caller passes a tool value.
    value = {
      kind: raw.kind,
      mediaId: raw.mediaId,
      mime: raw.mime,
      ...(raw.contentSha256 !== undefined ? { contentSha256: raw.contentSha256 } : {})
    }
  }
  return {
    sourceStageKey: entry.sourceStageKey,
    sourcePortId: entry.sourcePortId,
    path: entry.path,
    ...(entry.purpose ? { purpose: entry.purpose } : {}),
    value
  }
}

/** Scoped model DTO. Do not spread the runtime snapshot, plan, raw receipts, or rework bundle. */
export function serializeScopedAgentDecision(
  input: PresentScopedContext,
  projectId: string,
  taskId: string | undefined
): string {
  const scope = input.scopedInput
  if (scope.protocol !== 'scoped-v2')
    throw new AgentRuntimeError('AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH', 'model-context')
  assertPlanScope(scope.inputPlan, projectId, taskId)
  const observations = scope.observationPlan
  if (observations) {
    assertPlanScope(observations, projectId, taskId)
    if (observations.scopeHash !== scope.inputPlan.scopeHash)
      throw new AgentRuntimeError('AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH', 'model-context')
  }
  if (
    input.receipts.some((receipt) => receipt.projectId !== projectId || receipt.taskId !== taskId)
  )
    throw new AgentRuntimeError('AGENT_RECEIPT_INVALID', 'model-context')
  const receipts = input.receipts.map((receipt) => ({
    targetNodeId: receipt.targetNodeId,
    state: receipt.state,
    ...(receipt.code && /^[A-Z0-9_]{1,96}$/.test(receipt.code) ? { code: receipt.code } : {}),
    outputRefs:
      receipt.state === 'committed'
        ? receipt.outputRefs.map((ref) => AgentFlowAssetRefSchema.parse(ref))
        : []
  }))
  const committedRefs = new Set(
    receipts.flatMap((receipt) => receipt.outputRefs).map(canonicalFlowJson)
  )
  const selectedOutputs = input.selectedOutputs ?? []
  if (selectedOutputs.some((ref) => !committedRefs.has(canonicalFlowJson(ref))))
    throw new AgentRuntimeError('AGENT_OUTPUT_UNVERIFIED', 'model-context')

  const entries = effectiveInputsFor(scope.inputPlan, { kind: 'model' })
  const observed = observations ? effectiveInputsFor(observations, { kind: 'model' }) : []
  if (observed.some((entry) => !committedRefs.has(canonicalFlowJson(entry.ref))))
    throw new AgentRuntimeError('AGENT_OBSERVATION_UNVERIFIED', 'model-context')
  const bindingKey = (entry: EffectiveInputEntry): string =>
    canonicalFlowJson([
      entry.ref,
      entry.sourceStageKey,
      entry.sourcePortId,
      entry.path,
      entry.contentHash
    ])
  const sent = new Set(entries.map(bindingKey))
  const observedOutputs = observed
    .filter((entry) => {
      const key = bindingKey(entry)
      if (sent.has(key)) return false
      sent.add(key)
      return true
    })
    .map(material)

  const skills = input.skills.map(({ id, version, name, description, resources }) => ({
    id,
    version,
    name,
    description,
    ...(resources ? { resources } : {})
  }))
  const allowedResourceKeys = new Set(
    skills.flatMap((skill) =>
      ['instructions', 'SKILL.md', ...(skill.resources ?? [])].map(
        (name) => `${skill.id}@${skill.version}:${name}`
      )
    )
  )
  const loaded = Object.fromEntries(
    Object.entries(input.loaded).filter(([key]) => allowedResourceKeys.has(key))
  )

  return JSON.stringify({
    protocol: 'scoped-v2',
    goal: input.goal,
    ...(input.methodInstructions ? { methodInstructions: input.methodInstructions } : {}),
    ...(input.outputRequirements ? { outputRequirements: input.outputRequirements } : {}),
    mode: input.mode,
    targets: input.targets.map(({ nodeId, contractVersion }) => ({ nodeId, contractVersion })),
    fixedInputs: entries.map(material),
    observedOutputs,
    skills,
    loaded,
    receipts,
    humanAccepted: input.humanAccepted,
    ...(scope.includeHumanFeedback && input.humanFeedback
      ? { humanFeedback: input.humanFeedback }
      : {}),
    ...(input.rework
      ? {
          rework: {
            round: input.rework.round,
            ...(input.rework.videoTargetNodeId
              ? { videoTargetNodeId: input.rework.videoTargetNodeId }
              : {}),
            ...(scope.includeReworkFeedback ? { feedback: input.rework.feedback } : {})
          }
        }
      : {}),
    ...(selectedOutputs.length ? { selectedOutputs } : {}),
    progress: {
      committedExecutions: receipts.filter((receipt) => receipt.state === 'committed').length,
      loadedResources: Object.keys(loaded),
      humanAccepted: input.humanAccepted
    }
  })
}

export { MAX_SCOPED_AGENT_REQUEST_BYTES }

export class ScopedAgentRequestError extends AgentRuntimeError {
  constructor(
    code: string,
    public readonly requestLimitBytes: number,
    public readonly requestBytes?: number
  ) {
    super(code, 'model-request-bytes')
  }
}

interface BudgetState {
  beforeDispatch?:()=>void
  limitBytes: number
  actualBytes?: number
  denied?: AgentRuntimeError
}

export interface ScopedAgentFetchTransport {
  readonly model: LanguageModel
  readonly workspaceWire?: Pick<ReturnType<typeof workspaceWireBoundary>, 'send' | 'measure'>
  withBudget<T>(
    limitBytes: number,
    action: () => Promise<T>,
    beforeDispatch?:()=>void
  ): Promise<{ result: T; requestBytes: number }>
}

/**
 * The SDK model must be constructed with this paired fetch. Wire it as the LAST body
 * boundary (after any vendor JSON rewrites), not as an estimate at streamText().
 * Keep the authorized provider/origin policy and redirects in finalFetch. The scoped
 * wrapper measures a supported string body and never reads credentials or logs bodies.
 */
export function createScopedAgentFetchTransport(
  createModel: (guardedFinalFetch: typeof fetch) => LanguageModel,
  finalFetch: typeof fetch
): ScopedAgentFetchTransport {
  const workspaceWire = workspaceWireBoundary()
  const budget = new AsyncLocalStorage<BudgetState>()
  const guarded: typeof fetch = async (input, init) => {
    workspaceWire.inspect(input, init)
    const current = budget.getStore()
    if (!current) return finalFetch(input, init)
    if (current.denied) throw current.denied
    if (current.actualBytes !== undefined) {
      current.denied = new ScopedAgentRequestError(
        'AGENT_MODEL_REQUEST_REPEATED',
        current.limitBytes,
        current.actualBytes
      )
      throw current.denied
    }
    // The authenticated OpenAI-compatible decision channel supplies a serialized JSON
    // string. Do not consume/clone an opaque stream and then guess its content length.
    if (typeof init?.body !== 'string' || !init.body.length) {
      current.denied = new ScopedAgentRequestError(
        'AGENT_MODEL_BODY_UNMEASURABLE',
        current.limitBytes
      )
      throw current.denied
    }
    const measured = measureSerializedEffectiveRequest(init.body, current.limitBytes)
    current.actualBytes = measured.usedBytes
    if (measured.exceeded) {
      current.denied = new ScopedAgentRequestError(
        'AGENT_CONTEXT_TOO_LARGE',
        current.limitBytes,
        measured.usedBytes
      )
      throw current.denied
    }
    try {
      current.beforeDispatch?.()
      return await finalFetch(input, init)
    } catch (error) {
      if (error instanceof AgentRuntimeError) current.denied = error
      throw error
    }
  }
  return {
    model: createModel(guarded),
    workspaceWire: { send: workspaceWire.send, measure: workspaceWire.measure },
    async withBudget<T>(
      limitBytes: number,
      action: () => Promise<T>,
      beforeDispatch?:()=>void
    ): Promise<{ result: T; requestBytes: number }> {
      if (
        !Number.isSafeInteger(limitBytes) ||
        limitBytes <= 0 ||
        limitBytes > MAX_SCOPED_AGENT_REQUEST_BYTES
      )
        throw new ScopedAgentRequestError('AGENT_MODEL_REQUEST_BUDGET_INVALID', limitBytes)
      const state: BudgetState = { limitBytes, beforeDispatch }
      return budget.run(state, async () => {
        try {
          const result = await action()
          if (state.denied) throw state.denied
          if (state.actualBytes === undefined)
            throw new ScopedAgentRequestError('AGENT_MODEL_BODY_UNMEASURABLE', limitBytes)
          return { result, requestBytes: state.actualBytes }
        } catch (error) {
          // AI SDK may wrap a fetch error in its stream result. Preserve the boundary reason.
          throw state.denied ?? error
        }
      })
    }
  }
}
