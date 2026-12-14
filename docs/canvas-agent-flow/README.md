# 画布原生 Agent Flow：当前状态

> 2026-12-14 复查（代码基线 `1f87e5a2`）：本页只做导航与状态摘要，不维护能力清单。现行规范是 [AGENT_FLOW_SPEC.md](../AGENT_FLOW_SPEC.md)，开发状态以 [BACKLOG.md](../BACKLOG.md) 为准，可调用操作与节点集合以 [`generated/contracts.json`](../local-agent-access/generated/contracts.json) 和运行时 `capability.list` 为准。`archive/` 只用于追溯，不得作为当前规范或能力矩阵。

## 1. 权威与阅读顺序

| 文件 | 用途 |
| --- | --- |
| [AGENT_FLOW_SPEC.md](../AGENT_FLOW_SPEC.md) | Agent Flow 语义、执行模式、输入/交付、审核返工、角色与外部接入的现行规范 |
| [BACKLOG.md](../BACKLOG.md) | BL 系列开发状态、验收证据与未闭环项 |
| [机器契约](../local-agent-access/generated/contracts.json) / `capability.list` | 操作、节点与运输面的机器真值；数量不在 Markdown 手写 |
| [日志覆盖清单](../LOGGING_COVERAGE.md) | 各执行/模型/异步/文件/保存路径的实际日志覆盖与盲区 |
| [节点流规范](../NODE_FLOW_SPEC.md) | 固定版本子图的确定性调度、端口、资源限额与等待；不是 Agent Flow 的第二份定义 |
| [外部接入规范](../../AGENT_ACCESS_SPEC.md) / [三入口一致性规范](../../AGENT_PARITY_SPEC.md) | 传输、授权与 GUI / CLI / MCP 对等，不在本页维护操作矩阵 |
| [早期节点协同](05-node-coordination-standard.md) / [早期 AI 审核](07-ai-review-node.md) / [BL-40 补料决策](71-capability-context-supplement-decision.md) | 只读历史，对应现行规范 §3、§10、§13–14；不能以旧方案或缺口小节判断今天的能力 |
| [历史归档索引](archive/README.md) | C/R/AF 阶段交付、交接与审查证据，仅用于追溯 |

## 2. 当前实现状态

- **画布唯一定义**：FlowGraph 是编译输入与版本快照，不是第二份可编辑图。普通画布执行按数据依赖，节点流运行固定版本数据子图，只有 Agent Flow 的协调器负责控制流、审核门禁与交付事实。
- **构建入口**：一般改图使用外部 `graph.patch` 提案及桌面确认；声明式 FlowGraph 用 `flowGraph.propose / confirm`。画布内旧 `role: builder` 与 `flowAgent.build.*` 保留兼容，不是新建入口。
- **执行模式**：`graph` 使用声明式路由；`fixed-order` 编译为线性路由并共用就绪/分派/完成处理；`model` 仅作探索模式，不作为可复现交付模板。
- **FlowGraph v2**：`capabilityRef`、能力目录、`params`、真实端口、子图循环、`executor × decider`、`roles[] / humanRole` 已落地。`params` 只覆盖已登记的公开配置子集，不可调度能力仍明确拒绝。
- **运行准入**：Agent/Review 的模型、工具、范围、审核来源与门禁在 propose/commit 前校验；缺失绑定不再留到首次运行。
- **路由与输入**：条件、otherwise、死路径、汇合和有界循环由宿主按真实交付推进。声明 `inputs` 才生成 ContextManifest；未声明时沿用路由后的固定输入。补料由宿主按预算策略请求，不是专家可扩大权限的工具。
- **并发与占用**：仅独立就绪任务进入受限并发；存在依赖或写冲突要分批。主控子任务上限和节点流／模型／媒体叶子额度分开；排队不能冒充已受理，也不能掩盖人工待办。
- **结算与续跑**：命令未确认先查原回执，不重发；父流程持有命令派发的节点流等待，父停止撤回本次等待，迟到确认不能启动旧任务。暂停不派新任务，本地取消不等于远端撤销。
- **人工与媒体**：human-task 支持 `text / json / image / video`，媒体以项目媒体 ID 固定提交；音频结果类型仍未定义。
- **审核返工**：固定版本审核、显式 rework 控制关系、局部返工与下游 stale 已实现；新配置返工上限统一为 0–3、缺省 3，历史配置读取截断到 3。
- **角色化单用户**：角色归属取节点 `humanRole`，收件箱按角色分组，角色视图只是筛选器；不引入登录、多身份或权限系统。
- **外部接入**：`flowAgent.*`、`flowGraph.*`、`flowGraphDefinition.*`、`humanTask.*`、`flowStateMachine.*` 共用同一宿主。人工决定类操作采用桌面实时确认，未做持久草稿队列。
- **独立 headless 节点流**：公开端口、历史键兼容、等待和部分结果以节点流规范为准，不是脱离画布运行主 Agent 的替代入口。

