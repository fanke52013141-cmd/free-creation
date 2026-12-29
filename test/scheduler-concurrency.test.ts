// @vitest-environment jsdom
// Public renderer entry points; only the desktop transport and remote models are fixtures.
import { beforeAll, beforeEach, afterEach, it, expect, vi } from 'vitest'
import {
  runWorkflow,
  runWorkflowForNodes,
  runNodeManually,
  runNodeTest
} from '@renderer/engine/executor'
import {
  useResourceQueue,
  setResourceLimit,
  acquireNodeResource
} from '@renderer/engine/resource-queue'
import { getNodeType } from '@renderer/nodes/registry'
import type { CompositeRunReceiptQuery, CompositeRunReceiptRead } from '@shared/engine/composite-run-contract'
import {
  currentNodeFingerprint,
  successfulInputFingerprint
} from '@renderer/engine/resultFreshness'
import { useEngineStore } from '@renderer/engine/store'
import { fixedPorts } from './helpers/fixedCompositePorts'
import { registerAllNodeTypes } from './helpers/registerNodes'
import {
  approveAllConfirms,
  bindSaveCoordinator,
  buildFlowEditor,
  installWindowApi,
  resetEnginePhase,
  runStateOf,
  stubProviders,
  makeChatGatewayApi,
  fullModelCatalogApi,
  modelCatalogApi,
  mediaEnvelopeOk
} from './helpers/flowHarness'
const delay = (ms = 0) => new Promise((r) => setTimeout(r, ms))
async function until(pred: () => boolean) {
  for (let i = 0; i < 220; i++) {
    if (pred()) return
    await delay(5)
  }
  throw Error('timeout; pending=' + JSON.stringify(tasks()))
}
function defer() {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}
const tasks = () => useResourceQueue.getState().tasks
const cleanups: Array<() => void> = []
const api = (data: Record<string, unknown>) => cleanups.push(installWindowApi(data))
let confirms: any[] = []
beforeAll(() => {
  registerAllNodeTypes()
  bindSaveCoordinator()
})
beforeEach(() => {
  resetEnginePhase()
  setResourceLimit('local', 4)
  confirms = []
  cleanups.push(approveAllConfirms(confirms))
})
afterEach(() => {
  vi.restoreAllMocks()
  setResourceLimit('local', 4)
  setResourceLimit('provider', 2)
  while (cleanups.length) cleanups.pop()()
})
function ledger(overrides: any = {}) {
  const calls: any[] = []
  const composite = Object.fromEntries(
    ['runStart', 'runStep', 'runStepOutput', 'runWait', 'runFinish'].map((op) => [
      op,
      async (p: any) => {
        calls.push([op, p])
        return overrides[op] ? overrides[op](p) : { ok: true, data: true }
      }
    ])
  )
  return { calls, composite }
}
const manifest = {
  schemaVersion: 1,
  runtimeVersion: 2,
  capabilityId: 'audit',
  version: '1.0',
  name: '审计',
  inputs: [],
  outputs: [
    {
      id: 'echo',
      label: '输出',
      type: 'text',
      required: true,
      cardinality: 'one',
      source: { nodeId: 'n1', portId: 'out-text' }
    }
  ],
  graph: {
    nodes: [
      {
        id: 'n1',
        nodeType: 'text',
        contractVersion: 3,
        ports: fixedPorts('text', 3),
        title: '子任务',
        dx: 0,
        dy: 0,
        w: 340,
        h: 260,
        text: 'hello'
      }
    ],
    edges: []
  }
}
function composites(n: number) {
  return buildFlowEditor(
    Array.from({ length: n }, (_, i) => ({
      id: 'parent' + i,
      nodeType: 'composite',
      title: '父' + i,
      config: { manifest }
    }))
  )
}
it.each([1, 2, 4])(
  'S01: 同时启动与本地上限相同的 %i 个组合，叶子仍可推进并释放全部资源',
  async (n) => {
    setResourceLimit('local', n)
    const { editor } = composites(n)
    const { composite, calls } = ledger()
    api({ composite, checkFlowNodeAvailability: async () => ({ ok: true, data: true }) })
    const runs = Array.from({ length: n }, (_, i) =>
      runNodeManually(editor, 'p', [], ('parent' + i) as never)
    )
    try {
      await until(() => tasks().length === 0)
      expect((await Promise.all(runs)).map((r) => r.status)).toEqual(Array(n).fill('done'))
      expect(calls.filter(([op, p]) => op === 'runStep' && p.status === 'completed')).toHaveLength(
        n
      )
    } finally {
      setResourceLimit('local', 16)
      await Promise.all(runs)
    }
  }
)
it.each(['runStart', 'runStep', 'runStepOutput', 'runFinish'])(
  'S11: %s 拒绝回写不得伪造成功，不可重发终态',
  async (op) => {
    const { editor, node } = composites(1)
    const { composite, calls } = ledger({
      [op]: (p: any) =>
        op === 'runStep' && p.status === 'running'
          ? { ok: true, data: true }
          : op === 'runFinish'
            ? { ok: false, error: { code: 'WRITE_ERROR' } }
            : { ok: true, data: false }
    })
    api({ composite })
    const result = await runNodeManually(editor, 'p', [], 'parent0' as never)
    expect(result.status).toBe('failed')
    expect(runStateOf(node('parent0')).run).toBe('failed')
    expect(calls.filter(([name]) => name === 'runFinish')).toHaveLength(op === 'runStart' ? 0 : 1)
  }
)
it('S11: 终态响应丢失但台账状态和输出均一致时只读核对，不再重复写入', async () => {
  const { editor } = composites(1)
  let saved: { query: CompositeRunReceiptQuery; proof: CompositeRunReceiptRead } | undefined
  const { composite, calls } = ledger({
    runFinish: (p: {
      runId: string; attemptId: string; status: string; outputValues?: unknown; errorCode?: string
    }) => {
      saved = {
        query: { runId: p.runId, attemptId: p.attemptId },
        proof: {
          run: { id: p.runId, status: p.status, outputValues: p.outputValues ?? null, errorCode: p.errorCode ?? null },
          step: null, checkpoint: null, wait: null
        }
      }
      throw new Error('lost response')
    }
  })
  const runGet = vi.fn(async (query: CompositeRunReceiptQuery) => ({
    ok: true,
    data: saved?.query.runId === query.runId && saved.query.attemptId === query.attemptId
      ? saved.proof
      : null
  }))
  api({ composite: { ...composite, runGet } })
  expect((await runNodeManually(editor, 'p', [], 'parent0' as never)).status).toBe('done')
  expect(calls.filter(([name]) => name === 'runFinish')).toHaveLength(1)
  expect(runGet).toHaveBeenCalledOnce()
  expect(runGet).toHaveBeenCalledWith({
    runId: saved?.query.runId,
    attemptId: expect.any(String)
  })
})
it('S05: 整图预检期间选区启动被互斥，唯一停止入口保持到运行结束', async () => {
  const config = {
    schemaVersion: 1,
    role: 'specialist',
    interactionMode: 'autonomous',
    modelDefinitionId: 'model-stub-1',
    skills: [],
    tools: [],
    allowedNodeIds: [],
    maxSteps: 4,
    relations: []
  }
  const { editor } = buildFlowEditor([{ id: 'x', nodeType: 'agent', config }])
  const gates = [defer(), defer()],
    hold = defer()
  let count = 0,
    checks = 0,
    executions = 0
  api({
    models: {
      listDefinitions: async () => {
        const index = count++
        await gates[index].promise
        return {
          ok: true,
          data: [
            {
              id: 'model-stub-1',
              enabled: true,
              connectionId: 'conn',
              capabilities: [{ operation: 'text.generate' }],
              agentToolCallingValidation: { status: 'verified' }
            }
          ]
        }
      },
      listConnections: async () => ({
        ok: true,
        data: [{ id: 'conn', enabled: true, protocol: 'openai' }]
      })
    },
    checkFlowNodeAvailability: async () => {
      checks++
      await hold.promise
      return { ok: true, data: true }
    },
    runFlowAgent: async () => {
      executions++
      return {
        ok: true,
        data: { task: { taskId: 'task-1', state: 'completed' }, outputs: {}, refs: {} }
      }
    },
    stopFlowAgent: async () => ({ ok: true })
  })
  const one = runWorkflow(editor, 'p', []),
    two = runWorkflowForNodes(editor, 'p', [], ['x' as never])
  try {
    expect(count).toBe(1)
    expect(useEngineStore.getState().phase).toBe('starting')
    gates[0].resolve()
    await until(() => checks === 1)
    gates[1].resolve()
    const second = await two,
      s = useEngineStore.getState()
    expect([second, s.phase, typeof s.stop, tasks().length, checks, executions]).toEqual([
      undefined,
      'running',
      'function',
      1,
      1,
      0
    ])
  } finally {
    gates.forEach((g) => g.resolve())
    hold.resolve()
    await Promise.all([one, two])
  }
  expect(executions).toBe(1)
  expect(useEngineStore.getState()).toMatchObject({ phase: 'idle', stop: null })
})
it('S05: 选区预检中取消不发任何请求，过期工具栏停止闭包不影响下一次任务', async () => {
  const config = {
    schemaVersion: 1,
    role: 'specialist',
    interactionMode: 'autonomous',
    modelDefinitionId: 'model-stub-1',
    skills: [],
    tools: [],
    allowedNodeIds: [],
    maxSteps: 4,
    relations: []
  }
  const { editor } = buildFlowEditor([{ id: 'x', nodeType: 'agent', config }])
  const gate = defer(),
    checks = vi.fn()
  api({
    models: {
      listDefinitions: async () => {
        await gate.promise
        return { ok: false }
      },
      listConnections: async () => ({ ok: false })
    },
    checkFlowNodeAvailability: checks
  })
  const aborter = new AbortController()
  const first = runWorkflowForNodes(editor, 'p', [], ['x' as never], {
    abortSignal: aborter.signal
  })
  const expired = useEngineStore.getState().stop!
  expect(typeof expired).toBe('function')
  aborter.abort()
  gate.resolve()
  expect(await first).toBe('cancelled')
  expect(checks).not.toHaveBeenCalled()
  expect(useEngineStore.getState()).toMatchObject({ phase: 'idle', stop: null })
  api({ checkFlowNodeAvailability: async () => ({ ok: true }) })
  const next = runWorkflow(
    buildFlowEditor([{ id: 'test', nodeType: 'text', text: 'test' }]).editor,
    'p',
    []
  )
  expired()
  expect(await next).toBe('completed')
})
it('C01/S02: 取消只移除自己排队的任务，不等待其他任务释放或取消它们', async () => {
  setResourceLimit('local', 1)
  const release = await acquireNodeResource({
    projectId: 'p',
    nodeId: 'held',
    label: 'hold',
    resource: 'local',
    cancel: () => undefined
  })
  const { editor } = buildFlowEditor([
    { id: 'x', nodeType: 'text', text: 'x' },
    { id: 'y', nodeType: 'text', text: 'y' }
  ])
  const aborter = new AbortController()
  const first = runNodeManually(editor, 'p', [], 'x' as never, undefined, undefined, undefined, {
    abortSignal: aborter.signal
  })
  const second = runNodeManually(editor, 'p', [], 'y' as never)
  try {
    expect(tasks().map((t) => t.key)).toEqual(['p/held', 'p/x', 'p/y'])
    aborter.abort()
    expect(tasks().map((t) => t.key)).toEqual(['p/held', 'p/y'])
    expect((await first).status).toBe('skipped')
  } finally {
    release?.()
  }
  expect((await second).status).toBe('done')
  expect(tasks()).toHaveLength(0)
})
const text = (id: string) => ({ id, nodeType: 'text', text: id })
it('整图与选区保留依赖有序执行，手动独立任务可并发', async () => {
  let active = 0,
    peak = 0
  api({
    checkFlowNodeAvailability: async () => {
      peak = Math.max(peak, ++active)
      await delay(10)
      active--
      return { ok: true }
    }
  })
  const ids = ['a', 'b', 'c']
  const { editor } = buildFlowEditor(ids.map(text))
  const peaks: number[] = []
  await runWorkflow(editor, 'p', [])
  peaks.push(peak)
  peak = 0
  await runWorkflowForNodes(editor, 'p', [], ids as never)
  peaks.push(peak)
  peak = 0
  await Promise.all(ids.map((id) => runNodeManually(editor, 'p', [], id as never)))
  peaks.push(peak)
  expect(peaks).toEqual([1, 1, 3])
})
it('S13: 已占用目标拒绝执行，整图、选区与带参选区均报未完成', async () => {
  const { editor, node } = buildFlowEditor([text('x')])
  const release = await acquireNodeResource({
    projectId: 'p',
    nodeId: 'x',
    label: 'busy',
    resource: 'local',
    cancel: () => undefined
  })
  try {
    const full = await runWorkflow(editor, 'p', [])
    const selection = await runWorkflowForNodes(editor, 'p', [], ['x' as never])
    const strict = await runWorkflowForNodes(editor, 'p', [], ['x' as never], { inputs: [] })
    expect([full, selection, strict, runStateOf(node('x')).run]).toEqual([
      'failed',
      'failed',
      'failed',
      undefined
    ])
  } finally {
    release?.()
  }
})
it('S18: 节点测试只占用同一个项目的同名节点', async () => {
  const a = buildFlowEditor([text('x')]),
    b = buildFlowEditor([text('x')])
  const first = runNodeTest(a.editor, 'project-A', [], 'x' as never, {})
  const second = await runNodeManually(b.editor, 'project-B', [], 'x' as never)
  expect((await first).status).toBe('done')
  expect(second.status).toBe('done')
})
it('S14: 排队消费者固定提交时的上游', async () => {
  setResourceLimit('local', 1)
  const { editor, node } = buildFlowEditor(
    [
      { id: 'up', nodeType: 'text', text: 'OLD' },
      { id: 'consumer', nodeType: 'processor', config: { operation: 'pass', fallback: '' } }
    ],
    [{ from: 'up', to: 'consumer', fromPort: 'out-text', toPort: 'in-value' }]
  )
  const release = await acquireNodeResource({
    projectId: 'p',
    nodeId: 'hold',
    label: 'hold',
    resource: 'local',
    cancel: () => undefined
  })
  const run = runNodeManually(editor, 'p', [], 'consumer' as never)
  expect(tasks().find((t) => t.key === 'p/consumer')?.status).toBe('queued')
  editor.updateShape({ id: 'up', type: 'node-card', props: { text: 'NEW' } } as never)
  release?.()
  expect((await run).status).toBe('done')
  expect(JSON.stringify(runStateOf(node('consumer')).result)).toContain('OLD')
})
const ls = {
  id: 'list',
  nodeType: 'structured',
  text: JSON.stringify([
    { id: 'a', scene: 'A' },
    { id: 'b', scene: 'B' }
  ]),
  config: { schema: { id: 'list.items', version: 1 } }
}
const loop = {
  id: 'loop',
  nodeType: 'iterate',
  config: { onFailure: 'retry', maxRetries: 2, runMode: 'all', concurrency: 2 }
}
const ai = { id: 'ai', nodeType: 'ai-process' }
const inlet = { from: 'list', to: 'loop', fromPort: 'out-json', toPort: 'in-list' }
it('S06: 成功聊天后本地提取失败，每项禁止从头反复提交模型', async () => {
  const gateway: any = makeChatGatewayApi({ reply: 'model-output' }).gateway
  const start = gateway.chatStart
  let submits = 0
  gateway.chatStart = async (...args: any[]) => {
    submits++
    return start(...args)
  }
  api({ gateway, ...fullModelCatalogApi() })
  const { editor, node } = buildFlowEditor(
    [
      ls,
      loop,
      ai,
      { id: 'fail', nodeType: 'processor', config: { operation: 'pick', path: 'a.missing' } }
    ],
    [
      inlet,
      { from: 'loop', to: 'ai', fromPort: 'out-item', toPort: 'in-json' },
      { from: 'ai', to: 'fail', fromPort: 'out-text', toPort: 'in-value' }
    ]
  )
  await runWorkflow(editor, 'p', stubProviders())
  const items = runStateOf(node('loop')).result?.items
  expect(submits).toBe(2)
  expect(items.map((item: { status: string }) => item.status)).toEqual(['failed', 'failed'])
  node('loop')!.props.config = JSON.stringify({ ...loop.config, runMode: 'failed' })
  expect((await runNodeManually(editor, 'p', stubProviders(), node('loop')!.id)).status).toBe(
    'failed'
  )
  expect(submits).toBe(2)
})
it('S07: 未绑模型的必要出口不能计完成，修复后两项均应补齐', async () => {
  const structured = vi.spyOn(getNodeType('structured')!, 'executor')
  const gateway: any = makeChatGatewayApi({ reply: 'model-output' }).gateway
  let submits = 0,
    attempts = 0
  const start = gateway.chatStart
  gateway.chatStart = async (...args: any[]) => {
    submits++
    return start(...args)
  }
  api({
    gateway,
    models: {
      resolveBinding: async () => {
        attempts++
        return { ok: false, error: { code: 'BINDING_NOT_FOUND', message: '未绑定模型' } }
      }
    }
  })
  const { editor, node } = buildFlowEditor(
    [
      ls,
      loop,
      {
        id: 'body',
        nodeType: 'structured',
        text: '{"prompt":"{{input[0].scene}}"}',
        config: { schema: { id: 'prompt.bundle', version: 1 } }
      },
      ai
    ],
    [
      inlet,
      { from: 'loop', to: 'body', fromPort: 'out-item', toPort: 'in-context' },
      { from: 'body', to: 'ai', fromPort: 'out-json', toPort: 'in-json' }
    ]
  )
  await runWorkflow(editor, 'p', stubProviders())
  const items = runStateOf(node('loop')).result?.items
  api({ gateway, ...fullModelCatalogApi() })
  node('loop')!.props.config = JSON.stringify({ ...loop.config, runMode: 'resume' })
  const second = await runWorkflow(editor, 'p', stubProviders())
  expect(attempts).toBeGreaterThan(0)
  expect(items.map((i: any) => i.status)).toEqual(['failed', 'failed'])
  expect(second).toBe('completed')
  expect(submits).toBe(2)
  expect(structured.mock.calls.filter(([ctx]) => ctx.node.id === 'body')).toHaveLength(2)
})
it('S07: 生图出口未绑定时两项均失败，图片供应商零调用', async () => {
  const imageGenerate = vi.fn()
  api({ gateway: { imageGenerate }, ...modelCatalogApi() })
  const { editor, node } = buildFlowEditor(
    [
      ls,
      loop,
      {
        id: 'body',
        nodeType: 'structured',
        text: '{"prompt":"{{input[0].scene}}"}',
        config: { schema: { id: 'prompt.bundle', version: 1 } }
      },
      { id: 'pic', nodeType: 'image-gen' }
    ],
    [
      inlet,
      { from: 'loop', to: 'body', fromPort: 'out-item', toPort: 'in-context' },
      { from: 'body', to: 'pic', fromPort: 'out-json', toPort: 'in-prompt' }
    ]
  )
  await runWorkflow(editor, 'p', stubProviders())
  expect(imageGenerate).not.toHaveBeenCalled()
  expect(runStateOf(node('loop')).result?.items.map((item: any) => item.status)).toEqual([
    'failed',
    'failed'
  ])
})

