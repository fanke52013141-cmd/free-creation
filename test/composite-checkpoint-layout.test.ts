import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DB_SCHEMA_VERSION, migrateDatabase } from '../src/main/store/db-migrations'
import {
  beginCompositeResume,
  createCompositeRun,
  finishCompositeRun,
  getCompositeRun,
  listCompositeRuns,
  getCompositeStepOutputs,
  readCompositeReceipt,
  recordCompositeRunStep,
  recordCompositeStepOutput,
  reserveCompositeRun,
  settleInterruptedCompositeRuns,
  waitCompositeRun
} from '../src/main/store/composite-run.repo'
import {
  openCompositeRunWait,
  satisfyCompositeRunWait
} from '../src/main/store/composite-run-wait.repo'
import { deleteLockedProject } from '../src/main/store/project-deletion'
import { getDb } from '../src/main/store/db'

const fixture = vi.hoisted(() => ({ db: null as Database.Database | null, root: '' }))
vi.mock('../src/main/store/db', () => ({
  getDb: () => fixture.db!,
  getProjectsDir: () => fixture.root
}))
const env = 'CANVAS_COMPOSITE_CHECKPOINT_LAYOUT'
function mount(): Database.Database {
  const db = new Database(join(fixture.root, 'isolated.db'))
  db.pragma('journal_mode = WAL')
  fixture.db = db
  return db
}
function remount(): void {
  fixture.db?.close()
  mount()
}
function project(id: string): void {
  mkdirSync(join(fixture.root, id))
  getDb().prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES(?,?,0,0)').run(id, id)
}
beforeEach(() => {
  vi.stubEnv(env, undefined)
  fixture.root = mkdtempSync(join(tmpdir(), 'composite-checkpoint-qa-'))
  mount()
})
afterEach(() => {
  fixture.db?.close()
  fixture.db = null
  rmSync(fixture.root, { force: true, recursive: true })
  vi.unstubAllEnvs()
})

function input(id: string, projectId = 'project', attemptId = 'worker-A') {
  return {
    id,
    projectId,
    attemptId,
    capabilityId: 'test-flow',
    capabilityVersion: '1',
    contentHash: 'a'.repeat(64)
  }
}
const lease = (run: ReturnType<typeof input>) => ({ runId: run.id, attemptId: run.attemptId })
const step = (nodeId: string, status: 'running' | 'completed' = 'running') => ({
  stepKey: nodeId,
  nodeType: 'text',
  status
})
function saved(nodeId: string, text: string) {
  return { nodeId, nodeResult: text, nodeRun: { status: 'success' } }
}
function saveStep(run: ReturnType<typeof input>, nodeId: string, text: string): void {
  expect(recordCompositeRunStep({ ...lease(run), ...step(nodeId) })).toBe(true)
  expect(recordCompositeStepOutput({ ...lease(run), ...saved(nodeId, text) })).toBe(true)
  expect(recordCompositeRunStep({ ...lease(run), ...step(nodeId, 'completed') })).toBe(true)
}
function layout(runId: string): { checkpoint_layout: number; step_outputs: string | null } {
  return getDb()
    .prepare('SELECT checkpoint_layout,step_outputs FROM composite_runs WHERE id=?')
    .get(runId) as {
    checkpoint_layout: number
    step_outputs: string | null
  }
}
function migrateThrough41(): void {
  const db = getDb()
  expect(() =>
    migrateDatabase({
      exec(sql) {
        if (sql.includes('checkpoint_layout')) throw new Error('stop at verified M41')
        db.exec(sql)
      },
      pragma: (sql, options) => db.pragma(sql, options)
    })
  ).toThrow('stop at verified M41')
  expect(db.pragma('user_version', { simple: true })).toBe(41)
}

