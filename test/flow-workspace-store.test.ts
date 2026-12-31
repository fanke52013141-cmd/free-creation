import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { StageWorkspaceStore } from '../src/main/agent-flow/stage-workspace-store'
import type {
  WorkspaceAccess,
  WorkspaceBinding
} from '../src/main/agent-flow/stage-workspace-store'

const target: WorkspaceBinding = {
  projectId: 'projectA',
  coordinatorId: 'co',
  nodeId: 'n',
  stageKey: 'role',
  identity: { kind: 'preparation', preparationId: 'prep' }
}
const access: WorkspaceAccess = {
  principalId: 'desktop',
  readBody: true,
  write: true,
  canReadTurn: () => true
}
let db: Database.Database
let store: StageWorkspaceStore
beforeEach(() => {
  db = new Database(':memory:')
  migrateDatabase(db)
  for (const id of ['projectA', 'projectB'])
    db.prepare("INSERT INTO projects(id,name,created_at,updated_at) VALUES(?,'fixture',0,0)").run(
      id
    )
  store = new StageWorkspaceStore(db)
})
afterEach(() => {
  db?.close()
})
describe('D1 stage workspace', () => {
  it('open without write, then save atomically, retry same key, reject stale/conflicting writes', () => {
    const view = store.open(target, access)
    expect(db.prepare('SELECT COUNT(*) AS n FROM flow_stage_branches').get()).toEqual({ n: 0 })
    const req = {
      branchId: view.branchId,
      operationId: 'write1',
      expectedRevision: 0,
      patch: { draft: 'draft1', input: 'unsent' }
    }
    expect(store.save(target, access, req).revision).toBe(1)
    expect(store.save(target, access, req).revision).toBe(1)
    expect(() => store.save(target, access, { ...req, patch: { draft: 'different' } })).toThrow()
    expect(() => store.save(target, access, { ...req, operationId: 'new' })).toThrow()
    expect(store.get(target, access, view.branchId).input).toBe('unsent')
    expect(db.prepare('SELECT COUNT(*) AS n FROM flow_agent_tasks').get()).toEqual({ n: 0 })
  })
  it('scopes identity to project and actual node; metadata-only reader never receives input/draft', () => {
    const view = store.open(target, access)
    store.save(target, access, {
      branchId: view.branchId,
      expectedRevision: 0,
      operationId: 'op',
      patch: { input: 'PRIVATE' }
    })
    for (const other of [
      { ...target, projectId: 'projectB' },
      { ...target, nodeId: 'another' },
      { ...target, identity: { kind: 'preparation' as const, preparationId: 'newprep' } }
    ]) {
      expect(() => store.get(other, access, view.branchId)).toThrow()
      expect(store.list(other, access)).toHaveLength(0)
    }
    expect(
      JSON.stringify(store.get(target, { ...access, readBody: false }, view.branchId))
    ).not.toContain('PRIVATE')
  })
})

function seed(b = target) {
  const w = store.open(b, access)
  store.save(b, access, {
    branchId: w.branchId,
    expectedRevision: 0,
    operationId: 'seed-' + b.stageKey,
    patch: { draft: 'local draft', input: 'unsent', mode: 'continuous' }
  })
  return w.branchId
}
function outbound(
  id: string,
  expectedRevision: number,
  operationId: string,
  scopeDigest = 'scope-v1'
) {
  return store.beginTurn(target, access, {
    branchId: id,
    expectedRevision,
    operationId,
    scopeDigest,
    message: 'message ' + operationId,
    historyPairIds: []
  })
}
function reply(id: string, req: string, scopeDigest = 'scope-v1') {
  return store.finishTurn(target, access, {
    branchId: id,
    requestId: req,
    scopeDigest,
    reply: 'result ' + req
  })
}

