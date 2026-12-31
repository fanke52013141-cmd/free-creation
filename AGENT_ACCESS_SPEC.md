# 本地外部 Agent 接入规范

> status: active
> last-verified: 2026-12-29
> baseline-commit: 7bd85f6fcac3c97f111c35601c3564f141177ee8
> verification-evidence: [当前候选具名断言及缺口索引](docs/spec-inventory.json)（旧凭据见索引 legacy）
> verification-scope: 既有具名外部接入增量和同进程服务单元；仅当前候选具名单元/同进程回归，其余范围开放（见证据索引 gaps）。

本规范定义本地外部接入的协议和安全边界；[三入口一致性规范](AGENT_PARITY_SPEC.md) 定义必须同步维护和验收的业务范围，两者不替代[调用指南](docs/local-agent-access/EXTERNAL_AGENT_SKILL.md)。
- **运行时**：在目标应用实例以 `capability.list` 发现 Registry 操作，`node.type.list` / `node.type.get` 查节点契约；开通、在线、授权、已发布版本和依赖由实际调用校验。
- **静态**：本提交的[生成机器契约](docs/local-agent-access/generated/contracts.json)锁定操作、节点、版本和 Schema；[动作覆盖映射](docs/local-agent-access/action-coverage.json)与[生成动作清单](docs/local-agent-access/generated/action-inventory.json)保证审查分母，不是通过数量。历史 A0–A4 计划、交付台账和旧 CLI/MCP 下线记录不覆盖现行契约。
- **证据**：服务级、真实协议、原生桌面、安装/权限、真实供应商分开记录；以[入口和状态地图](docs/local-agent-access/README.md)所列证据为准，不以登记或测试数量宣称全部运行通过。

## 1. 目标、范围与名词

目标是让本机 Agent 能可靠地查询项目、创建和修改画布、连接和执行节点、读取正式成果、管理项目并导出项目；功能变化时，同步修改接入契约、能力声明、测试和文档。

外部 Agent 是通过 MCP、CLI 或本地 API 调用软件的客户端；画布中的 `agent` 节点是软件内的业务节点。两者共用画布和业务事实，但不是同一个入口，也不能互相冒充人工操作。

本期纳入：

- 项目查询、新建、打开、修改、重命名、复制、删除、保存和导出。
- 全部 Active 节点的能力发现，以及适用的创建、读取、配置、连接、结果查询和执行；节点集合以机器契约为准。
- 本地素材引用、资源库检索和管理、产物导出、执行任务查询与诊断。
- 已有画布 Agent Flow 的受控启动、观察、停止、核对和适用的继续操作。

项目包导入、结构包导入和资源库资产包导入/导出已按正式导入服务实现，包含暂存、引用重映射、凭据剥离与失败回滚；当前边界以[包传输台账](docs/local-agent-access/24-transfer-delivery.md)和机器契约为准，不能借原始快照或任意文件写口绕过。

“项目修改”分为三层：`project.update` 修改声明元数据，`graph.patch / node.update` 修改画布内容，`project.save` 请求权威宿主提交并确认持久版本。保存接口不接收客户端整份快照。`project.get` 是只读查询，`project.open` 改变宿主驻留/呈现状态，须处理当前项目未保存修改和占用。

不建设登录、团队、租户、云端项目或第二套任务工作台。本地连接凭据和调用范围只保护本机入口，不构成多用户权限产品。

## 2. 已核对的工程基础