it.each([
  ['GENERATION_REJECTED', 'valid', 2],
  ['TASK_RECOVERABLE', 'valid', 2],
  ['TASK_RECOVERABLE', 'corrupt', 1],
  ['GENERATION_REJECTED', 'corrupt', 1],
  ['UPSTREAM_ERROR', 'unknown', 1],
  ['TASK_OUTCOME_UNKNOWN', 'unknown', 1]
] as const)('S06/S07: %s %s，显式恢复只执行未完成的后缀', async (code, mode, expectedImages) => {
  const gateway: any = makeChatGatewayApi({ reply: 'model-output' }).gateway
  const chat = vi.spyOn(gateway, 'chatStart')
  const imageGenerate = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, error: { code, message: 'fixture' } })
    .mockResolvedValue(mediaEnvelopeOk('verified', 'D:/verified.png', 'image/png'))
  api({ gateway: { ...gateway, imageGenerate }, ...fullModelCatalogApi() })
  const { editor, node } = buildFlowEditor(
    [{ ...ls, text: '[{"id":"a","scene":"A"}]' }, loop, ai, { id: 'pic', nodeType: 'image-gen' }],
    [
      inlet,
      { from: 'loop', to: 'ai', fromPort: 'out-item', toPort: 'in-json' },
      { from: 'ai', to: 'pic', fromPort: 'out-text', toPort: 'in-text' }
    ]
  )
  expect(await runWorkflow(editor, 'p', stubProviders())).toBe('failed')
  const persisted = JSON.parse(String(node('loop')!.meta.nodeResult))
  const recovery = persisted.items[0]
  expect(recovery.status).toBe('failed')
  expect(recovery?.partialOutputs?.ai?.['out-text']?.value?.text).toBe('model-output')
  expect(Boolean(recovery.remoteUnknown)).toBe(mode === 'unknown')
  if (code === 'TASK_RECOVERABLE') expect(recovery.recoverableImageNode).toBe(node('pic')!.id)
  if (mode === 'corrupt') {
    recovery.partialOutputs.ai['out-text'].value.text = 'modified'
    node('loop')!.meta.nodeResult = JSON.stringify(persisted)
  }
  const selectedMode = code === 'GENERATION_REJECTED' ? 'failed' : 'resume'
  node('loop')!.props.config = JSON.stringify({ ...loop.config, runMode: selectedMode })
  const replay = await runNodeManually(editor, 'p', stubProviders(), node('loop')!.id)
  expect(replay.status).toBe(mode === 'valid' ? 'done' : 'failed')
  expect(runStateOf(node('loop')).result?.items[0].status).toBe(
    mode === 'valid' ? 'done' : 'failed'
  )
  if (mode === 'valid') {
    expect(runStateOf(node('loop')).result?.items[0].outputs.ai['out-text'].text).toBe(
      'model-output'
    )
    expect(runStateOf(node('loop')).result?.items[0].partialOutputs).toBeUndefined()
  }
  expect(chat).toHaveBeenCalledTimes(1)
  expect(imageGenerate).toHaveBeenCalledTimes(expectedImages)
  if (code === 'TASK_RECOVERABLE' && expectedImages === 2) {
    const original = imageGenerate.mock.calls[0][0]
    const recovery = imageGenerate.mock.calls[1][0]
    // This remains a gateway invocation, not a new unqualified model submission.
    expect(original.generation.recoveryOnly).toBeUndefined()
    expect(recovery.generation.recoveryOnly).toBe(true)
    expect(recovery.generation.iteration.itemId).toBe(original.generation.iteration.itemId)
    expect(recovery.generation.nodeId).toBe(original.generation.nodeId)
    expect(recovery.prompt).toBe(original.prompt)
  }
})

