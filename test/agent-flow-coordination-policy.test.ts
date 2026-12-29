import { describe, expect, it } from 'vitest'
import {
  sampleCoordinationClock,
  startCoordinationClock
} from '../src/main/agent-flow/coordination-clock'
import {
  classifyCoordinationStart,
  coordinationStartDigest,
  coordinationResumeDigest,
  fitsStepBudget,
  isCurrentAssignment,
  planHumanDispatch,
  reworkBudgetBlock
} from '../src/main/agent-flow/coordination-policy'

const t0 = 1_000_000
const limit = 600_000
const active = { maxActiveMs: limit, timePolicy: 'active-only-v1' } as const
const stepRun = { decisions: 0, config: { maxSteps: 2 }, waitRevision: 0, children: [] }

describe('Coordination clock: only the host can close an execution interval', () => {
  it.each([599, 600, 601])('legacy and active execution: both charge %is', (seconds) => {
    const elapsed = seconds * 1000
    const legacy = startCoordinationClock(undefined, t0)
    const modern = startCoordinationClock(active, t0)
    expect(legacy.executionClock).toBeUndefined()
    for (const timing of [legacy, modern]) {
      const result = sampleCoordinationClock(timing, limit, t0 + elapsed)
      expect(result.remainingMs).toBe(Math.max(0, limit - elapsed))
    }
  })

  it('leaves an old absolute deadline unchanged on continuation, even from a waiting checkpoint', () => {
    const old = { startedAt: t0, deadlineAt: t0 + 500_000 }
    const wait = sampleCoordinationClock(old, limit, t0 + 1000, false)
    const restart = sampleCoordinationClock(wait.timing, limit, t0 + 601_000, true)
    expect(restart.timing).toEqual(old)
    expect(restart.remainingMs).toBe(0)
    expect(sampleCoordinationClock({ startedAt: t0 }, limit, t0 + limit).remainingMs).toBe(0)
  })

  it('preserves a pure wait through a restart, day rollover, and multiple resumes', () => {
    const initial = startCoordinationClock(active, t0)
    const waiting = sampleCoordinationClock(initial, limit, t0 + 2_000, false)
    const resumed = sampleCoordinationClock(
      JSON.parse(JSON.stringify(waiting.timing)),
      limit,
      t0 + 601_000,
      true
    )
    expect(resumed.remainingMs).toBe(598_000)
    expect(resumed.timing.deadlineAt).toBe(t0 + 1_199_000)
    const paused = sampleCoordinationClock(resumed.timing, limit, t0 + 603_000, false)
    const next = sampleCoordinationClock(paused.timing, limit, t0 + 86_400_000, true)
    expect(next.remainingMs).toBe(596_000)
    expect(next.timing.executionClock?.usedMs).toBe(4_000)
    expect(initial.executionClock?.usedMs).toBe(0)
  })

  it('charges the union of overlapping work, never a sum or an early sibling wait', () => {
    let timing = startCoordinationClock(active, t0)
    // A: 0..100, B: 25..150, C: 200..235. A waits while B still runs.
    for (const [elapsed, running] of [
      [25, true],
      [100, true],
      [150, false],
      [200, true],
      [235, false]
    ] as const) {
      timing = sampleCoordinationClock(timing, limit, t0 + elapsed, running).timing
    }
    expect(timing.executionClock?.usedMs).toBe(185)
    expect(sampleCoordinationClock(timing, limit, t0 + limit, true).remainingMs).toBe(limit - 185)
  })

  it('respects an explicit wall deadline during a human wait', () => {
    const start = startCoordinationClock({ ...active, maxWallMs: 605_000 }, t0)
    const waiting = sampleCoordinationClock(start, limit, t0 + 1_000, false).timing
    const resume = sampleCoordinationClock(waiting, limit, t0 + 601_000, true)
    expect(resume.remainingMs).toBe(4_000)
    expect(resume.timing.deadlineAt).toBe(t0 + 605_000)
    expect(sampleCoordinationClock(waiting, limit, t0 + 605_000, true).remainingMs).toBe(0)
    expect(startCoordinationClock({ ...active, maxWallMs: 100 }, t0).deadlineAt).toBe(t0 + 100)
  })

  it('does not refund time on a backward clock or silently forgive a lost open interval', () => {
    const open = sampleCoordinationClock(startCoordinationClock(active, t0), limit, t0 + 5_000)
    const earlier = sampleCoordinationClock(open.timing, limit, t0 + 2_000)
    expect(earlier.remainingMs).toBe(open.remainingMs)
    expect(earlier.timing.executionClock?.checkpointAt).toBe(t0 + 5_000)
    expect(
      sampleCoordinationClock(
        JSON.parse(JSON.stringify(earlier.timing)),
        limit,
        t0 + 601_000,
        false
      ).remainingMs
    ).toBe(0)
  })

  it('fails closed on a corrupt running checkpoint', () => {
    const damaged = startCoordinationClock(active, t0)
    damaged.executionClock!.usedMs = -1
    expect(sampleCoordinationClock(damaged, limit, t0).remainingMs).toBe(0)
  })
})