| 事实                                                           | 源码依据                                                                                                                                                  | 对方案的约束                                         |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Active 类型已登记并由共享节点契约生成                        | [共享类型](src/shared/types/index.ts)、[节点 Spec](src/renderer/src/nodes/specs/index.tsx)、[生成契约](src/shared/agent-access/generated/node-contracts.generated.ts) | 清单必须逐个覆盖，不能只写“所有节点”                 |
| 已有节点契约、共享 executor、各类型输出投影                    | [节点规范](NODE_CONTRACT_SPEC.md)、[执行上下文](src/shared/engine/executor-types.ts)、[执行器表](src/shared/engine/executors/index.ts)                    | 外部调用必须复用契约与输出投影                       |
| 项目操作已有 main IPC/repo，导出 IPC 带文件对话框              | [项目 IPC](src/main/ipc/project.ipc.ts)、[项目仓库](src/main/store/projects.repo.ts)、[传输实现](src/main/store/transfer.ts)                              | 抽出公共业务入口，交互式对话框由 UI 适配器处理       |
| 内部 Flow 命令已有账本、租约、语义修订及 unknown 恢复          | [命令契约](src/shared/agent-flow/commands.ts)、[命令账本](src/main/agent-flow/command-ledger.ts)、[桌面桥](src/main/ipc/flow-commands.ipc.ts)             | 扩展准入，不绕过账本或假造回执                       |
| 普通执行仍依赖桌面运行宿主，main 账本不是通用节点运行器        | [桌面桥](src/main/ipc/flow-commands.ipc.ts)、[命令账本](src/main/agent-flow/command-ledger.ts)                                                            | 应用及其执行宿主仍须可用；独立节点流无需活动画布        |
| 内部普通 target adapter 覆盖部分类型，另有 Agent/审核专用协议 | [目标适配器](src/shared/agent-flow/video-adapter.ts)、[协同规范](docs/AGENT_FLOW_SPEC.md)                                 | 有 executor 不等于可被 Agent 自动协调                |
| 旧外部接口已撤下，曾发生配置、输出、正文、取消和多路输入不一致 | [历史审查 F05–F09](docs/HANDOFF_2026_09_15_CODE_REVIEW.md)                                                                                                | 历史代码不作恢复基线，必须有桌面与外部入口一致性验收 |

历史“尚未实现”说明不能覆盖现行 Registry；旧交付证据只代表对应提交和环境。当前内部业务按 [Agent Flow 规范](docs/AGENT_FLOW_SPEC.md) 区分登记、编排准入和实际交付。

## 3. 总体架构：一份业务契约，多个薄入口

```text
外部 Agent / 本地脚本
    ├─ MCP stdio / SSE 适配器 ─┐
    └─ CLI JSON 适配器 ────────┴─ 本地连接边界 ─ 统一 Operation Registry / Dispatcher
                                                  │
桌面 UI ─ 现有 IPC 适配器 ────────────────────────┤
                                               ├─ 项目 / 资源库 / 导出公共服务
                                               ├─ 画布图操作服务
                                               └─ 执行准入 / 命令账本 / 任务服务
                                                         │
                                               现有桌面执行宿主
                                                         │
                                               公共 executor / 网关 / 输出投影
                                                         │
                                               正式结果 / 固定资产 / 项目保存
```

以上主路径已实现：统一 Operation Registry、main Dispatcher、CLI 与 MCP stdio/SSE 传输均由同一操作目录派生。应用 REST HTTP API 仍是可选项，未实现。迁移按受影响模块进行，不要求一次重写全部 UI；已迁移的操作必须由 UI 与外部入口调用同一业务规则和提交边界。

### 3.1 业务与存储的拥有者

1. main 是项目文件、数据库、媒体、业务命令账本和访问边界的唯一拥有者。
2. 画布语义图是唯一可编辑流程定义。外部读取可生成 DTO，但 DTO 不是另一套可独立写回的拓扑。
3. 图修改通过受控命令完成；禁止外部客户端直接修改 `project.json`、SQLite、tldraw 原始快照或任意 `meta`。
4. 节点执行仍通过正式准入、桌面执行宿主、公共 executor、`projectOutputs` 和产物提交路径。禁止另建外部专用 switch/运行器。
5. 项目 CRUD、资源库和传输复用 main 服务；IPC handler 中的业务、对话框与日志职责需要拆清，不能在新适配器中复制一份。
6. 普通外部节点执行已由 `node.execute` 的受控调用主体映射到现有命令权威；不得伪造 `agentNodeId/taskId`，也不得绕过现有任务占用、版本和审核门禁。具体节点与模式的开放状态仍逐项验收。

### 3.2 桌面驻留与本地连接

- 应用需显式启用本地接入（以 `--local-agent-access` 启动），客户端使用与应用相同的数据目录。CLI/MCP 不隐式启动应用、替代桌面宿主或默认选择最近打开的项目。未连到已启用的应用时可返回 `APP_NOT_RUNNING`，宿主或目标画布不可用时以操作的阶段错误为准。
- Windows 本机命名管道、其他平台本机 Unix socket 承载内部 framing 和连接鉴权，不直接对外暴露 Electron IPC。描述文件绑定 `instanceId / dataStoreId / appVersion`，凭据限于本地账户，不发到其它进程/服务器或日志。运行实例识别与公共查询用 `app.status`，实例的数据目录可显式指定。
- 同项目写入/执行服从权威宿主的占用检查；不同项目能否并行，取决于操作、宿主和配额，不承诺所有写握手并发。普通画布业务需要指定项目；已发布的独立节点流可无活动项目执行，但依然使用应用宿主。
- 客户端退出只关闭连接；请求发出后断开可能是 `OUTCOME_UNKNOWN`，不是取消、失败无副作用或成功。

