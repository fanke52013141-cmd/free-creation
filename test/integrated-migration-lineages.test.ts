import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DB_SCHEMA_VERSION,
  migrateDatabase,
  type MigrationDatabase
} from '../src/main/store/db-migrations'
import { deleteLockedProject } from '../src/main/store/project-deletion'
import { FlowMcpLedger } from '../src/main/agent-flow/flow-mcp-ledger'
import {
  FlowPiSkillGrantStore,
  type SavedFlowPiSkillScope
} from '../src/main/agent-flow/flow-pi-skills'
import { getCompositeStepOutputs } from '../src/main/store/composite-run.repo'
import { PiCapabilityStore } from '../src/main/pi-capabilities/store'

const fx = vi.hoisted(() => ({ root: '', db: null as Database.Database | null }))
vi.mock('../src/main/store/db', () => ({
  getDb: () => fx.db!,
  getProjectsDir: () => fx.root
}))

function open(): Database.Database {
  const db = new Database(join(fx.root, 'lineage.db'))
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  return db
}
function reopen(): Database.Database {
  fx.db?.close()
  fx.db = open()
  return fx.db
}
beforeEach(() => {
  fx.root = mkdtempSync(join(tmpdir(), 'fc-lineage-qa-'))
  fx.db = open()
})
afterEach(() => {
  fx.db?.close()
  fx.db = null
  rmSync(fx.root, { recursive: true, force: true })
})

// Pin real historical migration SQL rather than creating a v42 shell with a few
// guessed columns. Normalized hashes come from 54f82c0, 9e42e1f, edf8943,
// cc47f5e, f89408a, b680b74 and 7469e13, respectively. No Git history is
// required on CI. Changing a frozen statement must not silently change the test.
function digest(sql: string): string {
  return createHash('sha256').update(sql.replace(/\s+/g, ' ').trim()).digest('hex')
}
function historicalStatements(): string[] {
  const statements: string[] = []
  let version = 0
  migrateDatabase({
    exec: (sql) => {
      if (!['BEGIN IMMEDIATE', 'ROLLBACK', 'COMMIT'].includes(sql)) statements.push(sql)
    },
    pragma: (_name, options) => (options?.simple ? version : ++version)
  })
  expect(digest(statements.slice(0, 41).join('\n'))).toBe(
    '6a8e43faa4c1b80cb54c00d08c40dd57d6c8d2a32b398e29a4c0025ec19c374f'
  )
  expect(statements.slice(41, 46).map(digest)).toEqual([
    '6a1499ad79abad65f651b658eacc3a77be3692d06842256d6bdbf73526f8abf4',
    '90d0cfab403e40c5770c390e852862d658d985a21263cebe8c241ed4db122887',
    '0ac3762b103a33c788503e7eb0ed98a1a52b503a7765e2dd9813f02b4b66ddf9',
    '4424659478de8dcf9a1e58afa499d21a66f96dc3e053c9d63e9c1f85f946b669',
    '65af3de3708a30d52df9cf653e9a126bf37418e7c2e6d0b79d48bb7f0dff512d'
  ])
  return statements
}
type Origin = 'main' | 'canvas' | 'unbound' | 'agent' | 'canonical'
function seed(origin: Origin, version: number): Database.Database {
  const history = historicalStatements()
  const sql = history.slice(0, 41)
  if (origin === 'canonical' || origin === 'canvas') sql.push(history[41])
  if (origin === 'unbound') {
    const early = history[42].replace('recipient_hash TEXT NOT NULL, ', '')
    expect(digest(early)).toBe('b2074d353b979cf9c27205bfa71a416841e9e75431bd19b2b1c33ea709fb8ef6')
    sql.push(early, ...history.slice(43, version + 1))
  }
  if (origin === 'agent' || origin === 'canonical') {
    sql.push(...history.slice(42, 42 + version - sql.length))
  }
  expect(sql).toHaveLength(version)
  const db = fx.db!
  for (const [i, query] of sql.entries()) {
    db.transaction(() => {
      db.exec(query)
      db.pragma('user_version = ' + (i + 1))
    }).immediate()
  }
  return db
}

