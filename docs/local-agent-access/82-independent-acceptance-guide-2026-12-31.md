# 独立 Agent 检查与验收手册：A / C1 / B / C2

> 日期：2026-12-31
> 读者：另一位独立负责检查与验收的 Agent。
> 验收原则：先做代码与契约审查，再跑离线门禁，最后必须做真实环境验收。**离线单测通过不能冒充真实桌面、真实 CLI/MCP 进程或真实供应商验收**；发现问题要区分本批缺陷、并发批次改动和历史基线问题。

## 0. 验收对象与范围

本次要验收的是 `<仓库根目录>`（Canvas Studio / Free Creation）中 2026-12-31 完成的四项优化：

| 编号 | 名称 | 核心入口 | 主要交付说明 |
| --- | --- | --- | --- |
| A | 项目创作档案 + 视觉参考锚点 | GUI 项目文档按钮；`project.creative.*` / `project.creativeAnchor.*` | `docs/local-agent-access/78-creative-profile-run-recovery-2026-12-31.md` |
| C1 | 外部 Run 恢复预检与原任务取回 | `run.recoveryPrecheck` / `run.recover` | 同上 |
| B | 声明式 `custom-http` 图片模型接入 | GUI 模型设置；`model.customHttp.*`；`model.connection.save` / `model.validate` | `docs/local-agent-access/80-custom-http-model-2026-12-31.md` |
| C2 | 未完成步骤安全续跑 | `run.resume`；GUI 原任务续跑宿主链路 | `docs/local-agent-access/81-run-resume-2026-12-31.md` |

### 不在本批范围内

- P2 大画布性能调优：用户已明确实际收益有限，本次不改。
- 复杂节点语义动作：用户已明确暂不开发。
- P0「让外部 Agent 看见生成结果」：在此之前已优化，本次只把它作为回归背景，不把它的历史实现算作本批新增。
- 工作区同时存在**千问语音**批次改动（如 `docs/local-agent-access/79-qianwen-voice-parity-2026-12-31.md`、`src/main/gateway/qianwen-voice.ts`、`test/qianwen-*.test.ts` 等）及其他并发改动；它们不属于本手册验收对象。若影响本批场景，记录为集成回归问题，不要直接归责于 A/B/C1/C2。

> 注意：工作区当前有未提交改动，文档与源码以当前工作区为准。A 的早期台账 `78` 中操作名写法较旧，**以 `src/shared/agent-access/registry.ts` 和 `docs/local-agent-access/generated/contracts.json` 为准**：实际是 `project.creative.get`、`project.creative.update`、`project.creativeAnchor.upsert`、`project.creativeAnchor.confirm`、`project.creativeAnchor.disable`。

## 1. 开发内容总览

### A｜项目创作档案 + 视觉参考锚点

- **产品作用**：给每个创作项目一份可随项目保存的“项目说明书”，并绑定视觉参考锚点，让连续创作和 Agent 接入共享同一份项目上下文。
- **数据**：`project.json` 增加 `creativeProfile`（`schemaVersion: 1`）；保存走现有项目写锁和原子替换；只推进独立 `creativeRevision`，不改变 `graphVersion`。锚点确认时计算项目媒体 SHA-256，并校验媒体完整性；导出、导入、项目克隆会重映射媒体 ID。替换或删除锚点媒体后，读取应报告 `ANCHOR_MEDIA_CHANGED`。
- **入口**：
  - GUI：画布右上角文档按钮打开 `ProjectCreativePanel`，编辑说明书，添加/确认/停用视觉参考锚点。
  - 外部：`project.creative.get`（只读）、`project.creative.update`、`project.creativeAnchor.upsert`、`project.creativeAnchor.confirm`（需打开项目并走桌面人工确认）、`project.creativeAnchor.disable`。
  - Agent Flow：流程阶段或图节点可声明可选 `inputs.projectContext`，启动时冻结项目说明书及“已确认且完整性通过”的锚点；后续上下文清单复用冻结快照，不随项目档案后续修改而变。