it('fork includes only authorized earlier messages, no future drafts, notes, or inherited permission', () => {
  const id = seed()
  outbound(id, 1, 'first')
  reply(id, 'first')
  store.save(target, access, {
    branchId: id,
    operationId: 'note',
    expectedRevision: 3,
    patch: { note: 'PRIVATE_NOTE' }
  })
  outbound(id, 4, 'future')
  reply(id, 'future')
  const fork = { branchId: id, operationId: 'forkA', expectedRevision: 6, forkSeq: 3 }
  const r = store.fork(target, access, fork)
  expect(store.fork(target, access, fork)).toEqual(r)
  const f = store.get(target, access, r.branchId)
  expect(f).toMatchObject({
    parentBranchId: id,
    forkSeq: 3,
    mode: 'selection',
    draft: '',
    input: ''
  })
  expect(f.turns.map((t) => [t.requestId, t.scopeDigest, t.originBranchId])).toEqual([
    ['first', null, id],
    ['first', null, id]
  ])
  const restricted = { ...access, canReadTurn: (t: { seq: number }) => t.seq === 3 }
  expect(
    store.get(
      target,
      restricted,
      store.fork(target, restricted, { ...fork, operationId: 'forkB' }).branchId
    ).turns
  ).toHaveLength(0)
  expect(() =>
    store.fork(target, access, { ...fork, operationId: 'overshoot', forkSeq: 9 })
  ).toThrow('WORKSPACE_FORK_POINT_INVALID')
  expect(store.get(target, access, id).draft).toBe('local draft')
})
it('an idempotent/conflicting/pending operation may never dispatch twice; replay does not emit delayed reply into an edited draft', () => {
  const id = seed()
  expect(outbound(id, 1, 'r').dispatch).toBe(true)
  expect(outbound(id, 1, 'r')).toMatchObject({ dispatch: false, state: 'pending' })
  expect(() => outbound(id, 2, 'second')).toThrow('WORKSPACE_BUSY')
  expect(() => outbound(id, 1, 'r', 'other')).toThrow('WORKSPACE_INTENT_CONFLICT')
  const other = { ...target, nodeId: 'scene', stageKey: 'scene' }
  const otherId = seed(other)
  store.save(other, access, {
    branchId: otherId,
    expectedRevision: 1,
    operationId: 'unique',
    patch: { input: 'new scene text' }
  })
  store.save(target, access, {
    branchId: id,
    expectedRevision: 2,
    operationId: 'edit',
    patch: { input: 'while pending' }
  })
  expect(reply(id, 'r')).toBe('complete')
  expect(store.get(other, access, otherId)).toMatchObject({ input: 'new scene text', turns: [] })
  expect(store.get(target, access, id)).toMatchObject({
    input: 'while pending',
    draft: 'local draft',
    revision: 4
  })
  expect(outbound(id, 1, 'r')).toMatchObject({ dispatch: false, state: 'complete' })
  expect(reply(id, 'r')).toBe('complete')
  expect(store.get(target, access, id).turns).toHaveLength(2)
})
it('revocation or an archived branch drops a late reply without touching the official tables', () => {
  const id = seed()
  outbound(id, 1, 'r')
  expect(
    store.finishTurn(
      target,
      { ...access, write: false },
      { branchId: id, requestId: 'r', scopeDigest: 'scope-v1', reply: 'FORBIDDEN_BODY' }
    )
  ).toBe('interrupted')
  expect(JSON.stringify(store.get(target, access, id))).not.toContain('FORBIDDEN_BODY')
  const nextRev = store.get(target, access, id).revision
  outbound(id, nextRev, 'later')
  const arc = { branchId: id, expectedRevision: nextRev + 1, operationId: 'archive' }
  const armed = new StageWorkspaceStore(db, () => true)
  expect(() => armed.archive(target, access, arc)).toThrow('WORKSPACE_ADOPTION_PENDING')
  store.archive(target, access, arc)
  expect(reply(id, 'later')).toBe('interrupted')
  const w = store.open(target, access)
  expect(w.branchId).not.toBe(id)
  store.save(target, access, {
    branchId: w.branchId,
    expectedRevision: 0,
    operationId: 'fresh',
    patch: { draft: 'new' }
  })
  expect(store.get(target, access, id).archived).toBe(true)
  for (const table of [
    'flow_agent_tasks',
    'flow_commands',
    'flow_asset_versions',
    'flow_agent_collaboration',
    'flow_coordination_runs'
  ])
    expect(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get()).toEqual({ n: 0 })
})
it('new run, changed grant/intention and actor never match another branch or replay receipt', () => {
  const id = seed()
  const run = {
    ...target,
    identity: {
      kind: 'run' as const,
      runId: 'r1',
      taskId: 't',
      round: 1,
      definitionRevision: 'D',
      planId: null,
      baseRef: null,
      baseDigest: 'D'
    }
  }
  expect(() => store.get(run, access, id)).toThrow('WORKSPACE_NOT_FOUND')
  const seen = store.open(run, access)
  store.save(run, access, {
    branchId: seen.branchId,
    operationId: 'runSave',
    expectedRevision: 0,
    patch: { draft: 'now' }
  })
  for (const changed of [
    { runId: 'r2' },
    { taskId: 't2' },
    { round: 2 },
    { definitionRevision: 'D2' },
    { planId: 'new plan' },
    { baseDigest: 'new base' }
  ]) {
    expect(store.list({ ...run, identity: { ...run.identity, ...changed } }, access)).toEqual([])
  }
  expect(() =>
    store.save(
      run,
      { ...access, principalId: 'external' },
      {
        branchId: seen.branchId,
        operationId: 'runSave',
        expectedRevision: 0,
        patch: { draft: 'now' }
      }
    )
  ).toThrow('WORKSPACE_INTENT_CONFLICT')
})
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
it('old schema52 migration fault rolls back M54 after published M53, reopens twice and never redispatches a pending request', () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-d1-'))
  let disk = new Database(join(root, 'app.db'))
  try {
    expect(() =>
      migrateDatabase({
        exec(sql) {
          if (sql.includes('CREATE TABLE flow_stage_branches')) {
            disk.exec('CREATE TABLE partial_fault(n)')
            throw new Error('injected-D1')
          }
          disk.exec(sql)
        },
        pragma: (...args) => disk.pragma(...args),
        prepare: (sql) => disk.prepare(sql)
      })
    ).toThrow('injected-D1')
    expect(disk.pragma('user_version', { simple: true })).toBe(53)
    expect(
      disk
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name IN ('external_run_evidence','external_run_artifacts') ORDER BY name"
        )
        .all()
    ).toEqual([{ name: 'external_run_artifacts' }, { name: 'external_run_evidence' }])
    expect(
      disk
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name IN ('partial_fault','flow_stage_branches')"
        )
        .all()
    ).toEqual([])
    migrateDatabase(disk)
    migrateDatabase(disk)
    disk
      .prepare(
        "INSERT INTO projects(id,name,created_at,updated_at) VALUES ('projectA','fixture',0,0)"
      )
      .run()
    store = new StageWorkspaceStore(disk)
    const id = seed()
    outbound(id, 1, 'pending')
    disk.close()
    disk = new Database(join(root, 'app.db'))
    migrateDatabase(disk)
    store = new StageWorkspaceStore(disk)
    expect(store.inspectTurn(target, access, { branchId: id, requestId: 'pending' })).toMatchObject(
      { state: 'pending' }
    )
    expect(outbound(id, 1, 'pending')).toMatchObject({ dispatch: false, state: 'pending' })
    store.interrupt(target.projectId, id, 'pending')
    expect(outbound(id, 1, 'pending')).toMatchObject({ dispatch: false, state: 'interrupted' })
    expect(store.get(target, access, id)).toMatchObject({ draft: 'local draft', input: 'unsent' })
  } finally {
    disk.close()
    rmSync(root, { recursive: true, force: true })
  }
})
it('replays the persisted canonical intention without consulting any transport or disclosing the previous message', () => {
  const branchId = seed()
  const intentDigest = 'sha256:' + 'a'.repeat(64)
  const args = {
    branchId,
    expectedRevision: 1,
    message: 'private message',
    scopeDigest: 'scope',
    operationId: 'paid-request',
    historyPairIds: [],
    intentDigest
  }
  expect(store.beginTurn(target, access, args).dispatch).toBe(true)
  const token = { branchId, expectedRevision: 1, intentDigest, requestId: 'paid-request' }
  expect(store.inspectTurn(target, access, token)).toMatchObject({
    state: 'pending',
    sourceRevision: 1
  })
  expect(() =>
    store.inspectTurn(target, access, { ...token, intentDigest: 'b'.repeat(64) })
  ).toThrow('WORKSPACE_INTENT_CONFLICT')
  expect(() => store.inspectTurn(target, access, { ...token, expectedRevision: 2 })).toThrow(
    'WORKSPACE_INTENT_CONFLICT'
  )
  expect(store.inspectTurn(target, { ...access, principalId: 'other' }, token)).toBe(null)
  expect(JSON.stringify(store.inspectTurn(target, access, token))).not.toContain('private message')
})
