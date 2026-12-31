# A / C1 交付台账：项目创作档案与外部 Run 恢复预检（2026-12-31）

本批按 A → C1 推进；B「声明式 custom-http 模型接入」与 C2「未完成步骤安全续跑」未在本包实现。

## A｜项目创作档案 + 视觉参考锚点

- 数据：`project.json` 新增 `creativeProfile`（`schemaVersion: 1`），包含项目说明书六项与视觉参考锚点；只推进独立 `creativeRevision`，不改变图版本。锚点候选/确认/停用、确认时计算媒体 SHA-256、导出/导入/克隆重映射媒体 ID、替换后报告 `ANCHOR_MEDIA_CHANGED` 均走现有项目写锁与原子保存。
- 入口：GUI 右上角文档按钮打开弹窗；外部 `project.creativeProfile.get/update`、`project.creativeAnchor.candidates/confirm/disable` 共用主进程业务服务；外部确认走桌面人工确认，拒绝零副作用；既有幂等、占用与版本冲突规则不变。Agent Flow 阶段/节点可声明可选 `inputs.projectContext`，任务启动时冻结说明书与已确认且完整性通过的锚点快照，后续上下文清单复用冻结快照。
- 证据级别：隔离 SQLite 与真实项目文件夹集成测试通过（`test/project-creative-profile.test.ts` 4 项、`test/agent-flow-project-context.test.ts` 4 项，以及保存/上下文回归）。**未做**真实 Electron 弹窗人工点击、安装包与跨进程并发 UI 验收；不把离线测试当成真实桌面验收。

## C1｜外部 Run 恢复预检与原任务取回

- 数据：数据库迁移 M57 新增运行执行计划、步骤、调用与恢复历史四张表。只保存任务/项目/节点/步骤/调用 ID、节点类型、图版本、范围哈希、供应商与模型 ID、连接摘要、原供应商任务号、安全状态与稳定错误码；不保存提示词、请求体、响应正文、完整 URL、密钥或媒体字节。
- 状态机：生成请求越过派发边界前由宿主报告 `aborted-before-dispatch`；主进程网关回执把调用推进 `dispatching → submitted`；宿主节点终态只上报结果，不直接伪造受理事实。新宿主启动时，未开始步骤记 `skipped`，已越界步骤记 `unknown` 并保留 `HOST_RESTARTED` Run 失败语义，不自动重跑。
- 操作：`run.recoveryPrecheck`（只读，不联网、不写库）列出步骤计数、可凭原供应商任务号取回的调用与必须人工核对的步骤；`run.recover`（写操作，需幂等键并受项目占用保护）只查询原供应商任务并取回已有结果/素材，绝不发起新生成。Run 自身终态不被改写；缺少任务号或无计划的历史失败 Run 返回 `MANUAL_RECONCILIATION_REQUIRED`。
- 原任务取回范围：ToAPIS 图片（按原任务查询并下载落盘，重复调用复用已落盘媒体）、MiniMax 异步语音（原任务查询或已有 `fileId` 直接取回）、视频（复用 `controlVideoTask` 原任务查询/控制路径）。视频仍在排队/生成时本次返回 `pending`，待供应商完成后再调用一次 `run.recover`（新幂等键）才会把结果写入返回与台账；不会自动发起或重跑生成。千问与火山配音在请求边界记录断点，但不支持自动取回，中断后走人工核对；图片编辑不重新提交编辑请求。
- 日志：外部两操作复用 `agent.access.*`；恢复编排新增 `agent.run_recovery.started/completed`，只允许计数与受控结果/错误码；视频复用 `task.control.*`，图片复用 `media.download_*` 与 `media.persist_*`。日志失败不改变取回结果。
- 证据级别：隔离 SQLite、真实项目目录、合成供应商 HTTP 响应下的测试共 29 项通过（台账/编排 15、服务操作 6、断点接线 4、图片/语音原任务取回 4），另回归迁移、外部任务、视频任务与诊断测试 181 项通过。**未做**真实供应商任务、真实 Electron/MCP 端到端、断电与安装包验收；视频仅验证编排路由与既有控制路径测试，不能用这些测试宣称供应商侧已实测。
- 未完成：C2 `run.resume`（安全续跑与原任务重取后的自动衔接）与 B 声明式 `custom-http` 接入尚未开发。