- **主要源码**：`src/shared/project-creative.ts`、`src/shared/agent-access/ops/project-creative.ts`、`src/main/store/project-creative-service.ts`、`src/main/agent-access/project-creative-ops.ts`、`src/renderer/src/components/ProjectCreativePanel.tsx` 及对应 CSS。
- **已有离线证据**：`test/project-creative-profile.test.ts` 4 项、`test/agent-flow-project-context.test.ts` 4 项。**未做**真实 Electron 弹窗人工点击、安装包与跨进程并发 UI 验收。

### C1｜外部 Run 恢复预检与原任务取回

- **产品作用**：外部 Agent 执行多步画布中断后，不再只能整条重跑；先读执行台账，能凭原供应商任务号取回的就取回，不能确认的明确要求人工核对。
- **数据与状态机**：迁移 M54 新增 `external_run_plans`、`external_run_steps`、`external_run_calls`、`external_run_recovery_history` 四张表（C2 的 M55 再扩展 attempt/修订号等）。只保存任务/项目/节点/调用 ID、类型/版本/模式/范围哈希、供应商与模型 ID、连接摘要、原供应商任务号、状态枚举与稳定错误码；不保存提示词、请求体、响应正文、完整 URL、密钥或媒体字节。
- **入口**：
  - `run.recoveryPrecheck`：只读，不联网、不写库、不写恢复历史；返回 `attempt`、`recoveryRevision`、`counts`、`recoverable`、`manual`、`recommended` 等。
  - `run.recover`：写操作，需要新幂等键并受项目占用保护；只查询原供应商任务并取回已有结果/素材，**绝不发起新生成**。缺少供应商任务号、无执行计划的历史失败任务，或不允许自动取回的情况返回 `MANUAL_RECONCILIATION_REQUIRED`。
- **原任务取回能力矩阵**：

| 类型 | 行为 |
| --- | --- |
| ToAPIS 图片（`image.generate`/`image.edit`） | 按原任务查询并下载落盘；重复恢复复用已落盘媒体；不重新提交生成/编辑 |
| MiniMax 异步语音 | 查询原任务或已有 `fileId` 直接取回 |
| 视频 | 复用既有 `controlVideoTask` 查询路径；仍在排队/生成时本次返回 `pending`，完成后用**新幂等键**再次调用 `run.recover` 取回；不发起新生成 |
| `custom-http` 异步图片（B） | 只记录/核对台账；`run.recover` 返回 `pending`，不伪造取回；由 C2 续跑时凭原回执只轮询原任务 |
| 千问 / 火山配音 | 在请求边界记录断点，但不支持自动取回，中断后走人工核对 |

- **孤儿 Run**：新宿主启动时，未开始步骤记 `skipped`，已越过派发边界的记 `unknown` 并保留 `HOST_RESTARTED` 失败语义；不自动重试。
- **主要源码**：`src/shared/agent-access/run-recovery.ts`、`src/main/agent-access/run-recovery-store.ts`、`run-recover.ts`、`src/main/gateway/recovery-types.ts`、`src/main/gateway/{generation-receipts,image,audio,video}.ts`、`src/main/store/db-migrations.ts`、`src/main/agent-access/{runs,reports,service}.ts`。
- **已有离线证据**：`test/external-run-recovery.test.ts` 15 项、`test/external-run-recovery-service.test.ts` 6 项、`test/external-run-ledger-wiring.test.ts` 4 项、`test/gateway-original-task-recovery.test.ts` 4 项（共 29 项）。**未做**真实供应商、真实 Electron/MCP 端到端、断电与安装包验收。

### B｜声明式 `custom-http` 图片模型接入

