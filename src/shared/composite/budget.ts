import type { CompositeExecutionPolicy } from './manifest'

/**
 * BL-08 / NF-10.2：节点流预算缺省值的**唯一来源**。
 *
 * 共享展开守卫（expansion.ts）在发布校验和运行准入统一使用这些缺省值，
 * 每个节点流可以声明更严格的子树预算。根预算对实际运行实例和内部连线累计。
 */
export const COMPOSITE_BUDGET_DEFAULTS = Object.freeze({
  maxDepth: 8,
  maxExpandedNodes: 200,
  maxExpandedEdges: 1500
})

export interface CompositeBudget {
  maxDepth: number
  maxExpandedNodes: number
  maxExpandedEdges: number
}

/** 按 manifest.executionPolicy 解析生效预算；未声明项取统一缺省。 */
export function resolveCompositeBudget(
  policy: Pick<CompositeExecutionPolicy, 'maxDepth' | 'maxExpandedNodes' | 'maxExpandedEdges'> | undefined
): CompositeBudget {
  return {
    maxDepth: policy?.maxDepth ?? COMPOSITE_BUDGET_DEFAULTS.maxDepth,
    maxExpandedNodes: policy?.maxExpandedNodes ?? COMPOSITE_BUDGET_DEFAULTS.maxExpandedNodes,
    maxExpandedEdges: policy?.maxExpandedEdges ?? COMPOSITE_BUDGET_DEFAULTS.maxExpandedEdges
  }
}
