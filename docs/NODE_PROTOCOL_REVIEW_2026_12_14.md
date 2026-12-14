# 节点与节点流协议复核 · 2026-12-14

本文是复核记录，不是第三份规范。单节点以 [节点输入输出契约](../NODE_CONTRACT_SPEC.md) 为准；组合发布、固定边界、调度与恢复以 [节点流规范](./NODE_FLOW_SPEC.md) 为准；Agent Flow 控制/权限与日志另见 [Agent Flow](./AGENT_FLOW_SPEC.md)、[日志规范](../LOGGING_SPEC.md)。UI 数值与样式以 [节点 UI 统一规范](./NODE_UI_STANDARD.md) 为准。

**核对代码**：`14b91cafd382477ab030f4f8a3362c6593ef24df`，代码树 `3455d1b9547093fe00f7282de32846fc97d0bc8e`。文档编辑基线为 `2ed89fc8`；较晚代码修复的 Agent 命令等待归属已按较新快照复核。核对包括源码、现存回归、原验收失败和修复后隔离测试；不以此替代发布、实机 GPU、真实供应商费用或全部断电验证。高为可能诱导接错接口、派出多余任务或误报产物，中过时表述可能造成实现/验收错误，低为导航或索引问题，不等同功能事故等级。

## 逐条核对与改动

| 级别 | 文件 / 条款 | 旧表述与风险 | 改动 / 证据 |
|---|---|---|---|
| 中 | NODE_CONTRACT §1、§3、§7、§8.0 | 单节点、模板、节点流、Agent 控制及 UI 细则混排；Active 容易被当作可调度 | 所有层次只保留自己的权威。区分 Active/内部/历史、发行可创建与目录调度；实际动态端口读 `registry.getNodePorts`，生成快照不是实例端口真值。见 `src/shared/types/index.ts`、`src/renderer/src/nodes/registry.tsx`、`test/node-compliance.test.ts`。 |
| 高 | NODE_CONTRACT §1.1、§3、§4.4、§8.3 | 把 audio 当透传；拆图当多值图片端口；旧 `timeline@1` 无字幕；音色设计 ID、字幕生产者混淆 | 音频无输入；拆图独立当前图与 `list.items@1`；`timeline@2` 显式多值字幕；`voice-design`、ASR、动态 speech 分开。以 `nodes/specs/index.tsx` 和生成契约为准，`test/compliance-matrix-doc.test.ts` 核对文档写出的端口。 |
| 高 | NODE_CONTRACT §2–§4、§6.1 | 数组值、连线基数、循环临时值、媒体身份混用时可能改型或错误复用 | 单包 JSON 原样（包括文本字面、null、false），多包有序不展平；`json.any@1` 只放宽连线兼容，目标仍验证实际值；机位与循环作用域专用；输出 many 是声明，不是多包。证据 `port-compatibility.ts`、`engine/inputs.ts`、`executors/json.ts`、`test/composite-public-boundary.test.ts`。 |
| 高 | NODE_CONTRACT §4.4、STRUCTURED_CREATIVE_DATA | 旧教程同时说串行/可并行；“继续未完成”可能被理解为重新收费 | 仅普通画布外层循环可逐项调节点流；各项隔离、并发受控、按输入顺序、未知先核查。见 `iteration-engine-regression.test.ts` 与 NF-6.5；保留旧快照可读但不将其作为新封装能力。 |
| 高 | NODE_CONTRACT §4.6、§6、§11 / NF-7.8/9 | 旧缩略图、文档型内部节点和失败分支可能被当作本次结果 | 当前有效成功投影；文档型真值例外只用于正常节点读取，不是把未执行内部节点伪装成交付。headless 只交付引用，画布才物化独立资产。看 `nodeValues.ts`、`run-composite.ts` 收集窗口、`output-source-parity.test.ts`。 |
| 中 | NODE_CONTRACT §8.1/2、§8.3；VIDEO_CONVERSION_SETUP | 旧厂商能力名单、v1 浮雕与固定 518/512 常被误读为新版算法 | 视频真实参考由所选适配器决定；白模 v2 转去 [白模视频渲染规范](./VIDEO_CLAY_RENDERING_STANDARD.md)，旧 v1 仍兼容读取。对照 `video-capabilities.ts`、`video-conversion.ts`、`timeline.ts` 与 `timeline-executor.test.ts`，不宣称重跑 GPU。 |
| 中 | CHAT_IMAGE_SKILL_SPEC / NODE_CONTRACT §12 | 规格被写死 1K/2K/4K，忽略 1.5K 或配置校准；混淆会话附件与节点输出 | 档位由模型能力表提供；区分界面设置校准与真实请求验证；同会话附件不生隐式画布端口；保留一次提交、未知不自动重发。见 `chat-image-skill.ts`、`image-capabilities.ts`、`test/chat-image-skill.test.ts`。 |
| 中 | NF-3.1–3.4 | 归档混同物理删除；拆分都标目标，与已实现受限路径不符；旧缓存被误作身份 | 发布摘要沿持久化 JSON；固定仓库验证；三种删除动作分开。原子预检包括未打开项目，不可读并非无引用，无法安全拆分时不部分提交。代码 `composite.repo.ts`、`instance-config.ts`、`composite-unpack-ops.ts`；`composite-reference-protection.test.ts`、`composite-unpack.test.ts`。 |
| 高 | NF-4、NF-6、NF-10 | “不依赖当前注册表”被误解为不验证固定执行契约；单父路径或去重依赖可能漏算预算 | 区分静态保存与真实版本库；JSON Schema 注册、固定端口快照和真实配置，按实际调用实例累计根/子树节点、边、深度，在首步前检查整依赖；命中等于上限合法。实现 `validate.ts`、`node-snapshot.ts`、`expansion.ts`；见 `composite-budget-parity.test.ts`。 |
| 高 | NF-5、NF-7、NF-8.3 | 只选处理节点被说成 0 输入；GUI 输出默认推导扩大成通用禁令；混合扇入容易改序 | 仅所有必填有来源时允许 0 输入；GUI 确认输入、推导输出，外部显式并同校验；`afterInternal` 是每个公开输入目标的连续插入位，顺序保留至编辑/运行/拆分。前缀用于新业务键，旧台账读层归一。见 `input-plan.ts`、`fan-in-order.ts`、`test/composite-input-plan.test.ts`。 |
| 高 | NF-7.4–7.11 | 仅写 input/step/output，缺少 runtime、公开/内部诊断区分；确定性容易误判媒体 ID | 正式值首步/终态前验证；补 runtime 及结构定位，稳定数据比较排除运行/资产分配 ID。真实父流与 Agent 命令分别归属。见 `composite-run-contract.ts`、`run-composite.ts`、`test/composite-dispatch-regression.test.ts`。 |
| 高 | NF-8、NF-9、NF-12、NF-16 | 并发等同无界并行、取消等同上游撤销、等待/失败/部分成功混用 | 队列、叶子额度、真正发送边界、本地超时、已有在途任务、失败部分结果和执行代回执分别说明；等待只承诺已实现的人工任务，不把受理回执当完成。证据 `composite-concurrency.test.ts`、`composite-human-wait.test.ts`、`composite-receipt-recovery.test.ts`、`composite-diagnostics.test.ts`。 |
| 高 | NF-11 | 任意三段号和发布 minor/连线升级混用 | 仅历史 `major.minor.0`；删/改端口和新增必填要求发 major，具体实例能否升级仍按实际连线与新契约。见 `composite.repo.ts`、`upgrade.ts`、`test/composite-semver-access.test.ts`。 |
| 中 | NF-13–NF-15 | 已发现被写成自动可执行；按每版生成 MCP 工具；错误目录引用过时模块 | 目录是固定版本发现和描述，实际调度再校验；工具来自 OperationSpec，不随每份节点流动态生成。错误码只列代表项并指向机器源码。见 `capability-catalog.ts`、`composite-ops.ts`、`agent-access/ops/composite.ts`。 |
| 低 | NODE_CONTRACT §9 / NF-17/18、旧方案与历史交接 | 阶段计划、历次测试数字/已知失败与开发指令留在搜索前排 | 规范按实际回归入口重述，清楚备注纯文档与功能开发门禁；旧正文不删、不搬，页首指回现行。 |

