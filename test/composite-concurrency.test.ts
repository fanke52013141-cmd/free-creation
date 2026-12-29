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
import { computeInputFingerprint } from '@shared/engine/input-fingerprint'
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
  claimCompositeResume,
  waitCompositeRun,
  finishCompositeRun,
  getCompositeRun,
  recordCompositeRunStep,
  settleInterruptedCompositeRuns,
  recordCompositeStepOutput,
  getCompositeStepOutputs,
  readCompositeReceipt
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
function makeHarness(hold: ReturnType<typeof defer>, start: 'ok' | 'reject' | 'drop' = 'ok',
  modelFailure?: 'INVALID_INPUT' | 'UPSTREAM_ERROR' | 'TASK_RECOVERABLE' | 'throw', loseStepReceipt = false, corruptResume = false) {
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
      if (modelFailure === 'throw') throw new Error('connection lost')
      if (modelFailure) return { ok: false, error: { code: modelFailure, message: 'fixture failure' } }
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
    runStart: (p: any) => (p.resume ? claimCompositeResume(p) : createCompositeRun(p)),
    runStep: recordCompositeRunStep,
    // The existing lost-step-reply fault models a missing *readback* as well as
    // the lost write response. Normal tests use the actual attempt-bound receipt.
    ...(loseStepReceipt ? {} : { runGet: readCompositeReceipt }),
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
        if (loseStepReceipt && op === 'runStep' && p.status === 'failed') throw new Error('unconfirmed step')
        if (corruptResume && op === 'runStart' && p.resume && typeof data === 'object' && data && 'revision' in data)
          return { ok: true, data: { ...data, revision: -1 } }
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
    probeWorkbench: async () => true,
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

it.each(['changed-value','reversed-packets','missing-receipt-fields','wrong-transport-checkpoint','missing-checkpoint-record','wrong-fixed-version'] as const)(
  'V2 recovery relocation denies %s before new internal steps or provider calls',async(mode)=>{
    await publishCompositeVersion(manifest)
    const hold=defer();hold.resolve()
    const h=makeHarness(hold)
    const {runId}=await executeCompositeHeadlessOp(h.ctx,{
      confirmCost:true,capabilityId:manifest.capabilityId,version:'1.0',inputs:rawInputs
    }) as {runId:string}
    expect(await h.launches[0]).toMatchObject({status:'waiting'})
    const old=getCompositeRun(runId)!
    const stored=getCompositeStepOutputs(runId)
    expect(stored.ai.nodeRun).toMatchObject({status:'success',inputFingerprint:expect.any(String)})
    expect(old.steps.find(s=>s.stepKey==='ai')?.status).toBe('completed')
    expect(h.starts).toHaveLength(1)
    // Explicitly synthetic input wait transition only. This test never submits a
    // human decision, no artificial human output can be treated as accepted.
    fixture.db.prepare("UPDATE composite_run_waits SET kind='input',state='satisfied' WHERE run_id=?").run(runId)
    if(mode==='missing-receipt-fields'){
      const damaged=structuredClone(stored.ai)
      delete (damaged.nodeRun as Record<string,unknown>).inputValues
      const layout=fixture.db.prepare('SELECT checkpoint_layout FROM composite_runs WHERE id=?').pluck().get(runId)
      if(layout===2)fixture.db.prepare('UPDATE composite_run_step_outputs SET checkpoint_json=? WHERE run_id=? AND step_key=?').run(JSON.stringify(damaged),runId,'ai')
      else fixture.db.prepare('UPDATE composite_runs SET step_outputs=? WHERE id=?').run(JSON.stringify({...stored,ai:damaged}),runId)
    }
    const durable=getCompositeStepOutputs(runId)
    const origin=h.ctx.desktop.run
    h.ctx.desktop.run=async(request:any)=>{
      const transport=structuredClone(request)
      if(mode==='changed-value')transport.compositeInputs[0].value.text='REPLACED'
      if(mode==='reversed-packets')transport.compositeInputs.reverse()
      if(mode==='missing-checkpoint-record')transport.compositeStepOutputs.ai.nodeRun=null
      if(mode==='wrong-transport-checkpoint')transport.compositeStepOutputs.ai.nodeResult='{"kind":"text","text":"forged"}'
      if(mode==='wrong-fixed-version')transport.compositeManifest.version='9.9'
      return origin(transport)
    }
    if(mode==='wrong-fixed-version'){
      await expect(executeCompositeRunResumeOp(h.ctx,{runId})).rejects.toMatchObject({code:'COMPOSITE_START_UNCONFIRMED'})
      expect(getCompositeRun(runId)!.run.status).toBe('waiting-input')
    } else {
      await executeCompositeRunResumeOp(h.ctx,{runId})
      const terminal=await h.launches[1]
      expect(terminal,JSON.stringify(terminal)).toMatchObject({status:'failed',failure:{code:'COMPOSITE_RESUME_INPUT_UNVERIFIED',phase:'input',nodeId:'ai'},stepCount:0})
      expect(getCompositeRun(runId)!.run.outputValues).toBeNull()
    }
    expect(h.starts).toHaveLength(1)
    expect(getCompositeRun(runId)!.steps).toEqual(old.steps)
    expect(getCompositeStepOutputs(runId)).toEqual(durable)
  },30000)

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

function optionalFailureFlow(maxConcurrency: number) {
  const flow = structuredClone(manifest)
  flow.graph.nodes[0].config = JSON.stringify({ mode: 'text', retry: { maxRetries: 0 } })
  flow.outputs[0].required = false
  flow.executionPolicy.maxConcurrency = maxConcurrency
  return flow
}

it.each([1, 2, 4])('optional rejection preserves human wait across restart; resumes only human, concurrency %i', async (limit) => {
  const config = optionalFailureFlow(limit)
  await publishCompositeVersion(config)
  const hold = defer(), h = makeHarness(hold, 'ok', 'INVALID_INPUT')
  hold.resolve()
  const { runId } = await executeCompositeHeadlessOp(h.ctx, {
    capabilityId: config.capabilityId, version: config.version, inputs: rawInputs, confirmCost: true
  }) as { runId: string }
  expect(await h.launches[0]).toMatchObject({ status: 'waiting', waitingStepKey: 'human' })
  expect(getCompositeRun(runId)?.run).toMatchObject({ status: 'waiting-input',
    errorCode: 'OPTIONAL_BRANCH_WAIT', failureNodeId: 'ai', outputValues: null })
  expect(h.events.filter(([event]) => event === 'runWait')).toHaveLength(1)
  expect(settleInterruptedCompositeRuns()).toBe(0)
  await expect(executeCompositeRunResumeOp(h.ctx, { runId })).rejects.toMatchObject({ code: 'RUN_NOT_WAITING' })
  const task = { requestId: runId + ':human', revision: 1, submittedBy: 'fixture', value: { kind: 'text', text: 'approved' } }
  expect(satisfyCompositeRunWait({ ...task, revision: 2 }).ok).toBe(false)
  expect(satisfyCompositeRunWait(task).ok).toBe(true)
  const ledger = getCompositeRun(runId)!.run
  expect(claimCompositeResume({ ...ledger, attemptId: 'legacy-worker', resumeWaitRevision: 1 })).toBe(false)
  await executeCompositeRunResumeOp(h.ctx, { runId })
  expect(await h.launches[1]).toMatchObject({ status: 'done', partial: { code: 'PARTIAL_BRANCH_FAILURE', nodeId: 'ai' } })
  expect(getCompositeRun(runId)?.run).toMatchObject({ status: 'completed', partial: true,
    outputValues: { human: { kind: 'text', text: 'approved' } } })
  expect(getCompositeRun(runId)?.run.outputValues).not.toHaveProperty('ai')
  expect(h.handshakes[1].compositeInputs).toEqual(rawInputs)
  expect(h.starts).toHaveLength(1)
  expect(getCompositeRun(runId)?.steps.map(s => [s.stepKey, s.status]).sort()).toEqual([['ai','failed'],['human','completed']])
  await expect(executeCompositeRunResumeOp(h.ctx, { runId })).rejects.toMatchObject({ code: 'RUN_NOT_WAITING' })
  expect(h.handshakes).toHaveLength(2)
})

it.each(['required', 'fail-fast', 'ambiguous', 'recoverable-task', 'lost-provider-reply', 'lost-step-reply'] as const)(
  'does not authorize a warning wait for %s', async (caseId) => {
    const flow = optionalFailureFlow(2)
    if (caseId === 'required') flow.outputs[0].required = true
    if (caseId === 'fail-fast') flow.executionPolicy.onBranchFailure = 'fail-fast'
    await publishCompositeVersion(flow)
    const hold = defer(), h = makeHarness(hold, 'ok', caseId === 'ambiguous' ? 'UPSTREAM_ERROR'
      : caseId === 'recoverable-task' ? 'TASK_RECOVERABLE' : caseId === 'lost-provider-reply' ? 'throw' : 'INVALID_INPUT',
      caseId === 'lost-step-reply')
    hold.resolve()
    const { runId } = await executeCompositeHeadlessOp(h.ctx, {
      capabilityId: flow.capabilityId, version: flow.version, inputs: rawInputs, confirmCost: true
    }) as { runId: string }
    expect(await h.launches[0]).toMatchObject({ status: 'failed' })
    expect(getCompositeRun(runId)?.run).toMatchObject({ status: 'failed', outputValues: null })
    expect(h.events.filter(([event]) => event === 'runWait')).toHaveLength(0)
    expect(fixture.db.prepare('SELECT COUNT(*) AS n FROM composite_run_waits WHERE run_id=?').get(runId)).toEqual({ n: 0 })
  })

it.each(['unmarked-step', 'missing-run-marker', 'wrong-revision-proof'] as const)(
  'refuses ambiguous/legacy partial recovery (%s) without another provider call', async (caseId) => {
    const flow = optionalFailureFlow(2)
    await publishCompositeVersion(flow)
    const hold = defer(), h = makeHarness(hold, 'ok', 'INVALID_INPUT', false, caseId === 'wrong-revision-proof')
    hold.resolve()
    const { runId } = await executeCompositeHeadlessOp(h.ctx, {
      capabilityId: flow.capabilityId, version: flow.version, inputs: rawInputs, confirmCost: true
    }) as { runId: string }
    expect(await h.launches[0]).toMatchObject({ status: 'waiting' })
    expect(satisfyCompositeRunWait({ requestId: runId + ':human', revision: 1, submittedBy: 'fixture',
      value: { kind: 'text', text: 'approved' } }).ok).toBe(true)
    if (caseId === 'unmarked-step')
      fixture.db.prepare("UPDATE composite_run_steps SET confirmed_failure=0 WHERE run_id=? AND step_key='ai'").run(runId)
    if (caseId === 'missing-run-marker') fixture.db.prepare('UPDATE composite_runs SET error_code=NULL WHERE id=?').run(runId)
    await expect(executeCompositeRunResumeOp(h.ctx, { runId })).rejects.toThrow()
    if (caseId !== 'wrong-revision-proof') expect(h.handshakes).toHaveLength(1)
    await Promise.allSettled(h.launches)
    expect(h.starts).toHaveLength(1)
    expect(getCompositeRun(runId)?.run.outputValues).toBeNull()
    expect(getCompositeRun(runId)?.steps.map(step => step.stepKey)).toEqual(['ai'])
  })

it('a failed ancestor of a required output cannot become a warning wait at the ledger', async () => {
  const flow = optionalFailureFlow(2)
  flow.outputs[0] = { ...flow.outputs[0], required: true,
    source: { nodeId: 'downstream', portId: 'out-text' } }
  flow.graph.nodes.push({ ...flow.graph.nodes[0], id: 'downstream' })
  flow.graph.edges.push({ from: { nodeId: 'ai', portId: 'out-text' },
    to: { nodeId: 'downstream', portId: 'in-text' } })
  const { record } = await publishCompositeVersion(flow)
  const start = { id: 'prerequisite', projectId: 'headless-prerequisite', attemptId: 'worker',
    capabilityId: record.capabilityId, capabilityVersion: record.version, contentHash: record.contentHash }
  createCompositeRun(start)
  const step = { runId: start.id, attemptId: start.attemptId, stepKey: 'ai', nodeType: 'ai-process' }
  expect(recordCompositeRunStep({ ...step, status: 'running' })).toBe(true)
  expect(recordCompositeRunStep({ ...step, status: 'failed', confirmedFailure: true })).toBe(true)
  expect(waitCompositeRun({ ...step, stepKey: 'human', confirmedFailedKeys: ['ai'] })).toBe(false)
  expect(getCompositeRun(start.id)?.run.status).toBe('running')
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

// Opt-in only: real SQLite/WAL and scheduler, synthetic transport, no model cost.
if (process.env.FREE_CREATION_BENCH_RESUME === '1') {
  it('QA B5: 160-step real waiting/resume round trip, two checkpoint layouts', async () => {
    const fs = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const attemptId = 'first-generation'
    const repeats = Number(process.env.CANVAS_QA_B5_REPEATS || '5')
    expect(Number.isInteger(repeats)).toBe(true)
    expect(repeats).toBeGreaterThanOrEqual(1)
    expect(repeats).toBeLessThanOrEqual(40)
    const layouts = ['legacy', 'rows'] as const
    type Layout = (typeof layouts)[number]
    const mark = () => process.hrtime.bigint()
    const ms = (a: bigint, b = mark()) => Number(b - a) / 1e6
    const record: Array<{
      iteration: number
      warm: boolean
      layout: Layout
      seedMs: number
      handedAt: number
      admittedAt: number
      finishedAt: number
      priorSqlBytes: number
      finalCheckpointRows: number
    }> = []
    const stepIds = Array.from({ length: 158 }, (_, i) => 'previous-' + String(i).padStart(3, '0'))
    const priorNodeTexts = Object.fromEntries(
      stepIds.map((id, i) => {
        const label = '实际模拟已确认脚本 ' + String(i).padStart(3, '0') + '\n'
        const marker = label + 'x'.repeat(4096 - Buffer.byteLength(label))
        expect(Buffer.byteLength(marker, 'utf8')).toBe(4096)
        return [id, marker]
      })
    )
    const aiText = '已完成的模型结果\n' + 'y'.repeat(4096 - Buffer.byteLength('已完成的模型结果\n'))
    const humanText = '这是恢复之后唯一执行的人类确认'
    const newManifest = {
      ...manifest,
      capabilityId: 'bench-wait-resume-160',
      name: '160 步真实回放接入验证',
      outputs: [
        ...manifest.outputs,
        {
          id: 'earliest',
          label: '最早的旧节点',
          type: 'text',
          required: true,
          cardinality: 'one',
          source: { nodeId: stepIds[0], portId: out.id }
        },
        {
          id: 'latest',
          label: '最晚的旧节点',
          type: 'text',
          required: true,
          cardinality: 'one',
          source: { nodeId: stepIds.at(-1), portId: out.id }
        }
      ],
      dependencies: [...manifest.dependencies, { id: 'text', kind: 'node', contractVersion: 3 }],
      graph: {
        nodes: [
          ...stepIds.map((id, i) => ({
            id,
            nodeType: 'text',
            contractVersion: 3,
            title: id,
            dx: (i % 10) * 380,
            dy: Math.floor(i / 10) * 300,
            w: 340,
            h: 260,
            text: priorNodeTexts[id],
            ports: [out]
          })),
          ...manifest.graph.nodes.map((shape: any) => ({ ...shape, dx: 4180 }))
        ],
        edges: []
      }
    }
    const gate = validateCompositePublication(newManifest)
    expect(gate.issues).toEqual([])
    const only = process.env.CANVAS_QA_B5_LAYOUT
    const requestedLayouts = only ? layouts.filter((l) => l === only) : [...layouts]
    expect(requestedLayouts.length).toBeGreaterThan(0)
    const defaultRows = process.env.CANVAS_QA_B5_DEFAULT_ROWS === '1'
    const temp = await fs.mkdtemp(join(tmpdir(), 'b5-actual-resume-'))
    try {
      for (let iteration = 0; iteration < repeats + 1; iteration++) {
        const order = iteration % 2 ? [...requestedLayouts].reverse() : requestedLayouts
        for (const layout of order) {
          fixture.db.close()
          const dbFile = join(temp, layout + '-' + iteration + '.sqlite')
          fixture.db = new Database(dbFile)
          fixture.db.pragma('journal_mode = WAL')
          fixture.db.pragma('synchronous = NORMAL')
          migrateDatabase(fixture.db)
          resetEnginePhase()
          vi.stubEnv(
            'CANVAS_COMPOSITE_CHECKPOINT_LAYOUT',
            layout === 'rows' && defaultRows ? undefined : layout
          )
          const { record: published } = await publishCompositeVersion(newManifest)
          const runId = 'bench-' + layout + '-' + iteration
          const projectId = 'headless-' + runId
          const lease = { runId, attemptId }
          createCompositeRun({
            id: runId,
            projectId,
            attemptId,
            capabilityId: published.capabilityId,
            capabilityVersion: published.version,
            contentHash: published.contentHash,
            inputValues: serializeCompositeInputEntries(rawInputs)
          })
          const layoutRow = fixture.db
            .prepare('SELECT checkpoint_layout FROM composite_runs WHERE id = ?')
            .get(runId) as { checkpoint_layout: number }
          expect(layoutRow.checkpoint_layout).toBe(layout === 'legacy' ? 1 : 2)
          const t = mark()
          for (const nodeId of [...stepIds, 'ai']) {
            const nodeType = nodeId === 'ai' ? 'ai-process' : 'text'
            const text = nodeId === 'ai' ? aiText : priorNodeTexts[nodeId]
            const fixedNode = newManifest.graph.nodes.find(n=>n.id===nodeId)!
            const oldSources=nodeId==='ai'?rawInputs.map((_entry,i)=>({nodeId:'shape:original-input-'+i,portId:'out-text'})):[]
            const inputSources=nodeId==='ai'?{'in-text':oldSources}:{}
            const inputValues=nodeId==='ai'?{'in-text':rawInputs.map(entry=>entry.value)}:{}
            const inputFingerprint=computeInputFingerprint({contractVersion:fixedNode.contractVersion,config:fixedNode.config??'',text:fixedNode.text??'',
              sources:oldSources.map((source,i)=>({portId:'in-text',nodeId:source.nodeId,sourcePortId:source.portId,value:rawInputs[i]!.value}))})
            expect(
              recordCompositeRunStep({ ...lease, stepKey: nodeId, nodeType, status: 'running' })
            ).toBe(true)
            expect(
              recordCompositeStepOutput({
                ...lease,
                nodeId,
                nodeResult: JSON.stringify({ kind: 'text', text }),
                nodeRun: {
                  runId: runId + ':' + nodeId,
                  status: 'success',
                  startedAt: 1,
                  finishedAt: 2,
                  inputs: inputSources,
                  inputValues,
                  inputFingerprint,
                  outputPorts: [out.id],
                  outputValues: { [out.id]: [{ kind: 'text', text }] }
                }
              })
            ).toBe(true)
            expect(
              recordCompositeRunStep({ ...lease, stepKey: nodeId, nodeType, status: 'completed' })
            ).toBe(true)
          }
          const seedMs = ms(t)
          expect(waitCompositeRun({ ...lease, stepKey: 'human' })).toBe(true)
          const requestId = runId + ':human'
          openCompositeRunWait({ runId, requestId, kind: 'human', stepKey: 'human', fields: [] })
          expect(
            satisfyCompositeRunWait({
              requestId,
              revision: 1,
              value: { kind: 'text', text: humanText },
              submittedBy: 'fixture'
            }).ok
          ).toBe(true)
          expect(getCompositeRun(runId)?.run.status).toBe('waiting-input')
          // Force a real reopen and a switch of the default for NEW runs.
          // An existing wait must retain its exact layout and historical output.
          fixture.db.close()
          fixture.db = new Database(dbFile)
          fixture.db.pragma('synchronous = NORMAL')
          vi.stubEnv('CANVAS_COMPOSITE_CHECKPOINT_LAYOUT', layout === 'legacy' ? 'rows' : 'legacy')
          const priorSqlBytes = (
            layout === 'legacy'
              ? fixture.db.prepare(
                  'SELECT length(CAST(step_outputs AS BLOB)) FROM composite_runs WHERE id=?'
                )
              : fixture.db.prepare(
                  'SELECT sum(length(CAST(checkpoint_json AS BLOB))) FROM composite_run_step_outputs WHERE run_id=?'
                )
          )
            .pluck()
            .get(runId) as number
          expect(priorSqlBytes).toBeGreaterThan(159 * 4096 * 2)
          let finalCheckpointRows = 0
          // Timing begins after publication, fixture construction and owner-supplied approval.
          const hold = defer()
          hold.resolve()
          const bound = cleanups.length
          const harness = makeHarness(hold)
          let handedAt = 0,
            admittedAt = 0,
            finishedAt = 0
          try {
            const origin = harness.ctx.desktop.run
            harness.ctx.desktop.run = async (request: any) => {
              handedAt = ms(start)
              return origin(request)
            }
            const start = mark()
            await executeCompositeRunResumeOp(harness.ctx, { runId })
            admittedAt = ms(start)
            const terminal = await harness.launches[0]
            finishedAt = ms(start)
            expect(terminal).toMatchObject({ status: 'done' })
            expect(harness.handshakes).toHaveLength(1)
            const hand = harness.handshakes[0]
            expect(hand.compositeCompletedSteps).toHaveLength(159)
            expect(Object.keys(hand.compositeStepOutputs)).toEqual([...stepIds, 'ai'])
            expect(new Set(hand.compositeCompletedSteps)).toEqual(new Set([...stepIds, 'ai']))
            expect(hand.compositeInputs).toEqual(rawInputs)
            expect(hand.compositeResumeWaitRevision).toBe(1)
            for (const id of [...stepIds, 'ai']) {
              const output = hand.compositeStepOutputs[id]
              expect(JSON.parse(output.nodeResult).text).toBe(
                id === 'ai' ? aiText : priorNodeTexts[id]
              )
              expect(output.nodeRun.outputValues[out.id][0].text).toBe(
                id === 'ai' ? aiText : priorNodeTexts[id]
              )
            }
            expect(harness.replies.map((r: any) => r.ok)).toEqual([true])
            expect(harness.starts).toEqual([])
            expect(harness.events.filter((e) => e[0] === 'runStepOutput').map((e) => e[1])).toEqual(
              ['human']
            )
            finalCheckpointRows = fixture.db
              .prepare('SELECT count(*) FROM composite_run_step_outputs WHERE run_id=?')
              .pluck()
              .get(runId) as number
            expect(finalCheckpointRows).toBe(layout === 'legacy' ? 0 : 160)
            expect(Object.keys(getCompositeStepOutputs(runId))).toEqual([...stepIds, 'ai', 'human'])
            expect(
              recordCompositeStepOutput({
                ...lease,
                nodeId: 'ai',
                nodeResult: 'unauthorized overwrite',
                nodeRun: null
              })
            ).toBe(false)
            await expect(executeCompositeRunResumeOp(harness.ctx, { runId })).rejects.toMatchObject(
              { code: 'RUN_NOT_WAITING' }
            )
            expect(harness.handshakes).toHaveLength(1)
            const restored = getCompositeRun(runId)
            expect(restored?.steps).toHaveLength(160)
            expect(restored?.run.status).toBe('completed')
            expect(restored?.run.outputValues).toMatchObject({
              ai: { text: aiText },
              human: { text: humanText },
              earliest: { text: priorNodeTexts[stepIds[0]] },
              latest: { text: priorNodeTexts[stepIds.at(-1)!] }
            })
          } finally {
            while (cleanups.length > bound) cleanups.pop()!()
          }
          record.push({
            iteration,
            warm: iteration === 0,
            layout,
            seedMs,
            handedAt,
            admittedAt,
            finishedAt,
            priorSqlBytes,
            finalCheckpointRows
          })
        }
      }
      const summarize = (layout: Layout) => {
        const rows = record.filter((r) => r.layout === layout && !r.warm)
        const q = (v: number[], p: number) =>
          [...v].sort((a, b) => a - b)[Math.ceil(v.length * p) - 1] ?? null
        const keys = ['seedMs', 'handedAt', 'admittedAt', 'finishedAt'] as const
        return Object.fromEntries(
          keys.map((key) => [
            key,
            {
              p50: q(
                rows.map((r) => r[key]),
                0.5
              ),
              p95: q(
                rows.map((r) => r[key]),
                0.95
              ),
              n: rows.length
            }
          ])
        )
      }
      const result = {
        defaultRows,
        source: process.env.CANVAS_QA_REVISION ?? 'unknown',
        fixture:
          'WAL SQLite, production main resume operation, headless renderer executor in jsdom; only desktop message transport and provider are synthetic. Not physical frame paint or native IPC.',
        graphNodes: 160,
        checkpointCount: 159,
        bytesPerValue: 4096,
        valuesPerCheckpoint: 2,
        noModelRequests: true,
        reopenedDatabase: true,
        switchedNewRunDefault: true,
        samplePolicy:
          'Alternating mode order; first pair is warm-up. Reported latency starts after human authorization and prior-seed.',
        legacy: summarize('legacy'),
        rows: summarize('rows'),
        observations: record
      }
      console.log('B5 end-to-end QA ' + JSON.stringify(result))
      const output = process.env.CANVAS_QA_B5_OUT
      if (output) await fs.writeFile(output, JSON.stringify(result, null, 2) + '\n', 'utf8')
    } finally {
      vi.unstubAllEnvs()
      // The outer existing fixture closes the current DB in afterEach.
      fixture.db.close()
      fixture.db = new Database(':memory:')
      await fs.rm(temp, { recursive: true, force: true })
    }
  }, 300000)
}
