import type { HumanInboxItem } from '@shared/agent-flow/human-inbox'

const MAX_PARALLEL_READS = 4

export interface InboxOverviewSnapshot {
  items: readonly HumanInboxItem[]
  /** 正在首次读取一个或多个主控；已有回执的定期刷新不闪烁提示。 */
  pending: boolean
  staleCount: number
  hasStaleOverview: boolean
}

interface InboxOverviewPollerOptions {
  activeIds: () => readonly string[]
  /** 空数组是查到的无待办；null 或异常表示没查到事实。 */
  read: (id: string) => Promise<readonly HumanInboxItem[] | null>
  publish: (snapshot: InboxOverviewSnapshot) => void
  hidden: () => boolean
}

interface CoordinatorRead {
  items?: readonly HumanInboxItem[]
  failed?: boolean
}

/** 每个画布范围一个只读轮询：一次仅有一批，最多并行读取四个主控。 */
export function createInboxOverviewPoller(options: InboxOverviewPollerOptions): {
  refresh: () => void
  dispose: () => void
} {
  const cache = new Map<string, CoordinatorRead>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let running = false
  let queued = false

  const activeReads = (): Array<[string, CoordinatorRead]> => {
    const ids = new Set(options.activeIds())
    for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id)
    return [...ids].map((id) => {
      const previous = cache.get(id)
      if (previous) return [id, previous]
      const empty = {}
      cache.set(id, empty)
      return [id, empty]
    })
  }

  const publish = (reads: Array<[string, CoordinatorRead]>): void => {
    if (disposed) return
    options.publish({
      items: reads.flatMap(([, entry]) => entry.items ?? []),
      pending: reads.some(([, entry]) => !entry.items && !entry.failed),
      staleCount: reads.filter(([, entry]) => entry.failed).length,
      hasStaleOverview: reads.some(([, entry]) => entry.failed && entry.items !== undefined)
    })
  }

  const start = async (reads: Array<[string, CoordinatorRead]>): Promise<void> => {
    running = true
    publish(reads)
    const results = new Map<CoordinatorRead, readonly HumanInboxItem[] | null>()
    let next = 0
    const worker = async (): Promise<void> => {
      while (!disposed && next < reads.length) {
        const [id, entry] = reads[next++]
        // 移除/恢复同一节点 ID 产生不同的读对象，旧响应不能重新填入。
        if (cache.get(id) !== entry) continue
        try {
          results.set(entry, await options.read(id))
        } catch {
          results.set(entry, null)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(reads.length, MAX_PARALLEL_READS) }, worker))
    if (disposed) return

    const current = activeReads()
    for (const [, entry] of current) {
      if (!results.has(entry)) continue
      const items = results.get(entry)
      entry.failed = items == null
      if (items != null) entry.items = items
    }
    running = false
    publish(current)
    const trailing = queued || current.some(([, entry]) => !entry.items && !entry.failed)
    queued = false
    if (!disposed && current.length) {
      timer = setTimeout(refresh, trailing ? 0 : options.hidden() ? 5000 : 2000)
    }
  }

  function refresh(): void {
    if (disposed) return
    clearTimeout(timer)
    timer = undefined
    const reads = activeReads()
    if (running) {
      queued = true
      publish(reads)
    } else if (reads.length) {
      void start(reads)
    } else {
      publish(reads)
    }
  }

  return {
    refresh,
    dispose: () => {
      disposed = true
      clearTimeout(timer)
      timer = undefined
      cache.clear()
    }
  }
}
