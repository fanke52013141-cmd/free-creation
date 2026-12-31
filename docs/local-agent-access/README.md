# 本地外部接入：现行入口、权威与证据

> 2026-12-14 核对开发候选。GUI／CLI／MCP 的业务能力一致是持续维护要求，不等于每个动作均已在真实环境验收。

| 要完成什么 | 优先看哪里 | 不要从这里推定 |
| --- | --- | --- |
| 启动 CLI 或 MCP、建图、执行、读取结果 | [外部调用指南](./EXTERNAL_AGENT_SKILL.md) | 查到已登记工具不代表目标实例、版本、授权、桌面及供应商已可用。 |
| 查当前运行实例认得的操作 | `app.status`、`capability.list`；节点查 `node.type.list/get`，已发布节点流查 `composite.search/get` | MCP `core` 的直达工具只是第一个入口，未直出不等于未注册。 |
| 查这个源码提交的精确契约 | [生成操作和节点契约](./generated/contracts.json) | 源码与本机运行的旧安装包不必相同；版本/权限与依赖须另核对。 |
| 确认有哪些业务动作需要映射 | [生成动作清单](./generated/action-inventory.json)、[人工映射和排除理由](./action-coverage.json) | 动作分母、可见工具数量、服务级回归数和真实三入口通过数不是同一指标。 |
| 变更业务、Schema 或兼容性 | [一致性规范](../../AGENT_PARITY_SPEC.md)、[接入规范](../../AGENT_ACCESS_SPEC.md)与[一致性铁律](./65-AGENT-PARITY-IRON-RULE.md) | 静态门禁通过不替代三入口实测、失败与恢复验证。 |
| 查真实支持和仍未验的范围 | [节点流专项](./76-node-flow-reliability-2026-12-14.md)、[测试计划](./66-parity-test-plan.md)、[历史证据索引](./evidence/INDEX.md) | 较早交付、不同提交/宿主的试验不能汇作当前整体验收。 |

## 如何把能力跑通

