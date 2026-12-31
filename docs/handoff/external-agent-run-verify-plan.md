# 外部 Agent 任务产物核验实施方案

研发评审稿 · 基线 2ffbbbc5 · 接口名、表结构及参数均为拟议设计，当前未发布。只供外部 CLI / MCP 使用，无新页面、节点、内部 Agent、模型调用或自动补跑。

## 1. 先确定什么算交付

以“生成 12 张分镜”为例。外部 Agent 在执行前确定哪些输出端口负责交付，各要几张。Canvas Studio 记录每次运行真正提交的正式结果，再按这个清单查证。任务结束、节点执行成功、文件存在、内容符合创意要求是四件不同的事。首版核对任务归属、数量和媒体可读性，创意与画面质量仍由调用方判断。

首版支持 external_runs 的 single、subgraph、canvas 三种模式，限定已登记且能证明本次提交的图片、视频、音频最终输出。整图仍只返回调用方明确点名并获准查看的交付目标，禁止展开内部节点。FlowTaskStore、flowAgent.*、内部协作、纯文本、JSON、人工交接后的独立任务不自动合并。未适配类型明确返回不支持，不能折算为成功或 0 张。

## 2. 当前事实与缺口

| 代码位置（相对 source） | 已有约束 |
|---|---|
| src/main/agent-access/runs.ts | main 维护 external_runs。任务有 project_id、模式、状态和范围，整图保存紧凑范围回执。重启会收敛孤儿任务 |
| src/renderer/src/canvas/CanvasEditor.tsx | 单节点走 runNodeManually，子图走 runWorkflowForNodes，整图另有分支。已有 ensureCanvasSaved 和后台生图独立提交路径 |
| src/main/agent-access/reports.ts、src/preload/index.ts | 当前可信窗口主 frame 上报，严格 Schema。GUI busy 与外部任务分流 |
| src/main/agent-access/service.ts | run.wait 只等 external_runs。run.get 还可读取 Flow 任务。output.get 按当前项目和节点投影最近输出 |
| src/shared/agent-access/run-ops.ts、registry.ts | 已区分 document/run 等输出来源。读资产节点、旧输出或显示预览不能证明本次生成 |

反例：A 在节点 N 产出图甲，B 随后在 N 产出图乙。核验 A 必须返回甲的证据，即使当前节点显示乙。若甲已删除，应报文件缺失，禁止借用乙。绝不靠更新时间、项目目录扫描、节点最终长相或执行前后数量差推断归属。

## 3. 调用协议

沿用 capability.list → 原执行计划与收费确认 → node.execute 或现行整图执行入口 → run.wait / run.get → run.verify。客户端保存原计划和 taskId。调用前发现能力，旧版缺少该操作时标记“无法核验归属”，不能把 output.get 结果当作等价证明。

新增只读 run.verify，MCP 暴露 run_verify，CLI 遵循现有命名映射。无业务写入和费用。单次只查一个项目的一次任务。targets 由外部 Agent 从用户目标和执行计划确定，不能以实际结果倒填目标。返回结论只针对本次提交的 targets，不能证明用户未列出的要求。若需锁定原计划，调用方在发起任务时保存清单并逐项比对；首版不修改 node.execute 输入。

### 请求示例

```json
{
  "projectId": "demo",
  "taskId": "task-demo",
  "targets": [
    {"nodeId":"shape:a","portId":"out-image","kind":"image","expected":1},
    {"nodeId":"shape:b","portId":"out-image","kind":"image","expected":1}
  ]
}
```

targets 限 1–50 项，按 nodeId + portId 去重。expected 为正整数，总量首版最多 200，超限明确拒绝，不静默截断。单图端口不得报多图，集合按正式元素清单逐项展开。校验执行时端口契约，拒绝越权、空目标、重复目标和不兼容类型。12 个独立单图节点就列 12 项。若分成 12 个 taskId，外部 Agent 分别核验并按原计划汇总，不把同一个 taskId 的重复查询累加。

### 返回示例：任务已结束，其中一个文件后来被删除

```json
{
  "projectId": "demo",
  "taskId": "task-demo",
  "state": "completed",
  "verdict": "incomplete",
  "complete": false,
  "checkedAt": 1790000000000,
  "expectedCount": 2,
  "committedCount": 2,
  "verifiedCount": 1,
  "shortfallCount": 1,
  "extraCount": 0,
  "results": [
    {"nodeId":"shape:a","portId":"out-image","expected":1,"committed":1,"verified":1,"items":[{"index":0,"mediaId":"asset-a","status":"verified"}]},
    {"nodeId":"shape:b","portId":"out-image","expected":1,"committed":1,"verified":0,"items":[{"index":0,"status":"file_missing"}]}
  ]
}
```