### 3.3 入口和传输

| 入口 | 当前实现 | 使用边界 |
| --- | --- | --- |
| CLI | 层级命令或稳定 operation ID，`--input-file` 或有界 stdin | stdout 输出一个 JSON 回执；退出码 0 表示本次操作完成/受理，2 失败，3 结果未知。 |
| MCP stdio | 默认 `core` 近端工具 + 渐进发现；可选 `full` | stdout 仅写 MCP 消息；`core` 未直出的操作仍可查询及按 ID 调用。 |
| MCP SSE | 显式 `--transport sse`，仅 loopback | 使用本进程生成的 Bearer 凭据，经同一本机应用连接执行业务。不是 Streamable HTTP，也不是 REST。 |
| 应用 REST / Streamable HTTP | 未提供 | 不是三入口一致性的前提，不从 SSE 的 HTTP 接口推知支持。 |

SDK 版本由依赖与锁文件确定，协议版本在 MCP 初始化时协商。`tools/list` 是当前 profile 的工具呈现，不等于全部操作、桌面授权或端到端兼容证明。实际启用和交互例子见[调用指南](docs/local-agent-access/EXTERNAL_AGENT_SKILL.md)，验收边界见[入口与证据](docs/local-agent-access/README.md)。

## 4. 统一操作与节点能力声明

### 4.1 OperationSpec（基础结构已实现，元数据尚未全覆盖）

每个对外操作必须注册唯一声明。已生成的字段、版本及 Schema 以[机器契约](docs/local-agent-access/generated/contracts.json)为准。`executionMode`、`resultPolicy`、完整 `diagnostics`、`evidence`、`status`、`owner` 等是维护要求，不能据此认定已全部机器化。MCP 的 readOnly / destructive / idempotent / openWorld 提示由已注册操作派生；读操作不计费、不破坏，删除报破坏，导出不覆盖文件。联网、费用、确认和请求去重各有独立含义，提示不能替代门禁。目标全集如下：

| 字段                             | 语义                                               |
| -------------------------------- | -------------------------------------------------- |
| `operationId / operationVersion` | 稳定业务 ID 与独立接口版本，如 `project.export@1`  |
| `inputSchema / outputSchema`     | 严格输入、输出 Schema；拒绝未声明字段和原型污染键  |
| `handler`                        | 指向唯一公共业务实现；适配器不得注册另一份同名业务 |
| `effect`                         | read / write / execute / export / delete；`destructive` 独立标注      |
| `preconditions`                  | 宿主、项目、版本、模型能力、审核和占用要求         |
| `idempotency / concurrency`      | 幂等边界、作用域、写范围及冲突处理                 |
| `executionMode`                  | 同步或持久任务；可取消、可核对、可恢复的实际能力   |
| `resultPolicy`                   | 正式结果类型、内容分页、媒体引用与落盘确认         |
| `diagnostics`                    | 入口事件、业务生命周期拥有者、关联字段、脱敏分类   |
| `exposure`                       | UI/CLI/MCP/HTTP 是否开放及未开放原因               |
| `tests / status / owner`         | 证据、状态、维护模块；不把计划当通过               |

Registry 是 Schema、CLI 参数、MCP 工具描述与覆盖报告的公共来源；将来新增传输也须使用它。可生成的内容必须生成；节点私有配置不能靠手写多份参数表长期维护。

节点契约已生成到 shared，renderer 的 `NodeTypeSpec` 复用并补充 UI 呈现；main、外部目录与能力目录从同一机器契约生成。禁止为方便接入将 React/Editor/DOM 依赖带入 main，也不能再手抄一份端口。

### 4.2 NodeAccessSpec（对现有 NodeTypeSpec 的补充）

每个 Active 类型必须有一项声明，包含：`typeId`、`contractVersion`、`configSchemaVersion`、正文/配置 Schema、端口契约引用、可编辑字段白名单、支持动作、执行前置条件、能力/模型限制、产物协议、恢复策略、适配状态与测试。