describe('M42 composite checkpoint layouts', () => {
  it('upgrades an actual M41 database atomically, preserves original bytes, and continues legacy in-flight work', () => {
    migrateThrough41()
    const db = getDb()
    const original = JSON.stringify({ first: { nodeResult: 'v1', nodeRun: { status: 'success' } } })
    db.prepare(
      `
      INSERT INTO composite_runs(id,project_id,capability_id,capability_version,content_hash,
        status,started_at,created_at,attempt_id,step_outputs)
      VALUES('legacy','project','test-flow','1','content','running',1,1,'worker-A',?)
    `
    ).run(original)
    db.exec('CREATE TABLE composite_run_step_outputs(synthetic_failure INTEGER)')
    expect(() => migrateDatabase(db)).toThrow()
    expect(db.pragma('user_version', { simple: true })).toBe(41)
    expect(
      db
        .prepare("SELECT * FROM pragma_table_info('composite_runs') WHERE name='checkpoint_layout'")
        .get()
    ).toBeUndefined()
    expect(db.prepare('SELECT step_outputs FROM composite_runs WHERE id=?').get('legacy')).toEqual({
      step_outputs: original
    })
    db.exec('DROP TABLE composite_run_step_outputs')
    migrateDatabase(db)
    remount()
    expect(getDb().pragma('user_version', { simple: true })).toBe(DB_SCHEMA_VERSION)
    const old = input('legacy')
    expect(layout(old.id)).toEqual({ checkpoint_layout: 1, step_outputs: original })
    expect(getCompositeStepOutputs(old.id).first.nodeResult).toBe('v1')
    saveStep(old, 'late', 'v1 even after upgrade')
    expect(readCompositeReceipt({ ...lease(old), stepKey: 'late' })?.checkpoint?.nodeResult).toBe(
      'v1 even after upgrade'
    )
    expect(getDb().prepare('SELECT count(*) as n FROM composite_run_step_outputs').get()).toEqual({
      n: 0
    })
    const next = input('normalized')
    createCompositeRun(next)
    saveStep(next, 'after', 'v2 after upgrade')
    expect(layout(next.id)).toEqual({ checkpoint_layout: 2, step_outputs: null })
  })

  it.each([
    { flag: undefined, expected: 2 },
    { flag: 'rows', expected: 2 },
    { flag: 'legacy', expected: 1 },
    { flag: 'unknown', expected: 2 }
  ])('fixes layout at creation/reservation, not at later claim: $flag', ({ flag, expected }) => {
    migrateDatabase(getDb())
    vi.stubEnv(env, flag)
    const local = input('local')
    const reserved = input('reserved')
    createCompositeRun(local)
    expect(reserveCompositeRun(reserved)).toBe(0)
    expect(layout(local.id).checkpoint_layout).toBe(expected)
    expect(layout(reserved.id).checkpoint_layout).toBe(expected)

    // Application restart with the opposite rollout setting before worker admission.
    remount()
    vi.stubEnv(env, expected === 1 ? undefined : 'legacy')
    createCompositeRun(reserved)
    for (const run of [local, reserved]) {
      saveStep(run, 'once', 'persisted')
      expect(layout(run.id).checkpoint_layout).toBe(expected)
      expect(layout(run.id).step_outputs === null).toBe(expected === 2)
      expect(getCompositeStepOutputs(run.id).once.nodeResult).toBe('persisted')
      expect(readCompositeReceipt({ ...lease(run), stepKey: 'once' })?.checkpoint?.nodeResult)
        .toBe('persisted')
    }
    createCompositeRun(input('new'))
    expect(layout('new').checkpoint_layout).toBe(expected === 1 ? 2 : 1)
  })

  it('round-trips exact output fields in commit order, with targeted read, after a reopen and feature rollback', () => {
    migrateDatabase(getDb())
    const run = input('row-run')
    expect(
      reserveCompositeRun({
        id: run.id,
        projectId: run.projectId,
        capabilityId: run.capabilityId,
        capabilityVersion: run.capabilityVersion,
        contentHash: run.contentHash
      })
    ).toBe(0)
    createCompositeRun(run)
    expect(recordCompositeRunStep({ ...lease(run), ...step('z-last-key-first') })).toBe(true)
    expect(
      recordCompositeStepOutput({
        ...lease(run),
        ...saved('z-last-key-first', '文本😀'),
        nodeExtra: 'extra',
        humanTask: 'human'
      })
    ).toBe(true)
    expect(
      recordCompositeRunStep({ ...lease(run), ...step('z-last-key-first', 'completed') })
    ).toBe(true)
    saveStep(run, 'a-first-key-last', 'final')
    expect(layout(run.id)).toEqual({ checkpoint_layout: 2, step_outputs: null })
    remount()
    vi.stubEnv(env, 'legacy')
    expect(Object.keys(getCompositeStepOutputs(run.id))).toEqual([
      'z-last-key-first',
      'a-first-key-last'
    ])
    expect(
      readCompositeReceipt({ ...lease(run), stepKey: 'z-last-key-first' })?.checkpoint
    ).toEqual({
      nodeResult: '文本😀',
      nodeRun: { status: 'success' },
      nodeExtra: 'extra',
      humanTask: 'human'
    })
    expect(
      readCompositeReceipt({ ...lease(run), stepKey: 'a-first-key-last' })?.checkpoint?.nodeResult
    ).toBe('final')
    expect(readCompositeReceipt({ ...lease(run), stepKey: 'missing' })?.checkpoint).toBeNull()
    expect(
      readCompositeReceipt({ ...lease(run), attemptId: 'other', stepKey: 'a-first-key-last' })
    ).toBeNull()
    saveStep(run, 'switch-is-new-runs-only', 'retains row layout')
    const next = input('fallback')
    createCompositeRun(next)
    saveStep(next, 'x', 'uses the old layout')
    expect(layout(next.id).checkpoint_layout).toBe(1)
    expect(layout(run.id)).toEqual({ checkpoint_layout: 2, step_outputs: null })
    expect(
      getDb()
        .prepare('SELECT count(*) AS n FROM composite_run_step_outputs WHERE run_id=?')
        .get(run.id)
    ).toEqual({ n: 3 })
  })

  it('supports an unleased legacy-style run and decodes unusual checkpoint keys as own data', () => {
    migrateDatabase(getDb())
    const current = input('unleased')
    createCompositeRun({ ...current, attemptId: undefined })
    expect(
      recordCompositeStepOutput({
        runId: current.id,
        nodeId: '__proto__',
        nodeResult: 'own-data',
        nodeRun: null
      })
    ).toBe(true)
    const replay = getCompositeStepOutputs(current.id)
    expect(Object.getPrototypeOf(replay)).toBe(Object.prototype)
    expect(Object.hasOwn(replay, '__proto__')).toBe(true)
    expect(replay['__proto__']).toEqual({ nodeResult: 'own-data', nodeRun: null })
  })

  it('rejects unadmitted, reissued and settled checkpoint writes and reconciles a lost receipt without overwriting', () => {
    migrateDatabase(getDb())
    const run = input('committed')
    createCompositeRun(run)
    const value = { ...lease(run), ...saved('same-step', 'original result') }
    expect(recordCompositeStepOutput(value)).toBe(false)
    expect(recordCompositeRunStep({ ...lease(run), ...step(value.nodeId) })).toBe(true)
    expect(recordCompositeStepOutput({ ...value, attemptId: 'non-owner' })).toBe(false)
    // Commit happened in the first connection; the caller lost the reply.
    expect(recordCompositeStepOutput(value)).toBe(true)
    remount()
    expect(recordCompositeStepOutput({ ...value, nodeResult: 'must not overwrite' })).toBe(false)
    expect(readCompositeReceipt({ ...lease(run), stepKey: value.nodeId })).toMatchObject({
      run: { status: 'running' },
      step: { status: 'running' },
      checkpoint: { nodeResult: 'original result' }
    })
    expect(recordCompositeRunStep({ ...lease(run), ...step(value.nodeId, 'completed') })).toBe(true)
    expect(recordCompositeStepOutput({ ...value, nodeResult: 'must not advance' })).toBe(false)
    expect(finishCompositeRun({ ...lease(run), status: 'completed' })).toBe(true)
    expect(recordCompositeStepOutput(value)).toBe(false)
    expect(readCompositeReceipt({ ...lease(run), stepKey: value.nodeId })).toMatchObject({
      run: { status: 'completed' },
      step: { status: 'completed' },
      checkpoint: { nodeResult: 'original result' }
    })
  })

  it('does not confirm a failed write or retry an interrupted accepted step after a storage abort', () => {
    migrateDatabase(getDb())
    const run = input('broken')
    createCompositeRun(run)
    expect(recordCompositeRunStep({ ...lease(run), ...step('pending') })).toBe(true)
    const value = { ...lease(run), ...saved('pending', 'not durable') }
    getDb().exec(`
      CREATE TRIGGER fail_checkpoint BEFORE INSERT ON composite_run_step_outputs
      BEGIN SELECT RAISE(ABORT, 'fixture storage failure'); END
    `)
    expect(() => recordCompositeStepOutput(value)).toThrow('fixture storage failure')
    expect(getCompositeStepOutputs(run.id)).toEqual({})
    expect(readCompositeReceipt({ ...lease(run), stepKey: 'pending' })?.checkpoint).toBeNull()
    getDb().exec('DROP TRIGGER fail_checkpoint')
    remount()
    expect(settleInterruptedCompositeRuns()).toBe(1)
    expect(getCompositeRun(run.id)?.run.status).toMatch(/interrupted|unknown/)
    expect(recordCompositeStepOutput(value)).toBe(false)
    expect(getCompositeStepOutputs(run.id)).toEqual({})
  })

  it('replays committed results after human wait, and a second SQLite connection enforces the new attempt and run identity', () => {
    migrateDatabase(getDb())
    const run = input('resumed')
    const peer = input('other-run', 'another-project')
    createCompositeRun(run)
    createCompositeRun(peer)
    saveStep(run, 'before', 'owned data')
    saveStep(peer, 'before', 'independent data')
    expect(waitCompositeRun({ ...lease(run), stepKey: 'h' })).toBe(true)
    openCompositeRunWait({
      runId: run.id,
      requestId: 'h1',
      stepKey: 'h',
      kind: 'human',
      fields: []
    })
    expect(
      satisfyCompositeRunWait({
        requestId: 'h1',
        revision: 1,
        value: { kind: 'text', text: 'human' },
        submittedBy: 'qa'
      }).ok
    ).toBe(true)
    const second = new Database(join(fixture.root, 'isolated.db'))
    const first = getDb()
    try {
      fixture.db = second
      expect(beginCompositeResume({ ...run, attemptId: 'worker-B', resumeWaitRevision: 1 })).toBe(
        true
      )
      fixture.db = first
      expect(readCompositeReceipt({ ...lease(run), stepKey: 'before' })).toBeNull()
      const fresh = { ...run, attemptId: 'worker-B' }
      expect(
        readCompositeReceipt({ ...lease(fresh), stepKey: 'before' })?.checkpoint?.nodeResult
      ).toBe('owned data')
      expect(recordCompositeRunStep({ ...lease(fresh), ...step('after') })).toBe(true)
      expect(
        recordCompositeStepOutput({ ...lease(run), ...saved('after', 'stale override') })
      ).toBe(false)
      expect(
        recordCompositeStepOutput({ ...lease(fresh), ...saved('after', 'new authorized') })
      ).toBe(true)
      fixture.db = second
      expect(
        recordCompositeStepOutput({ ...lease(fresh), ...saved('after', 'concurrent duplicate') })
      ).toBe(false)
      expect(getCompositeStepOutputs(peer.id).before.nodeResult).toBe('independent data')
    } finally {
      fixture.db = first
      second.close()
    }
  })

  it('does not parse unrelated checkpoint payloads for a receipt; a whole-map replay never hides corrupt data', () => {
    migrateDatabase(getDb())
    const run = input('point-read')
    createCompositeRun(run)
    saveStep(run, 'one', 'known')
    saveStep(run, 'two', 'other')
    getDb()
      .prepare(
        'UPDATE composite_run_step_outputs SET checkpoint_json=? WHERE run_id=? AND step_key=?'
      )
      .run('broken-private-output', run.id, 'two')
    expect(readCompositeReceipt({ ...lease(run), stepKey: 'one' })?.checkpoint?.nodeResult).toBe(
      'known'
    )
    expect(() => getCompositeStepOutputs(run.id)).toThrow(/^COMPOSITE_CHECKPOINT_INVALID$/)
    expect(() => readCompositeReceipt({ ...lease(run), stepKey: 'two' })).toThrow(
      /^COMPOSITE_CHECKPOINT_INVALID$/
    )
  })

  it('cleans up normalized checkpoints along with the owning project only, even without foreign keys', () => {
    migrateDatabase(getDb())
    getDb().pragma('foreign_keys = OFF')
    project('project-alpha')
    project('project-beta')
    const deleting = input('run-alpha', 'project-alpha')
    const keeping = input('run-beta', 'project-beta')
    createCompositeRun(deleting)
    createCompositeRun(keeping)
    saveStep(deleting, 'same', 'isolated deletion')
    saveStep(keeping, 'same', 'retained')
    deleteLockedProject('project-alpha', () => undefined)
    expect(getCompositeRun(deleting.id)).toBeNull()
    expect(
      getDb().prepare('SELECT run_id FROM composite_run_step_outputs ORDER BY run_id').all()
    ).toEqual([{ run_id: keeping.id }])
    expect(getCompositeStepOutputs(keeping.id).same.nodeResult).toBe('retained')
  })
})