字段使用严格 Schema。committed 表示本次正式提交的产物数，不等于服务商接单数。verified 是当前通过归属、去重和文件检查的数量。shortfall = Σ max(期望 − 核验通过, 0)，extra = Σ max(正式提交 − 期望, 0)。A 多一张不能抵消 B 少一张。仅证据完整时返回确定计数，无法判断的计数为 null，不能把未知写成缺失。缺文件仍有正式提交记录。核验时刻有效，文件变化后结果可以变化。

### 判定优先顺序

| 条件 | verdict / 行为 |
|---|---|
| 跨项目、无权限、非法输入、非外部任务 | 沿用既有访问错误语义，跨项目不泄露任务存在性 |
| accepted、running、cancel-requested | pending，不产生最终缺失结论 |
| handed-off | handed_off，沿用可见的 handoffNodeId，不宣称后续完成 |
| failed、cancelled | failed 或 cancelled，允许列出有证据的部分产物，complete 永远为 false |
| completed 但旧记录、证据断链、探测超时、重启丢失提交证据 | unknown，附稳定原因码，如 evidence_unavailable、probe_timeout |
| 有明确缺件、损坏、重复、类型不符、额外产物 | incomplete，列出每个目标的问题 |
| completed、证据封存完整、所有目标数量精确相等且全部可读 | verified，唯一允许 complete=true 的情形 |

HOST_RESTARTED 保留账本 failed 和原原因，远端是否计费或完成仍未知。核验失败、未知、取消和超时都不能触发自动重跑。若 Agent 需要补跑，只规划具体缺项，复用既有幂等及 confirmPaidRerun 规则。

## 4. 如何取得可信证据

### B1 运行绑定与持久化

1. main 创建 external_runs 时为新任务增加独立证据头表 external_run_evidence，键为 project_id + task_id，记录 schema_version、open/sealed/unavailable、sealed_at、原因码。旧行无头即旧版不可核验。不要挪用既有 run_id、node_ids、error 字段。
2. 新增 external_run_artifacts 明细表。字段为 project_id、task_id、node_id、执行批次或迭代 ID、port_id、item_index、kind、media_id、资产版本或提交时指纹、提交序号。唯一键覆盖任务、节点、端口、迭代和序号位置。相同报告幂等，键相同内容冲突则标记证据冲突，禁止覆盖。另存目标执行状态及端口版本，区分确实零产物、跳过与未接入采集。
3. 通过 src/main/store/db-migrations.ts 做增量迁移。按 project_id + task_id + node_id + port_id 建索引。资产记录只作引用，不延长媒体生命周期。删除项目、清理任务时同步清理证据，媒体删除后允许保留缺失事实。不得保存提示词、响应全文、绝对路径、缩略图或文件字节。
4. 整图保持原 scope 结构，证据只保存可核验产物和必要关联信息，不复制原图谱。整图若无法从既有授权范围和可信计划证明目标归属，返回 unsupported_scope，不退回全图枚举。预先评审现有范围最小化约束，再启用整图能力。

### B2 采集、保存与终态

- 在 CanvasEditor.tsx 三个外部执行分支中创建任务级上下文，经 engine/executor.ts、workflow-inputs.ts 等实际提交链路显式透传。禁止使用全局 currentTaskId。只在执行器接受本轮结果且正式写入成功后发出记录。导入、上游透传、旧缓存、预览图和 display-only 不算新产物。
- 单节点覆盖普通保存和 onBackgroundImageCommitted。后台生图用实际提交的资产 ID，不能只看 backgroundSaved 布尔值。子图逐节点记录，循环按迭代记录，重试只认最终采纳的提交，舍弃的尝试不计数。图片集合和“当前图片”是同一资产时不得双计。按物理资产 ID 去重，若多个 ID 指向同一不可变资源也去重。不同独立产物的像素是否相似不在范围内。
- 新增内部、带确认的证据提交 IPC，沿用 reports.ts 对窗口、主 frame、任务所属项目、合法状态与 GUI 前缀的检查。main 用媒体仓库和正式提交记录交叉验证资产归属与端口，拒绝外部客户端直接提交证据。分批只写暂存，终态核对批次连续性和总数。文件写入及项目保存先完成，随后用一个 SQLite 事务封存清单并推进原任务终态。既有失败/取消分支只认可已经持久化的部分结果。
- 证据写入失败时保持原执行状态的真实语义，保存原本失败仍报 failed。仅核验故障不改变已成功的生成结果，回退原状态上报并记录 unavailable。崩溃后未封存的行不能认成功。迟到/重复终态不能改写封存结果。旧客户端和 GUI 原上报继续兼容。