- **产品作用**：接入非标准文生图接口不再必须改代码发版；在模型设置中填写请求/响应映射声明即可完成接入。首版只支持 `image.generate` 文生图。
- **支持范围**：`protocol: "custom-http@1"`；`sync` 固定 HTTPS JSON 请求，或 `async`“提交 → 轮询 → 取图”；图片返回 HTTPS URL 或 Base64/Data URL。占位符只允许 `{{prompt}}`、`{{model}}`、`{{size}}`、`{{aspectRatio}}`，轮询路径只允许 `{{taskId}}`，请求体必须包含 `{{prompt}}`。
- **明确不支持**：参考图、图片编辑、视频、语音、文本、向量、multipart、WebSocket、自定义签名、脚本、表达式、远程脚本；不做 `model.discover` 模型列表；不支持通用只读连通性探测。未支持特性返回 `UNSUPPORTED_PROTOCOL_FEATURE`，声明格式错误返回 `INVALID_CUSTOM_HTTP_CONFIG`，cURL 解析错误返回 `INVALID_CURL`。
- **入口**：
  - GUI：模型设置 → 模板“自定义 HTTP（声明式映射，仅文生图）”；可编辑 JSON 声明或粘贴 cURL 提取草稿（本地解析、不执行 shell，剥离 `Authorization`/Cookie/API Key 等敏感内容，secret 填回密码框）。
  - 外部：`model.connection.save` 接受 `protocol=custom-http` 与连接 `metadata.customHttp` 声明；`model.definition.save` 只允许该连接的单条无参考图文生图能力；离线操作 `model.customHttp.validateConfig`、`model.customHttp.importCurl`（纯离线、不联网、不读写凭据，cURL 回执不含 secret）。
  - 真实验证：必须走 `model.validate`，显式 `confirmNetwork` + `confirmCost`，执行一次声明的真实生图请求并解码校验；验证图不保存到项目媒体库。未验证前节点/外部绑定不可用。
- **安全边界**：
  - 只允许 HTTPS，拒绝账号密码/查询串/片段写在 Base URL；拦截本机、内网、链路本地、云元数据地址，原生 HTTPS 连接时复核 DNS 解析；不跟随重定向；响应和图片有大小上限。
  - 图片 URL 下载为无凭据 GET，不转发 API Key 或连接头；图片 URL 含密钥、私网地址或非 HTTPS 时拒绝。
  - 鉴权只支持 Bearer 或一个指定 Header Key；连接头不能覆盖鉴权/传输管理头；密钥仅存设备密钥库/系统加密，不写进声明、日志或 cURL 回执。
  - 提交超时/5xx/未知结果保持回执占用，不允许换幂等键重发；异步任务拿到任务号后持久化，重试或超时只轮询原任务；明确 4xx/401/403 拒绝才释放预约。
  - 修改映射内容、Base URL、请求头或密钥会清除已有验证和功能绑定；仅改名称或键序不同但语义相同不清绑定。
- **主要源码**：`src/shared/custom-http.ts`、`src/shared/custom-http-curl.ts`、`src/shared/agent-access/ops/custom-http.ts`、`src/main/gateway/custom-http.ts`、`src/main/model-host/custom-http-validation-adapter.ts`、`src/main/agent-access/custom-http-ops.ts`、`src/main/model-host/sqlite-model-host.ts`、`src/main/gateway/{image,providers.repo,generation-receipts,provider-check}.ts`、`src/renderer/src/gateway/ModelCatalogEditor.tsx`。
- **已有离线证据**：`test/custom-http-protocol.test.ts` 14 项、`test/custom-http-runtime.test.ts` 10 项、`test/custom-http-gateway.test.ts` 6 项、`test/custom-http-external-access.test.ts` 2 项（共 32 项）。**未做**真实第三方 `custom-http` 供应商、真实 DNS 重绑定服务、真实 Electron 点击、原生 CLI/MCP 进程与安装包验收。

### C2｜未完成步骤安全续跑 `run.resume`

- **产品作用**：失败或取消的外部任务可以沿用原 `taskId` 续跑；已成功步骤复用持久化输出、不再调用模型，只重跑未完成步骤；在途供应商任务只核对/只轮询，避免重复提交和重复扣费。
- **操作契约**：
  - 输入：`projectId`、`taskId`、`expectedGraphVersion`、`expectedRecoveryRevision`、`confirmPaidRerun`。写操作需要新的外层幂等键，并要求目标画布已打开。
  - 返回：`projectId`、`taskId`、`accepted: true`、`mode`、`state`、`attempt`、`recoveryRevision`、`reusedSteps`、`rerunSteps`、`checkedAt`。终态继续用 `run.get` / `run.wait` 查。
  - 先调用 `run.recoveryPrecheck` 取最新 `recoveryRevision`；版本变化返回 `REVISION_CONFLICT`，修订变化返回 `RECOVERY_REVISION_CONFLICT`。
