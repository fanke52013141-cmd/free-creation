// Actual local Agent dispatch + project/receipt/run SQLite. Only the desktop IPC endpoint is stubbed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalAccessService } from '../src/main/agent-access/service'
import type { AccessDesktop } from '../src/main/agent-access/desktop'
import { getExternalRun, reportExternalRun } from '../src/main/agent-access/runs'
import { closeDb, getDb } from '../src/main/store/db'
import { createProject, saveProject } from '../src/main/store/projects.repo'
import type { CanvasNode } from '../src/shared/types'

const keyFor = (): string => Date.now() + ':' + randomUUID()
const originalDir = process.env.CANVAS_DATA_DIR
let dir: string
let active: string | null
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fc-qa-whole-run-'))
  process.env.CANVAS_DATA_DIR = dir
  active = null
})
afterEach(() => {
  closeDb()
  if (originalDir === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = originalDir
  rmSync(dir, { recursive: true, force: true })
})

function fixture(count = 51, terminalBeforeAck = false) {
  const projectId = createProject('QA whole canvas').id
  const nodes: CanvasNode[] = Array.from({ length: count }, (_, n) => ({
    id: 'shape:q' + n,
    type: 'text',
    contractVersion: 3,
    title: 'QA',
    x: n,
    y: 0,
    w: 340,
    h: 260,
    ports: [],
    params: {},
    content: { kind: 'text', text: 'value ' + n },
    exec: { status: 'idle' },
    meta: { source: 'input', createdAt: 1 }
  }))
  const { graphVersion } = saveProject({ id: projectId, graph: { nodes, edges: [], groups: [] } })!
  active = projectId
  const host = { scopeHash: 'a'.repeat(64), nodeCount: count, edgeCount: 0 }
  const run = vi.fn<AccessDesktop['run']>(async (request) => {
    switch (request.action) {
      case 'canvas-run-plan':
        return { graphVersion, result: { ...host } }
      case 'execute-canvas':
        expect(request.expectedScopeHash).toBe(host.scopeHash)
        expect(request.expectedGraphVersion).toBe(graphVersion)
        expect(request.nodeIds).toBeUndefined()
        if (!request.taskId || !getExternalRun(request.taskId)) throw new Error('missing admission')
        reportExternalRun(request.taskId, 'running', { projectId })
        if (terminalBeforeAck) reportExternalRun(request.taskId, 'completed', { projectId })
        return { graphVersion }
      case 'cancel-run':
        return { graphVersion }
      default:
        throw new Error('Unexpected desktop action: ' + request.action)
    }
  })
  const service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(dir, 'agent-exports'),
    activeProjectId: () => active,
    desktop: { run, ask: vi.fn(), probeWorkbench: async () => true }
  })
  const call = (operationId: string, input: Record<string, unknown>, idempotencyKey = keyFor()) =>
    service.dispatch({
      apiVersion: 1,
      operationVersion: 1,
      operationId,
      input,
      requestId: randomUUID(),
      expectedDataStoreId: service.dataStoreId,
      idempotencyKey
    })
  const persisted = () =>
    (getDb().prepare('SELECT COUNT(*) AS n FROM external_runs').get() as { n: number }).n
  const actions = (name: string) => run.mock.calls.filter(([request]) => request.action === name)
  const input = { projectId, expectedGraphVersion: graphVersion, expectedScopeHash: host.scopeHash }
  return { projectId, graphVersion, nodes, host, call, actions, input, persisted }
}