if (process.env.FREE_CREATION_BENCH_CHECKPOINTS === '1') {
  it('reports actual SQLite lifecycle, 4 KiB × 160 steps, with legacy vs row format held constant per run', () => {
    migrateDatabase(getDb())
    const rounds = 8
    const count = 160
    const fixtureValues = Array.from({ length: count }, (_, i) => ({
      ...saved('step-' + i, JSON.stringify({ kind: 'text', text: 'd'.repeat(4096) + i }))
    }))
    const late: Record<string, number[]> = { legacy: [], rows: [] }
    const lifecycle: Record<string, number[]> = { legacy: [], rows: [] }
    const receipt: Record<string, number[]> = { legacy: [], rows: [] }
    const full: Record<string, number[]> = { legacy: [], rows: [] }
    const logicalBytes: Record<string, number> = {}
    for (let pass = 0; pass < rounds; pass++) {
      for (const format of pass % 2 === 0 ? ['legacy', 'rows'] : ['rows', 'legacy']) {
        vi.stubEnv(env, format === 'legacy' ? 'legacy' : 'rows')
        const run = input('fixture-' + format + '-' + pass)
        createCompositeRun(run)
        const start = performance.now()
        for (const [i, value] of fixtureValues.entries()) {
          expect(recordCompositeRunStep({ ...lease(run), ...step(value.nodeId) })).toBe(true)
          const at = performance.now()
          const ok = recordCompositeStepOutput({ ...lease(run), ...value })
          if (i >= Math.floor(count * 0.85) && pass > 0) late[format].push(performance.now() - at)
          expect(ok).toBe(true)
          expect(
            recordCompositeRunStep({ ...lease(run), ...step(value.nodeId, 'completed') })
          ).toBe(true)
        }
        if (pass > 0) lifecycle[format].push(performance.now() - start)
        expect(Object.keys(getCompositeStepOutputs(run.id))).toEqual(
          fixtureValues.map((v) => v.nodeId)
        )
        if (pass === 0) {
          // Compare bytes serialized in the application, not SQLite file/WAL bytes.
          const payloads = Object.entries(getCompositeStepOutputs(run.id))
          logicalBytes[format] =
            format === 'legacy'
              ? payloads.reduce(
                  (sum, _, idx) =>
                    sum +
                    Buffer.byteLength(
                      JSON.stringify(Object.fromEntries(payloads.slice(0, idx + 1)))
                    ),
                  0
                )
              : payloads.reduce((sum, [, data]) => sum + Buffer.byteLength(JSON.stringify(data)), 0)
        }
      }
    }
    // Compare read tails separately from the write bursts, alternating formats
    // against both completed layouts in the same DB with the same row counts.
    for (let i = 0; i < 235; i++) {
      for (const format of i % 2 === 0 ? ['legacy', 'rows'] : ['rows', 'legacy']) {
        const run = input('fixture-' + format + '-' + (i % rounds))
        const a = performance.now()
        readCompositeReceipt({ ...lease(run), stepKey: 'step-' + (count - 2) })
        if (i >= 15) receipt[format].push(performance.now() - a)
        const b = performance.now()
        getCompositeStepOutputs(run.id)
        if (i >= 15) full[format].push(performance.now() - b)
      }
    }
    const summarize = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b)
      return {
        p50: sorted[Math.floor((sorted.length - 1) * 0.5)],
        p95: sorted[Math.floor((sorted.length - 1) * 0.95)]
      }
    }
    process.stdout.write(
      'COMPOSITE_CHECKPOINT_LAYOUT_BENCH ' +
        JSON.stringify({
          unit: 'ms',
          count,
          writeIterations: rounds - 1,
          readIterations: 220,
          logicalBytes,
          measurements: Object.fromEntries(
            Object.entries({ late, lifecycle, receipt, full }).map(([phase, series]) => [
              phase,
              Object.fromEntries(
                Object.entries(series).map(([format, values]) => [format, summarize(values)])
              )
            ])
          )
        }) +
        '\n'
    )
  }, 60000)
}

