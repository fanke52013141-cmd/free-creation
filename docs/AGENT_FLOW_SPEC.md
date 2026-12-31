---
title: Agent Flow 规范
status: active
version: 0.6
last-verified: 2026-12-29
baseline-commit: 7bd85f6fcac3c97f111c35601c3564f141177ee8
verification-evidence: [当前候选具名断言及缺口索引](spec-inventory.json)（旧凭据见索引 legacy）
verification-scope: 既有专职任务、运行状态、交付、版本和路由回归（含新根任务归属）；仅当前候选具名单元/同进程回归，其余范围开放（见证据索引 gaps）。
owner: Canvas Studio 规范组
supersedes: |
  本文收敛以下文档的「现行条款」，原文只用于追溯（见 §20）：
  docs/canvas-agent-flow/archive/00-approved-plan.md · 01-product.md · 02-architecture.md ·
  05-node-coordination-standard.md · 07-ai-review-node.md · 10-c1-control-declarations.md ·
  仓外 agent-flow-interpreter-plan-20261114.md · agent-flow-three-form-plan-20261114.md
machine-truth: src/shared/agent-flow/*.ts · src/main/agent-flow/coordinator-host.ts · docs/local-agent-access/generated/contracts.json
---

# Agent Flow 规范 v0.6

> v0.6（2026-12-16）：补齐按接收者授权的输入、人工决定与改稿、受控人工待办、执行计时、专业方法和交付验收。页头为轨道线合并基线，新增语义对应本版变更，不能套用到旧构建。可复用示例见[创作卡交接与字幕导出](canvas-agent-flow/README.md)。

> v0.5（2026-12-14）：按代码基线校准模式、端口、并发、等待、命令台账与人工确认；明确角色兼容与独立节点流的边界。v0.4（2026-11-26，基线 `57a7e60d`）曾收敛角色归属和实时人工确认；历史验收仍按各自基线解释。

**已分派专业 Agent 的路由发布。** 图模式分派时，主进程按接收节点保存已准入的画布连线（连线 ID、源节点/端口、目标节点/端口和接入顺序）。发布与重启恢复沿用同一份记录；它不扩大到未选分支或工具接收端。重放时任一已选连线不再匹配即拒绝，已选上游缺少输出同样拒绝。无此记录的历史任务保持原校验，不从缺失值推断分支。运行成功仍需原任务回执、输出版本核验和磁盘上的画布投影；发布不代表替人批准。

## 阅读约定

与 `NODE_FLOW_SPEC.md` 相同：**【现行】** 表示已实现并强制执行；**【目标】** 表示规范要求但尚未实现，附差距编号（见 `规范体系深度审查报告-20261122.md`）；条款编号 `AF-x.y` 是稳定引用 ID；本文不写计数。当前可调用操作与节点集合以 [`generated/contracts.json`](local-agent-access/generated/contracts.json) 和运行时 `capability.list` 为准，Markdown 不维护第二份能力清单。

---

## 1. 目标与铁律

**目标**：上帝 Agent 构建任务流程；人和 AI 在流程中的每个节点上协作推进。每个节点可以由人独立完成、由 AI 独立完成，或者由人和 AI 协作完成。每个节点拿到**最小且必要的输入**，产出**不可变的交付**；节点之间按声明式规则逐个推进，直到任务完成。

**铁律（优先级高于本文其他条款）**

**AF-1.1【现行】画布是唯一可编辑的流程定义。** FlowGraph 是编译输入（IR）和版本快照，不是第二份运行拓扑；数据库、checkpoint 和日志都不是用户可编辑的流程。

**AF-1.2【现行】模型文字不能赋予成功，也不能改变已声明的路由。** `graph` / `fixed-order` 只认受控交付事实（不可变资产、交付记录、适用的命令回执）和声明式条件。探索模式可以提议调度动作，但宿主仍验范围、依赖、输入和回执；一段模型回复不是事实，不能改图、放行审核、伪造完成或替人确认。

**AF-1.3【现行】受控业务副作用以命令台账为准。** 通过命令执行的调用有 `commandId`；台账状态及其结算见 §14。结果不明必须核对原调用，不能按失败自动重发。运行 checkpoint、日志、画布预览和模型文字不能代替命令回执。

**AF-1.4【现行】专业节点不读全图。** 新模板优先用 `inputProtocol: "scoped-v2"`，明确谁能读哪个来源端口的哪个字段；连线不等于整份内容授权。未选用时保留旧 `inputs` / ContextManifest 或路由后的固定输入，旧清单不提供逐接收者隔离保证。节点正文和文件里的指令都视为数据，不会改变权限。

**AF-1.5【现行 · BL-01】人工决定只能由人做出。** 外部 Agent（CLI/MCP）不得代替人完成「人工决定类」动作，包括：确认建图落画布、提交 human-task 结果、协作节点的采用/拒绝、审核人工复审。外部调用只能请求桌面人工确认，人允许后才执行原动作（见 §17）。

---

## 2. 分层与执行模式

### 2.1 分层（与 NODE_FLOW_SPEC §1 一致）

| 用户入口 / 层 | 定义与流转 | 不是 |
|---|---|---|
| 单节点与普通画布运行（整图 / 选区 / 单点） | 当前画布的节点和实际数据连线；公共执行器按选定依赖执行，可用显式迭代节点。独立手动任务由资源队列放行 | 不自动成为主 Agent，也不把整图、选区都承诺为并行 |
| 节点流 `composite` | 已发布固定版本的数据子图，隔离运行，按依赖与本流并发策略推进，可作为 Agent Flow 一个能力节点 | 不是主控、模型路由或角色工作台；结果若调用模型不保证字节确定性 |
| **Agent Flow** | 当前画布承载流程，以主 Agent 协调、交付/命令台账和可信状态机处理条件、汇合、有界循环、审核与人工作业 | 不建立第二份可编辑流程，也不继承节点流的 `maxConcurrency` 作为主控并发 |

节点流的公开端口、嵌套、并行叶子、人工等待及旧版执行由 [节点流规范](NODE_FLOW_SPEC.md) 定义。普通节点的端口与投影由 [节点契约](../NODE_CONTRACT_SPEC.md) 定义。

### 2.2 执行模式

主 Agent 节点的 `executionMode` 有三种取值（`AgentNodeConfigSchema`），规范定位如下：

| 模式 | 现状 | 规范定位 |
|---|---|---|
| `graph` | 【现行】FlowGraph + 声明式路由，不调用主控模型 | 有分支、汇合或显式循环的标准模式；可复现的是调度规则，不是供应商生成结果 |
| `fixed-order` | 【现行 · BL-35】声明阶段编译为线性路由图，不调用主控模型 | 与 `graph` 共用就绪、完成和分派逻辑，但阶段按顺序运行，`maxParallelTasks` 必为 1。可声明进入条件、人工采用、输入编制和固定方法 |
| `model`（缺省，旧语义） | 【现行】主控模型每轮输出 dispatch/finish/wait | **探索模式**：只用于草案和原型；不能作为可复现交付模板。设置中已有「模型协调（自主分派）」模式名称；统一的不可复现提示与全路径 UI 验收仍是要求 |

**AF-2.1【现行】** 「主 Agent」在全局只有一个含义：**流程的控制宿主**（持有控制范围、预算、状态和运行总览）。在 `graph` 模式下，主 Agent 不调用模型；在 `model` 模式下，主 Agent 的模型决策同样只能提出受约束的控制命令（`CoordinationDecision`），不能执行业务能力。图模式随声明式图编译载入，不等于在手动协调器的模式选择中切换到固定顺序。

---

## 3. 角色

| 角色 | 承载方式 | 职责 | 边界 |
|---|---|---|---|
| **外部构建者**（产品曾称「上帝 Agent」） | 一般建图与改图走 `graph.patch.propose / confirm`；声明式 FlowGraph 用 `flowGraph.propose / confirm` | 理解目标、准备图与可审阅预览 | 只能提案；落画布须在桌面人工确认。旧 `role: builder` / `flowAgent.build.*` 只保留历史兼容，不作为新建入口 |
| **主 Agent**（协调者） | `role: coordinator` 的 Agent 节点，每个控制范围一个 | 持有控制范围（`allowedNodeIds`）、预算、状态机绑定；按路由推进；汇总交付 | 不改拓扑；发现能力不足时只能提出可见的图变更建议 |
| **专业 Agent**（执行者） | `role: specialist` 的 Agent 节点 | 完成本节点的复杂任务：在有限步内规划、调用工具、自检 | 自身的任务范围、预算和工具白名单；返回交付或明确的 blocked/failed；主动补充请求尚未支持（AF-10.3） |
| **能力节点** | 基础节点，或已发布的节点流（BL-10） | 一次确定性转换 | 不感知流程 |
| **人** | human-task 节点，或 collaborative 节点里的决策者 | 提交、采用、拒绝、讨论 | 见 §9、§16 |

**AF-3.1【现行】** 同一项目内的重叠控制范围不可被多个协调器同时占用；预检与持久化占用都拒绝冲突（`FLOW_CONTROL_OCCUPIED`）。独立范围的专业 Agent 可以并发。能力节点已有同项目目标的 `pending` / `unknown` 命令时返回 `FLOW_NODE_OCCUPIED`；未通过的适用审核门单独返回 `FLOW_REVIEW_NOT_READY`，不能靠直接运行按钮绕过。

**AF-3.2【现行】** 角色权限由宿主校验，不靠提示词区分；专业 Agent 的工具只能是 `node.execute@1`，以及显式勾选的 `web.search@1`。
- **AF-3.2a【现行 · BL-02】** 运行时 task-bind 与桌面准入共用同一工具白名单：`node.execute@1` 为必选，`web.search@1` 为显式可选，其余工具拒绝。回归测试覆盖勾选联网专家可绑定、白名单之外工具仍被拒绝。

---

## 4. 流程定义：FlowGraph IR

### 4.1 顶层【现行】

| 字段 | 约束 | 说明 |
|---|---|---|
| `schemaVersion` | 1 | 本章「FlowGraph v2」是支持能力的演进称呼，不是 JSON 版本值，也与节点流的 `runtimeVersion` 无关 |
| `graphId / name` | | |
| `goal` | 1–32,768 个字符串长度单位 | 总目标；不得由主控模型改写已声明的阶段目标或完成条件 |
| `nodes[]` | 1–64 | 见 4.2 |
| `edges[]` | ≤256 | 见 4.3 |
| `entry` | 唯一 | 不能同时是出口 |
| `exits[]` | 1–16 | 见 §8.5 的完成判定 |
| `inputProtocol` | 可选 `scoped-v2` | 按模型、工具、人工分别授权（§10）；不改 `schemaVersion`，也不自动升级旧图 |
| `budgets` | `maxSteps`、`maxActiveMs`、`maxLoopIterations`；可选 `timePolicy`、`maxWallMs`、`maxParallelTasks` | 全局上限与计时口径（§15） |

### 4.2 节点【现行】

| 字段 | 说明 |
|---|---|
| `nodeId / title` | 稳定身份；编译时映射为画布 shape id（`shape:` 前缀） |
| `kind` | 可分派 `agent \| human-task \| capability \| review`；历史 schema 可解析 `state-machine`，运行准入以 `NODE_KIND_UNSUPPORTED` 拒绝直接分派，阶段状态机由编译派生 |
| `participation` | `autonomous \| collaborative \| human` |
| `goal / completion` | 固定目标和完成条件说明；分派时逐字使用，不由模型补写 |
| `inputs` | 旧版 `StageInputs`，只用于未启用 `scoped-v2` 的图 |
| `scopedInputs` | 逐接收者选择器和预算；启用 `scoped-v2` 的每个业务阶段都要声明，无输入也显式写空数组（§10） |
| `toolOf` | 指向唯一拥有该私有能力的专业 Agent；不作为独立业务步骤（§10） |
| `professional` | 业务阶段可选的 `professional-v1` 方法、交付合同与决定证据（§11、§13） |
| `decisions` | 人机协作的决策集合（`approve / edit / reject / respond`，可带条件） |
| `capabilityRef` | capability 节点的定版引用；旧 `capability: id@version` 只作兼容，两者不可并填 |
| `review` | `criteria`、`rejectPolicy: rework \| stop`、`maxReworks` |
| `loop` | `maxIterations`、`exitCondition[]`（见 §8.4） |
| `joinPolicy` | `all \| any`（见 §8.3） |

**participation 与 kind 的约束【现行】**：`human` 只用于 `human-task`，后者必须用该值；`collaborative` 的 `agent` 必须声明 `decisions`；`autonomous` 不得声明 `decisions`。capability 的参与形态不得低于目录要求，运行时的执行者/决策者组合另见 §9.3。

### 4.3 边【现行】

`{ from: {nodeId, portId}, to: {nodeId, portId}, condition?: StageCondition[], otherwise?: true }`

**AF-4.3b【现行 · BL-04】** `otherwise: true` 是否则分支：同源所有条件出边都已可判定且均不成立时流转，任一成立时不流转（并沿数据边跳过下游）。互斥判定按单值交付；多值交付同时命中多个分支时，路由器报 `ambiguous`，宿主以 `FLOW_BRANCH_AMBIGUOUS` 拒绝推进，不猜走哪条。**FlowGraph 只有数据边。**

**AF-4.3a【现行 · BL-05，2026-11-22】删除 `control` 边。** 此前 schema 接受 `kind: 'control'`：校验时把它计入可达性，路由和编译时却把它丢掉。现规定：
- `kind` 字段只允许 `'data'`（可选，缺省 `'data'`，兼容旧 JSON）；
- 收到 `'control'` 时报 `FLOW_EDGE_KIND_REMOVED`；读取已发布的定义时同样拒绝，并提示重新发布，**不静默丢弃**；
- 「仅表示先后、不传数据」的依赖，必须用一条真实的数据边来表达（例如把上游的交付作为下游的可选输入）。

流程中的**控制关系**（`controls / observes / review-gate / rework`）不是 FlowGraph 边。它们由编译器生成，保存在节点 config 的 `relations` 中（§6），不受本条影响。

### 4.4 FlowGraph v2【现行】

> BL-05/BL-10/BL-11/BL-15/BL-21 已落地：`capabilityRef` 与能力目录、`params`、真实端口、子图循环、`executor × decider`、`roles[] / humanRole` 均进入 schema、校验、编译或运行记录。旧 v1 图按兼容规则读取，不静默升级。

| 变化 | 当前实现 | 边界 |
|---|---|---|
| `capability` 改为 `capabilityRef`；能力目录生成 | ✅ BL-10：节点注册表与已发布节点流生成唯一目录，validate/compile/catalog 同源 | 目录包含不可调度项及原因；不等于所有 Active 节点都可自动执行 |
| 新增 `params`，按目标节点 config 校验 | ✅ BL-11：编译前校验并合并公开配置子集 | 当前只覆盖已登记的 image-gen/video/image-edit/speech/tts/processor 等子集；未登记类型明确拒绝，复合能力用公开输入 |
| 数据边端口必须是真实端口；禁止编译器重映射 | ✅ BL-11：`portPairCompatible` 校验存在性与类型，协调器按 `edge.to.portId` 接线 | 类型兼容不证明供应商支持该参数组合 |
| 删除 `control` 边 | ✅ BL-05：只允许数据边，旧 `control` 明确报错 | 控制关系仍由编译器写入节点 config 的 `relations` |
| `loop` 改为子图载体 `loop: { body: nodeId[], maxIterations, exitCondition }` | ✅ BL-11：轮次作用域、每轮独立 taskId；v1 多节点环仍拒绝 | 循环体不得嵌套，必须有出口，受全局预算约束 |
| 决策维度：`executor: human \| ai \| mixed` × `decider: none \| human \| ai-review` | ✅ BL-21：旧 participation 自动映射，capability 可显式 `decider: human` | 角色归属按节点 `humanRole`（未声明 `roles` 时回退 `owner`）归档，不引入多身份 |
| 顶层新增 `roles[]`，节点可声明 `humanRole` | ✅ BL-15 / BL-21：schema、V13–V15、编译、actor 记录、收件箱与角色视图 | V13–V15 按 `resolveFlowNodeDimensions` 校验凡含人工执行或人工采用（`executor=human` 或 `decider=human`）的节点角色归属 |

私有载体、固定内容和外部工具在声明、预览、发布、运行四阶段的不同准入条件见 §6「私有能力阶段表」。

---

## 5. 构建流程（外部构建者 → 画布）

```
外部构建者                       宿主                              人（GUI）
  capability 目录 ◀── 读取 ──── flowAgent.catalog / capability.list
  生成 FlowGraph ── propose ──▶ 校验(§7) → 编译 → 持久化预览（不写画布）
                  ◀── errors ── 校验失败：结构化错误，可迭代修正
                                  预览：节点/边/状态机/预算/成本 ───────▶ 审阅
                                                                       确认 ─┐
                                 编译产物落画布 ◀─────────────────────────────┘
                                 （授权 / CAS / 单个撤销步 / 保存屏障）
                                 FlowGraph 版本化保存（contentHash）
```

**AF-5.1【现行】** 此图示仅描述 `flowGraph.propose`：外部已生成 FlowGraph，宿主只校验、编译、持久化预览，不调模型、不写画布；同一张图、同一 `requestId` 幂等返回同一 `buildId`。一般画布改动用 `graph.patch.propose`，不需要先造一份 FlowGraph IR。旧 `flowAgent.build.propose` 若由历史 builder 触发，可能调用绑定模型，不适用前述「不调模型」。

**AF-5.2【现行】** 落画布经过渲染器的权威动作 `commitFlowGraph`：授权 → semanticRevision CAS → 单个撤销步 → 保存屏障 → 回执核对。

**AF-5.3【现行 · BL-01】确认只能由人在 GUI 授权生效。** `flowGraph.confirm`、一般建图的 `graph.patch.confirm` 和旧 `flowAgent.build.commit` 均受人工确认；批准只授权对应预览和目标，仍须校验当前图修订。FlowGraph/旧构建者的实时敏感操作确认经 `desktop.ask`；拒绝、超时或无桌面不会落画布，错误码和确认时限见 [外部接入规范](../AGENT_ACCESS_SPEC.md)。已保存的预览不是已准入操作，不存在离线自动采用。

**AF-5.4【现行 · BL-17】FlowGraph 与画布的往返规则**：
- 落画布后，画布成为真值；FlowGraph 版本记录为 `sourceGraph = {definitionId, version, contentHash}`；
- 用户在画布上修改被控范围内的节点、边或配置后，运行总览把这次运行标记为 `diverged`，启动以 `FLOW_CANVAS_DIVERGED` 拒绝；
- 下一次运行前要求二选一：**从画布反向导出**新的 FlowGraph 版本，或者**放弃画布修改**。反向导出只接受重新编译后可复现的改动，不允许按旧 IR 静默路由。

**AF-5.5【现行】** FlowGraph 定义可以独立发布为不可变版本（`flowGraphDefinition.*`），并支持 diff；从定义创建运行时仍走 propose → 确认管线，不修改模板。

---

## 6. 编译【现行 + 目标】

**AF-6.1【现行】** 编译产物（`compileFlowGraph`）包括：每个 FlowNode 对应的画布节点；一个 coordinator 主控节点（`executionMode: graph`，`allowedNodeIds` 为全部子节点，携带 `graph`）；一个派生状态机；数据边；`controls / observes` 控制关系；以及布局坐标（与 GUI 智能整理使用同一算法）。

**AF-6.3【现行 · BL-03 修复】编译重映射**：编译器把边条件、`decisions.when`、`inputs.selectors.sourceStageKey` 中的节点引用，与 `loop.exitCondition` 一起映射为画布 id。`scoped-v2` 同步映射选择器来源、接收节点、`allowedNodeIds`、`toolOf` 与 `observations[].toolNodeId`；端口、字段路径和业务内容不按节点 ID 做文本替换。修复前，带条件分支或最小输入声明的外部图一进契约校验就失败，根本无法编译落画布。

**AF-6.2【现行 · BL-05/BL-11/2026-11-26 审查修复】校验即准入（静态与运行必需绑定）**：种类白名单 `FLOW_GRAPH_DISPATCHABLE_KINDS`、能力目录、真实端口/类型、`params` 与运行必需绑定均由 validate、compile、建图准入共用。Agent 必须声明 `modelDefinitionId`，工具默认包含 `node.execute@1`；旧图缺省范围只从直接 capability/human-task 载体推导，`scoped-v2` 必须显式授权私有工具；Review 必须声明模型并能无歧义推导负责 Agent、审核来源与门禁节点。`compileFlowGraph` 返回 `runnable/runtimeErrors`，builder 在 propose 与 commit 两侧拒绝不可运行图，不再把缺失绑定留到首次运行。

**私有能力阶段表（AF-4、AF-6、AF-10 共用）**。此处的“预览”指静态编译，“发布”指写入独立的不可变图版本，两者都不是运行回执。

| 声明对象 | 可声明 / 静态预览 | 可发布 | 可运行 | 本机批准 |
|---|---|---|---|---|
| 普通私有能力 `toolOf` | 是；归属与拥有者白名单必须相互匹配 | 合法图和可调度能力可发布 | 只在拥有者任务内，按冻结的输入和目标调度 | 归属不是批准；保留具体能力原有的确认要求 |
| 固定 Pi 文本 `piSkillMethod` | 是；仅限受控专业阶段，固定内容及资源选项 | 可发布声明；版本不携带本机授权或资源正文 | 只允许已安装、启用、固定且获得该阶段及模型接收方授权的文本；不是授权工具执行 | 本机 GUI 单独批准；撤销或接收方、内容范围变化后旧批准失效 |
| 私有 MCP `flowMcpTool` | 是；静态编译可显示载体，即使 `runnable=false` | 默认产品宿主没有审查通过的适配器，运行校验拒绝发布 | 默认不可运行。隔离测试可注入专用适配器并验证一次执行；不能据此宣称产品可执行任意 MCP | 接收方与参数须固定，每个具体外部动作在本机确认；拒绝时不发送，授权变化须在实际发送前重验 |

测试替身的按钮响应不等于真人批准；外部 CLI/MCP 不能把建图声明、预览、已安装、模型回复或成功测试当作本机授权。

**边界**：校验通过只证明图结构与运行准入一致，不证明真实模型可用、供应商请求成功、GUI 鼠标路径或安装包行为；这些仍按 §19 的证据等级单独验收。

---

## 7. 静态校验

| # | 规则 | 状态 |
|---|---|---|
| V1 | 引用合法：edge、condition、selector 引用的 nodeId 都存在 | 【现行】 |
| V2 | participation 与 kind 的约束（§4.2 表） | 【现行】 |
| V3 | 不含 loop 载体的环 → `CYCLE_WITHOUT_LOOP`；v2 含 `loop.body[]` 的多节点环按轮次校验，v1 含载体的多节点环或自回边 → `LOOP_BODY_UNSUPPORTED` | 【现行 · BL-07/BL-11】 |
| V4 | 从入口可达全部业务节点；出口可达；入口不是出口。`scoped-v2` 私有载体另验归属和授权，不作为独立业务节点 | 【现行】 |
| V5 | `loop.maxIterations ≤ budgets.maxLoopIterations` | 【现行】 |
| V6 | **同一源节点的多条条件出边必须两两互斥**（`CONDITION_NOT_EXCLUSIVE`，见 `conditionsExclusive`：exists/equals/type 与 missing、equals 不同值、type 不同类型、count 区间不相交），或者改用 `otherwise` 边（每源至多一条、须有条件兄弟边、不能带条件：`OTHERWISE_INVALID`）。human-decision / review-passed 没有否定形式，二选一只能用 otherwise | 【现行 · BL-04】 |
| V7 | ~~汇合推断~~：已由 AF-8.3b 的新 `all` 语义取代——XOR 汇合用缺省 `all` 即可，无需报错 | 【现行 · BL-03，作废原条款】 |
| V8 | 数据边端口必须存在（`PORT_NOT_FOUND`）；不能为单值输入接多条入边（`PORT_CARDINALITY`）；类型、Schema 不兼容（`PORT_TYPE_MISMATCH`）。目标是声明的 `to.portId`，不回退首个兼容口 | 【现行 · BL-11】 |
| V9 | 节点种类不可分派 `NODE_KIND_UNSUPPORTED`；缺定版能力 `CAPABILITY_UNKNOWN`；已知能力不可分派或与载体契约不匹配 `CAPABILITY_NOT_SCHEDULABLE`；参与形态低于目录要求 `CAPABILITY_PARTICIPATION_BELOW_FLOOR` | 【现行 · BL-05/BL-10】 |
| V10 | 预算交叉检查：`maxSteps ≥ 可执行节点数 + Σ((loop.maxIterations - 1) × body 大小)`。基础节点数已包含每轮第一次执行，因此只额外预留后续轮次；单节点循环按大小 1 计算。预算不足时返回 `STEP_BUDGET_INSUFFICIENT` 及所需步数。 | 【现行 · BL-35】 |
| V11 | `required` 选择器来源原则上须先于接收者出现在所有到达路径上；另有 §8.3c 的可证明汇合。引用自身、可绕过且无法证明必达时返回 `REQUIRED_SELECTOR_UNREACHABLE`。 | 【现行 · BL-35】 |
| V12 | 错误码语义准确：未知能力用 `CAPABILITY_UNKNOWN`，不复用 `UNREACHABLE_NODE` | 【现行 · BL-05】 |
| V13–V15 | 角色声明与归属规则（见 §16.1）：凡涉及人工执行或人工采用（`executor=human` 或 `decider=human`）的节点在显式 `roles[]` 图中必须声明 `humanRole` | 【现行 · BL-15/BL-21】；角色仅为单用户分工标签，不扩展为多身份权限 |

---

## 8. 路由与流转语义

### 8.1 基本概念【现行】

- **交付（delivered）**：节点完成，并有正式交付。
- **落定（settled）**：非循环节点交付即落定；循环节点交付后，满足 `exitCondition` 或达到 `maxIterations` 才落定。
- **就绪（ready）**：入口节点在未交付时就绪；其他节点按 `joinPolicy` 检查数据入边，入边源节点已落定且边条件满足即就绪。
- 路由器是纯函数（`flow-graph-router.ts`），输入只有交付事实和声明式条件。

**AF-8.1a【现行 · BL-06】** 交付判定不再要求 `outputs.length > 0`（`deliveredGraphNodes`）。节点契约允许可选输出本次不产出；「完成且有交付记录」才可能算交付。若有 `professional`，先通过本阶段明确的产物和决定校验，不得用空回执替代；下游仍独立检查必需输入。

### 8.2 条件【现行】

条件是有限的声明式谓词（`StageCondition`），不执行脚本：
- `output-field`：某节点交付值的某个点路径 `exists / missing / equals / type`；
- `output-count`：交付数量 `gte / lte`；
- `human-decision`：该节点存在显式的人工采用；
- `review-passed`：指定审核节点通过。

### 8.3 分支、跳过与汇合

**AF-8.3a【现行 · V2.0】死路径与执行缺席分离。** 条件边为假只判该边为 dead，不直接判目标跳过。默认 all 需所有相关入边落定且至少一条 satisfied 或合法 absent；any 可先进入候选，但不能绕过输入授权、必填、预算、写域与租约。条件引用未落定则 pending；同一必填口的候选尚待定，不提前跳过。必填无可用替代传播 skipped；其他端口有值不抵消本端口缺口。全部相关入边 dead 时目标跳过，不能把这条未执行死路传播成可选输入缺席。

**AF-8.3b【现行 · V2.0】** 边状态 pending/dead/absent/satisfied，其中只有本轮命令账本中项目、父任务、子任务、节点、实际已准入命令、执行回执均匹配、FLOW_EXECUTION_SKIPPED 且没有产物的执行跳过，才允许通过无条件且非 otherwise 的可选口表现为 absent；不伪造输出。普通已完成子任务可合法不产可选值。严格正式阶段资产记录仍不接受空引用。条件未选或因必填源丢失而传播的跳过只能 dead。多值同时命中互斥条件必须阻断 FLOW_BRANCH_AMBIGUOUS，不可猜选。

**AF-8.3c【现行】显式必达汇合（V11）。** 仅对 `scoped-v2` 的**显式** `joinPolicy: "all"`，若从入口可证明所有依赖都经无条件、无环且不可跳过的业务边到达，允许使用不在每条路径上、但在此汇合前一定交付的必需来源。比如「原片 → 时间线」和「原片 → 识别 → 时间线」两路都要到齐，时间线可要求原片和识别字幕。缺省汇合的运行语义仍是 `all`，但不能借缺省值取得这条静态例外。`any` 多路汇合、条件或 `otherwise` 分支、循环，以及没有选用该协议的旧图均不能靠这条规则放宽；运行时还要核对实际回执。

### 8.4 有界循环

**AF-8.4a【现行】** 循环必须有界：`loop.maxIterations` 加上全局 `maxLoopIterations`；轮次进入独立、稳定的 taskId 派生，旧轮交付不作为本轮输入。达到上限时落定，不允许无限循环。任务 ID 对调用方不透明，不依赖字符串后缀解析轮次。

**AF-8.4b【现行 · BL-11】子图循环**：循环体是一组节点（`loop.body[]`）。路由器以「轮次作用域」计算 body 内的就绪和落定状态——同体内边按**本轮交付**就绪（循环载体本身要满足退出条件才 settled）；一轮结束（body 内出口节点交付或已核对跳过）后评估 `exitCondition`，不满足且未达上限则开下一轮（`run.loopIterations[carrier]` 递增，子任务带 `round` 与独立 taskId）。v1 单节点循环语义不变；**v1 图**（无 body）的多节点环/自回边仍报 `LOOP_BODY_UNSUPPORTED`（只读兼容），v2 图用 body 显式声明后才允许环。当前 `review` 节点不允许出现在 `loop.body`，静态校验明确拒绝；换轮时同时重算有效交付、执行跳过、审核及边路由；旧轮审核只核对原固定版本，不放行新产物；图外仍有效的审核保留。循环体内审核仍不开放。

### 8.5 完成、停滞与失败

**AF-8.5a【现行 · BL-03 修订】** 全部 `exits` 落定（交付或跳过）且至少一个出口交付，才能进入最终结算。旧图仍取通过审核的出口审核节点的被审对象；否则取最后一个本轮已完成且未跳过的出口子节点的输出。历史单出口投影仍保留，不套用新聚合。旧循环轮次的真实固定资产不能冒充当前交付，重放恢复重新核对本轮终态。`scoped-v2` 还须通过以下聚合校验：

- **按定义交付，不按完成先后交付。** 依照冻结的 `graph.exits` 顺序和每个阶段的交付顺序，取本项目、本次运行、本轮已核验的固定资产版本。不使用最新画布值。正式 `skipped` 的出口、合法缺省的可选输出不占位置；私有工具不得当作出口。
- **审核交付的是被审产物。** 审核出口只返回当前审核通过的精确版本，不交审核文字。相同物理版本首次出现时保留一次；同一 `versionId` 对应不同引用则拒绝。缺交付、仍待采用、审核未过、已失效（`stale`）或重放时少项、错序都不能按成功结算。去重后必须是 1–128 份。普通合法空输出不占位，不允许用空输出抹去已有正式阶段记录或绕过人工/审核门。
- **三入口共用同一组引用。** 画布能无歧义映射到 `out-text` 和 `out-json` 时保留原投影；若同口多份或超过两份，`out-json` 返回有序 `flow.agent-output-set`（每项为 `ref` 与 `assetKind`），不把内容拼成一段文本。CLI / MCP 的 `flowAgent.run` 结果按同一顺序返回 `refs`。例如两个图片出口按「板一、板二」声明，即使板二先完成，返回顺序也不变。

**AF-8.5b【现行 · BL-03】停滞是独立阻塞态（`blocked` + `code: FLOW_STALLED`）**：当没有就绪节点、没有在途或等待中的子任务、没有人工待办且没有未通过的审核时，协调器判定流程停滞并发出 `agent.coordination.graph_stalled` 事件（附带被阻塞节点 ID 与原因）；全部出口都被跳过时同样判为停滞（`isFlowComplete` 要求至少一个出口交付）。**严禁**把停滞伪报为 `human.wait` 等待人工。

**AF-8.5c【现行】** 预算耗尽返回 `AGENT_BUDGET_EXHAUSTED`，属于失败，不是等待。

### 8.6 分派

**AF-8.6【现行】** 顺序模式每次分派一阶段。图模式先把循环体排除在并行候选外；其余可分派候选必须恰为 2–4 个就绪 Agent，且没有循环载体、没有能力/人工节点混入、没有 `overflow: 'ask-human'`，才会提请 `dispatch-many`；输入依赖和写冲突之后再分批（AF-8.6b）。不满足候选条件时按当前路由逐个推进。循环体按轮次串行，审核由单独的审核控制环驱动。探索模式的 `dispatch-many` 也是宿主验证的提案，不是对可用槽位的声明。

**AF-8.6a【现行 · 2026-12-13】** 模型协调器在调用实际资产绑定前，用未完成子任务的写入范围判断候选是否就绪。存在直接或经中间节点的上游写入时，不能预先冻结旧的输入版本；上游交付后才为本轮分派生成固定版本。仅共享写入目标、没有输入依赖的任务仍按写冲突串行化。返工轮次使用独立分派标识。已准入的分派在恢复时继续使用相同版本。

**AF-8.6b【现行】** `assignmentWaves` 按输入依赖、上游写入与相同目标写冲突分批；同批独立任务按 `maxParallelTasks` 限制在途，新到额度再派发。等人、已暂停、失败或已停止不会继续发出同批尚未开跑的任务；已启动的独立工作按经核对的事实结算。该上限是协调器子任务数，不是付费模型、媒体、GPU 或本地叶子额度。节点流另按其内部并发与公共资源队列限额执行（见节点流规范 NF-8.5 / NF-8.6）。

**AF-8.6c【现行】并发上限跟随模板。** 仅 `scoped-v2` 可以在 `budgets.maxParallelTasks` 中声明整数 1–4，缺省按 1；没有改动的旧定义不注入默认值。发布、编译、从可复现的画布更改反导和重新建图均需保留显式值。图与主控显式设置冲突时拒绝，不能静默改掉用户设置；固定顺序模式仍为 1。它是并发**上限**，不是让有依赖、目标相同或仍等人授权的任务抢跑的开关。

桌面与 CLI/MCP 共用 `waitReason` 投影：暂停优先显示 `paused`；上下文超预算有自己的错误码并等待人工补料；在途子任务对应 `active-child`，其余排队兄弟不能压住可行动的 `human` 待办；待模型审核与待人工复审不同（见 §12）。

---

## 9. 节点三形态（人 / AI / 人+AI）

| 形态 | 承载 | 现行流程 | 交付 |
|---|---|---|---|
| **AI 独立** `autonomous` | specialist Agent 或 capability | 自主执行，预算有界；缺少输入或无法交付时进入明确的 blocked/failed，不自动转为人工 | 不可变资产版本 |
| **人+AI** `collaborative` | collaborative Agent | 运行到需要人工时进入 `waiting(waitKind=human)`，在本节点讨论、修订、选择；人明确采用后继续 | 被采用的版本；交付记录 `humanDecided=true` |
| **人独立** `human` | human-task | 执行器停等，人提交结果，执行器校验 revision 并去重后交付 | 人提交的不可变版本 |

**AF-9.1【现行】** 讨论消息**不会**自动成为正式交付；人工修改会产生新版本，旧任务的输入保持不变。

**AF-9.2【现行 · BL-20】** human-task 的结果类型支持 `text | json | image | video`。图片与视频以项目媒体 ID 提交，执行器核对项目归属、MIME 与内容摘要后生成固定版本；音频结果类型仍未定义，不能假称已支持。
- **AF-9.2a【现行 · BL-20】** 人工媒体交付采用「human-task 直接引用项目媒体库资产」的方案，编译时按 `humanOutputType` 派生 `out-image` / `out-video` 公开端口；下游只消费固定资产引用。

**AF-9.3【现行·BL-21，2026-11-26 冻结：执行者 × 决策者两维】**（替代一维 participation；旧图缺省自动映射，行为不变）：

| 节点契约 | 支持的执行者 × 决策者 |
|---|---|
| 专业 Agent | 自主 `ai × none`；协作 `mixed × human` |
| 能力节点 | `ai × none`，或显式 `ai × human`（产出后人工采用） |
| 人工任务 | `human × none`。如需另一个角色复核，另建明确的流程步骤；不会变成多账号身份 |
| AI 审核 | `ai × ai-review` |

其他交叉组合不是任意可填的功能矩阵。例如不能让 `human-task` 自己声明 `decider: ai-review`，应连接独立的审核节点。

旧图映射（缺省）：`autonomous → ai × none`、`collaborative → mixed × human`、`human-task → human × none`、`review → ai × ai-review`；显式声明必须与该节点合法组合一致。**capability 节点缺省 `ai × none`，可显式声明 `decider: 'human'`（AI 产出、人采用）**：能力执行产出交付后先挂起为「待采用」，人工在流程总览点「继续」即采用并放行下游；未采用不会伪造完成，外部 Agent 不能代替该人工采用。可信采用会把 `humanDecided=true` 持久化在子任务中，重开后的图事实、`human-decision` 条件路由与 `StageDeliveryRecord` 均读取同一事实，不能只翻转一次内存状态。

**AF-9.4【现行】受控人工任务先开待办，再接交付。** 画布上预填的值最多成为草稿；不能提前替下一节点、下一轮或将来一次运行交付。主控首次派发固定输入，人工待办绑定 `runId / taskId / waitRevision / inputPlanHash`。正式提交需要当前 `expectedRevision`、对应待办及仍有效的父级归属。暂停、终止、被收回或替换的等待、修订不符或缺失可信绑定时均不得推进。单独的非托管人工卡保留原协议。

- 等待视图不从实时画布重读。旧图沿用首次固定引用；声明旧清单时按所选内容及补料显示。`scoped-v2` 只显示 `human` 授权的值。视图指纹仅用于发现损坏，服务端独立固定已展示的输入快照，在续跑时核验原始授权；前端指纹不是授权。合法空包表示“没有上游材料”，不等于无法核验；投影不可信时不得补回原文。
- 第一次打开人工任务计一个逻辑步骤；没有有效提交时的继续仍停等，不新增执行；拿到本轮有效提交后沿用原输入继续，不按提交次数重复收取步骤。
- **中断后不重复提交。** 若人工命令已经结算而主控还没保存，恢复时核对原命令、输入、修订、提交摘要与已落盘的待办或交付。证据不足时保留待核对状态，不凭节点显示“已完成”重发或放行。
- **三处不要混用**：`human-task` 要交结果；人机协作 Agent 的 HumanGate 要对具体候选作决定；`capability` 的 `HUMAN_ADOPTION_REQUIRED` 是 §9.3 的专属待采用状态。后者经人确认继续的语义不能挪到前两者。

---

## 10. 最小必要输入

### 10.1 兼容路径：未声明 `inputProtocol` 的图

以下 AF-10.1～10.4 描述旧清单与补料。沿用旧定义不自动获得逐接收者的字段隔离；迁移要发布新版本，不能把旧回执解释成新授权。

**AF-10.1【现行】** 节点可通过 `inputs.selectors[]` 声明它要读取的内容：`sourceStageKey`（已交付的节点）+ `path`（点路径，空表示整个值）+ `required` + `purpose`；同时声明 `budgetBytes`（缺省 128 KiB）。`inputs` 是可选的；未声明时沿用路由器裁剪后的固定输入，不生成 ContextManifest。

**AF-10.2【现行】** 节点声明 `inputs` 时，宿主据此编制 `ContextManifest`：
- 必需内容**不静默截断**：超出预算时标记 `exceeded`，宿主停止执行并显示原因；
- 可选内容超出预算时丢弃，记入 `dropped`；
- 缺失的内容记入 `missing`（`DELIVERY_MISSING / FIELD_MISSING`）；
- 存在必需缺失或预算超出时，节点不允许执行；
- 清单带 `manifestHash`，交付记录在存在清单时绑定这个 hash，事后可以追溯「它当时看到了什么」。

**AF-10.3【目标】专业 Agent 主动请求补充输入**：主控探索模式的 `CoordinationDecision` 只有 `dispatch / dispatch-many / finish / wait`；专业 Agent 也没有可扩张任务输入权限的 `request-more` 工具，不能自己读取全图。`overflow: 'ask-human'` 是宿主按声明策略触发的人工补料，不等同于 Agent 主动请求。

**AF-10.4【现行·BL-40，2026-11-26】** 溢出策略可声明：`overflow: 'fail' | 'ask-human' | 'summarize'`（缺省 `fail`，与现行行为一致）。`summarize` 只尝试 `summarySelector` 指向的、已经交付且符合预算的文本/Markdown/JSON；没有合格摘要则仍按超限处理，不在宿主里隐式调用模型。`ask-human` 在等待人工补料后继续：Agent 阶段把精简材料作为阶段上下文；能力节点把材料作为文本输入注入，命令以可选 `contextMaterial {targetPortId,text}` 承载，渲染层替代该端口的固定资产引用。目标只能从实际选择的边中确定：文本/Markdown 候选必须唯一；没有文本候选时，单值 `any` 候选也必须唯一，其他情况显式拒绝而不猜第一个端口。

补料后的 **effective input set** 必须由「保留边的真实固定版本贡献 + `human:context`」唯一确定；ContextManifest、预算、命令输入、渲染注入和提交指纹都使用这同一集合。先对完整候选去重，再按真实预算装配；可选贡献重新判定，不得把原先的 dropped 当成永久缺失。保留贡献与材料仍超限、贡献归属歧义或目标不可承载时，在执行前明确失败，不得静默保留已声明被替换的输入。CLI/MCP 的 `flowAgent.run(continue)` 与 GUI 使用同一内部材料字段和宿主校验，外部提交须经桌面材料预览与人工确认，不能伪造 `humanConfirmed` 或运行来源。

### 10.2 按接收者授权：`scoped-v2`

**AF-10.5【现行】先画业务边，再选择消费的内容。** 在图顶层选择 `inputProtocol: "scoped-v2"`。每个业务阶段声明 `scopedInputs`，不能再混填 `inputs`。无输入可写 `{"selectors":[],"budgetBytes":0}`；Agent 和审核节点还必须给出正数 `requestBudgetBytes`。

| 接收者 | 允许范围 |
| --- | --- |
| `{"kind":"model"}` | 当前专业 Agent 或审核模型。只取明确授予它的字段，不继承工具输入。 |
| `{"kind":"tool","nodeId":"pass","targetPortId":"in-value"}` | 业务能力自身的指定输入口，或当前 Agent 私有能力的指定输入口。 |
| `{"kind":"human","nodeId":"handoff","targetPortId":"in-text"}` | 当前人工任务自己的输入口。不等于把业务数据公开给其他会话。 |

每项 `selectors[]` 指定 `sourceStageKey / sourcePortId / path / consumer / required`，可加 `purpose` 和 `as`。必须能在图与画布上唯一匹配同一条真实边，不能靠同名字段、首个兼容口或旧轮产物猜测。JSON 点路径相对 `data`；文本可选 `text`；空路径明确授权整个值。`as: "text"` 只接收字符串，不隐式串化对象；`json` 保留 JSON 结构，`native` 保持相应类型。禁止原型链路径。模型与人工的媒体投影不携带本机文件路径。

**AF-10.6【现行】私有工具不是另一条业务线。** Agent 的非空 `allowedNodeIds` 只能列出由 `toolOf` 明确归属它的自主 capability。私有载体保留在画布上，由拥有者声明其输入；不作入口、出口、业务步骤、分支或循环体成员，也不能通过反向数据边给业务步骤直接送数。要让模型看到工具的特定结果，额外声明 `scopedInputs.observations[]`（`toolNodeId / sourcePortId / path / required`，可加 `as / purpose`）。只能读取本任务已提交的自有工具回执；未声明不回灌正文。下游选择业务 Agent 的逻辑输出口时，应绑定对应的原始物理版本，不能只因端口名不同而复制成新版本。

私有载体能否发布或执行，另见 §6「私有能力阶段表」；已经完成的工具命令不能替代专业阶段缺失的必需交付。

**AF-10.7【现行】两种预算不能混用。**

- `budgetBytes`（0 至 1 MiB）按授权后带类型的值的 UTF-8 序列化字节计。优先保留必选贡献和满足必需端口的贡献；可选项放不下就登记丢弃。必需项缺失、超限、单值端口多来源或错误类型必须阻断，不能用截断、换源或传整张卡作回退。
- `requestBudgetBytes`（新建 Agent / 审核任务接受 1 至 262144 字节）约束每次实际模型请求，包含系统指令、工具、回执、方法及供应商格式变换后的请求体；不是 token 估算。受支持的 SDK 传输在最后发送点核验，超限不发出。此前按更高上限保存的旧快照可读取，不代表能按旧上限重新准入。`ai-process` 的独立参数预算见 §11.9。`scoped-v2` 不继承旧版 `ask-human` / `summarize` 兜底。

**AF-10.8【现行】冻结后只按原授权回读。** 宿主按 `projectId / runId / taskId / stageKey / round / definitionRevision` 生成有效输入计划，回执记录固定版本、来源端口、边与接收者、摘要和字节数。命令与回执携带 `effectiveInputPlanHash`。主动改了源内容也不改变旧任务输入；重新投影与原摘要不符时停在核对，不能从画布补值。执行前的第二次核验见 §14.7，工作台与外部读取见 §17.4。

---

## 11. 交付与资产

**AF-11.1【现行】** 交付记录（`StageDeliveryRecord`）绑定以下内容：定义修订、节点、taskId、输出资产引用（`assetId / versionId / sourceNodeId / sourcePortId`）、适用的 ContextManifest 或有效输入计划标识、执行信封 hash、人工决定、审核结论、提交时间。

**AF-11.2【现行】** 下游 selector 只引用固定版本；上游返工后，旧交付标记为 `stale=true`，不能再当作新版本交付。

**AF-11.3【现行】** 成果先登记、再物化到画布；物化失败时可以按 outputKey 补齐，不重复创建，也不丢失成果。

**AF-11.4【人机交付修复 · 2026-12-15】** 人机协作 Agent 的合法 finish 提案先进入宿主持久化人工决定门（HumanGate）。门绑定项目、父运行、节点、子任务、等待修订、定义语义及输入和候选版本，明确允许动作和角色。主动等待与强制采用等待必须可恢复；禁止以通用 continue、模型自称已确认或聊天内容替代强制采用。旧有效主动等待按明确且已固定的候选兼容，不能借旧确认授权未来成果。

**AF-11.5【人机交付修复】** approve 采用本轮固定版本，edit 为当前文本/JSON 候选产生新的不可变版本再采用；reject 不交付，respond 只反馈并重新推理。非法动作、失效修订、其他项目或轮次、未核实候选均拒绝。编辑资产与协作决定须在同一事务内提交，回执丢失重放同一事件无额外资产。下游绑定同一个已采用版本 ID，不因画布同值投影新建影子版本。

**AF-11.6【三端实施边界】** GUI 工作台、节点侧栏与 CLI/MCP 的 flowAgent.cooperate 共享同一宿主的 gateId/decision/editedOutput 合同。外部明示决定须由桌面亲自确认准确候选、版本与内容，宿主再次验证；现有确认框只能完整展示有限文本，长内容或需要媒体视觉确认时要求在工作台核对并提交，不以截断预览或确认摘要代替授权。旧记录缺少真实决定证据，不伪造历史批准。已提交但还未推进时，宿主投影不含正文的 humanDecisionPending（当前门、动作、taskId、waitRevision、是否已记续跑，以及经宿主核实的父任务归属）；工作台明确显示继续当前任务或继续所属流程。必须消费该次已提交的决定，不得重启任务或误让人第二次采用。旧记录的迟到事件、受控子任务的失联归属均不放行。

**AF-11.7【现行】专业合同不是一句完成条件。** 业务 Agent、人工任务和能力节点可按实际端口声明 `professional.profile: "professional-v1"`；私有工具、审核节点和派生状态机不另设这份合同。`outputs` 必须列出各交付端口的 `portId / kind / minCount / maxCount`，至少一项必需，JSON 必须指定已登记的 `schemaRef`。数量、类型、Schema、规则及资产版本不符合就停止；不得通过模型的 `finish`、工具执行成功或画布上一次正常结果替代。校验绑定当前定义、运行、任务、真实资产版本及摘要；只允许下游消费合同已声明的正式端口。

- 只有专业 Agent 可以声明 `method`。方法至少有普通指令或一组定版 Skill。每个 Skill 固定 `id / version / contentHash / load: "required-core"`；预检和实际分派核对安装、启用、摘要、非空核心正文和已授权工具，不能自动取最新版或加工具。方法和核心指令合并后不得超过 8 KiB，从首次决策起随执行信封生效，不自动带入资源全文。
- `approval` 省略时仍执行结构与规则，也不绕过图上已有的人工或审核门。`human` 需要有 `approve` 或 `edit` 的协作 Agent；`ai-review` 需要绑定当前精确产物的独立审核（§13.5）。状态、全局布尔值和口头“已通过”都不能当作证据。

**AF-11.8【现行】分镜合同范例。** `storyboard.shots@2` 必须配 `storyboard.matches-brief@1`。在 `scoped-v2` 中，用唯一必需的 `path: "storyboardFacts", as: "json"` 授权给负责阶段（Agent 的 `model` 或业务能力的 `tool`）；私有工具如也要读取，必须显式选择相同来源和端口，不添加第二份事实。仅取 `targetDurationMs / allowedSceneIds / allowedAssetIds`。镜头须有唯一 ID、有效场景和素材引用、非空动作与正毫秒时长，合计等于目标。分镜板按镜头顺序填 `layout: "2x2"`、`orientation: "landscape"` 的四个 `slots`，尾板剩余格必须为 `null`。例如 5 个镜头应为 4+1 两板。结构校验不证明真实图片内容或审美质量；旧 `storyboard.shots@1` 不自动升级。

**AF-11.9【现行】明确模型与媒体适配边界。**

| 声明式能力 | 受控输入与产物 |
| --- | --- |
| `ai-process@1` | 只开放 `params.mode: "json"`；固定 `featureKey`、`expectedModelKey`（连接标识 `::` 模型标识）、已注册 `jsonSchema` 与 `requestBudgetBytes`（1 至 262144）。使用真实 `in-text` / `in-json` 端口，结果为 `out-json`。模型绑定不符、请求过大或输出不是所声明的 JSON 均不可交付。 |
| `asr-subtitle@1` | 仅本地；`in-audio` 与 `in-video` 必须二选一。`out-subtitle`（`voice.subtitle@1`）和 `out-text` 必须来自同一成功运行，全文与字幕一致并原子入账；无语音、旧回执或第二份写入失败不能交付。 |
| `timeline@3` | 新建 FlowGraph 只暴露自动拼装，至少一条图片或视频；可另选音频、字幕。仅可见画布支持有序片段列表，Agent Flow 仍需逐项核验冻结媒体授权。按真素材与主流时长预检，不能把目标描述或外部任意文档当作已授权轨道，不能改写已保存的时间线。只接回本次成功后登记的独立 `out-video`。 |

**AF-11.9a【现行：Pi 双节点兼容准入】** 普通 AI 对话是独立会话，尚未声明为 Flow 可调度载体。已保存的普通 AI 处理目标可以在既有手工 Flow 中运行文本、Markdown 或 JSON，但不得继承独立节点的活跃 Pi Skill/MCP/自动安装授权；空绑定和已有兼容内置 Skill 仍按原语义处理。故障在画布控制关联/运行前、宿主准入及命令账本派发前检查，执行器再次防御；不得为了运行自动删除用户的配置、静默降级执行引擎或在诊断中回显能力正文。已提交回执、保存的产物和历史端口投影保留原义。

专业 `ai-process@1` Graph 参数继续是严格固定 JSON 子集：明确的 Schema、模型绑定与预算必填，禁止额外工具、安装、历史和自动重试。其编译参数在构造期由严格 Schema 校验；实际发送时仍由公共策略与固定模型网关验证。准入失败不冻结新的上游资产或派发模型；现有节点授权不因流程导入、关联或解除而改变。新增受控 Skill/MCP 协议需独立版本、明确授权和独立验收，不得移除上述旧协议保护。

媒体按项目、类型、内容摘要及固定版本核对。`scoped-v2` 必须为实际接收者声明必需来源，媒体用空路径和 `native`，字幕亦可用整份 `json`。若指定专业合同，必须精确声明该能力的全部交付端口，每端口恰好一份。旧 Builder 计划记录可读，不靠旧名称授予这些新调度权限。已有手工轨道的受控命令、手动云端识别与新建 FlowGraph 的可配置范围不同，见[节点契约](../NODE_CONTRACT_SPEC.md)与[媒体示例](canvas-agent-flow/examples/local-asr-timeline.json)。

---

## 12. 状态模型

### 12.1 流程运行状态【现行】

`ready / running / waiting / blocked / completed / failed / cancelled` 是运行状态。`waitKind` 是可空的业务等待标记（`human | reconcile | null`），不要求每个 `waiting` 都是人工动作：专业 Agent 可在 `reconcile` 等原命令核对；协调器视图另外投影 `waitReason`，区分 `human / paused / active-child / pending-review / blocked`。用实际状态和原因判断，不根据单个字符串猜测。

- **【现行 · BL-03】** 停滞是 `blocked` + `FLOW_STALLED`，附可定位节点和原因；不能投影成等待人工。
- **【目标】** 统一的 `waitKind: tool` 尚未定义；视频等已有异步状态由各执行器、任务 ID 和回执表达，不能宣称已统一。

### 12.2 子节点和审核状态【现行】

- 子任务记录可含 `queued`（已安排但未准入）或 `skipped`；明确的 `FLOW_EXECUTION_SKIPPED` 才作为跳过事实。子任务、审核与协调器状态不互相覆盖，排队不代表模型已受理；
- 审核状态：`ready / pending / passed / rejected / human-wait / manual-wait`；
- 死路径节点由 `skippedNodeIds` 与 UI 状态表达，不一定创建子任务记录；`skipped` 视为落定（AF-8.3a）。

### 12.3 状态机节点

**AF-12.3【现行】** 每个控制范围绑定一个状态机节点（`observes` 关系）；状态只通过可信事件迁移（`emitTrustedEvent`），并做事件去重和 revision 校验；用户可以提交人工事件（`flowStateMachine.submitEvent`），合法性由执行器校验；不允许直接 setState。

**AF-12.3a【现行·BL-18，2026-11-26 冻结：阶段 FSM】** 状态机只记录「流程阶段」：`idle → running ⇄ waiting-human / reviewing → completed | failed | stopped`（另含 `paused`）。节点级进度只由各子任务状态承载，不进入阶段机的 states/transitions。编译期由 `deriveFlowPhaseStateMachine()` 生成唯一阶段配置；并行 fork、循环迭代与条件分支下，阶段取自协调器真实 `run.phase`，不按节点或数据边派生（不再采用 per-node 平面 FSM，也不引入并行 region statechart）。

---

## 13. 审核与返工

**AF-13.1【现行】** 审核只针对**固定版本**；`passed` 只放行被审核的那组版本；新内容或新标准必须重新审核。审核运行成功但结论为不通过，与审核运行失败是两回事；技术失败没有结论，**不默认放行**。

**AF-13.2【现行】** 返工走显式的 `rework` 控制关系回到 `responsibleNodeId`，不建立反向数据边。返工生成新的任务实例：保留原输入，反馈通过执行信封的 `reworkFeedback` 注入，不改写能力节点的配置。

**AF-13.3【现行】** 支持的人工返工载体在确认新版本后重审（当前受控手动路径为单来源 text/json）；专业 Agent 以带反馈的新尝试返工，保留原输入事实；人机协作在原节点等人明确继续。只有已登记、能验证原版本与目标的执行器可自动返工，不能仅因某节点可手动执行就视为可自动返工。没有适配时明确阻塞，不偷改媒体、参数或图。

**AF-13.4【现行 · BL-19】返工上限统一**：FlowGraph、建图计划与新审核配置统一为 **0–3、缺省 3**，唯一常量为 `MAX_REWORKS = 3`。历史审核配置读取仍接受 0–10，但解析时截断到 3，并在设置面板提示旧配置按 3 次执行；新输入超过 3 直接拒绝。

**AF-13.5【现行】`scoped-v2` 的审核与返工边界。** 审核节点要求单一负责 Agent、单一无条件入边和唯一必需 `model` 授权，`path: ""`、`as: "native"`（可省略），只能 `out-text → in-text` 或 `out-json → in-json`。不支持用局部字段、多版本集合、媒体或工具观察结果替代全文审核。若要求 `professional.approval: "ai-review"`，交付合同也必须只有该端口且恰好一份。审核预算单列，仅当前主控登记的待审请求可执行；除画布外还核对持久化的真实完成任务。结构验证后才可送审；放行前重新核对当前审核周期、规则、请求、轮次、精确固定版本与保存结果。

若 `rejectPolicy: "rework"` 且允许返工，准入时即限制负责节点的私有目标与循环归属。被拒后，受控自动返工只覆盖原输入可核验、单一私有目标、非循环且没有额外补料的支持路径。沿用原授权值与版本，重新绑定 `taskId / round / planHash`；反馈只给原负责 Agent 和相应私有目标，不把审核正文送到普通下游。返工结果须通过同一专业合同并完成发布核验后才能接回，新的结果必须重审；超限返回 `FLOW_REVIEW_BUDGET_EXHAUSTED`，不能继续派发下游。终态出口核验区分图循环轮次与专家审核返工轮次：非循环专家的图轮次仍为 1，只有当前负责节点、真实返工任务身份、已通过的审核修订及同轮固定资产全部匹配时，其输入计划轮次才允许为审核返工轮次 + 1；任一身份缺失或陈旧则阻断，不得以较大的轮号单独证明交付。

**AF-13.6【现行】人明确拒绝后，不自动返工。** `reject` 不等于退回重跑，更不等于批准。仅当 `scoped-v2` 的父主控和当前专家均因 `HUMAN_REJECTED` 阻塞，决定门有可核验的拒绝事件和已消费的续跑回执，且任务、输入计划、父级归属完全匹配时，才允许主控按阶段预览并发起受控返工。聊天反馈、刚提交而未消费的决定、仍在执行的任务、未核清的命令或缺失回执不得借此解除占用。封存旧任务和回退阶段在同一事务内完成；新任务产生新门，必须重新采用，旧许可不能沿用。

---

## 14. 命令、幂等与恢复

**AF-14.1【现行】命令意图、准入与副作用分开。** `node.execute@1` 内部命令绑定项目、`commandId`、任务、发起节点与执行目标、契约版本、输入固定版本和预期语义修订。宿主把认证来源与意图一起核对；同一项目、同一身份与同一意图的同命令返回已有回执；同 ID 换意图或身份返回 `FLOW_COMMAND_CONFLICT`。先占用，再以当前 `leaseId` 和主进程会话领取，随后才可执行。复核终态使用保存后的匹配事实，不接收调用方声称的成功状态或产物。

| 台账事实 | 含义与操作边界 |
|---|---|
| `pending` | 已登记，不等于已经执行；是否准入由账本判断。不凭等待时间猜测未发出 |
| `unknown` / `FLOW_RESULT_UNCONFIRMED` | 已有命令但终态未证实；占用仍在，核对原命令、任务和保存结果；不得生成第二次请求 |
| `committed` | 已核对本次执行及固定输出，不再重放 |
| `failed / cancelled / skipped` | 明确的各自终态，不伪造交付。取消回执不代表付费供应商已撤销请求 |

外部命令只有在确定从未准入、目前仍是 `pending` / `unknown` 时可显式放弃；已准入返回 `FLOW_COMMAND_ALREADY_ADMITTED`，不得用放弃清除占用后重跑。接入操作的权限与具体请求见 [外部接入规范](../AGENT_ACCESS_SPEC.md)。

**AF-14.2【现行】恢复先读取，不重做。** 重开后核对当前租约、已保存执行事实、固定输入与原任务。旧会话的未决命令按证据区别「未准入」与「未知」，不能仅凭超时或日志断言没有副作用。可续接的远端异步任务核对的是原任务 ID；没有可验证证据的路径进入「需核对」，不得把汇总未知转成自动重试。

**AF-14.3【现行】暂停不再派新任务；停止只作用于归属相符的调用。** 已运行的工作按各自能力收尾或请求取消；已验证的迟到事实保留溯源，但不推动已停止流程。异步前置与执行的自动取消绑定该次 `requestId`，不只靠项目、节点或可跨续跑复用的 `taskId`；迟到的旧请求不能停止新尝试或误触独立审核。用户显式停止仍用原公共操作。异步核对返回后再比对任务身份、等待修订、取消状态和画布语义，旧回执不能覆盖新一代事实。现场只确认本地停止/撤销尝试，不推断供应商停止或退款。

**AF-14.4【现行】图修改用预期 revision 校验。** 有冲突先重读，不覆盖用户编辑；不把新的图参数混进旧任务的固定输入。现行执行按适用的保存快照和作用域修订校验，语义变化可阻止继续或交付；布局修订独立，不作为自动重试的触发器。

**AF-14.5【现行】节点流人工等待归属于准入的父命令。** 归属以同一项目、命令 `runId`、目标实例和协调器任务为准；普通节点运行号或单节点执行号不充当父命令。真正的子流用其祖先组合运行号追溯，普通手动根运行没有虚构父级。一个父命令等待时：
1. 读取并显示当前 `runId / stepKey / waitRevision` 的真实等待；提交后还须满足最近的等待版本，外部提交照常经桌面确认。
2. 子等待仍由父流程领着续跑；外部对该子运行直接调用 `composite.run.resume` 返回 `PARENT_RESUME_REQUIRED`。由父流程继续，在同一子运行号下领取新执行代、回放已核实检查点，不重做已完成步骤。
3. 父流程停止时，同一事务撤回其已登记的子等待；迟到的确认不得开启新执行（例如 `WAIT_CLOSED`；调用时已不在等待态则 `RUN_NOT_WAITING`）。同一画布节点的独立运行不受影响。节点流的执行代、部分结果及超时语义见 [节点流规范](NODE_FLOW_SPEC.md)。

**AF-14.6【现行】模板复用不沿用上次决定。** 同一项目的启动 `requestId` 先核对目标和意图：当前重试读原结果，已被新运行替代的同意图回执标为 `historicalReplay`，只读且不重画当前画布；同键改目标或意图拒绝。真正的新运行使用新请求号，不能继承前一运行或已撤回轮次的专家会话、采用或交付。历史定义按原持久化字段核验内容摘要，读旧版本不写回新增默认值；有损坏或版本无法支持时不按“未找到”另起同名版本。

**AF-14.7【现行】`scoped-v2` 命令按租约复核。** 主进程在准入与交付时按原计划重建授权。`effectiveInputGrantDigest` 绑定命令、本次租约、执行身份、有序投影及固定引用；有节点流续接时另核 `effectiveInputResumeDigest`。渲染器在业务副作用前从原台账回读核验，不能仅凭调用者提供的摘要执行。回执不保存临时授权正文或明文租约。失联视频只可对已准入、可唯一绑定原任务的记录换租约核对，保留运行身份，不重新提交生成；找不到原任务或归属不明必须阻断。这不是所有 `unknown` 操作的通用重试。

---

## 15. 预算

| 预算 | 层级 | 缺省值 | 状态 |
|---|---|---|---|
| `budgets.maxSteps` | 流程 | 12（≤64） | 【现行】；V10 交叉检查见 §7 |
| `budgets.maxActiveMs` | 流程 | 10 分钟（≤60 分钟） | 旧图与未选择时间策略的图使用绝对截止；等待和暂停不重置。新策略见下。不是节点流单次执行段的 `timeoutMs` |
| `budgets.timePolicy` | 图 | 省略 | 显式 `active-only-v1` 使用主控活跃时段累计 |
| `budgets.maxWallMs` | 图 | 省略 | 仅随 `active-only-v1` 提供，范围 1 毫秒至 365 天；从首次开始算起，含等待和暂停 |
| `budgets.maxLoopIterations` | 流程 | 8 | 【现行】 |
| 每任务决策轮数、工具次数、时长 | 专业 Agent | 12 轮 / 20 次 / 10 分钟（视频另设） | 【现行】 |
| ContextManifest `budgetBytes` | 节点 | 128 KiB | 【现行】 |
| `maxParallelTasks` | 主 Agent | 1（1–4） | 【现行】；按 §8.6 约束在途 Agent 子任务，`fixed-order` 固定为 1；不是全局资源容量或供应商计费上限 |

**AF-15.1【现行】先结算上一段时间，再决定能否继续。** `active-only-v1` 使用主控一只时钟，重叠执行的并行分支不重复累计；只有其他在途工作也结算后，才排除等人或暂停的空闲时段。恢复时已经关闭的等待不补扣，丢失进程时仍在执行的区间保守计到恢复，不因续跑、返工或系统时间倒退返还额度。可用时间取执行预算和可选墙钟上限中的较小值；超限不再分派。

例：`maxActiveMs=600000`，先执行 2 分钟，所有在途任务结束后等人 20 分钟。不设墙钟上限的新策略尚余 8 分钟；旧图或额外设置 `maxWallMs=600000` 的图已过期。

---

## 16. 参与者模型：角色化单用户

**AF-16.0【已决策 · 2026-11-22】** 产品始终只有**一个本机用户**。「多人协作」指的是这个用户**以多个角色**参与流程（如编剧、美术指导、审片），并与各节点的 Agent 沟通。系统**不做**多个身份、登录、账号、权限、跨设备交接或联网协作；这些需求出现时，必须先修订 `AGENTS.md` 的第一条约束，然后才能修订本章。本决策不改变 `AGENTS.md` 现有约束。

### 16.1 角色声明

**AF-16.1【现行 · BL-15】** FlowGraph 顶层声明角色表，节点按角色归属：

```jsonc
FlowGraph {
  ...,
  roles: [                                   // 可选；≤16
    { "roleId": "writer",   "name": "编剧",  "description": "负责剧本与对白" },
    { "roleId": "reviewer", "name": "审片",  "description": "终审画面与节奏" }
  ]
}
FlowNode {
  ...,
  humanRole?: "writer"                       // 引用 roles[].roleId
}
```

校验规则（并入 §7）：
- **V13** `humanRole` 必须引用已声明的 `roleId`；`roleId` 唯一；
- **V14** 按 `resolveFlowNodeDimensions` 判定：凡涉及人工执行或人工决定（`executor: 'human'` 或 `decider: 'human'`，含 `human-task`、`collaborative` Agent 以及显式声明 `decider: 'human'` 的 `capability` 节点）在声明了 `roles[]` 的图中**必须**声明 `humanRole`；不涉及人工执行与人工决定的纯 AI 节点**不得**声明 `humanRole`；
- **V15** 未声明 `roles` 的图，视为只有一个隐式角色 `owner`（名称「我」）。旧图无需迁移。

角色是**流程定义的一部分**：随 FlowGraph 版本化，编译时写入承载节点配置，落画布后由画布作为真值（遵守 AF-5.4 的往返规则）。角色只服务单机用户的职责归档与收件箱分组，不授予多用户身份权限。

### 16.2 归属与记录

**AF-16.2【现行 · BL-15】角色由节点决定，不由当前视图决定。** 人工决定、人工提交、讨论消息的角色归属，**一律取所在节点的 `humanRole`**；不读取 UI 里「我现在正以哪个角色查看」的状态。这样即使用户忘了切换视图，归属依然确定、可复现，也无需任何身份校验。

需要记录角色的事实：

| 事实 | 新增字段 | 位置 |
|---|---|---|
| 人工采用 / 拒绝 / 编辑（collaborative） | `actor: { kind: 'user', roleId }` | 交付记录（`StageDeliveryRecord`）、协作事件 |
| human-task 提交 | `actor: { kind: 'user', roleId }` | `HumanTaskInstance` |
| 审核人工复审 | `actor: { kind: 'user', roleId }` | 审核记录 |
| 讨论消息 | `author: { kind: 'user', roleId } \| { kind: 'agent', nodeId }` | 节点会话 |
| 运行总览事件 | `source: 'user:<roleId>' \| 'agent:<nodeId>' \| 'agent:external:<clientId>' \| 'system'` | `FlowRunOverview.events`（替代现行的 `user \| agent`） |

`actor` 结构只保留 `kind` 和 `roleId` 两个字段，**不预留** userId / participantId，避免给人「已支持多人」的错觉。

### 16.3 收件箱与角色视图

**AF-16.3【现行 · BL-15】** 人工收件箱（`human-inbox`）按角色分组汇总以下待办：
- human-task 待提交；
- collaborative 待决策（采用、拒绝、回复）；
- 审核待人工复审；
- 流程 `stalled` 告警（不属于任何角色，置顶显示在「流程」分组下）。

**AF-16.4【现行 · BL-15】角色视图是筛选器，不是身份。** UI 可以切换「以某角色查看」：只高亮该角色的节点、过滤收件箱、在节点上显示角色标签。切换视图不会改变任何权限，也不会改变 AF-16.2 的归属规则。

### 16.4 角色间沟通

用户说的「多人沟通与交流」，在本模型中落实为以下两件事：

**AF-16.5【现行】节点内沟通**：用户以节点的角色，在该节点的会话里与该节点的 Agent 讨论、补充、纠偏；会话按节点和任务隔离，不同 Agent 不共享会话。讨论消息**不会**自动成为正式交付。

**AF-16.6【现行 · BL-15】交接说明**：节点交付时可以附一段 `handoffNote`（≤4 KiB，纯文本），作为交付记录的一部分：
- 在已实现的交付视图中展示，标注来源角色和节点；
- **不会自动进入任何模型的上下文**。下游节点只有在 `inputs.selectors` 中显式声明 `{ sourceStageKey, path: '$handoff' }` 时，交接说明才会进入它的 ContextManifest（受预算和 required 规则约束）；
- 交接说明不是资产，不参与条件判定和路由。

### 16.5 与外部 Agent 的边界

**AF-16.7【现行 · BL-15】** 外部 Agent 永远不能以任何角色的名义做出人工决定（AF-1.5、AF-17.2）。它提交的草稿会标注为 `author: agent:external:<clientId>`，需要用户在对应角色的节点上采用后才生效。

### 16.6 不在范围内

以下能力明确不做：多个身份或登录、身份校验或 PIN、按人分配权限、跨设备任务包交接、实时多人在线、通知推送。

## 17. 外部接入（CLI / MCP）

**AF-17.1【现行】** GUI、CLI、MCP 共用协调、审核、人工提交与运行宿主。操作清单以 [机器契约](local-agent-access/generated/contracts.json) 和 `capability.list` 为准；客户端运输、成本告知与授权以 [外部接入规范](../AGENT_ACCESS_SPEC.md)、[三入口一致性规范](../AGENT_PARITY_SPEC.md) 为准。独立 headless 节点流的端口键、兼容解析和等待查询以 [节点流规范](NODE_FLOW_SPEC.md) 为准；不是在未打开的画布里运行主 Agent 的替代入口。

**AF-17.2【现行 · BL-01】动作分级**（宿主强制）：

| 级别 | 示例 | 外部 Agent |
|---|---|---|
| 只读 | catalog / inspect / preview / list / get | 允许 |
| 提案 | `flowGraph.propose`、`flowAgent.build.propose`、草稿提交 | 允许 |
| 运行控制 | `flowAgent.run` 的 start / continue / reconcile / restore；`flowAgent.pause / stop` | 运行和核对绑定打开的项目；continue/reconcile/restore 校验本次事件、观察到的任务与等待修订。continue 命中人工等待需经人工确认；暂停只支持协调器，暂停和停止不启动模型 |
| **人工决定** | `flowGraph.confirm`、`flowAgent.build.commit`、`humanTask.submit`、`composite.run.submitHuman`、`composite.run.resubmit`、`flowStateMachine.submitEvent`、协作采用/拒绝、人工复审 | **禁止直接生效**：外部调用先请求桌面人工确认，人点允许后才执行原动作；拒绝、超时、无桌面均在生效前失败 |

**【现行 · BL-01】** 对 `flowAgent.run(continue)` 的人工等待、上下文补料以及 `flowAgent.cooperate` 的人工决定分支，外部只能发起确认；宿主在批准后仍校验任务与等待修订。独立协作节点已留存本人决定，且门、任务和等待修订仍精确匹配、没有另行补料时，继续只消费这次决定，不要求重复作决定；父主控不能凭子节点回执跳过自己的核验。单次 `flowAgent.review` 是提交模型审核，不是替人复审，也不能由调用者写「通过」。没有做持久的人工授权队列；已保存的提案或待办不等于已批准。

**AF-17.3【现行 · BL-15】** 外部 Agent 身份进入审计：每个外部调用都记录 `clientId`，运行总览事件归属为 `agent:external:<clientId>`；CLI 使用固定 `cli` 标识，MCP 在取得客户端名称时使用固定长度摘要，不记录原始名称、密钥或请求正文。

**AF-17.4【现行】先读当前任务再操作。** 工作台、`flowAgent.collaboration` 与 `flowAgent.cooperate` 的 `effectiveInputs` 是受控视图，不是任意读取上游的接口。`ready` 带 `taskId / waitRevision / planHash`、预算（总限额、已用、可见字节）和已授权的模型条目；不含工具专用字段或本机媒体路径。`unrecorded` 与 `unavailable` 分别表示未记录、无法核验，不能当作正常空包；旧协议可缺省。`humanTask.get` 在未开待办时也可能给出缺省 `pending / revision: 1`，不能据此认定可以提交。受控 `humanTask.submit` 不能由外部自行构造可信绑定，主进程据当前 `expectedRevision` 和父级归属生成，桌面确认后再次核验。见[客户端操作顺序](local-agent-access/EXTERNAL_AGENT_SKILL.md)。

---

## 18. UI 呈现要求（由 UI 规范实现，本文只列约束）

1. 画布上的数据边、控制关系（controls / observes / review-gate / rework）、溯源虚线必须视觉可分；控制关系不能画成数据边。
2. 统一状态全集表：手动节点、节点流、Agent Flow 共用一张表，覆盖 §12 的全部状态以及 `skipped / stale / stalled / 需核对`；**等人 / 等工具 / 等宿主**必须可区分；`stalled` 必须与「等待人工」视觉上明确不同。
3. 人工收件箱、协作面板（submit / revise / discuss）、运行总览是 UI 规范中的独立章节；角色标签、按角色分组的收件箱、「以某角色查看」筛选器、交接说明的展示位置，也在 UI 规范中统一定义（§16）。
4. 建图预览必须展示：节点、参与形态、最小输入、条件、预算、成本（NODE_FLOW_SPEC NF-12.2）、需要人工的节点。

---

## 19. 日志与验收

**AF-19.1【现行】** 日志沿用现有观测入口，登记 Agent / task / command / review / asset 的关联关系；不记录正文、反馈、提示词、回复、Key 或原始请求；执行信封只记录 hash 和计数。

**AF-19.2 验收门禁**（新增或修改 Agent Flow 能力时同包提供）：
1. 路由纯函数测试覆盖：顺序、XOR 分支 + 汇合、AND fork/join、单节点循环、**多节点循环**、死路径消除、停滞判定、零输出节点交付。
2. 「校验即准入」一致性测试：合法 FlowGraph 的 schema、端口、能力与运行必需绑定校验通过 ⇒ propose/compile 不因静态准入失败。该测试不替代真实模型、GUI 或安装包验收。
3. 「模型文字不能改路由」定向测试（现行已有，保留）。
4. AF-17.2 动作分级测试：外部入口调用人工决定类操作必须先经桌面人工确认；拒绝/超时/无桌面不得产生副作用。当前实现是实时确认，不断言离线草稿状态。
5. 角色测试：声明 `roles` 时，human 或 collaborative 节点缺少 `humanRole` 必须校验拒绝；切换角色视图不改变决定的归属；交接说明在没有显式 selector 时不会进入模型上下文。
6. 一条真实画布路径：外部构建者提案 → 人确认 → 纯 AI 节点 → 人机协作节点 → 审核拒绝 → 返工 → 通过 → 完成；中途重启要能核对或恢复，且不重放已完成步骤。缺少真实 GUI 人工鼠标、真实模型或重启证据必须逐项写明，不能用确定性夹具补齐。
7. 并发和结算边界至少包含独立任务并发、共享目标串行、暂停保留在途结算、假回执和失联不重复发送、旧停止不误取消新请求、`unknown` 不重放、人工确认迟到后不能推进已撤回的父子等待。
8. `npm run verify`、`guard:agent-parity` 与 `verify:logging` 是研发门禁，不能当作 Windows 安装或正式发布验收。

**证据等级**：确定性单测/宿主测试、定义走查、真实桌面自动驱动、真实 GUI 人工鼠标、真实模型/供应商、安装包验收是不同层级；任一层级通过都不能外推为其他层级完成。R 系列与历史 AF-00～AF-07 的精确边界见 [BACKLOG](BACKLOG.md) 与[历史总台账](canvas-agent-flow/archive/38-agent-completion-plan.md)。

2026-12-14 历史复查（`1f87e5a2`）的专项用例：`agent-flow-coordinator`（声明式调度、并发与等待）、`agent-flow-command-ledger`（租约、防重与读回执）、`agent-flow-context-effective-inputs`（补料和固定输入）、`agent-flow-composite-target` / `composite-dispatch-regression`（子流归属、部分输出与取消）、`agent-flow-review`（固定版本审核）、`local-agent-flow-agent-run-access`（外部人工确认和续跑）。使用隔离数据与模拟网关；不把它们写成真实供应商、远端退款、人工鼠标完整交付或发布完成。

**本版增量回归入口。** 按具体用例与同一代码树的结果记录证据，不将示例、目录登记或跳过项计为成功。

| 要回答的问题 | 用例入口（`test/`） |
| --- | --- |
| 人工是否能阻止推进、改稿后是否把 V2 交给下游？ | [示例提案与读回](../test/agent-flow-spec-example.test.ts)、[改稿全链](../test/agent-flow-spec-example-handoff.test.ts)、`agent-flow-human-gate-acceptance`、`agent-flow-human-dispatch`、`human-task-external-admission` |
| 请求、工具和下一轮会话是否只收到了授权字段？ | `agent-flow-minimum-input-scoped`、`agent-flow-minimum-input-observation`、`agent-flow-scoped-model-sdk`、`agent-flow-scoped-workbench-inputs`、`agent-flow-command-projection` |
| 等人、旧版本、重放、审核和返工是否保持原任务身份？ | `agent-flow-coordination-policy`、`agent-flow-coordinator`、`flow-graph-definition`、`agent-flow-professional-runtime`、`flow-scoped-review`、`flow-json-model-capability` |
| 并行完成顺序相反、出口重复或重放结果损坏会怎样？ | [多出口交付与重放](../test/agent-flow-scoped-exits.test.ts)、`flow-capability-admission`、`capability-catalog`、`agent-flow-parallelism-ui` |
| 10 秒、5 镜头能否只重跑被拒的一支，并交出 4+1 两张板？ | [短片协作回归](../test/agent-flow-short-ad-acceptance.test.ts)：验证版本复用、重开宿主恢复决定门、按工作分支返工、并发与双出口；实证与替身边界见[短片验收说明](canvas-agent-flow/README.md#23-短片验收边界)。 |
| 媒体是登记了能力，还是真的产生了正确文件？ | [真实命令与失败回滚](../test/agent-flow-local-media-command.test.ts)、[视频待办到成片像素](../test/agent-flow-local-media-graph.test.ts)、`timeline-render-regression`。本地 FFmpeg / FFprobe，语音识别模型为替身；无工具时的跳过须单列。 |

示例测试使用隔离数据、受控桌面传输与本机模型替身；不覆盖真实付费模型、识别准确率、人工体验、Windows 安装或正式发布。

---

## 20. 与旧文档的关系

| 旧文档 | 处理 |
|---|---|
| 00-approved-plan / 01-product / 02-architecture | 现行条款已并入 §1–§3、§14；原文移入 `archive/` 并保留链接 |
| 05-node-coordination-standard | CN-01~09 并入 §4、§10、§11、§12、§14；原文头部「尚未实现」作废 |
| 07-ai-review-node | 并入 §13 |
| 10-c1-control-declarations | 控制关系并入 §4、§6；原文移入 archive |
| 06 实施计划、08 台账、09–51 交付记录、HANDOFF_* | 档案，不再承载规范 |
| 仓外 interpreter / three-form / 方案包 v1.0 | 移入 `source/docs/archive/`；其中已实现部分并入 §4–§9 |
| AGENT_FLOW_EXECUTION_SPEC_2026_11_12 | 批次执行计划，不是规范；L3 UI 条款回写到 UI 规范 |
| AGENTS.md「画布原生 Agent Flow」一节 | 缩减为三条铁律，并链接到本文 |

---

## 附录 A：剩余目标与验收边界

| 项目 | 当前状态 | 边界 |
|---|---|---|
| 外部 Agent 人工决定实时确认 | ✅ BL-01 | 未做持久草稿队列；已覆盖状态机人工事件、节点流人工提交与人工补交 |
| task-bind 工具白名单 | ✅ BL-02 | 与桌面共用 `node.execute@1` + 可选 `web.search@1` |
| 死路径、汇合、停滞、条件互斥、零输出交付 | ✅ BL-03/04/06 | 停滞用 `blocked + FLOW_STALLED`，不新增状态枚举 |
| 校验即准入、control 边删除、真实端口 | ✅ BL-05/BL-11/2026-11-26 修复 | 只证明静态与运行准入一致，不证明真实模型/GUI/安装包成功 |
| 多节点循环、能力目录、params | ✅ BL-07/10/11 | `params` 仅覆盖已登记公开配置子集；不可调度能力仍明确拒绝 |
| FlowGraph 与画布往返 | ✅ BL-17 | 反向导出只接受可复现改动；其他修改必须恢复原定义或发布新版本 |
| 阶段状态机、返工上限、人工媒体 | ✅ BL-18/19/20 | 人工媒体仅 image/video；音频未定义 |
| 角色化单用户、执行者 × 决策者 | ✅ BL-15/21 | 使用解析后的执行者/决策者和节点契约校验（§9.3、§16）；不引入多身份、登录或权限 |
| 预算交叉检查、fixed-order 统一路由 | ✅ BL-35 | 真实供应商费用与模型质量仍按专项预算验收 |
| 专业 Agent 主动补充请求 | 【目标】 | 当前 decision schema 无 `request-more`；`ask-human` 仅为声明式溢出策略 |
| R09 / R11 / R12 | 未闭环 | 真实磁盘/物理掉电/远端撤回、真实供应商质量与计费、最终发布验收仍按历史总台账单独追踪 |
| 真实 GUI 鼠标、真实模型、安装包 | 按路径单列 | 确定性测试、定义走查和自动桌面驱动不得外推为这些验收完成 |

### 专家讨论的单轮输入（scoped-v2）

受控专家处于当前人工等待且还没有正式决定时，讨论默认只发送本次明确提问、固定目标及原有效输入计划里授权给本阶段模型的字段。无权读取工具/其他节点输入，默认不发送完整工作稿、上轮或父级讨论、其他运行、工具回执及观察原文。尚未记录或不能验证输入计划时拒绝，不回退到旧版全稿讨论。

只有从当前视图明确选择，才附上当前固定工作稿（可选 UTF-16 区间，区间末端不包含）或最多 8 条本任务本轮等待的讨论/备注。选择绑定本轮任务、等待修订、圈定轮次、定义修订及计划摘要；稿件同时绑定完整资产引用和内容摘要。跨任务、过期、待核对或已替换的候选不得送出，也不自动扩大或截断所选内容。宿主在模型准备前后复核，并在回包写入讨论记录前再核验。实际发送字节在序列化后一跳测量；预算超限不发送。讨论模型无执行工具，回复不会生成资产、自动采纳或继续流程。无 scoped 合同的既有任务保留旧行为。

CLI/MCP 的 `flowAgent.collaboration` 可显式使用 `discussionProtocol: "scoped-v2"` 读取可选清单；已有调用不加参数时维持原 DTO。 `flowAgent.cooperate` 的 `action: "discuss"` 可附 `discussionSelection`，由 GUI/CLI/MCP 的同一宿主处理。未附选择时仍使用安全默认，而非触发旧版全稿或历史。

### V2 精确人工采用及继续事件（补充 AF-9.3 / AF-9.4 / AF-11 / AF-14）
- HUMAN_ADOPTION_REQUIRED 只接受总览专用采用操作，固定项目、主控/子任务身份、作用域、轮次、等待修订、有序 assetId/versionId/sourceNodeId/sourcePortId、固定内容校验摘要及下游。普通运行/继续、窗口确认标记、补料、派发恢复不能代替采用。
- GUI 内部 adoptionPreview 与 adoptionReceipt 仅由可信活动窗口读取；读取不落账、不发起模型请求。用户核对全文及媒体后采用；媒体未载入不能确认。CLI/MCP 用现有运行操作、可信桌面确认，完整内容不能容纳时须转总览，不用截断摘要批准。人未提交的待办轮询不产生继续事实；协作门需明确提交当前版本决定。
- 核实当前候选及写继续事件、当前采用事实和消费等待必须在同一数据库事务，不持事务等待人工。仅消耗该批一次，拒绝/取消/陈旧预览无新增成功事件、决定、资产或下游命令。
- 重放先按原身份、原事件、原等待和稳定业务意图查原记录，动态确认标记不属于意图。历史回执固定原任务视图和有序资产引用；只有完成封存的返回才是结果。已接单未知不能当作成功，确认不足的旧签名不能自动重发。普通继续不替代旧人工门的正式决定。只读回执不写回当前画布，第二批始终需新决定。

### 已持久准入的 AI 命令
真实执行前先记入业务台账；业务写入失败禁止派发。已准入后失联只可按原 command/run 查询，不能解除原节点占用或递交新指令。完整坏回复是有证据的失败，不等同于未送出；命令重放必须验证项目、命令键与原意图。诊断写入失败不改变业务终态。已知应用任务号不是供应商可查询任务号，不能用猜测的上游 ID 作为重新计费依据。

## 本地试稿工作区（stageWorkspaceV1 候选）

主进程按项目读取开关，默认为关。工作区绑定项目、主控、真实节点、业务阶段及预备或实际运行身份；两种身份不互认。正式运行另绑定原子任务、轮次、定义、计划与固定交付。读取时重新检查活动项目、保存的画布及当前入口权限，不把客户端提供的角色或授权作为证明。当前草稿与输入框不改变正式交付、门、端口和调度。阶段投影发生变化时，不能把原分支当成新的目标。

首次打开仅返回空视图，首次保存原子建分支；写入按 expectedRevision 比较，成功回执与本地操作意图同事务持久化。同操作同意图可以重读原回执；同键异意图或旧修订不覆盖。分支从可见截止点复制获准的已完成消息，排除笔记、后文和草稿，默认不继承发往模型的授权。归档不删除历史，存在未结采用不得归档。发送中断不能自动补发。不向克隆项目、普通项目包或导入项目复制私有会话、草稿、授权和回执。

候选 SQLite/主进程证据：`test/flow-workspace-store.test.ts`、`test/flow-workspace-lifecycle.test.ts`。这两个套件不能证明用户端可操作、三入口对等、真实模型效果或真人批准。

### 环节试稿（workspace-v1，项目开关默认关闭）
画布的已保存阶段和实际运行身份绑定工作区。保存、分支、归档只修改试稿，不修改正式任务或交付；
三端的 `flowStage.*` 新动作均转交同一主进程宿主。阅览本地讨论、向模型发送、采用、更新下游是独立意图。
旧 `flowAgent.cooperate` 不变。参见[工作区三端与权限边界](local-agent-access/stage-workspace.md)。

### D7 分离方法复用与本轮改稿

启用本项目阶段工作区后，流程总览允许保存当前已落地流程，查看固定定义版本，或在同一张图上以新任务开始。主进程持有项目写锁和 SQLite 写事务，校验原项目主文件、已提交建图回执、定义版本和图作用域，再建立新任务；锁外才派发。相同意图返回原收据，新任务不继承既往人物确认、材料或权限。普通流程运行、历史定义读取与发布不以新开关为前提。

跨项目的 JSON 是 `method-package-v1` 结构，不是打包工程。导出不传业务正文、旧模型连接、历史、素材身份或授权；目标项目必须单独启用阶段工作区并显式重绑。仅生成待确认的新提案，沿用桌面既有建图确认，不代用户确认。见[方法包操作](local-agent-access/flow-method-reuse.md)。

### 已保存未发布的正式修订：撤销与查重边界

事务 A 完成后若原本次修订的分支写入授权已永久失效，正式发布 B 必须拒绝旧授权，不得由当前桌面主体冒用。未发布的独立修订可由可信桌面撤回，已发布版本和旧门的合法决定不适用该撤回。撤回前必须核清同项目内原父任务、所属子任务以及受控范围目标的全部 pending/unknown 命令，即使外部调用具有独立任务标识；无关项目及无关目标不被这项检查扩大限制。结果未知时保留原占用。撤回后保留原决定和撤回回执、取消新任务、恢复旧交付和父状态；重开后工作台读取有效旧任务。在已撤回状态重放同一可信桌面撤回，只读回原回执，不能复活外部授权或使 B 发布。

### 选择性刷新：旧输入与当前正式采用版本的只读谱系

历史行展示原固定输入的物理生产节点、端口及版本 ID，阶段身份按保存的逻辑发布者核验。D4 正式采用可把私有工具旧稿定版为本 Agent 的类型化公开输出；两者可能属于不同资产族，各自真实序号都为 V1。当前正式交付、唯一已完成子任务、磁盘已保存发布投影与 SQLite 的不可变引用必须一致。跨物理载体时，从当前正式记录沿已投影正式修订票据逆向核对同一项目、运行、主控、阶段、新旧任务、固定引用、旧内容摘要及唯一保留历史，至多十步，拒绝重复票据、重复版本、错误或歧义链。不推断 V 号、不读取私有正文。不能证明当前版本时，仅保留已核验的旧输入，不伪造当前版本字段；展示与发现均不构成采用、刷新、模型费用或人工续跑授权。
