# 资源库收藏星标、我的收藏与仅看收藏交付台账（2026-12-26）

## 1. 需求与边界

1. 鼠标悬浮资源封面时右上角显示星标；点击切换收藏/取消收藏并持久化；已收藏的星标一直常显（金色实心），未收藏星标默认仅在悬停/键盘聚焦时出现。
2. 工具栏「批量管理」按钮左侧新增「仅看收藏」复选项（用户口径“单选项：⬛️仅看收藏，点击后可以勾选”），勾选后只展示已收藏资源。
3. 新增写死页签「我的收藏」，位于「全部」之后、「未分类」左侧，初始即有、不可删除。

## 2. 三端同源与实现

| 端 | 入口 | 共享实现 |
| --- | --- | --- |
| GUI | 封面右上角星标、`我的收藏` 虚拟页签、`仅看收藏` 复选项 → IPC `library:set-favorite` / `library:searchResources` | `library.repo.setResourceFavorite` / `library.repo.searchResources` |
| CLI | `canvas-studio library.resource.favorite` / `library.resource.list`（`--input` JSON） | `LocalAccessService.dispatch` → `runLibraryOperation` → `library.repo.setResourceFavorite` |
| MCP | `library_resource_favorite` 工具 / `library_resource_list`（`favoriteOnly` 或 `categoryId="favorites"`） | 同上，共用公共契约与 `resourceSummaryDto` |

- 持久化模型：`library_resources.favorite_at INTEGER NULL`（DB schema v51）。点星属于本机筛选/收藏状态，**不生成新修订、不改 `updated_at`、不进 `.canvaslib` 导出包**，避免卡片列表按更新时间重排或版本膨胀。
- 「我的收藏」是写死虚拟页签 `LIBRARY_FAVORITES_CATEGORY_ID = 'favorites'`：不写入 `library_categories` / `library_category_versions` 表，因此「编辑分类」下拉与分类管理弹窗不会出现它，无法被删除，也不会占用自定义分类位置。
- 批量管理模式下卡片原有勾选框位于右上角，星标自动避让到左上角（`.is-batch-mode .library-favorite-star`）；非批量模式点击星标不冒泡、不触发勾选或详情打开。
- 契约兼容：向后兼容增量扩展。`library.resource.list` 输入只新增可选 `favoriteOnly`（原 `categoryId` Schema 未改）；资源摘要输出新增必填布尔 `isFavorite`（`resourceSummaryDto` 同步声明）；新增操作 `library.resource.favorite`（`effect: write`、`idempotent: true`、`destructive: false`、`cost: none`，需 `idempotencyKey`）。无破坏性输入变更。


> **并行迁移版本避让说明（2026-12-26 16:05 修订）**：主仓库工作区有另一路未提交的「项目切换/最后操作时间」改动占用了 M50（`ALTER TABLE projects ADD COLUMN last_operated_at ...`，`DB_SCHEMA_VERSION = 50`）。为避免两个不同 M50 在 v49 库上互吞（先跑者把 `user_version` 推到 50 导致后跑者被永久跳过），本分支在合并前将版本链调整为 **M50 = `projects.last_operated_at`（原样收录同一 SQL 与注释）→ M51 = `library_resources.favorite_at`（`DB_SCHEMA_VERSION = 51`）**。新库与 v49 正式库都会一次事务链拿到两个列；另一路后续合并 `main` 时 M50 块内容完全一致，只需保留 `DB_SCHEMA_VERSION = 51` 与 M51。

## 3. 验证与证据层级

### 3.1 离线工程门禁与自动化测试（worktree `D:\software\free-creation-fav-wt`，分支 `feat/library-favorite`）

- `npm run typecheck`（node / web / license-protocol / issuer / commercial-issuer 五段）全部通过，退出码 0。
- `npm run guard:agent-parity` 三关全绿：契约与受保护源码（211 操作、34 活跃节点）、业务动作分母（232 IPC + 50 画布动作，`ipc.library.setFavorite` 已登记 `external: ["library.resource.favorite"]`）、日志门禁。`npm run verify:agent-access` 与 `npm run verify:logging` 单独运行同样退出码 0。
- 契约快照与影响说明经正式命令刷新：`check-agent-access.cjs --write --reason "..." --accept-contract-change` 与 `audit-business-actions.cjs --write`（`action-coverage.json` diff 仅新增 `ipc.library.setFavorite` 一个键，10 行）。
- 定向 vitest（Electron-as-Node 保证 better-sqlite3 ABI 一致）9 个测试文件累计 97/97 通过：
  `test/library-favorite.test.ts`（3）、`test/observability/library-favorite-diagnostics.test.ts`（6）、`test/local-agent-library-access.test.ts`（13）、`test/db-migrations.test.ts`（8）、`test/icon-system.test.ts`（4）、`test/observability/schema.test.ts`（11）、`test/observability/library-category-diagnostics.test.ts`（7）、`test/observability/library-transfer-diagnostics.test.ts`（14）、`test/integrated-migration-lineages.test.ts`（31）。
