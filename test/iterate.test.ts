// 循环节点执行器测试（原迭代控制节点）
//
// 覆盖 parseIterate / parseIterateResult 配置解析，以及 iterate 执行器的运行时分支：
// 顺序调度、失败策略（skip / fail / retry）、子流程抛错容错、取消、来源追踪、无下游 / 无列表跳过。
// runSubflow 用 mock 注入（返回非空输出视为成功、空输出视为失败、抛错视为子流程崩溃）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  parseIterate,
  parseIterateResult,
  iterateExecutor
} from '@renderer/engine/executors/iterate'
import type { NodeExecutionContext, SubflowOutput } from '@renderer/engine/executor-types'
import type { GatewayClient } from '@shared/engine/gateway-client'
import type { NodeCardShape } from '@renderer/canvas/NodeCardShape'

function makeCtx(over: {
  text?: string
  list?: unknown
  outgoing?: NodeExecutionContext['outgoing']
  runSubflow?: (req: { item: Record<string, unknown>; index: number }) => Promise<SubflowOutput>
  runId?: string
  signal?: { cancelled: boolean; paused?: boolean }
  waitForResume?: () => Promise<void>
  previousResult?: string
  /** renderer 运行器注入的循环体指纹（R-08）；不传视为 headless / 旧路径。 */
  bodyFingerprint?: string
}): {
  ctx: NodeExecutionContext
  props: Partial<NodeCardShape['props']>
  result: { value: string | null }
  resultUpdates: string[]
} {
  const props: Partial<NodeCardShape['props']> = {}
  const result = { value: null as string | null }
  const resultUpdates: string[] = []
  const shape = {
    id: 'shape:1',
    type: 'node-card',
    x: 0,
    y: 0,
    rotation: 0,
    index: 'a1',
    isLocked: false,
    props: {
      w: 340,
      h: 260,
      nodeType: 'iterate',
      title: 'n',
      config: over.text ?? '',
      text: '',
      mediaId: '',
      mediaPath: '',
      mediaMime: '',
      exec: 'idle'
    },
    meta: over.previousResult ? { nodeResult: over.previousResult } : {}
  } as unknown as NodeCardShape
  const inputs = new Map<
    string,
    Array<{ type: string; value: unknown; source: unknown; createdAt: number }>
  >()
  if (over.list !== undefined) {
    inputs.set('in-list', [
      {
        type: 'json',
        value: { kind: 'json', data: over.list },
        source: { nodeId: 'u', portId: 'out-items', runId: 'r1' },
        createdAt: 0
      }
    ])
  }
  const ctx: NodeExecutionContext = {
    node: {
      id: 'shape:1',
      type: 'iterate',
      contractVersion: 1,
      title: 'n',
      x: 0,
      y: 0,
      w: 340,
      h: 260,
      ports: [],
      params: {},
      content: { kind: 'empty' },
      exec: { status: 'idle' },
      meta: { source: 'input', createdAt: 0 }
    },
    shape,
    inputs: inputs as NodeExecutionContext['inputs'],
    projectId: 'p1',
    runId: over.runId,
    providers: [],
    signal: over.signal ?? { cancelled: false, paused: false },
    gateway: {} as GatewayClient,
    waitForResume: over.waitForResume,
    ...(over.bodyFingerprint ? { bodyFingerprint: over.bodyFingerprint } : {}),
    outgoing: over.outgoing ?? [
      { nodeId: 'node-body', fromPortId: 'out-item', toPortId: 'in-json' }
    ],
    updateProps: (patch) => Object.assign(props, patch),
    updateResult: (r) => {
      result.value = r
      if (r) resultUpdates.push(r)
    },
    runSubflow: (req) =>
      over.runSubflow
        ? over.runSubflow(req)
        : Promise.resolve({
            'node-body': {
              'out-x': {
                value: { ok: true },
                type: 'json',
                source: { nodeId: 'n', portId: 'p', runId: 'r' },
                createdAt: 0
              }
            }
          })
  }
  return { ctx, props, result, resultUpdates }
}

