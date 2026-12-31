import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { DB_SCHEMA_VERSION, migrateDatabase } from '../src/main/store/db-migrations'

it('keeps published M53 external media evidence intact across M54/M55 stage migrations', () => {
  const db = new Database(':memory:')
  try {
    db.pragma('foreign_keys = ON')
    expect(() =>
      migrateDatabase({
        exec(sql) {
          if (sql.includes('CREATE TABLE flow_stage_branches'))
            throw new Error('stop after published M53')
          db.exec(sql)
        },
        pragma: (...args) => db.pragma(...args),
        prepare: (sql) => db.prepare(sql)
      })
    ).toThrow('stop after published M53')
    expect(db.pragma('user_version', { simple: true })).toBe(53)
    db.prepare(
      "INSERT INTO external_runs (id,project_id,mode,node_ids,status,created_at,updated_at) VALUES('old-task','p','single','[]','completed',1,1)"
    ).run()
    db.prepare("INSERT INTO external_run_evidence VALUES('old-task','p',2,1)").run()
    db.prepare(
      "INSERT INTO external_run_artifacts VALUES('old-task','node','out',0,'run','image','old-media','digest')"
    ).run()
    const tables = () =>
      db
        .prepare(
          "SELECT name,sql FROM sqlite_schema WHERE name IN ('external_run_evidence','external_run_artifacts') ORDER BY name"
        )
        .all()
    const originalTables = tables()
    const evidence = db.prepare('SELECT * FROM external_run_evidence').all()
    const artifacts = db.prepare('SELECT * FROM external_run_artifacts').all()
    expect(migrateDatabase(db)).toBe(53)
    expect(db.pragma('user_version', { simple: true })).toBe(DB_SCHEMA_VERSION)
    expect(migrateDatabase(db)).toBe(DB_SCHEMA_VERSION)
    expect(tables()).toEqual(originalTables)
    expect(db.prepare('SELECT * FROM external_run_evidence').all()).toEqual(evidence)
    expect(db.prepare('SELECT * FROM external_run_artifacts').all()).toEqual(artifacts)
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name IN ('flow_stage_branches','flow_stage_revisions') ORDER BY name"
        )
        .all()
    ).toEqual([{ name: 'flow_stage_branches' }, { name: 'flow_stage_revisions' }])
    expect(db.pragma('foreign_key_check')).toEqual([])
  } finally {
    db.close()
  }
})

it('refuses an old conflicting Agent Flow QA preview schema without mutating its data or version', () => {
  const db = new Database(':memory:')
  try {
    migrateDatabase(db)
    db.exec(
      'DROP TABLE external_run_artifacts; DROP TABLE external_run_evidence; PRAGMA user_version=54;'
    )
    const before = db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all()
    expect(() => migrateDatabase(db)).toThrow(
      'SQLite stage preview schema conflicts with the published M53 lineage'
    )
    expect(db.pragma('user_version', { simple: true })).toBe(54)
    expect(db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all()).toEqual(before)
  } finally {
    db.close()
  }
})

