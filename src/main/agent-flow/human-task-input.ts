import { createHash } from 'node:crypto'
import {
  humanTaskInputBindingPayload,
  sameHumanAssignment
} from '../../shared/agent-flow/human-task-submission'
import {
  HumanTaskInstanceSchema,
  type HumanTaskBinding
} from '../../shared/agent-flow/node-contracts'
import type { CoordinationRun } from './coordination-store'
import { readHumanTaskViewState } from '../../shared/agent-flow/human-task-view'
import { buildContextManifest } from '../../shared/agent-flow/context-manifest'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import type { FlowNode } from '../../shared/agent-flow/flow-graph'
import type { ContextManifest, StageDeliveryFact } from '../../shared/agent-flow/stage-contracts'

/**
 * V1 only: prepare once, before admitting the first command or sending any upstream value.
 * An exceeded ask-human result is a request for material, not an executable manifest.
 */
export function prepareHumanTaskManifest(
  next: Pick<FlowNode, 'nodeId' | 'inputs' | 'scopedInputs'>,
  deliveries: StageDeliveryFact[],
  humanMaterial?: string
): ContextManifest | undefined {
  if (next.scopedInputs)
    throw new AgentRuntimeError('FLOW_SCOPED_INPUT_INVALID', 'graph-human-task')
  if (!next.inputs) return undefined
  const manifest = buildContextManifest(next.nodeId, next.inputs, deliveries, { humanMaterial })
  if (manifest.missing.some((item) => item.required))
    throw new AgentRuntimeError('FLOW_CONTEXT_REQUIRED_MISSING', 'graph-human-task')
  if (manifest.budget.exceeded && next.inputs.overflow !== 'ask-human')
    throw new AgentRuntimeError('FLOW_CONTEXT_OVER_BUDGET', 'graph-human-task')
  return manifest
}

/** Match the saved, renderer-created wait to the host's frozen inputs, not to mutable canvas values. */
export function verifyHumanTaskWait(
  runId: string,
  child: CoordinationRun['children'][number],
  meta: Record<string, unknown> | undefined
): { binding: HumanTaskBinding; viewHash: string } {
  const raw = meta?.humanTask
  const { nodeId, taskId, humanTaskInputs, effectiveInputPlan, humanTaskWaitRevision } = child
  if (!effectiveInputPlan && !humanTaskInputs)
    throw new AgentRuntimeError('FLOW_INPUT_PLAN_INTEGRITY_INVALID', 'graph-human-task')
  const inputPlanHash =
    effectiveInputPlan?.hash ??
    'sha256:' +
      createHash('sha256')
        .update(
          humanTaskInputBindingPayload({
            runId,
            taskId,
            targetNodeId: nodeId,
            inputs: humanTaskInputs!,
            routedInputEdgeIds: child.routedInputEdgeIds,
            manifestHash: child.contextManifest?.manifestHash
          })
        )
        .digest('hex')
  let decoded: unknown
  try {
    if (typeof raw === 'string') decoded = JSON.parse(raw)
  } catch {
    // Never put a corrupt payload (possibly containing previous human content) into a diagnostic.
  }
  const instance = HumanTaskInstanceSchema.safeParse(decoded)
  if (
    !instance.success ||
    !instance.data.binding ||
    instance.data.nodeId !== nodeId ||
    instance.data.status !== 'pending' ||
    instance.data.scope !== taskId ||
    instance.data.revision !== instance.data.binding.waitRevision ||
    (humanTaskWaitRevision !== undefined && instance.data.revision !== humanTaskWaitRevision) ||
    !sameHumanAssignment(instance.data.binding, { runId, taskId, inputPlanHash })
  )
    throw new AgentRuntimeError('HUMAN_TASK_REVISION_CONFLICT', 'graph-human-task')
  const rawView = meta?.humanTaskView
  const view = readHumanTaskViewState(rawView, instance.data)
  const expectedCount =
    effectiveInputPlan?.receipt.entries.length ??
    child.contextManifest?.entries.length ??
    humanTaskInputs?.reduce((count, group) => count + group.assets.length, 0)
  if (
    typeof rawView !== 'string' ||
    view.status !== 'ready' ||
    view.entries.length !== expectedCount
  )
    throw new AgentRuntimeError('HUMAN_TASK_REVISION_CONFLICT', 'graph-human-task')
  const viewHash = 'sha256:' + createHash('sha256').update(rawView).digest('hex')
  if (child.humanTaskViewHash !== undefined && child.humanTaskViewHash !== viewHash)
    throw new AgentRuntimeError('HUMAN_TASK_REVISION_CONFLICT', 'graph-human-task')
  return { binding: instance.data.binding, viewHash }
}