it.each([
  ['TASK_RECOVERABLE', true],
  ['TASK_OUTCOME_UNKNOWN', false],
  ['GENERATION_REJECTED', false]
] as const)('S06/S07 batch: completed first image then %s preserves the correct recovery boundary', async (code, mayRead) => {
  const gateway = makeChatGatewayApi({ reply: 'batch-input' }).gateway as any
  const chat = vi.spyOn(gateway, 'chatStart')
  const first = mediaEnvelopeOk('before', 'projects/p/media/before.png', 'image/png')
  const second = mediaEnvelopeOk('after', 'projects/p/media/after.png', 'image/png')
  const imageGenerate = vi.fn()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ ok:false, error:{ code, message:'fixture' } })
    .mockResolvedValueOnce({ok:true, data:{ ...first.data, generationRecovered:true } })
    .mockResolvedValueOnce({ok:true, data:{ ...second.data, generationRecovered:true } })
  api({ gateway:{ ...gateway, imageGenerate }, ...fullModelCatalogApi() })
  const { editor, node } = buildFlowEditor(
    [{ ...ls, text:'[{"id":"a","scene":"A"}]' }, loop, ai, {id:'pic',nodeType:'image-gen',config:{count:2}}],
    [inlet,{from:'loop',to:'ai',fromPort:'out-item',toPort:'in-json'},
      {from:'ai',to:'pic',fromPort:'out-text',toPort:'in-text'}]
  )
  expect(await runWorkflow(editor,'p',stubProviders())).toBe('failed')
  const visible = (mediaId:string) => editor.getCurrentPageShapes().filter(card =>
    card.type === 'node-card' && (card.props as {mediaId?:string}).mediaId === mediaId).map(card=>card.id)
  const originalCard = visible('before')
  expect(originalCard).toHaveLength(1)
  const failed = JSON.parse(String(node('loop')!.meta.nodeResult)).items[0]
  expect(failed.status).toBe('failed')
  expect(Boolean(failed.remoteUnknown)).toBe(!mayRead)
  expect(failed.recoverableImageNode ?? null).toBe(mayRead ? node('pic')!.id : null)
  node('loop')!.props.config = JSON.stringify({...loop.config,runMode:'resume'})
  const retry = await runNodeManually(editor,'p',stubProviders(),node('loop')!.id)
  expect(retry.status).toBe(mayRead ? 'done' : 'failed')
  expect(chat).toHaveBeenCalledTimes(1)
  expect(imageGenerate.mock.calls.map(([r])=>[r.generation.index,Boolean(r.generation.recoveryOnly)]))
    .toEqual(mayRead ? [[0,false],[1,false],[0,true],[1,true]] : [[0,false],[1,false]])
  expect(visible('before')).toEqual(originalCard)
  expect(visible('after')).toHaveLength(mayRead ? 1 : 0)
})