- `npm run build`（含 typecheck、production entry check `BUILD_ENTRY_CHECK { target: 'production', required: 6, qaEntries: 0 }`）通过。

### 3.2 真实环境端到端验收（非离线替身）

隔离实例使用真实 `electron.exe`（Playwright `_electron` 驱动）、复制真实设备授权目录 `security`、复制正式库 `app.db` 的在线 SQLite 一致性快照（初始 `user_version=49`、`integrity_check=ok`）作为 `CANVAS_DATA_DIR`，Chromium profile 独立；验收结束后已清理全部临时目录。收据与截图存于 worktree `qa/library-favorite-acceptance/2026-12-26T07-57-58-036Z/`（11/11 步骤通过，`ACCEPTANCE_OK=true`）：

1. **真实迁移 v49→v51**：在真实主库快照上自动升到 `user_version=51`，新增 `favorite_at` 列，`integrity_check=ok`，防内置分类触发器 `trg_library_no_builtin_seed` 仍在，原有 1 条归档资源完整保留。
2. **真实 CLI 播种**：通过真实 `local-agent.js` 执行 `library.resource.create` 从本机绝对路径导入 5 张真实封面图资源，GUI 渲染 5 张卡片。
3. **页签顺序与不可删性**：页签精确为 `['全部','我的收藏','未分类']`；「编辑分类」下拉选项不含「我的收藏」；分类表无 `favorites` 记录（专项测试还验证了 `library.category.delete` 对 `favorites` 返回失败且不删资源）。
4. **星标交互**：未收藏时鼠标移开 `opacity=0 / pointer-events=none`；悬停 `opacity=1` 且位于封面右上（`top=8px, right=8px`）；点击后 `aria-pressed=true`、`fill=currentColor` 实心、金色 `rgb(245,158,11)`，鼠标移开仍常显；点击不打开详情抽屉。
5. **「我的收藏」筛选**：只显示已收藏项；在页签内取消收藏立即移除，且资源仍保留在「全部」。
6. **「仅看收藏」**：位于「批量管理」左侧（`gap=8px, topDiff=0` 同一行），勾选后只显示收藏项，取消勾选恢复全部。
7. **批量管理避让**：星标自动移到左上（`left=8px`）不遮勾选框；点击星标切换收藏但不改变卡片 `aria-pressed` 与勾选标记、不打开详情。
8. **多档视口**：1440×900、1366×768、1024×650 下 `pageScrollWidth <= pageClientWidth` 无横向溢出，「仅看收藏」完整可见（均已截图人工复核）。
9. **真实进程重启保留**：完全关闭 Electron 后换全新 Chromium profile 重新启动，收藏星标无需悬停即常显，「我的收藏」数量不变。
10. **真实 CLI ↔ GUI 同源**：`capability.list` 含 `library.resource.favorite`；CLI 取消/收藏（含同键幂等重放）成功后，GUI「我的收藏」页签读取结果与 CLI `list(favoriteOnly=true)`、`list(categoryId="favorites")` 三者 ID 集合完全一致；非布尔入参被 CLI 拒绝为 `INVALID_INPUT`。
11. **真实 MCP stdio ↔ GUI 同源**：`--profile full` stdio MCP Server 列出 211 个工具（与 capability 一致），含 `library_resource_favorite` 与 `library_resource_list`；MCP `callTool` 收藏某资源后数据库收藏数与 GUI「我的收藏」卡片数同步一致；`library_resource_list(categoryId="favorites")` 正常返回。

