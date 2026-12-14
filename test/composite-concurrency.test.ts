// @vitest-environment jsdom
// SQLite and application scheduler are real; only protocol transport and model are local fixtures.
import { beforeAll, beforeEach, afterEach, it, expect, vi } from 'vitest'
import Database from 'better-sqlite3'
import { LocalAccessService } from '../src/main/agent-access/service'
import {
  countCompositeRetries,
  reserveCompositeRun,
  settleCompositeReservation
} from '../src/main/store/composite-run.repo'
import { serializeCompositeInputEntries } from '@shared/engine/composite-run-contract'
import { resolve } from 'node:path'
const fixture = vi.hoisted(() => ({ db: null as unknown as Database.Database }))
vi.mock('../src/main/store/db', () => ({
  getDb: () => fixture.db,
  getSetting: () => null,
  setSetting: () => {}
}))
import { migrateDatabase } from '../src/main/store/db-migrations'
import { publishCompositeVersion } from '../src/main/store/composite.repo'
import {
  createCompositeRun,
  beginCompositeResume,
  waitCompositeRun,
  finishCompositeRun,
  getCompositeRun,
  recordCompositeRunStep,
  settleInterruptedCompositeRuns,
  recordCompositeStepOutput,
  getCompositeStepOutputs
} from '../src/main/store/composite-run.repo'
import {
  openCompositeRunWait,
  satisfyCompositeRunWait
} from '../src/main/store/composite-run-wait.repo'
import {
  executeCompositeHeadlessOp,
  executeCompositeRunResumeOp
} from '../src/main/agent-access/composite-run-ops'
import { handleHeadlessCompositeExecute } from '@renderer/composite/headless-execute'
import { DesktopAccessError } from '../src/main/agent-access/desktop'
import { registerAllNodeTypes } from './helpers/registerNodes'
import {
  approveAllConfirms,
  bindSaveCoordinator,
  installWindowApi,
  resetEnginePhase,
  stubProviders,
  fullModelCatalogApi
} from './helpers/flowHarness'
import { validateCompositePublication } from '@shared/composite/validate'
const delay = (ms = 0) => new Promise((r) => setTimeout(r, ms))
async function until(pred: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (pred()) return
    await delay(5)
  }
  throw Error('timeout')
}
function defer() {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}
const cleanups: Array<() => void> = []
beforeAll(() => {
  registerAllNodeTypes()
  bindSaveCoordinator()
})
beforeEach(() => {
  fixture.db = new Database(':memory:')
  migrateDatabase(fixture.db)
  resetEnginePhase()
  cleanups.push(approveAllConfirms())
})
afterEach(() => {
  while (cleanups.length) cleanups.pop()()
  fixture.db.close()
})
const out = {
  id: 'out-text',
  name: '输出',
  dir: 'out',
  type: 'text',
  required: false,
  cardinality: 'one'
}
const inp = {
  id: 'in-text',
  name: '输入',
  dir: 'in',
  type: 'text',
  required: false,
  cardinality: 'many'
}
const manifest: any = {
  schemaVersion: 1,
  runtimeVersion: 2,
  capabilityId: 'two-way-approval',
  version: '1.0',
  name: '并行审核',
  inputs: [
    {
      id: 'prompt',
      label: '材料',
      type: 'text',
      required: true,
      cardinality: 'many',
      targets: [{ nodeId: 'ai', portId: 'in-text' }]
    }
  ],
  outputs: ['ai', 'human'].map((id) => ({
    id,
    label: id,
    type: 'text',
    required: true,
    cardinality: 'one',
    source: { nodeId: id, portId: 'out-text' }
  })),
  graph: {
    nodes: [
      {
        id: 'ai',
        nodeType: 'ai-process',
        contractVersion: 1,
        title: 'AI',
        dx: 0,
        dy: 0,
        w: 340,
        h: 260,
        ports: [inp, out]
      },
      {
        id: 'human',
        nodeType: 'human-task',
        contractVersion: 1,
        title: '人工',
        dx: 0,
        dy: 300,
        w: 340,
        h: 260,
        ports: [out],
        config: JSON.stringify({ schemaVersion: 1, outputType: 'text' })
      }
    ],
    edges: []
  },
  dependencies: ['ai-process', 'human-task'].map((id) => ({
    id,
    kind: 'node',
    contractVersion: 1
  })),
  executionPolicy: {
    requiresManualGate: true,
    waitForInput: true,
    maxConcurrency: 2,
    onBranchFailure: 'continue'
  }
}
const rawInputs = ['AAA', 'BBB'].map((text) => ({
  portId: 'in-prompt',
  value: { kind: 'text', text }
}))
function makeHarness(hold: ReturnType<typeof defer>, start: 'ok' | 'reject' | 'drop' = 'ok') {
  const events: any[] = [],
    starts: any[] = [],
    launches: any[] = [],
    handshakes: any[] = [],
    outcomes: any[] = []
  const listeners = new Set<any>()
  const gateway: any = {
    listProviders: async () => ({ ok: true, data: stubProviders() }),
    onEvent: (cb: any) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    chatCancel: async () => ({ ok: true }),
    chatStart: async (input: any) => {
      starts.push(input.messages[0].content)
      const index = starts.length,
        taskId = 'audit-model-' + index
      if (index === 1) await hold.promise
      setTimeout(() => {
        for (const cb of listeners) {
          cb({ kind: 'chat-delta', taskId, text: 'model-result-' + index })
          cb({ kind: 'chat-done', taskId })
        }
      }, 0)
      return { ok: true, data: { taskId } }
    }
  }
  const api = {
    runStart: (p: any) => (p.resume ? beginCompositeResume(p) : createCompositeRun(p)),
    runStep: recordCompositeRunStep,
    runStepOutput: recordCompositeStepOutput,
    runFinish: finishCompositeRun,
    runWait: (p: any) =>
      fixture.db
        .transaction(() => {
          if (!waitCompositeRun(p)) return false
          openCompositeRunWait({
            runId: p.runId,
            requestId: p.runId + ':' + p.stepKey,
            kind: 'human',
            stepKey: p.stepKey,
            fields: []
          })
          return true
        })
        .immediate()
  }
  const composite = Object.fromEntries(
    Object.entries(api).map(([op, fn]) => [
      op,
      async (p: any) => {
        if (op === 'runStart' && start === 'reject')
          return { ok: false, error: { code: 'REJECTED' } }
        const data = fn(p)
        if (op === 'runStart' && start === 'drop') throw new Error('dropped runStart receipt')
        events.push([op, p.stepKey ?? p.nodeId, p.status ?? (p.resume ? 'resume' : '-'), !!data])
        return { ok: true, data }
      }
    ])
  )
  // 仅替代桌面消息传输；App 实际使用的受理函数负责回执、分组和领取执行代。
  const pending = new Map<string, (reply: any) => void>()
  const replies: any[] = []
  cleanups.push(
    installWindowApi({
      gateway,
      composite,
      ...fullModelCatalogApi(),
      replyLocalAgentDesktop(reply: any) {
        replies.push(reply)
        pending.get(reply.requestId)?.(reply)
        pending.delete(reply.requestId)
      }
    })
  )
  const desktop = {
    run: async (r: any) => {
      handshakes.push(r)
      const requestId = crypto.randomUUID()
      const receipt = new Promise<any>((resolve) => pending.set(requestId, resolve))
      launches.push(
        handleHeadlessCompositeExecute({ ...r, requestId, expiresAt: Date.now() + 10000 }).then(
          (x) => {
            outcomes.push(x)
            return x
          }
        )
      )
      const message = await receipt
      if (!message.ok) throw new DesktopAccessError(message.errorCode, !message.validated)
      return { graphVersion: message.graphVersion }
    },
    ask: async () => ({ authorized: false })
  }
  return {
    ctx: { activeProjectId: () => null, desktop },
    events,
    starts,
    launches,
    handshakes,
    outcomes,
    replies
  }
}

