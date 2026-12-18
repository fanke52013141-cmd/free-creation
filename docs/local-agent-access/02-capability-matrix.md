# 本地 Agent 接入能力矩阵（早期阶段规划档案）

> status: historical
> last-verified: 2026-11-26
> **历史档案，不用于选工具或判定完成。** 当前入口见 [README](./README.md)。[生成契约](./generated/contracts.json)是本提交的操作、节点、版本和 Schema 快照；`capability.list`、`node.type.list` 读取目标实例。业务分母与映射见[动作清单](./generated/action-inventory.json)与[覆盖声明](./action-coverage.json)，不能作为实测粒度或已完成比例。以下 A0–A4 表格和“已验证/计划”是当时记录。

2026-11-07 完整目标接续：[一致性规范](../../AGENT_PARITY_SPEC.md)、[F0–F10开发计划](15-gui-cli-mcp-parity-plan.md)
和[节点动作表](16-node-action-coverage.md)补齐当前全软件范围。项目包、结构包和资源包导入/导出已实现，边界见[包传输台账](24-transfer-delivery.md)。

2026-12-14 节点流生命周期修复：GUI 的校验、保存、固定版本读取、升级预检和跨项目拆分，与 CLI/MCP 共同复用仓库校验、项目读取保护与提交语义；已有 `composite.*` 命令不分裂执行实现。纯草稿仍能通过 `composite.draft.get` 读取，不作为已发布结果。已归档的固定历史和运行记录保留；错摘要、未锁定依赖、不可读项目、仍执行/等待的实例会阻止受影响的写入。隔离 SQLite 与注册 IPC/Agent 服务级回归覆盖，未重新验证原生桌面传输、Windows 安装或模型供应商。

2026-12-18：AI 处理节点的默认最大输出及设置上限提高到 500000 tokens。三入口共用配置解析和执行网关，受控 Flow 的 `maxTokens` 参数上限同步扩大，既有显式值及操作 Schema 兼容。定向测试验证共享请求参数与 Flow 校验，未验证真实供应商的输出上限。

2026-12-18：AI 处理与受控 JSON 处理调用 DeepSeek Flash 时使用非思考模式。GUI、CLI、MCP 共用模型网关，端口与操作 Schema 兼容，回环测试核对实际发送参数和 AI 对话的请求行为。

2026-12-18：恢复 OpenAI 兼容生图及编辑返回图片 URL 的处理，三入口共用主进程网关、下载校验和媒体入库，操作 Schema 与节点版本兼容。回归测试覆盖 URL、Base64、参考图、下载失败及单次提交。

2026-12-18：视频生成节点所有供应商的时长统一为点击展开滑杆，千问创作网页模型承接网页整秒范围，其余模型沿用已有能力表的有效时长集合。GUI 可拖动选择，CLI/MCP 可以传入相同范围的 `duration` 值；共享能力表、归一化及视频提交网关使用同一参数。既有时长值和节点契约兼容，固定时长与自动档保留支持。未发起真实计费视频请求。

2026-11-20：画布底部全局搜索将当前画布、当前项目素材、本机资源库和节点流合并展示。CLI 与 MCP 可组合现有 `graph.get`、`media.list`、`library.search` / `library.resource.get`、`node.library.search`、`composite.search` / `composite.get` / `composite.draft.get` 读取对应来源。节点库摘要搜索增加正文匹配，入参与出参结构保持兼容。桌面搜索可见当前编辑中的画布，外部图查询仍以现有项目快照规则为准。未新增合并查询命令。搜索结果拖放复用现有画布移动、节点创建、节点库模板插入、固定版本组合与素材添加，外部入口沿用 graph.patch、node.library.insert、composite.get 和 library.resource.materialize 等已有操作。证据为真实 CLI 与 MCP 传输测试、节点库服务测试和浏览器模拟数据验收。

2026-11-20：`image-gen@3` 和 `image-edit@2` 共用的生图能力表按供应商协议选择传输。GUI 及 CLI/MCP 的既有 `node.execute` 共用节点执行器和主进程网关。请求 Schema、节点契约版本、固定输入和任务准入保持兼容。存量项目继续使用已选供应商和型号，保存的非适用尺寸参数由能力表归一化。需要 ToAPIS 任务协议的连接应明确选择 ToAPIS 类型。验证包括兼容 SDK 的图生图提交、ToAPIS 异步回归和上传失败诊断。

2026-11-20：同步 OpenAI Images 请求增加 4 分钟等待上限，关闭 SDK 层自动重发，连接中断返回稳定网关错误。GUI 和 CLI/MCP 经既有节点执行路径使用同一网关和等待策略，操作输入输出 Schema 与节点版本兼容。ToAPIS 等异步供应商沿用已有任务等待路径。

2026-11-07：新增 Skill 安装/查询、AI 对话技能绑定/查询、节点库保存/查询共6项，Registry共25项。范围、参数与限制见[接入说明](13-chat-skills-node-library.md)。实现不等于全部桌面/安装包验收完成。

2026-10-24 内容 Skill Agent 接续：AI 对话与 AI 处理桌面节点增加固定 Skill 配置和自主内容循环；该包当时未开放外部节点执行与 Skill 安装，后续已由其他交付接入。公共端口/输出和外部 Schema 不变；接入影响、持久化、日志和验证见[本包交付记录](../SKILL_AGENT_DELIVERY_2026_10_24.md)。

状态：评审草案；日期：2026-10-24；范围：本地单用户桌面应用。

2026-10-24 A1.4接续：当前Registry为19项（14项项目/发现操作+4项只读查询+1项资源库图片资源创建），具体实现和验证见[最新查询台账](08-a1-4-read-only-queries.md)与[资源库创建台账](12-library-create-resource.md)。下方9/11项描述保留为早期基线，不能用作当前总数。

A1.1接续：当前Registry为11项操作，project.open/update及活动画布保存/导出已实施，最终验证状态见[桌面项目操作台账](06-a1-1-desktop-projects.md)。下文9项为前包历史基线，整个A1及32类节点不升级为完成。