- **关键规则**：
  - 仅接受 `failed` / `cancelled` 原任务；活动任务返回 `RESOURCE_BUSY`，已完成等状态返回 `RUN_NOT_RESUMABLE`。
  - 缺少付费确认（且有未完成步骤）返回 `PAID_RERUN_CONFIRM_REQUIRED`；必须由调用方在用户同意后传 `confirmPaidRerun: true`。
  - 原任务用过 `node.execute` 临时 `inputs` 返回 `RECOVERY_INPUT_UNAVAILABLE`；已成功步骤在当前画布没有可复用持久输出，或步骤位于循环体内，也以 `RECOVERY_INPUT_UNAVAILABLE` 拒绝（宿主明确拒绝时任务恢复 `failed`，不留假 running）。
  - 续跑前复用 C1 原任务取回逻辑；原任务仍处理中返回 `ORIGINAL_TASK_PENDING`，不得重新提交；无原任务号/无法确认返回 `MANUAL_RECONCILIATION_REQUIRED`。
  - 同一节点在旧 attempt 有在途网关回执时，只能沿用同一 `gatewayTaskId` 回执（B `custom-http` 异步或 C1 图片原任务只轮询），换成新网关回执编号会被台账拒绝。
  - SQLite 立即事务原子占据：`failed/cancelled → running`、`attempt + 1`、仅非成功步骤重置 `pending`，两个客户端同时续跑只允许一个成功。
  - 渲染层：仍复用 `execute-canvas` / `execute-nodes`，新增可选 `resumeCompletedNodeIds`；启动前校验已完成步骤的持久输出可投影，调度器跳过这些步骤且不再执行（runId 不变），全部成功但原任务失败时可不带额外付费重跑请求。
- **数据与日志**：迁移 M55 增加 `external_run_plans.attempt/recovery_revision/inputs_declared/last_resume_at`、`external_run_calls.attempt`、`external_run_resume_history`。新增 `agent.run_resume.started/completed` 白名单日志，只记录计数、attempt、结果和错误码；不记提示词、输入、供应商任务号、URL、密钥。
- **主要源码**：`src/main/agent-access/run-resume.ts`、`src/main/agent-access/run-recovery-store.ts`、`src/main/agent-access/run-recover.ts`、`src/main/agent-access/{service,runs,reports}.ts`、`src/shared/agent-access/{run-recovery,registry,metadata,desktop}.ts`、`src/shared/observability/events.ts`、`src/main/store/db-migrations.ts`、`src/renderer/src/engine/{executor,workflow-inputs,whole-canvas-run}.ts`、`src/renderer/src/canvas/CanvasEditor.tsx`。
- **已有离线证据**：`test/external-run-resume.test.ts` 8 项、`test/external-run-resume-renderer.test.ts` 2 项；另回归既有恢复 29 项、渲染层工作流与桌面桥 54 项。**未做**真实 Electron 点击、原生 CLI/MCP 进程、安装包、真实供应商中断续跑与断电验收。

## 2. 自动化检查与回归命令

在 `<仓库根目录>` 的 PowerShell 中执行。本机 `pnpm` 不在 PATH，统一使用 `npm` / `node scripts/...`。

### 2.1 类型、契约与日志门禁

```powershell
npm run typecheck:node
npm run typecheck:web
npm run guard:agent-parity
npm run verify:agent-access
npm run verify:logging
node scripts/audit-business-actions.cjs
```

预期结果（交付时实测）：

- `typecheck:node`、`typecheck:web` 通过。
- `guard:agent-parity` 三关全绿，输出约 `Agent access gate passed: 222 operations; 34 active nodes.`，业务动作 `237 IPC channels + 49 canvas actions`，外部操作 222，日志门禁通过。
- `verify:agent-access` 通过；`verify:logging` 通过；动作审计通过。

### 2.2 本批专项测试

```powershell
node scripts/run-vitest.cjs run --maxWorkers=1 --minWorkers=1 test/project-creative-profile.test.ts test/agent-flow-project-context.test.ts
node scripts/run-vitest.cjs run --maxWorkers=1 --minWorkers=1 test/external-run-recovery.test.ts test/external-run-recovery-service.test.ts test/external-run-ledger-wiring.test.ts test/gateway-original-task-recovery.test.ts
node scripts/run-vitest.cjs run --maxWorkers=1 --minWorkers=1 test/custom-http-protocol.test.ts test/custom-http-runtime.test.ts test/custom-http-gateway.test.ts test/custom-http-external-access.test.ts
node scripts/run-vitest.cjs run --maxWorkers=1 --minWorkers=1 test/external-run-resume.test.ts test/external-run-resume-renderer.test.ts
```