it('S03/S04: 先收敛并行模型，再开放人工等待；续跑恢复有序多值，已提交模型不重复', async () => {
  expect(validateCompositePublication(manifest).issues).toEqual([])
  await publishCompositeVersion(manifest)
  const hold = defer(),
    h = makeHarness(hold)
  const { runId } = (await executeCompositeHeadlessOp(h.ctx, {
    confirmCost: true,
    capabilityId: manifest.capabilityId,
    version: '1.0',
    inputs: rawInputs
  })) as { runId: string }
  try {
    await until(() => h.starts.length === 1 || h.outcomes.length > 0)
    expect(h.starts).toHaveLength(1)
    const pending = getCompositeRun(runId)!
    expect(pending.run.status).toBe('running')
    expect(h.replies.map((entry) => entry.ok)).toEqual([true])
    expect(pending.run.inputValues).toEqual({ 'in-prompt': rawInputs.map((x) => x.value) })
    expect(pending.steps.some((s) => s.stepKey === 'ai' && s.status === 'running')).toBe(true)
    await expect(executeCompositeRunResumeOp(h.ctx, { runId })).rejects.toMatchObject({
      code: 'RUN_NOT_WAITING'
    })
    expect(h.handshakes).toHaveLength(1)
  } finally {
    hold.resolve()
  }
  expect(await h.launches[0]).toMatchObject({ status: 'waiting', waitingStepKey: 'human' })
  expect(getCompositeRun(runId)?.run.status).toBe('waiting-input')
  expect(
    satisfyCompositeRunWait({
      requestId: runId + ':human',
      revision: 1,
      value: { kind: 'text', text: 'APPROVED' },
      submittedBy: 'fixture'
    }).ok
  ).toBe(true)
  await executeCompositeRunResumeOp(h.ctx, { runId })
  expect(await h.launches[1]).toMatchObject({ status: 'done' })
  expect(h.handshakes[1].compositeInputs).toEqual(rawInputs)
  expect(h.starts).toHaveLength(1)
  expect(getCompositeRun(runId)?.run.outputValues).toMatchObject({
    ai: { text: 'model-result-1' },
    human: { text: 'APPROVED' }
  })
  expect(JSON.parse(getCompositeStepOutputs(runId).ai?.nodeResult ?? 'null').text).toBe(
    'model-result-1'
  )
})

