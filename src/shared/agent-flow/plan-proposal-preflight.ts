import {
  FlowGraphSchema,
  flowNodeCapabilityRef,
  resolveFlowNodeDimensions,
  validateFlowGraph,
  type FlowGraph
} from './flow-graph'
import { compileFlowGraph } from './flow-graph-compiler'
import { findCapability, type CapabilityDescriptor } from './capability-catalog'

/** Derived by the host with project+session scope; never deserialise this from a planner response. */
export type PlanAdmissionScope = {
  catalog: readonly CapabilityDescriptor[]
  /** Explicitly selected, verified target-project bindings only. */
  specialistBindings: ReadonlySet<string>
  processingBindings: ReadonlySet<string>
  maxSteps: number
  maxActiveMs: number
  maxParallelTasks: number
}
export type PlanIssue = { code: string; nodeId?: string; path?: string }
type PlanDecision =
  | { ok: false; issues: PlanIssue[] }
  | {
      ok: true
      graph: FlowGraph
      /** No compiled configs, source materials, discussion, credentials or run receipts in this summary. */
      steps: {
        nodeId: string
        inputSources: { sourceStageKey: string; sourcePortId: string; field: string }[]
        executor: string
        decider: string
        needsCostCheck: boolean
      }[]
    }
/** Pure gate between an untrusted suggested graph and the existing host proposal operation.
 * Returns NO authority, performs no writes, does not replace validation at propose/confirm or run.
 */
export function preflightSuggestedPlan(raw: unknown, scope: PlanAdmissionScope): PlanDecision {
  const parsed = FlowGraphSchema.safeParse(raw)
  if (!parsed.success)
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => ({
        code: 'FLOW_PLAN_SCHEMA',
        path: i.path.map(String).join('.')
      }))
    }
  const graph = parsed.data
  const issues: PlanIssue[] = []
  if (graph.inputProtocol !== 'scoped-v2') issues.push({ code: 'FLOW_PLAN_SCOPED_REQUIRED' })
  if (
    !Number.isSafeInteger(scope.maxSteps) ||
    !Number.isSafeInteger(scope.maxActiveMs) ||
    !Number.isSafeInteger(scope.maxParallelTasks) ||
    graph.budgets.maxSteps > scope.maxSteps ||
    graph.budgets.maxActiveMs > scope.maxActiveMs ||
    (graph.budgets.maxParallelTasks ?? 1) > scope.maxParallelTasks
  )
    issues.push({ code: 'FLOW_PLAN_BUDGET_EXCEEDED' })
  const steps: Extract<PlanDecision, { ok: true }>['steps'] = []
  const chargedOwners = new Set<string>()
  for (const node of graph.nodes) {
    const ref = flowNodeCapabilityRef(node)
    const descriptor = ref ? findCapability(scope.catalog, ref) : undefined
    if (ref && !descriptor?.agentSchedulable)
      issues.push({ code: 'FLOW_PLAN_CAPABILITY_NOT_ALLOWED', nodeId: node.nodeId })
    if (
      (node.kind === 'agent' || node.kind === 'review') &&
      (!node.modelDefinitionId || !scope.specialistBindings.has(node.modelDefinitionId))
    )
      issues.push({ code: 'FLOW_PLAN_MODEL_BINDING_REQUIRED', nodeId: node.nodeId })
    if (
      ref?.id === 'ai-process' &&
      !(
        typeof node.params?.expectedModelKey === 'string' &&
        scope.processingBindings.has(node.params.expectedModelKey)
      )
    )
      issues.push({ code: 'FLOW_PLAN_PROCESSING_BINDING_REQUIRED', nodeId: node.nodeId })
    if (
      node.kind === 'agent' ||
      node.kind === 'review' ||
      (descriptor && descriptor.cost !== 'none')
    )
      chargedOwners.add(node.toolOf ?? node.nodeId)
  }
  if (issues.length) return { ok: false, issues }
  const validated = validateFlowGraph(graph, { catalog: scope.catalog, requireRuntime: true })
  if (!validated.ok)
    return {
      ok: false,
      issues: validated.errors.map(({ code, nodeId }) => ({ code, ...(nodeId ? { nodeId } : {}) }))
    }
  const compiled = compileFlowGraph(graph, { catalog: scope.catalog })
  if (!compiled.runnable)
    return {
      ok: false,
      issues: compiled.runtimeErrors.map(({ code, nodeId }) => ({
        code,
        ...(nodeId ? { nodeId } : {})
      }))
    }
  for (const node of graph.nodes.filter((n) => !n.toolOf)) {
    steps.push({
      nodeId: node.nodeId,
      ...resolveFlowNodeDimensions(node),
      inputSources: (node.scopedInputs?.selectors ?? []).map((s) => ({
        sourceStageKey: s.sourceStageKey,
        sourcePortId: s.sourcePortId,
        field: s.path
      })),
      needsCostCheck: chargedOwners.has(node.nodeId)
    })
  }
  return { ok: true, graph, steps }
}
