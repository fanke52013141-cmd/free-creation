interface FanInTarget { nodeId: string; portId: string }
interface OrderedLine {
  to: FanInTarget
  order?: number
}

interface PublicLine extends OrderedLine {
  /** Undefined preserves the ordering of existing manifests. */
  afterInternal?: number
}

/**
 * Rank only targets with an explicit public slot. Public packets stay together in their
 * own caller order; untouched targets retain ordinary internal/virtual connectOrder.
 * Both the isolated runtime and unpack use this same ordering rule.
 */
export function compositeFanInRanks(
  internal: readonly OrderedLine[],
  supplied: readonly PublicLine[]
): { internal: ReadonlyMap<number, number>; supplied: ReadonlyMap<number, number> } {
  const rankedInternal = new Map<number, number>()
  const rankedSupplied = new Map<number, number>()
  const keyOf = ({ to }: OrderedLine): string => JSON.stringify([to.nodeId, to.portId])
  const groups = new Map<string, { at: number; rows: Array<{ index: number; order?: number }> }>()
  for (const [index, line] of supplied.entries()) {
    if (line.afterInternal === undefined) continue
    const key = keyOf(line)
    const group = groups.get(key) ?? { at: line.afterInternal, rows: [] }
    group.rows.push({ index, order: line.order })
    groups.set(key, group)
  }
  if (!groups.size) return { internal: rankedInternal, supplied: rankedSupplied }
  const byTarget = new Map<string, Array<{ index: number; order?: number }>>()
  for (const [index, line] of internal.entries()) {
    const key = keyOf(line)
    if (!groups.has(key)) continue
    const rows = byTarget.get(key) ?? []
    rows.push({ index, order: line.order })
    byTarget.set(key, rows)
  }
  const byOrder = (a: { index: number; order?: number }, b: { index: number; order?: number }): number =>
    (a.order ?? Infinity) - (b.order ?? Infinity) || a.index - b.index
  for (const [key, group] of groups) {
    const remaining = (byTarget.get(key) ?? []).sort(byOrder)
    const packets = group.rows.sort(byOrder)
    // Manifest validation bounds the slot on new writes; lenient read keeps a stale
    // editor insertion point only as the last available position, never loses a line.
    const at = Math.min(group.at, remaining.length)
    for (const [index, line] of remaining.entries())
      rankedInternal.set(line.index, index + 1 + (index >= at ? packets.length : 0))
    for (const [index, line] of packets.entries())
      rankedSupplied.set(line.index, at + index + 1)
  }
  return { internal: rankedInternal, supplied: rankedSupplied }
}