- 端口仍以 NodeTypeSpec 为权威，不再手抄一份 Agent 端口定义。
- `props.config` 在外部使用已校验的类型化对象；公共适配层负责与现有字符串序列化互转。`props.text` 独立保存，不得被配置覆盖或清空。
- 运行事实和 `meta.nodeRun/nodeResult` 仅由可信运行路径写入。客户端不能直接设置 success、回执、固定资产摘要或审核通过。
- 动态端口必须通过对应节点的正式字段定义产生；如代码节点更新字段后，返回受影响连线的预检，不得默默删边。
- 创建、编辑、执行、结果读取分开声明；“可创建”不能推导“可执行”。
- 普通媒体资产节点通过登记/选择固定资产和端口投影使用，不人为新增一次“生成任务”。
- 每一项未支持动作返回稳定原因和后续路径，不得静默无操作。

### 4.3 工具颗粒度

建议保留 `project.*`、`graph.*`、`node.*`、`edge.*`、`run.*`、`output.*`、`media.*`、`library.*`、`model.*`、`diagnostics.*` 命名空间，详见 [覆盖清单](docs/local-agent-access/02-capability-matrix.md)。

MCP 工具名可以将点号映射为下划线；CLI 映射为层级命令。映射由 Registry 生成。禁止提供可调用任意 IPC、任意 SQL、任意 JS、任意 shell 或任意文件路径的通用逃逸工具。若提供 `graph.patch` 批量操作，其 action 必须是有限的已声明 union，整体预检和原子提交，不能是任意对象覆盖。

## 5. 调用、版本与事务协议

### 5.1 统一请求上下文

- CLI 和 MCP 工具参数使用严格对象 `{input, requestId?, idempotencyKey?}`，非只读请求顶层必带 `idempotencyKey`。未给 `requestId` 由入口生成；主机连接信封另带 `apiVersion` / `operationVersion`、目标数据仓和来源标识，不要把这些字段塞进工具业务对象。当前薄适配器使用本构建约定的协议/操作版本。
- 项目内操作按 Schema 明确 `projectId`、节点、权限和预期修订；纯独立节点流由固定能力引用定位，没有项目参数。不得依赖 UI 当前项目隐式决定写入对象。
- 图版本、语义修订、固定节点契约版本、节点流发布版本和人工等待修订是不同事实；按对应操作 Schema 提交，不猜值、不互换。
- `timeoutMs` 仅限制本次等待；服务端关联 trace/span 和可信本地连接。客户端不能自报人工权威，或直接设置业务终态。

| 版本/确认字段              | 适用操作                                                                   | 不能替代什么                                                                    |
| -------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `expectedGraphVersion`     | graph/node写入、保存、复制、导出源版本；重命名/删除使用仓库权威修订        | 不能替代执行语义修订；元数据若未推进现有graphVersion，须补独立CAS修订并公开含义 |
| `expectedSemanticRevision` | 节点执行、Flow命令准入及语义冲突检查                                       | 不能代替磁盘保存成功，也不能用相机/摆放版本推算                                 |
| `expectedWaitRevision` 等   | 等待选择、resume、人工/AI继续的乐观核对                                    | 不能用最初提交时的项目版本代替                                                  |
| `impactToken`              | 删除等明确破坏性操作，绑定实例、目标ID、源修订、影响摘要、有效期与调用主体 | 不是幂等键，也不是人工授权凭据；真实人工门禁另由可信宿主确认                    |

对重命名、删除和导出，先查操作的权威修订或预检，不从旧版计划推定并发保证、可用版本字段或许可。

### 5.2 统一响应

CLI/MCP 的业务信封为 `AccessResponse`：`apiVersion / requestId / traceId / operationId / status / data / error`，非只读操作有幂等回执。GUI IPC 由自身 `ok/data/error` 信封包裹同一业务事实，不要求外层 JSON 一样。MCP 的协议结果含 `structuredContent`（以及文本兼容载荷）；协议成功、退出码或连接成功均不能代替运行载荷。

外层只有 `completed | failed | unknown`。提交长任务时 `completed` 只表示命令受理或完成了该操作；读取命令完成不代表读取到的任务成功。任务状态由各操作的 `data` 报告。失败以稳定的 `error.code / error.phase / error.retryable` 判断；`taskId`、当前图版本、安全详情等字段按需返回。传输正常而任务失败时，读取调用仍可 `completed`，任务失败阶段/端口以载荷的结构化字段为准。