## 2.1 C0 测试专用资产

- **决策：保留，不删除。** [`test/harness/agent-flow/c0/`](../../test/harness/agent-flow/c0/README.md) 与对应脚本/测试仍是活跃测试基础设施：已有单测覆盖 checkpoint、命令回执、人工等待与诊断隔离；双进程 Electron pause/resume 夹具保留为历史跨进程恢复证据。本轮规范复查未重跑双进程全链。
- **边界**：C0 只使用隔离数据库、隐藏 fixture 窗口和确定性模型，不注册生产节点、不打开产品项目库、不调用真实供应商；不得作为新功能入口或生产真值。
- **删除条件**：独有覆盖已迁移到正式测试、双进程恢复用例已有替代且持续通过、所有构建/脚本/文档引用清理完毕，并在同一变更中通过完整验证。详见 [C0 README](../../test/harness/agent-flow/c0/README.md)。
- **迁移状态**：2026-11-27 已随其余纯测试/验收入口一并迁出 `src/main/agent-flow/` 至 `test/harness/agent-flow/`，生产源码目录不再混放测试夹具。

## 3. 已验证与未证明

| 证据层级 | 当前口径 |
| --- | --- |
| 确定性单测 / 宿主测试 | 覆盖路由、编译、账本、准入、预算、恢复与输出投影；不证明真实模型或 GUI 成功 |
| 三入口定义走查 | 证明 GUI/CLI/MCP 对同一契约的读写一致；不等于真实鼠标共创或真实供应商调用 |
| 真实桌面自动驱动 | 已有分段 Electron/CLI/MCP 路径；必须逐项标明是否使用模型夹具、是否人工点击 |
| 真实 GUI 鼠标 / 真实模型 / 安装包 | 仍须按具体路径单独验收，不能由上述层级外推 |

历史 AF-00～AF-07 七包已实施，但[交付备注](archive/51-af01-07-delivery-2026-11-13.md)明确记录：当时未做真实模型固定顺序长任务、真实 GUI 鼠标共创和完整 `npm run verify`。这些记录是历史证据，不是当前完成度声明。

## 4. R 系列与审查遗留边界

R 系列不能整体称为“全部验收”：R09 本地可注入边界与 R11 Vidu Q3 单次真实付费链路已通过，但 R09 的物理掉电/真实磁盘硬件故障/目录耐久/跨介质原子性/远端撤回、R11 的付费 `model.validate`/审核质量/远端取消/其他供应商、R12 的最终发布门禁与线上同步仍未闭环。证据见 [R09/R11 真实验收报告](audits/r09-r11-acceptance-2026-11-26.md)，精确口径见 [BACKLOG](../BACKLOG.md)。

2026-11-26 外部审查见[审查报告](audits/agent-flow-external-agent-review-2026-11-26.md)。报告是审查时快照；后续工作区修复是否完成，以最终测试、BACKLOG 和提交为准，不把审查结论或未提交修复直接当作当前验收结果。

## 5. 历史文档使用规则

- [archive/49-af00-baseline-and-sample-2026-11-13.md](archive/49-af00-baseline-and-sample-2026-11-13.md) 的 §2 是 2026-11-13 时点快照，不是当前唯一矩阵；其中数量、支持状态和“当前”只代表当时。
- 年表、交接中的“最新”“当前”“未提交/推送”“下一步”均为该文档时点记录。当前状态只读本页、AGENT_FLOW_SPEC、BACKLOG 与机器契约。
- 新增阶段交付、审查或交接文档时，必须标明日期、基线、证据层级和未覆盖边界，并登记到[归档索引](archive/README.md)。
