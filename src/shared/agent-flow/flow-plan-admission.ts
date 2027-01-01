// A generated plan must explicitly map *every* inbound business value, even when a later
// runtime can legally choose not to use a data port. Do not change admission for existing graphs.
import { FlowGraphSchema } from './flow-graph'
import {
  preflightSuggestedPlan,
  type PlanAdmissionScope,
  type PlanIssue
} from './plan-proposal-preflight'
export function admitFlowPlan(
  raw: unknown,
  scope: PlanAdmissionScope
): ReturnType<typeof preflightSuggestedPlan> {
  const parsed = FlowGraphSchema.safeParse(raw)
  if (!parsed.success) {
    const nodes =
      typeof raw === 'object' && raw && 'nodes' in raw && Array.isArray(raw.nodes)
        ? raw.nodes.slice(0, 64)
        : []
    const safeId = (x: unknown): string | undefined =>
      typeof x === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(x) ? x : undefined
    return {
      ok: false,
      issues: parsed.error.issues.slice(0, 128).map((i) => {
        const pos = i.path[0] === 'nodes' && typeof i.path[1] === 'number' ? i.path[1] : undefined
        const id = safeId(
          pos === undefined
            ? nodes.find((n) => n && safeId(n.nodeId) && i.message.startsWith(n.nodeId + ': '))
                ?.nodeId
            : nodes[pos]?.nodeId
        )
        const path = i.path.map(String).join('.') || (id ? 'nodes.' + id : 'graph')
        return { code: 'FLOW_PLAN_SCHEMA', path, ...(id ? { nodeId: id } : {}) }
      })
    }
  }
  const g = parsed.data,
    issues: PlanIssue[] = []
  const byId = new Map(g.nodes.map((n) => [n.nodeId, n]))
  for (const edge of g.edges) {
    const target = byId.get(edge.to.nodeId),
      holder = target?.toolOf ? byId.get(target.toolOf) : target
    if (
      !holder ||
      !holder.scopedInputs?.selectors.some(
        (s) =>
          s.sourceStageKey === edge.from.nodeId &&
          s.sourcePortId === edge.from.portId &&
          (target?.toolOf
            ? s.consumer.kind === 'tool' &&
              s.consumer.nodeId === target.nodeId &&
              s.consumer.targetPortId === edge.to.portId
            : holder.kind === 'agent'
              ? s.consumer.kind === 'model'
              : 'nodeId' in s.consumer &&
                s.consumer.nodeId === holder.nodeId &&
                'targetPortId' in s.consumer &&
                s.consumer.targetPortId === edge.to.portId)
      )
    )
      issues.push({
        code: 'FLOW_PLAN_INPUT_SOURCE_MISSING',
        nodeId: holder?.nodeId ?? edge.to.nodeId,
        path: 'scopedInputs.selectors'
      })
  }
  const r = preflightSuggestedPlan(g, scope)
  if (!r.ok)
    issues.push(
      ...r.issues.map((i) =>
        i.code === 'FLOW_PLAN_BUDGET_EXCEEDED' ? { ...i, path: 'budgets' } : i
      )
    )
  if (issues.length) return { ok: false, issues: issues.slice(0, 128) }
  return r
}
