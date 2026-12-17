// F8 收官：协作事件写入（flowAgent.cooperate）验收。
//
// 断言重点：
// 1) 必须经 flow-bridge 发布的**同一个宿主实例**执行（未发布时如实 FLOW_AGENTS_UNAVAILABLE）；
// 2) 独立 origin 信封带 external clientId，与人工输入可区分；
// 3) discuss/revise 会真实调用模型，必须先过工具调用预检（预检失败不能发出任何协作事件）；
// 4) 输入用与 IPC 完全相同的 Schema 校验（含 refs 去重），外部不能绕过。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { closeDb, getDataDir, getDb } from '../src/main/store/db'
import { createProject, saveProject, openProject } from '../src/main/store/projects.repo'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { LocalAccessService } from '../src/main/agent-access/service'
import {
  publishFlowAgentAccessPort,
  resetFlowAgentAccessPortForTest,
  type FlowAgentAccessPort
} from '../src/main/agent-access/flow-bridge'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { AgentRuntimeError } from '../src/shared/agent-flow/runtime-contracts'
import type { CanvasNode } from '../src/shared/types'

let directory: string
let service: LocalAccessService
let active: string | null
// BL-01：人工决定（submit / accepted=true）需人在 GUI 允许；默认允许，个别用例改为拒绝。
let asks: Array<Record<string, unknown>>
let askAuthorized: boolean
const originalDirectory = process.env.CANVAS_DATA_DIR
const key = () => `${Date.now()}:${randomUUID()}`

function textNode(id: string): CanvasNode {
  return {
    id: `shape:${id}`,
    type: 'agent',
    contractVersion: 1,
    title: 'Agent 节点',
    x: 0,
    y: 0,
    w: 340,
    h: 260,
    ports: [],
    params: { config: '{}' },
    content: { kind: 'text', text: '' },
    exec: { status: 'idle' },
    meta: { source: 'input', createdAt: 1 }
  }
}

function write(operationId: string, input: unknown) {
  return service.dispatch({
    apiVersion: 1,
    operationVersion: 1,
    operationId,
    input,
    requestId: randomUUID(),
    expectedDataStoreId: service.dataStoreId,
    idempotencyKey: key()
  })
}

const view = {
  task: {
    taskId: 'task-1',
    state: 'waiting' as const,
    waitKind: 'human' as const,
    waitRevision: 1,
    decisions: 0,
    tools: 0
  },
  goal: '目标',
  revision: 2,
  messages: [{ eventId: 'event-1', kind: 'note', text: '外部备注' }],
  inputs: [],
  candidates: []
}

function stubPort(overrides: Partial<FlowAgentAccessPort> = {}) {
  const cooperate = vi.fn(async () => view)
  const assertAgentScopeToolCalling = vi.fn(async () => undefined)
  const port: FlowAgentAccessPort = {
    run: vi.fn(async () => view),
    pause: vi.fn(() => view),
    stop: vi.fn(() => view),
    assertAgentScopeToolCalling,
    build: vi.fn(async () => ({})),
    review: vi.fn(async () => ({})),
    assertReviewToolCalling: vi.fn(async () => undefined),
    cooperate,
    // 协作前会先读一次现有任务：默认有任务，缺任务场景由用例覆盖。
    collaboration: vi.fn(() => view),
    ...overrides
  }
  publishFlowAgentAccessPort(port)
  return { port, cooperate, assertAgentScopeToolCalling }
}

const baseCollaboration = {
  taskId: 'task-1',
  waitRevision: 1,
  revision: 2,
  eventId: 'evt-external-1',
  text: '外部备注',
  accepted: true
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'canvas-cooperate-test-'))
  process.env.CANVAS_DATA_DIR = directory
  active = null
  asks = []
  askAuthorized = true
  setGatewayEventSink({ emit: () => undefined })
  service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(getDataDir(), 'agent-exports'),
    activeProjectId: () => active,
    desktop: {
      async run() {
        throw new Error('cooperate must not use the desktop write slot')
      },
      async ask(input) {
        asks.push(input as Record<string, unknown>)
        return { authorized: askAuthorized }
      }
    }
  })
})