describe('Coordination step and rework preflight', () => {
  it('opens once, waits without commands, applies one submission, leaves one step for downstream', () => {
    const first = planHumanDispatch(stepRun, 'writer-1', false)
    expect(first).toMatchObject({ kind: 'dispatch', charge: 1 })
    const waiting = {
      ...stepRun,
      decisions: 1,
      waitRevision: 1,
      children: [{ taskId: 'writer-1', state: 'waiting' }]
    }
    for (let i = 0; i < 5; i++)
      expect(planHumanDispatch(waiting, 'writer-1', false)).toEqual({ kind: 'wait' })
    const submit = planHumanDispatch(waiting, 'writer-1', true)
    expect(submit).toMatchObject({ kind: 'dispatch', charge: 0 })
    expect(planHumanDispatch(waiting, 'writer-1', true)).toEqual(submit)
    if (first.kind !== 'dispatch' || submit.kind !== 'dispatch')
      throw new Error('dispatch expected')
    expect(first.commandId).not.toBe(submit.commandId)
    expect(fitsStepBudget(waiting)).toBe(true)
    expect(fitsStepBudget({ ...waiting, decisions: 2 })).toBe(false)
  })

  it('charges distinct loop/rework task IDs, honors controls and does not reopen terminal children', () => {
    const run = {
      ...stepRun,
      decisions: 1,
      waitRevision: 1,
      children: [{ taskId: 'task-a', state: 'waiting' }]
    }
    expect(planHumanDispatch(run, 'task-b', false)).toMatchObject({ kind: 'dispatch', charge: 1 })
    expect(planHumanDispatch({ ...run, controlSteps: 1 }, 'task-b', false)).toEqual({
      kind: 'blocked',
      code: 'AGENT_BUDGET_EXHAUSTED'
    })
    expect(planHumanDispatch({ ...run, controlSteps: 1 }, 'task-a', true)).toMatchObject({
      kind: 'dispatch',
      charge: 0
    })
    expect(
      planHumanDispatch(
        { ...run, children: [{ taskId: 'task-a', state: 'completed' }] },
        'task-a',
        true
      )
    ).toEqual({ kind: 'blocked', code: 'RESUME_CONFLICT' })
    expect(fitsStepBudget(run, 2)).toBe(false)
  })

  it('prevents stale work from invalidating delivered output after preview', () => {
    const run = {
      ...stepRun,
      ...startCoordinationClock(undefined, t0),
      config: { maxSteps: 2, executionMode: 'graph' },
      decisions: 2
    }
    const original = structuredClone(run)
    expect(reworkBudgetBlock(run, 2, t0 + 599_000)).toBeUndefined()
    expect(reworkBudgetBlock(run, 2, t0 + limit)).toBe('AGENT_BUDGET_EXHAUSTED')
    expect(reworkBudgetBlock(run, 2, t0 + 601_000)).toBe('AGENT_BUDGET_EXHAUSTED')
    expect(run).toEqual(original)
    const fixed = { ...run, config: { maxSteps: 3, executionMode: 'fixed-order' } }
    expect(reworkBudgetBlock(fixed, 1, t0)).toBeUndefined()
    expect(reworkBudgetBlock(fixed, 2, t0)).toBe('AGENT_BUDGET_EXHAUSTED')
  })
})

