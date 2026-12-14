# 2026-12-13 规范复核与可重复验收

审查基线：`fa54dd7dc15145cf576f172350e752dc2ab795f4`，加本次部署与门禁修复。下表为**规范复核**，不是生产发布签字。负责人按本轮维护分工列出，未冒用原作者签字。日期表示已检查条款、实现和下列证据；发现的偏差照常阻断对应行为门禁，不靠更新日期放行。历史文件仍按原日期提示。

**复跑约定**：表中 `T(name)` 指 `node scripts/run-vitest.cjs run test/name.test.ts`，`B(name)` 指运行 `pnpm dev:browser` 后，向 `node scripts/test-browser-name.cjs` 提供该服务的 `CANVAS_QA_URL`；`E(name)` 指先 `pnpm run build:qa` 再 `pnpm run test:name`，使用独立本机夹具。复核环境为 Linux、Node 22、Electron 39.8.10、Chromium 138，合成项目与回环测试供应商。不调用真实模型，不替代授权设备、安装包、真实密钥或实际供应商验收。

| 规范（同名文件） | 本轮复核责任 | 核对内容、结果与证据 |
|---|---|---|
| AGENT_ACCESS_SPEC | 接入测试维护 | T(local-agent-access) 当次独立目录编译正式 CLI，`contracts` 的操作、节点与当前注册表完全一致。真实 IPC 三例在当前平台因 Unix 套接字 `listen EPERM` 失败，未跳过；Windows 权限仍须原生复核。 |
| AGENT_PARITY_SPEC | 契约维护 | T(local-agent-parity)、T(edition-node-parity) 核对操作标注、各版本活动节点分母；不将静态相等宣称为 GUI/CLI/MCP 全流程可用。 |
| LOGGING_SPEC | 诊断维护 | T(agent-flow-config-diagnostics)、T(human-decision-diagnostics)、E(agent-close-conflict) 检查拒绝/恢复事件配对、脱敏以及稳定原因码。复用现行事件；见 LOGGING_COVERAGE.md。 |
| NODE_CONTRACT_SPEC | 节点协议维护 | T(node-contract-snapshot)、T(connection-matrix)、T(iteration-lanes)、T(iteration-any-coverage) 验证端口/注入边界。循环外部输入与并行仅按引擎支持的实际范围表述，不从 Agent 并行测试推导全图并行。 |
| AGENT_FLOW_SPEC | Agent Flow 维护 | T(agent-flow-builder)、T(agent-flow-builder-review-sdk)、E(agent-flow-parallel-review)、E(agent-flow-cmd08-gate)、E(agent-flow-hum07-pause) 分别覆盖建图、独立审核、四入口拒绝及暂停/继续/停止。纠正 README 的“尚未实现”。 |
| CHAT_IMAGE_SKILL_SPEC | 交互协议维护 | T(chat-image-skill)、T(chat-image-attachments)、T(chat-image-tool) 核对附件、模型能力和工具分派；未实测真实供应商。 |
| NODE_CANVAS_PRESENTATION_SPEC | 画布维护 | B(node-standard)、B(node-selection)、T(port-occlusion-lifecycle) 查 35 种节点几何与选择，监听器随主/复合编辑器挂载，不在卡片渲染期间触发历史状态刷新。 |
| NODE_COLOR_SPEC | 主题测试维护 | T(node-color-spec) 通过。B(node-colors) 默认暗色正常；隐藏的历史浅色测试入口仍使用深背景，部分身份色低于 3:1，保留失败及原阈值，不视为默认主题复现。 |
| NODE_COMPLIANCE_MATRIX | 节点协议维护 | T(compliance-matrix-doc)、T(node-compliance) 对照活动类型、历史节点与矩阵，按注册表枚举。 |
| NODE_FLOW_SPEC | 节点流维护 | T(node-flow-e2e-composition)、T(node-flow-editor-shell) 验证组合输入/输出与画布边界；未重测完整安装版。 |
| NODE_OVERVIEW_PANEL_STANDARD | 侧栏维护 | T(node-contract-panel)、T(flow-overview-model) 覆盖详情概览和状态。B(panel-layout) 在 1500×950 中侧栏关闭被流程阶段轨拦截，保留失败；不以标题几何通过替代点击。 |
| NODE_REFERENCE_SPEC | 引用维护 | T(reference-layout)、T(reference-identity)、B(node-references) 验证真实连线、多项折叠、键盘关闭和断线清除高亮。 |
| NODE_UI_STANDARD | 节点交互维护 | §6 统一未配置时原地打开模型设置；`test/no-model-hint.test.tsx` 及 B(offline-canvas) 覆盖点击、关闭、原草稿和已配置态。B(node-standard) 核实人工任务的提交与工作台双操作。 |
| STORYBOARD_TABLE_STANDARD | 分镜维护 | T(storyboard-editor)、T(storyboard-adapter) 与 B(storyboard-table) 对照表格与 JSON 编辑。 |
| UI_MODAL_STANDARD | 弹窗维护 | T(ui-foundation)、T(settings-panel-spec)、B(library-forms)、B(offline-canvas) 核对统一模态壳、资源表单和模型弹窗生命周期。非全量视觉验收。 |
| VIDEO_CLAY_RENDERING_STANDARD | 媒体维护 | T(video-clay-config)、B(clay-settings) 校验白模预设与配置；没有执行真实模型推理或质量评定。 |
| local-agent-access/65-AGENT-PARITY-IRON-RULE | 发布门禁维护 | `pnpm run guard:agent-parity` 校验契约影响、动作分母及日志；T(daily-gate-plan) 验证检查失败仍会继续独立验收，最终保持非零退出。 |

## 结果解释和复查

- `pnpm run verify:specs` 以 UTC 日历判断。active 第 14 天有效，第 15 天阻断，日期错误及未来日期阻断；historical 只警告。T(daily-gate-plan) 有相应边界用例。复核时应更新相应证据，而非定时重写日期。
- `pnpm run verify:checks` 记录 `qa/verification/run-*/checks.json`。未指定环境时使用正常版本；不同入口的测试版本以报告的 `qaEdition` 为准。既有 `pnpm verify` 的自用验收与真实授权版不同，不作为后者的证据。CI 最后重建默认生产版本并检查输出。
- 界面门禁的各次退出码见同一证据根下的 `qa/ui-checks.json`。真实设备或密钥不可用时，不用修改授权、缩小断言范围或取消失败项来代替实测。
