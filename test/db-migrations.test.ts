import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import {
  DB_SCHEMA_VERSION,
  migrateDatabase,
  type MigrationDatabase
} from '../src/main/store/db-migrations'

const TRANSACTION_CONTROL = new Set(['BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK'])

/** 事务控制语句不参与迁移内容断言，只单独验证其存在与顺序。 */
function schemaExecs(execs: string[]): string[] {
  return execs.filter((sql) => !TRANSACTION_CONTROL.has(sql.trim()))
}

function fakeDatabase(version: number): {
  db: MigrationDatabase
  execs: string[]
  pragmas: string[]
} {
  const execs: string[] = []
  const pragmas: string[] = []
  return {
    execs,
    pragmas,
    db: {
      exec: (sql) => execs.push(sql),
      pragma: (statement, options) => (options?.simple ? version : pragmas.push(statement))
    }
  }
}

describe('SQLite user_version migrations', () => {
  it('runs every missing version in order and records each completed version', () => {
    const state = fakeDatabase(0)
    expect(migrateDatabase(state.db)).toBe(0)
    expect(schemaExecs(state.execs)).toHaveLength(DB_SCHEMA_VERSION)
    expect(state.pragmas).toEqual(
      Array.from({ length: DB_SCHEMA_VERSION }, (_value, index) => `user_version = ${index + 1}`)
    )
    const schemas = schemaExecs(state.execs)
    expect(schemas.some((sql) => sql.includes('CREATE TABLE flow_commands'))).toBe(true)
    expect(schemas.some((sql) => sql.includes('CREATE TABLE flow_agent_tasks'))).toBe(true)
    expect(schemas.some((sql) => sql.includes('CREATE TABLE flow_agent_collaboration'))).toBe(true)
    expect(schemas.some((sql) => sql.includes('CREATE TABLE flow_coordination_runs'))).toBe(true)
    expect(schemas.some((sql) => sql.includes('CREATE TABLE flow_builds'))).toBe(true)
    expect(schemas.some((sql) => sql.includes('CREATE TABLE process_locks'))).toBe(true)
    // 尾部断言随迁移增长同步维护：M18 工具调用验证 → M19 外部回执 → M20 密钥库 →
    // M21 外部运行账本 → M22 发布授权账本 → M23 历史快照图数据 → M24 命令主体标记 →
    // M25 组合能力定义/版本/草稿 → M26 组合运行账本 → M27 运行等待 → M28 W1 运行关联 →
    // M29 媒体路径索引 → M30 headless 运行输出值 → M31 W4 失败定位节点/端口 →
    // M32 W4 受控重试/人工补交 → M33 AF-06 流程定义版本 → M34 AF-07 续跑步骤输出 →
    // M35 P5 外部建图预览 source 区分 → M36 协调运行大上下文清单 → M37 checkpoint pending writes。
    expect(schemas.at(17)).toContain('agent_tool_calling_validations')
    expect(schemas.at(18)).toContain('local_agent_operations')
    expect(schemas.at(19)).toContain('secret_vault')
    expect(schemas.at(19)).toContain('key_imports')
    expect(schemas.at(20)).toContain('CREATE TABLE external_runs')
    expect(schemas.at(21)).toContain('director_publish_requests')
    expect(schemas.at(22)).toContain('ADD COLUMN graph_json')
    expect(schemas.at(23)).toContain('principal')
    expect(schemas.at(24)).toContain('composite_capabilities')
    expect(schemas.at(24)).toContain('composite_versions')
    expect(schemas.at(24)).toContain('composite_drafts')
    expect(schemas.at(25)).toContain('composite_runs')
    expect(schemas.at(26)).toContain('composite_run_waits')
    expect(schemas.at(27)).toContain('parent_run_id')
    expect(schemas.at(27)).toContain('failure_phase')
    expect(schemas.at(28)).toContain('idx_media_path')
    expect(schemas.at(29)).toContain('output_values')
    expect(schemas.at(30)).toContain('failure_node_id')
    expect(schemas.at(30)).toContain('failure_port_id')
    expect(schemas.at(31)).toContain('input_values')
    expect(schemas.at(31)).toContain('retry_of')
    expect(schemas.at(31)).toContain('manual_submission')
    expect(schemas.at(32)).toContain('flow_definitions')
    expect(schemas.at(33)).toContain('step_outputs')
    expect(schemas.at(34)).toContain('ADD COLUMN source')
    expect(schemas.at(35)).toContain('flow_coordination_contexts')
    expect(schemas.at(36)).toContain('flow_agent_checkpoint_writes_new')
    expect(schemas.at(36)).toContain('DROP TABLE flow_agent_checkpoint_writes')
    expect(schemas.at(37)).toContain('settlement_revision')
    expect(schemas.at(37)).toContain('ever_admitted')
    expect(schemas.at(37)).toContain('project_batch_commits')
    expect(schemas.at(37)).toContain('project_deletions')
    expect(schemas.at(38)).toContain('failure_public_port_id')
    expect(schemas.at(39)).toContain('human_gate_json')
    expect(schemas.at(40)).toContain('pi_skills')
    expect(schemas.at(40)).toContain('pi_servers')
    expect(schemas.at(40)).toContain('pi_grants')
    expect(schemas.at(40)).toContain('pi_tool_calls')
    expect(schemas.at(41)).toContain('checkpoint_layout')
    expect(schemas.at(41)).toContain('composite_run_step_outputs')
    expect(schemas.at(41)).toContain('idx_composite_run_step_outputs_restore')
    expect(schemas.at(42)).toContain('flow_pi_skill_grants')
    expect(schemas.at(43)).toContain('flow_mcp_intents')
    expect(schemas.at(44)).toContain('flow_mcp_revision')
    expect(schemas.at(45)).toContain('flow_mcp_command_bindings')
    expect(schemas.at(46)).toContain('confirmed_failure')
    expect(schemas.at(47)).toContain('canvas_restore_receipts')
    expect(schemas.at(48)).toContain('official_flow_overrides')
    expect(schemas.at(49)).toContain('ADD COLUMN last_operated_at')
    expect(schemas.at(50)).toContain('ADD COLUMN favorite_at')
  })

  it('每个迁移整体包在单个事务里：迁移语句与 user_version 推进同提交', () => {
    const state = fakeDatabase(0)
    migrateDatabase(state.db)
    // 每个迁移一个 BEGIN...COMMIT 对；COMMIT 紧跟对应 user_version 推进之后。
    expect(state.execs.filter((sql) => sql === 'BEGIN IMMEDIATE')).toHaveLength(DB_SCHEMA_VERSION)
    expect(state.execs.filter((sql) => sql === 'COMMIT')).toHaveLength(DB_SCHEMA_VERSION)
    expect(state.execs).not.toContain('ROLLBACK')
    const firstCommit = state.execs.indexOf('COMMIT')
    expect(state.pragmas[0]).toBe('user_version = 1')
    expect(firstCommit).toBeGreaterThan(state.execs.indexOf('BEGIN IMMEDIATE'))
  })

  it('runs only the missing migration for an existing v1 database', () => {
    const state = fakeDatabase(1)
    migrateDatabase(state.db)
    expect(schemaExecs(state.execs)).toHaveLength(DB_SCHEMA_VERSION - 1)
    expect(schemaExecs(state.execs)[0]).toContain('history_snapshots')
    expect(schemaExecs(state.execs)[1]).toContain('runs')
    expect(schemaExecs(state.execs)[2]).toContain('agent_idempotency')
    expect(schemaExecs(state.execs)[3]).toContain('model_connections')
    expect(schemaExecs(state.execs)[4]).toContain('ALTER TABLE media ADD COLUMN name')
    expect(schemaExecs(state.execs)[5]).toContain('CREATE TABLE IF NOT EXISTS library_blobs')
    expect(state.pragmas).toEqual(
      Array.from(
        { length: DB_SCHEMA_VERSION - 1 },
        (_value, index) => `user_version = ${index + 2}`
      )
    )
  })

  it('refuses a database newer than this application instead of guessing a downgrade', () => {
    const state = fakeDatabase(DB_SCHEMA_VERSION + 1)
    expect(() => migrateDatabase(state.db)).toThrow('高于当前应用支持')
  })

  it('迁移中途失败时回滚事务且不推进 user_version，可安全重跑（R-11 故障注入）', () => {
    const pragmas: string[] = []
    const execs: string[] = []
    const db: MigrationDatabase = {
      exec: (sql) => {
        // 注入 M9 建表失败：模拟「建表成功、后续语句失败」的半迁移崩溃场景。
        if (sql.includes('library_folders')) throw new Error('注入迁移故障')
        execs.push(sql)
      },
      pragma: (statement, options) => (options?.simple ? 8 : pragmas.push(statement))
    }
    expect(() => migrateDatabase(db)).toThrow('注入迁移故障')
    expect(execs).toContain('ROLLBACK')
    expect(pragmas).not.toContain('user_version = 9')
  })

  it('真实 SQLite 引擎：迁移完成后 user_version 与库表落在最新版本（R-11）', () => {
    const sqlite = new DatabaseSync(':memory:')
    const adapter: MigrationDatabase = {
      exec: (sql) => sqlite.exec(sql),
      pragma: (statement, options) =>
        options?.simple
          ? Number(
              (sqlite.prepare(`PRAGMA ${statement}`).get() as { user_version: number }).user_version
            )
          : sqlite.exec(`PRAGMA ${statement}`)
    }
    expect(migrateDatabase(adapter)).toBe(0)
    expect(Number(adapter.pragma('user_version', { simple: true }))).toBe(DB_SCHEMA_VERSION)
    const folders = sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'library_folders'`)
      .get()
    expect(folders).toBeDefined()
    expect(
      sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'artifact_recipes'"
        )
        .get()
    ).toBeDefined()
    expect(
      sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'official_flow_overrides'"
        )
        .get()
    ).toBeDefined()
    sqlite.close()
  })

  it('真实 SQLite 引擎：M37 允许 pending writes 先于 checkpoint 行持久化', () => {
    const sqlite = new DatabaseSync(':memory:')
    const adapter: MigrationDatabase = {
      exec: (sql) => sqlite.exec(sql),
      pragma: (statement, options) =>
        options?.simple
          ? Number(
              (sqlite.prepare(`PRAGMA ${statement}`).get() as { user_version: number }).user_version
            )
          : sqlite.exec(`PRAGMA ${statement}`)
    }
    sqlite.exec('PRAGMA foreign_keys=ON')
    migrateDatabase(adapter)
    expect(sqlite.prepare('PRAGMA foreign_key_list(flow_agent_checkpoint_writes)').all()).toEqual([])
    expect(() => sqlite.prepare(
      `INSERT INTO flow_agent_checkpoint_writes
       (thread,namespace,checkpoint,task,idx,channel,type,data)
       VALUES ('thread','','checkpoint','task',0,'channel','json',?)`
    ).run(Buffer.from('{}'))).not.toThrow()
    sqlite.close()
  })

  it('真实 SQLite 引擎：M8 中途失败回滚后无残留表、版本不推进、可重跑自愈（R-11）', () => {
    const sqlite = new DatabaseSync(':memory:')
    const adapter: MigrationDatabase = {
      exec: (sql) => sqlite.exec(sql),
      pragma: (statement, options) =>
        options?.simple
          ? Number(
              (sqlite.prepare(`PRAGMA ${statement}`).get() as { user_version: number }).user_version
            )
          : sqlite.exec(`PRAGMA ${statement}`)
    }
    // M8 自身不依赖早期迁移的表，可直接把版本标到 7 构造 M8 前置状态。
    sqlite.exec(`CREATE TABLE model_connections (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, protocol TEXT NOT NULL, base_url TEXT NOT NULL,
      secret_ref TEXT, headers_json TEXT NOT NULL DEFAULT '{}', metadata_json TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE model_definitions (
      id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, model_id TEXT NOT NULL, name TEXT NOT NULL,
      capabilities_json TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    PRAGMA user_version = 7;`)
    // 破坏 M8：预置同名缺列表，IF NOT EXISTS 跳过建表后建索引因缺列失败——
    // 模拟「迁移中途失败」，同事务内已建的 library_category_versions 必须整体回滚。
    sqlite.exec('CREATE TABLE library_revision_blueprints (revision_id TEXT PRIMARY KEY)')

    expect(() => migrateDatabase(adapter)).toThrow()
    expect(Number(adapter.pragma('user_version', { simple: true }))).toBe(7)
    const residual = sqlite
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'library_category_versions'`
      )
      .get()
    expect(residual).toBeUndefined()

    // 排除破坏后重跑：M9 的数据拷贝依赖 M7 的集合表，补齐前置后直接补到最新版本，
    // 验证失败不留半迁移状态、可安全重跑（R-11 的核心保证）。
    // 说明：M23 给 history_snapshots 加列，该表由 M2 创建；本夹具从 version 7 起步，
    // 故按"真实 v7 库里必然存在"的事实补齐这张前置表。flow_commands 由更晚的迁移创建，
    // 重跑时会被正常建出来，不要在这里预建（否则 CREATE 冲突）。
    sqlite.exec('DROP TABLE library_revision_blueprints')
    sqlite.exec(
      `CREATE TABLE history_snapshots (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, label TEXT NOT NULL,
        snapshot TEXT NOT NULL, node_count INTEGER NOT NULL, created_at INTEGER NOT NULL
      )`
    )
    sqlite.exec(
      'CREATE TABLE library_collections (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)'
    )
    sqlite.exec(
      'CREATE TABLE library_collection_items (collection_id TEXT NOT NULL, resource_id TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY(collection_id, resource_id))'
    )
    // M50 给 projects 加 last_operated_at 列；projects 由早期迁移创建，本夹具从 v7 起步，按 M50 所需列补齐。
    sqlite.exec('CREATE TABLE projects (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL)')
    // M51 给 library_resources 加 favorite_at 列；该表由 M7 创建，真实 v7 库必然存在，按 M7 原列补齐。
    sqlite.exec(
      `CREATE TABLE library_resources (
        id TEXT PRIMARY KEY, form_preset TEXT NOT NULL, title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '', latest_revision_id TEXT NOT NULL,
        archived_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      )`
    )
    // M29 在 media(path) 上建索引；media 由 M1 创建、M5 加 name 列，
    // 真实 v7 库必然存在，按事实补齐（含 M5 后的 name 列）。
    sqlite.exec(
      `CREATE TABLE media (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, mime TEXT NOT NULL, path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL, width INTEGER, height INTEGER, duration_sec REAL,
        thumb_path TEXT, created_at INTEGER NOT NULL, name TEXT
      )`
    )
    expect(migrateDatabase(adapter)).toBe(7)
    expect(Number(adapter.pragma('user_version', { simple: true }))).toBe(DB_SCHEMA_VERSION)
    sqlite.close()
  })
})