## 不能通过改文档消除的差距

1. **NF-6.8：组合前置没有完整表达组级输入约束（高，静态核对）。** 音视频互斥仍由内部节点运行校验；发布快照不含 `exclusiveGroup`，不能宣称首步前检出所有组级错误。建议后续定义可静态判定的缺失/冲突与依运行数据判定的边界，增加错误图和正常二选一正反例；静态已知错误不得先发独立的收费分支。
2. **NF-4.4：无端口快照的历史 v2 与 headless 入口仍有缝（中，静态核对）。** 隔离执行 `verifyCompositeSnapshotTree` 允许缺省端口快照时找确切节点契约；公开 `executeCompositeHeadlessOp` 先调用 `validateCompositeManifest`，映射指向缺省快照端口时可能报 `STORAGE_INCONSISTENT`。尚未把此差距视为兼容通过；若补齐，不能对应错版或错 Schema 放行。
3. **NF-3.3a：直接和嵌套坏引用的结构化错误不一致（中，静态核对）。** 嵌套有 `COMPOSITE_REF_NOT_RESOLVED`；顶层卡片在输入阶段返回拒绝原因，headless 查固定版可用 `NOT_FOUND`，不能把这些包成同一已有错误码。待统一不破坏旧客户端的机器反馈，不从中文消息推断分支。
4. **NF-9.2a：公开补输入尚非已支持的人工待办（高，代码事实）。** `waitForInput` 影响目录参与形态；内部 `human-task` 有台账，不代表外部公开端口可以在运行中补填，也不表示属性设 false 就禁用人工等待。保留 NF-3.1a 的草稿修订必传、NF-12.2 单能力经济属性、NF-13.4 ContextManifest 字段级裁剪等现有目标。

## 历史标记与验证口径

- `docs/composite/` 的实施计划、Agent 工作话术、W1–W3 交付、发布备注、P0/P2/P4 报告只作历史证据。根级 `COMPOSITE_CAPABILITY_*`、`NODE_FLOW_FULL_TEST_REPORT_*`、`RELEASE_WORKFLOW_INPUTS_2026_11_10`、旧节点审计/媒体停止记录、视频转化早期方案及旧视频恢复事故同样保留正文与路径，加醒目的历史入口。旧报告中的自动推导、只接一个输入、串行宿主、旧授权与失败结论不得复制为当前约束。
- 开发记录见 [节点流专项可靠性整改](./local-agent-access/76-node-flow-reliability-2026-12-14.md) 与固定代码树中的测试；旧的 [2026-12-13 复核](./VERIFICATION_2026_12_13.md) 只证明其当时范围。
- 本轮只修改 Markdown；检查规范元数据、本地链接与节点矩阵；定向测试使用隔离资源，不能代表本轮重新运行全部产品、桌面发布或供应商服务。
- 此工作区定向回归（源码基线 `2ed89fc8`，未改源码）：10 个文件 **156/156** 通过，包含节点矩阵 **42/42**、真实 FFmpeg 的轨道线用例、固定依赖和预算、输入边界、循环、并发回执与人工等待。规范检查通过，旧历史文件的复核日期警告不计为失败。该回归不是对较新候选新增业务改动的重新验收。
