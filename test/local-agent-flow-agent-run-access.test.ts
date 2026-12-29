// F8（第二批）：Agent 运行控制外部接入测试（flowAgent.run / pause / stop）。
//
// 关键断言不是"能调用"，而是：
// 1) 外部**只经启动时创建的同一宿主实例**执行（端口注入证明没有第二个权威）；
// 2) start/continue 的第一道闸门是模型工具调用预检——预检失败时宿主 run 一次都不会被调用
//    （付费路径不会被偷偷触发）；
// 3) 请求身份由 main 生成，外部不能自造 requestId/traceId/spanId；
// 4) continue/reconcile/restore 必须携带观测到的任务与等待修订号（乐观并发）；
// 5) 存在活动 Agent 任务时，run/pause/stop 不被占用检查挡住（否则无法操作自己刚建的任务），
//    而其他写操作仍按原规则被占用挡住；
// 6) pause/stop 对不存在的任务如实 NOT_FOUND，不编造空视图。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { closeDb, getDataDir, getDb } from '../src/main/store/db'
import { createProject } from '../src/main/store/projects.repo'
import { LocalAccessService } from '../src/main/agent-access/service'
import {
  publishFlowAgentAccessPort,
  resetFlowAgentAccessPortForTest
} from '../src/main/agent-access/flow-bridge'
import { AgentRuntimeError } from '../src/shared/agent-flow/runtime-contracts'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'

let directory: string
let service: LocalAccessService
let active: string | null
const originalDirectory = process.env.CANVAS_DATA_DIR
const key = () => `${Date.now()}:${randomUUID()}`

interface FakePort {
  runs: unknown[]
  pauses: Array<{ projectId: string; nodeId: string }>
  stops: Array<{ projectId: string; nodeId: string }>
  prechecks: Array<{ projectId: string; nodeId: string }>
  precheckError: Error | null
  runReply: unknown
  taskView: unknown
  collaborationView: unknown
  inspectView?: ReturnType<NonNullable<import('../src/main/agent-access/flow-bridge').FlowAgentAccessPort['inspect']>>
  previewImpact: unknown
}

function publishFakePort(overrides: Partial<FakePort> = {}): FakePort {
  const port: FakePort = {
    runs: [],
    pauses: [],
    stops: [],
    prechecks: [],
    precheckError: null,
    runReply: { task: taskView('running'), refs: [], outputs: {} },
    taskView: taskView('waiting'),
    collaborationView: { task: taskView('running') },
    previewImpact: {
      stageKey: 'write',
      stageIndex: 2,
      round: 0,
      nextRound: 1,
      maxRounds: 10,
      willRerunStages: [{ stageKey: 'write', nodeId: 'second' }],
      staleDeliveries: [{ stageKey: 'write', nodeId: 'second', acceptedAt: 1, outputCount: 1 }],
      keptDeliveries: 1,
      activeChildCount: 0,
      canRework: true
    },
    ...overrides
  }
  publishFlowAgentAccessPort({
    ...(port.inspectView ? { inspect: () => port.inspectView ?? null } : {}),
    async run(raw) {
      port.runs.push(raw)
      return port.runReply
    },
    pause(query) {
      port.pauses.push(query)
      return port.taskView
    },
    stop(query) {
      port.stops.push(query)
      return port.taskView
    },
    async assertAgentScopeToolCalling(projectId, nodeId) {
      port.prechecks.push({ projectId, nodeId })
      if (port.precheckError) throw port.precheckError
    },
    // F8 收官：端口扩展了 build/review（本文件只测运行控制，这里保持最小桩）。
    async build() {
      return null
    },
    async review() {
      return null
    },
    async assertReviewToolCalling() {
      return undefined
    },
    // P0-2：运行控制入口会先读协作视图判断是否在人工等待；默认桩成"无人工等待"，
    // 人工门禁另有专门用例。
    collaboration() {
      return port.collaborationView
    },
    // C 组：返工影响预览（只读）走同一宿主端口。
    previewStageRework() {
      return port.previewImpact
    }
  })
  return port
}

function taskView(state: string): Record<string, unknown> {
  return {
    taskId: 'agent-task-1',
    state,
    waitKind: state === 'waiting' ? 'human' : null,
    waitRevision: 2,
    decisions: 1,
    tools: 3
  }
}