实施接续：以下矩阵为完整目标基线；A0+A1最小包的9项实际操作、入口、验证与限制见[交付台账](05-a0-a1-minimal-delivery.md)。其机器目录见[当前契约快照](generated/contracts.json)；未列入已交付子集的项目/节点动作继续planned，不将整行或整个阶段升级为verified。

本文件是完整目标清单；当前CLI/MCP已有9项最小操作，HTTP未实现。下表中的 `A1` 至 `A4` 表示计划归属，逐行planned是设计基线，具体动作的最新支持与证据以交付台账及机器目录为准，不能把整个阶段解释为已完成。

本文件不改动执行、文件、数据库或网络路径，日志影响为“不涉及”。实施每一项时，仍须按 [日志检查模板](../templates/LOGGING_CHANGE_TEMPLATE.md) 完成该项的事件、脱敏、失败与覆盖清单验收。

## 1. 状态语义、口径与范围

### 1.1 状态

| 状态          | 含义                              | 对外承诺                             |
| ------------- | --------------------------------- | ------------------------------------ |
| `planned`     | 已有接口设计，尚未实现外部适配器  | 不能调用                             |
| `implemented` | 已实现 MCP/CLI/API 适配及最小测试 | 可在标明的 transport 上调用          |
| `verified`    | 已通过规定的自动与真实桌面验收    | 可作为稳定能力宣称                   |
| `excluded`    | 本版本明确不开放                  | 返回稳定的“不支持”错误，不能静默降级 |

“内部 Flow 支持”只表示画布原生 Agent Flow 已有目标适配/命令协议；它不是 `implemented`，也不是外部 MCP/CLI/API 的可用证明。桌面节点有 executor 同样不能推导为可由外部 Agent 自动执行。

覆盖率分母由主规范的 operation Registry 自动生成：每个唯一 `operationId`、每个 transport 暴露和每个 Active 节点分别计数；操作与节点数量均以 [`generated/contracts.json`](./generated/contracts.json) 为机器真值。每次发布报告列出 `implemented / verified / excluded / planned` 的实际 operation、transport 和节点清单，不以“已有 IPC 数”或“已有 executor 数”替代。

### 1.2 阶段

| 阶段 | 交付目标                                           | 退出条件                                                                                    |
| ---- | -------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `A0` | 规范、操作目录、统一请求信封、身份与日志门禁底座   | 本文件、接口规范、变更门禁和测试模板进入 CI；没有业务接口                                   |
| `A1` | 一条端到端 MCP + CLI 路径，项目读写与导出          | `run.get`、项目 CRUD/导出在隔离数据中完成，并发/幂等/脱敏通过                               |
| `A2` | 图与全部 Active 节点的结构化读取、编辑；确定性节点执行 | 任意 Active 节点均可被枚举、读取契约、创建/更新配置、连线和删除；已开放执行的节点有独立验收 |
| `A3` | 模型/媒体长任务与已有 Agent Flow 协议              | 租约、固定输入、异步状态、取消、unknown、恢复和结果版本与桌面一致                           |
| `A4` | 复杂交互、高风险动作及可选 localhost HTTP          | 专项安全与人工确认完成；HTTP 不早于 stdio MCP/CLI 验证后开放                                |

### 1.3 统一请求和结果