it.each([true, false])(
  'S07: 图像步骤成功、后续本地失败；仅复用当前项目仍有效的资产 (%s)',
  async (valid) => {
    const imageGenerate = vi.fn(async () => mediaEnvelopeOk('asset-a', 'D:/a.png', 'image/png'))
    const listMedia = vi.fn(async () => ({
      ok: true,
      data: [
        {
          id: 'asset-a',
          path: valid ? 'D:/a.png' : 'D:/other.png',
          mime: 'image/png',
          kind: 'image'
        }
      ]
    }))
    api({ gateway: { imageGenerate }, listMedia, ...fullModelCatalogApi() })
    const { editor, node } = buildFlowEditor(
      [
        { ...ls, text: '[{"id":"a","scene":"A"}]' },
        loop,
        {
          id: 'body',
          nodeType: 'structured',
          text: '{"prompt":"{{input[0].scene}}"}',
          config: { schema: { id: 'prompt.bundle', version: 1 } }
        },
        { id: 'pic', nodeType: 'image-gen' },
        { id: 'tail', nodeType: 'processor', config: { operation: 'pass' } }
      ],
      [
        inlet,
        { from: 'loop', to: 'body', fromPort: 'out-item', toPort: 'in-context' },
        { from: 'body', to: 'pic', fromPort: 'out-json', toPort: 'in-prompt' },
        { from: 'pic', to: 'tail', fromPort: 'out-image', toPort: 'in-value' }
      ]
    )
    const local = vi
      .spyOn(getNodeType('processor')!, 'executor')
      .mockImplementationOnce(() => ({ status: 'failed', reason: 'temporary local failure' }))
    const visibleAssetIds = () => editor.getCurrentPageShapes().filter(
      (card) => card.type === 'node-card' && (card.props as { mediaId?: string }).mediaId === 'asset-a'
    ).map((card) => card.id)
    expect(await runWorkflow(editor, 'p', stubProviders())).toBe('failed')
    const paidAssets = visibleAssetIds()
    expect(paidAssets).toHaveLength(1)
    node('loop')!.props.config = JSON.stringify({ ...loop.config, runMode: 'resume' })
    const replay = await runNodeManually(editor, 'p', stubProviders(), node('loop')!.id)
    expect(replay.status).toBe(valid ? 'done' : 'failed')
    expect(imageGenerate).toHaveBeenCalledTimes(1)
    expect(listMedia).toHaveBeenCalledWith('p')
    expect(local).toHaveBeenCalledTimes(valid ? 2 : 1)
    // Retrying only the local step must neither hide nor recreate the paid image.
    expect(visibleAssetIds()).toEqual(paidAssets)
  }
)

