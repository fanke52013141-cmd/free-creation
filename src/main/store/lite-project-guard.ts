import { isEditionNodeTypeAllowed, LITE_EDITION } from '../../shared/edition'

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

export function assertLiteNodeTypes(types: Iterable<unknown>): void {
  if (!LITE_EDITION) return
  const blocked = new Set<string>()
  for (const type of types) {
    if (typeof type !== 'string' || !isEditionNodeTypeAllowed(type))
      blocked.add(typeof type === 'string' && /^[\w-]{1,80}$/.test(type) ? type : '未知节点')
  }
  if (blocked.size)
    throw new Error(
      `LITE_UNSUPPORTED_NODE_TYPE：当前版本不支持 ${[...blocked].sort().join('、')}。未写入，请使用包含这些节点的版本打开。`
    )
}

/** The semantic graph and editable canvas are independently persisted. Never silently strip either. */
export function assertLiteProject(graph: unknown, snapshot: unknown): void {
  if (!LITE_EDITION) return
  const types: unknown[] = []
  const nodes = record(graph)?.nodes
  if (Array.isArray(nodes)) for (const node of nodes) types.push(record(node)?.type)
  const doc = record(snapshot)
  for (const store of [record(doc?.store), record(record(doc?.document)?.store)]) {
    if (!store) continue
    for (const value of Object.values(store)) {
      const row = record(value)
      if (row?.type === 'node-card') {
        types.push(record(row.props)?.nodeType)
        if (record(row.meta)?.flowAssetRef) types.push('agent-flow')
      }
    }
  }
  assertLiteNodeTypes(types)
}