预期：A 8 项、C1 29 项、B 32 项、C2 10 项通过；验收 Agent 应亲自执行，不只引用交付记录中的数字。

### 2.3 基线说明

- 截至交付时，`npm run verify` 的全仓 lint 会被工作区既有未跟踪文件/脚本的 58 个 error 阻断（例如 `outputs/open-source/ai-visual-prompt-cookbook/site/app.js`、`scripts/build-handraw-library-pack.mjs`、`scripts/build-style-cards-pack.mjs`、`scripts/harvest-wikimedia-posters.mjs`），**与本批无关但仍是当前基线**。发现全仓门禁红时请按文件归类，既不能忽略本批失败，也不能把历史基线和并发批次算成本批缺陷。
- 本批改动文件的 ESLint（`npx eslint --quiet <本批源码与测试文件>`）交付时为 0 error。
- 如需验证构建产物或 CLI：先执行 `npm run build:production`；不要直接依赖旧的 `out/` 产物。CLI 入口示例为 `node out/main/local-agent.js`，详见 `docs/local-agent-access/EXTERNAL_AGENT_SKILL.md`。

## 3. 独立代码审查重点

1. **A**：确认 `creativeRevision` 独立于 `graphVersion`；锚点确认必须当前项目媒体且计算摘要；导出/导入/克隆重映射媒体 ID；`projectContext` 只纳入已确认且完整性通过锚点，且为启动时冻结快照。
2. **C1**：确认 `run.recoveryPrecheck` 无网络、无写入；`run.recover` 路径没有任何“新建生成任务/重新提交”的调用；无 Provider Task ID 或无计划历史任务走人工核对；孤儿结算不自动重试；日志只含稳定 ID/计数/枚举，不含 prompt、URL、密钥、响应体。
3. **B**：确认协议解析严格拒绝脚本/表达式/签名/multipart/WebSocket 等未支持能力；HTTPS 校验、私网/本机/云元数据拦截、DNS 连接时复核、不跟随重定向、响应大小上限；图片下载不带鉴权头；密钥不进入声明、回执、日志；未验证不可用，语义变化清验证与绑定；超时/未知结果不换幂等键重发；异步只轮询原任务。重点审查 `src/main/gateway/custom-http.ts`、`src/shared/custom-http.ts`、`src/shared/custom-http-curl.ts`、`src/main/model-host/sqlite-model-host.ts`、`src/main/model-host/custom-http-validation-adapter.ts`。
4. **C2**：确认 `claimExternalRunResume` 在立即事务内校验状态、图版本、修订号并互斥；旧 attempt 在途回执不能换 `gatewayTaskId`；渲染宿主启动前检查已完成步骤输出，跳过 completed 步骤不再调用 executor/gateway；`REVISION_CONFLICT` / `RECOVERY_REVISION_CONFLICT` / `RECOVERY_INPUT_UNAVAILABLE` / `ORIGINAL_TASK_PENDING` / `MANUAL_RECONCILIATION_REQUIRED` 分流正确；`external_run_resume_history` 终态闭合；日志白名单不漏敏感内容。
5. **共同约束**：不得在 React 组件绕过 executor 调模型；不得用业务 `console.log` 代替诊断；不得破坏并发工作区其他人的改动；`AGENT_PARITY_SPEC.md` 与 `LOGGING_SPEC.md` 的约束适用。

## 4. 真实环境验收（必须）

> 准备：优先使用**独立测试数据目录和测试项目**，不要拿真实用户库做破坏性试验；真实供应商测试前确认账号、额度与费用授权；登录/验证码/扫码由用户本人接管。真实供应商调用需要用户提供可用凭据和可接受的低成本测试额度，不要把 API Key 写入验收报告或日志。

### A｜项目创作档案与锚点