固定版本实例升级的专项存储拒绝语义见 [节点流规范](docs/NODE_FLOW_SPEC.md#11-版本升级与兼容)。仅 `composite.upgrade.apply` 在同一准入请求明确保存失败、同一真实宿主未改变原文档，并由 main 在项目写入锁与恢复副本锁下核实主/备份文件原始字节、完整项目 SQLite 索引行及提交 token 未变、无待决恢复/journal/可提升临时文件时，才返回 `status=failed / error.code=COMPOSITE_UPGRADE_ROLLED_BACK / error.retryable=false`。这不是重试许可，也不改变其他图修改准入后的 `OUTCOME_UNKNOWN` 核对规则；失联、回执不确定、宿主切换或证据不完整时不得宣称回滚成功或自动重放。

结构化等待原因、可用动作、修订和核对提示应由有该状态的操作明示，不假定每种任务存在统一字段名。不要解析中文，也不要把 `HUMAN_REQUIRED`、占用或 `unknown` 当成无条件重试许可。客户端只应解析有声明的字段与枚举，对未来可选字段保持容忍。

### 5.3 幂等与并发

1. 幂等记录必须先于副作用持久化，绑定数据实例、操作、目标项目、规范化意图及操作版本；规范化不得把敏感正文写进诊断日志。
2. 同一 key、同一意图返回原任务/原结果；同一 key、不同意图拒绝。MCP 和 CLI 使用同一 key 时也必须去重。
3. 先预留稳定 projectId/commandId 等业务身份，提交时与业务事实关联。断电后如无法判定是否生效，标记 unknown，不能因记录不完整重建一个新操作。
4. 现行使用 13 位毫秒时间戳加小写 UUIDv4；建议由 CLI 的 `key` 生成。服务按键中的时间戳拒绝超过 30 天的旧键（`IDEMPOTENCY_EXPIRED`）或超出 5 分钟未来偏差的键。失效不证明旧业务没发生，不能自动改键重发；确认原意图结算后，真正的新意图才使用新键。
5. 幂等只防重复，不代替 expected revision；写冲突返回当前版本，Agent 重新读取后生成新意图。
6. 图写入与现有 UI 自动保存共用写入协调器，保留尚未保存的用户改动。禁止“外部打开磁盘快照后全量覆盖”在线画布。
7. 批量图修改预检全部 action、Schema、连线及限制后原子提交；任何一项失败不留下半张图。模型调用不属于数据库原子事务，不承诺批量生成可整体回滚。

当前键的登记、重放和有效期见[服务](src/main/agent-access/service.ts)。同一数据仓范围内，CLI、MCP 不按客户端名各生成一份副作用；收到 `OUTCOME_UNKNOWN` 时用相同键和相同规范化意图查回执，尽量按返回的执行身份只读对账。未查清之前不以新键重新触发。

### 5.4 何时算完成

模型接受请求、远端完成、本地下载、媒体入库、输出校验、画布物化和项目保存是不同事实。外部写入成功必须返回实际提交版本；执行成功必须能读取正式结果并说明 `saved` 状态。

如果业务执行完成但项目保存失败，响应保留执行与产物事实，标记保存未完成并提供核对/保存路径；不能建议重新生成，也不能伪装为可安全重试的普通失败。数据库与文件无法同一事务时，使用可核对的分阶段提交和恢复记录。

## 6. 运行、等待、取消与恢复

| 业务入口 | 身份与查询路径 |
| --- | --- |
| 媒体交付核验 `run.verify` | 只读，输入 projectId、taskId 和执行前约定的 targets。核对同项目 external_runs 封存的本次正式媒体记录。仅 complete=true 证明所列目标在检查时数量与可读性一致。无证据返回 unknown，不依据节点当前显示推断，不触发重试。 |
| 普通画布 `node.execute` | 返回 `taskId`；依 schema 使用 `run.get` / `run.wait` 查询，`output.get` 读取正式结果；取消/核对操作按适用的 `run.*` 声明。 |
| 已发布的独立 `composite.execute` | 指定能力及发布版本；须显式 `confirmCost:true`，返回独立 `runId`。使用 `composite.execute.wait` / `composite.run.get`，不转用普通节点任务号或 `output.get`。 |
| 画布上声明的 Agent Flow | 对应的 `flowAgent.*` / `flowRun.*` 等，遵守[协同规范](docs/AGENT_FLOW_SPEC.md)的范围、确认与任务账本；内部节点流受父任务约束。 |

- 等待超时、客户端退出、连接中断均不自动取消或重发业务；取消请求也不等于远端确认取消。当前不可核实远端受理时，保留原任务与账本，只读对账。
- 独立节点流启动、重试或续跑如果结果未知、且已保留身份，回执的 `error.taskId` 是该操作的 **runId**，交给节点流查询读取。若丢的是整条响应，先用原键和原意图取得账本回执；没有身份时不得猜测或盲目新开。
- 节点流的 `waitingFor` 仅返回安全字段/修订，不泄露提交内容。纯独立 headless 由应用主进程显示本机原生确认，无需打开目标画布；画布运行须由活动目标画布承接确认。父 Agent Flow 子运行满足人工输入后在父流程继续，不能用直接 resume 越过父任务权威。
- `composite.run.retry`、`composite.run.resume`、`composite.run.resubmit` 各有不同作用。已执行但副作用不明的任务先核对；人工补交有独立确认及 `manualSubmission` 标记，不等于自动执行成功。详细状态分支、字段位置、输入输出端口名、兼容性见[节点流外部调用](docs/local-agent-access/EXTERNAL_AGENT_SKILL.md#4-已发布节点流执行查询和恢复)。

### 6.1 画布 Agent Flow：查任务、做决定、续跑是三件事

- `flowAgent.collaboration` 和 `flowAgent.cooperate` 的业务响应可带 `effectiveInputs`。`scoped-v2` 下仅呈现经授权且能核验的本轮模型字段和固定版本；不把工具专用内容或本地媒体路径放进该视图。`ready` 且条目为空、`unrecorded`、`unavailable` 是三种不同结果；旧接口可缺省。响应里的业务正文不得复制到日志。
- 协作决定提交 `action: "submit"`，绑定现读的 `taskId / waitRevision / revision / gateId` 与唯一事件。只有合法的 `approve` 或 `edit` 才采用，`respond` 或 `reject` 都不放行。`edit` 限一份选中的文本或 JSON，产生新的固定版本。若确认框无法完整核对内容或媒体，改在桌面工作台办理，不能代替本人决定。
- 受控 `humanTask.submit` 要求当前正式待办及 `expectedRevision`，不是给后续节点预填自动交付。外部不提供受信绑定；主进程在本人确认前后重新核对项目、父运行、子任务、等待修订及冻结输入。`humanDecisionPending` 表示有已提交的决定待消费，回到所属任务或父流程继续，不能再起一次运行。
- `flowAgent.run` 成功完成时，`scoped-v2` 的 `refs` 按定义的出口顺序给出 1–128 份已核验的固定版本。审核出口取通过的被审产物，同一物理版本仅保留首次出现。请按有序引用读取，不能按返回时间重新排序或只读最后一份。
- 启动、确认或续跑丢失响应，先核对原意图和原回执；`historicalReplay` 是历史读取，不是当前任务完成。具体授权、证据和恢复边界见 [Agent Flow 规范](docs/AGENT_FLOW_SPEC.md) §9–17。

## 7. 节点与产物一致性

`output.get` 读取的是**已保存的指定项目和图修订**，不能拿另一项目的同名节点、未保存 UI 或历史成功当成本次交付。GUI 与 CLI/MCP 使用同一输出来源判断；可选端口本次确未产出，与过期、失败、取消、未运行不同。它是只读操作，无输出时返回空列表（未登记通用投影的类型返回 `UNSUPPORTED_CONTRACT`）。聊天历史走 `chat.read` / `chat.messages`。授权 Flow 的固定命令交接只在它自己的任务、租约和不可变版本证据内有效，不能据此回填公开画布输出。

任何类型开放执行前，必须验证以下完整路径，而不是仅测调用返回成功：

1. 类型/版本和配置匹配；用户正文未丢失。
2. 输入仅按真实端口收集；many 输入的数量、顺序和固定版本保持。
3. 复用公共 executor、模型能力解析和错误规则。
4. 复用 `projectOutputs` 校验正式输出；独立资产节点和操作节点身份不混写。
5. 媒体生成通过正式产物物化路径，每次运行产生新资产且有溯源，不覆盖原媒体。
6. 保存、关闭、重开后，配置、正文、连线、运行结果与产物仍一致。
7. 取消、超时、失败、未知结果和恢复不产生假成功或重复计费提交。

旧 F05–F09 各建立防回归样例：`config` 不错层、专用输出投影不丢、JSON 正文不清空、取消循环不复用为成功、多输入不只留下最后一项。

逐节点建议与限制见[能力矩阵](docs/local-agent-access/02-capability-matrix.md)，节点集合以机器契约为准。所有类型首先登记；具体执行开放必须逐个验收，不能通过一个全局 `agentEnabled=true` 批量放行。

## 8. 项目、资源库、媒体与导出

### 8.1 项目修改和复制

- `project.update` 只修改声明的项目元数据；画布正文、节点与连线通过图操作；不允许上传任意项目快照冒充“修改”。
- 复制复用现有仓库的媒体复制/引用重映射与固定资产处理；不继承原项目的运行租约、未完成业务任务或审批权威。
- 导出、复制前固定来源版本。在线项目须先协调保存；有未保存改动或占用时返回明确冲突/等待，不悄悄导出旧磁盘版本。
- 删除先检查目标、关联范围、未完成任务和版本。首版可复用现有硬删除，但调用必须显式携带目标确认与 impact token/等价机制，并拒绝运行中或未知结果占用的项目。不是给每次普通编辑增加人工确认。
- 当前没有可据实宣称的回收站；是否另做软删除属于独立产品变更。删除成功后重复同一幂等请求返回原回执，不能误删同名新项目。

### 8.2 导出协议

`project.export` 必须是无需文件对话框的公共业务操作。桌面端保留文件选择器；Agent 传本次明确目标或预配置导出目录，服务端进行路径规范化、根目录与符号链接/联接点检查、重名处理和写入预检。

必须固定源版本，在自身临时文件写完、完整性检查和最终提交后才返回完成，附格式版本、源修订、文件引用、字节数、摘要和媒体完整性。默认缺失媒体拒绝完成；只有明确 `allowIncomplete` 才允许部分包，并返回缺失清单与不完整标识。

复用现有项目包格式和凭据剥离，不默认打包日志、应用设置或供应商密钥。包中允许携带可重开的声明配置与固定成果，不携带本机执行授权或可重放的活跃任务权威。失败仅清理自己创建的临时文件，不覆盖现有文件或清理用户目录。

### 8.3 资源与结果

- 资源库优先开放检索、详情、版本、采集/发布、分类/集合管理、引用与导出；归档/删除采用显式范围和引用检查。
- 媒体登记校验允许根目录、类型、体积与实际文件；返回项目受控 mediaId，不能将任意绝对路径注入节点。
- 结果接口默认返回摘要、端口、Schema、固定资产/媒体引用及分页信息。正文是显式读取的数据，不能进入日志；大媒体按文件引用或受控读取输出，避免 base64 撑满 Agent 上下文。
- 不开放密钥读取、任意模型配置写入或任意文件系统浏览。登记的 provider/model 专用写操作只收指定字段，凭据迁移须经受控包与适用确认；查询只返回去敏摘要，不把明文写入命令示例、日志或项目包。

### 8.4 项目与资源包传输

`project.import`、`project.importStructure`、`library.import`、`library.export` 已实现，复用 GUI 同一导入/导出服务，并在外部边界增加受控目录、包校验、引用重映射、凭据剥离、提交后核对与失败清理。具体路径限制、幂等、错误码和未覆盖边界见[包传输台账](docs/local-agent-access/24-transfer-delivery.md)；不得把“已登记”推导为任意路径或任意包都可导入。

## 9. 日志、故障与本地入口保护

遵循 [LOGGING_SPEC.md](LOGGING_SPEC.md)，每个新增操作做 [日志检查](docs/templates/LOGGING_CHANGE_TEMPLATE.md)，并更新 [覆盖清单](docs/LOGGING_COVERAGE.md)。

- 外部入口记录安全的受理/拒绝和关联，业务层负责唯一业务终态；不能让 MCP、CLI、IPC、executor 各写一遍同一终态。
- 关联 `source/clientId/requestId/operationId/idempotencyReference/traceId` 与已有 project/run/nodeExecution/command/task ID；新增字段先登记允许列表。幂等原文和调用正文不写日志。
- 失败能定位连接、校验、准入、执行、供应商、下载、媒体落盘、输出、保存、导出阶段；依赖已有阶段的明确引用，不制造不存在的 SDK。
- 不记录 API key、连接凭据、提示词、回复、代码正文、原始 stdout/stderr、签名 URL 或私有绝对路径。CLI/MCP 协议响应含用户主动读取的业务数据，不等同诊断日志；诊断路径仍严格脱敏。
- 日志写入失败不改变业务结果；幂等/命令账本写入失败则不得开始有副作用的操作，两者不能混淆。
- 入口只允许本机连接；凭据自动生成、受本机账户保护、可撤销，不放在命令行参数、项目包或日志中。本地 HTTP 若启用需校验凭据、Origin/Host、Content-Type、请求体和并发上限，禁止通配 CORS。
- 对 schema、路径、operation、节点字段和返回体设上限；工作内容及错误文本均视为数据，不可被客户端解释为新的系统指令。

## 10. 同步维护与发布门禁

每次功能新增、修改、删除或故障修复，都必须判断 Agent 接入影响；受影响功能在同一次变更中同步更新公共契约、暴露面、兼容策略、测试、覆盖状态与文档。仅改 UI 外观且不改变业务的，可注明“不涉及”，但不能省略影响判断。

新增节点缺失 NodeAccessSpec、既有操作修改未更新声明、破坏兼容但未升版本、声明支持而无适配/证据、生成产物过期，均属于阻断项。文档勾选不代替自动门禁；静态检查也不代替运行验收。

提交前以[一致性铁律](docs/local-agent-access/65-AGENT-PARITY-IRON-RULE.md)的 `npm run guard:agent-parity` 为统一入口；受影响操作另跑真实可达、前置拒绝、结果/重开、断线/重试等专项。受保护源码或 Schema 变化按[接入检查模板](docs/templates/AGENT_ACCESS_CHANGE_TEMPLATE.md)说明用户影响、重新生成契约与影响声明；不以静态通过替代真实测试。早期门禁设计见[历史档案](docs/local-agent-access/03-change-enforcement.md)。

## 11. 外部协议资料与核验范围

[MCP 官方规范入口](https://modelcontextprotocol.io/specification)与[版本说明](https://modelcontextprotocol.io/specification/versioning)用于理解传输与协商，不用任何网页版本号推断本应用已通过该协议、客户端或安装包验收。当前锁文件、初始化协商结果及对应测试是兼容性证据；传输只定义消息协议，不承诺应用业务“恰好一次”。断线后的业务事实由持久账本和原任务读取核对。

本次文档修订不改日志/协议实现。实际日志审查口径见[覆盖清单](docs/LOGGING_COVERAGE.md)，节点流开发阶段的业务与环境范围见[可靠性台账](docs/local-agent-access/76-node-flow-reliability-2026-12-14.md)。

### 时间线：预览后按标记排布或精确替换

先打开画布，从 `graph.get` / `node.get` 取得当前 `graphVersion`、持久化的时间线节点、轨道/片段 ID。不要用画布坐标或事件名称代替毫秒。用现有 `graph.patch.propose` 的 `expectedGraphVersion` 和以下 `ops` 提案，人工确认后走 `graph.patch.confirm`；预览不写入画布。

```json
[{"action":"node.update","nodeId":"shape:timeline","timelineEditPlan":{"version":1,"markers":[
  {"markerId":"cut01","action":"replace","trackId":"track-id","clipId":"shot-id","startMs":3000,"endMs":5000,"mediaId":"replacement-id","sourceInMs":1000,"audio":"mute"}
]}}]
```

- 这是时间线坐标 [3000,5000)，不是源时间；源入点 1000ms。替换不得改变旁轨、片段之外的画面、或挤动后续镜头。使用 `audio:"replacement"` 取替换素材自身音轨（继承片段音量）；原背景音乐应在独立轨道。不会凭空保留被切走的视频原声。
- 排版用 `{"action":"place","markerId":"p01","trackId":"...","clipId":"...","startMs":8000}`，可一批对调两个片段。锁轨、外项目素材、探测失败/过短的音视频、冲突和小于 100ms 的残片拒绝整批；每批最多 32 条。版本冲突后重新读取并提案。对新导入音视频仅按需用本地 FFprobe 核对时长并缓存；不涉及大模型生成。
- 截取节点 `video-clip` v6：视频或独立音频二选一。单区间保留既有输出；按给定顺序输出多个区间用 `{ "version":3,"ranges":[{"startMs":2000,"endMs":3000},{"startMs":0,"endMs":500}],"keepVideo":true,"keepAudio":false,"quality":"balanced"}`。多段每段一种媒体、最多 12 段，既不自动拼接也不排序。纯音频输入自动只产音频。用 `out-items:list.items@1` 接循环的列表端口；精确区间不用快速关键帧复制。音视频离散采样，视频精度由源/输出帧率决定。
