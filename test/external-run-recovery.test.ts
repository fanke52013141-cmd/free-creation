import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const gatewayMocks = vi.hoisted(() => ({
  recoverImage: vi.fn(),
  recoverSpeech: vi.fn(),
  controlVideo: vi.fn()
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
import { createProject } from '../src/main/store/projects.repo'
import {
  createExternalRun,
  reportExternalRun,
  settleOrphanedExternalRuns
} from '../src/main/agent-access/runs'
import {
  beginExternalRunGatewayCall,
  createExternalRunPlan,
  markExternalRunGatewaySubmitted,
  planStepsForNodes,
  readRunRecoverySnapshot,
  reportExternalRunStep,
  settleExternalRunGatewayCall,
  settleRunStepsOnHostTerminal
} from '../src/main/agent-access/run-recovery-store'
import { recoveryPrecheckFor, recoverExternalRun } from '../src/main/agent-access/run-recover'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { recoveryPrecheckOutput, recoverRunOutput } from '../src/shared/agent-access/run-recovery'
import type { ProjectFile } from '../src/shared/types'

const prevDataDir = process.env.CANVAS_DATA_DIR
let root: string
let projectId: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-run-recovery-'))
  process.env.CANVAS_DATA_DIR = root
  projectId = createProject('恢复测试').id
  gatewayMocks.recoverImage.mockReset()
  gatewayMocks.recoverSpeech.mockReset()
  gatewayMocks.controlVideo.mockReset()
})

afterEach(() => {
  closeDb()
  if (prevDataDir === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = prevDataDir
  rmSync(root, { recursive: true, force: true })
  vi.clearAllMocks()
})

function newRun(mode: 'single' | 'canvas' = 'single') {
  const run =
    mode === 'canvas'
      ? createExternalRun({
          projectId,
          mode,
          scope: { graphVersion: 1, scopeHash: 'a'.repeat(64), nodeCount: 1, edgeCount: 0 }
        })
      : createExternalRun({ projectId, mode, nodeIds: ['node-1'] })
  return run
}

function begin(
  taskId: string,
  nodeId: string,
  gatewayTaskId: string,
  kind = 'image.generate',
  modelId = 'model-image'
) {
  expect(
    beginExternalRunGatewayCall({
      taskId,
      projectId,
      nodeId,
      gatewayTaskId,
      kind,
      providerId: 'provider-1',
      modelId,
      connectionDigest: 'digest-1'
    })
  ).toBe(true)
}

function dumpRecoveryTables() {
  const db = getDb()
  return [
    'external_runs',
    'external_run_plans',
    'external_run_steps',
    'external_run_calls',
    'external_run_recovery_history'
  ].map((table) => ({
    table,
    rows: db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
  }))
}

describe('external run recovery ledger', () => {
  it('stores only IDs and safe states, converges through gateway facts and host reports', () => {
    const run = newRun()
    createExternalRunPlan(run.id, projectId, 7, 'single', [
      { nodeId: 'node-1', nodeType: 'image-gen' },
      { nodeId: 'node-2', nodeType: 'video' }
    ])

    const activePrecheck = recoveryPrecheckFor(projectId, run.id)
    expect(recoveryPrecheckOutput.parse(activePrecheck)).toMatchObject({
      state: 'accepted',
      planAvailable: true,
      recommended: 'none',
      counts: { total: 2, pending: 2 }
    })

    begin(run.id, 'node-1', 'gw-1')
    expect(recoveryPrecheckFor(projectId, run.id).counts).toMatchObject({
      dispatching: 1,
      pending: 1
    })
    expect(recoveryPrecheckFor(projectId, run.id).manual).toEqual([])

    markExternalRunGatewaySubmitted(run.id, 'gw-1', 'remote-1')
    expect(readRunRecoverySnapshot(run.id)?.steps[0]).toMatchObject({
      status: 'submitted',
      calls: [{ provider_task_id: 'remote-1', status: 'submitted' }]
    })

    // A late dispatch callback cannot downgrade a host-confirmed succeeded step.
    reportExternalRunStep({
      taskId: run.id,
      projectId,
      nodeId: 'node-1',
      status: 'succeeded'
    })
    settleExternalRunGatewayCall(run.id, 'gw-1', 'succeeded')
    begin(run.id, 'node-2', 'gw-2')
    reportExternalRunStep({
      taskId: run.id,
      projectId,
      nodeId: 'node-2',
      status: 'failed',
      errorCode: 'NODE_FAILED'
    })
    expect(readRunRecoverySnapshot(run.id)?.steps).toMatchObject([
      { node_id: 'node-1', status: 'succeeded' },
      { node_id: 'node-2', status: 'failed', error_code: 'NODE_FAILED' }
    ])

    settleRunStepsOnHostTerminal(run.id)
    const raw = getDb()
      .prepare('SELECT task_id,step_id,status,error_code FROM external_run_steps ORDER BY ordinal')
      .all() as Array<Record<string, unknown>>
    expect(raw).toEqual([
      { task_id: run.id, step_id: 'node-1', status: 'succeeded', error_code: null },
      { task_id: run.id, step_id: 'node-2', status: 'failed', error_code: 'NODE_FAILED' }
    ])
    // No prompt, request body, hidden config or key material may be stored in the ledger.
    const call = readRunRecoverySnapshot(run.id)?.steps[0].calls[0]
    expect(Object.keys(call ?? {})).not.toEqual(
      expect.arrayContaining(['prompt', 'body', 'apiKey', 'url'])
    )
  })

  it('plans single, subgraph and canvas scopes with upstream closure and no duplicates', () => {
    const node = (id: string) =>
      ({
        id,
        type: `type-${id}`,
        title: id,
        x: 0,
        y: 0,
        w: 100,
        h: 100,
        ports: [],
        params: {},
        content: { kind: 'text', text: '' },
        exec: { status: 'idle' },
        meta: { source: 'input', createdAt: 1 }
      }) as unknown as ProjectFile['nodes'][number]
    const file = {
      nodes: [node('a'), node('b'), node('c'), node('d')],
      edges: [
        { id: 'e1', from: { nodeId: 'a', portId: 'out' }, to: { nodeId: 'b', portId: 'in' } },
        { id: 'e2', from: { nodeId: 'b', portId: 'out' }, to: { nodeId: 'c', portId: 'in' } }
      ]
    } as unknown as ProjectFile
    expect(planStepsForNodes(file, 'single', ['c', 'a'])).toEqual([
      { nodeId: 'c', nodeType: 'type-c' }
    ])
    expect(planStepsForNodes(file, 'subgraph', ['c']).map((step) => step.nodeId)).toEqual([
      'a',
      'b',
      'c'
    ])
    const canvas = planStepsForNodes(file, 'canvas', []).map((step) => step.nodeId)
    expect(new Set(canvas).size).toBe(4)
    expect(canvas).toContain('d')
  })

  it('settles orphaned host steps conservatively: pending becomes skipped, dispatched becomes unknown', () => {
    const run = newRun()
    createExternalRunPlan(run.id, projectId, 3, 'single', [
      { nodeId: 'node-1', nodeType: 'image-gen' },
      { nodeId: 'node-2', nodeType: 'audio' },
      { nodeId: 'node-3', nodeType: 'video' }
    ])
    begin(run.id, 'node-1', 'gw-1')
    markExternalRunGatewaySubmitted(run.id, 'gw-1', 'remote-image-1')
    begin(run.id, 'node-2', 'gw-2')
    // node-3 stays pending: nobody has started it.
    const settled = settleOrphanedExternalRuns()
    expect(settled).toEqual([{ id: run.id, projectId, from: 'accepted' }])
    expect(readRunRecoverySnapshot(run.id)).toMatchObject({
      run: { status: 'failed', error: 'HOST_RESTARTED' },
      steps: [
        { node_id: 'node-1', status: 'unknown', error_code: 'HOST_RESTARTED' },
        { node_id: 'node-2', status: 'unknown', error_code: 'HOST_RESTARTED' },
        { node_id: 'node-3', status: 'skipped', error_code: null }
      ]
    })
    expect(readRunRecoverySnapshot(run.id)?.steps[0].calls[0]).toMatchObject({
      status: 'unknown',
      provider_task_id: 'remote-image-1'
    })
  })

  it('precheck is read-only and separates recoverable calls from manual reconciliation', () => {
    const run = newRun()
    createExternalRunPlan(run.id, projectId, 3, 'single', [
      { nodeId: 'node-1', nodeType: 'image-gen' },
      { nodeId: 'node-2', nodeType: 'audio' }
    ])
    begin(run.id, 'node-1', 'gw-1')
    markExternalRunGatewaySubmitted(run.id, 'gw-1', 'remote-image-1')
    begin(run.id, 'node-2', 'gw-2', 'speech.synthesize', 'model-speech')
    settleOrphanedExternalRuns()

    const before = dumpRecoveryTables()
    const first = recoveryPrecheckFor(projectId, run.id)
    const second = recoveryPrecheckFor(projectId, run.id)
    expect(dumpRecoveryTables()).toEqual(before)
    expect(recoveryPrecheckOutput.parse(first).recommended).toBe('run.recover')
    expect(first.recoverable).toEqual([
      expect.objectContaining({
        stepId: 'node-1',
        gatewayTaskId: 'gw-1',
        providerTaskId: 'remote-image-1',
        kind: 'image.generate'
      })
    ])
    expect(first.manual).toEqual([
      { stepId: 'node-2', nodeId: 'node-2', code: 'MANUAL_RECONCILIATION_REQUIRED' }
    ])
    expect(second.counts).toEqual(first.counts)
    expect(second.recoverable).toEqual(first.recoverable)
  })

  it('recovers the original supplier task only, without submitting a new generation', async () => {
    const run = newRun()
    createExternalRunPlan(run.id, projectId, 3, 'single', [
      { nodeId: 'node-1', nodeType: 'image-gen' }
    ])
    begin(run.id, 'node-1', 'gw-1')
    markExternalRunGatewaySubmitted(run.id, 'gw-1', 'remote-image-1')
    settleOrphanedExternalRuns()
    gatewayMocks.recoverImage.mockResolvedValue({ status: 'succeeded', mediaId: 'media-recovered' })

    const result = recoverRunOutput.parse(await recoverExternalRun(projectId, run.id))
    expect(result).toMatchObject({
      state: 'failed',
      outcome: 'recovered',
      recovered: [
        { stepId: 'node-1', nodeId: 'node-1', kind: 'image.generate', mediaId: 'media-recovered' }
      ],
      pending: [],
      failed: [],
      blocked: [],
      manual: []
    })
    expect(result.steps[0]).toMatchObject({ status: 'succeeded', errorCode: null })
    expect(gatewayMocks.recoverImage).toHaveBeenCalledTimes(1)
    expect(gatewayMocks.recoverImage).toHaveBeenCalledWith('gw-1', projectId)
    expect(gatewayMocks.recoverSpeech).not.toHaveBeenCalled()
    expect(gatewayMocks.controlVideo).not.toHaveBeenCalled()
    expect(recoveryPrecheckFor(projectId, run.id).recommended).toBe('none')
    const history = getDb()
      .prepare('SELECT outcome,detail_code,counts_json FROM external_run_recovery_history')
      .all()
    expect(history).toEqual([
      {
        outcome: 'recovered',
        detail_code: null,
        counts_json: JSON.stringify({ recovered: 1, pending: 0, failed: 0, blocked: 0, manual: 0 })
      }
    ])
    // The Run itself stays failed; recovery never rewrites the host's terminal receipt.
    expect(readRunRecoverySnapshot(run.id)?.run.status).toBe('failed')
  })

  it('requires manual reconciliation when the supplier task id is missing, without network calls', async () => {
    const run = newRun()
    createExternalRunPlan(run.id, projectId, 3, 'single', [
      { nodeId: 'node-1', nodeType: 'image-gen' }
    ])
    begin(run.id, 'node-1', 'gw-1')
    settleOrphanedExternalRuns()
    expect(recoveryPrecheckFor(projectId, run.id)).toMatchObject({
      recommended: 'manual_reconciliation',
      recoverable: [],
      manual: [{ stepId: 'node-1', nodeId: 'node-1' }]
    })
    await expect(recoverExternalRun(projectId, run.id)).rejects.toMatchObject({
      code: 'MANUAL_RECONCILIATION_REQUIRED'
    })
    expect(gatewayMocks.recoverImage).not.toHaveBeenCalled()
    expect(gatewayMocks.recoverSpeech).not.toHaveBeenCalled()
    expect(gatewayMocks.controlVideo).not.toHaveBeenCalled()
    expect(getDb()
      .prepare('SELECT outcome,detail_code FROM external_run_recovery_history')
      .all()).toEqual([
      { outcome: 'manual_reconciliation_required', detail_code: 'MANUAL_RECONCILIATION_REQUIRED' }
    ])
  })

  it('still requires manual reconciliation when a failed host step hides an unknown in-flight call', async () => {
    const run = newRun()
    createExternalRunPlan(run.id, projectId, 3, 'single', [
      { nodeId: 'node-1', nodeType: 'image-gen' }
    ])
    begin(run.id, 'node-1', 'gw-1')
    reportExternalRunStep({
      taskId: run.id,
      projectId,
      nodeId: 'node-1',
      status: 'failed',
      errorCode: 'NODE_FAILED'
    })
    reportExternalRun(run.id, 'failed', { projectId, error: 'HOST_RESTARTED' })
    settleRunStepsOnHostTerminal(run.id)
    // The host failure is persisted, but the gateway call has no known outcome.
    expect(readRunRecoverySnapshot(run.id)?.steps[0]).toMatchObject({
      status: 'failed',
      calls: [{ status: 'unknown', provider_task_id: null }]
    })
    expect(recoveryPrecheckFor(projectId, run.id)).toMatchObject({
      recommended: 'manual_reconciliation',
      recoverable: [],
      manual: [{ stepId: 'node-1', nodeId: 'node-1' }]
    })
  })

  it('treats legacy failed runs without a plan as manual reconciliation instead of guessing', async () => {
    const run = newRun()
    settleOrphanedExternalRuns()
    const precheck = recoveryPrecheckFor(projectId, run.id)
    expect(precheck).toMatchObject({ planAvailable: false, recommended: 'manual_reconciliation' })
    await expect(recoverExternalRun(projectId, run.id)).rejects.toMatchObject({
      code: 'MANUAL_RECONCILIATION_REQUIRED'
    })
  })

  it('returns partial when one step is recovered and another still needs manual checks', async () => {
    const run = newRun()
    createExternalRunPlan(run.id, projectId, 3, 'single', [
      { nodeId: 'node-1', nodeType: 'image-gen' },
      { nodeId: 'node-2', nodeType: 'audio' }
    ])
    begin(run.id, 'node-1', 'gw-1')
    markExternalRunGatewaySubmitted(run.id, 'gw-1', 'remote-image-1')
    begin(run.id, 'node-2', 'gw-2', 'speech.synthesize', 'model-speech')
    settleOrphanedExternalRuns()
    gatewayMocks.recoverImage.mockResolvedValue({ status: 'succeeded', mediaId: 'media-1' })
    const result = recoverRunOutput.parse(await recoverExternalRun(projectId, run.id))
    expect(result.outcome).toBe('partial')
    expect(result.recovered).toHaveLength(1)
    expect(result.manual).toEqual([
      { stepId: 'node-2', nodeId: 'node-2', code: 'MANUAL_RECONCILIATION_REQUIRED' }
    ])
  })

  it.each([
    ['pending', { status: 'pending' }, 'pending', 'submitted', 'submitted'],
    ['failed', { status: 'failed', errorCode: 'UPSTREAM_FAILED' }, 'failed', 'failed', 'failed'],
    ['blocked', { status: 'blocked', errorCode: 'PROVIDER_DRIFTED' }, 'blocked', 'unknown', 'unknown']
  ] as const)(
    'maps supplier recovery status %s without inventing success',
    async (_name, supplierResult, outcome, callStatus, stepStatus) => {
      const run = newRun()
      createExternalRunPlan(run.id, projectId, 3, 'single', [
        { nodeId: 'node-1', nodeType: 'audio' }
      ])
      begin(run.id, 'node-1', 'gw-1', 'speech.synthesize', 'model-speech')
      markExternalRunGatewaySubmitted(run.id, 'gw-1', 'remote-voice-1')
      settleOrphanedExternalRuns()
      gatewayMocks.recoverSpeech.mockResolvedValue(supplierResult)
      const result = recoverRunOutput.parse(await recoverExternalRun(projectId, run.id))
      expect(result.outcome).toBe(outcome)
      const snapshot = readRunRecoverySnapshot(run.id)
      expect(snapshot?.steps[0].calls[0].status).toBe(callStatus)
      expect(snapshot?.steps[0].status).toBe(stepStatus)
      if (outcome === 'pending')
        expect(result.pending).toEqual([
          {
            stepId: 'node-1',
            nodeId: 'node-1',
            kind: 'speech.synthesize',
            providerTaskId: 'remote-voice-1'
          }
        ])
      if (outcome === 'failed')
        expect(result.failed).toEqual([
          {
            stepId: 'node-1',
            nodeId: 'node-1',
            kind: 'speech.synthesize',
            errorCode: 'UPSTREAM_FAILED'
          }
        ])
      if (outcome === 'blocked')
        expect(result.blocked).toEqual([
          {
            stepId: 'node-1',
            nodeId: 'node-1',
            kind: 'speech.synthesize',
            errorCode: 'PROVIDER_DRIFTED'
          }
        ])
    }
  )

  it('routes original-task recovery by capability and rejects active runs or foreign projects', async () => {
    const active = newRun()
    await expect(recoverExternalRun(projectId, active.id)).rejects.toMatchObject({
      code: 'RESOURCE_BUSY'
    })
    expect(() => recoveryPrecheckFor('other-project', active.id)).toThrow('NOT_FOUND')
    await expect(recoverExternalRun('other-project', active.id)).rejects.toMatchObject({
      code: 'NOT_FOUND'
    })

    const run = newRun()
    createExternalRunPlan(run.id, projectId, 3, 'single', [
      { nodeId: 'node-1', nodeType: 'video' }
    ])
    begin(run.id, 'node-1', 'gw-video', 'video.generate', 'model-video')
    markExternalRunGatewaySubmitted(run.id, 'gw-video', 'remote-video-1')
    settleOrphanedExternalRuns()
    gatewayMocks.controlVideo.mockResolvedValue({ status: 'success', mediaId: 'media-video' })
    const result = recoverRunOutput.parse(await recoverExternalRun(projectId, run.id))
    expect(result.outcome).toBe('recovered')
    expect(result.recovered[0]).toMatchObject({
      kind: 'video.generate',
      mediaId: 'media-video'
    })
    expect(gatewayMocks.controlVideo).toHaveBeenCalledWith('gw-video', false)
  })

  it('emits registered recovery diagnostics with counts and stable codes only', async () => {
    const events: Array<Record<string, unknown>> = []
    setGatewayEventSink({ emit: (event) => events.push(event as Record<string, unknown>) })
    try {
      const run = newRun()
      createExternalRunPlan(run.id, projectId, 3, 'single', [
        { nodeId: 'node-1', nodeType: 'image-gen' }
      ])
      begin(run.id, 'node-1', 'gw-1')
      markExternalRunGatewaySubmitted(run.id, 'gw-1', 'remote-secret-task-id')
      settleOrphanedExternalRuns()
      gatewayMocks.recoverImage.mockResolvedValue({ status: 'succeeded', mediaId: 'media-1' })
      await recoverExternalRun(projectId, run.id)
      expect(events.map((event) => event.event)).toEqual([
        'agent.run_recovery.started',
        'agent.run_recovery.completed'
      ])
      expect(events[0].attributes).toEqual({ recoverable: 1, manual: 0 })
      expect(events[1]).toMatchObject({
        status: 'success',
        attributes: {
          outcome: 'recovered',
          recovered: 1,
          pending: 0,
          failed: 0,
          blocked: 0,
          manual: 0
        }
      })
      const serialized = JSON.stringify(events)
      expect(serialized).not.toContain('remote-secret-task-id')
      expect(serialized).not.toContain('gw-1')
      expect(serialized).not.toContain('secret')
      expect(serialized).not.toContain('http')
    } finally {
      setGatewayEventSink(null)
    }
  })

  it('returns nothing_to_recover for a completed run whose steps already succeeded', async () => {
    const run = newRun()
    createExternalRunPlan(run.id, projectId, 3, 'single', [
      { nodeId: 'node-1', nodeType: 'image-gen' }
    ])
    begin(run.id, 'node-1', 'gw-1')
    settleExternalRunGatewayCall(run.id, 'gw-1', 'succeeded')
    settleOrphanedExternalRuns()
    const result = recoverRunOutput.parse(await recoverExternalRun(projectId, run.id))
    expect(result.outcome).toBe('nothing_to_recover')
    expect(result.steps[0].status).toBe('succeeded')
  })
})