### B3 只读核验

1. service.ts 新增只读分支，按 projectId + taskId 查 external_runs，复用原访问权限，禁止回退到 FlowTaskStore。读取任务及封存快照后结束数据库事务，再开始文件 IO。
2. 仅从项目媒体仓库按 mediaId 解析文件，校验项目归属、受管路径、类型及不可变版本。可变资产须在正式提交时记录内容摘要，核验时流式比对。缺乏可靠版本信息时返回 unknown。拒绝任意路径、远端 URL 和跨项目媒体。
3. 检查普通文件、非空、可打开。图片在受限工作进程验证可解码及尺寸；视频/音频用已有媒体工具检查目标流并抽解首帧或音频片段。输出注明检查级别，不能宣称整段无损坏。缺失、空文件、解码失败、版本改变、工具不可用分别返回明确原因。
4. 初始并发 2，单件 5 秒，整次 30 秒，超时释放句柄与子进程，剩余项标 unknown。大批量调用方可按目标分组检查，但汇总仍按原清单去重。对单一超大集合增加可续查分页后再开放超上限能力。输出限长，严禁截掉失败项后宣布成功。
5. 只返回授权媒体 ID、计数、状态和原因码，不返回内部目录、令牌或未授权节点详情。只读核验不修文件、不启动新任务、不改变项目版本、不调用模型。

## 5. 工单、测试与发布

| 工单 | 交付 | 验收 |
|---|---|---|
| B0 固定反例 | 先写 A/B 覆盖、旧结果残留、同资产双端口、12 目标少 2 个的 fixture | 能证明现有最近输出不足以核验归属 |
| B1 数据层 | 证据头、明细、迁移、清理和幂等 | 旧库升级、重启、项目删除、冲突报告通过 |
| B2 执行层 | 单节点、后台提交、子图、整图分别接线 | 每个模式有保存成功、失败、取消、交接或不适用证据。未适配模式禁止宣称支持 |
| B3 核验层 | 纯判定函数、文件探测器、只读服务 | 12 项中 10 正常、1 删除、1 损坏得 10/12。A 多 B 少、旧事件、改写同路径都不能误判 |
| B4 入口同步 | registry.ts、run-ops.ts、metadata.ts、服务分派、CLI/MCP、能力发现与文档 | 同一任务同一时点两入口的业务字段一致。旧 run.get、run.wait、output.get Schema 不变 |
| B5 真机与回退 | 隔离项目、模拟供应商、本地真实图片和音视频 | 重复查 20 次无新增生成、无项目写入；跨项目拒绝，关闭开关后旧链路仍可执行 |

新增 test/local-agent-run-verify.test.ts、test/external-run-evidence.test.ts。执行 pnpm test test/local-agent-run-access.test.ts test/local-agent-canvas-whole-run.test.ts test/local-agent-run-verify.test.ts test/external-run-evidence.test.ts。再执行 pnpm run test:local-agent-access、pnpm run verify:agent-access、npm run guard:agent-parity、pnpm run verify。真实桌面分别由 CLI 与 MCP 执行并复查同一任务。隔离数据根，禁用真实收费模型。

同步 AGENT_ACCESS_SPEC.md、AGENT_PARITY_SPEC.md 对应条款、docs/local-agent-access/EXTERNAL_AGENT_SKILL.md、action-coverage.json、change-impact.json、生成契约和证据索引。体现为新增只读核验能力，沿用桌面既有执行与保存事实，无新 GUI 操作。按 LOGGING_SPEC.md 为证据提交与核验补齐开始、终态、耗时、失败阶段、关联 ID 和脱敏测试，更新 LOGGING_COVERAGE.md，避免重复记录原执行终态。

放行要求：所有反例零误报，查询零付费、零业务写入；通过模式按实登记。开关关闭时同步撤下能力发现和 CLI/MCP 暴露，停止新采集，保留新增表，禁止回删项目数据。另行报告真实模型、安装包和跨版本未验收范围。
