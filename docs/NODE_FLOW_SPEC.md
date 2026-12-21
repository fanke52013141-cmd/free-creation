---
title: 节点流（composite）规范
status: active
version: 1.0
last-verified: 2026-12-14
baseline-commit: 14b91caf
verification-evidence: ./NODE_PROTOCOL_REVIEW_2026_12_14.md
verification-scope: 固定代码树、机器契约与已有回归证据；不是供应商或发布验收
owner: Canvas Studio 规范组
supersedes: NODE_CONTRACT_SPEC.md §8.0（单节点契约见 NODE_CONTRACT_SPEC，组合语义以本文为唯一权威）
machine-truth: src/shared/composite/*.ts · docs/local-agent-access/generated/contracts.json
---
# 节点流（composite）规范 v1.0

## 阅读约定

- **【现行】**：已实现并由代码或测试强制执行的条款。修改时必须同包更新实现、测试和本文。
- **【目标】**：要求或拟议行为尚未达到，按条款 ID 在附录与 [复核证据](./NODE_PROTOCOL_REVIEW_2026_12_14.md) 登记差距，不能宣称已支持。
- **【历史】**：仅说明兼容或追溯，不作为新建、发布或接入的实现方式。同一条款含已实现与待实现部分时分别标明。
- 条款编号 `NF-x.y` 是稳定引用 ID，测试和日志登记可以直接引用。
- 能力、节点类型、操作和错误码的总数以机器契约为准。本文可以列出上限和缺省策略，但不维护手工库存。
- 冲突处理：[节点输入输出契约](../NODE_CONTRACT_SPEC.md) 管单节点，本文管组合协议，[Agent Flow](./AGENT_FLOW_SPEC.md) 管控制、授权与协作。行为偏离约束时登记差距，不能用已存在的错误替代约束；改策略须有明确裁决。

---

## 1. 定位与分层（宪法级）

**NF-1.1【现行】** 节点流是把一组已调通的基础节点（及已发布的节点流），发布成**一个有固定公开契约、可复用、可嵌套的能力单元**。它是工作流模板之外，第二条合法的复合路径。

**NF-1.2【现行】** 节点流内部图是**确定性数据 DAG**：
- 允许：串联、广播并联（一个公开输入映射到多个内部目标）、扇入（多个上游进入 `many` 输入）、嵌套已发布的固定版本节点流。外层画布可使用 `iterate` 逐项调用已发布节点流；
- 禁止：内部环（`CYCLE`）、条件分支、由模型决定的路由、隐藏输出、在节点流里另写执行器。封装范围暂不含 `iterate` 节点（NF-6.5）。

**NF-1.3【现行】** 三层分工固定如下，任何新能力必须先确定落在哪一层：

| 层 | 图性质 | 由谁决定流转 | 典型内容 |
|---|---|---|---|
| 基础节点 | 单一职责 | — | 生图、裁剪、AI 处理、配音 |
| **节点流（本文）** | 确定性数据 DAG | 拓扑序 | 可复用单镜头处理链；需要按列表批处理时由外层画布循环调用 |
| Agent Flow | 控制流图（条件、有界循环、汇合、人工节点） | 声明式路由器（见 AGENT_FLOW_SPEC） | 跨角色、需要人参与、需要审核返工的任务流程 |

**NF-1.4【现行·BL-10】** 节点流进入共享目录（`capability-catalog.ts`）后提供已发布固定版本的能力描述。发现不等于可执行；通过目录及宿主准入后才可在 FlowGraph 中以 `capabilityRef: { kind: 'composite', id, version }` 引用（见 §13）。

---

## 2. 术语

| 术语 | 含义 |
|---|---|
| manifest | 节点流的完整契约快照：公开端口、内部图、端口快照、依赖、执行策略 |
| 草稿（draft） | 可编辑的 manifest，带 `revision` 做乐观并发 |
| 版本（version） | 已发布的不可变 manifest，带 `contentHash`（SHA-256） |
| 实例（instance） | 画布上一个 `composite` 节点，绑定某个固定版本 |
| 公开输入 / 公开输出 | 实例对外端口；实例端口 ID = `in-<公开 id>` / `out-<公开 id>` |
| 内部目标 / 内部来源 | 公开端口映射到的内部节点端口 `{nodeId, portId}` |
| 运行语义版本（runtimeVersion） | 决定输入接入方式和输出收集方式，详见 §7 |

---

## 3. 生命周期

```
草稿(revision) ──validate──▶ 发布(version + contentHash，不可变)
                                  │
                ┌─────────────────┼──────────────────────┐
                ▼                 ▼                      ▼
        画布实例(固定引用)    被其他节点流嵌套引用    headless 执行
                │
          升级预检 → 升级应用
                │
        归档（保留版本） / 物理删除（引用检查）
```

**NF-3.1【现行】草稿**：保存时可以携带 `expectedRevision`，与当前草稿不一致就返回 `DRAFT_REVISION_CONFLICT`，并保留现有草稿。
- **NF-3.1a【目标】** 外部入口（CLI/MCP）保存草稿时**必须**携带 `expectedRevision`；只有 GUI 的首次创建允许省略（现行允许任何入口省略，等同覆盖保存）。

**NF-3.2【现行】发布**：发布必须通过 §6 的完整校验，失败返回 `PUBLISH_INVALID` 并附带结构化 issues。同一版本号、同一规范化摘要幂等返回；同号异文返回 `VERSION_IMMUTABLE`；新增版本必须递增，否则返回 `VERSION_NOT_NEWER`。传入草稿修订时，仍须先通过修订校验。
  发布使用同一份规范化 JSON 作摘要和存储。新版本与物理删除共用 SQLite 写事务，在提交前原子检查固定版本与引用；没有可信快照不得按无引用删除。纯草稿按 ID 读取，不进入已发布目录；更新草稿不改已发布展示信息。

**NF-3.3【现行】固定版本实例**：新建用 `props.config` 保存 `{capabilityId, version, contentHash}`，后续发布不会自动迁移既有实例。`meta.compositeManifest` 可供显示及端口投影缓存，但固定引用的执行身份来自仓库并核对摘要，缓存不能越过身份检查。

- **NF-3.3a【现行与兼容目标】** 旧的 `{ref:{…}}` 包装引用、缺摘要的固定引用、`{manifest:…}` 历史内嵌，以及配置为空/空对象时的历史元数据快照，按共享解码器读取。显式引用无效不得回落到缓存或更高版本。新流程不写内嵌；NF-10.1 的旧数据再发布兼容不等于新建方式。嵌套准入报 `COMPOSITE_REF_NOT_RESOLVED`；画布顶层坏引用目前在输入阶段阻断，统一所有入口的结构化引用错误仍是【目标】。

**NF-3.4【现行】撤出节点流库有三种动作**：软归档仅改变列表可见性，不删除版本或改变实例；普通物理删除须在提交前检查所有本地项目与已发布的嵌套引用；拆分归档见 NF-3.4b。引用影响报告 `CompositeReferenceReport` 是读操作，不是删除权限。不能读取可信状态时，不得把未知当作无引用。

- **NF-3.4a【现行】** 存在画布实例或固定嵌套引用时，物理删除报 `CAPABILITY_IN_USE`；仍可归档，旧版依赖继续解析。
- **NF-3.4b【现行兼容边界·2026-12-02 用户确认】跨项目拆分并移出库**：GUI 使用 `composite.delete` 的 `unpack: true`，CLI/MCP 共用预检与提交。先展示项目/实例数；按实例固定版本在原位置附近恢复内部图，保留相对布局、配置、固定值、多值顺序，回接公开输入目标和公开输出来源；成功保存全部项目后才归档。历史运行及子流先前固定使用的版本保留。
  - 持久计划按项目加锁、检查修订、更新项目与画布快照；有未落盘修改、项目不可读、固定版本/素材不可解析、不可安全复现的旧格式、嵌套图或人工等待时明示拒绝，不能只转换一部分就归档。
  - 隔离的双项目中断验收覆盖首份写入后、归档提交前、提交后标记清理的退出点；重开核对并重试不重复拆分。此证据不外推到任意磁盘故障、所有旧格式或真实发布。

---

## 4. Manifest 契约

**NF-4.1【现行】** manifest 字段如下（`src/shared/composite/manifest.ts`，zod strict）：

| 字段 | 约束 | 说明 |
|---|---|---|
| `schemaVersion` | 字面量 1 | manifest 结构版本 |
| `runtimeVersion` | 1 \| 2，缺省 1 | 运行语义版本，详见 §7；新发布必须写 2 |
| `capabilityId` | `[a-zA-Z0-9][a-zA-Z0-9._-]*` | 稳定能力 ID，发布后不能改名 |
| `version` | `major.minor`（历史 `major.minor.0` 仍可读取） | 详见 §11 |
| `name / description / tags` | 展示用 | 不参与语义 |
| `inputs[]` | 见 §5 | 公开输入，每个带 `targets[]`（≥1） |
| `outputs[]` | ≥1，见 §5 | 公开输出，每个带唯一 `source` |
| `graph.nodes[]` | `nodeType`、固定 `contractVersion`、端口快照 `ports[]`、可选 `mediaRefs[]` | 快照保留映射事实；发布和 v2 准入仍须核对实际可执行的固定版契约 |
| `graph.edges[]` | `{from, to, order?}` | 只有数据边；`order` 持久化扇入，缺省供历史读取 |
| `dependencies[]` | `kind: node \| capability \| media \| model` | 详见 §10 |
| `executionPolicy` | `timeoutMs`、`maxDepth`、`maxExpandedNodes` / `maxExpandedEdges`、`waitForInput`、`requiresManualGate`、`onBranchFailure`、`maxConcurrency` | 见 §8–§10；`waitForInput` 不等同公开输入待办 |
| `contentHash` | 发布记录和引用的完整性摘要 | 持久化 JSON 的规范化表示（键排序、排除摘要字段自身）的 SHA-256；展示名称不驱动执行，但仍属于快照 |

**NF-4.2【现行】** 内部节点 ID 在保存时生成，发布后不能修改；数组下标不能作为长期身份。

**NF-4.3【现行】依赖锁定**：内部图里每一种 `nodeType@contractVersion`，都必须在 `dependencies` 中以 `kind: node` 登记，否则报 `DEPENDENCY_MISSING`。目的是防止注册表升级后，同一版本的节点流静默换用新的节点实现。

**NF-4.4【现行·BL-13】** 新发布禁止公开内联自由格式 `schema`（`INLINE_SCHEMA_REMOVED`）。公开和内部 JSON 端口须引用已注册的 `schemaRef {id, version}`。核对节点契约版本、配置解析的动态端口和快照，防止未知端口、错误方向、Schema、类型、过宽基数或缺少真实必填输入；不能把迭代/机位伪装成 JSON。
- 【历史】不改写既有快照或摘要；v1/v2 分开处理。隔离执行器可对完全没有 `ports` 的历史 v2 快照从同一固定契约恢复校验，不能把显式错误快照或缺席的旧契约改成当前新版。
- 【目标】历史缺快照的公开入口兼容一致。公开 headless 执行前还做持久化结构/边界校验，对缺少映射端口快照的历史数据可能先拒绝（见复核记录）；不能因隔离执行正例就承诺所有入口兼容。

---

## 5. 公开边界

**NF-5.1【现行·2026-11-30 用户裁决】常量在流内，变量在流外；公开输入显式确认**（取代 2026-11-11 / 11-13 的「自动推导、不提供手动挑选」）。规则真值在 `src/shared/composite/input-plan.ts`（纯函数，三入口共用）：
1. **公开输入以显式定义为真值**（`manifest.inputs`）。GUI 在保存阶段显式确认：首次封装使用「保存节点」，已有节点流使用「保存节点流」；CLI / MCP 一直以显式 `manifest.inputs` 为真值，不另写推导。
2. **选区内的源素材卡**（image / audio / video-asset / file / text）逐张选择「作为外部输入（剥离）」或「固定内置（常量）」。推荐默认：资产源与空文本 → 外部输入；非空文本 → 固定内置。剥离后该卡不进内部图，其出边目标由一个公开输入接管（`required: true`）；多张剥离源连入同一个 `many` 口时合并为一个多值输入。
3. **跨界连线**（选区外 → 选区内）的目标口必须公开、不可取消；`required` 继承目标端口。端口缺失或类型不支持时阻断封装。
4. **可选端口**默认不公开；用户勾选后才公开，`required` 继承端口。必填且无固定来源的端口在保存阶段标为需要运行时提供。
5. 只有所有必填端口已有固定值或内部来源、且没有选择其它公开变量时，才可保存为 **0 公开输入**。只框选处理卡不等于自动满足必填；缺有效来源的端口必须在保存面板明确处理。
6. 用户可覆盖每条输入的 `label` / `required` / 基数（仅目标全为 `many` 时可切 `many`）/ `defaultValue`（text / markdown / json）。
7. 保存只**清理失效 target**（节点或端口缺失、类型不兼容、many → one、单值口被内部线占用），不再按内部图追加推导，也不注入默认正文。
8. **GUI 保存的公开输出仍自动推导**（汇节点主输出，类型优先级 `image > video > audio > file > text > markdown > json > any`）并保留既有 ID。
9. **剥离阻断**（只能固定内置并显示原因）：剥离后图为空；源卡连着选区外；下游端口缺失 / 不支持；出边类型不一致。

混合扇入须保留每条原边和顺序。不同广播目标共用一个输入口时，不能将来源合并后广播；文本可保留空中继承接新的公开输入，原出边不变。非文本无法无损合并时，保留已具备的固定素材并展示提示；无可用固定素材或同一公开输入被固定入线分成非连续两段时，保存明确拒绝。公开输入每个 `targets[]` 可各设 `afterInternal`：插在该目标口前 N 条固定入线之后，N=0 即最前；公开值保持一个连续区段及调用顺序。不得超过该口固定入线数；超出拒绝发布。执行、编辑重开与拆分同序；没有该字段的历史快照按旧顺序，旧严格读取器不能读取包含该新增字段的快照。此字段不是内部边属性，也不是公开输出 source 属性。

**NF-5.2【现行】** 实例端口 ID 固定为 `in-<公开输入 id>` 和 `out-<公开输出 id>`。

**NF-5.3【现行·2026-11-26 冻结】键约定（三入口必须一致）**：
- 画布连线、`outputPorts`、升级预检、`run.resubmit` 一律使用**带前缀**的实例端口 ID（`in-<公开输入id>` / `out-<公开输出id>`）；
- 新 headless 输入键一律 `in-<id>`，不可因默认值忽略明确提交的错误键。公开 `outputs`、`outputValues`、核查用的 `partialOutputs` 和 `resubmit` 使用 `out-<id>`。旧台账裸键在读取/恢复层归一化，不代表新调用可使用裸键。

**NF-5.4【现行】** GUI 首次封装/保存编辑时在面板确认公开输入；预览后取消不写草稿、不删除源卡。GUI 不提供任意内部输出挑选器，按汇节点主输出及优先级导出，人工节点只按已声明的交付类型选择。外部入口使用显式 `manifest.inputs / outputs`，可同时映射多个合法输出，不套用 GUI 默认推导，但须通过相同 §6 校验。缺失的可选产物不能因选中候选口而伪造。

---

## 6. 内部图校验（发布门禁）

发布/预览共用 `validateCompositePublication` 和仓库固定版本解析器；无仓库的静态解析与 CI 夹具只能证明本图与已知引用，不代表完成发布准入。候选校验与最终持久化分别处理结构与事务完整性。

**NF-6.1【现行】结构**：内部节点 ID 唯一；边引用的节点存在；端口存在且方向为 `out → in`；没有重复边；单值（`one`）输入端口最多一条内部入边（`PORT_CARDINALITY`）；DAG（`CYCLE`）。

**NF-6.2【现行】必填满足**：每个必填内部输入端口，必须满足以下之一：有内部入边；被公开输入绑定；节点契约认可的固定输入（文本节点非空正文满足 `in-text`；带 `mediaRefs` 的资产节点满足媒体输入）。否则报 `REQUIRED_INPUT_UNBOUND`。
- **NF-6.2a【现行·BL-13】** 图片、视频和音频固定输入按端口类型匹配 `mediaRefs[].mime`。文件端口可接受任意文件 MIME。

**NF-6.3【现行】公开映射**：公开输入必须映射到存在的输入端口，同一个内部目标不能被两个公开输入占用（`INPUT_DUPLICATE_TARGET`），JSON 公开输入必须有 `schemaRef`；**单值输入口已有内部入线时不能再绑定公开输入**（`PORT_CARDINALITY`，保存时自动移除该 target 并提示）；公开输出必须来自存在的输出端口，类型匹配（`OUTPUT_TYPE_MISMATCH`），多值来源不能声明为单值公开输出。

**NF-6.4【现行·BL-12】端口兼容判定共用** `portPairCompatible`。节点流内部边、公开映射、画布连线和 FlowGraph 数据边采用相同的方向性类型与 Schema 规则。节点流发布还检查映射基数。

**NF-6.5【现行·BL-12】节点流封装的端口范围**：含 `iteration` 或 `camera` 端口的节点暂不支持封装为节点流。封装、发布与 v2 运行准入按实际节点契约指出端口，不接受误标或省略迭代/机位来伪装可执行。外层循环调子流不放宽此限制；历史 v1 兼容不是新功能承诺。

**NF-6.6【现行·BL-13】JSON Schema 兼容**：内部数据边和公开端口映射按 `NODE_CONTRACT_SPEC §5` 第 4 步比较 `schemaRef`。新发布只接受 Schema 引用。已发布快照保留历史字段以维持版本摘要。

**NF-6.7【现行】预算（发布期）**：按 `graph.nodes` 中每个真实节点流调用实例递归检查固定版本依赖、环、最大深度，以及展开节点和连线总量（NF-10.2）。`dependencies` 是版本索引，不是实例计数；其去重不会改变预算。


**NF-6.8【目标·前置覆盖差距】** 组合不能削弱单节点的组级输入规则。声明在实际 `PortDecl.exclusiveGroup` 的二选一（如声音调整、语音转字幕）目前仍由内部节点在执行时校验；快照和发布门禁尚不完整表达组级约束。不能将结构可发布理解为组合已满足组约束。待补静态可判定的互斥/必选与运行输入预检，并以无效分支不得派发已知无效任务作回归。


---

## 7. 运行语义

### 7.1 运行语义版本

**NF-7.1【现行】** `runtimeVersion` 决定以下两件事：

| | 1（历史，缺省） | 2（新发布必须使用） |
|---|---|---|
| 外部文本输入 | 直接替换文本节点正文 | 作为**虚拟上游**接入 `in-text`，沿用普通文本节点的合并和投影规则 |
| 公开输出 | 只收集首个媒体结果（多个媒体输出共享同一份） | 按每个公开输出的映射分别收集，支持文本和 JSON |

**NF-7.2【现行】** 已发布的历史版本不写这个字段，继续按 1 运行。`runtimeVersion` 是加性字段，`schemaVersion` 保持 1。

### 7.2 输入接入

**NF-7.3【现行】** v2 公开输入的数据包按 `targets[]` 生成虚拟上游与真实连线，不改写内部正文。一个值可广播给多个目标；多值端口逐包保序，混有内部入边时按各目标的 `afterInternal` 排序。无调用值才用合法默认值；文本默认必须是非空字面量，JSON 默认必须是符合 Schema 的真实 JSON。不能用默认值掩盖错误输入，也不能给公开输出设置默认产物。

**NF-7.4【现行】输入错误（phase=input）**：
- `INPUT_REQUIRED`：必填且没有 `defaultValue`、没有收到值；
- `INPUT_VALUE_INVALID`：单值口收到多份值、JSON 值不满足公开 Schema、或默认值不是合法字面量；
- `INPUT_TYPE_UNSUPPORTED`：值的种类与声明类型不符，或者该种类暂不支持接入。
- `INPUT_PORT_UNKNOWN`：端口须用完整 `in-<id>`。裸 ID 不作为输入，也不能成功回落默认值。

**NF-7.5【现行·BL-13】必填输入在运行前预检**：画布、headless 和 Agent Flow 调度必须在任何内部节点执行前完成输入检查。画布补输入表单在必填值缺失时禁用开始。直接执行缺少必填值时返回 `INPUT_REQUIRED`。

### 7.3 执行

**NF-7.6【现行】** 内部节点继续使用公共 executor、模型和媒体服务以及运行台账，不得另写执行器；内部运行记录可以追溯到父节点流调用和固定版本；嵌套子流关联真实父组合运行 ID，不使用临时节点执行 ID；由已准入 Agent Flow 命令发起的外层流可关联该命令运行，普通独立画布或 headless 根运行不造父链。按对应账本区分父组合和父命令。

**NF-7.7【现行·BL-00】确定性**：同一版本、同一输入与固定素材，对声明为确定性的本地转换，重复运行的稳定结果内容必须逐字节一致；不得比较运行 ID、时间戳或新分配的资产 ID 来伪造差异或相同。外部模型内容不保证一致，但类型、Schema 和来源仍必须验证。`test/node-flow-e2e-composition.test.ts` 覆盖确定性组合，真实媒体的内容比较需要同源文件证据。

### 7.4 输出收集与投影

**NF-7.8【现行】** 按公开输出映射读取本次运行结果（`collectCompositeOutputs`）：
- 必填输出缺失 → `REQUIRED_OUTPUT_MISSING`（phase=output，附带内部 nodeId.portId）；
- 可选输出缺失 → 正常结果，该端口本次不投影；
- 类型不符 → `OUTPUT_TYPE_MISMATCH`；
- JSON 数据不符合公开输出的 Schema → `OUTPUT_VALUE_INVALID`，在写完成台账或产物前拒绝该值。

**NF-7.9【现行】投影只认本次成功**：v2 只读取当前有效成功运行的 `meta.nodeExtra` 映射，不从失败、取消、等待、过期或未执行分支补拿旧产物。按 NF-8.4 明确的部分完成只交付已校验的本次输出；失败运行的 `partialOutputs` 仅供台账核查，不能接入下游。

**NF-7.10【现行】** 媒体输出遵守 [节点契约 §11](../NODE_CONTRACT_SPEC.md#11-节点身份与产物不变式强制)：画布中的媒体产物由独立资产节点承载；headless 交付已登记的媒体引用，不创建画布节点。实例属性不回写产物自己的 `mediaId/mediaPath`。

### 7.5 错误定位

**NF-7.11【现行】** 结构化失败用稳定 `code`、`phase`（input/step/output/runtime），适用时附 `publicPortId`、`nodeId`、`portId`；台账对应 `failurePublicPortId`、`failureNodeId`、`failurePortId`。公开诊断 ID 指 manifest 的 ID，不能拿来替换调用键的前缀规则。故障定位沿用安全摘要，不将输入输出正文、凭据或原始供应商异常写入诊断。人工等待与取消是独立事实，不伪装为普通输入错误。

---

## 8. 串联与并联语义

**NF-8.1【现行】串联**：沿内部数据边按拓扑序执行，每一步输出按节点契约投影，供下游消费。

**NF-8.2【现行】广播并联**：一个公开输入的多个 `targets` 各自获得同一份值；分支之间互不读取彼此的中间状态。

**NF-8.3【现行】扇入**：多条边进入 `many` 输入时，按**连线记录顺序**排列（文本 `\n$$$\n` 合并，JSON 和媒体组成有序数组；不压平单包 JSON 自带的数组）。
- **NF-8.3a【现行·BL-33，2026-11-25】** 扇入顺序必须在 GUI 上**可见、可调整**（节点流编辑页选中节点后的「扇入顺序」↑/↓），并持久化为边的 `order` 字段（画布 `connectOrder` → manifest `order`），不能隐式依赖创建时间。

**NF-8.4【现行·F5 / BL-33，2026-11-25】分支失败策略**：`executionPolicy.onBranchFailure: 'fail-fast' | 'continue'`，缺省为 `fail-fast`。
- `fail-fast`：任一内部节点失败，停止认领，撤回仍在等资源额度的已认领步骤；已取得额度但未调用服务的步骤，在真正发送之前再次检查是否仍可派发。已经发出的请求保留原结算，不强杀；整体返回 failed。嵌套子流一旦确认必定失败，应让父级的 fail-fast 闸门及时阻止尚未发送的兄弟任务；子流只有可选损失且能部分完成时，不提前停父级。
- `continue`：失败分支的依赖下游不执行；其他独立分支继续。所有必填公开输出均有效、至少有 1 个真正在本次产生的公开输出、且本次没有未满足的人工等待时，允许 completed，台账同时标注 `partial: true`、`PARTIAL_BRANCH_FAILURE` 和失败步骤。缺必填、没有可用结果、仍有人工等待时不记部分完成；已核实的独立结果仅在失败台账的 `partialOutputs` 中供核查，不能进入画布下游。这一规则适用于 runtimeVersion 2，历史语义 1 不变。失败或取消的节点进入本次运行的认领终态，**同一节点在同一运行内最多认领一次**，不得在下一轮被重复执行。

**NF-8.5【现行·BL-33，2026-11-25】内部并发**：`executionPolicy.maxConcurrency`（1–4，缺省 1）。并发只发生在无依赖关系的就绪节点之间，结果聚合顺序与并发无关。节点的上游可以有已满足依赖，但相互依赖的步骤不可同批越过拓扑。每份子流有自身并发上限，整棵树仍受公共资源队列限制。人工等待账本每个运行只跟踪一个未满足请求，因此每批最多认领一个尚未提交的 `human-task`；已满足的人工提交与普通节点仍可并发。

**NF-8.6【现行】调度与结算**：组合父只持有带项目归属的防重身份，不占用子任务所需的本地资源配额；每个叶子仍按其资源类型受限，如线上识别走模型总额度、静音裁剪走媒体额度、本地识别走本地额度。停止向本次调用的所有嵌套任务传播，清退未启动的任务；已发出的请求需核对回执，不能把本地取消视为远端已撤销。对话请求取消最多保留 3 秒本地槽位等待任务 ID 和本地撤销回执，超出即释放槽位；迟到的 ID 仍仅向旧任务请求一次撤销，无法据此确认远端是否停止。

- CLI/MCP `composite.execute`、`composite.run.retry` 在桌面应答前原子占用运行记录及根重试名额。兼容既有握手字段 `status: running`；查询以 `composite.execute.wait` 或 `composite.run.get` 持久态为准，worker 领取前可见 `accepted`。桌面仅在台账确认领取执行代后回执受理，不等待全部步骤完成；worker 未确认领取时，按执行代清理未启动的记录，不调模型。同端口多值按原序存储与恢复，单值仍兼容原格式。预留运行、重试名额和外部幂等凭证中的可查身份同事务提交；若外层确认或凭证写回失联，unknown 回执及同键查询的 `error.taskId` 指向原运行，不自动重派发。
- 选中尚未满足的人工分支后停止领取后续批次，已领的兄弟先确认检查点并结算。v2 已发布固定版本的 `continue` 特例：只有已明确结算的失败，且这些节点及其下游既不提供必填公开输出、也不供应当前人工节点时，才可保留独立人工等待，台账标记 `OPTIONAL_BRANCH_WAIT`，不交付输出。等待修订满足后，同运行恢复原输入、回放已完成检查点、屏蔽所有已失败节点及后代，不重做模型请求。取消、回执不明、可能已提交但无确切结果、版本不匹配、失败影响必填交付时，不得降级为该等待。恢复后仍须独立验齐必填输出才可部分完成。其他场景确认没有阻断失败后才公开 `waiting-input`。续跑按最新已满足的等待修订领取新执行代，旧代不能覆盖步骤、检查点或终态。重启后可核实的续跑直接从 `interrupted/HOST_RESTARTED` 按固定版本与等待修订领取新执行代；拒绝续跑不改变原状态或中断原因。历史等待带未核对步骤仍标记 `interrupted`，不得自动重放。
- 创建、步骤准入、检查点、等待和终态均要求台账确认。回执丢失只用运行/执行代/步骤身份读回核对，明确拒绝不能当作丢回执重写，不能借恢复重复产生外部效果。不能确认已完成时反馈未确认并保留可核对状态。
- `executionPolicy.timeoutMs` 是每次领取执行代后的本地活动时限；人工停等不占用下一段时限，嵌套取自身和祖先的较早截止。到期不再准入新步骤，已进入执行器的步骤自然结算（不强行撤回远端请求），保存可核对检查点后返回 `COMPOSITE_TIMEOUT`；这不是远端取消保证。它与外部 `composite.execute.wait.timeoutMs` 的查询预算互不影响。

---

## 9. 缺席、跳过与等待

**NF-9.1【现行·BL-14】三种「无值」沿数据边传播**：

| 缺席原因 | 含义 | 下游行为 |
|---|---|---|
| `optional-not-produced` | 上游成功，但本次没有产出该可选输出 | 下游按「未连接」处理（使用固定值或默认值） |
| `skipped` | 上游被跳过（如可选输入为空、循环体为空） | 下游如果有**必填**输入依赖它，自身也 skipped；全部可选则照常执行 |
| `not-run` | 上游尚未运行或已过期 | 不允许执行，提示先运行上游 |

**NF-9.2【现行】等人工任务**：内部受支持的 `human-task` 暂停读写在运行账本中，可用 `composite.run.submitHuman` 提交，再以 `composite.run.resume` 继续。外部人工提交必须经桌面确认并核对当前等待修订。卡片可处于“等待”而没有下游产物，不能把等待当成普通跳过、成功或已提交。

- **NF-9.2a【现行与目标】** 公共读操作可见 `waitingFor: { internalNodeId, reason, revision, state, outputType?, portId? }`，不投影待交值。重开后仅在验证固定版本、已满足修订和检查点后续跑，禁止重做已确认步骤。`waitForInput` 目前用于能力参与形态，不是任意公开输入动态等待的开关；运行前缺公开必填输入仍报 `INPUT_REQUIRED`。以公开端口为单位的运行中补输入仍为【目标】。
- 父 Agent Flow 停止或作废阶段时，按所属命令与项目撤回该子运行待办。旧确认落盘前再次核对归属、运行状态及修订，不能把旧授权转给新等待或新终态。

**NF-9.3【现行】人工门**：内部节点包含人工发布或审核时，必须设置 `executionPolicy.requiresManualGate: true`，并在能力描述中展示。
- **NF-9.3a【现行·BL-33，2026-11-25】** 封装/保存可以从实际图设置标记；发布校验独立推断是否需要，缺标记报 `MANUAL_GATE_UNDECLARED`，不是校验器自动替作者改写 manifest。带人工门不保证全部人工路径可被嵌套或由 Agent 自动执行；见 NF-6.5、NF-10.4。

---

## 10. 嵌套与运行期预算

**NF-10.1【现行】** 嵌套使用已发布固定版本，读取后校验身份和摘要（历史固定引用允许不带摘要）。新发布中直接嵌入的旧格式快照须与其库内同 ID、同版本内容一致；运行已经保存的历史内嵌快照保持只读兼容，不以库中另一个快照替换。运行时同一 `capabilityId` 再次进入调用链即判定为递归（`RECURSIVE_COMPOSITE`）。

**NF-10.2【现行 · BL-08】发布期与运行期使用相同展开预算**：`src/shared/composite/budget.ts` 是未声明预算项的唯一缺省来源（8 层 / 200 展开节点 / 1500 展开连线）；现有封装入口可保留更严格的显式预算。根按**整棵实际调用树**累加节点数和连线数；每个内层版本同时只按它自己的**子树**校验自己的上限，不把外层祖先计入。深度从当前子树根算第 1 层。每个调用占用一个外层节点，内部节点和 `graph.edges` 随每个调用实例分别计入；同一子流引用多次不能合并扣减。临时虚拟输入连线不计入。等于上限合法，大于上限拒绝。

**NF-10.3【现行】** 运行准入在任何内部步骤开始前完整解析上述依赖闭包。固定版本不存在、读取失败、配置无效或摘要不符时返回 `COMPOSITE_REF_NOT_RESOLVED`（input 阶段）；递归、深度和展开预算失败分别返回 `RECURSIVE_COMPOSITE`、`DEPTH_EXCEEDED`、`EXPANSION_BUDGET_EXCEEDED`（runtime 阶段）。固定依赖与其 v2 执行契约均在首步前核验；不兼容快照保留记录但不得用新版实现悄悄执行。本执行代内缓存经核验的不可变快照供所有子调用复用；缓存不跨独立运行或重新领取执行代，也不减少实际执行次数。修复前误发布的超预算版本记录保持不变，但不会继续执行或发起计费请求。

**NF-10.4【现行·2026-11-26 安全边界】** 在逐层暂停与恢复协议落地前，节点流不得把包含人工门的另一节点流嵌套在内。发布校验与运行准入共用递归检查，覆盖固定版本引用、旧内嵌快照及缺少 `requiresManualGate` 传播标记的历史记录，命中时明确返回 `NESTED_MANUAL_GATE_UNSUPPORTED`，不得把内层人工等待当作普通 `skipped` 而错误失败或提前完成。人工任务放在当前最外层节点流仍受支持。

---

## 11. 版本、升级与兼容

**NF-11.1【现行】** 新版须前进、既有快照不可原地改写；等摘要重发按 NF-3.2 幂等返回。新发布使用 `major.minor`，仅历史 `major.minor.0` 三段格式可读取，不能把任意三段号当作有效版本。

**NF-11.2【现行 · BL-34】发布版本规则**：仓储按同一能力的已发布基线比较公开契约。新增可选输入、增加输出或保持公开契约的内部调整可用 minor；删公开端口、改类型/Schema/基数/必填性、新增必填输入须提升 major，即使当前没有实例连线。初版和修改版仍要通过正常发布门禁，不允许原地覆盖。**发布版本合法**与**某个实例可升级**是两件事；后者按 NF-11.3 使用该实例的实际连接数据。

**NF-11.3【现行】升级预检**（`planCompositeUpgrade`）结合外层实际连线判定以下变化是否阻断：

| 变化 | 端口已连线 | 端口未连线 |
|---|---|---|
| 公开端口被移除 | 阻断 | 兼容 |
| 类型、Schema、基数变化 | 阻断 | 兼容（记录在影响清单中） |
| 新增**必填**输入 | 本项没有既有连线，不适用 | 阻断；当前预检不因默认值自动豁免 |
| 既有端口的必填性变化 | 记录在影响清单中，不单凭此项阻断应用 | 同左；下一次仍须通过新契约运行预检 |

**NF-11.4【现行】** 升级预检和升级应用三入口一致（`composite.upgrade.preview / apply`）；阻断项定位到具体的外层节点和边。

**NF-11.5【现行 · BL-34】** 桌面升级应用占**单个撤销步**，保存失败时回滚画布变更。升级不会自动重跑任务。GUI 与 Agent 同源置旧版输出为过期，保留历史记录及已物化资产，保留兼容连线。本轮下游不得把旧值或上次成功当作新版结果；需先显式运行升级后的实例。

---

## 12. 副作用、计费与外部调用

**NF-12.1【现行·BL-00】** headless `composite.execute` 可能执行流内付费模型或联网节点，调用时必须显式传入计费确认 `confirmCost: true`；未确认时在启动任何内部节点前拒绝并返回 `COST_CONFIRM_REQUIRED`。

**NF-12.2【目标】** 能力描述（`composite.get`、`capability.list`）统一展示由执行图和可解析的固定依赖派生的 `cost: none | possible | certain` 和 `network: none | required`（Agent Flow 目录已按实际内部图和固定子流保守汇总；未知/异常依赖不得当作免费离线；通用 `composite.get` 字段对齐留作后续增强）。

**NF-12.3【现行】** 只有在安全前置失败或有明确未受理证据时，才可依能力自己的策略重试。提交成功、受理未知、网络断开或缺少可核对回执不能被误判为未提交；应按原任务和运行台账核对，不自动新发。单节点的明确限流退避、原任务轮询与节点流整次重试是不同动作（见 [单节点契约 §4.5](../NODE_CONTRACT_SPEC.md#45-ai-节点的失败重试w1)）。
- **NF-12.3a【部分现行 · BL-36】** image-gen 的单次网关调用合并提交、取回和保存，执行器不会自动重发。视频由主进程对明确限流拒绝退避重试，执行器不会重放提交。循环项发起可能计费的媒体请求后，停止整项自动重试。节点流账本对可能产生副作用且已进入执行的旧运行要求先核对交付；重试只直接放行执行前输入失败或白名单内的本地节点流。

---

## 13. 作为 Agent Flow 能力（跨层接口）

**NF-13.1【现行·BL-10】发布即注册能力**：目录从能读取的已发布固定版本生成描述；有描述不表示该版可调度，坏固定引用或超预算等预检失败须给出 `agentSchedulable: false` 及原因，运行仍要独立核对：

```jsonc
{
  "capabilityRef": { "kind": "composite", "id": "<capabilityId>", "version": "<version>" },
  "inputs":  [ /* 公开输入：in-<id>、type、required、cardinality、schemaRef */ ],
  "outputs": [ /* 公开输出：out-<id>、... */ ],
  "participation": "autonomous | collaborative | human",   // 由 NF-13.2 推导
  "cost": "none | possible | certain",                       // NF-12.2
  "network": "none | required",
  "agentSchedulable": true | false, "reason": "..."
}
```

**NF-13.2【现行·BL-10】参与形态推导**：
- 实际内部人工门、`requiresManualGate` 或 `waitForInput` 为 true → 至少为 `collaborative`；
- 否则为 `autonomous`。
- 这个推导值是**下限**：FlowGraph 可以声明更高的人工参与度，但不能更低。

**NF-13.3【现行·BL-10】** FlowGraph 的编译载体和能力选择读取共享描述，不重新硬编码旧的能力白名单。MCP 工具列表和声明来自静态 OperationSpec；目录提供固定版本发现与合同，不为每个版本注册一个独立工具。实际控制、授权和持久交付以 Agent Flow 规范及宿主准入为准。

**NF-13.4【目标】** 节点流在 Agent Flow 中执行时：最小输入来自 Agent Flow 的 ContextManifest，经公开输入接入；交付为公开输出对应的**不可变资产版本**；内部失败通过 `failureNodeId/failurePortId` 透传给 Agent Flow 的运行总览。（BL-10 已打通编译/运行准入/交付与 `failureNodeId` 透传；最小输入编制与真实端口校验随 BL-11/12 推进。）

---

## 14. 三入口与外部操作

**NF-14.1【现行】** 节点流操作属于 `composite.*` 操作族，覆盖：发现（search/get/version.list/references）、草稿（draft.get/draft.save）、校验与发布（validate/publish）、升级（upgrade.preview/apply）、归档与删除、执行（execute/execute.wait）、运行管理（run.get/list/retry/submitHuman/resume/resubmit）。**完整清单与 Schema 以 `contracts.json` 为准**，本文不维护清单。

**NF-14.2【现行】** 三入口共用同一份业务实现和同一组稳定错误码；IPC 与 Agent 接入只映射 code，不解析中文 message。

**NF-14.3【现行 · BL-37】** 每个操作在 OperationSpec 中逐项声明 `idempotent`、`destructive`、`cost`。MCP 从声明派生标准注解，在工具说明中提示可能产生的费用。能力目录同时返回机器可读的三个字段。请求级幂等键仍适用于写入请求。

---

## 15. 错误码目录

> 下表是代表性诊断，不作完整枚举。发布 issues 的机器入口是 `validate.ts`、`node-snapshot.ts`，运行见 `runtime.ts`／`expansion.ts`、执行器、运行台账与公开 OperationSpec。

| 阶段 | 代表性稳定码 | 说明 |
|---|---|---|
| 发布/草稿 | `VERSION_IMMUTABLE`、`VERSION_NOT_NEWER`、`DRAFT_REVISION_CONFLICT`、`PUBLISH_INVALID`、`MAJOR_VERSION_REQUIRED` | 区分修订冲突、发布契约与版本策略 |
| 发布校验 | `PORT_SNAPSHOT_MISMATCH`、`PORT_TYPE_UNSUPPORTED`、`NODE_CONTRACT_VERSION_UNAVAILABLE`、`SCHEMA_UNREGISTERED`、`INPUT_DEFAULT_INVALID`、`PORT_CARDINALITY`、`DEPENDENCY_MISMATCH`、`BUDGET_EXCEEDED` | `PUBLISH_INVALID` 附 issues 路径；运行期不直接复用所有发布拒绝码 |
| 运行·输入/输出 | `INPUT_REQUIRED`、`INPUT_PORT_UNKNOWN`、`INPUT_TYPE_UNSUPPORTED`、`INPUT_VALUE_INVALID`、`REQUIRED_OUTPUT_MISSING`、`OUTPUT_TYPE_MISMATCH`、`OUTPUT_VALUE_INVALID` | 保留失败阶段和可定位端口，不把错值当作输出 |
| 运行·准入 | `COMPOSITE_REF_NOT_RESOLVED`、`NESTED_MANUAL_GATE_UNSUPPORTED`、`RECURSIVE_COMPOSITE`、`DEPTH_EXCEEDED`、`EXPANSION_BUDGET_EXCEEDED`、`COST_CONFIRM_REQUIRED` | 拒绝时无内部步骤、无模型提交 |
| 运行·结算 | `COMPOSITE_TIMEOUT`、`PARTIAL_BRANCH_FAILURE`、`COMPOSITE_*_UNCONFIRMED` | 后两类分别是有核验交付的部分完成和必须核对的回执不确定；不能以有摘要或有产物就认定整流完成 |
| 物理删除 | `CAPABILITY_IN_USE` | 有现存固定引用不得物理删除 |

---

## 16. 日志

**NF-16.1【现行】** 遵守 [日志规范](../LOGGING_SPEC.md) 和 [覆盖清单](./LOGGING_COVERAGE.md)。运行账本是业务事实；诊断事件沿真实组合运行 ID、父运行与步骤关联，记录开始、等待、稳定失败阶段、终态与适用的失败节点/端口 ID。只在实际状态转换时发终态，不因回执丢失重复记成功。检查点/台账的业务数据不是诊断正文，严禁复制提示词、结果正文、媒体内容/路径或密钥到日志。

---

## 17. 验收与门禁

新增或修改节点流相关能力，必须同包提供：

1. **契约正反例**：内部端口、动态快照、映射、注册 Schema、公开默认值、真实值、缺席、导出和生命周期（§6、NF-7.4）；`test/composite-manifest.test.ts`、`test/composite-public-boundary.test.ts`。验证画布、台账与 headless 交付一致，不能只比较 UI 成功字样。
2. **组合与预算**：单节点、串联、广播、按序扇入（包括重复值及 `afterInternal` 左/中/右插入）、旧内嵌、固定引用、深层缺失/坏摘要、循环、边界等于/超过一、复用同版本不同输入。超预算及深层拒绝时断言内部步骤和模拟调用为零；合法图仍输出相同值。见 `test/node-flow-e2e-composition.test.ts`、`test/composite-budget-parity.test.ts`、`test/composite-input-plan.test.ts`。
3. **调度与结算**：并发上限、独立分支、失败等待和取消、父子认领、失败后不发送未发任务、部分输出不越权投影、回执丢失取消/重入及检查点一次性。见 `test/composite-dispatch-regression.test.ts`、`test/composite-receipt-recovery.test.ts`、`test/composite-human-wait.test.ts`。
4. **版本和恢复**：固定版本、发布规则与实例升级预检各用例，升级后旧值失效，并验证保存失败回滚、跨项目拆分中断重开和无重复。见 `test/composite-semver-access.test.ts`、`test/composite-upgrade.test.ts`、`test/composite-upgrade-dialog-rollback.test.ts`、`test/composite-unpack.test.ts`。
5. 产品变更须通过 `npm run verify`、`guard:agent-parity`、`verify:logging`；纯文档复核运行 `npm run verify:specs`，另标引用的既有测试证据。替代供应商、真实 SQLite、服务 handler、跨进程客户端和实机装包的证据等级不可混用。

---

## 18. 变更流程

- 改变现行产品行为时，同包更新实现、测试和本文。纯文档勘误可以单独提交，须注明所核对的代码树、证据和剩余差距，更新验证日期/基线，而不是把勘误当成新功能交付。
- 把【目标】转为【现行】：附带实现提交和测试名，同时从附录 A 移除对应增强项。
- 历史方案和阶段验收保留原档，不能跨时间替代当前规范。入口与证据索引见 [节点与节点流协议复核](./NODE_PROTOCOL_REVIEW_2026_12_14.md)。

---

## 附录 A：后续增强项（不影响 v1.0 现行基线）

以下项目尚未完全达到约束；除非有实现和验收新证据，不能从旧交付记录或“目标”推定支持。

| 增强项 | 条款 | 说明 |
|---|---|---|
| 外部草稿保存强制携带 `expectedRevision` | NF-3.1a | 当前省略时允许覆盖保存草稿 |
| 顶层、嵌套和外部入口的结构化坏引用错误一致 | NF-3.3a | 固定版均须拒绝坏引用；具体外部错误 envelope 尚不统一 |
| 历史 v2 缺端口快照的跨入口兼容 | NF-4.4 | 隔离执行器识别，公开读/执行预检仍需对齐，不能开放错误快照 |
| 互斥/必选输入组的组合前置校验 | NF-6.8 | 单节点真实输入检查仍保留；组合侧不要把快照通过当作组级约束通过 |
| 按公有端口补输入的细粒度 `waitingFor` | NF-9.2a | 内部人工等待已持久化、可查询与续跑；公有端口等待仍作为后续增强 |
| `composite.get` 直接返回自动派生的 `cost / network` | NF-12.2 | `flowAgent.catalog` 已派生；单能力查询待对齐 |
| Agent Flow `ContextManifest` 字段级裁剪直注节点流公开输入 | NF-13.4 | 图边真实端口接线与失败透传已就绪 |


### 外部 Agent：从选区封装，再在已打开的工作台调用

1. 先在当前打开的项目调用 `composite.planFromSelection`，传 `projectId/nodeIds/capabilityId/name/version`。它按 GUI 同一算法读取实时节点和连线（包括未保存编辑），返回 `ok/graphVersion/unsaved/candidates/issues/warnings`；`ok:true` 才有候选 `manifest`。可重新传入 `sources:[{nodeId,disposition:"expose-as-input"}]` 或 `exposePorts:["节点ID:端口ID"]`。此步**不保存、不发布，也不改变原画布**。
2. 核对固定值、公开端口和警告后，以返回的 manifest 经 `composite.validate`、`composite.draft.save`、`composite.publish` 发布（草稿/节点库模板并不直接执行）。固定版本用 `composite.get` 读回。CLI 与 MCP core 的通用操作入口用相同 operationId 和输入。
3. 工作台已经打开且启动完成才允许外部 `composite.execute/run.retry/run.resume` 发起工作；主界面/已最小化不影响调用，不必重新打开来源项目。仅后台监听、没有工作窗口或未就绪均不分配新运行或发出生成请求。客户端不负责偷偷启动工作台。原有计费确认、人工确认、已受理回执对账及结果等待沿用不变。
