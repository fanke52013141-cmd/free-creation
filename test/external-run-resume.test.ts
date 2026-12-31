import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'

const gatewayMocks = vi.hoisted(() => ({
  provider: vi.fn(),
  recoverImage: vi.fn(),
  recoverSpeech: vi.fn(),
  controlVideo: vi.fn()
}))
vi.mock('../src/main/gateway/providers.repo', async (original) => ({
  ...(await original<typeof import('../src/main/gateway/providers.repo')>()),
  getProvider: gatewayMocks.provider
}))
vi.mock('../src/main/gateway/image', () => ({
  recoverToapisImageTask: gatewayMocks.recoverImage
}))
vi.mock('../src/main/gateway/audio', () => ({
  recoverMiniMaxSpeechTask: gatewayMocks.recoverSpeech
}))
vi.mock('../src/main/gateway/video', () => ({
  controlVideoTask: gatewayMocks.controlVideo
}))

import { closeDb, getDb } from '../src/main/store/db'
import { createProject, openProject } from '../src/main/store/projects.repo'
import {
  createExternalRun,
  reportExternalRun
} from '../src/main/agent-access/runs'
import {
  beginExternalRunGatewayCall,
  claimExternalRunResume,
  createExternalRunPlan,
  markExternalRunGatewaySubmitted,
  readRunRecoverySnapshot,
  reportExternalRunStep,
  settleRunStepsOnHostTerminal
} from '../src/main/agent-access/run-recovery-store'
import { LocalAccessService } from '../src/main/agent-access/service'
import { DesktopAccessError, type AccessDesktop } from '../src/main/agent-access/desktop'
import {
  recoveryPrecheckOutput,
  resumeRunOutput,
  type ResumeRunOutput
} from '../src/shared/agent-access/run-recovery'

const prevDataDir = process.env.CANVAS_DATA_DIR
let root: string
let projectId: string
let graphVersion: number
let service: LocalAccessService
let desktopCalls: unknown[]
let desktopImpl: (input: unknown) => Promise<{ graphVersion: number }>

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-run-resume-'))
  process.env.CANVAS_DATA_DIR = root
  projectId = createProject('续跑测试').id
  graphVersion = openProject(projectId)!.meta.graphVersion
  desktopCalls = []
  gatewayMocks.provider.mockReset()
  gatewayMocks.recoverImage.mockReset().mockResolvedValue({ status: 'blocked', code: 'UNSUPPORTED' })
  gatewayMocks.recoverSpeech.mockReset().mockResolvedValue({ status: 'blocked', code: 'UNSUPPORTED' })
  gatewayMocks.controlVideo.mockReset().mockResolvedValue({ status: 'pending' })
  desktopImpl = async (input) => {
    desktopCalls.push(input)
    return { graphVersion }
  }
  const desktop = {
    run: vi.fn(async (input: unknown) => desktopImpl(input)),
    ask: vi.fn(async () => ({ authorized: false, code: 'HUMAN_REJECTED' }))
  } as unknown as AccessDesktop
  service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(root, 'agent-exports'),
    activeProjectId: () => projectId,
    desktop
  })
})

