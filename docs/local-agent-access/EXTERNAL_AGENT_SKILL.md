# Canvas Studio 外部 Agent（MCP / CLI）调用指南

> 现行用法，核对目标：2026-12-14 开发候选。按 [机器契约](./generated/contracts.json) 查 Schema，按本机 `capability.list` 查 Registry。已公开、可被编排、当前可运行、已实测是不同事实，见[证据地图](./README.md)。

## 1. 启动和发现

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

## 4. 已发布节点流：执行、查询和恢复

这条路径不依赖目标画布实例，但依然需要应用宿主。**使用节点流的 runId，不使用普通节点的 taskId 查询。**

| 场景 | 调用与判定 |
| --- | --- |
| 发现和固定版本 | `composite.search` 默认只查未归档已发布项，纯草稿从 `composite.draft.get` 读。传 `query / limit / offset` 可翻页；`data.total` 是**本页**条数，不是全库总量。用同一过滤器翻下一页；库变动时偏移分页不是快照。再用 `composite.get` 取得所选发布版本及摘要；需要可重现结果时显式固定版本。 |
| 提交与读取 | `composite.execute`（直达 `composite_execute`）要求 `confirmCost:true`，无论传输如何都不省略许可步骤。`input.inputs[].portId` 必须用 `in-<id>`，不写裸 ID。返回 `runId` 和受理状态后，用 `composite.execute.wait` / `composite.run.get` 查询。等待时长不等于业务截止，超时可再查原运行。 |
| 完整和部分输出 | wait 的正式输出是 `data.outputs`，run.get 在 `data.run.outputValues`；对外键用 `out-<id>`。`data.status:completed` 且 `partial:true` 表示必需输出已交付但有分支未完成，应标注部分成功。`failed` 的 `partialOutputs` 仅供核查，不是正式交付，不能自动喂给下游。run.get 中 `partial / partialOutputs` 归于 `data.run`。 |
| 失败定位 | wait 的 `data.failure` 可含 `code / phase / nodeId / portId / publicPortId`；run.get 的业务记录可能有 `failurePublicPortId`。前者的公开 ID 通常不带 in-/out-，不要当作业务包的端口键。旧记录可能没有该值，不需解析中文补齐。 |
| 等人工 | 出现 `waiting-input` 时看可选的 `data.waitingFor`（wait 和 run.get 均在 `data` 下），包含 `internalNodeId / revision / state` 与原因、可能的 `outputType / portId`；不含提交正文。打开（`open`）时，用该内部节点 ID 调 `composite.run.submitHuman`，仅用户亲自确认后生效。已满足（`satisfied`）不再重复提交。纯独立 headless 不需打开项目；确认框仍须由本机真人处理。 |
| 继续 | 独立运行的人工提交已满足后，用 `composite.run.resume` 接着**原 runId**运行，跳过已结算步骤；重启中断仅在安全条件满足时可继续。若 `PARENT_RESUME_REQUIRED`，回所属 Agent Flow 的正式继续入口。遇收回的等待或迟到应答 `WAIT_CLOSED`，不得另起一轮冒充原确认。 |
| 未知或重试 | 同键查回执，若 `error.taskId` 已返回，它就是节点流 `runId`。无法确认效果时停在核对，不用另一个键或普通节点接口尝试恢复。`composite.run.retry` 按原固定版本与原输入创建新运行，仅接收可安全重试的失败/中断；`RUN_RETRY_REQUIRES_RECONCILIATION` 须先核对原效果，缺输入历史不擅自补值。 |
| 人工补交 | `composite.run.resubmit` 在允许的失败/中断记录上经桌面真人确认，按类型与 Schema 一次补齐输出后标 `manualSubmission:true`；不是重跑、不是自动成功。新请求使用 `out-<id>`，历史裸输出键仅保留有限兼容，遇到歧义拒绝。 |

## 5. 发布、版本与兼容

- 发布前走 `composite.validate`，按声明用 `composite.draft.save` / `composite.publish` 处理草稿与修订；发布版本固定、允许显式读取旧版本，不能覆盖原版本或静默替换嵌套引用。删除/拆分先看引用，归档不等于删除历史。错误码按入口的结构化结果判断，不解析中文。
- 应用协议版本、操作 Schema 版本、节点流发布版本、manifest 结构/运行语义版本各自独立。新 `targets[].afterInternal` 是公开输入值批次相对内部源的顺序槽，旧快照缺此字段按旧顺序；旧严格读取器不认识含此字段的快照，应升级客户端，而不是删除字段重新保存。
- M39 的失败公开端口是业务账本加性字段；历史记录可为空。新增等待、部分输出及定位字段是可选响应能力，固定严格 Schema 的第三方先刷新机器契约。不要以开新版接口为名替代旧版任务身份。
- 探索或正向示例不证明授权、原生桌面、真实模型或安装包已验收。遇权限、授权、人工确认、busy 或 unknown 应按返回状态处理，而非修改签名、偏移或状态绕过。