- **普通画布**打开项目并读取版本，必要时走建图预览、真人确认落画布，从 `node.execute` 取得任务号，查 `run.get/wait` 和 `output.get`。
- **已发布独立节点流**使用 `composite.execute` 返回的 runId 查 `composite.execute.wait` / `composite.run.get`。成本确认和人工决定是两道门；无活动画布可以运行，但确需人工时依然由应用主进程显示本机确认。画布实例和受父 Agent Flow 管理的子运行遵守各自权限及续接路径。
- **兼容边界**：不新增基础操作 ID。分页 `offset`、公开映射 `afterInternal`、等待/部分输出/失败定位是加性能力；固定老严格 Schema 的客户端应重新取契约。旧运行及旧清单不重写，不得静默删除新字段让旧程序执行。详见[调用指南版本节](./EXTERNAL_AGENT_SKILL.md#5-发布版本与兼容)。
- **传输区分**：CLI、MCP stdio 与带本机鉴权的 SSE 已实现，均走应用的本地业务桥；没有应用 REST 或 MCP Streamable HTTP 接口。

## 原生媒体 CLI 模型接入（2026-12-14）

Vidu、即梦是模型供应商的本机 CLI 协议，与 Free Creation 对外 CLI/MCP 是两层不同的接口。使用 `model.connection.save` 建立连接（新加性枚举 `dreamina-cli`），`model.discover` 的模型记录新增可选 `modality` 和 `capabilities` 描述；旧字段/操作ID不移除。调用 `model.validate` 仍需明确网络与费用确认，模型目录或登录探测不能代替每项实际生成验证。节点执行、美术参数和两模式组按共同配置/端口及模型能力检验；公开底层 `text`、`first-frame`、`first-last-frame`、`reference` 语义保留，不能暗改已保存请求的意图。模型参数与当前产品限制：[Vidu](../VIDU_CLI_PARAMETERS.md)、[即梦](../DREAMINA_CLI_PARAMETERS.md)。

## 验收证据如何读

| 证据级别 | 证明什么 | 不证明什么 |
| --- | --- | --- |
| 源码、机器契约与门禁 | 已注册操作及字段、声明一致性、动作映射、已检查日志范围 | 真正运行、原生交互、账号和供应商可用 |
| 生产 handler、SQLite、tldraw、可控桌面桥/模拟网关 | 运行、等待、事务、边界错误、产物投影在隔离环境中的实际逻辑 | 原生跨进程、真人点击、供应商扣费 |
| 独立 CLI/MCP stdio 进程 | 对相应构建的协议发现、Schema 及试过的输入前置 | 应用所有业务跨本机 Unix socket／Windows 命名管道端到端可用 |
| 原生桌面专项、安装矩阵、真实供应商 | 只覆盖相同构建、系统、账号和已验证场景 | 不能用别的版本、供应商或开发证据代签 |

本次节点流专项在开发范围验证；环境对 Unix socket bind 有限制，未完成原生 Electron 桌面传输、Windows 安装、正式授权、GPU 或真实费用验证，不标成已通过。

## 历史，保留不替代现行

- [02 能力矩阵](./02-capability-matrix.md)、[03 门禁设计](./03-change-enforcement.md)、[15 开发计划](./15-gui-cli-mcp-parity-plan.md)和[16 节点动作规划](./16-node-action-coverage.md)保留早期阶段、故障和迁移依据；当前完整动作以机器清单及映射为准。
- [14 能力快照](./14-current-capabilities.md)是 2026-11-07 的记录。历史交付按主题查看：[A0+A1](./05-a0-a1-minimal-delivery.md)、[图与运行](./18-graph-access-delivery.md)、[资源包传输](./24-transfer-delivery.md)、[Flow 命令](./29-flow-commands-delivery.md)、[三入口门禁](./33-three-entry-parity-gate.md)。
- 保留 [62 人工 runbook](./62-manual-runbook.md) 的原试验范围；新调用按现行指南的幂等、确认、失败/未知规则，不按旧请求样例原封照发。

### 文本模型高级配置

`model.definition.save` 的文本能力可设置 `streaming`、`acceptedAssetKinds` 及 `controls.chat`。高级字段包括 `toolCalling`、`structuredOutput`、`reasoningEfforts`、`defaultReasoning`、`contextWindow` 和 `maxOutputTokens`。`model.definition.list` 返回可选的 `chatControls` 和单项验证状态 `chatValidation`。用 `model.validate` 的可选 `chatCheck` 验证文本、图片、音频、流式、JSON 或单个思考档位。工具调用继续用 `model.validateAgentToolCalling`。请求字段保持加性兼容，网络和费用确认维持现行要求。检测验证已保存连接接受具体请求，档位检测无法观测供应商内部计算过程。文本传输采用 Chat Completions，视频审核使用抽帧。

原「模型供应商」面板中新增的文本模型也可就地配置和保存。`provider.save` 接受可选的 `models[].chatSettings`，分别记录图片、音频、流式以及 `controls`。CLI/MCP 使用同一供应商保存路径。旧客户端可省略新字段，模型目录继续维护对应的能力验证。

## 资源库收藏星标与筛选（2026-12-26）

- [资源库收藏星标、我的收藏与仅看收藏交付台账](./66-library-favorite-star.md)

## 项目创作档案与外部 Run 恢复预检（2026-12-31）

- [A / C1 交付台账与未覆盖边界](./78-creative-profile-run-recovery-2026-12-31.md)：项目说明书/锚点、Agent Flow 项目上下文冻结、`run.recoveryPrecheck` / `run.recover` 原任务取回；B 与 C2 未在本包实现。

## 千问 AI 平台语音合成、音色设计与音色复刻接入（2026-12-31）

- [千问语音三能力接入交付台账与 GUI／CLI／MCP 一致性自查](./79-qianwen-voice-parity-2026-12-31.md)

## 声明式 custom-http 图片模型接入（2026-12-31）

- [B 交付台账与未覆盖边界](./80-custom-http-model-2026-12-31.md)：`custom-http@1` 仅文生图，同步 JSON 或提交→轮询→取图，cURL 导入剥离密钥，未验证不可用。

## 未完成步骤安全续跑（C2，2026-12-31）

- [C2 交付台账与未覆盖边界](./81-run-resume-2026-12-31.md)：`run.resume` 沿用原 taskId 增 attempt，复用已成功步骤输出，仅重跑未完成步骤；须最新图版本/恢复修订号与付费确认，在途原任务不重提，双客户端原子互斥。

## 独立 Agent 检查与验收手册（2026-12-31）

- [A / C1 / B / C2 独立验收手册](./82-independent-acceptance-guide-2026-12-31.md)：开发内容总览、源码审查重点、离线门禁命令、真实环境验收场景与通过门槛，可直接交给另一位 Agent 执行检查与验收。