function call(operationId: string, input: unknown = {}, idempotencyKey?: string, clientId?: string, actorScope = 'c'.repeat(64)) {
  return service.dispatch({
    apiVersion: 1,
    operationVersion: 1,
    operationId,
    input,
    requestId: randomUUID(),
    expectedDataStoreId: service.dataStoreId,
    ...(clientId ? { clientId } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {})
  }, actorScope)
}

function write(operationId: string, input: unknown, idempotencyKey = key()) {
  return call(operationId, input, idempotencyKey)
}

function seedFlowTask(projectId: string, nodeId: string): void {
  // 表结构见 db-migrations：thread 主键 + snapshot/skills JSON 必填。
  getDb()
    .prepare(
      `INSERT INTO flow_agent_tasks
        (thread, project_id, task_id, agent_node_id, snapshot_json, skills_json, state)
       VALUES (?,?,?,?,?,?,?)`
    )
    .run('thread-1', projectId, 'agent-task-1', nodeId, '{}', '[]', 'running')
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'canvas-flow-run-test-'))
  process.env.CANVAS_DATA_DIR = directory
  active = null
  setGatewayEventSink({ emit: () => undefined })
  resetFlowAgentAccessPortForTest()
  service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(getDataDir(), 'agent-exports'),
    activeProjectId: () => active
  })
})