日志覆盖说明：GUI 走 `library:set-favorite`，记 `library.favorite.started` + 唯一终态 `library.favorite.completed/failed`（前置参数拒绝记单条 `library.favorite.failed` phase=validate），仅记 `favorite` 布尔、固定 `phase` 与 `code`，测试验证落盘 JSONL 不含资源 ID/标题/原始异常消息，logger 抛错不改变业务结果。CLI/MCP 复用 `agent.access.*` 事件不重复记终态。

## 4. 已知未覆盖边界

- 收藏是本机库私有状态，不随 `.canvaslib` 跨机同步（与“本库个人偏好”语义一致；若后续需要资产包携带收藏，另起显式字段与迁移）。
- 未做安装包安装后实测（本包在开发版 Electron 与 worktree 隔离实例验收，安装/发布层级分开报告）。

### 3.3 合回主仓库与正式环境交付验收（2026-12-26 16:10–16:35 实际执行）

- **主仓库合入**：分支提交 `9ee4c1b8` + M51 避让修订 `3475289e`（`DB_SCHEMA_VERSION = 51`：M50=`projects.last_operated_at` 并行迁移原样 SQL，M51=`library_resources.favorite_at`）已线性合入 `main`（HEAD `3475289e`）。另一路正在主仓库工作区进行的「项目切换后台运行 / Project Switcher」未提交代码通过逐文件 3-way 合并完整保留（`service.ts` 同时含双方改动，零冲突标记），未替其提交任何未完成的源文件。
- **正式 `out/` 构建**：取自干净 worktree（不混入其他任务尚未验收的工作区半成品）的生产构建产物同步至 `D:\software\free-creation\out`（`BUILD_ENTRY_CHECK` production 6 项通过）。
- **正式库真实迁移**：升级前先用 Python sqlite3 在线 backup 备份正式库 v49 到 `C:\Users\Administrator\Desktop\CanvasStudio_v51升级前DB备份\app_v49_backup.db`（1,433,600 字节，`user_version=49`、`integrity_check=ok`）。启动正式窗口（`electron.exe D:\software\free-creation --local-agent-access`）后正式库自动迁移至 **v51**：`user_version=51`、`integrity_check=ok`、`favorite_at` 与 `last_operated_at` 两列均在、24 个既有项目的 `last_operated_at` 全部非空回填、防内置分类触发器 `trg_library_no_builtin_seed` 保留、原有 1 条归档资源 `pHMFDtkQRMCe` 完整保留、`library_collections` 表仍为 0 行（我的收藏未落分类表）。
- **正式窗口真实 GUI 验收（原生 UIA + 真实鼠标点击 + PrintWindow 实拍截图）**：在正式窗口（标题 `无限画布创作平台`）上真实点击 `资源库` 进入页面：页签 UIA 顺序精确为 `全部/我的收藏/未分类`（X=124/228/380，Y 同为 121）；`仅看收藏` 复选框位于 `批量管理` 左侧（中心线 Y 偏差 0 物理像素），初始 `ToggleState=0`，真实鼠标点击后 `ToggleState=1`（截图可见勾选勾），再次点击恢复 `ToggleState=0`；点击 `我的收藏` 显示空态标题 `还没有收藏的资源` 与提示 `将鼠标移到资源封面上，点击右上角星标即可收藏。`；最后切回 `全部` 未勾选态留给用户。截图与回执位于桌面 `收藏功能验收截图\`（`formal-01-all-tab.png`、`formal-02-favorite-only-checked.png`、`formal-03-my-favorites-tab.png`、`formal-gui-uia-receipt.json`）。
- **正式环境真实 CLI / MCP 验收**：在正式窗口运行期间（`--local-agent-access` 服务开启），真实 CLI `capability list` 含 `library.resource.favorite`；对既有归档资源做「CLI 收藏 → 验证正式库 `favorite_at` 落盘非 NULL → CLI `favoriteOnly:true` 与 `categoryId:'favorites'` 均查出该 ID → CLI 取消收藏恢复」闭环，最终正式库 `favorite_at` 非空行数为 0，零测试残留；真实 MCP stdio（`--profile full`）连接列出 211 个工具（含 `library_resource_favorite`、`library_resource_list`），`callTool` 调 `library_resource_list(categoryId='favorites')` 成功无错误（回执 `formal-cli-mcp-receipt.json`）。
- 星标悬停显隐、金色实心常显、点击不打开详情、批量模式避让左上、5 张真实封面收藏跨进程重启保留的完整行为证据见 §3.2 隔离实例 11/11 验收截图（使用同一 commit 构建产物）。
