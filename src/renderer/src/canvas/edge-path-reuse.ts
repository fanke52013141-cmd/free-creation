interface EdgeIdentity {
  id: string
}

/** The order is authoritative for both paint and overlapping-curve hit tests. */
export function edgePathPositions(
  edges: readonly EdgeIdentity[]
): ReadonlyMap<string, number> | null {
  const positions = new Map<string, number>()
  for (let i = 0; i < edges.length; i++) positions.set(edges[i].id, i)
  return positions.size === edges.length ? positions : null
}

/** Replace existing paths at their original positions. A change to membership
 * requires a full rebuild. Never mutate a snapshot already used by a frame. */
export function reuseDirtyEdgePaths<T extends EdgeIdentity>(
  previous: T[],
  dirtyIds: ReadonlySet<T['id']>,
  replacements: readonly T[],
  equal: (before: T, after: T) => boolean,
  positions = edgePathPositions(previous)
): T[] | null {
  if (!positions || positions.size !== previous.length || dirtyIds.size !== replacements.length)
    return null
  if (!dirtyIds.size) return previous
  const seen = new Set<string>()
  let edited: T[] | undefined
  for (const replacement of replacements) {
    const id = replacement.id
    const index = positions.get(id)
    if (!dirtyIds.has(id) || seen.has(id) || index === undefined || previous[index]?.id !== id)
      return null
    seen.add(id)
    if (equal(previous[index], replacement)) continue
    edited ??= previous.slice()
    edited[index] = replacement
  }
  return edited ?? previous
}
