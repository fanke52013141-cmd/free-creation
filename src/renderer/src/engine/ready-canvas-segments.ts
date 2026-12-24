import { DEFAULT_PROVIDER_CONCURRENCY, PROCESS_GENERATION_CONCURRENCY } from '@shared/engine/generation-concurrency'

// The graph has already been compiled and topologically sorted. Only generation
// leaves inside the same stretch can overlap. All intervening steps retain their
// previous ordering (including human waits, iteration boundaries and Agent Flow).
// The admission window bounds live promises; resource-queue owns actual permits.
const WINDOW = PROCESS_GENERATION_CONCURRENCY

export async function runReadyCanvasSegments<N extends { id: string }, W extends object>(
  order: readonly N[],
  mayOverlap: (node: N) => boolean,
  parents: (node: N) => readonly string[],
  run: (node: N) => Promise<W | null>,
  cancelled: () => boolean,
  prepareLanes?: (nodes: readonly N[]) => Promise<ReadonlyMap<string, string | undefined>>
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
    const lanes = await prepareLanes?.(nodes)
    // One FIFO per *resolved account*, not per node type. Compare only queue heads,
    // never rescan a long backlog of nodes on the same account.
    type Lane = { id?: string; items: { node: N; seq: number }[]; head: number; active: number }
    const groups = new Map<string | undefined, Lane>()
    let seq = 0, available = 0
    const enqueue = (node: N): void => {
      const id = lanes?.get(node.id)
      let lane = groups.get(id)
      if (!lane) { lane = { id, items: [], head: 0, active: 0 }; groups.set(id, lane) }
      lane.items.push({ node, seq: seq++ })
      available++
    }
    const next = (): { node: N; lane: Lane } => {
      let first: Lane | undefined, eligible: Lane | undefined
      for (const lane of groups.values()) {
        const oldest = lane.items[lane.head]
        if (!oldest) continue
        if (!first || oldest.seq < first.items[first.head].seq) first = lane
        if (lane.id && lane.active >= DEFAULT_PROVIDER_CONCURRENCY) continue
        if (!eligible || oldest.seq < eligible.items[eligible.head].seq) eligible = lane
      }
      // Keep deferred reservations visible/cancellable up to the original window.
      // resource-queue, not this look-ahead, actually holds all slot dimensions.
      const lane = (eligible ?? first)!
      available--
      lane.active++
      return { node: lane.items[lane.head++].node, lane }
    }
    for (const node of nodes) {
      const deps = new Set(parents(node).filter((id) => ids.has(id)))
      remaining.set(node.id, deps.size)
      if (!deps.size) enqueue(node)
      for (const id of deps) {
        const list = children.get(id) ?? []
        list.push(node)
        children.set(id, list)
      }
    }
    let firstWait: W | null = null
    let failure: { error: unknown } | undefined
    const active = new Map<string, Promise<void>>()
    while ((!cancelled() && !firstWait && !failure && available > 0) || active.size) {
      while (!cancelled() && !firstWait && !failure && active.size < WINDOW && available > 0) {
        const { node, lane } = next()
        const task = Promise.resolve().then(() => cancelled() || firstWait || failure ? null : run(node))
          .then((waiting) => {
            if (waiting) firstWait ??= waiting
            for (const child of children.get(node.id) ?? []) {
              const count = remaining.get(child.id)! - 1
              remaining.set(child.id, count)
              if (!count) enqueue(child)
            }
          })
          .catch((error: unknown) => { failure ??= { error } })
          .finally(() => { lane.active--; active.delete(node.id) })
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
