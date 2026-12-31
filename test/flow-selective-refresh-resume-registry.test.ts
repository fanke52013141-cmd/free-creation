import { expect, it } from 'vitest'
import { operationDirectory, operationSpec, type AccessOperationId } from '../src/shared/agent-access/registry'
import { IPC } from '../src/shared/contracts'
import { RefreshDiscoverResultSchema, RefreshResultSchema } from '../src/shared/agent-flow/selective-refresh-transport'

it('registers strict discover and exact C4 resume across the same CLI/MCP/IPC contract', () => {
  const scope = { projectId: 'p', coordinatorId: 'c', runId: 'r' }
  const resume = {
    ...scope,
    operationId: 'refresh',
    nodeId: 'child',
    taskId: 'new-wait',
    waitRevision: 2
  }
  const discover = operationSpec('flowStage.refresh.discover' as AccessOperationId)
  const advance = operationSpec('flowStage.refresh.resume' as AccessOperationId)
  expect(discover.effect).toBe('read')
  expect(discover.input.safeParse(scope).success).toBe(true)
  expect(discover.input.safeParse({ ...scope, operationId: 'guessed' }).success).toBe(false)
  expect(advance.effect).toBe('execute')
  expect(advance.input.safeParse(resume).success).toBe(true)
  for (const extra of [
    { humanConfirmed: true },
    { decision: 'approve' },
    { value: 'forged' },
    { actor: 'local-owner' },
    { confirmCost: true },
    { waitRevision: 0 }
  ])
    expect(advance.input.safeParse({ ...resume, ...extra }).success).toBe(false)
  expect(Object.keys(IPC.flowStage)).toContain('refreshDiscover')
  expect(Object.keys(IPC.flowStage)).toContain('refreshResume')
  const historical = {
    sourceStageNodeId: 'role', sourceStageKey: 'role', sourceNodeId: 'role-tool',
    sourcePortId: 'out', previousVersionId: 'old', previousOrdinal: 3
  }
  const result = (value: object) => ({
    selectiveRefreshNodeIds: ['board'], receipt: null, resumeAvailable: false,
    staleStageBindings: [{ nodeId: 'board', stageKey: 'board', oldOutputRefs: [], inputs: [value] }]
  })
  const full = { ...historical, currentVersionId: 'new', currentOrdinal: 7 }
  const contract = operationDirectory().find((o) => o.operationId === 'flowStage.refresh.discover')!
  expect(contract.outputSchema).toBeTruthy()
  expect(RefreshDiscoverResultSchema.safeParse(result(historical)).success).toBe(true)
  expect(RefreshDiscoverResultSchema.safeParse(result(full)).success).toBe(true)
  for (const invalid of [
    { ...historical, currentVersionId: 'new' },
    { ...historical, currentOrdinal: 7 },
    { ...historical, currentVersionId: undefined },
    { ...historical, currentVersionId: 'new', currentOrdinal: 0 },
    { ...full, source: 'invented' }
  ]) expect(RefreshDiscoverResultSchema.safeParse(result(invalid)).success).toBe(false)

})

it('allows one exact new C4 wait, never a client supplied decision or terminal wait payload', () => {
  const schema = operationSpec('flowStage.refresh.resume' as AccessOperationId).input
  const base = {
    projectId: 'p',
    coordinatorId: 'c',
    runId: 'r',
    operationId: 'intent',
    nodeId: 'child',
    taskId: 'new-task',
    waitRevision: 3
  }
  expect(schema.safeParse(base).success).toBe(true)
  expect(schema.safeParse({ ...base, waitRevision: Number.MAX_SAFE_INTEGER + 1 }).success).toBe(
    false
  )
  const wait = { nodeId: 'child', taskId: 'new-task', waitRevision: 3 }
  const receipt = {
    operationId: 'intent',
    approvedNodeIds: ['child'],
    completed: [],
    retainedStale: ['child']
  }
  expect(
    RefreshResultSchema.safeParse({ ...receipt, state: 'waiting', humanWait: wait }).success
  ).toBe(true)
  expect(RefreshResultSchema.safeParse({ ...receipt, state: 'waiting' }).success).toBe(false)
  expect(
    RefreshResultSchema.safeParse({
      ...receipt,
      state: 'waiting',
      humanWait: { ...wait, submitted: true }
    }).success
  ).toBe(false)
  expect(
    RefreshResultSchema.safeParse({ ...receipt, state: 'completed', humanWait: wait }).success
  ).toBe(false)
})