afterEach(() => {
  resetFlowAgentAccessPortForTest()
  closeDb()
  vi.restoreAllMocks()
  if (originalDirectory === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = originalDirectory
  rmSync(directory, { recursive: true, force: true })
})

function seedProject(): string {
  const project = createProject('协作')
  saveProject({ id: project.id, graph: { nodes: [textNode('agent')], edges: [], groups: [] } })
  active = project.id
  return project.id
}

describe('external scoped discussion versioning', () => {
  const stamp = {
    protocol: 'scoped-v2' as const,
    planHash: 'sha256:' + 'a'.repeat(64),
    definitionRevision: 'sha256:' + 'b'.repeat(64),
    round: 3
  }
  const discussionContext = {
    ...stamp,
    state: 'ready' as const,
    requestBudgetBytes: 8192,
    events: [{ eventId: 'event-1', bytes: 8 }]
  }
  const query = (projectId: string, scoped = true) =>
    service.dispatch({
      apiVersion: 1,
      operationVersion: 1,
      operationId: 'flowAgent.collaboration',
      input: {
        projectId,
        nodeId: 'shape:agent',
        ...(scoped ? { discussionProtocol: 'scoped-v2' } : {})
      },
      requestId: randomUUID(),
      expectedDataStoreId: service.dataStoreId
    })

  it('uses the authoritative published host for opt-in metadata rather than a new observer', async () => {
    const id = seedProject()
    expect((await query(id)).error?.code).toBe('FLOW_AGENTS_UNAVAILABLE')
    const collaboration = vi.fn(() => ({ ...view, discussionContext }))
    stubPort({ collaboration })
    const result = await query(id)
    expect(result.status, JSON.stringify(result.error)).toBe('completed')
    expect(result.data).toMatchObject({ discussionContext })
    expect(collaboration).toHaveBeenCalledWith({ projectId: id, nodeId: 'shape:agent' })
  })

  it('forwards only opt-in selection and never adds a field to an old cooperation response', async () => {
    const projectId = seedProject()
    const scopedView = { ...view, discussionContext }
    const cooperate = vi.fn(async (_raw: unknown) => scopedView)
    const preflight = vi.fn(async () => undefined)
    stubPort({
      collaboration: () => scopedView,
      cooperate,
      assertAgentScopeToolCalling: preflight
    })
    const input = {
      projectId, nodeId: 'shape:agent', taskId: 'task-1', waitRevision: 1,
      revision: 2, eventId: 'legacy-client', action: 'discuss', text: '只讨论当前问题'
    }
    const old = await write('flowAgent.cooperate', input)
    expect(old.status, JSON.stringify(old.error)).toBe('completed')
    expect(old.data).not.toHaveProperty('discussionContext')
    expect(cooperate.mock.calls[0]?.[0]).toEqual({
      input, origin: { kind: 'external', clientId: 'cli' }
    })
    const selection = { ...stamp, eventIds: ['event-1'] }
    const scoped = await write('flowAgent.cooperate', {
      ...input, eventId: 'explicit-selection', discussionSelection: selection
    })
    expect(scoped.status, JSON.stringify(scoped.error)).toBe('completed')
    expect(scoped.data).toMatchObject({ discussionContext })
    expect(cooperate.mock.calls[1]?.[0]).toMatchObject({
      input: { discussionSelection: selection, action: 'discuss' },
      origin: { kind: 'external', clientId: 'cli' }
    })
    const forged = await write('flowAgent.cooperate', {
      ...input, eventId: 'forged-adoption', discussionSelection: selection, accepted: true
    })
    expect(forged.status).toBe('failed')
    expect(forged.error?.code).toBe('AGENT_INPUT_INVALID')
    expect(asks).toHaveLength(0)
    expect(preflight).toHaveBeenCalledTimes(2)
    expect(cooperate).toHaveBeenCalledTimes(2)
  })
})

describe('flowAgent.cooperate', () => {
  it('宿主未发布时如实拒绝（不降级成本地替身）', async () => {
    const projectId = seedProject()
    resetFlowAgentAccessPortForTest()
    const response = await write('flowAgent.cooperate', {
      projectId,
      nodeId: 'shape:agent',
      action: 'note',
      ...baseCollaboration
    })
    expect(response.status).toBe('failed')
    expect(response.error?.code).toBe('FLOW_AGENTS_UNAVAILABLE')
  })

  it('note 事件不触发模型预检，且落库时带 actor=external', async () => {
    const projectId = seedProject()
    const { cooperate, assertAgentScopeToolCalling } = stubPort()
    const response = await write('flowAgent.cooperate', {
      projectId,
      nodeId: 'shape:agent',
      action: 'note',
      ...baseCollaboration
    })
    expect(response.status, JSON.stringify(response.error)).toBe('completed')
    expect(assertAgentScopeToolCalling).not.toHaveBeenCalled()
    expect(cooperate).toHaveBeenCalledTimes(1)
    // 来源独立于 strict 业务输入；外部写入必须可区分于人工输入。
    const forwarded = cooperate.mock.calls[0][0] as {
      input?: { action?: string }
      origin?: { kind?: string; clientId?: string }
    }
    expect(forwarded.input).toMatchObject({ action: 'note' })
    expect(forwarded.origin).toEqual({ kind: 'external', clientId: 'cli' })
    expect((response.data as { revision: number }).revision).toBe(2)
  })

  it('discuss/revise 会真实调用模型，必须先过工具调用预检', async () => {
    const projectId = seedProject()
    const { assertAgentScopeToolCalling, cooperate } = stubPort()
    const discuss = await write('flowAgent.cooperate', {
      projectId,
      nodeId: 'shape:agent',
      action: 'discuss',
      ...baseCollaboration
    })
    expect(discuss.status, JSON.stringify(discuss.error)).toBe('completed')
    expect(assertAgentScopeToolCalling).toHaveBeenCalledWith(projectId, 'shape:agent')
    expect(cooperate).toHaveBeenCalledTimes(1)

    const revise = await write('flowAgent.cooperate', {
      projectId,
      nodeId: 'shape:agent',
      action: 'revise',
      ...baseCollaboration
    })
    expect(revise.status).toBe('completed')
    expect(assertAgentScopeToolCalling).toHaveBeenCalledTimes(2)
  })

  it('预检失败时不写任何协作事件（付费路径第一道闸门）', async () => {
    const projectId = seedProject()
    const { cooperate } = stubPort({
      assertAgentScopeToolCalling: vi.fn(async () => {
        // 真实预检抛的是 AgentRuntimeError（带 phase），映射为可判定的失败，
        // 而不是"未知结果"——因为此时还没写任何协作事件。
        throw new AgentRuntimeError('TOOL_CALLING_UNVERIFIED', 'validate')
      })
    })
    const response = await write('flowAgent.cooperate', {
      projectId,
      nodeId: 'shape:agent',
      action: 'discuss',
      ...baseCollaboration
    })
    expect(response.status).toBe('failed')
    expect(response.error?.code).toBe('TOOL_CALLING_UNVERIFIED')
    expect(cooperate).not.toHaveBeenCalled()
  })

  it('非法 action 与重复的 selectedOutputs 被同一 Schema 拒绝', async () => {
    const projectId = seedProject()
    stubPort()
    const badAction = await write('flowAgent.cooperate', {
      projectId,
      nodeId: 'shape:agent',
      action: 'approve',
      ...baseCollaboration
    })
    expect(badAction.error?.code).toBe('INVALID_INPUT')

    const ref = { assetId: 'a1', versionId: 'v1', sourceNodeId: 'shape:n', sourcePortId: 'p1' }
    const duplicated = await write('flowAgent.cooperate', {
      projectId,
      nodeId: 'shape:agent',
      action: 'submit',
      ...baseCollaboration,
      selectedOutputs: [ref, ref]
    })
    expect(duplicated.status).toBe('failed')
    expect(duplicated.error?.code).toBe('AGENT_INPUT_INVALID')
  })

  it('宿主回执缺任务视图时如实报错，不伪造成功', async () => {
    const projectId = seedProject()
    stubPort({ cooperate: vi.fn(async () => ({ task: null })) as never })
    const response = await write('flowAgent.cooperate', {
      projectId,
      nodeId: 'shape:agent',
      action: 'note',
      ...baseCollaboration
    })
    expect(response.status).toBe('failed')
    expect(response.error?.code).toBe('FLOW_AGENT_REPLY_INVALID')
  })

  it('节点没有持久化任务时给稳定码 AGENT_TASK_MISSING（不再是 unknown）', async () => {
    const projectId = seedProject()
    const { cooperate } = stubPort({ collaboration: vi.fn(() => null) as never })
    const response = await write('flowAgent.cooperate', {
      projectId,
      nodeId: 'shape:agent',
      action: 'note',
      ...baseCollaboration
    })
    expect(response.status).toBe('failed')
    expect(response.error?.code).toBe('AGENT_TASK_MISSING')
    // 关键：没有任务时不得写入任何协作事件
    expect(cooperate).not.toHaveBeenCalled()
  })

  it('BL-01：采纳意见（accepted=true）须人在 GUI 允许；确认框说明了节点与内容', async () => {
    const projectId = seedProject()
    const { cooperate } = stubPort()
    const response = await write('flowAgent.cooperate', {
      projectId,
      nodeId: 'shape:agent',
      action: 'note',
      ...baseCollaboration
    })
    expect(response.status, JSON.stringify(response.error)).toBe('completed')
    expect(asks).toHaveLength(1)
    expect(asks[0]).toMatchObject({ action: 'confirm-sensitive', projectId })
    expect(String(asks[0].confirmMessage)).toContain('Agent 节点')
    expect(String(asks[0].confirmMessage)).toContain('外部备注')
    expect(cooperate).toHaveBeenCalledTimes(1)
  })

  it('BL-01：人拒绝时 HUMAN_DENIED，且不写任何协作事件', async () => {
    const projectId = seedProject()
    const { cooperate } = stubPort()
    askAuthorized = false
    const response = await write('flowAgent.cooperate', {
      projectId,
      nodeId: 'shape:agent',
      action: 'submit',
      ...baseCollaboration
    })
    expect(response.status).toBe('failed')
    expect(response.error?.code).toBe('HUMAN_DENIED')
    expect(cooperate).not.toHaveBeenCalled()
  })

  it('BL-01：普通交流（note 未采纳）不打扰人', async () => {
    const projectId = seedProject()
    const { cooperate } = stubPort()
    const response = await write('flowAgent.cooperate', {
      projectId,
      nodeId: 'shape:agent',
      action: 'note',
      ...baseCollaboration,
      accepted: false
    })
    expect(response.status, JSON.stringify(response.error)).toBe('completed')
    expect(asks).toHaveLength(0)
    expect(cooperate).toHaveBeenCalledTimes(1)
  })

  it('BL-01：没有桌面可确认时人工决定如实 DESKTOP_UNAVAILABLE（不放行）', async () => {
    const projectId = seedProject()
    const { cooperate } = stubPort()
    service = new LocalAccessService({
      instanceId: randomUUID(),
      appVersion: 'test',
      exportDirectory: join(getDataDir(), 'agent-exports'),
      activeProjectId: () => active
    })
    const response = await write('flowAgent.cooperate', {
      projectId,
      nodeId: 'shape:agent',
      action: 'submit',
      ...baseCollaboration
    })
    expect(response.status).toBe('failed')
    expect(response.error?.code).toBe('DESKTOP_UNAVAILABLE')
    expect(cooperate).not.toHaveBeenCalled()
  })
  it('明示决定作用域：外部改稿须展示同一 V1 与 V2，桌面拒绝不得写协作事件', async () => {
    const projectId = seedProject()
    const source = new FlowAssetStore(getDb(), openProject).submitSearchResult({
      projectId, agentNodeId: 'shape:agent', submissionId: 'synthetic-v1', data: { script: '原始 V1' }
    }).ref
    const gateId = 'sha256:' + 'c'.repeat(64)
    const gated = { ...view, candidates: [source], task: { ...view.task, humanGate: {
      gateId, roleId: 'owner', taskId: view.task.taskId, waitRevision: 1,
      allowed: ['approve','edit','reject','respond'], candidates: [source], proposalRefs: [source], purpose: 'adoption'
    } } }
    const { cooperate } = stubPort({ collaboration: () => gated })
    askAuthorized = false
    const input = { ...baseCollaboration, projectId, nodeId: 'shape:agent', action: 'submit',
      decision: 'edit', gateId, selectedOutputs: [source], editedOutput: { kind: 'json', data: {script: '人工 V2'} }}
    const rejected = await write('flowAgent.cooperate', input)
    expect(rejected.status, JSON.stringify(rejected.error)).toBe('failed')
    expect(rejected.error?.code).toBe('HUMAN_DENIED')
    expect(String(asks[0]?.confirmMessage)).toContain('原始 V1')
    expect(String(asks[0]?.confirmMessage)).toContain('人工 V2')
    expect(cooperate).not.toHaveBeenCalled()
    askAuthorized = true
    const allowed = await write('flowAgent.cooperate', { ...input, eventId: 'evt-explicit-ok' })
    expect(allowed.status, JSON.stringify(allowed.error)).toBe('completed')
    expect(cooperate.mock.calls[0]?.[0]).toMatchObject({ input: { decision: 'edit', gateId, editedOutput: input.editedOutput, selectedOutputs: [source] } })
  })

  it('过期门、超长预览及不合法动作不得弹出含糊确认或转发给宿主', async () => {
    const projectId = seedProject()
    const gateId = 'sha256:' + 'd'.repeat(64)
    const gated = { ...view, task: { ...view.task, humanGate: {
      gateId, roleId: 'owner', taskId: view.task.taskId, waitRevision: 1, allowed: ['respond'],
      candidates: [], proposalRefs: [], purpose: 'discussion'
    } } }
    const { cooperate } = stubPort({ collaboration: () => gated })
    const input = { ...baseCollaboration, projectId, nodeId: 'shape:agent', action: 'submit',
      decision: 'respond', gateId, accepted: false, text: '补充想法' }
    for (const variant of [
      { ...input, gateId: 'sha256:' + 'e'.repeat(64) },
      { ...input, decision: 'reject' },
      { ...input, text: '长'.repeat(1001) }
    ]) {
      const result = await write('flowAgent.cooperate', variant)
      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('AGENT_INPUT_INVALID')
    }
    expect(asks).toHaveLength(0)
    expect(cooperate).not.toHaveBeenCalled()
    const allowed = await write('flowAgent.cooperate', { ...input, eventId: 'evt-scoped-response' })
    expect(allowed.status, JSON.stringify(allowed.error)).toBe('completed')
    expect(String(asks[0]?.confirmMessage)).toContain('不采用')
    expect(cooperate.mock.calls[0]?.[0]).toMatchObject({ input: { decision: 'respond', accepted: false, gateId } })
  })

})
