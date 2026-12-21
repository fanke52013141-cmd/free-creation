// The graph has already been compiled and topologically sorted. Only generation
// leaves inside the same stretch can overlap. All intervening steps retain their
// previous ordering (including human waits, iteration boundaries and Agent Flow).
// The admission window bounds live promises; resource-queue owns actual permits.
const WINDOW = 8

export async function runReadyCanvasSegments<N extends { id: string }, W extends object>(
  order: readonly N[],
  mayOverlap: (node: N) => boolean,
  parents: (node: N) => readonly string[],
  run: (node: N) => Promise<W | null>,
  cancelled: () => boolean
): Promise<W | null> {
  for (let cursor = 0; cursor < order.length && !cancelled();) {
    const first = order[cursor++]!
    if (!mayOverlap(first)) {
      const waiting = await run(first)
      if (waiting) return waiting
      continue
    }
    const nodes = [first]
    while (cursor < order.length && mayOverlap(order[cursor]!)) nodes.push(order[cursor++]!)
    const ids = new Set(nodes.map((node) => node.id))
    const remaining = new Map<string, number>()
    const children = new Map<string, N[]>()
    const ready: N[] = []
    for (const node of nodes) {
      const deps = new Set(parents(node).filter((id) => ids.has(id)))
      remaining.set(node.id, deps.size)
      if (!deps.size) ready.push(node)
      for (const id of deps) {
        const list = children.get(id) ?? []
        list.push(node)
        children.set(id, list)
      }
    }
    let pos = 0
    let firstWait: W | null = null
    let failure: { error: unknown } | undefined
    const active = new Map<string, Promise<void>>()
    while ((!cancelled() && !firstWait && !failure && pos < ready.length) || active.size) {
      while (!cancelled() && !firstWait && !failure && active.size < WINDOW && pos < ready.length) {
        const node = ready[pos++]!
        const task = Promise.resolve().then(() => cancelled() || firstWait || failure ? null : run(node))
          .then((waiting) => {
            if (waiting) firstWait ??= waiting
            for (const child of children.get(node.id) ?? []) {
              const count = remaining.get(child.id)! - 1
              remaining.set(child.id, count)
              if (!count) ready.push(child)
            }
          })
          .catch((error: unknown) => { failure ??= { error } })
          .finally(() => { active.delete(node.id) })
        active.set(node.id, task)
      }
      if (active.size) await Promise.race(active.values())
    }
    // Every already-started sibling has settled; never leak a pending mutation
    // after the caller releases the workflow lock or publishes its terminal state.
    if (failure) throw failure.error
    if (firstWait) return firstWait
  }
  return null
}