afterEach(() => {
  resetFlowAgentAccessPortForTest()
  closeDb()
  if (originalDirectory === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = originalDirectory
  rmSync(directory, { recursive: true, force: true })
})

describe('flowAgent 运行控制', () => {
  it('宿主端口未发布时如实拒绝（不降级成本地替身）', async () => {
    const project = createProject('运行-无宿主')
    active = project.id
    const response = await write('flowAgent.pause', {
      projectId: project.id,
      nodeId: 'shape:agent-1'
    })
    expect(response.status).toBe('failed')
    expect(response.error?.code).toBe('FLOW_AGENTS_UNAVAILABLE')
  })

  it('run 要求目标项目是当前活动画布（宿主需要渲染器交付命令）', async () => {
    const project = createProject('运行-非活动')
    const other = createProject('运行-另一个')
    active = other.id
    const port = publishFakePort()
    const response = await write('flowAgent.run', {
      projectId: project.id,
      nodeId: 'shape:agent-1',
      action: 'start'
    })
    expect(response.status).toBe('failed')
    expect(response.error?.code).toBe('ACTIVE_PROJECT_REQUIRED')
    expect(port.runs).toEqual([])
    expect(port.prechecks).toEqual([])
  })

  it.each(['cli', 'mcp-0123456789abcdef'])('start 保留 %s 来源，运行身份仍由 main 生成', async (clientId) => {
    const project = createProject('运行-启动')
    active = project.id
    const port = publishFakePort()
    const response = await call('flowAgent.run', {
      projectId: project.id,
      nodeId: 'shape:agent-1',
      action: 'start'
    }, key(), clientId)
    expect(response.status, JSON.stringify(response.error)).toBe('completed')
    expect(port.prechecks).toEqual([{ projectId: project.id, nodeId: 'shape:agent-1' }])
    expect(port.runs).toHaveLength(1)
    const raw = port.runs[0] as Record<string, unknown>
    expect(raw.action).toBe('start')
    expect(raw).toMatchObject({ runOrigin: 'external', externalClientId: clientId })
    // 外部没有传身份：三个 ID 都由 main 生成，且 request/trace 与本次 access 响应同源。
    expect(String(raw.requestId)).toMatch(/^[a-f0-9-]{36}$/)
    expect(String(raw.traceId)).toMatch(/^trace-[a-f0-9-]{36}$/)
    expect(String(raw.spanId)).toMatch(/^span-[a-f0-9-]{36}$/)
    expect(raw.requestId).toBe(response.requestId)
    expect(raw.traceId).toBe(response.traceId)
    const data = response.data as { task: { state: string }; refs: unknown[] }
    expect(data.task.state).toBe('running')
    expect(data.refs).toEqual([])
  })

  it.each(['cli', 'mcp-0123456789abcdef'])(
    '%s returns a strict task receipt for a coordinator material wait, without rerunning it',
    async (clientId) => {
      const project = createProject('协调器等待回执')
      active = project.id
      const input = { projectId: project.id, nodeId: 'shape:coordinator', action: 'start' }
      const task = {
        ...taskView('waiting'), waitReason: 'human', code: 'FLOW_CONTEXT_OVER_BUDGET',
        paused: false, children: [{ nodeId: 'shape:source', taskId: 'child-source', state: 'completed' }]
      }
      const port = publishFakePort({ runReply: { task, refs: [], outputs: {} } })
      const idem = key()
      const response = await call('flowAgent.run', input, idem, clientId)
      expect(response.status, JSON.stringify(response.error)).toBe('completed')
      expect(response.data).toMatchObject({ task })
      expect((await call('flowAgent.run', input, idem, clientId)).data).toEqual(response.data)
      expect(port.runs).toHaveLength(1)
      const { operationResponseSchema } = await import('../src/shared/agent-access/registry')
      const schema = operationResponseSchema('flowAgent.run')
      const data = response.data as Record<string, unknown>
      expect(schema.safeParse({ ...response, data: { ...data, task: { ...task, paused: true } } }).success).toBe(true)
      expect(schema.safeParse({ ...response, data: { ...data, task: { ...task, paused: 'false' } } }).success).toBe(false)
      expect(schema.safeParse({ ...response, data: { ...data, task: { ...task, internalPayload: {} } } }).success).toBe(false)
    }
  )

  it('预检失败时宿主 run 一次都不会被调用（付费路径不被触发）', async () => {
    const project = createProject('运行-预检失败')
    active = project.id
    const port = publishFakePort({
      precheckError: new AgentRuntimeError('AGENT_MODEL_TOOL_UNVERIFIED', 'model-capability')
    })
    const response = await write('flowAgent.run', {
      projectId: project.id,
      nodeId: 'shape:agent-1',
      action: 'start'
    })
    expect(response.status).toBe('failed')
    expect(response.error?.code).toBe('AGENT_MODEL_TOOL_UNVERIFIED')
    expect(port.runs).toEqual([])
    // 失败不留下任何任务：账本里没有这条 Agent 任务。
    const rows = getDb()
      .prepare('SELECT COUNT(*) AS n FROM flow_agent_tasks WHERE project_id=?')
      .get(project.id) as { n: number }
    expect(rows.n).toBe(0)
  })

  it('continue 必须携带观测到的任务与等待修订号（乐观并发）', async () => {
    const project = createProject('运行-继续')
    active = project.id
    const port = publishFakePort()
    const missing = await write('flowAgent.run', {
      projectId: project.id,
      nodeId: 'shape:agent-1',
      action: 'continue'
    })
    expect(missing.status).toBe('failed')
    expect(missing.error?.code).toBe('INVALID_INPUT')
    expect(port.runs).toEqual([])

    const ok = await write('flowAgent.run', {
      projectId: project.id,
      nodeId: 'shape:agent-1',
      action: 'continue',
      eventId: 'event-1',
      expectedTaskId: 'agent-task-1',
      expectedWaitRevision: 2
    })
    expect(ok.status, JSON.stringify(ok.error)).toBe('completed')
    const raw = port.runs[0] as Record<string, unknown>
    expect(raw.action).toBe('continue')
    expect(raw.expectedTaskId).toBe('agent-task-1')
    expect(raw.expectedWaitRevision).toBe(2)
  })

  // P0-2：外部不能凭 action=continue 把人工等待推过去；没有桌面确认时必须 fail-closed。
  it.each(['specialist', 'parent'] as const)('%s 外部继续人工等待需要桌面确认', async (kind) => {
    const project = createProject('运行-人工门')
    active = project.id
    const port = publishFakePort({
      ...(kind === 'parent'
        ? {
            collaborationView: null,
            inspectView: {
              taskId: 'agent-task-1',
              state: 'waiting',
              waitKind: 'human',
              waitRevision: 2,
              decisions: 1,
              tools: 1
            }
          }
        : { collaborationView: { task: taskView('waiting') } })
    })
    const response = await write('flowAgent.run', {
      projectId: project.id,
      nodeId: 'shape:agent-1',
      action: 'continue',
      eventId: 'event-human-1',
      expectedTaskId: 'agent-task-1',
      expectedWaitRevision: 2
    })
    expect(response.status).toBe('failed')
    expect(response.error?.code).toBe('DESKTOP_UNAVAILABLE')
    expect(port.runs).toEqual([])
    // 外部也不能自造"人已确认"的证据：该字段不在外部输入契约里，直接判输入非法。
    const forged = await write('flowAgent.run', {
      projectId: project.id,
      nodeId: 'shape:agent-1',
      action: 'continue',
      eventId: 'event-human-2',
      expectedTaskId: 'agent-task-1',
      expectedWaitRevision: 2,
      humanConfirmed: 'gui'
    })
    expect(forged.status).toBe('failed')
    expect(forged.error?.code).toBe('INVALID_INPUT')
    expect(port.runs).toEqual([])
  })

  // C 组：返工影响预览是只读外部门；未打开目标画布必须拒绝，正常时返回同源影响。
  it('C：返工影响预览只读且未打开目标画布时拒绝', async () => {
    const project = createProject('返工预览')
    const port = publishFakePort()
    active = null
    const denied = await write('flowStage.reworkPreview', {
      projectId: project.id,
      nodeId: 'shape:main',
      stageKey: 'write'
    })
    expect(denied.status).toBe('failed')
    expect(denied.error?.code).toBe('FLOW_PROJECT_INACTIVE')
    active = project.id
    const ok = await write('flowStage.reworkPreview', {
      projectId: project.id,
      nodeId: 'shape:main',
      stageKey: 'write'
    })
    expect(ok.status, JSON.stringify(ok.error)).toBe('completed')
    const impact = (ok.data as { impact: { stageKey: string; canRework: boolean } }).impact
    expect(impact.stageKey).toBe('write')
    expect(impact.canRework).toBe(true)
    // 只读：没有触发任何运行控制
    expect(port.runs).toEqual([])
  })

  it('存在活动 Agent 任务时 run/pause/stop 不被占用检查挡住，其他写入仍被挡住', async () => {
    const project = createProject('运行-占用豁免')
    active = project.id
    seedFlowTask(project.id, 'shape:agent-1')
    const port = publishFakePort()
    const run = await write('flowAgent.run', {
      projectId: project.id,
      nodeId: 'shape:agent-1',
      action: 'start'
    })
    expect(run.status, JSON.stringify(run.error)).toBe('completed')
    const pause = await write('flowAgent.pause', {
      projectId: project.id,
      nodeId: 'shape:agent-1'
    })
    expect(pause.status, JSON.stringify(pause.error)).toBe('completed')
    const stop = await write('flowAgent.stop', {
      projectId: project.id,
      nodeId: 'shape:agent-1'
    })
    expect(stop.status, JSON.stringify(stop.error)).toBe('completed')
    // 对照：同一个项目上的其他写入仍被活动任务占用挡住（豁免只对这三个操作生效）。
    const media = await write('media.import', {
      projectId: project.id,
      filePath: join(directory, 'nope.png')
    })
    expect(media.error?.code).toBe('RESOURCE_BUSY')
    expect(port.pauses).toHaveLength(1)
    expect(port.stops).toHaveLength(1)
  })

  it('pause/stop 对不存在的任务如实 NOT_FOUND，不编造空视图', async () => {
    const project = createProject('运行-无任务')
    active = project.id
    publishFakePort({ taskView: null })
    for (const operationId of ['flowAgent.pause', 'flowAgent.stop']) {
      const response = await write(operationId, { projectId: project.id, nodeId: 'shape:agent-1' })
      expect(response.status).toBe('failed')
      expect(response.error?.code).toBe('NOT_FOUND')
    }
  })

  it('pause/stop 可以作用于非活动画布上的既有任务（停止工作不应被切换画布挡住）', async () => {
    const project = createProject('运行-后台任务')
    const other = createProject('运行-前台画布')
    active = other.id
    const port = publishFakePort()
    const pause = await write('flowAgent.pause', {
      projectId: project.id,
      nodeId: 'shape:agent-1'
    })
    expect(pause.status, JSON.stringify(pause.error)).toBe('completed')
    expect(port.pauses[0]).toEqual({ projectId: project.id, nodeId: 'shape:agent-1' })
  })

  it('同一幂等键重放返回原回执，宿主只被调用一次', async () => {
    const project = createProject('运行-幂等')
    active = project.id
    const port = publishFakePort()
    const idempotencyKey = key()
    const first = await call(
      'flowAgent.run',
      { projectId: project.id, nodeId: 'shape:agent-1', action: 'start' },
      idempotencyKey
    )
    const replay = await call(
      'flowAgent.run',
      { projectId: project.id, nodeId: 'shape:agent-1', action: 'start' },
      idempotencyKey
    )
    expect(first.status).toBe('completed')
    expect(replay.status).toBe('completed')
    expect(replay.data).toEqual(first.data)
    expect(port.runs).toHaveLength(1)
  })

  it.each(['cli', 'mcp-0123456789abcdef'])(
    '%s 补料先预览确认，再把材料与可信确认转发给同一宿主',
    async (clientId) => {
      const project = createProject('运行-上下文补料')
      active = project.id
      const port = publishFakePort({
        collaborationView: {
          task: { ...taskView('waiting'), code: 'FLOW_CONTEXT_OVER_BUDGET' }
        }
      })
      const confirmations: Array<Record<string, unknown>> = []
      service = new LocalAccessService({
        instanceId: randomUUID(),
        appVersion: 'test',
        exportDirectory: join(getDataDir(), 'agent-exports'),
        activeProjectId: () => active,
        desktop: {
          async run() {
            throw new Error('unexpected desktop run')
          },
          async ask(input) {
            confirmations.push(input as Record<string, unknown>)
            return { authorized: true }
          }
        }
      })
      const response = await call('flowAgent.run', {
        projectId: project.id,
        nodeId: 'shape:agent-1',
        action: 'continue',
        eventId: 'event-material',
        expectedTaskId: 'agent-task-1',
        expectedWaitRevision: 2,
        contextMaterial: '人工精简后的材料'
      }, key(), clientId)
      expect(response.status, JSON.stringify(response.error)).toBe('completed')
      expect(confirmations).toHaveLength(1)
      expect(confirmations[0]).toMatchObject({
        action: 'confirm-sensitive',
        confirmText: '提交材料并继续'
      })
      expect(String(confirmations[0].confirmMessage)).toContain('人工精简后的材料')
      expect(port.runs).toHaveLength(1)
      expect(port.runs[0]).toMatchObject({
        action: 'continue',
        contextMaterial: '人工精简后的材料',
        humanConfirmed: 'desktop-confirm',
        runOrigin: 'external',
        externalClientId: clientId
      })
    }
  )

  it('补料被人拒绝时不转发材料或推进任务', async () => {
    const project = createProject('运行-补料拒绝')
    active = project.id
    const port = publishFakePort({
      collaborationView: {
        task: { ...taskView('waiting'), code: 'FLOW_CONTEXT_OVER_BUDGET' }
      }
    })
    service = new LocalAccessService({
      instanceId: randomUUID(),
      appVersion: 'test',
      exportDirectory: join(getDataDir(), 'agent-exports'),
      activeProjectId: () => active,
      desktop: {
        async run() {
          throw new Error('unexpected desktop run')
        },
        async ask() {
          return { authorized: false, code: 'HUMAN_DENIED' }
        }
      }
    })
    const response = await write('flowAgent.run', {
      projectId: project.id,
      nodeId: 'shape:agent-1',
      action: 'continue',
      eventId: 'event-material-denied',
      expectedTaskId: 'agent-task-1',
      expectedWaitRevision: 2,
      contextMaterial: '不应生效的材料'
    })
    expect(response.status).toBe('failed')
    expect(response.error?.code).toBe('HUMAN_DENIED')
    expect(port.runs).toEqual([])
  })
})

it('A-01: matching in-flight controls reach the host once and cannot unlock competing writes', async () => {
  const p = createProject('controls')
  active = p.id
  const q = { projectId: p.id, nodeId: 'shape:agent-1' }
  const wait = Promise.withResolvers<unknown>()
  const port = publishFakePort({
    runReply: wait.promise,
    inspectView: {
      taskId: 'agent-task-1',
      state: 'running',
      waitKind: null,
      waitRevision: 2,
      decisions: 1,
      tools: 1
    }
  })
  const run = write('flowAgent.run', { ...q, action: 'start' })
  await Promise.resolve()
  await Promise.resolve()
  expect(port.runs).toHaveLength(1)
  const stale = await write('flowAgent.stop', { ...q, expectedTaskId: 'old' })
  expect(stale.error?.code).toBe('RESUME_CONFLICT')
  expect(port.stops).toHaveLength(0)
  const blocked = await write('flowAgent.pause', { ...q, nodeId: 'shape:other' })
  expect(blocked.error?.code).toBe('RESOURCE_BUSY')
  const same = key()
  const pause = await write('flowAgent.pause', q)
  const expected = { ...q, expectedTaskId: 'agent-task-1' }
  const stop = await write('flowAgent.stop', expected, same)
  const replay = await write('flowAgent.stop', expected, same)
  expect([pause.status, stop.status, replay.status]).toEqual([
    'completed',
    'completed',
    'completed'
  ])
  expect(port.pauses).toEqual([q])
  expect(port.stops).toEqual([q])
  expect((await write('flowAgent.run', { ...q, action: 'start' })).error?.code).toBe(
    'RESOURCE_BUSY'
  )
  wait.resolve({ task: taskView('cancelled'), refs: [], outputs: {} })
  expect((await run).status).toBe('completed')
  expect((await write('flowAgent.run', { ...q, action: 'start' })).status).toBe('completed')
  expect(port.runs).toHaveLength(2)
})

  it('独立任务已持久化决定，只消费精确等待回执，不再要求重复确认', async () => {
    const project = createProject('已提交决定')
    active = project.id
    const gateId = 'sha256:' + 'a'.repeat(64)
    const task = { ...taskView('waiting'), humanGate: { gateId }, humanDecisionPending: {
      gateId, action: 'approve', taskId: 'agent-task-1', waitRevision: 2, state: 'pending-resume'
    } }
    const port = publishFakePort({ collaborationView: { task } })
    const input = { projectId: project.id, nodeId: 'shape:agent-1', action: 'continue',
      eventId: 'event-signed', expectedTaskId: 'agent-task-1', expectedWaitRevision: 2 }
    const response = await write('flowAgent.run', input)
    expect(response.status, JSON.stringify(response.error)).toBe('completed')
    expect(port.runs).toHaveLength(1)
    expect(port.runs[0]).toMatchObject({ action: 'continue', expectedTaskId: 'agent-task-1', expectedWaitRevision: 2 })
    expect(port.runs[0]).not.toHaveProperty('humanConfirmed')
    const stale = await write('flowAgent.run', { ...input, eventId: 'event-stale', expectedWaitRevision: 1 })
    expect(stale.status).toBe('failed')
    expect(port.runs).toHaveLength(1)
  })

it.each([1, 2, 64, 65, 128, 129])(
  'A-15: keep the exact ordered set of %i references or reject it',
  async (count) => {
    const { agentReplyOutputProjection, agentOutputSetMatchesAssets } =
      await import('../src/shared/agent-flow/agent-outputs')
    const { CoordinationDecisionSchema } = await import('../src/shared/agent-flow/coordination')
    const p = createProject('outputs')
    active = p.id
    const refs = Array.from({ length: count }, (_, i) => ({
      assetId: 'a' + i,
      versionId: 'v' + i,
      sourceNodeId: 'node' + i,
      sourcePortId: 'out-text'
    }))
    const values = refs.map((_, i) => ({ kind: 'text' as const, text: 'text' + i }))
    const outputs = agentReplyOutputProjection(refs, values)
    expect(CoordinationDecisionSchema.safeParse({ kind: 'finish', outputs: refs }).success).toBe(
      count <= 128
    )
    publishFakePort({ runReply: { task: taskView('completed'), refs, outputs } })
    const result = await write('flowAgent.run', {
      projectId: p.id,
      nodeId: 'shape:agent-1',
      action: 'start'
    })
    if (count > 128) {
      expect(result.error?.code).toBe('FLOW_AGENT_REPLY_INVALID')
      expect(result.data).toBeUndefined()
    } else {
      expect(result.status).toBe('completed')
      const data = result.data as { refs: typeof refs; outputs: typeof outputs }
      expect(data.refs).toEqual(refs)
      expect(data.outputs).toEqual(outputs)
      if (count > 1)
        expect(agentOutputSetMatchesAssets(data.outputs['out-json'], data.refs, values)).toBe(true)
    }
  }
)

it.each(['cli','mcp-0123456789abcdef'])('H04 %s replay before preflight, with exact actor scope and project',async clientId=>{
  const p=createProject('fixture adoption receipt'),other=createProject('wrong project')
  active=p.id
  const task={...(taskView('waiting') as unknown as import('../src/shared/agent-flow/desktop-tasks').FlowAgentView),code:'HUMAN_ADOPTION_REQUIRED'}
  const previewCalls:unknown[]=[],runs:unknown[]=[],asks:unknown[]=[]
  const refs=[0,1].map(i=>({assetId:'a'+i,versionId:'v'+i,sourceNodeId:'shape:child',sourcePortId:'out-'+i}))
  const oldTask={...task,state:'completed' as const,waitKind:null,waitRevision:3}
  const history={task:oldTask,refs,outputs:{'out-text':{kind:'text' as const,text:'fixture'}}}
  let prior:import('../src/shared/agent-flow/desktop-tasks').FlowAgentRun|undefined,preflights=0
  const {coordinationResumeDigest}=await import('../src/main/agent-flow/coordination-policy')
  service=new LocalAccessService({instanceId:randomUUID(),appVersion:'fixture',exportDirectory:join(getDataDir(),'agent-exports'),
    activeProjectId:()=>active,desktop:{run:async()=>{throw Error('unexpected run')},ask:async data=>{asks.push(data);return {authorized:true}}}})
  publishFlowAgentAccessPort({
    assertAgentScopeToolCalling:async()=>{preflights++;if(prior)throw Error('must replay first')},
    continuationReceipt:(input)=>{
      if(!prior||input.eventId!==prior.eventId)return null
      if(coordinationResumeDigest(input)!==coordinationResumeDigest(prior))throw new AgentRuntimeError('RESUME_CONFLICT','receipt')
      return {...history,historicalReplay:true}
    },
    inspect:()=>task,previewAdoption:(input)=>{
      previewCalls.push(input)
      return {digest:'b'.repeat(64),binding:{projectId:p.id,coordinatorNodeId:'shape:coordinator',parentTaskId:task.taskId,
        childNodeId:'shape:child',childTaskId:'child-task',waitRevision:2,round:1,reworkRound:0,scopeRevision:'fixture',
        candidates:refs.map(ref=>({ref,digest:'digest'})),downstream:['shape:next']},
        values:[{kind:'text',text:'exact first candidate'},{kind:'json',data:{second:'exact second candidate'}}]}
    },
    run:async input=>{runs.push(input);prior=input as typeof prior;return history}
  } as import('../src/main/agent-access/flow-bridge').FlowAgentAccessPort)
  const input={projectId:p.id,nodeId:'shape:coordinator',action:'continue',eventId:'fixture-event',
    expectedTaskId:task.taskId,expectedWaitRevision:2}
  const idem=key(),scope='a'.repeat(64)
  const first=await call('flowAgent.run',input,idem,clientId,scope)
  expect(first.status,JSON.stringify(first.error)).toBe('completed')
  expect(asks).toHaveLength(1);expect(JSON.stringify(asks[0])).toContain('exact first candidate')
  expect(JSON.stringify(asks[0])).toContain('exact second candidate')
  const original=first.data as Record<string,unknown>
  for(const newKey of [idem,key()])expect((await call('flowAgent.run',input,newKey,clientId,scope)).data)
    .toEqual({...original,historicalReplay:true})
  expect((await call('flowAgent.run',input,idem,clientId,'d'.repeat(64))).error?.code).toBe('IDEMPOTENCY_CONFLICT')
  expect((await call('flowAgent.run',input,key(),clientId,'d'.repeat(64))).error?.code).toBe('RESUME_CONFLICT')
  expect((await call('flowAgent.run',{...input,expectedWaitRevision:3},key(),clientId,scope)).error?.code).toBe('RESUME_CONFLICT')
  active=other.id
  expect((await call('flowAgent.run',input,idem,clientId,scope)).error?.code).toBe('ACTIVE_PROJECT_REQUIRED')
  expect(runs).toHaveLength(1);expect(asks).toHaveLength(1);expect(previewCalls).toHaveLength(1);expect(preflights).toBe(1)
})