| 场景 | 操作步骤 | 通过标准 |
| --- | --- | --- |
| A-01 GUI 保存与重开 | 启动真实桌面端（`npm run dev` 或安装包）；打开项目；点画布右上角文档按钮；填写/修改项目说明书并保存；关闭应用重开后再打开该项目 | 说明书内容持久保存；`project.json` 中存在 `creativeProfile` 且 `creativeRevision` 增长、`graphVersion` 不因保存档案而变化；重开后内容一致 |
| A-02 锚点全生命周期 | 在项目中添加真实图片/视频素材；创建锚点、确认锚点、停用锚点；替换或删除某个已确认锚点的素材后再读取 | 确认后状态为确认且完整性校验通过；素材被替换/删除后读取出现 `ANCHOR_MEDIA_CHANGED` 或相应不可用状态；停用后不再作为有效锚点；不使用真实用户素材做删除测试 |
| A-03 外部操作与人工门禁 | 用 CLI/MCP 对测试项目调用 `project.creative.get/update`、`project.creativeAnchor.upsert`、`project.creativeAnchor.confirm`、`project.creativeAnchor.disable`；确认时在桌面人工窗口里分别选择拒绝和允许；再带旧 `creativeRevision` 提交更新 | 拒绝确认时零副作用；允许后锚点确认成功；旧修订返回 `CREATIVE_REVISION_CONFLICT`；读操作不写库；导出/导入/克隆重映射媒体 ID 后仍可核验摘要 |
| A-04 Agent Flow 冻结上下文 | 在测试流程/图节点声明 `inputs.projectContext`，启动后修改项目说明书或锚点，再检查该次运行的上下文清单 | 该次运行只包含启动时已确认且完整性通过的说明书/锚点快照；启动后的档案修改不改变冻结快照；未确认或完整性失败的锚点不进入上下文。若无法在真实界面搭出流程，记录“未在真实环境覆盖”，不能把离线测试当作此项通过 |

### C1｜恢复预检与原任务取回

| 场景 | 操作步骤 | 通过标准 |
| --- | --- | --- |
| C1-01 只读预检 | 用 CLI/MCP 对失败的外部任务调用 `run.recoveryPrecheck`，核对返回 `attempt`、`recoveryRevision`、`counts`、`recoverable`、`manual`、`recommended`；重复调用 | 不联网、不发起任何模型请求、不写恢复历史/数据库业务状态；结果稳定且修订号在无变化时不增长；台账字段以 `contracts.json` 为准 |
| C1-02 图片/语音原任务取回 | 选一个真实 ToAPIS 图片或 MiniMax 异步语音任务，在供应商已受理后中断本机任务；调用 `run.recover`（新幂等键） | 只查询原任务并取回已有结果/素材；不出现新的供应商提交；重复调用复用已落盘媒体；原任务不存在/缺少任务号时返回 `MANUAL_RECONCILIATION_REQUIRED` |
| C1-03 视频在途 | 选一个真实视频任务，在供应商排队/生成中调用 `run.recover`；完成后用新幂等键再次调用 | 第一次返回 `pending`，不提交新视频任务；完成后可查询并取回结果；不会因为重复恢复产生第二笔供应商生成 |
| C1-04 孤儿 Run | 外部任务执行中强制结束应用再重开，检查任务台账/步骤状态与 `run.recoveryPrecheck` | Run 为 `failed` 且错误可识别为宿主重启相关；未开始步骤 `skipped`，已越过派发边界的步骤 `unknown`；不会自动重跑或重新提交 |
| C1-05 边界类型 | 对千问/火山配音任务制造中断，调用 `run.recover`；对没有执行计划的旧失败任务调用恢复 | 配音不自动取回、不伪造成功，返回人工核对；旧无计划失败任务返回 `MANUAL_RECONCILIATION_REQUIRED` |

### B｜`custom-http` 模型接入

