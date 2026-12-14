import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HumanInboxItem } from '@shared/agent-flow/human-inbox'
import { createInboxOverviewPoller } from '@renderer/canvas/inbox-overview-poller'

type Rows = readonly HumanInboxItem[]
const item = (nodeId: string): HumanInboxItem => ({
  nodeId,
  title: nodeId,
  kind: 'review',
  reason: '人工复审'
})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const idsOf = (items: Rows) => items.map(({ nodeId }) => nodeId)
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const options = () => ({
  hidden: () => false,
  publish: vi.fn()
})

describe('收件箱只读总览轮询的工作范围、并发与恢复', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('遍历全部 9 个主控、保留第 5/9 项，最多 4 个并发且无重复', async () => {
    const all = Array.from({ length: 9 }, (_, i) => 'master-' + (i + 1))
    const args = options()
    let active = 0,
      peak = 0
    const read = vi.fn(async (id: string): Promise<Rows> => {
      active++
      peak = Math.max(peak, active)
      await new Promise<void>((resolve) => setTimeout(resolve, 30))
      active--
      return ['master-5', 'master-9'].includes(id) ? [item(id)] : []
    })
    const poll = createInboxOverviewPoller({ ...args, activeIds: () => all, read })
    poll.refresh()
    expect(args.publish.mock.calls.at(-1)?.[0]).toMatchObject({ pending: true })
    await tick(150)
    expect(read.mock.calls.flat()).toEqual(all)
    expect(peak).toBe(4)
    expect(idsOf(args.publish.mock.calls.at(-1)![0].items)).toEqual(['master-5', 'master-9'])
    expect(args.publish.mock.calls.at(-1)?.[0]).toMatchObject({ staleCount: 0, pending: false })
    poll.dispose()
  })

  it('仅失败的主控保留自己的上次回执，成功空回执与新的待办独立生效', async () => {
    const args = options()
    let outcome = 0
    const read = vi.fn(async (id: string): Promise<Rows | null> => {
      if (outcome === 0) return id === 'c' ? [] : [item(id)]
      if (outcome === 1) return { a: null, b: [], c: [item('c-new')] }[id] ?? null
      if (outcome === 2) throw new Error('synthetic IPC rejection')
      return []
    })
    const poll = createInboxOverviewPoller({ ...args, activeIds: () => ['a', 'b', 'c'], read })
    const result = () => args.publish.mock.calls.at(-1)![0]
    poll.refresh()
    await tick()
    expect(idsOf(result().items)).toEqual(['a', 'b'])
    outcome = 1
    poll.refresh()
    await tick()
    expect(idsOf(result().items)).toEqual(['a', 'c-new'])
    expect(result()).toMatchObject({ staleCount: 1 })
    outcome = 2
    poll.refresh()
    await tick()
    expect(idsOf(result().items)).toEqual(['a', 'c-new'])
    expect(result()).toMatchObject({ staleCount: 3 })
    outcome = 3
    poll.refresh()
    await tick()
    expect(result()).toMatchObject({ items: [], staleCount: 0 })
    poll.dispose()
  })

  it('一批运行时十次更新合并成一个追读；清理之后没有遗留 timer', async () => {
    const args = options(),
      pending = deferred<Rows>()
    const read = vi
      .fn<(_: string) => Promise<Rows>>()
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValueOnce([item('new')])
    const poll = createInboxOverviewPoller({ ...args, activeIds: () => ['a'], read })
    poll.refresh()
    await tick()
    for (let i = 0; i < 10; i++) poll.refresh()
    await tick(500)
    expect(read).toHaveBeenCalledTimes(1)
    pending.resolve([item('old')])
    await tick(100)
    expect(read).toHaveBeenCalledTimes(2)
    expect(idsOf(args.publish.mock.calls.at(-1)![0].items)).toEqual(['new'])
    poll.dispose()
    expect(vi.getTimerCount()).toBe(0)
    await tick(5000)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('主控被删除时丢弃其在途结果，不得让已经移除的待办重新出现', async () => {
    const args = options(),
      pending = deferred<Rows>()
    let current = ['a', 'b']
    const read = vi.fn(async (id: string) => (id === 'a' ? pending.promise : [item('keep-b')]))
    const poll = createInboxOverviewPoller({ ...args, activeIds: () => current, read })
    poll.refresh()
    await tick()
    current = ['b']
    poll.refresh()
    pending.resolve([item('obsolete-a')])
    await tick(100)
    expect(read.mock.calls.filter(([id]) => id === 'a')).toHaveLength(1)
    expect(idsOf(args.publish.mock.calls.at(-1)![0].items)).toEqual(['keep-b'])
    expect(
      args.publish.mock.calls.some(([state]) => idsOf(state.items).includes('obsolete-a'))
    ).toBe(false)
    poll.dispose()
  })

  it('切换项目即销毁旧轮询；同 ID 的旧晚回不能污染新项目', async () => {
    const old = options(),
      next = options(),
      pending = deferred<Rows>()
    const previous = createInboxOverviewPoller({
      ...old,
      activeIds: () => ['same-id'],
      read: () => pending.promise
    })
    previous.refresh()
    await tick()
    previous.dispose()
    const oldPublications = old.publish.mock.calls.length
    const active = createInboxOverviewPoller({
      ...next,
      activeIds: () => ['same-id'],
      read: async () => [item('new-project')]
    })
    active.refresh()
    await tick()
    pending.resolve([item('old-project')])
    await tick()
    expect(old.publish).toHaveBeenCalledTimes(oldPublications)
    expect(idsOf(next.publish.mock.calls.at(-1)![0].items)).toEqual(['new-project'])
    active.dispose()
  })
  it('先删后恢复同一个主控 ID，丢弃恢复前发出的读结果', async () => {
    const args = options()
    const previous = deferred<Rows>()
    let ids = ['same-id']
    const read = vi
      .fn<(_: string) => Promise<Rows>>()
      .mockImplementationOnce(() => previous.promise)
      .mockResolvedValueOnce([item('restored')])
    const poll = createInboxOverviewPoller({ ...args, activeIds: () => ids, read })
    poll.refresh()
    ids = []
    poll.refresh()
    ids = ['same-id']
    poll.refresh()
    previous.resolve([item('deleted')])
    await tick(10)
    expect(read.mock.calls.flat()).toEqual(['same-id', 'same-id'])
    expect(args.publish.mock.calls.some(([state]) => idsOf(state.items).includes('deleted'))).toBe(
      false
    )
    expect(idsOf(args.publish.mock.calls.at(-1)![0].items)).toEqual(['restored'])
    poll.dispose()
  })
})
