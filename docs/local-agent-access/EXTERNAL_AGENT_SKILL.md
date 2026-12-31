# Canvas Studio 外部 Agent（MCP / CLI）调用指南

> 现行用法，核对目标：2026-12-16 开发候选（含画布 Agent Flow 增量）。按 [机器契约](./generated/contracts.json) 查 Schema，按本机 `capability.list` 查 Registry。已公开、可被编排、当前可运行、已实测是不同事实，见[证据地图](./README.md)。

工作台显示当前发行版的全部可创建节点。使用 `project.nodeVisibility.get` 的 `effectiveVisibleNodeTypeIds` 查看实际集合，`profile` 仅表示历史存档。原有 `project.nodeVisibility.set` 保留全量重置，传入完整的 `creatableNodeTypeIds` 即可。子集请求现在返回 `ALL_NODES_REQUIRED`，不会写入。输入输出 Schema 未变，依赖隐藏节点的旧客户端需要调整。该操作不改变画布图版本。

## 1. 启动和发现

AI 对话默认输出当前会话最新完成的回复。`graph.patch → chat.patch` 可用 `chat.output.freeze` 或 `chat.output.auto` 显式切换该会话的下游输出。先读 `chat.read` 的会话 ID、更新时间与输出版本；只有 `chat.messages` 返回显式读取会话的固定正文。旧固定字段及 `chat.delivery.pin/release` 不生效。见[输入字段与并发规则](13-chat-skills-node-library.md#对话下游输出)。

先在**同一数据目录**启用 Canvas Studio 的本地接入（应用启动参数 `--local-agent-access`）。下面的入口是源码构建产物 `out/main/local-agent.js`；是否已随某个安装包交付须另验。适配器不会替你打开应用、项目或绕过授权。

```bash
node out/main/local-agent.js status
node out/main/local-agent.js capability list
node out/main/local-agent.js contracts
node out/main/local-agent.js mcp serve
node out/main/local-agent.js mcp serve --profile full
```

- `status` 查询目标实例，`capability list` 查询运行时 Registry；二者需要连到应用。`contracts` 可只从当前构建读取静态目录，不能证明桌面已可用。
- CLI 和 MCP 可显式传 `--data-dir <目录>`；使用隔离实例时，每端必须指向同一目录，不把凭据、描述文件或个人数据目录发给别人。
- MCP 默认 stdio、`core` 档；可用 `--profile full` 或 `CANVAS_MCP_PROFILE=core|full`。`full` 供需要全量工具和输出 Schema 的客户端，不承诺各客户端工具数/体积上限。
- 仅需要本机兼容 SSE 时才加 `--transport sse`。服务只监听 loopback，使用启动输出提供的临时 Bearer 凭据，不复制到 URL、日志或其他机器。SSE 不是应用 REST 接口或 Streamable HTTP；默认用 stdio。

| 情形 | 应读什么 |
| --- | --- |
| MCP 直达工具 | `tools/list` 查看**当前档位**露出的名称及输入 Schema，点号操作 ID 通常映射为下划线工具名。 |
| MCP 扩展操作 | `canvas_ops_search` 按名称/命名空间或效果查询；`canvas_ops_schema({operationId})` 取精确**输入** Schema；`canvas_ops_call({operationId,input,...})` 经与直达工具相同的业务门禁调用。 |
| 输入默认与输出结构 | 按当前构建[生成机器契约](./generated/contracts.json)中具体操作核对。CLI 与 MCP 目录把可由服务补齐的默认字段标作可省略；是否允许执行仍看操作门禁，费用或联网确认不会因 Schema 可省略而自动授予。 |
| 活跃节点与已发布节点流 | `node_type_list` / `node_type_get` 查节点类型、配置示例；已配置实例的动态口查 `node_get` 或 `graph_get`。节点流查 `composite_search` / `composite_get`，不能从节点登记推定所有执行模式都开放。 |

## 2. 请求、权限和断线

CLI 参数从 `--input-file <JSON 文件>` 或有界 stdin 读，不把 JSON 或密钥拼进命令行。只读示例（替换真实能力 ID 和版本；两种输入方式任选其一）：

```bash
printf '%s\n' '{"input":{"capabilityId":"my-flow","version":"1.0"}}' | node out/main/local-agent.js composite get
node out/main/local-agent.js composite get --input-file request.json
```

MCP 直达工具也收 `{input, requestId?, idempotencyKey?}`；通过元工具时只多一层 `operationId`。非只读请求顶层必须带 `idempotencyKey`，使用 `node out/main/local-agent.js key` 生成 13 位毫秒时间戳加小写 UUIDv4。不要把示例里的固定时间戳当成真实键。`requestId` 是一次调用的关联号，不能替代幂等键或执行身份。

- 同一请求核对时保留**相同键和原意图**；改变输入不是重放。`IDEMPOTENCY_CONFLICT` 先检查键或意图，`IDEMPOTENCY_EXPIRED` 先查原账本，不因键过期盲目新开。
- `error.code` / `error.phase` 指出失败原因；CLI 退出码 0/2/3 分别映射完成或受理/失败/未知。MCP 以结构化业务信封为准；未知或连接断开不表示可安全重试。`error.taskId` 仅在有身份时返回，按原操作选择查询接口。
- 权限、占用、图版本、固定资产、真实人工决定独立保留。`confirmCost` / `confirmPaidRerun` 不是发起人身份或真实人工审核；费用/联网按 Registry 提示及业务要求获取许可，不默认填 true、自动重试、绕开桌面。
- 本地文件导入从同一数据目录的 `agent-exports` 受控位置提供；不调用任意路径读取、写项目 JSON/SQLite 或设置运行成功标志。

## 3. 普通画布：打开、提案、执行、取结果

1. `project_list` → `project_open`；读取 `graph_get`（在线画布优先 `view:"latest"`）核对 `graphVersion`、节点与真实端口。
2. `graph_patch_propose` 可用声明过的 `ops` 做连线/节点改动提案，按需 `autoLayout:true`。幽灵预览不是已保存的画布；由人在当前目标画布确认，或 `graph_patch_confirm` 弹出桌面确认取得同样提交。用 `graph_patch_discard` 丢弃不需要的提案。旧 `flowAgent.build.*` 是留存的兼容入口，不是新建图首选。
3. `node_execute` 返回 **taskId**；用该 ID 和所属项目调用 `run_wait` / `run_get`，再调用 `output_get`。按执行计划确认是否需要 `confirmPaidRerun:true`；本地纯处理不因用了普通画布入口就被视为收费。
4. 等待超时、丢失应答或半完成时先核对原任务、持久结果与保存状态，不能把草稿或上一轮输出当作当前交付。

### 核对本次任务的媒体文件

需要区分本次产物与节点最新结果时，保留执行前的交付清单，先查 `run.get` / `run.wait`。已完成的普通画布任务用 CLI `run verify` 或 MCP full 的 `run_verify`。MCP core 通过 `canvas_ops_call` 传以下参数，替换真实 ID。CLI 的输入文件只保留外层 input。先用 capability.list 核对宿主版本。

```json
{
  "operationId": "run.verify",
  "input": {
    "projectId": "project-id",
    "taskId": "task-id",
    "targets": [
      {"nodeId":"shape:split","portId":"out-images","kind":"image","expected":4}
    ]
  }
}
```

- 仅核验普通 single、subgraph、canvas 任务中有执行记录的媒体输出，包括拆图集合。每次 1–50 个不同节点端口，总计最多 200 件。单节点普通单图端口 expected=1。不要把集合和其中一张重复计入目标。多任务逐任务核验并按原计划汇总。
- 仅 `complete=true` 表示指定清单核验通过。检查文件归属、内容摘要和首帧/首段解码。检查时刻以后文件仍可能被删除。媒体质量、供应商接单数及完整音视频无损性不在结论内。
- `incomplete` 检查 results 中缺失、变更、重复或解码失败项。旧任务、超出历史保留范围、未封存、超时或工具不可用可能返回 `unknown` 和 null 计数。不可将未知当作数量为零。返回 pending、handed_off、cancelled、failed 时继续按原任务核对。任何状态均不授权自动重跑。
- `output.get` 仍查节点最新投影。独立 composite、内部 Flow、文本、文档资产和未登记集合不套用该核验。

### 整张画布只提交一次

**运行整张画布时不要拼接多个 `node.execute`。** 后者仍是最多 50 个显式目标及其上游的定点任务。整图范围由当前已打开的目标画布决定，不以选区或 `graph.get` 的某一页为准；与 GUI 一样，不接管 Agent Flow 管理的节点。

1. CLI 调用 `node out/main/local-agent.js graph runPlan --input-file plan.json`，文件内容为 `{"input":{"projectId":"PROJECT_ID"}}`（替换实际 ID）。返回的 `graphVersion`、`scopeHash`、`nodeCount`、`edgeCount` 是当前范围回执；只预览，不创建任务。
2. 确认范围后，用 CLI 的 `graph execute` 提交一次。`input` 仅含 `projectId`、`expectedGraphVersion`、`expectedScopeHash`，后两项原样取自刚才的计划；外层带新生成的幂等键。不传节点清单、临时输入或 `confirmPaidRerun`。图变化时重新预览、核对，不只是替换版本号；桌面输入、费用或人工步骤仍按应用原规则处理。
3. 用本次返回的唯一 `taskId` 和 `projectId` 调用 `run.get` / `run.wait`。整图模式为 `canvas`，回执返回指纹与数量，不展开节点清单；定点任务仍返回 `nodeIds`。要停止，用同一 ID 调用 `run.cancel`（此操作用自己的幂等键），然后核对状态。`cancel-requested` 不等于 `cancelled`，不撤销已经发生的调用或费用。整图取消如返回 `delivery`：`acknowledged` 表示宿主已确认收到请求，不是已停；`unconfirmed` 表示暂不能确认送达，查原任务，不要盲目重发；`not-needed` 表示任务此前已结束。若整图返回 `handed-off`，说明父任务已将控制权移交给独立的人工待办，未完成整图，也不会自动续跑。`handoffNodeId` 如有则指向接手节点；此时取消原父任务不再生效，不能据此宣称子任务也被撤销。
4. MCP full 档对应 `graph_runPlan`、`graph_execute`、`run_cancel`；core 档通过 `canvas_ops_schema` / `canvas_ops_call` 以点号 ID 调用。两种档位共用本机服务及权限，均不启动应用。不确定提交结果时核对原任务或原幂等键，不重新拆图执行。

### 3.1 画布 Agent Flow：人在何处参与

这里写的是 Registry 操作 ID，CLI 与 MCP 用第 1 节的发现或扩展调用入口。不要把普通节点、独立节点流和 Agent Flow 的任务号混用。

1. **定义和预览**：在活跃项目用 `flowGraph.propose` 提交图，由本人在桌面确认 `flowGraph.confirm`。复用 [创作卡示例](../canvas-agent-flow/examples/scoped-human-handoff.json) 要先换成本机的 `modelDefinitionId`；[自动字幕示例](../canvas-agent-flow/examples/local-asr-timeline.json) 需要本机媒体和识别环境。不把素材全文、端点凭据或未授权数据塞进全局目标。
2. **启动和查阅**：调用 `flowAgent.run`，按当前 Schema 传 `action: "start"` 及所需确认；用 `flowAgent.inspect` 区分活动、等待、完成和需核对。`flowAgent.collaboration` 可查看本轮协作；`effectiveInputs` 仅限模型已获字段。视图不可核验时不要从原始画布补齐。旧图不一定有这个字段。
3. **遇人工任务**：读 `humanTask.get`，结合父流程核对正式待办及修订（缺省 `pending / revision: 1` 不代表已经轮到它），按 `humanTask.submit` 的 `expectedRevision` 与值申请本人确认。父级归属和输入绑定由宿主校验，外部不能代填。提前预填、暂停或旧修订都不能越过待办。
4. **遇协作决定门**：重读当前 `task.humanGate`、候选和允许动作。用 `flowAgent.cooperate` 的 `action: "submit"` 加 `taskId / waitRevision / revision / eventId / text / gateId / decision`。采用要选定真实候选；改稿用一条 `selectedOutputs` 和 `editedOutput`（文本 `{kind:"text",text:…}` 或 JSON `{kind:"json",data:…}`）。不要沿用旧门、把聊天消息当批准，或代替人作决定。
5. **续跑**：已提交不表示已推进。若显示 `humanDecisionPending`，按最新任务归属回到原任务或父主控，用当前 `expectedTaskId / expectedWaitRevision` 与事件继续；父与子修订不能互换。跨运行历史回执不得覆盖当前任务，未知副作用先核实。每次人工决定都以桌面真人确认与宿主复核为准。
6. **核对交付**：对已完成的 `scoped-v2` 任务，按 `flowAgent.run` 的 `refs` 顺序取每一份结果；即使图片分支并行结束，顺序也按定义的出口，不按谁最后完成。审核出口给的是通过的产物，不是审核文字。

## 4. 已发布节点流：执行、查询和恢复

这条路径无需打开创建该节点流的原始画布，但发起或继续独立运行前，必须打开本机 Free Creation 工作台并等它就绪。仅能连接 CLI / MCP 或看到隐藏后台宿主并不表示工作台已打开。先查已发布的固定版本，再传公开输入运行；保存为节点库模板的分组和未发布草稿不是可执行版本。**使用节点流的 runId，不使用普通节点的 taskId 查询。**

| 场景 | 调用与判定 |
| --- | --- |
| 发现和固定版本 | `composite.search` 默认只查未归档已发布项，纯草稿从 `composite.draft.get` 读。传 `query / limit / offset` 可翻页；`data.total` 是**本页**条数，不是全库总量。用同一过滤器翻下一页；库变动时偏移分页不是快照。再用 `composite.get` 取得所选发布版本及摘要；需要可重现结果时显式固定版本。 |
| 铺开画布 | `composite.expand` 使用已打开的 `projectId`、`expectedGraphVersion` 和 `capabilityId`，可指定 `version`、`x`、`y`。它将内部节点和连线复制到画布，不运行、不归档。固定素材须能在目标项目中核对。 |
| 提交与读取 | `composite.execute`（直达 `composite_execute`）要求 `confirmCost:true`，无论传输如何都不省略许可步骤。`input.inputs[].portId` 必须用 `in-<id>`，不写裸 ID。返回 `runId` 和受理状态后，用 `composite.execute.wait` / `composite.run.get` 查询。等待时长不等于业务截止，超时可再查原运行。 |
| 完整和部分输出 | wait 的正式输出是 `data.outputs`，run.get 在 `data.run.outputValues`；对外键用 `out-<id>`。`data.status:completed` 且 `partial:true` 表示必需输出已交付但有分支未完成，应标注部分成功。`failed` 的 `partialOutputs` 仅供核查，不是正式交付，不能自动喂给下游。run.get 中 `partial / partialOutputs` 归于 `data.run`。 |
| 失败定位 | wait 的 `data.failure` 可含 `code / phase / nodeId / portId / publicPortId`；run.get 的业务记录可能有 `failurePublicPortId`。前者的公开 ID 通常不带 in-/out-，不要当作业务包的端口键。旧记录可能没有该值，不需解析中文补齐。 |
| 等人工 | 出现 `waiting-input` 时看可选的 `data.waitingFor`（wait 和 run.get 均在 `data` 下），包含 `internalNodeId / revision / state` 与原因、可能的 `outputType / portId`；不含提交正文。打开（`open`）时，用该内部节点 ID 调 `composite.run.submitHuman`，仅用户亲自确认后生效。已满足（`satisfied`）不再重复提交。独立运行无需打开原项目；本机工作台仍须打开，确认框由真人处理。 |
| 继续 | 独立运行的人工提交已满足后，用 `composite.run.resume` 接着**原 runId**运行，跳过已结算步骤；重启中断仅在安全条件满足时可继续。若 `PARENT_RESUME_REQUIRED`，回所属 Agent Flow 的正式继续入口。遇收回的等待或迟到应答 `WAIT_CLOSED`，不得另起一轮冒充原确认。 |
| 未知或重试 | 同键查回执，若 `error.taskId` 已返回，它就是节点流 `runId`。无法确认效果时停在核对，不用另一个键或普通节点接口尝试恢复。`composite.run.retry` 按原固定版本与原输入创建新运行，仅接收可安全重试的失败/中断；`RUN_RETRY_REQUIRES_RECONCILIATION` 须先核对原效果，缺输入历史不擅自补值。 |
| 人工补交 | `composite.run.resubmit` 在允许的失败/中断记录上经桌面真人确认，按类型与 Schema 一次补齐输出后标 `manualSubmission:true`；不是重跑、不是自动成功。新请求使用 `out-<id>`，历史裸输出键仅保留有限兼容，遇到歧义拒绝。 |

## 5. 发布、版本与兼容

- 发布前走 `composite.validate`，按声明用 `composite.draft.save` / `composite.publish` 处理草稿与修订；发布版本固定、允许显式读取旧版本，不能覆盖原版本或静默替换嵌套引用。删除/拆分先看引用，归档不等于删除历史。错误码按入口的结构化结果判断，不解析中文。
- 应用协议版本、操作 Schema 版本、节点流发布版本、manifest 结构/运行语义版本各自独立。新 `targets[].afterInternal` 是公开输入值批次相对内部源的顺序槽，旧快照缺此字段按旧顺序；旧严格读取器不认识含此字段的快照，应升级客户端，而不是删除字段重新保存。
- M39 的失败公开端口是业务账本加性字段；历史记录可为空。新增等待、部分输出及定位字段是可选响应能力，固定严格 Schema 的第三方先刷新机器契约。不要以开新版接口为名替代旧版任务身份。
- 探索或正向示例不证明授权、原生桌面、真实模型或安装包已验收。遇权限、授权、人工确认、busy 或 unknown 应按返回状态处理，而非修改签名、偏移或状态绕过。


### 外部 Agent：从选区封装，再在已打开的工作台调用

1. 先在当前打开的项目调用 `composite.planFromSelection`，传 `projectId/nodeIds/capabilityId/name/version`。它按 GUI 同一算法读取实时节点和连线（包括未保存编辑），返回 `ok/graphVersion/unsaved/candidates/issues/warnings`；`ok:true` 才有候选 `manifest`。可重新传入 `sources:[{nodeId,disposition:"expose-as-input"}]` 或 `exposePorts:["节点ID:端口ID"]`。此步**不保存、不发布，也不改变原画布**。
2. 核对固定值、公开端口和警告后，以返回的 manifest 经 `composite.validate`、`composite.draft.save`、`composite.publish` 发布（草稿/节点库模板并不直接执行）。固定版本用 `composite.get` 读回。CLI 与 MCP core 的通用操作入口用相同 operationId 和输入。
3. 工作台已经打开且启动完成才允许外部 `composite.execute/run.retry/run.resume` 发起工作；主界面/已最小化不影响调用，不必重新打开来源项目。仅后台监听、没有工作窗口或未就绪均不分配新运行或发出生成请求。客户端不负责偷偷启动工作台。原有计费确认、人工确认、已受理回执对账及结果等待沿用不变。

### 当前选区不是执行授权

用户说“把我选的节点保存成节点流”时，先调用 `canvas.selection.get({projectId})`。在已打开的目标画布直接读取 `items:[{kind,id}]`，不取标题、正文或配置。只把 `kind:"node"` 的显式 ID 交给 `composite.planFromSelection`。选中一个组或背景板不等于选中了组内节点；需要展开时用 `graph.get` 核对成员和用户意图。连线、其他不可封装的对象计入 `ignoredCount`，超过 256 项不返回任何部分数据。空数组且 `ignoredCount:0` 才是真空选区。选区是读取时的快照，不是执行或付费授权；`graphVersion` 是图的保存版本，不是选区版本。

### 画布排布与背景板核对
- 可在同一图变更批次中依次创建带 `ref` 的节点、用这些引用创建背景板、再用指定的 `backdropId` 设置名称。成员也可用既有节点 ID；不得前向引用。保持同一 Y 与按宽度累加的 X，可排成一行；无需另跑自动布局。
- `graph.get` 的 `backdrops` 返回名称、有效成员、位置、尺寸、颜色和透明度；不会读取完整快照、成员配置或正文。当前编辑用 `view:"latest"`，落盘后用 `persisted` 核对。
- 已有背景板可用 `backdrop.arrange`，`layout` 为 `horizontal` / `vertical` / `grid`，`gapX`、`gapY` 可选 0–1000 整数，沿用桌面排列规则。
- 按 `pages.{nodes,edges,groups,backdrops}.nextOffset` 翻页，空值为结束。节点仍用顶层 `offset/limit`，其余集合独立指定，例如 `pages:{edges:{offset:2000,limit:200},groups:{offset:200,limit:100}}`。过滤条件和图版本不变才能合并各页。

### 外部节点配置速查

- `node.type.get` 若返回 `configContract`，其 `schema` 是可写字段的 JSON Schema，`defaults` 是可确定的基础默认值。`coverage: listed-fields` 不表示所有节点或所有供应商选项均被覆盖。编辑使用浅合并；顶层 null 删除字段，嵌套 params 整体替换而不是递归合并。
- 对 `image-gen` / `image-edit` / `video` 可附 `modelProfile`，例如 `{"typeId":"image-gen","modelProfile":{"provider":"vidu","modelId":"vidu-image-3.2_image_2_6_pro","outputFormat":"gif"}}`。返回本地适配器对该规格的选项，不读取密钥、不探测网络、不构成该模型已配置、可运行或费用已确认的证明。连接/模型是否已启用和验证须另查 model.list / model.binding.resolve。未知型号有的适配器会使用兼容规格，不能拿非空选项当作支持证明。
- 对已登记字段，graph.patch 和 graph.patch.propose 都会在写画布前拒绝错误类型、已声明的越界值或不合法的拆图行列乘积，返回 CONFIG_INVALID、操作序号与字段路径；不改存量画布。动态端口最终仍读 node.get。未登记字段有意兼容旧项目，不以此承诺所有字段已经校验。
- 移出背景板使用 `graph.patch` 的 `backdrop.update`，传入背景板 ID 和 `removeNodeIds`。节点、连线和节点坐标原样保留，背景板按剩余成员调整。该字段为可选项，原有更新调用兼容。
- 视频截取标签通过 `graph.patch` 的 `node.update` 携带可选 `videoMarker: { action, mediaId, timeMs }` 保存，`action` 为 `add` 或 `remove`，时间为非负整数毫秒。使用视频来源节点的 ID，已保存的标签可通过 `node.get` 的 `videoMarkers` 读取。

### 外部文案、图片、视频按指定坐标整批落画布

1. 先通过 `media.import` 从该实例已授权的暂存目录登记图片、视频，或复用同项目的 `media.list` ID。登记与建图是两件事；建图失败不会删除已登记的素材。不能传任意路径或 URL。文本直接提供短正文，不从文件中提取。
2. 调用只读 `media.planPlacement`；每批 1–32 项，各有唯一 ref 和画布坐标 x/y，可选 title。正文每项最多 4096 字符。图片、视频共用已登记 mediaId 自动分型，视频落为视频资产，**不会**调用生视频模型。只放置节点，不创建连线。
   ```json
   {"projectId":"PROJECT","items":[{"kind":"text","ref":"brief","text":"场景简介","x":0,"y":80},{"kind":"media","ref":"photo","mediaId":"IMAGE_ID","x":400,"y":80},{"kind":"media","ref":"clip","mediaId":"VIDEO_ID","x":800,"y":80}]}
   ```
3. 打开目标画布。把回执中的 `data.patch` 原样作为 `graph.patch.propose` 的输入，经画布人工确认落盘。有直接编辑权限时也可交给既有 `graph.patch`。二者都是单批写入，不必逐素材落盘；`expectedGraphVersion` 已绑定，冲突需重读、重规划，不自动重放。写入回执核对 ref → nodeId 后再用 `graph.get` 核对坐标，`node.get` 核对正文和内容。计划本身不会运行节点。

### 节点流列表兼容说明

已有查询和编辑操作的入参及响应结构保持兼容。官方 ID 现在允许改名、修改和本机隐藏，调用方不应再依赖只读拒绝保护原件。删除之后，同一版本的旧 ID 将返回 `NOT_FOUND`，后续发布的新版本单独处理。对写入请求使用幂等键，结果不明时按原键核对。

### 官方模板：先发现，复制到打开的画布，最后再决定是否运行

1. `node.library.search({"source":"official","query":"分镜","limit":10})` 与画布的官方目录一致，按模板名称、节点标题及节点类型匹配（个人模板另支持正文检索）；`node.library.list` 只列摘要。两者 `source` 可选：`all`（默认）、`official`、`personal`。先过滤再分页；摘要不含源提示词或素材。使用返回的 `id`（包含固定模板版本），不要猜测 ID。
2. `node.library.get({"entryId":"<id>"})` 核对版本、节点与端口拓扑。官方 `source=official`、`templateVersion` 标识模板来源和发布版本，读取结果包含本机改动。个人条目没有模板版本号。
3. 打开目标画布后，带 `projectId`、`expectedGraphVersion`、`entryId` 和可选落点 `x,y` 提交 `node.library.insert`；写操作使用幂等键。回执只表示复制与保存，不表示运行、生成、计费或发布。用户或 Agent 随后可以修改副本、绑定真实素材，并按正常费用及运行门槛执行。
4. `node.library.update`、`node.library.replace`、`node.library.delete` 分别改名、更新内容和移除条目，官方模板仅修改本机对应版本。用 `node.library.duplicate` 将当前有效内容复制到个人库。若要把组合变成可独立执行的固定版本，仍须按正常流程验证并发布；官方 `entryId` 不是 `composite.execute` 的能力 ID。
