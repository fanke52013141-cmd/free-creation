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
