// @vitest-environment jsdom
// L01 验收 A01/A02：3 节点顺序运行共享同一根 trace、各自独立执行实例、
// 唯一终态；失败节点可定位阶段；敏感 fixture 不进入事件输出。
import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { Editor } from 'tldraw'
import { runWorkflow, runWorkflowForNodes, runNodeManually, runNodeTest } from '@renderer/engine/executor'
import {
  drainDiagnosticsEvents,
  diagnosticsTransportDropCount,
  emitDiagnosticsEvent,
  resetDiagnosticsReporterForTest
} from '@renderer/engine/diagnosticsReporter'
import type { NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { registerAllNodeTypes } from '../helpers/registerNodes'
import type { DiagnosticsEventInput } from '@shared/observability'
import { getNodeType } from '@renderer/nodes/registry'
import { useEngineStore } from '@renderer/engine/store'
import { useResourceQueue } from '@renderer/engine/resource-queue'
import * as workload from '@renderer/engine/run-workload'

beforeAll(() => registerAllNodeTypes())
afterEach(() => {
  vi.restoreAllMocks()
  resetDiagnosticsReporterForTest()
})

function node(id: string, nodeType: string, text: string): NodeCardShape {
  return {
    id: id as never,
    type: 'node-card',
    x: 0,
    y: 0,
    rotation: 0,
    index: 'a1' as never,
    isLocked: false,
    props: {
      w: 340,
      h: 260,
      nodeType,
      title: nodeType,
      config: '',
      text,
      mediaId: '',
      mediaPath: '',
      mediaMime: '',
      exec: 'idle'
    },
    meta: {}
  }
}

function arrow(
  id: string,
  fromPort: string,
  toPort: string
): {
  id: string
  type: 'arrow'
  meta: { fromPort: string; toPort: string }
} {
  return { id, type: 'arrow', meta: { fromPort, toPort } }
}

function setupEditor(
  shapes: unknown[],
  bindings: Record<string, Array<{ toId: string }>> = {}
): { editor: Editor; events: DiagnosticsEventInput[] } {
  const map = new Map<string, unknown>()
  for (const shape of shapes as Array<{ id: string }>) map.set(shape.id, shape)
  const events: DiagnosticsEventInput[] = []
  // 捕获 renderer reporter 发出的结构化事件（代替 preload IPC transport）。
  ;(window as unknown as { api: unknown }).api = {
    reportDiagnosticsEvents: (input: { events: DiagnosticsEventInput[] }) => {
      events.push(...input.events)
      return Promise.resolve({ ok: true, data: { accepted: input.events.length } })
    },
    reportNodeRunEvent: () => Promise.resolve({ ok: true, data: true }),
    workspace: { recordGenerationTiming: () => Promise.resolve({ ok: true, data: true }) }
  }
  const isCard = (value: unknown): value is NodeCardShape =>
    Boolean(value) && (value as { type?: string }).type === 'node-card'
  const editor = {
    getCurrentPageShapes: () => Array.from(map.values()),
    getShape: (id: string) => map.get(id),
    getBindingsFromShape: (id: string) => bindings[id] ?? [],
    updateShape: (patch: {
      id: string
      props?: Record<string, unknown>
      meta?: Record<string, unknown>
    }) => {
      const current = map.get(patch.id)
      if (!isCard(current)) return
      if (patch.props) Object.assign(current.props, patch.props)
      if (patch.meta) Object.assign(current.meta, patch.meta)
    },
    updateShapes: (
      patches: Array<{
        id: string
        props?: Record<string, unknown>
        meta?: Record<string, unknown>
      }>
    ) => {
      for (const patch of patches) {
        const current = map.get(patch.id)
        if (!isCard(current)) continue
        if (patch.props) Object.assign(current.props, patch.props)
        if (patch.meta) Object.assign(current.meta, patch.meta)
      }
    },
    run: (fn: () => void) => fn(),
    markHistoryStoppingPoint: () => undefined
  } as unknown as Editor
  return { editor, events }
}

const SOURCE_MID_BINDINGS = {
  'shape:arrow-source-mid': [
    { props: { terminal: 'start' }, toId: 'shape:source' },
    { props: { terminal: 'end' }, toId: 'shape:mid' }
  ],
  'shape:arrow-mid-target': [
    { props: { terminal: 'start' }, toId: 'shape:mid' },
    { props: { terminal: 'end' }, toId: 'shape:target' }
  ]
}

describe('local edited and persisted output consistency', () => {
  it.each(['failed', 'cancelled', 'running'] as const)(
    'consumes pinned processor output after a %s retry and JSON reopen',
    async (status) => {
      const source = node('shape:pinned-processor', 'processor', '')
      source.props.config = JSON.stringify({ fallback: 'edited future candidate' })
      source.meta.nodeRun = { runId: 'retry', status, startedAt: 1, inputs: {} }
      source.meta.nodeResult = JSON.stringify({ kind: 'text', text: 'unconfirmed candidate' })
      source.meta.pinnedOutput = JSON.stringify({
        version: 1,
        outputs: { 'out-value': { kind: 'text', text: 'fixed prior result' } }
      })
      const target = node('shape:consume-pinned', 'processor', '')
      target.props.config = JSON.stringify({ operation: 'template', template: 'read:{{value}}' })
      const reopened = JSON.parse(JSON.stringify(source)) as NodeCardShape
      const { editor } = setupEditor(
        [reopened, target, arrow('shape:pinned-edge', 'out-value', 'in-value')],
        {
          'shape:pinned-edge': [
            { props: { terminal: 'start' }, toId: reopened.id },
            { props: { terminal: 'end' }, toId: target.id }
          ]
        }
      )
      const result = await runNodeManually(editor, 'project-pinned-parity', [], target.id)
      expect(result.status).toBe('done')
      expect(JSON.parse(String(target.meta.nodeResult))).toEqual({
        kind: 'text',
        text: 'read:fixed prior result'
      })
      expect(reopened.meta.nodeRun).toMatchObject({ runId: 'retry', status })
      // Removing the pin restores the normal rejection of an unsuccessful upstream result.
      delete reopened.meta.pinnedOutput
      expect((await runNodeManually(editor, 'project-pinned-parity', [], target.id)).status).toBe(
        'failed'
      )
    }
  )
})

describe('local stop admission boundaries', () => {
  it.each(['manual', 'test'] as const)(
    'returns cancellation rather than failure when a stopped %s executor rejects late',
    async (mode) => {
      const source = node('shape:stop-rejection', 'text', 'private rejection fixture')
      const { editor, events } = setupEditor([source])
      let release!: () => void
      let entered!: () => void
      const ready = new Promise<void>((resolve) => {
        entered = resolve
      })
      const waiting = new Promise<void>((resolve) => {
        release = resolve
      })
      vi.spyOn(getNodeType('text')!, 'executor').mockImplementationOnce(async () => {
        entered()
        await waiting
        throw new Error('private late response')
      })
      const running =
        mode === 'manual'
          ? runNodeManually(editor, 'project-stop-late', [], source.id)
          : runNodeTest(editor, 'project-stop-late', [], source.id, {})
      await ready
      try {
        useResourceQueue.getState().tasks[0].cancel()
      } finally {
        release()
      }
      expect(await running).toMatchObject({
        status: 'skipped',
        reason: mode === 'manual' ? '已取消' : '测试已取消'
      })
      await drainDiagnosticsEvents()
      if (mode === 'manual') expect(source.meta.nodeRun).toMatchObject({ status: 'cancelled' })
      else expect(source.meta.nodeRun).toBeUndefined()
      expect(events.filter((event) => event.event === 'node.cancelled')).toHaveLength(
        mode === 'manual' ? 1 : 0
      )
      expect(events.filter((event) => event.event === 'workflow.cancelled')).toHaveLength(
        mode === 'manual' ? 1 : 0
      )
      expect(
        events.some((event) => event.event === 'node.failed' || event.event === 'workflow.failed')
      ).toBe(false)
      expect(JSON.stringify(events)).not.toContain('private late response')
      expect(useResourceQueue.getState().tasks).toHaveLength(0)
    }
  )

  it('does not start a node test cancelled at the resource admission boundary', async () => {
    const source = node('shape:stop-test', 'text', 'private test fixture')
    const { editor } = setupEditor([source])
    const executor = vi.spyOn(getNodeType('text')!, 'executor')
    let cancelled = false
    const unsubscribe = useResourceQueue.subscribe((state) => {
      const task = state.tasks.find(
        (task) => task.key === `project-stop-test/${source.id}` && task.status === 'running'
      )
      if (task && !cancelled) {
        cancelled = true
        task.cancel()
      }
    })
    try {
      expect(await runNodeTest(editor, 'project-stop-test', [], source.id, {})).toMatchObject({
        status: 'skipped',
        outputs: {}
      })
      expect(cancelled).toBe(true)
      expect(executor).not.toHaveBeenCalled()
      expect(source.props.exec).toBe('idle')
      expect(source.meta.nodeRun).toBeUndefined()
      expect(useResourceQueue.getState().tasks).toHaveLength(0)
    } finally {
      unsubscribe()
    }
  })
  it.each(['resolved', 'rejected'] as const)(
    'does not invoke an executor after stop during %s workload capture',
    async (outcome) => {
      const source = node('shape:stop-source', 'text', 'private stop fixture')
      const { editor, events } = setupEditor([source])
      let release!: () => void
      let entered!: () => void
      const ready = new Promise<void>((resolve) => {
        entered = resolve
      })
      const waiting = new Promise<void>((resolve) => {
        release = resolve
      })
      vi.spyOn(workload, 'captureRunWorkload').mockImplementationOnce(async () => {
        entered()
        await waiting
        if (outcome === 'rejected') throw new Error('private metadata error')
        return { features: {}, providerKey: 'local', modelKey: 'text' }
      })
      const executor = vi.spyOn(getNodeType('text')!, 'executor')
      const running = runWorkflow(editor, 'project-stop', [])
      await ready
      try {
        useEngineStore.getState().stop!()
      } finally {
        release()
      }
      await running
      await drainDiagnosticsEvents()
      expect(executor).not.toHaveBeenCalled()
      expect(source.props.exec).toBe('cancelled')
      expect(source.meta.nodeRun).toMatchObject({ status: 'cancelled' })
      expect(useResourceQueue.getState().tasks).toHaveLength(0)
      expect(useEngineStore.getState().phase).toBe('idle')
      expect(events.filter((event) => event.event === 'node.started')).toHaveLength(1)
      expect(events.filter((event) => event.event === 'node.cancelled')).toHaveLength(1)
      expect(
        events.some((event) => event.event === 'node.completed' || event.event === 'node.failed')
      ).toBe(false)
      expect(events.filter((event) => event.event === 'workflow.cancelled')).toHaveLength(1)
      expect(JSON.stringify(events)).not.toMatch(/private stop fixture|private metadata error/)
      // A stopped admission must release ownership so editing and rerunning work normally.
      source.props.text = 'edited after stop'
      await runWorkflow(editor, 'project-stop', [])
      expect(executor).toHaveBeenCalledTimes(1)
      expect(source.meta.nodeRun).toMatchObject({ status: 'success' })
    }
  )

  it('cancels before creating a node run when stop arrives during the main occupancy check', async () => {
    const source = node('shape:stop-check', 'text', 'private check fixture')
    const { editor, events } = setupEditor([source])
    let release!: () => void
    let entered!: () => void
    const ready = new Promise<void>((resolve) => {
      entered = resolve
    })
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    Object.assign(window.api, {
      checkFlowNodeAvailability: async () => {
        entered()
        await waiting
        return { ok: true, data: true }
      }
    })
    const executor = vi.spyOn(getNodeType('text')!, 'executor')
    const running = runWorkflow(editor, 'project-stop-check', [])
    await ready
    try {
      useEngineStore.getState().stop!()
    } finally {
      release()
    }
    await running
    await drainDiagnosticsEvents()
    expect(executor).not.toHaveBeenCalled()
    expect(source.props.exec).toBe('cancelled')
    expect(source.meta.nodeRun).toBeUndefined()
    expect(useResourceQueue.getState().tasks).toHaveLength(0)
    expect(events.some((event) => event.event === 'node.started')).toBe(false)
    expect(events.filter((event) => event.event === 'workflow.cancelled')).toHaveLength(1)
  })
})

describe('A01 · 3 节点顺序运行共享根 trace', () => {
  it('拒绝无模型的新 Agent 任务，不启动工作流或排队节点', async () => {
    const agent = node('shape:agent-no-model', 'agent', '缺少模型的任务目标')
    agent.props.config = JSON.stringify({
      schemaVersion: 1,
      role: 'specialist',
      interactionMode: 'autonomous',
      skills: [],
      tools: [],
      allowedNodeIds: [],
      maxSteps: 4,
      relations: []
    })
    const { editor, events } = setupEditor([agent])

    const result = await runNodeManually(editor, 'project-no-model', [], agent.id)
    await drainDiagnosticsEvents()

    expect(result).toEqual({ status: 'failed', reason: '请在节点设置中选择决策模型。' })
    expect(events).toEqual([])
    expect(agent.props.exec).toBe('idle')
    expect(agent.meta.nodeRun).toBeUndefined()
    expect(agent.meta.agentTask).toBeUndefined()
  })

  it('拒绝已禁用的文本模型，且不发出工作流事件', async () => {
    const agent = node('shape:agent-disabled-model', 'agent', '禁用模型时不得进入队列')
    agent.props.config = JSON.stringify({
      schemaVersion: 1,
      role: 'specialist',
      interactionMode: 'autonomous',
      modelDefinitionId: 'disabled-model',
      skills: [],
      tools: [],
      allowedNodeIds: [],
      maxSteps: 4,
      relations: []
    })
    const { editor, events } = setupEditor([agent])
    const api = (window as unknown as { api: Record<string, unknown> }).api
    api.models = {
      listDefinitions: async () => ({
        ok: true,
        data: [
          {
            id: 'disabled-model',
            connectionId: 'connection-1',
            enabled: false,
            capabilities: [{ operation: 'text.generate' }]
          }
        ]
      }),
      listConnections: async () => ({
        ok: true,
        data: [{ id: 'connection-1', enabled: true, protocol: 'openai-compatible' }]
      })
    }

    const result = await runNodeManually(editor, 'project-disabled-model', [], agent.id)
    await drainDiagnosticsEvents()

    expect(result).toEqual({
      status: 'failed',
      reason: '所选文本模型不可用，请检查模型设置。'
    })
    expect(events).toEqual([])
    expect(agent.props.exec).toBe('idle')
    expect(agent.meta.nodeRun).toBeUndefined()
    expect(agent.meta.agentTask).toBeUndefined()
  })

  it('拒绝缺少图像输入能力的图片审核模型，不启动工作流或节点', async () => {
    const review = node('shape:review-image-model', 'ai-review', '需要检查完整图片')
    review.props.config = JSON.stringify({
      schemaVersion: 1,
      reviewMode: 'image',
      modelDefinitionId: 'text-only-model',
      rulesVersion: 'rules-1',
      rejectPolicy: 'stop',
      maxReworks: 0,
      subjectSources: [{ nodeId: 'shape:source', portId: 'out-image' }],
      gatedNodeIds: [],
      relations: []
    })
    const { editor, events } = setupEditor([review])
    const api = (window as unknown as { api: Record<string, unknown> }).api
    api.models = {
      listDefinitions: async () => ({
        ok: true,
        data: [
          {
            id: 'text-only-model',
            connectionId: 'connection-1',
            enabled: true,
            capabilities: [{ operation: 'text.generate', acceptedAssetKinds: [] }],
            validation: { 'text.generate': { status: 'verified' } }
          }
        ]
      }),
      listConnections: async () => ({
        ok: true,
        data: [{ id: 'connection-1', enabled: true, protocol: 'openai-compatible' }]
      })
    }

    const result = await runNodeManually(editor, 'project-review-image-model', [], review.id)
    await drainDiagnosticsEvents()

    expect(result).toEqual({
      status: 'failed',
      reason: '所选审核模型未通过图像输入能力验证，请检查模型设置。'
    })
    expect(events).toEqual([])
    expect(review.props.exec).toBe('idle')
    expect(review.meta.nodeRun).toBeUndefined()
  })

  it('gives repeated publications distinct workflow spans linked to the same parent operation', async () => {
    const source = node('shape:source', 'text', 'private-publication')
    const { editor, events } = setupEditor([source])
    const publication = {
      projectId: 'project-1',
      nodeId: source.id,
      taskId: 'publication',
      semanticRevision: `sha256:${'a'.repeat(64)}`,
      traceId: 'trace-publication',
      spanId: 'parent-publication'
    }
    await runNodeManually(editor, 'project-1', [], source.id, undefined, publication)
    await runNodeManually(editor, 'project-1', [], source.id, undefined, publication)
    await drainDiagnosticsEvents()
    const starts = events.filter((event) => event.event === 'workflow.started')
    const ends = events.filter((event) =>
      ['workflow.completed', 'workflow.failed', 'workflow.cancelled'].includes(event.event)
    )
    expect(starts).toHaveLength(2)
    expect(new Set(starts.map((event) => event.spanId)).size).toBe(2)
    for (const start of starts) {
      expect(start.traceId).toBe(publication.traceId)
      expect(start.parentSpanId).toBe(publication.spanId)
      expect(ends.filter((end) => end.spanId === start.spanId)).toHaveLength(1)
    }
  })
  it.each(['manual', 'workflow', 'subgraph'] as const)(
    '%s waits close just one execution span, without logging the raw reason or claiming completion',
    async (scope) => {
      const source = node('shape:paused', 'text', 'fixture')
      const { editor, events } = setupEditor([source])
      vi.spyOn(getNodeType('text')!, 'executor').mockResolvedValueOnce({
        status: 'skipped',
        waiting: true,
        reason: 'private-waiting-material'
      })
      if (scope === 'manual')
        expect(await runNodeManually(editor, 'project-paused', [], source.id)).toMatchObject({
          status: 'skipped', waiting: true
        })
      else if (scope === 'workflow')
        expect(await runWorkflow(editor, 'project-paused', [])).toBe('waiting')
      else
        expect(await runWorkflowForNodes(editor, 'project-paused', [], [source.id])).toBe('waiting')
      await drainDiagnosticsEvents()
      const spans = events.filter((e) => /^workflow[.](started|completed|cancelled|waiting|failed)$/.test(e.event))
      expect(spans.map((e) => e.event)).toEqual(['workflow.started', 'workflow.waiting'])
      expect(spans[0].traceId).toBeTruthy()
      expect(spans[0].spanId).toBeTruthy()
      expect(spans[1]).toMatchObject({ traceId: spans[0].traceId, spanId: spans[0].spanId })
      expect(spans[1].status).toBeUndefined()
      expect(JSON.stringify(spans)).not.toContain('private-waiting-material')
    }
  )

  it('workflow.started/completed + 每节点 started/唯一终态，traceId 相同、nodeExecutionId 互不相同', async () => {
    const a = node('shape:source', 'text', '第一段')
    const b = node('shape:mid', 'processor', '')
    const c = node('shape:target', 'processor', '')
    // text.out-text → processor.in-value；processor.out-value → processor.in-value。
    const { editor, events } = setupEditor(
      [
        a,
        b,
        c,
        arrow('shape:arrow-source-mid', 'out-text', 'in-value'),
        arrow('shape:arrow-mid-target', 'out-value', 'in-value')
      ],
      SOURCE_MID_BINDINGS
    )

    await runWorkflow(editor, 'project-1', [])
    await drainDiagnosticsEvents()

    const names = events.map((event) => event.event)
    expect(names).toContain('workflow.started')
    expect(names).toContain('workflow.completed')
    expect(names.filter((name) => name === 'node.started')).toHaveLength(3)

    const started = events.filter((event) => event.event === 'workflow.started')[0]
    const completed = events.filter((event) => event.event === 'workflow.completed')[0]
    expect(started.traceId).toBe(completed.traceId)

    const nodeStarted = events.filter((event) => event.event === 'node.started')
    const traceIds = new Set(nodeStarted.map((event) => event.traceId))
    expect(traceIds.size).toBe(1)
    expect(traceIds.has(started.traceId)).toBe(true)
    const executionIds = new Set(nodeStarted.map((event) => event.nodeExecutionId))
    expect(executionIds.size).toBe(3)

    // 每个节点恰好一个终态，且全部成功；终态事件以 workflow span 为父。
    const terminals = events.filter((event) =>
      ['node.completed', 'node.failed', 'node.cancelled', 'node.skipped'].includes(event.event)
    )
    expect(terminals).toHaveLength(3)
    expect(terminals.every((event) => event.status === 'success')).toBe(true)
    expect(terminals.every((event) => event.parentSpanId === started.spanId)).toBe(true)
    expect(new Set(terminals.map((event) => event.nodeExecutionId)).size).toBe(3)

    // 运行记录持久化 traceId/nodeExecutionId（供运行中心与诊断包关联）。
    for (const shape of [a, b, c]) {
      const record = shape.meta.nodeRun as {
        traceId?: string
        nodeExecutionId?: string
        status?: string
      }
      expect(record.traceId).toBe(started.traceId)
      expect(record.nodeExecutionId).toBeTruthy()
      expect(record.status).toBe('success')
    }
  })

  it('上游跳过后，可选输入下游没有固定值时保留自身跳过终态（A02）', async () => {
    const a = node('shape:source', 'processor', '') // 无输入无固定值 → skipped
    const b = node('shape:target', 'processor', '')
    const { editor, events } = setupEditor(
      [a, b, arrow('shape:arrow-source-mid', 'out-value', 'in-value')],
      {
        'shape:arrow-source-mid': [
          { props: { terminal: 'start' }, toId: 'shape:source' },
          { props: { terminal: 'end' }, toId: 'shape:target' }
        ]
      }
    )

    expect(await runWorkflow(editor, 'project-1', [])).toBe('failed')
    await drainDiagnosticsEvents()

    const skipped = events.filter((event) => event.event === 'node.skipped')
    expect(skipped).toHaveLength(2)
    expect(skipped.every((event) => event.status === 'skipped' && event.nodeType === 'processor')).toBe(true)

    const failed = events.filter((event) => event.event === 'node.failed')
    expect(failed).toHaveLength(0)

    // 失败根因可按阶段定位：无伪造的请求/能力事件。
    expect(events.some((event) => event.event.startsWith('model.request'))).toBe(false)
    // S13：两个节点都没有产出，图级别不能伪报完成；各节点保留真实 skipped。
    expect(events.filter((event) => event.event === 'workflow.failed')).toHaveLength(1)
    expect(events.some((event) => event.event === 'workflow.completed')).toBe(false)
  })

  it('有固定输入时保留 processor 成功路径且不虚构模型事件（A02）', async () => {
    const source = node('shape:source', 'processor', '')
    source.props.config = JSON.stringify({ fallback: 'local-value' })
    const target = node('shape:target', 'processor', '')
    const { editor, events } = setupEditor(
      [source, target, arrow('shape:arrow-source-mid', 'out-value', 'in-value')],
      {
        'shape:arrow-source-mid': [
          { props: { terminal: 'start' }, toId: 'shape:source' },
          { props: { terminal: 'end' }, toId: 'shape:target' }
        ]
      }
    )
    expect(await runWorkflow(editor, 'project-1', [])).toBe('completed')
    await drainDiagnosticsEvents()
    expect(events.filter((event) => event.event === 'node.completed')).toHaveLength(2)
    expect(events.filter((event) => event.event === 'workflow.completed')).toHaveLength(1)
    expect(events.some((event) => event.event === 'workflow.failed')).toBe(false)
    expect(events.some((event) => event.event.startsWith('model.request'))).toBe(false)
  })

  it('敏感 fixture（假密钥/假提示词）不会进入任何事件输出（A15）', async () => {
    const a = node(
      'shape:source',
      'text',
      'sk-fakekey12345678901234 假提示词SECRET内容 api_key=fake-value-123'
    )
    const b = node('shape:target', 'processor', '')
    const { editor, events } = setupEditor(
      [a, b, arrow('shape:arrow-source-mid', 'out-text', 'in-value')],
      {
        'shape:arrow-source-mid': [
          { props: { terminal: 'start' }, toId: 'shape:source' },
          { props: { terminal: 'end' }, toId: 'shape:target' }
        ]
      }
    )

    await runWorkflow(editor, 'project-1', [])
    await drainDiagnosticsEvents()

    const dumped = JSON.stringify(events)
    expect(dumped).not.toContain('sk-fakekey12345678901234')
    expect(dumped).not.toContain('假提示词SECRET内容')
    expect(dumped).not.toContain('fake-value-123')
  })

  it('waits for in-flight IPC acknowledgements before the diagnostics queue is drained', async () => {
    let acknowledge!: (value: unknown) => void
    let markSent!: () => void
    const sent = new Promise<void>((resolve) => {
      markSent = resolve
    })
    let delivered = 0
    ;(window as unknown as { api: unknown }).api = {
      reportDiagnosticsEvents: (input: { events: DiagnosticsEventInput[] }) => {
        delivered += input.events.length
        markSent()
        return new Promise((resolve) => {
          acknowledge = resolve
        })
      }
    }

    emitDiagnosticsEvent({ event: 'node.completed' })
    let drained = false
    const draining = drainDiagnosticsEvents().then(() => {
      drained = true
    })
    await sent

    expect(delivered).toBe(1)
    expect(drained).toBe(false)
    acknowledge({ ok: true, data: { accepted: 1 } })
    await draining

    expect(drained).toBe(true)
    expect(diagnosticsTransportDropCount()).toBe(0)
  })

  it('completes drain after a failed transport and records dropped events', async () => {
    ;(window as unknown as { api: unknown }).api = {
      reportDiagnosticsEvents: () => Promise.reject(new Error('transport unavailable'))
    }

    emitDiagnosticsEvent({ event: 'node.failed' })
    await drainDiagnosticsEvents()

    expect(diagnosticsTransportDropCount()).toBe(1)
  })
})
