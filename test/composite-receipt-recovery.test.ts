import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalAccessService } from '../src/main/agent-access/service'
import { DesktopAccessError } from '../src/main/agent-access/desktop'
import { closeDb, getDb } from '../src/main/store/db'
import { publishCompositeVersion } from '../src/main/store/composite.repo'
import {
  beginCompositeResume,
  compositeTerminalSnapshot,
  createCompositeRun,
  finishCompositeRun,
  getCompositeRun,
  readCompositeReceipt,
  recordCompositeRunStep,
  resubmitCompositeRun,
  settleInterruptedCompositeRuns,
  waitCompositeRun
} from '../src/main/store/composite-run.repo'
import { openCompositeRunWait, satisfyCompositeRunWait } from '../src/main/store/composite-run-wait.repo'
import type { CompositeManifest } from '../src/shared/composite/manifest'

const originalDirectory = process.env.CANVAS_DATA_DIR
let directory: string

beforeEach(() => {
  closeDb()
  directory = mkdtempSync(join(tmpdir(), 'composite-receipt-recovery-'))
  process.env.CANVAS_DATA_DIR = directory
})

afterEach(() => {
  expect(getDb().pragma('integrity_check', { simple: true })).toBe('ok')
  closeDb()
  if (originalDirectory === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = originalDirectory
  rmSync(directory, { recursive: true, force: true })
})

const manifest: CompositeManifest = {
  schemaVersion: 1,
  runtimeVersion: 2,
  capabilityId: 'text-recovery-check',
  version: '1.0',
  name: '文本恢复测试',
  inputs: [],
  outputs: [{
    id: 'result', label: '文本', type: 'text', required: true, cardinality: 'one',
    source: { nodeId: 'text', portId: 'out-text' }
  }],
  graph: {
    nodes: [{
      id: 'text', nodeType: 'text', contractVersion: 3, title: '结果', text: 'local result',
      dx: 0, dy: 0, w: 340, h: 260,
      ports: [{ id: 'out-text', name: '文本', dir: 'out', type: 'text', required: true, cardinality: 'one' }]
    }],
    edges: []
  },
  dependencies: [{ kind: 'node', id: 'text', contractVersion: 3 }]
}
const idempotencyKey = (): string => `${Date.now()}:${randomUUID()}`
const dispatch = (
  service: LocalAccessService,
  operationId: string,
  input: Record<string, unknown>,
  key = idempotencyKey()
) => service.dispatch({
  apiVersion: 1,
  operationVersion: 1,
  requestId: randomUUID(),
  operationId,
  expectedDataStoreId: service.dataStoreId,
  idempotencyKey: key,
  input
})

function satisfiedGate(seed: Parameters<typeof createCompositeRun>[0]) {
  createCompositeRun(seed)
  expect(waitCompositeRun({ runId: seed.id, stepKey: 'review', attemptId: seed.attemptId })).toBe(true)
  const wait = openCompositeRunWait({
    requestId: `${seed.id}:review`, runId: seed.id, stepKey: 'review', kind: 'human', fields: []
  })
  expect(satisfyCompositeRunWait({
    requestId: wait.requestId, revision: wait.revision, submittedBy: 'test',
    value: { kind: 'text', text: 'confirmed' }
  }).ok).toBe(true)
  return wait.revision
}

describe('节点流可核对的回执与恢复', () => {
  it('接单前原子绑定可查询的运行号，桌面受理回执丢失并重开后也不重新派发', async () => {
    const { record } = await publishCompositeVersion(manifest)
    let launches = 0
    const key = idempotencyKey()
    const create = () => new LocalAccessService({
      appVersion: 'test', instanceId: 'composite-recovery', activeProjectId: () => null,
      exportDirectory: join(directory, 'exports'),
      desktop: {
        probeWorkbench: async () => true,
        async run(request) {
          launches++
          if (!request.ownRunId) throw new Error('expected a reservation')
          const bound = getDb().prepare(
            "SELECT json_extract(receipt_json, '$.error.taskId') FROM local_agent_operations WHERE idempotency_key=?"
          ).pluck().get(key)
          expect(bound).toBe(request.ownRunId)
          expect(getCompositeRun(request.ownRunId)?.run.status).toBe('accepted')
          createCompositeRun({
            id: request.ownRunId, projectId: request.projectId, attemptId: 'worker',
            capabilityId: record.capabilityId, capabilityVersion: record.version, contentHash: record.contentHash
          })
          expect(finishCompositeRun({ runId: request.ownRunId, attemptId: 'worker', status: 'completed' })).toBe(true)
          throw new DesktopAccessError('DESKTOP_TIMEOUT', true)
        },
        async ask() { return { authorized: false } }
      }
    })
    const input = { capabilityId: manifest.capabilityId, confirmCost: true }
    const first = await dispatch(create(), 'composite.execute', input, key)
    expect(first.status).toBe('unknown')
    expect(first.error?.taskId).toBeTruthy()
    closeDb()
    const secondService = create()
    const again = await dispatch(secondService, 'composite.execute', input, key)
    expect(again.error?.taskId).toBe(first.error?.taskId)
    expect(await dispatch(secondService, 'composite.execute.wait', { runId: first.error?.taskId })).toMatchObject({
      status: 'completed', data: { status: 'completed' }
    })
    expect(launches).toBe(1)
  })

  it('pending 凭证无法绑定时原子回滚运行占位，拒绝派发', async () => {
    await publishCompositeVersion(manifest)
    let launches = 0
    const service = new LocalAccessService({
      appVersion: 'test', instanceId: 'composite-recovery', activeProjectId: () => null,
      exportDirectory: join(directory, 'exports'),
      desktop: { probeWorkbench: async () => true, async run() { launches++; return {} }, async ask() { return { authorized: false } } }
    })
    getDb().exec(`
      CREATE TEMP TRIGGER reject_test_binding BEFORE UPDATE OF receipt_json ON local_agent_operations
      WHEN OLD.status='pending' AND json_extract(NEW.receipt_json, '$.error.taskId') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'test binding write rejected'); END
    `)
    expect((await dispatch(service, 'composite.execute', {
      capabilityId: manifest.capabilityId, confirmCost: true
    })).status).not.toBe('completed')
    expect(launches).toBe(0)
    expect(getDb().prepare('SELECT count(*) FROM composite_runs').pluck().get()).toBe(0)
  })

  it.each(['failed', 'cancelled'] as const)('无法恢复的 %s 步骤保留真实中断态', (status) => {
    const id = randomUUID()
    const seed = {
      id, projectId: 'headless-' + id, capabilityId: 'text-recovery-check', capabilityVersion: '1.0',
      contentHash: 'a'.repeat(64), attemptId: 'first'
    }
    const resumeWaitRevision = satisfiedGate(seed)
    expect(beginCompositeResume({ ...seed, attemptId: 'second', resumeWaitRevision })).toBe(true)
    const step = { runId: id, stepKey: 'model', nodeType: 'ai-process', attemptId: 'second' }
    expect(recordCompositeRunStep({ ...step, status: 'running' })).toBe(true)
    expect(recordCompositeRunStep({ ...step, status })).toBe(true)
    expect(settleInterruptedCompositeRuns()).toBe(1)
    const before = getCompositeRun(id)
    expect(before?.run).toMatchObject({ status: 'interrupted', errorCode: 'HOST_RESTARTED' })
    expect(beginCompositeResume({ ...seed, attemptId: 'third', resumeWaitRevision })).toBe(false)
    expect(getCompositeRun(id)).toEqual(before)
  })

  it('只核对当前执行代，并拒绝把旧的补交授权用在新的终态', () => {
    const id = randomUUID()
    const seed = {
      id, projectId: 'headless-' + id, capabilityId: 'text-recovery-check', capabilityVersion: '1.0',
      contentHash: 'a'.repeat(64), attemptId: 'first'
    }
    const resumeWaitRevision = satisfiedGate(seed)
    expect(beginCompositeResume({ ...seed, attemptId: 'second', resumeWaitRevision })).toBe(true)
    expect(settleInterruptedCompositeRuns()).toBe(1)
    const old = compositeTerminalSnapshot(id)!
    expect(beginCompositeResume({ ...seed, attemptId: 'third', resumeWaitRevision })).toBe(true)
    expect(readCompositeReceipt({ runId: id, attemptId: 'second' })).toBeNull()
    const step = { runId: id, attemptId: 'third', stepKey: 'model', nodeType: 'ai-process' }
    expect(recordCompositeRunStep({ ...step, status: 'running' })).toBe(true)
    expect(finishCompositeRun({ runId: id, attemptId: 'third', status: 'failed' })).toBe(true)
    expect(readCompositeReceipt(step)?.step?.status).toBe('failed')
    expect(getCompositeRun(id)?.steps[0].reason).toBe('STEP_OUTCOME_UNCONFIRMED')
    const delivery = {
      runId: id, outputPorts: [{ portId: 'result', kind: 'text' }],
      outputValues: { result: { kind: 'text', text: 'manual' } }
    }
    expect(resubmitCompositeRun({ ...delivery, expected: old })).toBe(false)
    expect(resubmitCompositeRun({ ...delivery, expected: compositeTerminalSnapshot(id)! })).toBe(true)
    expect(getCompositeRun(id)?.run).toMatchObject({ status: 'completed', manualSubmission: true })
  })
})
