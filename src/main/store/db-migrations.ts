import { SELECTIVE_REFRESH_AUTHORITY_DDL } from '../agent-flow/selective-refresh-authority-schema'

/**
 * SQLite schema migration is deliberately kept independent from Electron.
 * Tests can drive this small adapter with a fake database, while production
 * passes the better-sqlite3 instance from db.ts.
 */
export interface MigrationDatabase {
  exec(sql: string): void
  pragma(statement: string, options?: { simple?: boolean }): unknown
  prepare?(sql: string): { all(): unknown[] }
}

export const DB_SCHEMA_VERSION = 58

const migrations: ReadonlyArray<(database: MigrationDatabase) => void> = [
  (database) => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, cover_media_id TEXT,
        graph_version INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS media (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, mime TEXT NOT NULL, path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL, width INTEGER, height INTEGER, duration_sec REAL,
        thumb_path TEXT, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
        node_id TEXT NOT NULL, project_id TEXT NOT NULL, kind TEXT NOT NULL,
        status TEXT NOT NULL, input TEXT, output TEXT, error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS history (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, node_id TEXT NOT NULL,
        project_id TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, spec_id TEXT NOT NULL, base_url TEXT NOT NULL,
        api_key_ref TEXT, models TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_templates (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL
      );
    `)
  },
  (database) => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS history_snapshots (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, label TEXT NOT NULL,
        snapshot TEXT NOT NULL, node_count INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_history_snapshots_project_created
        ON history_snapshots(project_id, created_at DESC);
    `)
  },
  (database) => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        scope_type TEXT NOT NULL,
        scope_node_ids TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'queued',
        actor TEXT NOT NULL DEFAULT 'agent',
        started_at INTEGER,
        finished_at INTEGER,
        duration_ms INTEGER,
        error_code TEXT,
        error_message TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_runs_project_status
        ON runs(project_id, status);
      CREATE INDEX IF NOT EXISTS idx_runs_status
        ON runs(status);

      CREATE TABLE IF NOT EXISTS run_artifacts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        port_id TEXT,
        media_id TEXT,
        artifact_type TEXT NOT NULL,
        mime_type TEXT,
        label TEXT,
        input_summary TEXT,
        model_key TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_run_artifacts_run
        ON run_artifacts(run_id);
      CREATE INDEX IF NOT EXISTS idx_run_artifacts_project
        ON run_artifacts(project_id);
    `)
  },
  (database) => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS agent_idempotency (
        actor TEXT NOT NULL,
        project_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        result_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (actor, project_id, operation, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_agent_idempotency_pending
        ON agent_idempotency(status, updated_at);
    `)
  },
  // M5 模型模块：全新数据域。这里不转换或读取旧 providers 表；旧设置不会被新模块继承。
  (database) => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS model_connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        protocol TEXT NOT NULL,
        base_url TEXT NOT NULL,
        secret_ref TEXT,
        headers_json TEXT NOT NULL DEFAULT '{}',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS model_definitions (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        name TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(connection_id, model_id)
      );
      CREATE TABLE IF NOT EXISTS model_validations (
        connection_id TEXT NOT NULL,
        model_definition_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        status TEXT NOT NULL,
        message TEXT,
        action TEXT,
        checked_at TEXT NOT NULL,
        verified_at TEXT,
        PRIMARY KEY(connection_id, model_definition_id, operation)
      );
      CREATE TABLE IF NOT EXISTS model_feature_bindings (
        feature_key TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        model_definition_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        overrides_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_model_definitions_connection
        ON model_definitions(connection_id);
      CREATE INDEX IF NOT EXISTS idx_model_validations_status
        ON model_validations(status);
    `)
  },
  // M6：媒体名称是资产中心的用户可见信息，不能在重新读取 SQLite 后退化为随机 ID。
  (database) => {
    database.exec(`
      ALTER TABLE media ADD COLUMN name TEXT;
      UPDATE media
      SET name = CASE kind
        WHEN 'image' THEN '图片素材-' || substr(id, 1, 6)
        WHEN 'video' THEN '视频素材-' || substr(id, 1, 6)
        WHEN 'audio' THEN '音频素材-' || substr(id, 1, 6)
        ELSE '文件素材-' || substr(id, 1, 6)
      END
      WHERE name IS NULL OR trim(name) = '';
    `)
  },
  // M7: first-class local resource library with immutable revisions and pinned board items.
  (database) => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS library_blobs (
        id TEXT PRIMARY KEY, sha256 TEXT NOT NULL UNIQUE, path TEXT NOT NULL,
        mime TEXT NOT NULL, file_name TEXT NOT NULL, size_bytes INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS library_resources (
        id TEXT PRIMARY KEY, form_preset TEXT NOT NULL, title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '', latest_revision_id TEXT NOT NULL,
        archived_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_library_resources_updated
        ON library_resources(archived_at, updated_at DESC);
      CREATE TABLE IF NOT EXISTS library_revisions (
        id TEXT PRIMARY KEY, resource_id TEXT NOT NULL, revision_number INTEGER NOT NULL,
        base_revision_id TEXT, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        change_note TEXT, created_at INTEGER NOT NULL,
        UNIQUE(resource_id, revision_number)
      );
      CREATE INDEX IF NOT EXISTS idx_library_revisions_resource
        ON library_revisions(resource_id, revision_number DESC);
      CREATE TABLE IF NOT EXISTS library_components (
        id TEXT PRIMARY KEY, revision_id TEXT NOT NULL, role TEXT NOT NULL,
        value_type TEXT NOT NULL, text_content TEXT, blob_id TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}', sort_index INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_library_components_revision
        ON library_components(revision_id, sort_index);
      CREATE TABLE IF NOT EXISTS library_tags (
        resource_id TEXT NOT NULL, tag TEXT NOT NULL,
        PRIMARY KEY(resource_id, tag)
      );
      CREATE INDEX IF NOT EXISTS idx_library_tags_tag ON library_tags(tag);
      CREATE TABLE IF NOT EXISTS library_collections (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS library_collection_items (
        collection_id TEXT NOT NULL, resource_id TEXT NOT NULL, added_at INTEGER NOT NULL,
        PRIMARY KEY(collection_id, resource_id)
      );
      CREATE INDEX IF NOT EXISTS idx_library_collection_items_resource
        ON library_collection_items(resource_id);
      CREATE TABLE IF NOT EXISTS library_usages (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, resource_id TEXT NOT NULL,
        revision_id TEXT NOT NULL, component_ids_json TEXT NOT NULL,
        project_media_ids_json TEXT NOT NULL DEFAULT '[]',
        materialized_node_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_library_usages_project
        ON library_usages(project_id, last_used_at DESC);
      CREATE TABLE IF NOT EXISTS library_imports (
        package_sha256 TEXT PRIMARY KEY, imported_at INTEGER NOT NULL, resource_count INTEGER NOT NULL
      );
    `)
  },
  // M8: versioned user-defined categories; resource revisions pin a complete blueprint.
  // IF NOT EXISTS 仅是双保险：重放保护由事务化的 user_version 保证。
  (database) => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS library_category_versions (
        category_id TEXT NOT NULL, version INTEGER NOT NULL, body_json TEXT NOT NULL,
        PRIMARY KEY(category_id, version)
      );
      CREATE TABLE IF NOT EXISTS library_revision_blueprints (
        revision_id TEXT PRIMARY KEY, category_id TEXT NOT NULL, category_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_library_revision_category ON library_revision_blueprints(category_id);
    `)
  },
  // M9: hierarchical folders replace the library's implicit collection taxonomy.
  // Existing collections and memberships are copied so migration never loses user organization.
  // IF NOT EXISTS 仅是双保险：重放保护由事务化的 user_version 保证。
  (database) => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS library_folders (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, parent_id TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_library_folders_parent ON library_folders(parent_id, name COLLATE NOCASE);
      CREATE TABLE IF NOT EXISTS library_resource_folders (
        folder_id TEXT NOT NULL, resource_id TEXT NOT NULL, added_at INTEGER NOT NULL,
        PRIMARY KEY(folder_id, resource_id)
      );
      CREATE INDEX IF NOT EXISTS idx_library_resource_folders_resource ON library_resource_folders(resource_id);
      INSERT INTO library_folders (id, name, parent_id, created_at, updated_at)
        SELECT id, name, NULL, created_at, updated_at FROM library_collections;
      INSERT OR IGNORE INTO library_resource_folders (folder_id, resource_id, added_at)
        SELECT collection_id, resource_id, added_at FROM library_collection_items;
    `)
  },
  (database) => {
    database.exec(`CREATE TABLE IF NOT EXISTS artifact_recipes (
      media_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, recipe_json TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS idx_artifact_recipes_project ON artifact_recipes(project_id);`)
  },
  (database) => {
    database.exec(`
      CREATE TABLE flow_asset_versions (
        version_id TEXT PRIMARY KEY, asset_id TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        node_id TEXT NOT NULL, port_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        graph_version INTEGER NOT NULL, created_at INTEGER NOT NULL,
        digest TEXT NOT NULL, value_json TEXT NOT NULL,
        UNIQUE(project_id, node_id, port_id, ordinal)
      );
      CREATE INDEX idx_flow_assets_source ON flow_asset_versions(project_id, node_id, port_id);
      CREATE TABLE flow_asset_submissions (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        submission_id TEXT NOT NULL, signature TEXT NOT NULL,
        version_id TEXT NOT NULL REFERENCES flow_asset_versions(version_id),
        PRIMARY KEY(project_id, submission_id)
      );
    `)
  },
  (database) => {
    database.exec(`
      CREATE TABLE flow_command_tasks (
        task_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        agent_node_id TEXT NOT NULL, max_steps INTEGER NOT NULL,
        PRIMARY KEY(project_id, task_id)
      );
      CREATE TABLE flow_commands (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        command_id TEXT NOT NULL, signature TEXT NOT NULL, command_json TEXT NOT NULL,
        target_node_id TEXT NOT NULL, task_id TEXT NOT NULL,
        lease_id TEXT NOT NULL, owner_session TEXT NOT NULL, run_id TEXT NOT NULL,
        state TEXT NOT NULL, receipt_json TEXT NOT NULL, created_at INTEGER NOT NULL,
        admitted INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(project_id, command_id),
        FOREIGN KEY(project_id, task_id) REFERENCES flow_command_tasks(project_id, task_id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX idx_flow_command_occupancy ON flow_commands(project_id, target_node_id)
        WHERE state IN ('pending', 'unknown');
    `)
  },
  (database) => {
    database.exec(`
      CREATE TABLE flow_skill_versions (
        skill_id TEXT NOT NULL, version TEXT NOT NULL, content_hash TEXT NOT NULL,
        body_json TEXT NOT NULL, enabled INTEGER NOT NULL, PRIMARY KEY(skill_id, version)
      );
      CREATE TABLE flow_agent_tasks (
        thread TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL, agent_node_id TEXT NOT NULL, snapshot_json TEXT NOT NULL,
        skills_json TEXT NOT NULL, state TEXT NOT NULL, decisions INTEGER NOT NULL DEFAULT 0,
        tools INTEGER NOT NULL DEFAULT 0, active_ms INTEGER NOT NULL DEFAULT 0,
        wait_revision INTEGER NOT NULL DEFAULT 0, wait_kind TEXT, code TEXT,
        output_refs_json TEXT NOT NULL DEFAULT '[]', UNIQUE(project_id, task_id)
      );
      CREATE UNIQUE INDEX idx_flow_agent_active ON flow_agent_tasks(project_id, agent_node_id)
        WHERE state IN ('ready', 'running', 'waiting', 'blocked');
      CREATE TABLE flow_agent_responses (
        thread TEXT NOT NULL REFERENCES flow_agent_tasks(thread) ON DELETE CASCADE,
        event_id TEXT NOT NULL, signature TEXT NOT NULL, wait_revision INTEGER NOT NULL,
        PRIMARY KEY(thread, event_id), UNIQUE(thread, wait_revision)
      );
      CREATE TABLE flow_agent_tool_calls (
        thread TEXT NOT NULL REFERENCES flow_agent_tasks(thread) ON DELETE CASCADE,
        command_id TEXT NOT NULL, PRIMARY KEY(thread, command_id)
      );
      CREATE TABLE flow_agent_checkpoints (
        thread TEXT NOT NULL REFERENCES flow_agent_tasks(thread) ON DELETE CASCADE,
        namespace TEXT NOT NULL, id TEXT NOT NULL, parent TEXT, type TEXT NOT NULL,
        data BLOB NOT NULL, metadata_type TEXT NOT NULL, metadata BLOB NOT NULL,
        PRIMARY KEY(thread, namespace, id)
      );
      CREATE TABLE flow_agent_checkpoint_writes (
        thread TEXT NOT NULL, namespace TEXT NOT NULL, checkpoint TEXT NOT NULL,
        task TEXT NOT NULL, idx INTEGER NOT NULL, channel TEXT NOT NULL, type TEXT NOT NULL,
        data BLOB NOT NULL, PRIMARY KEY(thread, namespace, checkpoint, task, idx),
        FOREIGN KEY(thread, namespace, checkpoint)
          REFERENCES flow_agent_checkpoints(thread, namespace, id) ON DELETE CASCADE
      );
    `)
  },
  (database) => {
    database.exec(`
      CREATE TABLE flow_agent_collaboration (
        thread TEXT NOT NULL REFERENCES flow_agent_tasks(thread) ON DELETE CASCADE,
        event_id TEXT NOT NULL, revision INTEGER NOT NULL,
        signature TEXT NOT NULL, body_json TEXT NOT NULL,
        PRIMARY KEY(thread,event_id), UNIQUE(thread,revision)
      );
    `)
  },
  (database) => {
    database.exec(`
      CREATE TABLE flow_coordination_runs (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        node_id TEXT NOT NULL, task_id TEXT NOT NULL, body_json TEXT NOT NULL,
        PRIMARY KEY(project_id,task_id)
      );
      CREATE TABLE flow_coordination_events (
        project_id TEXT NOT NULL, task_id TEXT NOT NULL, event_id TEXT NOT NULL,
        revision INTEGER NOT NULL, signature TEXT NOT NULL, state TEXT NOT NULL,
        PRIMARY KEY(project_id,task_id,event_id), UNIQUE(project_id,task_id,revision),
        FOREIGN KEY(project_id,task_id) REFERENCES flow_coordination_runs(project_id,task_id) ON DELETE CASCADE
      );
      CREATE TABLE flow_coordination_scope (
        project_id TEXT NOT NULL, node_id TEXT NOT NULL, task_id TEXT NOT NULL,
        PRIMARY KEY(project_id,node_id),
        FOREIGN KEY(project_id,task_id) REFERENCES flow_coordination_runs(project_id,task_id) ON DELETE CASCADE
      );
    `)
  },
  (database) => {
    database.exec(`CREATE TABLE flow_builds (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      node_id TEXT NOT NULL, build_id TEXT NOT NULL, body_json TEXT NOT NULL,
      PRIMARY KEY(project_id,build_id)
    );
    CREATE TABLE flow_reviews (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      node_id TEXT NOT NULL, request_id TEXT NOT NULL, body_json TEXT NOT NULL,
      PRIMARY KEY(project_id,request_id)
    );`)
  },
  (database) => {
    database.exec(`CREATE TABLE process_locks (
      resource TEXT PRIMARY KEY, token TEXT NOT NULL, pid INTEGER NOT NULL
    );`)
  },
  // M18: persist Agent tool-call proof against capability-relevant model/connection revisions.
  (database) => {
    database.exec(`
      ALTER TABLE model_connections ADD COLUMN agent_tool_calling_revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE model_definitions ADD COLUMN agent_tool_calling_revision INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE agent_tool_calling_validations (
        connection_id TEXT NOT NULL,
        model_definition_id TEXT NOT NULL,
        status TEXT NOT NULL,
        message TEXT,
        checked_at TEXT NOT NULL,
        verified_at TEXT,
        connection_revision INTEGER NOT NULL,
        model_revision INTEGER NOT NULL,
        PRIMARY KEY(connection_id, model_definition_id)
      );
    `)
  },
  // M19: durable local-access receipts; no prompts, credentials or raw requests.
  (database) => {
    database.exec(`CREATE TABLE local_agent_operations (
      idempotency_key TEXT PRIMARY KEY, intent_hmac TEXT NOT NULL,
      status TEXT NOT NULL, receipt_json TEXT, created_at INTEGER NOT NULL
    );`)
  },
  // M20: P2 设备绑定密钥库——密文与封装的内容密钥绑定 kind/id/origin/source/scope；
  // key_imports 记录已导入的 .cskeys 包（重复导入识别）。不含任何明文材料。
  (database) => {
    database.exec(`CREATE TABLE secret_vault (
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      origin TEXT NOT NULL,
      credential_source TEXT NOT NULL,
      scope TEXT NOT NULL,
      content_cipher TEXT NOT NULL,
      content_nonce TEXT NOT NULL,
      wrapped_ck TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(kind, id)
    );
    CREATE TABLE key_imports (
      package_id TEXT PRIMARY KEY,
      imported_at INTEGER NOT NULL,
      connection_ids TEXT NOT NULL
    );`)
  },
  // M21: 外部节点执行任务账本（F3）。只存状态、范围与安全摘要；不存提示词/正文。
  (database) => {
    database.exec(`CREATE TABLE external_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      node_ids TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      run_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX idx_external_runs_project ON external_runs(project_id, status);`)
  },
  // M22: 导演台外部发布授权账本（F6 收尾）。manual-publish 不能由外部伪造：
  // 只存"待人工授权/已授权/已拒绝/执行中/终态"与正式产物引用，不存工程正文。
  (database) => {
    database.exec(`CREATE TABLE director_publish_requests (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      shot_id TEXT NOT NULL,
      expected_graph_version INTEGER NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      media_id TEXT,
      media_path TEXT,
      media_mime TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX idx_director_publish_project ON director_publish_requests(project_id, status);`)
  },
  // M23: 历史快照携带"已持久化图数据"（F7 历史恢复）。外部恢复只读这一列，
  // 不往 tldraw 快照 JSON 里塞附加键——两种格式互不污染；NULL 表示该快照
  // 没有可外部恢复的图（未保存编辑下拍的快照或历史旧行），GUI 恢复不受影响。
  (database) => {
    database.exec('ALTER TABLE history_snapshots ADD COLUMN graph_json TEXT;')
  },
  // M24: 命令账本的调用主体标记（F8 收官）。外部入口只能操作自己创建的命令：
  // 既有行默认 internal；只有 principal=external 且从未准入的命令才允许外部放弃。
  (database) => {
    database.exec(
      `ALTER TABLE flow_commands ADD COLUMN principal TEXT NOT NULL DEFAULT 'internal'
        CHECK (principal IN ('internal','external'));`
    )
  },
  // M25: 组合能力（P1）。定义/草稿/不可变发布版本分开存放；发布版本只增不改。
  (database) => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS composite_capabilities (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        tags TEXT NOT NULL DEFAULT '[]',
        latest_version TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS composite_versions (
        capability_id TEXT NOT NULL,
        version TEXT NOT NULL,
        manifest TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        published_at INTEGER NOT NULL,
        published_by TEXT NOT NULL DEFAULT 'local',
        PRIMARY KEY (capability_id, version)
      );
      CREATE INDEX IF NOT EXISTS idx_composite_versions_capability
        ON composite_versions(capability_id, published_at DESC);
      CREATE TABLE IF NOT EXISTS composite_drafts (
        capability_id TEXT PRIMARY KEY,
        manifest TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `)
  },
  // M26: 组合运行账本（P3 基础）。一次调用一行；步骤按固定内部 ID 记录，供重启核对。
  (database) => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS composite_runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        capability_id TEXT NOT NULL,
        capability_version TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        instance_node_id TEXT,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        error_code TEXT,
        error_message TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_composite_runs_project_status
        ON composite_runs(project_id, status);
      CREATE TABLE IF NOT EXISTS composite_run_steps (
        run_id TEXT NOT NULL,
        step_key TEXT NOT NULL,
        node_type TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        reason TEXT,
        PRIMARY KEY (run_id, step_key)
      );
      CREATE INDEX IF NOT EXISTS idx_composite_run_steps_run
        ON composite_run_steps(run_id);
    `)
  },
  // M27: 组合运行等待输入（P3）。一个运行同一 revision 只允许一个等待；补交值单独列存放。
  (database) => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS composite_run_waits (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        step_key TEXT,
        revision INTEGER NOT NULL,
        kind TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open',
        fields_json TEXT NOT NULL,
        value_json TEXT,
        submitted_by TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        satisfied_at INTEGER,
        UNIQUE (run_id, revision)
      );
      CREATE INDEX IF NOT EXISTS idx_composite_run_waits_open
        ON composite_run_waits(run_id, state);
    `)
  },
  // M28: 节点流 W1 运行关联（父子调用、失败阶段、公开输出摘要）。
  // 只存 ID/阶段/端口种类，不存正文、提示词或媒体路径。
  (database) => {
    database.exec(`
      ALTER TABLE composite_runs ADD COLUMN parent_run_id TEXT;
      ALTER TABLE composite_runs ADD COLUMN failure_phase TEXT;
      ALTER TABLE composite_runs ADD COLUMN output_summary TEXT;
    `)
  },
  // M29: 媒体路径索引。listMedia/cloneProject 按项目前缀查媒体，
  // 原 substr() 条件无法走索引，媒体行随所有项目累积后每次打开画布都全表扫描。
  (database) => {
    database.exec(`
      CREATE INDEX IF NOT EXISTS idx_media_path ON media(path);
    `)
  },
  // M30: headless 节点流执行的完整公开输出持久化。画布执行输出落在节点 meta，
  // headless 无画布节点，需按 runId 持久化输出值供 composite.execute.wait/run.get 读取。
  (database) => {
    database.exec(`
      ALTER TABLE composite_runs ADD COLUMN output_values TEXT;
    `)
  },
  // M31: W4 失败定位——持久化失败的内部节点/端口 ID，供 run.get/execute.wait 与桌面
  // 实例详情精确定位失败位置。只存 ID，不存正文、提示词或媒体路径。
  (database) => {
    database.exec(`
      ALTER TABLE composite_runs ADD COLUMN failure_node_id TEXT;
      ALTER TABLE composite_runs ADD COLUMN failure_port_id TEXT;
    `)
  },
  // M32: W4 受控重试与人工补交——持久化 headless 执行的公开输入值（重试按原输入复跑）；
  // retry_of 记录重试链根运行（受控上限按根计数）；manual_submission 标记人工补交完成
  // （不伪造自动成功，run.get/execute.wait 如实暴露）。输入值仅存公开端口值，不存媒体路径。
  (database) => {
    database.exec(`
      ALTER TABLE composite_runs ADD COLUMN input_values TEXT;
      ALTER TABLE composite_runs ADD COLUMN retry_of TEXT;
      ALTER TABLE composite_runs ADD COLUMN manual_submission INTEGER NOT NULL DEFAULT 0;
    `)
  },
  // M33: AF-06 流程定义版本——固定顺序主控的可复用定义快照（与运行分离）。
  // 不可变版本：同一 definition_id 下 version 递增；body_json 存阶段/方法/子节点配置快照，
  // content_hash 用于差异预览与复用核对。只存配置定义，不存运行正文/产物。
  (database) => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS flow_definitions (
        project_id TEXT NOT NULL,
        definition_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        body_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, definition_id, version)
      );
    `)
  },
  // M34: AF-07 人工等待续跑——持久化已完成内部节点的输出（按 nodeId），
  // 续跑时回放到隔离 editor，跳过重跑（保护已付费任务）。只存公开节点输出值。
  (database) => {
    database.exec(`
      ALTER TABLE composite_runs ADD COLUMN step_outputs TEXT;
    `)
  },
  // M35: P5 外部 FlowGraph 建图——flow_builds 复用为预览持久化，加 source 区分
  // builder（模型生成建图）与 graph（外部 FlowGraph 编译预览）。存量行默认 builder。
  (database) => {
    database.exec(`
      ALTER TABLE flow_builds ADD COLUMN source TEXT NOT NULL DEFAULT 'builder';
    `)
  },
  // M36: Agent Flow 大上下文清单独立持久化。运行主记录只保留有界元数据，
  // 超过嵌入阈值的 ContextManifest 按子任务存储，读取时无损合并。
  (database) => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS flow_coordination_contexts (
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        child_task_id TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        PRIMARY KEY (project_id, task_id, child_task_id),
        FOREIGN KEY (project_id, task_id)
          REFERENCES flow_coordination_runs(project_id, task_id) ON DELETE CASCADE
      );
    `)
  },
  // M37: LangGraph 在 resume 时可能先写 pending writes，再写对应 checkpoint 行。
  // 旧外键把该合法顺序判为失败；改为无外键表，读取仍只按已存在 checkpoint 关联。
  (database) => {
    database.exec(`
      CREATE TABLE flow_agent_checkpoint_writes_new (
        thread TEXT NOT NULL,
        namespace TEXT NOT NULL,
        checkpoint TEXT NOT NULL,
        task TEXT NOT NULL,
        idx INTEGER NOT NULL,
        channel TEXT NOT NULL,
        type TEXT NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY(thread, namespace, checkpoint, task, idx)
      );
      INSERT INTO flow_agent_checkpoint_writes_new
        (thread, namespace, checkpoint, task, idx, channel, type, data)
      SELECT thread, namespace, checkpoint, task, idx, channel, type, data
      FROM flow_agent_checkpoint_writes;
      DROP TABLE flow_agent_checkpoint_writes;
      ALTER TABLE flow_agent_checkpoint_writes_new RENAME TO flow_agent_checkpoint_writes;
    `)
  },
  // M38：保留旧命令的严格语义校验；仅新命令按结算指纹容忍无关标题改名。
  // 文件退回日志以独立提交标记判断方向；删除重试只保存项目 ID 与隔离令牌。
  // 同一节点流续跑更换执行代；只接受当前代的步骤、检查点和终态。
  (database) => {
    database.exec(`
      ALTER TABLE flow_commands ADD COLUMN settlement_revision TEXT;
      ALTER TABLE flow_commands ADD COLUMN ever_admitted INTEGER NOT NULL DEFAULT 0;
      UPDATE flow_commands SET ever_admitted = admitted;
      CREATE TABLE project_batch_commits (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        token TEXT NOT NULL
      );
      CREATE TABLE project_deletions (
        project_id TEXT PRIMARY KEY,
        token TEXT NOT NULL
      );
      ALTER TABLE composite_runs ADD COLUMN attempt_id TEXT;
      CREATE INDEX IF NOT EXISTS idx_composite_runs_retry_of ON composite_runs(retry_of);
    `)
  },
  // M39：公开端口与内部端口是两个独立的失败定位维度。
  (database) => {
    database.exec('ALTER TABLE composite_runs ADD COLUMN failure_public_port_id TEXT')
  },
  // M40: the authoritative candidate set at the current specialist human wait.
  (database) => {
    database.exec('ALTER TABLE flow_agent_tasks ADD COLUMN human_gate_json TEXT')
  },
  // M41: per-device Pi catalog and grants. Never copied into project files or transfers.
  (database) => {
    database.exec(`
      CREATE TABLE pi_skills (
        project_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL,
        content_hash TEXT NOT NULL, package_json TEXT NOT NULL,
        installed INTEGER NOT NULL, enabled INTEGER NOT NULL, trusted INTEGER NOT NULL,
        PRIMARY KEY (project_id, id, version)
      );
      CREATE TABLE pi_servers (
        project_id TEXT NOT NULL, server_id TEXT NOT NULL, name TEXT NOT NULL,
        transport TEXT NOT NULL, endpoint TEXT NOT NULL, local_hash TEXT,
        secret TEXT, enabled INTEGER NOT NULL, tools_json TEXT NOT NULL,
        PRIMARY KEY (project_id, server_id)
      );
      CREATE TABLE pi_grants (
        project_id TEXT NOT NULL, node_id TEXT NOT NULL, kind TEXT NOT NULL,
        revision TEXT NOT NULL, binding_json TEXT NOT NULL, trusted_json TEXT NOT NULL,
        PRIMARY KEY (project_id, node_id, kind)
      );
      CREATE TABLE pi_tool_calls (
        project_id TEXT NOT NULL, call_key TEXT NOT NULL, status TEXT NOT NULL,
        created_at INTEGER NOT NULL, PRIMARY KEY (project_id, call_key)
      );
    `)
  },
  ...integrationSql().map((sql) => (database: MigrationDatabase) => database.exec(sql)),
  // M47: old/ambiguous failures cannot acquire a recovery proof retroactively.
  (database) =>
    database.exec(`ALTER TABLE composite_run_steps ADD COLUMN confirmed_failure INTEGER NOT NULL
    DEFAULT 0 CHECK (confirmed_failure IN (0,1))`),
  // M48: durable canvas restore intents. Content remains in project.json and history_snapshots.
  (database) =>
    database.exec(
      `
      CREATE TABLE canvas_restore_receipts (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        restore_id TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,
        checkpoint_id TEXT NOT NULL,
        base_version INTEGER NOT NULL,
        before_digest TEXT NOT NULL,
        target_digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('prepared','applied','not-applied')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, restore_id)
      );
    `
    ),
  // M49: official definitions ship with the application. Keep only local, version-bound
  // edits or hiding decisions so a newer official definition is never overwritten by stale data.
  (database) =>
    database.exec(
      `
      CREATE TABLE official_flow_overrides (
        template_id TEXT NOT NULL,
        template_version INTEGER NOT NULL,
        name TEXT,
        payload TEXT,
        hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (template_id, template_version)
      );
    `
    ),
  // M50: operation time is independent of automated snapshot writes.
  (database) =>
    database.exec(`
    ALTER TABLE projects ADD COLUMN last_operated_at INTEGER;
    UPDATE projects SET last_operated_at = updated_at;
  `),
  // M51: 本地资源收藏星标（可空时间戳，默认 NULL=未收藏）。
  // 属于用户库内筛选状态，不改 updated_at、不生成修订、不写入 .canvaslib 资产包。
  (database) =>
    database.exec(
      `
      ALTER TABLE library_resources ADD COLUMN favorite_at INTEGER;
      CREATE INDEX IF NOT EXISTS idx_library_resources_favorite ON library_resources(archived_at, favorite_at);
    `
    ),
  // M52: keep deleted default library categories from being seeded again.
  (database) =>
    database.exec(`
    CREATE TABLE library_deleted_default_categories (category_id TEXT PRIMARY KEY NOT NULL);
  `),
  // M53: immutable media evidence, owned by the external task, never by a live node.
  (database) =>
    database.exec(`
    CREATE TABLE external_run_evidence (
      task_id TEXT PRIMARY KEY REFERENCES external_runs(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL, sealed_at INTEGER NOT NULL, version INTEGER NOT NULL
    );
    CREATE TABLE external_run_artifacts (
      task_id TEXT NOT NULL REFERENCES external_run_evidence(task_id) ON DELETE CASCADE,
      node_id TEXT NOT NULL, port_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      run_id TEXT NOT NULL, kind TEXT NOT NULL, media_id TEXT NOT NULL, digest TEXT,
      PRIMARY KEY(task_id,node_id,port_id,ordinal)
    );
  `),
  // M54: local stage drafts. Creation grants neither model access nor official write rights.
  (database) =>
    database.exec(`
    CREATE TABLE flow_stage_branches (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, branch_id TEXT NOT NULL,
      binding_json TEXT NOT NULL, binding_key TEXT NOT NULL, name TEXT NOT NULL,
      parent_branch_id TEXT, fork_seq INTEGER,
      mode TEXT NOT NULL CHECK(mode IN ('selection','continuous')),
      revision INTEGER NOT NULL CHECK(revision>0), draft TEXT NOT NULL, input_text TEXT NOT NULL,
      archived INTEGER NOT NULL CHECK(archived IN (0,1)), saved_at INTEGER NOT NULL,
      PRIMARY KEY(project_id,branch_id),
      FOREIGN KEY(project_id,parent_branch_id) REFERENCES flow_stage_branches(project_id,branch_id)
    );
    CREATE INDEX idx_flow_stage_scope ON flow_stage_branches(project_id,binding_key,archived,saved_at);
    CREATE TABLE flow_stage_turns (
      project_id TEXT NOT NULL, branch_id TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq>0),
      request_id TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('user','assistant','note')),
      body TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','complete','interrupted')),
      scope_digest TEXT, source_revision INTEGER NOT NULL, origin_branch_id TEXT NOT NULL,
      history_pairs TEXT NOT NULL, actor TEXT NOT NULL,
      PRIMARY KEY(project_id,branch_id,seq), UNIQUE(project_id,branch_id,request_id,role),
      FOREIGN KEY(project_id,branch_id) REFERENCES flow_stage_branches(project_id,branch_id) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX one_flow_stage_pending ON flow_stage_turns(project_id,branch_id)
      WHERE role='user' AND state='pending';
    CREATE TABLE flow_stage_send_grants (
      project_id TEXT NOT NULL, branch_id TEXT NOT NULL, principal_id TEXT NOT NULL,
      binding_digest TEXT NOT NULL, recipient_digest TEXT NOT NULL, scope_json TEXT NOT NULL,
      grant_revision TEXT NOT NULL, PRIMARY KEY(project_id,branch_id,principal_id),
      FOREIGN KEY(project_id,branch_id) REFERENCES flow_stage_branches(project_id,branch_id) ON DELETE CASCADE
    );
    CREATE TABLE flow_stage_operations (
      project_id TEXT NOT NULL, operation_id TEXT NOT NULL, branch_id TEXT NOT NULL,
      action TEXT NOT NULL, principal_id TEXT NOT NULL, intent_digest TEXT NOT NULL,
      expected_revision INTEGER NOT NULL, result_revision INTEGER NOT NULL, saved_at INTEGER NOT NULL,
      PRIMARY KEY(project_id,operation_id),
      FOREIGN KEY(project_id,branch_id) REFERENCES flow_stage_branches(project_id,branch_id) ON DELETE CASCADE
    );
  `),
  // M55: revision intents and recoverable adoption receipts. No model/provider dispatch.
  (database) =>
    database.exec(`
    CREATE TABLE flow_stage_revisions (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      revision_id TEXT NOT NULL, run_id TEXT NOT NULL, stage_key TEXT NOT NULL,
      branch_id TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN (
        'previewed','decision_saved','published','projected','cancelled','withdrawn'
      )), body_json TEXT NOT NULL, PRIMARY KEY(project_id,revision_id)
    );
    CREATE INDEX idx_flow_stage_revision_branch ON flow_stage_revisions(project_id,branch_id,phase);
    CREATE UNIQUE INDEX one_flow_stage_unsettled_adoption ON flow_stage_revisions(project_id,run_id)
      WHERE phase IN ('decision_saved','published');
  `),
  // M56: immutable independent selective-refresh consent provenance (not a send grant).
  (database) => database.exec(SELECTIVE_REFRESH_AUTHORITY_DDL),
  // M57: external run execution plans, step breakpoints and original-task recovery.
  // Only IDs, safe state enums and hashes; never prompts, request bodies, secrets or URLs.
  (database) => database.exec(`
    CREATE TABLE external_run_plans (
      task_id TEXT PRIMARY KEY REFERENCES external_runs(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL, graph_version INTEGER NOT NULL, mode TEXT NOT NULL,
      scope_hash TEXT, created_at INTEGER NOT NULL
    );
    CREATE TABLE external_run_steps (
      task_id TEXT NOT NULL REFERENCES external_run_plans(task_id) ON DELETE CASCADE,
      step_id TEXT NOT NULL, ordinal INTEGER NOT NULL, node_id TEXT NOT NULL, node_type TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','dispatching','submitted','succeeded','failed','unknown','skipped','aborted-before-dispatch')),
      error_code TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY(task_id, step_id)
    );
    CREATE INDEX idx_external_run_steps_order ON external_run_steps(task_id, ordinal);
    CREATE TABLE external_run_calls (
      task_id TEXT NOT NULL, call_id TEXT NOT NULL, step_id TEXT NOT NULL,
      kind TEXT NOT NULL, provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
      connection_digest TEXT NOT NULL, gateway_task_id TEXT NOT NULL,
      provider_task_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('dispatching','submitted','succeeded','failed','unknown','aborted-before-dispatch')),
      error_code TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(task_id, call_id),
      FOREIGN KEY(task_id, step_id) REFERENCES external_run_steps(task_id, step_id) ON DELETE CASCADE
    );
    CREATE INDEX idx_external_run_calls_step ON external_run_calls(task_id, step_id);
    CREATE TABLE external_run_recovery_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL REFERENCES external_runs(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL, action TEXT NOT NULL CHECK(action IN ('recover')),
      outcome TEXT NOT NULL, detail_code TEXT, counts_json TEXT, created_at INTEGER NOT NULL
    );
    CREATE INDEX idx_external_run_recovery_task ON external_run_recovery_history(task_id, created_at);
  `),
  // M58: safe resume of failed/cancelled external runs under the same task id.
  // Attempt counters make new gateway calls separable from older breakpoint rows;
  // recovery_revision rejects stale clients and serializes resume/finish writers.
  (database) => database.exec(`
    ALTER TABLE external_run_plans ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE external_run_plans ADD COLUMN recovery_revision INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE external_run_plans ADD COLUMN inputs_declared INTEGER NOT NULL DEFAULT 0
      CHECK(inputs_declared IN (0, 1));
    ALTER TABLE external_run_plans ADD COLUMN last_resume_at INTEGER;
    ALTER TABLE external_run_calls ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
    CREATE TABLE external_run_resume_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL REFERENCES external_runs(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN (
        'started','failed_before_dispatch','outcome_unknown','completed','failed','cancelled','handed_off'
      )),
      detail_code TEXT,
      counts_json TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX idx_external_run_resume_task ON external_run_resume_history(task_id, attempt, created_at);
  `)
]

// The same immutable statements create new databases and identify pre-release
// layouts. Compare the full declarations, not just object names: a non-unique
// effect index or an empty replacement trigger must never be treated as valid.
function integrationSql(): readonly string[] {
  return [
    // M42: new composite runs store each immutable checkpoint once. Existing runs
    // keep the exact M34 blob and can still finish/resume in that layout.
    `
      ALTER TABLE composite_runs ADD COLUMN checkpoint_layout INTEGER NOT NULL DEFAULT 1
        CHECK (checkpoint_layout IN (1, 2));
      CREATE TABLE composite_run_step_outputs (
        write_order INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES composite_runs(id) ON DELETE CASCADE,
        step_key TEXT NOT NULL,
        checkpoint_json TEXT NOT NULL,
        UNIQUE (run_id, step_key)
      );
      CREATE INDEX idx_composite_run_step_outputs_restore
        ON composite_run_step_outputs(run_id, write_order);
    `,
    // M43: the user's exact, device-local approval of fixed Pi text for a Flow specialist.
    `
      CREATE TABLE flow_pi_skill_grants (
        project_id TEXT NOT NULL, coordinator_node_id TEXT NOT NULL, node_id TEXT NOT NULL,
        method_hash TEXT NOT NULL, recipient_hash TEXT NOT NULL, revision TEXT NOT NULL, pins_json TEXT NOT NULL,
        PRIMARY KEY (project_id, coordinator_node_id, node_id)
      );
    `,
    // M44: stable local occurrence and unresolved account/effect fence across projects.
    // No cascade: deleting a project cannot silently release a possible external effect.
    // Stores only hashes/correlation IDs and immutable refs, never the wire body.
    `
      CREATE TABLE flow_mcp_intents (
        project_id TEXT NOT NULL, business_action_id TEXT NOT NULL,
        occurrence_key TEXT NOT NULL, effect_key TEXT NOT NULL, request_digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('reserved','cancelled-unstarted','possibly-sent','unknown','confirmed')),
        dispatch_token TEXT, approval_digest TEXT, evidence_json TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        CHECK ((dispatch_token IS NOT NULL) = (state IN ('possibly-sent','unknown','confirmed'))),
        CHECK ((approval_digest IS NOT NULL) = (dispatch_token IS NOT NULL)),
        CHECK ((state = 'confirmed') = (evidence_json IS NOT NULL)),
        PRIMARY KEY (project_id,business_action_id),
        UNIQUE (project_id,occurrence_key)
      );
      CREATE UNIQUE INDEX flow_mcp_unresolved_effect ON flow_mcp_intents(effect_key)
        WHERE state IN ('reserved','possibly-sent','unknown');
    `,
    // M45: metadata-only native recipient stamp. Stop/enable, changing tool
    // schema/endpoint/credentials, and delete/re-add invalidate open approvals.
    `
      CREATE INDEX idx_flow_mcp_effect_state ON flow_mcp_intents(effect_key,state);
      ALTER TABLE pi_servers ADD COLUMN flow_mcp_revision TEXT NOT NULL DEFAULT '';
      UPDATE pi_servers SET flow_mcp_revision=lower(hex(randomblob(16)));
      CREATE TRIGGER flow_mcp_server_created AFTER INSERT ON pi_servers
      BEGIN
        UPDATE pi_servers SET flow_mcp_revision=lower(hex(randomblob(16)))
         WHERE project_id=NEW.project_id AND server_id=NEW.server_id;
      END;
      CREATE TRIGGER flow_mcp_server_changed AFTER UPDATE OF transport,endpoint,local_hash,secret,enabled,tools_json ON pi_servers
      WHEN OLD.transport IS NOT NEW.transport OR OLD.endpoint IS NOT NEW.endpoint OR
           OLD.local_hash IS NOT NEW.local_hash OR OLD.secret IS NOT NEW.secret OR
           OLD.enabled IS NOT NEW.enabled OR OLD.tools_json IS NOT NEW.tools_json
      BEGIN
        UPDATE pi_servers SET flow_mcp_revision=lower(hex(randomblob(16)))
         WHERE project_id=NEW.project_id AND server_id=NEW.server_id;
      END;
    `,
    // M46: internal LangGraph command linkage, never a public execution grant.
    // Original business/effect suppression remains in the independent MCP ledger.
    `
      CREATE TABLE flow_mcp_command_bindings (
        project_id TEXT NOT NULL, command_id TEXT NOT NULL, task_id TEXT NOT NULL,
        run_id TEXT NOT NULL, target_node_id TEXT NOT NULL, input_plan_hash TEXT NOT NULL,
        inputs_json TEXT NOT NULL, signature TEXT NOT NULL,
        business_action_id TEXT, created_at INTEGER NOT NULL,
        PRIMARY KEY(project_id, command_id),
        FOREIGN KEY(project_id,business_action_id)
          REFERENCES flow_mcp_intents(project_id,business_action_id)
      );
      CREATE INDEX idx_flow_mcp_command_task ON flow_mcp_command_bindings(project_id, task_id, created_at);
    `
  ]
}

function normalizedSql(sql: string): string {
  return sql.trim().replace(/\s+/g, ' ')
}

/**
 * Two unreleased branches independently assigned M42. The canonical chain is
 * M42 checkpoints, M43 grants, M44 intents, M45 recipient stamp, M46 bindings.
 * An old Flow vN has exactly the first N-41 Flow layers and no checkpoints.
 * Insert that missing layer in the same transaction as vN→vN+1. Never reset
 * user_version, replay a grant/receipt migration, or guess at a partial schema.
 */
function alignPreviewSchema(database: MigrationDatabase, installed: number): boolean {
  const reject = (): never => {
    throw new Error('SQLite preview schema is inconsistent')
  }
  if (!database.prepare) return reject()
  const fields = (table: string): string[] => {
    // All names come from the fixed declarations below, not from stored data.
    const rows = database.pragma(`main.table_info(${table})`) as Array<{ name: string }>
    return rows.map(({ name }) => name)
  }
  const runs = fields('composite_runs')
  const servers = fields('pi_servers')
  if (!runs.includes('step_outputs') || !servers.includes('tools_json')) return reject()
  const preview = !runs.includes('checkpoint_layout')
  const layers = installed - (preview ? 41 : 42)
  const rows = database
    .prepare(
      `SELECT name, sql FROM main.sqlite_schema
    WHERE name IN (
      'composite_runs', 'pi_servers', 'composite_run_step_outputs', 'idx_composite_run_step_outputs_restore',
      'flow_pi_skill_grants', 'flow_mcp_intents', 'flow_mcp_unresolved_effect', 'idx_flow_mcp_effect_state',
      'flow_mcp_server_created', 'flow_mcp_server_changed', 'flow_mcp_command_bindings', 'idx_flow_mcp_command_task'
    )`
    )
    .all() as Array<{ name: string; sql: string }>
  const objects = new Map(rows.map((row) => [row.name, row]))
  const ddl = integrationSql().map((sql) => ';' + normalizedSql(sql).replace(/; /g, ';'))
  const unbound =
    preview && layers >= 1 && !fields('flow_pi_skill_grants').includes('recipient_hash')
  const originalGrant = ddl[1].slice(1, -1).replace('recipient_hash TEXT NOT NULL, ', '')
  const upgradedGrant = originalGrant.replace(
    'pins_json TEXT NOT NULL,',
    "pins_json TEXT NOT NULL, recipient_hash TEXT NOT NULL DEFAULT '',"
  )
  function match(name: string, layer: number, required: boolean): void {
    const row = objects.get(name)
    if (!required) {
      if (row) reject()
      return
    }
    if (!row || !row.sql) return reject()
    const sql = normalizedSql(row.sql).replace(/; /g, ';')
    if (
      name === 'flow_pi_skill_grants' &&
      ((unbound && sql === originalGrant) || (!preview && sql === upgradedGrant))
    )
      return
    if (!ddl[layer].includes(';' + sql + ';')) reject()
  }
  const runSql = normalizedSql(objects.get('composite_runs')?.sql ?? '')
  const serverSql = normalizedSql(objects.get('pi_servers')?.sql ?? '')
  if (
    !preview &&
    !runSql.includes(
      'checkpoint_layout INTEGER NOT NULL DEFAULT 1 CHECK (checkpoint_layout IN (1, 2))'
    )
  )
    return reject()
  match('composite_run_step_outputs', 0, !preview)
  match('idx_composite_run_step_outputs_restore', 0, !preview)
  match('flow_pi_skill_grants', 1, layers >= 1)
  match('flow_mcp_intents', 2, layers >= 2)
  match('flow_mcp_unresolved_effect', 2, layers >= 2)
  if (servers.includes('flow_mcp_revision') !== layers >= 3) return reject()
  if (layers >= 3 && !serverSql.includes("flow_mcp_revision TEXT NOT NULL DEFAULT ''"))
    return reject()
  match('idx_flow_mcp_effect_state', 3, layers >= 3)
  match('flow_mcp_server_created', 3, layers >= 3)
  match('flow_mcp_server_changed', 3, layers >= 3)
  match('flow_mcp_command_bindings', 4, layers >= 4)
  match('idx_flow_mcp_command_task', 4, layers >= 4)
  // The very first M42 Flow preview had no recipient binding. Keep its
  // metadata, but never guess a recipient. An empty fingerprint is rejected
  // by requireFlowPiRecipient until the user gives new, native approval.
  if (unbound) {
    database.exec(
      "ALTER TABLE flow_pi_skill_grants ADD COLUMN recipient_hash TEXT NOT NULL DEFAULT ''"
    )
  }
  return preview
}

/**
 * Applies each missing version exactly once and never downgrades a newer database.
 *
 * 每个迁移与其 user_version 推进同处一个事务（SQLite 的 user_version 写入是事务性的）：
 * 中途失败整体回滚，绝不留下「建表成功但版本号未推进」的半迁移状态导致下次启动重跑崩库。
 * BEGIN IMMEDIATE 后重读版本，避免两个启动进程同时执行同一迁移。
 */
export function migrateDatabase(database: MigrationDatabase): number {
  const currentVersion = Number(database.pragma('user_version', { simple: true }) ?? 0)
  if (!Number.isInteger(currentVersion) || currentVersion < 0) {
    throw new Error(`SQLite user_version 无效：${String(currentVersion)}`)
  }
  if (currentVersion > DB_SCHEMA_VERSION) {
    throw new Error(`数据库版本 v${currentVersion} 高于当前应用支持的 v${DB_SCHEMA_VERSION}`)
  }
  // M53 was published on main as external run evidence. The Agent Flow QA-only
  // preview assigned the same number to stage drafts. Check the real installed
  // version under the migration lock; never guess or mutate the preview layout.
  function assertPublishedStageSchema(installed: number): void {
    if (!database.prepare || installed < 53) return
    const names = new Set(
      (
        database
          .prepare(
            "SELECT name FROM main.sqlite_schema WHERE type='table' AND name IN ('external_run_evidence','external_run_artifacts','flow_stage_branches','flow_stage_revisions','flow_selective_refresh_authorities')"
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name)
    )
    if (
      !names.has('external_run_evidence') ||
      !names.has('external_run_artifacts') ||
      names.has('flow_stage_branches') !== installed >= 54 ||
      names.has('flow_stage_revisions') !== installed >= 55 ||
      names.has('flow_selective_refresh_authorities') !== installed >= 56
    ) {
      throw new Error('SQLite stage preview schema conflicts with the published M53 lineage')
    }
  }
  if (database.prepare && currentVersion === DB_SCHEMA_VERSION) {
    database.exec('BEGIN IMMEDIATE')
    try {
      assertPublishedStageSchema(Number(database.pragma('user_version', { simple: true })))
      database.exec('COMMIT')
    } catch (error) {
      try {
        database.exec('ROLLBACK')
      } catch {
        /* no transaction remains */
      }
      throw error
    }
  }
  let lastCanonical = -1
  for (let version = currentVersion + 1; version <= DB_SCHEMA_VERSION; version += 1) {
    database.exec('BEGIN IMMEDIATE')
    try {
      const installed = Number(database.pragma('user_version', { simple: true }) ?? 0)
      if (!Number.isInteger(installed) || installed < 0 || installed > DB_SCHEMA_VERSION)
        throw new Error('SQLite migration version changed unexpectedly')
      assertPublishedStageSchema(installed)
      if (installed >= version) {
        database.exec('COMMIT')
        continue
      }
      if (database.prepare && installed !== version - 1)
        throw new Error('SQLite migration version changed unexpectedly')
      // A different process may have finished a preview migration while we
      // waited for the lock. Inspect the version we actually hold, never just
      // the value read on open. Only a locally completed step is known canonical.
      const preview =
        installed >= 42 &&
        installed <= 45 &&
        installed !== lastCanonical &&
        alignPreviewSchema(database, installed)
      const migration = migrations[(preview ? 42 : version) - 1]
      if (!migration) throw new Error('SQLite migration step is missing')
      migration(database)
      database.pragma(`user_version = ${version}`)
      database.exec('COMMIT')
      lastCanonical = version
    } catch (error) {
      // 磁盘 IO 类故障可能已令 SQLite 自动回滚，此时再 ROLLBACK 会报错并掩盖原始异常。
      try {
        database.exec('ROLLBACK')
      } catch {
        // 事务已不存在：忽略，让原始错误向外抛出。
      }
      throw error
    }
  }
  return currentVersion
}