afterEach(() => {
  closeDb()
  if (prevDataDir === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = prevDataDir
  rmSync(root, { recursive: true, force: true })
  vi.clearAllMocks()
})

function request(
  operationId: 'run.resume' | 'run.recoveryPrecheck',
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

function createFailedRun(options?: {
  mode?: 'single' | 'subgraph' | 'canvas'
  inputsDeclared?: boolean
  steps?: Array<{ nodeId: string; status: 'succeeded' | 'failed' | 'pending' }>
}) {
  const mode = options?.mode ?? 'single'
  const steps = options?.steps ?? [{ nodeId: 'node-1', status: 'failed' as const }]
  const run =
    mode === 'canvas'
      ? createExternalRun({
          projectId,
          mode,
          scope: { graphVersion, scopeHash: 'b'.repeat(64), nodeCount: steps.length, edgeCount: 0 }
        })
      : createExternalRun({
          projectId,
          mode,
          nodeIds: steps.map((step) => step.nodeId)
        })
  createExternalRunPlan(
    run.id,
    projectId,
    graphVersion,
    mode,
    steps.map((step) => ({ nodeId: step.nodeId, nodeType: 'text' })),
    mode === 'canvas' ? 'b'.repeat(64) : undefined,
    options?.inputsDeclared === true
  )
  for (const step of steps) {
    if (step.status === 'succeeded')
      reportExternalRunStep({
        taskId: run.id,
        projectId,
        nodeId: step.nodeId,
        status: 'succeeded'
      })
    else if (step.status === 'failed')
      reportExternalRunStep({
        taskId: run.id,
        projectId,
        nodeId: step.nodeId,
        status: 'failed',
        errorCode: 'UPSTREAM_FAILED'
      })
  }
  reportExternalRun(run.id, 'failed', { projectId, error: 'HOST_FAILED' })
  const snapshot = readRunRecoverySnapshot(run.id)!
  return { run, snapshot }
}

describe('run.resume safe continuation', () => {
  it('requires explicit paid confirmation before any claim or desktop handoff', async () => {
    const { run } = createFailedRun()
    const precheck = await service.dispatch(
      request('run.recoveryPrecheck', { taskId: run.id })
    )
    const data = recoveryPrecheckOutput.parse(precheck.data)
    expect(data.recoveryRevision).toBeGreaterThanOrEqual(1)
    expect(data.attempt).toBe(1)
    const response = await service.dispatch(
      request(
        'run.resume',
        {
          taskId: run.id,
          expectedGraphVersion: graphVersion,
          expectedRecoveryRevision: data.recoveryRevision,
          confirmPaidRerun: false
        },
        key()
      )
    )
    expect(response.status).toBe('failed')
    expect(response.error?.code).toBe('PAID_RERUN_CONFIRM_REQUIRED')
    expect(desktopCalls).toHaveLength(0)
    expect(getDb().prepare('SELECT status FROM external_runs WHERE id=?').get(run.id)).toEqual({
      status: 'failed'
    })
  })

  it('reuses succeeded steps under the same taskId, increments attempt, and closes resume history on terminal report', async () => {
    const { run, snapshot } = createFailedRun({
      mode: 'subgraph',
      steps: [
        { nodeId: 'node-1', status: 'succeeded' },
        { nodeId: 'node-2', status: 'failed' }
      ]
    })
    const step1 = snapshot.steps.find((step) => step.node_id === 'node-1')!
    const precheck = recoveryPrecheckOutput.parse(
      (await service.dispatch(request('run.recoveryPrecheck', { taskId: run.id }))).data
    )
    const idKey = key()
    const response = await service.dispatch(
      request(
        'run.resume',
        {
          taskId: run.id,
          expectedGraphVersion: graphVersion,
          expectedRecoveryRevision: precheck.recoveryRevision,
          confirmPaidRerun: true
        },
        idKey
      )
    )
    expect(response.status).toBe('completed')
    const output = resumeRunOutput.parse(response.data) as ResumeRunOutput
    expect(output).toMatchObject({
      taskId: run.id,
      accepted: true,
      mode: 'subgraph',
      state: 'running',
      attempt: 2,
      reusedSteps: [{ nodeId: 'node-1' }],
      rerunSteps: [{ nodeId: 'node-2' }]
    })
    expect(desktopCalls).toEqual([
      expect.objectContaining({
        action: 'execute-nodes',
        projectId,
        taskId: run.id,
        mode: 'subgraph',
        nodeIds: ['node-1', 'node-2'],
        confirmPaidRerun: true,
        resumeCompletedNodeIds: [step1.step_id]
      })
    ])
    expect(readRunRecoverySnapshot(run.id)?.run.status).toBe('running')
    expect(readRunRecoverySnapshot(run.id)?.plan.attempt).toBe(2)
    // The succeeded step stayed succeeded; the failed step was reset to pending for this attempt.
    expect(readRunRecoverySnapshot(run.id)?.steps.map((step) => [step.node_id, step.status])).toEqual([
      ['node-1', 'succeeded'],
      ['node-2', 'pending']
    ])
    const replay = await service.dispatch(
      request(
        'run.resume',
        {
          taskId: run.id,
          expectedGraphVersion: graphVersion,
          expectedRecoveryRevision: precheck.recoveryRevision,
          confirmPaidRerun: true
        },
        idKey
      )
    )
    expect(replay.status).toBe('completed')
    expect(replay.data).toEqual(response.data)
    expect(desktopCalls).toHaveLength(1)
    reportExternalRun(run.id, 'completed', { projectId })
    settleRunStepsOnHostTerminal(run.id)
    const history = getDb()
      .prepare(
        'SELECT attempt,outcome,detail_code FROM external_run_resume_history WHERE task_id=? ORDER BY id'
      )
      .all(run.id) as Array<{ attempt: number; outcome: string; detail_code: string | null }>
    expect(history.map((row) => [row.attempt, row.outcome])).toEqual([
      [2, 'started'],
      [2, 'completed']
    ])
  })

  it('sends the saved whole-canvas scope hash and skips completed canvas steps', async () => {
    const { run, snapshot } = createFailedRun({
      mode: 'canvas',
      steps: [
        { nodeId: 'node-a', status: 'succeeded' },
        { nodeId: 'node-b', status: 'failed' }
      ]
    })
    const stepA = snapshot.steps.find((step) => step.node_id === 'node-a')!
    const precheck = recoveryPrecheckOutput.parse(
      (await service.dispatch(request('run.recoveryPrecheck', { taskId: run.id }))).data
    )
    const response = await service.dispatch(
      request(
        'run.resume',
        {
          taskId: run.id,
          expectedGraphVersion: graphVersion,
          expectedRecoveryRevision: precheck.recoveryRevision,
          confirmPaidRerun: true
        },
        key()
      )
    )
    expect(response.status).toBe('completed')
    expect(desktopCalls).toEqual([
      expect.objectContaining({
        action: 'execute-canvas',
        taskId: run.id,
        expectedScopeHash: 'b'.repeat(64),
        resumeCompletedNodeIds: [stepA.step_id]
      })
    ])
  })

  it('rejects temporary inputs, stale graph versions, and stale recovery revisions without touching the desktop host', async () => {
    const temp = createFailedRun({ inputsDeclared: true })
    const pre1 = recoveryPrecheckOutput.parse(
      (await service.dispatch(request('run.recoveryPrecheck', { taskId: temp.run.id }))).data
    )
    const tempRes = await service.dispatch(
      request(
        'run.resume',
        {
          taskId: temp.run.id,
          expectedGraphVersion: graphVersion,
          expectedRecoveryRevision: pre1.recoveryRevision,
          confirmPaidRerun: true
        },
        key()
      )
    )
    expect(tempRes.error?.code).toBe('RECOVERY_INPUT_UNAVAILABLE')

    const normal = createFailedRun()
    const pre2 = recoveryPrecheckOutput.parse(
      (await service.dispatch(request('run.recoveryPrecheck', { taskId: normal.run.id }))).data
    )
    const staleGraph = await service.dispatch(
      request(
        'run.resume',
        {
          taskId: normal.run.id,
          expectedGraphVersion: graphVersion + 1,
          expectedRecoveryRevision: pre2.recoveryRevision,
          confirmPaidRerun: true
        },
        key()
      )
    )
    expect(staleGraph.error?.code).toBe('REVISION_CONFLICT')
    const staleRevision = await service.dispatch(
      request(
        'run.resume',
        {
          taskId: normal.run.id,
          expectedGraphVersion: graphVersion,
          expectedRecoveryRevision: pre2.recoveryRevision + 7,
          confirmPaidRerun: true
        },
        key()
      )
    )
    expect(staleRevision.error?.code).toBe('RECOVERY_REVISION_CONFLICT')
    expect(desktopCalls).toHaveLength(0)
  })

  it('serializes two resume clients through one atomic claim', () => {
    const { run, snapshot } = createFailedRun()
    const rev = snapshot.plan.recovery_revision
    const first = claimExternalRunResume({
      taskId: run.id,
      projectId,
      expectedGraphVersion: graphVersion,
      expectedRecoveryRevision: rev
    })
    expect(first.ok).toBe(true)
    expect(first.attempt).toBe(2)
    const second = claimExternalRunResume({
      taskId: run.id,
      projectId,
      expectedGraphVersion: graphVersion,
      expectedRecoveryRevision: rev
    })
    expect(second).toMatchObject({ ok: false, reason: 'NOT_RESUMABLE' })
    expect(
      (getDb().prepare('SELECT COUNT(*) AS n FROM external_run_resume_history').get() as { n: number }).n
    ).toBe(1)
  })

  it('only continues the same gateway receipt after resume and rejects a different receipt while the original is pending', () => {
    const run = createExternalRun({ projectId, mode: 'single', nodeIds: ['node-1'] })
    createExternalRunPlan(run.id, projectId, graphVersion, 'single', [
      { nodeId: 'node-1', nodeType: 'image' }
    ])
    expect(
      beginExternalRunGatewayCall({
        taskId: run.id,
        projectId,
        nodeId: 'node-1',
        gatewayTaskId: 'gw-same',
        kind: 'image.generate',
        providerId: 'provider-img',
        modelId: 'model-img',
        connectionDigest: 'digest-img'
      })
    ).toBe(true)
    expect(markExternalRunGatewaySubmitted(run.id, 'gw-same', 'provider-task-img')).toBe(true)
    reportExternalRun(run.id, 'failed', { projectId, error: 'HOST_FAILED' })
    const claim = claimExternalRunResume({
      taskId: run.id,
      projectId,
      expectedGraphVersion: graphVersion,
      expectedRecoveryRevision: readRunRecoverySnapshot(run.id)!.plan.recovery_revision
    })
    expect(claim.ok).toBe(true)
    expect(
      beginExternalRunGatewayCall({
        taskId: run.id,
        projectId,
        nodeId: 'node-1',
        gatewayTaskId: 'gw-different',
        kind: 'image.generate',
        providerId: 'provider-img',
        modelId: 'model-img',
        connectionDigest: 'digest-img'
      })
    ).toBe(false)
    expect(
      beginExternalRunGatewayCall({
        taskId: run.id,
        projectId,
        nodeId: 'node-1',
        gatewayTaskId: 'gw-same',
        kind: 'image.generate',
        providerId: 'provider-img',
        modelId: 'model-img',
        connectionDigest: 'digest-img'
      })
    ).toBe(true)
  })

  it.each([
    ['custom-http', 'pending', true],
    ['toapis', 'pending', true],
    ['toapis', 'blocked', false],
    ['toapis', 'manual', false]
  ] as const)('resumes %s image receipt with recovery result %s safely', async (specId, status, allowed) => {
    gatewayMocks.provider.mockResolvedValue({ specId, customHttp: { mode: 'async' } })
    gatewayMocks.recoverImage.mockResolvedValue({ status, errorCode: 'GATEWAY_TASK_NOT_FOUND' })
    const run = createExternalRun({ projectId, mode: 'single', nodeIds: ['node-1'] })
    createExternalRunPlan(run.id, projectId, graphVersion, 'single', [
      { nodeId: 'node-1', nodeType: 'image' }
    ])
    expect(beginExternalRunGatewayCall({
      taskId: run.id, projectId, nodeId: 'node-1', gatewayTaskId: 'gw-image',
      kind: 'image.generate', providerId: 'provider-img', modelId: 'model-img',
      connectionDigest: 'digest-img'
    })).toBe(true)
    if (status !== 'manual')
      expect(markExternalRunGatewaySubmitted(run.id, 'gw-image', 'original-image')).toBe(true)
    reportExternalRun(run.id, 'failed', { projectId, error: 'HOST_FAILED' })
    const precheck = recoveryPrecheckOutput.parse(
      (await service.dispatch(request('run.recoveryPrecheck', { taskId: run.id }))).data
    )
    const result = await service.dispatch(request('run.resume', {
      taskId: run.id, expectedGraphVersion: graphVersion,
      expectedRecoveryRevision: precheck.recoveryRevision, confirmPaidRerun: true
    }, key()))
    expect(gatewayMocks.recoverImage).toHaveBeenCalledTimes(specId === 'toapis' && status !== 'manual' ? 1 : 0)
    expect(desktopCalls).toHaveLength(allowed ? 1 : 0)
    if (!allowed) expect(result.error?.code).toBe('MANUAL_RECONCILIATION_REQUIRED')
    const saved = readRunRecoverySnapshot(run.id)!
    expect(saved.run.status).toBe(allowed ? 'running' : 'failed')
    expect(saved.plan.attempt).toBe(allowed ? 2 : 1)
    expect(saved.steps[0].calls).toMatchObject([
      { gateway_task_id: 'gw-image', provider_task_id: status === 'manual' ? null : 'original-image' }
    ])
  })

  it('keeps original provider tasks safe: pending returns ORIGINAL_TASK_PENDING and never calls desktop', async () => {
    const run = createExternalRun({ projectId, mode: 'single', nodeIds: ['node-1'] })
    createExternalRunPlan(run.id, projectId, graphVersion, 'single', [
      { nodeId: 'node-1', nodeType: 'video' }
    ])
    expect(
      beginExternalRunGatewayCall({
        taskId: run.id,
        projectId,
        nodeId: 'node-1',
        gatewayTaskId: 'gw-video-1',
        kind: 'video.generate',
        providerId: 'provider-video',
        modelId: 'model-video',
        connectionDigest: 'digest-video'
      })
    ).toBe(true)
    expect(markExternalRunGatewaySubmitted(run.id, 'gw-video-1', 'provider-task-video')).toBe(true)
    reportExternalRun(run.id, 'failed', { projectId, error: 'HOST_FAILED' })
    const precheck = recoveryPrecheckOutput.parse(
      (await service.dispatch(request('run.recoveryPrecheck', { taskId: run.id }))).data
    )
    expect(precheck.recoverable).toHaveLength(1)
    const response = await service.dispatch(
      request(
        'run.resume',
        {
          taskId: run.id,
          expectedGraphVersion: graphVersion,
          expectedRecoveryRevision: precheck.recoveryRevision,
          confirmPaidRerun: true
        },
        key()
      )
    )
    expect(response.status).toBe('failed')
    expect(response.error?.code).toBe('ORIGINAL_TASK_PENDING')
    expect(desktopCalls).toHaveLength(0)
    expect(readRunRecoverySnapshot(run.id)?.run.status).toBe('failed')
  })

  it('restores failed state and records history when the desktop host explicitly rejects the resumed scope', async () => {
    const { run } = createFailedRun()
    desktopImpl = async () => {
      throw new DesktopAccessError('RECOVERY_INPUT_UNAVAILABLE', false, 'saved output missing')
    }
    const precheck = recoveryPrecheckOutput.parse(
      (await service.dispatch(request('run.recoveryPrecheck', { taskId: run.id }))).data
    )
    const response = await service.dispatch(
      request(
        'run.resume',
        {
          taskId: run.id,
          expectedGraphVersion: graphVersion,
          expectedRecoveryRevision: precheck.recoveryRevision,
          confirmPaidRerun: true
        },
        key()
      )
    )
    expect(response.status).toBe('failed')
    expect(response.error?.code).toBe('RECOVERY_INPUT_UNAVAILABLE')
    const row = getDb().prepare('SELECT status,error FROM external_runs WHERE id=?').get(run.id) as {
      status: string
      error: string
    }
    expect(row).toEqual({ status: 'failed', error: 'RECOVERY_INPUT_UNAVAILABLE' })
    const history = getDb()
      .prepare('SELECT attempt,outcome,detail_code FROM external_run_resume_history WHERE task_id=? ORDER BY id')
      .all(run.id) as Array<{ attempt: number; outcome: string; detail_code: string }>
    expect(history.map((item) => [item.attempt, item.outcome, item.detail_code])).toEqual([
      [2, 'started', null],
      [2, 'failed_before_dispatch', 'RECOVERY_INPUT_UNAVAILABLE']
    ])
    // After a known rejection the same task can be retried with a fresh precheck revision.
    const nextPrecheck = recoveryPrecheckOutput.parse(
      (await service.dispatch(request('run.recoveryPrecheck', { taskId: run.id }))).data
    )
    expect(nextPrecheck.recoveryRevision).toBeGreaterThan(precheck.recoveryRevision)
  })
})