| 场景 | 操作步骤 | 通过标准 |
| --- | --- | --- |
| B-01 GUI 配置与校验 | 模型设置→选择“自定义 HTTP（声明式映射，仅文生图）”；粘贴一条含 `Authorization` 的 cURL 提取草稿；保存连接并添加图片模型；在真实生图验证前查看节点/外部绑定；再修改映射/Base URL/密钥 | cURL 提取不执行 shell，敏感值不进入声明和保存回执，secret 仅填密码框；非法/不支持声明给出对应稳定错误码；未验证前节点/外部绑定不可用；修改映射/端点/密钥后旧验证和绑定被清除，仅改名称或键序不变不清；验证必须经 `model.validate` 并显式确认联网与费用 |
| B-02 安全否定测试 | 用 `model.customHttp.validateConfig` / 真实保存分别尝试：HTTP 地址、`localhost`、`127.0.0.1`、私网地址、云元数据地址、含密钥查询串的图片 URL、multipart/WebSocket/自定义签名/脚本声明；尝试 `provider.testConnection`、`model.discover` | 地址类请求被 `CUSTOM_HTTP_INSECURE_URL` / `CUSTOM_HTTP_PRIVATE_ADDRESS` 等拒绝；未支持能力返回 `UNSUPPORTED_PROTOCOL_FEATURE`；`provider.testConnection` 不发起通用探测并提示走真实验证；`model.discover` 不支持该协议；日志、回执、声明中查不到 API Key、提示词、响应正文和完整 URL |
| B-03 真实同步文生图 | 用用户提供的公网 HTTPS 测试端点+密钥配置同步声明；调用 `model.validate`（确认联网/费用），再在测试项目用真实图片生成节点/外部操作生成一张图 | 验证只调用一次声明的真实请求并解码校验，不把验证图写入项目媒体库；验证后节点/外部绑定可用；生成图片落盘且可从项目/输出读取；响应结构不符或 4xx 失败路径给出对应错误码，不错误置为成功 |
| B-04 真实异步文生图与超时策略 | 用支持“提交→轮询→取图”的公网 HTTPS 测试端点配置异步声明并验证；观察到提交成功后让轮询继续/模拟一次超时重试；再做一次原任务被中断后的恢复查询（可与 C2 联合） | 异步任务号持久化；超时或重试只轮询原任务，不再次提交；任务失败会释放/收敛回执，轮询在途时保留已受理事实；重复点击/重试不增加供应商提交次数 |

### C2｜安全续跑

| 场景 | 操作步骤 | 通过标准 |
| --- | --- | --- |
| C2-01 付费确认与版本/修订门禁 | 准备一个失败的外部任务；先不带 `confirmPaidRerun` 调用 `run.resume`；再带旧 `expectedGraphVersion`、旧 `expectedRecoveryRevision` 调用；最后用 `run.recoveryPrecheck` 最新值 + `confirmPaidRerun: true` + 新幂等键调用 | 依次得到 `PAID_RERUN_CONFIRM_REQUIRED`、`REVISION_CONFLICT`、`RECOVERY_REVISION_CONFLICT` 等对应错误；失败调用不联系桌面宿主、不消耗额度；合法调用返回同 `taskId`、`attempt: 2`、`reusedSteps`/`rerunSteps`，原任务状态进入运行 |
| C2-02 临时输入与输出缺失 | 用 `node.execute` 传临时 `inputs` 执行并令其失败后调用 `run.resume`；另造一个已成功步骤但当前项目没有可复用持久输出的场景（如重启后输出未保存）调用续跑 | 两种场景都返回 `RECOVERY_INPUT_UNAVAILABLE`，不重新执行任何已完成或计费步骤，不允许伪造成功；宿主明确拒绝时任务回到 `failed` 并留有历史 |
| C2-03 已成功步骤不重跑/不重复扣费 | 在真实测试画布构造多步外部任务：第 1 步用真实模型生成并成功，第 2 步失败；记录第 1 步的供应商调用/媒体结果；调用 `run.resume`（按最新预检与确认） | 第 1 步不再出现在供应商新请求中，结果复用原输出；只执行第 2 步及后续未完成步骤；同 `taskId` 的 attempt 递增，完成后可查 `run.get`/`run.wait`，历史表有 started 与 completed |
| C2-04 真实中断续跑只轮询原任务 | 用真实异步 `custom-http` 或 ToAPIS 图片任务经外部 Agent 发起；确认供应商已受理后强制关闭/杀掉应用，重开应用并打开测试项目；先 `run.recoveryPrecheck`，再 `run.resume`（异步 custom-http 和 ToAPIS 图片有原任务号且能复用原回执时，允许桌面接续轮询，核对网关回执编号不变。视频仍在途时应返回 ORIGINAL_TASK_PENDING，等待后再预检。取回返回 blocked 或 manual 时，须返回 MANUAL_RECONCILIATION_REQUIRED，桌面调用次数为零，attempt 不增加）；核对供应商控制台请求记录或代理记录 | 供应商侧只出现**一次**提交；在途时续跑不新建任务、不再次扣费；完成后只轮询原任务并取回媒体；返回/台账中能看到原 `taskId`、attempt、reused/rerun；日志不含密钥、提示词、供应商任务号或 URL |
| C2-05 并发互斥 | 两个 CLI/MCP 客户端对同一失败任务几乎同时发起 `run.resume`（各自新幂等键，但都应先各自预检/或同一修订）；同时核对数据库/接口结果 | 只有一个客户端成功占用（或取得受理）；另一个返回 `RESOURCE_BUSY` / `RECOVERY_REVISION_CONFLICT` 等明确错误，不出现两次宿主续跑、两次供应商提交或重复 attempt 历史 |
| C2-06 画布/单节点模式 | 分别用整画布外部任务（`graph.execute`/整画布 run）和单节点/子图任务测试失败续跑；检查桌面端实际运行轨迹与保存结果 | 整画布使用保存的 `scopeHash` 且项目未保存改动时拒绝；单节点/子图只执行未完成节点；画布输出保存后重开仍可读；不通过 GUI 弹窗偷偷跳过付费确认（主进程必须已有确认） |