const gui = {
  requestInput: async () => {
    throw Error('unexpected input')
  },
  requestInputs: async () => {
    throw Error('unexpected inputs')
  }
}
it('S13: GUI 的整图和选区不会把占用目标当完成', async () => {
  const { editor, node } = buildFlowEditor([text('x')])
  const release = await acquireNodeResource({
    projectId: 'p',
    nodeId: 'x',
    label: 'busy',
    resource: 'local',
    cancel: () => undefined
  })
  try {
    const full = await runWorkflow(editor, 'p', [], gui)
    const selection = await runWorkflowForNodes(editor, 'p', [], ['x' as never], gui)
    expect([full, selection, runStateOf(node('x')).run]).toEqual(['failed', 'failed', undefined])
  } finally {
    release?.()
  }
})
it('S14: 先改上游再改配置，出队仍用提交时的一致快照并显示过期', async () => {
  setResourceLimit('local', 1)
  const { editor, node } = buildFlowEditor(
    [
      { id: 'up', nodeType: 'text', text: 'OLD' },
      {
        id: 'consumer',
        nodeType: 'processor',
        config: { operation: 'template', template: 'V1:{{value}}' }
      }
    ],
    [{ from: 'up', to: 'consumer', fromPort: 'out-text', toPort: 'in-value' }]
  )
  const release = await acquireNodeResource({
    projectId: 'p',
    nodeId: 'hold',
    label: 'hold',
    resource: 'local',
    cancel: () => undefined
  })
  const run = runNodeManually(editor, 'p', [], 'consumer' as never)
  expect(tasks().find((t) => t.key === 'p/consumer')?.status).toBe('queued')
  editor.updateShape({ id: 'up', type: 'node-card', props: { text: 'NEW' } } as never)
  editor.updateShape({
    id: 'consumer',
    type: 'node-card',
    props: { config: JSON.stringify({ operation: 'template', template: 'V2:{{value}}' }) }
  } as never)
  release?.()
  expect((await run).status).toBe('done')
  const n = node('consumer')!
  const stale = currentNodeFingerprint(editor, n) !== successfulInputFingerprint(n)
  expect(JSON.stringify(runStateOf(n).result)).toContain('V1:OLD')
  expect(stale).toBe(true)
})
it('S15: 多值扇入按 connectOrder 执行与判旧，改线序才过期', async () => {
  const { editor, node, shapes } = buildFlowEditor(
    [text('first'), text('second'), ai],
    [
      {
        id: 'edge2',
        from: 'second',
        to: 'ai',
        fromPort: 'out-text',
        toPort: 'in-text',
        connectOrder: 2
      },
      {
        id: 'edge1',
        from: 'first',
        to: 'ai',
        fromPort: 'out-text',
        toPort: 'in-text',
        connectOrder: 1
      }
    ]
  )
  const gateway: any = makeChatGatewayApi({ reply: 'model-output' }).gateway
  const start = gateway.chatStart
  const received: any[] = []
  gateway.chatStart = async (...args: any[]) => {
    received.push(args[0].messages[0].content)
    return start(...args)
  }
  api({ gateway, ...fullModelCatalogApi() })
  const n = node('ai')!
  await runWorkflow(editor, 'p', stubProviders())
  const stale1 = currentNodeFingerprint(editor, n) !== successfulInputFingerprint(n)
  shapes.get('edge1')!.meta.connectOrder = 2
  shapes.get('edge2')!.meta.connectOrder = 1
  await runWorkflow(editor, 'p', stubProviders())
  const stale2 = currentNodeFingerprint(editor, n) !== successfulInputFingerprint(n)
  shapes.get('edge1')!.meta.connectOrder = 1
  shapes.get('edge2')!.meta.connectOrder = 2
  const stale3 = currentNodeFingerprint(editor, n) !== successfulInputFingerprint(n)
  expect(received[0].indexOf('first')).toBeLessThan(received[0].indexOf('second'))
  expect(received[1].indexOf('first')).toBeGreaterThan(received[1].indexOf('second'))
  expect([stale1, stale2, stale3]).toEqual([false, false, true])
})
it('S02: 取消组合时移除排队子节点，释放模型名额后无新提交', async () => {
  setResourceLimit('provider', 1)
  const { composite, calls } = ledger()
  const gateway: any = makeChatGatewayApi({ reply: 'model-output' }).gateway
  const start = gateway.chatStart
  let submits = 0
  gateway.chatStart = async (...args: any[]) => {
    submits++
    return start(...args)
  }
  api({ composite, gateway, ...fullModelCatalogApi() })
  const inner = {
    ...manifest,
    outputs: [{ ...manifest.outputs[0], source: { nodeId: 'ai', portId: 'out-text' } }],
    graph: {
      nodes: [
        ...manifest.graph.nodes,
        {
          id: 'ai',
          nodeType: 'ai-process',
          contractVersion: 1,
          ports: fixedPorts('ai-process', 1),
          title: '模型子任务',
          dx: 420,
          dy: 0,
          w: 340,
          h: 260
        }
      ],
      edges: [
        { from: { nodeId: 'n1', portId: 'out-text' }, to: { nodeId: 'ai', portId: 'in-text' } }
      ]
    }
  }
  const { editor } = buildFlowEditor([
    { id: 'parent', nodeType: 'composite', config: { manifest: inner } }
  ])
  const release = await acquireNodeResource({
    projectId: 'p',
    nodeId: 'hold',
    label: 'hold',
    resource: 'provider',
    cancel: () => undefined
  })
  let result: any
  const run = runNodeManually(editor, 'p', stubProviders(), 'parent' as never).then((x) => {
    result = x
    return x
  })
  try {
    await until(
      () => tasks().some((t) => t.status === 'queued' && t.resource === 'provider') || !!result
    )
    expect(result).toBeUndefined()
    tasks()
      .find((t) => t.key === 'p/parent')!
      .cancel()
    expect(submits).toBe(0)
  } finally {
    release?.()
    await run
    setResourceLimit('provider', 2)
  }
  expect(submits).toBe(0)
  expect(calls.some(([op, p]) => op === 'runFinish' && p.status === 'cancelled')).toBe(true)
})
it('S13: GUI 的未绑定模型节点保留 skipped，整图不得宣称成功', async () => {
  api({
    ...makeChatGatewayApi(),
    models: {
      resolveBinding: async () => ({
        ok: false,
        error: { code: 'BINDING_NOT_FOUND', message: '未绑定模型' }
      })
    }
  })
  const { editor, node } = buildFlowEditor(
    [text('src'), ai],
    [{ from: 'src', to: 'ai', fromPort: 'out-text', toPort: 'in-text' }]
  )
  const full = await runWorkflow(editor, 'p', stubProviders(), gui)
  expect([full, runStateOf(node('ai')).run]).toEqual(['failed', 'skipped'])
})
it('有环拒绝、失败扇入阻止依赖，健康分支照常完成', async () => {
  const cycle = buildFlowEditor(
    [text('u'), text('v')],
    [
      { from: 'u', to: 'v', fromPort: 'out-text', toPort: 'in-text' },
      { from: 'v', to: 'u', fromPort: 'out-text', toPort: 'in-text' }
    ]
  )
  await runWorkflow(cycle.editor, 'p', [])
  const { editor, node } = buildFlowEditor(
    [
      text('good'),
      { id: 'bad', nodeType: 'json', text: '{bad' },
      { id: 'sink', nodeType: 'text', text: '' },
      { id: 'sib', nodeType: 'processor', config: { operation: 'pass' } }
    ],
    [
      { from: 'bad', to: 'sink', fromPort: 'out-json', toPort: 'in-text' },
      { from: 'good', to: 'sink', fromPort: 'out-text', toPort: 'in-text' },
      { from: 'good', to: 'sib', fromPort: 'out-text', toPort: 'in-value' }
    ]
  )
  const full = await runWorkflow(editor, 'p', [])
  const states = ['bad', 'sink', 'sib'].map((id) => runStateOf(node(id)).run)
  expect([runStateOf(cycle.node('u')).run, full, ...states]).toEqual([
    undefined,
    'failed',
    'failed',
    'skipped', // dependency blocked; the sink itself did not fail
    'success'
  ])
})
it('S16: 仅本地失败可以重试；恢复后不把首次失败加入整图终态', async () => {
  const { editor, node } = buildFlowEditor(
    [
      { ...ls, text: '[{"id":"one","scene":"A"}]' },
      loop,
      {
        id: 'tpl',
        nodeType: 'structured',
        text: '{"prompt":"{{input[0].scene}}"}',
        config: { schema: { id: 'prompt.bundle', version: 1 } }
      }
    ],
    [inlet, { from: 'loop', to: 'tpl', fromPort: 'out-item', toPort: 'in-context' }]
  )
  let attempts = 0
  const actual = getNodeType('structured')!.executor!
  vi.spyOn(getNodeType('structured')!, 'executor').mockImplementation((ctx) => {
    if (ctx.node.id === 'tpl' && ++attempts === 1)
      return { status: 'failed', reason: 'temporary local error' }
    return actual(ctx)
  })
  const result = await runWorkflow(editor, 'p', [])
  expect([result, attempts, runStateOf(node('loop')).run]).toEqual(['completed', 2, 'success'])
  expect(useEngineStore.getState().errors).toHaveLength(0)
})
it('项并发峰值为 2，逆序完成时按输入归集', async () => {
  const listeners = new Set<any>()
  let active = 0,
    peak = 0
  const completions: string[] = []
  const gateway = {
    onEvent: (cb: any) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    chatCancel: async () => ({ ok: true }),
    chatStart: async (input: any) => {
      const id = input.messages[0].content.includes('"id":"a"') ? 'a' : 'b',
        taskId = 'audit-order-' + id
      peak = Math.max(peak, ++active)
      setTimeout(
        () => {
          active--
          completions.push(id)
          for (const cb of listeners) {
            cb({ kind: 'chat-delta', taskId, text: id })
            cb({ kind: 'chat-done', taskId })
          }
        },
        id === 'a' ? 35 : 0
      )
      return { ok: true, data: { taskId } }
    }
  }
  api({ gateway, ...fullModelCatalogApi() })
  const { editor, node } = buildFlowEditor(
    [ls, loop, ai],
    [inlet, { from: 'loop', to: 'ai', fromPort: 'out-item', toPort: 'in-json' }]
  )
  const result = await runWorkflow(editor, 'p', stubProviders(), gui)
  const items = runStateOf(node('loop')).result?.items
  const observed = items.map((x: any) => [x.item.id, x.outputs.ai['out-text'].text])
  expect([result, peak, completions, observed]).toEqual([
    'completed',
    2,
    ['b', 'a'],
    [
      ['a', 'a'],
      ['b', 'b']
    ]
  ])
})
it.each(['full', 'selected'])(
  'S19: %s 下两个独立 Agent 不共用同一个主机 requestId',
  async (mode) => {
    const c = {
      schemaVersion: 1,
      role: 'specialist',
      interactionMode: 'autonomous',
      modelDefinitionId: 'fixture',
      skills: [],
      tools: [{ id: 'node.execute', version: '1' }],
      allowedNodeIds: [],
      maxSteps: 8,
      relations: []
    }
    const { editor } = buildFlowEditor(
      ['first', 'second'].map((id) => ({ id, nodeType: 'agent', text: id, config: c }))
    )
    const seen: any[] = []
    api({
      runFlowAgent: async (x: any) => {
        seen.push(x)
        return {
          ok: true,
          data: { task: { taskId: x.requestId, state: 'completed' }, outputs: {}, refs: [] }
        }
      },
      stopFlowAgent: async () => ({ ok: true })
    })
    const result =
      mode === 'full'
        ? await runWorkflow(editor, 'p', [], gui)
        : await runWorkflowForNodes(editor, 'p', [], ['first', 'second'] as never, gui)
    expect(result).toBe('completed')
    expect(seen.map((x) => x.nodeId)).toEqual(['first', 'second'])
    expect(new Set(seen.map((x) => x.requestId)).size).toBe(2)
  }
)