const id = 'test-project'
const payload = JSON.stringify({ nodeResult: '界面原稿 🐦', nodeRun: { status: 'success' } })
const blob = '{"first":' + payload + '}'
const hash = (ch: string): string => 'sha256:' + ch.repeat(64)
const identity = {
  projectId: id,
  occurrenceKey: hash('a'),
  effectKey: hash('b'),
  requestDigest: hash('c')
}
function reserveUnknown(db: Database.Database): string {
  const ledger = new FlowMcpLedger(db)
  const { businessActionId } = ledger.reserve(identity)
  const started = ledger.startDispatch(identity, businessActionId, hash('d'))
  if (!started.started) throw new Error('test admission failed')
  ledger.markUnknown(started.ticket)
  return businessActionId
}
function run(db: Database.Database, projectId: string, rows: boolean): void {
  db.prepare(
    `INSERT INTO composite_runs(id,project_id,capability_id,capability_version,content_hash,
        status,started_at,created_at,attempt_id,step_outputs)
      VALUES(?,?,'test-flow','1','content','running',1,1,'worker-A',?)`
  ).run(projectId, projectId, rows ? null : blob)
  if (rows) {
    db.prepare('UPDATE composite_runs SET checkpoint_layout=2 WHERE id=?').run(projectId)
    db.prepare(
      "INSERT INTO composite_run_step_outputs(run_id,step_key,checkpoint_json) VALUES(?,'first',?)"
    ).run(projectId, payload)
  }
}
function healthy(db: Database.Database): void {
  expect(db.pragma('user_version', { simple: true })).toBe(DB_SCHEMA_VERSION)
  expect(db.pragma('quick_check', { simple: true })).toBe('ok')
  expect(db.pragma('foreign_key_check')).toEqual([])
}
function intercept(db: Database.Database, exec: (sql: string) => void): MigrationDatabase {
  return {
    prepare: (sql) => db.prepare(sql),
    pragma: (statement, options) => db.pragma(statement, options),
    exec
  }
}