**必须至少真实跑通**：A-01、A-02、A-03、C1-02、C1-03、B-01、B-02、B-03（同步或异步任一真实端点）、C2-01、C2-03、C2-04、C2-05。其余场景若因缺少供应商类型/成本限制无法执行，必须在验收报告中标记“未覆盖”和原因，不能用离线测试代替。

## 5. 已知边界与不得误判的事项

- 真实 Electron 界面人工点击、原生 CLI/MCP 进程、安装包、真实供应商和断电测试在开发阶段**未做**；这是本次独立验收要补齐的重点。
- `custom-http` 首版没有 `model.discover` 列表，`provider.testConnection` 返回提示而不是真实验证；模型真实可用性只认 `model.validate` 的真实请求结果。
- `custom-http` 同步请求结果未知（例如请求已到供应商但响应超时）时回执保持占用，不能换幂等键重发，需人工核对；异步任务才支持原任务轮询续接。
- `run.recover` 不会改写 Run 的最终状态；它只返回取回结果/素材并写恢复台账。视频返回 `pending` 时需要等待后用**新幂等键**再调用 `run.recover`，不会自动重试。
- C2 续跑时已完成步骤复用依赖当前画布中存在可投影的持久输出；若输出不在当前项目/已被清理/在循环体内，应得到 `RECOVERY_INPUT_UNAVAILABLE`，不要把它当成可以重新付费重跑的许可。
- 工作区中千问语音批次与未跟踪 lint 脚本不是本批交付；验收报告请单独列出并标明基线/并发来源。

## 6. 建议的验收报告格式

```markdown
# 独立验收报告（A / C1 / B / C2）

- 验收日期：
- 工作区提交/状态：
- 结论：通过 / 有条件通过 / 不通过

## 自动化结果
| 命令 | 结果 | 证据/备注 |
| --- | --- | --- |

## 真实环境验收结果
| 场景编号 | 结果（通过/失败/未覆盖） | 实际观察与证据（截图、请求记录、返回码、数据库/文件） |
| --- | --- | --- |

## 发现的问题
| 级别（阻断/高/中/低） | 场景 | 复现步骤 | 实际结果 | 期望结果 | 归因（本批/并发基线） |
| --- | --- | --- | --- | --- | --- |

## 未覆盖项
-

## 验收意见
-
```

**判定门槛**：任何“重复供应商提交/重复扣费”“密钥或提示词泄露”“绕过人工确认或付费确认”“已完成步骤被重新执行”“项目数据损坏或不可恢复”均视为阻断问题，结论应为不通过；仅离线测试通过而真实环境未跑，最多标记“有条件通过”，不能标记“已通过”。
