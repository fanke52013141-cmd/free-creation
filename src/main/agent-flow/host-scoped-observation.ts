import type { z } from 'zod'
import type { FlowAssetValue } from '../../shared/agent-flow/assets'
import type { FlowCommandReceipt } from '../../shared/agent-flow/commands'
import {
  buildEffectiveInputPlan,
  type EffectiveInputDelivery,
  type EffectiveInputGrant,
  type EffectiveInputPlan,
  type EffectiveInputSelector
} from '../../shared/agent-flow/effective-input-plan'
import type { ScopedObservationSelectorSchema } from '../../shared/agent-flow/scoped-graph-contract'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'

export type ScopedObservationSelector = z.infer<typeof ScopedObservationSelectorSchema>

function fail(code: string): never {
  throw new AgentRuntimeError(code, 'scoped-observation')
}

/**
 * Observe declared fields only after this task's owned tool has committed the exact
 * immutable output. A missing or failed latest invocation cannot reveal an older one.
 */
export function buildScopedToolObservationPlan(input: {
  primary: EffectiveInputPlan
  hostedPlanHash: string
  ownedToolNodeIds: readonly string[]
  observations: readonly ScopedObservationSelector[]
  receipts: readonly FlowCommandReceipt[]
  resolve: (ref: EffectiveInputGrant['ref']) => FlowAssetValue
}): EffectiveInputPlan | undefined {
  if (!input.observations.length) return undefined
  const { scope, scopeHash } = input.primary
  const owned = new Set(input.ownedToolNodeIds)
  const selectors: EffectiveInputSelector[] = []
  const grants: EffectiveInputGrant[] = []
  const deliveries = new Map<string, EffectiveInputDelivery>()

  for (const observation of input.observations) {
    if (!owned.has(observation.toolNodeId)) fail('FLOW_SCOPED_OBSERVATION_SCOPE_INVALID')
    const receipt = input.receipts.findLast((current) => current.targetNodeId === observation.toolNodeId)
    if (!receipt) continue // Not yet attempted; an initial model decision may choose the tool.
    if (receipt.projectId !== scope.projectId ||
        receipt.taskId !== scope.taskId ||
        receipt.effectiveInputPlanHash !== input.hostedPlanHash)
      fail('AGENT_OBSERVATION_UNVERIFIED')
    const matching = receipt.state === 'committed' ? receipt.outputRefs.filter((ref) =>
      ref.sourceNodeId === observation.toolNodeId && ref.sourcePortId === observation.sourcePortId
    ) : []
    if (matching.length > 1) fail('FLOW_SCOPED_OBSERVATION_AMBIGUOUS')
    if (matching.length === 0) {
      if (observation.required) fail('FLOW_SCOPED_OBSERVATION_MISSING')
      continue
    }

    const ref = matching[0]!
    const sourceStageKey = observation.toolNodeId
    const sourcePortId = observation.sourcePortId
    const consumer = { kind: 'model' } as const
    selectors.push({
      sourceStageKey, sourcePortId, path: observation.path,
      required: observation.required, consumer,
      ...(observation.as ? { as: observation.as } : {}),
      ...(observation.purpose !== undefined ? { purpose: observation.purpose } : {})
    })
    grants.push({
      sourceStageKey, sourcePortId, path: observation.path, consumer, scopeHash,
      deliveryId: receipt.commandId, sourceRound: scope.round, ref
    })
    const identity = canonicalFlowJson([receipt.commandId, ref])
    if (!deliveries.has(identity)) deliveries.set(identity, {
      projectId: scope.projectId,
      runId: scope.runId,
      sourceStageKey,
      sourcePortId,
      round: scope.round,
      deliveryId: receipt.commandId,
      ref,
      value: input.resolve(ref)
    })
  }

  if (!selectors.length) return undefined
  const plan = buildEffectiveInputPlan({
    scope, selectors, grants, deliveries: [...deliveries.values()],
    slots: [{
      consumer: { kind: 'model' }, cardinality: 'many', required: false,
      kinds: ['text', 'markdown', 'json', 'image', 'audio', 'video']
    }],
    budgetBytes: Math.max(0, input.primary.budget.limitBytes - input.primary.budget.usedBytes)
  })
  if (plan.blocking)
    fail(plan.budget.exceeded ? 'FLOW_CONTEXT_OVER_BUDGET' : 'FLOW_SCOPED_OBSERVATION_MISSING')
  return plan
}