it('S03: 旧执行代、旧等待修订、提交后的重复步骤和重复终态都被拒绝', () => {
  const run = {
    id: 'r',
    projectId: 'p',
    capabilityId: 'c',
    capabilityVersion: '1.0',
    contentHash: 'abc'
  }
  createCompositeRun({ ...run, attemptId: 'old' })
  const old = { runId: run.id, attemptId: 'old' }
  const current = { runId: run.id, attemptId: 'new' }
  const step = { stepKey: 'paid', nodeType: 'ai-process', status: 'running' } as const
  expect(waitCompositeRun({ ...old, stepKey: 'h' })).toBe(true)
  openCompositeRunWait({ requestId: 'h1', runId: run.id, stepKey: 'h', kind: 'human', fields: [] })
  expect(
    satisfyCompositeRunWait({
      requestId: 'h1',
      revision: 1,
      value: { kind: 'text', text: 'ok' },
      submittedBy: 'fixture'
    }).ok
  ).toBe(true)
  expect(beginCompositeResume({ ...run, attemptId: 'new', resumeWaitRevision: 2 })).toBe(false)
  expect(beginCompositeResume({ ...run, attemptId: 'new', resumeWaitRevision: 1 })).toBe(true)
  expect(recordCompositeRunStep({ ...old, ...step })).toBe(false)
  expect(recordCompositeRunStep({ ...current, ...step })).toBe(true)
  expect(recordCompositeRunStep({ ...current, ...step })).toBe(false)
  const output = { nodeId: 'paid', nodeResult: 'new result', nodeRun: null }
  expect(recordCompositeStepOutput({ ...old, ...output })).toBe(false)
  expect(recordCompositeStepOutput({ ...current, ...output })).toBe(true)
  expect(recordCompositeStepOutput({ ...current, ...output, nodeResult: 'late' })).toBe(false)
  expect(waitCompositeRun({ ...current, stepKey: 'another' })).toBe(false)
  expect(finishCompositeRun({ ...current, status: 'completed' })).toBe(false)
  expect(recordCompositeRunStep({ ...current, ...step, status: 'completed' })).toBe(true)
  expect(finishCompositeRun({ ...old, status: 'failed' })).toBe(false)
  expect(finishCompositeRun({ ...current, status: 'completed' })).toBe(true)
  expect(recordCompositeRunStep({ ...current, ...step, status: 'failed' })).toBe(false)
  expect(getCompositeStepOutputs(run.id).paid.nodeResult).toBe('new result')
})