describe('integrated main + canvas + Flow migration histories', () => {
  it.each([
    ['main', 41],
    ['canvas', 42],
    ['agent', 42],
    ['agent', 43],
    ['agent', 44],
    ['agent', 45],
    ['canonical', 43],
    ['canonical', 44],
    ['canonical', 45]
  ] as const)(
    'reopens %s v%i with exact checkpoint bytes and preserved permissions/unknown effects',
    (origin, version) => {
      const db = seed(origin, version)
      const rows = origin === 'canvas' || origin === 'canonical'
      const grants = origin === 'agent' || origin === 'canonical'
      const intents = origin === 'agent' ? version >= 43 : origin === 'canonical' && version >= 44
      const revision = origin === 'agent' ? version >= 44 : origin === 'canonical' && version >= 45
      run(db, id, rows)
      db.exec(`INSERT INTO pi_servers(project_id,server_id,name,transport,endpoint,secret,enabled,tools_json)
      VALUES('test-project','s','fixture','http','http://127.0.0.1:1','retained-local-ref',1,'[]')`)
      const previous = revision
        ? db.prepare('SELECT flow_mcp_revision FROM pi_servers').pluck().get()
        : null
      if (grants)
        db.exec(
          "INSERT INTO flow_pi_skill_grants VALUES ('test-project','owner','node','method','receiver','v1','[]')"
        )
      const action = intents ? reserveUnknown(db) : undefined
      if (origin === 'agent' && version === 45) {
        db.prepare(
          "INSERT INTO flow_mcp_command_bindings VALUES(?, 'cmd','task','run','target','hash','[]','sig',?,1)"
        ).run(id, action)
      }
      const next = reopen()
      expect(migrateDatabase(next)).toBe(version)
      healthy(next)
      expect(
        next.prepare('SELECT step_outputs,checkpoint_layout FROM composite_runs').get()
      ).toEqual({ step_outputs: rows ? null : blob, checkpoint_layout: rows ? 2 : 1 })
      expect(getCompositeStepOutputs(id).first.nodeResult).toBe('界面原稿 🐦')
      expect(
        next.prepare('SELECT checkpoint_json FROM composite_run_step_outputs').pluck().all()
      ).toEqual(rows ? [payload] : [])
      const current = next.prepare('SELECT secret,flow_mcp_revision FROM pi_servers').get() as {
        secret: string
        flow_mcp_revision: string
      }
      expect(current.secret).toBe('retained-local-ref')
      expect(current.flow_mcp_revision).toMatch(/^[a-f0-9]{32}$/)
      if (previous) expect(current.flow_mcp_revision).toBe(previous)
      expect(next.prepare('SELECT recipient_hash FROM flow_pi_skill_grants').pluck().all()).toEqual(
        grants ? ['receiver'] : []
      )
      if (action) {
        const ledger = new FlowMcpLedger(next)
        expect(ledger.read(id, action)?.state).toBe('unknown')
        expect(() => ledger.reserve({ ...identity, projectId: 'different-project' })).toThrow()
      }
      if (origin === 'agent' && version === 45) {
        expect(
          next.prepare('SELECT business_action_id FROM flow_mcp_command_bindings').pluck().get()
        ).toBe(action)
      }
      const again = reopen()
      expect(migrateDatabase(again)).toBe(DB_SCHEMA_VERSION)
      expect(again.prepare('SELECT flow_mcp_revision FROM pi_servers').pluck().get()).toBe(
        current.flow_mcp_revision
      )
      healthy(again)
    }
  )

  it.each([42, 43, 44, 45])(
    'migrates unbound Flow v%i without guessing a recipient or granting execution',
    (version) => {
      const db = seed('unbound', version)
      db.exec(`INSERT INTO model_connections (id,name,protocol,base_url,created_at,updated_at)
       VALUES ('connection-x','Fixture','openai-compatible','http://127.0.0.1:1/v1','c1','c1');
      INSERT INTO model_definitions (id,connection_id,model_id,name,capabilities_json,created_at,updated_at)
       VALUES ('model-x','connection-x','upstream-x','Fixture','[]','m1','m1');
      INSERT INTO agent_tool_calling_validations
        (connection_id,model_definition_id,status,checked_at,connection_revision,model_revision)
       SELECT c.id,m.id,'verified','proof',c.agent_tool_calling_revision,m.agent_tool_calling_revision
       FROM model_definitions m JOIN model_connections c ON m.connection_id=c.id;`)
      const pkg = {
        schemaVersion: 1 as const,
        id: 'method',
        version: '1',
        name: '演示',
        description: '演示',
        instructions: '固定文本',
        resources: {},
        requiredTools: []
      }
      const pi = new PiCapabilityStore(db)
      pi.install(id, pkg, false)
      pi.changeSkill(id, pkg, true)
      const scope = { projectId: id, coordinatorNodeId: 'shape:owner', nodeId: 'shape:expert' }
      const input: SavedFlowPiSkillScope = {
        scope,
        title: '演示',
        modelDefinitionId: 'model-x',
        definitionHash: hash('c'),
        method: {
          protocol: 'pi-fixed-content-v1',
          bindings: [
            {
              pin: {
                source: 'pi',
                id: 'method',
                version: '1',
                contentHash: pi.skill(id, pkg).contentHash
              }
            }
          ]
        }
      }
      const method = new FlowPiSkillGrantStore(db).declarationHash(input)
      db.prepare(
        "INSERT INTO flow_pi_skill_grants VALUES (?,'shape:owner','shape:expert',?,'rev0','[]')"
      ).run(id, method)
      expect(migrateDatabase(db)).toBe(version)
      const fresh = reopen()
      healthy(fresh)
      const store = new FlowPiSkillGrantStore(fresh)
      expect(store.revision(scope)).toBe('rev0')
      expect(fresh.prepare('SELECT recipient_hash FROM flow_pi_skill_grants').pluck().get()).toBe(
        ''
      )
      expect(() => store.resolve(input)).toThrow(
        expect.objectContaining({ code: 'FLOW_PI_SKILL_RECIPIENT_CHANGED' })
      )
      // Simulate a new explicit native approval; this is deliberately not an API for external callers.
      const accepted = store.saveConfirmed(input, 'rev0')
      expect(accepted.grantRevision).not.toBe('rev0')
      expect(store.resolve(input, accepted).instructions).toContain('固定文本')
    }
  )

  it.each([
    ['agent', 42],
    ['agent', 45],
    ['unbound', 42],
    ['canvas', 42],
    ['main', 41]
  ] as const)('rolls back a failed %s v%i upgrade and reopens safely', (origin, version) => {
    const db = seed(origin, version)
    run(db, id, origin === 'canvas')
    const before = db.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY type,name').all()
    const problem =
      origin === 'canvas' ? 'CREATE TABLE flow_pi_skill_grants' : 'ADD COLUMN checkpoint_layout'
    expect(() =>
      migrateDatabase(
        intercept(db, (sql) => {
          db.exec(sql)
          if (sql.includes(problem)) throw new Error('fixture-after-DDL')
        })
      )
    ).toThrow('fixture-after-DDL')
    const fresh = reopen()
    expect(fresh.pragma('user_version', { simple: true })).toBe(version)
    expect(
      fresh.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY type,name').all()
    ).toEqual(before)
    expect(migrateDatabase(fresh)).toBe(version)
    healthy(fresh)
    expect(getCompositeStepOutputs(id).first.nodeResult).toBe('界面原稿 🐦')
  })

  it.each([
    ['agent', 42, 'CREATE TABLE composite_run_step_outputs(dummy TEXT)'],
    ['agent', 43, 'DROP INDEX flow_mcp_unresolved_effect'],
    [
      'agent',
      43,
      'DROP INDEX flow_mcp_unresolved_effect; CREATE INDEX flow_mcp_unresolved_effect ON flow_mcp_intents(effect_key)'
    ],
    [
      'agent',
      43,
      "DROP INDEX flow_mcp_unresolved_effect; CREATE UNIQUE INDEX flow_mcp_unresolved_effect ON flow_mcp_intents(effect_key) WHERE state IN ('reserved','possibly-sent')"
    ],
    [
      'agent',
      44,
      'DROP TRIGGER flow_mcp_server_changed; CREATE TRIGGER flow_mcp_server_changed AFTER UPDATE ON pi_servers BEGIN SELECT 1; END'
    ],
    [
      'agent',
      42,
      'DROP TABLE flow_pi_skill_grants; CREATE TABLE flow_pi_skill_grants(project_id TEXT,coordinator_node_id TEXT,node_id TEXT,method_hash TEXT, recipient_hash TEXT,revision TEXT,pins_json TEXT)'
    ],
    [
      'canvas',
      42,
      'DROP INDEX idx_composite_run_step_outputs_restore; CREATE INDEX idx_composite_run_step_outputs_restore ON composite_run_step_outputs(write_order,run_id)'
    ],
    ['agent', 44, 'DROP TRIGGER flow_mcp_server_changed'],
    ['agent', 45, 'DROP INDEX idx_flow_mcp_command_task'],
    ['canvas', 42, 'DROP INDEX idx_composite_run_step_outputs_restore'],
    ['canvas', 42, 'CREATE TABLE flow_pi_skill_grants(dummy TEXT)']
  ] as const)('rejects partial or mixed %s v%i: %s', (origin, version, ddl) => {
    const db = seed(origin, version)
    db.exec(ddl)
    expect(() => migrateDatabase(db)).toThrow('SQLite preview schema is inconsistent')
    expect(db.pragma('user_version', { simple: true })).toBe(version)
    expect(db.inTransaction).toBe(false)
  })

  it('re-reads the lineage under the write lock when another process migrated between read and lock', () => {
    const db = seed('agent', 42)
    const peer = open()
    let advanced = false
    try {
      expect(
        migrateDatabase(
          intercept(db, (sql) => {
            if (!advanced && sql === 'BEGIN IMMEDIATE') {
              advanced = true
              expect(migrateDatabase(peer)).toBe(42)
            }
            db.exec(sql)
          })
        )
      ).toBe(42)
      expect(advanced).toBe(true)
      healthy(db)
    } finally {
      peer.close()
    }
  })

  it('removes private project data together, preserves the other project and never releases unresolved effects', () => {
    const db = fx.db!
    migrateDatabase(db)
    const action = reserveUnknown(db)
    for (const projectId of [id, 'other']) {
      mkdirSync(join(fx.root, projectId))
      writeFileSync(join(fx.root, projectId, 'project.json'), 'unchanged-' + projectId)
      db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES(?,?,0,0)').run(
        projectId,
        projectId
      )
      db.prepare(
        "INSERT INTO flow_pi_skill_grants VALUES (?,'owner','node','hash','receiver','r','[]')"
      ).run(projectId)
      db.prepare(
        "INSERT INTO flow_mcp_command_bindings VALUES(?, 'cmd','task','run','target','hash','[]','sig',?,1)"
      ).run(projectId, projectId === id ? action : null)
      run(db, projectId, true)
    }
    db.exec(
      "CREATE TRIGGER fixture_error BEFORE DELETE ON flow_mcp_command_bindings BEGIN SELECT RAISE(ABORT,'fixture-delete'); END"
    )
    expect(() => deleteLockedProject(id, () => {})).toThrow('fixture-delete')
    expect(readFileSync(join(fx.root, id, 'project.json'), 'utf8')).toBe('unchanged-' + id)
    expect(db.prepare('SELECT count(*) FROM flow_pi_skill_grants').pluck().get()).toBe(2)
    expect(db.prepare('SELECT count(*) FROM composite_run_step_outputs').pluck().get()).toBe(2)
    db.exec('DROP TRIGGER fixture_error')
    deleteLockedProject(id, () => {})
    const fresh = reopen()
    healthy(fresh)
    expect(existsSync(join(fx.root, id))).toBe(false)
    expect(readFileSync(join(fx.root, 'other', 'project.json'), 'utf8')).toBe('unchanged-other')
    for (const table of [
      'projects',
      'flow_pi_skill_grants',
      'flow_mcp_command_bindings',
      'composite_run_step_outputs'
    ]) {
      const key =
        table === 'projects'
          ? 'id'
          : table === 'composite_run_step_outputs'
            ? 'run_id'
            : 'project_id'
      expect(
        fresh
          .prepare('SELECT ' + key + ' FROM ' + table)
          .pluck()
          .all()
      ).toEqual(['other'])
    }
    const ledger = new FlowMcpLedger(fresh)
    expect(ledger.read(id, action)?.state).toBe('unknown')
    expect(() => ledger.reserve({ ...identity, projectId: 'other' })).toThrow()
  })
})
