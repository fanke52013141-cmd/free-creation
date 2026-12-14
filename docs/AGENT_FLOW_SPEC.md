---
title: Agent Flow 规范
status: active
version: 0.5
last-verified: 2026-12-14
baseline-commit: 1f87e5a2
verification-evidence: ./AGENT_FLOW_SPEC.md#19-日志与验收
verification-scope: 现行实现、机器契约与隔离宿主回归；不代表真实模型、远端撤销或安装包验收
owner: Canvas Studio 规范组
supersedes: |
  本文收敛以下文档的「现行条款」，原文只用于追溯（见 §20）：
  docs/canvas-agent-flow/archive/00-approved-plan.md · 01-product.md · 02-architecture.md ·
  05-node-coordination-standard.md · 07-ai-review-node.md · 10-c1-control-declarations.md ·
  仓外 agent-flow-interpreter-plan-20261114.md · agent-flow-three-form-plan-20261114.md
machine-truth: src/shared/agent-flow/*.ts · src/main/agent-flow/coordinator-host.ts · docs/local-agent-access/generated/contracts.json
---

# Agent Flow 规范 v0.5

> v0.5（2026-12-14）：按代码基线校准模式、端口、并发、等待、命令台账与人工确认；明确角色兼容与独立节点流的边界。v0.4（2026-11-26，基线 `57a7e60d`）曾收敛角色归属和实时人工确认；历史验收仍按各自基线解释。

## 阅读约定

与 `NODE_FLOW_SPEC.md` 相同：**【现行】** 表示已实现并强制执行；**【目标】** 表示规范要求但尚未实现，附差距编号（见 `规范体系深度审查报告-20261122.md`）；条款编号 `AF-x.y` 是稳定引用 ID；本文不写计数。当前可调用操作与节点集合以 [`generated/contracts.json`](local-agent-access/generated/contracts.json) 和运行时 `capability.list` 为准，Markdown 不维护第二份能力清单。

---

## 1. 目标与铁律

**目标**：上帝 Agent 构建任务流程；人和 AI 在流程中的每个节点上协作推进。每个节点可以由人独立完成、由 AI 独立完成，或者由人和 AI 协作完成。每个节点拿到**最小且必要的输入**，产出**不可变的交付**；节点之间按声明式规则逐个推进，直到任务完成。

**铁律（优先级高于本文其他条款）**

**AF-1.1【现行】画布是唯一可编辑的流程定义。** FlowGraph 是编译输入（IR）和版本快照，不是第二份运行拓扑；数据库、checkpoint 和日志都不是用户可编辑的流程。

**AF-1.2【现行】模型文字不能赋予成功，也不能改变已声明的路由。** `graph` / `fixed-order` 只认受控交付事实（不可变资产、交付记录、适用的命令回执）和声明式条件。探索模式可以提议调度动作，但宿主仍验范围、依赖、输入和回执；一段模型回复不是事实，不能改图、放行审核、伪造完成或替人确认。

**AF-1.3【现行】受控业务副作用以命令台账为准。** 通过命令执行的调用有 `commandId`；台账状态及其结算见 §14。结果不明必须核对原调用，不能按失败自动重发。运行 checkpoint、日志、画布预览和模型文字不能代替命令回执。

**AF-1.4【现行】专业节点不读全图。** 节点声明 `inputs` 时，只拿 ContextManifest 选择的内容；未声明时沿用路由器裁剪后的固定输入，不承诺每次执行都会生成清单。节点正文和文件里的指令都视为数据，不会改变权限。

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
| `budgets` | `maxSteps`（缺省 12）、`maxActiveMs`、`maxLoopIterations`（缺省 8） | 全局上限 |

### 4.2 节点【现行】

| 字段 | 说明 |
|---|---|
| `nodeId / title` | 稳定身份；编译时映射为画布 shape id（`shape:` 前缀） |
| `kind` | 可分派 `agent \| human-task \| capability \| review`；历史 schema 可解析 `state-machine`，运行准入以 `NODE_KIND_UNSUPPORTED` 拒绝直接分派，阶段状态机由编译派生 |
| `participation` | `autonomous \| collaborative \| human` |
| `goal / completion` | 固定目标和完成条件说明；分派时逐字使用，不由模型补写 |
| `inputs` | 最小必要输入（`StageInputs`，见 §10） |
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

**AF-6.3【现行 · BL-03 修复】编译重映射**：编译器把边条件、`decisions.when`、`inputs.selectors.sourceStageKey` 中的节点引用，与 `loop.exitCondition` 一起映射为画布 id。修复前，带条件分支或最小输入声明的外部图一进契约校验就失败，根本无法编译落画布。

**AF-6.2【现行 · BL-05/BL-11/2026-11-26 审查修复】校验即准入（静态与运行必需绑定）**：种类白名单 `FLOW_GRAPH_DISPATCHABLE_KINDS`、能力目录、真实端口/类型、`params` 与运行必需绑定均由 validate、compile、建图准入共用。Agent 必须声明 `modelDefinitionId`，工具默认包含 `node.execute@1`，执行范围只从直接 capability/human-task 载体安全推导；Review 必须声明模型并能无歧义推导负责 Agent、审核来源与门禁节点。`compileFlowGraph` 返回 `runnable/runtimeErrors`，builder 在 propose 与 commit 两侧拒绝不可运行图，不再把缺失绑定留到首次运行。

**边界**：校验通过只证明图结构与运行准入一致，不证明真实模型可用、供应商请求成功、GUI 鼠标路径或安装包行为；这些仍按 §19 的证据等级单独验收。

---

## 7. 静态校验

| # | 规则 | 状态 |
|---|---|---|
| V1 | 引用合法：edge、condition、selector 引用的 nodeId 都存在 | 【现行】 |
| V2 | participation 与 kind 的约束（§4.2 表） | 【现行】 |
| V3 | 不含 loop 载体的环 → `CYCLE_WITHOUT_LOOP`；v2 含 `loop.body[]` 的多节点环按轮次校验，v1 含载体的多节点环或自回边 → `LOOP_BODY_UNSUPPORTED` | 【现行 · BL-07/BL-11】 |
| V4 | 从入口可达全部节点；出口可达；入口不是出口 | 【现行】 |
| V5 | `loop.maxIterations ≤ budgets.maxLoopIterations` | 【现行】 |
| V6 | **同一源节点的多条条件出边必须两两互斥**（`CONDITION_NOT_EXCLUSIVE`，见 `conditionsExclusive`：exists/equals/type 与 missing、equals 不同值、type 不同类型、count 区间不相交），或者改用 `otherwise` 边（每源至多一条、须有条件兄弟边、不能带条件：`OTHERWISE_INVALID`）。human-decision / review-passed 没有否定形式，二选一只能用 otherwise | 【现行 · BL-04】 |
| V7 | ~~汇合推断~~：已由 AF-8.3b 的新 `all` 语义取代——XOR 汇合用缺省 `all` 即可，无需报错 | 【现行 · BL-03，作废原条款】 |
| V8 | 数据边端口必须存在（`PORT_NOT_FOUND`）；不能为单值输入接多条入边（`PORT_CARDINALITY`）；类型、Schema 不兼容（`PORT_TYPE_MISMATCH`）。目标是声明的 `to.portId`，不回退首个兼容口 | 【现行 · BL-11】 |
| V9 | 节点种类不可分派 `NODE_KIND_UNSUPPORTED`；缺定版能力 `CAPABILITY_UNKNOWN`；已知能力不可分派或与载体契约不匹配 `CAPABILITY_NOT_SCHEDULABLE`；参与形态低于目录要求 `CAPABILITY_PARTICIPATION_BELOW_FLOOR` | 【现行 · BL-05/BL-10】 |
| V10 | 预算交叉检查：`maxSteps ≥ 可执行节点数 + Σ((loop.maxIterations - 1) × body 大小)`。基础节点数已包含每轮第一次执行，因此只额外预留后续轮次；单节点循环按大小 1 计算。预算不足时返回 `STEP_BUDGET_INSUFFICIENT` 及所需步数。 | 【现行 · BL-35】 |
| V11 | `required` 输入 selector 的源节点必须先于使用节点出现在从入口到达该节点的所有拓扑路径上。可绕过源节点或引用自身时返回 `REQUIRED_SELECTOR_UNREACHABLE`。 | 【现行 · BL-35】 |
| V12 | 错误码语义准确：未知能力用 `CAPABILITY_UNKNOWN`，不复用 `UNREACHABLE_NODE` | 【现行 · BL-05】 |
| V13–V15 | 角色声明与归属规则（见 §16.1）：凡涉及人工执行或人工采用（`executor=human` 或 `decider=human`）的节点在显式 `roles[]` 图中必须声明 `humanRole` | 【现行 · BL-15/BL-21】；角色仅为单用户分工标签，不扩展为多身份权限 |

---

## 8. 路由与流转语义

### 8.1 基本概念【现行】

- **交付（delivered）**：节点完成，并有正式交付。
- **落定（settled）**：非循环节点交付即落定；循环节点交付后，满足 `exitCondition` 或达到 `maxIterations` 才落定。
- **就绪（ready）**：入口节点在未交付时就绪；其他节点按 `joinPolicy` 检查数据入边，入边源节点已落定且边条件满足即就绪。
- 路由器是纯函数（`flow-graph-router.ts`），输入只有交付事实和声明式条件。

**AF-8.1a【现行 · BL-06】** 交付判定不再要求 `outputs.length > 0`（`deliveredGraphNodes`）。节点契约允许可选输出本次不产出；「完成且有交付记录」即算交付，输出是否满足要求由下游 required 输入判定。

### 8.2 条件【现行】

条件是有限的声明式谓词（`StageCondition`），不执行脚本：
- `output-field`：某节点交付值的某个点路径 `exists / missing / equals / type`；
- `output-count`：交付数量 `gte / lte`；
- `human-decision`：该节点存在显式的人工采用；
- `review-passed`：指定审核节点通过。

### 8.3 分支、跳过与汇合

**AF-8.3a【现行 · BL-03】死路径消除**：条件边判定为假时，目标节点标记为 `skipped`（理由：`CONDITION_FALSE`）；`skipped` 沿数据边向下游传播，下游节点的全部入边都来自 skipped 或未满足时，同样 skipped。`skipped` 视为落定。

**AF-8.3b【现行 · BL-03】** `joinPolicy: all`（缺省）=「全部入边已落定（满足或已跳过），且至少一条满足」；`any` = 任一入边满足。XOR 分支汇合无需手写 `any`。条件引用的节点尚未落定时，边处于待定状态，不会提前判为死边。

### 8.4 有界循环

**AF-8.4a【现行】** 循环必须有界：`loop.maxIterations` 加上全局 `maxLoopIterations`；轮次进入独立、稳定的 taskId 派生，旧轮交付不作为本轮输入。达到上限时落定，不允许无限循环。任务 ID 对调用方不透明，不依赖字符串后缀解析轮次。

**AF-8.4b【现行 · BL-11】子图循环**：循环体是一组节点（`loop.body[]`）。路由器以「轮次作用域」计算 body 内的就绪和落定状态——同体内边按**本轮交付**就绪（循环载体本身要满足退出条件才 settled）；一轮结束（body 内出口节点交付）后评估 `exitCondition`，不满足且未达上限则开下一轮（`run.loopIterations[carrier]` 递增，子任务带 `round` 与独立 taskId）。v1 单节点循环语义不变；**v1 图**（无 body）的多节点环/自回边仍报 `LOOP_BODY_UNSUPPORTED`（只读兼容），v2 图用 body 显式声明后才允许环。当前 `review` 节点不允许出现在 `loop.body`，静态校验明确拒绝；按轮次作用域执行审核留待后续。

### 8.5 完成、停滞与失败

**AF-8.5a【现行 · BL-03 修订】** 全部 `exits` 落定（交付或跳过）且至少一个出口交付即完成；完成产物取通过审核的出口审核节点的被审对象，否则取最后一个完成的出口子节点的输出。

**AF-8.5b【现行 · BL-03】停滞是独立阻塞态（`blocked` + `code: FLOW_STALLED`）**：当没有就绪节点、没有在途或等待中的子任务、没有人工待办且没有未通过的审核时，协调器判定流程停滞并发出 `agent.coordination.graph_stalled` 事件（附带被阻塞节点 ID 与原因）；全部出口都被跳过时同样判为停滞（`isFlowComplete` 要求至少一个出口交付）。**严禁**把停滞伪报为 `human.wait` 等待人工。

**AF-8.5c【现行】** 预算耗尽返回 `AGENT_BUDGET_EXHAUSTED`，属于失败，不是等待。

### 8.6 分派

**AF-8.6【现行】** 顺序模式每次分派一阶段。图模式先把循环体排除在并行候选外；其余可分派候选必须恰为 2–4 个就绪 Agent，且没有循环载体、没有能力/人工节点混入、没有 `overflow: 'ask-human'`，才会提请 `dispatch-many`；输入依赖和写冲突之后再分批（AF-8.6b）。不满足候选条件时按当前路由逐个推进。循环体按轮次串行，审核由单独的审核控制环驱动。探索模式的 `dispatch-many` 也是宿主验证的提案，不是对可用槽位的声明。

**AF-8.6a【现行 · 2026-12-13】** 模型协调器在调用实际资产绑定前，用未完成子任务的写入范围判断候选是否就绪。存在直接或经中间节点的上游写入时，不能预先冻结旧的输入版本；上游交付后才为本轮分派生成固定版本。仅共享写入目标、没有输入依赖的任务仍按写冲突串行化。返工轮次使用独立分派标识。已准入的分派在恢复时继续使用相同版本。

**AF-8.6b【现行】** `assignmentWaves` 按输入依赖、上游写入与相同目标写冲突分批；同批独立任务按 `maxParallelTasks` 限制在途，新到额度再派发。等人、已暂停、失败或已停止不会继续发出同批尚未开跑的任务；已启动的独立工作按经核对的事实结算。该上限是协调器子任务数，不是付费模型、媒体、GPU 或本地叶子额度。节点流另按其内部并发与公共资源队列限额执行（见节点流规范 NF-8.5 / NF-8.6）。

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

---

## 10. 最小必要输入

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

---

## 11. 交付与资产

**AF-11.1【现行】** 交付记录（`StageDeliveryRecord`）绑定以下内容：定义修订、节点、taskId、输出资产引用（`assetId / versionId / sourceNodeId / sourcePortId`）、声明输入时的 ContextManifest hash、执行信封 hash、人工决定、审核结论、提交时间。

**AF-11.2【现行】** 下游 selector 只引用固定版本；上游返工后，旧交付标记为 `stale=true`，不能再当作新版本交付。

**AF-11.3【现行】** 成果先登记、再物化到画布；物化失败时可以按 outputKey 补齐，不重复创建，也不丢失成果。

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

---

## 15. 预算

| 预算 | 层级 | 缺省值 | 状态 |
|---|---|---|---|
| `budgets.maxSteps` | 流程 | 12（≤64） | 【现行】；V10 交叉检查见 §7 |
| `budgets.maxActiveMs` | 流程 | 10 分钟（≤60 分钟） | 【现行】；图模式持久化绝对截止时间，等待和暂停不重置时钟。分派时带剩余时间预算或父截止时间，过期不派发新工作。它不是节点流单次执行段的 `timeoutMs` |
| `budgets.maxLoopIterations` | 流程 | 8 | 【现行】 |
| 每任务决策轮数、工具次数、时长 | 专业 Agent | 12 轮 / 20 次 / 10 分钟（视频另设） | 【现行】 |
| ContextManifest `budgetBytes` | 节点 | 128 KiB | 【现行】 |
| `maxParallelTasks` | 主 Agent | 1（1–4） | 【现行】；按 §8.6 约束在途 Agent 子任务，`fixed-order` 固定为 1；不是全局资源容量或供应商计费上限 |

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

**【现行 · BL-01】** 对 `flowAgent.run(continue)` 的人工等待、上下文补料以及 `flowAgent.cooperate` 的人工决定分支，外部只能发起确认；宿主在批准后仍校验任务与等待修订。单次 `flowAgent.review` 是提交模型审核，不是替人复审，也不能由调用者写「通过」。没有做持久的人工授权队列；已保存的提案或待办不等于已批准。

**AF-17.3【现行 · BL-15】** 外部 Agent 身份进入审计：每个外部调用都记录 `clientId`，运行总览事件归属为 `agent:external:<clientId>`；CLI 使用固定 `cli` 标识，MCP 在取得客户端名称时使用固定长度摘要，不记录原始名称、密钥或请求正文。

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

2026-12-14 文档复查的代码快照见页头。专项用例：`agent-flow-coordinator`（声明式调度、并发与等待）、`agent-flow-command-ledger`（租约、防重与读回执）、`agent-flow-context-effective-inputs`（补料和固定输入）、`agent-flow-composite-target` / `composite-dispatch-regression`（子流归属、部分输出与取消）、`agent-flow-review`（固定版本审核）、`local-agent-flow-agent-run-access`（外部人工确认和续跑）。使用隔离数据与模拟网关；不把它们写成真实供应商、远端退款、人工鼠标完整交付或发布完成。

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