it('applies M56 once after published M53 and M54/M55, rolls back a partially created table and preserves prior evidence', () => {
  const db = new Database(':memory:')
  try {
    db.pragma('foreign_keys = ON')
    const stopAt55 = {
      exec(sql: string) {
        if (sql.includes('CREATE TABLE flow_selective_refresh_authorities'))
          throw new Error('stop before refresh authority')
        db.exec(sql)
      },
      pragma: (...args: Parameters<typeof db.pragma>) => db.pragma(...args),
      prepare: (sql: string) => db.prepare(sql)
    }
    expect(() => migrateDatabase(stopAt55)).toThrow('stop before refresh authority')
    expect(db.pragma('user_version', { simple: true })).toBe(55)
    db.prepare("INSERT INTO projects(id,name,created_at,updated_at) VALUES('p','fixture',1,1)").run()
    db.prepare("INSERT INTO external_runs (id,project_id,mode,node_ids,status,created_at,updated_at) VALUES('before','p','single','[]','completed',1,1)").run()
    db.prepare("INSERT INTO external_run_evidence VALUES('before','p',2,1)").run()
    db.prepare("INSERT INTO external_run_artifacts VALUES('before','node','out',0,'run','image','fixture-media','digest')").run()
    db.prepare("INSERT INTO flow_stage_branches VALUES('p','branch','{}','binding','fixture',NULL,NULL,'selection',1,'draft','',0,1)").run()
    db.prepare("INSERT INTO flow_stage_revisions VALUES('p','rev','run','stage','branch','projected','{}')").run()
    const priorRows = () => ['external_run_evidence','external_run_artifacts','flow_stage_branches','flow_stage_revisions']
      .map((table) => db.prepare('SELECT * FROM '+table).all())
    const originalRows = priorRows()
    const schema = () => db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all()
    const originalSchema = schema()
    expect(() => migrateDatabase({
      ...stopAt55,
      exec(sql: string) {
        db.exec(sql)
        if (sql.includes('CREATE TABLE flow_selective_refresh_authorities'))
          throw new Error('simulated mid-M56 fault')
      }
    })).toThrow('simulated mid-M56 fault')
    expect(db.pragma('user_version', { simple: true })).toBe(55)
    expect(schema()).toEqual(originalSchema)
    expect(priorRows()).toEqual(originalRows)
    expect(migrateDatabase(db)).toBe(55)
    expect(db.pragma('user_version', { simple: true })).toBe(DB_SCHEMA_VERSION)
    expect(migrateDatabase(db)).toBe(DB_SCHEMA_VERSION)
    expect(priorRows()).toEqual(originalRows)
    db.prepare("INSERT INTO flow_selective_refresh_authorities VALUES('p','coordinator','run','op','owner','epoch','[]','[]','confirmed',1)").run()
    expect(db.prepare('SELECT COUNT(*) FROM flow_selective_refresh_authorities').pluck().get()).toBe(1)
    expect(migrateDatabase(db)).toBe(DB_SCHEMA_VERSION)
    expect(db.prepare('SELECT state FROM flow_selective_refresh_authorities').pluck().get()).toBe('confirmed')
    expect(db.pragma('foreign_key_check')).toEqual([])
  } finally {
    db.close()
  }
})

it('rejects both prematurely stamped authority table and missing M56 table without mutation', () => {
  const db = new Database(':memory:')
  try {
    migrateDatabase(db)
    const schema = () => db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all()
    db.pragma('user_version=55')
    const premature = schema()
    expect(() => migrateDatabase(db)).toThrow('SQLite stage preview schema conflicts with the published M53 lineage')
    expect(db.pragma('user_version', { simple: true })).toBe(55)
    expect(schema()).toEqual(premature)
    db.exec('DROP TABLE flow_selective_refresh_authorities; PRAGMA user_version=56;')
    const missing = schema()
    expect(() => migrateDatabase(db)).toThrow('SQLite stage preview schema conflicts with the published M53 lineage')
    expect(db.pragma('user_version', { simple: true })).toBe(56)
    expect(schema()).toEqual(missing)
  } finally {
    db.close()
  }
})

it('upgrades published M56 through recovery M57 and resume M58 atomically without losing plans', () => {
  const db = new Database(':memory:')
  try {
    db.pragma('foreign_keys = ON')
    function interruptAfter(fragment: string): void {
      expect(() => migrateDatabase({
        exec(sql: string) {
          db.exec(sql)
          if (sql.includes(fragment)) throw new Error('interrupted migration')
        },
        pragma: (...args: Parameters<typeof db.pragma>) => db.pragma(...args),
        prepare: (sql: string) => db.prepare(sql)
      })).toThrow('interrupted migration')
    }
    const version = () => db.pragma('user_version', { simple: true })
    interruptAfter('CREATE TABLE external_run_plans')
    expect(version()).toBe(56)
    expect(db.pragma('table_info(external_run_plans)')).toEqual([])
    db.prepare("INSERT INTO projects(id,name,created_at,updated_at) VALUES('p','fixture',1,1)").run()
    db.prepare("INSERT INTO external_runs (id,project_id,mode,node_ids,status,created_at,updated_at) VALUES('t','p','single','[]','failed',1,1)").run()
    interruptAfter('CREATE TABLE external_run_resume_history')
    expect(version()).toBe(57)
    db.prepare("INSERT INTO external_run_plans VALUES('t','p',3,'single',NULL,1)").run()
    expect(migrateDatabase(db)).toBe(57)
    expect(version()).toBe(DB_SCHEMA_VERSION)
    expect(migrateDatabase(db)).toBe(DB_SCHEMA_VERSION)
    expect(db.prepare('SELECT * FROM external_run_plans').get()).toMatchObject({
      task_id: 't', graph_version: 3, attempt: 1, recovery_revision: 0, inputs_declared: 0
    })
    expect(db.pragma('foreign_key_check')).toEqual([])
  } finally {
    db.close()
  }
})