describe('whole canvas as a single external Agent task', () => {
  it('plans 51 independent roots read-only, submits once, replays the ID, cancels that ID once and reads the true final state', async () => {
    const f = fixture()
    const preview = await f.call('graph.runPlan', { projectId: f.projectId })
    expect(preview.data).toMatchObject({
      projectId: f.projectId,
      mode: 'canvas',
      graphVersion: f.graphVersion,
      ...f.host
    })
    expect(f.persisted()).toBe(0)
    const key = keyFor()
    const submitted = await f.call('graph.execute', f.input, key)
    expect(submitted.data).toMatchObject({ accepted: true, mode: 'canvas', ...f.host })
    const taskId = (submitted.data as { taskId: string }).taskId
    expect(typeof taskId).toBe('string')
    const replay = await f.call('graph.execute', f.input, key)
    expect(replay.data).toMatchObject({ taskId })
    expect(f.actions('execute-canvas')).toHaveLength(1)
    expect(f.persisted()).toBe(1)
    expect((await f.call('run.get', { projectId: f.projectId, taskId })).data).toMatchObject({
      taskId,
      state: 'running',
      mode: 'canvas',
      graphVersion: f.graphVersion,
      ...f.host
    })
    expect((await f.call('run.get', { projectId: f.projectId, taskId })).data).not.toHaveProperty(
      'nodeIds'
    )
    expect((await f.call('graph.execute', f.input)).error?.code).toBe('RESOURCE_BUSY')
    const other = createProject('QA another project').id
    expect((await f.call('run.cancel', { projectId: other, taskId })).error?.code).toBe('NOT_FOUND')
    expect(f.actions('cancel-run')).toHaveLength(0)
    const cancelKey = keyFor()
    const stop = await f.call('run.cancel', { projectId: f.projectId, taskId }, cancelKey)
    expect(stop.data).toMatchObject({ taskId, state: 'cancel-requested', delivery: 'acknowledged' })
    expect(
      (await f.call('run.cancel', { projectId: f.projectId, taskId }, cancelKey)).data
    ).toMatchObject({ taskId })
    expect(f.actions('cancel-run')).toHaveLength(1)
    expect(f.actions('cancel-run')[0][0].taskId).toBe(taskId)
    // A transport ACK is not proof that work stopped. Only the host can report terminal state.
    expect(getExternalRun(taskId)?.status).toBe('cancel-requested')
    reportExternalRun(taskId, 'cancelled', { projectId: f.projectId })
    expect(
      (await f.call('run.wait', { projectId: f.projectId, taskId, timeoutMs: 1000 })).data
    ).toMatchObject({ taskId, state: 'cancelled', mode: 'canvas', nodeCount: 51 })
    expect((await f.call('run.cancel', { projectId: f.projectId, taskId })).data).toMatchObject({
      state: 'cancelled',
      cancelRequested: false,
      delivery: 'not-needed'
    })
    expect(f.actions('cancel-run')).toHaveLength(1)
    expect(f.persisted()).toBe(1)
  })

  it('does not roll the receipt back to accepted when the real host terminal report preceded the acknowledgement', async () => {
    const f = fixture(51, true)
    const accepted = await f.call('graph.execute', f.input)
    expect(accepted.data).toMatchObject({
      accepted: true,
      state: 'completed',
      mode: 'canvas',
      nodeCount: 51
    })
    const taskId = (accepted.data as { taskId: string }).taskId
    expect(
      (await f.call('run.wait', { projectId: f.projectId, taskId, timeoutMs: 1000 })).data
    ).toMatchObject({ state: 'completed', taskId })
    expect(f.persisted()).toBe(1)
  })

  it('does not pretend cancellation was delivered to a closed canvas or overwrite a real human handoff with success', async () => {
    const f = fixture()
    const accepted = await f.call('graph.execute', f.input)
    const taskId = (accepted.data as { taskId: string }).taskId
    active = null
    expect((await f.call('run.cancel', { projectId: f.projectId, taskId })).data).toMatchObject({
      state: 'cancel-requested',
      delivery: 'unconfirmed'
    })
    expect(f.actions('cancel-run')).toHaveLength(0)
    reportExternalRun(taskId, 'handed-off', {
      projectId: f.projectId,
      handoffNodeId: f.nodes[0].id
    })
    expect(
      (await f.call('run.wait', { projectId: f.projectId, taskId, timeoutMs: 1000 })).data
    ).toMatchObject({ state: 'handed-off', handoffNodeId: f.nodes[0].id, hostResident: false })
    expect((await f.call('run.cancel', { projectId: f.projectId, taskId })).data).toMatchObject({
      state: 'handed-off',
      cancelRequested: false,
      delivery: 'not-needed'
    })
  })

  it('returns an empty plan but refuses to reserve a run or notify the renderer', async () => {
    const f = fixture(0)
    expect((await f.call('graph.runPlan', { projectId: f.projectId })).data).toMatchObject({
      nodeCount: 0
    })
    expect((await f.call('graph.execute', f.input)).error?.code).toBe('EMPTY_CANVAS')
    expect(f.persisted()).toBe(0)
    expect(f.actions('execute-canvas')).toHaveLength(0)
  })

  it('retains the explicit 50-node cap and rejects caller-selected nodes, supplied inputs and auto-approval on the canvas operation', async () => {
    const f = fixture()
    const explicit = await f.call('node.execute', {
      projectId: f.projectId,
      expectedGraphVersion: f.graphVersion,
      mode: 'subgraph',
      nodeIds: f.nodes.map((n) => n.id)
    })
    expect(explicit.error?.code).toBe('INVALID_INPUT')
    for (const extra of [
      { nodeIds: [f.nodes[0].id] },
      { inputs: [] },
      { confirmPaidRerun: true }
    ]) {
      expect((await f.call('graph.execute', { ...f.input, ...extra })).error?.code).toBe(
        'INVALID_INPUT'
      )
    }
    expect(f.persisted()).toBe(0)
    expect(f.actions('execute-canvas')).toHaveLength(0)
  })

  it('rejects wrong active project, stale revision and changed host scope without starting a task', async () => {
    const f = fixture()
    active = createProject('Opened instead').id
    expect((await f.call('graph.execute', f.input)).error?.code).toBe('ACTIVE_PROJECT_REQUIRED')
    active = f.projectId
    expect(
      (await f.call('graph.execute', { ...f.input, expectedGraphVersion: f.graphVersion - 1 }))
        .error?.code
    ).toBe('REVISION_CONFLICT')
    f.host.scopeHash = 'b'.repeat(64)
    const stale = await f.call('graph.execute', f.input)
    expect(stale.error?.code).toBe('REVISION_CONFLICT')
    expect(f.actions('execute-canvas')).toHaveLength(0)
    expect(f.persisted()).toBe(0)
  })
})
