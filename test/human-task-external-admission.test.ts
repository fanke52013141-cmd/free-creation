import { createHash } from 'node:crypto'
import { humanTaskWaitView } from '../src/shared/agent-flow/human-task-view'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { CoordinationStore, type CoordinationRun } from '../src/main/agent-flow/coordination-store'
import { executeHumanTaskSubmitOp } from '../src/main/agent-access/flow-state-human-ops'
import type { AccessDesktop } from '../src/main/agent-access/desktop'
import type { DesktopRequest } from '../src/shared/agent-access/desktop'
import { admitHumanTaskSubmission, humanTaskInputBindingPayload } from '../src/shared/agent-flow/human-task-submission'

const shared = vi.hoisted(() => ({
  db: undefined as Database.Database | undefined,
  project: undefined as unknown
}))
vi.mock('../src/main/store/db', () => ({ getDb: () => shared.db }))
vi.mock('../src/main/store/projects.repo', () => ({ openProject: () => shared.project }))
beforeEach(() => {
  shared.db = new Database(':memory:')
  migrateDatabase(shared.db)
  shared.db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run('p','test')
})
afterEach(() => shared.db?.close())

const binding = {
  runId: 'run',
  taskId: 'child',
  waitRevision: 2,
  inputPlanHash: 'sha256:' + createHash('sha256').update(humanTaskInputBindingPayload({
    runId: 'run', taskId: 'child', targetNodeId: 'human', inputs: []
  })).digest('hex')
}
function fixture(managed = true, beforeReply?: (meta: Record<string, string>) => void) {
  const db = shared.db!
  const owner = {
    id: 'owner',
    props: {
      nodeType: 'agent',
      config: JSON.stringify({
        role: 'coordinator',
        graph: { nodes: [{ nodeId: 'human', kind: 'human-task' }] }
      })
    }
  }
  const human = {
    id: 'human',
    props: { nodeType: 'human-task', config: '{"schemaVersion":1}' },
    meta: {
      humanTask: managed
        ? JSON.stringify({
            schemaVersion: 1,
            nodeId: 'human',
            status: 'pending',
            binding,
            scope: 'child',
            revision: 2
          })
        : '',
      humanTaskView: humanTaskWaitView('human', binding, new Map()),
      humanTaskPending: ''
    }
  }
  const store = new CoordinationStore(db)
  const nodeId = 'human'
  const project = {
    meta: { id: 'p', graphVersion: 1 },
    nodes: [{ id: 'human', type: 'human-task', title: 'deliver' }],
    tldrawSnapshot: { store: { human, ...(managed ? { owner } : {}) } }
  }
  shared.project = project
  if (managed)
    store.create(
      {
        projectId: 'p',
        taskId: 'run',
        nodeId: 'owner',
        state: 'waiting',
        paused: false,
        config: { graph: { nodes: [{ nodeId: 'human', kind: 'human-task' }] } },
        children: [{
          nodeId: 'human', taskId: 'child', state: 'waiting', humanTaskInputs: [], humanTaskWaitRevision: 2,
          humanTaskViewHash: 'sha256:' + createHash('sha256').update(human.meta.humanTaskView).digest('hex')
        }]
      } as unknown as CoordinationRun,
      ['owner', 'human']
    )
  const ask = vi.fn(async () => {
    beforeReply?.(human.meta)
    return { authorized: true }
  })
  const run = vi.fn(async (request: DesktopRequest, commit: (version: number) => void) => {
    commit(1)
    const result = admitHumanTaskSubmission(human, {
      expectedRevision: request.humanTaskExpectedRevision!,
      submissionId: 'given',
      value: request.humanTaskValue!,
      binding: request.humanTaskBinding
    })
    if (!result.ok) throw new Error(result.code)
    human.meta.humanTaskPending = JSON.stringify(result.pending)
    return { result: { submissionId: 'given' } }
  })
  const submit = () =>
    executeHumanTaskSubmitOp(
      { activeProjectId: () => 'p', desktop: { ask, run } as unknown as AccessDesktop },
      'p',
      'p',
      {
        nodeId,
        expectedRevision: managed ? 2 : 1,
        value: { kind: 'text', text: 'approved' },
        humanTaskBinding: { ...binding, runId: 'caller' }
      },
      { requestId: 'req', traceId: 'trace', spanId: 'span' }
    )
  return { ask, run, submit, human, store }
}

it('a controlled external request uses only the trusted owner binding after desktop consent', async () => {
  const f = fixture()
  expect(await f.submit()).toMatchObject({ pending: true })
  expect(f.ask).toHaveBeenCalledTimes(1)
  expect(f.run.mock.calls[0][0].humanTaskBinding).toEqual(binding)
  expect(JSON.parse(f.human.meta.humanTaskPending).binding).toEqual(binding)
})
it('rejects premature controlled input before requesting consent', async () => {
  const f = fixture()
  f.human.meta.humanTask = ''
  await expect(f.submit()).rejects.toMatchObject({ code: 'HUMAN_TASK_REVISION_CONFLICT' })
  expect(f.ask).not.toHaveBeenCalled()
  expect(f.run).not.toHaveBeenCalled()
})
it('rechecks the plan after consent even if the graph version stayed constant', async () => {
  const f = fixture(true, (meta) => {
    const current = JSON.parse(meta.humanTask)
    current.binding.inputPlanHash = 'sha256:' + 'b'.repeat(64)
    meta.humanTask = JSON.stringify(current)
  })
  await expect(f.submit()).rejects.toMatchObject({ code: 'HUMAN_TASK_REVISION_CONFLICT' })
  expect(f.ask).toHaveBeenCalledTimes(1)
  expect(f.human.meta.humanTaskPending).toBe('')
})
it('does not let an answer to the confirmation dialog outlive its waiting owner', async () => {
  const f = fixture(true, () => f.store.release({ projectId: 'p', taskId: 'run' } as CoordinationRun))
  await expect(f.submit()).rejects.toMatchObject({ code: 'HUMAN_TASK_REVISION_CONFLICT' })
  expect(f.human.meta.humanTaskPending).toBe('')
})
it('standalone cards retain their original desktop approval path', async () => {
  const f = fixture(false)
  expect(await f.submit()).toMatchObject({ pending: true })
  expect(f.ask).toHaveBeenCalledTimes(1)
  expect(f.run.mock.calls[0][0].humanTaskBinding).toBeUndefined()
})

it('rejects stale material before asking for external consent even when the card still names the same parent', async () => {
  const f = fixture()
  const current = JSON.parse(f.human.meta.humanTask)
  current.binding.inputPlanHash = 'sha256:' + 'c'.repeat(64)
  f.human.meta.humanTask = JSON.stringify(current)
  await expect(f.submit()).rejects.toMatchObject({ code: 'HUMAN_TASK_REVISION_CONFLICT' })
  expect(f.ask).not.toHaveBeenCalled()
  expect(f.run).not.toHaveBeenCalled()
})