统一信封、版本规则和 operation Registry 以 [主规范 §5](../../AGENT_ACCESS_SPEC.md#5-调用版本与事务协议) 为准，本文件不重复维护 TypeScript 定义。`operationId` 是稳定业务名称，调用唯一身份使用 `requestId`；可重试写入另带幂等键。MCP 工具、CLI 命令与可选 HTTP 只负责转换 transport，不拥有业务逻辑。下表建议操作初版均为 operationVersion=1，版本与稳定名称分字段保存。

`completed` 只表示该操作自己的提交事实；模型任务被服务端接受、媒体下载完成、节点输出通过校验、项目保存完成是不同事实。长任务先返回 `accepted + taskId`，由 `run.get` 按taskId查询，内部runId/commandId和供应商upstreamTaskId分别关联。远端结果不明时返回 `unknown`，禁止自动重发可能产生费用或副作用的动作。

适配层只能调用 main 进程中的公共 service/repository、命令账本和既有桌面执行桥。它不得读取/写入 `project.json`、SQLite、媒体目录，不能调用 React、DOM 或自行实现 headless 图运行器。此约束来自历史缺陷：旧 headless 曾发生 config/text 映射、输出投影、取消恢复与多输入持久化不一致（[历史评审](../HANDOFF_2026_09_15_CODE_REVIEW.md) F05–F09）。

## 2. 历史能力矩阵（不作为当前目录）

### 2.1 项目

项目的真实事务拥有者是 [projects.repo.ts](../../src/main/store/projects.repo.ts)，保存具有 `expectedGraphVersion` 乐观锁、写锁、备份与索引校准。对外适配器必须复用它。

| 能力             | 建议 `operationId` | 阶段 | 当时外部状态 | 风险与约束                                                                                             | 验收                                                  |
| ---------------- | ------------------ | ---- | ------------ | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| 列出项目         | `project.list`     | A1   | verified（CLI/MCP，见[台账05](05-a0-a1-minimal-delivery.md)） | 只返回受控摘要；不回传本地绝对路径或 API Key                                                           | 空库/多项目排序/字段脱敏                              |
| 读取项目语义 DTO | `project.get`      | A1   | verified（CLI/MCP，见[台账05](05-a0-a1-minimal-delivery.md)） | 按 projectId 返回受控语义 DTO，不对外给任意原始快照                                                    | 旧快照、缺失媒体、只读不改版本                        |
| 打开项目         | `project.open`     | A1   | verified（CLI/MCP，见[台账06](06-a1-1-desktop-projects.md)） | 改变宿主驻留/呈现状态；协调当前未保存修改、活跃任务和占用                                              | 未保存内容保留；忙碌项目不能被替换                    |
| 新建项目         | `project.create`   | A1   | verified（CLI/MCP，见[台账05](05-a0-a1-minimal-delivery.md)） | 名称长度/字符校验；请求重试复用幂等键                                                                  | 同键不重复创建、保存重开可见                          |
| 保存项目         | `project.save`     | A1   | verified（CLI/MCP，见[台账06](06-a1-1-desktop-projects.md)） | 请求权威宿主flush并确认提交版本；不接收客户端语义 DTO或快照覆盖                                        | 冲突、备份、保存重开                                  |
| 更新项目元数据   | `project.update`   | A1   | verified（CLI/MCP，见[台账06](06-a1-1-desktop-projects.md)） | 只更新声明的元数据；图变化由 `graph.patch` 承担                                                        | 字段白名单、冲突、幂等                                |
| 重命名           | `project.rename`   | A1   | verified（CLI/MCP，见[台账05](05-a0-a1-minimal-delivery.md)） | 带期望版本或当前项目修订；不得借名称传递内容                                                           | 重试幂等、冲突、持久化                                |
| 复制项目         | `project.clone`    | A1   | verified（CLI/MCP，见[台账07](07-a1-2-clone-delete.md)） | 复用 clone 的媒体 ID/结构化引用重映射；固定源版本，活动源先保存握手；不继承运行任务                       | 源项目不变、克隆可独立打开                            |
| 删除项目         | `project.delete`（前置 `project.delete.precheck` 签发短期 impactToken） | A1   | verified（CLI/MCP，见[台账07](07-a1-2-clone-delete.md)） | 硬删除；必须精确 `projectId`、预检令牌绑定权威修订与影响摘要、显式确认；拒绝活动画布与运行/未知占用；禁止批量删除；同名新项目不受旧回执影响 | 确认缺失/令牌过期或事实漂移/占用拒绝；审计与幂等       |
| 导出项目         | `project.export`   | A1   | verified（CLI/MCP，见[台账06](06-a1-1-desktop-projects.md)） | 调用 [transfer.ts](../../src/main/store/transfer.ts)；目标限在调用方声明的已允许目录；回传缺失媒体计数 | API Key 排除、媒体与结构化引用检查、临时文件提交/清理 |
| 导入项目/结构包  | `project.import` / `project.importStructure` | F7 | implemented（CLI/MCP；服务级验收，见[台账24](24-transfer-delivery.md)） | 仅接受受控导出目录内的包；复用暂存、校验、引用重映射、凭据剥离、事务与失败清理；真实桌面端到端边界见台账 | 包往返、越界路径拒绝、损坏包回滚、幂等重放、密钥剥离 |

“媒体受控接入”是把一个已选定的本地文件经受控目录、MIME/大小/哈希检查后物化为媒体资产；它不接受项目包，也不替代项目导入。因此它不违反上述 `project.import` 的排除范围。

项目修改 = 元数据更新 + 画布内容修改 + 提交保存，分别对应 `project.update`、`graph.patch / node.update` 和 `project.save`，不以“可保存”替代“可修改”。

### 2.2 资源库

资源库适配复用 [library.repo.ts](../../src/main/store/library.repo.ts) 和 [library.ipc.ts](../../src/main/ipc/library.ipc.ts) 的 repository/诊断边界。资源名称、说明和文件内容是用户内容，日志不可记录。

2026-11-07：桌面资源摘要增加可选的 `videoPreviewPath`，取自已有视频组件路径供本地预览；外部 `library.search` 仍由字段白名单过滤路径，接口 Schema 不变。

2026-11-07：桌面资源摘要增加可选的 `iconKind`，根据最新修订组件按视频、图片、音频、文本顺序计算，文件归入文本。外部 `library.search` 仍经字段白名单输出原有摘要，输入输出 Schema 与版本不变，旧资源按已有组件读取，无迁移。视频工作台轨道复用本地缩略图 IPC，不新增 Agent 执行入口。节点库拖拽落点变更的桌面验证与边界见 [侧栏卡片记录](../SIDE_PANEL_CARDS_2026_11_07.md)。 后续侧栏优化只调整运行及历史记录的呈现。素材批量删除仍调用现有桌面媒体删除 IPC，未新增外部 Agent 操作、Schema 或存储格式。

| 能力               | 建议 `operationId`                                      | 阶段        | 当时外部状态 | 风险与约束                                                                    | 验收                         |
| ------------------ | ------------------------------------------------------- | ----------- | ------------ | ----------------------------------------------------------------------------- | ---------------------------- |
| 搜索/列出/读取资源 | `library.search` / `library.get`                        | A1          | search摘要implemented；get planned      | 分页、字段白名单、正文按需读取                                                | 权限外路径不可泄露、分页稳定 |
| 创建资源与文件夹   | `library.create_resource` / `library.create_folder`     | A2          | create_resource implemented（CLI/MCP，见[台账12](12-library-create-resource.md)）；create_folder planned | 单图图片资源（一张图片+名称）；媒体走本机已存在文件路径，经扩展名/大小校验，不接收网络地址或二进制报文 | 幂等、失败不留半成品         |
| 采集项目节点/媒体  | `library.capture_project_asset`                         | A2          | planned      | 固定来源 project/revision/media；不复制密钥                                   | 来源可追溯、源项目不变       |
| 发布/归档资源修订  | `library.publish_revision` / `library.archive_revision` | A4          | planned      | 版本不可变；归档含确认                                                        | 修订冲突、回读一致           |
| 集合维护           | `library.save_collection`                               | A2          | planned      | 仅 ID 引用；不把项目图复制为第二拓扑                                          | 顺序/引用校验、保存重开      |
| 导出资源包         | `library.export_package`                                | A1 可选扩展 | planned      | 与用户明确要求的project.export分开；复用现有 transfer；不含 API Key，路径受控 | 包往返、脱敏、缺失引用报告   |
| 导入/导出资源包   | `library.import` / `library.export`                     | F7          | implemented（CLI/MCP；服务级验收，见[台账24](24-transfer-delivery.md)） | 受控目录、清单/哈希校验、单事务、重复包拒绝；导出排他落位并回传摘要 | 包往返、损坏包回滚、重复包、越界路径、密钥剥离 |

### 2.3 画布图与节点通用操作

图是唯一可编辑流程定义，不能通过 Agent 侧保存第二份任务拓扑。操作使用声明端口 ID，不根据节点标题或类型猜测数据。

| 能力                 | 建议 `operationId`                          | 阶段  | 当时外部状态 | 风险与约束                                                                         | 验收                                       |
| -------------------- | ------------------------------------------- | ----- | ------------ | ---------------------------------------------------------------------------------- | ------------------------------------------ |
| 读取图与契约目录     | `graph.get` / `node.type.list`              | A1–A2 | implemented/verified（见[台账18](18-graph-access-delivery.md)） | 返回稳定 nodeId/type/contractVersion/ports/schema 引用；具体字段以机器契约为准 | 与注册表快照一致 |
| 受控原子图写         | `graph.patch`                               | A2    | implemented/verified（见[台账18](18-graph-access-delivery.md)） | 显式 add/update/remove node/edge 与关系类型；不接收任意快照覆盖；autoLayout 可选智能整理 | 全成或全拒绝、修订冲突、关系类型校验 |
| 智能整理坐标         | `graph.layout`                              | A2    | verified（L2） | 拓扑分层/角色泳道/网格，与 GUI 智能整理同一 layoutGraph 纯函数；只改坐标不改配置，单撤销步 | 三入口坐标一致、零重叠、保存屏障、修订冲突 |
| 状态机人工事件       | `flowStateMachine.submitEvent` / `flowStateMachine.get` | A2 | verified（C3） | 与 GUI 提交事件按钮同一待处理写入；修订核对；迁移由运行时执行器校验，外部不能直接改状态；外部提交需桌面人工确认 | 提交→运行推进、过期修订拒绝、output.get out-state 投影 |
| 创建节点             | `node.create`                               | A2    | implemented/verified（见[台账18](18-graph-access-delivery.md)） | 只接受 Active 类型与声明 config/text；必须经注册校验 | Active 类型逐项创建、旧类型拒绝 |
| 读取节点/运行摘要    | `node.get`                                  | A2    | implemented/verified（见[台账18](18-graph-access-delivery.md)） | 默认安全摘要；正文可在显式字段选择下返回，但不得进入诊断 | 结果与保存快照一致 |
| 更新配置或正文       | `node.update`                               | A2    | implemented/verified（见[台账18](18-graph-access-delivery.md)） | config 与 text 分离；契约版本不可由更新伪造 | 输入 schema、冲突、保存恢复 |
| 重命名/摆放/删除节点 | `node.rename` / `node.move` / `node.delete` | A2    | implemented（逐动作状态以机器契约为准） | 删除仅影响声明关系；产物/来源按现有业务规则处理 | 连线清理、产物不被隐式误删 |
| 创建/删除关系        | `edge.create` / `edge.delete`               | A2    | implemented（逐动作状态以机器契约为准） | 明确数据/控制/状态关系及相应准入；生产溯源只读，由正式产物路径生成，不能由外部伪造 | 全连接矩阵、many 顺序、拒绝无效边/伪造溯源 |
| 校验图               | `graph.validate`                            | A2    | implemented（见[台账18](18-graph-access-delivery.md)） | 只读；报告 portId/字段路径，不写入用户内容至诊断 | 断边、循环、schema、版本案例 |
| 提交节点执行         | `node.execute`                              | A2–A3 | implemented（见[台账19](19-run-access-delivery.md)） | 逐节点按第 3 节开放；长任务返回持久 taskId，不得伪装同步成功 | 状态机、取消、unknown、重开恢复 |

A1.4 首包接续：[查询交付台账](08-a1-4-read-only-queries.md)。该包当时 `library.search` 只开放摘要检索，`model.list` 只回本地配置/验证事实，`run.get` 仅覆盖持久化内部 Agent 任务，`diagnostics.summary` 仅健康计数；其余动作的后续状态以机器契约为准。

### 2.4 模型、媒体和运行诊断

| 能力                    | 建议 `operationId`                                                                  | 阶段                   | 当时外部状态 | 风险与约束                                                                            | 验收                                     |
| ----------------------- | ----------------------------------------------------------------------------------- | ---------------------- | ------------ | ------------------------------------------------------------------------------------- | ---------------------------------------- |
| 列出已验证模型能力      | `model.list`                                                                        | A1                     | implemented（首包）      | 只给连接 ID、模型 ID、能力和状态；绝不返回密钥/完整 URL                               | 脱敏、离线/失效状态                      |
| 受控媒体接入            | `media.import` / `media.list` / `media.delete`                                     | A3                     | implemented（见[台账21](21-media-access-delivery.md)） | 目录授权、大小/MIME/内容校验、临时落盘后提交；不得读取任意文件正文 | 失败回滚、媒体 ID/相对路径重映射、越界路径拒绝 |
| 读取媒体元信息/受控导出 | `media.getRecipe` / `media.batchExport`                                           | A3                     | implemented（逐动作状态以机器契约为准） | 返回资源 ID、尺寸、MIME；文件传输须显式路径或二进制通道 | 越界路径/签名 URL 不泄露 |
| 运行查询/取消/核对/继续 | `run.get` / `run.wait` / `run.cancel`                                               | A1 基础查询，A2–A3扩展 | implemented（见[台账19](19-run-access-delivery.md)） | 按 taskId；接受不等于完成；unknown 不重放；取消核对远端事实 | 超时、远端未知、重开、幂等 |
| 输出读取                | `output.get`                                                                        | A2 基础，A3媒体扩展    | implemented（见[台账19](19-run-access-delivery.md)） | 返回正式端口投影与固定资产引用；不覆盖不可变产物 | 产物版本、来源、缺失媒体、导出脱敏 |
| Flow 生命周期           | `flowAgent.*` / `flow.command.*`                                                   | A3                     | implemented（见[台账28](28-flow-agents-delivery.md)、[台账29](29-flow-commands-delivery.md)） | 复用命令账本/租约；未知不重放，不建立第二任务拓扑 | 占用、冲突、暂停、恢复、未知 |
| 审核读取/AI 继续        | `review.get` / `review.continue`                                                    | A3                     | 以机器契约和 Flow Agent 台账为准 | AI 只能按固定资产/规则继续；人类确认、发布、选择门禁不可由调用方冒充 | 技术失败与质量拒绝区分；人工门禁拒绝伪造 |
| 诊断摘要/导出           | `diagnostics.summary` / `diagnostics.query` / `diagnostics.exportBundle` / `diagnostics.exportNodeRun` | A1/A9 | implemented（逐动作状态以机器契约为准） | 复用诊断包；不能导出密钥、签名 URL 或原始请求响应；正文/提示词/回复不进入日志或诊断包 | 脱敏样例、范围/截断/丢失显示 |
| provider/模型配置       | `provider.*` / `model.*`                                                            | F9                     | 部分 implemented；密钥明文读取仍 excluded | 只开放受控配置、验证、绑定与凭据状态；不得返回密钥或任意 URL | 脱敏、来源绑定、网络/费用确认、幽灵操作拒绝 |

## 3. 节点逐项对接清单

节点标识、版本和可创建范围以[共享节点清单](../../src/shared/types/index.ts)、[注册表](../../src/renderer/src/nodes/specs/index.tsx)和机器契约为准。下表保留节点适配建议与限制；`执行`一栏是建议开放阶段，不表示当前对外可执行。逐节点、逐动作的当前状态必须核对 `node-actions.ts` 与 [`generated/contracts.json`](./generated/contracts.json)。

**节点动作状态以 `node-actions.ts` 矩阵与 `generated/contracts.json` 为机器真值，本文不再手写“全部 planned”。** 2026-11-24 按真实窗口验收回执登记了四个核心节点的部分动作：`agent` desktopTested=2（创建/排列、连线）、`state-machine`=4（创建、事件推进、输出投影、状态读取）、`ai-review`=2（创建、review-gate 连线）、`human-task`=4（创建、执行交付、输出投影、等待/恢复）；未覆盖动作仍保持 contract-tested/planned。登记完成不等于全部动作可调用，实施账本按 `discover/read/create/update/connect/execute/result/export` × transport 记录独立状态、证据链接和不适用原因。

| 节点              | 标签      | 结构化适配与执行建议         | 当前内部 Flow    | 外部限制                                                               |
| ----------------- | --------- | ---------------------------- | ---------------- | ---------------------------------------------------------------------- |
| `text@3`          | 文本      | A2 结构化读写；无需远端执行  | 无               | 正文可由显式读取返回，不能进入诊断                                     |
| `image@3`         | 图片      | A2 结构化读写；媒体接入 A3   | 无               | 只能引用受控媒体 ID，不能给任意路径                                    |
| `image-crop@2`    | 裁剪      | A2 读写；A2 确定性执行       | 支持 target      | 归一化裁剪配置与输出资产需校验；配置在命令准入处校验                   |
| `image-split@3`   | 拆分      | A2 读写；A2 确定性执行       | 支持 target      | 一次生成多资产，保持来源关系；配置在命令准入处校验                     |
| `image-gen@3`     | 生图      | A2 读写；A3 模型任务         | 支持 target      | 固定输入、单任务、模型能力与费用型重试规则                             |
| `image-edit@2`    | P图       | A2 读写；A3 模型任务         | 支持 target      | 必须固定一张原图；遮罩为版本化配置                                     |
| `website@1`       | 网址节点  | A2 读写；A4 执行             | 无               | 需要网络许可、域名/体积/超时策略                                       |
| `video@7`         | 视频生成  | A2 读写；A3 模型长任务       | 支持 target      | 固定有序输入；引用上限与所选模型更低上限均生效；公共执行器支持按编号引用参考视频 |
| `video-asset@2`   | 视频素材  | A2 读写；媒体接入 A3         | 无               | 仅受控媒体资产，不能直接读取本机任意路径                               |
| `video-frame@4`   | 抽帧      | A2 读写；A3 媒体处理         | 无               | 时间点以毫秒；独立图像产物                                             |
| `video-clip@5`    | 视频截取  | A2 读写；A3 媒体处理         | 无               | 起止范围/多输出受契约约束                                              |
| `video-depth@1`   | 深度视频  | A2 读写；A3 本地异步任务     | 无               | 本地 Python/CUDA/ffmpeg 安装状态、资源预算、取消清理与保存恢复另验收   |
| `video-clay@1`    | 白模视频  | A2 读写；A3 本地异步任务     | 无               | 本地 Python/CUDA/ffmpeg 安装状态、资源预算、取消清理与保存恢复另验收   |
| `timeline@1`      | 轨道线    | A2 读写；仅手动执行          | 未适配（无 target） | 成片可作为固定资产/审核输入（`out-video` 走本地媒体固化）；Agent 自动调度未声明，`flowTargetContract` 返回 null → 运行期显式 `FLOW_TYPE_UNSUPPORTED`/`AGENT_TARGET_UNSUPPORTED` |
| `audio@3`         | 音频      | A2 读写；媒体接入 A3         | 无               | 仅媒体 ID 与安全摘要                                                   |
| `sound-adjust@1`  | 声音调整  | A2 读写；A3 媒体处理         | 无               | exclusiveGroup 输入与媒体输出校验                                      |
| `silence-trim@1`  | 去气口    | A2 读写；A3 媒体处理         | 无               | 单音频输入必填；silence/vad 引擎参数钳制；整段皆气口显式失败            |
| `file@2`          | 文件      | A2 读写；受控接入 A3         | 无               | MIME/大小/路径白名单；不解析任意可执行文件                             |
| `speech@4`        | 语音合成  | A2 读写；A3 模型任务         | 支持 target      | 文本/音色/参考音频固定；异步任务与媒体资产                             |
| `tts@4`           | 语音克隆  | A2 读写；A3 模型任务         | 支持 target      | 参考音频与配置校验；输出 JSON 版本固定                                 |
| `voice-design@1`  | 音色设计  | A2 读写；A3 模型任务         | 无               | 模型适配、输出版本和脱敏单独验收                                       |
| `chat@1`          | AI 对话   | A2 读写；A4 会话执行         | 无               | 多轮会话、附件和人工输入需专门协议；消息正文不得写入日志               |
| `processor@1`     | 数据处理  | A2 读写与确定性执行          | 支持 target      | 与 `PROCESSOR_CONTRACT_VERSION` 保持一致；输入/输出 schema 校验        |
| `code@3`          | 代码      | A2 读写；A4 执行             | 支持 target（限单参数单输出） | 内部调度仅接受 single 形态配置；对外 sandbox 安全边界仍待专项核验，不得假定现有 `runCode` 已满足隔离要求 |
| `json@1`          | JSON      | A2 读写与确定性校验          | 无               | 结构必须通过声明 schema                                                |
| `structured@1`    | 结构数据  | A2 读写与确定性校验          | 无               | 结构必须通过声明 schema                                                |
| `storyboard@1`    | 分镜板    | A2 读写与确定性校验          | 无               | 保留字段标题映射，禁止隐式改 shots 语义                                |
| `ai-process@1`    | AI 处理   | A2 读写；A3 模型任务         | 无               | 先定义输入/输出与供应商适配再开放                                      |
| `iterate@2`       | 循环      | A2 读写；A4 执行             | 无               | 子流程、暂停、取消、并行、恢复需与宿主等价                             |
| `director@3`      | 3D 预演台 | A2 读写；A4 `manual-publish` | 无               | Agent 只能准备输入/请求发布，不能绕过人工发布                          |
| `agent@1`         | Agent     | A2 读写；A3 专用 Flow 协议   | 专用协议         | 使用任务、租约、最小输入、固定结果与恢复，不作为普通 target            |
| `state-machine@1` | 状态机    | A2 读写；确定性执行          | 支持独立执行    | 执行不经网关，事件/条件/迁移由可信宿主裁决；外部接入执行仍按 A2/A3 推进 |
| `ai-review@1`     | AI 审核   | A2 读写；A3 专用审核协议     | 专用协议         | 固定资产/规则/报告；质量拒绝不等于技术失败                             |

当前 Flow target 共九种：`processor@1`、`image-gen@3`、`image-edit@2`、`video@7`、`speech@4`、`tts@4`、`image-crop@2`、`image-split@3`、`code@3`（限单参数单输出形态），其输入和输出由 [video-adapter.ts](../../src/shared/agent-flow/video-adapter.ts) 固定，裁剪/拆图配置在命令准入处校验。接入 A3 必须先复用或抽取同等的输入固定、内容哈希、配置限制、占用、命令去重与修订检查，不能把这九个 target 的存在解释为所有节点已经“Agent 可调度”。

`script`、`video-audio`、`vocal-separate`、`group`、`compose` 是历史兼容类型：只能通过通用的历史项目读取和受控迁移保留；新建、重写和新执行入口均不开放。它们不计入 32 个 Active 节点覆盖率分母，但其读取迁移应有独立兼容测试。

## 4. transport 与工具目录

首发优先采用 stdio MCP 和同一 Node 包内的 CLI。二者共用 operation service、Zod/JSON Schema、错误码、日志上下文与测试夹具；CLI 不绕过 MCP/service 直接读取数据目录。MCP 使用有输入/输出 Schema 的工具结果；其 JSON-RPC/stdout 分帧要求与取消语义见 [MCP stdio 规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio)，工具 schema/结构化结果见 [MCP Tools 规范](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)。

建议首发工具按低风险、可组合粒度组织：

| MCP 工具 / CLI 子命令                                                         | 对应 operation                     | 首发          | 说明                                     |
| ----------------------------------------------------------------------------- | ---------------------------------- | ------------- | ---------------------------------------- |
| `canvas.projects.list/get/open/create/save/update/rename/clone/delete/export` | `project.*`                        | A1            | 删除有单独 impact 确认与占用拒绝         |
| `canvas.graph.get/validate/patch`                                             | `graph.*`                          | A1–A2         | A1 只读，A2 增加受控原子写               |
| `canvas.nodes.type-list/get/create/update/delete/execute`                     | `node.*`                           | A2–A3         | 每个参数指向 portId/nodeId，不以标题猜测 |
| `canvas.edges.create/delete`                                                  | `edge.*`                           | A2            | 显式关系类型并运行连线矩阵校验           |
| `canvas.runs.get/cancel/reconcile`                                            | `run.*`                            | A1/A3         | 查询与取消分开，取消不承诺远端必定取消   |
| `canvas.diagnostics.summary/export`                                           | `diagnostics.*`                    | A1            | 仅安全诊断包                             |
| `canvas.outputs.*` / `canvas.flows.*` / `canvas.reviews.*`                    | `output.*` / `flow.*` / `review.*` | A2基础输出/A3 | Flow与审核只开放已验收协议               |

本地 HTTP 不是首发前提。若 A4 确有多进程或非 MCP 客户端需求，可分别评估 REST API 与 MCP Streamable HTTP；二者不是同一协议，不能互相替代。MCP Streamable HTTP 仅绑定 `127.0.0.1`、验证 `Origin`、使用每次启动随机令牌和显式关闭开关，且不将令牌写入 CLI 参数、日志或诊断包。该要求与 [MCP Streamable HTTP 安全要求](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) 一致。

## 5. 每次功能变更的同步维护门禁

任何功能变更在设计开始时必须回答：“它是否改变了本文件矩阵中某项的输入、输出、状态、失败语义、保存格式、可用性或安全边界？”答案为“是”时，同一变更不得绕过下列动作：

1. 更新本矩阵对应行的版本、状态、范围或明确的排除原因；新增功能先登记 operation/node 行，再写实现。
2. 更新 operation schema、MCP tool/CLI help、错误码和版本兼容策略；破坏性变更提升 schema/协议版本，旧版本保留明确迁移/拒绝语义。
3. 节点变化同步检查 `ActiveNodeTypeId`、`NodeTypeSpec`、`contractVersion`、端口/Schema、`projectOutputs`、运行/持久化测试，以及本表该节点的执行适配状态。节点契约仍以 [NODE_CONTRACT_SPEC.md](../../NODE_CONTRACT_SPEC.md) 为准。
4. 运行涉及行的适配器 schema、操作幂等、并发修订、成功/失败/取消/unknown、保存重开、结果版本与桌面同源性测试。媒体或模型操作还要验证固定输入、远端未知不重放、产物入库和导出。
5. 完成 [日志检查模板](../templates/LOGGING_CHANGE_TEMPLATE.md)，更新 [日志覆盖清单](../LOGGING_COVERAGE.md)。适配层只记录外部操作的受理/拒绝与关联 ID；业务层拥有唯一终态，repo、执行器和网关已有终态不重复记录。日志不得含密钥、提示词、回复、文件正文、完整路径、签名 URL、原始请求/响应。
6. CI 增加并执行“注册表/矩阵同步”检查：Active 节点集合、operation 目录、MCP/CLI 暴露集合和测试夹具必须一致；未登记节点或已删除的 operation 使门禁失败。仍须运行适用的 `npm run test:contract`、日志门禁及 `npm run verify`。

变更说明必须列出：矩阵影响、外部接口状态、日志覆盖、验证证据和未覆盖边界。纯样式或文案变更可以写“不涉及”，但应写明没有改变执行、网络、文件、数据库或错误路径。

## 6. A1–A4 验收包

| 阶段 | 必须验证的用户路径                                                                                       | 必须验证的失败/安全路径                                                                      |
| ---- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| A1   | Agent 列项目 → 新建 → 打开语义 DTO → 更新元数据 → 保存重开 → 导出；诊断包可查到安全关联                  | 重试不重复创建；版本冲突；导出失败清理临时文件；API Key/未授权路径不进入结果，正文不进入诊断 |
| A2   | Agent 枚举 32 节点 → 读取每个契约 → 创建/更新/连线/保存重开；确定性节点产生可连接结果                    | 非 Active/legacy 新建拒绝；schema/基数/exclusiveGroup 拒绝；不合法边零部分提交               |
| A3   | 对已适配模型节点提交固定输入 → `accepted` → 查询 → 成果资产/端口投影 → 项目重开；审核/任务沿既有协议继续 | 取消、供应商超时、unknown、命令冲突、语义修订冲突、重复 operationId；不会重放副作用          |
| A4   | 导演台人工发布、代码 sandbox、循环恢复及可选 HTTP 分别完成专项路径                                       | 删除确认失效、sandbox 越权、网络越权、localhost Origin/令牌/DNS rebinding 防护               |

对 A3/A4 的真实桌面验收必须使用隔离数据目录和有标识测试窗口，并在退出后清理；不得把单元测试数量写成“所有外部 Agent 已支持”。当前已有命令账本、流控、恢复和桌面测试位于 [flow-commands.ipc.ts](../../src/main/ipc/flow-commands.ipc.ts)、[command-ledger.ts](../../src/main/agent-flow/command-ledger.ts) 与 `test/agent-flow-*.test.ts`；对外适配器还必须增加与手动/桌面同源行为的 parity 测试。

## 7. 源码与规范依据

- Active/legacy 节点清单：[src/shared/types/index.ts](../../src/shared/types/index.ts)
- 节点注册与契约：[nodes/specs](../../src/renderer/src/nodes/specs/index.tsx)、[node registry](../../src/renderer/src/nodes/registry.tsx)、[NODE_CONTRACT_SPEC.md](../../NODE_CONTRACT_SPEC.md)
- 共享执行上下文：[executor-types.ts](../../src/shared/engine/executor-types.ts)
- 项目 IPC 与 repository：[project.ipc.ts](../../src/main/ipc/project.ipc.ts)、[projects.repo.ts](../../src/main/store/projects.repo.ts)
- 导出与导入事务：[transfer.ts](../../src/main/store/transfer.ts)
- 资源库 IPC 与 repository：[library.ipc.ts](../../src/main/ipc/library.ipc.ts)、[library.repo.ts](../../src/main/store/library.repo.ts)
- 原生 Agent Flow 边界：[节点协同规范](../canvas-agent-flow/05-node-coordination-standard.md)、[命令模式](../../src/shared/agent-flow/commands.ts)、[Flow target 适配](../../src/shared/agent-flow/video-adapter.ts)
- 诊断与脱敏：[LOGGING_SPEC.md](../../LOGGING_SPEC.md)、[日志覆盖清单](../LOGGING_COVERAGE.md)

2026-11-07 节点标题操作调整：移除节点内复制文件路径按钮及悬浮光效，外部操作、节点契约、媒体定位和诊断接口无变化。桌面视觉门禁验证节点标题与定位交互；当前外部能力状态沿用原表。

2026-11-10：模型设置的即梦退出接入 dreamina.logout，选区执行的临时输入接入 node.execute subgraph 可选 inputs，CLI/MCP 共用桌面执行。详见 [66 交付说明](66-workflow-inputs-dreamina-logout.md)。

2026-11-11 节点流（composite）W1/W2 补登记：组合能力操作已在 Registry 与 action-coverage 映射，本矩阵此前漏记，现补状态如下（均 phase=external，GUI/CLI/MCP 同源）：

| operation | 状态 | 说明 |
| --- | --- | --- |
| `composite.search` / `composite.get` / `composite.version.list` | verified（W1 桌面 CLI/MCP） | 只读摘要与固定版本 manifest，不含正文诊断；`search` 可选 `offset` 分页，省略保持首屏，`total` 保持本页项数 |
| `composite.draft.get` / `composite.draft.save` | verified（W1/W2 桌面） | revision 乐观并发，冲突 `DRAFT_REVISION_CONFLICT` 保留草稿 |
| `composite.validate` | verified | 与 GUI 发布同一校验 |
| `composite.publish` | verified | 不可变：`VERSION_IMMUTABLE` / `VERSION_NOT_NEWER`，可带 `expectedRevision` |
| `composite.upgrade.preview` | verified（公共预检；GUI 升级入口 W3） | 按项目实例实际连线输出阻断项；GUI 入口落地后须移除审计例外 |
| `composite.run.get` / `composite.run.list` | verified | 运行账本只读，含父子运行/失败阶段/输出摘要 |
| `composite.archive` | implemented（repo/IPC/外部已通，GUI 入口与引用保护 W3） | 软归档；删除前引用检查未实现 |
| `composite.delete` | 默认保持物理删除保护；可选 `unpack: true` 与 GUI 共用全项目拆分并移库 | 输入字段加性兼容，输出保持原形；先计划、版本锁定并批量保存图与快照，再归档；历史记录不参与资格判断 |

执行路径复用 `graph.patch`（`nodeType:'composite'` 仅限带 manifest 对象插入）+ `node.execute` + `run.wait` / `output.get`。W2 的发布预览/关闭确认为 GUI 呈现与人工步骤，未新增业务动作；差异预检复用 `planCompositeUpgrade`。详见 [W2 交付](../composite/W2_DELIVERY_2026_11_11.md)。

2026-11-20：生图参考图排序通过共享执行器同步应用于 GUI 与 CLI/MCP 的 `node.execute`。所有有效参考图传入，未点名的优先，出站提示词内编号随请求顺序重映射。请求 Schema、节点契约版本及存量画布引用编号保持兼容。输入框的 @ 菜单为 GUI 交互，CLI/MCP 可直接传编号。
**W3/W4/AF-07 补登记（2026-11-20 规范审查；2026-11-26 NF-5.3 冻结校准）**：画布内实例执行路径仍如上；**headless 独立路径**（无项目、无画布实例，2026-11-12 起）新增六个操作——`composite.execute`（含 `confirmCost` 计费确认门；inputs 按 `in-<id>` 完整端口 ID，outputs / outputValues / resubmit 统一以 `out-<id>` 为键，旧裸 id 仅读取兼容）、`composite.execute.wait`、`composite.run.retry`（受控重试，上限 3 次）、`composite.run.submitHuman`（人工等待提交）、`composite.run.resume`（续跑，跳过已完成步骤）、`composite.run.resubmit`（人工补交）。其中 `composite.run.submitHuman` / `composite.run.resubmit` 属于人工决定，要求目标项目在桌面打开并人工确认；其余 headless 操作仍可无画布实例。`composite.upgrade.apply/references/delete` 已按 W3 交付（引用保护、固定版本解析）。验收：`scripts/acceptance/headless-execute-acceptance.cjs`（7 项）与 `composite-desktop-acceptance.cjs`（22 项）。

### 2026-12-13 多节点调度兼容复核

`node.execute`（单点、选区）与 GUI 共用同一任务取消、已占用/缺模型阻止和输入快照逻辑；整图和选区保留依赖顺序，独立手工任务与组合的就绪分支仍可并发。`composite.execute`、`composite.execute.wait`、`composite.run.retry`、`composite.run.submitHuman`、`composite.run.resume` 沿用既有 CLI/MCP 输入、输出与费用授权；在桌面应答前预约，按最新已满足的等待修订认领续跑，兼容历史单值台账。新增字段只在宿主内部传递，详见 `NODE_FLOW_SPEC.md` NF-8.6。实际覆盖为隔离 SQLite 及共享执行器测试，非真实在线计费。

**NF-8 调度修复兼容性（2026-12-14）**：GUI、CLI 和 MCP 继续共用同一运行器与状态枚举，费用确认不变。运行有失败分支但必填已合法交付时，`composite.run.get` 与 `composite.execute.wait` 在既有 completed 上附加 `partial: true`，输出仍使用既有字段与 `out-<id>` 键。必填缺失时保留 failed，仍可核查的值仅通过可选 `partialOutputs` 字段读取，不出现在正式输出字段中。不增加 IPC 动作或必填字段，不改数据库结构。验证：`test/composite-dispatch-regression.test.ts` 以真实 SQLite、共享渲染器执行路径与模拟网关核对输出来历及失败语义；未覆盖真实供应商或安装包。


### 2026-12-13 · 普通画布循环运行与费用确认（ENG-01 至 ENG-13）

- 不新增操作或权限。GUI 的单卡/选区和 CLI、MCP 的 `node.execute` 复用同一图计划。subgraph 包括上游与整个循环体，single 不重跑上游但会执行目标循环体；两种模式都不能省略计费循环体的确认。未确认返回 `PAID_RERUN_CONFIRM_REQUIRED`，说明规模并征得同意后才传 `confirmPaidRerun: true`；最终状态以 `run.get` / `run.wait` 为准。
- `iterate@2` 端口和可选参数不变；`runMode=failed` 不覆盖已成功的其他项，没有稳定身份或不匹配时不扩大执行范围。旧版账本仍可读，无法核对循环体版本时拒绝续跑并保留既有产物。分项检查点和恢复包为内部元数据，不增加外部可执行载体。
- 验证：`test/iteration-engine-regression.test.ts`（离线宿主真实引擎入口）、`test/local-agent-access.test.ts`（服务与桌面握手）、`test/agent-flow-node-registration.test.ts`（活动/内部/可执行历史节点逐项比对）。不把替身验证等同于线上计费或真实用户桌面验收。
2026-12-18：普通 AI 处理节点新增兼容的可选 `in-images` 多值图片端口。GUI、CLI/MCP 的 `node.execute` 共用输入解析及已验证图片理解能力校验，已有文本、JSON 端口及输出模式兼容。固定 JSON 流程继续使用原文本输入契约。定向回环测试验证真实图片内容提交及不具备视觉能力时的拒绝。