beforeEach(() => {
  vi.restoreAllMocks()
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('parseIterate · 配置解析', () => {
  it('解析完整配置', () => {
    const cfg = parseIterate(
      JSON.stringify({
        onFailure: 'retry',
        maxRetries: 3,
        limit: 10
      })
    )
    expect(cfg).toEqual({
      onFailure: 'retry',
      maxRetries: 3,
      limit: 10,
      runMode: 'all',
      concurrency: 2
    })
  })

  it('空文本 / 非法 JSON 安全降级', () => {
    expect(parseIterate('')).toEqual({
      onFailure: 'skip',
      maxRetries: 0,
      limit: 0,
      runMode: 'all',
      concurrency: 2
    })
    expect(parseIterate('{bad')).toEqual({
      onFailure: 'skip',
      maxRetries: 0,
      limit: 0,
      runMode: 'all',
      concurrency: 2
    })
  })
})

describe('parseIterateResult · 结果读取', () => {
  it('解析带 items 的结果', () => {
    const text = JSON.stringify({
      items: [{ status: 'done', source: { index: 0, itemId: 's1' } }]
    })
    expect(parseIterateResult(text)?.items).toHaveLength(1)
  })

  it('无 items / 非法 JSON 返回 null', () => {
    expect(parseIterateResult('{}')).toBeNull()
    expect(parseIterateResult('{bad')).toBeNull()
    expect(parseIterateResult('')).toBeNull()
  })

  it('进度跟着结果一起回来（卡片进度条读的就是它）', () => {
    const text = JSON.stringify({
      items: [{ status: 'done', source: { index: 0, itemId: 's1' } }],
      progress: {
        total: 1,
        completed: 1,
        pending: 0,
        done: 1,
        reused: 0,
        failed: 0,
        skipped: 0,
        mode: 'all'
      }
    })
    expect(parseIterateResult(text)?.progress).toMatchObject({ total: 1, completed: 1, done: 1 })
    // 只有 items 的旧记录不该凭空多出进度。
    expect(parseIterateResult(JSON.stringify({ items: [] }))?.progress).toBeUndefined()
  })
})

describe('iterate 执行器 · 成功批量', () => {
  it('顺序处理列表每一项并输出结构化结果', async () => {
    const seen: number[] = []
    const { ctx, props, result } = makeCtx({
      text: JSON.stringify({ limit: 0 }),
      list: [{ id: 's1' }, { id: 's2' }, { id: 's3' }],
      runSubflow: async (req) => {
        seen.push(req.index)
        return {
          'node-body': {
            'out-x': {
              value: { idx: req.index },
              type: 'json',
              source: { nodeId: 'n', portId: 'p', runId: 'r' },
              createdAt: 0
            }
          }
        }
      }
    })
    const r = await iterateExecutor(ctx)
    expect(r.status).toBe('done')
    // 顺序执行：序号严格递增。
    expect(seen).toEqual([0, 1, 2])
    const data = JSON.parse(result.value as string)
    expect(data.items).toHaveLength(3)
    expect(data.items.every((it: { status: string }) => it.status === 'done')).toBe(true)
    expect(data.items[0].outputs['node-body']['out-x']).toEqual({ idx: 0 })
    // 来源追踪
    expect(data.items[0].source.itemId).toBe('s1')
    expect(data.items[2].source.index).toBe(2)
    // 配置/结果分离：props.config 只存配置，不含 items
    const configOnly = JSON.parse(props.config as string)
    expect(configOnly.items).toBeUndefined()
    expect(configOnly.limit).toBe(0)
  })

  it('limit 限制只处理前 N 条', async () => {
    const seen: number[] = []
    const { ctx } = makeCtx({
      text: JSON.stringify({ limit: 2 }),
      list: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
      runSubflow: async (req) => {
        seen.push(req.index)
        return {
          'node-body': {
            'out-x': {
              value: 1,
              type: 'json',
              source: { nodeId: 'n', portId: 'p', runId: 'r' },
              createdAt: 0
            }
          }
        }
      }
    })
    await iterateExecutor(ctx)
    expect(seen.sort()).toEqual([0, 1])
  })
})

describe('iterate 执行器 · 失败策略', () => {
  const noOutput = (): Promise<SubflowOutput> => Promise.resolve({})

  it('skip：失败项标 failed，其余继续', async () => {
    const { ctx, result } = makeCtx({
      text: JSON.stringify({ onFailure: 'skip' }),
      list: [{ id: 'a' }, { id: 'b' }],
      runSubflow: async (req) =>
        req.index === 1
          ? noOutput()
          : Promise.resolve({
              n: {
                out: {
                  value: 1,
                  type: 'json',
                  source: { nodeId: 'n', portId: 'p', runId: 'r' },
                  createdAt: 0
                }
              }
            })
    })
    const r = await iterateExecutor(ctx)
    expect(r.status).toBe('done')
    const items = JSON.parse(result.value as string).items
    expect(items[0].status).toBe('done')
    expect(items[1].status).toBe('failed')
  })

  it('fail：首个失败即中止，其余未开始项标 skipped', async () => {
    const { ctx, result } = makeCtx({
      text: JSON.stringify({ onFailure: 'fail', concurrency: 1 }),
      list: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
      runSubflow: async (req) =>
        req.index === 0
          ? noOutput()
          : Promise.resolve({
              n: {
                out: {
                  value: 1,
                  type: 'json',
                  source: { nodeId: 'n', portId: 'p', runId: 'r' },
                  createdAt: 0
                }
              }
            })
    })
    const r = await iterateExecutor(ctx)
    expect(r.status).toBe('failed')
    const items = JSON.parse(result.value as string).items
    expect(items[0].status).toBe('failed')
    // 首项失败后中止：后续未开始项 -> skipped
    expect(items[1].status).toBe('skipped')
    expect(items[2].status).toBe('skipped')
  })

  it('retry：子流程提交远端请求后，无输出也不会重跑该项', async () => {
    let calls = 0
    const { ctx, result } = makeCtx({
      text: JSON.stringify({ onFailure: 'retry', maxRetries: 2 }),
      list: [{ id: 'a' }],
      runSubflow: async (request) => {
        calls += 1
        request.onRemoteSubmission?.()
        return noOutput()
      }
    })
    await iterateExecutor(ctx)
    expect(calls).toBe(1)
    expect(JSON.parse(result.value as string).items[0].status).toBe('failed')
  })

  it('retry：失败重试后成功', async () => {
    let calls = 0
    const { ctx, result } = makeCtx({
      text: JSON.stringify({ onFailure: 'retry', maxRetries: 2 }),
      list: [{ id: 'a' }],
      runSubflow: async () => {
        calls += 1
        if (calls < 2) return noOutput()
        return {
          n: {
            out: {
              value: 1,
              type: 'json',
              source: { nodeId: 'n', portId: 'p', runId: 'r' },
              createdAt: 0
            }
          }
        }
      }
    })
    const r = await iterateExecutor(ctx)
    expect(r.status).toBe('done')
    expect(calls).toBe(2)
    expect(JSON.parse(result.value as string).items[0].status).toBe('done')
  })
})

describe('iterate 执行器 · 取消 / 跳过条件', () => {
  it('无列表输入 → 跳过', async () => {
    const { ctx } = makeCtx({ text: '{}' })
    const r = await iterateExecutor(ctx)
    expect(r.status).toBe('skipped')
    expect(r.reason).toContain('列表')
  })

  it('没有从当前项端口连接循环体 → 跳过', async () => {
    const { ctx } = makeCtx({ text: '{}', list: [{ id: 'a' }], outgoing: [] })
    const r = await iterateExecutor(ctx)
    expect(r.status).toBe('skipped')
    expect(r.reason).toContain('循环体')
  })

  it('已取消信号 → 跳过', async () => {
    const { ctx } = makeCtx({
      text: '{}',
      list: [{ id: 'a' }],
      signal: { cancelled: true },
      runSubflow: async () => ({
        n: {
          out: {
            value: 1,
            type: 'json',
            source: { nodeId: 'n', portId: 'p', runId: 'r' },
            createdAt: 0
          }
        }
      })
    })
    const r = await iterateExecutor(ctx)
    expect(r.status).toBe('skipped')
  })

  it('仅把 out-item 目标当作循环体，out-items 可安全连接汇总节点', async () => {
    const seen: Array<{ nodeIds: string[]; targets: unknown }> = []
    const { ctx } = makeCtx({
      text: '{}',
      list: [{ id: 'a' }],
      outgoing: [
        { nodeId: 'prompt-node', fromPortId: 'out-item', toPortId: 'in-context' },
        { nodeId: 'summary-node', fromPortId: 'out-items', toPortId: 'in-list' }
      ],
      runSubflow: async (req) => {
        seen.push({ nodeIds: req.nodeIds, targets: req.itemTargets })
        return {
          'prompt-node': {
            out: {
              value: { ok: true },
              type: 'json',
              source: { nodeId: 'n', portId: 'p', runId: 'r' },
              createdAt: 0
            }
          }
        }
      }
    })
    await iterateExecutor(ctx)
    expect(seen).toEqual([
      {
        nodeIds: ['prompt-node'],
        targets: [{ nodeId: 'prompt-node', portId: 'in-context' }]
      }
    ])
  })
})

describe('iterate 执行器 · 严格串行（无并发重叠）', () => {
  it('item 严格按顺序执行', async () => {
    const timeline: Array<{ index: number; phase: 'start' | 'end' }> = []
    const { ctx } = makeCtx({
      text: JSON.stringify({}),
      list: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
      runSubflow: async (req) => {
        timeline.push({ index: req.index, phase: 'start' })
        await new Promise((r) => setTimeout(r, 5))
        timeline.push({ index: req.index, phase: 'end' })
        return {
          'node-body': {
            'out-x': {
              value: 1,
              type: 'json',
              source: { nodeId: 'n', portId: 'p', runId: 'r' },
              createdAt: 0
            }
          }
        }
      }
    })
    await iterateExecutor(ctx)
    // 串行：每项的 end 紧随该项 start 之后，下一项 start 不与上一项重叠
    expect(timeline.map((t) => `${t.index}:${t.phase}`).join(',')).toBe(
      '0:start,0:end,1:start,1:end,2:start,2:end'
    )
  })
})

describe('iterate 执行器 · 子流程抛错的容错', () => {
  it('runSubflow 抛错时该项标 failed 并带上错误信息（onFailure=skip，其余继续）', async () => {
    const { ctx, result } = makeCtx({
      text: JSON.stringify({ onFailure: 'skip' }),
      list: [{ id: 'a' }, { id: 'b' }],
      runSubflow: async (req) => {
        if (req.index === 0) throw new Error('子流程内部崩溃')
        return {
          'node-body': {
            'out-x': {
              value: 1,
              type: 'json',
              source: { nodeId: 'n', portId: 'p', runId: 'r' },
              createdAt: 0
            }
          }
        }
      }
    })
    const r = await iterateExecutor(ctx)
    expect(r.status).toBe('done')
    const items = JSON.parse(result.value as string).items
    expect(items[0].status).toBe('failed')
    expect(items[0].error).toContain('子流程内部崩溃')
    expect(items[1].status).toBe('done')
  })

  it('runSubflow 抛错且 onFailure=fail 时立即中止，剩余项标 skipped', async () => {
    const { ctx, result } = makeCtx({
      text: JSON.stringify({ onFailure: 'fail' }),
      list: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
      runSubflow: async (req) => {
        if (req.index === 0) throw new Error('崩溃')
        return {
          'node-body': {
            'out-x': {
              value: 1,
              type: 'json',
              source: { nodeId: 'n', portId: 'p', runId: 'r' },
              createdAt: 0
            }
          }
        }
      }
    })
    const r = await iterateExecutor(ctx)
    expect(r.status).toBe('failed')
    const items = JSON.parse(result.value as string).items
    expect(items[0].status).toBe('failed')
    expect(items[1].status).toBe('skipped')
    expect(items[2].status).toBe('skipped')
  })

  it('runSubflow 抛错且 onFailure=retry 时重试后成功', async () => {
    let calls = 0
    const { ctx, result } = makeCtx({
      text: JSON.stringify({ onFailure: 'retry', maxRetries: 2 }),
      list: [{ id: 'a' }],
      runSubflow: async () => {
        calls += 1
        if (calls < 2) throw new Error('暂时失败')
        return {
          'node-body': {
            'out-x': {
              value: 1,
              type: 'json',
              source: { nodeId: 'n', portId: 'p', runId: 'r' },
              createdAt: 0
            }
          }
        }
      }
    })
    const r = await iterateExecutor(ctx)
    expect(r.status).toBe('done')
    expect(calls).toBe(2)
    expect(JSON.parse(result.value as string).items[0].status).toBe('done')
  })
})

describe('iterate 执行器 · P3.2 恢复与检查点', () => {
  const outputFor = (index: number): SubflowOutput => ({
    body: {
      out: {
        value: { index },
        type: 'json',
        source: { nodeId: 'body', portId: 'out', runId: 'run' },
        createdAt: 0
      }
    }
  })

  it('运行期间持续写入可观察进度，而不是完成后才出现结果', async () => {
    const { ctx, resultUpdates } = makeCtx({
      list: [{ id: 'a' }, { id: 'b' }],
      runSubflow: async (req) => outputFor(req.index)
    })
    await iterateExecutor(ctx)
    expect(resultUpdates.map((value) => JSON.parse(value).progress.completed)).toEqual([0, 1, 2, 2])
  })

  it('续跑只复用稳定 ID 和内容指纹都匹配的成功项', async () => {
    const first = makeCtx({
      list: [
        { id: 'a', prompt: 'A' },
        { id: 'b', prompt: 'B' }
      ],
      runSubflow: async (req) => (req.index === 0 ? outputFor(req.index) : ({} as SubflowOutput))
    })
    await iterateExecutor(first.ctx)

    const seen: number[] = []
    const resumed = makeCtx({
      text: JSON.stringify({ runMode: 'resume' }),
      list: [
        { id: 'a', prompt: 'A' },
        { id: 'b', prompt: 'B' }
      ],
      previousResult: first.result.value ?? undefined,
      runSubflow: async (req) => {
        seen.push(req.index)
        return outputFor(req.index)
      }
    })
    await iterateExecutor(resumed.ctx)
    const items = JSON.parse(resumed.result.value as string).items
    expect(seen).toEqual([1])
    expect(items[0].status).toBe('reused')
    expect(items[1].status).toBe('done')
  })

  it('同一 ID 的内容已改变时必须重新运行，不能误复用旧产物', async () => {
    const first = makeCtx({
      list: [{ id: 'a', prompt: '旧描述' }],
      runSubflow: async (req) => outputFor(req.index)
    })
    await iterateExecutor(first.ctx)

    const seen: number[] = []
    const resumed = makeCtx({
      text: JSON.stringify({ runMode: 'resume' }),
      list: [{ id: 'a', prompt: '新描述' }],
      previousResult: first.result.value ?? undefined,
      runSubflow: async (req) => {
        seen.push(req.index)
        return outputFor(req.index)
      }
    })
    await iterateExecutor(resumed.ctx)
    expect(seen).toEqual([0])
    expect(JSON.parse(resumed.result.value as string).items[0].status).toBe('done')
  })

  it('已复用的成功项可在下一次续跑继续复用', async () => {
    const first = makeCtx({
      list: [{ id: 'a', prompt: 'A' }],
      runSubflow: async (req) => outputFor(req.index)
    })
    await iterateExecutor(first.ctx)
    const second = makeCtx({
      text: JSON.stringify({ runMode: 'resume' }),
      list: [{ id: 'a', prompt: 'A' }],
      previousResult: first.result.value ?? undefined,
      runSubflow: async (req) => outputFor(req.index)
    })
    await iterateExecutor(second.ctx)

    const thirdCalls: number[] = []
    const third = makeCtx({
      text: JSON.stringify({ runMode: 'resume' }),
      list: [{ id: 'a', prompt: 'A' }],
      previousResult: second.result.value ?? undefined,
      runSubflow: async (req) => {
        thirdCalls.push(req.index)
        return outputFor(req.index)
      }
    })
    await iterateExecutor(third.ctx)
    expect(thirdCalls).toEqual([])
    expect(JSON.parse(third.result.value as string).items[0].status).toBe('reused')
  })

  it('只重跑失败项，不触碰上轮成功或新加入的项', async () => {
    const first = makeCtx({
      list: [{ id: 'a' }, { id: 'b' }],
      runSubflow: async (req) => (req.index === 0 ? outputFor(req.index) : ({} as SubflowOutput))
    })
    await iterateExecutor(first.ctx)

    const seen: number[] = []
    const retry = makeCtx({
      text: JSON.stringify({ runMode: 'failed' }),
      list: [{ id: 'a' }, { id: 'b' }, { id: 'new' }],
      previousResult: first.result.value ?? undefined,
      runSubflow: async (req) => {
        seen.push(req.index)
        return outputFor(req.index)
      }
    })
    await iterateExecutor(retry.ctx)
    const items = JSON.parse(retry.result.value as string).items
    expect(seen).toEqual([1])
    expect(items[0].outputs).toEqual(JSON.parse(first.result.value!).items[0].outputs)
    expect(items.map((item: { status: string }) => item.status)).toEqual([
      'reused',
      'done',
      'skipped'
    ])
  })

  it('每项之间等待恢复信号，暂停不会打断正在执行的项', async () => {
    const waitForResume = vi.fn(async () => undefined)
    const { ctx } = makeCtx({
      list: [{ id: 'a' }, { id: 'b' }],
      waitForResume,
      runSubflow: async (req) => outputFor(req.index)
    })
    await iterateExecutor(ctx)
    expect(waitForResume).toHaveBeenCalledTimes(2)
  })

  it('损坏的历史结果或重复稳定身份都不会被恢复逻辑错误复用', async () => {
    const seen: number[] = []
    const { ctx } = makeCtx({
      text: JSON.stringify({ runMode: 'resume' }),
      list: [
        { id: 'same', prompt: 'A' },
        { id: 'same', prompt: 'A' }
      ],
      previousResult: JSON.stringify({ items: [{ status: 'done' }, null] }),
      runSubflow: async (req) => {
        seen.push(req.index)
        return outputFor(req.index)
      }
    })
    await iterateExecutor(ctx)
    expect(seen).toEqual([0, 1])
  })
})

describe('iterate 执行器 · P3.3 批量规模回归', () => {
  it.each([20, 100])('%i 项仍严格串行，并保留完整检查点', async (count) => {
    const active = { current: 0, max: 0 }
    const seen: number[] = []
    const { ctx, result } = makeCtx({
      list: Array.from({ length: count }, (_, index) => ({
        id: `shot-${index + 1}`,
        scene: `场景 ${index + 1}`
      })),
      runSubflow: async (request) => {
        active.current += 1
        active.max = Math.max(active.max, active.current)
        seen.push(request.index)
        await Promise.resolve()
        active.current -= 1
        return {
          body: {
            out: {
              value: { index: request.index },
              type: 'json',
              source: { nodeId: 'body', portId: 'out', runId: 'run' },
              createdAt: 0
            }
          }
        }
      }
    })
    await iterateExecutor(ctx)
    const data = JSON.parse(result.value as string)
    expect(active.max).toBe(1)
    expect(seen).toEqual(Array.from({ length: count }, (_, index) => index))
    expect(data.progress).toMatchObject({ total: count, completed: count, done: count, failed: 0 })
  })
})

describe('iterate 执行器 · 循环体指纹与重试上限（R-08 / R-21）', () => {
  const outputFor = (index: number): SubflowOutput => ({
    body: {
      out: {
        value: { index },
        type: 'json',
        source: { nodeId: 'body', portId: 'out', runId: 'run' },
        createdAt: 0
      }
    }
  })

  it('maxRetries 钳制在 0..10，配置手误不得放大为海量付费重试', () => {
    expect(parseIterate(JSON.stringify({ maxRetries: 99 })).maxRetries).toBe(10)
    expect(parseIterate(JSON.stringify({ maxRetries: 3 })).maxRetries).toBe(3)
    expect(parseIterate(JSON.stringify({ maxRetries: -2 })).maxRetries).toBe(0)
  })

  it('结果头部写入本轮 bodyFingerprint，供下一次 resume 比对', async () => {
    const { ctx, result } = makeCtx({
      list: [{ id: 'a' }],
      bodyFingerprint: 'f00dbeef',
      runSubflow: async (req) => outputFor(req.index)
    })
    await iterateExecutor(ctx)
    expect(JSON.parse(result.value as string).bodyFingerprint).toBe('f00dbeef')
  })

  it('resume 时循环体指纹与上轮不一致 → failed，不执行任何循环体', async () => {
    const first = makeCtx({
      list: [{ id: 'a' }],
      bodyFingerprint: 'f00dbeef',
      runSubflow: async (req) => outputFor(req.index)
    })
    await iterateExecutor(first.ctx)
    const seen: number[] = []
    const { ctx } = makeCtx({
      text: JSON.stringify({ runMode: 'resume' }),
      list: [{ id: 'a' }],
      previousResult: first.result.value ?? undefined,
      bodyFingerprint: 'deadbeef',
      runSubflow: async (req) => {
        seen.push(req.index)
        return outputFor(req.index)
      }
    })
    const r = await iterateExecutor(ctx)
    expect(r).toEqual({ status: 'failed', reason: '循环体已修改，不能续跑，请完整重跑' })
    expect(seen).toEqual([])
  })

  it('旧记录没有 bodyFingerprint 时行为不变（可续跑）', async () => {
    const first = makeCtx({
      list: [{ id: 'a' }],
      runSubflow: async (req) => outputFor(req.index)
    })
    await iterateExecutor(first.ctx)
    const seen: number[] = []
    const resumed = makeCtx({
      text: JSON.stringify({ runMode: 'resume' }),
      list: [{ id: 'a' }],
      previousResult: first.result.value ?? undefined,
      bodyFingerprint: 'deadbeef',
      runSubflow: async (req) => {
        seen.push(req.index)
        return outputFor(req.index)
      }
    })
    await iterateExecutor(resumed.ctx)
    expect(seen).toEqual([])
    expect(JSON.parse(resumed.result.value as string).items[0].status).toBe('reused')
  })
})

describe('iterate 执行器 · P3.4 逐项运行追溯', () => {
  it('为每一个列表项传入独立运行 ID，并把实际 ID 保留在结果中', async () => {
    const itemRunIds: string[] = []
    const { ctx, result } = makeCtx({
      runId: 'workflow-run',
      list: [{ id: 'shot-a' }, { id: 'shot-b' }],
      runSubflow: async (request) => {
        itemRunIds.push((request as { itemRunId?: string }).itemRunId ?? '')
        return {
          body: {
            out: {
              value: { index: request.index },
              type: 'json',
              source: { nodeId: 'body', portId: 'out', runId: 'placeholder' },
              createdAt: 0
            }
          }
        }
      }
    })
    await iterateExecutor(ctx)
    expect(itemRunIds).toHaveLength(2)
    expect(itemRunIds[0]).toContain('workflow-run:item:0:')
    expect(itemRunIds[1]).toContain('workflow-run:item:1:')
    expect(new Set(itemRunIds).size).toBe(2)
    expect(
      JSON.parse(result.value as string).items.map((item: { runId?: string }) => item.runId)
    ).toEqual(itemRunIds)
  })
})

describe('T13 分镜局部续跑', () => {
  it('20 镜修改 3 项与失败 2 项，重排后只执行这 5 项且保留稳定 ID', async () => {
    const shots = Array.from({ length: 20 }, (_, i) => ({ id: `shot-${i}`, scene: `scene-${i}` }))
    const first = makeCtx({
      text: JSON.stringify({ runMode: 'all' }),
      list: shots,
      runSubflow: async ({ item }) => {
        if (item.id === 'shot-18' || item.id === 'shot-19') throw new Error('temporary')
        return { body: { 'out-text': { value: { kind: 'text', text: item.scene } } } } as SubflowOutput
      }
    })
    await iterateExecutor(first.ctx)
    const reordered = [...shots]
      .reverse()
      .map((item) =>
        ['shot-0', 'shot-1', 'shot-2'].includes(item.id) ? { ...item, scene: 'changed' } : item
      )
    const run = vi.fn(
      async ({ item }: { item: Record<string, unknown> }) =>
        ({ body: { 'out-text': { value: { kind: 'text', text: item.scene } } } }) as SubflowOutput
    )
    const next = makeCtx({
      text: JSON.stringify({ runMode: 'changed' }),
      list: reordered,
      previousResult: first.result.value!,
      runSubflow: run
    })
    await iterateExecutor(next.ctx)
    expect(run).toHaveBeenCalledTimes(5)
    const result = parseIterateResult(next.result.value!)!
    expect(result.items.map((item) => item.source.itemId)).toEqual(reordered.map((item) => item.id))
    expect(result.items.filter((item) => item.status === 'reused')).toHaveLength(15)
  })
})

describe('parseIterate · W2 并发数解析', () => {
  it('concurrency 钳制 1–4，缺省 2（D2 默认并发）', () => {
    expect(parseIterate(JSON.stringify({ concurrency: 99 })).concurrency).toBe(4)
    expect(parseIterate(JSON.stringify({ concurrency: 0 })).concurrency).toBe(1)
    expect(parseIterate(JSON.stringify({ concurrency: 2.7 })).concurrency).toBe(3)
    expect(parseIterate(JSON.stringify({})).concurrency).toBe(2)
    expect(parseIterate('').concurrency).toBe(2)
  })
})

describe('iterate 执行器 · W2 并发', () => {
  function makeParallelCtx(over: Parameters<typeof makeCtx>[0] & { parallelItems?: boolean }) {
    const { ctx, ...rest } = makeCtx(over)
    if (over.parallelItems !== undefined) {
      ;(ctx as NodeExecutionContext & { parallelItems?: boolean }).parallelItems =
        over.parallelItems
    }
    return { ctx, ...rest }
  }

  it('宿主未声明 parallelItems → 并发配置自动降级为顺序执行', async () => {
    let inflight = 0
    let maxInflight = 0
    const run = vi.fn(async ({ item }: { item: Record<string, unknown> }) => {
      inflight += 1
      maxInflight = Math.max(maxInflight, inflight)
      await new Promise((r) => setTimeout(r, 30))
      inflight -= 1
      return {
        body: {
          'out-text': {
            value: String(item.id),
            type: 'text',
            source: { nodeId: 'b', portId: 'p', runId: 'r' },
            createdAt: 0
          }
        }
      } as SubflowOutput
    })
    const { result } = await runParallelCase({ concurrency: 3, parallelItems: false, run })
    expect(maxInflight).toBe(1)
    expect(doneIds(result.value)).toEqual(['a', 'b', 'c'])
  }, 20000)

  it('parallelItems=true 且 concurrency=3 → 真并发，out-items 仍按原始下标有序', async () => {
    let inflight = 0
    let maxInflight = 0
    // 故意让第一项最慢：完成顺序与下标顺序相反，聚合顺序必须不受影响
    const delayFor = (id: string) => (id === 'a' ? 240 : 40)
    const run = vi.fn(async ({ item }: { item: Record<string, unknown> }) => {
      inflight += 1
      maxInflight = Math.max(maxInflight, inflight)
      await new Promise((r) => setTimeout(r, delayFor(String(item.id))))
      inflight -= 1
      return {
        body: {
          'out-text': {
            value: String(item.id),
            type: 'text',
            source: { nodeId: 'b', portId: 'p', runId: 'r' },
            createdAt: 0
          }
        }
      } as SubflowOutput
    })
    const { result } = await runParallelCase({ concurrency: 3, parallelItems: true, run })
    expect(maxInflight).toBeGreaterThanOrEqual(2)
    expect(doneIds(result.value)).toEqual(['a', 'b', 'c'])
  }, 20000)

  it('并行 + fail 策略：失败后停止认领新项，在途项正常完成', async () => {
    const run = vi.fn(async ({ item }: { item: Record<string, unknown> }) => {
      if (item.id === 'a') {
        await new Promise((r) => setTimeout(r, 30))
        return {} as SubflowOutput // 空输出 → 该项失败
      }
      await new Promise((r) => setTimeout(r, 40))
      return {
        body: {
          'out-text': {
            value: String(item.id),
            type: 'text',
            source: { nodeId: 'b', portId: 'p', runId: 'r' },
            createdAt: 0
          }
        }
      } as SubflowOutput
    })
    const { result } = await runParallelCase({
      concurrency: 3,
      parallelItems: true,
      run,
      onFailure: 'fail'
    })
    const parsed = JSON.parse(result.value as string)
    expect(parsed.items[0].status).toBe('failed')
    // b / c 与 a 同时在途，结果不受 fail 策略影响；关键是不出现未定义项
    expect(parsed.items.every((entry: { status: string }) => entry.status)).toBe(true)
  }, 20000)

  it('并行 + 中途取消 → 在途项作废为 skipped，不再有新的 done', async () => {
    const signal = { cancelled: false, paused: false }
    const run = vi.fn(async ({ item }: { item: Record<string, unknown> }) => {
      if (item.id === 'a') {
        await new Promise((r) => setTimeout(r, 20))
        return {
          body: {
            'out-text': {
              value: 'a',
              type: 'text',
              source: { nodeId: 'b', portId: 'p', runId: 'r' },
              createdAt: 0
            }
          }
        } as SubflowOutput
      }
      signal.cancelled = true
      throw new Error('aborted by test')
    })
    const { result } = await runParallelCase({ concurrency: 3, parallelItems: true, run, signal })
    const parsed = JSON.parse(result.value as string)
    expect(parsed.items[0].status).toBe('done')
    const rest = parsed.items.slice(1).map((entry: { status: string }) => entry.status)
    expect(rest.every((s: string) => s === 'skipped' || s === 'pending')).toBe(true)
    const continueItem = vi.fn(async ({ item }: { item: Record<string, unknown> }) => ({
      body: {
        'out-text': {
          value: item.id,
          type: 'text',
          source: { nodeId: 'b', portId: 'p', runId: 'resume' },
          createdAt: 0
        }
      }
    }) as SubflowOutput)
    const resumed = makeCtx({
      text: JSON.stringify({ runMode: 'resume' }),
      list: parsed.items.map((entry: { item: Record<string, unknown> }) => entry.item),
      previousResult: result.value ?? '',
      runSubflow: continueItem
    })
    await iterateExecutor(resumed.ctx)
    expect(continueItem.mock.calls.map(([request]) => request.item.id)).toEqual(['b', 'c'])
    expect(JSON.parse(resumed.result.value as string).items.map(
      (entry: { status: string }) => entry.status
    )).toEqual(['reused', 'done', 'done'])
  }, 20000)

  // —— 上面四个用例共享的驱动 ——
  async function runParallelCase(over: {
    concurrency: number
    parallelItems: boolean
    run: (req: { item: Record<string, unknown>; index: number }) => Promise<SubflowOutput>
    onFailure?: 'skip' | 'fail' | 'retry'
    signal?: { cancelled: boolean; paused?: boolean }
  }): Promise<{ result: { value: string | null } }> {
    const { ctx, result } = makeParallelCtx({
      text: JSON.stringify({
        concurrency: over.concurrency,
        ...(over.onFailure ? { onFailure: over.onFailure } : {})
      }),
      list: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
      runSubflow: over.run,
      signal: over.signal,
      parallelItems: over.parallelItems
    })
    // 执行器返回即代表最后一次 publishProgress 已落盘，result.value 就是终态。
    await iterateExecutor(ctx)
    return { result }
  }

  function doneIds(json: string | null): string[] {
    const parsed = JSON.parse(json as string)
    return parsed.items
      .filter((entry: { status: string }) => entry.status === 'done')
      .map((entry: { outputs: Record<string, Record<string, unknown>> }) => {
        const ports = Object.values(entry.outputs ?? {})[0] as Record<string, unknown> | undefined
        return ports?.['out-text']
      })
  }
})

describe('ENG-02/06/07/10: recovery and incremental checkpoints', () => {
  const packet = (value: string): SubflowOutput => ({
    old: { 'out-json': {
      value: { kind: 'json', data: value }, type: 'json',
      source: { nodeId: 'old', portId: 'out-json', runId: 'original' }, createdAt: 42
    } }
  })

  it.each([1, 2, 4])('version changes never reuse earlier output after failure or cancellation, limit=%i',
    async (concurrency) => {
      const list = Array.from({ length: 8 }, (_, i) => ({ id: String(i) }))
      const original = makeCtx({ list, runId: 'base', bodyFingerprint: 'iter2:V1',
        runSubflow: async ({ item }) => packet('V1:' + item.id) })
      await iterateExecutor(original.ctx)
      for (const trigger of [0, 1, 4, 7]) {
        for (const cancellation of [true, false]) {
          const signal = { cancelled: false }
          const next = makeCtx({
            text: JSON.stringify({ concurrency, onFailure: 'fail' }),
            list, signal, runId: 'interrupted', bodyFingerprint: 'iter2:V2',
            previousResult: original.result.value!,
            runSubflow: async ({ index, item }) => {
              if (index === trigger) {
                signal.cancelled = cancellation
                throw new Error('interrupted')
              }
              return packet('V2:' + item.id)
            }
          })
          next.ctx.parallelItems = true
          const stopped = await iterateExecutor(next.ctx)
          expect(stopped.status).toBe(cancellation ? 'skipped' : 'failed')
          const fresh = makeCtx({
            text: JSON.stringify({ concurrency, runMode: 'resume' }),
            list, runId: 'resumed', bodyFingerprint: 'iter2:V2',
            previousResult: next.result.value!,
            runSubflow: async ({ item }) => packet('V2:' + item.id)
          })
          fresh.ctx.parallelItems = true
          expect((await iterateExecutor(fresh.ctx)).status).toBe('done')
          const rows = parseIterateResult(fresh.result.value!)!.items
          expect(rows).toHaveLength(list.length)
          for (const [index, row] of rows.entries()) {
            expect(row.outputs?.old?.['out-json']).toEqual({ kind: 'json', data: 'V2:' + index })
            expect(row.bodyFingerprint).toBe('iter2:V2')
          }
        }
      }
    })

  it('retries only matched failed identities and reports unmatched ones without false success', async () => {
    const list = [{id:'safe'}, {id:'changed'}, {}, {id:'ok'}]
    const start = makeCtx({ list, runSubflow: async ({ index }) => index === 3 ? packet('ok') : {} })
    await iterateExecutor(start.ctx)
    const calls: number[] = []
    const retry = makeCtx({ list: [list[3], {}, list[0], {id:'changed', value:1}],
      previousResult: start.result.value!, text: '{"runMode":"failed"}',
      runSubflow: async ({ index }) => { calls.push(index); return packet('fixed') } })
    expect(await iterateExecutor(retry.ctx)).toMatchObject({ status: 'failed', reason: expect.stringContaining('2') })
    expect(calls).toEqual([2])
    expect(parseIterateResult(retry.result.value!)!.progress).toMatchObject({
      failed: 0, reused: 1, skipped: 2, done: 1, unmatchedFailures: 2
    })
  })

  it('does not replay unknown remote submissions or expose partial outputs as completed', async () => {
    const list = [{ id: 'a' }]
    const first = makeCtx({ list, text: '{"onFailure":"retry","maxRetries":5}' })
    const send = vi.fn(async (request) => {
      request.onRemoteSubmission()
      throw Object.assign(new Error('remote outcome unknown'), {
        remoteUnknown: true, partialOutputs: packet('prior-step')
      })
    })
    first.ctx.runSubflow = send
    await iterateExecutor(first.ctx)
    expect(send).toHaveBeenCalledTimes(1)
    const row = parseIterateResult(first.result.value!)!.items[0]
    expect(row.status).toBe('failed')
    expect(row.outputs).toBeUndefined()
    expect(row.remoteUnknown).toBe(true)
    for (const runMode of ['resume', 'changed', 'failed']) {
      const next = makeCtx({ list, text: JSON.stringify({runMode}), previousResult: first.result.value!,
        runSubflow: send })
      expect(await iterateExecutor(next.ctx)).toMatchObject({
        status: 'failed', reason: expect.stringContaining('远端')
      })
      expect(next.resultUpdates).toEqual([])
    }
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each(['resume', 'failed', 'changed'] as const)('does not buy another reply for a completed-invalid chat item after reopening %s', async runMode => {
    const list = [{ id:'a' }]
    let sends = 0
    const send = async (request: any) => {
      request.onRemoteSubmission(); sends++
      throw Object.assign(new Error('invalid validated output'), { completedInvalid:true })
    }
    const first = makeCtx({list, text:'{"onFailure":"retry","maxRetries":2}', runSubflow:send})
    await iterateExecutor(first.ctx)
    expect(sends).toBe(1)
    const checkpoint = JSON.parse(JSON.stringify(first.result.value!))
    for (const input of [list, [{id:'a', amended:true}], [{id:'a'},{id:'a'}]]) {
      const next = makeCtx({list:input, text:JSON.stringify({runMode}), previousResult:checkpoint, runSubflow:send})
      expect((await iterateExecutor(next.ctx)).status).toBe('failed')
      expect(sends).toBe(1)
    }
    expect(parseIterateResult(checkpoint)!.items[0]).toMatchObject({completedInvalid:true, status:'failed'})
  })

  it('carries partial packets only within a compatible retry and never publishes them as outputs', async () => {
    const list = [{ id: 'a' }]
    const partial = packet('paid-step')
    const failure = makeCtx({ list, bodyFingerprint: 'iter2:one',
      runSubflow: async () => {
        throw Object.assign(new Error('downstream interrupted'), { partialOutputs: partial })
      } })
    await iterateExecutor(failure.ctx)
    const resume = makeCtx({ list, bodyFingerprint: 'iter2:one', previousResult: failure.result.value!,
      text: '{"runMode":"failed"}' })
    const seen: unknown[] = []
    resume.ctx.runSubflow = async (request) => {
      seen.push(request.resumeOutputs)
      return packet('complete')
    }
    await iterateExecutor(resume.ctx)
    expect(seen).toEqual([partial])
    const done = parseIterateResult(resume.result.value!)!.items[0]
    expect(done.status).toBe('done')
    expect(done.partialOutputs).toBeUndefined()
  })

  it('16+ rows: an interrupted checkpoint survives JSON round-trip, stale/corrupt cells cannot cross runs',
    async () => {
      const list = Array.from({ length: 80 }, (_, i) => ({id: String(i)}))
      const batch = makeCtx({ list, bodyFingerprint: 'iter2:fixed', runId: 'round1',
        runSubflow: async ({ item }) => packet('a' + item.id) })
      let interrupted: unknown
      batch.ctx.updateMeta = ({ iterationCheckpoint }) => {
        if (iterationCheckpoint && iterationCheckpoint.progress.completed === 39)
          interrupted = JSON.parse(JSON.stringify(iterationCheckpoint))
      }
      await iterateExecutor(batch.ctx)
      const baseline = batch.resultUpdates[0]
      expect(batch.resultUpdates).toHaveLength(2)
      expect(parseIterateResult(baseline)!.items.every((entry) => entry.status === 'pending')).toBe(true)
      const saved = interrupted as {id: string; pages:Record<string, Record<string,string>>}
      expect(parseIterateResult(baseline, saved)!.progress?.done).toBe(39)
      expect(parseIterateResult(baseline, {...saved,id:'other'})!.progress?.done).toBe(0)
      saved.pages['0']['0'] = 'damaged'
      expect(parseIterateResult(baseline, saved)!.progress?.done).toBe(38)
      const resumed = makeCtx({ list, bodyFingerprint: 'iter2:fixed', runId: 'round2',
        text: '{"runMode":"resume"}', previousResult:baseline })
      resumed.ctx.shape.meta!.iterationCheckpoint = saved
      const requests: number[] = []
      resumed.ctx.runSubflow = async ({index}) => { requests.push(index); return packet('a' + index) }
      await iterateExecutor(resumed.ctx)
      expect(requests).toEqual([0, ...Array.from({length:41},(_,i) => i + 39)])
      expect(parseIterateResult(resumed.result.value!)!.progress).toMatchObject({done:42,reused:38})
    })

  it.each([100, 200, 400, 800])('bounded serialization and durable paid checkpoints, n=%i', async (n) => {
    const list = Array.from({length:n}, (_, i) => ({id:String(i)}))
    const batch = makeCtx({list,runId:'run1',bodyFingerprint:'iter2:0123456789'})
    batch.ctx.parallelItems = true
    batch.ctx.node.id = 'i'
    batch.ctx.runSubflow = async ({ item, onRemoteSubmission }) => {
      onRemoteSubmission?.()
      await Promise.resolve()
      return packet('V1:' + item.id)
    }
    let cells = 0
    let bytes = 0
    let cleared = false
    batch.ctx.updateMeta = ({ iterationCheckpoint }) => {
      if (!iterationCheckpoint) { cleared = true; return }
      const index = iterationCheckpoint.progress.completed - 1
      const cell = iterationCheckpoint.pages[Math.floor(index / 32)][index]
      expect(cell).toBeTypeOf('string')
      bytes += Buffer.byteLength(cell)
      cells++
    }
    await iterateExecutor(batch.ctx)
    expect(cleared).toBe(true)
    expect(cells).toBe(n)
    expect(batch.resultUpdates).toHaveLength(2)
    for (const full of batch.resultUpdates) bytes += Buffer.byteLength(full)
    const finalBytes = Buffer.byteLength(batch.result.value!)
    expect(bytes / finalBytes).toBeLessThan(3)
    expect(parseIterateResult(batch.result.value!)!.items).toHaveLength(n)
  })
})

it('ENG-04/GW01 separates long nested run IDs and marks only unique stable IDs', async () => {
  const seen: Array<{ unique: boolean; runId: string }> = []
  const common = 'node'.repeat(50)
  for (const loop of ['first', 'second']) {
    const batch = makeCtx({
      list: [{ id: 'A' }, { id: 'duplicate' }, { id: 'duplicate' }, { id: 1 }, {}],
      runId: 'workflow'.repeat(10)
    })
    batch.ctx.node.id = common + loop
    batch.ctx.runSubflow = async ({ itemRunId, itemIdUnique }) => {
      seen.push({ unique: !!itemIdUnique, runId: itemRunId! })
      return {}
    }
    await iterateExecutor(batch.ctx)
  }
  expect(seen.slice(0, 5).map((row) => row.unique)).toEqual([true, false, false, false, false])
  expect(seen.every((row) => row.runId.length <= 128)).toBe(true)
  expect(new Set(seen.map((row) => row.runId)).size).toBe(10)
})


it('storyboard rows can drive text-only loops: reusing their text never requires frame files or calls the body again', async () => {
  const options = { list: [{ id: 'S1', kind: 'storyboard.first-frame@1', prompt: 'test' }], text: JSON.stringify({runMode:'changed'}) }
  const first = makeCtx(options)
  await iterateExecutor(first.ctx)
  const second = makeCtx({...options, previousResult: first.result.value!})
  second.ctx.frameGeneratorIds = []
  second.ctx.missingFrameImages = vi.fn().mockRejectedValue(new Error('unreachable'))
  second.ctx.runSubflow = vi.fn()
  expect((await iterateExecutor(second.ctx)).status).toBe('done')
  expect(parseIterateResult(second.result.value!)?.items[0].status).toBe('reused')
  expect(second.ctx.runSubflow).not.toHaveBeenCalled()
  expect(second.ctx.missingFrameImages).not.toHaveBeenCalled()
})

it('a missing image in a partial paid checkpoint cannot be published or silently resubmitted', async () => {
  const options = { list: [{ id: 'S1', kind:'storyboard.first-frame@1' }], text: JSON.stringify({runMode:'changed'}) }
  const first = makeCtx(options)
  await iterateExecutor(first.ctx)
  const saved = parseIterateResult(first.result.value!)!
  saved.items[0].status = 'failed'
  delete saved.items[0].outputs
  saved.items[0].partialOutputs = { gen: { 'out-image': {
    type:'image', value: {kind:'image', mediaId:'deleted', mediaPath:'projects/p1/media/deleted.png', mime:'image/png'},
    source:{nodeId:'gen',portId:'out-image',runId:'old'}, createdAt:0
  } } }
  const resumed = makeCtx({...options, previousResult:JSON.stringify(saved)})
  resumed.ctx.frameGeneratorIds = ['gen']
  resumed.ctx.missingFrameImages = vi.fn(async (ids:string[]) => new Set(ids))
  resumed.ctx.runSubflow = vi.fn()
  expect((await iterateExecutor(resumed.ctx)).status).toBe('failed')
  const item = parseIterateResult(resumed.result.value!)!.items[0]
  expect(item.frameOutputMissing).toBe(true)
  expect(item.outputs).toBeUndefined()
  expect(item.partialOutputs).toBeUndefined()
  expect(resumed.ctx.runSubflow).not.toHaveBeenCalled()
})
