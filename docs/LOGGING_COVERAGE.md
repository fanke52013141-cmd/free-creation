# 日志覆盖清单

## 千问供应商表单与模型目录显示

千问语音预设、新增行和重开时的草稿沿用音频类型。仅在用户保存时走原供应商写入；目录增删改完成后通过既有设置列表读取刷新计数。未增加供应商请求、验证、付费动作或独立日志终态。复用原保存和读取诊断，不记录密钥、地址及输入内容。验证见 test/cli-media-catalog-ui.test.tsx 和隔离 Electron 的新建、保存、列表检查。样式、静态文案不涉及日志。

## 外部任务核验

- `agent.evidence.started/completed/failed` 由可信宿主报告入口按项目和任务记录封存阶段及证据条数。原执行终态仍由既有任务账本记录。封存失败不伪造业务执行失败。核验调用复用 `agent.access.*`，操作名 run.verify。业务结论由响应中的 verdict 返回，传输成功不代表核验通过。
- 事件不含媒体路径、摘要、图像、输入正文和远端请求。测试覆盖隔离 SQLite、真实图片替换与删除、不同任务复查、限额及晚到回调。未对安装包、断电或真实收费模型做验收。


## 项目创作档案与视觉参考锚点（2026-12-31）

- 数据与执行路径：结构化 `creativeProfile` 随 `project.json` 保存，复用项目写锁、临时文件原子替换与回读核对（`projects.repo.saveProjectCreativeProfile`）；只推进独立 `creativeRevision`，不推进 `graphVersion`。确认锚点在主进程计算当前项目媒体的 SHA-256，读取时对已确认锚点复核缺失/变化。媒体 URL、文件路径、文件名、锚点备注、项目说明书正文均不进入诊断。
- GUI / 外部事件职责：`project:creative:get` 为只读；`project:creative:update`、`project:creative:anchor-upsert/confirm/disable` 复用 `project.save.started/completed/failed`，attributes 仅 `operation=creative-profile`，失败补充 `phase=validate-or-save` 与稳定 `code`（含 `CREATIVE_REVISION_CONFLICT`、`ANCHOR_MEDIA_CHANGED` 等），不记录原始异常消息、正文、备注、路径或摘要。外部 `project.creative.*` 复用 `agent.access.*` 调度事件与幂等台账，不在族实现中重复记终态；外部确认锚点的桌面人工决定复用现有桌面确认与拒绝事件。
- 验证与边界：[项目创作档案集成测试](../test/project-creative-profile.test.ts)覆盖空白档案、说明书写入、旧修订冲突、候选/确认/停用、真人拒绝零副作用、媒体替换后 `ANCHOR_MEDIA_CHANGED`、跨项目媒体拒绝，以及导出/导入/复制重映射媒体 ID 后摘要仍可核验。未做真实 Electron 弹窗点击、安装包及跨进程并发 UI 走查；本批不改节点执行、模型请求和付费路径。
- Agent Flow 项目上下文（2026-12-31 扩展）：当流程阶段或图节点声明 `inputs.projectContext` 时，任务启动绑定 Run 时一次性捕获 `captureProjectCreativeContext` 并随 Run 持久化，后续所有上下文清单构造与阶段预览复用该冻结快照，不随项目档案后续修改变化。只纳入 `status=confirmed` 且 `integrity=verified` 的锚点，说明书可关闭；项目条目作为可选引用复用同一清单预算、哈希与校验，缺失或超预算仅记 `FIELD_MISSING` / `DELIVERY_MISSING` 不阻断。复用现有 `agent.coordination.*`、`agent.access.*` 与 `project.save.*`，不记录说明书正文、锚点备注、媒体路径、摘要或快照正文；冻结快照写回失败沿既有 Run 保存失败路径，不新增专用事件。验证：[Agent Flow 项目上下文测试](../test/agent-flow-project-context.test.ts) 4 项及上下文清单/阶段契约/人工补料/协调存储/创作档案回归 32 项通过；未做真实 Electron 图节点执行与安装包验收。

## 外部 Run 恢复预检与原任务取回（C1，2026-12-31）

- 数据边界：迁移 M57 新增运行执行计划、步骤、供应商调用与恢复历史四张表；只保存任务/项目/节点/步骤/调用 ID、节点类型、图版本、模式、范围哈希、供应商与模型 ID、连接摘要、原供应商任务号、安全状态枚举及稳定错误码。不保存提示词、配置正文、请求体、响应正文、完整 URL、密钥或媒体字节。步骤状态只有主进程网关边界可推进 `dispatching/submitted`；渲染宿主只上报节点终态；新宿主启动结算把未开始步骤记 `skipped`，已越过派发边界的记 `unknown` 并保留原 `HOST_RESTARTED` Run 失败语义，不自动重试。
- 操作与事件：`run.recoveryPrecheck` 为只读操作，不联网、不写库、不写恢复历史，沿用 `agent.access.started/completed/failed`（operation=run.recoveryPrecheck）；`run.recover` 为写操作，需要幂等键并受项目占用保护（operation=run.recover）。原单取回新增 `agent.run_recovery.started/completed`，只允许 `recoverable/manual/recovered/pending/failed/blocked` 计数与 `outcome/code` 枚举，不记录供应商任务号、网关任务 ID、提示词、URL 或密钥。视频恢复复用 `task.control.started/completed`，图片恢复复用 `media.download_*` 与 `media.persist_*`；原单取回绝不调用新的生成提交，缺少供应商任务号或无执行计划的历史失败 Run 返回 `MANUAL_RECONCILIATION_REQUIRED`。日志失败不改变取回结果。
- 验证与边界：[台账与编排测试](../test/external-run-recovery.test.ts)、[注册操作测试](../test/external-run-recovery-service.test.ts)、[断点接线与作用域传播测试](../test/external-run-ledger-wiring.test.ts)、[图片/语音原任务取回测试](../test/gateway-original-task-recovery.test.ts)共 29 项通过；测试覆盖步骤状态收敛、只读预检零写入、缺任务号人工核对、孤儿 Run 保守结算、主机失败但网关结果未知的调用仍需人工核对、图片/语音仅 GET 取回与幂等复用、连接漂移/任务号不匹配拒绝及诊断白名单。视频取回复用既有 `controlVideoTask` 测试，仅验证了编排路由与既有控制路径；真实供应商、真实 Electron/MCP 调用、断电与安装包未在本包验收。千问/火山配音在请求边界记录断点但不支持原任务取回，中断后走人工核对；MiniMax 语音仅支持原任务查询取回，不补造新生成。

## 声明式 custom-http 图片模型接入（B，2026-12-31）

- 协议与配置边界：模型目录新增 `protocol=custom-http`（声明 `custom-http@1`，仅 `image.generate` 文生图）。声明只描述固定 HTTPS JSON 同步请求或“提交→轮询→取图”，占位符仅 `prompt/model/size/aspectRatio`（轮询路径为 `taskId`），响应字段按 JSON Path 读取 URL/Base64 图片。首版拒绝参考图、图片编辑、视频、语音、文本、向量、multipart、WebSocket、自定义签名、脚本、表达式与远程脚本，统一返回稳定错误码 `UNSUPPORTED_PROTOCOL_FEATURE`；配置格式错误为 `INVALID_CUSTOM_HTTP_CONFIG`。声明、响应体、图片地址与密钥不进入日志；连接摘要加入声明内容，映射变化会清除验证与绑定并阻断旧回执按新映射取回。
- 安全与网络：主进程独立驱动只使用受管 HTTPS 传输——固定 `redirect` 不跟随，阻止本机、内网、链路本地与云元数据地址，连接时对 DNS 解析结果复核以防重绑定；响应与图片有字节上限；图片 URL 下载不带任何鉴权头或连接头，若 URL 含密钥、私网字面地址或非 HTTPS 则拒绝。API Key 仅由运行时放入 `Authorization: Bearer` 或声明指定的单个请求头；已保存连接头不得覆盖鉴权或传输管理头。提交前经 `withGenerationReceipt` 占用回执：明确 4xx/401/403 拒绝释放预约，超时、网络中断、5xx/408/409 或 2xx 后解析/下载失败保持未知并禁止换幂等键重发；异步任务拿到任务号后立即持久化，后续重试或超时只轮询原任务，不再提交新请求。
- 日志与事件：复用网关既有 `model.request.started/completed/failed`、`model.request.accepted`（异步任务号，仅经诊断白名单的 `upstreamTaskId`）、`model.request.attempt_failed`、`media.download_started/completed/failed`、`media.persist_started/completed/failed`，以及外部接入 `agent.access.*`。`model.customHttp.validateConfig/importCurl` 为纯离线操作，不联网、不读写凭据与存储，仅走 `agent.access.*` 调度事件，不记录声明正文或 cURL 原文。`custom-http` 连接不发送通用只读探测（`provider.testConnection` / `provider.probe` / `model.discover` 不发起网络请求），真实验证必须走 `model.validate`（`confirmNetwork`+`confirmCost`）并执行一次声明的真实生图请求；验证用的测试图不写入项目媒体库。日志写入失败不改变业务结果。
- 验证与边界：[协议与 cURL 离线测试](../test/custom-http-protocol.test.ts) 14 项、[运行时协议与验证适配器测试](../test/custom-http-runtime.test.ts) 10 项、[模型目录宿主与网关集成测试](../test/custom-http-gateway.test.ts) 6 项、[外部接入操作测试](../test/custom-http-external-access.test.ts) 2 项通过；测试覆盖同步 URL/Base64、异步提交/轮询/原任务恢复、失败与未知回执语义、DNS/字面私网地址阻断、跨域不转发密钥、验证前不开放、声明变更清验证与绑定、日志脱敏。**未做**真实第三方 `custom-http` 供应商、真实 Electron 界面点击、原生 CLI/MCP 进程与安装包验收；原生 HTTPS 连接与 DNS 连接时复核通过代码走查与字面地址单测覆盖，未在真实公网供应商上实测。C2 `run.resume` 见下一节。

## 未完成步骤安全续跑（C2，2026-12-31）

- 原任务取回返回 blocked 或 manual 时，CLI/MCP 统一在 run-resume-precheck 拒绝，桌面不接收续跑。复用已有续跑失败终态与 MANUAL_RECONCILIATION_REQUIRED，不附加原回执、密钥或请求正文。回归见 test/external-run-resume.test.ts 的 ToAPIS blocked 与两类图片 pending 分支。

- 数据边界：迁移 M58 为执行计划增加 `attempt`、`recovery_revision`、`inputs_declared`、`last_resume_at`，为调用台账增加 `attempt`，新增 `external_run_resume_history`（只存任务/项目、attempt、outcome、稳定错误码与计数 JSON）。不记录步骤输入正文、提示词、供应商任务号、URL 或密钥；修订号在任何断点/恢复/续跑写入时推进，用于拒绝过期客户端。
- 行为与日志：`run.resume` 为写操作，需新幂等键与 `confirmPaidRerun=true`。先复用 C1 原任务取回；无原任务号返回 `MANUAL_RECONCILIATION_REQUIRED`，原任务仍在处理返回 `ORIGINAL_TASK_PENDING`。原子占用沿用原 `taskId` 将 `failed/cancelled→running`、`attempt+1`，仅重置非成功步骤。新增 `agent.run_resume.started/completed`，仅记 `attempt`、`reused`、`rerun` 计数与 `outcome/code` 枚举；原任务核对复用 `agent.run_recovery.*`，调度复用 `agent.access.*`，不记录节点/提示词/输入/供应商任务号/URL/密钥。日志失败不改变续跑结果。
- 验证与边界：[续跑操作与台账测试](../test/external-run-resume.test.ts) 8 项、[渲染层续跑跳过测试](../test/external-run-resume-renderer.test.ts) 2 项通过，覆盖付费确认、同 taskId 增 attempt、已成功步骤复用且不再执行、画布范围哈希、临时输入/图版本/修订号拒绝、双客户端互斥、旧网关回执只能沿用不能换新、在途原任务拒绝且不联系宿主、宿主明确拒绝后恢复失败态；既有恢复回归 29 项、渲染层工作流/桌面桥回归 54 项通过。**未做**真实 Electron 界面点击、原生 CLI/MCP 进程、安装包、真实供应商中断续跑与断电验收。

本文件区分现行诊断边界与逐批历史证据；下方每个日期的测试和计数只对当时的快照、范围和环境有效。事件名及属性以[注册表](../src/shared/observability/events.ts)为准；行为约束见[日志规范](../LOGGING_SPEC.md)。变更的定位/日志入口与业务真值不是同一回事。

## 当前定位表（执行、持久化与恢复）

独立生图离开画布后继续复用原 `workflow.*`、`node.*`、网关回执与 `project.save.*`。画布诊断补充目录读取、切换拒绝、挂起交接和后台写回失败阶段，使用项目 ID，并以原 trace/runId 关联交接及结果写回失败。后台快照写回受原项目版本保护，冲突时素材留在原项目，执行器回报写回失败。新增诊断阶段不采集筛选词、项目名称、提示词、凭据或响应正文。浏览器隔离回归见 `scripts/test-renderer-lifecycle.cjs` 的 B21–B23，原生 Electron、CLI 和 MCP 同包用本地供应商替身验收。真实供应商和整个应用退出后的任务核对仍按网关专项验证。

| 要核对什么 | 现行诊断和业务真值 | 可复跑证据 / 缺口 |
| --- | --- | --- |
| 节点流的创建、失败、等待、子任务撤销 | `main/ipc/composite.ipc` 只在 SQLite 真正更新时发 `composite.run.*`；失败阶段、code、节点/内部端口/公开端口按实际记录投影。等待只记 stepKey，撤销只关联所属的子运行；未知回执仍查原运行号和 SQLite，不由日志重派发 | [运行事件脱敏](../test/composite-diagnostics.test.ts)、[回执和恢复](../test/composite-receipt-recovery.test.ts)、[派发与父链](../test/composite-dispatch-regression.test.ts)。没有证明真实供应商取消或费用 |
| Agent Flow 命令、继续与拒绝 | `agent.access.*` 跟踪外部操作，`agent.human_decision.rejected` 跟踪未生效的人工决定，流程及节点分别负责自己的开始/终态。许可证/确认/不足条件不应触发副作用；命令与项目归属核对不能由 UI 使用的普通运行 ID 替代 | [命令账本](../test/agent-flow-command-ledger.test.ts)、[协调器](../test/agent-flow-coordinator.test.ts)、[人工作业脱敏](../test/human-decision-diagnostics.test.ts)。传输受阻或没有原生确认的测试不算真实桌面授权 |
| Agent Flow 专业模型的 scoped 请求预算 | 仅宿主显式传入 scoped 输入计划时启用。复用 `model.request.started` 与现有唯一终态，允许记录计量的 `requestBytes/requestLimitBytes` 数字及稳定错误码；在供应商改写后、真正网络请求前量 HTTP body 的 UTF-8 字节，不估作 token 或费用。不记录正文、响应、请求头、连接密钥或完整 URL；旧模式无新增硬预算。 | [配对 SDK 请求体测试](../test/agent-flow-scoped-model-sdk.test.ts)覆盖本机回环、GLM 改写、边界阻断、拒绝重定向和合成数据；未验证真实供应商质量，尚未启用所有流程路径。 |
| Agent Flow 固定轨道线与本机语音转字幕 | 复用原节点执行与命令账本终态。素材未获授权、字幕损坏、ASR 输入二选一失败均在发授权或调用 FFmpeg/ASR 前拒绝；成功回执须绑定本次运行，字幕与全文在同一事务固定。日志只记阶段、受控原因和任务/版本关联，不记字幕正文、素材路径、密钥，也不重放未知结果。 | [本地媒体命令验收](../test/agent-flow-local-media-command.test.ts)：实际命令账本、渲染执行、真实 FFmpeg 成片及取消。使用合成 ASR 替身，只证明端口和执行链，未验证识别质量或线上后端。目录开放另以集成图验证为准。 |
| 项目保存、导入与回滚 | 项目版本、磁盘文件、操作日志和 SQLite 组合核对；保存冲突与写入失败分开记录。导入导出和资源库只允许登记的 ID/阶段/数量，禁止文件内容、凭据和原始路径 | [保存失败](../test/project-save-storage-failure.test.ts)、[进程中断](../test/project-save-crash-recovery.test.ts)、[资产包诊断](../test/observability/library-transfer-diagnostics.test.ts)。不证明物理掉电或跨介质原子性 |
| 本机生成耗时与预计进度 | GUI、CLI/MCP 节点运行复用 `node.started`、各节点唯一终态和现有 `model.request.*`、`media.persist_*`、`task.control.*`、`skill.execution.*`。按 trace、执行实例、原任务和素材回执核对失败/取消/恢复；本机耗时是成功样本，不是事件或计费凭证。不增加频繁进度事件、业务动作、授权、外部 Schema 或重试。统计 IPC 超时/拒写只影响下次估算，不改变原结果 | [实现口径](./IMAGE_GENERATION_PROGRESS_PLAN.md)、[匿名样本与恢复](../test/generation-timing-routing.test.ts)、[执行器事件](../test/observability/executor-events.test.ts)、[浏览器进度层](../scripts/test-browser-generation-timing.cjs)。只存允许字段、计数及匿名去重键，不保存正文、凭据、原始媒体 ID、路径或 URL；离线间隔不倒推。外部客户端、付费模型和安装包没有在本专项实测 |
| 诊断包和退出 | 独立诊断队列、轮转与退出去尾；只导出所选范围及覆盖、截断状态。事件 ACK 不等于诊断文件已落盘 | [诊断存储](../test/observability/diagnostics-storage.test.ts)、[退出](../test/observability/renderer-shutdown.test.ts)、[环境标识](../test/observability/bundle-environment.test.ts)。磁盘拒写和末尾丢失不补造记录 |

单用户环境的复跑必须使用独立数据根与合成凭据；真实模型、授权设备、安装包、原生 IPC 等未跑场景另记，不用静态门禁或历史成功替代。压缩包、事件文本及允许字段也须在分享前实际检查。以下各条属于具体批次的验证记录。


## Agent Flow：固定 Skill 查验与模型能力元数据

专业阶段沿原 Flow 库读取并核对同来源、版本、内容摘要。目录不是运行授权，不读入 Pi 正文或为流程添加工具。模型选择器仍只投影现行 ID、名称和已验证媒体能力；执行在原主进程重读模型与连接并按原来源读取凭据，复用原模型诊断和字节限制，不记录连接地址、凭据或请求内容。见[固定技能](../test/flow-professional-skills.test.ts)、[模型绑定](../test/flow-model-binding.test.ts)与[专业 JSON 传输](../test/flow-json-model-capability.test.ts)。

## Agent Flow：AI 处理共同准入

FlowGraph 校验保留已有参数错误码并附稳定原因。专家预检及命令账本准入沿用原诊断阶段和受控错误；有效 Pi 绑定（含仅自主安装）在收到执行请求前被拒绝。历史输出投影与已开始命令的结算不重新授权，独立节点不继承 Flow 的限制。本批不新增日志字段，不记录模型凭据、配置正文或授权内容。见[策略测试](../test/ai-process-policy.test.ts)与[固定 JSON 测试](../test/flow-json-model-capability.test.ts)。

## 隔离节点流的运行时拓扑与输入预检

- GUI、CLI、MCP 保持共用 v2 隔离执行、`workflow.*`、`node.*`、`composite.run.*` 与原有单步台账。仅复用同一私有编辑器、项目、运行内的静态拓扑；目标字段、上游投影、固定资产版本、执行代、开始/结束和检查点回执仍逐步核对。动态端口、迭代、嵌套组合、历史版本回用原路径。未改变外部协议、权限、费用、恢复或持久化顺序，不新增正文日志。
- [隔离快照](../test/isolated-composite-topology.test.ts)、[真实 tldraw 扇入与回放](../test/node-flow-e2e-composition.test.ts)、[派发及失败](../test/composite-dispatch-regression.test.ts)、[诊断](../test/composite-diagnostics.test.ts)验证公共路径；桌面转运和模型替身不等于原生进程 IPC 或付费服务验证。

## 2026-12-15：视频恢复入库的 SQLite 写锁竞争（CI #527）

- `video-materialization.commit` 在指纹验证和文件提升之后，用短 `BEGIN IMMEDIATE` 事务重新核对锁归属、停止意图、任务回执及媒体身份，再提交媒体和任务回执。避免先读再争写锁；不把下载、哈希、文件改名或网络请求放进事务，不改变数据库超时，也不重发生成。
- 复用 `finalizeVideo` 与 `recoverUnlocked` 的 `media.persist_started/completed/failed` 和 `controlVideoTask` 的 `task.control.*`；提交成功以数据库和文件证据为准。沿用 task、trace、媒体 ID 及受控原因，不额外记录 SQL、锁令牌、路径、摘要或内容，不新增终态。GUI 和外部 `node.execute` 仍走同一实现，`run.get/wait/cancel`、IPC、Schema、授权和计费前置不变。
- [并发回归](../test/recovery-contention.test.ts)保留原 15 项，新增在媒体首次写入前插入第二连接的写锁探针，仅探针使用零等待。验证恢复与再核对后同一文件、同一媒体及回执、一次下载、无残锁和暂存；[进程中断](../test/video-materialization-crash.test.ts)、[组合恢复](../test/c4-combined-recovery.test.ts)和[外部运行回执](../test/local-agent-run-access.test.ts)各自覆盖历史故障、诊断脱敏或服务层回执。受控复现说明存在一致的竞争路径，不能据此锁定历史 Windows 失败的精确调度顺序；不代替新 Windows CI、真实供应商或物理断电验证。

## Agent Flow：scoped-v2 讨论请求边界

按照已保存最小输入及本轮显式选中的稿件片段、讨论项组装单次请求，不发送完整历史、工作稿、版本/授权凭据，不执行节点或工具，也不替用户采用结果。复用供应商改写后的实际 UTF-8 字节保护与唯一成功或失败终态；只记实际字节、限额及稳定原因，不记录正文、路径、模型凭据或未选范围。旧讨论路径保持原行为。见[模型讨论验证](../test/agent-flow-scoped-discussion-model.test.ts)。

## 2026-12-14：Vidu／即梦 CLI 模型能力、真实产物与验证幂等

- 适用范围：图片生成、编辑、视频生成与各模式、模型目录发现/连接/验证、供应商命令及原任务查询、下载和项目媒体落库。GUI、Free Creation CLI/MCP 复用现有操作入口和共享执行器，不新增独立执行入口。
- 复用原有 `node.*`、`workflow.*`、`model.request.*`、`task.*`、`media.download_*`、`media.persist_*` 及 `agent.access.*` 关联。CLI 请求仍有明确提交前拒绝、受理未知和原单恢复区别；正式文件校验/落库失败不能声明成功。发现/登录状态探测不等于付费模型验证。连接和账号变化清除关联证明；并发同键验证避免重复付费请求。
- 只记录既有允许列表的关联 ID、稳定 code/phase 与结果状态；供应商命令行、stdio 原文、提示词、账号凭据、签名 URL、真实路径及媒体字节不写诊断。失败清理受控暂存文件，不能删除旧成果或重发已接受的任务。已有事件负责唯一终态，日志失败不改变业务结果。
- 模型与限制的第一方证据：[Vidu CLI 参数](VIDU_CLI_PARAMETERS.md)、[即梦 CLI 参数](DREAMINA_CLI_PARAMETERS.md)。隔离本地测试涵盖真实 CLI 的 Vidu 环回、模拟即梦 CLI、FFmpeg/FFprobe 与 SQLite，正常生成以及 HTML、损坏文件、纯音轨、不支持参数、原单下载失败/恢复和错误账号均有专项负例。真实供应商任务、实际账号权限、真实扣费及安装/发布未在本次验收范围内；详见[接入交付记录](local-agent-access/77-cli-media-models-2026-12-14.md)。

## 2026-12-13：独立验收、工作台反馈与离线资源

- 运行本步及卡片按钮仍由原执行器完成准入，跳过和等待不再显示“执行完成”。沿用既有准入拒绝与任务终态，不重复发送，也不把项目内容、提示词或用户输入写入新事件。CMD08 验证四次拒绝时模型请求、任务、命令及审核表新增均为零；REC09 检查保存事件配对、冲突及重开脱敏。
- 主/复合画布本地资源由 Vite 打包，不新增远程服务、供应商、数据库或业务 IPC。端口遮挡订阅随编辑器挂载和卸载。资源插入仍调用既有物化及失败清理接口。
- CI 汇总仅保存步骤、退出码、耗时、依赖状态和版本类型；Windows ACL 断言只输出计数与布尔值，CLI 诊断只暴露允许的错误类别；不上传原始输出、路径、令牌、权限主体、测试项目或签名。验证记录见 [分项复核](./VERIFICATION_2026_12_13.md)。

- 预设和自定义资源分类级联删除复用资源记录删除与无引用文件清理。预设的删除标记与分类及资源记录在同一事务中保存，后续读取分类时不会重新创建已删除的预设。GUI 记录 `library.category.started/completed/failed`，外部调用沿用 `agent.access` 调度日志，均不记录分类名、文件路径或内容。文件无法清理时回执包含失败数量，界面展示该数量。
- 高质量对白分离使用本地 DBS-TIGER-DnR。推理子进程沿用媒体取消范围与节点运行终态，失败不落盘半成品，沿用现有诊断事件。模型目录通过 `CANVAS_STUDIO_DBS_DIR` 指定，包含作者模型卡的 `config.json` 和 `model.safetensors`（Apache-2.0），放在该目录的 `model` 子目录中。Python 可通过 `CANVAS_STUDIO_DBS_PYTHON` 指定，并在其环境或模型根目录的 `packages` 子目录中安装作者的 `dbs` 包及推理依赖。

## 2026-12-26 资源库收藏星标、我的收藏与仅看收藏

- 新增持久化列 `library_resources.favorite_at`（迁移 M51，可空时间戳，NULL=未收藏；不改 `updated_at`、不生成资源修订、不进 `.canvaslib` 资产包）。写死虚拟页签「我的收藏」（`categoryId=favorites`，不落 `library_categories` 表，故不出现在分类编辑/删除清单中且无法删除）与工具栏「批量管理」左侧「仅看收藏」复选项都复用 `library.repo.setResourceFavorite` / `searchResources` 同一事实源；星标点击不冒泡触发卡片打开或批量勾选。
- GUI 收藏开关走公共 IPC `library:set-favorite`（`main/ipc/library.ipc.ts` 的 `favoriteOperation`），进入执行发 `library.favorite.started` 与同 trace/span 唯一终态 `library.favorite.completed`（attributes 仅 `favorite` 布尔）或 `library.favorite.failed`（`phase=repository` 与 `code=NOT_FOUND/UPDATE_FAILED`）；前置参数校验失败不发 started，直接记单条 `library.favorite.failed`（`phase=validate, code=INVALID_INPUT`）。失败回执给界面固定脱敏文案，不记录原始异常消息、资源标题、资源 ID、文件路径或 SQL；日志写入抛错不改变业务回执。
- CLI / MCP 外部操作 `library.resource.favorite` 与 `library.resource.list`（新增可选 `favoriteOnly`，并识别 `categoryId="favorites"`）复用 `LocalAccessService` 分发的既有 `agent.access.started/completed/failed` 事件与幂等台账，不在 `library-ops.ts` 重复记终态。
- 验证：新增 `test/observability/library-favorite-diagnostics.test.ts`（内存与真实 diagnostics service 落盘双重验证事件配对、字段白名单、脱敏与 logger 异常隔离），`test/library-favorite.test.ts`（迁移、同源读写、过滤、持久化、非法拒绝与幂等）。未覆盖边界：本包不声称磁盘掉电或跨介质故障恢复。

### 2026-12-02 节点流跨项目拆分并移库

- GUI、CLI 和 MCP 的拆分模式复用 `unpackAndArchiveComposite`。操作记录 `composite.unpack.started/completed/failed`，通过同一 trace/span 关联预检与提交。成功仅在项目文件保存和库归档提交后发出，失败携带稳定阶段和原因码；不记录项目内容、节点配置、正文和素材路径。
- 隔离文件与 SQLite 测试覆盖两个项目的版本映射、接线与快照重开，以及版本冲突和第二个项目写入失败时的回滚。真实 Electron 定向走查 `node scripts/acceptance/nf-user-walkthrough.cjs --unpack-only` 通过，GUI 确认后用 CLI 重新读取活动和未打开的两个项目，核对节点及连线，随后从 CLI 与 MCP 分别直接调用拆分，并重新读取磁盘核对结果。进程中断和安装包实测仍待覆盖。

## Agent Flow 单次语义核验（画布性能）

协调范围仅在当前调用内索引成员，保留原节点顺序、连线顺序及人工等待覆盖。渲染器只对同一同步段的意图串做一次初始哈希，排队后、命令授权 IPC 返回后仍分别重读实时画布。沿用既有命令账本与错误码，不改变 IPC、授权、持久化或日志字段，不缓存跨请求内容。见[范围测试](../test/agent-flow-coordinator.test.ts)、[授权期间修改测试](../test/agent-flow-command-executor.test.ts)。

## 2026-12-03：画布折叠组合与资产标题

取消折叠组合时，GUI 与桌面 `graph.patch` 的 `group.delete` 共用节点及连线恢复逻辑。复用画布保存、`graph.patch` 开始与终态、资源库读取及物化诊断。标题沿用已读取的资源版本，诊断字段无变化。隔离浏览器验证资产插入、折叠、展开、取消组合和残留折叠标记，图补丁与本地图接入测试通过。此用例未重新验证真实文件复制和磁盘重载。

## 2026-11-27（续）：外部上帝 Agent 优先优化（MCP core 档位 + 退役内置 builder + graph.patch 幽灵预览方案 A）

- **影响范围**：`src/local-agent/mcp-profile.ts` & `src/local-agent/index.ts`（MCP 分层发现）、`src/main/agent-access/graph-patch-preview.ts` & `service.ts`（`graph.patch.propose` / `graph.patch.confirm` / `graph.patch.discard`）、`src/main/ipc/flow-agents.ipc.ts` & `FlowGraphPreviewPanel.tsx`（GUI 幽灵预览确认与取消）、`agentFlow.tsx` & `FlowBuilderControls.tsx`（退役内置 `builder` 创建入口）。
- **复用事件**：
  - 外部 `graph.patch.propose` / `confirm` / `discard` 复用公共 `agent.access.*` 操作开始/终态；
  - `graph.patch.confirm` 人工确认未生效时复用唯一终态 `agent.human_decision.rejected`（`operation: 'graph.patch.confirm'`、稳定 `code`/`reason`）；确认通过后复用 `executeGraphPatch` 既有保存与核对链路；
  - GUI 预览面板的 `prepare-patch` / `mark-patch-committed` / `discard` 复用 `IPC.flowAgents.graph` 既有 `agent.desktop.started/completed/failed` 诊断；
  - MCP `core` 档位元工具 `canvas_ops_search` / `canvas_ops_schema` 为纯静态注册表只读查询，`canvas_ops_call` 透传既有 `callLocalOperation`，不新增业务事件或重复终态。
- **脱敏**：不记录节点正文、提示词、补丁操作明文或确认框业务内容，仅记录稳定操作 ID、阶段与错误码；日志写入失败不改变业务结果。
- **验证与未覆盖边界**：覆盖 `test/local-agent-mcp-core-profile.test.ts`、`test/graph-patch-preview-access.test.ts`、`test/local-agent-interactive-timeout.test.ts`、`npm run typecheck`、`npm run guard:agent-parity`、`npm run verify:agent-access`、`npm run verify:specs`；真实外部 MCP 客户端（Claude Code / Cursor）与真实付费模型端到端仍需在桌面真机实测。

## 2026-11-27：节点流深度审查与执行/恢复修复

- **影响范围**：composite 编辑保存/重开、画布等待续跑、公开输出落账；Agent Flow 图路由、协作等待/返工、checkpoint pending writes 迁移 M37。属于执行、数据持久化与恢复路径变更。
- **复用事件**：节点流与整画布运行继续复用公共 `node.*` / `workflow.*`；新增的结构化人工等待通过 `workflow.waiting` 表达，不写 `completed`，不记录正文或输入值。Agent Flow 续跑复用 `agent.coordination.*`、`agent.resume*` 与 checkpoint 现有 `checkpoint_saved` / `storage_failed`，只带 projectId/nodeId/taskId/traceId/spanId、阶段与稳定 code。
- **失败语义**：composite checkpoint 失败、未知端口、Schema 补交失败、协作返工阻塞、deadline/stop 均保留既有稳定错误码与唯一终态；M37 只改变表约束，不新增业务事件。迁移本身的 `migration_*` 事件缺口维持现状，由迁移测试与 user_version 事务保证覆盖。
- **脱敏**：不记录节点流正文、提示词、模型回复、协作文本、输入值、checkpoint 内容或原始异常；调试输出已移除。日志写入失败不改变运行结果。
- **验证**：定向 74 文件/1050 用例通过；composite desktop/GUI、CLI/MCP remediation/legacy/retry 与 Agent Flow capability/parallel/end-to-end/human-task/review/collab/media/queue/recovery 桌面验收通过；`typecheck`、`lint`、`verify:agent-access` 通过。完整 `ELECTRON_DISABLE_SANDBOX=1 npm run verify` 退出码 0（`qa/verification/run-Qd20tV/status.json`，4157 单元通过/7 跳过，model-runtime 6/6，桌面与 R09 链路通过）。
- **未覆盖边界**：真实付费模型、物理掉电/真实磁盘故障、Windows 安装包与干净 Runner；既有 P2 展示/归因问题不在本轮日志闭环范围。
- **验收驱动补充**：remediation 的 H09 通过 Windows UI Automation 点击真实原生「允许提交」控件，不 mock `desktop.ask` 或授权回执；报告只记录 transport/nodeId/mode/时间，不记录确认框业务内容。非 Windows 明确打印人工步骤并等待生产门禁返回。

## 2026-11-26：三大规范体系收敛、节点流版本契约对齐与外部操作风险分级

- **复合节点版本契约对齐**（`src/shared/composite/manifest.ts`、`src/shared/agent-access/ops/composite.ts`）：外部 CLI／MCP `composite.*` 的版本号 Schema 与内部发布校验统一为 `COMPOSITE_VERSION_REGEX`（`major.minor`，兼容历史 `.0` 补丁）。校验失败与费用门禁（`COST_CONFIRM_REQUIRED`）继续由公共 `agent.access.*` 调度诊断承载，**不新增运行事件或敏感字段**，不记录节点流正文、提示词或输入数据。
- **FlowGraph V14 × `decider: 'human'` 角色校验收口**（`src/shared/agent-flow/flow-graph.ts`）：图声明 `roles` 时，凡解析维度存在人工参与（`executor === 'human' || decider === 'human'`）均要求合法 `humanRole`，纯同步图拓扑校验（返回稳定错误码 `HUMAN_ROLE_REQUIRED` / `HUMAN_ROLE_UNKNOWN` / `HUMAN_ROLE_UNEXPECTED`），外部编译入口沿用既有 `flowGraph.*` 操作终态，无重复终态。
- **外部 MCP `destructive` 注解分级、动作分母收口与 UI 层级真值表统一**：调整注册表静态元数据（27 个真实破坏/丢弃/取消/登出操作保留 `destructive: true`，76 个可逆或增补写操作改为 `false` 并由 `validateAccessRegistry()` 强校验）、将 `ipc.license.*` 8 个授权通道按铁律 §7 归入 `excluded`、统一 CSS 5 档单调 `z-index` 与主按钮 `10px` 圆角及规范门禁 `scripts/check-specs.mjs`；纯静态元数据、样式与规范文档变更不涉及运行态日志采集。
- **验证与未覆盖边界**：通过 `npm run verify:specs`、`npm run guard:agent-parity`（含 `verify:logging`）、`npm run typecheck`、`npm run lint` 及复合版本/FlowGraph/UI/节点契约单测；本批未触发真实付费模型请求、未重跑打包安装包与跨平台干净 Runner。

## 2026-11-25：去气口节点（silence-trim）

新增音频节点 `silence-trim@1`（silencedetect / Silero VAD 双引擎）。节点开始/终态由公共执行器
`node.started/completed/failed/cancelled/skipped` 独占，执行器不重复记终态；主进程 handler
`media.ipc.ts` 仿 videoThumbnails 记 `media.silence_trim.started/completed/failed`
（允许属性 `engine`/`gapCount`/`removedMs`/`phase`，均登记进 `src/shared/observability/events.ts`），
不记路径、文件名、音频内容与检测表达式全文；取消沿 `media.transform.cancelled` + 公共
`node.cancelled` 唯一终态承载，handler 对 `MEDIA_TRANSFORM_CANCELLED` 信封不重复记 failed。
VAD 分块推理循环轮询媒体取消作用域，无子进程退出码事件（与宫格拆分同类，沿用"外部进程退出码"
既有待办口径）。定向测试：`test/silence-trim-node.test.ts`、`test/silence-trim-media.test.ts`
（真实 ffmpeg + 真模型）。边界：VAD 推理耗时/帧统计未进诊断字段；打包环境的模型缺失路径
由 `sileroVad` 能力探测提示，未专项验收。

## 2026-11-10：背景板整板移动

桌面拖动与 CLI／MCP 的 `graph.patch` / `backdrop.move` 共用成员位移，复用项目保存和命令执行诊断。无新增事件或字段。新建背景板默认为 `#D2DDFE`，不透明度为 60%。

## 2026-11-10：背景板整理保留行列

GUI、CLI 和 MCP 继续通过 `backdrop.arrange` 使用同一画布布局实现。整理按识别出的各行及对应列调整位置，由现有项目保存诊断覆盖持久化，无新增事件或字段。浏览器回归覆盖紧凑两行两列的整理、撤销和重载。

## 2026-11-10：背景板色板和端口留白

预设配色沿用原背景板更新动作。板宽计算为两侧端口的命中范围留出空间，尺寸随现有画布保存链路入库。GUI、CLI 和 MCP 共用该布局计算与原保存诊断，无新增事件或字段。

## 2026-11-10：背景板形状持久化切片

背景板创建、删除、命名、配色、整理及成员边界更新通过现有画布 document 监听进入保存协调器，通过现有快照恢复路径重新加载。外部操作复用 `graph.patch` 的准入、校验、终态和保存诊断，GUI 复用项目保存与恢复诊断。形状注册和布局同步无需逐帧事件，诊断不采集标题、颜色值或快照正文。隔离浏览器用例覆盖板头操作、撤销、自动保存与重新加载，真实桌面磁盘写入、外部命令实际往返与外部重载待验证。

## 2026-11-09：视频 Agent Flow 回归修复（taskId 移出 config）

行为修复：视频供应商任务号从节点 `config` 改存 `meta.videoTaskId`，语义修订对遗留
`config.taskId` 取忽略策略。修复后 Flow 命令提交不再被运行期标记误判为"画布/输入已变更"，
unknown 分支恢复到 `waiting/reconcile`。**不新增诊断事件**：修复路径复用既有
`command.operation.started/failed`（`saved-revision` / `saved-input` 不再出现）与运行记录，
不记录提示词、任务正文或供应商任务号。细节与证据见
[69 视频 Flow 回归修复](local-agent-access/69-video-flow-revision-fix.md)。

## 2026-11-09：R2 缺口验收——宿主重启结算遗留外部任务（附带 run.wait 长轮询连接超时修复）

问题（R2 实测复现）：`external_runs` 的终态只能由宿主回执推进。桌面被硬杀或正常退出时若有在途
任务，行会停在 `accepted/running/cancel-requested`；重启后 `taskOccupied` 会把该画布的所有非读
操作**永久**拒绝（`RESOURCE_BUSY/task-occupancy`），`run.get` 仍报 `running` 且 `error=null`，
等于把画布锁死。修复：接入服务取得 `local-agent-access-server` 进程锁后（此刻必然是唯一存活
宿主）把所有非终态行结算为 `failed/HOST_RESTARTED`；保留行、不删除、不重放、不补产物，已终态行
不改写。桌面首次启动传入 `settleOrphanedRuns: true`，测试内的服务重启不结算。

### 新增事件（`src/main/agent-access/server.ts`，宿主启动路径）

| 事件 | 级别 | 触发点 | 允许属性 |
| --- | --- | --- | --- |
| `agent.access.runs_settled` | info | 启动结算且存在遗留行 | `count`、`states`（来源状态名集合） |

本条为当时登记。现行注册表使用 `warn` 级别，宿主启动结算时只记录来源状态与数量；不把 `info` 的历史标注传播到新事件。

- **不含**项目/节点/任务 ID、路径、正文、提示词或运行细节；只在结算条数 >0 时发一次。
- **不重复终态**：该事件只记录"启动时结算无宿主遗留行"这一事实；被结算任务原本就没有终态回执
  （宿主已死），不把它当作某次执行的成功/失败结果，也不替代 `agent.access.*` 操作生命周期。
- 日志写入失败不影响结算与接入启动（`emitDomainEvent` 内部吞掉异常）。

### 同（R2）：`run.wait` 长轮询连接超时修复（不新增事件）

契约允许 `run.wait` 最长 120s，但服务端每个接入 socket 空闲 15s 即销毁、CLI/MCP 客户端也按
15s 超时，长等待必然得到 `OUTCOME_UNKNOWN/connect`。修复：服务端在收到请求后把等待上限放宽到
`RUN_WAIT_MAX_TIMEOUT_MS + 90s`；客户端按请求的 `timeoutMs + 30s` 设置。纯连接行为，不新增
事件、不改变任何业务终态与错误码语义。

### 验证与边界

单测覆盖结算（非终态→failed/HOST_RESTARTED、终态不改写、重复启动不重复结算）；R2 缺口脚本 B 段
真实硬杀→重启：`failed/HOST_RESTARTED`、占用解除、零重放、可重新执行；C 段用 90s `run.wait`
验证长等待不再被切断。证据与未覆盖边界见
[R2 缺口测试报告](local-agent-access/68-r2-gap-report.md)。

## 2026-11-08：F9 收尾——视频引擎安装后台阶段补齐诊断事件（消除既有盲区）

45 号台账登记的盲区：`installVideoEngine()` 的后台阶段（创建 venv / 更新 pip / 安装 PyTorch /
安装推理依赖 / 检测 CUDA / 下载并校验权重）此前只有内存 `installStatus`，装失败时
**诊断 JSONL 里没有任何安装生命周期**，GUI 同样缺失——用户装失败只能看到一句文案，无法事后定位
卡在哪一步。本次补齐，**只加观测，不改安装行为**。

### 新增事件（所属模块 `main/media/video-conversion.ts`，唯一终态拥有者就是该模块）

| 事件 | 级别 | 触发点 | 允许属性 |
| --- | --- | --- | --- |
| `video_engine.install.started` | info | 通过 preflight（Python 可用）后开始安装 | `phase` |
| `video_engine.install.phase` | info | 每个阶段推进 | `phase` |
| `video_engine.install.completed` | info | venv/pip/torch/依赖/GPU/权重全部完成并写入 ready 标记 | `gpuPresent`、`durationMs` |
| `video_engine.install.failed` | error | 任一阶段失败 | `phase`、`code` |
| `video_engine.install.skipped` | info | 已就绪 / 已有安装在跑 | `phase`、`code` |

阶段取值（`phase`）：`preflight` / `venv` / `pip` / `pytorch` / `dependencies` / `gpu-check` /
`weights`，失败时额外使用 `python-missing` 与 `install`；跳过时为 `already-ready` / `already-installing`。

稳定错误码（`code`）：`PYTHON_REQUIRED`、`GPU_UNAVAILABLE`、`MODEL_DOWNLOAD_FAILED`、
`MODEL_INTEGRITY_FAILED`、`INSTALL_FAILED`、`ENGINE_ALREADY_READY`、`INSTALL_IN_PROGRESS`。

### 脱敏

事件只带阶段名、稳定码、布尔标记与耗时；**不含**本机绝对路径、pip 输出、下载 URL、
`--index-url` 参数或权重哈希之外的任何请求细节。`message` 文案沿用 GUI 同一句（已抹除路径）。
测试断言事件 JSON 不包含数据目录、`huggingface.co`、`download.pytorch.org`、`--index-url`。

### 唯一终态与不重复

- 安装生命周期事件由 `video-conversion.ts` 独自拥有（它是安装的唯一执行者）；
- 外部 `environment.videoEngine.install` 的 dispatch 生命周期（`agent.access.*`）只代表
  **操作受理**，不代表安装成功——两者不冲突、不重复记同一终态；
- 重复调用不会写第二个 `started`（第二次走 `skipped/INSTALL_IN_PROGRESS` 或 `already-ready`）。

### 日志写入失败不改变业务结果

`emitGatewayEvent` 已接住同步异常与异步拒绝（本轮早前修复：异步 sink 的 Promise 拒绝曾被
忽略，Node 15+ 会视为致命未处理拒绝）。测试覆盖"安装流程在 sink 同步抛错/异步拒绝时仍正常返回"。

### 测试

`test/video-engine-install-diagnostics.test.ts`（5 项）：子进程不可用 → `failed/PYTHON_REQUIRED`
且**零网络请求**；事件无路径/URL/命令；重复调用不重复 `started`；sink 同步抛错与异步拒绝均不影响
安装流程。**测试 mock 掉 `child_process.spawn`，绝不触发真实安装与 3.3GB 下载。**

### 未覆盖边界

真实联网安装的成功路径与中途失败恢复未验收（需真实 CUDA 环境与数 GB 下载）；
安装取消/进度订阅仍未开放（用 `environment.videoEngine.status` 轮询 `progress`）。

---

## 2026-11-08：F9（四）环境探测补强与视频引擎安装

新增 1 项外部**写**操作 `environment.videoEngine.install`（只受理启动，下载/安装复用 GUI
`installVideoEngine()`）并补强 `environment.local` 探测；**未新增事件类型**，日志影响 = 复用接入公共生命周期
+ 登记一个既有盲区。详见 [45 号台账](local-agent-access/45-environment-install-delivery.md)。

- 生命周期：安装启动由 dispatch 记 `agent.access.started/completed/failed`（`attributes.operation`、
  `phase=environment-install`、稳定 `code`、trace/span），**只代表操作受理**，不代表安装成功；
  唯一终态由 dispatch 拥有，`settings-ops.ts` 不重复记终态。
- 失败阶段稳定码：`INSTALL_CONFIRM_REQUIRED`（未确认，安装实现 0 次调用）、`PYTHON_REQUIRED`
  （`detail` 为 GUI 同一句「请先安装 Python 3.12」提示）、`INSTALL_START_FAILED`、`ENVIRONMENT_PROBE_FAILED`；
  `detail` 不含原始异常栈、pip 输出、下载 URL 或本机路径。
- **既有盲区（本包如实登记，未修复）**：安装后台阶段（创建 venv / pip / 下载并校验权重 / GPU 检测）只有
  内存 `installStatus`（progress/message），GUI 同样没有对应诊断事件；外部 `environment.videoEngine.status`
  可读到进度与失败文案，但诊断 JSONL 里没有安装生命周期。建议下一包登记
  `videoEngine.install.started/completed/failed`（阶段、耗时、GPU 名称摘要；不含 URL 查询串/密钥/路径）。
- 脱敏：`environment.local`、`environment.videoEngine.status`、`environment.videoEngine.install` 的
  `message`/`progress` 统一抹除应用数据目录、Windows 盘符与常见 POSIX 绝对路径（`[数据目录]`/`[本机路径]`）；
  事件不含安装命令、模型 URL、数据目录或密钥。
- 只读补强：`environment.local` 新增 FFmpeg/FFprobe 版本（同一二进制 `-version`，只取版本令牌）与
  `videoEngine.phase`，不新增逐工具事件，避免高频噪声；探测失败仍只体现在响应与 dispatch 终态。
- 日志写入失败不改变业务结果（dispatch 既有语义）；安装启动不依赖日志。
- 覆盖边界：真实联网安装、安装失败恢复、真实桌面/MCP 客户端的安装流程未验收；本小节"已覆盖"指
  代码路径与 21 项定向测试证据。

## 2026-11-08：F9（三）诊断查询与项目节点可见集

新增外部操作 3 项（`diagnostics.query`、`project.nodeVisibility.get`、`project.nodeVisibility.set`），沿用既有事件、**未新增事件类型**（新事件需登记 `src/shared/observability/events.ts`，不在本包文件范围）：

- 生命周期：复用 `agent.access.started/completed/failed/rejected/unknown`（operation/phase/code + trace/span），唯一终态由 dispatch 拥有，业务模块不重复记终态。
- 诊断查询是**只读**动作：不写业务日志、不把查询结果回灌诊断存储（避免"看日志产生日志"的环）；查询失败/服务不可用由 `agent.access.failed` + 稳定错误码（`DIAGNOSTICS_UNAVAILABLE`/`QUERY_FAILED`/`INVALID_INPUT`）表达。输出侧二次脱敏与白名单投影（`redactDiagnosticText` + 事件注册表 attributes 白名单；message ≤500 字符、attributes 值 ≤256；不返回 safeStack、未登记属性、未知字段），已用假密钥 `sk-…`、`apiKey=`、`Bearer`、私有提示词占位符与伪造 safeStack 私有路径断言。
- 可见集写入复用 `projects.repo.saveWorkspaceProfile` 正式保存路径（写锁 + tmp/rename + 索引时间更新，不推进 graphVersion）；该路径**当前没有专属注册事件**，可见证据 = `agent.access.completed` + 回执（`added`/`removed`/`desktopReloadRequired`）+ 项目文件事实。缺口登记为后续项：新增 `project.workspace_profile.changed` 需事件注册表单一所有者批准；未用业务 `console.log` 冒充。
- 脱敏边界：可见集只处理节点类型 ID 与预设名，不含节点标题/正文/路径/密钥；诊断查询不返回项目文件、媒体、数据库或 main.log 明文。本包零模型调用。
- 覆盖范围：服务级定向测试 9 项（真实 DiagnosticsService + 内存文件系统；真实 `projects.repo` 与项目文件），**真实 Electron 桌面 JSONL 实测未做**，本小节的"已覆盖"指代码路径、事件配对与脱敏断言，不含桌面实测。详见 [F9（三）台账](local-agent-access/37-diagnostics-visibility-delivery.md)。

## 2026-11-08：F9（二）模型目录与环境读取外部接入

新增 6 项只读外部操作（`model.connection.list` / `model.definition.list` / `model.binding.list` /
`model.binding.resolve` / `environment.local` / `environment.videoEngine.status`），
全部复用 main 既有服务（`SqliteModelHost`、`ModelRuntime.resolveForExecution`、
`getLocalMediaCapabilities`、`getVideoEngineStatus`），**未新增或修改任何日志事件类型**；
日志影响 = 复用接入公共生命周期，不新增旁路。详见 [36 号台账](local-agent-access/36-models-env-delivery.md)。

- 生命周期：6 个操作由 dispatch 统一记 `agent.access.started/completed/failed`（`attributes.operation`、
  `phase`、稳定 `code` 与 trace/span），唯一终态由 dispatch 拥有，`settings-ops.ts` 不重复记终态。
- 失败阶段只有稳定码：`MODEL_BINDING_NOT_FOUND`、`MODEL_OPERATION_MISMATCH`、`MODEL_TARGET_NOT_FOUND`、
  `MODEL_NOT_VERIFIED`、`MODEL_NOT_CONFIGURED`、`INVALID_INPUT`、`INSTANCE_MISMATCH`；
  `detail` 只带 `model-resolve:feature-binding` 这类阶段标记，**不带** `ModelRuntimeError.message`
  （可能含供应商验证原文）。
- 脱敏：事件/错误 detail 不含连接名与地址、鉴权头、metadata、能力 controls、模型展示名、验证 message、
  密钥明文/密文/引用；`model.binding.resolve` 内部读取密钥只做存在性检查，密钥不进入任何事件或响应
  （定向测试断言响应 + 事件 JSON 均不含明显假密钥/地址/验证原文）。
- 只读事实：6 个操作不发任何 fetch（测试用 `fetch` spy 断言 0 次），不安装/下载；
  `environment.*` 只 spawn 本机 `ffmpeg -version` / `py -3.12 --version` /
  `python -c "import indextts"` 并读取本地就绪文件，探测失败只体现在响应的 GUI 同款提示与
  dispatch 失败终态，不新增逐工具高频事件；IndexTTS 只投影 `ready/state`，不返回解释器与模型目录
  路径（GUI 详情文案含本机绝对路径）。
- 覆盖边界：`license.guard.skipped`（debug）会在解析路径记录 `operation='model.secret.read'`，
  属开发/测试路径未注入门禁时的既有留痕，不含密钥；真实 Electron 桌面与真实 MCP 客户端的逐动作
  JSONL 比对未做（与 F9 其余读取类包同口径），本小节"已覆盖"指代码路径与定向测试证据。

## 2026-11-08：F7 桌面补验（音频族 / 资源库物化 / 节点库实例化 / 历史恢复）

本轮只改验收脚本 `scripts/test-agent-graph-milestone.cjs`（新增 6.10–6.13 真实 Electron 桌面段 + 启动器失败取证），**未改产品代码、未新增/修改日志事件**；日志影响：不涉及业务日志路径。清单更新目的：登记这些路径已在真实桌面被实际执行并复核过，而不是只有服务级样本。

- 桌面段实际触发并复核的既有日志族：`agent.access.started/completed/failed/rejected/unknown`（`library.resource.*`、`node.library.*`、`history.*`、`graph.patch`、`node.execute`、`run.wait` 等操作）、`project.restore.started/checkpoint_created/completed`（恢复三段与检查点）、`library.materialization_completed/failed`（资源物化）、`media.buffer_import.started/completed/failed`（节点库/物化媒体复制）。`run.wait` 的终态复用 `agent.access.completed/failed`。
- 既有末尾诊断脱敏断言在最终 45 项里继续通过：`diagnostics JSONL exists without prompt/body/user-content leakage`。真实 JSONL 不含剧本文本、用户手工正文、F6 对话正文/会话标题/被拒消息，也不含本轮新增节点正文与配置。
- 音频族门禁段只走"缺依赖如实跳过"路径：speech/tts/voice-design 均在网关调用前返回，未产生下游请求事件；`run.wait` 终态为 failed、`error` 与执行器文案逐字一致（见 [30 号台账](local-agent-access/30-f7-desktop-segments.md)），`media.list` 前后不变。
- 测试夹具 `lifecycle.log`（`<dataDir>/lifecycle.log`，记录窗口/退出/powerMonitor/render-process-gone）只写临时数据目录，仅失败时复制到 `qa/` 证据目录；它是验收夹具、不是产品诊断事件，不进入 `diagnostics/` 审计与脱敏范围。
- 边界：付费供应商请求、安装包诊断包脱敏扫描、真实 MCP 客户端仍未验收；打开中的画布恢复只验证 `RESOURCE_BUSY/desktop-ownership` 拒绝路径（不产生假恢复日志）。

## 2026-11-08：F7 节点库通用化与历史/恢复

新增外部操作 13 项（node.library.compose/update/delete/get/search/insert、history.list/snapshot.create/snapshot.delete/restore.precheck/restore/recovery.precheck/recovery.resolve），全部沿用既有事件，**未新增事件类型**（新事件需登记 `src/shared/observability/events.ts`，不在本包范围）：

- 生命周期：复用 `agent.access.started/completed/failed/rejected/unknown`（operation/phase/code + trace/span），唯一终态由 dispatch 拥有，不在业务模块重复记终态。
- 历史恢复：复用 `project.restore.started / checkpoint_created / completed / failed / cancelled`，主进程携带 `agent.access` 的 trace/span 与 projectId；`history.recovery.resolve` 的 `use` 走同一 started→completed 配对，`discard` 复用 `cancelled`（语义=用户选择保留磁盘版本）。检查点保存失败、令牌拒绝、事实漂移、写入前失败均先记 `failed`/如实返回稳定错误码，不写假成功。
- 媒体：节点库实例化的媒体复制复用 `media.buffer_import.started/completed/failed`（仅 byteSize/mime/受控 mediaId/phase），失败不影响画布（准入前会补偿删除已复制媒体）。
- 脱敏：事件与错误 detail 不含条目名称、节点标题、正文、配置、提示词、聊天记录、绝对路径或快照 label；只含操作 ID、阶段、稳定错误码与受控 projectId/nodeId/mediaId/snapshotId。`history.snapshot.create` 不记录 snapshot 内容，`node.library.get` 的"详情"输出本身不含配置/正文。
- 已覆盖/未覆盖边界：外部恢复只在项目未在桌面打开时执行（打开中 `RESOURCE_BUSY/desktop-ownership`，不伪造恢复日志）；真实 Electron 桌面逐动作验收未做，日志样本来自服务级定向测试（11 项）与分析代码路径，本小节的"已覆盖"指代码路径与事件配对，不含真实桌面 JSONL 实测。详见 [F7 台账](local-agent-access/25-node-library-history-delivery.md)。

## 2026-11-07：P2 密钥库与指定设备导出

新增 `gateway.upstream.redirect_blocked`（携带凭据的请求遭遇 3xx 时发出，唯一终态语义=一次重定向拦截；无请求生命周期配对，attributes 仅含组件与原因码）。`model.discovery.started/failed`（discover 拉取模型列表，started/failed 配对；不含 URL、密钥与响应体）。

新增 `keys.credential.completed`（接收设备凭证导出）与 `keys.package.completed`（发放/导入，分事件）事件族，成功/失败/取消唯一终态，attributes 仅含包 ID、连接数、模型数、阶段、原因码与 16 位设备摘要；**明文 Key、连接密文、密码、完整端点路径不入事件**。密钥消费路径改为设备绑定密钥库（vault）短时解密（5 分钟 TTL，写/删/迁移/锁定/resume 即清），读取失败以稳定原因码（VAULT_ORIGIN_MISMATCH/VAULT_DECRYPT_FAILED）进入既有请求错误通道，不新增旁路日志。v1 供应商配置导出/导入按方案停用，其 provider.export.* 事件保留错误终态。定向：keypackage 7、vault 5、keycrypto 12、协议/服务/签发 36、真实 TPM 密钥包 e2e 8 场景（凭证导出→发放→导入→重导识别→错密码拒绝）；既有回归 106 项通过。边界：双实体机互测属 P0；裸 fetch 全量收口分期做。见[交付台账](security/02-P2-keystore-delivery.md)。

## 2026-12-16：L0 付费离线版启动门禁

`commercial-offline` 复用原授权检查、申请与激活事件族。进程尚未获准访问项目库或业务日志设施时，缺少合法生产根、发行配置冲突或付费目录无法使用，以独立的启动日志记录单个稳定原因码（`LICENSE_COMMERCIAL_CONFIG_INVALID` / `LICENSE_COMMERCIAL_STORAGE_UNAVAILABLE`），同时在应用中提示，日志失败不准入。付费发行版不把根、公钥、配置路径、私钥、设备详情、授权文件或业务内容写入该日志；签名合法但非普通使用者范围沿用激活失败码 `LICENSE_CAPABILITY_FORBIDDEN`。此覆盖仅说明 L0 启动边界，生产根托管、真实断网双机和正式安装包验收仍须单独记录。

## 2026-12-17：L3c 卖家端离线撤销台账

这是独立卖家工具，不暴露客户程序的 CLI / MCP 授权能力。操作员命令通过 stderr 发出开始和唯一终态 JSON，只含命令枚举、阶段、耗时和稳定失败码；无路径、UUID 清单、审批引用、密钥、请求或回执正文。stdout 是受控业务结果而非日志。按流核对台账，录入、冻结和外部根签名提交由同一 SQLite 事务保证；导出失败时查状态，待签重取、已签原字节重导，不凭诊断重发。仅在隔离目录验证日志拒写、脱敏、业务写失败、同流双进程和崩溃恢复；不代表真实生产签名或 Windows 验收。见[卖家操作说明](security/08-commercial-offline-lifecycle.md)。

## 2026-11-07：P1 单机授权（启动锁与发证）

新增授权域事件族 `license.check.started/completed/failed`（冷启动/resume/激活后复验，trigger 区分来源）、`license.activation.completed`（导入授权成功/失败，附原因码与耗时）、`license.policy.completed`（撤销策略应用/跳过，附序号）、`license.request.completed`（导出申请/导入挑战/导出证明，附原因码）、`license.guard.skipped`（开发/测试路径门禁未注入，debug 级留痕）。事件只含状态、原因码、trigger、序号与耗时；公钥、EK/AK 摘要、原始证明、设备码、签名文件内容、密码与 API Key 一律不入事件。授权存储与项目数据分离（`<dataDir>/security/`），日志拒写不改变授权判定。定向测试 54 项（协议 26/设备 7+真机 1/服务 15/签发 CLI 4/preload 契约 1）与真实 TPM 的 electron 端到端 4 场景（未授权仅授权窗且无 app.db、UI 全流程激活进业务、重启免输入、无授权冒烟被封闭）通过。边界：完整 TCG 证明链（EK 证书链 + MakeCredential/ActivateCredential/Certify）与双实体机互测属 P0 待办；签名安装包、ASAR 完整性与 App Control 属 P3，未在本包宣称。见[交付台账](security/01-P1-license-delivery.md)。

## 2026-11-06：提示词素材引用

桌面输入框根据真实连线识别和归一化有效素材引用。视频编号在现有执行器中解析，沿用原能力校验、请求与终态诊断，未解析编号保持原文。复用原有关联信息，不新增事件，也不记录提示词、节点名或素材路径。

## 2026-10-29：视频截取、取帧与模型验证修复（进行中）

截取新增产物流检查及首帧解码检查，失败由既有节点执行路径报告，不额外记录重复终态；新检查错误不包含媒体路径或 FFmpeg 原始输出。取帧预设为工作台状态修正，不新增事件。旧供应商同步避免重复更新相同密钥；不记录凭据。真实 FFmpeg 定向测试通过、桌面取帧与重启验证通过；视频检查失败的诊断事件配对、取消、脱敏扫描及完整门禁尚未全部验收，原有覆盖盲区保持。

状态机选择事件继续写入既有 pending 并由原执行器校验修订、记录终态；下拉选择不新增业务执行或日志。桌面已验证第二事件迁移与重载，未做本批诊断包脱敏扫描。

音色档案端口可达性只改变展示和布局，复用原有执行与产物事件。即梦参考音频增加提交前本地时长校验，采用仅能在远端提交前产生的专用错误码，让任务进入明确失败而非未知；不记录音频路径。即梦 P 图沿用图片请求与媒体入库事件，CLI 临时文件在 finally 清理；CLI 通用失败不向用户返回原始路径。短音频桌面拒绝、有效音频生成与音色端口真实连线通过；即梦 P 图及诊断包敏感数据扫描尚待验证。对话生图按能力允许即梦默认质量，复用既有请求和技能事件，定向测试与 2K 真实生图通过。

## 2026-12-28：旧供应商识图校验、工作台和主页

交互式 AI 对话允许已启用图片输入的模型直接发送带图消息。单项检测可选，发图不会自动建立验证证明。普通对话与 Pi 共用网关判定及原有 `model.request` 终态，供应商拒绝或空响应视为失败，图片请求不自动重试。AI 处理和受控媒体审核继续使用既有验证规则。GUI／CLI／MCP 复用相同执行逻辑，契约不变。协议回归覆盖未验证直发、图片数据、供应商拒绝、未启用和附件归属校验。

旧 HTTP 供应商显式保存时，若同一端点、同一协议的有效迁移连接缺少凭据引用，且模型由兼容面板管理、没有自定义请求头，则沿用现有保存事务和凭据库填补引用，验证仍需单独执行。启动扫描、改址、自定义路由和已有凭据不触发此补齐。GUI 与 CLI/MCP 继续复用供应商保存路径，Schema 不变。复用既有配置保存诊断，不记录凭据或请求头。隔离回归覆盖缺少引用、启动不补齐、端点不匹配、路由不匹配及补齐后仍待验证。

模型设置优化第一批将迁移配置读取覆盖到纯文本、带图对话和 Pi 请求。目录有自定义请求头时不复用旧连接能力记录，以免使用不同路由的证明。普通聊天和 Pi 的输出上限与流式模式通过最终请求夹具验证，真实供应商仍待单验。开始、提交前失败、响应完成和取消沿用网关既有事件，不新增凭据、请求头、正文和附件日志。CLI、MCP 与 GUI 复用相同网关及既有模型设置与验证操作，契约和存储格式不变。

追加隔离 Electron 验收，使用 QA 构建和本地 HTTP 夹具。通过真实桌面 IPC 保存连接、导入图片、完成单项验证。验证前聊天没有请求到达夹具，验证后普通对话、Pi 和桌面上传发送均完成。夹具核对实际请求的图片数据、非流式模式及 128 Token 上限。产物为 `qa/model-chat-desktop-result.json` 和 `qa/model-chat-desktop-result.png`。测试目录与窗口已清理。本轮未验证真实供应商账号。

旧 HTTP 连接的图片输入在原有 `model.request.started` 后核对迁移目录。仅在原编号未被目录占用、模型归属、启用状态、协议、端点和凭据一致时使用迁移目录的能力记录。原请求身份保持不变。普通聊天和 Pi 校验均复用原请求与节点失败终态，能力不足仍以 `CAPABILITY_UNAVAILABLE` 拒绝，不发请求、不重试，不记录地址、凭据、文件和正文。验证见 `test/chat-image-attachments.test.ts` 和 `test/cli-media-catalog.test.ts` 的离线夹具。未对用户账号发起付费验证。

品牌按钮复用 `returnToProjectList` 的离开保存和失败诊断。调色板显示全部可创建节点，打开旧项目不改写存档。外部全量重置沿用项目保存与外部操作台账，子集拒绝发生在写入前。测试见 `test/local-agent-diagnostics-visibility-access.test.ts`。悬浮尺寸无日志影响。

## 2026-12-28：对话空结果与附件预览

待发送和已发送的图片显示缩略图，复用媒体路径和悬停预览。固定输出已移除，旧项目读取时忽略固定字段并输出当前会话最新完成的回复，下次正常保存时清理字段。GUI／CLI／MCP 同步移除固定与解除操作，旧请求按现有 Schema 校验拒绝。此兼容调整移除了读取结果中的固定快照字段，保留回复与端口。复用既有配置变更与输出诊断。

可同时打开多个节点的对话悬浮窗。打开、置顶和关闭仅改变本地窗口状态，不创建执行或网络事件。节点标题双击恢复进入原编辑入口，重命名复用画布保存及既有外部图编辑操作。

双击悬浮窗当前会话标题进入编辑，GUI 与 `graph.patch` 的 `chat.session.rename` 共用名称校验和会话更新函数。保存沿用画布既有诊断，不记录名称、对话内容或其他项目数据。占用时禁用编辑，不影响其他已打开节点。

对话流结束但没有可见正文或生成图片时，以 `EMPTY_RESULT` 走既有 `model.request.failed` 和 `chat-error`，复用请求 ID、任务 ID 和节点运行记录，不再发成功终态。界面仅展示固定提示，不反显供应商原始响应。图片与文档沿用既有导入和抽取诊断。附件图标展示、视频本地临时对象 URL、窗口停靠、标题栏避让和技能入口调整不增加网络、项目文件或数据库写入，不记录文件名、路径、预览内容、对话正文或密钥。

验证见 `test/chat-image-attachments.test.ts` 和 `scripts/test-browser-chat-images.cjs`。使用本地响应夹具与项目内测试视频，覆盖图片请求构造、空流失败、工作台错误提示、附件悬停与键盘操作。未实测收费供应商，未核对用户原始请求。GUI、CLI、MCP 继续使用既有对话执行与配置契约，无新增业务操作、Schema 或存储格式。视频仅限本地预览，不进入模型请求。

## 2026-10-28：对话图片附件与文件导入

图片附件沿用媒体缓冲导入、项目媒体存储和对话请求链路。缓冲导入补充 `media.buffer_import.started/completed/failed`，同一 trace 记录输入校验或写入失败，成功只记录媒体 ID、类型和字节数；日志故障不影响业务结果，不记录文件名、路径、内容或用户消息。对话请求复用 `model.request.started/completed/failed/cancelled`，图片模型能力或归属检查失败经请求失败终态反馈，不记录图片内容。已有文档导入复用现有文档抽取及媒体导入诊断；未验证真实供应商或扫描 PDF 的识别。独立夹具覆盖模型验证、跨项目拒绝、真实多模态请求构造、附件持久化和日志失败脱敏；外部 Agent 对话执行仍未开放，未增加外部接口。

## 2026-10-28：对话生图上下文与 2K

显式生图将当前会话文本与摘要作为提示词的一部分，复用节点执行、图片网关请求和媒体落盘的既有开始及终态；请求失败事件补充完整提示词私有值脱敏，不记录对话正文。2K 通过原有模型能力表校验，旧配置兼容。对话 UI 布局不新增诊断事件。定向测试覆盖会话隔离、长度上限、2K 与失败/取消；真实供应商、收费请求和桌面打包尚未验证。外部 Agent 对话执行仍为未开放状态，无外部接口 Schema 或端口变更。

## 2026-10-25：P1 残余收口、Agent 本地目标扩展与技能目录包

提音/快速人声增强纳入真实 Electron 桌面验收（提音停止命中 `node.cancelled` 唯一终态；高质量分离在本机无 audio-separator 时验证稳定前置失败，不产生半成品）。视频任务轮询/取消的 `task.control.*` 事件改为运行中携带渲染器传入的真实运行根 trace（`videoTask/videoCancel` 可选 traceId），无 trace 的调用与启动恢复路径保持显式 `correlationMissing` 不补造；回归断言两种分支。裁剪/拆图/代码（单参数单输出）加入内部 Agent 可调度目标矩阵：准入沿用 command/lease/未知核对与唯一终态，输入校验拒绝非固定图片与类型不匹配，`portIdentity` 契约锁定含新增三类。技能目录包受控解析（路径穿越/绝对路径/嵌套/非 .md 拒绝、128 KiB 预算、内容寻址版本）不新增日志事件，沿用 skill.library 生命周期。定向：视频诊断 4、目标矩阵 5、命令账本 76、技能 15；全量 2575 通过/5 既有跳过。启动恢复的 correlationMissing 为登记的既有盲区（真实历史不可补造）。

本地媒体变换（裁剪/拆图/取帧/截取/提音/声音调整/人声分离）接入按 `projectId/nodeId` 的取消作用域：停止时终止 ffmpeg/audio-separator 子进程并在宫格拆分格子间回滚，新增 `media.transform.cancelled`（固定字段 projectId/nodeId/cancelled，无路径/正文）；节点取消仍由公共 `node.cancelled` 唯一终态承载，媒体执行器不重复记终态。诊断包 summary 未完成清单改为按 trace/span 身份配对（开始无唯一终态才列未完成，孤立终态单独标注，节点执行带 nodeId/runId），回归覆盖“总量互相抵消仍能定位未闭合流程”。correlationMissing 祖先关联只补真实可得的：生成来源保存携带运行根 traceId（ArtifactRecipe 可选字段）、MiniMax 语音克隆阶段事件透传 `TtsGenerateInput.traceId`；旧输入/读取失败仍显式标记缺失，不补造。状态机独立执行复用公共节点生命周期（node.started/input_validated/迁移 trace/输出校验/唯一终态），实例与历史只进项目 meta，不进诊断。定向：媒体取消 13、诊断存储 26（含新配对）、tts/gateway 关联 38、状态机 18 及 agent-flow 系列 88；真实 Electron 两阶段桌面验收（一致性/停止/回滚/重开/脱敏断言）通过；全量 2569 通过/5 既有跳过。见[交付台账](LOCAL_MEDIA_STOP_STATE_MACHINE_2026_10_24.md)。边界：本机终止不等于远端供应商任务取消；单格同步渲染不可中断（迟到资产由渲染器清理兜底）；物理掉电与高质量分离真机验收未做。

## 2026-10-24：本地L2–L4固定结果、恢复校验与诊断时间线

统一复用projectNodeOutputs决定document/run/pinned输出，复用node/workflow生命周期；历史恢复核对已迁移文档内容和连线，失败复用project.restore失败/回滚阶段；诊断时间线提示截断/坏行并保留有效事件，不新增日志正文或旁路。6文件90项定向与实际renderer链路通过，最终完整run-KjZcLF退出0（2541单元/5既有跳过、模型2项、浏览器/构建/全部桌面/R09），原目录90项定向和构建再过；[交付台账](LOCAL_L2_L4_DELIVERY_2026_10_24.md)保留首次失败与隔离复跑边界。不宣称物理掉电、供应商撤回或全类型全模式完成。

## 2026-10-24：AI 对话 / AI 处理的内容 Skill Agent

最终复验：完整 `qa/verification/run-WBxuqL/status.json` 退出 0，2529 单元通过/5 既有跳过、模型另 2、全部浏览器/构建/桌面专项通过。最终打包 exe 的上传→两类节点自动保存→新进程重开→真实 JSONL 校验通过，15 对 Skill 生命周期、私有正文/假密钥不入诊断，证据 `qa/skill-agent/packaged/`。本次未调用收费模型，不宣称真实供应商成功率或脚本技能支持。

共用版本化 Skill 库，安装/列表复用 `skill.library.started/completed/failed`；不重复记录业务终态。IPC 拒绝外部窗口与子框架。内容循环复用公共节点生命周期和每次模型请求的独立诊断上下文，trace 仅含技能数量、步数及固定阶段，不记录正文、资源、回复或原始异常。原对话生图继续走现有落盘/取消链路。17 项新增定向测试及相关49项通过，覆盖 immutable版本、依赖拒绝、资源自有键、自动修正、取消、生图兼容、日志脱敏/配对和 logger 故障。浏览器配置路径已通过；完整验证与真实环境边界见[交付记录](SKILL_AGENT_DELIVERY_2026_10_24.md)。不把 mocked 模型与 IPC 测试称为真实供应商/跨进程全链路验收。

## 2026-10-24：本地停止准入与取消反馈

公共运行器在占用检查、metadata与命令准入之后核对停止信号，节点测试在取得资源后核对停止；取消与迟到异常统一复用既有node/workflow取消终态，未开始节点时不补造节点生命周期。3文件28项定向与真实浏览器画布停止→编辑→再运行通过；诊断唯一终态和敏感样例排除有断言。完整run-lr4ynK退出1（参考视频重开超时），隔离复跑该场景通过；不将单项复跑当作整轮通过。后续共享run-yJHLvv中本包画布路径再次通过，整轮在另一聊天新增的Skill界面按钮定位超时后退出1（单元2529通过/5既有跳过）；本包不宣称整组全绿。不声称远端撤回或物理掉电验收，详见[本地功能台账](LOCAL_FUNCTION_DEVELOPMENT_2026_10_24.md)。

## 2026-10-24：外部接入A1.4首包查询

模型目录、资源库摘要检索、内部Agent任务基础状态和诊断健康复用main接入公共开始/唯一终态事件；不新增旁路logger，不记录目录/搜索词/正文/模型配置/incident明细。单测33项通过，包含新增查询分页、状态真实性、跨项目隔离、字段白名单和日志拒写；真实CLI/MCP与实际JSONL生命周期/脱敏闭环通过；完整`qa/verification/run-dRDuuy/`退出0（2504单元通过/5既有跳过、模型2项及全部既有桌面专项）。详见[查询台账](local-agent-access/08-a1-4-read-only-queries.md)。边界：无诊断包导出或通用节点/媒体任务控制，不宣称全链路覆盖。

## 2026-10-24 A1.2 复制与预检确认删除

project.clone/delete.precheck/delete 复用 main 公共接入的 agent.access.started 与唯一终态；删除新增失败阶段 delete-admission（确认缺失 IMPACT_CONFIRM_REQUIRED、令牌伪造/过期/事实漂移 IMPACT_TOKEN_INVALID），克隆占用/版本冲突沿用既有阶段。预检只读，无副作用终态之外的新事件；令牌 HMAC 绑定实例/目标/权威修订/影响摘要，密钥与令牌均不入诊断，事件仍只含 operation/phase/code 与安全关联 ID，不记录名称、路径或影响明细。定向 28/28 与源码真实桌面闭环（含克隆正文/名称脱敏的 JSONL 配对检查）通过；最终完整验证`qa/verification/run-ZfT4VL/`退出0（单元2499/5既有跳过），安装版打包闭环见`qa/local-agent-access/a12-package-manifest.json`，过程以[A1.2台账](local-agent-access/07-a1-2-clone-delete.md)为准。未覆盖：删除后 media/library_usages 孤儿行的级联清理（维持桌面硬删除共享现状）、HTTP、第三方 MCP 客户端。

## 2026-10-24 A1.1 桌面项目握手

project.open/update及活动rename/save/export继续复用main公共接入的agent.access.started与唯一终态；sender/frame/request/project/有效期校验失败、超时、renderer丢失、占用、版本与元数据竞争有稳定失败/unknown语义，桌面失败阶段desktop-handshake。renderer实际保存沿既有project.save事件，不重复外部终态；目前没有新增父span贯穿子保存，不宣称完整trace树。临时握手含请求名称但不入诊断，正式事件不含名称、正文、快照、路径、key或原始异常；logger拒写不影响业务，业务账本拒写仍阻断副作用。初轮28项定向与实际源码CLI/MCP/桌面闭环及JSONL配对/脱敏通过；最终完整验证`qa/verification/run-v3mcD2/`退出0，安装版打包闭环与入口哈希证据见`qa/local-agent-access/a11-package-manifest.json`，三轮收尾过程以[A1.1台账](local-agent-access/06-a1-1-desktop-projects.md)为准。未覆盖外部节点执行、HTTP、物理断电及第三方MCP客户端。

## 2026-10-24 本地外部 Agent A0+A1 最小纵向包

安全补充：文件监听不可用时发出失败专用 `project.watch.failed`，关联projectId和新trace/span，仅含固定 `phase=watch / code=WATCH_UNAVAILABLE`，不记录原始异常、路径或快照。失败后继续保留桌面占用，旧监听器迟到错误不能影响新监听器；三项定向验证通过。存在恢复副本时外部写/导出拒绝，并沿接入服务失败阶段记录；接入17项与监听3项联合通过。

接续补充：桌面首页关闭项目重命名复用版本化仓库事务，沿project.save.started/completed/failed记录operation=project-rename及实际graphVersion；活动画布名称更新仍保留原图版本，外部写入拒绝。导出读取权威索引名称，普通UI部分包告警语义保持。新增重命名IPC三项和既有保存IPC/接入定向37通过，相关导出/接入26通过。节点说明面板嵌套Escape修复只影响键盘浮层关闭，不改变业务/执行/存储，日志影响不涉及；原键盘断言及父层独立关闭验证通过。最终完整verify以交付台账为准。

新增 main 公共接入服务的 `agent.access.started/completed/failed/unknown/rejected`，以及server_ready/server_failed启动事件；共享事件白名单只允许operation/phase/code和安全关联ID。CLI/MCP共用服务，不直写业务日志/项目/数据库，不回显原始异常。重复幂等请求返回原回执，不再记第二业务终态。开始/终态覆盖新建、按版本重命名、保存、导出及只读查询；桌面/任务占用、版本冲突、缺失媒体、非法路径、过期/冲突key和未知结果有稳定阶段。日志写入失败不改变结果；账本写入失败则拒绝副作用。共享导出普通媒体真实路径校验沿UI现有transfer日志处理，外部由公共接入操作负责终态，无重复生命周期。

最终证据：`qa/verification/run-4kUMWv/status.json` 完整verify退出0，单元2484通过/5既有跳过、模型另2通过，类型/lint/日志及接入门禁、浏览器、构建和全部桌面专项通过。真实隔离Electron→CLI创建→MCP重命名→CLI保存/导出→桌面打开核对→重启回执通过；该run下本地接入report与实际JSONL验证每个started恰一终态、名称/正文/路径不进日志，logger故障另有定向覆盖。当前构建的独立Windows目录包同闭环通过，入口哈希/包内依赖见 `qa/local-agent-access/package-manifest.json`，未安装发布。边界：本包没有外部模型请求、节点运行、HTTP、在线flush或自动unknown核对；第三方MCP客户端/跨账户ACL/断电设备故障未验收。详见[交付与日志检查](local-agent-access/05-a0-a1-minimal-delivery.md)。

## 2026-10-23 Vidu 本机 CLI 供应商接入

本机复验补充：`run-awurJV` 完整 verify 退出 0；Q3/Q4 CLI 真实生成、下载与解码均通过（合计 34 积分），Q3 报价遗漏 transition 参数已在测试修正。生产日志实现不变。CLI 冒烟 mock 数据库，不证明应用媒体入库/画布重开/验证适配器的生产诊断全链路；真实超时和取消核对仍未验收。见 [验证记录](VIDU_VERIFICATION_2026_10_23.md)。下方“Q3 未做”为原交接历史状态。

Vidu 视频生成接入不新增业务事件、不旁路公共执行器：提交/轮询/取消/恢复/成片入库完全复用网关视频任务既有 `model.request.started/accepted`、`task.state_changed`、`task.poll_summary`、`task.failed`、`task.control.*`、`task.resume_*`、`media.download_*`、`media.persist_*` 生命周期；取消改为先用 Vidu 轮询核对远端事实再落终态，仍走 `task.control.*` 同 trace 配对，不产生第二终态。模型验证走 `ViduValidationAdapter` 独立 trace/span 的 `model.request.started/accepted/completed/failed`，失败标注 phase（validation-fixture/upload-submit/poll）。脱敏：CLI stdout 仅整段 JSON 解析且失败不返回原文、stderr 丢弃、输出超 2MB 即断，错误文案不含提示词/Token/签名 URL（`test/vidu-cli.test.ts` 覆盖）；Token 仅经 `VIDU_TOKEN` 环境变量传子进程，不进 argv 与日志。L06 日志门禁通过：新文件无裸 console、无 electron-log 直连、spawn 不触发 A18、验证适配器自带诊断接入。证据：契约单测 5/5、Q4 真实冒烟回执 `qa/vidu/live-20261023-q4/receipt.json`（任务 3521107143975243，积分 10423→10419）。边界：Q3（3.2 首尾帧）真实链路、真实超时/取消后的远端状态核对、视频节点真实路径人工验收未做，不得宣称全链路完成；完整状态见 [Handoff](HANDOFF_2026_10_23_VIDU_CLI_PROVIDER.md)。

## 2026-10-19 素材资产包生命周期（47 包）

资产包导入/导出公共 IPC 补 library.transfer.started/completed/cancelled/failed，独立 trace/span 与唯一终态；操作区分 import/export，失败/取消标明 dialog/repository 阶段，错误码为固定 IMPORT_FAILED/EXPORT_FAILED。取消不调用仓库，对话框异常转为受控失败 envelope；原仓库成功/失败结果保持，不新增重试或回滚假记录。固定模板不记录路径、资源ID列表或原异常；logger抛错不改变四类业务结果。新增14项与分类、SQLite/包往返、schema/gateway共53/53通过，Node类型/定向lint/日志门禁通过。尚未真实窗口端到端或设备故障组合验收，其他素材路径仍待逐项迁移。详情及日志模板见 [47 包](canvas-agent-flow/archive/47-library-package-transfer-diagnostics.md)。

## 2026-10-19 素材分类生命周期（46 包）

公共 listCategories/saveCategory IPC 新增 library.category.started/completed/failed，独立 trace/span、唯一终态；仅记录 operation=list/save，失败固定 phase=repository 与 READ_FAILED/SAVE_FAILED。原仓库调用、业务返回和错误提示保持；不记录分类名称/描述/ID/配置或原异常，logger 抛错不改变结果。7 项新增 IPC/service 序列化回归与原 SQLite 持久化、schema/gateway 回归共39/39通过，Node类型、定向lint和日志门禁通过。未验收真实界面点击、设备故障组合及仓库细分错误；其他素材操作仍按路径迁移。详见 [46 包与日志模板](canvas-agent-flow/archive/46-library-category-diagnostics.md)。

## 2026-10-19 诊断包会话环境（45 包）

导出 manifest 新增 sessions/omittedSessions，按范围内真实事件 sessionId 分离历史环境与当前导出环境；仅输出经过白名单和格式校验的版本、平台、架构、packaged/commit。历史记录缺失、损坏、身份不符或读取失败时标明环境未知，不套用当前版本、不阻断导出、不改写旧记录。128 会话上限及历史文件体积预检，避免任意路径与元信息扩散；不新增业务生命周期或补造 trace。实际跨会话 ZIP 四个条目与私密字段排除回归通过，4/4 定向；首次 run-Y3hsMu 遇沙箱 rename EPERM 后停止，正常环境完整源码门禁 run-E3y2A7 退出 0（193 文件/2393 通过/1 既有跳过，模型另 2、19 浏览器、生产构建及全部桌面路径通过）；真实关窗 7 场景、R09 四次 renderer 重开、10 对保存终态与脱敏通过。此前“bundle 未携带环境”的缺口由本包处理，字段完整性及旧记录无法追溯仍为边界。日志检查模板、实现与验证见 [45 包](canvas-agent-flow/archive/45-diagnostics-bundle-environment.md)。

## 2026-10-19 源码验证：接收回执与历史会话判定

renderer 的 `diagnosticsReporter.ts` 现在验证 diagnostics:event 的成功 envelope 与 accepted 整数范围，按未接收数计入 transport 丢弃；IPC 返回不可用、部分接收、异常回执不再伪装整批成功。沿用已有丢弃统计和关窗 drain bridge，无新事件/重复终态，不记录回执原文，不自动重发，日志失败不改变业务结果。main 的历史异常会话检测排除刚创建的当前 service.sessionId，仍识别历史未结束及损坏记录。

退出重写 session 状态时保留初始化的 env 版本/平台/Electron 快照，正常和不完整退出均覆盖；仅保留已有运行环境字段，不附加用户配置。新增2项回归，当前日志定向合计4文件50项通过。七场景真实窗口脚本接入 `verify:checks`；诊断 bundle manifest 尚未直接附环境快照，仍列为导出版本上下文的缺口，不能宣称所有导出包完整承载运行环境。

最终真实源码生产 main/preload + Vite renderer 隐藏窗口七场景通过：慢确认可正常结束；IPC拒绝、不可用、部分接收、超时和诊断写盘EIO保持 ended=false；全新目录不误报，历史未结束会话仍报警且原记录不改写。七场景环境信息、真实项目保存版本/正文保持、保存唯一终态与诊断脱敏通过。证据 `qa/verification/run-8BBmbb/qa/diagnostics-window-close/run-iqbyW3/results.json`；写盘EIO时transportDropped=0但会话正确标记不完整，不把IPC接收当作写盘成功。最终完整源码verify退出0（192文件2389通过/1既有跳过、模型另2，19浏览器及全部桌面夹具）；源码/构建/结果哈希见同目录`source-validation-manifest.json`。日志检查模板、失败尝试与完整边界见[源码验证记录](canvas-agent-flow/testing/SOURCE_VALIDATION_2026_10_19.md)。

边界：node 事件为明确标识的合成传输探针，不作为 Agent 执行事实；窗口专项不含 Agent 真实业务终态与诊断写盘失败组合，不关闭整个 LOG-06。源码门禁不替代中文IME人工检查、性能/设备条件、真实供应商或安装包验收。默认90分钟专项进行中，不提前签署REC-11。

## 2026-10-17 CFG-04 Agent 配置保存校验

异步项目保存、关窗同步保存与恢复副本保存在进入 `projects.repo` 前校验 Agent schema。拒绝时沿用唯一 `project.save.started` → `project.save.failed` 生命周期，阶段 `validate-agent-config` 与稳定错误码 `INVALID_AGENT_CONFIG` 进入事件白名单；不记录配置、具体越界值或用户正文，也不推进图版本。真实 SQLite/repository 的8个 Agent 数值边界、三个保存IPC入口、快照/派生图载荷及事件schema回归共37/37通过，拒绝路径无节点写入。诊断事件sink故障不改变保存结果的既有断言仍通过。日志和执行证据见 `qa/agent-comprehensive/run-20261017-cfg04-cfg06-current-v1/cfg04-focused-tests-electron-runtime.log` 与 `packaged-cfg06-recovery-results.json`。

## 2026-10-16 Agent 三轮讨论与修订不可变性验收补充

仅扩展 `desktop-electron.ts` 隔离验收入口（正常应用不导入），未修改业务执行器、IPC或事件SDK。沿用已有 Agent/model/project 生命周期配对与 `private-c3` 正文标记脱敏审计；不新增业务终态。当前源码构建后的三轮讨论在两进程桌面路径通过：决策4→4、工具预算3→3、处理器历史2→2，固定呈现及节点定义未变；新进程确认三条讨论记录仍在，旧任务快照/Skill与命令/回执哈希在修订和重开后保持。随后仅显式启动新修订产生两次新工具。证据位于 `qa/agent-comprehensive/run-20261016-203617/qa/agent-comprehensive-m04-reopen-facts/desktop/results.json`，17个模型生命周期记录及诊断脱敏通过。只覆盖确定性夹具，不代表独立人工业务验收、真实模型或全量日志链路完成；本轮不重跑历史90分钟压力。

## 2026-10-16 R09 时长压力运行器（44 包）

只改开发验收：复用原 task.control/media 事件，每批新进程校验配对与脱敏，八轮仓库故障由安全 phase 断言，真实保存 IPC 日志仍由独立 renderer 门禁负责。用户选定 90 分钟后，隔离运行检查点越过 5400 秒并继续到 6117.524 秒（3584 批/28672 轮）；检查点、任务/下载/锁数量、保留诊断与脱敏通过，最终离线恢复和三个新进程重开通过，证据见 `qa/r09-soak/run-JGSEXB/duration-policy-audit.json` 与 `manual-final-recovery.json`。原 7200 秒 runner 被强制中断，临时夹具清理未完成，不记作两小时通过。仅开发脚本默认时长和验收文档变化，正式业务事件 SDK/IPC 不变；真实保存 IPC 的逐项日志由独立 renderer 门禁负责。最终完整 run-R6OhUK 退出 0（2041 通过/1 既有跳过，模型另 2，17 浏览器/构建/26 桌面路径）；R09 四次 renderer 重开、10 对唯一保存终态及实际诊断脱敏通过。多小时/长驻 renderer/真实掉电/远端撤回边界保持，见 [44 包](canvas-agent-flow/archive/44-r09-duration-soak-runner.md)。

## 2026-10-16 R09 临时快照刷盘（43 包）

复用项目图 async/sync 与工作台保存生命周期及 trace/span，仓库仅增加安全错误阶段 `flush-tmp`，不重复写终态。底层原因码允许列表不变，三种 IPC 刷盘故障断言安全 `EIO` 与正文/路径排除；两文件 23 项及强杀 10 项定向通过。实际画布四种故障、四次重开、10/10 保存诊断逐操作配对及 JSONL 脱敏通过。完整门禁 `run-mEnwT0` 退出 0（2032 通过/1 既有跳过，模型另 2，17 浏览器/构建/26 桌面路径），见 [43 包](canvas-agent-flow/archive/43-r09-project-flush-barrier.md)。旧恢复关联缺失、设备掉电与目录元数据耐久边界保持。

## 2026-10-16 R09 有效备份保护与重复存储故障

图保存与工作台配置复用公共项目 IPC 的 `project.save` 生命周期；工作台原缺失的开始/终态已补齐。仓库存储失败携带安全 phase（read-snapshot/write-tmp/rotate-bak/promote-tmp/update-db）、backupUsed、rollbackFailed，IPC 发唯一终态；error=STORAGE_WRITE_FAILED，cause 只保留允许的系统码，排除原异常消息/路径/正文。实际画布最终 9/9 保存逐 trace/span 配对、三阶段失败、工作台失败与脱敏通过，日志 sink 故障不改变结果的 IPC 回归通过；36 轮/6 新进程公共视频核对夹具保持原任务和一次下载、最后离线恢复唯一媒体，强杀与丢记录不补造终态。完整 verify 退出 0（179 文件/2027 通过/1 既有跳过，模型另 2，17 浏览器/构建/26 桌面路径），1225 个旧 QA 文件无变化；最终证据与日志检查模板见 [42 包](canvas-agent-flow/archive/42-r09-local-reliability.md)。物理掉电、真实磁盘损坏/多小时压力、远端撤回与旧恢复 trace 缺失边界保持。

## 2026-10-16 验证运行器与证据隔离

本轮只修改开发测试脚本和文档，不改变正式节点执行、模型调用、项目保存或诊断 IPC；业务日志影响为“不涉及”。完整门禁的进程输出及退出码写入每次独立的 QA 目录，属于开发验收证据，不替代正式诊断事件。`npm run verify` 完整退出 0（176 文件/2007 通过/1 既有跳过，模型另 2，17 浏览器/构建/25 桌面路径）；原生命周期配对、恢复关联与脱敏断言均通过，25 份桌面报告脱敏均为 true。982 个旧 QA 文件 SHA-256 无变化，证据见[验证闭环包](canvas-agent-flow/archive/41-reproducible-verification.md)。R09/R11、四帧视频语义范围及旧恢复 trace 缺失边界保持。

## 2026-10-15 并行媒体调度、停止与恢复（首包已验收）

两路专业任务复用主控/专业/命令、公共 node/workflow、SDK model 与视频任务/媒体/资产/保存生命周期，各路 task/command 独立，主控收集串行。新增整批拒绝只记录安全码与 handoff 阶段，不记录分派目标、输入正文或完成标准。48 定向与两个流程的双进程桌面通过；4 POST started/accepted、2 下载和原任务接回，停止后的 unknown 占用保持。桌面扫描 desktop、同步 model、node/workflow 唯一终态及正文/Key/MP4 排除；异步视频完整终态/trace、既有 task/media 和 save correlationMissing 盲区保留。2026-10-16 最终完整 verify 退出码 0（1953 通过/1 既有跳过，模型另 2，17 浏览器/构建/21 桌面）。最新两 session：desktop 9/9、同步 model 13/13、command 20/20、node 11/11、workflow 11/11 唯一终态配对；save 39/39 仅总数。截图已人工查看，首次参考音频 setup 超时与原断言复核记录保留，详见 [37 包](canvas-agent-flow/archive/37-parallel-media-stop-recovery.md)。

## 2026-10-15 视频抽帧审核有界自动返工（首包已验收）

复用 agent.desktop/coordination/runtime、review/rework 阶段、command、node/workflow、model/task/media/save/asset 生命周期；新增视频返工意图/每轮单命令拒绝仅用安全枚举和 video-rework 阶段。冻结标准/反馈只进任务与有效供应商提示词，不进诊断。公共手动/命令/成果呈现工作流新增独立 span 并保留 parentSpanId，避免自动审核多次呈现复用父 span。216 定向及最终完整 verify 退出码 0（1940 通过/1 既有跳过，模型另 2；17 浏览器/构建/20 桌面）。最新两 session desktop 9/9、同步 model 15/15、command 23/23、node 13/13、workflow 13/13 唯一终态配对、恢复 trace 与实际正文/Key/媒体字节排除通过；2 次视频异步 POST 仍只有 started/accepted，不计完整请求终态，project.save 35/35 只计总数且 correlationMissing 盲区保持。验收夹具 fetch 已逐文件登记理由，未豁免生产路径。失败修复、日志模板自查与边界见 [36 包](canvas-agent-flow/archive/36-video-review-bounded-rework.md)。没有真实付费媒体/模型或完整媒体 trace 验收。

## 2026-10-15 视频抽帧画面审核（首包已验收）

复用正式审核 agent.desktop、SDK model.request、公共 node/workflow、固定资产与保存生命周期，不逐帧记重复事件。新增 FLOW_VIDEO_REVIEW_* 安全失败，正式 IPC 终态保持 phase=review，内部采样错误阶段为 video-review-samples；FFmpeg stderr、规则/反馈、路径、JPEG/Data URL、原始响应与凭据排除，桌面扫描新增 JPEG 与 MP4 前缀。18 定向及最终完整 verify 退出码 0（1923 通过/1 既有跳过，模型另 2；17 浏览器/构建/19 桌面）。最新两 session 的 desktop 3/3、model 6/6、command 11/11、node 4/4、workflow 4/4 唯一终态配对和实际脱敏通过；project.save 16/16 仅总数，其既有 correlationMissing 不宣称逐保存配对。首轮隐藏 renderer 退出丢缓冲的夹具问题及修复、日志模板自查和边界见 [35 包](canvas-agent-flow/archive/35-sampled-video-review.md)。供应商视觉决策为隔离协议夹具，无付费模型请求；不外推全视频/音轨理解、远端取消或完整媒体 trace 树。

## 2026-10-15 单路参考音频（首包已验收）

复用 Agent/协调/命令/公共节点、模型、任务、媒体/资产/保存及 project.transfer 生命周期；新增 ASSET_AUDIO_CHANGED/audio-integrity 安全失败码。固定音频实际文件与编码字节、原任务列表和项目包摘要校验不新增重复终态。日志模板自查、验证证据及未覆盖边界见 [音频参考包](canvas-agent-flow/archive/34-video-audio-reference-adapter.md)，141 定向及完整 verify 退出码 0（1914 通过/1 既有跳过，模型另 2，17 浏览器/构建/18 桌面）；最新两个 session 的 desktop 6/6、coordination 2/2、transfer 2/2、asset 7/7、command 13/13 配对与实际脱敏通过；8 个同步模型请求按 requestId 配对，既有视频异步 POST 仅 started/accepted，后续 task/media 承载结果，完整请求终态/trace 树盲区保持；不外推付费媒体、远端撤回、完整媒体 trace 树或音频导入强杀。

## 2026-10-15 固定媒体项目包

固定图片/视频的导出验证、临时导入验证、身份与引用重映射及事务回滚复用项目 IPC 的 project.transfer.started/committed/failed 和公共打开/保存事件，不重复终态。新增三个媒体/预览受控错误码，保留 validation-or-transaction 阶段，不记录包内容、文件路径、媒体字节、提示词或凭据。28 定向（含真实 SQLite 写入失败回滚）及完整 verify 退出码 0（1895 通过/1 既有跳过，模型另 2，17 浏览器/构建/17 桌面）；正式 IPC 双进程导入 6 版本与预览通过。最终实际诊断 desktop 6/6、coordination 2/2、transfer 2/2 唯一终态配对及正文/Key/图片/视频内容排除通过，证据见 [33 包交接](canvas-agent-flow/archive/33-fixed-media-project-transfer.md)。旧无摘要视频无法证明历史内容未变；导入中强杀、掉电、超大包流式化与完整媒体 trace 树未验证。

## 2026-10-15 Agent 单路视频运动参考

普通 video-asset 固定媒体摘要、一路视频参考授权、异步编码字节校验及原任务视频列表匹配复用既有 Agent/协调/命令/节点、任务控制、模型、媒体、资产和保存生命周期；不新增重复终态。视频完整性失败 ASSET_VIDEO_CHANGED/video-integrity，安全 IPC 不带文件内容/路径。92 定向及完整 verify 退出码 0（1883 通过/1 既有跳过，模型另 2，17 浏览器/构建/16 桌面）；真实隐藏 Electron 两进程 1 POST/1 下载/1 任务，实际脱敏/恢复关联与固定成果原生预览通过；完整门禁及独立日志扫描以 [32 包交接](canvas-agent-flow/archive/32-video-motion-reference-adapter.md) 为准。供应商/SDK 为合成夹具，无付费媒体；未外推音频/多路视频/视觉审核、真实撤回或全媒体 trace 覆盖。

## 2026-10-15 Agent 视频有序图片参考（首包已验收）

reference 模式复用 video v7/公共 executor/command/task，逐张固定版本、来源与编码字节验证，恢复比较有序参考列表；模型能力不支持或超量拒绝。复用 agent.desktop/coordination、command.operation、node、model.request、task、media/asset/save 事件，不新增重复终态。阶段 input/video-input/saved-input/image-integrity 保留稳定原因；图片、Data URL/Base64、提示词、路径、Key 和原始响应不记录。

83 定向通过；不同编码三图实际隐藏 Electron 双进程通过（1 POST/1 下载/1 视频任务/9 次合成 SDK 决策、固定预览/指针与诊断脱敏，开始/唯一终态和恢复关联通过）。完整 verify 串行退出码 0：171 文件/1874 通过/1 既有跳过，模型另 2，17 浏览器/构建/15 桌面通过。证据 qa/agent-reference-20261015/verify.log 和 qa/agent-video-reference-20261015/desktop/results.json。日志模板和边界见 [图片参考包](canvas-agent-flow/archive/31-video-reference-images-adapter.md)。供应商/SDK 为隔离夹具，无付费媒体或真实计费/撤回验收；视频/音频参考、视频审核和并行不在本包。

## 2026-10-15 Agent 首尾帧双图适配

复用 Agent/协调/命令/公共节点、模型请求、任务控制、媒体/资产/保存生命周期；有序双来源校验和两张实际编码字节校验不重复记录终态。失败沿 input/video-input/revision、image-integrity 与原 gateway 诊断，稳定错误码不带图片、提示词、摘要全文或路径。真实隐藏 Electron 两进程 unknown/重开/明确继续通过，1 POST/1 下载/1 视频任务；实际生命周期配对、恢复关联及 private-c3/假 Key/Data URL/PNG Base64 排除通过。最终完整 verify 退出码 0：1867 项通过、1 既有跳过，模型另 2，日志门禁、17 浏览器、构建及 14 组桌面全部通过；证据与此前失败记录见 [30 包交接](canvas-agent-flow/archive/30-video-first-last-frame-adapter.md)。供应商和 SDK 为合成夹具，不代表真实计费/撤回或所有媒体 trace 覆盖。

## 2026-10-15 最终源码同步验收

26–29 包随 [总 handoff](canvas-agent-flow/archive/HANDOFF_2026_10_15_VIDEO_AGENT_SYNC.md) 同步。最终完整 verify 退出码 0：1857 项通过、1 项既有跳过，模型另 2；日志门禁与全部桌面生命周期/脱敏扫描通过。首帧报告 1 POST/1 下载/1 视频任务、固定图片与视频原生交互通过；测试排除 Data URL/PNG Base64/假 Key/提示词。供应商和 SDK 决策仍为隔离夹具，无付费媒体；下方分包是当时记录，不扩大为真实计费或全媒体日志验收。

## 2026-10-15 Agent 首帧图片适配

复用 Agent/协调/命令/公共节点、模型请求、task.control、媒体/固定版本/保存生命周期；图片摘要辅助函数不重复记终态，固定输入/版本读取失败沿既有 input、saved-input 与资产 IPC 诊断。新增图片项目边界、索引/内容摘要与发出字节校验，失败稳定代码不带路径/正文；桌面脱敏扫描额外排除 Data URL 与 PNG Base64。实际 unknown/跨进程接回、原生图片/视频预览和完整门禁见 [29 包交接](canvas-agent-flow/archive/29-video-first-frame-adapter.md)。供应商及 SDK 决策为隔离夹具，无付费媒体；不宣称视觉审核或全部媒体调度完成。

## 2026-10-15 Agent 文生视频适配

复用命令/Agent/协调/模型/公共节点、视频 task.control、下载/媒体、固定版本与保存生命周期；绑定的 command/run/task/版本 ID 用于事实核对，未知结果不依据日志释放。双进程实际诊断扫描开始/唯一终态、恢复关联及假 Key/材料排除，SDK 与供应商为隔离协议夹具，真实视频字节不入诊断。停止传播沿公共 cancel/control，测试本地 media:// 传输职责已登记 allowlist；不豁免秘密/裸 console 或生产独立网络路径。定向 83 项、固定预览实际指针验收、完整门禁及支持/未支持范围见 [视频 Agent 交接](canvas-agent-flow/archive/28-video-agent-adapter.md)。未宣称真实计费、视频内容审核、同步 Agent 远端取消或全媒体调度完成。

## 2026-10-14 C4 组合故障验收

复用 task.control、media.download/media.persist；恢复停止失败保留稳定 VIDEO_MATERIALIZATION_STOPPED 原因，不记录私有异常。六条组合场景验证逐 trace/span control 唯一终态、强杀只留下预期的 control/persist 未完成开始、下载配对及假 Key/正文/签名/字节/路径排除；logger 失败仍能提交原成果。项目仓库测试不伪造保存事件，四类真实 renderer 复验负责公共保存生命周期和脱敏。六文件 74 项定向及完整门禁见 [27 包验收](canvas-agent-flow/archive/27-c4-combined-failure-acceptance.md)，失败复现保留。边界：非真实供应商、非视频 UI 全链路、非完整竞争 trace 树或物理掉电验收。

## 2026-10-14 多进程恢复竞争

项目保存与视频物化/核对复用公共 project.save、task.control、下载及 media.persist；process-lock 只负责 SQLite 所有权，不重复终态、不记录 resource/令牌/PID/路径。占用核对保留任务事实，强杀不补造终态。15 项独立进程竞争检查及六文件 73 项回归通过，覆盖旧锁双竞争、死亡/存活/不确定身份、迟到令牌、停止与迁移。原诊断/脱敏与 logger 故障复验、完整门禁见 [26 包接续](canvas-agent-flow/archive/26-c4-recovery-contention.md)。不证明完整竞争 trace 树、掉电或真实供应商取消；历史条目中的跨进程未覆盖为当时状态。

## 2026-10-14 视频成果强杀恢复

finalizeVideo 复用下载及 media.persist 开始/唯一终态；可信本地回执离线核对新增复用 media.persist 生命周期，同 task/新核对 trace，仅稳定 operation/ID/MIME。SHA-256、字节、路径/源 URL/Key 不进入诊断。强杀 worker 验证恢复终态配对和私有字节排除；原 logger 故障不改变结果测试继续通过。新增 14 真实强杀/冲突，最终七文件 85 定向通过，证据及完整门禁见 [接续记录](canvas-agent-flow/archive/25-c4-video-materialization-recovery.md)。不补造强杀终态，不把日志作为恢复事实；跨进程并发、掉电/长期故障与真实供应商仍未覆盖。

完整 verify 最终串行通过（167 文件/1812 项/1 既有跳过，模型另 2，日志门禁、17 浏览器、构建与 11 组隐藏桌面）；后增引用/输入绑定和核对 span 另通过 85 定向，完整运行与增量边界分开见该记录。

## 2026-10-14 供应商核对本地接续

video.ts/controlVideoTask 新增 task.control.started/completed，同 trace/task，固定 operation/state，无正文/Key/URL。video-task-control.ts 仅有界协议 GET，生命周期由调用者负责；allowlist 登记理由，不豁免日志敏感信息。47 定向（新增 27）含真实本地 HTTP + SQLite 的唯一配对、脱敏、logger 故障不改变结果通过。unknown 只完成核对操作，不代表业务成功。停止持久/迟到保护、连接/凭据/ID 拒绝及占用保持见 [接续记录](canvas-agent-flow/archive/24-c4-supplier-reconciliation.md)。真实远端撤回/计费、跨进程物化幂等、掉电/长期故障仍未覆盖，不能宣称全部 C4 完成。完整/增量门禁证据以接续记录为准。

本包分段 verify 全阶段通过：首轮 166 文件/1795 项/1 既有跳过及模型另 2，日志职责登记后日志门禁、17 浏览器、生产构建及 11 组隐藏桌面通过；最终后增边界/恢复诊断修正另复验 47 定向及两端类型。首轮日志门禁失败记录保留，不能宣称该轮完整串行通过。

## 2026-10-14 源码同步最终门禁

GLM/C3.3/C4 本批完整 verify 最终串行通过（164 文件、1763 通过、1 既有跳过，模型另 2；日志门禁、17 浏览器、构建与 11 组隐藏桌面），renderer 保存崩溃四组另过独立门禁。证据 qa/c4-import-renderer-20261014/release-verify.log 与 desktop-fixed.log。此项更新先前“分段通过/本轮未重跑全量”的历史状态；未覆盖的 main 保存轮转、物理掉电、供应商查询及媒体/并行保持，不外推全链路。发布交接见 [本次 handoff](canvas-agent-flow/archive/HANDOFF_2026_10_14_C4_RELEASE.md)。

## 2026-10-14 C4 导入强杀与 renderer 保存中断

启动检查新增 workspace.recovery started/completed/failed，同 trace/span，只记恢复导入/未入库目录/缺文件项目/未处理临时项数量及固定失败 code/phase。替换含绝对路径的旧 health 对象日志。未入库目录保留不自动导入；恢复目录受阻不阻断启动。health 单元验证唯一终态、私有路径排除与 logger 抛错不改变结果。

导入与保存继续复用公共 IPC/仓库事件。29 定向、两端类型、文件 lint、日志门禁和构建通过；四组真实 renderer 崩溃/重开/继续保存通过，实际保存开始/终态分别 2/2、3/3、3/3、3/3，正文排除且零模型请求。证据及日志模板自查见 [C4 导入与 renderer](canvas-agent-flow/archive/22-c4-import-renderer-recovery.md)。本轮未重跑全量 verify，不外推物理掉电、main 轮转强杀、供应商查询或完整崩溃日志时间线。

## 2026-10-14 C4 强杀与断网故障矩阵

本批仅新增测试与交接文档，不修改生产执行/请求/保存/诊断路径。真实强杀和本地接受后断网复用 FlowCommandLedger、FlowAssetStore 与 createLedgerToolPort；公共 command.operation、command.recovered、agent.desktop/coordination 的日志职责及首批真实桌面脱敏证据保持。测试 worker 不伪造业务日志或崩溃终态，不把日志当恢复权威。

12 项新增故障案例及相关 61 定向两轮通过，最终证据 qa/c4-fault-matrix-20261014/verified.log；文件 lint、日志旁路门禁通过。输出仅含固定边界、状态、原因、计数与引用，私有材料/Key/原始错误不输出；临时数据、服务与子进程清理。实际物理掉电、完整 renderer 故障/崩溃日志时间线、供应商查询/撤回、导入目录强杀及媒体/并行仍未验证，不能称全链路完成。日志模板自查见 [故障矩阵](canvas-agent-flow/archive/21-c4-crash-network-matrix.md#验证与日志自查)。

## 2026-10-14 GLM 模型接入

- 范围：官方 GLM-5.3/Flash SDK 请求参数策略、目录能力验证预算和新建 Flow 的本地默认模型绑定；交付与证据见 `docs/canvas-agent-flow/archive/18-glm-model-switch.md`。
- 复用：`model.request` 开始/唯一终态，能力验证 `configuration.validation_completed/failed`；新建配置仍沿公共画布保存。默认绑定读取异常经 `project.canvas_failed / model-defaults` 记录，不记录绑定全文或个人配置。
- 实证：两个模型的生产 SDK 强制工具与回执往返通过，4 次请求开始/终态配对；诊断扫描无密钥及合成正文。目录文本/Flash 识图验证通过，个人密钥加密落盘；QA 证据没有数据库或凭据。
- 补验：GLM-5.3 讨论/建图/审核三个实际 SDK 操作通过，另 3 次开始/终态配对且敏感正文/密钥扫描为零；1716 单元、模型另 2 项、日志门禁、17 浏览器、构建及七组隐藏 Electron 按交接记录分段通过。参数装饰器的公共生命周期委托登记在日志允许清单，不新增重复请求终态。
- 定向覆盖：其他供应商/模型不受影响、显式推理强度和原 token/AbortSignal 保留、transport 失败不重试、空正文不能通过 GLM 能力验证、新建默认与已有显式模型隔离。
- 边界：没有完整 GLM 任务/建图/协调/审核返工 E2E、真实远端取消、视频/文件或媒体调度验收；公共 logger 故障隔离沿既有门禁，不将局部接入称为全链路完成。

## 2026-10-12 Agent Flow C0 隔离实验

- 范围：`src/main/agent-flow/c0/` 的 checkpoint、命令回执、LangGraph 循环和单步 SDK 模型适配；`c0-electron.ts` 是独立 opt-in 实验入口，不启动产品数据库或注册生产节点。
- 事件：`agent.c0.started/resumed/waiting/completed/failed`、`bridge_dispatch/command_completed/command_unknown/command_blocked/command_replayed`、`checkpoint_saved/storage_failed`；恢复用新 trace 关联 resumesTraceId。模型复用 `model.request.started/first_chunk/completed/failed/cancelled`，SDK 不内置执行工具或重复记录业务节点终态。
- 关联：projectId/nodeId/taskId/traceId，命令事件显式 commandId/targetNodeId；phase 与稳定 code。只记录阶段、ID 和状态，不输出 checkpoint、命令输入、工具输出、模型正文或原始异常。
- 已验证：`test/agent-flow-c0.test.ts` 16 例覆盖持久等待/重开、命令重复/超时/结果未知、checkpoint 拒写及批写事务、完成回执拒写、范围/版本冲突、日志失败不改结果，以及私有输入/输出不进诊断。隐藏 Electron 双进程实验实测 phase=pause/resume、副作用次数 1，事件落盘到隔离目录并复制本地 `qa/canvas-agent-flow/C0/diagnostics/`。
- 状态：实验范围已验证，产品链路未接入。未覆盖：真实模型工具能力与取消、生产 renderer executor 对等、正式任务恢复、Skill/资产/审核节点、项目导入导出。不能据此宣称 Agent Flow 全链路日志完成；后续分别在 C1–C4 随功能登记。

2026-10-06 节点指针审查：公共卡片路由只修改选中、拖动及输入编辑焦点，复用 tldraw 原有分组/修饰键/撤销与项目保存链路。不新增模型、文件或数据库请求，不记录点击位置、输入值或逐次指针业务日志。实际按钮、端口、裁剪及滑块继续使用已有业务回调；日志路径保持原样。按节点内部区域和输入框实测选中、坐标变化、双击及退出编辑，修复旧验收只点击卡片角落的盲区。

2026-10-06 对话生图技能：自动工具调用增加 `skill.execution.started/completed/failed`，沿用 trace/run/node 关联并建立子 span；提示词作为私有值脱敏，工具异常向上传递前也脱敏。显式生图复用公共节点生命周期、capability/result 阶段及已有 image 网关请求与媒体落盘事件，不重复节点终态。下载复用 batchExport，增加 `media.export_started/completed/failed/cancelled`，仅记录项目、数量和状态，旧 UI 调用没有完整 trace 时沿用关联缺失标记。附件保存在既有节点快照，保存与导入导出复用现有项目/媒体诊断。界面预览和静态分辨率切换不新增业务日志。验收范围与取消边界见 [对话生图规范](./CHAT_IMAGE_SKILL_SPEC.md)。

这是开发与审查用的持续维护清单，不是运行时生成的覆盖统计。依据[日志规范](../LOGGING_SPEC.md)。

状态：`基础`=有公共阶段或零散日志；`部分`=有专门诊断但缺全链路；`待接入`=目标结构化事件尚无充分证据；`已验收`=提供运行/测试证据后才可使用。源码审阅不等于行为测试通过。

核查日期：2026-10-04（L01–L06 实施轮，基于 5085dc8 工作区）。“已验收”仅覆盖有自动化测试证据的路径；
未列出的失败场景与真机验收边界见每行“待补内容”，不得整行虚报完成。

| 业务域             | 已有入口/证据                                                                                                                                                                                                                 | 状态   | 待补内容                                                         | 实施责任与任务           |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------- | ------------------------ |
| 公共节点执行       | shared/observability schema v1+注册表；executor.ts 注入 traceId/nodeExecutionId、node.started/唯一终态事件；test/observability/executor-events.test.ts（A01/A02/A15）                                                         | 已验收 | runNodeTest 仍不产生运行记录（有意，登记为不涉及）               | 执行器维护者，L01        |
| 流程/迭代          | workflow.started/waiting/completed/failed/cancelled 事件；迭代批次 batchId/itemId 随节点事件携带；run-index.ts                                                                                                                        | 已验收 | item 级部分失败聚合事件（A10 的 100 项基线未跑）                 | 流程维护者，L04          |
| AI对话/AI处理      | main/gateway/chat.ts 发 model.request.started/first_chunk/completed/failed/cancelled；执行器传 requestId+capability 阶段；test/observability/gateway-chain.test.ts（A04/A05/A06）                                             | 已验收 | 真机流式验收未跑（pnpm model:smoke:text 待记录）                 | 文本网关维护者，L03      |
| 生图/图像编辑      | main/gateway/image.ts 入口 started/completed/failed + TOAPIS accepted/task.state_changed/poll_summary/download/persist 分阶段；gateway-chain.test.ts（A04/A07）                                                               | 已验收 | openai-images/openrouter 驱动只有入口级事件；真机未跑            | 图像网关维护者，L03/L04  |
| 长视频             | main/gateway/video.ts 提交/accepted/state_changed/poll_summary/下载/入库/恢复全链事件；429 attempt_failed+retry_scheduled（同 requestId 递增 attempt）；video-diagnostics.test.ts（A03/A09）                                  | 已验收 | MiniMax 适配真机验收未跑；恢复决策 drift 场景未专项测试          | 视频任务维护者，L04      |
| 语音克隆           | main/media/tts-transform.ts report() 改走统一事件（node.stage+phase，私有值脱敏透传）                                                                                                                                         | 已验收 | 独立失败注入测试未建（复用 gateway-events 脱敏测试）             | 音频维护者，L04          |
| 通用配音/音色设计  | AudioGenerateInput 已带 diagnostics 上下文字段；gateway 入口级事件未接入                                                                                                                                                      | 基础   | speech/voice 网关入口事件 + 执行器阶段                           | 音频维护者，L04 待办     |
| 本地媒体与导演输出 | 公共执行器终态事件已覆盖失败；media.repo 写盘失败经 node.failed 传播                                                                                                                                                          | 基础   | 外部进程退出码/信号专项事件                                      | 媒体维护者，L04 待办     |
| 去气口（静音/VAD 剪辑） | 执行器复用公共节点生命周期；main/ipc/media.ipc.ts 记 media.silence_trim.started/completed/failed（engine/gapCount/removedMs，无路径与音频内容）；silenceTrim handler 走 runCancellableTransform，VAD 循环轮询取消作用域 | 基础 | VAD 推理耗时/帧统计未进诊断字段；打包环境模型缺失路径未专项验收 | 媒体维护者，L04 待办 |
| 时间线合成 | 执行器 shared/engine/executors/timeline.ts 记录 input/execution/result 阶段（只含轨道数、片段数、时长、画布尺寸，无路径/文件名/正文）；media.ipc timelineCompose 走 runCancellableTransform，停止时终止 ffmpeg 子进程并返回 MEDIA_TRANSFORM_CANCELLED；失败经 node.failed 传播，成员素材缺失返回稳定 reason | 基础 | prepare/render/mux 逐阶段事件未接（主进程合成内部无诊断事件）；跨盘临时目录清理失败只吞掉不记录 | 媒体维护者，L04 待办 |
| 本地 IndexTTS 语音 | 执行器 shared/engine/executors/speech.ts 的本地分支记录 request/result 阶段（只记通道与字符数，**不记朗读正文与参考音频路径**）；media.ipc indexttsSynthesize 走 runCancellableTransform，停止时 Windows taskkill 终止推理进程；探测失败返回可操作 reason，经 node.failed 传播 | 基础 | 推理进程退出码/显存不足未做专项事件；首字节耗时未进诊断字段 | 音频维护者，L04 待办 |
| 代码Worker         | 执行器公共终态事件覆盖超时/异常；源码禁记由白名单序列化保证                                                                                                                                                                   | 基础   | worker 退出码专项事件                                            | Worker维护者，L04 待办   |
| 项目保存/冲突/恢复 | main/ipc/project.ipc.ts 的异步保存、关窗同步保存、恢复副本保存/正式恢复均发 project.save.started 与同 trace/span 唯一 completed/conflict/failed；导入导出沿 transfer.started/validated/committed/failed | 已验收 | 完整磁盘/物理掉电仍需独立故障验收 | 持久化维护者，L04        |
| 项目导入导出       | 同上 transfer.* 事件（导出/导入）                                                                                                                                                                                             | 已验收 | 结构导出已有 transfer 事件（旧清单未更新）；完整路径验收仍按实际证据                                    | 持久化维护者，L04 待办   |
| 素材库             | main/ipc/library.ipc.ts：revision_published/materialization_completed/failed/mutation_failed                                                                                                                                  | 已验收 | 分类 list/save 生命周期已由46包定向验收；其他素材变更路径仍待逐项迁移                                             | 素材库维护者，L04        |
| 模型连接/能力验证  | main/ipc/models.ipc.ts validate 与 validateAgentToolCalling：配置验证开始/完成/失败（connectionId/modelId）；Agent结构化工具验证复用 model.request 唯一终态和脱敏字段；保存可用性绑定模型/连接能力修订号并在配置变化后失效 | 已验收 | 迁移 migration_* 事件未接                                        | 模型目录维护者，L04 待办 |
| 应用生命周期       | main/index.ts：session_started/ended/previous_session_unclean/process_exited（render-process-gone）；窗口关闭前等待 renderer IPC drain，再在共享≤2s截止时间内排空 main 队列；仅最后窗口消耗应用退出预算；任一上游丢失、超时或写盘失败均保留 ended=false；service 与 renderer drain 单测见 diagnostics-storage.test.ts、renderer-shutdown.test.ts | 已验收 | 源码真实隐藏窗口慢确认/IPC拒绝/不可用/部分接收/超时已验收；Agent业务终态+诊断写盘失败组合未验收；主进程自身崩溃（crash dump）事件未接 | 桌面底座维护者，L02/L04  |
| 日志文件/独立事件  | src/main/diagnostics：有界队列(2048/8MiB+128关键预留)、session 分片 JSONL（按天/10MiB 轮转）、14d/200MiB/错误配额 20MiB/硬上限 256MiB 保留、健康计数+事件环；diagnostics-storage.test.ts（A12/A13/A14）                       | 已验收 | 慢盘时延专项未测（注入为拒写/满盘）                              | 诊断底座维护者，L02      |
| 查询/导出          | diagnostics:query/health/export-bundle IPC；RunsPanel 流程时间线+导出诊断包；导出 manifest/events/summary/coverage、25MiB 截断、原子写、二次脱敏（diagnostics-storage.test.ts L05 用例）                                      | 已验收 | 项目保存/恢复范围的导出入口未单列                                | 诊断UI维护者，L05        |
| 自动日志门禁       | scripts/check-logging-bypass.mjs（增量 console/electron-log 旁路 + 新文件网络调用缺诊断接入）；scripts/logging-allowlist.json；test/observability/logging-gate.test.ts（A17/A18）；npm run verify 与 CI 已接入 verify:logging | 已验收 | 变更影响声明（logging-impact 机器可读匹配）未建，靠门禁规则兜底  | 工程门禁维护者，L06      |

路径缩写分别相对src/renderer/src、src/shared或src/main；正式修改记录应给出具体文件和函数。

## 每次变更如何更新

### 2026-10-05 节点呈现 v1.2

- 受影响路径：`canvas/NodeCardView.tsx` 自动高度、旧尺寸夹取与恢复自动；`canvas/NodeCardShape.tsx` 手动缩放。仅改变 `props.h`、`meta.nodeHeightMode`、`meta.nodeOriginalHeight`，原正文、媒体、运行结果及业务配置不变。
- 持久化复用既有项目文档保存/恢复链路与项目保存诊断阶段。未新增文件、数据库、网络或模型调用；导入、生成、配置操作复用原回调与公共执行器，不重复登记终态。
- 验证：浏览器门禁验证 900px 旧尺寸迁移到 440px、保留原值 900、手动模式及正文经文档快照恢复保持不变；全量保存协调、项目同步、快照修复、执行和日志门禁继续执行。
- 脱敏：几何变化不记录正文、回复、媒体路径或密钥。当前未新增逐次拖拽遥测事件，避免高频噪声；未逐一打开用户真实历史项目，保留既有项目恢复覆盖边界。

### 2026-10-04 T10/T11 独立来源与复用

来源保存由 media IPC 发 artifact.recipe_started/saved/failed/read_failed，只记项目/节点/运行关联，不输出私人配方内容；缺少根 trace 时标记 correlationMissing。来源 JSON 与完整提示词只进项目数据库和用户项目包，诊断导出仍只读脱敏事件。
复用文件预检发 library.reuse_preview，记录结果及缺文件数，后续复用既有物化/保存和补偿记录。纯提示词预览不记录用户输入；创建取消发生在物化之前。
验证：recipe-provenance、transfer.integration、library-insert 与浏览器路径验证通过；verify:logging 通过。真机事件落盘、资源复制后的配方传播尚未实现；主进程关闭窗口时来源保存仍待专项验证，不把此记录宣称为全业务来源覆盖。

### 2026-11-17 引用形态产物来源跳过（节点流回归修复）

media IPC saveRecipe 新增 artifact.recipe_skipped 事件：composite 公开媒体产物为引用形态（发布快照 mediaRef、headless 直写素材，media 表无此资产）时跳过落库并如实记录，运行继续；media 存在但路径不属于本项目仍发 recipe_failed 拒绝。配套回归测试 test/artifact-recipe-skip.test.ts（无行 skipped / 本项目 saved / 跨项目拒绝）。
验证：单测 3 项全过；composite 桌面验收媒体资产节点流恢复通过（见 2026-11-17 节点流测试报告）。

### 2026-10-04 T09 输出新鲜度与固定

执行指纹复用 node.input_validated/公共唯一终态，不输出输入内容或指纹；UI 派生新鲜度不产生逐渲染日志。
固定/解除固定接入 node.output_pinned/unpinned，带 projectId/nodeId/traceId 和端口数，不写输出正文；取消确认不产生已解除事件。
freshness.test.ts 与浏览器六项操作验证业务语义，verify:logging 通过；事件实际落盘与撤销后状态专项尚待 Electron 真机验证。

### 2026-10-04 恢复安全补强

历史版本恢复由 renderer/canvas/snapshot-restore.ts 编排，CanvasSidePanel.tsx 接入统一 producer/reporter。
注册 project.restore.cancelled，并复用 started/checkpoint_created/completed/failed/rollback_completed/rollback_failed；同一操作携带 projectId、traceId、spanId、phase，失败仅记录标准错误码，不写版本正文或原始异常。
snapshot-restore-guard.test.ts 20 例覆盖预检失败、确认取消、内容/项目变化、检查点失败、应用及回滚失败和日志失败不影响业务。该证据不等于真机日志落盘验收；恢复范围导出入口及真实桌面复验仍待补。

1. 修改已有业务域时更新该行，新增业务域新增行；不能仅更新本文件日期。
2. 记录新事件/当前阶段日志、上下文传播、失败场景、测试命令与结果。
3. 所有者用实际实现者或模块角色，不虚构人员；关闭“待补”必须附证据。
4. 一次改动可只迁移受影响路径，其他路径列明尚未覆盖；禁止整行虚报已完成。
5. 无影响变更在PR说明即可，不必为了颜色/文案给本表新增业务域。

## 变更验收记录模板

```text
日期 / 提交或工作区标识：
业务域 / 实现者或角色：
新增或复用的事件 / trace阶段：
开始与终态记录的拥有者：
project/run/node/request/task关联范围：
成功/失败/取消/重试/恢复适用用例：
脱敏、拒写和日志失败不影响业务的证据：
测试命令 / 结果 / 样例文件：
未覆盖路径 / 后续任务 / 计划完成阶段：
审查结论：
```

## 2026-10-04 T12–T16 及补缺

- 最近删除恢复：主进程拥有 project.undelete.started/completed/failed，关联 projectId；失败不会把项目移出删除列表。真实 SQLite 用例和 Electron 重启恢复已通过。
- 分镜批处理创建：canvas.batch_flow.created/failed，只记 project/node/trace 与创建数量；执行与局部续跑继续复用 workflow/node 的公共阶段和 batch/item/run 关联，不重复终态。
- 资源/项目复制来源：复用现有 library 物化、项目复制路径的日志；完整提示词仅进入私有 artifact_recipes 与资源 metadata，不进入诊断。凭据清除在主进程保存边界再次执行；复制失败继续补偿媒体。
- 结果折叠/展开、搜索上下键、最近删除页签、性能索引和文档规范为界面/派生状态，不增加逐渲染日志。镜头选用保存到项目 meta，由现有保存路径记录落盘。
- 本轮真实 Electron 注入 project.json.tmp 目录制造拒写：返回失败，原文件保持一致；来源重启读取与删除恢复通过。付费供应商取消/关闭中的全链路来源保存仍未真实调用验收。
- 事件 SDK、日志失败不影响业务和脱敏门禁沿用 observability 专项测试。不能据此宣称旧业务域全部无盲区。

- 媒体物理预检：media.files_preflight / media.files_preflight_failed，关联 projectId，记录缺失数量，不记录文件路径、媒体正文或原始异常。恢复流程复用 project.restore.* 的 trace/span。

## 2026-10-05 代码审查修复

- CanvasEditor：冲突重载、保存反馈、关窗保存/恢复副本、初始快照失败接入 project.canvas_failed，携带 projectId 与固定 phase；不携带原始异常、路径或项目正文。main 保存事务的终态仍由原 IPC 发射，该事件仅描述 renderer 阶段失败。
- 应用渲染失败改为 application.render_failed；媒体导入读取与文档抽取失败分别使用 media.read_failed / media.document_extract_failed。preload API 暴露失败通过既有诊断 IPC 直接上报 application.preload_failed，只记录固定摘要；诊断 IPC 失败不能再次抛错。
- video 轮询失败、取消和超时继续由现有节点执行器/网关阶段日志记录；资源清理和乐观锁失败继续由 library IPC 失败入口记录，不重复添加终态。
- 日志门禁匹配 fetch 空参数、空格与模板字符串；门禁以新增行检查网络调用与裸日志，修正规则注释并删除恒假判断。删除零调用的 legacy-adapter。
- 本轮精确媒体查询、类型 re-export、端口/布局缓存、打包白名单和历史文档标注不新增正文日志。性能缓存不逐渲染记录事件。

## 2026-10-05 节点资源队列

- 调度入口增加 workflow.task_queued / workflow.task_admitted / workflow.task_cancelled，关联 projectId/runId/traceId/spanId；不记录提示词、模型响应、文件路径或密钥。
- 已执行节点的开始、阶段、终态复用公共 executeNodeUnscheduled；排队取消不会调用执行器或产生付费请求。手动任务复用独立 workflow.started 和终态，不覆盖前台工作流汇总。
- resource-queue 与 manual-run 用例覆盖排队取消、运行取消后保留额度、释放唤醒、防重和并行状态隔离；日志传输失败继续由 diagnosticsReporter 吞掉，不改变业务结果。
- 边界：当前额度为当前 renderer 会话中的总模型/GPU/媒体/本地额度；不代表供应商账户实际余量，也不跨桌面窗口共享。额度不持久化、任务不跨重启续跑。真实付费供应商取消尚未验收。

## 2026-10-05 节点四图呈现修复

- 字数顺序、图标/按钮对齐、模型徽标移除、消息动作位置和端口布局均是呈现/手势变化，不增加执行、数据或付费调用，不新增生命周期日志。
- 网址双击复用现有设置面板和浏览器跳转；保留 HTTP/HTTPS 校验，不记录目标 URL。消息复制、用户编辑和重新生成继续走既有处理入口；删除助手编辑入口，不新建消息修改/请求路径。
- 浏览器 mock 验证两态网址各自路由、AI 操作仅复制/重新生成、单端口居中与溯源线稳定；没有发起付费请求。公共执行与诊断传输边界不变。

## 2026-10-05 文档结果产物与图片表单

- AI 处理成功结果通过 buildOutputPackets 校验后创建文档节点，node.document_materialized 复用 recordRunTrace 的 project/run/node/trace 关联；不记录回复、提示词或 JSON 数据。开始、失败、取消与终态沿用公共执行器，失败和测试不创建结果节点。
- 单元与浏览器 mock 覆盖文本/Markdown/JSON 产物、保存恢复、失败无产物；真实付费模型未调用。诊断失败边界保持既有 reporter 行为。
- 裁剪完整预览、生图自然高度、P 图参数布局及查看已有结果复用既有 UI/执行入口，不涉及新请求或额外终态日志。

### 2026-10-05 节点呈现 v1.3 修正

仅调整说明可见性、底部操作呈现及内容几何；保留导入、裁剪、生成、创建后续节点的原回调与执行器，不改变数据/网络/落盘路径，无新增日志事件。复用现有导入、节点运行、项目保存诊断。验收不触发付费模型请求；运行器业务链路不在本次新增验证范围。

### AI 处理结果呈现修正（2026-10-05）

成功结果直接在节点正文框显示完整文本、Markdown 原文或格式化 JSON，取消配置/查看结果切换按钮。短结果最低 260px，长结果自动增长到 440px，超出由公共正文滚动区承载；不截断内容。配置保留右侧面板入口。仅修改读取已有输出投影和呈现，不改变执行器、结果持久化及日志路径，无新增日志事件。浏览器门禁验证自动显示、完整末尾、440px 上限与可滚动。

### AI 结果阅读与格式（2026-10-05）

历史记录（已由 2026-12-16 Pi 双节点规范及节点引用规范接替）：AI 处理卡片只显示输出，取消通用输入预览。点击正文选中节点并允许选文，滚动条拖动不启动节点拖动；选中后的滚轮使用公共正文外壳，边界不传递到画布。Markdown 输出用已有 ReactMarkdown/GFM 渲染，禁用原始 HTML；纯文本保持换行和字面符号。仅改呈现与滚轮路由，不变更执行、持久化和请求路径，无新增日志事件。

### 网址与可复用内容界面修正

仅修改网址悬浮材质、保存弹窗文案及节点库布局；保存选项默认仍为 template，资源可用条件、保存/删除/添加回调保持既有路径。不新增数据或请求路径，无新增日志事件。

### 菜单隐藏与 P 图默认模型提交

移除应用/窗口菜单以禁用 Alt 菜单。P 图提交将工作台显示的默认模型写入配置，复用原执行器能力检查与 node-run 生命周期；解析失败复用详细能力解析的安全原因，不记录密钥或模型请求内容。验证不调用付费接口；模型服务真实请求不属于本次验收。

P 图自动画幅在主进程读取已有原图尺寸，提交模型支持的最接近比例，并在静态产物入库前校对画幅。入库前的等比适配沿用图片请求与媒体写入失败诊断，不记录图像内容、提示词或文件位置，不增加供应商请求。网关定向测试覆盖竖图请求、方形返回适配和手动指定比例。

- 侧边面板材质统一：公共背景改为完全不透明，关闭背景模糊，覆盖深色/浅色主题。纯样式变化，不新增日志或改变业务行为。

- 视频缩略预览/工具图标/任务状态：仅调整呈现和自动高度，导入、双击预览、执行队列与保存链路沿用原回调及日志。不新增模型请求，不记录媒体正文。

- P 图网络路径（2026-10-05）：实际失败在 TOAPIS 参考图上传，Node 直连遭遇异常 DNS/连接超时；图片显式 HTTP 请求统一使用启动后注入的 Electron net.fetch，跟随系统代理。沿用现有上传错误及节点终态日志，不记录密钥/图片/提示词。回归覆盖上传、提交、轮询和下载走注入网络；真实验收仅发送无鉴权接口 GET，不发起付费生成。OpenAI 图片 SDK 的独立网络路径不在此次迁移范围。

- 声音调整与引用呈现：复用原设置保存回调及撤销/持久化链路，不新增执行请求。音色设计仅调整默认输出展示顺序，out-json/out-audio ID、voice.profile Schema 和执行投影保持一致；悬停不记录音色档案和媒体内容。

- 数据处理联动与 JSON 选中：新建节点明确配置为提取字段，历史空配置与显式 pass 旧配置保留透传；提取必须有字段路径且输入为 JSON，支持数组下标路径。复用节点执行开始/失败/结果日志及持久化链路；JSON 选中仅调整鼠标事件，不新增外部请求。

- 公共节点选中：外壳捕获阶段处理首次左键选择，保留 Shift/Ctrl/Meta 修饰键语义，子控件编辑事件沿用原处理；28 节点与 JSON/数据结构内容态浏览器回归纳入门禁。纯交互变化，不新增执行日志。示例仅调用本地 JSON/数据处理/结构化执行器，未调用模型。

- 任务弹层层级与拖线端口：提高顶部栏堆叠层级；多类型兼容候选仅保留已有或默认类型连接点，保持真实已连接及动态端口可见。仅改变呈现，不改任务调度、连线契约或执行日志。

- 引用呈现规范 v1.0：仅新增规范并同步 UI、输入输出契约及开发入口，明确单排与详情规则，登记现有实现缺口；不修改运行代码、数据或请求路径，日志影响不涉及。已检查文档链接、冲突条款和差异格式；界面迁移及其全量验证尚未实施。

- 引用呈现实施：统一公共引用组件、宽度折叠、详情预览与视频生成引用入口；读取既有真实端口投影，新增 Schema 元信息仅用于展示。折叠不改变执行输入，未新增模型、保存或异步任务路径；媒体预览沿用既有受限媒体协议，不记录原文、音色档案及素材内容。新增浏览器验收覆盖单排、折叠、长文、键盘、缩放、JSON 空值和音色；文件扩展元数据和全部媒体编解码格式未纳入此次验证。

- 引用整改交付备注：补充 [变更及验证记录](./CHANGELOG-2026-10-05-NODE-REFERENCES.md)，列明提交、桌面版本与未验收边界。仅文档变更，日志影响不涉及。

- 全局滚动条隐藏与画布品牌入口：只修改公共视觉规则、移除 AI 自绘滑块和替换项目菜单图标，沿用原滚动、画布及项目菜单回调；不新增执行、文件或保存路径，日志影响不涉及。规范同步到 UI §19 与 AGENTS，验证范围包括滚动能力和品牌菜单操作。

- 拖线起点与分类菜单对齐：移除拖线及菜单临时引线额外起点圆点和黑边；分类图标文字改为左对齐、8px 间距。纯呈现变化，真实端口位置、连线创建与菜单回调沿用原实现，日志影响不涉及。

菜单默认排序：共用 palette-menu-order 配置调整展示顺序，不涉及新增运行行为或日志；节点创建、端口兼容筛选及已有日志保持不变。

分镜板表格与示例：尺寸、表格样式及静态示例不涉及新增日志。titles 经既有共享解析路径保留，执行终态和保存诊断复用公共执行器及项目保存路径；不记录列标题、镜头正文或复制内容。验证标题编辑/解析往返和长内容尺寸恢复，不涉及模型调用。

AI 对话 TXT 输出：仅修改已保存对话的端口投影，不新增模型请求、文件导出或保存路径。模型执行和失败终态复用 chatExecutor/公共运行器诊断，输出校验由公共执行器完成；不记录回复正文。验证最近已完成回复、显式固定版本和文本端口兼容连线。新会话级 chat.output.freeze/auto 只在设置的下游输出项或 typed chat.patch 中操作，不接受旧 delivery 字段或旧操作；目录不含快照正文。固定/恢复沿用 GUI 节点保存与 graph.patch 的既有访问、版本和幂等记录，不另发模型请求。不得在日志中记录会话正文、附件、工具实参/返回值或上游文本，来源变化仅以脱敏原因拒绝。

2026-10-06 节点审查整改：数据处理卡片与执行器复用 `resolveProcessorInput` / `processorInputIssue`；运行器已有输入/校验/终态诊断继续记录，未添加重复终态或回复/固定值日志。卡片即时校验是纯派生状态，不发模型/文件请求。顶栏层级、整理画布取景和恢复单选尺寸控件复用既有布局与快照保存路径，不新增业务日志。回归证据与未覆盖边界见 `NODE_REVIEW_REMEDIATION_2026_10_06.md`；尺寸控件新增后再次执行全量门禁。

真实模型验收补充：冒烟报告移除文本/对话回复片段，仅保留字符数量、推理字符数量和终止原因；请求仍复用现有网关诊断。浮动标题按钮的指针保护与顶部缩放热区避让只影响命中，不绕过执行器或新增请求。真实节点验收核查既有终态、媒体 ID、输入端口与保存恢复；凭据及用户原项目不进入报告。

音色克隆失败回执补充：创建请求超时保持 TIMEOUT 终态，提示远端状态未知，取消直接重试建议；HTTP 200 缺少明确 base_resp.status_code=0 时返回失败。复用 tts-transform 的 voice-registration 阶段及公共终态诊断，不新增回复体、生成音色 ID 或凭据日志，不自动重发创建请求。测试覆盖空/缺失/错误类型回执及超时单次提交。

画布比例回归修正：整理取景改为按各边实际遮挡计算，顶栏保持单行；只调整相机及视觉布局，沿用已有相机/项目保存路径，不新增业务日志。验收包含 1022×550 与 1440×900 的顶栏高度、节点可读缩放与菜单避让。

2026-10-06 白模渲染 v2：改动本地视频推理/渲染路径；videoAi 执行器增加安全的 execution 阶段（固定渲染版本摘要）和 result 阶段（独立视频已保存），复用公共输入、校验、开始/终态、取消和保存诊断，不重复记录终态。worker 继续只输出 decode/inference/render/done/error 协议；质量元数据只进入临时视频信息，不记录视频帧、源文件名、路径、原 stdout/stderr 或配置全文。预设/质量和 v1→v2 选择经已有配置保存链路；纯材质计算不添加逐帧业务日志。Python 几何/时序/注意力、配置恢复及真实本地推理证据见 VIDEO_CLAY_RENDERING_STANDARD.md 与本轮验收记录。未覆盖完整三维重建和任意视角，不声明其验收。

白模取消补充：Windows 终止当前解释器树，取消终态统一为“已取消”，沿用公共取消诊断；真实 IPC 已验活跃/排队取消、无残留、后续队列可用、临时目录清理及 v1/v2 音轨开关。具体证据和 worker 内部阶段未单独持久化的边界见 [白模验收记录](./VIDEO_CLAY_QA_2026_10_06.md)。

白模第二轮法线平滑：只修改 v2 纯几何着色，复用已有渲染版本、结果落盘与公共执行终态；不新增模型调用、配置迁移或逐帧日志。worker 阶段单独持久化的边界保持不变。对比使用同一份缓存深度，真实 IPC 复验与记录见 VIDEO_CLAY_REFINEMENT_QA_2026_10_06.md。

### 2026-10-07 画布缩放时固定界面闪烁优化

- 影响：ui-surfaces.css 固定菜单合成隔离、取消固定表面背景模糊；CanvasMinimap.tsx 按帧合并通知，相机更新复用图数据，地图隐藏时不扫描节点/连线，卸载取消待执行帧。
- 日志影响：不涉及新增业务事件。仅改变呈现和派生视图计算，不改变执行、模型、文件、数据库、保存或错误行为；按 LOGGING_SPEC 不记录逐帧相机事件，不接触敏感数据。
- 验证：web/node 类型检查、生产构建通过；13 项画布交互/滚轮/主题测试通过；1022×550 与 1440×900 浏览器布局通过；150 节点连续 80 帧缩放，四组固定控件 DOM 与位置稳定，二级菜单可展开；改动 TS 文件 ESLint 通过。
- 边界：浏览器自动验收不能证明特定显卡下 Electron 的可见闪烁完全消失，需重启当前桌面版本复验。已更新 current-source-release 的 renderer，保留旧 index 与 assets；未强行关闭用户应用。

### 2026-10-12 Agent 模型探测与 C1 配置基础

探测准备复用正式诊断入口，新增 agent.probe.started/completed/failed；模型请求复用 model.request.* 的开始、实际首片、唯一完成/失败/取消，共享 trace、独立 requestId。固定 phase/code，无原始异常、请求/回复、密钥或 URL；关闭 SDK 默认 onError 输出。应用模型目录只读，临时凭据仅本次进程，报告和诊断拷贝不含 DB。fixture 测试覆盖单步失败即停止、错误脱敏、无重试、坏回传和日志故障；豆包文本工具协议两次真实请求通过。真实取消、媒体、并行工具未验收，不外推为全链路。

C1 三种新节点仅保存配置/正文/关系声明；公共 executor 明确 skipped、不调用模型、不物化资产，projectOutputs 空。配置保存沿用项目持久化诊断，跳过沿用公共执行终态，不重复写。卡片布局/颜色/文档不涉及新增业务日志。正式工具调度、版本资产、审核 gate、返工与恢复尚未接入；C2/C3 按生产桥审阅记录补齐适用路径。

### 2026-10-12 C2.1 文本/JSON 资产版本

main 的资产提交/读取/列表记录 asset.operation.started → completed/failed，同 trace/span/project；提交关联源节点、submissionId，完成附 assetId/versionId，记录操作 phase、稳定原因与耗时。值来自已保存正式端口，不记录正文/JSON/标题/原始异常。版本与回执同一业务事务，诊断不是恢复真值。

固定资产画布放置记录 asset.placement.started → applied/failed；applied 只表示编辑应用，落盘沿原项目保存链路。消费固定端口沿 runNodeManually/公共 executor，不重复节点终态。

证据：19 定向测试覆盖保存在途合并/失败/冲突、去重/版本/事务回滚、诊断唯一终态及 transport 故障；生产 preload/IPC、project.json、SQLite 隐藏 Electron 双进程读回/回执重放，9 次操作均有开始与唯一终态及 trace/span 关联，诊断文件检查测试正文/假密钥无泄漏。全量 verify 通过（149 文件、1627 通过、1 跳过、17 浏览器门禁及构建后 Electron 测试），记录 qa/canvas-agent-flow/C2/final-verify.log。UI fixture 与生产存储证据分开，见 docs/canvas-agent-flow/archive/11-c2-asset-versions.md 和 qa/canvas-agent-flow/C2。

边界：媒体适配、生产命令派发/语义修订/占用、Agent 对等、真实审核 gate、返工、跨项目迁移与未知恢复未完成。资产放置未宣称磁盘提交成功，局部验收不代表全链路日志覆盖。

### 2026-10-12 C2.2 命令意图基础

commands.ts/command-intent.ts 仅定义严格意图清单、语义指纹和去重签名；纯函数未接 IPC/任务执行/数据库路径，不改变运行副作用或现有诊断，无需重复补开始/终态。7 项定向测试覆盖意图边界、固定版本/端口顺序、修订和诊断字段分离，新增文件 lint/两端类型检查通过。不得记录 canonical 业务载荷或 Zod 原始错误；未来运行调用点仅记录静态原因与指纹/标识。

持久 pending/占用、派发、公共执行、保存、回执、超时 unknown 与恢复核对尚未接入，阶段事件与实际脱敏按 docs/canvas-agent-flow/archive/12-c2-production-command-bridge.md 随接入验收；本轮不宣称生产桥或全链路日志完成。

增量最终证据：全量单元回归 150 文件、1634 通过、1 既有跳过，日志门禁通过，记录 qa/canvas-agent-flow/C2/command-intent-unit-suite.log；实际 IPC 诊断落盘仍以 C2.1 双进程验收为准，纯函数不作为新增运行日志验收。

### 2026-10-12 C2.2 确定性生产命令桥

后续已接入生产路径，前节为基础阶段历史记录。command.operation.started/completed/failed 覆盖授权、pending、派发、admission、普通入口占用、保存回执、lookup/unknown/未执行释放；独立操作 span 共享可信原 trace、command/task/project/node/run，回执附输出版本。command.recovery.started/completed/recovery_failed 与 command.recovered 区分 startup/renderer-lost/timeout 并关联原 trace；桥结果未确认由 renderer command.bridge.failed 记录，画布绑定 transport 未确认用 command.canvas_binding_failed。公共执行/投影/保存复用原日志，不重复节点终态。

main 重新校验保存的运行/输入来源/固定版本并计算指纹；资产与命令回执 SQLite 同事务，unknown 占用保护普通执行和资产提交。白名单仅 ID、阶段、状态、静态原因、数量与耗时；正文/config/canonical/Zod 原始错误/密钥/原始异常不入诊断。日志失败不改变结果，恢复不以日志为权威。

证据：13 账本、8 公共执行、5 IPC 定向测试（另 7 意图基础），包括唯一终态、超时、恢复拒写、logger 故障、foreign window/child frame；隐藏 Electron 真实 preload/IPC/画布/公共执行器/保存/SQLite 双进程对等与恢复，实际诊断扫描无私有测试正文/假密钥。最终结果登记开发台账及 qa/canvas-agent-flow/C2/commands。本包未验收媒体/模型副作用恢复、Agent 循环/审核/返工、未知人工裁决 UI 或跨项目迁移，不外推为全链路完成。

### 2026-10-12 C1 控制声明与目标/转换编辑

配置保存新增 canvas.flow_config.started/applied/failed，复用统一 renderer 事件入口与 main 白名单；同 trace/node/project，阶段 validation/apply，失败码 FLOW_CONFIG_INVALID/FLOW_CONFIG_APPLY_FAILED，一次编辑只有一个终态。applied 只代表文档内更新，磁盘保存/撤销/快照恢复沿用公共路径，不重复文件终态。仅允许阶段/原因/标识，不记录目标名称、正文、事件内容或 config；logger/transport 故障不改变编辑。观察/控制 SVG 只派生视图，无逐帧日志或额外持久化图。

定向测试覆盖校验/应用事件、唯一终态与 transport 故障，字段构造无业务内容；完整日志门禁通过。新事件单独桌面落盘人工验收未新增，不宣称全链路完成。生产执行、资产版本、审核 gate、返工/状态推进仍归 C2/C3。具体用户路径与未覆盖边界见 docs/canvas-agent-flow/archive/10-c1-control-declarations.md。


C2.2 最终验收补记：最新源码 npm run verify 完整通过（153 文件、1660 通过、1 既有跳过，模型另 2 通过、17 浏览器门禁及构建后资产/命令双进程）。实际命令诊断开始/唯一终态、恢复关联及正文/假密钥扫描通过；记录 qa/canvas-agent-flow/C2/bridge-final-verify.log 和 commands/results.json。覆盖仍限本轮确定性路径，不扩大媒体/模型/审核/返工/长期恢复验收范围。

### 2026-10-13 C3.1a 有界运行底座（产品路径待验收）

新增 agent.runtime 的 admission started/completed/failed、运行 started/resumed/waiting/completed/blocked/cancelled、resume_check started/completed/failed 及 Skill/checkpoint 阶段。以固定 project/node/task/trace/span 关联，恢复新开 trace 并记录 resumesTraceId；phase/code 允许列表化。Skill 库 import/enablement/bind 独立 trace，skill.library.started → completed/failed。模型单步复用 model.request 生命周期，AI SDK 只提出动作，不执行第二重循环；C2 工具业务及保存沿原公共路径，不重复终态。

定向 39 项（18 运行/Skill/SDK、14 账本、7 迁移）通过，覆盖预算、持久等待重开、同响应去重/冲突、过期语义、未知副作用只核对、取消迟到、忽略取消信号的超时、项目级联、SDK 合成协议、正文/假密钥不进事件及 logger 故障不改变结果。C3 新事件的证据是测试内统一诊断入口；没有新增 C3 桌面日志落盘验收。模型/库与恢复 trace 的宿主级父子关联、真实供应商、画布任务入口、审核返工、running/blocked 崩溃裁决仍待 C3.1b/C4，不能据此声称全链路完成。

侧栏控制标签点击修复只改变 UI 指针/布局时机，不改变执行、模型、文件或数据库路径，不新增业务日志。原控制声明浏览器门禁加强不同侧栏间切换并连续三轮通过。最终全量门禁结果和证据见开发台账，首轮界面超时及控制标签点击失败保留在隔离 QA 记录，未掩盖为通过。

C3.1a 最终结果补记：npm run verify 全部通过，154 文件/1679 通过/1 既有跳过，模型另 2，通过全部 17 浏览器门禁、构建及既有资产/命令 Electron 双进程诊断验证。记录 qa/canvas-agent-flow/C3/core-release-verify.log。C3 运行事件的桌面端到端落盘、真实模型和画布任务入口仍待后续，未扩大覆盖结论。

### 2026-10-13 C3.1b 画布 Agent 任务与正式输出

新增 agent.desktop.started/completed/failed 覆盖 run/stop/catalog 入口，按 project/node/trace/span 关联并仅记录 phase/code；inspect 正常轮询不记录，意外读取失败按来源最多每 30 秒记录一次 inspect_failed（有界 128 项）。任务/Skill/checkpoint 沿 agent.runtime/skill.library，模型单步和工具能力探测沿 model.request，业务调用、保存、资产提交沿公共节点/C2 账本日志，未重复节点终态。LangSmith/LangChain 外部 tracing 明确关闭。

隐藏 Electron 双进程使用真实画布按钮/设置、preload/IPC、模型目录、AI SDK、公共处理器、保存/SQLite 和固定资产，检查操作入口开始/唯一终态、恢复原 trace 关联和实际文件脱敏。合成供应商覆盖 Skill/工具选择、直接输入、启动、两步工具、人工等待/重开继续、输出发布和停止迟到保护。真实豆包同一连续路径已通过，最新成功路径记录 9 次模型请求（含两进程的能力探测）；诊断文件扫描正文及实际密钥无泄漏。所有测试使用隔离数据，未复制密钥/数据库到证据目录。

本包真实验收只证明文本/JSON 编排、工具协议和固定回执，不证明领域分析质量、真实供应商远端取消或完整崩溃矩阵。新任务 IPC 拒绝非当前主窗口主 frame，参数不能扩展保存图 scope；既有 C2 占用/sender/child-frame 门禁继续保留。未覆盖：主控/搭建、审核返工/状态机、多 Agent、Skill 导入编辑、模型/媒体未知副作用、模板迁移及恢复模型/命令父子关联的完整审阅。最终门禁与证据见开发台账和 14-c3-canvas-agent.md，不外推全链路完成。

C3.1b 最终结果：desktop-final-accepted.log 完整 verify 通过（155 文件/1685 项/1 既有跳过，模型另 2；17 浏览器、构建、资产/命令/Agent 隐藏桌面验收）；模型进度提示另 18 项复验通过。最新真实 desktop-real-progress.log 与报告记录 9 次模型请求及实际脱敏通过，合成路径验证停止迟到保护。提前等待、预算耗尽及旧 UI 门禁失败保留在 QA；明确失败不外推成功。当前覆盖限于上述专业 Agent 文本/JSON 路径。

### 2026-10-13 C3.2 协作目标修订与人工过渡

收尾验收完成：修复后的全量 `npm run verify` 通过（155 文件/1692 项通过/1 既有跳过，模型另 2；17 浏览器、构建与四组隐藏 Electron 验收）。真实 Seed 2.1 turbo 协作两进程通过，14 次模型请求；`agent.desktop` 开始/唯一终态配对、恢复关联和实际正文/密钥脱敏扫描通过。47 项定向通过，新增 SDK 推理/正文分离、空正文拒绝、无工具讨论和正文脱敏回归；讨论参数不进入任务决策。

修复仅为官方 Ark 的 Seed 2.1 turbo/pro 无工具讨论传入关闭思考参数；复用 `model.request` 和 `agent.desktop`，没有新增正文、推理、权限或重复终态日志。失败验收先执行原有脱敏扫描后保留诊断，不复制密钥或数据库。此前讨论超时及首次修复后新任务模型动作无效仍保留证据，不以重试伪造成功。证据：`qa/canvas-agent-flow/c32-acceptance-20261013/verify-fixed-final.log`、`discussion-unit.log`、`real-collaboration-fixed-second.log` 与 `C3/desktop-collaboration-real/results.json`。仍未覆盖远端取消、完整崩溃裁决、模板迁移、长会话清理、主控/状态机/审核返工。

下列为初次交接记录，待办以以上收尾结果为准。

复用 agent.desktop.started/completed/failed，增加允许列表 action（note/discuss/submit/revise），绑定 project/node/task/trace/span；不记录讨论、反馈、目标、选中资产正文或 AI 回复。显式 AI 讨论复用 model.request 开始/唯一终态，无业务工具、有界上下文/输出和超时，无自动重试。任务修订/人工继续、checkpoint、模型决策、公共节点、保存和资产回执沿既有入口，拒绝旧事件不能污染新 ready 任务。普通卡片刷新不记日志。

定向已覆盖消息/回复脱敏、工具禁用讨论、去重/冲突、过期/范围/外国版本拒绝、修订事务回滚、人工反馈与选择不一致阻断；实际隔离画布两进程讨论/修订/启动/重开/选择路径已通过，15 次合成模型请求的诊断脱敏通过。真实豆包讨论已得到允许列表失败终态 `AGENT_MODEL_ACTION_INVALID`，没有工具执行、任务推进或资产提交；文本兼容与成功终态仍待复验。最后一次完整门禁的单元、模型和日志门禁通过；浏览器双按钮缩放断言修正后，31 种节点的深浅主题与三档缩放定向门禁通过，最终全量串行复跑待接续。未覆盖模板导入导出、长会话清理、真实远端讨论取消和完整崩溃裁决；主控/状态机/审核返工仍待后续。不把局部路径称为全链路完成。

### 2026-10-13 C3.3 主控顺序协调首包

新增 `agent.coordination.started/completed/failed`，按 project/node/task/trace/span 关联一次主控启动/继续；失败仅记录固定 phase/code。主模型复用 `model.request`，专业根任务隔离父 LangGraph runnable 上下文，专业循环、C2 业务命令、保存/资产仍沿公共阶段。renderer 专业成果呈现未确认记 `agent.publication.failed`；不重复节点终态。模型动作无效时增加允许列表的 `toolCallCount` 和规范化 `finishReason`，没有保留工具参数或输出。目标、完成条件、材料、会话、反馈、模型回复/推理和凭据全部排除。

53 项定向与 SDK 合成协议/实际事件脱敏通过；新增主控测试覆盖真实固定交接、自动保存、暂停、不重放、非法迁移、越权/假成果和发布失败。合成桌面与真实 Seed 2.1 turbo 主控双进程完整通过，真实 16 次请求；实际诊断正文/密钥扫描、操作开始/唯一终态和跨进程专业恢复关联通过。失败记录先扫描脱敏再保存，不复制数据库/凭据。最新完整 verify 通过（156 文件/1698 项/1 既有跳过，模型另 2；17 浏览器、生产构建、五组 Electron），证据 `qa/canvas-agent-flow/C33/verify-final.log` 和 `C3/desktop-coordination-real/results.json`。

状态卡片的阻断/失败文案调整不涉及业务或日志行为，另过 web 类型、文件 lint、构建与主控桌面复验。主控工作流父子 trace 仍沿现有节点/task 标识关联，完整故障恢复/迟到矩阵与全部恢复 trace 层级不在本包。未覆盖自动建图事务、真实审核/返工/质量预算、并行专业任务、媒体协调、主控目标修订、独立状态机端口执行与 C4 恢复/模板迁移；不能宣称完整 C3.3 或全链路完成。


### 2026-10-13 C3.3 建图/审核接续

- graph.preview、authorize、confirm/discard 与审核 run 复用 agent.desktop 开始/唯一终态；build inspect 轮询不逐次记录。IPC 仍验证主窗口/main frame 和实际打开项目。
- builder/review 单结论请求复用 model.request，记录操作、请求身份、数量、规范化结束原因；工具提案/材料/审核回复/推理/Key 不进入诊断。公共 executor、图保存与资产提交继续复用原阶段。
- 图语义冲突、来源/Schema/越权、不完整提交、空工具响应、技术失败、版本不适用、轮次耗尽均保持失败或阻断；日志失败不改变提交事实。开始/唯一终态和密钥/材料排除已由建图/审核合成及真实双进程实际诊断扫描验证。
- 定向测试：agent-flow-builder、review、builder-review-sdk；证据 C33/directed-builder-review.log、sdk-final.log；真实诊断 C3/desktop-builder-real、desktop-review-real/results.json。没有存原始模型响应排查问题。
- 未覆盖：跨存储崩溃原子性、未知远端取消、主控自动审核和 AI/协作返工、负责节点反馈投影、完整 C4 恢复矩阵。新包只实现有界人工新版本复审，不外推完整三类主体返工。

### 2026-10-14 C3.3 自动审核与有界返工（文本/JSON 首批已验收）

上条未覆盖中的主控审核、AI/协作返工及负责节点反馈已接入。新增 `agent.coordination.stage` 只记录固定阶段/原因、当前 request/review/reworkTask/固定版本身份、轮次和数量；开始/唯一终态继续由公共 agent.desktop、agent.coordination、model.request、node/workflow、command/save/asset 负责，不重复终态。人工提交失败复用 project.canvas_failed 的 review-rework-submit 阶段；反馈轮询不逐次记日志。目标、审核标准、反馈、讨论、输入/产物正文、推理、原始模型响应/错误和凭据均排除。

日志模板自查见 [C3.3 返工记录](canvas-agent-flow/archive/19-c33-review-rework.md#实施与日志自查)。47 项定向通过，验证 logger 抛错不改变返工结果、总预算、取消不配合 signal 的模型、迟到无结论、技术失败留 pending 且不自动重发。GLM 建图/审核/三类返工共 69 次真实模型请求、desktop/coordination 开始与唯一终态配对无缺项，实际正文/Key 排除通过；model.request 以 requestId 区分同 span 内请求。最终完整 verify（161 文件/1729 项/1 既有跳过，模型另 2）、17 浏览器脚本、构建、十组 Electron 及协作/人工反馈内部选中/拖动通过。证据 `qa/c33-acceptance-20261014/verify-accepted.log` 与 lifecycle-audit.json；失败记录保留。没有新增重复终态，也不将本地取消称为远端撤回。

未覆盖：真实远端取消、完整崩溃/断网/未知副作用恢复矩阵、模板/引用迁移、媒体/并行任务和所有恢复 trace 层级。当前仅覆盖已适配文本/JSON/确定性处理路径，不宣称全链路完成。

### 2026-10-14 C4 文本/JSON 首批已验收

主控/专业任务的 reconcile 为只读权威事实核对，不调用模型或派发业务；restore 仅补已提交任务或已保存审核报告的公共呈现。复用 agent.desktop/coordination 开始与唯一终态及公共 command/node/save/asset 入口，保留新操作 trace 与旧 trace 关联；continue 的模型/运行/新命令使用本次操作 trace，任务固定快照不改写。模型在途未知、command pending/unknown、未完整 checkpoint 保持阻断；不能把缺日志当作可重放依据。

受影响项目/模板迁移 IPC 增补同 trace 的 transfer started/committed/failed，稳定 operation/phase/code 允许列表，拒绝原始异常、配置、素材路径、正文、API Key 和包内容。导入排除旧执行/审批权威，固定版本完整性/身份和嵌套引用校验，数据库/目录事务失败不显示项目。项目切换按新快照重建编辑器，旧保存迟到不修改新项目状态；加载/保存复用公共入口，不新增重复终态。

82 定向及 8 保存回归通过；verify 各阶段分段通过（162 文件/1743 通过/1 既有跳过，模型另 2；17 浏览器、构建、十组既有 Electron；最后增量类型/lint/日志/构建/C4 Electron）。实际桌面核对零模型增量、真实迁移 IPC 与重新保存通过，desktop 12/12、coordination 3/3、transfer 2/2、model 16/16 开始/终态及实际脱敏通过，前三类逐 trace/span 唯一终态验收。证据见 [C4 接续](canvas-agent-flow/archive/20-c4-recovery-transfer.md) 与 qa/c4-acceptance-20261014/lifecycle-audit.json。失败记录保留，不宣称单次全量串行通过。仍未覆盖远端查询/撤回、媒体/并行恢复和长期跨存储故障注入及全部 trace 层级。

### 2026-10-14 C4 main 保存轮转与遗留锁

新写锁记录 PID，30 秒后仍存活或探测不确定的持有者保持阻断，仅已退出进程允许接管；历史空锁沿用原保护期。复用正式 IPC 的 project.save 开始/唯一终态及冲突/失败事件，不在内部锁函数重复记终态。锁文件只存 PID，不包含正文/配置/凭据；失败通过现有异常传播。

五个文件/数据库同步边界真实进程强杀、两次独立恢复、遗留锁后的版本冲突和明确新编辑通过；9 项新增定向见 `qa/c4-main-save-20261014/directed.log`。强杀不补造不可观察终态，测试不证明完整恢复 trace 或新的桌面日志配对。范围及后续门禁结果见 [保存轮转交接](canvas-agent-flow/archive/23-c4-main-save-crash-recovery.md)。物理掉电、磁盘损坏、多个恢复进程同时争抢遗留锁、远端查询/撤回、长期故障组合仍未覆盖。

构建后另复验四类真实 renderer 保存中断：存活 main 的公共保存诊断 11 开始/11 终态，正文脱敏及无模型请求断言通过，见本包 `renderer.log` 与 `renderer-results.json`。该证据不代替被强杀 main 的不可观察终态或完整恢复 trace 树。

最终完整 verify 串行通过（165 文件、1772 通过、1 既有跳过，模型另 2，17 浏览器、生产构建、11 组隐藏桌面）；后续测试清理保证调整另复验 9 项定向及受影响文件 lint。日志门禁通过，证据 `qa/c4-main-save-20261014/verify.log`。
# 2026-10-16 并行审核返工接续（验收中）

审核循环跳过人工/协作等待后继续检查其他支路，主控先收集真实完成成果再等待；复用现有 agent.coordination.stage、agent.desktop/runtime、model.request、command、node/workflow、task/media/asset/save 生命周期，不为轮询或跳过等待新增日志。新增隔离 --parallel-review 夹具不进入应用入口，fetch 替身已登记理由，不豁免生产网络或正文/密钥禁令。

6 文件 120 定向通过（qa/parallel-review-directed.log），含等待公平性、身份冲突、停止迟到及命令/强杀/真实抽帧回归；类型/lint/日志旁路门禁通过。真实桌面组合的唯一终态配对、恢复关联、脱敏和完整 verify 尚待运行；不能将本段当作全链路完成证据。既有异步媒体完整 trace、task/media correlationMissing 和保存关联盲区保持；详见 [39 接续](canvas-agent-flow/archive/39-parallel-review-rework.md)。

## 2026-10-16 Agent 多模态审核、队列与关联补齐

图像、音频和音画审核复用现有 agent.desktop/coordination、model.request、公共 node/workflow、固定资产及保存生命周期，不增加重复业务终态。图像、转码后的完整音轨、4 张画面样本和完整帧时间戳摘要只作为模型输入，不进入日志；只记录固定 `media-review` / `video-review-samples` 阶段、稳定错误码、时长/帧数和受控身份。解码器 stderr、文件路径/名称、媒体字节、提示词、模型回复、诊断原始异常均排除。缓存复核会重新核对固定版本和字节摘要。

Agent 2–4 路调度和多成果集合复用 agent.coordination.stage、agent.desktop、command、node/workflow、model.request、asset/save 生命周期；共享写范围分支按持久化派发顺序 FIFO 分波，互不冲突者仍并发。renderer 资源排队继续使用 workflow.task_queued/admitted/cancelled，不记录提示词或媒体内容。诊断 drain 仅在明确的关闭/验收边界等待缓冲与 IPC 确认；业务事件仍 fire-and-forget，日志传输失败计入丢弃并且不改变业务结果。

video executor 现在通过 `gatewayDiagnostics(ctx)` 将运行 trace、节点父 span 和稳定 requestId 传到异步视频任务。隔离 Electron 双进程多参考验收逐项验证 model.request.started→accepted、task.state_changed、media.download 与 media.persist 共用 request/task/trace，并对媒体开始/唯一终态配对；进程恢复时无法证明的旧祖先 trace 仍标为 `correlationMissing`。项目保存 IPC 对异步保存、关窗同步保存、恢复副本写入和正式恢复统一生成独立 trace/span；异步、同步、冲突和恢复失败都沿同一 context 发唯一终态。

验证：`npm run test:agent-flow-media-review` 覆盖正式审核按钮发送固定 PNG 全量字节、规范化 WAV 全音轨、A/V 时间线和四个视觉样本，并验证两进程重开不重放模型调用；Agent 命令桌面覆盖 image-edit/TTS 固定媒体路径。`test/agent-flow-coordinator.test.ts` 覆盖共享目标 FIFO、等待/恢复和四路独立并发；video adapter、media review、save IPC 与 async executor 定向回归通过。多参考视频双进程验收逐项关联异步 task/media 事件，project.save 生命周期逐 trace/span 配对；`verify:logging`、lint、node/web/model 类型、model-runtime 2 项与构建通过。Electron-as-Node 全量 Vitest 为 175 文件、2003 通过、1 跳过。宿主 Node 24.12 运行标准 `npm run verify` 时，20 个 better-sqlite3 测试文件受 ABI 140/137 不匹配影响（331 项）；相同套件通过仓库 Electron 运行器复验。优化 UI 首项通过，组合 UI runner 因会重写固定 QA 路径而停止，完整 UI 门禁没有记为通过。旧源码完整 verify（175 文件、2001 通过、1 既有跳过、model-runtime 2 项）不包含这些新修改。

边界：A/V 模型只收到四个视觉样本，不宣称完整逐帧语义理解。旧任务重启后的祖先 trace 无法追溯时保留 `correlationMissing`；本地夹具不证明真实计费、远端撤回、实机掉电或完整跨操作 trace 树。

### 2026-10-18 LOG-06 主进程退出诊断 drain 补充

修复 `src/main/diagnostics/service.ts` 的退出收尾：正常退出会串行等待当前分片写入确认并循环排空所有已接收批次；超过2秒或分片写入失败时，session 保留 `ended=false` 且不写 `endedAt`，避免把日志不完整报告为正常结束。session `startedAt` 固定为创建时刻。没有新增事件或诊断字段，复用现有 `session_started` / `session_ended` 与未完整会话检测。

影响判断：主进程退出时的诊断写盘及完整性标记；不改变 Agent 任务/节点终态，不回滚业务状态。失败路径保持尽力写盘，退出 drain 不向调用方抛出写入失败。

验证：`test/observability/diagnostics-storage.test.ts` 覆盖 scheduled write 确认、513条跨批排空、写失败标记和2秒超时标记；既有 renderer IPC drain/拒绝丢弃覆盖在 `test/observability/agent-renderer-diagnostics.test.ts`。定向测试23/23通过，日志门禁、Node/Web typecheck与Electron/Vite构建结果见 `qa/agent-comprehensive/run-20261018-log06-main-drain-fix-v1/execution-manifest.json`。

边界：这些是服务层与renderer传输测试，没有注入真实Electron关窗期间的IPC拒绝/慢确认，也没有组合验证诊断写失败和Agent业务终态；因此 LOG-06 主用例仍未执行。本次未调用真实模型、供应商、付费服务或外部HTTP。

### 2026-10-18 LOG-06 生产窗口关闭前的 renderer drain

`src/main/index.ts` 现在拦截用户关闭窗口，先调用 renderer 暴露的窄 drain bridge，等待现存队列及所有 IPC 确认后再销毁窗口；退出中的多窗口 drain 复用同一 Promise。非 macOS 最后一个窗口的 renderer drain 与 main 队列写入共享2秒截止时间；macOS 单独关窗会保留应用会话，之后真正退出再开始退出预算。`render-process-gone`、renderer 拒绝/超时或已丢弃事件会让会话完整性保持 false。`flushOnQuit` 接收上游完整性和剩余等待毫秒数，仍尽力写 main 队列，但只在 renderer 与 main 两段均成功时写 `ended=true`/`endedAt`。没有新增事件、schema字段或敏感内容。

验证：`diagnostics-storage.test.ts` 22项、`renderer-shutdown.test.ts` 5项、`agent-renderer-diagnostics.test.ts` 2项定向回归共29/29通过。多窗口预算修正后的最终 `npm run verify` 当前工作树快照通过（run-4JSsYX），包含 lint、Node/Web/model 类型、190个 Vitest 文件2362通过/1跳过、model-runtime 2/2、日志门禁、优化 UI、Electron/Vite build 与桌面 fixture。完整证据与哈希见 `qa/verification/run-4JSsYX/execution-manifest.json`。

边界：新增 Vitest 验证 drain helper 的成功/空队列/丢弃/异常/超时及 session 标记，并由生产构建和全量桌面 fixture 验证接线可编译；没有对正式应用真实窗口关闭时的慢 IPC 确认或拒绝做实机故障注入，也没有将诊断写失败与 Agent 业务终态合并成一次桌面故障场景。因此 LOG-06 主用例仍未执行。定向诊断回归没有模型、真实供应商、付费或外部 HTTP 调用。


### 2026-10-17 Coordinator 暂停恢复固定输入提交回执

协调器在人工暂停并继续后重新描述候选节点时，按项目和确定性 submission ID 复用既有固定资产提交回执；入口仍先校验已锁定的协调范围。复用既有 `agent.coordination.started/completed/failed` 与 `model.request.*` 生命周期事件，不新增日志事件或诊断字段。固定资产引用及内容不写入日志，错误仅使用已有安全阶段和稳定错误码。回归模拟暂停期间 graphVersion 前进并确认恢复决策仍使用相同固定输入引用；协调器/资产定向回归63/63通过，typecheck与Electron桌面执行/重开均通过。诊断生命周期配对、脱敏检查通过；真实供应商、付费服务、外部HTTP请求均为0。证据见 `qa/agent-comprehensive/run-20261017-agent-hum07-pause-stop-desktop-v7/`。

### 2026-10-17 A/V 审核时间线一致性

固定音视频审核证据现在除验证音轨偏移和相对视频结尾差外，还要求 `audioEndMs = audioStartMs + audioDurationMs`，拒绝互相一致但与原始起点/时长矛盾的结束时间。复用现有 `node`、`model.request` 诊断生命周期；无新增日志事件或字段，矛盾证据在媒体审核守卫中被拒绝，时间戳、固定媒体引用和正文不记录。33项媒体边界与4项审核守卫/复核通过；另有2进程桌面媒体审核/重开通过，诊断脱敏断言通过，使用本地媒体和合成模型，真实供应商、付费服务、外部HTTP请求为0。证据见 `qa/agent-comprehensive/run-20261017-agent-med04-desktop-v1/`。

### 2026-10-17 Agent 命令 IPC 拒绝自有 `__proto__`

`NodeExecuteCommandSchema` 在 Zod 对象解析前检查原始输入是否自有保留键 `__proto__`，避免对象解析先移除该键导致严格校验漏过。IPC 继续复用 `command.operation.started/failed`，固定失败码为 `FLOW_INPUT_INVALID`；拒绝发生在账本预留及 renderer grant 派发前。诊断只保留安全阶段/稳定码，不记录保留键、字段值或原始错误；无新增事件/字段。命令 IPC、账本、意图、执行器、视频审核及请求边界6个测试文件166/166通过；完整 `test/agent-flow` 范围28文件544/544通过；Node/Web typecheck通过。隔离测试，真实供应商、付费服务与外部HTTP请求均为0。证据分别见 `qa/agent-comprehensive/run-20261017-agent-sec02-prototype-fix-v1/` 和 `qa/agent-comprehensive/run-20261017-agent-flow-regression-after-sec02-med04-v4/`。

### 2026-10-17 Agent 结果文本复制

Agent/审核/建图只读结果允许原生鼠标选文；节点选中后不把选文手势交给画布拖动逻辑。此为呈现与指针路由修复，不改变任务、执行、持久化或诊断路径，不新增日志事件/字段；原有节点与诊断生命周期保持不变。隔离浏览器 SEC-08 的输出复制、纯文本安全、详情面板及错误状态断言通过，外部请求0；指针策略单测5/5、Node/Web typecheck通过。证据见 `qa/agent-comprehensive/run-20261017-agent-sec08-output-copy-fix-v4/`。未覆盖实际 Electron IPC 权限和独立人工验收。

### 2026-10-17 LOG-04 opt-in 错误栈脱敏修复

`s​​afeStack`（实际标识为 `safeStack`）不再输出异常 message，只保留白名单错误类型与路径/私密值脱敏后的栈帧；`DiagnosticsProducer` 将 `privateValues` 传入错误栈脱敏。成功及失败的合成 Agent 生命周期事件经过现有 producer、诊断存储和 ZIP 导出路径，检查所有 ZIP 文本文件未发现 prompt、response、media/base64 或凭据标记。复用既有诊断错误/业务生命周期，无新增事件或字段，未改变业务记录。`test/observability` 7文件54/54、Node/Web typecheck通过；真实Agent运行、供应商、付费及外部HTTP请求均为0。源码未发现生产 `withStack:true` 调用；不宣称运行级Agent UI验收。证据：`qa/agent-comprehensive/run-20261017-agent-log04-stack-fix-v1/`。

### 2026-10-17 AST-05 多成果输出集合物化

Agent 多成果固定资产集合的 renderer 物化路径继续复用现有 `node.output_validated`、`node.document_materialized` 与 `node.completed/failed` 生命周期；不新增日志事件或字段。集合引用、成果正文及媒体内容不写入诊断事件。验证包含双进程桌面成功/重开、双session脱敏扫描、输出集合12/12和 `test/agent-flow` 28文件545/545；模型fixture 5次，真实供应商、付费服务及外部HTTP请求为0。证据：`qa/agent-comprehensive/run-20261017-ast05-output-set-fix-v3/`。

### 2026-10-17 CFG-03 缺失决策模型前置拒绝

Agent 手动启动的无模型预检在 `ensureCanvasSaved`、workflow/task admission、节点状态更新和 `workflow.started` 之前结束；既有 waiting/blocked 任务仍可走继续路径。用户可见原因由节点内联错误提示呈现；被拒绝的无模型启动不产生 `agent.desktop`、workflow、node、task、command、save 或 model.request 事件，避免把未发生的执行记成运行生命周期。隔离 Windows 解包版复测在按钮点击后、应用关闭前未看到新增诊断事件；关闭应用阶段产生的 `project.save` 单独归属于退出快照，不归因到按钮拒绝。证据与哈希见 `qa/agent-comprehensive/run-20261017-cfg03-no-model-preflight-v1/`。限制：只覆盖无模型子例，禁用模型及工具/模态能力组合未测。

### 2026-10-18 CFG-03 Agent 工具调用能力证明及启动前拒绝

模型设置中的显式Agent验证复用 `configuration.validation_started/completed/failed` 和每次探测的 `model.request.*`，使用同一 trace/span 关联；事件只记录连接ID、模型ID和稳定状态，不记录提示、工具参数/结果、响应正文、密钥或fixture地址。验证状态与模型及连接能力修订绑定；设置变化后需重新验证。缺少有效通过证明时，启动/继续等入口在保存、工作流准入、任务写入和模型请求前直接拒绝，因此此拒绝不应产生运行期 Agent/workflow/node/task/command/save/model.request 事件。v3 Windows包负向复测点击阶段事件为0；退出时的 `project.save` 单独记录。正向模型目录UI复测由用户显式确认费用提示后，发出恰好两次合成fixture工具请求，`model.request.started/first_chunk/completed`分别配对且 `configuration.validation_started/completed`成对；SQLite证明状态和模型/连接当前修订号一致。UI验证是有意的供应商调用入口；两条复测均只访问loopback，真实供应商/付费调用=0。全量 `verify:logging` 和正式包逐文件哈希见 `qa/verification/run-5FkoS5/`、`qa/agent-comprehensive/run-20261018-cfg03-no-tool-calling-v3/execution-manifest.json` 与 `qa/agent-comprehensive/run-20261018-cfg03-tool-validation-ui-v3/execution-manifest.json`。

### 2026-10-17 REC-03 损坏项目打开失败与诊断导出

新增失败专用 `project.open.failed`，仅在项目记录存在但可用快照均无法读取时发出；绑定新 trace/span/projectId，attributes 仅含受控 `phase=read-snapshot` 与 `code=PROJECT_OPEN_FAILED`，不写路径、文件名、快照正文或异常文本。成功打开不新增重复生命周期事件。首页恢复提示提供最近失败时间窗的诊断导出；`DiagnosticsService.exportBundle` 先 flush 已接收队列再读取范围，避免用户刚遇到问题时丢掉尚未落盘的失败事件。Windows 解包版实际 ZIP 验收包含打开失败事件及标准四文件、脱敏通过；`diagnostics-storage.test.ts` 覆盖排队事件在导出前 flush。证据与哈希见 `qa/agent-comprehensive/run-20261017-rec03-recovery-ui-v2/`。

### 2026-10-18 C4 单条已提交 Agent 成果的显式恢复呈现

专业 Agent 的恢复仍复用 `agent.desktop.started/completed/failed`；成功补呈现复用既有 `agent.runtime.resumed/completed`、`command.recovery.*`、`node/workflow` 与项目保存事件，不新增事件名或字段。reconcile 只核实持久化事实并将单一 committed 回执标为“固定成果待呈现”；restore 只允许单条、范围内、输出引用可解析且当前画布无冲突的命令，随后将同一 task 完成并返回固定资产引用。pending/unknown、多个 committed 回执、父/协调任务或不匹配的画布呈现不能补呈现；不会调用模型或派发命令。诊断继续只记录受控阶段、状态和稳定原因，不记录目标文本、输入/输出正文、模型响应、fixture URL 或隔离路径。

69项命令台账定向回归通过，覆盖单条回执可恢复及多个 committed 输出保持 fail-closed；当前源码构建的正式 Windows 解包版两进程场景通过：A 强杀、B 重开、事实核对、显式补呈现后原 task 完成且同回执输出进入 Agent 节点。模型请求总数保持4、命令仍为1；真实供应商/付费/外部HTTP为0。两session 111条事件JSONL无坏行/重复eventId/固定输入输出与fixture路径标记，重开进程 desktop 生命周期配对通过，数据库只读完整性检查为 `ok`。Node typecheck 与 `verify:logging` 通过。证据及应用bundle/截图/数据库hash见 `qa/agent-comprehensive/run-20261018-rel02-m08-explicit-restore-v1/execution-manifest.json`。该子场景仅覆盖单一 committed 本地处理命令，不证明异步供应商已接受但无回执或完整 REL-02/M08。

### 2026-11-05 桌面启动器旧实例识别

- 范围：`scripts/launch-latest-desktop.ps1` 将源码 Electron 进程按程序路径和项目参数识别，打包进程按本项目路径识别；仅发送正常窗口关闭请求并等待，未退出则停止启动，不强制结束或处理其他 Electron 应用。
- 日志影响：复用启动器原有控制台阶段与关闭失败提示；没有新增诊断事件或敏感字段。启动器不在统一诊断事件覆盖内，未扩大全链路覆盖；实际桌面关闭、保存与异常场景仍待验收。
- Agent 接入：不改变外部接入操作、Schema、持久化或协议；不涉及。

### 2026-11-05 技能设置说明和默认示例显示

- 技能说明通过独立弹窗展示，提供复制说明及示例；未绑定的内置示例在选择列表隐藏，已绑定的固定快照仍可见并保留。技能安装、数据库、执行路径和节点配置结构不变；并未删除存储中的内置技能。
- 日志影响：显示和复制操作不新增文件、技能安装或执行路径，不记录技能正文；沿用技能库已有诊断覆盖。外部 Agent 接口和 Schema 不变。弹窗可视、剪贴板和真实安装交互仍须桌面验收。
- 目录上传修复：渲染端去掉浏览器添加的所选根目录前缀，再交给原有包解析器；跨根和嵌套目录仍拒绝。解析失败仍由界面报告，未新增诊断事件；安装阶段沿用现有 IPC 路径，不记录技能内容。渲染端本地解析失败的结构化诊断仍是现有盲区，尚未做真实桌面上传和日志脱敏验收。

## 2026-11-05 节点细节调整

图片拆分产物命名调整为「图N原图名」，主进程落盘、公共拆分执行器和浏览器模拟保持一致。复用原拆分 request/response、节点终态和 media materialization 诊断，没有新增正文或路径字段。Vidu UI/公共能力表时长下限为 4 秒，历史配置由公共归一逻辑处理；即梦模型区间未改变。端口与节点操作契约版本未改变。

下拉方向、输入描边、网址展示、复制反馈、续接位置、节点悬浮和选中效果为 renderer 交互调整。剪贴板沿用原 IPC，成功/失败仅映射用户提示。未新增模型或持久化旁路。验收包含 node-refinements 浏览器脚本及图片拆分、视频能力和续接位置回归测试。

### 2026-11-06 多选与分组外框

节点标题已纳入卡片边界，多选底框与分组框取消旧的标题外溢补偿，上下保留相同的 12px 屏幕边距；多选工具图标统一为 16px，并与画布工具栏使用相同颜色和悬浮反馈。仅呈现和选框几何调整，不改变分组数据、执行、保存及外部 Agent 协议；日志影响不涉及。浏览器隔离画布已验证多选和分组留白、工具图标尺寸；未验证所有缩放与主题。

### 2026-11-06 模型设置入口调整

项目首页新增全局模型设置入口，画布内移除入口并保留缺模型的首页指引；未改变模型配置、模型调用、密钥或保存路径。日志影响不涉及，沿用已有模型设置和调用诊断；外部 Agent 操作与 Schema 不变。实际桌面交互及缺模型状态的指针验收仍待验证。

### 2026-11-06 供应商密钥选择导出

- 用户在加密导出时显式多选供应商；主进程拒绝空、重复和无效 ID，仅解密所选供应商并沿用 v1 AES-GCM/scrypt 文件格式。旧文件仍可导入；旧的未传选择参数导出调用会明确拒绝，不再默认导出全部。一个供应商的密钥及其模型配置整体导出，不实现逐模型密钥隔离或设备绑定。
- 诊断：`provider.export.started/completed/failed/cancelled` 由 gateway IPC 负责，含 trace/span、固定阶段、稳定代码和成功数量；不记录密码、密钥、文件路径、供应商名或原始异常；写日志失败不改变业务结果。用户取消和校验失败分别记录终态。渲染页仅发送所选 ID 与密码到既有本机 IPC。
- 验证：隔离测试验证仅导出选中项、加密文件不含明文、错误密码拒绝及旧 v1 导入；浏览器模拟验证多选参数。尚未真实桌面文件对话框、日志拒写及脱敏包验收；历史供应商导入及原有写入恢复盲区不因本次修复而消失。
- 外部 Agent：该导出仍为桌面 UI IPC，未开放 CLI/MCP/HTTP；导入文件 Schema v1 未更改，外部公开能力与项目包不变。此前未实施的离线设备授权和密钥设备绑定仍未支持。


### 视频操作缩略图与资源卡片（2026-11-07）

视频操作工作台复用 `media.videoThumbnails` 生成预览轨道。该 IPC 记录独立 trace/span 的开始、完成或失败终态，失败标记 input 或 generate 阶段，完成记录实际生成数量与耗时，不记录媒体路径、原始异常或图片数据。单帧提取失败可能返回空缩略图，数量可用于识别，具体逐帧失败原因仍未覆盖。诊断写入失败不影响业务结果。资源卡片图标从最新修订已有组件类型推导，不产生文件或保存操作；资源包导入按钮复用既有导入与日志路径。


### 画布侧栏与素材批量操作（2026-11-07）

素材批量删除复用现有逐项删除 IPC。renderer 通过 `media.batch_delete_*` 记录取消、开始和完成/失败，关联 projectId、traceId、spanId，属性只保留请求、成功和失败数量。部分失败保留失败项的选择，界面报告实际删除数量。浏览器隔离测试用 IPC 替身验证了部分失败和结构化事件。单文件删除继续走现有媒体 IPC，本批未逐项验证物理文件或磁盘故障。运行详情、诊断包导出、历史回溯和素材批量导出复用既有处理与日志路径。

2026-11-07 视觉接续：资源摘要新增可选 videoPreviewPath，取自最新修订已有视频组件路径；桌面封面复用媒体协议预览已有文件，无新增写入或生成调用。外部 library.search 继续由字段白名单过滤路径，Schema 不变。星场、悬浮光、节点媒体比例、侧栏、历史与分组呈现不涉及业务日志。定位、历史保存/回溯、视频操作继续复用既有事件。本轮日志影响为呈现调整，错误语义与执行终态沿用原路径。

2026-11-20 视频标题栏定位改用公共媒体文件按钮，复用既有 `media:reveal` 的媒体 ID 解析和资源管理器定位。此操作为桌面呈现辅助，未新增运行事件、文件读写、外部操作或诊断字段。浏览器回归核对视频素材与生成视频的媒体 ID 和画布位置，覆盖到调用边界。

2026-11-07 分组数量圆点：仅移除描边与黑色阴影、减缓缩放和光晕呼吸；不涉及执行、数据、日志或外部接入路径。

2026-11-07 侧栏对齐与说明精简、视频操作归入公共底栏：仅展示布局/文案变化，不涉及执行、模型、媒体导入处理或数据保存路径；不新增日志。定向验收覆盖32种节点四个页签、标题中线及视频底距/居中/16:9。

2026-11-07 时间轴指针：截取播放线与抽帧游标统一双线圆角拖柄、1.5px细针；抽帧保留28px拖动热区。仅CSS呈现变化，不涉及执行、媒体处理、保存或诊断路径，无新增日志。浏览器验证样式一致、拖动不跳位及模式切换尺寸稳定。

视频截取播放针简化为圆点与细线：纯样式变化，不涉及执行、媒体处理、保存或日志。

2026-11-07 新增外部操作 `library.create_resource`：由本机已存在图片路径创建单图图片资源（名称+可选描述/标签）。受理/拒绝/终态复用 dispatch 现有 agent.access.started/completed/failed/unknown 事件，attributes.operation=library.create_resource，无新增事件或字段；响应与诊断不回传源文件路径、图片字节，标签与描述不入日志（仅回传资源ID/修订号/标题/图片sha256）。见[台账12](local-agent-access/12-library-create-resource.md)。

AI 对话工作区视觉重排：移除可见角色标签，保留无障碍消息角色；重排输入区与设置区。发送、流式回复、模型调用、附件、技能绑定与持久化路径沿用原实现，无新增日志。

2026-11-07 资源库卡片封面竖图完整显示：library-resource-cover 与资源选择器紧凑卡片 img 由 cover 改为 contain，仅 CSS 呈现变化，不涉及执行、数据、日志或外部接入路径。新增 scripts/assign-figure-pose-category.cjs 走公共 IPC（saveLibraryCategory/publishLibraryRevision）建「人物站位」分类并归档未分类图片资源，不新增外部 Agent 操作或日志。

2026-11-07 封面留边改白色填充：contain 留边区域以 #fff 填充（与白底姿势线稿无缝融合，横竖混排网格节奏一致），仍仅 CSS 呈现变化，不涉及执行、数据、日志或外部接入路径。

### 资源库批量管理

资源库批量删除复用现有逐项删除接口，关联同一 trace/span 记录取消、开始及成功或部分失败，属性只含数量；失败项保留可重试。批量导出按所选资源 ID 复用已有资产包导出及其诊断，不记录资源名称、内容或路径。

## 2026-11-07 AI 对话 Skill 与节点库 CLI/MCP

六项操作复用 agent.access 生命周期、幂等账本和 SkillStore 的 skill.library 事件；安装读取/解析错误统一脱敏 SKILL_PACKAGE_INVALID，版本冲突保留 SKILL_VERSION_IMMUTABLE。绑定经桌面准入和保存后核对，超时/无法核对维持 unknown；模板读取正式图只保存技能配置。排除名称、正文、参考、源路径及聊天记录，测试验证摘要/日志不泄漏。无模型执行、网络调用或新的业务事件。边界见 docs/local-agent-access/13-chat-skills-node-library.md。

## 2026-11-08 资源库外部接入（F7 library 族，19 项操作）

外部资源库操作的分发/准入/终态复用 dispatch 现有 `agent.access.started/completed/failed/unknown/rejected` 生命周期，`attributes.operation=library.<family>.<action>`，`phase` 区分 `validate/library-validate/library-create/library-revision/library-delete/library-archive/library-folder/library-collection/library-category/library-version/library-materialize/desktop-ownership`，`code` 为稳定回执码；**未新增事件类型**。GUI 侧既有 `library.*` 域事件（categories/transfer/revision_published/mutation_failed/materialization_*）保持原样。

物化到画布（新增关键路径，唯一新增事件为复用现有事件族的两条终态）：
- `library.materialization_completed`（成功，attributes：operation / phase / nodes / assets）：表示资源文件已复制为项目受控媒体、节点已经桌面握手创建并保存、回执节点已与落盘图核对；不记录资源标题、正文、文件名或路径。
- `library.materialization_failed`（失败，attributes：operation / phase / cleanup）：`cleanup=completed` 表示准入前失败已补偿删除本次复制的项目媒体；`cleanup=incomplete` 表示补偿未完成（可用 `library.materialization.discard` 按 usageId 重试）。准入后失联不记 failed，按 unknown 交给 `project.open`+`graph.get` 核对。
- 开始由 dispatch 的 `agent.access.started` 承担（同一 trace/span），不重复记终态；物化前的纯校验失败只有 dispatch 生命周期，不额外发库事件。

脱敏边界：资源标题/描述/标签/组件正文、导入的本机源路径、blob 相对路径、项目媒体相对路径、资源包内容一律不入事件与回执（回执只回受控 ID、哈希、MIME、尺寸、修订号与节点 ID）。`library.resource.get` 的正文只在显式 `includeText` 时回给调用方，不写日志。测试断言事件序列化串不含临时数据目录、资源标题、描述与源文件名。

失败语义：写操作沿用幂等账本（同键同参重放原回执、同键异参 IDEMPOTENCY_CONFLICT）；批量删除逐项回执，单项失败只写回执码不写日志正文；物化准入前失败=failed（媒体已补偿），准入后失联=unknown（媒体保留）。日志写入失败不改变任何业务结果（`emitGatewayEvent`/`emitDomainEvent` 内部 catch）。未覆盖边界：GUI 页面内逐项点击产生的 renderer 事件不在本清单范围；`scripts/check-logging-bypass.mjs` 与真实安装包日志导出未在本包重跑。

## 2026-11-08 F7 包传输外部接入（project.import / project.importStructure / library.import / library.export）

四项操作复用 dispatch 现有 `agent.access.started/completed/failed/unknown` 生命周期：开始与终态事件各一条，`attributes.operation` 为操作 ID，`phase` 区分 `package-path / project-import / project-import-verify / structure-import / structure-import-verify / library-import / library-import-verify / library-export`，`code` 为稳定回执码（`PACKAGE_INVALID / PACKAGE_VERSION_UNSUPPORTED / PACKAGE_CONTENT_INVALID / PACKAGE_PATH_INVALID / PACKAGE_TOO_LARGE / PACKAGE_HASH_MISMATCH / PACKAGE_DUPLICATE / PATH_NOT_ALLOWED / NOT_FOUND / INVALID_INPUT / OUTPUT_EXISTS / STORAGE_INCONSISTENT / IMPORT_FAILED / LIBRARY_IMPORT_FAILED` 等）。**未新增事件类型，也未重复记终态**：GUI 侧既有 `project.transfer.*` 与 `library.transfer.*` 事件保持原样，外部路径不再双写。

脱敏边界：不记录包路径/文件名、包条目内容、项目/节点/资源标题、提示词、媒体字节或任何凭据；成功回执只在响应中返回受控项目 ID、数量、sha256、字节数与受控资源 ID。测试断言事件序列化串不含明文 API Key、包文件名与提示词正文。日志写入失败不改变导入/导出业务结果（底层 `emitGatewayEvent` 内部 catch）。

验证：`test/local-agent-transfer-access.test.ts`（9 项）覆盖导出→导入往返（节点/连线/分组/快照/配方/媒体）、媒体可读且跨项目不串用、密钥剥离（导出包与恶意导入包两侧）、损坏包与版本不兼容、中途失败后无新项目且暂存目录清理、幂等重放、受控目录边界、资源包导出回执与重复/损坏包回滚，并断言 `agent.access.started/completed/failed` 事件与失败 `code`。

未覆盖边界：真实 Electron 桌面端到端（GUI 项目页导入可见/可打开、结构包从画布菜单导出）未在本包重跑；结构包导出 `project.exportStructure` 需要渲染器当前未保存快照，外部没有等价协议，本包未开放；资源包导入的 DB 事务回滚保证业务记录不出现，但既有 `storeBlob` 在事务提交前写入的 blob 文件在极端失败下可能成为孤儿（既有 GUI 路径，不属本包文件范围），详见 `docs/local-agent-access/24-transfer-delivery.md`。

## 2026-11-08 F6 收尾：对话 chat.patch 真实画布与附件注入

- 范围与复用：外部 `graph.patch`（`node.create` chat / `chat.patch`）、`chat.read`、`chat.messages`、`node.execute` 复用 dispatch 现有 `agent.access.started/completed/failed/unknown` 生命周期；`attributes.operation` 为操作 ID，`phase` 沿用 `precheck / patch-admission / execute-handshake / chat-session` 等既有稳定值，`code` 为稳定回执码（`CHAT_NODE_REQUIRED / MEDIA_NOT_FOUND / MEDIA_NOT_RESOLVED / MIXED_PATCH_UNSUPPORTED / SESSION_NOT_FOUND / MESSAGE_INDEX_INVALID / REVISION_CONFLICT` 等）。**未新增事件类型**；权威宿主 `planChatPatch` 不写日志。
- 附件注入路径（renderer 权威宿主）：外部输入只有 `mediaId`；main 预检解析项目相对路径/MIME 后经桌面请求 `mediaResolutions` 注入，宿主写入节点正文。该路径不记录消息正文、会话标题、附件名或路径；失败 detail 只含稳定 code/index（如 `op[N]`）与受控 mediaId。
- 脱敏验证：真实 Electron 里程碑扫描 `diagnostics/**.jsonl`，断言新增聊天正文（`F6 外部追加`）、会话标题（`外部会话 F6`）与跨项目拒绝消息均未出现，同时保留既有正文/用户内容断言；`node.execute` 无已验证模型时 `run.wait` 的失败原因为稳定能力文案，不含提示词或回复。
- 失败语义：预检失败=failed（无半条消息、无孤儿媒体）；准入后失联=unknown（幂等重放原回执，不自动重发）；`chat.patch` 与几何 op 混批在 main 预检被拒绝（`MIXED_PATCH_UNSUPPORTED`），避免宿主静默丢弃其余 op。
- 边界：桌面宿主没有 chat.patch 独立 trace 事件（复用外部接入生命周期 + 既有 `project.save`），未做跨进程 trace 树对齐；模型回复的真实供应商请求未验收（无预算/无已验证连接），详见 [22-f6-closeout-delivery.md](local-agent-access/22-f6-closeout-delivery.md)。

## 2026-11-08 F8（二）Flow 命令账本协作外部接入（flow.command.lookup / availability / reconcile）

- 范围与复用：外部生命周期沿用 dispatch 既有 `agent.access.started/completed/failed/unknown/rejected`（唯一外部终态拥有者，`attributes.operation` 为操作 ID）；账本阶段复用既有 `command.operation.started/completed/failed` 事件族（与 `src/main/ipc/flow-commands.ipc.ts` 同一注册事件），`phase` 取 `lookup / manual-occupancy / saved-receipt`，`attributes` 仅 `commandId / state / versionId / code`；**未新增事件类型，也未重复记同一终态**（每个外部操作一次开始、一次账本阶段终态）。
- 关联：trace/span 由 dispatch 生成并透传给账本阶段事件，二者共享同一 trace；上下文携带 projectId/nodeId/taskId/runId（受 `safeId` 钳制）。不记录命令输入清单、资产值、用户正文、提示词、回复、路径或凭据；`commandId` 与节点/项目 ID 是受控标识。
- 失败语义：`lookup`/`availability` 的拒绝=failed（稳定码 `NOT_FOUND / NODE_NOT_FOUND / INVALID_INPUT / FLOW_NODE_OCCUPIED / FLOW_CONTROL_OCCUPIED / FLOW_REVIEW_NOT_READY`）；`reconcile` 无法从已保存运行事实确认时仍按"核对完成"返回，`data.state=pending/unknown` 且 `reason` 为账本稳定码，事件 `state` 属性同步，**绝不把 unknown 记为 success**；日志写入失败不改变外部应答（`emitGatewayEvent` 内部 catch）。
- 脱敏验证：`test/local-agent-flow-commands-access.test.ts` 断言事件序列化串不含夹具源正文/Agent 目标正文，且幂等重放不再产生第二次账本阶段事件。
- 未覆盖边界：真实 Electron 桌面段未在本包重跑（本包外部操作不经过渲染器执行，只读账本/按已保存事实结算）；GUI 窗口内既有 renderer 诊断事件不在本清单范围。详见 [29-flow-commands-delivery.md](local-agent-access/29-flow-commands-delivery.md)。

## 2026-11-08 F8（一）：Flow 观察与固定资产外部接入

- 范围与复用：外部 `flowAgent.inspect / catalog / collaboration`（只读观察）与 `flowAsset.submit / list / read`（固定资产）复用 dispatch 现有 `agent.access.started / completed / failed / unknown / rejected` 生命周期；`attributes.operation` 为操作 ID（`flowAgent.inspect` 等），`phase` 沿用既有稳定值（`dispatch / validate / desktop-handshake / task-occupancy / recovery-ownership`），`attributes.code` 为稳定回执码（`FLOW_PROJECT_INACTIVE / FLOW_MODEL_PORT_UNAVAILABLE / AGENT_NODE_MISSING / AGENT_TASK_MISSING / ASSET_PROJECT_MISSING / ASSET_NODE_MISSING / ASSET_PORT_INVALID / ASSET_REVISION_CONFLICT / ASSET_OUTPUT_UNAVAILABLE / ASSET_VALUE_TOO_LARGE / ACTIVE_PROJECT_REQUIRED / REVISION_CONFLICT / RESOURCE_BUSY / INVALID_INPUT`）。**未新增事件类型，也未重复记终态**；读取型操作只有 started → completed 两条。
- Flow 侧复用既有事件：`flowAgent.catalog` 经 `FlowAgentDesktopHost.catalog` 读技能库时，`FlowSkillStore` 仍发自己的 `skill.library.started/completed`（宿主构造时内置技能幂等导入一次）；外部读取不另发业务终态，避免同一事实两条终态。
- 新 `skill.catalog`（桌面 IPC、CLI、MCP 同源）读取封闭的来源感知元数据。库的生命周期沿用 `skill.library.started/completed/failed`，只区分目录、精确解析、准入和来源部分不可读的固定阶段/错误码；CLI/MCP 的 `agent.access.*` 仍是传输生命周期。无正文、参考路径、输入参数、端点、凭据或授权记录。未经验证的 sender/输入在目录读取前拒绝，活动项目缺失不回退到本机旧库。测试分开记录主进程用例和真实 CLI / MCP 的契约边界。
- 脱敏边界：外部接入事件只带 operation / phase / code 与 trace/span/requestId，不记录任务目标正文、协作消息正文与模型回复、固定资产取值（文本/JSON 内容）、项目文件路径、绝对媒体路径或配置正文。固定资产取值只在响应中回给调用方（文本 20k 字符 / JSON 100k 编码字符上限），不写诊断；媒体只回受控 `mediaId`、相对引用、MIME 与摘要。
- 资产提交路径：活动画布先经桌面 `flush` 保存（与 GUI `ensureCanvasSaved` 同一语义）再按落盘版本提交；占用与恢复副本沿用 dispatch 写入策略（`RESOURCE_BUSY`，phase=`task-occupancy` / `recovery-ownership`）；`FlowAssetStore` 内部仍是同一命令占用与审核结论校验，不因外部入口放宽，失败 detail 只含稳定 code 与阶段名。
- 运行中任务观察：`flowAgent.inspect` 对 running / 待启动任务只读账本事实（`ownership=ledger-only`），不触发桌面宿主的 `AGENT_SESSION_LOST` 判定（该判定需要宿主进程内运行上下文）；测试断言读取前后 `flow_agent_tasks.state/code` 不变，事件里也不出现任务目标与协作正文。
- 失败语义：生效前失败=failed（不写版本、不改画布、不写协作记录）；读取超限=failed `ASSET_VALUE_TOO_LARGE`（不截断、不伪装成功）；日志写入失败不改变业务结果（`emitGatewayEvent` 内部 catch）。
- 验证：`test/local-agent-flow-agents-access.test.ts`（15 项）断言写入成功时事件序列恰为 `agent.access.started` → `agent.access.completed`，且事件序列化串不含交付正文、私有配置与临时数据目录；`flowAgent.inspect` 的运行中分支断言账本状态不变。
- 未覆盖边界：本包只做服务级验证，无真实 Electron 桌面段；Flow 生命周期（run/pause/stop/cooperate/review/build 提交/publication）未开放，其 `agent.desktop.*`、`agent.runtime.*`、`model.request.*` 日志链路不在本包验收范围。详见 [28-flow-agents-delivery.md](local-agent-access/28-flow-agents-delivery.md)。

## 2026-11-08 F8 收官续：Flow 命令只读结算预演（flow.command.check）

- 范围与复用：`flow.command.check`（read）沿用 dispatch 既有 `agent.access.started/completed/failed` 生命周期（`attributes.operation=flow.command.check`，唯一外部终态拥有者）；账本阶段复用既有 `command.operation.started/completed/failed` 事件族，新增固定 `phase=reconcile-preview`，`attributes` 仅 `commandId / state / versionId / code`。**未新增事件类型，也未重复记终态**：每个外部 check 一次 started + 一次 completed/failed。
- 只读语义：check 在回滚事务内调用账本 `commit` 预演结算结果后整体回滚；不写命令回执、不生成输出版本、不改占用。事件 `state` 记录命令**当前**状态；无法结算时 `status=unknown`（不记 success），可结算/终态时 `status=success`。
- 关联与脱敏：trace/span 来自 dispatch 并透传给账本阶段事件；上下文只带 projectId/nodeId/taskId/runId（`safeId` 钳制）。不记录命令输入清单、资产值、用户正文、提示词、模型回复、路径或凭据；预演生成的临时输出版本 ID 不进入响应与日志。
- 失败语义：未知命令=`failed NOT_FOUND`；非法参数=`failed INVALID_INPUT`；日志写入失败不改变外部应答（`emitGatewayEvent` 内部 catch）。
- 验证：`test/local-agent-flow-commands-access.test.ts` 7 项全过；其中新增用例断言 check 前后 `flow_commands` 行与 `flow_asset_versions/submissions` 计数完全不变，预演 `wouldResultState` 与随后 `reconcile` 的真实落账状态一致。
- 未覆盖边界：真实 Electron 桌面段未重跑（本操作只读账本/已保存事实）；`prepare`/`dispatch`/`abort` 的外部主体与共享端口设计待 Lead 迁移，当前未登记，故其日志路径不在本清单。详见 [29-flow-commands-delivery.md](local-agent-access/29-flow-commands-delivery.md) 第 9 节。

## 2026-11-08 F8 收官：Flow 建图预览/提交与模型审核外部接入

- 范围与复用：新增外部操作 `flowAgent.build.inspect / propose / commit` 与 `flowAgent.review`
  （`src/main/agent-access/flow-agent-build-ops.ts`），复用 dispatch 现有
  `agent.access.started/completed/failed/unknown` 生命周期；`attributes.operation` 为操作 ID，
  `phase` 沿用 `validate / precheck / desktop-handshake` 等既有稳定值，`code` 为稳定回执码
  （`FLOW_AGENTS_UNAVAILABLE / ACTIVE_PROJECT_REQUIRED / AGENT_MODEL_UNAVAILABLE /
  AGENT_MODEL_TOOL_UNVERIFIED / FLOW_BUILD_MISSING / FLOW_BUILD_UNCONFIRMED /
  FLOW_REVIEW_CONFIG_INVALID / STORAGE_INCONSISTENT / OUTCOME_UNKNOWN` 等）。**未新增事件类型**。
- propose/review 的模型调用成功后走既有 `model.request.*` 与 `agent.desktop.*`（宿主侧）事件；
  本包不新增模型请求旁路。未发布共享宿主端口时只在 dispatch 生命周期里记失败码，不伪造宿主。
- 脱敏边界：不记录建图目标/计划/节点正文/配置、审核 criteria/feedback/资产正文、模型提示词
  与回复、文件路径或凭据；commit 的桌面握手只携带 projectId/nodeId/buildId，承载业务内容的
  预览由 main 侧宿主按 buildId 读取，不进入桌面载荷与日志。
- 失败语义：模型预检失败 = failed 且零模型请求；提交缺预览/非活动画布 = failed 且零桌面写入；
  桌面超时/失联 = unknown（不自动重发、不记成功）；提交后以持久化 committed 与已保存节点
  核对，不一致记 `STORAGE_INCONSISTENT` failed。日志写入失败不改变业务结果。
- 验证：`test/local-agent-flow-agent-build-access.test.ts` 16 项（含端口未发布、预检零请求、
  commit 缺预览、unknown、持久化核对、审核结论不可改写）；真实 Electron 里程碑 6.14 段验证
  `AGENT_MODEL_UNAVAILABLE` / `FLOW_BUILD_MISSING` / `ACTIVE_PROJECT_REQUIRED` /
  `FLOW_REVIEW_CONFIG_INVALID` / `INVALID_INPUT` 与未登记操作本地拒绝。
- 未覆盖边界：propose/review/commit 的**成功**模型与真实落盘路径未验收（无已验证模型/预算），
  其 `model.request.*` 与真实 commit 保存事件不在本包证据内；桌面 `flow-build` 动作没有独立
  诊断事件（与 graph-patch 桌面动作一致，复用外部接入生命周期 + `project.save`）。详见
  [41-flow-agent-build-delivery.md](local-agent-access/41-flow-agent-build-delivery.md) 第 4、5 节。

## 2026-11-08 F8 收官第三轮：外部命令派发与放弃（flow.command.dispatch / abort）

- 范围与复用：`flow.command.dispatch`（execute）与 `flow.command.abort`（write）沿用 dispatch 既有
  `agent.access.started/completed/failed/unknown` 生命周期（唯一外部终态拥有者，`attributes.operation`
  为操作 ID）；账本阶段复用既有 `command.operation.started/completed/failed` 事件族，新增固定
  `phase=dispatch`（Started/completed/failed 成对）与 `phase=abandon`，`attributes` 仅
  `commandId / state / code`。**未新增事件类型，也未重复记终态**：每次外部调用一次 started +
  一次 completed/failed；渲染器 grant 的既有 `command.operation.*`（IPC 入口）保持原样。
- 关联与语义：trace/span 来自 dispatch 并透传给账本阶段事件；上下文携带 projectId/nodeId/taskId/runId
  （`safeId` 钳制），`commandId` 由 main 生成。dispatch 的 completed 事件 `state=pending`
  （只表示已持久受理并交给渲染器，**不代表执行完成**）；abort 的 completed 事件 `state=skipped`。
  下发失联按 unknown 记录（保留 pending，由既有 arm 定时器/外部核对转 unknown），绝不记 success。
- 脱敏：不记录命令输入清单、固定资产取值、Agent 目标正文、提示词、模型回复、项目/媒体路径或凭据；
  账本 `principal` 只入库，不进入事件。日志写入失败不改变外部应答（`emitGatewayEvent` 内部 catch）。
- 验证：`test/local-agent-flow-commands-access.test.ts` 12 项全过；其中断言 dispatch 受理事件
  `state=pending`、`agent.access.*` 生命周期成对，且事件序列化串不含夹具正文/资产值；
  abort 拒绝路径只记录稳定 code（不记录回执正文）。
- 未覆盖边界：真实 Electron 桌面段（真实 grant/执行/保存）未重跑；付费族只验证确认闸门，未触达供应商；
  renderer `flush` 无强制保存分支（外部 dispatch 在未保存编辑时会被渲染器 revision 校验如实
  skipped/unknown），详见 [29-flow-commands-delivery.md](local-agent-access/29-flow-commands-delivery.md) 第 10.5 节。



2026-11-10 即梦退出与选区补输入：GUI 退出记录 dreamina.logout.started/completed/failed，CLI/MCP 复用 agent.access 操作事件；只记录阶段和关联 ID。运行期补输入复用节点输入阶段与工作流终态，媒体复用导入诊断。临时正文、文件内容和授权材料不入日志。验证及范围见 [交付说明](local-agent-access/66-workflow-inputs-dreamina-logout.md)。

保存节点运行复用模板插入及统一工作流执行器。确定缺项在运行启动前收集，实际注入、素材导入和执行终态沿用原有诊断，临时值不写日志。

node.runPlan 为只读预检，复用 Agent 请求诊断，返回端口元数据，未收集输入正文或媒体内容。

## 2026-11-10 组合能力 P1（定义/版本/草稿存储与 IPC）

新增 composite_capabilities/composite_versions/composite_drafts（M25）与 composite.search/draft/publish/validate/archive IPC。路径均为本地 SQLite 同步读写，不访问网络、不调用模型、不写媒体；发布校验失败以 IPC 错误 envelope 返回，不伪造成功。证据：composite-manifest/repo/build/agent-access/db-migrations 共 20 项测试通过，guard:agent-parity 与 verify:agent-access 通过。日志影响：P1 不新增执行事件；composite.run.* 等待/恢复事件在 P2/P3 实施时登记，当前不得声称已覆盖。未覆盖：真实 CLI/MCP 进程调用、桌面 UI 点击、重启恢复。

## 2026-11-11 节点流 W1（文本调用闭环、草稿/发布、固定嵌套）

新增 `composite.run.started/completed/failed/cancelled`、`composite.run.step_failed`、`composite.draft.saved/save_failed`、`composite.publish.started/completed/failed`。运行事件由 `main/ipc/composite.ipc` 在运行账本入口发射：每次调用一次 started，`runFinish` 只在状态真正转换时记一次终态；`traceId` 使用节点流自身 runId，`parentRunId` 关联外层调用，`instanceNodeId` / `projectId` 定位实例，`outputPortCount` / `stepCount` 为计数。步骤失败记 `composite.run.step_failed`，只带 stepKey、nodeType 与稳定 code。草稿/发布事件由 `main/store/composite.repo` 发射：记录 capabilityId、version、revision、expectedRevision、created 与稳定错误码；幂等发布记 completed(created=false)，覆盖/版本倒序/修订冲突记 failed，不复制异常正文。禁止项：不记录节点正文、提示词、模型回复、媒体路径、原始请求/响应、密钥；失败事件不写 message 原文。日志 sink 缺失或写入失败时业务返回不变。证据：`test/composite-*`（运行时、仓储、运行账本、Agent 入口、编辑 manifest）通过，`test/observability/*` 全绿，`npm run verify:logging` 通过。未覆盖：真实 Electron 诊断包导出后的字段抽查、真实 CLI/MCP 进程执行段；桌面 GUI/CLI/MCP 端到端仍待 W2 验收，不能以服务级测试宣称全链路完成。详见 [W1 交付](composite/W1_DELIVERY_2026_11_11.md)。

## 2026-12-14 节点流生命周期完整性

- 发布与子引用删除共享 SQLite 写事务：异步摘要计算后，发布重新在事务中核对修订、版本及依赖；删除在同一写锁下扫描项目/运行/发布版本。复用 `composite.publish.started/completed/failed`、`composite.delete.completed/failed`；即使发布被格式、摘要或引用条件拒绝，也有一对同 trace 的开始/终态，删除引用拒绝携带稳定 code。草稿同时提交修订与目录元数据，复用 `composite.draft.saved/save_failed` 覆盖修订冲突与存储失败。
- 固定执行先验证发布快照及摘要，不信任展示缓存；预检拒绝沿用公共执行失败诊断。本地拆分保留 `composite.unpack.*` 预检/提交阶段：不使用来源不明的备份代替最新图，遇到残余实例或仍在运行/等待的目标均拒绝并保留原图。历史保留，日志不写节点正文、配置、媒体路径、完整摘要或原始异常。读取目录/升级预检不产生重复写入事件。
- 验证：`test/composite-diagnostics.test.ts`、`test/composite-repo.test.ts`、`test/composite-reference-protection.test.ts`、`test/composite-unpack.test.ts`、`test/composite-w3-upgrade.test.ts`。专项使用真 SQLite、多进程 WAL 和隔离项目文件，未验证原生 IPC 传输、诊断包输出、机器断电或正式模型调用。

## 2026-11-11 节点流 W3（多类型、实例升级、引用保护、固定版本引用）

新增 `composite.archive.changed`（capabilityId、archived 开关）、`composite.delete.completed`（capabilityId）、`composite.delete.failed`（capabilityId、稳定 code），均由 `main/store/composite.repo` 在归档开关真正变化/删除事务提交或失败时发射，phase=repository。引用保护阻断（CAPABILITY_IN_USE）走 delete.failed 的稳定 code，不记引用明细正文。运行期守卫（RECURSIVE_COMPOSITE / DEPTH_EXCEEDED / EXPANSION_BUDGET_EXCEEDED）沿用 W1 运行终态事件，failurePhase=runtime，不新增事件。实例升级（composite.upgrade.apply）复用 graph.patch 写口与既有运行事件，不新增事件；发布预览/升级预检为只读，不产生事件。脱敏红线不变：不记正文、提示词、媒体路径、原始异常。证据：定向 24 文件 186 项、桌面 CLI/MCP 22 项（qa/w3-desktop-acceptance）、GUI 13 项（qa/w2-gui-acceptance，自动化驱动）通过，`npm run verify:logging` 通过。未覆盖：人工点击、诊断包字段抽查、真实模型运行（W4）。详见 [W3 交付](composite/W3_DELIVERY_2026_11_11.md)。

## 2026-11-13 Agent Flow AF-01（阶段契约与固定顺序协调、输出端口同源派生）

新增 `agent.coordination.stage_dispatched`（stageKey、carrierNodeId、inputCount）、`agent.coordination.stage_entry_blocked`（stageKey、稳定 code、missingCount）、`agent.coordination.stage_human_decision_missing`（stageKey、missingCount），均由 `main/agent-flow/coordinator-host` 在固定顺序模式分派阶段/进入条件受阻/等待人工采用时发射，已登记 `src/shared/observability/events.ts` 白名单。只记阶段身份、承载节点 ID、计数与稳定原因码；阶段目标、完成条件、输入正文、交付内容、人工意见一律不入日志。固定顺序推进的开始/唯一终态仍复用既有 `agent.coordination.started/completed/failed`，不重复终态；专业子任务执行沿用公共 `agent.desktop`/`model.request`/command/node/asset 生命周期。ai-process/human-task 输出端口改由保存配置派生（flowDeclaredOutputPort），不新增执行事件，资产登记/命令回执沿用既有阶段。旧模型协调模式语义与日志不变。证据：`test/flow-stage-contracts.test.ts`（11）、`test/flow-fixed-order.test.ts`（6，含零主控模型调用、缺字段/缺人工决定不越过、发布中断 reconcile 不重放）通过，既有 coordinator/runtime/command-ledger/assets 等 10 文件 286 项回归通过，`guard:agent-parity` 三关全绿。未覆盖：真实 GUI 鼠标共创、真实模型固定顺序长任务、诊断包导出字段抽查。


### 2026-11-20 画布工具栏全局搜索

- GUI 在已有读取接口上合并画布节点、项目素材、资源库和节点流。画布内存筛选无磁盘或网络请求。项目素材、资源库、节点流模板和组合清单读取分别产生 `search.read.started` 及唯一的完成、失败或取消事件。常驻输入框开始一次有效搜索时加载项目素材和节点流。结束搜索或切换项目取消未完成的读取跟踪，替换关键词取消旧资源库查询的跟踪，迟到结果不会覆盖当前展示。
- 诊断仅记录固定来源枚举、项目与调用关联 ID、时间和终态。关键词、节点正文、资源内容、路径及原始返回均不进入事件。资源定位复用现有资产、资源库和节点流面板。
- 验收范围：浏览器模拟数据验证来源图标、自动聚焦、结果定位、读取失败和脱敏，并逐 trace 核验开始与唯一终态。CLI/MCP 复用现有按来源查询，节点流正文匹配由共享服务测试覆盖。未做桌面真实资料库的大规模读性能测试。

- 搜索结果拖放复用现有模板、节点、素材与资源添加路径。已发布节点流和资源库结果的异步读取，复用 `search.read.*` 的开始与唯一终态，固定来源为 `published-flow-drop` 和 `resource-drop`。既有资源实体化及画布持久化承担原有日志，不重复写终态。纯移动和布局不新增执行日志。


### 2026-11-20 生图协议路由修复

- 生图与 P 图按供应商协议选择驱动。OpenAI 兼容中转接入现有 Images 路径，ToAPIS 保留参考图上传和任务式流程。生图继续由公共网关记录请求开始和唯一终态。
- ToAPIS 上传 HTTP 失败保留状态码和 `TOAPIS_UPLOAD_FAILED`，归入上游失败。404 诊断标记不可重试，且无任务受理或下载事件。测试断言上游响应正文不写入结构化诊断。
- 验证使用真实 OpenAI 兼容 SDK 与模拟 HTTP 响应，确认 `gpt-image-2.6` 的参考图与模型同一请求提交到 `/images/edits`。未向真实供应商提交付费任务。


### 2026-11-20 同步生图等待上限

- OpenAI Images 同步接口的生图与 P 图有 4 分钟等待上限，覆盖响应头和完整响应体。取消同步传输与远端任务取消独立，超时和连接中断不会在 SDK 内重复提交。
- 生图复用既有 `model.request.*` 生命周期。同步 P 图补齐请求开始和唯一终态，以项目 ID 和请求 ID 关联，旧调用缺少画布 trace 时仍标记关联缺失。超时归类 `REQUEST_TIMEOUT`，响应连接中断保留 `IMAGE_RESPONSE_INTERRUPTED` 和可用的 HTTP 状态、底层错误码。
- 回归覆盖超时中止、一次提交、未接收完整响应时不入库、HTTP 200 后断连以及响应内容脱敏。真实供应商本轮未再提交。

### 2026-11-20 生图参考图顺序与 @ 选择

共享生图执行器在原有请求前 trace 记录参考图数量和整理阶段，沿用现有模型请求开始和终态。日志不包含提示词、引用名、媒体路径或图片数据。浏览器浮层只改变呈现，不新增诊断事件。回归验证已连接未点名的图优先、请求内编号保持原指向、无 @ 的旧提示词保持连线顺序。

2026-11-20 三节点链修复：思考事件只进入流式进度，正式正文为空时由现有节点执行器记录失败终态，日志不写思考或正文。自用版发现已有设备密钥库时复用原设备适配器，启动日志只记录接入动作，生图失败仍走既有请求诊断。定向测试覆盖正文为空及正文与思考并存、引用拼接和卡内滚动；真实供应商请求未重放。

2026-11-21 节点引用与 AI 处理正文修复：引用复用公共详情，拖选与复制走浏览器原生交互；无新增执行、存储、网络或诊断事件，引用内容及剪贴板内容不写日志。
### 2026-12-14 节点流并发验收修复（NF-7.6、NF-8.4、NF-8.6）

- 不新增诊断事件：组合父链沿用 `composite.run.started.attributes.parentRunId`，值为已落盘的父组合运行 ID，根不填；独立步骤失效沿用 `composite.run.step_failed` 和工作流资源调度的排队、撤回事件。部分完成仍只写一次 `composite.run.completed`，消息为「节点流部分完成」，携带 code=`PARTIAL_BRANCH_FAILURE` 及有效端口个数；失败步骤与可用部分结果只存在业务台账，事件不写用户正文、结果、密钥或原始请求/响应。
- 对话取消只核对本地任务 ID 和本地取消回执，既有主进程 `model.request.cancelled` 继续明确远端结果未知；没有新增真实费用或网络路径。
- 验证：`test/composite-dispatch-regression.test.ts`、`test/provider-chat-stream-order.test.ts`、`test/composite-diagnostics.test.ts`。SQLite 和节点流执行器是真实路径；供应商与 IPC 传输边界使用替身，未验证真实远端撤销。

## 2026-11-20 规范审查补登记（AF-02～07、web.search、composite.run.waiting 覆盖断档修补）

核对 `src/shared/observability/events.ts` 白名单与本文条目后发现以下事件**已注册并实际发射**但本文漏登（2026-11-13 AF-01 之后断档），现按既有格式补登，不新增事件、不改发射行为：

- **AF-02 输入编制**：`agent.coordination.stage_context_compiled` / `agent.coordination.stage_context_blocked`（`main/agent-flow/coordinator-host`，events.ts:134-148）。只记 stageKey、carrierNodeId、输入计数与稳定原因码；ContextManifest 内容、节点正文、素材引用不入日志。
- **AF-05 局部返工**：`agent.coordination.stage_rework`（events.ts:145）。只记阶段身份与轮次计数；返工意见正文不入日志（意见经 ExecutionEnvelope 随命令下发，属业务数据）。
- **AF-07 人工等待**：`composite.run.waiting`（`main/ipc/composite.ipc`，events.ts:220）。记 runId、stepKey、nodeType；提交值正文不入日志。
- **C2 受控联网**：`web.search.started / completed / failed`（`main/gateway/doubao-search.ts`，events.ts:477-486）。红线已在 events.ts 声明：不记 query 正文、结果正文与响应原文；只记计数与稳定错误码。
- **节点流运行**：`composite.run.started/completed/failed/cancelled/step_failed` 与 `composite.draft.*`、`composite.publish.*` 已于 2026-11-11 W1/W3 条目登记（见上），本轮复核无漂移。

验证：`npm run verify:logging` 通过（白名单/终态唯一/transport 故障不改业务）；`test/observability/*` 全绿；grep 复核上述事件在 events.ts 与发射点一一对应。未覆盖：真实模型长任务的日志字段抽查、诊断包导出后的字段复核仍按既有条目边界执行。

2026-11-22 BL-01/03/04/05/06/07/08：图模式新增两个诊断事件——`agent.coordination.graph_stalled`（status=failed；attributes：reason=ALL_EXITS_SKIPPED|INCOMING_EDGES_UNSATISFIED、stalledNodeIds（只含节点 ID，≤512 字符）、skippedCount）和 `agent.coordination.graph_ambiguous`（status=failed；attributes：sourceNodeIds）；随后协调器沿既有 `agent.coordination.failed` 记录终态码 FLOW_STALLED / FLOW_BRANCH_AMBIGUOUS，不重复记终态。人工决定确认（BL-01）复用既有 `confirm-sensitive` 交互请求与 agent.access 调度生命周期，拒绝或超时以错误码 HUMAN_DENIED / HUMAN_DECISION_TIMEOUT 落入既有 access 失败记录；确认框里的内容摘要只展示给人，不写日志或诊断事件。校验与路由是纯函数，错误沿既有返回路径给出，不新增事件。


### 2026-11-23 节点流条目卡片去「运行」+ 改名入口

GUI 节点流面板条目卡片移除「运行」按钮（运行走画布既有路径，不新增执行路径），新增「编辑名称」入口：新增 IPC `workspace:templates:rename` 复用 `renameWorkflowTemplate` 既有 repo 事务（与外部 `node.library.update` 同一存储与校验），主进程沿 `workspace.template.rename.started/completed/failed`（events.ts 白名单已注册，owner `main/ipc/workspace-state.ipc.ts`）记录开始/终态/失败摘要。attributes 只含 `entryId`（id 类）与 `operation: 'node-library-rename'`；新旧名称正文不入日志（脱敏口径同 project-rename）；失败经 `safeErrorDetail` 截断脱敏，logger 拒写不影响业务返回。卡片动作变化本身无新增执行/网络路径。验证：`npm run verify:logging` 通过；`test/workflow-card-no-run.test.ts` 锁定三事件与 attribute 口径；`test/local-agent-node-library-access.test.ts` 覆盖同一 repo 改名事务。未覆盖：真实 SQLite 落盘后的日志字段抽查按既有 workspace IPC 条目边界执行。

接续补充（2026-11-23 同日）：条目删除改为无二次确认（用户裁决），删除路径 IPC/repo 未变，无新增或删除的诊断事件；「编辑节点」原位更新新增 IPC `workspace:templates:update`，主进程沿 `workspace.template.update.started/completed/failed`（白名单已注册）记录开始/终态/失败，attributes 只含 `entryId` 与 `operation: 'node-library-replace'`；节点正文、配置、连线拓扑不入日志。GUI 入口为全屏节点流编辑页的「保存」（与组合节点共用同一编辑页；条目载入沿 `addNodeLibraryEntry`，不另建诊断事件），与外部 `node.library.replace` 复用同一 repo 写口 `updateWorkflowTemplateContent` 与域事件口径。

### 2026-11-24 人工门禁与节点流编辑页修复（A3/A1/P0、返工预览、调色板）

- 人工等待语义：新增只读 `waitReason`（human/active-child/pending-review/blocked/paused）与阶段返工影响预览（`flowStage.reworkPreview`）。两者都是**只读投影**，不新增诊断事件；返工执行沿用既有 `agent.coordination.stage_rework`。
- 人工决定：外部 `flowAgent.run(continue)` 命中人工等待时必须经 `desktop.ask` 人工确认，否则以 `HUMAN_DECISION_REQUIRED` / `DESKTOP_UNAVAILABLE` / `HUMAN_DENIED` / `HUMAN_DECISION_TIMEOUT` 失败；当日先复用既有 access 失败记录，随后补登 `agent.human_decision.rejected`（见下节）。确认框内容不写入日志或诊断。人工采用改为绑定最近一次等待修订号，历史采纳不再冒充新交付的批准。
- 收件箱：`deriveHumanInbox` 为纯派生函数，新增主控/审核/待补输入来源；渲染层只读取运行总览与节点 meta，无新增存储或网络路径。
- 节点流编辑页：初始视图固定 100%、新节点避让已有卡片、顶栏去分隔线、编辑页打开时主画布不接管键盘（修复删除/复制/粘贴失效）、二级菜单恢复鱼眼特效与拖拽建节点。纯前端交互，无执行/存储/网络/诊断事件变化。
- 验证：`npm run verify:logging` 通过（无日志旁路）；全量测试与三关门禁见本次提交说明。未覆盖：真实模型长任务下的人工拒绝事件仍未端到端复验；`agent.human_decision.rejected` 已于同日后续补登记白名单，见下节。

### 2026-11-24 人工决定的客户端等待口径、拒绝事件与节点流人工等待

- 缺陷：BL-01 让 `humanTask.submit` 等人工决定操作在返回前 `desktop.ask` 等人点确认，但本地 CLI 客户端仍按 15s 默认响应超时；人还没点，客户端就先报 `OUTCOME_UNKNOWN / phase=connect`，而 main 仍在等待并可能随后生效（客户端以为失败、服务端后来成功）。真机脚本 `scripts/acceptance/agent-flow-human-task.cjs` 因此卡在 `humanTask.submit`。
- 修复：`src/shared/agent-access/interactive.ts` 统一「哪些操作是交互式」与「客户端等多久」；操作定义以 `interactive: true` 声明（flowGraph.confirm、flowAgent.build.commit、flowAgent.run、flowAgent.cooperate、humanTask.submit、composite.run.submitHuman、composite.run.resubmit、flowStateMachine.submitEvent、provider.package.import、provider.package.importProviders）。客户端对交互式操作等待 `HUMAN_DECISION_TIMEOUT_MS + 30s`，`run.wait` 仍按请求时长，其余保持 15s；等待上限与 main 的 `requestHumanDecision` 同源，避免两处数字漂移。
- 诊断：新增 `agent.human_decision.rejected`（events.ts 白名单，owner `main/agent-access/human-decision`，level warn）。人工决定未生效时发唯一终态，attributes 只含 `operation` / `code`（HUMAN_DENIED / HUMAN_DECISION_TIMEOUT / DESKTOP_UNAVAILABLE / ACTIVE_PROJECT_REQUIRED）/ `reason`（denied / timeout / unavailable / active-project-required）；确认框正文、任务内容、提示词与密钥不入日志；诊断写入失败不影响拒绝结果。
- 节点流人工等待：`composite` 执行器把 `status:'waiting'` 映射为 `skipped`（暂停），不再落到输出投影报「输出契约校验失败」；运行记录保持 `waiting-input`，由 `composite.run.submitHuman` + `composite.run.resume` 续跑。正常等待/续跑不新增诊断事件；外部人工提交被拒绝、超时或无桌面时复用 `agent.human_decision.rejected`。
- 验证：`test/local-agent-interactive-timeout.test.ts`、`test/human-decision-diagnostics.test.ts`、`test/composite-executor.test.ts`（9 项）通过；真机 `scripts/acceptance/agent-flow-human-task.cjs` 12 项全过（含点「允许提交」、等待→提交→续跑→公开输出）。
- 未覆盖：当日其余外围真机脚本的确认框问题见 BACKLOG BL-01 的 2026-11-25 复核记录；外部 node-run 状态枚举没有 waiting，节点流等人时 `run.wait` 仍如实报 `failed` + 等待原因，真相以 `composite.run.get` 的 `waiting-input` 为准。

### 2026-11-24 BL-10 能力目录（节点流即能力）

- 能力目录是**纯只读投影**：`flowAgent.catalog` 新增 `capabilities`（节点注册表 + 已发布节点流），不新增诊断事件、不写数据库；读取失败沿用既有 access 失败记录。目录只含能力身份/端口/参与形态/成本/网络/可调度原因，不含节点正文、配置、提示词或密钥。
- 编译与校验是纯函数（`flow-graph-compiler` / `flow-graph` / `capability-catalog`），无 I/O、无网络；新增的 `CAPABILITY_NOT_SCHEDULABLE` / `CAPABILITY_PARTICIPATION_BELOW_FLOOR` 是编译前准入错误码，由调用方以既有 access 失败路径返回。
- 兼容：FlowGraph 新增可选 `capabilityRef`，旧 `capability: id@version` 继续解析；契约快照与 change-impact 已按 `--accept-contract-change` 刷新（兼容结论：可选字段加性、无破坏性迁移）。
- 验证：`test/capability-catalog.test.ts`(10)、`test/local-agent-flow-agents-access.test.ts`(17)、`flow-graph-*` / `agent-flow-builder` / `builder-expressiveness` / `local-agent-parity` 共 192 项通过；`guard:agent-parity` 三关全绿；`test:contract` 331。
- 未覆盖：真实端口类型校验与最小输入编制（ContextManifest）随 BL-11/12；真实模型/供应商未发起计费请求。

### 2026-11-24 BL-11 FlowGraph v2（params / 真实端口 / 子图循环）

- 路由与校验是纯函数：`flow-graph.ts`（端口/params/循环体校验）、`flow-graph-router.ts`（轮次作用域）、`flow-graph-compiler.ts`（params 合并/body 重映射）无 I/O、无网络；新增错误码 `PORT_NOT_FOUND` / `PORT_TYPE_MISMATCH` / `CAPABILITY_PARAMS_UNSUPPORTED` / `CAPABILITY_PARAMS_INVALID` / `LOOP_BODY_INVALID` / `LOOP_BODY_NO_EXIT` 由既有 access 失败路径返回。
- 协调器循环轮次只写 `CoordinationRun.children[].round` / `loopIterations` 到既有 JSON 账本（无数据库迁移）；每轮 taskId 含 `loop:<round>` 关联；未新增诊断事件（避免白名单漂移），既有 `agent.coordination.graph_dispatched/completed` 继续覆盖子任务开始/终态。
- 兼容：`params` / `loop.body` 为可选加性字段，v1 图语义不变；`portPairCompatible` 下沉 shared 后画布/主进程同一实现（renderer 只重导出）。
- 验证：`test/flow-graph-v2.test.ts`(5)、`test/agent-flow-coordinator.test.ts`(51，含三节点 body 跑满两轮/独立 taskId)、`flow-graph-*` / capability / builder / parity 共 302 项通过；`guard:agent-parity` 三关绿。
- 未覆盖：`iteration/camera` 端口类型枚举、ContextManifest 最小输入编制、真实供应商参数（模型/比例/时长）端到端验收随 BL-12 及后续。
- 竞争路径加固（同日）：`getDb()` busy 超时提高到 15s、`acquireProcessLock` 对 SQLITE_BUSY 有界重试 3 次；只减少满载瞬时锁失败的假阴性，不改变占用/所有权语义，无新增诊断事件。

### 2026-11-24 固定版本节点流作为 Agent Flow 步骤

建图确认沿用桌面授权和语义版本检查。运行准入用发布仓库核对摘要，复用节点流输入预检。协调器沿用图调度事件，节点流仍由公共执行器记录子运行，命令账本在同一事务内按公开端口登记产物并保存回执。输入拒绝保留稳定错误码和 input 阶段。没有新增日志事件或正文、路径、凭据等日志字段。GUI、CLI、MCP 继续调用同一建图和运行服务，现有操作 Schema 兼容，回执沿用 outputRefs 数组。验证覆盖命令准入、双输出、重复读取回执和相关回归。安装版贯穿验收待补。

### 2026-11-24 Agent Flow 等待子流程人工交付

父流程沿用 human.wait 和已有续跑诊断，节点流沿用 composite.run.waiting 和原子运行 ID。总览只公开子运行 ID 与待提交步骤键。命令回执和子运行账本关联，人工提交值与步骤输出仅存业务账本，不进入诊断事件。父流程续跑复用现有 GUI 和 flowAgent.run（CLI/MCP），单独节点流的续跑入口会将嵌套运行引回父流程。flowRun.overview 的子项增加可选 compositeWait，旧回执可继续读取。命令账本回归覆盖等待、拒绝过早恢复、重建账本、回放和双输出提交。

### 2026-11-24 图模式 Agent Flow 局部返工

图模式复用 flowStage.reworkPreview 和 flowStage.rework。stageKey 使用画布节点 ID，影响集合来自数据边、条件引用、循环体和审核门禁。旧交付留存，受影响的人工等待撤销，取消和运行状态在同一事务内提交。环境沿用 agent.coordination.stage_rework 与 flow.rework，只记录阶段键、轮次和影响数量。总览使用同一预览与执行入口，CLI 和 MCP 输入输出结构兼容。隔离 Electron 桌面贯穿已验证从总览确认返工，审核和下游重跑并保留两份前序交付。证据见 qa/agent-end-to-end-graph/desktop/execute-report.json。

### 2026-11-24 打包版人工等待恢复

应用重启继续保留 waiting-input。原运行的项目、发布版本和摘要一致且最新人工等待已满足时，公共运行入口才允许从 waiting-input 转到 running。续跑使用同一运行 ID 和现有步骤、等待及终态事件。启动清理只标记真正处于 accepted/running 的中断运行。验证覆盖原项目匹配、重复领取拒绝、保留人工等待及中断结算。Windows 打包版已验证重启后保留父子运行，恢复后完成交付，且返工交付生成新资产版本。证据见 qa/packaged-human-task-restart/receipt.json。

### 2026-11-24 人工图片和视频交付

人工任务按项目媒体 ID 解析图片和视频。待处理提交保持原有修订校验和桌面人工确认。公共执行器将解析失败归入 input 阶段，成功沿用人工任务修订及正式输出诊断。下游固定资产沿用项目归属、MIME 和摘要校验。日志不新增文件路径或正文。独立节点的媒体提交与端口投影已有定向测试，Windows 打包版已验证内部人工任务分别提交图片及视频后续跑，公开输出使用同一项目媒体 ID。证据见 qa/packaged-human-task-media/receipt.json。

### BL-12 至 BL-14 节点流校验与缺席输入

- 发布预检通过 GUI 与 CLI／MCP 的公共校验报告端口和 Schema 失败。发布仍沿用既有发布诊断。
- 必填公开输入预检复用 `composite.run.failed` 终态，记录运行关联、`INPUT_REQUIRED` 和 input 阶段，内部节点尚未启动。
- 画布执行复用节点终态记录。必填上游跳过时记录 input 阶段和端口 ID，未运行的上游通过既有输入失败路径报告。新诊断字段不包含输入值、模型请求和本地路径。
- Agent Flow 根据已保存的执行回执和真实端口必填性传播跳过。可选边省略缺席值，人工等待仍走原有等待记录。节点流续跑回放已保存的跳过状态，不重新执行这些步骤。
- Electron 定向回归覆盖三种缺席标记、固定值兜底、必填跳过与同端口替代来源，并检查节点和工作流终态。真实 Electron 验收对照了 GUI、CLI、MCP 的内联 Schema 拒绝结果。GUI 补输入表单在必填未完成时禁用开始，取消后没有运行记录。CLI 与 MCP 无项目执行均验证缺必填输入时持久化 `INPUT_REQUIRED`、input 阶段和零内部步骤。证据见 `qa/w2-gui-acceptance/receipt.json` 与 `qa/bl-12-14-headless.log`。

### BL-15 外部调用事件来源

- 运行事件沿用原有协调账本与阶段。CLI 来源为 `agent:external:cli`，MCP 来源使用客户端声明名称的固定长度摘要。账本不写入原始名称、密钥、正文或请求。已存在的 `agent:external` 仍可读取，人工确认后的决定继续使用节点声明的角色。
- 请求增加可选来源元数据，业务操作输入与输出形状保持兼容。定向测试覆盖 CLI／MCP 来源从公共服务传至协调宿主。真实 Electron 验收切换至 reviewer 后提交 editor 节点，项目快照记录 `actor.roleId=editor`。证据见 `qa/agent-flow-human-task/receipt.json`。

### BL-16 状态和协作界面

- 总览和收件箱使用已有运行事实呈现等待原因、跳过和停滞。此调整不涉及执行或数据路径，也不新增诊断事件。

### BL-18 流程阶段状态机

- 图编译生成统一阶段。协调事件、画布投影和既有状态诊断继续使用相同的任务、节点、trace 和 span 关联。停止、失败进入对应终态，失败原因继续使用已有错误码。审核事件复用已有协调事件与投影，不记录反馈正文。
- 画布阶段卡依据协调账本的任务与修订接受可信投影，可从首次事件创建实例，并忽略同任务迟到的旧事件。真实 Electron 贯穿验收同时核对运行总览和状态卡的运行、等待人工、审核、完成四个阶段。证据见 `qa/agent-end-to-end-graph/desktop/execute-report.json`。

### BL-19 返工上限

- 图定义、建图计划与审核节点共用上限 3 和缺省 3。旧审核节点配置在解析时截断，设置面板提示有效上限。预算耗尽继续使用 `FLOW_REVIEW_BUDGET_EXHAUSTED` 和现有审核、协调诊断，不新增日志字段或正文。
- GUI、CLI、MCP 共用图定义校验。公开 Schema 的有效范围仍为 0–3，缺省值由 1 更新为 3。显式配置值和旧版本读取保留兼容。

### BL-24 MiniMax 参考音频准入

- 登记网关先检查 MIME、大小、音轨和时长，再访问供应商。失败沿用 TTS 的运行关联、登记失败阶段和 `INVALID_INPUT`。探测失败只返回固定说明，避免将 FFprobe 原始错误和本地路径写入诊断。
- 网关测试断言不合规参考在首个供应商请求前被拒绝。真实供应商登记未在本批定向测试中调用。

### BL-23 卡片媒体预览

- 配音、音色设计和图片编辑从已有媒体结果集合读取选中项，旧集合回退到末项。此调整仅影响卡片显示与试听的媒体来源。定向测试覆盖已选、旧记录、运行失败与空结果。Edge 验收通过实际播放和时长确认两个音频卡片均解码了选中的一秒 WAV，并核对图片卡片的预览来源。

### 节点流公开契约复验

- 输入格式、默认值与公开 JSON Schema 失败仍由现有运行入口记录 started 与唯一 failed，失败阶段为 input；公开输出违约在写完成前记录 output 失败，不投影错误数据。新增 failurePublicPortId 仅写业务账本和状态回执，不新增事件属性，不记录输入正文、原始验证数据或素材内容。
- 固定契约和边界保序共用发布/运行守卫；封装无损不可行时沿现有保存提示反馈，不触发实际运行。CLI / MCP / IPC 使用同一稳定发布错误码与现有接入诊断；错误消息有长度上限，不得将目录长度误报为存储故障。
- 证据：test/composite-public-boundary.test.ts 使用真实 SQLite、公开 IPC 回调和隔离执行器，覆盖发布、错误阶段定位、保序及防串线；Electron 跨进程与真实供应商不在此次专项验证内。

### BL-33 节点流扇入顺序

- 节点流快照保存显式连线顺序，载入编辑器与隔离执行时恢复。旧快照继续按声明顺序执行。复用原内部连线和步骤诊断，无新增日志字段。25 项构建与隔离执行测试通过，覆盖显式顺序反转。
- 公开发布校验从节点类型推断直接人工门，复用现有发布校验和诊断出口。新发布缺少声明返回 `MANUAL_GATE_UNDECLARED`，历史快照仍可读取。31 项契约、构建和编译用例通过。
- 发布与三入口预检复用既有固定版本依赖遍历，检查嵌套人工门，沿用同一错误码和发布诊断。25 项契约、构建与接入测试通过，包含三层固定版本依赖。此路径不执行内部节点。

### BL-34 节点流版本与升级

- 节点流发布复用现有发布失败终态。同主版本的公开端口不兼容变更以 `PUBLISH_INVALID` 返回结构化原因 `MAJOR_VERSION_REQUIRED`。GUI 升级和失败回滚复用现有项目保存诊断。Electron 验收覆盖单次撤销和临时文件写入被阻断后的回滚，通过 CLI 核对磁盘版本。证据见 `qa/w2-gui-acceptance/receipt.json`。

### BL-35 图预算和必需输入预检

- 校验、编译和构建预览复用共享图校验。预算不足返回 `STEP_BUDGET_INSUFFICIENT`，错误消息只包含配置步数与所需步数。预检不执行节点、不保存项目，也不新增运行诊断事件。单节点和子图循环预算由对应 FlowGraph 测试覆盖。
- 必需 selector 源节点可被绕过或引用自身时，复用静态错误回执 `REQUIRED_SELECTOR_UNREACHABLE`。回执只包含源与目标节点 ID。测试覆盖分支汇合、可选来源、公共上游和自身引用。
- 固定顺序的线性依赖由共享图路由器选择下一阶段并判定出口完成。两种模式共用单节点 Agent 分派、最终资产校验、`flow.completed` 事件与终态持久化。阶段进入条件、人工采用和上下文编制复用原阶段诊断及 run/trace 关联。分派保留原有阶段与图分派事件名、关联 ID、输入计数，以及与重做和循环对应的请求标识。

### BL-36 循环媒体输入校验

- GUI 与外部命令共用桌面循环执行路径。候选媒体按当前项目索引校验 ID、类别、路径与 MIME，未通过只保留为 JSON，并沿用目标端口的输入错误和节点终态。校验不读取媒体文件，不新增日志字段。29 项契约与循环测试通过，实际桌面验收仍待完成。

- 生图执行器对合并网关请求只发一次。沿用每张图的 batchId/itemId 和现有失败终态，取消重试专用 trace。工作流桩网关用例覆盖在配置两次重试时，远端任务失败后仍只提交一次；未调用收费供应商。
- 循环体一旦经桌面网关提交图像、视频或音频生成请求，取消当前项的自动重放资格，沿用原循环项终态和子节点网关事件。嵌套循环向外传递提交标记。标记仅存在于内存，无新增日志字段或传输契约。
- 视频执行器不重放提交 IPC。主进程继续为明确限流拒绝记录重试事件，并对已知任务 ID 单独轮询。异常继续复用现有失败终态，未新增诊断字段。桩网关用例覆盖回执超时只提交一次，未调用收费供应商。
- 节点流重试复用主进程的账本预检与接入诊断。可能已产生副作用的运行返回 `RUN_RETRY_REQUIRES_RECONCILIATION`，不会启动桌面任务。允许重试时，原始标量输入按原样传递，只有对象才参与媒体识别。原始输入不进入新增日志字段。
- 节点流从人工等待续跑与执行前重试共用原输入恢复规则，避免把非空文本等标量当作媒体对象。沿用原预检和终态诊断。
- 接入回归测试使用隔离账本和桌面替身，验证输入阶段失败时普通文本原样交付，已执行远端生成步骤的旧运行则在预检被拒绝。两个请求合计仅调用一次桌面端口。
- 真实 Electron 的隔离验收通过 CLI 重试输入预检失败的节点流。新运行保留原运行关联，并再次以 `INPUT_REQUIRED` 结束，内部步骤计数为零。CLI 和 MCP 均核对了缺输入的终态，未触发远端计费。
- 循环工作流矩阵使用真实 renderer 执行器和媒体 IPC 替身，验证项目内索引图片进入裁剪，跨项目图片仅使对应循环项失败且不会调用裁剪端口。15 项矩阵测试通过。真实 Electron 补充验收经媒体 IPC 向两个隔离项目导入 PNG，再通过 CLI 执行同一循环，项目索引只增加一个裁剪产物。证据见 `qa/w3-desktop-acceptance/receipt.json`。
- MiniMax 异步配音用桩响应核对真实网关请求序列。提交拿到任务 ID 后只查询原任务，查询返回 503 时沿用现有失败出口，没有二次 POST。语音协议和异步执行器共 49 项测试通过，未调用收费供应商，也未改动网关事件。

### BL-37 接入操作元数据

- 发现目录和 MCP 工具列表从同一声明读取幂等性、破坏性与费用信息。变更只影响发现元数据，无新增业务执行、存储或诊断路径。真实 MCP stdio 验证创建与删除的破坏性标记不同，节点执行工具声明可能产生费用。

### BL-38 音色设计就绪度

- 音色设计按钮通过与执行器相同的功能绑定查询确定可用性，查询不提交生成请求。GUI、CLI、MCP 的执行路径与原有诊断保持共用。浏览器用例覆盖无绑定时禁用，以及未单独选择供应商但功能绑定有效时启用。
- 循环卡片根据正式画布连线提前提示未配置循环体。浏览器用例验证接线后提示消失且运行按钮可用。共享执行器仍对所有入口检查循环体并沿用原有诊断。
- 普通文档与媒体产物按生产者的画布坐标向右排布，遇到占位在目标列向下避让，不再折回视口内。显式循环泳道保持原落点；仅调整新卡位置，复用已有产物与保存诊断。

### BL-39 批处理中止后续跑

- 卡片入口复用 `runMode: resume`，CLI/MCP 仍可通过同一节点配置和执行操作续跑。复用已有逐项运行记录、批次关联和终态，没有新增诊断字段。定向用例验证中止后已完成项标为复用，执行器只调度另外两项；浏览器验证中止结果存在未完成项时显示入口。

### BL-40 上下文预算

- 共享编制器先预留必需内容预算，再接收可选内容。同内容重叠时保留必需来源。显式摘要回退使用已交付且符合原预算的清单，缺失或超限继续走原失败路径。沿用清单计数与 hash，正文不入日志。50 项清单、图校验与编译测试通过；人工介入和真实桌面验收待完成。
- `ask-human` 超限复用阶段输入阻塞事件与持久人工等待状态，附阶段 ID 和预算错误码，无正文。没有人工确认时拒绝续跑，确认后重新校验预算。78 项协调器、固定顺序和清单测试通过；人工补料交互仍待验收。
- Agent 阶段的流程总览提供短文本替代材料入口，按等待修订和阶段绑定，沿用原预算与运行清单持久化。CLI/MCP 只读总览可见阶段和等待修订；正文留在运行快照，不进入总览或诊断。固定顺序回归验证补料后下游交付。能力节点补料及真实界面验收待完成。
- 真实 Electron 从实际超限状态通过总览提交材料，恢复下游 Agent 并在协调账本核对替代清单。证据见 `qa/agent-flow-overview-visual/desktop/execute-report.json` 的 `contextForm`。总览另显示可用字节上限，并按与宿主一致的 UTF-8 JSON 大小阻止超限提交。
- 运行策略（NF-8.4 / NF-8.5）：onBranchFailure 与 maxConcurrency 只改变调度批次与失败后的认领范围，不新增事件；失败仍以 `composite.run.step_failed` + `failureNodeId`/`failurePortId` 记账，跳过仍记 skipped，正常/续跑路径不变。并发只调度无依赖就绪节点，结果收集顺序按 manifest 声明，与完成顺序无关。
- 能力节点补料（AF-10.4 / BL-40，2026-11-26）：上下文超限等待沿用阶段输入阻塞事件与持久等待状态；提交后 `node.execute` 的可选 `contextMaterial` 只携带端口与精简文本，执行时作为 `human:context` 文本输入注入并替代该端口固定资产，账本提交把该来源计入输入指纹与来源清单。不新增诊断事件；正文只留在命令/运行快照，不进总览或诊断。能力图桌面验收覆盖超限等待→表单提交→执行→完成。
- BL-21 执行者×决策者（2026-11-26）：capability 显式 decider human 的「待采用」沿用 human.wait / agent.completed 与 run.code=HUMAN_ADOPTION_REQUIRED，子任务如实 waiting；人工继续采用后发 agent.completed（`taskId:adopted`）并恢复路由。不新增诊断事件，输出正文不入日志；外部未确认继续按 HUMAN_CONFIRMATION_REQUIRED 拒绝。

### 2026-11-26 外部审查修复：安全、运行准入与接入契约

- 模型/供应商凭据读取改为目标来源绑定：`ModelRuntime`、Agent Flow 实际执行、工具调用验证、headless probe 与供应商探测均使用 `readSecretForRequest`。端点变化且未提供新密钥时在写入前拒绝；来源不匹配返回通用配置错误。复用既有模型验证/配置失败事件，不记录密钥、完整 URL、请求头或原始 vault 异常。新增 origin 绑定回归测试，未发起真实供应商请求。
- 外部 `media.import` 仅接受受控 `agent-exports` 目录，`realpath + relative` 拒绝目录外与符号链接逃逸；文本正文不进入外部响应或幂等账本。GUI 文件选择器保持原导入能力。复用既有媒体导入诊断，不记录源路径或正文。
- `node.execute` 在 main 与 renderer 双重校验 `expectedGraphVersion`，`single` 模式限制一个节点；GUI 本地运行忙状态经既有 task-report 通道上报 main，外部写/导出/打开对占用 fail-closed。复用 `agent.access.*` 与 `agent.access.task_*` 事件，不新增正文或路径字段。
- 外部操作超时元数据、`operationVersion`、MCP `openWorldHint` 与 CLI 结构化错误信封属于发现/传输契约，不新增业务诊断事件。授权失效返回 `AUTH_FAILED`，版本不匹配返回 `UNSUPPORTED_OPERATION_VERSION`，大响应返回 `RESPONSE_TOO_LARGE`；均只含稳定码与阶段，不含请求正文。
- `external_runs.error` 只保存显式稳定错误码，renderer 原始文案统一归一为 `NODE_EXECUTION_FAILED`，不落库、不回传。GUI 忙状态清理挂在窗口销毁/渲染进程退出，不把节点标题、运行正文或供应商错误写入日志。
- `composite.run.submitHuman`、`composite.run.resubmit`、`flowStateMachine.submitEvent` 纳入统一人工决定门禁：副作用前经 `desktop.ask` 确认，拒绝/超时/无桌面复用 `agent.human_decision.rejected`，只记录 operation/code/reason，不记录提交正文或事件内容。
- Agent Flow 修复复用既有 `agent.coordination.*`、`agent.dispatched/completed`、`flow.*` 与命令账本诊断：命令签名覆盖全部业务执行字段；父取消/总 deadline 阻止迟到提交；human-task 失败不再伪装成人工等待；并行超容量按波次排队；生成视频固定/审核上限与输入参考上限分离。新增正式登记 `agent.coordination.cancelled`，停止竞争只发射一次 cancelled 终态，`terminalEvents` 在 run/recover 结束时清理。
- 编译运行准入、条件分支输入裁剪、定义发布校验/diff、ContextManifest hash、循环预算与恢复断言修复不新增敏感日志字段；错误只记录节点 ID、阶段、稳定 code、计数与字节数。`loop.body` 内 review 当前明确拒绝，未实现按轮次作用域执行。外部 `flowGraph.confirm` 的幂等已提交路径新增 committed scope hash 校验，漂移时返回 `FLOW_CANVAS_DIVERGED`，不触发桌面写入，也不新增诊断事件。
- CI/门禁修复（完整 Git 历史、fail-closed 日志/规范/动作分母、必需验收脚本缺失即失败、干净 CI 授权处理）不涉及产品运行日志。日志门禁读取 Git diff 的缓冲区提升到 64MiB，避免大规模删除被默认子进程缓冲区误判为基线不可读。
- 传输安全修复：SSE `/sse` 与 `/messages` 改为仅接受 `Authorization: Bearer` 请求头鉴权，URL 与 SSE endpoint 不再携带 token；query token、缺失或错误 header 均返回 401，Host/Origin 继续返回 403。stdout 发现信息仍只输出独立 token，不记录请求头、完整 URL 或 token。验收覆盖真实 SSE 客户端 `tools/list`/`capability.list` 与 stdio 回归；相关拒绝路径不新增业务诊断事件，启动失败继续由 `agent.access.server_failed` 的固定 `phase=startup/code=ACCESS_START_FAILED` 表达，避免重复终态。
- Windows `connection.json` 临时文件在发布前通过系统 .NET 安全 API 设置为仅当前用户 FullControl、继承关闭；ACL 设置失败返回稳定 `WINDOWS_DESCRIPTOR_ACL_FAILED` 并清理临时文件、不发布发现信息。测试读回 ACL 仅含当前用户且文件 mode 为 0600（POSIX）；不记录 SID、ACL 明细、路径或 token。Windows named pipe 默认 DACL 仍未能安全事后收紧：`SetSecurityInfo` 返回 ACCESS_DENIED，`SetNamedSecurityInfoW` 返回 ERROR_INVALID_PARAMETER；补偿控制为随机传输 token + 上述发现文件 ACL，**不宣称 named pipe 最小 ACL 已完成**。未覆盖：跨账户 pipe ACL、真实安装包、干净 GitHub runner、付费模型/供应商调用、真实 GUI 鼠标端到端验收及 code 节点 sandbox 专项隔离审计。
- 运行策略（NF-8.4 / NF-8.5）：onBranchFailure 与 maxConcurrency 只改变调度批次与失败后的认领范围，不新增事件；失败仍以 composite.run.step failed + `failureNodeId/failurePortId` 记账，跳过仍记 skipped，正常/续跑路径不变。并发只调度无依赖就绪节点，结果收集顺序按 manifest 声明，与完成顺序无关；未提交人工任务的独占认领与失败节点终态修正见下方 H01/H09。
- 能力节点补料（AF-10.4 / BL-40，2026-11-26）：上下文超限等待沿用阶段输入阻塞事件与持久等待状态；`node.execute` 的可选 `contextMaterial` 只携带端口与精简文本，执行时作为 `human:context` 文本输入注入并替代该端口固定资产，账本提交把该来源计入输入指纹与来源清单。不新增诊断事件；正文只留在命令/运行快照，不进总览或诊断。能力图桌面验收覆盖超限等待→表单提交→执行→完成；多输入与外部补料的后续修正见下方 H05–H08。
- BL-21 执行者×决策者（2026-11-26）：capability 显式 decider human 的「待采用」沿用 human.wait / agent.completed 与 run.code=HUMAN_ADOPTION_REQUIRED，子任务如实 waiting；人工继续采用后发 agent.completed（`taskId:adopted`）并恢复路由。不新增诊断事件，输出正文不入日志；外部未确认继续按 HUMAN_CONFIRMATION_REQUIRED 拒绝。

### 2026-11-26 H01/H02/H04–H10 审查修复

- **节点流失败与人工等待（H01/H09/H10）**：失败节点进入本次运行的认领终态，`continue` 不再重复执行；未提交人工任务每批最多认领一个，等待与续跑沿用既有 `composite.run.waiting`、步骤与终态事件。嵌套人工门在发布/运行准入以 `NESTED_MANUAL_GATE_UNSUPPORTED` + input 阶段明确拒绝，沿用 `composite.run.failed/finish`，仅记录稳定 code、capabilityId@version 与内部 nodeId，不记录节点正文或提交值。续跑 checkpoint 仅省略缺失字段，不改变诊断协议。
- **公开参数（H02）**：参数校验与编译复用既有图准入错误路径；不支持的字段/枚举返回 `CAPABILITY_PARAMS_UNSUPPORTED`，格式/范围错误返回 `CAPABILITY_PARAMS_INVALID`。`featureKey` 通过公共 parser 到达既有模型能力解析与诊断；video seed 在提交前按能力拒绝或放行，不新增网络路径、付费能力或诊断事件，不记录配置全文。
- **人工采用（H04）**：可信继续把 `humanDecided=true` 与子任务一并持久化，图条件与交付记录读取同一事实；沿用 human.wait / agent.completed，不新增事件或正文字段。
- **补料（H05–H08）**：有效输入清单、预算、命令、渲染注入和账本指纹统一使用保留固定版本贡献 + `human:context`；歧义/超限在执行前失败。composite 预检把同一文本材料计入公开输入，指纹在固定输入与材料合并后按 portId 排序。CLI/MCP 复用 `flowAgent.run` 与桌面人工确认，材料预览只用于确认框，正文不进入诊断；拒绝、修订冲突和伪造来源仍由原路径阻断。

### 2026-11-26 真实 Host/Store 与 CLI/MCP 回归

- 新增可重复的 `acceptance:agent-composite-remediation`、`acceptance:agent-capability-params`、`acceptance:agent-flow-context-adoption`，并纳入 `verify:acceptance` 全量清单。真实 Electron、生产 AccessService、CLI socket 与官方 MCP SDK 驱动，不用 fake port 或手写成功回执。
- 覆盖失败一次认领、双人工等待两种顺序及重开、嵌套人工门拒绝、processor 参数执行、video featureKey/seed，以及多输入补料→采用→下游唯一执行。核对真实 waits/steps/output、诊断计数、命令 committed/fingerprint、有效清单与固定资产。
- 复用既有 `composite.run.*`、`flowAgent.*`、command ledger 和模型解析诊断，不新增事件、网络路径或正文日志。测试授权使用开发构建 dev bypass，不复制真实 license/security；测试 setup 行与业务回执分开记录，详见 `docs/local-agent-access/73-real-host-store-e2e.md`。

### 2026-11-27 第二轮审查修复

- 图路由、ID/边校验、目录与定义 diff 只新增稳定错误码/结构化错误，不新增正文日志；ID 碰撞、重复边和版本不匹配按节点/边/阶段拒绝。
- `flowAgent.cooperate` 以独立 envelope 保存 external clientId，GUI 仍记 user role；协作正文不进日志。headless 人工确认使用主进程原生模态，画布继续使用 sender/frame 绑定，拒绝、超时与 DESKTOP_LOST 均不记提交内容。
- `composite.execute.wait` 全状态与长超时只改变公开契约和轮询，复用既有 run 记录与诊断；interrupted 恢复继续禁止未结算副作用重放。
- 输出键以 manifest 消歧，歧义/冲突只返回稳定 code，不记录输出正文。弹窗 FIFO 不再伪记 denied，DESKTOP_LOST 与真实 expire 分开归因。
- 非 Agent 恢复、失败人工提交替换、optional 有效边、replay/export 与旧 composite 形态均复用既有 command ledger、human.wait、agent.completed 和恢复诊断；真实硬杀只验证 committed 与 unknown，未重放第二次副作用。详见 `docs/local-agent-access/74-second-pass-remediation.md`。

### 2026-11-30 NF-5.1 显式输入定义（BL-53）

- 公开输入改为「常量在流内、变量在流外；封装/编辑时显式确认」：`src/shared/composite/input-plan.ts`、`build-manifest.ts`、`editor-manifest.ts`、`boundary.ts`、`validate.ts`、`runtime.ts` 均为纯函数/草稿重建与校验，不新增诊断事件，不写数据库或快照；草稿保存与发布继续经既有 `composite.draft.*` / `composite.publish` 链路，运行期继续经 `composite.run.*`。
- 校验消息只引用公开端口 ID / 内部 nodeId / portId 与稳定 code（`PORT_CARDINALITY` 等），不记录用户改名的输入标签、文本默认值、源素材路径或节点正文；`isRedundantLegacyTextDefault` 只影响历史 v2 文案拼接，不新增字段。
- 编辑页「公开输入」弹层与封装弹窗「接口与运行方式确认」不记录 UI 操作；`editor-manifest` 的 `notes` 以「提示：」并入既有诊断条，不进诊断事件。滚动区统一 `scrollbar-hidden`，不涉及日志。
- 三入口一致性：CLI/MCP 沿用显式 `manifest.inputs` 模型，无新增 op；`verify:agent-access`（194 operations / 34 active nodes）与 `guard:agent-parity` 通过，`change-impact.json` 已按新文件刷新。
- 首页重载按钮打包版可用：非 DEV 分支直接 `location.reload()`，沿用 `dev.renderer_reload` 口径，不新增事件。
- 证据：composite 24 文件 + UI 门禁 5 文件共 195 用例、`composite-input-plan`（10）/`composite-explicit-inputs-gui`（9）全绿；真实浏览器 `scripts/accept-composite-explicit-inputs.cjs`（vite + msedge）A/B 双段 `ACCEPTANCE PASS`，截图 `qa/composite-explicit-inputs/{A-save-dialog,B-editor-pop}.png`。`verify:logging` 通过。
- 未覆盖：真实 Electron 诊断包字段抽查（本轮验收在浏览器 mock 下完成，未在桌面宿主导出诊断包核对字段）；编辑页渲染期 `setDirty(true)` 为 HEAD 既有 React 警告，已登记 BACKLOG 未闭环边界，不属本次日志范围。

### 2026-12-01 节点流保存阶段配置

- GUI 可在首次封装或保存已有流程时确认输入与运行策略。草稿、校验和发布沿用既有 `composite.validate`、`composite.draft.save`、`composite.publish` 及仓储 `composite.draft.*` / `composite.publish.*` 诊断，保留修订冲突及版本失败原因。面板内的选择与返回编辑只影响临时状态，不产生仓储事件。日志保持原脱敏边界，节点正文、素材路径和默认值不进入诊断。
- CLI/MCP 继续用相同 manifest 的 `inputs`、`executionPolicy` 及既有校验/草稿/发布操作，无 Schema 变化。验收覆盖 Edge 隔离夹具中的未确认不发布、取消不写草稿、端口默认值、草稿保存与二次发布，以及既有 Agent 契约和日志门禁。隔离目录的 Electron 验收通过首版发布、草稿落盘与恢复、二次发布及升级，CLI 交叉复核草稿和运行结果。未实测真实供应商执行。

### 2026-12-01 节点流一次保存

- 保存页摘要和升级影响为本地呈现。保存和发布继续复用 composite.validate、composite.draft.save、composite.publish 和仓储诊断；失败或修订冲突仍保留既有原因码，UI 在当前页回显问题。不新增日志事件和运行请求，CLI/MCP 共享 manifest 和操作 Schema 保持兼容。

### 2026-12-02 字幕轨、自动排版与双模式 ASR（`timeline@2` / `asr-subtitle@1`）

- 诊断事件：在 `src/shared/observability/events.ts` 登记 `media.asr.started`、`media.asr.completed`、`media.asr.failed`，覆盖主进程 `media:asr-transcribe` IPC、火山极速版 HTTP 请求与本地 SenseVoice 模型下载三个网络/异步入口；`timeline@2` 字幕渲染与自动拼装复用 `ctx.trace` 与公共运行器终态，不重复记同一终态。
- 脱敏边界：日志仅记录 `backend`、`chunkCount`、`sentenceCount`、`durationMs`、`phase` 等结构化计数，严禁记录 API Key、音频二进制/Base64、字幕正文或本地绝对路径。
- 验证证据：`test/subtitle-layout-and-segmenter.test.ts`（9 项）、`test/asr-subtitle.test.ts`（5 项，含 trace 脱敏断言）、`npm run verify:logging`、`npm run guard:agent-parity`。
- 未覆盖边界：真实桌面 Electron 下 `sherpa-onnx-node` 本地 SenseVoice 实机推理与火山极速版真实密钥端到端调用尚未在本轮自动化中触发（依赖用户本机下载 230MB 模型或配置火山密钥）。

### 2026-12-06 AI 对话悬浮对话窗

- 呈现变更：对话节点标题行右侧新增「悬浮对话」图标，打开非模态、可拖动的悬浮对话窗（`src/renderer/src/canvas/ChatFloatingWindow.tsx`）。会话切换、新建、发送、重新生成、改写、附件与模型切换读写同一份节点 `props.text`，与沉浸式工作台和右侧「设置」同源。
- 日志影响：不新增事件。发送与重新生成经公共运行器 `runNodeManually`，沿用 `node.*` 开始/终态与模型请求、能力解析阶段；附件导入经既有 `importMediaBuffer` / `importMedia`，媒体入库由主进程 `media.*` 记录。窗口拖动、历史弹层开合与空态建议不涉及执行、网络、文件或保存路径。
- 共享逻辑抽取：Markdown 与思考过程视图、附件导入规则、复制反馈分别移入 `chat-message-view.tsx`、`chat-attachments.ts`、`chat-clipboard.ts`，提示文案与各项限制不变，工作台与悬浮窗共用一套规则。
- 脱敏边界不变：不记录提示词、回复、思考过程、会话标题或附件文件名。
- 验证证据：`npm run guard:agent-parity` 三关通过；浏览器回归（Chrome 158，vite 浏览器入口）`test-browser-chat-images`、`test-browser-skill-agent`、`test-browser-node-ui`、`test-browser-node-visual-system` 通过；悬浮窗专项核对覆盖入口开合与高亮、历史排序与切换、模型双向同步（悬浮窗 → 节点数据 → 工作台）、拖动与收起。
- 既有失败（与本次无关，未修）：`test-browser-node-presentation` 的端口居中偏差、`test-browser-node-standard` 的人工任务主操作数量、`test/node-ui-decisions.test.ts` 的「NoModelHint」一条断言；三者涉及的文件本次均未改动。
- 未覆盖边界：验证在浏览器 mock 入口完成，真实桌面 Electron 下「收起时回复仍在进行」与真实供应商请求未在实机触发。

### 2026-12-06 对话生图分辨率、图片复制与画布粘贴

- **新增 2 个媒体 IPC**：`media:copy-image`（图片写入系统剪贴板）与 `media:read-clipboard-image`（读剪贴板图片）。与同文件的 `copyPath` 一致，不写结构化日志：属桌面呈现辅助，不触达供应商、不产生计费；失败经返回值由界面 toast 呈现。
- **画布粘贴**：右键「粘贴」与 Ctrl+V 读到图片后仍走既有 `media.import`（`importMediaBuffer`）落盘并建素材节点，落盘日志与媒体事件沿用原路径，不涉及。
- **对话生图分辨率**：`chatImageParameters` 仍由 `skill.execution.*` 事件覆盖；本轮仅把选项来源改为能力表，无新增日志点。
- **图片操作栏「复制」**：调用 `media:copy-image`，同第 1 条，不涉及。
- **未覆盖边界**：主进程 `clipboard.readImage` 为空时直接返回 `data: null`，无日志（预期行为，非失败）。


## 2026-12-13：多节点调度、组合等待与续跑

- GUI 及 CLI/MCP `node.execute` 共用工作流执行器。沿用 `workflow.started`、`workflow.task_queued/admitted/cancelled`、`node.*` 与工作流唯一终态；循环项尝试失败留在节点轨迹，整图只汇总最终失败。请求 ID 按 Agent 节点调用隔离，仍按父 trace 归组。
- 外部组合执行/重试预约使用 `agent.access.*`；worker 领取、等待、步骤失败与终态复用 `composite.run.*`。拒绝旧代写入不触发伪成功事件。M38 的执行代是内部一致性字段，不写入诊断正文；不增加输入、媒体路径、凭据或用户文本。诊断失败与权威台账拒绝分别处理。
- `test/scheduler-concurrency.test.ts`、`test/composite-concurrency.test.ts` 及 `test/node-flow-e2e-composition.test.ts`：公开渲染层入口、真实 SQLite、LocalAccessService 与隔离 editor，模型及桌面传输为本地替身；不代表外部供应商实际扣费、远端撤销或物理断电恢复验证。
- S10/S17：候选判就绪先于资产冻结，不新增未分派资产或日志；沿用 `agent.coordination.*` 分派与停滞事件，桌面与 CLI/MCP 等待原因由同一台账只读投影得出。`test/agent-flow-coordinator.test.ts`、`test/local-agent-flow-agents-access.test.ts` 覆盖并发 1/2、人工与排队并存及幂等分派。

## 2026-12-13：多任务结算与项目恢复

- 项目删除由主进程记录 `project.delete.started` 和唯一 `completed` / `failed`；删除被占用、版本/状态变化不会记录为成功。若数据库提交后仍有隔离文件待清理，或事务失败后目录还原需重试，另发 `project.delete.pending`（phase/count）。启动仅按保留令牌重试，绝不把目录、文件名或恢复副本内容发到诊断。
- 复用 `project.save.*`、`project.watch.failed`、`composite.unpack.*`、`command.operation.*`、`command.recovery.*`、`command.recovered`、`agent.coordination.*` 与 `agent.access.*`；账本已证实的未开始操作标为 skipped。外部报告只在项目、任务和前置状态都命中时发出一次 `agent.access.task_running` / `task_completed` / `task_failed` / `task_cancelled`，登记 `agent.access.runs_settled` 的 count/states。仅记录稳定关联 ID、阶段和枚举，不记录令牌、模型输入、原始错误、输出正文或画布快照。
- `project-state-repair.test.ts` 通过实库和模拟 IPC 断言错项目、重复终态、取消后迟到零误记，正常三条任务产生六次状态事件。项目及 Agent 的兼容和验收边界见 [修复台账](local-agent-access/2026-12-13-state-repair.md)。

### 2026-12-13 · 普通画布循环账本、依赖计划与安全恢复（ENG-01 至 ENG-13）

- 现有 workflow / node 生命周期和分项 batchId、itemId 仍由原运行器统一记录。循环计划只追加 execution 阶段汇总（总项、待跑、并发上限、无法匹配的失败项计数）；不记录列表正文、提示词、文件路径、外部输入、局部恢复包或原始请求。
- 费用预检未确认不开始任务；无外部输入、无稳定 ID、体版本不兼容等沿用 input/failed 通道；每项运行标识包含所属循环，成功记录保留原来源。元数据检查点走原画布保存路径，不新增网络、数据库或后台服务。用户看到的是生效并发上限，非对供应商实际排队状态的推断。
- 离线证据：`test/iterate.test.ts`、`test/iteration-engine-regression.test.ts`、`test/topology.test.ts`；不覆盖真实供应商账单。

- S06/S07：循环失败/取消保留按步骤验证的恢复记录，仅作为项目内执行数据，不写入事件。原单限定复用现有 model.request.failed/completed 与 task.control 原单恢复事件；不新增日志正文、凭据或参数字段；不支持原单恢复的驱动拒绝新提交。恢复不再产生重复 `node.started` 或供应商请求；失败原因沿用原节点/循环终态。`test/scheduler-concurrency.test.ts` 覆盖显式恢复、受理未知、损坏记录与项目媒体不匹配，未向外部供应商发送数据。

### 2026-12-13 模型、任务回执与媒体执行（GW01–GW18）

- GUI、桌面命令、CLI 与 MCP 继续复用同一组节点、任务、模型请求及能力验证事件，业务入口和作用域见[交付说明](local-agent-access/provider-remediation.md)。异步生图、改图及 MiniMax 配音通过 `model.request.accepted` 标明受理；重取原单通过 `task.control.started/completed` 标明操作成败，不能据此推断上游已撤单或本地保存成功。完成态以原有任务、节点和媒体入库记录为准。
- 图片编辑验证用内置探针，上传另记 `model.request.started` 和唯一的 `completed/failed`。模型验证必须返回与操作对应的业务回执；不支持、异常与过时验证不得记录成验证成功。媒体取消和估时继续使用原执行路径，不为 UI 挂载重复采样。
- 仅增加结构化操作、状态与受控任务标识，不把请求体、凭据、原始响应、签名链接、二进制或路径写到日志。原单凭证只保留绑定摘要及任务号/文件号等核对所需信息。任务占用写入失败不能发起付费请求；诊断失败不替代业务结果。
- 定向验证：`provider-original-receipts`、`provider-validation-regression`、`video-task-recovery`、`media-cancel`、`chat-image-agent-loop`。隔离模拟响应与本机媒体测试不代替真实供应商、外部客户端及 Windows 安装包测试。

## 2026-12-13：画布、项目、节点与会话的归属（C01–C22）

- 桌面请求按动作交给单个处理方，停止只影响同项目同 taskId 的执行；仍复用 `workflow.*`、`node.*`、`agent.access.*`，不新增外部入口或重复写入终态。删除节点后迟到结果、已替换的项目或会话不再写入。
- 保存冲突、恢复、离开和关闭的异常沿用 `project.canvas_failed`（phase 区分 restore-copy / discard-copy / conflict-reload / close-recovery-copy / leave-blocked / save-feedback），仅记录状态、错误码和定位 ID，不新增提示词、文件内容或凭据。用户界面保留原有确认与失败反馈。
- 素材删除由 GUI 和 Agent 共同校验原项目归属；内部 IPC 补齐 projectId，不变更 CLI/MCP 参数。恢复视频轮询用原任务 ID，不重复提交、不把停止等待解释为上游取消成功。
- 证据：`test/renderer-lifecycle-regression.test.ts`、`test/renderer-media-ownership.test.ts`、`test/recover-video-runs.test.ts`、`scripts/test-renderer-lifecycle.cjs`。本地 mock、SQLite 和磁盘用例不代表真实供应商回执。
- S12：桌面任务回执在 `composite.run.started` 对应的执行代领取后送出；误拒或丢失的登记回执只允许结算自己的执行代。`test/composite-concurrency.test.ts` 使用真实 headless 接收函数和 SQLite，覆盖接收失败、登记后断线与并发人工等待。

## 2026-12-13：资源库分页及命令重启回归

- 资源库沿用现有检索 IPC，按筛选版本隔离分页，成功提交后才检查下一游标。失败不自旋；不新增业务日志，不记录检索词、配方变量、卡片正文或游标。浏览器脚本只输出计数、合成样本及断言结果；不替代真实文件或供应商验证。
- 两进程命令验收区分已准入未回执和从未准入，继续检查已保存结果、无结果占用、无重复执行、诊断配对及脱敏。仅增强 QA 夹具，不修改生产命令执行与日志语义。

## 资源库与画布选取交互复核

资源库检索与翻页只接受当前筛选结果；等待、失败、无结果分别显示，读取失败使用原 IPC 重试。画布选取器的配方继续走现有变量预检、文件检查、手动确认和资源物化路径；取消、输入未完成及无效拖放均不产生物化。沿用资源 IPC、搜索读取、画布保存及批量删除已有诊断，不新增业务终态或记录关键词、正文、变量、文件名及路径。焦点、提示位置、引用浮层、镜头取景和剪刀清理仅改变 GUI，不新增 CLI/MCP 动作或改变业务契约。

验证入口：scripts/test-browser-library-{forms,cards,pagination}.cjs、scripts/test-browser-node-references.cjs。浏览器夹具模拟 IPC，核对真实组件、确认与画布写入次数；不代表系统文件对话框、跨进程存储或供应商验收。


## 2026-12-14：Agent 自动取消的执行归属

- 自动暂停/取消沿用已有 Agent 操作与终态诊断，补齐当前 requestId 的归属核对。旧请求的迟到取消不改变新任务、续跑或独立审核；匹配前置检查的取消不进入执行宿主。 从已登记审核开始事件核对撤销的派发，不把迟到入场解释为新审核，并沿用原失败诊断。用户主动停止的原入口与 CLI/MCP 对外契约不变。
- `agent.desktop.completed` 的 stop 属性 `cancellation` 仅记录固定分类 `preflight`、`no-owner` 或 `host`；不记录请求正文、凭证或模型私有内容，也不将供应商已取消当作本机等待停止。
- 恢复原任务沿用原单查询与恢复终态；查询携带当前已有 traceId，等待归属变化或取消时不进行迟到账本结算和画布投影，不新增供应商请求。
- 开发证据：`test/agent-flow-agent-executor.test.ts`、`test/agent-flow-command-ipc.test.ts`、`test/agent-flow-coordinator.test.ts`、`test/agent-flow-review.test.ts`、`test/agent-flow-command-ledger.test.ts`。区分真实 SQLite、注册 IPC 处理器、合成模型与未运行原生桌面窗口。


## 节点流实际展开准入（NF-6.7 / NF-10.2）

- 发布/预览与运行复用 `src/shared/composite/expansion.ts`；固定引用无法解析与嵌套人工门走既有 input 阶段失败，递归、节点/连线/深度越界走既有 runtime 阶段失败。运行领取后仍用 `composite.run.started` + 唯一的失败终态，无任何内部 `runStep`、模型调用或输出检查点。发布失败使用现有 `composite.publish.failed`，不增加新的诊断事件。
- 台账沿用 `failureNodeId` 定位相关的外层子节点，失败摘要为固定模板、稳定 ID/版本、维度和上限；不记录节点配置、输入、正文、完整异常或依赖摘要。成功快照缓存仅存在本轮内存，未改变运行或诊断协议。
- 验证：`test/composite-budget-parity.test.ts`、`test/node-flow-e2e-composition.test.ts`，以及隔离 SQLite/模拟供应商的深层读取故障与历史超预算验收。真实付费与跨进程传输不在本轮证据范围。

## 节点流运行回执与人工待办恢复

- 节点流终态沿用 `composite.run.completed/failed/cancelled`，按台账真实转换发出。失败事件带稳定阶段、原因码与可用的 `failureNodeId/failurePortId/failurePublicPortId`，不记任务正文。失联读回不重复写终态、不重复调用模型；主进程查询操作沿用 `agent.access.*` 的未知结果诊断。
- 父协调器按准入命令运行号撤回子等待，真正的嵌套子流使用祖先组合运行号，普通画布运行不设父关联。撤回落盘后发同一子运行的 `composite.run.cancelled`（`COMPOSITE_WAIT_REVOKED`，带父运行和能力版本），不是远端撤回保证。活动执行到期不准入新步骤；已发出的步骤自然结算，随后按稳定 `COMPOSITE_TIMEOUT` 记父失败。人工授权与拒绝沿用既有诊断，旧弹窗返回后的状态冲突由外部操作失败阶段说明。
- 验证：`test/composite-receipt-recovery.test.ts` 与节点流专项真实磁盘 WAL / 合成模型回归，覆盖中段/最终回执丢失、独立进程强退、延迟人工确认、输出失败定位及不记正文。未通过真实供应商或原生系统确认框验证，不将局部环境测试等同真实扣费或远端取消证明。
### 节点流画布升级、等待呈现和库分页（2026-12-14）

升级与下游阻断复用现有保存、graph.patch、节点输入失败和运行台账路径。切换只写固定版本和失效标记，不重放已执行任务、不修改历史记录。单节点实际暂停沿用 `workflow.waiting`，不报作取消；重复点击正在等待的节点读取真实台账，不新增执行代。运行中心、待办、步骤详情和历史弹层为只读投影，复用既有查询，均不新增含正文的诊断事件。分页沿用 SearchPalette 现有 search.read 生命周期；页间不记录词、正文、参数或密钥。验证使用隔离 Chromium、Electron-as-Node IPC 处理器和 SQLite；不包含原生桌面传输、真实模型或付费调用。

### 2026-12-14：线上 CI 回归整改（9768bcec 基线）

- 固定图片、音频和视频文件版本不以路径、inode、文件长度与低精度 mtime 的缓存命中证明内容未变；在既有 `fixedFlowMedia` 完整性校验中依据当下实际文件字节计算摘要，文件大小/路径/项目归属/既有摘要仍需核对。复用现行 `ASSET_IMAGE_CHANGED`、`ASSET_AUDIO_CHANGED`、`ASSET_VIDEO_CHANGED` 完整性失败和上层节点/命令终态；不新增文件内容、完整路径、原始摘要、请求正文或凭据的日志。已受理原任务的参考漂移必须在新请求前拒绝，不用重复供应商 POST 试错。
- `workflow.waiting` 是一次执行段的暂停结算，必须登记为可接收的事件，供诊断和验收按 traceId/spanId 与 `workflow.started` 一一配对；后续续跑使用其新执行段与既有归属，既不是把等待记为成功，也不是远端撤销。诊断摘要保留 waiting 与真正成功/失败/取消的区别；孤立、缺失和重复记录仍需失败。
- 本地 Agent Windows ACL 回归将权限检查与未授权/过期实例的实际业务拒绝分开核对；所有者、明确 DACL、继承、SID、完全控制与 Allow 均须实证，错误仅报告受控阶段，不输出连接描述文件、SID、原始 PowerShell 输出或令牌。仅修改测试核对方式不更改产品权限策略。
- 固定资产的桌面交互夹具使用能够等待回执的原生浏览器输入，以真实点击、拖动、双击及 Esc 的命中和状态为准；夹具不得降低指针、位移、重开、持久化或请求幂等断言。浏览器/隔离数据库证据不冒充 Windows 原生回归；线上 CI 仍应核实完整门禁。
- 视频任务的原提交诊断身份通过任务输入保存最小受控 `submissionTrace`（traceId/spanId/requestId），下载、入库及原任务恢复沿其上下文；核对/停止操作仍使用该次真实控制调用的 trace。旧任务缺少原提交身份时显式关联缺失，不捏造原请求或补写历史终态。已收件、下载、入库状态及原任务防重逻辑不变；相同回执不会因诊断修复新发供应商请求。

### 本机媒体 CLI 的同目标付费验证准入

- GUI、CLI、MCP 的 `model.validate` 共用 SQLite 验证占用，以连接、原供应商模型 ID、操作为键。重复进入仅返回正在验证，不建立新供应商请求或记录新的验证成败；不同连接或操作互不占用。改写/重建本地配置不会释放活进程的占用，也不会使旧验证覆盖新的事实。
- 确认执行归属与配置后才会提交一次；受理时复用 `model.request.accepted`，验证台账仅留不透明原任务 ID 和受控状态供核对。不记录锁令牌、凭据、素材、提示词、签名链接或响应正文。已受理后的停止等待/产物失败不自动重发，保留原 ID 核对；确认原进程已退出后方可收回遗留占用，且不会自动发起付费验证。
- 开发证据：`test/cli-validation-admission.test.ts` 两个独立 SQLite WAL 连接与合成上游，验证同键只提交一次、不同键独立、配置漂移、取消与原单回执保留；`test/provider-validation-regression.test.ts` 核对 HTTP 验证原有并发与版本行为。未连接或扣费于真实供应商。

### 2026-12-14：全页面 UI 补漏整改

- 项目重命名及本地媒体拖入的异常诊断复用 `project.canvas_failed`，使用固定 `rename-project`、`drop-media` 等阶段，正常业务失败仍由现有 IPC 回执处理；不把名称、文件路径、原始异常或内容写入该事件。混合导入按真实逐条回执保留成功项并汇总失败；取消文件选择不记为失败。恢复/保留磁盘版本按钮展示实际选择的等待动作，诊断与恢复事务归属不变。
- 画布手势、节点模板一次撤销/重做、忙态停止/暂停、剪辑及预演画幅、节点输入测试和协作候选均复用既有操作与执行回执。只读投影的失败、陈旧结果或未加载状态不伪造成成功，不产生新的独立运行、提交或诊断终态。
- 人工待办按所有当前主控的既有只读总览查询投影，单轮最多四个查询、合并突发刷新；失败保留该主控上次成功的显示结果并提示同步失败，结果以当前项目和轮次归属为准，不写协作台账、不重发命令、不逐轮增加日志。资源/模型列表同样区分读取失败与正常空数据；真实用户动作、成功/失败回执仍通过各自既有 IPC/CLI/MCP 链路。
- 测试证据按实际边界记录：隔离浏览器+合成 IPC、原生 SQLite 回执库、单元测试和正式线上 CI 分列。无真实供应商请求、付费、授权或生产用户素材。

### 2026-12-14：本地发现文件 ACL 启动回归

- Windows 发现文件先建立空的独占临时文件，仅当前用户 SID 的 Allow/FullControl ACL 且关闭继承成功后才写入发现凭据，通过原子重命名发布。保留原定超时、真实传输和权限读回验收；失败时不发布、不回退宽权限。
- 复用 `agent.access.server_failed`，ACL 失败的固定 `phase=descriptor-acl` 与 `WINDOWS_DESCRIPTOR_ACL_TIMEOUT`、`WINDOWS_DESCRIPTOR_ACL_SPAWN`、`WINDOWS_DESCRIPTOR_ACL_APPLY`、`WINDOWS_DESCRIPTOR_ACL_PROCESS` 四类受控代码。其他启动失败仍用 `phase=startup/code=ACCESS_START_FAILED`。不增加事件，不输出原始异常、路径、SID、临时文件或凭据。

### 2026-12-15：桌面快速退出与延后工作区清扫

- 首屏后原 2 秒延后的工作区健康扫描/过期成片临时文件清扫须在原数据库连接仍打开、且未开始退出时才调度和执行。进入 `before-quit` 即取消尚未执行的清扫；正常启动仍按原逻辑扫描，使用既有事件与 trace/span，活连接上的查询失败不吞掉。不伪造 `workspace.recovery.*` 事件，不改变项目保存、回执、清扫时限、凭据、外部权限或公共契约。
- `test/workspace-health.test.ts`、`test/observability/renderer-shutdown.test.ts` 在实际 Electron/SQLite 中合计 16 项通过，覆盖延时、取消、退出后/旧连接关闭、已入队回调与正常故障传播。该确定性关闭时序问题与快速重启相关，未证明它就是 #525 第二次 Windows 验收挂起的原因。
- 本地 Agent 真实桌面验收增加独立墙钟监管及白名单阶段标签。阶段超时、总时限、清理失败或无完成回执均使原门禁非零；正常关闭优先，只在正常退出失败或超时且持有可确认的存活自有子进程时进行有界进程树清理。阶段日志只含固定阶段及耗时，不输出原始命令参数、路径或凭据，不新增产品诊断事件。原 50 个业务断言、13 个检查记录、31 处 CLI 参数及 8 处 MCP 参数逐项保持；13 个故障注入用例及原 pnpm 入口的隔离负向检查通过。Windows 真实正向回归仍需正式 CI。

### CI #528：桌面所有权启动拒绝证据与 QA 隔离

原 #528 恢复竞争专项 16/16、主单测 4898 通过/7 跳过；唯一失败为 `test:local-agent-access` 的 second-owner 阶段，旧日志不含真实退出码，不能认定双实例已成功抢锁，也不能断言 Chromium 是原因。本轮把主、竞争桌面分隔为独立 Chromium profile，仍使用同一隔离 SQLite 数据根；保留退出码 1 的硬断言，新增真实启动拒绝码、原宿主进程及连接描述符不变、原项目 CLI 回读。启动未准入时，仅既有 bootstrap logger 记录固定 `DESKTOP_OWNER_ACTIVE` 或 `DESKTOP_OWNER_STARTUP_ERROR`，在 `app.exit(1)` 前关闭本进程数据库连接，不释放原持有者锁；不向业务事件写入假会话。QA 只转发退出码、标准信号及枚举原因，不采集或打印子进程原始输出、凭证、PID、项目内容和路径。权限、业务动作、CLI/MCP schema、所有权判定不变。Windows 在线复验待完成。

隔离 Linux/Electron 39.8.10 复验：原版无外部接入的真实桌面重复启动 5/5 正常拒绝（未复现 Windows #528 的偶发失败）；候选同 SQLite 数据根分别以独立及同 Chromium profile 各 5 次，均退出 1、记录 active-owner，原行 token/PID 与存活宿主不变，正常关闭后新进程可认领。QA watchdog/恢复争用 33/33 单测通过，契约、动作分母、日志三门通过。云环境 Unix socket 限制使真实 CLI/MCP 纵向验收停在 descriptor 阶段；不据此声称 Windows 双实例故障已经复现或解决，仍以完整在线 CI 为合并条件。


### 2026-12-16 Agent Flow 并行审核与独立返工

- 共用协调器沿用 `agent.coordination.stage` 和 `agent.runtime.waiting`：一条返工等待结果核对或人工决定时，继续检查同批其他审核，不放行该门或依赖它的下游。未新增日志字段或公开操作，不记录输入正文、提示词或媒体内容。
- `agent-flow-review-join.test.ts` 核对等待分支与已完成分支独立推进；桌面 `--parallel-review` 以本地模拟供应商验证两路返工、未知结果重启恢复、双审核门及四次提交/下载，不代表真实供应商或 Windows 安装验收。

### Agent Flow 人工决定门与明确交付版本（2026-12-15）

- 持久化的 HumanGate 和采用记录仍使用已有任务、协作、资产和恢复事实；编辑版是新的固定资产，不能以聊天文字或 UI 自称确定产生虚假完成。拒绝、回复及不合法/过期门不放行。
- 宿主与 CLI/MCP 协作操作沿用原事件与人工确认拒绝诊断。外部决定在展示可完整核对的版本材料后需真实确认；预览过长或媒体应在工作台核对。日志不输出修改正文、候选原文或任何密钥，合成测试仅用摘要、调用数和固定版本ID比对，不能把故障注入当用户发生事故。
- 新共享 human-gate schema、AgentStageStudio/侧栏、等待 CTA、外部协作桥及资产版本均纳入变更影响覆盖；更新生成的机器契约。原无门旧记录不补造决定。

### 2026-12-15 轨道线编辑与保存预检（timeline@2，文档 schemaVersion=1）

- 共享模型与 GUI 模板套用只做内存校验，沿用原错误反馈；未新增 IPC、网络、文件、数据库或供应商入口。graph.patch / graph.patch.propose / node.library.insert 在副作用前核对目标项目已登记素材；宿主提交许可前再次核对。媒体删除回执与历史恢复预检复用相同的片段/引用池 ID 提取。
- 复用 LocalAccessService 的 agent.access.started / completed / failed：记录操作、阶段和错误码，不记录轨道正文、字幕、文件名、路径或素材 ID。test/local-agent-node-library-access.test.ts 对预检拒绝、准入前素材消失、幂等重放、日志脱敏及真实 SQLite 落盘回读有断言；宿主为受控替身，不等同原生桌面 CLI/MCP 端到端验收。
- 兼容性：既有 timeline@2、文档 v1 和 voice.subtitle@1 不变；空路径凭已登记的同项目 ID 补全；结构破损、跨项目/错种类/错路径、超限及新增同轨冲突显式拒绝，历史原文保留。未更改操作 Schema、计费或发布能力。
- 项目包轨道线引用清点和结构包校验复用 project.transfer.*（GUI）和 agent.access.*（CLI/MCP），不增写文件入口。结构包无法保留轨道媒体时在新建项目或写目标文件前拒绝，外部错误码 PACKAGE_CONTENT_INVALID，detail=structure.timeline-use-canvasbundle。测试覆盖独立字幕往返、旧坏包拒绝与完整项目包素材重映射。

### 2026-12-15 轨道线预览、渲染与取消核对

- 共用可见轨时序：画面取可见最上层，视频原声与可见非静音独立音频同源；字幕按层级绘制，超出画面尾部的合法可见内容仍按统一时间范围合成。合成分片、帧基准、混音分批及最终限峰用本机 FFmpeg/FFprobe 实际核对，不把中间临时文件视为交付。轨道线运行复用 `node.*` / `media.persist_*` / `task.control.*` 与既有 Gateway/IPC 执行阶段；固定 `executionId` 到期取消/迟到成功补偿，SQLite 登记失败移除本次孤立产物，不删除其他执行资产；不记录字幕文本、素材路径、音频或原始供应商内容。真实合成测试逐帧采样及音频频谱，合成素材无付费模型。1500 片段仅验证纯时序上限，不宣称大规模实际媒体和原生 Windows 发行通过。
- 编辑器复用既有 `project.canvas_failed` 仅在 `timeline-write / timeline-probe / timeline-asr` 异常以固定阶段记录；探测/识别迟到重新核对存活节点、版本、原选择和素材归属，取消或未获替换确认不写画布。拖动、快捷键、锁定轨、字幕点击及播放头不会另造每帧日志；继续保留既有保存/撤回与诊断通道。Chromium 真交互使用隔离样例，ASR 为受控返回，不代表真实供应商质量。

### 2026-12-16 Pi 节点本机能力（AI 对话、AI 处理）

- `pi.capabilities.started/completed/failed` 覆盖能力清单、技能包校验与安装、按版本授权 / 撤销、MCP 连接测试、打开能力会话和每次工具调用。诊断仅含项目与节点关联 ID、阶段及固定错误码。工具只记录调用状态；不记录指令、参考正文、工具参数或结果、令牌、地址、选中文件名与本机路径。CLI / MCP 经同一宿主，同时沿用 `agent.access.*`。
- SQLite M41 的工具防重表只保存项目 ID、调用摘要、时间和 `unknown/done` 状态。结果未知不自动重试；重授权前必须先核对外部副作用。凭据仅经系统安全存储加密，项目与模板不打包本机能力库。
- 证据：`test/pi-capabilities.test.ts` 校验真实本机 HTTP、受限 Node stdio、SQLite、撤销/并发、重复调用、密钥回显和日志脱敏；`test/pi-capability-access.test.ts` 以受控 Electron 窗口和确认框测试真实 IPC handler 与 LocalAccessService；`test/pi-agent-skill-install.test.ts` 使用真实 Pi + 应用网关与本机脚本化模型 SSE。以上不等同于付费模型或真实用户设备上的密钥库验证。

- Pi Agent 双节点运行共用原有 `gateway.chat.*` 和公共节点运行诊断；实际请求 UTF-8 字节、预算拒绝、工具调用次数及模型结束状态在既有注册白名单内。UI 工具状态只显示安全名称和状态；正文、工具参数/响应、引用与凭据不落诊断。严格 JSON 不合格不交付，受控专业 Flow 仍走既有固定合同。证据见 `test/pi-node-runtime.test.ts`、`test/pi-independent-transport.test.ts`；回环模拟模型不代表供应商服务质量。

- 上传前加严聊天失败诊断：仅固定白名单业务错误码、数值 HTTP 状态与允许的错误类型进入遥测，不再向诊断发射器传入用户消息、供应商自由字段或 cause；既有 UI 错误反馈和请求预算统计保留。合成错误回显、429 分类与敏感标记零泄漏见 test/observability/gateway-chain.test.ts。

### 2026-12-16 Agent Flow 固定 Pi 文本能力（P4a）

- 新增本机 GUI 的固定文本授权、检查、撤销；仅活动项目真实桌面主 frame 可操作，批准需原生确认。集成版 M43（原 AF 预览版 M42）存储本机授权的精确范围、版本摘要、接收方摘要和修订号，不导出到模板或其他项目，不把正文、参考文件、连接地址、路由头或凭据写入诊断。明确不扩展 CLI/MCP 对授权的写操作。
- 沿用现有 Agent 专业节点与 gateway.chat 请求/错误生命周期，失败使用固定稳定错误码，不补造模型调用。固定内容只进入经授权的专家模型瞬时上下文；SQL任务快照、工具载体及默认讨论不自动包含正文。实际 SDK 最终发送前重新核对授权、资源启用和接收方；已发出请求不能撤回。
- 独立真实 SQLite、宿主及本地 HTTP 模型 SDK 验收与受控 Electron IPC handler 测试见 test/af-p4a-pi-fixed-content-independent.test.ts、test/af-p4a-pi-fixed-ipc-independent.test.ts 和 test/flow-pi-fixed-skill.test.ts；没有真实付费模型或实体桌面发布验收。

### 节点流 M42 步骤检查点

- 复用既有 `composite.run.*` 与 `agent.access.*` 的操作阶段、执行代和固定错误回执；未增加 IPC、出网或公开数据字段。新建/占位运行默认按步骤分行写入，历史运行沿用原格式；列表、详情与归属核验不搬运检查点正文。SQLite 分行写入发生在原汇报事务中，失败不返回写入成功。损坏 JSON 不回显检查点正文，只返回稳定错误；响应丢失后的单步骤查询仍核对原运行/执行代。
- `test/composite-checkpoint-layout.test.ts` 覆盖真实数据库升级、失败迁移回滚、不覆写已提交结果、恢复/错执行代、点查隔离、隐私错误和项目删除；只用合成数据，不产生供应商请求。

### 2026-12-17 Agent Flow 私有 MCP 回环传输

- `agent.flow_mcp.started / completed / failed` 由 `main/agent-flow/flow-mcp-loopback-sdk` 在整个 SDK 操作边界各记一次开始、唯一一次终态；只用本机随机 requestId、缺少上游关联标记、耗时和固定阶段（discovery/request/receipt）。不在最终授权与发送之间插入事件或等待，不记录地址、工具名、参数、响应正文、凭据、业务编号或原始异常。
- 传输收到结构化回复不代表正式交付。报错、断线、回复不合规时继续由宿主账本判定未发或结果未知，不能仅按诊断重发。定向用例核验同一请求配对、敏感标记不出现、同步/异步日志故障不影响执行。只允许回环合成服务，生产端并未注册这个适配器。

### 2026-12-17 画布与 Agent Flow 预览版数据库合流

- 主线 M41 后的唯一顺序为 M42 节点流分行检查点、M43 固定文本授权、M44 MCP 防重意图、M45 接收方修订、M46 命令绑定。历史 AF 预览 M42～45 不含检查点：在事务锁内识别版本和实际结构，先补缺失层，再按新顺序继续。最早未绑定接收方的授权保留记录、指纹留空，必须在宿主重新确认；不从当前连接推断旧授权。混合残表、非唯一防重索引、错误触发器等拒绝升级，不重置版本或删除数据。
- 项目删除复用现有事务，清除本项目检查点、固定授权和输入版本绑定；结果未知的 MCP 防重意图独立保留。迁移失败沿用启动失败通道，不新建采集字段，不把正文、授权内容或接收方写入日志。异常后用同一候选重新打开；不得让旧预览版降级打开新库。若需回退程序，须使用升级前单独留存的完整备份，不能手动修改版本号。
- `test/integrated-migration-lineages.test.ts` 通过历史 DDL 指纹和独立文件库核验升级、失败回滚、重开、授权失效、项目删除原子性。旧 AF 文档中的 M42～45 版本号仅用于识别历史结构，不是集成版的建库顺序。
### 2026-12-17 · 付费离线授权：本地撤销接收与业务停用

- 已激活的原生菜单与隔离授权窗共用同一 LicenseService、受限本地文件读取和 license.policy.completed、license.check.*。不记录文件、路径、设备摘要、签名材料或业务正文。选择取消、失效窗口和越权调用在校验前拒绝，不伪造策略已落库或业务完成。平台挂载前的启动拒绝仅向 stderr 写固定原因码，不打开业务数据库或诊断服务。
- 撤销或到期后停止本地接入、清除密钥缓存，按原 project.save.* 与诊断冲洗路径正常关窗；不记录保存内容，不保证未落盘内容一定能恢复。拒绝的 IPC 返回固定 LICENSE_REQUIRED，外部接入已建立请求经同一授权检查拒绝，操作契约不增加策略导入。
- 独立卖家签发命令（tools/cs-commercial-issuer/cli.ts）不运行桌面诊断服务。stdout 仅供显式帮助文本或原有成功结果，stderr 仅固定 JSON 错误码；不输出签名、私钥、命令参数或原始异常。事务结果审计以卖家 SQLite · 订单和签发账本为准。

### 2026-12-17 · Agent Flow 与商业离线桌面同一激活代

- 商业版业务 IPC 只在当前工作台的激活代接纳；异步上下文仅传递复核函数，不传入请求、正文或凭据。固定 Pi 授权在弹窗返回后、命令在投递前、模型请求在 SDK 组包后再次复核。旧异步回调不得借用新工作台的授权。
- 当工作台退役后再次连接项目，旧待执行命令沿用现有 `command.recovery.*` 路径标为待核对，不按未执行自动补发。合法发送不被撤回；已关闭的文档不能向新窗口写入。暂停期间只保留原有主框架诊断与本项目同步关窗保存/恢复副本通路。
- 覆盖在 `commercial-flow-scope-acceptance`、`commercial-flow-recovery-acceptance` 和 `af-p4a-pi-fixed-ipc-independent`。SQLite、项目文件、AI SDK 和命令账本为真实实现；原生对话框、商业硬件、网关回复为本地替身。不会在审计中调用收费供应商，不代表生产 MCP 已开放。

### 2026-12-17 · 外部接入启动回滚与监听拒绝

- `src/main/agent-access/server.ts` 从成功取锁到发布 `connection.json` 共用启动失败清理。只删除本轮独占创建的临时文件，失败不改已有描述文件；清理故障不覆盖首个启动异常。若 SQLite 本身拒绝释放，保守保留锁，后续仍按既有死进程规则回收。
- `LocalAccessLifecycle` 复用现有 `agent.access.server_failed` 唯一失败事件；仅 `syscall=listen` 且 `EPERM/EACCES` 归为 `phase=listen`、`code=ACCESS_LISTEN_DENIED`。不记录原始异常、路径、端点、凭据或请求。其他启动故障、Windows 描述文件 ACL 分类及成功事件不变。不自动切换传输或重试，不改变 GUI／CLI／MCP 动作、授权、输入输出、版本和端点。
- 隔离回归：`test/local-agent-startup.test.ts` 使用真实 SQLite 与临时文件、注入监听边界和孤儿结算故障；`test/windows-descriptor-acl.test.ts` 与 `test/gateway-window-replacement.test.ts` 复核相邻规则。这不是原生套接字、Windows ACL 或双实例实机通过的证据。

### MiniMax 配音明确鉴权拒绝的回执修复

- 创建任务前先完成本地参数构造与序列化，再建立提交占位；本地校验失败没有网络副作用。
- HTTP 200 内的明确鉴权拒绝（MiniMax 1004 或非零业务码伴随明确 invalid api key，且无任务或文件标识）释放本次未受理占位，返回固定脱敏原因；节点执行器复用 request/execution trace 和既有失败终态。真正未知的提交、矛盾回执、已受理任务继续使用原恢复规则。历史无任务号的配音占位可在再次运行时经桌面人工确认解除，仅按原行的项目、任务、状态和修订条件释放，解除本身不提交生成。拒绝、超时、窗口更换保留原占位，已记录远端回执的任务不可通过该路径释放。
- GUI、CLI、MCP 共用语音执行器与网关，操作、节点版本和输入输出 Schema 不变；修复后的明确拒绝允许下一次显式运行。已有桌面执行入口中的人工核对使用 `task.control.started/completed` 记录关联项目、节点和本地任务号及释放结果，无凭据、正文或上游响应；没有桌面授权时继续阻断，不自动重发。
- 隔离 SQLite 与合成上游测试覆盖拒绝后可再次提交、参数校验前无占位、未知与矛盾回执不重发、已受理任务仅取回原单，以及人工核对仅释放指定任务、拒绝不释放、核对本身没有网络副作用。真实供应商鉴权和生成未复验。

### MiniMax 连接更新与重启凭据一致性

- 旧配置同步在未显式更新对应旧供应商密钥时保留已存在目录连接的凭据及验证；明确编辑原旧供应商或导入配置仍使用原同步和验证失效规则。已验证目录连接通过模型目录编辑，旧设置保存拒绝对目录 ID 写入同名遗留记录。MiniMax 多能力模型增加单项验证入口，调用既有模型验证及 `configuration.validation_completed/failed`，沿用同一费用确认和诊断事件，无额外真实能力调用、密钥或原始响应日志。
- 隔离回归：`test/model-provider-secret-origin.test.ts` 验证更换 MiniMax 目录密钥后重启同步不回滚、验证仍有效、拒绝重复目录写入、明确旧供应商更新仍有效；`test/providers-apikey-preserve.test.ts`、`test/provider-selective-export.test.ts`、`test/cli-media-catalog.test.ts` 复核原有密钥绑定和导入兼容。GUI、CLI、MCP 共用现有连接保存与模型验证路径，操作和节点 Schema 无变化。

### 画布跨项目粘贴图片

- 复制的节点数据保存在应用会话内，切换项目后仍可读取。跨项目粘贴读取原媒体，目标项目落盘复用 `media.buffer_import.started/completed/failed`，节点只引用返回的目标素材 ID 和路径。原图读取失败或目标画布已切换时终止放置；原图读取失败通过画布提示和 `media.clipboard_read_failed` 反馈。事件不包含媒体字节、名称或路径。
- 外部入口仍通过既有 `media.import` 和 `graph.patch` 导入目标素材与创建节点，节点合同及接口 Schema 无变化。浏览器生命周期回归覆盖两项目粘贴、原图片字节及目标素材身份。

### 千问网页登录会话外部接入

- 四项操作复用主进程会话桥与外部接入开始、拒绝和终态日志。会话状态回执采用字段白名单，日志不包含 Cookie、原始上游响应或二维码；退出需桌面确认。隔离服务测试覆盖未经确认拒绝、去敏与退出确认。

### 供应商设置读取

- 设置列表的 `configuration.provider_list_started/completed` 共用 trace，记录耗时与成败，事件不含密钥、端点或模型明细。HTTP 目录连接只读密钥库的绑定元数据，旧密钥格式和 Vidu 迁移身份核对保留兼容读取。执行仍在主进程按连接来源解密。外部目录契约无变化。
- 隔离 SQLite 和密钥库回归比较冷缓存下三个原目录解包请求与设置列表零解包，并断言执行时只读取目标连接。嵌入式供应商编辑器仅读取当前连接的模型定义。

### AI 处理与 AI 对话模型错误分类

- Pi 模型适配器保留真实 HTTP 状态与固定分类，复用 model.request.failed 及节点失败终态，记录原有关联 ID；不保存供应商响应、密钥、提示词或任意错误正文。请求失败不自动重放。
- 证据：test/pi-node-runtime.test.ts 回环验证 HTTP 400、401、404、429、503 的用户提示、诊断分类、脱敏及单次请求；真实供应商未在本次测试调用。
- GUI、CLI、MCP 业务契约、配置字段和执行入口不变，共用模型错误处理；AI 处理的系统提示词仅恢复显示文案。

### AI 处理最大输出参数

- 默认最大输出及设置上限提高到 500000 tokens，已显式保存的最大输出参数继续生效。GUI、CLI、MCP 共用配置解析和模型请求路径，受控 Flow 参数范围同步扩大。复用模型请求与节点成功、失败诊断，供应商截断或拒绝继续由现有错误处理记录。定向测试验证默认值传入模型网关和 Flow 参数校验，真实供应商的输出限制待实际运行验证。

- AI 处理调用支持思考开关的 DeepSeek Flash 时显式提交 `thinking.type=disabled`，包括受控 JSON 处理；复用原有请求开始、完成、失败和输出校验事件。回环测试核对真实 SDK 出站参数及 AI 对话请求兼容性，供应商拒绝参数仍沿用已有诊断。

### OpenAI 兼容生图 URL 响应

- 恢复已验证的 `data[].url` 生图结果处理，继续兼容 Base64，并通过既有下载、格式校验和媒体入库链路完成结果交付。复用模型请求及媒体下载、持久化诊断，下载失败不自动重发付费请求。回归测试涵盖 URL、Base64、参考图、下载失败、单次提交和日志脱敏。

### 千问创作网页视频时长滑杆

- 视频生成时长统一为点击展开的滑杆，GUI 复用原视频参数写入，共享能力校验与归一化供桌面及外部入口调用。模型和模式决定允许的时长、自动档及固定档。提交仍复用视频原始回执、任务与模型请求诊断；滑动过程不发起网络请求。定向能力测试及浏览器 CLI 媒体节点测试覆核范围、刻度、拖动、键盘、自动档和保存参数。未提交真实付费视频。

千问创作网页终态失败的用户提示包含供应商名称及可用失败原因，沿用视频任务和节点失败终态及其关联 ID。回环替身验证原因字段优先级和缺省提示，结构化诊断仍沿用原错误字段。
### AI 处理图片输入

- AI 处理接收可选的多个图片端口引用，沿用原模型目录视觉能力、所属项目、格式和大小校验以及模型请求和节点失败诊断；不记录图片数据或提示词。执行器与回环 SDK 测试覆盖图片单独输入、多图传递、实际图片内容出站及不支持视觉时提交前拒绝。固定 JSON 流程输入契约保留原有文本范围。

### 拆图批次布局与像素边界

拆图的开始、唯一终态、取消及逐格落盘失败回滚仍由公共节点运行器、媒体变换和原有生成来源记录。无新增业务操作或日志字段；不记录文件路径、图片、每格像素或视野坐标。过密格数在落盘前明确失败。画布按实际源节点页坐标一次投影已生成结果，保留既有来源节点/端口/runId；用户手动定位只改变视野。不更改 CLI/MCP 的入参、资产输出或人工确认边界。验证：`split-artifact-grid`（真实 tldraw）、`image-transform-real`（真实 PNG）、`image-split` 及节点流矩阵。

### AI 处理节点画布与 Flow 账本端口一致性（2026-12-19）

画布注册表与宿主共用 AI 处理节点的物理端口声明；普通画布可用的图片输入并非固定 Flow 命令的已授权输入。当前和旧版 v1 保存布局均需逐字段匹配，不改项目数据、命令指纹、授权、事件字段或 CLI/MCP 操作。准入拒绝沿用现有合同或输入错误阶段，不新增日志，也不记录文本、图片、路径或模型内容。覆盖见 `test/flow-target-text.test.ts`、`test/agent-flow-command-ledger.test.ts` 和 `test/agent-flow-short-ad-acceptance.test.ts`。

### Agent Flow 等待回执与普通生成核对（2026-12-19）

- 当前 Agent 调用已收到明确的主进程等待或受阻回执时，执行器不再把节点记录标成普通生成的未知提交。任务 ID 和等待修订仍用原有账本续接；等待不算成功，不产生内容输出。IPC 丢失、历史回执和未经确认的旧标记仍不能自动重发。
- 继续沿用原 `node.started` 和节点终态诊断及 Flow 命令账本；没有新增网络动作、公开字段或日志内容，不记录模型内容或人工决定正文。GUI、CLI、MCP 的权限、审批和命令对账接口不变。
- 证据：`agent-flow-canvas-receipt.test.ts`、`flow-media-coordinator-reopen.test.ts` 覆盖同任务续接、过期修订、重开、丢失回执和明确取消后的零请求；原生 Windows 交互以同一候选的 CI 判定。

### 多节点模型任务排队

画布和选区沿用每节点 `workflow.task_queued/admitted/cancelled`。共享网关另以
`generation.queue.waiting/admitted/cancelled/failed` 记录通道或项目限额等待及出队耗时；
与供应商请求起止分开。只允许短连接 ID、诊断关联与耗时，无提示词、密钥、远端 URL 或响应。
跨连接调度仅复用现有排队/准入事件；连接提示解析不代表已发起模型请求，不重复记录或打印模型凭据。
项目额度写入的完成/失败由 `project.generation_concurrency.saved/failed` 记录。
人工决策及供应商已受理回执仍由原路径记录；待派发队列不跨重启恢复。

- 外部节点流：选区只读规划和工作台启动前置复用 agent.access 的开始/终态、错误阶段、trace/span；不记录选区正文、manifest、素材路径或模型提示词。工作台未就绪不分配组合运行。

### 活动画布选区回读

`canvas.selection.get` 复用 agent.access 的开始、终态及宿主错误阶段；不落选区 ID 列表、正文或配置，不建持久选区，不触发保存。服务测试覆盖空选区、非活动项目、切换项目和异常回执；不等同于原生 Electron 端到端。

### 外部画布图读回：背景板与独立分页
同批背景板成员引用仍经过 graph.patch 的原有预检与原子保存路径，失败不建节点；
graph.get 复用已有读操作诊断，仅调整输出投影与分页，不新增日志或记录背景板标题、成员列表及素材正文。

- 外部素材落点：只读 `media.planPlacement` 与后续 `graph.patch[.propose/.confirm]` 分别复用本地接入操作开始/终态；不另存正文、路径或二进制，不以规划成功代表已写入。见 `test/agent-media-placement.test.ts`（隔离素材、真实持久层与画布规划器；替代窗口传输）。

## 2026-12-21 外部 Agent 整图运行

- `graph.runPlan`、`graph.execute`、`run.get/wait/cancel` 复用 `agent.access.*`；主进程先记录唯一任务 ID 再发往权威画布。宿主实际开始与终态走 `agent.access.task_*`，整图事件标记 `operation=graph.execute`。可重查的不确定回执、取消已登记和宿主收到取消不等于已经停止；人工接管记 `handed-off`，不记成功或取消。
- 画布仍用原 `workflow.*`、`node.*` 与生成队列日志，不加第二套节点轨迹。日志只关联项目、任务与稳定错误码；不增加原始画布、文本、媒体路径、提示词、范围摘要或模型请求正文。任务账本的范围摘要不写入诊断属性。
- 服务、执行器和桌面桥用独立项目做情况覆盖；关闭工作台的编译后 transport 与打开桌面的正向验收分别记录，不用测试夹具替代真实 Electron 会话。

### 分镜首帧：确认、恢复与复用

整图确认仍以原有 `REVISION_CONFLICT` 拒绝已变更的逐镜参考或重做标记，不记录引用或画面。恢复与备份沿用原有缺失计数与拒绝回执。循环复用和查看首帧只调用现有本地 `media.files_preflight`：记录项目标识、缺失数或读取失败阶段，不记录路径、图片、提示词或原始镜头列表。缺失项不走生成队列；只有显式重做才重新进入原有确认和模型调用链。

### 999555999 文生图适配
画布与本机 Agent 调用同一 image.generate 网关，沿用 model.request.started/completed/failed，供应商排队沿用 generation.queue.*。专用适配只记录接口状态/次数，不抄录异常正文、含凭据的 URL、提示词、生成响应或环境变量。命令行的本地元数据（非诊断日志）允许存放用户要求的 prompt、revised_prompt 和 usage，入盘前脱敏。基于 URL 的产物下载独立于生成请求；日志只包含固定失败类目，不记录带签名的 URL，也不向下载站发送用户凭据。真实断连重试可能重复计费，不声称供应商支持幂等。

### 官方节点流目录与插入（2026-12-22）

内置蓝图查询、只读拒绝和复制复用已有 `agent.access` 操作追踪、`node.library.insert` 宿主保存与版本检查；没有第二个终态、数据库初始化写入、网络请求或付费任务。摘要与诊断不返回节点指令、模型凭据、素材或会话。GUI 入口与个人模板共用结构插入行为；既有模型/运行/媒体日志只在实际执行时产生。

### 官方节点流本机编辑与隐藏（2026-12-26）

官方模板按条目 ID 和发布版本保存本机编辑或隐藏记录。改名、编辑内部节点复用 `workspace.template.rename.*`、`workspace.template.update.*`。外部入口复用 `agent.access.*`。模板结构保存在数据库中，诊断不记录名称、正文、配置、提示词或连线。

列表读取、保存（含复制）、删除由 IPC 发出 `workspace.template.storage.started/completed/failed`，同一次调用共用 trace/span，记录操作和存储阶段，删除不存在项为 skipped。已发布组合的 GUI 铺开由 `composite.expand.started/completed/failed` 记录画布应用结果，切换画布为 cancelled。只记项目、条目标识和阶段，不记录名称、图内容、文件路径、原始异常、请求或响应。外部 `composite.expand` 复用 agent.access 和已有画布写入诊断，不重复记录模型或执行终态。GUI 画布应用成功仅表示已插入，后续项目落盘由保存链路负责。

验证见 `test/observability/flow-list-diagnostics.test.ts`（存储成功、失败、脱敏与日志故障隔离）、`test/local-agent-access.test.ts`（真实 CLI、MCP 传输，画布宿主使用测试替身）及 `test/local-agent-node-library-access.test.ts`（版本冲突和重复请求）。未验证真实用户库、安装包或付费模型请求。

### 文本模型高级配置与单项验证

模型编辑沿用配置存储和模型能力失效路径。GUI 和 CLI/MCP 复用模型验证运行时及其配置版本核对。独立检测使用连接、模型定义、能力项和已有验证阶段记录结果。运行前的能力拒绝走节点已有 capability 失败阶段或工作流提示。网关继续记录实际模型请求的开始、终态与稳定错误码。诊断只记录受控标识、能力项、状态与阶段，禁止记录测试回复、用户内容、凭据和供应商原文。真实网络检测由用户确认，自动化使用合成响应。

模型供应商面板的折叠配置与本行模型一并经 `gateway.saveProvider` 保存并同步到模型目录，验证仍走 `models.validate`。复用供应商保存与模型验证诊断，折叠、展开不写日志。不记录配置值、模型输入、检测回复或凭据。

## 画布多选下载与历史快捷键

画布多选下载复用 `media:batch-export` 的项目校验、文件复制和开始、完成、失败、取消事件。沿用项目 ID、数量和状态，开始及完成属性中不加入桌面路径、保存目录或文件名。撤销和重做快捷键复用编辑器历史栈。外部操作沿用 `media.batchExport` 和 `canvas.history` 的现有 Schema。

浏览器定向验证覆盖媒体混选、重复素材和三个快捷键。隔离 Electron 验证覆盖默认桌面路径、实际文件复制、重名处理和取消，文件夹对话框以测试替身返回选择结果。

画布多选指定桌面并直接复制，素材面板等原有入口仍可选择目录。直接下载沿用现有开始、完成和失败事件，路径和文件名不入日志。外部批量导出继续使用受控导出目录。

## 视频操作工作台布局与默认质量

视频截取与抽帧沿用现有缩略图 IPC、节点配置写入、本地执行与结果回执。新建时预填高画质、WAV 48 kHz 和高质量人声分离，旧配置按保存值读取。外部入口可继续用现有配置字段提交相同参数，接口与日志事件无变化。浏览器验收使用合成媒体，执行器定向测试覆盖配置与产物路径。

截取标签随来源节点的素材引用写入项目快照，复用现有自动保存及外部图命令诊断。打标签、删除均只变更画布编辑数据，跳转和吸附仅调整播放器及区间定位。精确截取产物继承区间内的标签，复用现有视频运行及产物落盘诊断。无新增日志事件。

引用详情与专用素材预览的「取消引用」复用 `graph.patch` 图编辑及项目保存，轨道线导入引用复用轨道文档校验及 `timeline-write` 失败诊断。无新增网络请求或日志事件。

背景板成员移出由画布宿主的 `backdrop.update` 规划并应用，桌面拖放、右键与 CLI／MCP 复用该路径。成员更新由现有项目保存和外部命令诊断覆盖，未新增单独持久化入口或事件。

P 图结果的后续入口通过既有产物来源引用打开原 P 图节点，批注和修改说明继续写入该节点的配置。原图对比只读取已有媒体，确认运行继续使用现有 P 图执行与诊断；打开工作台、移动对比线和标题编辑态样式不新增日志事件。外部通过既有 `node.get`、`graph.patch` 和 `node.execute` 读取、编辑及运行原 P 图节点。

- 固定节点流输入与发布：保持已有执行/发布开始及唯一终态；旧输入不可无歧义恢复时只返回结构化阶段与原因分类；默认值比较不向升级回执返回正文。不得打印存量输入包、媒体路径、默认字面值或重试请求体。

- 多次调用同一固定子版时，输入预检失败的已有唯一终态以实例及节点稳定标识链定位，不记正文、素材地址或媒体字节。

V2 重试：同一 AI 处理意图复用本地请求关联号；允许的退避只写边界代码、次数与延迟，不记录提示词、模型回复或原始 HTTP 错误正文。诊断号不证明远端已接单。未核对的原单不得通过日志触发新付费请求。

### V2.0 基础规范整改（联合候选验收范围）

- 输出权威与节点固定版本：复用节点执行开始、执行阶段、唯一终态及资产读取/持久化诊断；视图只读、固定媒体验证、可选输出缺席和撤销不另记生成终态。失败分类返回结构化原因，不写入正文、媒体内容、路径与用户配置。证据：`test/v2-output-authority.test.ts`、`test/independent-v2-saved-output-alias.test.ts`、`test/node-contract-panel-interactions.test.tsx`。
- 路由、循环、汇合及命令：同一任务身份、轮次和执行回执核对后再决定可用、缺席、失效或阻塞。复用协调、命令台账与执行器事件，不把未执行分支或未获准命令记为成功；错误定位用稳定实例/端口 ID。证据：`test/flow-graph-router.test.ts`、`test/agent-flow-scoped-exits.test.ts`、`test/agent-flow-composite-target.test.ts`。
- 人工采用与续跑：预览只读，不产生执行终态。采用、拒绝、冲突、重复事件和回执恢复走同一协调宿主及决策台账；GUI 回执恢复不再写业务命令，CLI/MCP 原意图重放不再次批准。诊断只记关联身份、修订、阶段与固定原因，不记候选正文或素材内容。证据：`test/agent-flow-coordinator.test.ts`、`test/local-agent-flow-agent-run-access.test.ts`、`test/v2-adoption-preview-ui.test.tsx`。
- 上述为同源实现与本地合成定向证据范围；真实 Windows GUI/CLI/MCP 同候选对照、实际人审及具备原供应商任务号的远端恢复仍需独立逐项验收。不得将静态日志门通过当作这些端到端用例已完成。
### V2.0 NF-4.4 历史缺端口固定版恢复
- 外部 `composite.get / composite.execute / composite.run.retry / composite.run.resume` 的持久化预检与隔离执行器共用 `validateRecoveredPortBoundary`；未登记或摘要错误保留既有固定版本拒绝，不能恢复的端口边界以 `STORAGE_INCONSISTENT` 拒绝。外部沿用 `agent.access.*` 开始/拒绝、read/precheck 阶段，不认领任务；隔离宿主沿用 `composite.run.started / failed` 与 input 阶段台账，零内部步骤。没有新增事件类型、正文、默认值、媒体位置或密钥字段。
- 验证只派生内存副本，不写 manifest、摘要、迁移或 checkpoint；已完成步骤沿用归属与 CAS 核对，不重新提交模型。测试在临时数据库使用本地素材、模拟输入等待和替代供应商计数；真实桌面与传输层、真人批准未替代验收。

- 节点流恢复与输出权威交叉：隔离恢复将旧输入来源 ID 映射到本次独立编辑器 ID。已完成且还会被内部边/公开输出消费的指纹受控步骤，先按已认领运行和执行代读原步骤及 checkpoint 回执；按原端口/次序/值与固定契约回构旧指纹，完全相同才允许临时实例重映射。缺证、值变化和旧指纹不符以 `COMPOSITE_RESUME_INPUT_UNVERIFIED` / input 失败，沿用 `composite.run.failed`，不派发新步骤，不写回原 checkpoint，不记录原值或指纹正文。复用同一固定版与等待修订，不修改普通画布的陈旧输出规则。

- NF-6.2 固定素材：按真实 source-only 端口和首条 mediaRef 的类型记录是否可消费，处理卡旧结果或错误 MIME 不能替代输入。确定缺席的必填消费方沿用 `REQUIRED_INPUT_UNBOUND / INPUT_REQUIRED`，显式坏引用沿用 `PORT_TYPE_MISMATCH`；复用发布拒绝及既有运行 input/failed 事件，错误只定位固定实例/端口，零内部步骤，不记录媒体路径、原 MIME 字符串或字节内容。

### V2 图出口与审核返工的轮次区分

- scoped-v2 的正式出口及历史回放区分图循环轮次与当前专家审核返工尝试；必须匹配持久审核任务、审核修订及固定产物。错误沿用 `AGENT_OUTPUT_UNVERIFIED` / `graph-exits` 与既有 `agent.coordination.*` 终态；审核、模型和命令继续复用现有生命周期，不新增日志字段、网络派发、授权或公开操作，正文不入日志。
- 回归证据：`test/agent-flow-short-ad-acceptance.test.ts`「repairs a rejected character only」真实隔离主控、HTTP 模型替身、正式命令台账；保留角色两次、兄弟各一次，增加审核任务/轮次/固定版本错配拒绝与同请求/冷重启零新派发。无付费调用或真人批准；原生三入口及完整门禁独立验收。

### V2 · external root receipt projection
- CLI/MCP root completion uses the same renderer output validation, node-run diagnostics and save barrier as GUI. The projection never starts a model or tool call. Its trust boundary is the original project, node, task, wait revision and semantic revision; historical receipts do not repaint current output.
- The external operation remains unconfirmed when the saved result cannot be independently read back; use the existing task for reconciliation. Do not log receipt contents, asset payloads or user paths. The V2 full gate's two formerly silent desktop failures report only fixed stage/check labels or numeric stack coordinates.
- 已完成且身份匹配的原任务回读不再查询当前模型目录；仍校验节点配置和固定资产项目/版本，继续使用既有的 publication 与输出校验诊断。新执行及人工批准链路不变。

### 项目后台生成：队列准入（单节点）

在原项目入队、后台取得额度和取消仍走原工作流队列、节点与模型事件。排队占用凭据按项目、节点、运行及当前桌面会话隔离，只复查占用，不新增命令或供应商调用。申请、出队核对、撤回沿用主进程 `command.operation.started/completed/failed`：每次一条开始和一个终态，不记录提示词、媒体内容或凭据。断开、重载或权限失效不会授予后台新能力。覆盖见 `background-generation-admission.test.ts` 与 `agent-flow-command-ipc.test.ts`，不代替原生桌面和真实供应商验收。

- V2 复核与项目后台交接：允许原请求继续写原画布，已脱离的影子实例不再获得追加计费确认，即使原项目再次打开也不例外。确认中离开原画布取消本次额外支付对话，不取消原提交；不新增收费请求、审批或诊断正文。仅通过本地模拟验证交叉条件，参见 retry-independent-card-grant.test.ts。

- 原请求待核对（requiresResultCheck）的交互确认也绑定实际挂载的同一画布 editor；切走或替换实例即撤回该确认。原项目重开不复用旧确认。回归使用 loopback 模拟实际原请求确认丢失，参见 retry-reopened-card-mount.test.ts。

- 候选 `stageWorkspaceV1`：主进程六个工作区动作产生 `workspace.stage.started/completed/failed`，只记录操作类型、临时相关 ID 和结果。不记录分支名、草稿、输入框、消息、授权值或定义。诊断故障不得重试业务写入。验证：`test/flow-workspace-lifecycle.test.ts`；完整诊断导出、三端及原生验收须在同一集成候选另跑。

### 环节试稿 workspace-v1
外部调用沿用 agent.access.started/completed/failed/rejected/unknown，记录 operation、trace、阶段及稳定错误码；外部源码守卫先验请求主体。
受控保存使用 workspace.stage.*，讨论与模型授权使用 workspace.discussion.*，临时外部授权和撤销使用 workspace.access.*；三类均发 started 和唯一终态。原始输入、草稿、回复、连接信息、文件路径、授权签名和密钥不得进入日志或通用外部回执。
GUI/CLI/MCP 的授权拒绝都不能产生模型调用；浏览器替身不是原生验收。说明见 [stage-workspace](local-agent-access/stage-workspace.md)。

D4 正式稿采用：GUI IPC、CLI 和 MCP 复用主进程同一个处理器；五个动作有 workspace.adoption.started 与 completed/failed 终态，含操作、入口、阶段、耗时和受限业务码，不含修订正文、原始素材路径、许可、输入、输出或密钥。提交、发布与投影是不同事实，不能由运行开始日志推断已发布。
历史正式稿清单与独立复制分别按 workspace.revision_history.started 及 completed/failed 记录；日志不含历史正文，复制成功不代表采用或执行。

D5 选择性刷新使用 workspace.selective_refresh.started/completed/failed；记录入口、操作、阶段、耗时与稳定业务码，不记录材料正文、令牌、用户账号、定价凭据或私有授权。

### Agent Flow D7 方法复用

桌面方法包 export/inspect/import 分别复用 `agent.desktop.started/completed/failed`，以 `phase=method-*` 对应；只记 trace/span、阶段、耗时与稳定错误码。导出内容、目标绑定、真实路径、模型连接和凭据不记入事件。外部入口沿用 local-agent 的操作诊断；实际运行沿用已有的协调器/执行器终态，不重复生成一次模型或命令记录。

## 千问 AI 平台语音合成、音色设计与音色复刻（2026-12-31）

适用需求：语音合成（`speech`）、音色设计（`voice-design`）、音色复刻（`tts`）兼容千问 AI 平台原生协议（连接协议与供应商 `specId` 均为 `'qianwen'`，区别于旧 `'qwen'` 与网页 Cookie `'qianwen-web'`）。交付台账见 [79 千问语音三入口一致性交付台账](./local-agent-access/79-qianwen-voice-parity-2026-12-31.md)。

### 1. 影响判断

- 新增/修改执行与网络路径：
  - 语音合成：`src/main/gateway/qianwen-voice.ts`（`generateQianwenSpeechToAsset` / `synthesizeQianwenAudioBuffer` / `downloadQianwenAudioUrl`）接入 `src/main/gateway/audio.ts` 的 `backend === 'qianwen'` 分支，复用 `withGenerationReceipt('speech.synthesize', ...)` 回执台账与 `IPC.gateway.speechGenerate` 既有人工核对弹窗回调。
  - 音色设计：`src/main/gateway/voice.ts` 的 `provider?.specId === 'qianwen'` 分流到 `designQianwenVoiceAfterAdmission`（`generationAdmission.run` 准入后执行）。
  - 音色复刻：`src/main/media/tts-transform.ts` 的 `transformQianwenTts`（`config.backend === 'qianwen'`）调用 `registerQianwenCloneVoice` 与 `generationAdmission.run`。
  - 模型能力验证：`src/main/model-host/qianwen-validation.ts`（`validateQianwenCapability`）由 `http-validation-adapter.ts` 在 `connection.protocol === 'qianwen'` 时分流，GUI `models.validate` 与外部 `model.validate` 共用同一运行时。
- 用户操作与可能失败步骤：参数预检（模型支持范围、地域限制、前缀、试听字数、参考音频时长/大小/采样率、目标模型与连接一致性）、鉴权与网络超时、上游 4xx/5xx、合成 OSS 下载或 Base64 解码、克隆 `create_voice`/`query_voice`/`delete_voice`、跨 `target_model` 或跨连接音色档案引用、结果不明时的重试拦截与人工解除。
- 日志影响：新增千问复刻阶段 `node.stage` 与千问能力验证域事件；语音合成与音色设计复用公共执行器、`withGenerationReceipt` 台账与既有 `task.control.*` 诊断，不重复添加开始/终态事件。

### 2. 事件与职责

| 路径 | 日志事件或当前 trace 阶段 | 哪层负责 | 关联 ID | 允许记录的字段 | 敏感信息排除 |
| --- | --- | --- | --- | --- | --- |
| 千问音色复刻开始/参数预检 | `node.stage`（`phase = 'configuration'`，`operation: 'voice.clone'`） | `tts-transform.ts` `transformQianwenTts` | `runId`、`nodeId`、`traceId`（缺省标 `correlationMissing: true`，不补造） | `providerId`、`modelId`、受控文案 | `privateValues` 含 `config.voiceId`、`referenceAudioId`、`qianwenLanguageHint`；不记参考音频路径/原文/Base64 |
| 千问音色复刻参考音频读取 | `node.stage`（`phase = 'reference-audio'`） | 同上 | 同上 | `mime`、`bytes`、小写扩展名、`durationMs`（有探测值时） | 不记文件名/绝对路径；私有值经 `redactDiagnosticText` 脱敏 |
| 千问音色复刻提交/轮询/就绪 | `node.stage`（`phase = 'voice-registration'` 及 `onStage` 子阶段，如审核轮询） | 同上（经 `registerQianwenCloneVoice` 回调） | 同上 | `modelId`（`target_model`）、受控阶段文案 | 不记返回的 `voice_id`、试听/合成 Base64、音频 URL、Key |
| 千问音色复刻失败 | `node.stage`（`level: 'error'`，记录发生时的 `phase`）+ 节点终态由公共执行器唯一记录 | `transformQianwenTts` catch 仅报当前阶段失败阶段事件并原样重抛；节点业务终态归公共执行器 | 同上 | 经 `privateValues` 脱敏的错误信息、`phase` | `media.ipc.ts` 外层失败上报 `privateValues` 同步包含 `qianwenLanguageHint` 并截断 500 字 |
| 千问语音合成（`speech`） | 复用 `withGenerationReceipt('speech.synthesize', ...)`、`IPC.gateway.speechGenerate` 公共链路与公共执行器阶段诊断；千问无 `taskId` 绝不调 `journal.accepted()` | `qianwen-voice.ts` + `generation-receipts.ts` + 公共执行器 | 台账任务键、`projectId`、`nodeId`、`requestId`（由公共层携带） | 操作名 `'speech.synthesize'`、稳定 `GatewayError.code`（`INVALID_INPUT`/`UPSTREAM_ERROR`/`INVALID_RESPONSE`/`EMPTY_RESULT`/`GENERATION_REJECTED`/`TASK_OUTCOME_UNKNOWN`） | 不记签名 OSS URL（下载失败仅记 HTTP 状态码）、`output.audio.data`、API Key、朗读正文 |
| 结果不明人工核对与解除拦截 | `task.control.started`（`'请求人工核对未受理的配音任务'`）与 `task.control.completed`（`'人工确认解除配音任务占位'` 或 `'配音任务占位保留'`，`state: released/unknown`） | `generation-receipts.ts` + `gateway.ipc.ts` 回调 | `projectId`、`nodeId`、台账 `taskId` | `status`、`state`、受控文案 | 不记弹窗细节里的请求参数/密钥/音频地址 |
| 千问模型能力验证 | `model.request.started`（提交前预检通过后恰好一次）；终态 `model.request.completed`（verified）或 `model.request.failed`（failed） | `qianwen-validation.ts` `validateQianwenCapability` | `diagnostic = { connectionId, attributes: { operation, modelId: request.model.id } }` | 连接 ID、模型定义 ID、操作名、终态 `status`（`success`/`failed`）；域事件文案为固定常量 | 域事件不携带 `safeOutcome.message` 正文、不记临时 `voice_id`、音色 prompt、试听音频/Base64；返回给调用方的 `message` 中 `request.secret` 替换为 `***` |

不适用的路径与去重说明：

- `unsupported` 提交前预检（模型不支持合成/复刻/设计、无系统音色且不支持临时设计、非北京地域使用设计或需临时设计音色、非 `qianwen` 协议连接）在 `model.request.started` 之前直接返回 `status: 'unsupported'`，按预检拒绝口径不产生模型请求域事件。
- `PROVIDER_DRIFTED` 与 `request.signal.aborted`（用户取消/连接漂移）在 `qianwen-validation.ts` 中原样重抛，不由本函数补发 `model.request.failed`，交由外层共享模型验证运行时记录唯一终态，避免双重终态。
- 节点执行的统一成功/失败终态由公共执行器与节点运行台账唯一记录，`transformQianwenTts` / `generateQianwenSpeechToAsset` 不另发节点级重复终态事件。

### 3. 字段与失败语义

- 关联关系：复刻以执行器 `runId`/`nodeId`/根 `traceId` 串联 `node.stage`（无 `traceId` 的旧调用显式标 `correlationMissing`）；模型验证以 `connectionId` + 模型定义 ID + `operation` 关联一对开始/终态；合成回执以 `(project_id, kind='speech.synthesize', id)` 台账行与 `nodeId` 关联。
- 错误码与失败阶段：
  - 参数/音色匹配/前缀/试听字数/地域限制等本地预检在 `reserve()` 或首次 POST 之前抛出 `INVALID_INPUT` 类错误（零台账占位、零上游请求），音色档案跨供应商/跨连接/跨 `target_model` 拒绝在节点执行器标记 `diagnosticPhase: 'input'`。
  - 上游 4xx 判明确拒绝，`journal.rejected()` 释放占位并抛 `GENERATION_REJECTED`，允许立即重试。
  - 网络异常/超时/5xx/HTTP 200 但缺音频：保留 `status='submitted'` 且 `output IS NULL` 的占位，抛 `TASK_OUTCOME_UNKNOWN`（文案提示先到供应商核对，绝不伪造 `TASK_RECOVERABLE` 或 `success`）。
  - 再次触发同输入合成时进入 `confirmUnacceptedSpeech` 原生警告弹窗（`dialog.showMessageBox`，60s 超时默认保留；GUI 与外部 `node.execute` 共用同一主进程原生弹窗，`project-delete-ops.ts` `isProjectTaskOccupied` 仅将本进程 `active` 集合内的在途 `speech.synthesize` `submitted` 占位计为占用，确保外部请求能到达此弹窗而非永久停在 `RESOURCE_BUSY`）：选「保留原任务」保留占位且零请求；选「确认未受理，解除拦截」仅删除匹配 `(id, project_id, kind, status='submitted', output IS NULL, input, updated_at)` 的占位行并抛 `GENERATION_REJECTED`（提示再次点击生成），解除本次绝不自动发 POST；用户下一次主动点击才作为新批次重新提交。
- 音色复刻 `DEPLOYING` 与验证临时音色：`query_voice` 超时仍为部署中如实返回 `voiceStatus: 'DEPLOYING'` 与已登记的 `voice_id`（节点复用该 ID，不重复建音色）；模型验证创建的临时音色在 `finally` 中 best-effort `delete_voice`，清理结果只写入返回 `message`（清理成功提示已自动清理；失败提示到千问控制台手动删除，文案不含原始 `voice_id`），验证临时清理失败本身不回滚已完成的业务验证事实。
- 高频事件：`query_voice` 为低频轮询（间隔等待，不逐帧/逐 token 记事件），只在阶段变化经 `onStage` 记录阶段消息；`node.stage` 与域事件总量有界。`emitDomainEvent` / `emitGatewayEvent` 写入失败不改变业务结果。

### 4. 验证与边界

- [x] 正常路径可定位开始与唯一终态（复刻阶段 `node.stage` + 公共执行器终态；验证一对 `model.request.started`/`model.request.completed`；合成台账提交与素材落盘完成）。
- [x] 主要失败路径有阶段和稳定原因（`phase` + `GatewayError.code` + 台账状态码）。
- [x] 超时/取消/重试/恢复语义已测：`qianwen-receipt.test.ts`（真实 `better-sqlite3 :memory:` + 真实 `withGenerationReceipt`，9 项通过；含 3 项外部占用前置对齐用例：5xx 残留 `submitted` 占位不被 `isProjectTaskOccupied` 误判为项目级活跃任务但同一意图未确认仍零重发、本进程飞行中占位仍占用项目、非占位与视频 `submitted` 判定不变）覆盖本地预检零占位零 POST、4xx 可重试、5xx/超时保留 `submitted` 与 `TASK_OUTCOME_UNKNOWN`、人工确认回调选保留不重发/选解除仅删行本次不重发/再次执行才发新 POST、`count=2` 批内已完成项命中台账不重发；`qianwen-validation.test.ts` 覆盖取消与 `PROVIDER_DRIFTED` 重抛不记重复失败终态、`unsupported` 预检零事件、脱敏与临时音色清理分支。
- [x] 密钥/正文/签名 URL/Base64 排除：`qianwen-validation.test.ts` 与 `qianwen-external-access.test.ts` 验证模拟上游错误信息回传及外部 `model.validate` 失败回执不含 API Key 明文；代码核对域事件文案为固定常量、OSS 下载失败仅带 HTTP 状态码、`privateValues` 三处（`tts-transform.ts` 复刻与 `media.ipc.ts`）均含 `qianwenLanguageHint`。
- [x] 定向门禁：`verify:logging`（含于 `guard:agent-parity` 日志门禁）在隔离沙箱 `D:\qw-verify-sandbox` 退出码 0。
- [x] 真 Key 真实付费链路诊断与脱敏核验（2026-12-31，模型 `qwen-audio-3.0-tts-flash`，生产构建 `out/` + 真实桌面/CLI/MCP，0 mock）：三项 `model.validate` 真实验证产生 `model.request.started`/`model.request.completed` 事件对且临时验证音色 `delete_voice` 自动清理（返回文案不含 `voice_id`）；画布种子合成、`voice-design`（含试听）、`tts` 复刻（含 GUI 克隆）、接设计音色与复刻音色合成（含同幂等键重放零新增音频）、完全冷启动重开恢复与跨库导出/导入全程完成（`qa/qianwen-voice-parity-2026-12-31/realkey-receipt.json` `status='passed'`，30/30 检查通过）；真实运行库诊断事件经脱敏导出至 `qa/qianwen-voice-parity-2026-12-31/realkey-diagnostics-extract.jsonl`（脚本断言无 API Key 明文与 `sk-` 长串），`project.export` 包与全新导入库全目录（含 `app.db`）扫描明文 Key 均为 0；所有含加密凭据副本的临时测试数据目录均已删除。
- 未验证边界：真 Key 下真实上游 5xx/超时/限流/配额耗尽未触发（真实异常下的原生人工核对弹窗与 `TASK_OUTCOME_UNKNOWN` 诊断字段在受控模拟层与假 Key 401 层验证过，见上方对应条目），日志接收/写入失败的故障注入未做千问专项用例；端到端台账与证据以 `docs/local-agent-access/79-qianwen-voice-parity-2026-12-31.md` 为准。