it.each(['legacy','rows'])('run list, detail and ownership reads omit private checkpoint bodies: %s', (layout) => {
  vi.stubEnv(env, layout)
  const db = getDb()
  migrateDatabase(db)
  const run = {
    ...input('read-projection'),
    instanceNodeId: 'shape:instance',
    parentRunId: 'parent-command',
    inputValues: { input: { kind: 'text', text: 'public input' } }
  }
  const initial = createCompositeRun(run)
  saveStep(run, 'first', 'private checkpoint'.repeat(4096))
  const prepare = vi.spyOn(db, 'prepare')
  try {
    expect(getCompositeRun(run.id)?.run).toEqual(initial)
    expect(listCompositeRuns(run.projectId)).toEqual([initial])
    expect(waitCompositeRun({ ...lease(run), stepKey: 'human' })).toBe(true)
    expect(settleInterruptedCompositeRuns()).toBe(0)
    expect(beginCompositeResume({ ...run, attemptId: 'worker-B', resumeWaitRevision: 1 })).toBe(false)
    const columns = prepare.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => /^\s*SELECT .*?\bFROM composite_runs\b/is.test(sql))
      .map((sql) => db.prepare(sql).columns().map((column) => column.name))
    expect(columns.length).toBeGreaterThanOrEqual(5)
    for (const names of columns) {
      expect(names).not.toContain('step_outputs')
      expect(names).not.toContain('attempt_id')
    }
    expect(columns.filter((names) => names.includes('output_values'))).toHaveLength(2)
    expect(prepare.mock.calls.every(([sql]) => !sql.includes('composite_run_step_outputs'))).toBe(true)
  } finally {
    prepare.mockRestore()
  }
  expect(getCompositeStepOutputs(run.id).first.nodeResult).toBe('private checkpoint'.repeat(4096))
})
