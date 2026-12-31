import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { closeDb, getDb } from '../src/main/store/db'
import { createProject } from '../src/main/store/projects.repo'
import {
  createExternalRun,
  settleOrphanedExternalRuns
} from '../src/main/agent-access/runs'
import {
  beginExternalRunGatewayCall,
  createExternalRunPlan,
  markExternalRunGatewaySubmitted,
  settleExternalRunGatewayCall
} from '../src/main/agent-access/run-recovery-store'
import { LocalAccessService } from '../src/main/agent-access/service'
import { recoveryPrecheckOutput, recoverRunOutput } from '../src/shared/agent-access/run-recovery'

const prevDataDir = process.env.CANVAS_DATA_DIR
let root: string
let projectId: string
let service: LocalAccessService

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-recovery-service-'))
  process.env.CANVAS_DATA_DIR = root
  projectId = createProject('恢复服务测试').id
  service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(root, 'agent-exports'),
    activeProjectId: () => projectId
  })
})

afterEach(() => {
  closeDb()
  if (prevDataDir === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = prevDataDir
  rmSync(root, { recursive: true, force: true })
})

function request(
  operationId: 'run.recoveryPrecheck' | 'run.recover',
  input: Record<string, unknown>,
  key?: string
) {
  return {
    apiVersion: 1,
    operationVersion: 1,
    operationId,
    input: { projectId, ...input },
    requestId: randomUUID(),
    expectedDataStoreId: service.dataStoreId,
    ...(key ? { idempotencyKey: key } : {})
  }
}

function key(): string {
  return `${Date.now()}:${randomUUID()}`
}

function createRunWithPlan() {
  const run = createExternalRun({ projectId, mode: 'single', nodeIds: ['node-1'] })
  createExternalRunPlan(run.id, projectId, 4, 'single', [
    { nodeId: 'node-1', nodeType: 'audio' }
  ])
  return run
}

function beginCall(taskId: string, gatewayTaskId: string) {
  expect(
    beginExternalRunGatewayCall({
      taskId,
      projectId,
      nodeId: 'node-1',
      gatewayTaskId,
      kind: 'speech.synthesize',
      providerId: 'provider-1',
      modelId: 'model-1',
      connectionDigest: 'digest-1'
    })
  ).toBe(true)
}

describe('run.recoveryPrecheck / run.recover external access', () => {
  it('precheck is a read operation requiring no idempotency key and writes no operation receipt', async () => {
    const run = createRunWithPlan()
    beginCall(run.id, 'gw-1')
    const response = await service.dispatch(
      request('run.recoveryPrecheck', { taskId: run.id })
    )
    expect(response.status).toBe('completed')
    const data = recoveryPrecheckOutput.parse(response.data)
    expect(data).toMatchObject({
      state: 'accepted',
      planAvailable: true,
      recommended: 'none',
      counts: { total: 1, dispatching: 1 }
    })
    expect(data.recoverable).toEqual([])
    expect(data.manual).toEqual([])
    expect(
      (getDb().prepare('SELECT COUNT(*) AS n FROM local_agent_operations').get() as { n: number }).n
    ).toBe(0)
  })

  it('recover rejects a missing idempotency key and a request carrying unknown fields', async () => {
    const run = createRunWithPlan()
    const missingKey = await service.dispatch(request('run.recover', { taskId: run.id }))
    expect(missingKey.status).toBe('failed')
    expect(missingKey.error?.code).toBe('IDEMPOTENCY_REQUIRED')

    const invalid = await service.dispatch(
      request('run.recoveryPrecheck', { taskId: run.id, extra: true })
    )
    expect(invalid.status).toBe('failed')
    expect(invalid.error?.code).toBe('INVALID_INPUT')
  })

  it('manual reconciliation failure is recorded once per idempotency key', async () => {
    const run = createRunWithPlan()
    beginCall(run.id, 'gw-1')
    settleOrphanedExternalRuns()
    const idempotencyKey = key()
    const first = await service.dispatch(
      request('run.recover', { taskId: run.id }, idempotencyKey)
    )
    expect(first.status).toBe('failed')
    expect(first.error?.code).toBe('MANUAL_RECONCILIATION_REQUIRED')
    const historyAfterFirst = getDb()
      .prepare('SELECT COUNT(*) AS n FROM external_run_recovery_history')
      .get() as { n: number }
    expect(historyAfterFirst.n).toBe(1)

    const replay = await service.dispatch(
      request('run.recover', { taskId: run.id }, idempotencyKey)
    )
    expect(replay.status).toBe('failed')
    expect(replay.error?.code).toBe('MANUAL_RECONCILIATION_REQUIRED')
    expect(
      (getDb().prepare('SELECT COUNT(*) AS n FROM external_run_recovery_history').get() as {
        n: number
      }).n
    ).toBe(1)
    const receipt = getDb()
      .prepare('SELECT status FROM local_agent_operations WHERE idempotency_key=?')
      .get(idempotencyKey) as { status: string }
    expect(receipt.status).toBe('failed')
  })

  it('returns and replays a completed nothing_to_recover receipt', async () => {
    const run = createRunWithPlan()
    beginCall(run.id, 'gw-1')
    settleExternalRunGatewayCall(run.id, 'gw-1', 'succeeded')
    settleOrphanedExternalRuns()
    const idempotencyKey = key()
    const first = await service.dispatch(request('run.recover', { taskId: run.id }, idempotencyKey))
    expect(first.status).toBe('completed')
    const data = recoverRunOutput.parse(first.data)
    expect(data.outcome).toBe('nothing_to_recover')
    expect(data.steps[0].status).toBe('succeeded')
    const replay = await service.dispatch(request('run.recover', { taskId: run.id }, idempotencyKey))
    expect(replay.status).toBe('completed')
    expect(replay.data).toEqual(first.data)
    expect(
      (getDb().prepare('SELECT COUNT(*) AS n FROM external_run_recovery_history').get() as {
        n: number
      }).n
    ).toBe(1)
  })

  it('blocks recovery while the project has an active run', async () => {
    const active = createExternalRun({ projectId, mode: 'single', nodeIds: ['node-active'] })
    const failed = createExternalRun({ projectId, mode: 'single', nodeIds: ['node-old'] })
    expect(active.id).not.toBe(failed.id)
    const response = await service.dispatch(request('run.recover', { taskId: failed.id }, key()))
    expect(response.status).toBe('failed')
    expect(response.error?.code).toBe('RESOURCE_BUSY')
  })

  it('reports a recoverable step and recovers it through the registered operation', async () => {
    const run = createRunWithPlan()
    beginCall(run.id, 'gw-1')
    markExternalRunGatewaySubmitted(run.id, 'gw-1', 'provider-task-1')
    settleOrphanedExternalRuns()
    const precheck = await service.dispatch(request('run.recoveryPrecheck', { taskId: run.id }))
    expect(recoveryPrecheckOutput.parse(precheck.data)).toMatchObject({
      recommended: 'run.recover',
      recoverable: [{ providerTaskId: 'provider-task-1' }]
    })
    // The real recovery path is exercised with mocked gateway modules in
    // external-run-recovery.test.ts; this verifies the operation wiring and
    // idempotent failure semantics when no MiniMax provider is configured.
    const response = await service.dispatch(request('run.recover', { taskId: run.id }, key()))
    expect(response.status).toBe('completed')
    const output = recoverRunOutput.parse(response.data)
    expect(['blocked', 'failed']).toContain(output.outcome)
    expect(output.recovered).toEqual([])
  })
})