describe('Start request identity and assignment projection', () => {
  const start = {
    projectId: 'p',
    nodeId: 'c',
    action: 'start' as const,
    requestId: 'fresh-1',
    traceId: 't',
    spanId: 's'
  }
  const row = {
    projectId: 'p',
    nodeId: 'c',
    taskId: 'fresh-1',
    startDigest: coordinationStartDigest(start)
  }
  it('returns a historical read, not a fresh bind, even after the second run', () => {
    expect(classifyCoordinationStart(start, null)).toBe('new')
    expect(classifyCoordinationStart(start, row, 'fresh-1')).toBe('current')
    expect(
      classifyCoordinationStart({ ...start, traceId: 'new', spanId: 'new' }, row, 'fresh-2')
    ).toBe('historical')
    expect(classifyCoordinationStart(start, { ...row, startDigest: undefined }, 'fresh-2')).toBe(
      'historical'
    )
    expect(classifyCoordinationStart({ ...start, projectId: 'p2' }, null)).toBe('new')
  })

  it('rejects changed business arguments, including changed order, but not refreshed telemetry', () => {
    const request = { ...start, routedInputEdgeIds: ['a', 'b'] }
    const stored = { ...row, startDigest: coordinationStartDigest(request) }
    expect(classifyCoordinationStart({ ...request, routedInputEdgeIds: ['b', 'a'] }, stored)).toBe(
      'conflict'
    )
    expect(classifyCoordinationStart({ ...start, nodeId: 'c2' }, row)).toBe('conflict')
    expect(
      classifyCoordinationStart({ ...start, runOrigin: 'external', externalClientId: 'cli' }, row)
    ).toBe('conflict')
    expect(classifyCoordinationStart(request, { ...row, startDigest: undefined })).toBe('conflict')
  })

  it('hides the previous expert until the current run owns that assignment, including local rewinds', () => {
    const current = {
      projectId: 'p',
      taskId: 'fresh-2',
      children: [{ nodeId: 'e', taskId: 'expert-2' }]
    }
    const next = {
      projectId: 'p',
      agentNodeId: 'e',
      taskId: 'expert-2',
      coordinatorTaskId: 'fresh-2'
    }
    expect(
      isCurrentAssignment(current, { ...next, taskId: 'expert-1', coordinatorTaskId: 'fresh-1' })
    ).toBe(false)
    expect(isCurrentAssignment({ ...current, children: [] }, next)).toBe(false)
    expect(isCurrentAssignment(current, { ...next, projectId: 'other' })).toBe(false)
    expect(isCurrentAssignment(current, next)).toBe(true)
    expect(
      isCurrentAssignment(current, { ...next, taskId: 'revision', parentTaskId: 'expert-2' })
    ).toBe(true)
    expect(
      isCurrentAssignment(
        { ...current, children: [...current.children, { nodeId: 'e', taskId: 'expert-rework' }] },
        next
      )
    ).toBe(false)
  })
})

it('V2 H04 confirmation is evidence, not retry intent', () => {
  const input={projectId:'p',nodeId:'n',action:'continue' as const,requestId:'r',traceId:'t',spanId:'s',
    eventId:'e',expectedTaskId:'task',expectedWaitRevision:1,humanConfirmed:'gui' as const}
  const digest=coordinationResumeDigest(input)
  expect(coordinationResumeDigest({...input,requestId:'later',humanConfirmed:undefined})).toBe(digest)
  expect(coordinationResumeDigest({...input,expectedWaitRevision:2})).not.toBe(digest)
  expect(coordinationResumeDigest({...input,contextMaterial:'different'})).not.toBe(digest)
})