it('S03: 启动清理隔离遗留 waiting+running 的不安全状态', async () => {
  const { record } = await publishCompositeVersion(manifest)
  const run = {
    id: 'restart-test',
    projectId: 'headless-restart-test',
    capabilityId: record.capabilityId,
    capabilityVersion: record.version,
    contentHash: record.contentHash
  }
  createCompositeRun(run)
  recordCompositeRunStep({
    runId: run.id,
    stepKey: 'ai',
    nodeType: 'ai-process',
    status: 'running'
  })
  expect(waitCompositeRun({ runId: run.id, stepKey: 'human' })).toBe(false)
  fixture.db.prepare("UPDATE composite_runs SET status='waiting-input' WHERE id=?").run(run.id)
  openCompositeRunWait({
    requestId: 'manual',
    runId: run.id,
    stepKey: 'human',
    kind: 'human',
    fields: []
  })
  expect(
    satisfyCompositeRunWait({
      requestId: 'manual',
      revision: 1,
      value: { kind: 'text', text: 'APPROVED' },
      submittedBy: 'fixture'
    }).ok
  ).toBe(true)
  expect(beginCompositeResume(run)).toBe(false)
  expect(settleInterruptedCompositeRuns()).toBe(1)
  const state = getCompositeRun(run.id)!
  expect([state.run.status, state.steps[0].status, beginCompositeResume(run)]).toEqual([
    'interrupted',
    'running',
    false
  ])
})

it('S04: 单值兼容，混合端口多值的类型、顺序和相同值均保留', () => {
  const first = rawInputs[0],
    second = rawInputs[1]
  const json = { portId: 'data', value: { kind: 'json', data: [1, 2] } }
  expect(serializeCompositeInputEntries([first, json, second, first])).toEqual({
    'in-prompt': [first.value, second.value, first.value],
    data: json.value
  })
})

it('S12: 握手失败只结算未接管的预约，迟到的失败不能覆盖运行中 worker', () => {
  const run = {
    id: 'r',
    projectId: 'p',
    capabilityId: 'c',
    capabilityVersion: '1.0',
    contentHash: 'abc'
  }
  reserveCompositeRun(run)
  expect(getCompositeRun('r')?.run.status).toBe('accepted')
  expect(() => createCompositeRun({ ...run, contentHash: 'wrong', attemptId: 'wrong' })).toThrow()
  createCompositeRun({ ...run, attemptId: 'worker' })
  settleCompositeReservation('r', true)
  expect(getCompositeRun('r')?.run.status).toBe('running')
  for (const [id, uncertain, status] of [
    ['d', false, 'failed'],
    ['u', true, 'unknown']
  ] as const) {
    reserveCompositeRun({ ...run, id })
    settleCompositeReservation(id, uncertain)
    expect(getCompositeRun(id)?.run.status).toBe(status)
  }
})

function access(h: ReturnType<typeof makeHarness>) {
  const service = new LocalAccessService({
    ...h.ctx,
    instanceId: 'test',
    appVersion: 'test',
    exportDirectory: resolve(__dirname, 'export')
  })
  return (operationId: string, input: any) =>
    service.dispatch({
      apiVersion: 1,
      operationVersion: 1,
      operationId,
      requestId: crypto.randomUUID(),
      idempotencyKey: Date.now() + ':' + crypto.randomUUID(),
      expectedDataStoreId: service.dataStoreId,
      input
    })
}
const local = {
  ...manifest,
  capabilityId: 'audit-local',
  outputs: [{ ...manifest.outputs[0], source: { nodeId: 'ai', portId: 'out-text' } }],
  graph: {
    nodes: [{ ...manifest.graph.nodes[0], nodeType: 'text', contractVersion: 3 }],
    edges: []
  },
  dependencies: [{ kind: 'node', id: 'text', contractVersion: 3 }]
}
it('S12: 真实 LocalAccessService 接单后立即 wait 不再 NOT_FOUND', async () => {
  await publishCompositeVersion(local)
  const h = makeHarness(defer())
  const dispatch = access(h)
  const initial: any = await dispatch('composite.execute', {
    confirmCost: true,
    capabilityId: local.capabilityId,
    version: '1.0',
    inputs: rawInputs
  })
  expect(initial.status).toBe('completed')
  const runId = initial.data.runId
  const reading = await dispatch('composite.execute.wait', { runId, timeoutMs: 100 })
  await Promise.all(h.launches)
  expect(reading.error).toBeUndefined()
  expect(getCompositeRun(runId)?.run.status).toBe('completed')
})
it('S12: 同一根运行连续四次重试最多接纳三次，未等 worker 回写也算名额', async () => {
  const { record } = await publishCompositeVersion(local)
  const run = {
    id: 'retry-test',
    projectId: 'headless-retry-test',
    capabilityId: record.capabilityId,
    capabilityVersion: record.version,
    contentHash: record.contentHash,
    inputValues: { 'in-prompt': rawInputs.map((x) => x.value) }
  }
  createCompositeRun(run)
  finishCompositeRun({ runId: run.id, status: 'failed', failurePhase: 'step' })
  const h = makeHarness(defer()),
    dispatch = access(h)
  const replies: any[] = []
  for (let i = 0; i < 4; i++) replies.push(await dispatch('composite.run.retry', { runId: run.id }))
  await Promise.all(h.launches)
  expect(countCompositeRetries(run.id)).toBe(3)
  expect(h.handshakes).toHaveLength(3)
  expect(replies.map((r) => r.data?.retriesUsed ?? r.error?.code)).toEqual([
    1,
    2,
    3,
    'RETRY_LIMIT_EXCEEDED'
  ])
  for (const handshake of h.handshakes) expect(handshake.compositeInputs).toEqual(rawInputs)
})

it.each(['reject', 'drop'] as const)(
  'S12: 桌面领取失败或回执丢失 (%s) 不得谎报接纳、遗留占用或调模型',
  async (mode) => {
    await publishCompositeVersion(manifest)
    const h = makeHarness(defer(), mode)
    await expect(
      executeCompositeHeadlessOp(h.ctx, {
        confirmCost: true,
        capabilityId: manifest.capabilityId,
        version: '1.0',
        inputs: rawInputs
      })
    ).rejects.toMatchObject({ code: 'COMPOSITE_START_UNCONFIRMED' })
    await Promise.all(h.launches)
    expect(h.replies.map((entry) => entry.ok)).toEqual([false])
    expect(h.starts).toHaveLength(0)
    expect(getCompositeRun(h.handshakes[0].ownRunId)?.run.status).toBe('failed')
  }
)
